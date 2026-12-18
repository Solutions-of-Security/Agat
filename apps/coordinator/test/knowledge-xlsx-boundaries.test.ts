import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { strToU8, unzipSync, Zip, ZipPassThrough } from "fflate";
import { AgatStore } from "../src/database.js";
import { parseKnowledgeFile } from "../src/knowledge-files.js";
import { KNOWLEDGE_XLSX_MEDIA_TYPE as XLSX } from "../src/knowledge-tables.js";
import { xlsxFixture, xlsxMain as main } from "./knowledge-file-fixtures.js";

const rels = "xl/_rels/workbook.xml.rels";
const relationship = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const worksheet = "worksheets/sheet1.xml";
function relation(id: string, target: string, mode = "Internal") {
  return `<Relationship Id="${id}" Type="${relationship}/worksheet" Target="${target}" TargetMode="${mode}"/>`;
}
const pronunciation = '<rPh sb="0" eb="2"><t>とうきょう</t></rPh>';
const text = "<r><t>東</t></r><r><t>京</t></r>";
const inline = (annotation = "") => `<c r="A1" t="inlineStr"><is>${text}${annotation}</is></c>`;

test("XLSX handles phonetic annotations consistently in shared and inline text", async () => {
  assert.ok((await parseKnowledgeFile(xlsxFixture(inline()), XLSX)).content.includes('"Данные"!A1 [inlineStr] = "東京"'));
  const shared = xlsxFixture(undefined, {
    "xl/sharedStrings.xml": `<sst xmlns="${main}"><si>${text}${pronunciation}</si></sst>`,
  });
  for (const bytes of [shared, xlsxFixture(inline(pronunciation))]) {
    await assert.rejects(parseKnowledgeFile(bytes, XLSX), /Фонетические аннотации/);
  }
});

test("a worksheet cannot be counted under two source names", async () => {
  const data = xlsxFixture(undefined, {
    "xl/workbook.xml": `<workbook xmlns="${main}" xmlns:r="${relationship}"><sheets>
      <sheet name="July" sheetId="1" r:id="rId1"/><sheet name="August" sheetId="2" r:id="rId2"/>
      </sheets></workbook>`,
    [rels]: `<Relationships>${relation("rId1", worksheet)}${relation("rId2", "/xl/" + worksheet)}</Relationships>`,
  });
  await assert.rejects(parseKnowledgeFile(data, XLSX), /разные листы|один и тот же|повторный/i);
});

test("the order of duplicate worksheet relationship IDs cannot change extraction", async () => {
  const inside = relation("rId1", worksheet);
  const outside = relation("rId1", "https://invalid.example/data.xml", "External");
  for (const links of [inside + outside, outside + inside]) {
    const data = xlsxFixture(undefined, { [rels]: "<Relationships>" + links + "</Relationships>" });
    await assert.rejects(parseKnowledgeFile(data, XLSX), /Повторный relationship/);
  }
});

test("edge cell IV10000 survives reindex and a rejected workbook has no indexing job", async () => {
  const db = new AgatStore(":memory:", { seedDemo: false });
  try {
    const collection = String(db.createKnowledgeCollection({ name: "Workbook", embeddingModel: "fixture" }).id);
    const upload = (name: string, file: Buffer): Promise<Record<string, unknown>> => db.uploadKnowledgeDocument(collection,
      { name, mediaType: XLSX, contentBase64: file.toString("base64") });
    const data = xlsxFixture(undefined, {
      "xl/worksheets/sheet1.xml": `<worksheet xmlns="${main}"><sheetData><row r="10000">
        <c r="IV10000"><v>120.50</v></c></row></sheetData></worksheet>`,
    });
    const valid = await upload("edge.xlsx", data);
    const id = String(valid.id);
    const stored = db.getKnowledgeDocument(id)!;
    assert.ok(String(stored.content).includes('"Данные"!IV10000 [n] = "120.50"'));
    assert.match(String(stored.contentSha256), /^[a-f0-9]{64}$/);
    assert.equal((await db.reindexKnowledgeDocument(id))?.contentSha256, stored.contentSha256);
    const unsupported = xlsxFixture(inline(pronunciation));
    const rejected = await upload("annotated.xlsx", unsupported);
    const failed = String(rejected.id);
    assert.equal(rejected.status, "failed");
    assert.match(String(rejected.parseError), /Фонетические/);
    assert.deepEqual(db.getKnowledgeDocumentFile(failed)?.bytes, unsupported);
    assert.equal((await db.reindexKnowledgeDocument(failed))?.status, "failed");
    assert.equal(db.getKnowledgeDocument(failed)?.chunkCount, 0);
    assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM knowledge_embedding_jobs WHERE document_id = ?").get(failed)?.n, 0);
  } finally {
    db.close();
  }
});

test("a worksheet with an external target fails without reading the target", async () => {
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end("<worksheet/>"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const external = relation("rId1", `http://127.0.0.1:${address.port}/sheet.xml`, "External");
    const data = xlsxFixture(undefined, { [rels]: "<Relationships>" + external + "</Relationships>" });
    await assert.rejects(parseKnowledgeFile(data, XLSX), /внешний/);
    assert.equal(requests, 0);
  } finally {
    server.close();
    await once(server, "close");
  }
});

// zipSync takes an object, so use the ZIP stream API to construct two entries
// with the same part name, as a faulty writer can do on save.
function duplicatePart(name: string, reversed: boolean) {
  const source = unzipSync(xlsxFixture());
  const parts: Uint8Array[] = [];
  const archive = new Zip((error, data) => {
    if (error) throw error;
    parts.push(data);
  });
  for (const [path, bytes] of Object.entries(source)) {
    const entries = [bytes];
    if (path === name) {
      const original = new TextDecoder().decode(bytes);
      const changed = original.replace("Данные", "Сводка").replace("Заявки", "Расходы")
        .replace('Target="worksheets/', 'Target="/xl/worksheets/').replace("120.50", "90.00");
      assert.notEqual(changed, original, path);
      entries.push(strToU8(changed));
      if (reversed) entries.reverse();
    }
    for (const value of entries) {
      const entry = new ZipPassThrough(path);
      archive.add(entry);
      entry.push(value, true);
    }
  }
  archive.end();
  return Buffer.concat(parts);
}

test("duplicate workbook parts cannot silently replace cell values in either order", async () => {
  for (const path of ["xl/workbook.xml", rels, "xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"]) {
    for (const reversed of [true, false]) {
      const bytes = duplicatePart(path, reversed);
      await assert.rejects(parseKnowledgeFile(bytes, XLSX), /Повторная XML-часть XLSX/);
    }
  }
});
