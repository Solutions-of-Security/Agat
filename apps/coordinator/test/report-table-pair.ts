import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { reportEvidenceContext, TABLE_REPORT_INPUT_CONTRACT, validateBusinessReportOutput } from "../src/business-contracts.js";
import type { SyncDatabase } from "../src/sync-database.js";
import { embeddingChunkByteLimit } from "../src/knowledge.js";
import { chunkTabularKnowledgeText, extractCsv, extractXlsx } from "../src/knowledge-tables.js";
import type { KnowledgeSource } from "../src/types.js";
import { tableRulesDraft } from "./report-table-rules.js";

const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const planSha256 = "391dca684d9694e998a16ae87f53c32d393a84e90283a7762188543b4723263b";

export function comparisonPlan(suite: string, input: string, file: Uint8Array, manifestSha256: string,
  models: Array<{ name: string; digest: string }>) {
  const bytes = readFileSync(new URL("../../../docs/examples/report-pilot-2026-12-17/comparison-plan.json", import.meta.url));
  assert.equal(hash(bytes), planSha256);
  const plan = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(plan.models, models);
  assert.equal(plan.pack.manifestSha256, manifestSha256);
  assert.deepEqual(plan.inputs.find((entry: {suite: string}) => entry.suite === suite),
    { suite, inputSha256: hash(input), sourceSha256: hash(file) });
  return { planSha256, expected: plan.expected, limits: plan.limits, collection: plan.collection,
    trials: plan.trialsPerInput as number };
}

// For the paired experiment the collection has exactly one known file.
// Validate all returned content against a fresh extraction, outside the timed candidate call.
export function evaluateRules(input: string, sources: readonly KnowledgeSource[], file: Uint8Array,
  format: "csv" | "xlsx", collectionId: string, expected: {
    status: string; valueCells: string[]; operation: string; operands: number[]; result: number;
  }) {
  const start = performance.now();
  const candidate = tableRulesDraft(input, sources);
  const computeMs = Number((performance.now() - start).toFixed(3));
  const first = sources[0]?.provenance;
  if (!candidate || !first) return { computeMs, supported: false, passed: false };
  const { content } = (format === "csv" ? extractCsv : extractXlsx)(file);
  const originalSha256 = hash(file), documentSha256 = hash(content);
  const profile = format === "csv" ? "csv-values.v1" : "xlsx-values.v1";
  const verified = sources.every(({ provenance: p, content: text }) =>
    p.projectId === "default" && p.collectionId === collectionId && p.documentId === first.documentId
    && p.documentSha256 === documentSha256 && p.originalSha256 === originalSha256 && p.extraction?.profile === profile
    && p.extraction.extractionRevision === first.extraction?.extractionRevision
    && Number.isSafeInteger(p.charStart) && Number.isSafeInteger(p.charEnd)
    && p.charStart >= 0 && p.charEnd > p.charStart && p.charEnd <= content.length
    && text === content.slice(p.charStart, p.charEnd) && hash(text) === p.chunkSha256);
  if (!verified) return { computeMs, supported: true, passed: false, codes: ["source_mismatch"] };
  const receipt = validateBusinessReportOutput(JSON.stringify(candidate), {
    ...reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT, input, sources, () => [{ ...first, content }]),
    sourceMarkers: new Set(sources.map(s => s.marker)), artifactSha256: () => null,
  });
  const [calculation] = candidate.calculations;
  const passed = receipt.status === "validated" && candidate.status === expected.status
    && JSON.stringify(receipt.tableCells) === JSON.stringify(expected.valueCells) && candidate.calculations.length === 1
    && calculation?.operation === expected.operation && JSON.stringify(calculation.operands) === JSON.stringify(expected.operands)
    && calculation.result === expected.result;
  return { computeMs, supported: true, passed, status: candidate.status, codes: receipt.codes, outputSha256: receipt.outputSha256,
    tableCells: receipt.tableCells, calculationRefs: calculation?.sourceRefs, claimRefs: candidate.claims[0]?.sourceRefs };
}

// Bind both branches to the independently uploaded, indexed document.
// This experiment uses one local file, one collection and one query per attempt.
export function verifiedTrialSources(db: SyncDatabase, collectionId: string, documentId: string, file: Uint8Array,
  format: "csv" | "xlsx", settings: { chunkSize: number; chunkOverlap: number; topK: number },
  sources: readonly KnowledgeSource[]) {
  const files = db.prepare(`SELECT id, extraction_revision, content_sha256, original_sha256 FROM knowledge_documents
    WHERE collection_id = ?`).all(collectionId);
  const doc = files[0];
  const { content } = (format === "csv" ? extractCsv : extractXlsx)(file);
  const original = hash(file), extracted = hash(content);
  if (files.length !== 1 || !doc || doc.id !== documentId || !doc.extraction_revision
    || doc.content_sha256 !== extracted || doc.original_sha256 !== original) return false;
  const chunks = chunkTabularKnowledgeText(content, settings.chunkSize, settings.chunkOverlap, embeddingChunkByteLimit("embeddinggemma"));
  const indexed = db.prepare(`SELECT id, ordinal, content_sha256 FROM knowledge_chunks
    WHERE collection_id = ? AND document_id = ? ORDER BY ordinal`).all(collectionId, documentId);
  if (chunks.length !== indexed.length || sources.length !== Math.min(chunks.length, settings.topK)
    || new Set(sources.map(s => s.retrievalId)).size !== 1
    || new Set(sources.map(s => s.marker)).size !== sources.length
    || new Set(sources.map(s => s.provenance.chunkId)).size !== sources.length) return false;
  return sources.every(s => {
    const p = s.provenance;
    const chunk = chunks[p.chunkOrdinal], row = indexed[p.chunkOrdinal];
    return p.projectId === "default" && p.collectionId === collectionId && p.documentId === documentId
      && p.originalSha256 === original && p.documentSha256 === extracted
      && p.extraction?.extractionRevision === doc.extraction_revision
      && p.extraction?.profile === (format === "csv" ? "csv-values.v1" : "xlsx-values.v1")
      && !!row && !!chunk && row.ordinal === p.chunkOrdinal && row.id === p.chunkId && row.content_sha256 === p.chunkSha256
      && chunk.charStart === p.charStart && chunk.charEnd === p.charEnd
      && chunk.content === s.content && hash(chunk.content) === p.chunkSha256;
  });
}
