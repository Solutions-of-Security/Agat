interface Envelope {
  version: 1;
  commandId: string;
  stageId: string;
  expectedRevision: number;
}

export type IntentChange =
  | {kind: "pause" | "resume" | "cancel"}
  | {kind: "steer"; goal: string}
  | {kind: "ask"; question: string; reason: string; ttlSeconds: number}
  | {kind: "answer"; questionId: string; answer: string};

export type IntentCommand = Envelope & IntentChange;

export class InvalidIntentCommand extends Error {
  constructor() { super("Проверьте состав команды, номер версии, идентификаторы и длину полей"); }
}

export function requireField(ok: unknown): asserts ok {
  if (!ok) throw new InvalidIntentCommand();
}

export function identifier(value: unknown): string {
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

export interface IntentProgress {
  kind: "reads" | "delegations";
  confirmed: number;
  limit: number;
  pendingAssignment: boolean;
  leased: boolean;
  issuedRevision: number | null;
}

export interface IntentView {
  projectId: string;
  instanceId: string;
  stageId: string | null;
  attempt: number;
  maxAttempts: number;
  sealed: boolean;
  checkpointRevision: number | null;
  progress?: IntentProgress;
  obstacle?: IntentObstacle;
  revision: number;
  appliedRevision: number;
  resuming: boolean;
  mode: ProcessIntent["mode"] | null;
  guidance: IntentGuidance;
  question: NonNullable<ProcessIntent["question"]> | null;
  questionExpired: boolean;
  receipt: IntentReceipt | null;
}
