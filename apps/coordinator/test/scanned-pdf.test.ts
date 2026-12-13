import assert from "node:assert/strict";
import { checkedRun, traceArtifacts } from "./helpers/process-results.js";
import test from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument } from "pdf-lib";
import { unzipSync } from "fflate";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { preparePreservedFileStart } from "../src/preserved-file-output.js";
import { normalizeProcessSanitization } from "../src/process-sanitization.js";
import { LocalPdfOcr } from "../src/pdf-ocr.js";
import { AgatStore } from "../src/database.js";
import { createCoordinatorServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { getProcessTemplateCatalog } from "../src/process-catalog.js";
import { scannedPdfFixture } from "./preserved-file-fixtures.js";

const config = normalizeProcessSanitization(undefined);
const file = (name: string, bytes: Uint8Array | string) => ({ name, contentBase64: Buffer.from(bytes).toString("base64") });
const input = (files: ReturnType<typeof file>[]) => ({ files, text: "", nodeId: "sanitize", config });
const clean = (text: string) => assert.doesNotMatch(text, /Иванов|ivan\.ivanov|999\) 123|Тестовый Вектор|Учебный Контур|150\s?000|45\s?000|obsolete-private/);

async function textOf(bytes: Uint8Array) {
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  try {
    const document = await task.promise, texts = [];
    for (let page = 1; page <= document.numPages; page++) texts.push((await (await document.getPage(page)).getTextContent()).items.filter(item => "str" in item).map(item => item.str).join(" "));
    return texts;
  } finally { await task.destroy(); }
}

test("OCR reads real image-only scans, cleans pixels and Unicode text, ignores obsolete text layers and preserves geometry", { timeout: 60_000 }, async () => {
  const source = await scannedPdfFixture({ staleText: true });
  const result = await preparePreservedFileStart(input([file("scan.pdf", source)]));
  assert.match(result.input, /Иванов Иван Иванович/); assert.doesNotMatch(result.input, /obsolete-private/);
  clean(result.files.output); assert.match(result.files.output, /PERSON_001/); assert.match(result.files.output, /EMAIL_001/); assert.match(result.files.output, /PHONE_001/);
  assert.match(result.files.output, /ORGANIZATION_001/); assert.match(result.files.output, /AMOUNT_001/); assert.match(result.files.output, /12 документов/);
  assert.match(result.files.report.warnings.join(" "), /OCR/);
  assert.equal("input" in result.files, false, "Raw OCR input must not be duplicated in the private clean-file bundle");
  const bytes = new Uint8Array(Buffer.from(result.files.artifact.contentBase64, "base64"));
  const pdf = await PDFDocument.load(bytes); assert.deepEqual(pdf.getPage(0).getSize(), { width: 595, height: 842 }); assert.equal(pdf.getAuthor(), undefined);
  const [text] = await textOf(bytes); clean(text!); assert.match(text!, /PERSON_001/); assert.match(text!, /12 документов/);
  // Independently read the final pixels as well as the new text layer.
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 }); const ocr = new LocalPdfOcr();
  try {
    const page = await (await task.promise).getPage(1), viewport = page.getViewport({ scale: 3 });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvas: canvas as unknown as HTMLCanvasElement, canvasContext: canvas.getContext("2d") as unknown as CanvasRenderingContext2D, viewport }).promise;
    const actual = await ocr.recognize(canvas); clean(actual.lines.map(line => line.text).join(" "));
    canvas.width = 1; canvas.height = 1;
  } finally { await task.destroy(); await ocr.dispose(); }
});

test("sideways scans and mixed text/scanned PDFs produce searchable native-format files in one ZIP", { timeout: 60_000 }, async () => {
  const result = await preparePreservedFileStart(input([file("sideways.pdf", await scannedPdfFixture({ sideways: true })), file("mixed.pdf", await scannedPdfFixture({ mixed: true }))]));
  const entries = unzipSync(Buffer.from(result.files.artifact.contentBase64, "base64"));
  assert.deepEqual(Object.keys(entries), ["document_001.pdf", "document_002.pdf"]);
  const sideways = await PDFDocument.load(entries["document_001.pdf"]!); assert.deepEqual(sideways.getPage(0).getSize(), { width: 842, height: 595 });
  for (const bytes of Object.values(entries)) for (const text of await textOf(bytes)) { clean(text); assert.match(text, /PERSON_001/); assert.match(text, /12 документов/); }
  assert.equal((await textOf(entries["document_002.pdf"]!)).length, 2);
});

test("unreadable image pages fail before returning an alleged clean PDF", { timeout: 30_000 }, async () => {
  await assert.rejects(preparePreservedFileStart(input([file("unreadable.pdf", await scannedPdfFixture({ unreadable: true }))])), /распознать|OCR/);
});

test("HTTP accepts scans into human review and rejects unreadable pages without creating a run or artifact", { timeout: 60_000 }, async () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const graph = getProcessTemplateCatalog().templates.find(template => template.id === "depersonalization")!.graph;
  graph.nodes.find(node => node.type === "data_sanitization")!.config.sanitization!.commercial = true;
  const definition = store.createProcess({ name: "OCR API test", graph }); store.publishProcess(String(definition.id));
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "ocr-test-only",
    oidcEnabled: false, mcpEnabled: false, a2aEnabled: false, temporalEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    const request = (bytes: Uint8Array) => fetch(`http://127.0.0.1:${address.port}/api/v1/processes/${definition.id}/start`, {
      method: "POST", headers: { "content-type": "application/json", "x-agat-admin-token": "ocr-test-only" },
      body: JSON.stringify({ files: [file("scan.pdf", bytes)], version: 1, startMode: "now" }),
    });
    const accepted = await request(await scannedPdfFixture()); assert.equal(accepted.status, 201, await accepted.clone().text());
    const instance = await accepted.json() as { runId: string };
    const run = checkedRun(store.getRun(instance.runId)); assert.equal(run.status, "waiting_approval");
    clean(run.stages.find(stage => stage.kind === "data_sanitization")!.output!);
    assert.match(run.input, /Иванов Иван Иванович/);
    assert.equal(traceArtifacts(store.getRunTrace(instance.runId)).length, 0);
    const rejected = await request(await scannedPdfFixture({ unreadable: true }));
    assert.equal(rejected.status, 400); assert.match(await rejected.text(), /OCR|распознать/);
    assert.equal(store.listProcessInstances().length, 1);
    store.decideApproval(run.stages.find(stage => stage.kind === "approval")!.id, false);
    assert.equal(traceArtifacts(store.getRunTrace(instance.runId)).length, 0);
  } finally { server.closeAllConnections(); if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); store.close(); }
});
