import { createHash } from "node:crypto";

interface Envelope {
  version: 1;
  commandId: string;
  stageId: string;
  expectedRevision: number;
}

export type IntentCommand = Envelope & (
  | {kind: "pause" | "resume" | "cancel"}
  | {kind: "steer"; goal: string}
  | {kind: "ask"; question: string; reason: string; ttlSeconds: number}
  | {kind: "answer"; questionId: string; answer: string}
);

export class InvalidIntentCommand extends Error {
  constructor() { super("Проверьте состав команды, номер версии, идентификаторы и длину полей"); }
}

function requireField(ok: unknown): asserts ok {
  if (!ok) throw new InvalidIntentCommand();
}

function identifier(value: unknown): string {
  requireField(typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value));
  return value;
}

function content(value: unknown, max: number): string {
  requireField(typeof value === "string" && value.trim() && value.length <= max * 2 && [...value].length <= max
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(value));
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  requireField(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}

// Decode after parseStrictJson. Construct a closed envelope in fixed field
// order. Neither actor nor scope, grants, costs or tool arguments are input.
export function intentCommand(raw: unknown): IntentCommand {
  requireField(raw !== null && typeof raw === "object" && !Array.isArray(raw));
  const data = raw as Record<string, unknown>;
  const keys = Object.keys(data);
  function shape(...extra: string[]) {
    const allowed = ["version", "commandId", "stageId", "expectedRevision", "kind", ...extra];
    requireField(keys.length === allowed.length && allowed.every(k => Object.hasOwn(data, k)));
  }
  requireField(data.version === 1);
  const basic: Envelope = {version: 1, commandId: identifier(data.commandId), stageId: identifier(data.stageId),
    expectedRevision: integer(data.expectedRevision, 0, 2_147_483_646)};
  const kind = data.kind;
  switch (kind) {
    case "pause": case "resume": case "cancel":
      shape();
      return {...basic, kind};
    case "steer":
      shape("goal");
      return {...basic, kind, goal: content(data.goal, 2000)};
    case "ask":
      shape("question", "reason", "ttlSeconds");
      return {...basic, kind, question: content(data.question, 1000), reason: content(data.reason, 400),
        ttlSeconds: integer(data.ttlSeconds, 60, 86_400)};
    case "answer":
      shape("questionId", "answer");
      return {...basic, kind, questionId: identifier(data.questionId), answer: content(data.answer, 2000)};
    default: throw new InvalidIntentCommand();
  }
}

export function intentRequestDigest(instanceId: string, actorSubject: string, command: IntentCommand): string {
  identifier(instanceId);
  requireField(typeof actorSubject === "string" && actorSubject.trim());
  return createHash("sha256").update(JSON.stringify([instanceId, actorSubject, intentCommand(command)])).digest("hex");
}

export interface IntentGuidance {
  goal?: string;
  clarifications?: {question: string; answer: string}[];
}

export interface ProcessIntent {
  revision: number;
  stageId: string;
  mode: "active" | "paused" | "waiting" | "cancelled";
  guidance: IntentGuidance;
  question?: {id: string; question: string; reason: string; askedAtMs: number; expiresAtMs: number};
}

export type IntentObstacle = "terminal" | "unsupported" | "restart_required" | "attempt_limit" | "concurrent"
  | "effect_pending" | "effect_committed" | "assignment_pending" | "lease_expired" | "checkpoint_conflict";

export interface IntentBoundary {
  stageId: string;
  obstacle?: IntentObstacle;
  sealed: boolean;
  resuming: boolean;
}

export type IntentDecision =
  | {status: "stale"; reason: "revision_changed" | "stage_changed" | "question_changed" | "question_expired"}
  | {status: "rejected"; reason: IntentObstacle | "state" | "sealed" | "resume_pending" | "clarification_limit" | "unchanged"}
  | {status: "accepted" | "applied"; state: ProcessIntent};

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
