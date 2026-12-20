import { createRequire } from "node:module";
import { createParser } from "eventsource-parser";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { hasStdioProbe, isManagedStdio } from "./managed-stdio.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { McpCatalogTool, McpIsolatedToolDefinition, McpSandboxSummary } from "./types.js";

// The SDK may include response bodies, headers or schema values in an
// exception. Only fixed local text may cross the HTTP catalog boundary.
const diagnostics = {
  parameterHeader: "Недопустимое объявление x-mcp-header в схеме инструмента MCP",
  name: "Имя инструмента MCP должно содержать до 256 символов без управляющих знаков",
  description: "Описание инструмента MCP должно быть строкой до 8000 единиц UTF-16 без повреждённых символов",
  number: "Некорректное число в описании инструмента MCP",
  invalidText: "Определение инструмента MCP содержит повреждённые символы",
  inputObject: "Для инструмента MCP обязательна входная схема с type object",
  inputProperties: "Поле properties входной схемы MCP должно быть объектом",
  required: "Поле required входной схемы MCP должно быть списком уникальных строк",
  inputSchema: "Некорректная входная схема MCP",
  outputSchema: "Некорректная выходная схема MCP",
  annotations: "Некорректные аннотации инструмента MCP",
  execution: "Некорректный режим исполнения инструмента MCP",
  taskRequired: "Инструменту MCP необходим неподдерживаемый режим задач",
  unknownMode: "Неизвестный режим исполнения инструмента MCP",
  title: "Некорректный заголовок инструмента MCP",
  wire: "Некорректный UTF-8 или JSON каталога MCP",
  duplicate: "Каталог MCP содержит повторяющееся имя инструмента",
  longTitle: "Заголовок инструмента MCP должен быть строкой до 200 единиц UTF-16",
  collision: "Коллизия public tool name в каталоге MCP",
  oversized: "Ответ каталога MCP превышает лимит размера",
  changed: "Каталог MCP изменился во время синхронизации",
  incomplete: "SDK вернул неполный каталог MCP",
  discover: "Не удалось согласовать протокол с HTTP-сервером MCP",
  list: "Не удалось получить список инструментов HTTP-сервера MCP",
  sync: "Ошибка синхронизации MCP",
  settings: "MCP-сервер удалён или изменён во время синхронизации",
  staleServer: "MCP-сервер удалён или изменён во время операции",
  rotated: "Ключ MCP изменён или недоступен",
  emergency: "MCP emergency-deny",
  scope: "Scope credentials MCP истёк",
  namespace: "Scope credentials не разрешает MCP namespace",
  key: "API key MCP-сервера отсутствует",
  header: "HTTP header credentials MCP-сервера неполны",
  reserved: "Этот HTTP-заголовок управляется MCP gateway и не может быть credentials",
  credentials: "Тип credentials MCP-сервера не поддерживается",
} as const;

export class McpCatalogError extends Error {
  constructor(code: keyof typeof diagnostics) {
    super(diagnostics[code]);
  }
}

const allowedDiagnostics = new Set<string>(Object.values(diagnostics));

// Existing databases may contain free-form upstream errors.
export function httpCatalogDiagnostic(message: unknown): string {
  return typeof message === "string" && allowedDiagnostics.has(message) ? message : diagnostics.sync;
}

const descriptionLimit = 8_000;
// v1 discarded execution.taskSupport before caching HTTP tools.
const previousFormat = "complete.v1";
const format = "complete.v2";
export const catalogPrefix = '[{"catalogFormat":"' + format + '",';

export function assertToolName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !name.trim() || name.length > 256 || /[\u0000-\u001F\u007F-\u009F\uD800-\uDFFF]/u.test(name)) {
    throw new McpCatalogError("name");
  }
}

export function toolDescription(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > descriptionLimit || /[\uD800-\uDFFF]/u.test(value)) {
    throw new McpCatalogError("description");
  }
  return value;
}

// Validate the schema as data. Never compile a remote tool's regexes, references or code.
const draft7 = new Ajv({ validateFormats: false });
const draft2019 = new Ajv2019({ validateFormats: false });
const draft2020 = new Ajv2020({ validateFormats: false });

// The gateway accepts the four dialects of the pinned MCP client. Map
// aliases for local meta-validation only. Do not let Ajv select a fallback
// for an empty or unknown URI and never rewrite the catalog or its digest.
draft7.addMetaSchema(createRequire(import.meta.url)("ajv/dist/refs/json-schema-draft-06.json"));
const dialects = [
  ["https://json-schema.org/draft/2020-12/schema", draft2020],
  ["https://json-schema.org/draft/2019-09/schema", draft2019],
  ["http://json-schema.org/draft-07/schema", draft7],
  ["http://json-schema.org/draft-06/schema", draft7],
] as const;

function validSchema(schema: Record<string, unknown>): boolean {
  try {
    if (schema.$schema === undefined) return draft2020.validateSchema(schema) === true;
    if (typeof schema.$schema !== "string") return false;
    const declared = schema.$schema.replace(/#$/, "").replace(/^http:/, "https:");
    for (const [uri, validator] of dialects) {
      if (declared === uri.replace(/^http:/, "https:")) {
        return validator.validateSchema({ ...schema, $schema: uri }) === true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function assertCatalogText(value: unknown): void {
  if (typeof value === "number" && !Number.isFinite(value)) throw new McpCatalogError("number");
  if (typeof value === "string" && /[\uD800-\uDFFF]/u.test(value)) {
    throw new McpCatalogError("invalidText");
  }
  if (value && typeof value === "object") {
    for (const [key, part] of Object.entries(value)) {
      assertCatalogText(key);
      assertCatalogText(part);
    }
  }
}

export function toolInputSchema(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || (value as { type?: unknown }).type !== "object") {
    throw new McpCatalogError("inputObject");
  }
  const schema = value as Record<string, unknown>;
  if (schema.properties !== undefined && (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties))) {
    throw new McpCatalogError("inputProperties");
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) ||
    !schema.required.every((key) => typeof key === "string") || new Set(schema.required).size !== schema.required.length)) {
    throw new McpCatalogError("required");
  }
  assertCatalogText(schema);
  if (!validSchema(schema)) throw new McpCatalogError("inputSchema");
  return schema;
}

function catalogObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// The MCP SDK also accepts output schemas with a non-object root.
// Validate the declaration against its meta-schema, not a generated result.
export function toolOutputSchema(value: unknown): Record<string, unknown> {
  if (!catalogObject(value) || !validSchema(value)) throw new McpCatalogError("outputSchema");
  assertCatalogText(value);
  return value;
}

export function toolAnnotations(value: unknown): Record<string, unknown> {
  if (!catalogObject(value)
      || (value.title !== undefined && typeof value.title !== "string")
      || ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"].some(
        key => value[key] !== undefined && typeof value[key] !== "boolean")) {
    throw new McpCatalogError("annotations");
  }
  assertCatalogText(value);
  return value;
}

// The gateway only dispatches a regular tools/call. Approval and local
// scheduling never start, poll or cancel an upstream MCP task.
export function requireDirectExecution(tool: object): void {
  if (!("execution" in tool) || tool.execution === undefined) return;
  if (!catalogObject(tool.execution)) throw new McpCatalogError("execution");
  const mode = tool.execution.taskSupport;
  if (mode === "required") throw new McpCatalogError("taskRequired");
  if (mode !== undefined && mode !== "forbidden" && mode !== "optional") {
    throw new McpCatalogError("unknownMode");
  }
}

function checkStoredTool(tool: McpIsolatedToolDefinition): void {
  requireDirectExecution(tool);
  assertToolName(tool.name);
  if (tool.title != null && (typeof tool.title !== "string" || tool.title.length > 200)) {
    throw new McpCatalogError("title");
  }
  assertCatalogText(tool.title);
  toolDescription(tool.description);
  toolInputSchema(tool.inputSchema);
  if (tool.outputSchema != null) toolOutputSchema(tool.outputSchema);
  if (tool.annotations != null) toolAnnotations(tool.annotations);
}

// Keep the array envelope. Older coordinators require their own refresh.
export function encodeMcpCatalog(tools: readonly McpCatalogTool[]): string {
  return JSON.stringify(tools.map((tool) => {
    checkStoredTool(tool);
    return { catalogFormat: format, ...tool };
  }));
}

export function readMcpCatalog(raw: unknown, transport: unknown, profile?: McpSandboxSummary | null): { tools: McpCatalogTool[]; issue?: string } {
  const http = transport === "http";
  const issue = http
    ? "Чтобы проверить режим вызова, описания, схемы и аннотации инструментов, обновите каталог MCP."
    : "Проверьте описание, входную и выходную схемы, аннотации. Задайте определение изолированного инструмента заново.";
  try {
    if (!http && (!profile || (profile.tool.description?.length === descriptionLimit && !profile.verifiedFullDescription))) {
      return { tools: [], issue };
    }
    if (!http && profile) checkStoredTool(profile.tool);
    const entries = parseStrictJsonText(String(raw)) as Array<McpCatalogTool & { catalogFormat?: string }>;
    if (!Array.isArray(entries)) return { tools: [], issue };
    const tools: McpCatalogTool[] = [];
    for (const { catalogFormat, ...tool } of entries) {
      if (http && catalogFormat !== format) return { tools: [], issue };
      if (!http && catalogFormat !== previousFormat && catalogFormat !== format &&
          tool.description.length >= descriptionLimit) return { tools: [], issue };
      checkStoredTool(tool);
      if (http) checkHttpParameterHeaders(tool.inputSchema);
      tools.push(tool);
    }
    // A stale probe needs a fresh handshake, not a tool-definition edit.
    if (!http && profile && isManagedStdio(profile) &&
        (tools.length !== 1 || !hasStdioProbe(profile, tools[0]!))) {
      return { tools: [] };
    }
    return { tools };
  } catch {
    return { tools: [], issue };
  }
}

// Mirror the pinned client's HTTP parameter validation before it can
// interpolate a tool name or schema data into a process-wide warning.
// Examples, enum values and defaults are data, not subschemas.
const indirectSchemas = [
  "items", "prefixItems", "contains", "additionalProperties", "unevaluatedProperties",
  "unevaluatedItems", "propertyNames", "oneOf", "anyOf", "allOf", "not", "if", "then", "else",
];
const schemaMaps = ["patternProperties", "dependentSchemas", "$defs", "definitions"];
const headerTypes = new Set(["string", "integer", "number", "boolean"]);
const headerToken = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function checkHttpParameterHeaders(inputSchema: unknown): void {
  const names = new Set<string>();
  const pending: [unknown, "root" | "property" | "indirect"][] = [[inputSchema, "root"]];
  while (pending.length) {
    const [schema, position] = pending.pop()!;
    if (!catalogObject(schema)) continue;
    if (Object.hasOwn(schema, "x-mcp-header")) {
      const name = schema["x-mcp-header"];
      if (position !== "property" || typeof name !== "string" || !headerToken.test(name) ||
          typeof schema.type !== "string" || !headerTypes.has(schema.type) || names.has(name.toLowerCase())) {
        throw new McpCatalogError("parameterHeader");
      }
      names.add(name.toLowerCase());
    }
    if (schema.properties && typeof schema.properties === "object") {
      for (const field of Object.values(schema.properties)) {
        pending.push([field, position === "indirect" ? "indirect" : "property"]);
      }
    }
    for (const key of schemaMaps) {
      const map = schema[key];
      if (map && typeof map === "object") for (const child of Object.values(map)) pending.push([child, "indirect"]);
    }
    for (const key of indirectSchemas) {
      const value = schema[key];
      if (Array.isArray(value)) {
        for (const child of value) pending.push([child, "indirect"]);
      } else if (catalogObject(value)) pending.push([value, "indirect"]);
    }
  }
}

function checkCatalogMessage(text: string): void {
  const payload = parseStrictJsonText(text);
  // For this protocol revision the SDK removes execution from tools/list.
  // Inspect each original page, including a result inside a JSON-RPC batch.
  for (const message of Array.isArray(payload) ? payload : [payload]) {
    if (!catalogObject(message) || !catalogObject(message.result) || !Array.isArray(message.result.tools)) continue;
    for (const tool of message.result.tools) {
      if (!catalogObject(tool)) continue;
      requireDirectExecution(tool);
      checkHttpParameterHeaders(tool.inputSchema);
    }
  }
}

// Observe the same SSE frames as the SDK before it can collapse duplicate
// JSON keys. Keep streaming notifications and priming events intact.
export function checkMcpCatalogStream(contentType: string | null, abort: AbortController) {
  const media = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const events = media === "text/event-stream" ? createParser({
    onEvent({ event, data }) {
      if ((!event || event === "message") && data) checkCatalogMessage(data);
    },
  }) : null;
  let json = "";
  return (chunk?: Uint8Array) => {
    try {
      const text = decoder.decode(chunk, { stream: chunk !== undefined });
      if (events) {
        if (text) events.feed(text);
      } else if (media === "application/json") {
        json += text;
        if (chunk === undefined) checkCatalogMessage(json);
      }
    } catch (cause) {
      // A broken SSE response must not be resumed after a priming event.
      // Keep all upstream data and JSON parser excerpts out of diagnostics.
      const error = cause instanceof McpCatalogError ? cause : new McpCatalogError("wire");
      abort.abort(error);
      throw error;
    }
  };
}
