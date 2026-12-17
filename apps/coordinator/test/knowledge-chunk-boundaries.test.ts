import assert from "node:assert/strict";
import { it } from "node:test";

import { AgatStore } from "../src/database.js";
import { parseKnowledgeFile } from "../src/knowledge-files.js";
import { chunkTabularKnowledgeText, KNOWLEDGE_CSV_MEDIA_TYPE } from "../src/knowledge-tables.js";
import { chunkKnowledgeText, embeddingChunkByteLimit, normalizeKnowledgeCollectionInput } from "../src/knowledge.js";
import { checkUnicodeIndex } from "./knowledge-unicode-fixture.js";

it("sets a separate byte ceiling only for EmbeddingGemma, including namespaced and tagged variants", () => {
  const choose = (embeddingModel: string, chunkSize?: number, chunkOverlap?: number) =>
    normalizeKnowledgeCollectionInput({ name: "test", embeddingModel, chunkSize, chunkOverlap });
  for (const name of ["embeddinggemma", " EmbeddingGemma:latest ", "team/path/EMBEDDINGGEMMA:300m"]) {
    assert.equal(choose(name).chunkSize, 1200);
    assert.equal(embeddingChunkByteLimit(name), 2040);
    assert.equal(choose(name, 1200).chunkSize, 1200);
    assert.equal(choose(name, 400, 0).chunkOverlap, 0);
    assert.equal(choose(name, undefined, 680).chunkOverlap, 680);
  }
  for (const other of ["embeddinggemma-large", "embeddinggemma/other", "other:embeddinggemma"]) {
    assert.equal(choose(other).chunkSize, 1200);
    assert.equal(embeddingChunkByteLimit(other), Infinity);
  }
});

it("keeps UTF-16 pairs together at either boundary including overlap", () => {
  for (const [n, firstEnd, secondStart] of [[399, 399, 239], [239, 400, 241]] as const) {
    const content = "x".repeat(n) + "🙂" + "я".repeat(501);
    const chunks = chunkKnowledgeText(content, 400, 160);
    assert.equal(chunks[0]!.charEnd, firstEnd);
    assert.equal(chunks[1]!.charStart, secondStart);
  }
  assert.throws(() => chunkKnowledgeText("\ud800", 400, 160), /Некорректный текст/);
  assert.throws(() => chunkKnowledgeText("🙂", 1, 0), /размер/);
  assert.throws(() => chunkKnowledgeText("🙂", 400, 400), /перекрытие/);
});

it("covers all non-whitespace code points without changing positions or exceeding size", () => {
  for (const size of [2, 5, 400, 680]) {
    const mixed = "⚙️ 🗺️\n\nЖ. 🙂 foo 𝄞 𐐷\t汉";
    for (const source of ["🙂".repeat(size + 2), mixed.repeat(Math.ceil(3 * size / mixed.length)),
      "a".repeat(size - 1) + "🙂" + "  ".repeat(size) + "中文", "漢".repeat(size * 2)]) {
      for (const overlap of new Set([0, 1, Math.min(160, size - 1), size - 1])) {
        let covered = 0;
        let ordinal = 0;
        const chunks = chunkKnowledgeText(source, size, overlap);
        for (const chunk of chunks) {
          assert.equal(chunk.ordinal, ordinal++);
          assert.ok(chunk.content.length > 0 && chunk.content.length <= size);
          assert.equal(chunk.content, source.slice(chunk.charStart, chunk.charEnd));
          assert.equal(Buffer.from(chunk.content).toString(), chunk.content);
          if (chunk.charStart > covered) assert.equal(source.slice(covered, chunk.charStart).trim(), "");
          covered = Math.max(covered, chunk.charEnd);
        }
        assert.equal(source.slice(covered).trim(), "");
      }
    }
  }
});

it("counts actual bytes and honours both the size and the model limit without dropping text", () => {
  for (const [character, count] of [["q", 1200], ["я", 1020], ["漢", 680], ["🙂", 510]] as const) {
    for (const extra of [0, 1, 2100]) {
      const source = character.repeat(count + extra);
      const chunks = chunkKnowledgeText(source, 1200, 0, 2040);
      assert.equal(chunks[0]!.content, character.repeat(count));
      assert.equal(chunks.map(chunk => chunk.content).join(""), source);
      assert.ok(chunks.every(chunk => chunk.content.length <= 1200 && Buffer.byteLength(chunk.content) <= 2040));
    }
  }
  const mixed = "漢".repeat(679) + "🙂" + "ё".repeat(500);
  assert.equal(chunkKnowledgeText(mixed, 1200, 160, 2040)[0]!.charEnd, 679);
  const padded = chunkKnowledgeText(" ".repeat(100) + "漢".repeat(1200), 1200, 1000, 2040);
  assert.equal(padded[0]!.charStart, 100);
  assert.equal(padded[0]!.charEnd - padded[1]!.charStart, Math.floor(padded[0]!.content.length / 2));
  const dense = chunkKnowledgeText("漢".repeat(3400), 1200, 1000, 2040);
  assert.equal(dense.length, 9);
  assert.ok(dense.every((chunk, index) => chunk.charStart === index * 340));
});

it("packs complete labelled table lines and keeps the newline between them within the byte budget", async () => {
  const exact = "漢".repeat(679) + "\nя\n字\n";
  const chunks = chunkTabularKnowledgeText(exact, 1200, 0, 2040);
  assert.deepEqual(chunks.map(chunk => Buffer.byteLength(chunk.content)), [2040, 3]);
  assert.throws(() => chunkTabularKnowledgeText("漢".repeat(681), 1200, 0, 2040), /Строка таблицы/);
  const csv = "Текст\n" + "漢".repeat(5800) + "🙂\n";
  const { content } = await parseKnowledgeFile(Buffer.from(csv), KNOWLEDGE_CSV_MEDIA_TYPE);
  for (const overlap of [0, 160, 1000]) {
    const parts = chunkTabularKnowledgeText(content, 1200, overlap, 2040);
    assert.ok(parts.length > 3);
    const seen = new Map<number, string>();
    for (const part of parts) {
      assert.equal(part.content, content.slice(part.charStart, part.charEnd));
      assert.ok(part.content.length <= 1200 && Buffer.byteLength(part.content) <= 2040);
      for (const line of part.content.split("\n")) {
        const match = /!A2 .*\(часть (\d+)\/\d+\) = (.*)/u.exec(line);
        if (match) seen.set(Number(match[1]), JSON.parse(match[2]!));
      }
    }
    assert.equal([...seen.values()].join(""), "漢".repeat(5800) + "🙂");
  }
});

it("preserves Unicode chunks in SQLite, leases and repeated indexing", async () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try { await checkUnicodeIndex(store, store); } finally { store.close(); }
});
