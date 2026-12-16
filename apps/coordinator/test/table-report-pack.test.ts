import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { strToU8, zipSync } from "fflate";
import { AgatStore } from "../src/database.js";
import { KNOWLEDGE_CSV_MEDIA_TYPE as CSV, KNOWLEDGE_XLSX_MEDIA_TYPE as XLSX } from "../src/knowledge-tables.js";
import { getInternalReportPack, isDocumentReportPack } from "../src/process-packs.js";

const rows = [
  ["Отдел", "Месяц", "Заявки", "Часы"],
  ["Бухгалтерия", "Январь", 8, 12],
  ["Итого", "Январь", 80, 120],
  ["Бухгалтерия", "Февраль", 10, 15],
  ["Итого", "Февраль", 60, 150],
];
const csv = rows.map(row => row.join(",")).join("\n") + "\n";

function workbook() {
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const data = rows.map((row, i) => {
    const cells = row.map((value, j) => {
      const address = String.fromCharCode(65 + j) + (i + 1);
      return typeof value === "number" ? `<c r="${address}" s="0"><v>${value}</v></c>`
        : `<c r="${address}" t="inlineStr"><is><t>${value}</t></is></c>`;
    }).join("");
    return `<row r="${i + 1}">${cells}</row>`;
  }).join("");
  return Buffer.from(zipSync({
    "xl/workbook.xml": strToU8(`<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Данные" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet xmlns="${ns}"><sheetData>${data}</sheetData></worksheet>`),
  }));
}

async function setup(t: TestContext, format: "csv" | "xlsx" = "csv", content = csv) {
  const artifactsDir = mkdtempSync(path.join(tmpdir(), "agat-table-report-"));
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir });
  t.after(() => { store.close(); rmSync(artifactsDir, { recursive: true, force: true }); });
  store.updateModelRouterPolicy({ enabled: false });
  const pack = getInternalReportPack(4);
  const { model, embeddingModel } = pack.defaults;
  const collection = String(store.createKnowledgeCollection({ name: "Departments", embeddingModel }).id);
  const bytes = format === "csv" ? Buffer.from(content) : workbook();
  const document = await store.uploadKnowledgeDocument(collection, { name: "counts." + format,
    mediaType: format === "csv" ? CSV : XLSX, contentBase64: bytes.toString("base64") });
  assert.ok("id" in document && typeof document.id === "string" && "status" in document);
  assert.equal(document.status, "pending");
  const documentId = document.id;
  // A second hit has the same text and a convincing name, but no uploaded file.
  store.ingestKnowledgeDocument(collection, { name: "copy." + format,
    content: String(store.getKnowledgeDocument(documentId)!.content) });
  const node = store.registerNode({ enrollmentToken: "test", name: "table-worker", platform: "test",
    models: [model], embeddingModels: [embeddingModel] }).id;
  for (let job = store.leaseKnowledgeEmbedding(node); job; job = store.leaseKnowledgeEmbedding(node)) {
    store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
  }
  const install = (version: number) => store.installProcessPack(pack.id, { version, model,
    manifestSha256: getInternalReportPack(version).manifestSha256, knowledgeCollectionIds: [collection] }).installation!;
  const sheet = format === "csv" ? "CSV" : "Данные";
  const input = JSON.stringify({ schemaVersion: "report-request.v3", question: "Как изменилось число заявок?", requirements: [],
    table: { sheet, groupColumn: "Отдел", group: "Бухгалтерия", periodColumn: "Месяц",
      firstPeriod: "Январь", secondPeriod: "Февраль", valueColumn: "Заявки", operation: "percent_change" } });
  function start() {
    const installed = install(4);
    const instance = store.startProcess(installed.processId, { input, version: installed.processVersion,
      startMode: "now", resultDestination: "history" })!;
    const id = String(instance.id), runId = String(instance.runId);
    const lease = store.leaseNext(node)!;
    assert.equal(lease.agent.id, installed.agentIds.reviewer);
    const { hits } = store.searchKnowledge(node, lease.leaseId, {
      queries: [{ embeddingModel, collectionIds: [collection], vector: [1, 0], topK: 2 }] });
    const source = hits.find(hit => hit.provenance.documentId === documentId);
    const copy = hits.find(hit => !hit.provenance.originalSha256);
    assert.ok(source && copy);
    assert.equal(source.provenance.originalSha256, createHash("sha256").update(bytes).digest("hex"));
    const sourceRefs = [source.marker];
    const calculation = { id: "growth", operation: "percent_change", operands: [8, 10], result: 25, sourceRefs };
    const report = { schemaVersion: "business-report.v1", status: "ready", summary: "Рост на 25 %",
      claims: [{ id: "counts", text: "Число заявок выросло с 8 до 10", sourceRefs }],
      calculations: [calculation], artifactRefs: [], limitations: ["Причины неизвестны"] };
    function complete(output = report) {
      store.completeLease(node, lease.leaseId, JSON.stringify(output));
      const run = store.getRun(runId)!;
      const approvals = (run.stages as { id: string; status: string }[]).filter(s => s.status === "waiting_approval");
      const events = store.listEvents(0, 1000).filter(e => e.runId === runId && e.type === "business.output.validated");
      assert.equal(events.length, 1);
      assert.doesNotMatch(JSON.stringify(events[0]!.data), /Бухгалтерия|Январь|Февраль/);
      assert.equal(store.listRunArtifacts(runId).length, 0);
      assert.equal(store.getProcessInstance(id)!.status, run.status);
      return { status: run.status, approvals, codes: events[0]!.data?.codes };
    }
    return { runId, id, calculation, report, complete, copyMarker: copy.marker };
  }
  return { store, install, start, documentId };
}

test("v4 activation and rollback keep v1–v3 digests and the running table contract intact", async t => {
  assert.deepEqual([1, 2, 3].map(version => getInternalReportPack(version).manifestSha256), [
    "65cd83ca1606b39d7ab9206520304fd3ec416b00e0c0d3653dddf066847213a7",
    "159d010ebdca27b6cbc305d9129fe988b23cf148147dfae44af7dc202b8146c0",
    "72c4dd3f449bd28818685e50911dd511a50c72cd50d9e528b916c73ad4ba6de8",
  ]);
  const { store, install, start } = await setup(t);
  const prior = install(3), table = install(4);
  assert.ok(isDocumentReportPack(table));
  assert.deepEqual(store.getProcessPackInstallation(table.packId), prior);
  const activate = (target: typeof table, previous: typeof table) => store.activateProcessPack(table.packId, {
    version: target.version, manifestSha256: target.manifestSha256, expectedActiveManifestSha256: previous.manifestSha256,
  }).activeInstallation;
  assert.deepEqual(activate(table, prior), table);
  assert.throws(() => store.startProcess(table.processId, { input: getInternalReportPack(3).sample.input }), /schema_invalid/);
  const { complete, report } = start();
  assert.deepEqual(activate(prior, table), prior);
  assert.deepEqual(complete({ ...report, calculations: [] }),
    { status: "failed", approvals: [], codes: ["table_calculation_mismatch"] });
  assert.deepEqual(store.getProcessPackHistory(table.packId).map(entry => entry.installation), [table, prior]);
});

for (const format of ["csv", "xlsx"] as const) {
  test(`v4 ${format} saves verified cell addresses only after approval`, async t => {
    const { store, start, documentId } = await setup(t, format);
    const { id, runId, complete } = start();
    const { status, approvals, codes } = complete();
    assert.equal(status, "waiting_approval");
    assert.deepEqual(codes, []);
    assert.equal(approvals.length, 1);
    store.decideApproval(approvals[0]!.id, true);
    assert.equal(store.getProcessInstance(id)!.status, "completed");
    const artifacts = store.listRunArtifacts(runId);
    assert.deepEqual(artifacts.map(a => a.name), ["internal-report.md"]);
    const bytes = readFileSync(store.getArtifactDownload(String(artifacts[0]!.id))!.filePath);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), artifacts[0]!.sha256);
    const markdown = bytes.toString("utf8");
    assert.ok(markdown.includes("documentId=" + documentId));
    // The appended source already lists every address. Check the report itself.
    const body = markdown.split("## Источники Knowledge")[0]!;
    assert.match(body, /\bC2\b/);
    assert.match(body, /\bC4\b/);
    assert.doesNotMatch(body, /\b(?:C3|C5|D2|D4)\b/);
  });
}

test("v4 blocks correct arithmetic on the wrong group, column, period order, invented operands or operation", async t => {
  const { start } = await setup(t);
  for (const [operation, a, b, result] of [
    ["percent_change", 80, 60, -25], ["percent_change", 12, 15, 25], ["percent_change", 10, 8, -20],
    ["percent_change", 16, 20, 25], ["sum", 8, 10, 18],
  ] as const) {
    const { complete, calculation, report } = start();
    const output = { ...report, calculations: [{ ...calculation, operation, operands: [a, b], result }] };
    assert.deepEqual(complete(output), { status: "failed", approvals: [], codes: ["table_calculation_mismatch"] });
  }
});

test("v4 rejects an ambiguous group/period even if one matching row agrees with the model", async t => {
  const { start } = await setup(t, "csv", csv + "Бухгалтерия,Январь,18,22\n");
  assert.deepEqual(start().complete(), { status: "failed", approvals: [], codes: ["table_evidence_ambiguous"] });
});

test("v4 refuses a citation to a retrieved plain-text copy of a table", async t => {
  const { start } = await setup(t);
  for (const field of ["claims", "calculations"] as const) {
    const { complete, report, copyMarker } = start();
    report[field][0]!.sourceRefs = [copyMarker];
    assert.deepEqual(complete(report), { status: "failed", approvals: [], codes: ["table_citation_mismatch"] });
  }
});

test("v4 distinguishes a missing row from an explicit model refusal", async t => {
  const { start } = await setup(t, "csv", csv.replace("Бухгалтерия,Февраль", "Продажи,Февраль"));
  assert.deepEqual(start().complete(), { status: "failed", approvals: [], codes: ["table_evidence_missing"] });
  const { complete, report } = start();
  assert.deepEqual(complete({ ...report, status: "insufficient", summary: "Нет данных", claims: [], calculations: [],
    limitations: ["Нет данных за февраль"] }), { status: "failed", approvals: [], codes: ["insufficient_evidence"] });
});

test("v4 revalidates retrieved bytes after human review before saving the file", async t => {
  const { store, start } = await setup(t);
  const { complete, runId, id } = start();
  const { approvals } = complete();
  assert.equal(approvals.length, 1);
  const retrieval = store.db.prepare("SELECT hits_json FROM knowledge_retrievals WHERE run_id = ?").get(runId)!;
  const hits = JSON.parse(String(retrieval.hits_json)) as { content: string; provenance: { originalSha256: string | null } }[];
  // Append harmless whitespace so the values remain correct but the digest changes.
  hits.find(hit => hit.provenance.originalSha256)!.content += "\n";
  store.db.prepare("UPDATE knowledge_retrievals SET hits_json = ? WHERE run_id = ?").run(JSON.stringify(hits), runId);
  store.decideApproval(approvals[0]!.id, true);
  assert.equal(store.getProcessInstance(id)!.status, "failed");
  assert.deepEqual(store.listRunArtifacts(runId), []);
});
