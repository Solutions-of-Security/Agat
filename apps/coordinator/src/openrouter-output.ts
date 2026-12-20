import { incomplete } from "./model-context.js";
import type { ProviderConfig } from "./model-providers.js";
import { openRouterCoverage, openRouterEndpointsPath, type OpenRouterEndpoints } from "./openrouter-endpoints.js";
import { parseStrictJsonText } from "./strict-json.js";

export type OpenRouterFormat = "json_schema" | "answer_tool";
export type OpenRouterOutput = {format:OpenRouterFormat; routes:OpenRouterEndpoints};

export function configuredFormat(provider:string,value:unknown):OpenRouterFormat|undefined {
  if (value===undefined) return undefined;
  if (provider!=="openrouter" || value!=="json_schema" && value!=="answer_tool") {
    throw new Error("Проверьте формат ответа OpenRouter");
  }
  return value;
}

type Fields=Record<string,unknown>;
const functionName="return_answer";

// This function is a wire format for the final answer. It has no handler,
// tool permissions, follow-up request or access to the project's tools.
export function outputParameters(c:ProviderConfig, output:OpenRouterOutput) {
  openRouterEndpointsPath(c);
  const {format,routes}=output;
  if (format!=="json_schema" && format!=="answer_tool") throw new Error("Неизвестный формат ответа OpenRouter");
  const key=format==="json_schema" ? "jsonSchema" : "namedTool";
  if (!routes || routes.model!==c.model || routes.upstream!==c.upstream
    || routes.routes.some(r=>r.tag!==c.upstream && !r.tag.startsWith(c.upstream+"/"))
    || routes.coverage?.[key]!=="all" || openRouterCoverage(routes)[key]!=="all") {
    throw new Error("Провайдер не подтвердил параметры формата ответа для всех маршрутов");
  }
  return answerParameters(format);
}

// The wire layout is also used to size a local preview. Dispatch must first
// validate the current provider capabilities in outputParameters above.
export function answerParameters(format:OpenRouterFormat) {
  const schema={type:"object",properties:{answer:{type:"string"}},required:["answer"],additionalProperties:false};
  if (format==="json_schema") {
    return {response_format:{type:"json_schema",json_schema:{name:"agat_answer",strict:true,schema}}};
  }
  return {
    tools:[{type:"function",function:{name:functionName,description:"Return the final answer.",parameters:schema}}],
    tool_choice:{type:"function",function:{name:functionName}},
  };
}

function record(value:unknown):Fields {
  if (!value || typeof value!=="object" || Array.isArray(value)) incomplete();
  return value as Fields;
}

function answerArgument(raw:unknown) {
  if (typeof raw!=="string" || raw.length>900_000) incomplete();
  let value:unknown;
  try { value=parseStrictJsonText(raw); } catch { incomplete(); }
  const result=record(value);
  if (Object.keys(result).length!==1 || !Object.hasOwn(result,"answer")) incomplete();
  return result.answer;
}

export function openRouterOutput(format:OpenRouterFormat, message:Fields) {
  if (message.role!=="assistant" || message.audio!=null || message.images!=null) incomplete();
  if (format==="json_schema") return answerArgument(message.content);
  if (format!=="answer_tool" || (message.content!=null && message.content!=="")
    || !Array.isArray(message.tool_calls) || message.tool_calls.length!==1) incomplete();
  const call=record(message.tool_calls[0]);
  const fn=record(call.function);
  if (call.type!=="function" || typeof call.id!=="string" || !/^[\x21-\x7e]{1,512}$/.test(call.id)
    || fn.name!==functionName) incomplete();
  return answerArgument(fn.arguments);
}
