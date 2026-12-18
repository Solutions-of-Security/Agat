import { formFileFormats } from "./processInputFiles";
import type { ProcessApprovalForm, ProcessFormData, ProcessFormFieldType, ProcessVersionDocument } from "./types";

export const formFieldLabels: Record<ProcessFormFieldType, string> = {
  text: "Текст", textarea: "Многострочный текст", number: "Число", date: "Дата", select: "Список выбора", checkbox: "Флажок", url: "HTTPS-ссылка", file: "Файл",
};

export function formDefinitionIssues(form: ProcessApprovalForm, start = false): string[] {
  const issues: string[] = [];
  const keys = new Set<string>();
  if (!form.fields.length || form.fields.length > 20) issues.push("добавьте от 1 до 20 полей формы.");
  for (const field of form.fields) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field.id) || ["constructor", "prototype"].includes(field.id) || keys.has(field.id)) {
      issues.push(`задайте уникальный ключ для поля «${field.label || field.id}» (латиница, цифры, _).`);
    }
    keys.add(field.id);
    if (field.type === "file") {
      if (!start) issues.push("файлы можно добавлять только в форму запуска.");
      else if (!field.format || !formFileFormats.includes(field.format)) issues.push(`выберите формат файла для поля «${field.label}».`);
    }
    if (!field.label.trim()) issues.push(`задайте название поля «${field.id}».`);
    if (field.type === "select" && field.options?.some(option => option.trim().length > 200)) {
      issues.push(`сократите каждый вариант поля «${field.label}» до 200 символов.`);
    }
    if (field.type === "select" && (!field.options?.length || field.options.length > 50 || field.options.some((option) => !option.trim())
      || new Set(field.options.map((option) => option.trim())).size !== field.options.length)) {
      issues.push(`укажите от 1 до 50 непустых, разных вариантов поля «${field.label}».`);
    }
  }
  return issues;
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

export function prepareProcessFormData(form: ProcessApprovalForm, values: ProcessFormData): { data: ProcessFormData; errors: Record<string, string> } {
  const data: ProcessFormData = {};
  const errors: Record<string, string> = {};
  for (const field of form.fields) {
    const value = Object.prototype.hasOwnProperty.call(values, field.id) ? values[field.id] : undefined;
    if (value === undefined || (typeof value === "string" && !value.trim())) {
      if (field.required) errors[field.id] = "Заполните обязательное поле";
      continue;
    }
    if (field.type === "checkbox") {
      if (typeof value !== "boolean" || (field.required && !value)) errors[field.id] = "Установите флажок для подтверждения";
      else data[field.id] = value;
    } else if (field.type === "number") {
      const number = typeof value === "boolean" ? Number.NaN : Number(value);
      if (!Number.isFinite(number)) errors[field.id] = "Введите число";
      else data[field.id] = number;
    } else if (typeof value !== "string") {
      errors[field.id] = "Введите текст";
    } else if (value.length > 10_000) {
      errors[field.id] = "Максимум 10000 символов";
    } else if (field.type === "url" && !isFormLink(value)) {
      errors[field.id] = "Введите HTTPS-ссылку без логина, пароля и пробелов";
    } else if (field.type === "select" && !field.options?.includes(value)) {
      errors[field.id] = "Выберите вариант из списка";
    } else if (field.type === "date" && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) {
      errors[field.id] = "Укажите корректную дату";
    } else data[field.id] = value;
  }
  return { data, errors };
}

export function prepareStartForm(form: ProcessApprovalForm, values: ProcessFormData) {
  // Raw files travel separately. A typed answer must never masquerade as a file.
  const {data, errors} = prepareProcessFormData({...form, fields: form.fields.filter(field => field.type !== "file")}, values);
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      errors[key] = "Введите целое число от −9007199254740991 до 9007199254740991";
    }
    if (typeof value === "string" && /[\u0000\uD800-\uDFFF]/u.test(value)) {
      errors[key] = "Уберите недопустимый символ";
    }
  }
  const encoded = JSON.stringify(data);
  const tooLong = encoded.length > 100_000;
  const ready = !tooLong && !Object.keys(errors).length;
  // Do not announce untouched required fields as errors on opening.
  const visibleErrors = Object.fromEntries(Object.entries(errors).filter(([key]) => Object.hasOwn(values, key)));
  return {input: ready ? encoded : "", visibleErrors, tooLong};
}

// A broken version response must never silently enable free text or files.
export function readStartFields(document: ProcessVersionDocument, id: string, version: number | "draft") {
  const graph = document.graph;
  const ids = graph?.requiredKnowledgeCollectionIds;
  if (document.processId !== id || document.version !== version || typeof document.name !== "string"
    || !document.name.trim() || !Array.isArray(graph?.nodes)
    || (ids !== undefined && (!Array.isArray(ids) || ids.some(key => typeof key !== "string" || !key.trim())))) {
    throw new Error("Проверьте версию процесса");
  }
  const starts = graph.nodes.filter(node => node.type === "start");
  const config = starts[0]?.config;
  if (starts.length !== 1 || !config || typeof config !== "object" || Array.isArray(config)
    || (config.inputTemplate !== undefined && typeof config.inputTemplate !== "string")) {
    throw new Error("Проверьте настройки стартового шага");
  }
  const template = config.inputTemplate ?? "";
  const schema = config.inputForm;
  if (schema !== undefined && (!schema || template || config.inputContract !== undefined || graph.dataPolicy
    || typeof schema.title !== "string" || typeof schema.description !== "string"
    || (schema.resultExample !== undefined && typeof schema.resultExample !== "string")
    || !Array.isArray(schema.fields)
    || schema.fields.some(field => !field || typeof field.id !== "string" || typeof field.label !== "string"
      || typeof field.type !== "string" || !Object.hasOwn(formFieldLabels, field.type)
      || typeof field.required !== "boolean" || (field.placeholder !== undefined && typeof field.placeholder !== "string")
      || (field.options !== undefined && (!Array.isArray(field.options) || field.options.some(option => typeof option !== "string"))))
    || formDefinitionIssues(schema, true).length)) throw new Error("Проверьте схему формы");
  return {schema, template};
}
