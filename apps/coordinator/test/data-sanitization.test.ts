import assert from "node:assert/strict";
import test from "node:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { sanitizeData, sanitizeProcessTexts, SanitizationInputError } from "../src/data-sanitization.js";
import { docxFile, pdfFile } from "./knowledge-file-fixtures.js";

const textFile = (content: string, name = "source.txt") => ({ name, content });

test("sanitizes personal and commercial text and applies aliases consistently across content and filenames", async () => {
  const result = await sanitizeData({ files: [
    textFile('Иванов Иван Иванович; ООО «Север»; ivanov@sever.ru; +7 (999) 123-45-67; ИНН: 7701234567; Цена: 120 000 руб.', "Иванов_Север.txt"),
    textFile('Письмо Иванову Ивану Ивановичу. Север. 89991234567. См. [исходник](Иванов_Север.txt).', "second.md"),
  ], entities: [{ kind: "person", aliases: ["Иванов Иван Иванович", "Иванову Ивану Ивановичу"] }] });
  assert.equal(result.reviewRequired, true);
  assert.deepEqual(result.files.map(file => file.name), ["document_001.txt", "document_002.md"]);
  assert.match(result.files[0]!.content, /PERSON_001; ORGANIZATION_001; EMAIL_001; PHONE_001/);
  assert.match(result.files[1]!.content, /PERSON_001.*ORGANIZATION_001.*PHONE_001/s);
  assert.match(result.files[1]!.content, /\(document_001\.txt\)/);
  assert.doesNotMatch(JSON.stringify({ ...result, archiveBase64: undefined }), /Иванов|Север|sever\.ru|7701234567|120 000/);
  const archive = unzipSync(Buffer.from(result.archiveBase64, "base64"));
  assert.deepEqual(Object.keys(archive), ["document_001.txt", "document_002.md", "docs/sanitization-report.json"]);
  const report = JSON.parse(strFromU8(archive["docs/sanitization-report.json"]!));
  assert.equal(report.files[0].content, undefined);
  assert.doesNotMatch(strFromU8(archive["docs/sanitization-report.json"]!), /Иванов|Север|sever/);
  assert.equal(strFromU8(archive["document_001.txt"]!), result.files[0]!.content);
});

test("always removes quoted secrets, access tokens, private keys and credentials inside URLs", async () => {
  const result = await sanitizeData({ options: { personal: true, commercial: false }, files: [textFile(
    'Пароль: "сложный пароль с пробелами"\nsecret=\'another secret\'\nAuthorization: Bearer token.example.value\n'
    + 'https://user:password@server.internal/file\nhttps://host.com/file?token=veryprivate\n'
    + '-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\nsk-1234567890abcdefghijklmnop',
  )] });
  assert.doesNotMatch(result.files[0]!.content, /сложный|пробелами|another|token\.example|user:password|veryprivate|abc123|1234567890/);
  assert.ok(result.files[0]!.counts.secret! >= 7);
  assert.ok(result.warnings.some(value => /Декоммерциализация отключена/.test(value)));
});

test("JSON traversal preserves structure and ordinary values while masking typed identifiers and nested sensitive fields", async () => {
  const input = { employee: { name: "John Smith", email: "john@example.org", id: 12345 },
    company: { name: "Example Company" }, price: 5000, details: [null, false, 42, "Public information"],
    password: "never-save-this", __metadata: { count: 9 } };
  const result = await sanitizeData({ files: [textFile(JSON.stringify(input), "data.json")] });
  const output = JSON.parse(result.files[0]!.content);
  assert.match(output.employee.name, /^PERSON_/);
  assert.match(output.employee.email, /^EMAIL_/);
  assert.match(output.employee.id, /^PERSON_/);
  assert.match(output.company.name, /^ORGANIZATION_/);
  assert.match(output.price, /^AMOUNT_/);
  assert.equal(output.__metadata.count, 9);
  assert.deepEqual(output.details, input.details);
  assert.doesNotMatch(result.files[0]!.content, /John Smith|Example Company|never-save-this/);
  assert.ok(result.files[0]!.warnings.some(value => /строковыми/.test(value)));
});

test("JSON keeps exact public numbers and distinguishes adjacent large identifiers across batch and process outputs", async () => {
  const text = '{"observations":[9007199254740993,0.12345678901234567890,-0,1e400,1.00E-08],"employeeId":[9007199254740992,9007199254740993],"rawJSON":"123"}';
  const batch = await sanitizeData({ files: [textFile(text, "data.json")] });
  const process = sanitizeProcessTexts([{ text, format: "json" }], {});
  for (const output of [batch.files[0]!.content, process.contents[0]!]) {
    assert.match(output.replace(/\s+/g, ""), /\[9007199254740993,0\.12345678901234567890,-0,1e400,1\.00E-08\]/);
    assert.deepEqual(JSON.parse(output).employeeId, ["PERSONAL_ID_001", "PERSONAL_ID_002"]);
    assert.equal(JSON.parse(output).rawJSON, "123");
  }
});

test("JSON duplicate keys fail before data loss, including escaped keys and nested objects", async () => {
  for (const text of ['{"note":"old","note":"new"}', '[{"id":1,"\\u0069d":2}]', '{"x":{"nested":1},"x":{}}']) {
    await assert.rejects(sanitizeData({ files: [textFile(text, "data.json")] }), /повторяющиеся ключи JSON/);
    assert.throws(() => sanitizeProcessTexts([{ text, format: "json" }], {}), /повторяющиеся ключи JSON/);
  }
  const input = [{ note: 'Quote ": and slash \\ and colon :' }, { note: "another value", "a:b": true }];
  const result = sanitizeProcessTexts([{ text: JSON.stringify(input), format: "json" }], {});
  assert.deepEqual(JSON.parse(result.contents[0]!), input);
});

test("CSV and TSV quote expressions starting with a negative number but retain signed measurements", async () => {
  for (const format of ["csv", "tsv"] as const) {
    const text = 'reading\n-1+2\n-0.125\n-2E-4\n" \t-2*3"\n"\n=1+1"\n';
    const [output] = sanitizeProcessTexts([{ text, format }], {}).contents;
    assert.equal(output, "reading\r\n'-1+2\r\n-0.125\r\n-2E-4\r\n" +
      (format === "tsv" ? "\"' \t-2*3\"" : "' \t-2*3") + "\r\n\"'\n=1+1\"\r\n");
  }
});

test("CSV detects separators outside quotes, handles multiline fields, and neutralizes executable cells", async () => {
  const source = '"name";"email";"note, with, commas";"price"\r\n"Jane Doe";jane@example.org;"Two lines\nwith ""quotes""";1500\r\nJane Doe;;=HYPERLINK(""bad"");0\r\n';
  // A quoted CSV formula is a literal cell, never evaluated during processing.
  const valid = source.replace('=HYPERLINK(""bad"")', '"=HYPERLINK(""bad"")"');
  const result = await sanitizeData({ files: [textFile(valid, "table.csv")] });
  assert.match(result.files[0]!.content, /PERSON_001;EMAIL_001;"Two lines\nwith ""quotes""";AMOUNT_/);
  assert.match(result.files[0]!.content, /PERSON_001;;"'=HYPERLINK/);
  assert.doesNotMatch(result.files[0]!.content, /Jane Doe|jane@example.org|1500/);
});

test("modes are independent; secrets and neutral file names apply in both modes", async () => {
  const source = 'ООО «Север»; person@example.org; password=do-not-retain';
  const personal = await sanitizeData({ options: { personal: true, commercial: false }, files: [textFile(source, "Север.txt")] });
  assert.match(personal.files[0]!.content, /ООО «Север»/);
  assert.doesNotMatch(personal.files[0]!.content, /person@example.org|do-not-retain/);
  const commercial = await sanitizeData({ options: { personal: false, commercial: true }, files: [textFile(source)] });
  assert.match(commercial.files[0]!.content, /person@example.org/);
  assert.doesNotMatch(commercial.files[0]!.content, /Север|do-not-retain/);
  assert.equal(personal.files[0]!.name, "document_001.txt");
});

test("DOCX exports only sanitized extracted text and explicitly reports omitted elements", async () => {
  const parts = unzipSync(docxFile('<w:p><w:r><w:t>Employee: John Smith</w:t></w:r></w:p>'));
  parts["docProps/core.xml"] = strToU8("<creator>Private Metadata Author</creator>");
  parts["word/header1.xml"] = strToU8("<header>Private Header</header>");
  parts["word/media/image1.png"] = new Uint8Array([1, 2, 3]);
  const result = await sanitizeData({ files: [{ name: "Private Client.docx", contentBase64: Buffer.from(zipSync(parts)).toString("base64") }] });
  assert.equal(result.files[0]!.name, "document_001.txt");
  assert.equal(result.files[0]!.mediaType, "text/plain");
  assert.match(result.files[0]!.content, /PERSON_001/);
  assert.doesNotMatch(result.files[0]!.content, /John Smith|Private/);
  assert.ok(result.files[0]!.warnings.some(value => /Часть исходного документа/.test(value)));
  assert.deepEqual(Object.keys(unzipSync(Buffer.from(result.archiveBase64, "base64"))), ["document_001.txt", "docs/sanitization-report.json"]);
});

test("PDF text is sanitized and exported as TXT; scans fail without presenting a cleaned original", async () => {
  const result = await sanitizeData({ files: [{ name: "Private.pdf", contentBase64: pdfFile(["Email: person@example.org"]).toString("base64") }] });
  assert.match(result.files[0]!.content, /EMAIL_001/);
  assert.equal(result.files[0]!.name, "document_001.txt");
  assert.ok(result.files[0]!.warnings.some(value => /PDF\/DOCX преобразован в TXT/.test(value)));
  await assert.rejects(sanitizeData({ files: [{ name: "Secret.pdf", contentBase64: pdfFile([""]).toString("base64") }] }), error => {
    assert.ok(error instanceof SanitizationInputError); assert.doesNotMatch(error.message, /Secret/); return true;
  });
});

test("literal dictionaries escape regex syntax, support case, Unicode variants and aliases", async () => {
  const result = await sanitizeData({ entities: [
    { kind: "organization", aliases: ["ACME (R&D)+", "АКМЕ", "акме-бренд"] },
    { kind: "person", aliases: ["Алёна Петрова", "Петровой Алёне", "a.petrovа"] },
  ], files: [textFile("ACME (R&D)+; АКМЕ; акме-бренд; Алена Петрова; Петровой Алёне; a.petrovа.")] });
  assert.equal(result.files[0]!.content, "ORGANIZATION_001; ORGANIZATION_001; ORGANIZATION_001; PERSON_001; PERSON_001; PERSON_001.");
});

test("rejects unsupported, oversized, ambiguous, malformed and binary inputs without returning originals", async () => {
  const invalid: unknown[] = [null, { files: [] }, { files: Array.from({ length: 21 }, () => textFile("x")) },
    { files: [textFile("data", "secret.xlsx")] }, { files: [{ name: "secret.txt", contentBase64: "***" }] },
    { files: [textFile("data")], options: { personal: false, commercial: false } },
    { files: [textFile("data")], options: { personal: "true" } },
    { files: [textFile("secret"), textFile("other", "SOURCE.TXT")] },
    { files: [textFile("{secret", "data.json")] }, { files: [textFile('name,email\n"unterminated', "data.csv")] },
    { files: [textFile("a,b\nc", "data.csv")] }, { files: [textFile("x\0y")] },
    { files: [{ name: "secret.txt", contentBase64: Buffer.from([0xff, 0xfe]).toString("base64") }] },
    { files: [textFile("a".repeat(1_000_001))] }, { files: [textFile("a".repeat(5 * 1024 * 1024 + 1))] },
    { files: [textFile("x")], entities: [{ kind: "person", aliases: ["A"] }] },
  ];
  for (const input of invalid) await assert.rejects(sanitizeData(input), SanitizationInputError);
});

test("rejects aliases that collapse distinct JSON keys instead of losing data", async () => {
  await assert.rejects(sanitizeData({ files: [textFile('{"Example":1,"Example Ltd":2}', "data.json")],
    entities: [{ kind: "organization", aliases: ["Example", "Example Ltd"] }] }), /одинаковые ключи JSON/);
});

test("each request has a fresh dictionary; no secret or entity mappings cross batch boundaries", async () => {
  const first = await sanitizeData({ files: [textFile("Employee: First Person")] });
  const second = await sanitizeData({ files: [textFile("Employee: Second Person")] });
  assert.match(first.files[0]!.content, /PERSON_001/);
  assert.match(second.files[0]!.content, /PERSON_001/);
  assert.doesNotMatch(JSON.stringify(second), /First Person/);
});

test("generated markers cannot repeat existing sensitive values, and encoded file references are updated", async () => {
  const result = await sanitizeData({ files: [
    textFile("password=SECRET_001", "Документ.txt"),
    textFile(`[источник](${encodeURIComponent("Документ.txt")})`, "links.md"),
  ] });
  assert.equal(result.files[0]!.content, "password=SECRET_002");
  assert.equal(result.files[1]!.content, "[источник](document_001.txt)");
});
