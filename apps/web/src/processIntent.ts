import {intentCommand, type IntentChange, type IntentCommand, type IntentReceipt, type IntentView}
  from "../../coordinator/src/process-intent-contract";

export type {IntentChange, IntentCommand, IntentObstacle, IntentReceipt, IntentView} from "../../coordinator/src/process-intent-contract";

export interface IntentTarget {
  projectId: string;
  instanceId: string;
}

const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const text = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim());

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Не удалось проверить состояние команды");
}

function receipt(value: unknown): IntentReceipt {
  const r = value as IntentReceipt;
  check(r && id(r.commandId) && id(r.stageId) && text(r.actorSubject)
    && ["pause", "steer", "ask", "answer", "resume", "cancel"].includes(r.kind)
    && count(r.expectedRevision) && (r.checkpointRevision === null || count(r.checkpointRevision))
    && text(r.createdAt) && Number.isFinite(Date.parse(r.createdAt)));
  if (r.status === "accepted" || r.status === "applied") {
    check(r.reason === null && r.revision === r.expectedRevision + 1);
    if (r.status === "accepted") check(r.kind === "resume");
  } else {
    check((r.status === "stale" || r.status === "rejected") && text(r.reason));
    // A previous resume can be rejected after the initial acceptance.
    check(r.revision === null || (r.kind === "resume" && r.status === "rejected" && r.revision === r.expectedRevision + 1));
  }
  check(r.status === "accepted" ? r.decidedAt === null : text(r.decidedAt) && Number.isFinite(Date.parse(r.decidedAt)));
  return r;
}

export function readIntentView(value: unknown, target: IntentTarget): IntentView {
  const v = value as IntentView;
  check(v && v.projectId === target.projectId && v.instanceId === target.instanceId
    && (v.stageId === null ? v.mode === null : id(v.stageId) && ["active", "waiting", "paused", "cancelled"].includes(v.mode ?? ""))
    && count(v.attempt) && count(v.maxAttempts) && count(v.revision) && count(v.appliedRevision)
    && v.appliedRevision <= v.revision && typeof v.resuming === "boolean" && typeof v.sealed === "boolean"
    && (v.checkpointRevision === null || count(v.checkpointRevision)) && typeof v.questionExpired === "boolean"
    && (v.obstacle === undefined || text(v.obstacle)));
  check(v.guidance && typeof v.guidance === "object" && !Array.isArray(v.guidance)
    && (v.guidance.goal === undefined || text(v.guidance.goal)));
  const answers = v.guidance.clarifications;
  check(answers === undefined || (Array.isArray(answers) && answers.length <= 4
    && answers.every(item => item && text(item.question) && text(item.answer))));
  const q = v.question;
  check(v.mode === "waiting" ? q && id(q.id) && text(q.question) && text(q.reason) && count(q.askedAtMs)
    && count(q.expiresAtMs) && q.expiresAtMs > q.askedAtMs && q.expiresAtMs <= 8.64e15 : q === null);
  const p = v.progress;
  if (p !== undefined) {
    check(p && v.stageId && v.checkpointRevision !== null && ["reads", "delegations"].includes(p.kind)
      && count(p.confirmed) && count(p.limit) && p.confirmed <= p.limit && p.confirmed <= v.checkpointRevision
      && typeof p.pendingAssignment === "boolean" && typeof p.leased === "boolean"
      && (!p.pendingAssignment || (p.kind === "delegations" && !v.sealed))
      && (p.issuedRevision === null || (p.leased && v.revision > 0 && p.issuedRevision === v.revision)));
  }
  const head = v.receipt === null ? null : receipt(v.receipt);
  check(head ? head.revision === v.revision : v.revision === 0);
  const current = head !== null && head.stageId === v.stageId;
  check(v.resuming === (current && head.status === "accepted"));
  if (head?.status === "applied" || !head) check(v.appliedRevision === v.revision);
  else {
    check(v.appliedRevision < v.revision);
    check(head.status === "accepted" || (head.status === "rejected" && head.reason === "process_ended"));
  }
  if (v.resuming) check(v.mode === "active" && !p?.leased);
  if (p?.leased) {
    check(v.mode === "active");
    check(current ? head.status === "applied" && p.issuedRevision === v.revision : p.issuedRevision === null);
  }
  return v;
}

export function readCommandReceipt(value: unknown, command: IntentCommand, postStatus?: number): IntentReceipt {
  const result = value as {receipt: unknown; duplicate: unknown; code?: unknown};
  const r = receipt(postStatus === undefined ? value : result?.receipt);
  check(r.commandId === command.commandId && r.stageId === command.stageId && r.kind === command.kind
    && r.expectedRevision === command.expectedRevision);
  if (postStatus !== undefined) {
    check(typeof result.duplicate === "boolean");
    if (r.status === "applied") check(postStatus === 200);
    else if (r.status === "accepted") check(postStatus === 202);
    else check(postStatus === 409 && result.code === (r.status === "stale" ? "INTENT_STALE" : "INTENT_REJECTED"));
  }
  return r;
}

export function intentActions(view: IntentView): IntentChange["kind"][] {
  if (!view.stageId || !view.mode || view.mode === "cancelled" || view.obstacle === "terminal") return [];
  const actions: IntentChange["kind"][] = ["cancel"];
  if (view.obstacle || !view.progress || view.progress.pendingAssignment) return actions;
  if (view.mode !== "paused") actions.push("pause");
  if (view.resuming) return actions;
  if (view.mode === "paused") actions.push("resume");
  if (view.sealed) return actions;
  if (view.mode === "waiting") {
    if (!view.questionExpired) actions.push("answer");
  } else {
    actions.push("steer");
    if ((view.guidance.clarifications?.length ?? 0) < 4) actions.push("ask");
  }
  return actions;
}

// Bind a draft to the snapshot on which the operator made the decision.
// Retries reuse the returned object, never rebuild it from refreshed state.
export function prepareIntent(view: IntentView, change: IntentChange, commandId: string = crypto.randomUUID()): IntentCommand {
  check(intentActions(view).includes(change.kind));
  if (change.kind === "answer") check(change.questionId === view.question?.id);
  if (change.kind === "steer") check(change.goal !== view.guidance.goal);
  return intentCommand({...change, version: 1, commandId, stageId: view.stageId, expectedRevision: view.revision});
}
