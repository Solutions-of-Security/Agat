import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { assertReportExport, isArtifactAvailable, isReportSource, verifyReportBytes } from "../src/reportDownloads.ts";
import type { Artifact } from "../src/types.ts";

const origin = "https://agat.example";
const markdown = "# Отчёт\n\n8 → 10\n";
const hash = createHash("sha256").update(markdown).digest("hex");
const source: Artifact = {
  id: "first", runId: "report", stageId: "save", name: "file.md", kind: "process_artifact",
  mediaType: "text/markdown;charset=utf-8", relativePath: "file.md", createdAt: "2026-12-18T00:00:00Z",
  sha256: hash, sizeBytes: Buffer.byteLength(markdown),
  rendering: { format: "business-report-markdown.v1", contentSha256: hash },
};

test("only the saved Markdown for this run is eligible as the source", () => {
  assert.equal(isReportSource(source, "report"), true);
  assert.equal(isReportSource(source, "another"), false);
  for (const different of [
    { kind: "stage_output" }, { stageId: null }, { sourceArtifactId: "another" }, { mediaType: "text/plain" }, { mediaType: "text/markdown-extra" },
    { sha256: "0".repeat(64) }, { rendering: null },
  ]) assert.equal(isReportSource({ ...source, ...different }, "report"), false);
});

test("retention preserves report identity but prevents downloading missing files", () => {
  assert.equal(isArtifactAvailable(source), true);
  assert.equal(isArtifactAvailable({ ...source, storageState: "ready", deletedAt: null }), true);
  for (const change of [{ storageState: "deleted" }, { storageState: "pending" }, { deletedAt: source.createdAt }]) {
    const retained = { ...source, ...change };
    assert.equal(isReportSource(retained, "report"), true);
    assert.equal(isArtifactAvailable(retained), false);
  }
});

test("exports must identify the current report and the requested format", () => {
  const receipt = { sourceArtifactId: source.id, sourceSha256: hash, format: "docx", origin };
  const file: Artifact = { ...source, id: "docx", name: "file.docx", kind: "business_report_export",
    mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sizeBytes: 8123, sha256: "b".repeat(64), sourceArtifactId: source.id, rendering: receipt };
  const pdf = { ...file, name: "file.pdf", id: "pdf", mediaType: "application/pdf", rendering: { ...receipt, format: "pdf" } };
  assert.doesNotThrow(() => assertReportExport(source, pdf, "pdf", origin));
  assert.throws(() => assertReportExport(source, { ...pdf, mediaType: file.mediaType }, "pdf", origin), /связать файл/);
  assert.doesNotThrow(() => assertReportExport(source, file, "docx", origin));
  for (const change of [
    { id: source.id }, { mediaType: source.mediaType }, { mediaType: "application/pdf" }, { storageState: "deleted" },
    { runId: "repeat" }, { stageId: "other" }, { sourceArtifactId: "second" }, { kind: "result" },
    { rendering: null }, { rendering: { ...receipt, sourceArtifactId: "second" } },
    { rendering: { ...receipt, sourceSha256: "b".repeat(64) } }, { rendering: { ...receipt, format: "pdf" } },
    { rendering: { ...receipt, origin: "https://other.example" } },
  ]) assert.throws(() => assertReportExport(source, { ...file, ...change }, "docx", origin), /связать файл/);
});

test("the downloaded Unicode bytes must match both the stored size and SHA-256", async () => {
  const file = new Blob([markdown]);
  assert.equal(await verifyReportBytes(source, file), file);
  for (const other of [markdown.slice(1), markdown.replace("8", "9"), markdown + "\n"]) {
    await assert.rejects(verifyReportBytes(source, new Blob([other])), /не совпадает/);
  }
});
