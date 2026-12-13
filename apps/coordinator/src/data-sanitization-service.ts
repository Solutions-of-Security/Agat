import { Worker } from "node:worker_threads";
import type { SanitizationResult } from "./data-sanitization.js";

export class DataSanitizationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

let active = 0;

// The complete transformation runs off the HTTP event loop. Its inputs, entity
// dictionary and originals are never persisted or sent to a model endpoint.
export async function sanitizeDataIsolated(input: unknown, signal?: AbortSignal): Promise<SanitizationResult> {
  if (signal?.aborted) throw new DataSanitizationError(499, "Обработка отменена");
  if (active >= 2) throw new DataSanitizationError(503, "Обработка данных занята. Повторите запрос позже");
  active++;
  try {
    return await new Promise<SanitizationResult>((resolve, reject) => {
      const moduleUrl = new URL(import.meta.url.endsWith(".ts") ? "./data-sanitization.ts" : "./data-sanitization.js", import.meta.url).href;
      const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        if (workerData.moduleUrl.endsWith('.ts')) require('tsx/esm/api').register();
        import(workerData.moduleUrl).then(async module => {
          try { parentPort.postMessage({ result: await module.sanitizeData(workerData.input) }); }
          catch (error) { parentPort.postMessage({ error: error instanceof module.SanitizationInputError
            ? error.message : 'Не удалось обработать данные. Проверьте файлы и повторите запрос' }); }
        }).catch(() => parentPort.postMessage({ error: 'Обработчик данных недоступен' }));
      `, { eval: true, execArgv: [], workerData: { moduleUrl, input }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
      let settled = false;
      const finish = (error?: Error, result?: SanitizationResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        // Keep the concurrency slot until the worker has actually exited.
        void worker.terminate().then(() => {
          if (error) reject(error); else resolve(result!);
        }, () => reject(error ?? new DataSanitizationError(422, "Не удалось завершить обработку")));
      };
      const abort = () => finish(new DataSanitizationError(499, "Обработка отменена"));
      const timer = setTimeout(() => finish(new DataSanitizationError(422, "Обработка превысила 30 секунд. Уменьшите набор файлов или словарь")), 30_000);
      signal?.addEventListener("abort", abort, { once: true });
      worker.on("message", (message: { result?: SanitizationResult; error?: string }) => {
        if (message.result) finish(undefined, message.result);
        else finish(new DataSanitizationError(400, message.error ?? "Не удалось обработать данные"));
      });
      worker.once("error", () => finish(new DataSanitizationError(422, "Обработка остановлена. Уменьшите набор файлов или словарь")));
      worker.once("exit", () => { if (!settled) finish(new DataSanitizationError(422, "Обработка остановлена без результата")); });
    });
  } finally { active--; }
}
