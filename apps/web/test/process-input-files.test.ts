import assert from "node:assert/strict";
import test from "node:test";
import { readProcessInputFiles } from "../src/processInputFiles.ts";

test("process attachments preserve original bytes and reject unsupported, empty and oversized selections", async () => {
  const bytes = new Uint8Array([37, 80, 68, 70, 0, 255, 128]);
  const files = await readProcessInputFiles([new File([bytes], "source.PDF"), new File(["ФИО: Иванов Иван Иванович"], "source.txt")]);
  assert.deepEqual(new Uint8Array(Buffer.from(files[0]!.contentBase64, "base64")), bytes);
  assert.equal(Buffer.from(files[1]!.contentBase64, "base64").toString("utf8"), "ФИО: Иванов Иван Иванович");
  assert.deepEqual(await readProcessInputFiles([]), []);
  await assert.rejects(readProcessInputFiles([new File([], "empty.txt")]), /Пустой/);
  await assert.rejects(readProcessInputFiles([new File(["test"], "source.exe")]), /Поддерживаются/);
  await assert.rejects(readProcessInputFiles(Array.from({ length: 21 }, () => new File(["x"], "source.txt"))), /20 файлов/);
  await assert.rejects(readProcessInputFiles([new File([new Uint8Array(5 * 1024 * 1024 + 1)], "large.pdf")]), /5 МиБ/);
});
