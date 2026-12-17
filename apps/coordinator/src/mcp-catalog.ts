import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { McpCatalogTool, McpSandboxSummary } from "./types.js";

const descriptionLimit = 8_000;
const format = "complete.v1";
export const catalogPrefix = '[{"catalogFormat":"' + format + '",';

export function assertToolName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !name.trim() || name.length > 256 || /[\u0000-\u001F\u007F-\u009F\uD800-\uDFFF]/u.test(name)) {
    throw new Error("Имя инструмента MCP должно содержать до 256 символов без управляющих знаков");
  }
}

export function toolDescription(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > descriptionLimit || /[\uD800-\uDFFF]/u.test(value)) {
    throw new Error("Описание инструмента MCP должно быть строкой до 8000 единиц UTF-16 без повреждённых символов");
  }
  return value;
}

// Validate the schema as data. Never compile a remote tool's regexes, references or code.
const draft7 = new Ajv({ validateFormats: false });
const draft2019 = new Ajv2019({ validateFormats: false });
const draft2020 = new Ajv2020({ validateFormats: false });

function validSchema(schema: Record<string, unknown>): boolean {
  try {
    const dialect = typeof schema.$schema === "string" ? schema.$schema.replace(/#$/, "") : schema.$schema;
    const validator = dialect === undefined || dialect === "https://json-schema.org/draft/2020-12/schema"
      ? draft2020 : dialect === "https://json-schema.org/draft/2019-09/schema" ? draft2019 : draft7;
    const normalized = dialect === "https://json-schema.org/draft-07/schema" ? "http://json-schema.org/draft-07/schema" : dialect;
    return validator.validateSchema(normalized === schema.$schema ? schema : { ...schema, $schema: normalized }) === true;
  } catch {
    return false;
  }
}

export function assertCatalogText(value: unknown): void {
  if (typeof value === "string" && /[\uD800-\uDFFF]/u.test(value)) {
    throw new Error("Определение инструмента MCP содержит повреждённые символы");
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
    throw new Error("Для инструмента MCP обязательна входная схема с type object");
  }
  const schema = value as Record<string, unknown>;
  if (schema.properties !== undefined && (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties))) {
    throw new Error("Поле properties входной схемы MCP должно быть объектом");
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) ||
    !schema.required.every((key) => typeof key === "string") || new Set(schema.required).size !== schema.required.length)) {
    throw new Error("Поле required входной схемы MCP должно быть списком уникальных строк");
  }
  assertCatalogText(schema);
  if (!validSchema(schema)) throw new Error("Некорректная входная схема MCP");
  return schema;
}

// Keep the array readable by older coordinators. Never expose storage metadata to models.
export function encodeMcpCatalog(tools: readonly McpCatalogTool[]): string {
  return JSON.stringify(tools.map((tool) => {
    assertToolName(tool.name);
    toolDescription(tool.description);
    toolInputSchema(tool.inputSchema);
    return { catalogFormat: format, ...tool };
  }));
}

export function readMcpCatalog(raw: unknown, transport: unknown, profile?: McpSandboxSummary | null): { tools: McpCatalogTool[]; issue?: string } {
  const http = transport === "http";
  const issue = http
    ? "Для проверки полноты описаний и схем обновите каталог MCP."
    : "Укажите полное описание и входную схему изолированного инструмента заново.";
  try {
    if (!http && (!profile || (profile.tool.description?.length === descriptionLimit && !profile.verifiedFullDescription))) {
      return { tools: [], issue };
    }
    const entries: Array<McpCatalogTool & { catalogFormat?: string }> = JSON.parse(String(raw));
    if (!Array.isArray(entries)) return { tools: [], issue };
    const tools: McpCatalogTool[] = [];
    for (const { catalogFormat, ...tool } of entries) {
      assertToolName(tool.name);
      if (catalogFormat !== format && (http || tool.description.length >= descriptionLimit)) return { tools: [], issue };
      toolDescription(tool.description);
      toolInputSchema(tool.inputSchema);
      tools.push(tool);
    }
    return { tools };
  } catch {
    return { tools: [], issue };
  }
}
