import fs from "node:fs";
import { createCanvas, loadImage, GlobalFonts } from "@napi-rs/canvas";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, TextRenderingMode, beginText, endText, popGraphicsState, pushGraphicsState,
  setFontAndSize, setTextMatrix, setTextRenderingMode, showText } from "pdf-lib";
import type { PDFPageProxy, TextItem, TextStyle } from "pdfjs-dist/types/src/display/api.js";
import { SanitizationInputError, type SanitizationEdit } from "./data-sanitization.js";
import type { PreservedDocument, RegisterDocumentText } from "./sanitized-docx.js";
import { LocalPdfOcr } from "./pdf-ocr.js";

const FONT = new Uint8Array(fs.readFileSync(new URL("../assets/DejaVuSans.ttf", import.meta.url)));
GlobalFonts.register(Buffer.from(FONT), "AGAT Sans");

function editedPart(text: string, offset: number, edits: SanitizationEdit[]) {
  let value = text;
  for (const edit of [...edits].reverse()) {
    const start = Math.max(edit.start, offset), end = Math.min(edit.end, offset + text.length);
    if (start >= end) continue;
    value = value.slice(0, start - offset) + (edit.start >= offset && edit.start < offset + text.length ? edit.replacement : "") + value.slice(end - offset);
  }
  return value;
}

/** Rebuild pages from their rendered appearance and clean text, never copy original PDF objects. */
export async function preparePreservedPdf(bytes: Uint8Array, register: RegisterDocumentText, sharedOcr?: LocalPdfOcr): Promise<PreservedDocument> {
  const { getDocument, Util, OPS, AnnotationMode } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const ocr = sharedOcr ?? new LocalPdfOcr();
  const imageOperators = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
    OPS.paintInlineImageXObjectGroup, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat]);
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, disableFontFace: true, stopAtErrors: true, verbosity: 0 });
  try {
    const document = await task.promise;
    if (document.numPages > 200) throw new SanitizationInputError("Для сохранения PDF поддерживается до 200 страниц за запуск");
    const pages: Array<{ page: PDFPageProxy; parts: Array<{ item: TextItem; start: number; end: number }>; styles: Record<string, TextStyle>; source: number;
      text: string; raster?: { png: Buffer; scale: number; rotation: number } }> = [];
    const confidences: number[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const annotations = await page.getAnnotations();
      if (annotations.some(annotation => annotation.subtype === "Widget" || annotation.subtype === "Redact")) {
        throw new SanitizationInputError("Для PDF с интерактивными полями или неприменёнными метками удаления нужна предварительно сохранённая печатная копия");
      }
      const content = await page.getTextContent();
      const operators = await page.getOperatorList();
      let items = content.items.filter((item): item is TextItem => "str" in item);
      let styles = content.styles;
      let raster: { png: Buffer; scale: number; rotation: number } | undefined;
      // Image pages are read from their visible appearance, including mixed PDFs
      // and scans with an obsolete/hidden OCR layer.
      if (!items.some(item => item.str.trim()) || operators.fnArray.some(op => imageOperators.has(op))) {
        if (document.numPages > 20) throw new SanitizationInputError("PDF с OCR поддерживает до 20 страниц; разделите документ");
        const original = page.getViewport({ scale: 1 });
        const scale = Math.min(300 / 72, 4200 / Math.max(original.width, original.height));
        const viewport = page.getViewport({ scale });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        if (canvas.width * canvas.height > 12_000_000) throw new SanitizationInputError("Страница скана превышает лимит 12 мегапикселей");
        const context = canvas.getContext("2d");
        try {
          await page.render({ canvas: canvas as unknown as HTMLCanvasElement, canvasContext: context as unknown as CanvasRenderingContext2D,
            viewport, annotationMode: AnnotationMode.DISABLE }).promise;
          // Preserve genuinely blank pages without asking OCR to invent text.
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
          let hasInk = false;
          for (let index = 0; index < pixels.length; index += 4) if (pixels[index]! < 245 || pixels[index + 1]! < 245 || pixels[index + 2]! < 245) { hasInk = true; break; }
          items = []; styles = {};
          let rotation = 0;
          if (hasInk) {
            const result = await ocr.recognize(canvas); rotation = result.rotation; confidences.push(result.confidence);
            for (const [index, line] of result.lines.entries()) {
              const value = line.text.trim().replace(/(?<!\p{L})[ОO0]{3}(?=\s+[«"“])/gu, "ООО");
              if (!value) continue;
              if (!Number.isFinite(line.bbox.x0 + line.bbox.y0 + line.bbox.x1 + line.bbox.y1 + line.baseline.x0 + line.baseline.y0 + line.baseline.x1 + line.baseline.y1)) {
                throw new SanitizationInputError("OCR не смог определить положение строки на скане");
              }
              context.font = '100px "AGAT Sans"';
              const metrics = context.measureText(value);
              const angle = Math.atan2(line.baseline.y1 - line.baseline.y0, line.baseline.x1 - line.baseline.x0);
              const c = Math.cos(angle), s = Math.sin(angle);
              // Tesseract can recognize sideways text without rotating the image.
              // Project its box onto the baseline instead of treating width as horizontal.
              const projected = [[line.bbox.x0, line.bbox.y0], [line.bbox.x1, line.bbox.y0], [line.bbox.x1, line.bbox.y1], [line.bbox.x0, line.bbox.y1]]
                .map(([x, y]) => { const dx = x! - line.baseline.x0, dy = y! - line.baseline.y0; return [dx * c + dy * s, dx * s - dy * c]; });
              const left = Math.min(...projected.map(point => point[0]!)), right = Math.max(...projected.map(point => point[0]!));
              const top = Math.max(...projected.map(point => point[1]!)), bottom = Math.min(...projected.map(point => point[1]!));
              const size = (top - bottom) * 100 / Math.max(1, metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent);
              if (!(size > 0) || !(right > left)) throw new SanitizationInputError("OCR вернул пустую область строки");
              const matrix = Util.transform(result.toPage, [c * size, s * size, s * size, -c * size, line.baseline.x0 + c * left, line.baseline.y0 + s * left]);
              const transform = Util.transform(Util.inverseTransform(viewport.transform), matrix);
              const fontName = `ocr_${index}`;
              items.push({ str: value, dir: "ltr", transform, width: (right - left) / scale,
                height: size / scale, fontName, hasEOL: true });
              styles[fontName] = { fontFamily: "AGAT Sans", ascent: top / size, descent: bottom / size, vertical: false };
            }
          }
          raster = { png: canvas.toBuffer("image/png"), scale, rotation };
        } finally { canvas.width = 1; canvas.height = 1; }
      }
      let text = "";
      const parts = [];
      for (const item of items) {
        const start = text.length;
        text += item.str;
        parts.push({ item, start, end: text.length });
        text += item.hasEOL ? "\n" : " ";
      }
      pages.push({ page, parts, styles, source: register(text), text, raster });
    }
    return {
      preview: contents => pages.map(page => contents[page.source]!.trim()).join("\n\n"),
      warnings: confidences.length ? [`Распознано OCR: ${confidences.length} стр. (русский и английский); минимальная оценка уверенности ${Math.min(...confidences)}/100. Сверьте результат со сканом перед согласованием: OCR может ошибаться.`] : [],
      dispose: async () => { try { await task.destroy(); } finally { if (!sharedOcr) await ocr.dispose(); } },
      async render(contents, edits) {
        const output = await PDFDocument.create();
        output.registerFontkit(fontkit);
        const textFont = await output.embedFont(FONT, { subset: true, features: { liga: false, clig: false } });
        const supportedCharacters = new Set(textFont.getCharacterSet());
        const fontAscent = textFont.heightAtSize(1, { descender: false });
        output.setProducer("AGAT sanitized PDF");
        output.setCreator("AGAT");
        let imageBytes = 0;
        for (const source of pages) {
          const original = source.page.getViewport({ scale: 1 });
          const scale = source.raster?.scale ?? Math.min(2, 2400 / Math.max(original.width, original.height));
          const viewport = source.page.getViewport({ scale });
          const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
          if (width * height > 12_000_000) throw new SanitizationInputError("Размер страницы PDF превышает лимит обработки");
          const canvas = createCanvas(width, height);
          const context = canvas.getContext("2d");
          if (source.raster) context.drawImage(await loadImage(source.raster.png), 0, 0);
          else await source.page.render({ canvas: canvas as unknown as HTMLCanvasElement, canvasContext: context as unknown as CanvasRenderingContext2D, viewport, annotationMode: AnnotationMode.DISABLE }).promise;
          const spans = edits[source.source] ?? [];
          const parts = source.parts.map(part => {
            const transform = Util.transform(viewport.transform, part.item.transform);
            const angle = Math.atan2(transform[1]!, transform[0]!);
            const size = Math.hypot(transform[2]!, transform[3]!);
            const style = source.styles[part.item.fontName];
            const ascent = (style?.ascent ?? 0.85) * size;
            const descent = (style?.descent ?? -0.25) * size;
            const length = Math.abs(part.item.width * scale);
            const c = Math.cos(angle), s = Math.sin(angle);
            const corners = [[-2, -ascent - 2], [length + 2, -ascent - 2], [length + 2, -descent + 2], [-2, -descent + 2]]
              .map(([x, y]) => [transform[4]! + x! * c - y! * s, transform[5]! + x! * s + y! * c]);
            return { ...part, transform, angle, size, ascent, descent, length, corners,
              bounds: [Math.min(...corners.map(p => p[0]!)), Math.min(...corners.map(p => p[1]!)), Math.max(...corners.map(p => p[0]!)), Math.max(...corners.map(p => p[1]!))],
              text: editedPart(part.item.str, part.start, spans),
              changed: spans.some(edit => edit.start < part.end && edit.end > part.start) };
          });
          if (parts.map(part => part.text).join("").replace(/\s/gu, "") !== contents[source.source]!.replace(/\s/gu, "")) {
            throw new SanitizationInputError("Не удалось согласовать очищенный текст PDF с расположением фрагментов");
          }
          // Redraw intersecting neighbours as well, so a redaction never erases adjacent ordinary text.
          let expanded = true;
          while (expanded) {
            expanded = false;
            for (const part of parts) if (!part.changed && part.item.str.trim() && parts.some(other => other.changed
              && part.bounds[0]! < other.bounds[2]! && part.bounds[2]! > other.bounds[0]!
              && part.bounds[1]! < other.bounds[3]! && part.bounds[3]! > other.bounds[1]!)) { part.changed = true; expanded = true; }
          }
          for (const part of parts.filter(part => part.changed)) {
            const colours = part.corners.map(([x, y]) => context.getImageData(Math.max(0, Math.min(width - 1, Math.round(x!))), Math.max(0, Math.min(height - 1, Math.round(y!))), 1, 1).data);
            const background = [0, 1, 2].map(channel => colours.map(colour => colour[channel]!).sort((a, b) => a - b)[2]!);
            context.save(); context.fillStyle = `rgb(${background.join(",")})`; context.beginPath();
            part.corners.forEach(([x, y], index) => { if (index) context.lineTo(x!, y!); else context.moveTo(x!, y!); });
            context.closePath(); context.fill(); context.restore();
          }
          for (const part of parts.filter(part => part.changed && part.text.trim())) {
            context.save(); context.translate(part.transform[4]!, part.transform[5]!); context.rotate(part.angle);
            context.fillStyle = "black"; context.textBaseline = "alphabetic";
            context.font = `${Math.max(1, part.size)}px "AGAT Sans"`;
            context.fillText(part.text, 0, 0, Math.max(1, part.length)); context.restore();
          }
          if (source.raster && spans.length) {
            const verification = await ocr.recognize(canvas, { verification: true, rotation: source.raster.rotation });
            const confusables: Record<string, string> = { а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", "0": "o" };
            const canonical = (value: string) => value.normalize("NFC").toLowerCase().replace(/[авеёкмнорстух0]/gu, character => confusables[character]!).replace(/[^\p{L}\p{N}]/gu, "");
            const visibleText = canonical(verification.lines.map(line => line.text).join(" "));
            if (spans.some(span => { const value = canonical(source.text.slice(span.start, span.end)); return value.length >= 3 && visibleText.includes(value); })) {
              throw new SanitizationInputError("Повторный OCR обнаружил исходные значения на очищенной странице. Результат не выдан; проверьте скан и словарь");
            }
          }
          const png = canvas.toBuffer("image/png");
          imageBytes += png.length;
          if (imageBytes > 20 * 1024 * 1024) throw new SanitizationInputError("Очищенный PDF превышает 20 МиБ; разделите документ");
          const image = await output.embedPng(png);
          const page = output.addPage([original.width, original.height]);
          page.drawImage(image, { x: 0, y: 0, width: original.width, height: original.height });
          // Rebuild a Unicode selection/search layer from clean strings only. The
          // invisible text follows the same positions and widths as the page image.
          const fontKey = page.node.newFontDictionary("AGATSanitized", textFont.ref);
          const pixelX = original.width / width, pixelY = original.height / height;
          page.pushOperators(pushGraphicsState(), beginText(), setFontAndSize(fontKey, 1), setTextRenderingMode(TextRenderingMode.Invisible));
          for (const part of parts) if (part.text.trim()) {
            if ([...part.text].some(character => !supportedCharacters.has(character.codePointAt(0)!))) {
              throw new SanitizationInputError("PDF содержит символы, для которых недоступен проверенный шрифт текстового слоя. Нужна копия с поддерживаемыми символами");
            }
            context.font = `${Math.max(1, part.size)}px "AGAT Sans"`;
            const visibleWidth = part.changed ? Math.min(context.measureText(part.text).width, Math.max(1, part.length)) : part.length;
            const fontWidth = textFont.widthOfTextAtSize(part.text, 1);
            const horizontal = fontWidth > 0 && visibleWidth > 0 ? visibleWidth / fontWidth : part.size;
            const vertical = part.changed ? part.size : part.ascent / fontAscent;
            const c = Math.cos(part.angle), s = Math.sin(part.angle);
            page.pushOperators(setTextMatrix(c * horizontal * pixelX, -s * horizontal * pixelY,
              s * vertical * pixelX, c * vertical * pixelY, part.transform[4]! * pixelX, original.height - part.transform[5]! * pixelY),
            showText(textFont.encodeText(part.text)));
          }
          page.pushOperators(endText(), popGraphicsState());
          canvas.width = 1; canvas.height = 1;
          source.page.cleanup();
        }
        const result = await output.save();
        if (result.length > 20 * 1024 * 1024) throw new SanitizationInputError("Очищенный PDF превышает 20 МиБ; разделите документ");
        return result;
      },
    };
  } catch (error) {
    try { await task.destroy(); } finally { if (!sharedOcr) await ocr.dispose(); }
    throw error;
  }
}
