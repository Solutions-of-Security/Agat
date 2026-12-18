import { parse } from "csv-parse/sync";
import { parseStrictJsonText } from "./strict-json.js";
import { checkStoredText } from "./stored-text.js";
import type { ProcessApprovalForm, ProcessFormData, ProcessFormFieldType, ProcessFormFileFormat } from "./types.js";

const FIELD_TYPES = new Set<ProcessFormFieldType>(["text", "textarea", "number", "date", "select", "checkbox", "url"]);
const FILE_FORMATS = new Set<ProcessFormFileFormat>(["txt", "md", "csv", "tsv", "json", "pdf", "docx"]);

// Supplied by the server's extraction step, never from JSON settings in the request.
export type PreparedFormFiles = ReadonlyMap<string, { format: ProcessFormFileFormat; text: string }>;
const RESERVED_IDS = new Set(["__proto__", "prototype", "constructor"]);

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field}: нужен объект`);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max: number, required = false): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string") throw new Error(`${field}: нужна строка`);
  const result = value.trim();
  if (required && !result) throw new Error(`${field}: заполните значение`);
  if (result.length > max) throw new Error(`${field}: максимум ${max} символов`);
  return result;
}

export function normalizeProcessApprovalForm(raw: unknown, strict = true, kind: "approval" | "start" = "approval"): ProcessApprovalForm {
  const form = record(raw, "Форма");
  if (!Array.isArray(form.fields) || form.fields.length > 20 || (strict && !form.fields.length)) {
    throw new Error("Форма должна содержать от 1 до 20 полей");
  }
  const ids = new Set<string>();
  const fields = form.fields.map((rawField, index) => {
    const field = record(rawField, `Поле ${index + 1}`);
    const id = text(field.id, "Ключ поля", 64, true);
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(id) || RESERVED_IDS.has(id)) throw new Error(`Недопустимый ключ поля: ${id}`);
    if (ids.has(id)) throw new Error(`Ключи полей должны быть уникальны: ${id}`);
    ids.add(id);
    const type = field.type as ProcessFormFieldType;
    let format: ProcessFormFileFormat | undefined;
    if (type === "file" && kind === "start") {
      format = field.format as ProcessFormFileFormat;
      if (!FILE_FORMATS.has(format)) throw new Error(`Поле ${id}: выберите формат файла`);
    } else if (!FIELD_TYPES.has(type)) throw new Error(`Поле ${id}: неизвестный тип`);
    if (field.required !== undefined && typeof field.required !== "boolean") throw new Error(`Поле ${id}: required должен быть boolean`);
    let options: string[] | undefined;
    if (type === "select") {
      if (!Array.isArray(field.options) || field.options.length > 50 || (strict && !field.options.length)) {
        throw new Error(`Поле ${id}: укажите от 1 до 50 вариантов`);
      }
      options = field.options.map((option) => text(option, `Поле ${id}: вариант`, 200, strict));
      if (strict && new Set(options).size !== options.length) throw new Error(`Поле ${id}: варианты должны быть уникальны`);
    }
    return {
      id, type,
      label: text(field.label, `Поле ${id}: название`, 160, strict),
      required: field.required === true,
      placeholder: text(field.placeholder, `Поле ${id}: подсказка`, 300),
      ...(options ? { options } : {}),
      ...(format ? { format } : {}),
    };
  });
  return { title: text(form.title, "Название формы", 160), description: text(form.description, "Описание формы", 2_000), fields };
}

/** Validate the transport independently of the immutable stage's form schema. */
export function parseProcessFormData(raw: unknown): ProcessFormData {
  const data = record(raw, "Ответы формы");
  if (Object.keys(data).length > 20 || JSON.stringify(data).length > 100_000) throw new Error("Ответы формы слишком велики");
  for (const [key, value] of Object.entries(data)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || RESERVED_IDS.has(key)) throw new Error(`Недопустимый ключ поля: ${key}`);
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw new Error(`Поле ${key}: недопустимый ответ`);
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`Поле ${key}: нужно конечное число`);
    if (typeof value === "string" && value.length > 10_000) throw new Error(`Поле ${key}: максимум 10000 символов`);
  }
  return data as ProcessFormData;
}

// The answer stays a string. Never fetch, resolve or rewrite a submitted URL.
function isFormLink(value: string): boolean {
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || /[\s\\<>"\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
    || /%(?![a-f\d]{2})/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function validateProcessFormData(form: ProcessApprovalForm | undefined, raw: unknown): ProcessFormData {
  const data = parseProcessFormData(raw ?? {});
  const fields = form?.fields ?? [];
  const allowed = new Set(fields.map((field) => field.id));
  for (const key of Object.keys(data)) if (!allowed.has(key)) throw new Error(`Неизвестное поле формы: ${key}`);
  const result: ProcessFormData = {};
  for (const field of fields) {
    const value = Object.prototype.hasOwnProperty.call(data, field.id) ? data[field.id] : undefined;
    const absent = value === undefined || (typeof value === "string" && !value.trim());
    if (absent) {
      if (field.required) throw new Error(`Заполните поле «${field.label}»`);
      continue;
    }
    if (field.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Поле «${field.label}»: нужно число`);
    } else if (field.type === "checkbox") {
      if (typeof value !== "boolean") throw new Error(`Поле «${field.label}»: нужен флажок`);
      if (field.required && !value) throw new Error(`Подтвердите поле «${field.label}»`);
    } else {
      if (typeof value !== "string") throw new Error(`Поле «${field.label}»: нужна строка`);
      if (field.type === "url" && !isFormLink(value)) throw new Error(`Поле «${field.label}»: нужна HTTPS-ссылка без логина, пароля и пробелов`);
      if (field.type === "select" && !field.options?.includes(value)) throw new Error(`Поле «${field.label}»: выберите вариант из списка`);
      if (field.type === "date" && (!/^\d{4}-\d{2}-\d{2}$/.test(value)
        || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) {
        throw new Error(`Поле «${field.label}»: нужна дата ГГГГ-ММ-ДД`);
      }
    }
    result[field.id] = value;
  }
  return result;
}

function validTable(text: string, format: "csv" | "tsv"): boolean {
  // A tab outside quoted cells denotes TSV, even when the header also
  // contains commas. Check each supported CSV separator on the full table.
  if (format === "csv" && text.includes("\t")) {
    let quoted = false;
    for (const char of text) {
      if (char === '"') quoted = !quoted;
      if (char === "\t" && !quoted) return false;
    }
  }
  return (format === "csv" ? [",", ";"] : ["\t"]).some(delimiter => {
    try {
      const rows = parse(text, {delimiter, record_delimiter: ["\r\n", "\n", "\r"], skip_empty_lines: true}) as string[][];
      return !!rows.length && rows[0]!.length >= 2;
    } catch {
      return false;
    }
  });
}

// Check the text again on replay. File names, originals and parser objects
// never become process answers. Only the extracted, validated text does.
function checkFileAnswer(format: ProcessFormFileFormat, value: string, label: string) {
  if (value.length > 10_000) throw new Error(`Поле «${label}»: максимум 10000 символов`);
  try {
    if (!value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new Error();
    if (format !== "pdf" && format !== "docx" && value.trimStart().startsWith("%PDF-")) throw new Error();
    if (format === "json") parseStrictJsonText(value);
    if ((format === "csv" || format === "tsv") && !validTable(value, format)) throw new Error();
  } catch {
    throw new Error(`Поле «${label}»: проверьте содержимое файла ${format.toUpperCase()}`);
  }
}

export class ProcessStartFormError extends Error {}

/** An immutable version accepts only its declared fields. Never reflect
 * a submitted key or value in errors (including webhook and child errors). */
export function processStartFormInput(form: ProcessApprovalForm, input: string, files?: PreparedFormFiles | "stored"): string {
  try { return validatedFormInput(form, input, files); }
  catch (error) {
    throw new ProcessStartFormError(error instanceof Error ? error.message : "Не удалось проверить форму запуска");
  }
}

function validatedFormInput(form: ProcessApprovalForm, input: string, files?: PreparedFormFiles | "stored"): string {
  let value: unknown;
  try { value = parseStrictJsonText(input); }
  catch { throw new Error("Форма запуска требует JSON без повторяющихся ключей"); }
  const answers = record(value, "Форма запуска");
  const schema = normalizeProcessApprovalForm(form, true, "start");
  if (files !== "stored") {
    for (const field of schema.fields) {
      if (field.type === "file" && Object.hasOwn(answers, field.id)) {
        throw new Error(`Поле «${field.label}»: передайте файл отдельно от текстовых ответов`);
      }
    }
    for (const [id, file] of files ?? []) {
      const field = schema.fields.find(item => item.id === id);
      if (!field || field.type !== "file" || field.format !== file.format) throw new Error("Вложение не соответствует форме запуска");
      answers[id] = file.text;
    }
  }
  const keys = new Set(schema.fields.map(field => field.id));
  if (Object.keys(answers).some(key => !keys.has(key))) throw new Error("В форме запуска есть неизвестное поле");
  for (const field of schema.fields) {
    if (!Object.hasOwn(answers, field.id)) continue;
    const answer = answers[field.id];
    if (typeof answer === "string") {
      checkStoredText(answer, field.label);
      if (field.type === "file") checkFileAnswer(field.format!, answer, field.label);
    }
    if (field.type !== "number" && field.type !== "checkbox" && typeof answer !== "string") {
      throw new Error(`Поле «${field.label}»: нужна строка`);
    }
    if (field.type === "number" && (typeof answer !== "number" || !Number.isFinite(answer)
      || (Number.isInteger(answer) && !Number.isSafeInteger(answer)))) {
      throw new Error(`Поле «${field.label}»: нужно число в допустимом диапазоне`);
    }
    if (field.type === "checkbox" && typeof answer !== "boolean") throw new Error(`Поле «${field.label}»: нужен флажок`);
  }
  return JSON.stringify(validateProcessFormData(schema, answers));
}

export function processFormOutput(input: string | null, data: ProcessFormData): string {
  let context: unknown = input ?? "";
  try { context = JSON.parse(input ?? ""); } catch { /* Plain text remains plain text. */ }
  const output = JSON.stringify({ input: context, form: data });
  if (output.length > 200_000) throw new Error("Результат формы превышает 200000 символов");
  return output;
}
