import { decryptCredential, encryptCredential } from "./credentials.js";
import { decideIntent, intentCommand, intentRequestDigest, type IntentBoundary,
  type IntentCommand, type IntentDecision, type ProcessIntent } from "./process-intent.js";
import type { SyncDatabase } from "./sync-database.js";

export interface IntentScope {
  projectId: string;
  runId: string;
  instanceId: string;
}

export interface IntentReceipt {
  commandId: string;
  actorSubject: string;
  kind: IntentCommand["kind"];
  stageId: string;
  expectedRevision: number;
  revision: number | null;
  checkpointRevision: number | null;
  status: IntentDecision["status"];
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface IntentHead {
  receipt: IntentReceipt;
  state: ProcessIntent;
}

export function coversIntentProgress(head: IntentHead | null, stageId: string, revision: number | null) {
  if (!head || head.state.stageId !== stageId) return true;
  const previous = head.receipt.checkpointRevision;
  if (previous === null || revision === null) return false;
  return previous === revision ||
    (head.receipt.status === "applied" && head.state.mode === "active" && revision > previous);
}

type Inspection = Omit<IntentBoundary, "resuming"> & {checkpointRevision: number | null};
type Row = Record<string, unknown>;

export class IntentJournalConflict extends Error {
  readonly status = 409;
  constructor() { super("Команда или версия состояния не совпадает с журналом процесса"); }
}

function check(value: unknown): asserts value {
  if (!value) throw new IntentJournalConflict();
}

function receipt(row: Row): IntentReceipt {
  return {
    commandId: String(row.command_id), actorSubject: String(row.actor_subject), kind: row.kind as IntentReceipt["kind"],
    stageId: String(row.stage_id), expectedRevision: Number(row.expected_revision),
    revision: row.revision === null ? null : Number(row.revision),
    checkpointRevision: row.checkpoint_revision === null ? null : Number(row.checkpoint_revision),
    status: row.status as IntentReceipt["status"], reason: row.reason === null ? null : String(row.reason),
    createdAt: String(row.created_at), decidedAt: row.decided_at === null ? null : String(row.decided_at),
  };
}

const stale = new Set(["revision_changed", "stage_changed", "question_changed", "question_expired"]);
const rejected = new Set(["terminal", "unsupported", "restart_required", "attempt_limit", "concurrent",
  "effect_pending", "effect_committed", "assignment_pending", "lease_expired", "checkpoint_conflict",
  "state", "sealed", "resume_pending", "clarification_limit", "unchanged"]);

function refusal(row: Row) {
  const r = receipt(row);
  check(r.createdAt === r.decidedAt && r.reason &&
    ((r.status === "stale" && stale.has(r.reason)) || (r.status === "rejected" && rejected.has(r.reason))));
  return r;
}

function identity(scope: IntentScope, r: IntentReceipt, digest: string, mode: ProcessIntent["mode"]): string {
  return JSON.stringify(["process-intent-v1", scope.projectId, scope.runId, scope.instanceId, r.commandId, r.stageId,
    r.actorSubject, r.kind, digest, r.expectedRevision, r.revision, r.checkpointRevision, mode,
    r.status, r.reason, r.createdAt, r.decidedAt]);
}

// The caller owns the transaction (READ COMMITTED on PostgreSQL). Stage writes,
// the receipt and safe event metadata must commit together. A pending resume
// is acknowledged in the transaction that actually claims the stage.
export class ProcessIntentJournal {
  constructor(private readonly db: SyncDatabase, private readonly key: string) {}

  private encode(scope: IntentScope, r: IntentReceipt, digest: string, state: ProcessIntent) {
    return encryptCredential({identity: identity(scope, r, digest, state.mode), state: JSON.stringify(state)}, this.key);
  }

  private decode(scope: IntentScope, row: Row): IntentHead {
    const r = receipt(row);
    try {
      const data = decryptCredential(String(row.state_json), this.key);
      check(typeof data.state === "string");
      const state = JSON.parse(data.state) as ProcessIntent;
      check(state.mode === row.mode && state.revision === r.revision && state.stageId === r.stageId
        && data.identity === identity(scope, r, String(row.request_sha256), state.mode));
      return {receipt: r, state};
    } catch { throw new IntentJournalConflict(); }
  }

  current(scope: IntentScope): IntentHead | null {
    const row = this.db.prepare(`
      SELECT c.*, pi.status AS instance_status FROM process_intent_commands c JOIN runs r ON r.id = c.run_id
      JOIN process_instances pi ON pi.id = c.instance_id
      WHERE c.instance_id = ? AND c.run_id = ? AND r.project_id = ? AND c.revision IS NOT NULL
      ORDER BY c.revision DESC LIMIT 1`).get(scope.instanceId, scope.runId, scope.projectId);
    if (!row) return null;
    check(row.head === 1 || (row.status === "rejected" && row.reason === "process_ended"
      && ["failed", "cancelled", "compensating"].includes(String(row.instance_status))));
    return this.decode(scope, row);
  }

  private entry(scope: IntentScope, commandId: string) {
    return this.db.prepare(`
      SELECT c.* FROM process_intent_commands c JOIN runs r ON r.id = c.run_id
      WHERE c.instance_id = ? AND c.run_id = ? AND r.project_id = ? AND c.command_id = ?
    `).get(scope.instanceId, scope.runId, scope.projectId, commandId);
  }

  find(scope: IntentScope, commandId: string): IntentReceipt | null {
    const row = this.entry(scope, commandId);
    if (!row) return null;
    return row.revision === null ? refusal(row) : this.decode(scope, row).receipt;
  }

  record(scope: IntentScope, actor: string, input: IntentCommand, inspect: (head: IntentHead | null) => Inspection, clock = Date.now,
    onSuperseded?: (receipt: IntentReceipt) => void) {
    const command = intentCommand(input);
    const digest = intentRequestDigest(scope.instanceId, actor, command);
    const pg = this.db.dialect === "postgresql";
    // Match lease completion order. A waiter must inspect a fresh snapshot
    // after *both* locks, even if the requested stage is no longer current.
    check(this.db.prepare(`
      SELECT s.id FROM stages s JOIN runs r ON r.id = s.run_id
      WHERE s.id = ? AND s.run_id = ? AND r.project_id = ?
      ${pg ? "FOR UPDATE OF s" : ""}`).get(command.stageId, scope.runId, scope.projectId));
    check(this.db.prepare(`SELECT id FROM process_instances WHERE id = ? AND run_id = ?
      ${pg ? "FOR NO KEY UPDATE" : ""}`).get(scope.instanceId, scope.runId));

    const existing = this.entry(scope, command.commandId);
    if (existing) {
      check(existing.request_sha256 === digest && existing.actor_subject === actor
        && existing.kind === command.kind && existing.stage_id === command.stageId
        && existing.expected_revision === command.expectedRevision);
      const prior = existing.revision === null ? refusal(existing) : this.decode(scope, existing).receipt;
      return {receipt: prior, duplicate: true};
    }

    const previous = this.current(scope);
    const boundary = inspect(previous);
    const obstacle = boundary.obstacle ?? (coversIntentProgress(previous, boundary.stageId, boundary.checkpointRevision)
      ? undefined : "checkpoint_conflict");
    const now = clock();
    const createdAt = new Date(now).toISOString();
    const resuming = previous?.receipt.status === "accepted";
    const decision = decideIntent(previous?.state ?? null, {...boundary, obstacle, resuming}, command, now);
    const state = "state" in decision ? decision.state : null;
    if (state && previous) {
      if (resuming) {
        const retired = this.resolve(scope, previous, "rejected", createdAt);
        onSuperseded?.(retired);
      } else {
        const cleared = this.db.prepare(`UPDATE process_intent_commands SET head = NULL
          WHERE instance_id = ? AND head = 1 AND revision = ? AND status = 'applied'`)
          .run(scope.instanceId, previous.state.revision);
        check(Number(cleared.changes) === 1);
      }
    }
    const r: IntentReceipt = {
      commandId: command.commandId, stageId: command.stageId, actorSubject: actor, kind: command.kind,
      expectedRevision: command.expectedRevision, revision: state?.revision ?? null,
      checkpointRevision: command.stageId === boundary.stageId ? boundary.checkpointRevision : null, status: decision.status,
      reason: "reason" in decision ? decision.reason : null, createdAt,
      decidedAt: decision.status === "accepted" ? null : createdAt,
    };
    const encrypted = state && this.encode(scope, r, digest, state);
    const saved = this.db.prepare(`
      INSERT INTO process_intent_commands(instance_id, command_id, stage_id, run_id, actor_subject, request_sha256,
        kind, expected_revision, revision, head, status, mode, checkpoint_revision, state_json, reason, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(scope.instanceId, r.commandId, r.stageId, scope.runId, actor, digest, r.kind, r.expectedRevision,
        r.revision, state ? 1 : null, r.status, state?.mode ?? null, r.checkpointRevision, encrypted,
        r.reason, createdAt, r.decidedAt);
    check(Number(saved.changes) === 1);
    return {receipt: r, duplicate: false};
  }

  // Only the holder of the stage lock may apply a pending receipt. Read the
  // state back from the journal rather than sealing a caller supplied snapshot.
  deliver(scope: IntentScope, stageId: string, revision: number, now = Date.now()): IntentReceipt {
    const head = this.current(scope);
    check(head && head.state.stageId === stageId && head.state.revision === revision);
    return this.resolve(scope, head, "applied", new Date(now).toISOString());
  }

  // Normal cancellation, policy failure and an expired team can all end
  // a queued stage before its pending resume is ever handed to a worker.
  endPending(instanceId: string, runId: string, now: string): IntentReceipt | null {
    const row = this.db.prepare(`
      SELECT c.*, r.project_id FROM process_intent_commands c JOIN runs r ON r.id = c.run_id
      WHERE c.instance_id = ? AND c.run_id = ? AND c.head = 1
      ${this.db.dialect === "postgresql" ? "FOR UPDATE OF c" : ""}`).get(instanceId, runId);
    if (!row) return null;
    const scope = {instanceId, runId, projectId: String(row.project_id)};
    const head = this.decode(scope, row);
    return head.receipt.status === "accepted" ? this.resolve(scope, head, "rejected", now, "process_ended") : null;
  }

  private resolve(scope: IntentScope, head: IntentHead, status: "applied" | "rejected", decidedAt: string,
    reason = "superseded") {
    check(head.receipt.status === "accepted");
    const r = {...head.receipt, status, decidedAt, reason: status === "applied" ? null : reason};
    const digest = String(this.entry(scope, r.commandId)?.request_sha256);
    const update = this.db.prepare(`
      UPDATE process_intent_commands SET head = ?, status = ?, decided_at = ?, reason = ?, state_json = ?
      WHERE instance_id = ? AND command_id = ? AND stage_id = ? AND revision = ? AND head = 1 AND status = 'accepted'`)
      .run(status === "applied" ? 1 : null, status, decidedAt, r.reason, this.encode(scope, r, digest, head.state),
        scope.instanceId, r.commandId, r.stageId, r.revision);
    check(Number(update.changes) === 1);
    return r;
  }
}
