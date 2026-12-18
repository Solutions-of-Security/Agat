import assert from "node:assert/strict";
import test from "node:test";
import { readProcessFormFiles, readProcessInputFiles } from "../src/processInputFiles.ts";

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

test("each file is bound to its declared field in schema order before transfer", async () => {
  const fields = [
    {id: "a", type: "file" as const, format: "json" as const, label: "Список", required: true},
    {id: "b", type: "file" as const, format: "json" as const, label: "Справочник", required: false},
    {id: "c", type: "text" as const, label: "Пояснения", required: false},
  ];
  const file1 = new File(["[1]"], "data.JSON");
  const file2 = new File(["[2]"], "data.JSON");
  assert.deepEqual(await readProcessFormFiles(fields, new Map([["b", file2], ["a", file1]])), [
    {name: "data.JSON", fieldId: "a", contentBase64: btoa("[1]")},
    {name: "data.JSON", fieldId: "b", contentBase64: btoa("[2]")},
  ]);
  await assert.rejects(readProcessFormFiles(fields, new Map([["c", file1]])), /поля/);
  await assert.rejects(readProcessFormFiles(fields, new Map([["z", file1]])), /поля/);
  await assert.rejects(readProcessFormFiles(fields, new Map([["a", new File(["[1]"], "data.json.txt")]])), /Список.*JSON/);
  await assert.rejects(readProcessFormFiles(fields, new Map([["b", new File([], "data.json")]])), /Справочник.*непустой/);
  const max = new File([new Uint8Array(5 * 1024 * 1024)], "data.json");
  await assert.rejects(readProcessFormFiles(fields, new Map([["a", max], ["b", file2]])), /5 МиБ/);
});
