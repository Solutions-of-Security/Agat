import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getInternalReportPack } from "../src/process-packs.js";
import { AgatStore } from "../src/database.js";
import { chooseTableChunks } from "../src/knowledge-table-ranking.js";
import { rankKnowledgeCandidates } from "../src/knowledge-ranking.js";
import { extractCsv, chunkTabularKnowledgeText } from "../src/knowledge-tables.js";
import { checkSelectedCells, selectionSample } from "./knowledge-table-selection-fixtures.js";

test("the large pilot inputs keep the same original file digests across runs", () => {
  assert.equal(createHash("sha256").update(selectionSample("csv").bytes).digest("hex"),
    "923a0e119104e5a1d9dc29598d5a16d7d9647ba880c8ff0768341ce6809dc49e");
  assert.equal(createHash("sha256").update(selectionSample("xlsx").bytes).digest("hex"),
    "b4cf49ee8b55b7882cd5b1a44c4134227669d85ba978d15625867d5f14bd6969");
});

for (const format of ["csv", "xlsx"] as const) {
  test(`selects all nine cells in three ${format} hits from the bottom of the cosine ranking`, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "agat-table-recall-"));
    const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: dir });
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    store.updateModelRouterPolicy({ enabled: false });
    await checkSelectedCells(store, store, format);
  });
}

test("matching nine cells chooses a minimum set with the highest total similarity", () => {
  let state = 20261217;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  for (let iteration = 0; iteration < 1200; iteration++) {
    const candidates = Array.from({ length: 3 + next() % 6 }, (_, index) => ({
      id: "c" + index, mask: (next() >>> 6) % 512, score: (next() % 17 - 8) / 8,
    }));
    const topK = 1 + next() % 6;
    const cells = Array.from({ length: 9 }, (_, index) =>
      new Set(candidates.filter(c => c.mask & (1 << index)).map(c => c.id)));
    const scores = new Map(candidates.map(c => [c.id, c.score]));
    const found = chooseTableChunks(cells, scores, topK);
    const covers = [];
    for (let mask = 1; mask < (1 << candidates.length); mask++) {
      const choice = candidates.filter((_, i) => mask & (1 << i));
      if (choice.length > topK || choice.reduce((sum, c) => sum | c.mask, 0) !== 511) continue;
      covers.push([choice.length, choice.reduce((sum, c) => sum + c.score, 0)]);
    }
    covers.sort(([a, x], [b, y]) => a! - b! || y! - x!);
    if (found) assert.ok(cells.every(ids => found.some(id => ids.has(id))));
    assert.deepEqual(found && [found.length, found.reduce((sum, id) => sum + scores.get(id)!, 0)], covers[0]);
    assert.deepEqual(chooseTableChunks(cells.map(set => new Set([...set].reverse())), scores, topK), found);
  }
});

test("incomplete, ambiguous, over-budget or damaged table candidates cannot displace an ordinary hit", () => {
  const { bytes, table, addresses } = selectionSample("csv");
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const content = extractCsv(bytes).content;
  const rows = chunkTabularKnowledgeText(content, 1200, 160, 2040).map(chunk => ({
    id: "chunk-" + chunk.ordinal, content: chunk.content, content_sha256: sha(chunk.content),
    embedding_json: "[0,1]", embedding_dimensions: 2, document_media_type: "text/csv",
    document_id: "book", original_sha256: sha("original"),
  }));
  const distractor = { ...rows[0]!, id: "distractor", document_id: "copy", original_sha256: "", embedding_json: "[1,0]" };
  const options = { table, topK: 3, vector: [1, 0] };
  const hits = rankKnowledgeCandidates([distractor, ...rows], options);
  assert.ok(hits.every(hit => hit.tableCell && !("embedding_json" in hit.candidate)));
  assert.ok(addresses.every(address => hits.some(hit => String(hit.candidate.content).includes("!" + address + " "))));
  const variants = [
    rows.filter(row => !row.content.includes("!C370 ")),
    rows.map(row => row.content.includes("!C370 ") ? { ...row, content_sha256: sha("other") } : row),
    rows.map(row => ({ ...row, original_sha256: "" })),
    [...rows, ...rows.map(row => ({ ...row, id: "second-" + row.id, document_id: "second" }))],
    [...rows, ...Array.from({ length: 64 }, (_, i) => ({ ...rows[0]!, id: "other" + i, document_id: "file" + i }))],
  ];
  for (const variant of variants) {
    const candidates = [distractor, ...variant];
    const expected = rankKnowledgeCandidates(candidates, { topK: 3, vector: options.vector });
    assert.deepEqual(rankKnowledgeCandidates(candidates, options), expected);
  }
  assert.throws(() => rankKnowledgeCandidates([...rows, { ...distractor, embedding_json: "[0,0]" }], options), /вектор/);
  assert.throws(() => rankKnowledgeCandidates(rows, { ...options, maxCandidates: rows.length - 1 }), /Лимит/);
});

test("three searches cannot evict the only low-score header from the final twenty hits", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "agat-table-overlap-"));
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.updateModelRouterPolicy({ enabled: false });
  const pack = getInternalReportPack(4);
  const embeddingModel = "fixture";
  const collection = String(store.createKnowledgeCollection({ name: "overlap", embeddingModel, chunkSize: 400, chunkOverlap: 370 }).id);
  const data = [["Отдел", "Месяц", "Заявки"], ["Бухгалтерия", "Январь", 8], ["Бухгалтерия", "Февраль", 10]];
  const text = data.map(row => Array.from({ length: 50 }, (_, i) =>
    i % 17 === 0 ? row[i / 17] : "filler" + i).join(",")).join("\n");
  await store.uploadKnowledgeDocument(collection, { name: "sheet.csv", mediaType: "text/csv",
    contentBase64: Buffer.from(text).toString("base64") });
  const worker = store.registerNode({ name: "mixed", enrollmentToken: "test", platform: "test",
    models: [pack.defaults.model], embeddingModels: [embeddingModel] });
  const vectors = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const seen = new Map<string, number>();
  for (let job = store.leaseKnowledgeEmbedding(worker.id); job; job = store.leaseKnowledgeEmbedding(worker.id)) {
    store.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => {
      const cell = /!(A|R|AI)[1-3] /u.exec(chunk.content)?.[0];
      const count = seen.get(cell ?? "") ?? 0;
      if (cell) seen.set(cell, count + 1);
      const embedding = cell && cell !== "!A1 " && count < 3 ? vectors[count]! : [-1, -1, -1];
      return { chunkId: chunk.id, embedding };
    }));
  }
  assert.equal(seen.size, 9);
  const installed = store.installProcessPack(pack.id, { model: pack.defaults.model, version: 4, manifestSha256: pack.manifestSha256,
    knowledgeCollectionIds: [collection] }).installation!;
  store.startProcess(installed.processId, { input: pack.sample.input, startMode: "queue" });
  const lease = store.leaseNext(worker.id)!;
  const { hits, tableCitations } = store.searchKnowledge(worker.id, lease.leaseId, {
    queries: vectors.map(vector => ({ embeddingModel, collectionIds: [collection], vector, topK: 9 })),
  });
  assert.equal(hits.length, 20);
  assert.ok(tableCitations);
  assert.equal(tableCitations.calculation.length, 9);
  assert.equal(tableCitations.values.length, 2);
  for (const address of seen.keys()) {
    const cited: typeof hits = hits.filter(hit => tableCitations.calculation.includes(hit.marker) && hit.content.includes(address));
    assert.equal(cited.length, 1);
    assert.equal(tableCitations.values.includes(cited[0]!.marker), /^!AI[23] /.test(address));
  }
  for (const address of seen.keys()) assert.ok(hits.some(hit => hit.content.includes(address)), address);
  const stored = store.db.prepare("SELECT queries_json FROM knowledge_retrievals WHERE run_id = ?").get(lease.run.id)!;
  const queries = JSON.parse(String(stored.queries_json)) as { tableChunks: string[] }[];
  assert.equal(queries.length, 3);
  assert.equal(queries[0]!.tableChunks.length, 9);
  const actual = new Set(hits.map(hit => hit.provenance.chunkId));
  assert.ok(queries.every(query => query.tableChunks.every(id => actual.has(id))));
  const required = hits.filter(hit => queries[0]!.tableChunks.includes(hit.provenance.chunkId));
  const claim = required.filter(hit => /!AI[23] /u.test(hit.content)).map(hit => hit.marker);
  store.completeLease(worker.id, lease.leaseId, JSON.stringify({ schemaVersion: "business-report.v1", status: "ready",
    summary: "Рост на 25 %", claims: [{ id: "volume", text: "8 → 10", sourceRefs: claim }],
    calculations: [{ id: "growth", operation: "percent_change", operands: [8, 10], result: 25,
      sourceRefs: required.map(hit => hit.marker) }], limitations: ["Причины неизвестны"], artifactRefs: [] }));
  assert.equal(store.getRun(lease.run.id)!.status, "waiting_approval");
});
