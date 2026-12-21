import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TABLE_REPORT_INPUT_CONTRACT, tableSearchInput } from "../../apps/coordinator/src/business-contracts.js";
import { embeddingChunkByteLimit } from "../../apps/coordinator/src/knowledge.js";
import { tableCitationHint } from "../../apps/coordinator/src/knowledge-table-ranking.js";
import { chunkTabularKnowledgeText, extractCsv } from "../../apps/coordinator/src/knowledge-tables.js";
import { parseStrictJson, parseStrictJsonText } from "../../apps/coordinator/src/strict-json.js";
import type { KnowledgeSearchHit } from "../../apps/coordinator/src/types.js";
import { sha } from "./report-comparison-cases.js";
import { study, studyCases } from "./report-profile-study.js";
import type { RepairCase } from "./report-repair-case.js";
import { fields } from "./report-trial-checks.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { csv, sourceSha256 } = studyCases();
const { content } = extractCsv(Buffer.from(csv));
const documentSha256 = sha(content);
const { chunkSize, chunkOverlap, topK } = study.collection;
const chunks = chunkTabularKnowledgeText(content, chunkSize, chunkOverlap, embeddingChunkByteLimit("embeddinggemma"));

const byContent = new Map(chunks.map((chunk, ordinal) => [chunk.content, { chunk, ordinal }]));
assert.ok(byContent.size === chunks.length, "Ambiguous study chunks");

const format = `
import json, sys
sys.path.insert(0, "workers")
from agat_worker import _table_citation_notice
print(json.dumps([_table_citation_notice(item["hint"], set(item["markers"]))
                  for item in json.load(sys.stdin)], ensure_ascii=True))
`;

function object(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Invalid comparison input");
}

// Recover the revision and exact offsets of the three visible fragments of
// this single synthetic file. No other chunk is supplied to the hint selector.
// Scores were not recorded. Equal weights make overlap resolution explicit.
function recoverHits(fragments: unknown): KnowledgeSearchHit[] {
  assert.ok(Array.isArray(fragments) && fragments.length === topK, "Incomplete fragment set");
  const seen = new Set<number>();
  return fragments.map((fragment: unknown, i) => {
    object(fragment);
    fields(fragment, ["marker", "content"]);
    const { marker } = fragment;
    assert.ok(typeof marker === "string" && marker === "K" + (i + 1), "Unexpected fragment order");
    const match = typeof fragment.content === "string" && byContent.get(fragment.content);
    assert.ok(match && !seen.has(match.ordinal), "Unknown or repeated fragment");
    const { chunk, ordinal } = match;
    seen.add(ordinal);
    return { marker, content: chunk.content, score: 1, provenance: {
      projectId: "default", collectionId: "study", collectionName: "Districts", documentId: "replay",
      documentName: "study.csv", sourceUri: null, documentSha256, originalSha256: sourceSha256,
      chunkId: String(ordinal), chunkOrdinal: ordinal, chunkSha256: sha(chunk.content), pageNumber: 1,
      charStart: chunk.charStart, charEnd: chunk.charEnd, extraction: {
        profile: "csv-values.v1", extractionRevision: "replay", reportSha256: sha("replay"),
        reviewSha256: null, decision: null, emptyPageCount: 0, omittedPartsCount: 0, features: [], fidelity: "not_assessed",
      },
    } };
  });
}

type Messages = ReturnType<RepairCase["original"]>;
function selection(messages: Messages) {
  assert.ok(messages.length === 2 && messages[0]?.role === "system" && messages[1]?.role === "user",
    "Expected the original two messages");
  const value = parseStrictJsonText(messages[1].content, "round-trip");
  object(value);
  fields(value, ["request", "sources"]);
  const table = tableSearchInput(TABLE_REPORT_INPUT_CONTRACT, JSON.stringify(value.request));
  assert.ok(table && table.sheet === "CSV", "Expected the study table");
  const hits = recoverHits(value.sources);
  const hint = tableCitationHint(table, hits) ?? null;
  return { hint, markers: hits.map(hit => hit.marker) };
}

// Only the original messages cross this boundary. No answer, grading result,
// draft or private inventory is passed to the Python worker.
export function citationInputs(inputs: readonly Messages[]) {
  assert.ok(inputs.length >= 1 && inputs.length <= 120, "Unexpected case count");
  const selected = inputs.map(selection);
  const raw = execFileSync("python3", ["-I", "-B", "-X", "utf8", "-c", format], { cwd: root,
    input: JSON.stringify(selected), timeout: 15_000, maxBuffer: 256 * 1024 });
  const notices = parseStrictJson(raw, "round-trip");
  assert.ok(Array.isArray(notices) && notices.length === inputs.length, "Incomplete citation notices");
  return inputs.map(([system, user], index) => {
    const notice: unknown = notices[index];
    const { hint } = selected[index]!;
    assert.ok(typeof notice === "string" && (notice === "") === (hint === null), "Invalid citation notice");
    const messages = (prefix: string) => Object.freeze([Object.freeze({ ...system! }),
      Object.freeze({ ...user!, content: prefix + user!.content })]);
    return Object.freeze({ control: messages(""), guided: messages(notice), hasHint: !!hint });
  });
}
