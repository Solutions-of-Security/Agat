import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decryptCredential, encryptCredential } from "./credentials.js";
import type { SyncDatabase } from "./sync-database.js";
import type { AgentRuntimeConfig } from "./types.js";
import { assignmentReceipt, teamProgress, type TeamAssignment, type TeamResult, type TeamTerms } from "./team-delegation.js";

export type CheckpointConfig = AgentRuntimeConfig & { team?: TeamTerms };

export interface CheckpointCapability {
  version: 1;
  fallbackModel: string;
  maxToolRounds: number;
  teamAssignments?: 1;
  processIntent?: 1;
}

type Read = { kind: "read"; callId: string };
type Handoff = { kind: "handoff"; specialistId: string; output: string };
type Finish = { kind: "finish"; output: string };
type Operation = Read | Handoff | Finish | TeamAssignment | TeamResult;

export interface StageCheckpoint {
  version: 1;
  binding: string;
  revision: number;
  team?: Pick<TeamTerms, "version" | "deadlineMs" | "tokenWindow">;
  operations: (Handoff | Finish | (Read & {
    name: string; clientCallId: string; arguments: unknown; result: unknown;
  }))[];
}

type Row = Record<string, unknown>;
type Write = { version: 1; binding: string; revision: number; operationId: string; operation: Operation };

export class CheckpointConflict extends Error {
  readonly status = 409;
  constructor() { super("Контрольная точка несовместима с этапом или редакцией"); }
}

function check(value: unknown): asserts value {
  if (!value) throw new CheckpointConflict();
}

function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !!value.trim() && !value.includes("\0");
}

export function checkpointCapability(value: unknown): CheckpointCapability | undefined {
  if (!record(value) || value.version !== 1 || !nonempty(value.fallbackModel, 256)
    || !Number.isInteger(value.maxToolRounds) || Number(value.maxToolRounds) < 1 || Number(value.maxToolRounds) > 12) return;
  return {version: 1, fallbackModel: value.fallbackModel, maxToolRounds: Number(value.maxToolRounds),
    ...(value.teamAssignments === 1 ? {teamAssignments: 1} : {}),
    ...(value.processIntent === 1 ? {processIntent: 1} : {})};
}

function operation(value: unknown): Operation {
  check(record(value));
  if (value.kind === "read") {
    check(Object.keys(value).length === 2 && nonempty(value.callId, 128));
    return {kind: "read", callId: value.callId};
  }
  if (value.kind === "assign" || value.kind === "result") {
    check(typeof value.attempt === "number" && Number.isSafeInteger(value.attempt) && value.attempt >= 1
      && nonempty(value.specialistId, 256));
    const {attempt, specialistId} = value;
    if (value.kind === "assign") {
      check(Object.keys(value).length === 4 && nonempty(value.goal, 40_000) && [...value.goal].length <= 20_000);
      return {kind: "assign", attempt, specialistId, goal: value.goal};
    }
    check(Object.keys(value).length === 7 && nonempty(value.output, 120_000) && [...value.output].length <= 60_000
      && nonempty(value.taskId, 64) && nonempty(value.taskSha256, 64)
      && typeof value.tokens === "number" && Number.isSafeInteger(value.tokens) && value.tokens > 0);
    return {kind: "result", attempt, specialistId, output: value.output, taskId: value.taskId,
      taskSha256: value.taskSha256, tokens: value.tokens};
  }
  if (value.kind === "handoff") {
    check(Object.keys(value).length === 3 && nonempty(value.specialistId, 256)
      && nonempty(value.output, 120_000) && [...value.output].length <= 60_000);
    return {kind: "handoff", specialistId: value.specialistId, output: value.output};
  }
  check(value.kind === "finish" && Object.keys(value).length === 2 && nonempty(value.output, 900_000));
  return {kind: "finish", output: value.output};
}

export function checkpointWrite(value: unknown): Write {
  check(record(value) && Object.keys(value).length === 5 && value.version === 1
    && typeof value.binding === "string" && /^[a-f0-9]{64}$/.test(value.binding)
    && typeof value.revision === "number" && Number.isInteger(value.revision)
    && value.revision > 0 && value.revision <= 17 && nonempty(value.operationId, 256));
  return {version: 1, binding: value.binding, revision: value.revision, operationId: value.operationId,
    operation: operation(value.operation)};
}

function validate(operations: Operation[], config: CheckpointConfig, binding: string) {
  if (config.team) {
    check(config.profile === "specialist_team_v1" && operations.every((item): item is TeamAssignment | TeamResult | Finish =>
      item.kind === "assign" || item.kind === "result" || item.kind === "finish"));
    try { return teamProgress(config.team, config, binding, operations); }
    catch { throw new CheckpointConflict(); }
  }
  const seen = new Set<string>();
  const lengths = new Map<string, number>();
  for (const [index, item] of operations.entries()) {
    check(item.kind !== "assign" && item.kind !== "result");
    if (item.kind === "finish") {
      check(index === operations.length - 1);
      if (config.profile === "specialist_team_v1") check([...item.output].length <= 200_000);
    } else if (item.kind === "read") {
      check(config.profile === "tool_loop_v1" && index < config.maxIterations && !seen.has(item.callId));
      seen.add(item.callId);
    } else {
      check(config.profile === "specialist_team_v1" && config.specialistAgentIds.includes(item.specialistId)
        && index < config.maxHandoffs);
      const previous = lengths.get(item.specialistId) ?? 0;
      const length = previous + [...item.output].length + (previous ? `\n\nПовторное назначение ${index + 1}:\n`.length : 0);
      check(length <= 60_000);
      lengths.set(item.specialistId, length);
    }
  }
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// Filled only while holding the stage lock. Bind encrypted results to their
// stage, revision and owner, including when a retry skips several attempts.
function sealIdentity(row: Row) {
  return JSON.stringify([row.stage_id, row.format_version, row.binding_sha256, row.revision,
    row.source_attempt, row.source_lease_id].map(String));
}

// A second digest lets the active lease verify its snapshot against the
// independently stored binding, even before the first encrypted operation.
export function teamProfileDigest(config: AgentRuntimeConfig) {
  check(config.profile === "specialist_team_v1");
  return digest(JSON.stringify([config.maxHandoffs, config.specialistAgentIds]));
}

export function teamBinding(team: TeamTerms, config?: AgentRuntimeConfig) {
  if (config) check(team.profileSha256 === teamProfileDigest(config));
  return digest(JSON.stringify([team.version, team.contextSha256, team.stageId, team.projectId,
    team.runId, team.tokenWindow, team.deadlineMs, team.profileSha256]));
}

export class StageCheckpoints {
  constructor(private readonly db: SyncDatabase, private readonly key: string) {}

  private get(stage: string) {
    const row = this.db.prepare(`SELECT cp.*, s.worker_snapshot_json
      FROM stage_checkpoints cp JOIN stages s ON s.id = cp.stage_id WHERE cp.stage_id = ?`).get(stage);
    if (row) {
      // A valid but older encrypted row must not erase work committed
      // later. Pre-upgrade leases gain this marker on their next write.
      try {
        const worker = JSON.parse(String(row.worker_snapshot_json)) as {checkpointRevision?: number};
        check(worker.checkpointRevision === undefined || worker.checkpointRevision === row.revision);
      } catch { throw new CheckpointConflict(); }
    }
    return row;
  }

  private decode(row: Row, config: CheckpointConfig): {log: Operation[]; receipts: string[]} {
    check(row.format_version === (config.team ? 2 : 1) && typeof row.binding_sha256 === "string"
      && /^[a-f0-9]{64}$/.test(row.binding_sha256));
    if (config.team) check(teamBinding(config.team, config) === row.binding_sha256);
    if (row.revision === 0) {
      check(row.state_json === null && row.state_sha256 === null);
      return {log: [], receipts: []};
    }
    check(typeof row.state_json === "string" && digest(row.state_json) === row.state_sha256);
    try {
      const data = decryptCredential(row.state_json, this.key);
      check(data.identity === sealIdentity(row));
      const list: unknown = JSON.parse(data.operations!);
      check(Array.isArray(list) && list.length === row.revision && list.length <= (config.team ? 17 : 13));
      const items = list.map(operation);
      validate(items, config, row.binding_sha256);
      const receipts: unknown = JSON.parse(data.receipts!);
      check(Array.isArray(receipts) && receipts.length === items.filter(item => item.kind === "read").length
        && receipts.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)));
      return {log: items, receipts};
    } catch {
      throw new CheckpointConflict();
    }
  }

  // A worker never supplies a cached tool response. Use the coordinator's
  // own sealed receipt, and only for a completed read within this stage.
  private read(stage: string, item: Read, currentLease?: string) {
    const call = this.db.prepare(`SELECT lease_id, public_name, client_call_id, arguments_blob, result_blob, result_sha256
      FROM mcp_tool_calls WHERE id = ? AND stage_id = ? AND risk = 'read' AND status = 'completed'`)
      .get(item.callId, stage);
    check(call && (!currentLease || call.lease_id === currentLease) && typeof call.arguments_blob === "string"
      && typeof call.result_blob === "string");
    try {
      const result = decryptCredential(call.result_blob, this.key).payload;
      check(result && digest(result) === call.result_sha256);
      const receipt = digest(JSON.stringify([stage, call.lease_id, item.callId, call.public_name, call.client_call_id,
        call.arguments_blob, call.result_blob, call.result_sha256]));
      return {receipt, operation: {...item, name: String(call.public_name), clientCallId: String(call.client_call_id),
        arguments: JSON.parse(decryptCredential(call.arguments_blob, this.key).payload!) as unknown,
        result: JSON.parse(result) as unknown}};
    } catch {
      throw new CheckpointConflict();
    }
  }

  // Verify the same saved work used on claim without starting another
  // attempt or exposing any tool arguments, results or specialist output.
  progress(stage: string, attempt: number, lease: string | null, config: CheckpointConfig) {
    const current = this.get(stage);
    check(current && Number(current.source_attempt) <= attempt);
    if (lease && current.source_attempt === attempt) check(current.source_lease_id === lease);
    const {log, receipts} = this.decode(current, config);
    const sealed = log.at(-1)?.kind === "finish";
    if (!sealed) {
      let index = 0;
      for (const item of log) {
        if (item.kind === "read") check(this.read(stage, item).receipt === receipts[index++]);
      }
    }
    // A specialist assignment and its reply occupy two revisions but
    // account for a single completed delegation. A finish is not work to repeat.
    const units = config.profile === "tool_loop_v1"
      ? {kind: "reads" as const, confirmed: log.filter(item => item.kind === "read").length, limit: config.maxIterations}
      : {kind: "delegations" as const,
          confirmed: log.filter(item => item.kind === "handoff" || item.kind === "result").length, limit: config.maxHandoffs};
    return {revision: log.length, sealed, pendingAssignment: log.at(-1)?.kind === "assign", units};
  }

  claim(stage: string, attempt: number, lease: string, binding: string | null,
    config: CheckpointConfig): StageCheckpoint | undefined {
    const current = this.get(stage);
    const extra = config.team ? {team: {version: config.team.version,
      deadlineMs: config.team.deadlineMs, tokenWindow: config.team.tokenWindow}} : {};
    if (config.team) check(config.team.stageId === stage && Date.now() < config.team.deadlineMs &&
      teamBinding(config.team, config) === binding);
    if (!current) {
      // Old stages may already have performed work with an unknown policy.
      if (!binding || attempt !== 1) return;
      this.db.prepare(`INSERT INTO stage_checkpoints(stage_id, format_version, binding_sha256,
        revision, source_attempt, source_lease_id, updated_at) VALUES (?, ?, ?, 0, 1, ?, ?)`)
        .run(stage, config.team ? 2 : 1, binding, lease, new Date().toISOString());
      return {version: 1, binding, revision: 0, operations: [], ...extra};
    }
    check(binding && binding === current.binding_sha256 && Number(current.source_attempt) < attempt);
    const {log, receipts} = this.decode(current, config);
    const last = log.at(-1);
    // A ready answer needs neither the prior tool results nor another grant.
    check(last?.kind !== "assign");
    const operations: StageCheckpoint["operations"] = [];
    if (last?.kind === "finish") operations.push(last);
    else for (const [index, item] of log.entries()) {
      if (item.kind === "assign") continue;
      if (item.kind === "result") {
        operations.push({kind: "handoff", specialistId: item.specialistId, output: item.output});
        continue;
      }
      if (item.kind !== "read") { operations.push(item); continue; }
      const verified = this.read(stage, item);
      check(verified.receipt === receipts[index]);
      operations.push(verified.operation);
    }
    return {version: 1, binding, revision: log.length, operations, ...extra};
  }

  // A missing reply after dispatch is ambiguous. Never let another worker
  // spend that slot again. A completed pair, or the final text, is resumable.
  unfinishedAssignment(stage: string): boolean {
    const row = this.db.prepare("SELECT * FROM stage_checkpoints WHERE stage_id = ? AND format_version = 2").get(stage);
    if (!row) return false;
    try {
      if (row.revision === 0) return false;
      if (typeof row.state_json !== "string" || digest(row.state_json) !== row.state_sha256) return true;
      const data = decryptCredential(row.state_json, this.key);
      if (data.identity !== sealIdentity(row)) return true;
      const log: unknown = JSON.parse(data.operations!);
      return !Array.isArray(log) || log.length !== row.revision || !["result", "finish"].includes(log.at(-1)?.kind);
    } catch { return true; }
  }

  priorRead(stage: string, config: CheckpointConfig, key: string) {
    check(!config.team);
    const current = this.get(stage);
    check(current);
    const {log, receipts} = this.decode(current, config);
    check(log.at(-1)?.kind !== "finish");
    for (const [index, item] of log.entries()) {
      if (item.kind !== "read") continue;
      const verified = this.read(stage, item);
      check(verified.receipt === receipts[index]);
      if (verified.operation.clientCallId === key) return verified.operation;
    }
  }

  save(stage: string, attempt: number, lease: string, config: CheckpointConfig, write: Write) {
    const current = this.get(stage);
    check(current && write.binding === current.binding_sha256 && write.operationId === stage + "/" + write.revision);
    const {log: operations, receipts} = this.decode(current, config);
    const sameOwner = current.source_attempt === attempt && current.source_lease_id === lease;
    if (config.team) check(config.team.stageId === stage && Date.now() < config.team.deadlineMs);
    if (write.operation.kind === "assign" || write.operation.kind === "result") check(write.operation.attempt === attempt);
    const duplicate = operations.length === write.revision;
    if (duplicate) check(sameOwner && isDeepStrictEqual(operations.at(-1), write.operation));
    else {
      check(write.revision === operations.length + 1 && (sameOwner || Number(current.source_attempt) < attempt));
      operations.push(write.operation);
    }
    const team = validate(operations, config, write.binding);
    const acknowledgement = {
      changed: !duplicate,
      assignment: team?.pending ? assignmentReceipt(team.pending) : undefined,
      result: write.operation.kind === "result" ? team?.receipts.at(-1) : undefined,
    };
    if (duplicate) return acknowledgement;
    if (write.operation.kind === "read") receipts.push(this.read(stage, write.operation, lease).receipt);
    const identity = sealIdentity({...current, revision: write.revision, source_attempt: attempt, source_lease_id: lease});
    const blob = encryptCredential({identity, operations: JSON.stringify(operations), receipts: JSON.stringify(receipts)}, this.key);
    const changed = this.db.prepare(`UPDATE stage_checkpoints SET revision = ?, source_attempt = ?, source_lease_id = ?,
      state_json = ?, state_sha256 = ?, updated_at = ?
      WHERE stage_id = ? AND revision = ? AND format_version = ? AND binding_sha256 = ?`)
      .run(write.revision, attempt, lease, blob, digest(blob), new Date().toISOString(), stage, write.revision - 1,
        config.team ? 2 : 1, write.binding);
    check(Number(changed.changes) === 1);
    return acknowledgement;
  }

  finish(stage: string, output: string, config?: CheckpointConfig) {
    const current = this.get(stage);
    if (!current && !config) return;
    check(current && config);
    const last = this.decode(current, config).log.at(-1);
    check(last?.kind === "finish" && last.output === output);
    this.forget(stage);
  }

  forget(stage: string) {
    this.db.prepare("DELETE FROM stage_checkpoints WHERE stage_id = ?").run(stage);
  }

  forgetRun(run: string) {
    this.db.prepare("DELETE FROM stage_checkpoints WHERE stage_id IN (SELECT id FROM stages WHERE run_id = ?)").run(run);
  }
}
