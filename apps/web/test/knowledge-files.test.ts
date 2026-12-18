import assert from "node:assert/strict";
import test from "node:test";
import { sourcesForAttempts } from "../../coordinator/src/knowledge-attempts.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readKnowledgeFile, MAX_KNOWLEDGE_FILE_BYTES, knowledgeReport, knowledgeSourceHref } from "../src/knowledge.ts";
import { KnowledgePreviewContent } from "../src/components/KnowledgeDocumentPreview.tsx";
import { KnowledgeLinkedOutput, KnowledgeSources } from "../src/components/KnowledgeSources.tsx";
import type { KnowledgeDocumentPreview, KnowledgeSource } from "../src/types.ts";

const source: KnowledgeSource = { marker: "K1", stageId: "stage-a", retrievalId: "retrieval-a", createdAt: "2026-09-19", excerpt: "Page two", content: "Page two evidence",
  provenance: { projectId: "default", collectionId: "collection", collectionName: "Docs", documentId: "document", documentName: "Policy.pdf",
    documentSha256: "a".repeat(64), chunkId: "chunk-2", chunkOrdinal: 1, charStart: 11, charEnd: 28,
    chunkSha256: "b".repeat(64), originalSha256: "c".repeat(64), pageNumber: 2, sourceUri: null } };
const document: KnowledgeDocumentPreview = {
  id: "document", collectionId: "collection", collectionName: "Docs", embeddingModel: "embed", name: "Policy.pdf", sourceUri: null,
  mediaType: "application/pdf", contentSha256: "a".repeat(64), status: "ready", error: null, parseError: null, chunkCount: 2, embeddedCount: 2,
  createdAt: "2026-09-19", updatedAt: "2026-09-19", content: "First page\nPage two evidence",
  pages: [{ pageNumber: 1, charStart: 0, charEnd: 10 }, { pageNumber: 2, charStart: 11, charEnd: 28 }],
  chunks: [{ id: "chunk-1", ordinal: 0, content: "First page", charStart: 0, charEnd: 10, pageNumber: 1, contentSha256: "first" },
    { id: "chunk-2", ordinal: 1, content: "Page two evidence", charStart: 11, charEnd: 28, pageNumber: 2, contentSha256: "second" }],
};

test("file selection sends PDF/DOCX bytes losslessly and keeps plain text supported", async () => {
  const bytes = new Uint8Array([37, 80, 68, 70, 0, 255, 128]);
  const binary = await readKnowledgeFile(new File([bytes], "Local.PDF", { type: "application/octet-stream" }));
  assert.ok("contentBase64" in binary);
  assert.equal(binary.mediaType, "application/pdf");
  assert.deepEqual(new Uint8Array(Buffer.from(binary.contentBase64, "base64")), bytes);
  const docx = await readKnowledgeFile(new File([bytes], "local.docx"));
  assert.ok("contentBase64" in docx);
  assert.match(docx.mediaType, /wordprocessingml/);
  assert.deepEqual(await readKnowledgeFile(new File(["Текст"], "notes.md")), { name: "notes.md", mediaType: "text/plain", content: "Текст" });
  await assert.rejects(readKnowledgeFile(new File([new Uint8Array(MAX_KNOWLEDGE_FILE_BYTES + 1)], "large.pdf")), /5 МиБ/);
  await assert.rejects(readKnowledgeFile(new File([], "empty.docx")), /пуст/);
  await assert.rejects(readKnowledgeFile(new File([bytes], "app.exe")), /PDF, DOCX/);
});

test("plain files must decode as UTF-8 without silent replacement or NULs", async () => {
  for (const [name, bytes] of [
    ["legacy.txt", [207, 240, 232, 226, 229, 242]], // «Привет» in Windows-1251
    ["truncated.md", [65, 0xe2, 0x82]],
    ["utf16.json", [0xff, 0xfe, 123, 0, 125, 0]],
    ["nul.txt", [65, 0, 66]],
  ] as const) {
    await assert.rejects(readKnowledgeFile(new File([Uint8Array.from(bytes)], name)), /UTF-8/);
  }
  await assert.rejects(readKnowledgeFile(new File(["\ufeff \t\r\n"], "empty.txt")), /пуст/);
  const content = "  Привет 🧭\r\nреальный знак \ufffd\n";
  assert.deepEqual(await readKnowledgeFile(new File(["\ufeff", content], "notes.md", { type: "text/markdown" })),
    { name: "notes.md", mediaType: "text/markdown", content });
});

test("text size is capped in bytes before loading the contents", async () => {
  const text = "Я".repeat(1_000_000);
  const file = new File([text], "limit.txt");
  assert.equal(file.size, 2_000_000);
  const selected = await readKnowledgeFile(file);
  assert.ok("content" in selected && selected.content === text);
  const over = new File([file, "x"], "large.txt");
  over.arrayBuffer = async () => assert.fail("oversize file was read");
  await assert.rejects(readKnowledgeFile(over), /2 МБ/);
});

test("CSV and XLSX use the bounded server parser and preserve file bytes", async () => {
  for (const [name, type] of [["Values.csv", "text/csv"], ["Values.XLSX", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]]) {
    const bytes = new Uint8Array([239, 187, 191, 65, 44, 66, 10]);
    const selected = await readKnowledgeFile(new File([bytes], name!, { type: "application/octet-stream" }));
    assert.equal(selected.mediaType, type);
    assert.ok("contentBase64" in selected);
    assert.deepEqual(new Uint8Array(Buffer.from(selected.contentBase64, "base64")), bytes);
  }
  await assert.rejects(readKnowledgeFile(new File(["data"], "macros.xlsm")), /только со значениями/);
  await assert.rejects(readKnowledgeFile(new File(["data"], "old.xls")), /CSV UTF-8/);
  await assert.rejects(readKnowledgeFile(new File([new Uint8Array(MAX_KNOWLEDGE_FILE_BYTES + 1)], "large.csv")), /5 МиБ/);
});

test("preview targets PDF page and exact fragment, exposes parsing and stale-source errors safely", () => {
  const html = renderToStaticMarkup(createElement(KnowledgePreviewContent, { document, chunkId: "chunk-2", expectedSha256: document.contentSha256 }));
  assert.match(html, /value="2" selected=""/);
  assert.match(html, /<mark>Page two evidence<\/mark>/);
  const stale = renderToStaticMarkup(createElement(KnowledgePreviewContent, { document, chunkId: "missing", expectedSha256: "old" }));
  assert.match(stale, /Текст документа изменился/);
  assert.match(stale, /Фрагмент из отчёта отсутствует/);
  assert.ok(!stale.includes("<mark>"));
  const failed = renderToStaticMarkup(createElement(KnowledgePreviewContent, { document: { ...document, chunks: [], status: "failed", parseError: "Ошибка разбора <script>alert(1)</script>" } }));
  assert.match(failed, /role="alert"/);
  assert.ok(failed.includes("&lt;script&gt;"));
  assert.ok(!failed.includes("<script>"));
  const docx = renderToStaticMarkup(createElement(KnowledgePreviewContent, { document: { ...document, pages: [], chunks: document.chunks.map((chunk) => ({ ...chunk, pageNumber: null })) }, chunkId: "chunk-2", pageNumber: 1 }));
  assert.match(docx, /Фрагмент документа/);
  assert.match(docx, /<mark>Page two evidence<\/mark>/);
});

test("report source links target the precise document/page/chunk and preserve citations in downloaded Markdown", () => {
  const href = knowledgeSourceHref(source);
  assert.match(href, /^#knowledge\?/);
  assert.match(href, /documentId=document/);
  assert.match(href, /chunkId=chunk-2/);
  assert.match(href, /page=2/);
  const html = renderToStaticMarkup(createElement(KnowledgeSources, { sources: [source], stages: [] }));
  assert.match(html, /Policy.pdf · стр. 2 · фрагмент 2/);
  assert.match(html, /href="#knowledge\?/);
  assert.match(html, /Page two evidence/);
  const report = knowledgeReport("Report [K1]", [source], "https://agat.example/#runs/run");
  assert.match(report, /https:\/\/agat.example\/#knowledge\?/);
  assert.ok(report.includes(source.provenance.chunkSha256));
  assert.ok(report.includes(source.content!));
  assert.ok(report.includes("stage-a"));
  assert.equal(knowledgeReport("No sources", [], "https://agat.example"), "No sources");
  const linked = renderToStaticMarkup(createElement(KnowledgeLinkedOutput, { text: "Fact [K1]. Unknown [K9].", sources: [source] }));
  assert.match(linked, /<a[^>]+>\[K1\]<\/a>/);
  assert.ok(!linked.includes(">[K9]</a>"));
  const ambiguous = renderToStaticMarkup(createElement(KnowledgeLinkedOutput, { text: "Fact [K1].", sources: [source, { ...source, retrievalId: "other" }] }));
  assert.ok(!ambiguous.includes("<a"));
});

test("each grouped citation links to its own source while preserving generated punctuation and whitespace", () => {
  const second = { ...source, marker: "K2", retrievalId: "retrieval-b", provenance: {
    ...source.provenance, documentId: "second", documentName: "Second.md", chunkId: "second-chunk" } };
  const anchor = (item: KnowledgeSource, label: string) => renderToStaticMarkup(createElement("a", {
    href: knowledgeSourceHref(item), title: item.provenance.documentName,
  }, label));
  const firstLink = anchor(source, "K1");
  const secondLink = anchor(second, "K2");
  const cases = [
    ["Sources [K1, K2]", `Sources [${firstLink}, ${secondLink}]`],
    ["Sources [K1/K2]", `Sources [${firstLink}/${secondLink}]`],
    ["Sources [K1 ,\tK2/K1]", `Sources [${firstLink} ,\t${secondLink}/${firstLink}]`],
    ["Sources [K1] [K2]", `Sources ${anchor(source, "[K1]")} ${anchor(second, "[K2]")}`],
  ];
  for (const [text, expected] of cases) {
    const html = renderToStaticMarkup(createElement(KnowledgeLinkedOutput, { text, sources: [source, second] }));
    assert.equal(html, `<pre>${expected}</pre>`);
    assert.equal((html.match(/<a /g) ?? []).length, (text.match(/K\d+/g) ?? []).length);
    assert.match(html, /documentId=document/);assert.match(html, /documentId=second/);
    assert.match(html, /chunkId=chunk-2/);assert.match(html, /chunkId=second-chunk/);
    assert.equal(knowledgeReport(text, [], "https://agat.example"), text);
  }
});

test("grouped citations keep unknown, ambiguous and malformed references inert and escape model text", () => {
  const second = { ...source, marker: "K2" };
  const sources = [source, { ...source, retrievalId: "legacy-duplicate" }, second];
  const text = "<img src=x onerror=alert(1)> [K1, K2/K9] [K1-K2] [K1, nope K2] [K1, K2,]";
  const html = renderToStaticMarkup(createElement(KnowledgeLinkedOutput, { text, sources }));
  assert.equal((html.match(/<a /g) ?? []).length, 1);
  assert.match(html, />K2<\/a>/);
  assert.ok(!html.includes("<img"));assert.ok(html.includes("&lt;img"));
  assert.ok(html.includes("[K1-K2]"));assert.ok(html.includes("[K1, nope K2]"));assert.ok(html.includes("[K1, K2,]"));
});

test("knowledge history keeps abandoned attempts while downloads and citation links use the selected attempt", () => {
  const first = { ...source, stageAttempt: 1 };
  const second = { ...source, stageAttempt: 2, marker: "K2", retrievalId: "new" };
  const history = [first, second, { ...source, stageId: "other", marker: "K3" }];
  const html = renderToStaticMarkup(createElement(KnowledgeSources, { sources: history, stages: [], history: true }));
  assert.match(html, /Попытка 1/);
  assert.match(html, /Попытка 2/);
  assert.match(html, /Номер попытки неизвестен/);
  const stages = [{ id: source.stageId, attempt: 2 }];
  const selected = sourcesForAttempts(history, stages);
  assert.deepEqual(selected, [second]);
  const text = "[K1] [K2] [K3]";
  const linked = renderToStaticMarkup(createElement(KnowledgeLinkedOutput, { text, sources: selected }));
  assert.match(linked, />\[K2\]<\/a>/);
  assert.doesNotMatch(linked, />\[K[13]\]<\/a>/);
  const file = knowledgeReport(text, selected, "https://agat.example");
  assert.match(file, /\[K2 · /);
  assert.doesNotMatch(file, /\[K[13] · /);
  assert.deepEqual(sourcesForAttempts([source], [{ id: source.stageId, attempt: 1 }]), [source]);
  assert.deepEqual(sourcesForAttempts([source], stages), []);
  assert.deepEqual(sourcesForAttempts([second, { ...first, marker: "K2" }], stages), []);
  assert.deepEqual(sourcesForAttempts([{ ...first, stageAttempt: 0 }], [{ id: source.stageId, attempt: 0 }]), []);
});
