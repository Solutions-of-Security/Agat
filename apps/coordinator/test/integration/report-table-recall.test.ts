import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { cosineSimilarity, embeddingChunkByteLimit } from "../../src/knowledge.js";
import { chunkTabularKnowledgeText, extractCsv, extractXlsx } from "../../src/knowledge-tables.js";
import { rankKnowledgeCandidates } from "../../src/knowledge-ranking.js";
import { selectionSample } from "../knowledge-table-selection-fixtures.js";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

test("compare coverage of the same nine cells with one shared set of local vectors", { timeout: 180_000 }, async () => {
  const model = "embeddinggemma:latest";
  const port = Number(process.env.AGAT_TEST_REPORT_OLLAMA_PORT ?? "11434");
  assert.ok(Number.isInteger(port) && port > 1023 && port <= 65535);
  const origin = "http://127.0.0.1:" + port;
  async function call(route: string, body?: object) {
    const response = await fetch(origin + route, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(60_000),
      ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
    });
    assert.equal(response.status, 200);
    return await response.json();
  }
  const identity = async () => {
    const tags = await call("/api/tags");
    const tag = tags.models.find((item: { name: string }) => item.name === model);
    const info = await call("/api/show", { model });
    assert.ok(tag && !tag.remote_host && !tag.remote_model && !info.remote_host && !info.remote_model);
    assert.ok(info.capabilities.includes("embedding"));
    assert.match(tag.digest, /^[a-f0-9]{64}$/);
    return tag.digest;
  };
  const modelSha256 = await identity();
  async function embed(input: string[]): Promise<number[][]> {
    const body = await call("/api/embed", { model, input, truncate: false, options: { num_ctx: 2048 } });
    assert.equal(body.model, model);
    assert.equal(body.embeddings.length, input.length);
    return body.embeddings;
  }

  const observations = [];
  for (const format of ["csv", "xlsx"] as const) {
    const sample = selectionSample(format);
    const { content } = (format === "csv" ? extractCsv : extractXlsx)(sample.bytes);
    const chunks = chunkTabularKnowledgeText(content, 1200, 160, embeddingChunkByteLimit(model));
    const [vector] = await embed([sample.input]);
    assert.ok(vector);
    const vectors: number[][] = [];
    for (let i = 0; i < chunks.length; i += 16) {
      vectors.push(...await embed(chunks.slice(i, i + 16).map(c => c.content)));
    }
    const candidates = chunks.map((chunk, i) => ({
      id: "chunk-" + i, ordinal: i, document_id: "test", document_media_type: sample.mediaType,
      original_sha256: digest(sample.bytes), content: chunk.content, content_sha256: digest(chunk.content),
      embedding_json: JSON.stringify(vectors[i]), embedding_dimensions: vectors[i]!.length,
    }));
    const result = (topK: number, exact: boolean) => {
      const hits = rankKnowledgeCandidates(candidates, { vector, topK, ...(exact ? { table: sample.table } : {}) });
      assert.ok(hits.length <= topK);
      const cells = sample.addresses.filter(address => hits.some(hit => String(hit.candidate.content).includes("!" + address + " ")));
      return { ordinals: hits.map(hit => hit.candidate.ordinal), cells };
    };
    const trials = [2, 3, 6].map(topK => {
      const cosine = result(topK, false), selected = result(topK, true);
      if (topK === 2) assert.deepEqual(selected, cosine);
      else assert.deepEqual(selected.cells, sample.addresses);
      return { topK, cosine, selected };
    });
    const order = vectors.map((v, index) => ({ index, score: cosineSimilarity(vector, v)! }))
      .sort((a, b) => b.score - a.score);
    const cellRanks = Object.fromEntries(sample.addresses.map(address => [address,
      1 + order.findIndex(hit => chunks[hit.index]!.content.includes("!" + address + " "))]));
    assert.ok(Object.values(cellRanks).every(rank => rank > 0));
    observations.push({ format, rows: 401, chunks: chunks.length, cellRanks, extractionSha256: digest(content),
      querySha256: digest(sample.input), dimensions: vector.length, vectorsSha256: digest(JSON.stringify([vector, ...vectors])), trials });
  }
  assert.equal(await identity(), modelSha256);
  console.log("TABLE_RECALL " + JSON.stringify({
    model, modelSha256, chunkSize: 1200, overlap: 160, candidates: "synthetic", generation: false, observations,
  }));
});
