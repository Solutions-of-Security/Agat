import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Internal contract. The coordinator supplies the parent and the ordered,
// committed prefix. Peer metadata is never a source of limits or authority.
export type DelegationParent = {
  projectId: string; runId: string; stageId: string; binding: string;
  profile: "specialist_team_v1" | "agat.text-draft.v1";
  deadlineMs: number;
  maxHandoffs: number;
  maxCostMicros: number;
  maxTokens: number | null;
  memberIds: string[];
  sourceRefs: string[];
  artifactRefs: string[];
};

type Assignment = {
  attempt: number; memberId: string; goal: string; inputSha256: string;
  reservedMicros: number; reservedTokens: number | null;
};

const statuses = ["completed", "incomplete", "failed", "cancelled", "rejected"] as const;
type Status = typeof statuses[number];
type Usage = {tokens: number | null; costMicros: number | null};
type Claim = {id: string; text: string; sourceRefs: string[]};
export interface DelegationResult {
  version: 1; taskId: string; taskSha256: string; attempt: number;
  status: Status; text: string | null;
  claims: Claim[]; artifactRefs: string[]; limitations: string[]; usage: Usage;
}

export interface DelegationReceipt {
  version: 1; taskId: string; taskSha256: string; attempt: number;
  parentSha256: string; slot: number; status: Status; resultSha256: string;
  reservedMicros: number; reservedTokens: number | null; usage: Usage;
}

export class DelegationError extends Error {
  constructor(readonly reason: "contract" | "conflict" | "expired" | "budget" | "scope" | "incomplete") {
    super("Результат поручения не принят (" + reason + ")");
  }
}

function requireValue(value: unknown, reason: DelegationError["reason"] = "contract"): asserts value {
  if (!value) throw new DelegationError(reason);
}

function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  requireValue(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.split(" ").length
    && keys.split(" ").every(key => Object.hasOwn(value, key)));
}

function string(value: unknown, max = 256): asserts value is string {
  requireValue(typeof value === "string" && value.length <= max && value.trim().length
    && !/[\u0000\uD800-\uDFFF]/u.test(value));
}

function count(value: unknown, min = 0): asserts value is number {
  requireValue(typeof value === "number" && Number.isSafeInteger(value) && value >= min);
}

function refs(value: unknown, allowed?: readonly string[], length = 256): string[] {
  requireValue(Array.isArray(value) && value.length <= 64);
  const result = new Set<string>();
  for (const ref of value) {
    string(ref, length);
    requireValue(!result.has(ref) && (!allowed || allowed.includes(ref)), "scope");
    result.add(ref);
  }
  return [...result];
}

export function delegationDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function digest(values: unknown[]) { return delegationDigest(JSON.stringify(values)); }

function validateBudget(v: unknown, limit: number | null) {
  if (v === null) requireValue(limit === null, "budget");
  else {
    count(v);
    requireValue(limit === null || v <= limit, "budget");
  }
}

// One outstanding assignment at a time. Retries of a slot have the same
// task ID. The attempt and exact input are independently bound to its result.
export function issueDelegation(parent: DelegationParent, prefix: readonly DelegationReceipt[], work: Assignment, now: number) {
  const {projectId, runId, stageId, binding, profile, maxHandoffs, maxCostMicros, maxTokens, deadlineMs} = parent;
  const local = profile === "specialist_team_v1";
  requireValue(local || profile === "agat.text-draft.v1");
  for (const value of [projectId, runId, stageId]) string(value);
  count(work.attempt, 1);
  count(now);
  count(deadlineMs, 1);
  requireValue(now < deadlineMs, "expired");
  count(maxHandoffs, 1);
  requireValue(maxHandoffs <= (local ? 8 : 1) && prefix.length < maxHandoffs, "budget");
  count(maxCostMicros);
  if (maxTokens !== null) count(maxTokens);
  requireValue(typeof binding === "string" && /^[a-f0-9]{64}$/.test(binding));
  requireValue(typeof work.inputSha256 === "string" && /^[a-f0-9]{64}$/.test(work.inputSha256));
  string(work.goal, local ? 40_000 : 100_000);
  if (local) requireValue([...work.goal].length <= 20_000);
  const members = refs(parent.memberIds);
  requireValue(members.length <= (local ? 8 : 1) && members.includes(work.memberId), "scope");
  const sourceRefs = refs(parent.sourceRefs), artifactRefs = refs(parent.artifactRefs);
  const parentSha256 = digest([1, projectId, runId, stageId, profile, binding, members,
    sourceRefs, artifactRefs, maxHandoffs, maxCostMicros, maxTokens, deadlineMs]);
  const taskKey = (index: number) => digest([1, projectId, runId, stageId, index]);
  let money = maxCostMicros, tokens = maxTokens;
  for (const [i, entry] of prefix.entries()) {
    requireValue(entry.version === 1 && entry.parentSha256 === parentSha256 && entry.slot === i + 1 &&
      entry.taskId === taskKey(i + 1) && entry.attempt <= work.attempt, "conflict");
    requireValue(entry.status === "completed", "incomplete");
    count(entry.reservedMicros);
    validateBudget(entry.reservedMicros, money);
    validateBudget(entry.reservedTokens, tokens);
    money -= entry.reservedMicros;
    if (tokens !== null) tokens -= entry.reservedTokens!;
  }
  count(work.reservedMicros);
  validateBudget(work.reservedMicros, money);
  validateBudget(work.reservedTokens, tokens);
  const slot = prefix.length + 1;
  const taskId = taskKey(slot);
  const taskSha256 = digest([parentSha256, taskId, work.attempt, work.memberId, work.goal, work.inputSha256,
    work.reservedMicros, work.reservedTokens, prefix.map(entry => entry.resultSha256)]);
  return {version: 1 as const, projectId, runId, stageId, profile, parentSha256, taskId, taskSha256,
    attempt: work.attempt, slot, memberId: work.memberId, goal: work.goal, inputSha256: work.inputSha256,
    deadlineMs, reservedMicros: work.reservedMicros, reservedTokens: work.reservedTokens,
    maxHandoffs, sourceRefs, artifactRefs, outputSchema: "agat.draft-result.v1" as const};
}

export type DelegationTask = ReturnType<typeof issueDelegation>;

function identity(task: DelegationTask) {
  return {version: task.version, taskId: task.taskId, taskSha256: task.taskSha256, attempt: task.attempt};
}

// Existing text profiles cannot attest to evidence or measured token usage.
export function textDraft(task: DelegationTask, text: string, costMicros: number | null): DelegationResult {
  return {...identity(task), status: "completed", text, claims: [], artifactRefs: [],
    limitations: ["unverified_text"], usage: {tokens: null, costMicros}};
}

export function acceptDelegation(task: DelegationTask, raw: unknown, now: number, prior?: DelegationReceipt) {
  count(now);
  requireValue(now < task.deadlineMs, "expired");
  fields(raw, "artifactRefs attempt claims limitations status taskId taskSha256 text usage version");
  for (const [key, value] of Object.entries(identity(task))) requireValue(value === raw[key], "conflict");
  requireValue(statuses.some(status => status === raw.status));
  const status = raw.status as Status;
  if (status === "completed") {
    string(raw.text, task.profile === "specialist_team_v1" ? 120_000 : 900_000);
    if (task.profile === "specialist_team_v1") requireValue([...raw.text].length <= 60_000);
  } else requireValue(raw.text === null);
  requireValue(Array.isArray(raw.claims) && raw.claims.length <= 64);
  const claimIds = new Set<string>();
  const claims: Claim[] = [];
  for (const item of raw.claims) {
    fields(item, "id sourceRefs text");
    string(item.id); string(item.text, 8_000);
    requireValue(!claimIds.has(item.id), "conflict");
    claimIds.add(item.id);
    const sourceRefs = refs(item.sourceRefs, task.sourceRefs);
    requireValue(sourceRefs.length, "incomplete");
    claims.push({id: item.id, text: item.text, sourceRefs});
  }
  const artifactRefs = refs(raw.artifactRefs, task.artifactRefs);
  const limitations = refs(raw.limitations, undefined, 1024);
  if (status !== "completed") requireValue(!claims.length && !artifactRefs.length && limitations.length, "incomplete");
  fields(raw.usage, "costMicros tokens");
  validateBudget(raw.usage.tokens, task.reservedTokens);
  if (raw.usage.costMicros !== null) validateBudget(raw.usage.costMicros, task.reservedMicros);
  const usage = {tokens: raw.usage.tokens as number | null, costMicros: raw.usage.costMicros as number | null};
  const resultSha256 = digest([status, raw.text, claims, artifactRefs, limitations, usage]);
  const receipt: DelegationReceipt = {...identity(task), parentSha256: task.parentSha256,
    slot: task.slot, status, resultSha256, reservedMicros: task.reservedMicros, reservedTokens: task.reservedTokens, usage};
  if (prior !== undefined) requireValue(isDeepStrictEqual(prior, receipt), "conflict");
  return {receipt, duplicate: !!prior};
}
