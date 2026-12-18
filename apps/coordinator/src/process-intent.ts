import { createHash } from "node:crypto";
import { identifier, intentCommand, requireField, type IntentBoundary, type IntentCommand,
  type IntentDecision, type ProcessIntent } from "./process-intent-contract.js";
export { intentCommand, InvalidIntentCommand, type IntentBoundary, type IntentCommand, type IntentDecision,
  type IntentGuidance, type IntentObstacle, type ProcessIntent } from "./process-intent-contract.js";

export function intentRequestDigest(instanceId: string, actorSubject: string, command: IntentCommand): string {
  identifier(instanceId);
  requireField(typeof actorSubject === "string" && actorSubject.trim());
  return createHash("sha256").update(JSON.stringify([instanceId, actorSubject, intentCommand(command)])).digest("hex");
}

export function decideIntent(current: ProcessIntent | null, boundary: IntentBoundary,
  command: IntentCommand, now: number): IntentDecision {
  const revision = current?.revision ?? 0;
  if (command.expectedRevision !== revision) return {status: "stale", reason: "revision_changed"};
  if (command.stageId !== boundary.stageId) return {status: "stale", reason: "stage_changed"};
  const previous = current?.stageId === command.stageId ? current : null;
  const mode = previous?.mode ?? "active";
  const guidance = previous?.guidance ?? {};
  const next = {revision: revision + 1, stageId: command.stageId, guidance};
  if (boundary.obstacle === "terminal" || current?.mode === "cancelled") {
    return {status: "rejected", reason: "terminal"};
  }
  // Cancellation goes through the existing cancellation and compensation
  // path. This decision never implies that a remote effect was undone.
  if (command.kind === "cancel") return {status: "applied", state: {...next, mode: "cancelled", guidance: {}}};
  if (boundary.obstacle) return {status: "rejected", reason: boundary.obstacle};
  if (boundary.resuming && command.kind !== "pause") return {status: "rejected", reason: "resume_pending"};
  if (boundary.sealed && command.kind !== "pause" && command.kind !== "resume") {
    return {status: "rejected", reason: "sealed"};
  }
  const invalid = {status: "rejected", reason: "state"} as const;
  switch (command.kind) {
    case "pause":
      // Explicitly abandon any open question, keeping the work suspended.
      if (mode === "paused") return invalid;
      return {status: "applied", state: {...next, mode: "paused"}};
    case "resume":
      if (mode !== "paused") return invalid;
      // Only a successful claim can turn this receipt into "applied".
      return {status: "accepted", state: {...next, mode: "active"}};
    case "steer":
      if (mode === "waiting") return invalid;
      if (command.goal === guidance.goal) return {status: "rejected", reason: "unchanged"};
      return {status: "applied", state: {...next, mode, guidance: {goal: command.goal}}};
    case "ask": {
      if (mode === "waiting") return invalid;
      if ((guidance.clarifications?.length ?? 0) >= 4) return {status: "rejected", reason: "clarification_limit"};
      const expiresAtMs = now + command.ttlSeconds * 1000;
      requireField(Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(expiresAtMs));
      const question = {id: command.commandId, question: command.question, reason: command.reason, askedAtMs: now, expiresAtMs};
      return {status: "applied", state: {...next, mode: "waiting", question}};
    }
    case "answer": {
      const pending = previous?.question;
      if (mode !== "waiting" || !pending || command.questionId !== pending.id) {
        return {status: "stale", reason: "question_changed"};
      }
      requireField(Number.isSafeInteger(now) && now >= 0);
      if (!(pending.askedAtMs <= now && now < pending.expiresAtMs)) return {status: "stale", reason: "question_expired"};
      const clarifications = [...(guidance.clarifications ?? []), {question: pending.question, answer: command.answer}];
      return {status: "applied", state: {...next, mode: "paused", guidance: {...guidance, clarifications}}};
    }
  }
}
