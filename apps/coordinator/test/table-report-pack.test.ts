import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { tableWorkbook } from "./knowledge-table-selection-fixtures.js";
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

async function setup(t: TestContext, format: "csv" | "xlsx" = "csv", content = csv) {
  const artifactsDir = mkdtempSync(path.join(tmpdir(), "agat-table-report-"));
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir });
  t.after(() => { store.close(); rmSync(artifactsDir, { recursive: true, force: true }); });
  store.updateModelRouterPolicy({ enabled: false });
  const pack = getInternalReportPack(4);
  const { model, embeddingModel } = pack.defaults;
  const collection = String(store.createKnowledgeCollection({ name: "Departments", embeddingModel }).id);
  const bytes = format === "csv" ? Buffer.from(content) : tableWorkbook(rows);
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
  function embed() {
    for (let job = store.leaseKnowledgeEmbedding(node); job; job = store.leaseKnowledgeEmbedding(node)) {
      // Only the first chunk of the main document and its plain-text copy make the top two.
      const primary = job.document.id === documentId || job.document.name === "copy." + format;
      store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(chunk =>
        ({ chunkId: chunk.id, embedding: primary && chunk.ordinal === 0 ? [1, 0] : [0, 1] })));
    }
  }
  embed();
  async function additional(content: string, selected = true) {
    const id = selected ? collection : String(store.createKnowledgeCollection({ name: "Other", embeddingModel }).id);
    const extra = await store.uploadKnowledgeDocument(id, { name: "second.csv", mediaType: CSV,
      contentBase64: Buffer.from(content).toString("base64") });
    assert.ok("id" in extra && typeof extra.id === "string");
    embed();
    return extra.id;
  }
  const install = (version: number) => store.installProcessPack(pack.id, { version, model,
    manifestSha256: getInternalReportPack(version).manifestSha256, knowledgeCollectionIds: [collection] }).installation!;
  const sheet = format === "csv" ? "CSV" : "Данные";
  const input = JSON.stringify({ schemaVersion: "report-request.v3", question: "Как изменилось число заявок?", requirements: [],
    table: { sheet, groupColumn: "Отдел", group: "Бухгалтерия", periodColumn: "Месяц",
      firstPeriod: "Январь", secondPeriod: "Февраль", valueColumn: "Заявки", operation: "percent_change" } });
  function start(expectedTableHits = 1) {
    const installed = install(4);
    const instance = store.startProcess(installed.processId, { input, version: installed.processVersion,
      startMode: "now", resultDestination: "history" })!;
    const id = String(instance.id), runId = String(instance.runId);
    let lease = store.leaseNext(node)!;
    assert.equal(lease.agent.id, installed.agentIds.reviewer);
    const { hits } = store.searchKnowledge(node, lease.leaseId, {
      queries: [{ embeddingModel, collectionIds: [collection], vector: [1, 0], topK: 2 }] });
    const tableHits = hits.filter(hit => hit.provenance.documentId === documentId);
    assert.equal(tableHits.length, expectedTableHits);
    const source = tableHits[0];
    const copy = hits.find(hit => !hit.provenance.originalSha256);
    assert.ok(source);
    if (expectedTableHits === 1) assert.ok(copy);
    assert.equal(source.provenance.originalSha256, createHash("sha256").update(bytes).digest("hex"));
    const sourceRefs = tableHits.map(hit => hit.marker);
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
    function retry(search = true) {
      assert.equal(store.failLease(node, lease.leaseId, "temporary failure").retrying, true);
      lease = store.leaseNext(node)!;
      assert.equal(lease.run.id, runId);
      if (!search) return;
      return store.searchKnowledge(node, lease.leaseId, {
        queries: [{ embeddingModel, collectionIds: [collection], vector: [1, 0], topK: 2 }],
      }).hits.find(hit => hit.provenance.documentId === documentId)!.marker;
    }
    return { runId, id, calculation, report, complete, copyMarker: copy?.marker, retry };
  }
  return { store, install, start, documentId, additional, node, input };
}

test("only the last adjacent transform on this token can supply the retrieval input", async t => {
  for (const change of [null, "stage_kind = 'agent'", "process_token_id = NULL", "process_token_id = 'another'",
    "output = output || ' '", "position = position - 2"]) {
    const { store, install, node, input } = await setup(t);
    const installed = install(4);
    const instance = store.startProcess(installed.processId, { input, startMode: "queue" })!;
    const runId = String(instance.runId);
    if (change) {
      const update = store.db.prepare(`UPDATE stages SET ${change} WHERE run_id = ? AND stage_kind = 'transform'`);
      assert.equal(update.run(runId).changes, 1);
    }
    const lease = store.leaseNext(node)!;
    assert.equal(lease.run.id, runId);
    assert.equal(lease.context.length, 1);
    assert.equal(lease.knowledge.inputFromLastTransform, change ? undefined : true, String(change));
    const event = store.listEvents(0, 1000).find(e => e.runId === runId && e.type === "trace.input");
    const knowledge = event?.data?.knowledge as Record<string, unknown>;
    assert.equal(knowledge.inputFromLastTransform, lease.knowledge.inputFromLastTransform);
    assert.deepEqual(event?.data?.context, lease.context);
  }
});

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
    assert.ok(copyMarker);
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

test("a changed pinned schema cannot certify cell addresses from a newer validator", async t => {
  const { start, store } = await setup(t);
  const { runId, complete } = start();
  const changed = store.db.prepare("UPDATE stages SET activity_json = ? WHERE run_id = ? AND status = 'running'")
    .run(JSON.stringify({ businessOutputContract: { id: "business-report.v1", schemaSha256: "0".repeat(64) } }), runId);
  assert.equal(changed.changes, 1);
  assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["schema_revision_mismatch"] });
  const event = store.listEvents(0, 1000).find(e => e.runId === runId && e.type === "business.output.validated")!;
  assert.equal(Object.hasOwn(event.data!, "tableCells"), false);
});

const manyRows = Array.from({ length: 220 }, (_, i) => "Группа " + i + ",Май,5,3\n").join("");
const competing = "Отдел,Месяц,Заявки\nБухгалтерия,Февраль,999\n";

test("v4 detects a competing row beyond the retrieved prefix without citing unseen chunks", async t => {
  const { start, store } = await setup(t, "csv", csv + manyRows + "Бухгалтерия,Февраль,999,22\n");
  const { complete, runId } = start();
  const sources = store.getRunKnowledgeSources(runId)!;
  assert.equal(sources.length, 2);
  assert.ok(sources.every(s => !s.content?.includes("999")));
  assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["table_evidence_ambiguous"] });
});

test("v4 checks the selected collections for competing files missed by topK", async t => {
  const { start, additional, store } = await setup(t);
  const extra = await additional(competing);
  const { complete, runId } = start();
  assert.ok(store.getRunKnowledgeSources(runId)!.every(s => s.provenance.documentId !== extra));
  assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["table_evidence_ambiguous"] });
});

for (const omitPeriod of [false, true]) {
  test("v4 fits two distinct table fragments in two slots and requires both citations, omit=" + omitPeriod, async t => {
    const { start, store } = await setup(t, "csv", csv.replace("Бухгалтерия,Февраль", manyRows + "Бухгалтерия,Февраль"));
    const { runId, report, complete } = start(2);
    const sources = store.getRunKnowledgeSources(runId)!;
    assert.equal(sources.length, 2);
    assert.ok(sources.some(s => s.content?.includes("Январь") && !s.content?.includes("Февраль")));
    assert.ok(sources.some(s => s.content?.includes("Февраль") && !s.content?.includes("Январь")));
    if (omitPeriod) {
      report.calculations[0]!.sourceRefs = report.calculations[0]!.sourceRefs.slice(0, 1);
      assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["table_citation_mismatch"] });
    } else {
      assert.equal(complete().status, "waiting_approval");
    }
  });
}

test("v4 does not use the complete table to supply missing evidence", async t => {
  // Header and both periods now require three hits. The budget remains two.
  const { start, store } = await setup(t, "csv", csv.replaceAll("Бухгалтерия,", manyRows + "Бухгалтерия,"));
  const { complete, runId } = start();
  const sources = store.getRunKnowledgeSources(runId)!;
  assert.equal(sources.length, 2);
  assert.ok(sources.every(s => !s.content?.includes("Бухгалтерия")));
  assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["table_evidence_missing"] });
});

test("unrelated rows and unselected files do not block a complete citation", async t => {
  const { start, additional } = await setup(t, "csv", csv + manyRows);
  await additional(competing, false);
  await additional(competing.replace("Бухгалтерия", "Бюджет"));
  assert.equal(start().complete().status, "waiting_approval");
});

test("v4 repeats the collection check at rendering after a new file was indexed", async t => {
  const { start, additional, store } = await setup(t);
  const { complete, runId, id } = start();
  const { approvals } = complete();
  assert.equal(approvals.length, 1);
  await additional(competing);
  store.decideApproval(approvals[0]!.id, true);
  const failed = store.listEvents(0, 1000).find(e => e.runId === runId && e.type === "process.instance.failed");
  assert.match(failed!.message, /несколько подходящих/);
  assert.equal(store.getProcessInstance(id)!.status, "failed");
  assert.deepEqual(store.listRunArtifacts(runId), []);
});

test("a segmented, whitespace-padded duplicate outside the hits still makes the selection ambiguous", async t => {
  const { start } = await setup(t, "csv", csv + manyRows + " ".repeat(400) + "Бухгалтерия,Февраль,999,22\n");
  assert.deepEqual(start().complete(), { status: "failed", approvals: [], codes: ["table_evidence_ambiguous"] });
});

test("an altered extraction or a pending table in scope stops validation without exposing the source", async t => {
  const { start, additional, store } = await setup(t);
  const extra = await additional(competing.replace("Бухгалтерия", "Сервис"));
  const result = { status: "failed", approvals: [], codes: ["table_coverage_incomplete"] };
  const altered = start();
  store.db.prepare("UPDATE knowledge_documents SET content = content || ? WHERE id = ?").run("private-value", extra);
  assert.deepEqual(altered.complete(), result);
  const pending = start();
  store.db.prepare("UPDATE knowledge_documents SET status = 'pending' WHERE id = ?").run(extra);
  assert.deepEqual(pending.complete(), result);
  assert.doesNotMatch(JSON.stringify(store.listEvents(0, 1000).filter(e => e.type === "business.output.validated")), /private-value/);
});

test("the table inventory checks the exact limits and rejects overflow instead of accepting a prefix", async t => {
  const { start, additional, store } = await setup(t);
  const extra = await additional(competing.replace("Бухгалтерия", "Сервис"));
  const copy = store.db.prepare(`INSERT INTO knowledge_documents
    (id, name, collection_id, media_type, content, content_sha256, status, original_sha256, original_base64, extraction_state,
     extraction_revision, extraction_report_json, created_at, updated_at)
    SELECT ?, ?, collection_id, media_type, ?, ?, status, ?, original_base64, extraction_state, extraction_revision,
      json_set(extraction_report_json, '$.textCharacters', ?), created_at, updated_at FROM knowledge_documents WHERE id = ?`);
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const insert = (id: string, content: string) => copy.run(id, id + ".csv", content, hash(content), hash(id), content.length, extra);
  const full = start();
  const expected = { status: "failed", approvals: [], codes: ["table_coverage_incomplete"] };
  const bytes = store.db.prepare("SELECT sum(length(content)) AS n FROM knowledge_documents WHERE original_sha256 IS NOT NULL").get()!;
  for (let i = 0; i < 60; i++) insert("tiny-" + i, "A");
  insert("large", "B".repeat(2_000_000));
  const rest = "C".repeat(2_000_000 - Number(bytes.n) - 60);
  insert("last", rest);
  assert.equal(full.complete().status, "waiting_approval");
  const update = store.db.prepare("UPDATE knowledge_documents SET content = ?, content_sha256 = ?, extraction_report_json = json_set(extraction_report_json, '$.textCharacters', ?) WHERE id = 'last'");
  const overflow = start();
  update.run(rest + "C", hash(rest + "C"), rest.length + 1);
  assert.deepEqual(overflow.complete(), expected);
  update.run("C", hash("C"), 1);
  const tooMany = start();
  insert("one-more", "D");
  assert.deepEqual(tooMany.complete(), expected);
});

test("unrelated duplicate headings do not mask a well-defined report, but a possible match still blocks it", async t => {
  const duplicate = "Отдел,Месяц,Заявки,Заявки\nОтдел продаж,Январь,1,2\n";
  for (const conflict of [false, true]) {
    const { start, additional } = await setup(t);
    await additional(conflict ? duplicate.replace("Отдел продаж", "Бухгалтерия") : duplicate);
    const result = start().complete();
    assert.equal(result.status, conflict ? "failed" : "waiting_approval");
    assert.deepEqual(result.codes, conflict ? ["table_evidence_ambiguous"] : []);
  }
});

test("the retrieved offset must still match the authoritative chunk location", async t => {
  const { store, start, documentId } = await setup(t);
  const { complete } = start();
  store.db.prepare("UPDATE knowledge_chunks SET char_start = char_start + 1 WHERE document_id = ?").run(documentId);
  assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["source_out_of_scope"] });
});

test("a partially damaged uploaded file cannot disappear from the inventory", async t => {
  for (const assignment of ["original_sha256 = NULL", "original_sha256 = 'bad'", "original_base64 = NULL",
    "content = '', content_sha256 = '" + createHash("sha256").update("").digest("hex") + "'"]) {
    const { start, additional, store } = await setup(t);
    const extra = await additional(competing);
    const { complete } = start();
    store.db.prepare("UPDATE knowledge_documents SET " + assignment + " WHERE id = ?").run(extra);
    assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["table_coverage_incomplete"] });
  }
});

test("a failed attempt remains visible but its markers cannot validate a later answer", async t => {
  const { start, store } = await setup(t);
  for (const search of [false, true]) {
    const { complete, report, runId, retry } = start();
    const fresh = retry(search);
    assert.notEqual(report.claims[0]!.sourceRefs[0], fresh);
    assert.deepEqual(complete(), { status: "failed", approvals: [], codes: ["source_out_of_scope"] });
    const history = store.getRunKnowledgeSources(runId)!;
    assert.equal(history.length, search ? 4 : 2);
    assert.deepEqual(history.map(s => s.stageAttempt).sort(), search ? [1, 1, 2, 2] : [1, 1]);
  }
});

test("a fresh citation after retry survives validation and approval without older evidence in the file", async t => {
  const { start, store } = await setup(t);
  const { complete, runId, retry, report } = start();
  const stale = report.claims[0]!.sourceRefs[0]!;
  const fresh = retry()!;
  report.claims[0]!.sourceRefs = [fresh];
  report.calculations[0]!.sourceRefs = [fresh];
  const { approvals } = complete();
  assert.equal(approvals.length, 1);
  store.decideApproval(approvals[0]!.id, true);
  const [artifact] = store.listRunArtifacts(runId);
  const output = readFileSync(store.getArtifactDownload(String(artifact!.id))!.filePath, "utf8");
  assert.ok(output.includes("[" + fresh + " · "));
  assert.ok(!output.includes("[" + stale + " · "));
});

test("a legacy retrieval without attempt metadata is sufficient only for an unretried stage", async t => {
  const { start, store } = await setup(t);
  for (const retried of [false, true]) {
    const { complete, runId, retry, report } = start();
    if (retried) {
      const ref = retry()!;
      report.claims[0]!.sourceRefs = [ref];
      report.calculations[0]!.sourceRefs = [ref];
    }
    const rows = store.db.prepare("SELECT id, hits_json FROM knowledge_retrievals WHERE run_id = ?").all(runId);
    for (const row of rows) {
      const hits = JSON.parse(String(row.hits_json)) as { stageAttempt?: number }[];
      for (const hit of hits) delete hit.stageAttempt;
      store.db.prepare("UPDATE knowledge_retrievals SET hits_json = ? WHERE id = ?").run(JSON.stringify(hits), String(row.id));
    }
    const result = complete();
    assert.equal(result.status, retried ? "failed" : "waiting_approval");
    assert.deepEqual(result.codes, retried ? ["source_out_of_scope"] : []);
  }
});
