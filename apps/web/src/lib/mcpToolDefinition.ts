import { parseStrictJsonText } from "../../../coordinator/src/strict-json";

type Risk = "destructive" | "read" | "write" | "unknown";
type Fields = Record<string, unknown>;

export function sandboxJson(text: string, field: string): unknown {
  try {
    return parseStrictJsonText(text, "round-trip");
  } catch (error) {
    if (error instanceof RangeError) throw new Error(`${field}. Число нельзя сохранить без потери точности.`);
    throw new Error(`${field}. Проверьте синтаксис JSON и убедитесь, что имена полей не повторяются.`);
  }
}

function objectField(text: string, field: string): Fields {
  const value = sandboxJson(text, field);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field}. Нужен объект JSON.`);
  return value as Fields;
}

export function readSchema(text: string, kind: "input" | "output"): Fields {
  const schema = objectField(text, kind === "input" ? "Входная схема" : "Выходная схема");
  if (kind === "input" && schema.type !== "object") throw new Error("Укажите во входной схеме тип object.");
  return schema;
}

export function readAnnotations(text: string): Fields | null {
  if (!text.trim()) return null;
  const value = objectField(text, "Аннотации");
  if (value.title !== undefined && typeof value.title !== "string") throw new Error("В аннотациях title должен быть строкой.");
  for (const key of ["destructiveHint", "readOnlyHint", "idempotentHint", "openWorldHint"]) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      throw new Error(`Для ${key} укажите true или false без кавычек.`);
    }
  }
  return value;
}

export function annotationRisk(text: string): Risk | "invalid" {
  try {
    const value = readAnnotations(text);
    if (value?.destructiveHint === true) return "destructive";
    if (value?.readOnlyHint === true) return "read";
    if (value?.idempotentHint === true) return "write";
    return "unknown";
  } catch {
    return "invalid";
  }
}

export function setAnnotationRisk(text: string, risk: Risk): string {
  const annotations = readAnnotations(text) ?? {};
  delete annotations.destructiveHint;
  delete annotations.readOnlyHint;
  delete annotations.idempotentHint;
  if (risk === "destructive") annotations.destructiveHint = true;
  if (risk === "read") annotations.readOnlyHint = true;
  if (risk === "write") annotations.idempotentHint = true;
  return JSON.stringify(annotations, null, 2);
}
