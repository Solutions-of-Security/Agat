import { modelCharge, validReservation } from "../../../coordinator/src/model-billing";
import type { ModelCallSummary } from "../types";

type Row = ModelCallSummary;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export type SettlementFields = {mode:"amount"|"tokens"; amount:string; input:string; output:string};
export type ReceiptLine = {method:"id"|"hash"; value:string};

export function canSettle(call:Row) {
  const eligible=call.status==="reserved" ? call.interrupted===true
    : call.interrupted===undefined && (call.status==="failed_unknown" || call.status==="unknown");
  return eligible
    && Number.isSafeInteger(call.charged_micros) && call.charged_micros>0
    && [call.id,call.connection_id,call.run_id].every(id=>typeof id==="string" && uuid.test(id))
    && Number.isSafeInteger(call.revision) && call.revision>0 && !call.details.reconciliation
    && (!Object.hasOwn(call.details,"reservation") ||
      validReservation(call.details.reservation,call.details.budget,call.charged_micros));
}

export function receiptLineValid(line:ReceiptLine) {
  if (line.method==="hash") return /^[0-9a-f]{64}$/.test(line.value);
  return line.value.length>0 && line.value.length<=512 && line.value===line.value.trim()
    && !/[\u0000-\u001f\u007f]/.test(line.value)
    && new TextDecoder().decode(new TextEncoder().encode(line.value))===line.value;
}

export async function receiptDigest(line:ReceiptLine) {
  if (!receiptLineValid(line)) throw new Error("Проверьте идентификатор строки счёта");
  if (line.method==="hash") return line.value;
  if (!globalThis.crypto?.subtle) throw new Error("В этом браузере укажите готовый SHA-256 строки счёта");
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(line.value));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
}

function counter(raw:string) {
  return /^\d{1,16}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

export function canSettleTokens(call:Row) {
  return call.details.reservation?.kind==="tokens" && !Object.hasOwn(call.details,"serverTools");
}

export function previewSettlement(call:Row, fields:SettlementFields) {
  if (!canSettle(call)) return null;
  const base={connectionId:call.connection_id,runId:call.run_id,revision:call.revision,reservedMicros:call.charged_micros,
    ...(call.interrupted && {interrupted:true as const})};
  if (fields.mode==="amount") {
    const parts=/^(\d{1,10})(?:[.,](\d{1,6}))?$/.exec(fields.amount);
    if (!parts) return null;
    const costMicros=counter(parts[1] + (parts[2] ?? "").padEnd(6,"0"));
    return costMicros===null ? null : {costMicros,body:{...base,costMicros}};
  }
  if (!canSettleTokens(call)) return null;
  const inputTokens=counter(fields.input), outputTokens=counter(fields.output);
  const info=call.details;
  if (info.reservation?.kind!=="tokens" || inputTokens===null || outputTokens===null
      || (info.inputTokens!==undefined && info.inputTokens!==inputTokens)
      || (info.outputTokens!==undefined && info.outputTokens!==outputTokens)
      || (info.totalTokens!==undefined && info.totalTokens!==inputTokens+outputTokens)) return null;
  const costMicros=modelCharge(info.reservation,{inputTokens,outputTokens});
  return costMicros===null ? null : {costMicros,body:{...base,inputTokens,outputTokens}};
}

export type ModelSettlement = {
  callId:string;
  failed:boolean;
  costMicros:number;
  body:NonNullable<ReturnType<typeof previewSettlement>>["body"] & {receiptSha256:string};
};

export function checkedSettlement(result:unknown, expected:ModelSettlement) {
  const r=result as Record<string,unknown>;
  if (!r || r.id!==expected.callId || r.chargedMicros!==expected.costMicros
      || r.status!==(expected.failed?"failed_settled":"settled") || typeof r.replayed!=="boolean"
      || typeof r.recordedAt!=="string" || !Number.isFinite(Date.parse(r.recordedAt))
      || new Date(r.recordedAt).toISOString()!==r.recordedAt) {
    throw new Error("Не удалось подтвердить запись расхода. Сверьте журнал.");
  }
  return {replayed:r.replayed,recordedAt:r.recordedAt};
}
