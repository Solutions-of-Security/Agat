import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { AgatStore } from "../src/database.js";
import type { KnowledgeTextChunk } from "../src/knowledge.js";

type SavedChunk = KnowledgeTextChunk & { id: string; contentSha256: string };

export async function checkUnicodeIndex(
  writer: AgatStore, reader: AgatStore, project = "default", location: { region?: string; residencyDomain?: string } = {},
) {
  const name = "unicode-" + randomUUID().slice(0, 8);
  const embeddingModel = name + "/EmbeddingGemma:latest";
  const collection = writer.createKnowledgeCollection({ name, embeddingModel, chunkSize: 680 }, project);
  assert.equal(collection.chunkSize, 680);
  const id = String(collection.id);
  for (const char of ["\u0000", "\ud800", "\udfff"]) {
    assert.throws(() => writer.ingestKnowledgeDocument(id, { name, content: "а" + char + "б" }, project), /Некорректный текст/);
  }
  const content = "漢".repeat(518) + "🙂" + "漢".repeat(159) + "🚀" + "語".repeat(1100);
  const document = writer.ingestKnowledgeDocument(id, { name, content }, project);
  const node = reader.registerNode({ name, platform: "test", enrollmentToken: "store", models: [name],
    embeddingModels: [embeddingModel], ...location });
  try {
    let first: SavedChunk[] | undefined;
    for (const reindex of [false, true]) {
      if (reindex) await reader.reindexKnowledgeDocument(String(document.id), project);
      const saved = reader.getKnowledgeDocument(String(document.id), project)!;
      assert.equal(saved.content, content);
      const chunks = saved.chunks as SavedChunk[];
      assert.equal(chunks.length, 4);
      assert.equal(chunks[0]!.charEnd, 679);
      assert.equal(chunks[1]!.charStart, 520);
      for (const chunk of chunks) {
        assert.equal(chunk.content, content.slice(chunk.charStart, chunk.charEnd));
        assert.equal(chunk.content, Buffer.from(chunk.content).toString());
        assert.equal(chunk.contentSha256, createHash("sha256").update(chunk.content).digest("hex"));
        assert.ok(Buffer.byteLength(chunk.content) <= 2040);
      }
      if (first) assert.deepEqual(chunks, first);
      first = chunks;
      const job = writer.leaseKnowledgeEmbedding(node.id)!;
      assert.equal(job.document.id, document.id);
      assert.deepEqual(job.chunks, chunks.map(({ id, ordinal, content }) => ({ id, ordinal, content })));
      writer.completeKnowledgeEmbedding(node.id, job.leaseId, job.chunks.map(({ id: chunkId }) => ({ chunkId, embedding: [1, 0] })));
      assert.equal(reader.getKnowledgeDocument(String(document.id), project)!.status, "ready");
    }
  } finally {
    writer.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(node.id);
  }
}
