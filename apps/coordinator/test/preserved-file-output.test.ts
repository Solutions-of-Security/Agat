import assert from "node:assert/strict";
import { checkedRun, traceArtifacts } from "./helpers/process-results.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PDFDocument, PDFName, degrees } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { unzipSync } from "fflate";
import { formattedDocxFixture, formattedPdfFixture } from "./preserved-file-fixtures.js";
import { buildPreservedFileOutput, preparePreservedFileOutput } from "../src/preserved-file-output.js";
import { normalizeProcessSanitization } from "../src/process-sanitization.js";
import { prepareProcessStartInput } from "../src/process-input-files.js";
import { AgatStore } from "../src/database.js";
import { getProcessTemplateCatalog } from "../src/process-catalog.js";

const source = "ФИО: Иванов Иван Иванович\nEmail: user@example.org\nКомпания: ООО «Пример»\nСтоимость: 150000 руб.\nОбъём: 12 документов";
const config = normalizeProcessSanitization(undefined);
const file = (name: string, value: string | Uint8Array) => ({ name, contentBase64: Buffer.from(value).toString("base64") });
const input = (files: ReturnType<typeof file>[]) => ({ files, text: "", processInput: source, nodeId: "sanitize", config });
const decode = (value: string) => Buffer.from(value, "base64");
const clean = (value: string) => assert.doesNotMatch(value, /Иванов|user@example|Пример|150000/);

test("one input file keeps its format; mixed structured files become one ZIP with consistent markers", async () => {
  const single = await buildPreservedFileOutput(input([file("private-name.txt", source)]));
  assert.equal(single.artifact.name, "document_001.txt");
  assert.equal(single.artifact.mediaType, "text/plain; charset=utf-8");
  clean(decode(single.artifact.contentBase64).toString("utf8"));
  const batch = await buildPreservedFileOutput(input([
    file("private-name.md", source),
    file("private-name.json", JSON.stringify({ name: "Иванов Иван Иванович", email: "user@example.org", company: "ООО «Пример»", amount: 150000, advance: 45000, count: 12 })),
    file("private-name.csv", 'name,email,company,amount,count\nИванов Иван Иванович,user@example.org,ООО «Пример»,150000,12'),
    file("private-name.tsv", 'name\temail\tamount\tcount\nИванов Иван Иванович\tuser@example.org\t150000\t12'),
  ]));
  assert.equal(batch.artifact.name, "sanitized-files.zip"); assert.equal(batch.artifact.mediaType, "application/zip");
  const entries = unzipSync(decode(batch.artifact.contentBase64));
  assert.deepEqual(Object.keys(entries), ["document_001.md", "document_002.json", "document_003.csv", "document_004.tsv"]);
  for (const bytes of Object.values(entries)) { const value = Buffer.from(bytes).toString("utf8"); clean(value); assert.match(value, /EMAIL_001/); assert.match(value, /12/); }
  assert.deepEqual(JSON.parse(Buffer.from(entries["document_002.json"]!).toString("utf8")), { name: "PERSON_001", email: "EMAIL_001", company: "ORGANIZATION_001", amount: "AMOUNT_002", advance: "AMOUNT_003", count: 12 });
  assert.equal(Buffer.from(entries["document_003.csv"]!).toString("utf8").split("\n")[1]!.split(",").length, 5);
  assert.equal(Buffer.from(entries["document_004.tsv"]!).toString("utf8").split("\n")[1]!.split("\t").length, 4);
});

test("DOCX retains table, formatting and headers; split runs, properties and deleted text cannot retain originals", async () => {
  const bytes = formattedDocxFixture();
  const result = await buildPreservedFileOutput(input([file("private.docx", bytes)]));
  assert.equal(result.artifact.name, "document_001.docx");
  const files = unzipSync(decode(result.artifact.contentBase64));
  assert.ok(!Object.keys(files).some(name => name.startsWith("docProps/")));
  const xml = Object.values(files).map(value => Buffer.from(value).toString("utf8")).join("\n");
  clean(xml); assert.doesNotMatch(xml, /old-private|w:author/);
  const body = Buffer.from(files["word/document.xml"]!).toString("utf8");
  assert.match(body, /<w:tbl>/); assert.match(body, /<w:b>/); assert.match(body, /<w:i>/); assert.match(body, /PERSON_001/); assert.match(body, /12 документов/);
  assert.match(Buffer.from(files["word/header1.xml"]!).toString("utf8"), /EMAIL_001/);
  assert.match(Buffer.from(files["word/footer1.xml"]!).toString("utf8"), /ORGANIZATION_001/);
});

test("PDF preserves page geometry and searchable clean Unicode text without original values, attachments, metadata or scripts", async () => {
  const original = await formattedPdfFixture();
  const result = await buildPreservedFileOutput(input([file("private.pdf", original)]));
  assert.equal(result.artifact.name, "document_001.pdf"); assert.equal(result.artifact.mediaType, "application/pdf");
  clean(result.output); assert.match(result.output, /PERSON_001/); assert.match(result.output, /Объём: 12/);
  const bytes = decode(result.artifact.contentBase64);
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), 2); assert.deepEqual(pdf.getPage(0).getSize(), { width: 595, height: 842 });
  assert.equal(pdf.getAuthor(), undefined); assert.equal(pdf.getTitle(), undefined);
  for (const key of ["Names", "OpenAction", "AcroForm", "Metadata"]) assert.equal(pdf.catalog.has(PDFName.of(key)), false, key);
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const reopened = await task.promise;
  assert.equal(await reopened.getAttachments(), null);
  for (let number = 1; number <= 2; number++) {
    const page = await reopened.getPage(number);
    const items = (await page.getTextContent()).items.filter(item => "str" in item);
    const text = items.map(item => item.str).join(" ");
    clean(text);
    assert.match(text, /PERSON_001/); assert.match(text, /EMAIL_001/); assert.match(text, /ORGANIZATION_001/); assert.match(text, /AMOUNT_001/);
    assert.match(text, /Объём: 12 документов/);
    const ordinary = items.find(item => item.str === "Объём: 12 документов")!;
    assert.ok(Math.abs(ordinary.transform[4] - 45) < 0.1);
    assert.ok(Math.abs(ordinary.transform[5] - 574) < 0.1);
    assert.equal((await page.getAnnotations()).length, 0);
  }
  await task.destroy();
});

test("PDF text stays aligned after crop/rotation and identifiers split between fonts leave only one clean marker", async () => {
  const pdf = await PDFDocument.create(); pdf.registerFontkit(fontkit);
  const fontBytes = fs.readFileSync(new URL("../assets/DejaVuSans.ttf", import.meta.url));
  const first = await pdf.embedFont(fontBytes, { subset: true });
  const second = await pdf.embedFont(fontBytes, { subset: true });
  const page = pdf.addPage([600, 800]); page.setCropBox(20, 30, 500, 700); page.setRotation(degrees(90));
  const prefix = "ФИО: Иванов ";
  page.drawText(prefix, { x: 45, y: 650, font: first, size: 12 });
  page.drawText("Иван Иванович", { x: 45 + first.widthOfTextAtSize(prefix, 12), y: 650, font: second, size: 12 });
  page.drawText("Объём: 12 документов", { x: 45, y: 610, font: first, size: 12 });
  const original = await pdf.save();
  const result = await buildPreservedFileOutput(input([file("rotated.pdf", original)]));
  const { getDocument, Util } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const sourceTask = getDocument({ data: new Uint8Array(original), verbosity: 0 });
  const outputTask = getDocument({ data: new Uint8Array(decode(result.artifact.contentBase64)), verbosity: 0 });
  try {
    const sourcePage = await (await sourceTask.promise).getPage(1);
    const outputPage = await (await outputTask.promise).getPage(1);
    const viewport = sourcePage.getViewport({ scale: 1 });
    assert.equal(outputPage.getViewport({ scale: 1 }).width, viewport.width);
    assert.equal(outputPage.getViewport({ scale: 1 }).height, viewport.height);
    const sourceItem = (await sourcePage.getTextContent()).items.find(item => "str" in item && item.str === "Объём: 12 документов")!;
    const items = (await outputPage.getTextContent()).items.filter(item => "str" in item);
    const text = items.map(item => item.str).join(" "); clean(text);
    assert.equal((text.match(/PERSON_001/g) ?? []).length, 1);
    assert.match(text, /Объём: 12 документов/);
    assert.ok("transform" in sourceItem);
    const expected = Util.transform(viewport.transform, sourceItem.transform);
    const actual = items.find(item => item.str === "Объём: 12 документов")!;
    assert.ok(Math.abs(actual.transform[4] - expected[4]!) < 0.1);
    assert.ok(Math.abs(actual.transform[5] - (viewport.height - expected[5]!)) < 0.1);
    assert.ok(Math.abs(actual.width - sourceItem.width) < 0.1);
  } finally { await sourceTask.destroy(); await outputTask.destroy(); }
});

test("ordinary Office style tables do not exhaust the text budget and all repeated attributes are still cleaned", async () => {
  const original = fs.readFileSync(new URL("./fixtures/sanitization-office.docx", import.meta.url));
  const archive = unzipSync(original);
  const styles = Buffer.from(archive["word/styles.xml"]!).toString("utf8");
  archive["word/styles.xml"] = Buffer.from(styles.replace("</w:styles>", '<w:style w:type="paragraph" w:styleId="Private1"><w:name w:val="hidden-test@example.org"/></w:style><w:style w:type="paragraph" w:styleId="Private2"><w:name w:val="hidden-test@example.org"/></w:style></w:styles>'));
  const { zipSync } = await import("fflate");
  const result = await buildPreservedFileOutput(input([file("office.docx", zipSync(archive))]));
  const cleaned = unzipSync(decode(result.artifact.contentBase64));
  const allXml = Object.values(cleaned).map(value => Buffer.from(value).toString("utf8")).join("\n");
  assert.doesNotMatch(allXml, /Иванов|ivan\.ivanov@example|Тестовый Вектор|Учебный Контур|hidden-test@example/);
  assert.match(allXml, /12 документов/);
  assert.ok(cleaned["word/styles.xml"] && cleaned["word/stylesWithEffects.xml"]);
  assert.equal(result.report.counts.email, 4, "Body, footer and both repeated style names must be counted");
  const mixed = await buildPreservedFileOutput(input([file("amounts.json", '{"advance":45000}'), file("office.docx", original)]));
  const copies = unzipSync(decode(mixed.artifact.contentBase64));
  assert.match(Buffer.from(copies["document_001.json"]!).toString("utf8"), /AMOUNT_/);
  const office = unzipSync(copies["document_002.docx"]!);
  assert.match(Buffer.from(office["word/theme/theme1.xml"]!).toString("utf8"), /<a:tint val="45000">/,
    "The matching theme colour value is formatting, not the payment in the JSON file");
});

test("prepared file results survive coordinator recovery and replay, and are saved only after approval", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-preserved-files-"));
  const options = { seedDemo: false, artifactsDir: path.join(root, "artifacts") };
  let store = new AgatStore(path.join(root, "state.db"), options);
  try {
    const graph = getProcessTemplateCatalog().templates.find(template => template.id === "depersonalization")!.graph;
    graph.nodes.find(node => node.type === "data_sanitization")!.config.sanitization!.commercial = true;
    const definition = store.createProcess({ name: "Preserve files", graph }); store.publishProcess(String(definition.id));
    const files = [file("source.txt", source), file("source.md", source)];
    const body = await prepareProcessStartInput({ files, version: 1, resultDestination: "artifacts" });
    const prepared = await preparePreservedFileOutput({ ...input(files), processInput: body.input });
    for (const mismatch of [{ nodeId: "other" }, { settingsSha256: "different" }, { inputSha256: "different" }]) {
      assert.throws(() => store.startProcess(String(definition.id), body, "default", undefined, { ...prepared, ...mismatch }),
        /Подготовленные файлы не соответствуют/);
      assert.equal(store.listProcessInstances().length, 0);
    }
    const instance = store.startProcess(String(definition.id), body, "default", undefined, prepared)!;
    assert.equal(traceArtifacts(store.getRunTrace(String(instance.runId))).length, 0);
    store.close(); store = new AgatStore(path.join(root, "state.db"), options);
    const run = checkedRun(store.getRun(String(instance.runId)));
    store.decideApproval(run.stages.find(stage => stage.kind === "approval")!.id, true);
    const archive = traceArtifacts(store.getRunTrace(String(instance.runId))).find(artifact => artifact.kind === "sanitized_archive")!;
    assert.equal(archive.name, "sanitized-files.zip");
    assert.deepEqual(fs.readFileSync(path.join(options.artifactsDir, archive.relativePath)), decode(prepared.artifact.contentBase64));
    const replay = store.replayProcessInstance(String(instance.id), { mode: "safe" })!;
    assert.equal(store.getRun(String(replay.runId))!.status, "waiting_approval");
    store.decideApproval(checkedRun(store.getRun(String(replay.runId))).stages.find(stage => stage.kind === "approval")!.id, true);
    assert.ok(traceArtifacts(store.getRunTrace(String(replay.runId))).some(artifact => artifact.kind === "sanitized_archive"));
    const rejected = store.startProcess(String(definition.id), body, "default", undefined, prepared)!;
    store.decideApproval(checkedRun(store.getRun(String(rejected.runId))).stages.find(stage => stage.kind === "approval")!.id, false);
    assert.equal(traceArtifacts(store.getRunTrace(String(rejected.runId))).length, 0);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
