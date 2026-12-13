import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { strToU8, zipSync } from "fflate";
import { SanitizationInputError, sanitizeDocumentSources } from "./data-sanitization.js";
export { SanitizationInputError } from "./data-sanitization.js";
import { normalizeProcessSanitization, processSanitizationSettings } from "./process-sanitization.js";
import { preparePreservedDocx, type PreservedDocument, type RegisterDocumentText } from "./sanitized-docx.js";
import { combineProcessInput, type ProcessInputFile } from "./process-input-files.js";
import type { ProcessGraph, ProcessGraphNode, ProcessSanitizationConfig } from "./types.js";

export interface PreparedSanitizationFiles {
  nodeId: string;
  inputSha256: string;
  settingsSha256: string;
  output: string;
  sanitizedInput: string;
  report: { reviewRequired: true; counts: Record<string, number>; replacements: number; entities: number; warnings: string[] };
  artifact: { name: string; mediaType: string; contentBase64: string; fileCount: number };
}
export const fileInputSha256 = (text: string) => createHash("sha256").update(text.trim()).digest("hex");
export const fileSettingsSha256 = (config: ProcessSanitizationConfig | undefined) => createHash("sha256").update(JSON.stringify(normalizeProcessSanitization(config))).digest("hex");

export function fileSanitizationNode(graph: ProcessGraph): ProcessGraphNode | null {
  const order = ["start", "data_sanitization", "approval", "artifact", "end"];
  let node = graph.nodes.find(node => node.type === "start");
  let sanitizer: ProcessGraphNode | null = null;
  if (graph.nodes.length !== order.length || graph.edges.length !== order.length - 1) return null;
  for (const type of order) {
    if (!node || node.type !== type) return null;
    if (type === "data_sanitization") sanitizer = node;
    if (type === "end") break;
    const edges = graph.edges.filter(edge => edge.source === node!.id);
    if (edges.length !== 1 || edges[0]!.branch !== "default") return null;
    node = graph.nodes.find(node => node.id === edges[0]!.target);
  }
  return sanitizer && normalizeProcessSanitization(sanitizer.config.sanitization).source === "input" ? sanitizer : null;
}

interface FileOutputInput { files: ProcessInputFile[]; text: string; processInput?: string; nodeId: string; config: ProcessSanitizationConfig }
interface PreparedFileStart { input: string; files: PreparedSanitizationFiles }
export async function buildPreservedFileOutput(input: FileOutputInput): Promise<PreparedSanitizationFiles> {
  return (await buildPreservedFileStart(input)).files;
}
export async function buildPreservedFileStart(input: FileOutputInput): Promise<PreparedFileStart> {
  const sources: Array<{ text: string; format: "text" | "json" | "csv" | "tsv"; occurrences?: number }> = [];
  let totalCharacters = 0;
  const register: RegisterDocumentText = (text, format = "text", occurrences = 1) => {
    if ((totalCharacters += text.length) > 100_000) throw new SanitizationInputError("Текст и полное содержимое файлов превышают 100000 символов");
    sources.push({ text, format, occurrences }); return sources.length - 1;
  };
  const textSource = input.text.trim() ? register(input.text, input.config.format) : null;
  const documents: Array<{ name: string; mediaType: string; document: PreservedDocument }> = [];
  let ocr: import("./pdf-ocr.js").LocalPdfOcr | undefined;
  const media: Record<string, string> = { txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", json: "application/json; charset=utf-8",
    csv: "text/csv; charset=utf-8", tsv: "text/tab-separated-values; charset=utf-8", pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  try {
    for (const [index, file] of input.files.entries()) {
      const extension = file.name.split(".").at(-1)!.toLowerCase();
      const bytes = new Uint8Array(Buffer.from(file.contentBase64, "base64"));
      let document: PreservedDocument;
      if (extension === "docx") document = preparePreservedDocx(bytes, register);
      else if (extension === "pdf") {
        ocr ??= new (await import("./pdf-ocr.js")).LocalPdfOcr();
        document = await (await import("./sanitized-pdf.js")).preparePreservedPdf(bytes, register, ocr);
      }
      else {
        const format = ["json", "csv", "tsv"].includes(extension) ? extension as "json" | "csv" | "tsv" : "text";
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new SanitizationInputError("Текстовый файл содержит бинарные данные");
        const source = register(text, format);
        document = { preview: contents => contents[source]!, render: contents => strToU8(contents[source]!) };
      }
      documents.push({ name: `document_${String(index + 1).padStart(3, "0")}.${extension}`, mediaType: media[extension]!, document });
    }
    const originals = documents.map(item => item.document.preview(sources.map(source => source.text)));
    if (originals.some(text => !text.trim())) throw new SanitizationInputError("Файл не содержит распознаваемого текста");
    const processInput = input.processInput ?? combineProcessInput(input.text, originals);
    const result = sanitizeDocumentSources(sources, processSanitizationSettings(input.config));
    result.report.warnings.push(...documents.flatMap(item => item.document.warnings ?? []));
    const outputFiles: Array<{ name: string; mediaType: string; bytes: Uint8Array }> = [];
    const previews = documents.map(item => item.document.preview(result.contents));
    previews.forEach(preview => result.verify(preview));
    let outputBytes = 0;
    for (const item of documents) {
      const bytes = await item.document.render(result.contents, result.edits);
      if ((outputBytes += bytes.length) > 25 * 1024 * 1024) throw new SanitizationInputError("Очищенные файлы превышают 25 МиБ. Разделите набор");
      outputFiles.push({ name: item.name, mediaType: item.mediaType, bytes });
    }
    const cleanText = textSource === null ? "" : result.contents[textSource]!;
    const output = previews.length === 1 && !cleanText.trim() ? previews[0]!
      : [cleanText, ...previews.map((text, index) => `--- Документ ${String(index + 1).padStart(3, "0")} ---\n${text}`)].filter(part => part.trim()).join("\n\n");
    if (output.length > 100_000) throw new SanitizationInputError("Очищенный текст превышает лимит входа процесса");
    const packed = outputFiles.length > 1
      ? { name: "sanitized-files.zip", mediaType: "application/zip", bytes: zipSync(Object.fromEntries(outputFiles.map(file => [file.name, file.bytes])), { level: 6 }) }
      : outputFiles[0]!;
    return { input: processInput, files: { nodeId: input.nodeId, inputSha256: fileInputSha256(processInput), settingsSha256: fileSettingsSha256(input.config), output, sanitizedInput: output,
      report: result.report, artifact: { name: packed.name, mediaType: packed.mediaType, contentBase64: Buffer.from(packed.bytes).toString("base64"), fileCount: outputFiles.length } } };
  } finally {
    try { for (const item of documents) await item.document.dispose?.(); }
    finally { await ocr?.dispose(); }
  }
}

let active = 0;
export async function preparePreservedFileOutput(input: FileOutputInput): Promise<PreparedSanitizationFiles> {
  return (await preparePreservedFileStart(input)).files;
}
export async function preparePreservedFileStart(input: FileOutputInput): Promise<PreparedFileStart> {
  if (active >= 2) throw new SanitizationInputError("Обработка файлов занята. Повторите запрос позже");
  active++;
  try {
    return await new Promise<PreparedFileStart>((resolve, reject) => {
      const moduleUrl = import.meta.url;
      const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        if (workerData.moduleUrl.endsWith('.ts')) require('tsx/esm/api').register();
        import(workerData.moduleUrl).then(async m => {
          try { parentPort.postMessage({ result: await m.buildPreservedFileStart(workerData.input) }); }
          catch (error) { parentPort.postMessage({ error: error instanceof m.SanitizationInputError ? error.message : 'Не удалось создать очищенные файлы. Проверьте формат и структуру документов' }); }
        }).catch(() => parentPort.postMessage({ error: 'Обработчик файлов недоступен' }));
      `, { eval: true, execArgv: [], workerData: { moduleUrl, input }, resourceLimits: { maxOldGenerationSizeMb: 384 } });
      let settled = false;
      const finish = (error?: Error, result?: PreparedFileStart) => {
        if (settled) return; settled = true; clearTimeout(timer);
        void worker.terminate().then(() => { if (error) reject(error); else resolve(result!); });
      };
      const timer = setTimeout(() => finish(new SanitizationInputError("Обработка файлов превысила 120 секунд. Разделите набор")), 120_000);
      worker.once("message", (value: { error?: string; result?: PreparedFileStart }) => finish(value.error ? new SanitizationInputError(value.error) : undefined, value.result));
      worker.once("error", () => finish(new SanitizationInputError("Обработка файлов остановлена из-за ошибки или лимита памяти")));
      worker.once("exit", () => { if (!settled) finish(new SanitizationInputError("Обработка файлов прервана")); });
    });
  } finally { active--; }
}
