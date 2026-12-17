import { createHash } from "node:crypto";
import { tsImport } from "tsx/esm/api";

const { citationMarkers, matchesAttempt } = await tsImport("../../apps/coordinator/src/knowledge-attempts.ts", import.meta.url);

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export class QualificationError extends Error {
  constructor(code) { super(code); this.code = code; }
}
export function requireEvidence(condition, code) {
  if (!condition) throw new QualificationError(code);
}

// Only fixed codes leave the harness. Never serialize HTTP errors, model text,
// SDK exceptions, environment variables, credentials, or raw workflow payloads.
export function loopbackOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new QualificationError("LOCAL_ENDPOINT_REQUIRED"); }
  requireEvidence(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)
    && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/", "LOCAL_ENDPOINT_REQUIRED");
  return url.origin;
}
export function temporalAddress(value) {
  requireEvidence(/^(127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(value), "LOCAL_TEMPORAL_REQUIRED");
  const port = Number(value.slice(value.lastIndexOf(":") + 1));
  requireEvidence(port > 0 && port <= 65535, "LOCAL_TEMPORAL_REQUIRED");
  return value;
}
export function safeVersion(value) {
  requireEvidence(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._+() -]{0,100}$/.test(value), "VERSION_UNAVAILABLE");
  return value;
}
export function modelIdentity(tags, show, name, capability) {
  const canonical = name.includes(":") ? name : `${name}:latest`;
  const item = tags.models?.find((model) => model.name === canonical || model.name === name);
  requireEvidence(item && /^[a-f0-9]{64}$/.test(item.digest), "MODEL_NOT_INSTALLED");
  requireEvidence(show.capabilities?.includes(capability) && !show.remote_host && !show.remote_model, "LOCAL_MODEL_CAPABILITY_REQUIRED");
  if (capability === "completion") {
    requireEvidence(/^qwen3(?::|-)/.test(name) && ["qwen3", "qwen3moe"].includes(show.details?.family), "QWEN3_REQUIRED");
  }
  return { name, digest: item.digest, family: safeVersion(show.details.family),
    parameters: safeVersion(show.details.parameter_size), quantization: safeVersion(show.details.quantization_level) };
}
export function validateVector(vector) {
  requireEvidence(Array.isArray(vector) && vector.length > 16 && vector.every(Number.isFinite)
    && vector.some((value) => value !== 0), "EMBEDDING_VECTOR_INVALID");
  return { dimensions: vector.length, vectorSha256: sha256(JSON.stringify(vector)) };
}
export function validateIngestion(exported, installation, fixture, dimensions) {
  const collections = exported.collections.filter((item) => installation.knowledgeCollectionIds.includes(item.id));
  requireEvidence(collections.length === 1 && collections[0].embeddingModel === fixture.embeddingModel, "COLLECTION_MISMATCH");
  const documents = collections[0].documents;
  requireEvidence(documents.length === fixture.sources.length, "DOCUMENT_COUNT_MISMATCH");
  return fixture.sources.map((source) => {
    const doc = documents.find((item) => item.sourceUri === source.uri);
    // Public ingestion normalizes CRLF and trims outer whitespace.
    const normalized = source.content.replace(/\r\n?/g, "\n").trim();
    const expected = sha256(normalized);
    requireEvidence(doc?.status === "ready" && doc.content === normalized && doc.contentSha256 === expected, "INGESTION_CONTENT_MISMATCH");
    requireEvidence(doc.chunks.length > 0 && doc.chunks.every((chunk) => chunk.embeddingModel === fixture.embeddingModel
      && chunk.embeddingDimensions === dimensions && chunk.embeddedAt && chunk.contentSha256 === sha256(chunk.content)
      && doc.content.slice(chunk.charStart, chunk.charEnd) === chunk.content), "INGESTION_EMBEDDINGS_MISSING");
    return { sourceUri: source.uri, fixtureSha256: sha256(source.content), documentSha256: expected, chunks: doc.chunks.map((chunk) => ({
      id: chunk.id, sha256: chunk.contentSha256, dimensions: chunk.embeddingDimensions,
    })) };
  });
}
// The trace can contain prompts, errors and model output. Export only
// known role names and explicit coordinator limit categories, never raw text.
export function processFailureCode(trace, installation) {
  const limits = new Set(["retrieval_groups", "retrieval_candidates", "retrieval_query", "retrieval_hits",
    "embedding_input", "model_input", "tool_context", "model_output", "incomplete_output", "memory"]);
  if (!Array.isArray(trace?.run?.stages) || trace.truncated !== false) return "PROCESS_FAILED";
  const failed = trace.run.stages.filter(stage => stage?.status === "failed");
  if (failed.length !== 1 || !failed[0].id || !failed[0].agent?.id) return "PROCESS_FAILED";
  const stage = failed[0];
  const role = ["researcher", "analyst", "reviewer"].find(key => installation?.agentIds?.[key] === stage.agent.id);
  if (!role) return "PROCESS_FAILED";
  const prefix = "PROCESS_FAILED_" + role.toUpperCase();
  const event = Array.isArray(trace.events) && trace.events.findLast(item => item?.type === "stage.failed"
    && item.stageId === stage.id && Number.isInteger(stage.attempt) && item.data?.attempt === stage.attempt);
  const code = event?.data?.contextLimit;
  return limits.has(code) ? prefix + "_" + code.toUpperCase() : prefix;
}

// Only current-attempt, known report roles can supply optional worker
// receipts. Neither preflight nor query selection proves a model response.
function reportReceipts(trace, installation, phase, field, code, project) {
  requireEvidence(trace.truncated === false, "TRACE_TRUNCATED");
  const result = [];
  for (const role of ["researcher", "analyst", "reviewer"]) {
    const agentId = installation.agentIds?.[role];
    const stages = trace.run.stages.filter(stage => agentId && stage.agent?.id === agentId);
    if (stages.length !== 1) continue;
    const [stage] = stages;
    const selected = trace.events.filter(event => event.type === "worker.log" && event.stageId === stage.id
      && event.data?.kind === "context" && event.data.phase === phase
      && Object.hasOwn(event.data, field) && event.data.attempt === stage.attempt);
    if (!selected.length) continue;
    requireEvidence(selected.length === 1 && role !== "researcher" && stage.id
      && Number.isSafeInteger(stage.attempt) && stage.attempt > 0, code);
    result.push({role, attempt: stage.attempt, ...project(selected[0].data)});
  }
  return result;
}

export function reportQuestionEvidence(trace, installation, inputSha256) {
  return reportReceipts(trace, installation, "retrieval", "reportQuestionSha256", "REPORT_QUESTION_MISMATCH", data => {
    requireEvidence(typeof inputSha256 === "string" && /^[a-f0-9]{64}$/.test(inputSha256)
      && data.reportQuestionSha256 === inputSha256, "REPORT_QUESTION_MISMATCH");
    return {reportQuestionSha256: inputSha256};
  });
}

export function reportReferenceEvidence(trace, installation) {
  return reportReceipts(trace, installation, "prepared", "reportHistoryReferenced", "REPORT_HISTORY_MISMATCH", data => {
    requireEvidence(data.reportHistoryReferenced === true && data.transformInputReferenced === true, "REPORT_HISTORY_MISMATCH");
    return {reportHistoryReferenced: true};
  });
}

export function validateCitations(trace, installation, ingestion, model, inputSha256) {
  requireEvidence(trace.truncated === false, "TRACE_TRUNCATED");
  const roles = Object.entries(installation.agentIds);
  requireEvidence(roles.length === 3 && ["researcher", "analyst", "reviewer"].every((role) => Object.hasOwn(installation.agentIds, role)), "PACK_ROLES_MISMATCH");
  const events = trace.events.filter((event) => event.type === "knowledge.retrieved");
  requireEvidence(events.length === roles.length, "RETRIEVAL_COUNT_MISMATCH");
  const known = new Map();
  const questions = reportQuestionEvidence(trace, installation, inputSha256);
  const retrievals = roles.map(([role, agentId]) => {
    const stages = trace.run.stages.filter((stage) => stage.agent?.id === agentId);
    requireEvidence(stages.length === 1 && stages[0].status === "completed", "AGENT_STAGE_INCOMPLETE");
    const stage = stages[0];
    const selected = questions.find(item => item.role === role);
    const retrieval = events.filter((event) => event.stageId === stage.id);
    requireEvidence(retrieval.length === 1, "RETRIEVAL_COUNT_MISMATCH");
    const data = retrieval[0].data;
    requireEvidence(matchesAttempt(data.stageAttempt, stage.attempt)
      && data.hits.every(hit => hit.stageAttempt === data.stageAttempt), "RETRIEVAL_ATTEMPT_MISMATCH");
    if (selected) requireEvidence(data.queries.length === 1 && data.stageAttempt === stage.attempt
      && data.queries[0].stageAttempt === stage.attempt, "QUERY_PROVENANCE_INVALID");
    requireEvidence(data.queries.length > 0 && data.queries.every((query) => !Object.hasOwn(query, "vector")
      && /^[a-f0-9]{64}$/.test(query.vectorSha256) && query.dimensions === ingestion[0].chunks[0].dimensions
      && query.embeddingModel === "embeddinggemma"
      && query.collectionIds.length === 1 && query.collectionIds[0] === installation.knowledgeCollectionIds[0]), "QUERY_PROVENANCE_INVALID");
    const hits = data.hits.map((hit) => {
      const source = ingestion.find((item) => item.sourceUri === hit.provenance.sourceUri);
      const chunk = source?.chunks.find((item) => item.id === hit.provenance.chunkId);
      requireEvidence(chunk && hit.provenance.collectionId === installation.knowledgeCollectionIds[0]
        && hit.provenance.documentSha256 === source.documentSha256 && hit.provenance.chunkSha256 === chunk.sha256
        && sha256(hit.content) === chunk.sha256 && /^K\d+$/.test(hit.marker) && Number.isFinite(hit.score), "RETRIEVAL_PROVENANCE_INVALID");
      requireEvidence(!known.has(hit.marker), "CITATION_COLLISION");
      known.set(hit.marker, source.sourceUri);
      return { marker: hit.marker, sourceUri: source.sourceUri, chunkSha256: chunk.sha256, score: hit.score };
    });
    requireEvidence(ingestion.every((source) => hits.some((hit) => hit.sourceUri === source.sourceUri)), "REQUIRED_SOURCE_NOT_RETRIEVED");
    const markers = citationMarkers(stage.output);
    requireEvidence(markers.length > 0 && markers.every((marker) => known.has(marker)), "CITATION_UNKNOWN_OR_MISSING");
    requireEvidence(ingestion.every((source) => markers.some((marker) => known.get(marker) === source.sourceUri)), "REQUIRED_SOURCE_NOT_CITED");
    requireEvidence(stage.agent.model === model && stage.metrics?.model === model && stage.metrics.modelCalls > 0, "EXECUTED_MODEL_MISMATCH");
    return { role, stageId: stage.id, model, outputSha256: sha256(stage.output), markers, hits,
      ...(selected ? {reportQuestionSha256: selected.reportQuestionSha256} : {}),
      modelCalls: stage.metrics.modelCalls,
      queries: data.queries.map((query) => ({ dimensions: query.dimensions, vectorSha256: query.vectorSha256 })) };
  });
  return retrievals;
}

// A deliberately bounded acceptance rubric for the two synthetic documents.
// It does not claim to prove arbitrary natural-language conclusions.
// A diagnostic for the four fixed synthetic calculations, not a general
// expression evaluator. A match here cannot by itself pass the format gate.
const formulaCases = {
  julyAverage: [400, 100, "4"],
  augustAverage: [360, 120, "3"],
  julyReopened: [8, 100, "8", "0.08"],
  augustReopened: [6, 120, "5", "0.05"],
};

function canonicalDecimal(raw) {
  const decimal = raw.replace(/[ \t]/g, "").replace(",", ".").replace(/^\+/, "");
  return decimal.includes(".") ? decimal.replace(/0+$/, "").replace(/\.$/, "") : decimal;
}

function formulaStatus(text, [numerator, denominator, expected, ratio], acceptedFormat) {
  // Interpolate only the fixed operands above. Match bounded local forms, so
  // digits elsewhere in the report cannot fill in a missing equality.
  const division = new RegExp(String.raw`(?<![\p{L}\d+\-])(?<!\d[.,])${numerator}\s*(?:\/|÷|∕|⁄|:)\s*${denominator}(?!\d|[.,]\d)`, "gu");
  const equation = /^\s*\)?\s*(?:([×*]\s*100)\s*%?\s*)?=\s*/u;
  const answer = /^([+-]?[ \t]*\d+(?:[.,]\d+)?)/u;
  let found = false, correct = false, wrongUnit = false, wrongValue = false, compound = false;
  for (const part of text.matchAll(division)) {
    found = true;
    const tail = text.slice(part.index + part[0].length);
    const result = equation.exec(tail);
    if (!result) continue;
    let rest = tail.slice(result[0].length);
    // Check every explicitly stated alternative. The same equality and
    // conversion apply to all of them, including decimal equivalents.
    for (let number; (number = answer.exec(rest));) {
      const value = canonicalDecimal(number[1]);
      rest = rest.slice(number[0].length);
      const token = /^\s*([%‰])/.exec(rest) ?? /^[ \t]*([\p{L}]+)/u.exec(rest);
      const unit = token && !/^(или|и|а|за|при|для|на|в|что|то|по|из|против)$/.test(token[1]) ? token[1] : undefined;
      if (unit) rest = rest.slice(token[0].length);
      // Keep arithmetic distinct from "ч/заявку" and list markers on
      // subsequent lines. Chained equalities are outside the fixed rubric.
      if (/^(?:\s*[=÷∕⁄:×/]|[ \t]*[*+\-])\s*[+\-]?\s*[\d(]/u.test(rest)) {
        compound = true;
        break;
      }
      if (value !== expected && value !== ratio) {
        wrongValue = true;
      } else if (!ratio) {
        if (result[1] || (unit && !/^(ч|час|часа|часов|h|hours?)$/.test(unit))) wrongUnit = true;
        else correct = true;
      } else if (value === expected ? unit === "%" : !result[1] && !unit) {
        correct = true;
      } else {
        wrongUnit = true;
      }
      const next = /^(?:[ \t]*\/[ \t]*заявку)?\s*или\s+/u.exec(rest);
      if (!next) break;
      rest = rest.slice(next[0].length);
    }
  }
  if (correct && (wrongUnit || wrongValue)) return "conflict";
  if (wrongValue) return "wrong_value";
  if (wrongUnit) return "wrong_unit";
  if (compound) return "unsupported_expression";
  if (correct) return acceptedFormat ? "verified" : "other_notation";
  return found ? "no_result" : "not_found";
}

export function reportRubric(text) {
  const lines = text.toLowerCase().replace(/[−–—]/g, "-")
    .replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, "$1/$2")
    .replace(/\\(?:times|cdot)/g, "*").replace(/\\(?:text|mathrm)\{([^{}]+)\}/g, "$1")
    .replace(/[\\$`{}]/g, "").replace(/\*\*/g, "").replace(/[\r\u2028\u2029]/g, "\n").replace(/[^\S\n]+/g, " ");
  const normalized = lines.replace(/\s+/g, " ");
  const criteria = {
    periods: /2026/.test(normalized) && /июл|2026-07/.test(normalized) && /август|2026-08/.test(normalized),
    requests: /\b100\b/.test(normalized) && /\b120\b/.test(normalized)
      && /(?:\+\s*20\s*%|(?:рост|увелич)[^.!?]{0,45}(?<![\d.,])20\s*%|(?<![\d.,])20\s*%[^.!?]{0,25}(?:рост|увелич))/.test(normalized),
    julyAverage: /(?<![\d.,])400\s*\/\s*100\s*=\s*4(?:[.,]0+)?(?![\d.,])/.test(normalized),
    augustAverage: /(?<![\d.,])360\s*\/\s*120\s*=\s*3(?:[.,]0+)?(?![\d.,])/.test(normalized),
    averageChange: /(?:-\s*25\s*%|(?:сни[жз]|уменьш|сокра)[^.!?]{0,65}(?<![\d.,])25\s*%)/.test(normalized),
    julyReopened: /(?<![\d.,])8\s*\/\s*100\s*(?:[×*]\s*100\s*%?\s*)?=\s*(?:8\s*%|0[.,]08(?![\d.,]))/.test(normalized),
    augustReopened: /(?<![\d.,])6\s*\/\s*120\s*(?:[×*]\s*100\s*%?\s*)?=\s*(?:5\s*%|0[.,]05(?![\d.,]))/.test(normalized),
    percentagePoints: /(?:-\s*3\s*(?:п\.?\s*п\.?|процентн)|(?:сни[жз]|уменьш|сокра)[^.!?]{0,45}(?<![\d.,])3\s*(?:п\.?\s*п\.?|процентн))/.test(normalized),
    synthetic: /синтетич|учебн/.test(normalized),
    noCausalClaim: /причин[^.!?]{0,100}(?:неизвест|нельзя|невозмож|не\s+(?:установ|определ|доказ|содерж|позвол))|(?:нельзя|невозмож|не\s+(?:позвол|доказ))[^.!?]{0,100}причин/.test(normalized),
    citations: citationMarkers(text).length > 0,
  };
  const formulas = {};
  for (const [field, operands] of Object.entries(formulaCases)) {
    formulas[field] = formulaStatus(lines, operands, criteria[field]);
    if (formulas[field] !== "verified") criteria[field] = false;
  }
  const percentages = [...new Set([...normalized.matchAll(/[+-]?\s*\d{1,4}(?:[.,]\d{1,4})?\s*%/g)]
    .map((match) => match[0].replace(/\s/g, "")))].slice(0, 40);
  return { passed: Object.values(criteria).every(Boolean), criteria, formulas, numericObservations: { percentages } };
}

export function historyEvidence(history) {
  // No memo, arguments, results, failure messages, stack traces or host identity.
  return (history.events ?? []).map((event) => ({
    eventId: String(event.eventId), type: Number(event.eventType),
    ...(event.workflowTaskCompletedEventAttributes ? {
      qualificationWorker: /^qualification-worker-[12]$/.test(event.workflowTaskCompletedEventAttributes.identity)
        ? event.workflowTaskCompletedEventAttributes.identity : "redacted",
    } : {}),
  }));
}
