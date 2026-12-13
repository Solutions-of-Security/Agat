import assert from "node:assert/strict";
import test from "node:test";
import { sanitizedFileDownload, sanitizationWarnings } from "../src/sanitizedFileDownloads.ts";
import type { AgatEvent, Artifact } from "../src/types.ts";

test("file downloads stay unavailable before approval and select the ZIP instead of Markdown after completion", () => {
  const events = [{ data: { sanitization: { fileCount: 2, outputName: "sanitized-files.zip" } } }] as AgatEvent[];
  assert.deepEqual(sanitizedFileDownload([], events), { name: "sanitized-files.zip", fileCount: 2, artifact: null });
  const markdown = { id: "markdown", kind: "result", name: "result.md" } as Artifact;
  const zip = { id: "archive", kind: "sanitized_archive", name: "sanitized-files.zip" } as Artifact;
  assert.equal(sanitizedFileDownload([markdown, zip], events)!.artifact, zip);
  assert.equal(sanitizedFileDownload([markdown], []), null);
  const pdf = { id: "pdf", kind: "sanitized_file", name: "document_001.pdf" } as Artifact;
  assert.deepEqual(sanitizedFileDownload([pdf], []), { name: pdf.name, fileCount: 1, artifact: pdf });
  assert.equal(sanitizedFileDownload([], [{ data: { sanitization: { fileCount: -1, outputName: "invalid" } } }] as AgatEvent[]), null);
});

test("OCR review notices are available before approval, deduplicated and ignore malformed event data", () => {
  const warning = "Распознано OCR: 2 стр. Сверьте результат со сканом перед согласованием.";
  assert.deepEqual(sanitizationWarnings([{ data: { sanitization: { warnings: [warning, null, 42, ""] } } },
    { data: { sanitization: { warnings: [warning] } } }, { data: { sanitization: [] } }] as AgatEvent[]), [warning]);
});
