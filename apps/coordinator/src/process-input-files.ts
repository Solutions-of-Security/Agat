import { KNOWLEDGE_DOCX_MEDIA_TYPE, parseKnowledgeFile } from "./knowledge-files.js";
import type { StartProcessInput } from "./types.js";

export interface ProcessInputFile { name: string; contentBase64: string }
export interface StartProcessFileInput extends Omit<StartProcessInput, "input"> {
  input?: string;
  files?: ProcessInputFile[];
}

export const PROCESS_INPUT_JSON_LIMIT_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 20;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CHARACTERS = 100_000;

export function validateProcessStartInput(value: StartProcessFileInput) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Параметры запуска должны быть объектом");
  const { files, ...settings } = value;
  if (value.input !== undefined && typeof value.input !== "string") throw new Error("Входные данные процесса должны быть строкой");
  const input = value.input ?? "";
  if (input.length > MAX_CHARACTERS) throw new Error("Входные данные процесса: максимум 100000 символов");
  if (files !== undefined && (!Array.isArray(files) || files.length > MAX_FILES)) throw new Error("Можно передать не более 20 файлов");
  let totalBytes = 0;
  // Validate the entire batch before starting any document parser.
  const sources = (files ?? []).map((file, index) => {
    const label = `Файл ${index + 1}`;
    if (!file || typeof file !== "object" || typeof file.name !== "string" || !file.name.trim()
      || file.name.length > 200 || /[\x00-\x1f]/.test(file.name)) throw new Error(`${label}: нужно имя длиной до 200 символов`);
    const extension = file.name.split(".").at(-1)?.toLowerCase();
    if (!extension || !["txt", "md", "csv", "tsv", "json", "pdf", "docx"].includes(extension)) {
      throw new Error(`${label}: поддерживаются TXT, MD, CSV, TSV, JSON, PDF и DOCX`);
    }
    const encoded = file.contentBase64;
    if (typeof encoded !== "string" || !encoded || encoded.length > Math.ceil(MAX_BYTES / 3) * 4
      || encoded.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(encoded)) throw new Error(`${label}: нужен непустой файл в base64 размером до 5 МиБ`);
    const bytes = Buffer.from(encoded, "base64");
    if (!bytes.length || bytes.toString("base64") !== encoded) throw new Error(`${label}: некорректный base64`);
    totalBytes += bytes.length;
    if (totalBytes > MAX_BYTES) throw new Error("Суммарный размер файлов превышает 5 МиБ");
    return { bytes, extension, label };
  });
  return { settings, input, sources };
}

export function combineProcessInput(input: string, documents: string[]) {
  if (input.length + documents.reduce((sum, text) => sum + text.length, 0) > MAX_CHARACTERS) {
    throw new Error("Текст и содержимое файлов вместе: максимум 100000 символов. Разделите данные на несколько запусков");
  }
  const combined = documents.length === 1 && !input.trim() ? documents[0]!
    : [input, ...documents.map((content, index) => `--- Документ ${String(index + 1).padStart(3, "0")} ---\n${content}`)].filter(part => part.trim()).join("\n\n");
  if (!combined.trim()) throw new Error("Добавьте текст или хотя бы один файл");
  if (combined.length > MAX_CHARACTERS) throw new Error("Текст и содержимое файлов вместе: максимум 100000 символов");
  return combined;
}

/** Files become the ordinary process input; originals and filenames are not saved as attachments. */
export async function prepareProcessStartInput(value: StartProcessFileInput, options: { preserveDocx?: boolean } = {}): Promise<StartProcessInput> {
  const { settings, input, sources } = validateProcessStartInput(value);
  const documents: string[] = [];
  let characters = input.length;
  const deadline = performance.now() + 30_000;
  for (const source of sources) {
    if (performance.now() > deadline) throw new Error("Разбор файлов превысил лимит времени. Уменьшите набор файлов");
    let content: string;
    if (source.extension === "pdf" || source.extension === "docx") {
      let extracted;
      try {
        extracted = await parseKnowledgeFile(source.bytes, source.extension === "pdf" ? "application/pdf" : KNOWLEDGE_DOCX_MEDIA_TYPE);
      } catch {
        throw new Error(`${source.label}: не удалось извлечь текст. Проверьте формат, пароль и наличие текстового слоя; при занятости разбора повторите запрос`);
      }
      if (!extracted.complete && !(source.extension === "docx" && options.preserveDocx)) throw new Error(`${source.label}: содержимое извлечено не полностью. Для изображений и дополнительных элементов нужна полная текстовая версия документа`);
      content = extracted.content;
    } else {
      try { content = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes); }
      catch { throw new Error(`${source.label}: требуется текст в UTF-8`); }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(content)) throw new Error(`${source.label}: обнаружены бинарные данные`);
    }
    if (!content.trim()) throw new Error(`${source.label}: файл не содержит текста`);
    characters += content.length;
    if (characters > MAX_CHARACTERS) throw new Error("Текст и содержимое файлов вместе: максимум 100000 символов. Разделите данные на несколько запусков");
    documents.push(content);
  }
  // A single file stays unchanged, including JSON/CSV structure. Batch labels never expose original filenames.
  return { ...settings, input: combineProcessInput(input, documents) };
}
