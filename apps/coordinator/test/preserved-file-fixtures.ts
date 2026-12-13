import fs from "node:fs";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { strToU8, zipSync } from "fflate";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
const source = "ФИО: Иванов Иван Иванович\nEmail: user@example.org\nКомпания: ООО «Пример»\nСтоимость: 150000 руб.\nОбъём: 12 документов";
export const scanSource = "ТЕСТОВЫЕ ДАННЫЕ — все сведения вымышлены.\nФИО: Иванов Иван Иванович\nEmail: ivan.ivanov@example.org\nТелефон: +7 (999) 123-45-67\nПоставщик: ООО «Тестовый Вектор»\nЗаказчик: АО «Учебный Контур»\nСтоимость: 150 000 руб.\nАванс: 45 000 руб.\nОбъём: 12 документов";

export async function scannedPdfFixture(options: { pages?: number; sideways?: boolean; mixed?: boolean; staleText?: boolean; unreadable?: boolean } = {}) {
  GlobalFonts.register(fs.readFileSync(new URL("../assets/DejaVuSans.ttf", import.meta.url)), "AGAT Scan Fixture");
  const pdf = await PDFDocument.create(); pdf.setAuthor("Иванов Иван Иванович"); pdf.setTitle("ООО «Тестовый Вектор»");
  if (options.mixed) {
    pdf.registerFontkit(fontkit);
    const font = await pdf.embedFont(fs.readFileSync(new URL("../assets/DejaVuSans.ttf", import.meta.url)), { subset: true });
    const page = pdf.addPage([595, 842]);
    scanSource.split("\n").forEach((line, row) => page.drawText(line, { x: 45, y: 720 - row * 28, font, size: 11 }));
  }
  for (let number = 0; number < (options.pages ?? 1); number++) {
    const canvas = createCanvas(2480, 3509), context = canvas.getContext("2d");
    context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#d9ebff"; context.fillRect(125, 125, 2230, 216);
    if (!options.unreadable) {
      context.fillStyle = "black"; context.font = '66px "AGAT Scan Fixture"'; context.fillText(`Учебная копия ${number + 1}`, 188, 258);
      context.font = '46px "AGAT Scan Fixture"'; scanSource.split("\n").forEach((line, row) => context.fillText(line, 188, 510 + row * 117));
      context.fillRect(125, 1700, 2230, 4);
    }
    const image = options.sideways ? createCanvas(canvas.height, canvas.width) : canvas;
    if (options.sideways) { const ctx = image.getContext("2d"); ctx.translate(image.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(canvas, 0, 0); }
    const png = await pdf.embedPng(image.toBuffer("image/png"));
    const page = pdf.addPage(options.sideways ? [842, 595] : [595, 842]); page.drawImage(png, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
    if (options.staleText) page.drawText("obsolete-private@example.org", { x: 45, y: 750, size: 12, opacity: 0 });
    if (image !== canvas) { image.width = 1; image.height = 1; } canvas.width = 1; canvas.height = 1;
  }
  return pdf.save();
}

export function formattedDocxFixture() {
  const namespace = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const body = `<w:p><w:r><w:t xml:space="preserve">ФИО: </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Иванов </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Иван Иванович</w:t></w:r></w:p>
    <w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>ООО «Пример»</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>150000 руб.</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:del w:author="Иванов Иван Иванович"><w:r><w:delText>old-private@example.org</w:delText></w:r></w:del><w:r><w:t>Объём: 12 документов</w:t></w:r></w:p>
    <w:sectPr><w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>`;
  const rel = (id: string, target: string, type: string) => `<Relationship Id="${id}" Target="${target}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}"/>`;
  return zipSync({
    "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'),
    "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("document", "word/document.xml", "officeDocument")}${rel("props", "docProps/core.xml", "metadata/core-properties")}</Relationships>`),
    "word/document.xml": strToU8(`<w:document ${namespace}><w:body>${body}</w:body></w:document>`),
    "word/_rels/document.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("header", "header1.xml", "header")}${rel("footer", "footer1.xml", "footer")}</Relationships>`),
    "word/header1.xml": strToU8(`<w:hdr ${namespace}><w:p><w:r><w:t>Email: user@example.org</w:t></w:r></w:p></w:hdr>`),
    "word/footer1.xml": strToU8(`<w:ftr ${namespace}><w:p><w:r><w:t>ООО «Пример»</w:t></w:r></w:p></w:ftr>`),
    "docProps/core.xml": strToU8('<core>Иванов Иван Иванович, user@example.org</core>'),
  });
}

export async function formattedPdfFixture() {
  const pdf = await PDFDocument.create(); pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(fs.readFileSync(new URL("../assets/DejaVuSans.ttf", import.meta.url)), { subset: true });
  pdf.setAuthor("Иванов Иван Иванович"); pdf.setTitle("ООО «Пример»");
  pdf.addJavaScript("private-script", 'console.println("original-private-data")');
  await pdf.attach(Buffer.from("original-private-attachment"), "private.txt");
  for (let index = 0; index < 2; index++) {
    const page = pdf.addPage([595, 842]);
    page.drawRectangle({ x: 30, y: 760, width: 535, height: 52, color: rgb(0.85, 0.92, 1) });
    page.drawText(`Проверка документа ${index + 1}`, { x: 45, y: 780, font, size: 16 });
    source.split("\n").forEach((line, row) => page.drawText(line, { x: 45, y: 710 - row * 34, font, size: 12 }));
    page.drawLine({ start: { x: 30, y: 520 }, end: { x: 565, y: 520 }, thickness: 1, color: rgb(0, 0, 0) });
  }
  return pdf.save();
}
