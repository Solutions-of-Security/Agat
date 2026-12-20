import type { OpenRouterCatalogEntry } from "../../../coordinator/src/openrouter-catalog";
import type { ModelRegistry } from "../types";
import { readPermissionBody } from "./modelTransfer";

export type CatalogTarget = Pick<ModelRegistry["connections"][number], "id"|"model"|"revision"|"provider">;
export type CatalogResult = CatalogTarget & {
  found:boolean;
  partial:boolean;
  observedAt:string;
  details?:OpenRouterCatalogEntry;
};

function invalid():never {
  throw new Error("Не удалось подтвердить ответ каталога. Обновите список подключений и повторите проверку.");
}
function object(value:unknown):Record<string,unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string,unknown>;
}
function feature(value:unknown) {
  return value === null || typeof value === "boolean" ? value : invalid();
}
function limit(value:unknown) {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0) ? value : invalid();
}
function rate(value:unknown) {
  if (value === null) return value;
  return typeof value === "string" && value.length<=48 && /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,2})?$/.test(value)
    ? value : invalid();
}
function checkDetails(value:unknown, observedAt:string):OpenRouterCatalogEntry {
  const data=object(value), top=object(data.topProvider), cap=object(data.capabilities), price=object(data.pricingUsd);
  if (data.observedAt!==observedAt) return invalid();
  return {
    observedAt,contextLength:limit(data.contextLength),
    topProvider:{contextLength:limit(top.contextLength),maxCompletionTokens:limit(top.maxCompletionTokens)},
    chat:feature(data.chat),textInput:feature(data.textInput),textOutput:feature(data.textOutput),
    capabilities:{tools:feature(cap.tools),toolChoice:feature(cap.toolChoice),
      structuredOutputs:feature(cap.structuredOutputs),responseFormat:feature(cap.responseFormat)},
    pricingUsd:{promptPerToken:rate(price.promptPerToken),completionPerToken:rate(price.completionPerToken),
      perRequest:rate(price.perRequest),cachedInputPerToken:rate(price.cachedInputPerToken),
      cacheWritePerToken:rate(price.cacheWritePerToken),reasoningPerToken:rate(price.reasoningPerToken),
      conditional:feature(price.conditional)},
  };
}

export async function readModelCatalog(response:Response, path:string, project:string, target:CatalogTarget):Promise<CatalogResult> {
  const headers=response.headers;
  const observedAt=headers.get("x-agat-catalog-observed-at");
  const partial=headers.get("x-agat-catalog-partial");
  if (response.status!==200 || headers.get("content-location")!==path
    || headers.get("x-agat-project-id")!==project || headers.get("x-agat-model-revision")!==String(target.revision)
    || (partial!=="true" && partial!=="false") || !observedAt || !Number.isFinite(Date.parse(observedAt))
    || new Date(observedAt).toISOString()!==observedAt) {
    void response.body?.cancel().catch(()=>{});
    return invalid();
  }
  const list=await readPermissionBody(response,8*1024*1024).catch(invalid);
  if (!Array.isArray(list) || list.length>5000) return invalid();
  const result:CatalogResult={id:target.id,model:target.model,provider:target.provider,revision:target.revision,
    found:false,partial:partial==="true",observedAt};
  for (const raw of list) {
    const item=object(raw);
    if (typeof item.id!=="string" || !item.id.trim() || item.id.length>200
      || typeof item.tools!=="boolean" || typeof item.structured!=="boolean") return invalid();
    if (item.id!==target.model) continue;
    if (result.found && target.provider==="openrouter") return invalid();
    result.found=true;
    if (target.provider==="openrouter") {
      const details=checkDetails(item.openRouter,observedAt);
      if (item.tools!==(details.capabilities.tools===true)
        || item.structured!==(details.capabilities.structuredOutputs===true)) return invalid();
      result.details=details;
    }
  }
  return result;
}

// Move the decimal point in a verified rate. A binary float would round
// significant digits in small tariffs. Request prices are already per call.
export function catalogPrice(value:string|null, unit:"million"|"request"="million") {
  const amount=rate(value);
  if (amount===null) return "Нет данных";
  const [mantissa,exponent="0"]=amount.toLowerCase().split("e");
  const [whole,fraction=""]=mantissa!.split(".");
  const raw=whole!+fraction;
  const first=raw.search(/[1-9]/);
  if (first<0) return "0 $";
  const digits=raw.slice(first).replace(/0+$/,"");
  const point=whole!.length+Number(exponent)+(unit==="million" ? 6 : 0)-first;
  const decimal=point < -12 || point > 18
    ? digits[0]+(digits.length>1 ? ","+digits.slice(1) : "")+" × 10^"+(point-1)
    : point<=0 ? "0,"+"0".repeat(-point)+digits
    : point>=digits.length ? digits.padEnd(point,"0") : digits.slice(0,point)+","+digits.slice(point);
  return decimal+" $";
}
