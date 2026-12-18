import assert from "node:assert/strict";
import test from "node:test";
import { AgatStore } from "../src/database.js";
import { parseKnowledgeFile } from "../src/knowledge-files.js";
import { extractCsv, KNOWLEDGE_CSV_MEDIA_TYPE as CSV } from "../src/knowledge-tables.js";

function readCell(content: string, address: string) {
  return content.split("\n").filter(line => line.startsWith('"CSV"!' + address + " [text]"))
    .map(line => JSON.parse(line.slice(line.indexOf(" = ") + 3))).join("");
}

test("CSV counts decoded values in UTF-16 independent of encoding, quoting and column order", async () => {
  const row = (left: string, right: string) => Buffer.from(left + "," + right);
  const latin = "a".repeat(32_000);
  for (const value of [latin, "Я".repeat(32_000), "界".repeat(32_000), "🧭".repeat(16_000)]) {
    const parsed = extractCsv(row(latin, value));
    assert.ok(readCell(parsed.content, "A1") === latin);
    assert.ok(readCell(parsed.content, "B1") === value);
    const swapped = extractCsv(row(value, latin));
    assert.ok(readCell(swapped.content, "A1") === value);
    assert.ok(readCell(swapped.content, "B1") === latin);
  }
  const escaped = '"'.repeat(32_000);
  const quoted = '"' + escaped.replaceAll('"', '""') + '";"первая\nстрока"\r\n2;0012';
  const result = await parseKnowledgeFile(Buffer.from(quoted), CSV);
  assert.ok(readCell(result.content, "A1") === escaped);
  assert.equal(readCell(result.content, "B1"), "первая\nстрока");
  assert.equal(readCell(result.content, "B2"), "0012");
});

test("CSV rejects one unit beyond a logical record and resets its counter for the next row", () => {
  const two = "x".repeat(32_000) + "," + "y".repeat(32_000);
  assert.throws(() => extractCsv(Buffer.from(two + ",1")), /64 000/);
  const exact = extractCsv(Buffer.from(two + ",\n1,2,3"));
  assert.equal(readCell(exact.content, "C2"), "3");
  assert.throws(() => extractCsv(Buffer.from("🧭".repeat(16_000) + "x")), /32 000/);
});

test("CSV row 10000 persists with its address and 10001 leaves only a retryable original", async () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const collection = String(store.createKnowledgeCollection({ name: "Rows", embeddingModel: "fixture", chunkSize: 4000, chunkOverlap: 0 }).id);
    const upload = (name: string, data: string): Promise<Record<string, unknown>> => store.uploadKnowledgeDocument(
      collection, { name, mediaType: CSV, contentBase64: Buffer.from(data).toString("base64") });
    // A quoted newline is part of row 2 and the empty third row still counts.
    const rows = 'value\r\n"two\r\nlines"\r\n\r\n' + "а\r\n".repeat(9996) + "конец\r\n";
    const valid = await upload("valid.csv", rows);
    assert.equal(valid.status, "pending");
    const last = '"CSV"!A10000 [text] = "конец"';
    const checkLast = () => {
      const doc = store.getKnowledgeDocument(String(valid.id))!;
      assert.ok(String(doc.content).includes(last));
      assert.ok((doc.chunks as Array<{content: string}>).at(-1)?.content.includes(last));
    };
    checkLast();
    await store.reindexKnowledgeDocument(String(valid.id));
    checkLast();
    const extra = rows + "лишняя";
    const failed = await upload("over.csv", extra);
    const id = String(failed.id);
    assert.equal(failed.status, "failed");
    assert.match(String(failed.parseError), /10 000/);
    assert.equal(failed.chunkCount, 0);
    assert.equal(store.getKnowledgeDocumentFile(id)?.bytes.toString(), extra);
    assert.equal((await upload("again.csv", extra)).id, id);
    assert.equal((await store.reindexKnowledgeDocument(id))?.status, "failed");
    assert.equal(store.getKnowledgeDocument(id)?.chunkCount, 0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM knowledge_embedding_jobs WHERE document_id = ?").get(id)?.n, 0);
  } finally {
    store.close();
  }
});

test("a delimiter next to a quoted field wins over punctuation inside a plain value", () => {
  const encoded = '"'.repeat(64_002); // opening and closing quotes around 32,000 escaped quotes
  for (const [delimiter, value] of [[",", "x;y;z"], [",", "x\ty\tz"], [";", "a,b,c"], ["\t", "a;b,c;d"]] as const) {
    for (const [a, b] of [[encoded, value], [value, encoded]] as const) {
      const csv = a + delimiter + b + "\r\n1" + delimiter + "200";
      const parsed = extractCsv(Buffer.from(csv));
      assert.ok(readCell(parsed.content, "A1") === (a === encoded ? '"'.repeat(32_000) : value));
      assert.ok(readCell(parsed.content, "B1") === (b === encoded ? '"'.repeat(32_000) : value));
      assert.equal(readCell(parsed.content, "B2"), "200");
    }
  }
});

test("ambiguous unquoted CSV keeps the original delimiter on reindex", () => {
  const first = "a".repeat(31_998) + ";," + "b".repeat(31_998) + ";,;";
  const parsed = extractCsv(Buffer.from(first + "\r\none;,two;,;"));
  assert.equal(readCell(parsed.content, "A2"), "one;");
  assert.equal(readCell(parsed.content, "B2"), "two;");
  assert.equal(readCell(parsed.content, "C2"), ";");
});

test("CSV removes exactly one UTF-8 signature and counts any subsequent U+FEFF as data", () => {
  const first = "\ufeff\ufeff" + "a".repeat(31_999);
  const row = first + "," + "b".repeat(32_000);
  const data = extractCsv(Buffer.from(row));
  assert.ok(readCell(data.content, "A1") === first.slice(1));
  assert.throws(() => extractCsv(Buffer.from(row + ",c")), /64 000/);
});
