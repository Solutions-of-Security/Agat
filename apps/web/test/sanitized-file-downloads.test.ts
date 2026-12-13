import assert from "node:assert/strict";
import test from "node:test";
import { sanitizedFileDownload, sanitizationWarnings } from "../src/sanitizedFileDownloads.ts";
import type { AgatEvent, Artifact } from "../src/types.ts";

const createdAt = "2026-12-12T12:00:00Z";
function event(sanitization: unknown): AgatEvent {
  return {
    id: 1, runId: "run", stageId: "clean", nodeId: null, level: "info",
    type: "data.sanitized", message: "Sanitized", data: { sanitization }, createdAt,
  };
}

function artifact(id: string, kind: string, name: string): Artifact {
  return {
    id, runId: "run", stageId: "clean", name, kind, relativePath: name,
    mediaType: "application/octet-stream", sizeBytes: 1, sha256: "a".repeat(64), createdAt,
  };
}

test("file downloads stay unavailable before approval and select the ZIP instead of Markdown after completion", () => {
  const events = [event({ fileCount: 2, outputName: "sanitized-files.zip" })];
  assert.deepEqual(sanitizedFileDownload([], events), { name: "sanitized-files.zip", fileCount: 2, artifact: null });
  const markdown = artifact("markdown", "result", "result.md");
  const zip = artifact("archive", "sanitized_archive", "sanitized-files.zip");
  assert.equal(sanitizedFileDownload([markdown, zip], events)!.artifact, zip);
  assert.equal(sanitizedFileDownload([markdown], []), null);
  const pdf = artifact("pdf", "sanitized_file", "document_001.pdf");
  assert.deepEqual(sanitizedFileDownload([pdf], []), { name: pdf.name, fileCount: 1, artifact: pdf });
  assert.equal(sanitizedFileDownload([], [event({ fileCount: -1, outputName: "invalid" })]), null);
});

test("OCR review notices are available before approval, deduplicated and ignore malformed event data", () => {
  const warning = "Распознано OCR: 2 стр. Сверьте результат со сканом перед согласованием.";
  assert.deepEqual(sanitizationWarnings([
    event({ warnings: [warning, null, 42, ""] }), event({ warnings: [warning] }), event([]),
  ]), [warning]);
});
