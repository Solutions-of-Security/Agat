import { a2aHttpRequest, A2ATransportError } from "./a2a-transport.js";
import { modelEndpoint, type PreparedMessage } from "./data-policy.js";

export type Provider = "ollama" | "openai-compatible" | "openrouter" | "anthropic";
export interface ProviderConfig {
  provider: Provider;
  endpoint: string;
  model: string;
  upstream: string;
  maxTokens: number;
}
export interface Answer {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  costMicros?: number;
  model?: string;
  provider?: string;
  requestId?: string;
}
type ObjectMap = Record<string, unknown>;
function obj(x: unknown): ObjectMap {
  return x !== null && typeof x === "object" && !Array.isArray(x) ? x as ObjectMap : {};
}
function count(n: unknown) {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}
function label(x: unknown) {
  return typeof x === "string" && /^[a-z0-9./_:@+ -]{1,200}$/i.test(x) ? x : undefined;
}
function text(x: unknown): string {
  if (typeof x !== "string" || !x.trim() || x.length > 900000) throw new Error("Провайдер не вернул полный текст");
  return x;
}
type Adapter = {
  endpoint?: string;
  path: string;
  catalog: string;
  headers: (key: string) => Record<string,string>;
  request: (c: ProviderConfig, messages: PreparedMessage[]) => ObjectMap;
  parse: (body: ObjectMap) => Answer;
};
function bearer(key: string): Record<string,string> {
  return key ? { authorization: "Bearer " + key } : {};
}
const compatible: Adapter = {
  path: "/chat/completions", catalog: "/models", headers: bearer,
  request: (c, messages) => ({ model: c.model, messages, stream: false, max_tokens: c.maxTokens }),
  parse: body => {
    const first = obj(Array.isArray(body.choices) && body.choices[0]);
    if (first.finish_reason !== "stop") throw new Error("Неполный ответ или неподдерживаемый вызов инструмента");
    const usage = obj(body.usage);
    return { text: text(obj(first.message).content), inputTokens: count(usage.prompt_tokens), outputTokens: count(usage.completion_tokens),
      model: label(body.model), provider: label(body.provider), requestId: label(body.id) };
  }
};
export const adapters: Record<Provider, Adapter> = {
  "openai-compatible": compatible,
  openrouter: {
    ...compatible, endpoint: "https://openrouter.ai/api/v1",
    request: (c, messages) => ({ ...compatible.request(c, messages),
      provider: { only: [c.upstream], order: [c.upstream], data_collection: "deny", allow_fallbacks: false, require_parameters: true } }),
    parse: body => {
      const cost = obj(body.usage).cost;
      return { ...compatible.parse(body), costMicros: typeof cost === "number" ? count(Math.ceil(cost * 1e6)) : undefined };
    }
  },
  ollama: {
    headers: bearer, path: "/api/chat", catalog: "/api/tags",
    request: (c, messages) => ({ model: c.model, messages, stream: false, options: { num_predict: c.maxTokens } }),
    parse: body => {
      if (body.done !== true || body.done_reason && body.done_reason !== "stop") throw new Error("Ollama не завершила ответ");
      return { text: text(obj(body.message).content), inputTokens: count(body.prompt_eval_count),
        outputTokens: count(body.eval_count), model: label(body.model) };
    }
  },
  anthropic: {
    endpoint: "https://api.anthropic.com/v1", path: "/messages", catalog: "/models",
    headers: key => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    request: (c, messages) => ({ model: c.model, system: messages[0]!.content, messages: messages.slice(1), max_tokens: c.maxTokens }),
    parse: body => {
      if (body.stop_reason !== "end_turn" || !Array.isArray(body.content)) throw new Error("Anthropic не завершил ответ");
      const usage = obj(body.usage);
      return { text: text(body.content.map(obj).filter(b => b.type === "text").map(b=>text(b.text)).join("\n")),
        inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens), requestId: label(body.id), model: label(body.model) };
    }
  }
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
  if (!isLocal(endpoint) && new URL(endpoint).protocol !== "https:") throw new Error("Для внешнего адреса требуется HTTPS");
  return endpoint;
}
export async function providerRequest(c: ProviderConfig, key: string, messages: PreparedMessage[] | null,
  beforeSend: () => void, signal: AbortSignal) {
  const adapter = adapters[c.provider];
  let response;
  try {
    response = await a2aHttpRequest(c.endpoint + (messages ? adapter.path : adapter.catalog), {
      method: messages ? "POST" : "GET", signal, beforeSend,
      headers: { accept: "application/json", "content-type": "application/json", ...adapter.headers(key) },
      body: messages ? JSON.stringify(adapter.request(c, messages)) : undefined,
    }, { allowLoopback: isLocal(c.endpoint), timeoutMs: 60000, maxResponseBytes: 8 * 1024 * 1024 });
  } catch (error) {
    if (signal.aborted) throw new Error("Вызов прерван или истекло время ожидания");
    if (error instanceof A2ATransportError) throw new Error(error.message.includes("Timeout") ? "Таймаут модели" : "Транспорт модели недоступен");
    throw error;
  }
  if (response.status < 200 || response.status >= 300) {
    const reasons: Record<number,string> = { 401:"неверный ключ", 402:"квота исчерпана", 403:"доступ запрещён", 429:"лимит запросов", 408:"таймаут", 504:"таймаут" };
    throw new Error("Провайдер HTTP " + response.status + " — " + (reasons[response.status] ?? "ошибка запроса"));
  }
  let data: ObjectMap;
  try { data = obj(JSON.parse(response.body.toString("utf8"))); }
  catch { throw new Error("Провайдер вернул некорректный JSON"); }
  if (data.error) throw new Error("Провайдер отклонил запрос");
  if (key && response.body.includes(Buffer.from(key))) throw new Error("Провайдер вернул ключ в ответе");
  return data;
}
export function modelCatalog(c: ProviderConfig, body: ObjectMap) {
  const models = c.provider === "ollama" ? body.models : body.data;
  if (!Array.isArray(models)) throw new Error("Некорректный каталог моделей");
  return models.slice(0, 5000).map(obj).flatMap(entry => {
    const id = label(entry.id ?? entry.name);
    const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : [];
    return id ? [{ id, tools: params.includes("tools"), structured: params.includes("structured_outputs") }] : [];
  });
}
