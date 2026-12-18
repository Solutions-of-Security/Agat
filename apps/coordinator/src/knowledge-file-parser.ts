import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import type { KnowledgePageLocation } from "./types.js";
import { extractCsv, extractXlsx, KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE } from "./knowledge-tables.js";
import { extractionReport, type KnowledgeExtractionReport } from "./knowledge-extraction.js";

const MAX_TEXT = 2_000_000;
const MAX_XML_BYTES = 8 * 1024 * 1024;

export interface ExtractedKnowledgeFile {
  content: string;
  pages: KnowledgePageLocation[];
  extraction: KnowledgeExtractionReport;
  complete: boolean;
}

// Called in a bounded worker thread. No URLs, relationships or embedded objects
// from the document are fetched or executed.
export async function extractKnowledgeFile(bytes: Uint8Array, mediaType: string): Promise<ExtractedKnowledgeFile> {
  if (mediaType === KNOWLEDGE_CSV_MEDIA_TYPE || mediaType === KNOWLEDGE_XLSX_MEDIA_TYPE) {
    const result = mediaType === KNOWLEDGE_CSV_MEDIA_TYPE ? extractCsv(bytes) : extractXlsx(bytes);
    return { ...result, complete: true, extraction: extractionReport(mediaType === KNOWLEDGE_CSV_MEDIA_TYPE ? "csv-values.v1" : "xlsx-values.v1", result.content) };
  }
  if (!["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"].includes(mediaType)) {
    throw new Error("Неподдерживаемый формат документа");
  }
  if (mediaType === "application/pdf") {
    if (Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-") throw new Error("Некорректная сигнатура PDF");
    const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({ data: bytes, useSystemFonts: false, disableFontFace: true,
      stopAtErrors: true, verbosity: 0 });
    try {
      const pdf = await task.promise;
      if (pdf.numPages > 500) throw new Error("PDF содержит больше 500 страниц");
      let content = "";
      let complete = true;
      const pages: KnowledgePageLocation[] = [];
      for (let number = 1; number <= pdf.numPages; number += 1) {
        const page = await pdf.getPage(number);
        const text = await page.getTextContent();
        const value = text.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
        const operators = await page.getOperatorList();
        if (!value || operators.fnArray.some(op => [OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
          OPS.paintInlineImageXObjectGroup, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat].includes(op))) complete = false;
        if (number > 1) content += "\n\n";
        const start = content.length;
        content += value;
        if (content.length > MAX_TEXT) throw new Error("Извлечённый текст превышает 2 000 000 символов");
        pages.push({ pageNumber: number, charStart: start, charEnd: content.length });
        page.cleanup();
      }
      if (!content.trim()) throw new Error("PDF не содержит извлекаемого текста. Для сканов нужен OCR; загрузите документ с текстовым слоем");
      return { content, pages, extraction: extractionReport("pdf-text-layer.v1", content, {
        totalPages: pdf.numPages, emptyPages: pages.filter(page => page.charEnd === page.charStart).map(page => page.pageNumber),
      }), complete };
    } catch (error) {
      if (error instanceof Error && error.name === "PasswordException") throw new Error("PDF защищён паролем. Загрузите копию без пароля");
      throw error;
    } finally {
      await task.destroy();
    }
  }

  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("Некорректная сигнатура DOCX");
  let complete = true;
  const omittedParts: string[] = [];
  let entries = 0;
  let mainParts = 0;
  const files = unzipSync(bytes, { filter: (file) => {
    if (++entries > 2000) throw new Error("DOCX содержит больше 2000 ZIP-записей");
    if (/^word\/(?:header[^/]*|footer[^/]*|footnotes|endnotes|comments|glossary\/document)\.xml$/.test(file.name)) {
      if (file.name.length > 180 || omittedParts.length >= 100) throw new Error("DOCX содержит слишком много дополнительных текстовых частей");
      omittedParts.push(file.name);
    }
    if (/^word\/(?:header|footer|footnotes|endnotes|comments|glossary|media\/|embeddings\/|charts\/|diagrams\/)/.test(file.name)) complete = false;
    if (file.name !== "word/document.xml") return false;
    if (++mainParts !== 1) throw new Error("DOCX содержит повтор word/document.xml");
    if (file.originalSize > MAX_XML_BYTES) throw new Error("Текстовая часть DOCX превышает 8 МиБ");
    return true;
  } });
  const xml = files["word/document.xml"];
  if (!xml) throw new Error("В DOCX отсутствует word/document.xml");
  if (xml.byteLength > MAX_XML_BYTES) throw new Error("Текстовая часть DOCX превышает 8 МиБ");
  const parser = new SaxesParser({ xmlns: true });
  const wordNamespaces = new Set([
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
  ]);
  let content = "";
  let inText = false;
  let documentFound = false;
  const features = new Set<string>();
  const append = (text: string) => {
    content += text;
    if (content.length > MAX_TEXT) throw new Error("Извлечённый текст превышает 2 000 000 символов");
  };
  parser.on("doctype", () => { throw new Error("DTD в DOCX не поддерживается"); });
  parser.on("opentag", (tag) => {
    // Choice and Fallback represent the same content. Concatenating them may change a number.
    if (tag.uri === "http://schemas.openxmlformats.org/markup-compatibility/2006" && tag.local === "AlternateContent") {
      features.add("alternate_content");
      complete = false;
    }
    if (tag.uri === "http://schemas.openxmlformats.org/officeDocument/2006/math" || tag.uri === "http://purl.oclc.org/ooxml/officeDocument/math") features.add("math");
    if (!wordNamespaces.has(tag.uri)) return;
    if (["drawing", "pict", "object", "altChunk"].includes(tag.local)) features.add("embedded_content");
    if (["ins", "del", "moveFrom", "moveTo"].includes(tag.local)) features.add("tracked_changes");
    if (["fldSimple", "fldChar", "instrText"].includes(tag.local)) features.add("fields");
    if (tag.local === "sym") features.add("font_symbols");
    if (tag.local === "tbl") features.add("table_layout_not_preserved");
    if (tag.local === "document") documentFound = true;
    if (["drawing", "object", "pict", "altChunk", "instrText", "delText", "sym"].includes(tag.local)) complete = false;
    if (tag.local === "t") inText = true;
    if (tag.local === "tab") append("\t");
    if (tag.local === "noBreakHyphen") append("\u2011");
    if (tag.local === "softHyphen") append("\u00ad");
    if (tag.local === "br" || tag.local === "cr") append("\n");
  });
  const appendText = (text: string) => { if (inText) append(text); };
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  parser.on("closetag", (tag) => {
    if (!wordNamespaces.has(tag.uri)) return;
    if (tag.local === "t") inText = false;
    if (tag.local === "p") append("\n\n");
  });
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(xml)).close();
  if (!documentFound) throw new Error("Некорректная структура DOCX");
  if (!content.trim()) throw new Error("DOCX не содержит извлекаемого текста");
  // DOCX has no reliable page numbers without a layout engine. Cite chunks.
  return { content: content.trim(), pages: [], extraction: extractionReport("docx-main-document.v1", content.trim(), {
    omittedParts: omittedParts.sort(), features: [...features].sort(),
  }), complete };
}
