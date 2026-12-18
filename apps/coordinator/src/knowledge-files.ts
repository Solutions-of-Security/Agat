import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { ExtractedKnowledgeFile } from "./knowledge-file-parser.js";
import { normalizeKnowledgeDocumentInput } from "./knowledge.js";
import type { UploadKnowledgeDocumentInput } from "./types.js";
import { KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE } from "./knowledge-tables.js";

export const KNOWLEDGE_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const KNOWLEDGE_DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export function normalizeKnowledgeUpload(input: UploadKnowledgeDocumentInput) {
  if (!input || !["application/pdf", KNOWLEDGE_DOCX_MEDIA_TYPE, KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE].includes(input.mediaType)) {
    throw new Error("Поддерживаются PDF и DOCX, CSV и XLSX");
  }
  const metadata = normalizeKnowledgeDocumentInput({ name: input.name, sourceUri: input.sourceUri, content: "file" });
  const encoded = input.contentBase64;
  if (typeof encoded !== "string" || !encoded || encoded.length > Math.ceil(KNOWLEDGE_MAX_FILE_BYTES / 3) * 4
    || encoded.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(encoded)) {
    throw new Error("Нужен файл в base64 размером до 5 МиБ");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > KNOWLEDGE_MAX_FILE_BYTES || bytes.toString("base64") !== encoded) throw new Error("Некорректный base64 или файл больше 5 МиБ");
  return { ...metadata, mediaType: input.mediaType, bytes, originalBase64: encoded,
    originalSha256: createHash("sha256").update(bytes).digest("hex") };
}

const PARSER_TIMEOUT_MS = 20_000;
let activeParsers = 0;

export class KnowledgeParserBusyError extends Error {
  readonly status = 503;
  constructor() { super("Разбор документов занят. Повторите загрузку или индексацию позже"); }
}

export async function parseKnowledgeFile(bytes: Uint8Array, mediaType: string): Promise<ExtractedKnowledgeFile> {
  if (activeParsers >= 2) throw new KnowledgeParserBusyError();
  const deadline = performance.now() + PARSER_TIMEOUT_MS;
  const timeoutError = () => new Error("Разбор документа превысил 20 секунд");
  const moduleUrl = new URL(import.meta.url.endsWith(".ts") ? "./knowledge-file-parser.ts" : "./knowledge-file-parser.js", import.meta.url).href;
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    if (workerData.moduleUrl.endsWith('.ts')) require('tsx/esm/api').register();
    const loaded = import(workerData.moduleUrl);
    loaded.then(m => m.extractKnowledgeFile(workerData.bytes, workerData.mediaType))
      .then(result => parentPort.postMessage({ result }), error => parentPort.postMessage({ error: error.message }));
  `, { eval: true, execArgv: [], workerData: { moduleUrl, bytes: new Uint8Array(bytes), mediaType },
    resourceLimits: { maxOldGenerationSizeMb: 256 } });
  // A rejection can be delivered before the worker stops. Only exit releases
  // capacity. Count after construction so a failed spawn never takes a slot.
  activeParsers += 1;
  return new Promise<ExtractedKnowledgeFile>((resolve, reject) => {
    let reply: { result?: ExtractedKnowledgeFile; error?: string } | undefined;
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void worker.terminate().catch(() => reject(new Error("Не удалось остановить разбор документа")));
    };
    const timer = setTimeout(() => {
      reject(timeoutError());
      stop();
    }, Math.max(1, Math.ceil(deadline - performance.now())));
    worker.once("message", message => {
      reply = message;
      stop();
    });
    worker.once("error", () => {
      reject(new Error("Не удалось разобрать документ: ошибка или превышение памяти парсера"));
      stop();
    });
    worker.once("exit", () => {
      clearTimeout(timer);
      activeParsers -= 1;
      // Worker events may be dispatched before an overdue timer when the
      // coordinator has been occupied by synchronous database calls.
      if (performance.now() >= deadline) reject(timeoutError());
      else if (reply?.error) reject(new Error(reply.error.slice(0, 600)));
      else if (reply?.result) resolve(reply.result);
      else reject(new Error("Разбор документа прерван"));
    });
  });
}
