import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import type { AgatStore } from "../src/database.js";
import { KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE } from "../src/knowledge-tables.js";
import { getInternalReportPack } from "../src/process-packs.js";

export function tableWorkbook(rows: (string | number)[][]) {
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
  // ZIP stores local date fields. Use the same wall clock in every time zone.
  return Buffer.from(zipSync({
    "xl/workbook.xml": strToU8(`<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Данные" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet xmlns="${ns}"><sheetData>${data}</sheetData></worksheet>`),
  }, { mtime: new Date(2020, 0, 1, 0, 0, 0) }));
}

export function selectionSample(format: "csv" | "xlsx") {
  const rows: (string | number)[][] = [["Отдел", "Месяц", "Заявки", "Часы"],
    ...Array.from({ length: 400 }, (_, i) => ["Бухгалтерия филиала " + i, i % 2 ? "Январь" : "Февраль", i + 4, i + 2])];
  rows[124] = ["Бухгалтерия", "Январь", 8, 12];
  rows[369] = ["Бухгалтерия", "Февраль", 10, 15];
  const bytes = format === "csv" ? Buffer.from(rows.map(row => row.join(",")).join("\n") + "\n") : tableWorkbook(rows);
  const mediaType = format === "csv" ? KNOWLEDGE_CSV_MEDIA_TYPE : KNOWLEDGE_XLSX_MEDIA_TYPE;
  const table = { sheet: format === "csv" ? "CSV" : "Данные", groupColumn: "Отдел", group: "Бухгалтерия",
    periodColumn: "Месяц", firstPeriod: "Январь", secondPeriod: "Февраль", valueColumn: "Заявки", operation: "percent_change" } as const;
  const input = JSON.stringify({ schemaVersion: "report-request.v3",
    question: "Как изменилось число заявок в бухгалтерии с января по февраль?",
    requirements: ["Рассчитай изменение в процентах только для бухгалтерии.", "Укажи источники и пределы выводов"], table });
  const addresses = [1, 125, 370].flatMap(i => ["A", "B", "C"].map(column => column + i));
  return { mediaType, bytes, input, table, addresses };
}

export async function checkSelectedCells(first: AgatStore, second: AgatStore, format: "csv" | "xlsx", project = "default",
  location: { region?: string; residencyDomain?: string } = {}) {
  const sample = selectionSample(format);
  const name = "select-" + randomUUID().slice(0, 8), embeddingModel = name + "/embeddinggemma";
  const collection = String(first.createKnowledgeCollection({ name, embeddingModel }, project).id);
  const doc = await first.uploadKnowledgeDocument(collection, { name: name + "." + format, mediaType: sample.mediaType,
    contentBase64: sample.bytes.toString("base64") }, project);
  assert.ok("id" in doc);
  // More than one PostgreSQL cursor page, including plain text that looks
  // like table evidence. It cannot qualify as an extracted spreadsheet.
  const decoy = first.ingestKnowledgeDocument(collection, { name: "copy", content:
    (JSON.stringify(sample.table.sheet) + '!C370 [text] = "999"\n').repeat(1000) }, project);
  const worker = first.registerNode({ name, models: [name], embeddingModels: [embeddingModel],
    platform: "test", enrollmentToken: "test", ...location });
  try {
    let count = 0, total = 0;
    for (let job = first.leaseKnowledgeEmbedding(worker.id); job; job = first.leaseKnowledgeEmbedding(worker.id)) {
      assert.ok(job.document.id === doc.id || job.document.id === decoy.id);
      total += job.chunks.length;
      if (job.document.id === doc.id) count += job.chunks.length;
      first.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({
        chunkId: chunk.id, embedding: job.document.id === doc.id && sample.addresses.some(a => chunk.content.includes("!" + a + " ")) ? [-1, 0] : [1, 0],
      })));
    }
    assert.ok(total > 64);
    assert.equal(count, format === "csv" ? 50 : 62);
    const pack = getInternalReportPack(4);
    const installed = first.installProcessPack(pack.id, { model: name, manifestSha256: pack.manifestSha256,
      version: 4, knowledgeCollectionIds: [collection] }, project).installation!;
    const instance = first.startProcess(installed.processId, { input: sample.input, startMode: "queue" }, project)!;
    const lease = first.leaseNext(worker.id)!;
    assert.equal(lease.knowledge.inputFromLastTransform, true);
    assert.equal(lease.context.at(-1)?.output, lease.run.input);
    assert.equal(lease.run.id, instance.runId);
    const { hits, tableCitations } = second.searchKnowledge(worker.id, lease.leaseId, {
      queries: [{ embeddingModel, collectionIds: [collection], vector: [1, 0], topK: 3 }],
    });
    assert.equal(hits.length, 3);
    for (const hit of hits) {
      assert.equal(hit.provenance.documentId, doc.id);
      assert.equal(hit.score, -1, "cell selection must not inflate cosine similarity");
    }
    for (const address of sample.addresses) assert.ok(hits.some(hit => hit.content.includes("!" + address + " ")), address);
    const stored = first.getRunKnowledgeSources(lease.run.id, project)!;
    assert.deepEqual(stored.map(s => [s.marker, s.content, s.provenance]), hits.map(s => [s.marker, s.content, s.provenance]));
    const query = first.db.prepare("SELECT queries_json FROM knowledge_retrievals WHERE run_id = ?").get(lease.run.id)!;
    const [record] = JSON.parse(String(query.queries_json));
    assert.deepEqual(record.tableChunks.sort(), hits.map(s => s.provenance.chunkId).sort());
    assert.doesNotMatch(String(query.queries_json), /Бухгалтерия|Январь|Февраль/);
    const sourceRefs = hits.map(s => s.marker);
    const claims = hits.filter(s => /!C(?:125|370) /u.test(s.content)).map(s => s.marker);
    assert.ok(tableCitations);
    assert.deepEqual([...tableCitations.calculation].sort(), [...sourceRefs].sort());
    assert.deepEqual([...tableCitations.values].sort(), [...claims].sort());
    assert.equal(tableCitations.values.length, 2);
    assert.deepEqual(Object.keys(tableCitations).sort(), ["calculation", "values"]);
    first.completeLease(worker.id, lease.leaseId, JSON.stringify({ schemaVersion: "business-report.v1",
      status: "ready", summary: "Рост на 25 %", claims: [{ id: "counts", text: "8 → 10", sourceRefs: claims }],
      calculations: [{ id: "growth", operation: "percent_change", operands: [8, 10], result: 25, sourceRefs }],
      limitations: ["Причины неизвестны"], artifactRefs: [] }));
    const run = second.getRun(lease.run.id, project)!;
    assert.equal(run.status, "waiting_approval");
    const stage = (run.stages as { id: string; status: string }[]).find(s => s.status === "waiting_approval")!;
    assert.equal(first.listRunArtifacts(lease.run.id).length, 0);
    first.decideApproval(stage.id, true, project);
    assert.equal(second.getProcessInstance(String(instance.id), project)!.status, "completed");
    assert.deepEqual(first.listRunArtifacts(lease.run.id).map(item => item.name), ["internal-report.md"]);
  } finally {
    first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker.id);
  }
}
