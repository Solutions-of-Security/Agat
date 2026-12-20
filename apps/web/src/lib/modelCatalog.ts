import { openRouterCoverage, type OpenRouterEndpoints } from "../../../coordinator/src/openrouter-endpoints";
import type { OpenRouterCatalogEntry } from "../../../coordinator/src/openrouter-catalog";
import type { ModelRegistry } from "../types";
import { readPermissionBody } from "./modelTransfer";

export type CatalogTarget = Pick<ModelRegistry["connections"][number], "id"|"model"|"revision"|"provider"|"upstream">;
export type ProviderResult=CatalogTarget & OpenRouterEndpoints;
export type CatalogCheck=CatalogResult | ProviderResult;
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
function routeProperties(data:Record<string,unknown>) {
  const cap=object(data.capabilities),price=object(data.pricingUsd);
  return {
    capabilities:{tools:feature(cap.tools),toolChoice:feature(cap.toolChoice),
      structuredOutputs:feature(cap.structuredOutputs),responseFormat:feature(cap.responseFormat)},
    pricingUsd:{promptPerToken:rate(price.promptPerToken),completionPerToken:rate(price.completionPerToken),
      perRequest:rate(price.perRequest),cachedInputPerToken:rate(price.cachedInputPerToken),
      cacheWritePerToken:rate(price.cacheWritePerToken),reasoningPerToken:rate(price.reasoningPerToken),
      conditional:feature(price.conditional)},
  };
}

function checkDetails(value:unknown, observedAt:string):OpenRouterCatalogEntry {
  const data=object(value), top=object(data.topProvider);
  if (data.observedAt!==observedAt) return invalid();
  return {
    observedAt,contextLength:limit(data.contextLength),
    topProvider:{contextLength:limit(top.contextLength),maxCompletionTokens:limit(top.maxCompletionTokens)},
    chat:feature(data.chat),textInput:feature(data.textInput),textOutput:feature(data.textOutput),
    ...routeProperties(data),
  };
}

async function readCatalogBody(response:Response, path:string, project:string, target:CatalogTarget, byteLimit:number) {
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
  const data=await readPermissionBody(response,byteLimit).catch(invalid);
  return {data,observedAt,partial:partial==="true"};
}

export async function readModelCatalog(response:Response, path:string, project:string, target:CatalogTarget):Promise<CatalogResult> {
  const {data:list,observedAt,partial}=await readCatalogBody(response,path,project,target,8*1024*1024);
  if (!Array.isArray(list) || list.length>5000) return invalid();
  const result:CatalogResult={id:target.id,model:target.model,provider:target.provider,revision:target.revision,
    found:false,partial,observedAt};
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
function decimalRate(value:string|null, unit:"million"|"request") {
  const amount=rate(value);
  if (amount===null) return null;
  const [mantissa,exponent="0"]=amount.toLowerCase().split("e");
  const [whole,fraction=""]=mantissa!.split(".");
  const raw=whole!+fraction;
  const first=raw.search(/[1-9]/);
  if (first<0) return {digits:"0",point:1};
  const digits=raw.slice(first).replace(/0+$/,"");
  const point=whole!.length+Number(exponent)+(unit==="million" ? 6 : 0)-first;
  return {digits,point};
}

export function catalogPrice(value:string|null, unit:"million"|"request"="million") {
  const amount=decimalRate(value,unit);
  if (!amount) return "Нет данных";
  const {digits,point}=amount;
  const decimal=point < -12 || point > 18
    ? digits[0]+(digits.length>1 ? ","+digits.slice(1) : "")+" × 10^"+(point-1)
    : point<=0 ? "0,"+"0".repeat(-point)+digits
    : point>=digits.length ? digits.padEnd(point,"0") : digits.slice(0,point)+","+digits.slice(point);
  return decimal+" $";
}

export type RouteTariff=Pick<ModelRegistry["connections"][number],"inputMicros"|"outputMicros">;

function comparePrice(value:string|null, unit:"million"|"request", limit?:number) {
  const amount=decimalRate(value,unit);
  // Token ceilings are positive integer microdollars per token, numerically
  // equal to dollars per million. Only the per-request ceiling can be zero.
  if (typeof limit!=="number" || !Number.isSafeInteger(limit) ||
      (unit==="million" ? limit<1 || limit>1_000_000 : limit!==0)) return {limit:null,exceeds:null};
  if (!amount) return {limit,exceeds:null};
  // The rate grammar bounds both the precision and the exponent. Align
  // integer coefficients instead of rounding a decimal to binary64.
  const shift=amount.point-amount.digits.length;
  const exceeds=BigInt(amount.digits)*10n**BigInt(Math.max(0,shift))
    > BigInt(limit)*10n**BigInt(Math.max(0,-shift));
  return {limit,exceeds};
}

export function compareRoutePrices(
  price:Pick<OpenRouterCatalogEntry["pricingUsd"],"promptPerToken"|"completionPerToken"|"perRequest">,
  tariff:RouteTariff,
) {
  return {
    prompt:comparePrice(price.promptPerToken,"million",tariff.inputMicros),
    completion:comparePrice(price.completionPerToken,"million",tariff.outputMicros),
    request:comparePrice(price.perRequest,"request",0),
  };
}

function validTag(value:unknown):value is string {
  return typeof value==="string" && value.length<=160 && value.split("/").every(p=>/^[a-z0-9][a-z0-9_.-]*$/i.test(p));
}

export async function readProviderCatalog(response:Response,path:string,project:string,target:CatalogTarget):Promise<ProviderResult> {
  const {data,observedAt,partial}=await readCatalogBody(response,path,project,target,512*1024);
  const body=object(data);
  const {id,provider,model,revision,upstream}=target;
  if (provider!=="openrouter" || !validTag(upstream) || body.model!==model || body.upstream!==upstream
    || body.partial!==partial || body.observedAt!==observedAt || body.revision!==revision
    || !Array.isArray(body.routes) || body.routes.length>128) return invalid();
  const seen=new Set<string>();
  const routes=body.routes.map((value):OpenRouterEndpoints["routes"][number]=>{
    const entry=object(value);
    const {tag,permaslug,tier,status,match}=entry;
    if (!validTag(tag) || seen.has(tag) || (tag!==upstream && !tag.startsWith(upstream+"/"))
      || (match!=="exact" && match!=="variant") || (match==="exact")!==(tag===upstream)
      || (permaslug!==null && (typeof permaslug!=="string" || permaslug.length>200
          || !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.:@+-]*$/i.test(permaslug)))
      || (tier!==null && tier!=="standard" && tier!=="priority" && tier!=="flex" && tier!=="ultrafast")
      || (status!==null && (typeof status!=="string" || !Number.isSafeInteger(Number(status))
        || String(Number(status))!==status))) return invalid();
    seen.add(tag);
    return {tag,permaslug,match,tier,status,contextLength:limit(entry.contextLength),
      maxPromptTokens:limit(entry.maxPromptTokens),maxCompletionTokens:limit(entry.maxCompletionTokens),
      ...routeProperties(entry)};
  });
  const set={partial,routes,textInput:feature(body.textInput),textOutput:feature(body.textOutput)};
  const coverage=openRouterCoverage(set);
  if (Object.hasOwn(body,"coverage")) {
    const reported=object(body.coverage);
    if (reported.jsonSchema!==coverage.jsonSchema || reported.namedTool!==coverage.namedTool) return invalid();
  } else {
    // Older snapshots did not verify completeness of the provider family.
    coverage.jsonSchema=coverage.namedTool="unknown";
  }
  return {id,provider,model,revision,upstream,observedAt,...set,coverage};
}
