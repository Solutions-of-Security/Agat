import { bridgeCatalogText, isolatedCallText, sandboxText } from "./sandbox-messages.js";
import { MCP_DATA_DENIED } from "./mcp-http-arguments.js";

// The SDK may include response bodies, headers or schema values in an
// exception. Only fixed local text may cross the HTTP adapter boundary.
const diagnostics = {
  connector: "Несовместимый контракт адаптера MCP. Проверьте версию, настройки подключения и каталог.",
  call: "Не удалось подтвердить результат HTTP-вызова MCP",
  callLimit: "Ответ HTTP-инструмента MCP превышает лимит размера",
  deadline: "Истекло время ожидания HTTP-операции MCP",
  toolScope: "Scope credentials не разрешает вызов инструмента MCP",
  riskScope: "Scope credentials не разрешает класс риска инструмента MCP",
  data: MCP_DATA_DENIED,
  permission: "Передача данных серверам MCP по HTTP запрещена в этом проекте",
  revision: "Разрешение проекта изменилось. Обновите настройки и подтвердите заново.",
  policy: "Проверьте настройки передачи данных проекта",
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
  credentialUnavailable: "Реквизиты MCP недоступны. Проверьте настройки подключения.",
  credentials: "Тип credentials MCP-сервера не поддерживается",
} as const;

export class McpDiagnosticError extends Error {
  constructor(code: keyof typeof diagnostics) {
    super(diagnostics[code]);
  }
}

const allowedDiagnostics = new Set<string>(Object.values(diagnostics));

// Existing databases may contain free-form upstream errors.
export function httpCatalogDiagnostic(message: unknown): string {
  return typeof message === "string" && allowedDiagnostics.has(message) ? message : diagnostics.sync;
}

export function httpToolDiagnostic(message: unknown): string {
  return typeof message === "string" && allowedDiagnostics.has(message) ? message : diagnostics.call;
}

// Kubernetes status objects and custom adapters can carry request data in
// their errors. Only exact local messages may leave the isolated adapter.
const sandboxCatalogFailure = "Не удалось подтвердить каталог изолированного инструмента MCP. Проверьте исполнителя и повторите синхронизацию.";
const sandboxCallFailure = "Результат изолированного вызова MCP неизвестен. Проверьте состояние задания перед повтором.";
const sandboxCommon = [
  diagnostics.connector, diagnostics.settings, diagnostics.emergency, diagnostics.credentialUnavailable, diagnostics.credentials,
  diagnostics.toolScope, diagnostics.riskScope, diagnostics.scope, diagnostics.namespace, ...Object.values(sandboxText),
];
const sandboxCatalogMessages = new Set<string>([...sandboxCommon, ...Object.values(bridgeCatalogText)]);
const sandboxCallMessages = new Set<string>([...sandboxCommon, ...Object.values(isolatedCallText)]);

export function sandboxCatalogDiagnostic(message: unknown): string {
  return typeof message === "string" && sandboxCatalogMessages.has(message) ? message : sandboxCatalogFailure;
}

export function sandboxToolDiagnostic(message: unknown): string {
  return typeof message === "string" && sandboxCallMessages.has(message) ? message : sandboxCallFailure;
}

export function adapterMessage(error: unknown): string | null {
  // Even the message property can be supplied by an external adapter.
  try {
    const message = error instanceof Error ? error.message : null;
    return typeof message === "string" ? message : null;
  } catch { return null; }
}

// Only failed executions can carry an upstream exception. Other states
// have local reasons, including policy decisions and operator rejections.
export function storedMcpError(row: { transport?: unknown; status?: unknown; error?: unknown }): string | null {
  if (typeof row.error !== "string") return null;
  if (row.status !== "failed") return row.error;
  return row.transport === "container" || row.transport === "wasi"
    ? sandboxToolDiagnostic(row.error) : httpToolDiagnostic(row.error);
}

// Older events copied arbitrary exception text and omitted the transport.
// Keep those rows intact while filtering their public projection.
export function mcpEventData(type: unknown, data: Record<string, unknown> | null, linkedTransport?: unknown): Record<string, unknown> | null {
  if (!data || !Object.hasOwn(data, "error")) return data;
  const transport = data.transport ?? linkedTransport;
  const isolated = transport === "wasi" || transport === "container";
  if (type === "mcp.call.failed") return { ...data, error: isolated ? sandboxToolDiagnostic(data.error) : httpToolDiagnostic(data.error) };
  if (type === "mcp.catalog.failed") return { ...data, error: isolated ? sandboxCatalogDiagnostic(data.error) : httpCatalogDiagnostic(data.error) };
  return data;
}
