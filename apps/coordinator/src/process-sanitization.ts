import { SanitizationInputError, sanitizeProcessTexts } from "./data-sanitization.js";
import type { ProcessSanitizationConfig } from "./types.js";

export function processSanitizationSettings(config: ProcessSanitizationConfig) {
  return { options: { personal: config.personal, commercial: config.commercial }, entities:
    ([{ kind: "person", text: config.personalDictionary }, { kind: "organization", text: config.commercialDictionary }] as const)
      .flatMap(({ kind, text }) => text.split(/\r?\n/).filter(line => line.trim())
        .map(line => ({ kind, aliases: line.split("|").map(alias => alias.trim()).filter(Boolean) }))) };
}

export function normalizeProcessSanitization(value: unknown, strict = true): ProcessSanitizationConfig {
  if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("Параметры санитизации должны быть объектом");
  const raw = (value ?? {}) as Record<string, unknown>;
  const source = raw.source ?? "input";
  const format = raw.format ?? "text";
  if (source !== "input" && source !== "last_output") throw new Error("Источник санитизации: input или last_output");
  if (typeof format !== "string" || !["text", "json", "csv", "tsv"].includes(format)) throw new Error("Формат санитизации: text, json, csv или tsv");
  for (const key of ["personal", "commercial"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") throw new Error("Режимы санитизации должны быть логическими значениями");
  }
  for (const key of ["personalDictionary", "commercialDictionary"]) {
    if (raw[key] !== undefined && (typeof raw[key] !== "string" || raw[key].length > 20_000)) throw new Error("Словарь санитизации: максимум 20000 символов");
  }
  const config: ProcessSanitizationConfig = { source, format: format as ProcessSanitizationConfig["format"],
    personal: raw.personal !== false, commercial: raw.commercial !== false,
    personalDictionary: raw.personalDictionary as string ?? "", commercialDictionary: raw.commercialDictionary as string ?? "" };
  if (strict) sanitizeProcessTexts([{ text: "", format: "text" }], processSanitizationSettings(config));
  return config;
}

/** Also clean the template input using the same replacement registry, so {{ input }} cannot restore originals. */
export function sanitizeProcessData(value: ProcessSanitizationConfig | undefined, input: string, lastOutput: string | null) {
  const config = normalizeProcessSanitization(value);
  if (config.source === "last_output" && lastOutput === null) throw new SanitizationInputError("Для санитизации результата нужен выход предыдущего шага");
  const source = config.source === "input" ? input : lastOutput!;
  let inputFormat: "text" | "json" = "text";
  try { JSON.parse(input); inputFormat = "json"; } catch { /* Original input can be plain text, independent of the output format. */ }
  const sources = [{ text: source, format: config.format }];
  if (config.source === "last_output") sources.push({ text: input, format: inputFormat });
  const result = sanitizeProcessTexts(sources, processSanitizationSettings(config));
  return { output: result.contents[0]!, sanitizedInput: config.source === "input" ? result.contents[0]! : result.contents[1]!, report: result.report };
}
