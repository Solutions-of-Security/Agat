import { modelReservation } from "../../../coordinator/src/model-billing";
import type { ModelRegistry } from "../types";

export type Connection = ModelRegistry["connections"][number];
export type TariffDraft = {budget:string; price:string; input:string; output:string};

function decimal(value:number|undefined) {
  return value == null ? "" : String(value / 1_000_000).replace(".",",");
}

export function editTariff(c:Connection):TariffDraft {
  return {budget:decimal(c.budgetMicros),price:decimal(c.priceMicros),
    input:String(c.inputMicros ?? ""),output:String(c.outputMicros ?? "")};
}

export function dollarsToMicros(value:string) {
  const match = /^(\d{1,4})(?:[.,](\d{1,6}))?$/.exec(value);
  if (!match) return null;
  const result = Number(match[1])*1_000_000 + Number((match[2] ?? "").padEnd(6,"0"));
  return result <= 2_000_000_000 ? result : null;
}

function rate(value:string) {
  return /^\d{1,7}$/.test(value) && Number(value)<=1_000_000 ? Number(value) : 0;
}

export function tariffPreview(c:Connection, fields:TariffDraft) {
  const budgetMicros = dollarsToMicros(fields.budget);
  if (c.local || budgetMicros===null) return null;
  const inputMicros=rate(fields.input),outputMicros=rate(fields.output);
  const priceMicros=dollarsToMicros(fields.price) ?? 0;
  const fixed=c.provider==="a2a";
  let reservedMicros:number;
  try {
    reservedMicros=modelReservation({provider:c.provider,local:c.local,priceMicros,inputMicros,outputMicros},
      {contextWindow:c.contextWindow ?? 16384,maxTokens:c.maxTokens}).reservedMicros;
  } catch { return null; }
  const tariff = fixed ? priceMicros!==c.priceMicros : inputMicros!==c.inputMicros || outputMicros!==c.outputMicros;
  const budget = budgetMicros!==c.budgetMicros;
  const patch = {revision:c.revision,...(budget ? {budgetMicros} : {}),
    ...(tariff ? fixed ? {priceMicros} : {inputMicros,outputMicros} : {})};
  return {patch,changed:tariff || budget,reservedMicros,budgetMicros};
}
