import { detectDataCategories } from "./data-policy.js";
import { parseStrictJsonText } from "./strict-json.js";

type Fields=Record<string,unknown>;
const record=(value:unknown):value is Fields=>value!==null && typeof value==="object" && !Array.isArray(value);
const adapters=new Set(["openrouter","ollama","openai-compatible","anthropic"]);

// Capture only the selected route and policy flags from the outbound body.
// An HTTP target, request id, headers, prices and prompts do not belong here.
export function modelRequestProfile(provider:string,local:boolean,route:unknown) {
  if (!adapters.has(provider)) return;
  if (provider!=="openrouter") return {version:1,local,route:null};
  if (local || !record(route) || !Array.isArray(route.only) || route.only.length!==1 ||
    !Array.isArray(route.order) || route.order.length!==1 || route.order[0]!==route.only[0] ||
    route.allow_fallbacks!==false || route.require_parameters!==true || route.data_collection!=="deny") return;
  const upstream=identifier(route.only[0],upstreamName);
  if (upstream) return {version:1,local,route:{upstream,allowFallbacks:false,requireParameters:true,dataCollection:"deny"}};
}

function identifier(value:unknown,pattern:RegExp) {
  if (typeof value!=="string" || value.length>200 || !pattern.test(value) || value.includes("://") ||
      detectDataCategories([{role:"user",content:value}]).some(category=>category==="secret" || category==="personal")) return null;
  return value;
}

const modelName=/^[a-z0-9._/@:+-]{1,200}$/i;
const providerName=/^[a-z0-9][a-z0-9._/+-]*(?: [a-z0-9][a-z0-9._/+-]*){0,5}$/i;
const upstreamName=/^[a-z0-9._/-]{1,100}$/i;

// This projection is versioned independently of the run schema. Old receipts
// have no profile. Never infer their routes from today's connection settings.
export function manifestModel(stage:Fields,reference:unknown,executor:string) {
  const id=stage.call_connection,revision=Number(stage.call_revision);
  if (stage.stage_kind!=="agent" || stage.status!=="completed" || stage.node_id!==executor ||
      typeof id!=="string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
      !Number.isSafeInteger(revision) || revision<1 || reference!=="connection:"+id+":"+revision ||
      typeof stage.call_details!=="string") return;
  let data:unknown;
  try { data=parseStrictJsonText(stage.call_details); } catch { return; }
  if (!record(data) || !record(data.execution) || data.execution.version!==1 ||
      typeof data.execution.local!=="boolean" || typeof data.provider!=="string" || !adapters.has(data.provider)) return;
  const {local,route}=data.execution;
  let routing=null;
  if (data.provider==="openrouter") {
    if (local || !record(route) || route.allowFallbacks!==false || route.requireParameters!==true ||
        route.dataCollection!=="deny") return;
    const upstream=identifier(route.upstream,upstreamName);
    if (!upstream) return;
    routing={upstream,allowFallbacks:false,requireParameters:true,dataCollection:"deny"};
  } else if (route!==null || data.answerFormat!==undefined || (data.provider==="anthropic" && local)) return;
  if (data.answerFormat!==undefined && data.answerFormat!=="json_schema" && data.answerFormat!=="answer_tool") return;
  const requestedModel=identifier(data.model,modelName);
  if (!requestedModel) return;
  return {
    version:1,connectionId:id,revision,adapter:data.provider,local,requestedModel,
    reportedModel:identifier(data.actualModel,modelName),reportedProvider:identifier(data.actualProvider,providerName),
    answerFormat:data.answerFormat ?? "text",routing,
  };
}
