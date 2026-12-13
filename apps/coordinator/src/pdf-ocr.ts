import fs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { createWorker, OEM, PSM, type Worker, type Line } from "tesseract.js";
import { SanitizationInputError } from "./data-sanitization.js";

export type Matrix = [number, number, number, number, number, number];
export interface OcrPage {
  lines: Line[];
  confidence: number;
  rotation: number;
  /** Coordinates in the OCR image back to the unmodified page raster. */
  toPage: Matrix;
}

/** One in-memory, offline OCR engine shared by all PDFs in a request. */
export class LocalPdfOcr {
  private worker?: Worker;
  private pageCount = 0;
  private readonly deadline = performance.now() + 105_000;

  private async bounded<T>(job: Promise<T>): Promise<T> {
    const remaining = Math.min(20_000, this.deadline - performance.now());
    if (remaining <= 0) throw new SanitizationInputError("OCR превысил лимит времени. Разделите PDF на меньшие части");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([job, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SanitizationInputError("OCR страницы превысил лимит времени. Уменьшите документ или улучшите скан")), remaining);
      })]);
    } catch (error) {
      await this.dispose(); throw error;
    } finally { clearTimeout(timer); }
  }

  private async engine() {
    if (this.worker) return this.worker;
    const manifest = JSON.parse(fs.readFileSync(new URL("../assets/ocr/manifest.json", import.meta.url), "utf8")) as { files: Array<{ name: string; sha256: string }> };
    const languages = ["rus", "eng"].map(code => {
      const bytes = fs.readFileSync(new URL(`../assets/ocr/${code}.traineddata`, import.meta.url));
      if (createHash("sha256").update(bytes).digest("hex") !== manifest.files.find(file => file.name === `${code}.traineddata`)?.sha256) {
        throw new SanitizationInputError("Контрольная сумма локальной OCR-модели не совпала");
      }
      return code;
    });
    let expired = false;
    const loading = createWorker(languages, OEM.LSTM_ONLY, {
      langPath: fileURLToPath(new URL("../assets/ocr/", import.meta.url)), cacheMethod: "none", gzip: false,
      logger: () => {}, errorHandler: () => {},
    });
    void loading.then(worker => { if (expired) void worker.terminate(); }, () => {});
    try { this.worker = await this.bounded(loading); }
    catch { expired = true; throw new SanitizationInputError("Локальный OCR недоступен. Проверьте установку моделей и повторите запуск"); }
    await this.worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO, user_defined_dpi: "300" });
    return this.worker;
  }

  async recognize(canvas: Canvas, options: { verification?: boolean; rotation?: number } = {}): Promise<OcrPage> {
    if (!options.verification && ++this.pageCount > 20) throw new SanitizationInputError("OCR поддерживает до 20 страниц сканов за один запуск");
    const worker = await this.engine();
    let best: OcrPage | undefined;
    for (const rotation of options.rotation === undefined ? [0, 90, 180, 270] : [options.rotation]) {
      const radians = rotation * Math.PI / 180, c = Math.round(Math.cos(radians)), s = Math.round(Math.sin(radians));
      const image = rotation ? createCanvas(rotation % 180 ? canvas.height : canvas.width, rotation % 180 ? canvas.width : canvas.height) : canvas;
      const tx = image.width / 2 - c * canvas.width / 2 + s * canvas.height / 2;
      const ty = image.height / 2 - s * canvas.width / 2 - c * canvas.height / 2;
      try {
        if (rotation) {
          const context = image.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, image.width, image.height);
          context.setTransform(c, s, -s, c, tx, ty); context.drawImage(canvas, 0, 0);
        }
        const result = await this.bounded(worker.recognize(image.toBuffer("image/png"), { rotateAuto: false }, { text: true, blocks: true }));
        const lines = (result.data.blocks ?? []).flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines)).filter(line => line.text.trim());
        const value: OcrPage = { lines, confidence: result.data.confidence, rotation,
          toPage: [c, -s, s, c, -c * tx - s * ty, s * tx - c * ty] };
        if (!best || value.confidence > best.confidence) best = value;
        if (lines.length && (options.verification || value.confidence >= 80)) return value;
      } finally { if (rotation) { image.width = 1; image.height = 1; } }
    }
    if (!best?.lines.length || best.confidence < 75) throw new SanitizationInputError("Не удалось уверенно распознать скан. Улучшите качество страницы или загрузите текстовую версию");
    return best;
  }

  async dispose() {
    const worker = this.worker; this.worker = undefined;
    if (worker) await worker.terminate();
  }
}
