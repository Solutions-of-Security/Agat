import { zipSync, strToU8 } from "fflate";
import type { AgatStore } from "../src/database.js";
import type { KnowledgeExtractionReviewInput } from "../src/knowledge-extraction.js";

export function fixtureExtractionReview(document: Record<string, unknown>): KnowledgeExtractionReviewInput {
  const extraction = document.extraction as { revision: string; reportSha256: string };
  return { originalSha256: String(document.originalSha256), contentSha256: String(document.contentSha256),
    reportSha256: extraction.reportSha256, extractionRevision: extraction.revision, decision: "use_extracted_text_only",
    reason: "Synthetic test fixture: intentionally use only the extracted text, not model qualification" };
}
export function acceptFixtureExtraction(store: AgatStore, document: Record<string, unknown>, project = "default") {
  return store.reviewKnowledgeExtraction(String(document.id), fixtureExtractionReview(document), project, "fixture-reviewer");
}

export function pdfFile(pages: string[] = ["First page facts.", "Second page evidence."]): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  pages.forEach((text, i) => {
    const stream = text ? `BT /F1 12 Tf 72 720 Td (${text.replace(/[\\()]/g, "\\$&")}) Tj ET` : "";
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  let output = "%PDF-1.7\n";
  const offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(output)); output += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  output += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output);
}

export function docxFile(body = "<w:p><w:r><w:t>Проверенный факт &amp; источник</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Таблица: 42</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"): Buffer {
  return Buffer.from(zipSync({
    "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "word/document.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`),
  }));
}

export const xlsxMain = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
export function xlsxFixture(cells = '<c r="A1" t="s"><v>0</v></c><c r="B1"><v>120.50</v></c><c r="C1" t="b"><v>1</v></c>', extra: Record<string, string> = {}) {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries({
    "xl/workbook.xml": `<workbook xmlns="${xlsxMain}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Данные" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": `<sst xmlns="${xlsxMain}"><si><r><t>Заявки &amp; </t></r><r><t>часы</t></r></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${xlsxMain}"><sheetData><row r="1">${cells}</row></sheetData></worksheet>`,
    ...extra,
  }).map(([key, value]) => [key, strToU8(value)]))));
}
