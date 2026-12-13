import assert from "node:assert/strict";
import test from "node:test";
import { readSanitizationFiles, sanitizedArchive, sanitizationEntities } from "../src/dataSanitization.ts";

test("file inputs preserve bytes and reject unsupported or oversized batches before uploading", async () => {
  const bytes = new Uint8Array([0, 255, 128, 65]);
  const files = await readSanitizationFiles([new File(["Иванов"], "person.txt"), new File([bytes], "input.PDF")]);
  assert.equal(Buffer.from(files[0]!.contentBase64!, "base64").toString(), "Иванов");
  assert.deepEqual(Buffer.from(files[1]!.contentBase64!, "base64"), Buffer.from(bytes));
  await assert.rejects(readSanitizationFiles([new File(["binary"], "private.xlsx")]), /Поддерживаются/);
  await assert.rejects(readSanitizationFiles(Array.from({ length: 21 }, () => new File([], "test.txt"))), /20 файлов/);
  await assert.rejects(readSanitizationFiles([new File([new Uint8Array(5 * 1024 * 1024 + 1)], "large.txt")]), /5 МиБ/);
});

test("dictionary lines preserve alias groups and archive downloads decode bytes losslessly", async () => {
  assert.deepEqual(sanitizationEntities(" Иванов | Иванову \n\nПетров", "ООО «Пример» | Primer"), [
    { kind: "person", aliases: ["Иванов", "Иванову"] }, { kind: "person", aliases: ["Петров"] },
    { kind: "organization", aliases: ["ООО «Пример»", "Primer"] },
  ]);
  const bytes = Buffer.from([80, 75, 0, 255]);
  const archive = sanitizedArchive(bytes.toString("base64"));
  assert.equal(archive.type, "application/zip");
  assert.deepEqual(Buffer.from(await archive.arrayBuffer()), bytes);
});
