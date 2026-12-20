import { createHash } from "node:crypto";
import type { AgatStore } from "./database.js";
import { modelCharge, validReservation, type ModelReservation } from "./model-billing.js";
import { interruptedModelCalls } from "./model-journal.js";
import { parseStrictJsonText } from "./strict-json.js";

export class ModelReconciliationError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

const invalid = () => new ModelReconciliationError(400, "Проверьте реквизиты, сумму или счётчики квитанции");
const conflict = () => new ModelReconciliationError(409, "Запись о вызове или квитанции изменилась. Обновите журнал");
const digest = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const uuid = (value: unknown): value is string => typeof value === "string"
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function request(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const r = raw as Record<string, unknown>;
  if (!uuid(r.connectionId) || !uuid(r.runId) || !count(r.revision) || !r.revision
    || !count(r.reservedMicros) || !r.reservedMicros || typeof r.receiptSha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(r.receiptSha256)) throw invalid();
  const interrupted = Object.hasOwn(r,"interrupted");
  if (interrupted && r.interrupted !== true) throw invalid();
  const base = {connectionId:r.connectionId, runId:r.runId, revision:r.revision,
    reservedMicros:r.reservedMicros, receiptSha256:r.receiptSha256, ...(interrupted && {interrupted:true})};
  const keys = Object.keys(r).length - (interrupted ? 1 : 0);
  if (keys === 6 && count(r.costMicros)) return {...base, costMicros:r.costMicros};
  if (keys === 7 && count(r.inputTokens) && count(r.outputTokens)) {
    return {...base,inputTokens:r.inputTokens,outputTokens:r.outputTokens};
  }
  throw invalid();
}

function tokenAmount(r: {inputTokens:number; outputTokens:number; reservedMicros:number}, details: Record<string,unknown>) {
  const saved = details.reservation as ModelReservation | undefined;
  if (saved?.kind !== "tokens") throw conflict();
  if (Object.hasOwn(details,"serverTools")) {
    throw new ModelReconciliationError(409,"Для вызова с возможными расходами на серверные инструменты укажите полную сумму квитанции");
  }
  // A partial counter from the original response remains binding.
  if ((details.inputTokens !== undefined && details.inputTokens !== r.inputTokens)
    || (details.outputTokens !== undefined && details.outputTokens !== r.outputTokens)
    || (details.totalTokens !== undefined && details.totalTokens !== r.inputTokens + r.outputTokens)) throw conflict();
  const value = modelCharge(saved, r);
  if (value === null) throw invalid();
  return value;
}

// Manual settlement is an accounting operation. It never retries a generation,
// changes a run outcome or makes a pending send eligible for a second dispatch.
export function reconcileModelCall(store: AgatStore, project: string, id: string, raw: unknown, actor: string) {
  if (!uuid(id)) throw invalid();
  const input = request(raw);
  const fingerprint = digest([project,id,input]);
  const auditId = digest(["model.receipt.v1",project,input.receiptSha256]);
  return store.modelCostWrite(() => {
    const db = store.db, lock = db.dialect === "postgresql" ? " FOR UPDATE" : "";
    const budget = db.prepare("SELECT project_id FROM model_budgets WHERE project_id=?" + lock).get(project);
    const row = db.prepare(`SELECT connection_id, revision, run_id, status, charged_micros, details_json FROM model_calls
      WHERE project_id=? AND id=?` + lock).get(project,id);
    if (!row) throw new ModelReconciliationError(404, "Вызов не найден");
    if (!budget || typeof row.status !== "string" || input.connectionId !== row.connection_id || input.runId !== row.run_id || input.revision !== Number(row.revision)) throw conflict();
    let details: Record<string,unknown>;
    try { details = parseStrictJsonText(String(row.details_json)) as Record<string,unknown>; }
    catch { throw conflict(); }
    if (!details || typeof details !== "object" || Array.isArray(details)) throw conflict();
    const previous = details.reconciliation as {fingerprint?:string; recordedAt?:string} | undefined;
    if (previous && previous.fingerprint !== fingerprint) throw conflict();
    if (!previous) {
      if (Number(row.charged_micros) !== input.reservedMicros) throw conflict();
      if (input.interrupted) {
        if (row.status !== "reserved" || !interruptedModelCalls(db,project,[id],true).has(id)) throw conflict();
      } else if (row.status !== "unknown" && row.status !== "failed_unknown") throw conflict();
    }
    if (Object.hasOwn(details,"reservation") && !validReservation(details.reservation,details.budget,input.reservedMicros)) throw conflict();
    const cost = "costMicros" in input ? input.costMicros : tokenAmount(input,details);
    if (previous) {
      if (!previous.recordedAt || Number(row.charged_micros) !== cost
        || (row.status !== "settled" && row.status !== "failed_settled")) throw conflict();
      return {id, status:row.status, chargedMicros:cost, recordedAt:previous.recordedAt, replayed:true};
    }
    // Each line fits in an exact JS integer. A larger aggregate is kept
    // exact by the journal and must not prevent settling another line.
    const status = row.status === "unknown" ? "settled" : "failed_settled";
    const recordedAt = new Date().toISOString();
    // A statement line can settle only one call in this project. The audit and
    // replacement of the held amount either commit or roll back together.
    const marker = db.prepare(`INSERT INTO model_audit(id, project_id, target, actor, action, revision, created_at)
      VALUES (?,?,?,?, 'reconcile',?,?) ON CONFLICT(id) DO NOTHING`).run(auditId,project,id,actor,input.revision,recordedAt);
    if (Number(marker.changes) !== 1) throw conflict();
    const reconciliation = {fingerprint, recordedAt, receiptSha256:input.receiptSha256,
      reservedMicros:input.reservedMicros, priorStatus:row.status, ...("costMicros" in input
        ? {source:"amount"} : {source:"tokens", inputTokens:input.inputTokens, outputTokens:input.outputTokens})};
    const changed = db.prepare(`UPDATE model_calls SET status=?, charged_micros=?, details_json=?
      WHERE project_id=? AND id=? AND status=? AND charged_micros=?`)
      .run(status,cost,JSON.stringify({...details,reconciliation}),project,id,row.status,input.reservedMicros);
    if (Number(changed.changes) !== 1) throw conflict();
    return {id, status, chargedMicros:cost, recordedAt, replayed:false};
  });
}
