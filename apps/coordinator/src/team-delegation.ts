import {
  acceptDelegation, issueDelegation, textDraft,
  type DelegationReceipt, type DelegationTask,
} from "./delegation.js";
import type { SpecialistTeamAgentRuntimeConfig } from "./types.js";

export type TeamTerms = {
  version: 1;
  stageId: string; runId: string; projectId: string;
  contextSha256: string;
  profileSha256: string;
  deadlineMs: number;
  tokenWindow: number;
};

export type TeamAssignment = {kind: "assign"; attempt: number; specialistId: string; goal: string};
export type TeamResult = {kind: "result"; attempt: number; specialistId: string; output: string;
  taskId: string; taskSha256: string; tokens: number};
type Finish = {kind: "finish"; output: string};

export function assignmentReceipt(task: DelegationTask) {
  return {version: task.version, taskId: task.taskId, taskSha256: task.taskSha256, slot: task.slot,
    attempt: task.attempt, deadlineMs: task.deadlineMs, reservedTokens: task.reservedTokens};
}

// Each specialist has one text-only invocation. A slot is charged for the
// entire window, regardless of what the worker later reports. Replaying the
// encrypted prefix computes the same task identity and never frees a slot.
export function teamProgress(
  terms: TeamTerms, config: SpecialistTeamAgentRuntimeConfig, binding: string,
  log: readonly (TeamAssignment | TeamResult | Finish)[],
) {
  const receipts: DelegationReceipt[] = [];
  const members = config.specialistAgentIds;
  const lengths = new Map<string, number>();
  let pending: DelegationTask | undefined;
  const parent = {
    ...terms, binding, profile: config.profile, maxHandoffs: config.maxHandoffs,
    maxCostMicros: 0, maxTokens: config.maxHandoffs * terms.tokenWindow,
    memberIds: members, sourceRefs: [], artifactRefs: [],
  };
  function requireStep(value: unknown): asserts value {
    if (!value) throw new Error("Некорректный переход в команде");
  }
  requireStep(terms.version === 1 && Number.isSafeInteger(terms.deadlineMs) && terms.deadlineMs > 0 &&
    Number.isSafeInteger(terms.tokenWindow) && terms.tokenWindow > 0 && terms.tokenWindow <= 2_000_000);
  let lastAttempt = 0;
  for (const [index, entry] of log.entries()) {
    if (entry.kind === "finish") {
      requireStep(!pending && index === log.length - 1 && [...entry.output].length <= 200_000);
      continue;
    }
    requireStep(entry.attempt >= lastAttempt);
    lastAttempt = entry.attempt;
    // A replay validates immutable receipts. A live transition also checks
    // the wall clock on both sides of the write in the owning transaction.
    if (entry.kind === "assign") {
      requireStep(!pending);
      pending = issueDelegation(parent, receipts, {
        memberId: entry.specialistId, attempt: entry.attempt, goal: entry.goal,
        inputSha256: binding, reservedMicros: 0, reservedTokens: terms.tokenWindow,
      }, 0);
      continue;
    }
    requireStep(pending && pending.memberId === entry.specialistId && pending.attempt === entry.attempt);
    const result = {...textDraft(pending, entry.output, null), taskId: entry.taskId,
      taskSha256: entry.taskSha256, usage: {tokens: entry.tokens, costMicros: null}};
    const {receipt} = acceptDelegation(pending, result, 0);
    const previous = lengths.get(entry.specialistId) ?? 0;
    const size = previous + [...entry.output].length +
      (previous ? ("\n\nПовторное назначение " + pending.slot + ":\n").length : 0);
    requireStep(size <= 60_000);
    lengths.set(entry.specialistId, size);
    receipts.push(receipt);
    pending = undefined;
  }
  return {pending, receipts};
}
