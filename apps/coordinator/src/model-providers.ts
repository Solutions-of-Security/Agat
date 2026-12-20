import { a2aHttpRequest, A2ATransportError, isPartialResponse } from "./a2a-transport.js";
import { disabledOpenRouterPlugins, requireOpenRouterAdapter, requireOpenRouterTextModel } from "./openrouter-profile.js";
import { openRouterPriceLimit } from "./model-billing.js";
import { ModelProviderError } from "./model-provider-error.js";
import { answerParameters, openRouterOutput, outputParameters, type OpenRouterFormat, type OpenRouterOutput } from "./openrouter-output.js";
import { openRouterEndpointsPath } from "./openrouter-endpoints.js";
import { openRouterCatalogEntry } from "./openrouter-catalog.js";
import { modelEndpoint, type PreparedMessage } from "./data-policy.js";
import {
  checkedCount, DEFAULT_SERVER_WINDOW, generationBudget, hasServerToolMarker, incomplete, ModelContextError, parseModelJson, reportedCostMicros, reportedCount, serverToolActivity, tokenUsage,
} from "./model-context.js";

export type Provider = "ollama" | "openai-compatible" | "openrouter" | "anthropic";
export interface ProviderConfig {
  provider: Provider;
  endpoint: string;
  model: string;
  upstream: string;
  maxTokens: number;
  contextWindow?: number;
  answerFormat?: OpenRouterFormat;
  inputMicros?: number;
  outputMicros?: number;
}
export interface Answer {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costMicros?: number;
  model?: string;
  invalidModelLabel?: true;
  provider?: string;
  requestId?: string;
  serverTools?: "reported"|"unverified";
}
type ObjectMap = Record<string, unknown>;
function obj(x: unknown): ObjectMap {
  return x !== null && typeof x === "object" && !Array.isArray(x) ? x as ObjectMap : {};
}
function usageFields(body: ObjectMap) {
  if (body.usage != null && (typeof body.usage !== "object" || Array.isArray(body.usage))) incomplete();
  return obj(body.usage);
}
function requireStop(reason: unknown, expected: string) {
  if (reason === "length" || reason === "max_tokens") throw new ModelContextError("model_output");
  if (reason === "model_context_window_exceeded") throw new ModelContextError("model_input");
  if (reason !== expected) incomplete();
}
function checkAssistant(message: ObjectMap, expectTool = false) {
  if (message.error != null || (message.role !== undefined && message.role !== "assistant") ||
      (message.refusal != null && message.refusal !== "") || message.function_call != null ||
      (!expectTool && message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length))) incomplete();
}
function label(x: unknown) {
  return typeof x === "string" && /^[a-z0-9./_:@+ -]{1,200}$/i.test(x) ? x : undefined;
}
function text(x: unknown): string {
  if (typeof x !== "string" || !x.trim() || x.length > 900_000 || /[\u0000\uD800-\uDFFF]/u.test(x)) incomplete();
  return x;
}
export type ModelReceipt = Omit<Answer, "text">;
type Adapter = {
  endpoint?: string;
  path: string;
  catalog: string;
  headers: (key: string) => Record<string,string>;
  request: (c: ProviderConfig, messages: PreparedMessage[]) => ObjectMap;
  receipt: (body: ObjectMap) => ModelReceipt;
  parse: (body: ObjectMap, recordUsage?: (receipt: ModelReceipt) => void) => Answer;
};
function bearer(key: string): Record<string,string> {
  return key ? { authorization: "Bearer " + key } : {};
}
function parseAnswer(
  receipt: (body: ObjectMap) => ModelReceipt,
  content: (body: ObjectMap) => string,
): Pick<Adapter, "receipt" | "parse"> {
  const parse: Adapter["parse"] = (body, recordUsage) => {
    // A valid usage receipt may accompany a truncated or refused answer.
    const usage = receipt(body);
    recordUsage?.(usage);
    if (usage.serverTools) throw new Error(usage.serverTools==="reported"
      ? "Провайдер сообщил о серверных инструментах в текстовом вызове"
      : "Провайдер вернул непроверяемые сведения о серверных инструментах");
    if (body.error != null) incomplete();
    return { ...usage, text: content(body),
      ...(Object.hasOwn(body,"model") && !usage.model ? {invalidModelLabel:true as const} : {}) };
  };
  return { receipt, parse };
}

function compatibleUsage(body: ObjectMap): ModelReceipt {
  const usage = usageFields(body);
  return {
    ...tokenUsage(reportedCount(usage, "prompt_tokens", "input_tokens"),
      reportedCount(usage, "completion_tokens", "output_tokens"), reportedCount(usage, "total_tokens")),
    model: label(body.model), provider: label(body.provider), requestId: label(body.id),
  };
}

function compatibleText(body: ObjectMap, format?:OpenRouterFormat) {
  const tool = format==="answer_tool";
  if (!Array.isArray(body.choices) || body.choices.length !== 1) incomplete();
  const first = obj(body.choices[0]);
  requireStop(first.finish_reason, tool ? "tool_calls" : "stop");
  if (first.delta != null || first.error != null) incomplete();
  if (first.native_finish_reason != null) {
    if (typeof first.native_finish_reason !== "string") incomplete();
    const native = first.native_finish_reason.trim().toLowerCase();
    if (native === "length" || native === "max_tokens" || native === "max_output_tokens") {
      throw new ModelContextError("model_output");
    }
    if (native === "model_context_window_exceeded") throw new ModelContextError("model_input");
    if (format) {
      const expected=tool ? ["tool_calls","tool_use","stop"] : ["stop","end_turn","stop_sequence","eos","eos_token"];
      if (!expected.includes(native)) incomplete();
    } else if (["error", "content_filter", "safety", "refusal", "tool_calls", "function_call", "tool_use", "pause_turn"].includes(native)) incomplete();
  }
  const message = obj(first.message);
  checkAssistant(message, tool);
  return text(format ? openRouterOutput(format,message) : message.content);
}

const compatible: Adapter = {
  path: "/chat/completions", catalog: "/models", headers: bearer,
  request: (c, messages) => ({ model: c.model, messages, stream: false, max_tokens: c.maxTokens }),
  ...parseAnswer(compatibleUsage, compatibleText),
};
export const adapters: Record<Provider, Adapter> = {
  "openai-compatible": compatible,
  openrouter: {
    ...compatible, endpoint: "https://openrouter.ai/api/v1",
    request: (c, messages) => {
      requireOpenRouterTextModel(c.model);
      const max_price=openRouterPriceLimit(c);
      return { ...compatible.request(c, messages),
        plugins:disabledOpenRouterPlugins(),
        provider: { only:[c.upstream], order:[c.upstream], data_collection:"deny", max_price,
          allow_fallbacks:false, require_parameters:true } };
    },
    ...parseAnswer(body => {
      const usage=usageFields(body);
      const serverTools=serverToolActivity(usage);
      try {
        return { ...compatibleUsage(body), costMicros: reportedCostMicros(usage), ...(serverTools && {serverTools}) };
      } catch (error) {
        if (!serverTools) throw error;
        // A malformed receipt must not lose the requirement to reconcile
        // by a statement amount. Do not publish unverified billing fields.
        return {serverTools};
      }
    }, compatibleText),
  },
  ollama: {
    headers: bearer, path: "/api/chat", catalog: "/api/tags",
    request: (c, messages) => ({ model: c.model, messages, stream: false,
      options: { num_ctx: c.contextWindow ?? DEFAULT_SERVER_WINDOW, num_predict: c.maxTokens } }),
    ...parseAnswer(body => ({
      inputTokens: reportedCount(body, "prompt_eval_count"), outputTokens: reportedCount(body, "eval_count"), model: label(body.model),
    }), body => {
      if (body.done !== true) incomplete();
      requireStop(body.done_reason, "stop");
      const message = obj(body.message);
      checkAssistant(message);
      return text(message.content);
    }),
  },
  anthropic: {
    endpoint: "https://api.anthropic.com/v1", path: "/messages", catalog: "/models",
    headers: key => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    request: (c, messages) => ({ model: c.model, system: messages[0]!.content, messages: messages.slice(1), max_tokens: c.maxTokens }),
    ...parseAnswer(body => {
      const usage = usageFields(body);
      const input = reportedCount(usage, "input_tokens");
      const created = reportedCount(usage, "cache_creation_input_tokens") ?? 0;
      const cached = reportedCount(usage, "cache_read_input_tokens") ?? 0;
      if (input === undefined && (cached > 0 || created > 0)) incomplete();
      return { inputTokens: input === undefined ? undefined : checkedCount(input + created + cached),
        outputTokens: reportedCount(usage, "output_tokens"), requestId: label(body.id), model: label(body.model) };
    }, body => {
      if (!Array.isArray(body.content)) incomplete();
      requireStop(body.stop_reason, "end_turn");
      checkAssistant(body);
      const blocks = body.content.map(obj);
      if (blocks.some(block => block.type !== "text")) incomplete();
      return text(blocks.map(block => text(block.text)).join("\n"));
    }),
  },
};

export function isLocal(endpoint: string) {
  return ["127.0.0.1", "[::1]", "localhost"].includes(new URL(endpoint).hostname);
}
export function approvedEndpoint(provider: Provider, value: string, allowlist: string[]): string {
  if (!Object.hasOwn(adapters, provider)) throw new Error("Неизвестный провайдер");
  const fixed = adapters[provider].endpoint;
  const endpoint = modelEndpoint(value || fixed);
  if (fixed && fixed !== endpoint) throw new Error("Адрес этого провайдера фиксирован");
  if (!allowlist.includes(endpoint)) throw new Error("Адрес не разрешён в AGAT_MODEL_ENDPOINTS");
  requireOpenRouterAdapter(provider,endpoint);
  if (!isLocal(endpoint) && new URL(endpoint).protocol !== "https:") throw new Error("Для внешнего адреса требуется HTTPS");
  return endpoint;
}
function generationPayload(c: ProviderConfig, messages: PreparedMessage[], parameters: ObjectMap) {
  const payload: ObjectMap={...adapters[c.provider].request(c,messages),...parameters};
  const body=JSON.stringify(payload);
  const budget=generationBudget(body,messages.length,c.maxTokens,c.contextWindow);
  return {body,budget,route:c.provider==="openrouter" ? payload.provider : undefined};
}

// A preview has no decoder, payload, headers or authority to send a request.
export function previewGenerationBudget(c: ProviderConfig, messages: PreparedMessage[]) {
  return generationPayload(c,messages,c.answerFormat ? answerParameters(c.answerFormat) : {}).budget;
}

export function prepareGeneration(c: ProviderConfig, messages: PreparedMessage[], output?: OpenRouterOutput) {
  if (c.answerFormat!==undefined && c.answerFormat!==output?.format) {
    throw new Error("Не подтверждён формат ответа подключения");
  }
  const adapter=adapters[c.provider];
  const parameters=output===undefined ? {} : outputParameters(c,output);
  const payload=generationPayload(c,messages,parameters);
  // Bind the decoder to the exact output format included in the budgeted body.
  const format=output?.format;
  const parse=format===undefined ? adapter.parse
    : parseAnswer(adapter.receipt, data=>compatibleText(data,format)).parse;
  return { ...payload, parse };
}

export type CatalogRequest = null | {catalog:"endpoints"};
export async function providerRequest(c: ProviderConfig, key: string, request: string | CatalogRequest,
  beforeSend: () => void, signal: AbortSignal, recordFailure?: (usage: ModelReceipt) => void,
  dispatch?: (start: () => void) => void, onRequestCreated?: () => void) {
  const adapter = adapters[c.provider];
  const body = typeof request==="string" ? request : null;
  const path = request && typeof request!=="string" ? openRouterEndpointsPath(c) : body ? adapter.path : adapter.catalog;
  let response;
  try {
    response = await a2aHttpRequest(c.endpoint + path, {
      method: body ? "POST" : "GET", signal, beforeSend, dispatch, onRequestCreated,
      headers: { accept: "application/json", "content-type": "application/json", ...adapter.headers(key) },
      body: body ?? undefined,
    }, { allowLoopback: isLocal(c.endpoint), timeoutMs: 60000, maxResponseBytes: 8 * 1024 * 1024 });
  } catch (error) {
    if (signal.aborted) throw ModelProviderError.network(signal.reason?.name==="TimeoutError" ? "timeout" : "aborted");
    if (error instanceof A2ATransportError) throw ModelProviderError.network(
      error.message==="Timeout outbound A2A" ? "timeout" : "transport");
    throw error;
  }
  const decode = () => {
    const raw=parseModelJson(response.body,body!==null);
    const data=obj(raw);
    if (body && c.provider==="openrouter" && data!==raw) incomplete();
    return data;
  };
  const uncertainTools = () => {
    if (body && recordFailure && c.provider==="openrouter" && hasServerToolMarker(response.body)) {
      recordFailure({serverTools:"unverified"});
    }
  };
  if (response.status < 200 || response.status >= 300) {
    // A complete error response may still carry billable usage. Read only
    // the receipt through the same decoder as a successful generation.
    let routerError:unknown;
    if ((body && recordFailure || c.provider==="openrouter" && response.status===402)
      && response.status >= 400 && response.status < 600 && !isPartialResponse(response)
      && !(key && response.body.includes(Buffer.from(key)))) {
      try {
        const data=decode();
        if (c.provider==="openrouter") routerError=data.error;
        if (body && recordFailure) recordFailure(adapter.receipt(data));
      } catch { uncertainTools(); }
    } else uncertainTools();
    throw ModelProviderError.response(response.status,routerError);
  }
  let data: ObjectMap;
  try {
    if (isPartialResponse(response)) incomplete();
    data = decode();
  }
  catch (error) {
    if (body) { uncertainTools(); throw error; }
    throw new Error("Провайдер вернул некорректный каталог");
  }
  if (key && (response.body.includes(Buffer.from(key)) || (!body && containsCatalogKey(data, key)))) {
    uncertainTools();
    throw new Error("Провайдер вернул ключ в ответе");
  }
  if (data.error!=null) {
    const failure=c.provider==="openrouter" ? ModelProviderError.embedded(data.error) : null;
    if (failure) {
      if (body && recordFailure) {
        try { recordFailure(adapter.receipt(data)); }
        catch { uncertainTools(); }
      }
      throw failure;
    }
    if (!body) throw new Error("Провайдер отклонил запрос");
  }
  // Keep a valid provider diagnostic even if the receipt in the same
  // envelope is unreadable. No field from such a receipt can settle a hold.
  if (body && c.provider==="openrouter") {
    try { usageFields(data); }
    catch (error) { uncertainTools(); throw error; }
  }
  return data;
}
// JSON escapes can hide a reflected credential from a raw byte comparison.
// Traverse iteratively because even a small catalog may contain deep metadata.
function containsCatalogKey(data: ObjectMap, key: string) {
  const stack: unknown[] = [data];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === "string" && value.includes(key)) return true;
    if (value && typeof value === "object") {
      for (const field in value) {
        if (!Object.hasOwn(value, field)) continue;
        if (field.includes(key)) return true;
        stack.push((value as ObjectMap)[field]);
      }
    }
  }
  return false;
}

type CatalogModel = {
  id:string;
  tools:boolean;
  structured:boolean;
  openRouter?:ReturnType<typeof openRouterCatalogEntry>;
};

export function modelCatalog(c: ProviderConfig, body: ObjectMap, observedAt = new Date().toISOString()) {
  const entries = c.provider === "ollama" ? body.models : body.data;
  if (!Array.isArray(entries)) throw new Error("Некорректный каталог моделей");
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  let partial = entries.length > 5000 || body.has_more === true;
  for (const raw of entries.slice(0, 5000)) {
    const entry = obj(raw);
    const id = label(c.provider === "openrouter" ? entry.id : entry.id ?? entry.name);
    if (!id || !id.trim() || (c.provider === "openrouter" && id.trim() !== id)) { partial = true; continue; }
    if (c.provider === "openrouter") {
      if (seen.has(id)) throw new Error("Повторяющийся идентификатор модели в каталоге");
      seen.add(id);
      const openRouter = openRouterCatalogEntry(entry, observedAt);
      models.push({id, tools:openRouter.capabilities.tools === true,
        structured:openRouter.capabilities.structuredOutputs === true, openRouter});
    } else {
      const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : [];
      models.push({id, tools:params.includes("tools"), structured:params.includes("structured_outputs")});
    }
  }
  return {models, partial, observedAt};
}
