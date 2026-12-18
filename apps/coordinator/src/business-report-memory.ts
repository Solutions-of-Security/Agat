import { isDocumentReportPack } from "./process-packs.js";
import { createHash } from "node:crypto";
import { BusinessReportDecisionError } from "./business-report-decisions.js";
import { normalizeReportEvalRequest, type BusinessReportEvalCandidate } from "./business-report-eval.js";
import type { BusinessReport } from "./business-contracts.js";
import type { AgatStore } from "./database.js";
import type { MemoryWriter } from "./memory-lifecycle.js";
import { validMemory } from "./memory-records.js";
import { detectDataCategories } from "./data-policy.js";
import type { KnowledgeSource } from "./types.js";

// Retain provenance hashes after forgetting a fact. Replaying an old save
// must never resurrect a deleted claim or extend its expiry.
export const REPORT_MEMORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS report_memory_sources (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    memory_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    process_id TEXT NOT NULL, process_version INTEGER NOT NULL,
    decision_id TEXT NOT NULL, artifact_id TEXT NOT NULL, artifact_sha256 TEXT NOT NULL,
    claim_id TEXT NOT NULL, content_sha256 TEXT NOT NULL, actor_sha256 TEXT NOT NULL,
    source_count INTEGER NOT NULL, marker TEXT NOT NULL,
    collection_id TEXT NOT NULL, document_id TEXT NOT NULL, document_sha256 TEXT NOT NULL,
    document_updated_at TEXT NOT NULL, chunk_id TEXT NOT NULL, chunk_sha256 TEXT NOT NULL,
    ttl_seconds INTEGER NOT NULL, provenance_json TEXT NOT NULL,
    PRIMARY KEY(memory_id, marker)
  );
  CREATE INDEX IF NOT EXISTS idx_report_memory_project ON report_memory_sources(project_id, decision_id);
`;

// Shared predicate for counts, UI, export and future leases. A missing
// relationship invalidates the fact, never downgrading it to unscoped memory.
export const REPORT_MEMORY_VALID = `(m.id NOT LIKE 'rf-%' OR EXISTS (
  SELECT 1 FROM report_memory_sources f
  JOIN business_report_decisions b ON b.id=f.decision_id AND b.project_id=f.project_id AND b.decision='accepted'
  JOIN artifacts a ON a.id=f.artifact_id AND a.id=b.artifact_id AND a.project_id=f.project_id
    AND a.sha256=f.artifact_sha256 AND a.sha256=b.artifact_sha256 AND a.deleted_at IS NULL AND a.storage_state='ready'
  JOIN knowledge_collections c ON c.id=f.collection_id AND c.project_id=f.project_id
  JOIN knowledge_documents d ON d.id=f.document_id AND d.collection_id=c.id AND d.content_sha256=f.document_sha256
    AND d.updated_at=f.document_updated_at AND d.status='ready'
  JOIN knowledge_chunks k ON k.id=f.chunk_id AND k.document_id=d.id AND k.collection_id=c.id AND k.content_sha256=f.chunk_sha256
  WHERE f.memory_id=m.id AND f.project_id=m.project_id AND f.agent_id=m.agent_id AND f.content_sha256=m.content_sha256
    AND NOT EXISTS (SELECT 1 FROM business_report_decisions newer WHERE newer.artifact_id=a.id AND newer.revision>b.revision)
    AND NOT EXISTS (SELECT 1 FROM knowledge_collection_data_policies p WHERE p.collection_id=c.id AND p.enabled=1)
  GROUP BY f.memory_id HAVING COUNT(*)=MAX(f.source_count)
))`;
export const REPORT_MEMORY_INFO = `(SELECT f.provenance_json FROM report_memory_sources f
  WHERE f.memory_id=m.id AND f.project_id=m.project_id LIMIT 1) AS report_provenance,
  (SELECT f.process_id FROM report_memory_sources f
    WHERE f.memory_id=m.id AND f.project_id=m.project_id LIMIT 1) AS report_process_id,
  (SELECT f.process_version FROM report_memory_sources f
    WHERE f.memory_id=m.id AND f.project_id=m.project_id LIMIT 1) AS report_process_version`;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function refused(): never {
  throw new BusinessReportDecisionError("fact_unavailable", "Нужно актуальное принятое решение, проверяемый факт и доступные исходные документы", 409);
}

export function parseReportFactBasis(raw: unknown) {
  const value = raw as Record<string, unknown>;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(k => !["artifactId", "decisionId", "expectedRevision", "expectedSha256"].includes(k))
    || typeof value.artifactId !== "string" || typeof value.decisionId !== "string"
    || !/^[a-f0-9-]{36}$/.test(value.artifactId) || !/^[a-f0-9-]{36}$/.test(value.decisionId)) {
    throw new BusinessReportDecisionError("invalid_fact", "Выберите файл и решение о принятии отчёта");
  }
  return { artifactId: value.artifactId, decisionId: value.decisionId,
    expected: normalizeReportEvalRequest({ expectedRevision: value.expectedRevision, expectedSha256: value.expectedSha256 }) };
}

export function parseReportFact(raw: unknown) {
  const value = raw as Record<string, unknown>;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || typeof value.claimId !== "string"
    || !/^[A-Za-z0-9_-]{1,100}$/.test(value.claimId) || typeof value.ttlSeconds !== "number"
    || !Number.isInteger(value.ttlSeconds) || value.ttlSeconds < 60 || value.ttlSeconds > 31536000) {
    throw new BusinessReportDecisionError("invalid_fact", "Укажите утверждение отчёта и TTL от 60 секунд до 365 дней");
  }
  const { claimId, ttlSeconds, ...basis } = value;
  return { ...parseReportFactBasis(basis), claimId, ttl: ttlSeconds };
}

function eligibleClaims(store: AgatStore, candidate: BusinessReportEvalCandidate,
  input: ReturnType<typeof parseReportFactBasis>, sources: KnowledgeSource[]) {
  const source = candidate.source, project = source.projectId;
  const pack = store.getProcessPackInstallation("internal-report", project);
  if (!isDocumentReportPack(pack) || pack.processId !== source.processId || pack.processVersion !== source.processVersion
    || source.decision !== "accepted" || input.decisionId !== source.decisionId) refused();
  const agent = pack.version === 2 ? pack.agentIds.researcher : pack.agentIds.reviewer;
  if (!agent) refused();
  const current = store.getBusinessReportDecisions(source.artifactId, project);
  if (!current?.sourceReady || current.sourceSha256 !== source.sourceSha256 || current.decisions[0]?.id !== source.decisionId) refused();
  const report = JSON.parse(candidate.observedOutput) as BusinessReport;
  const blocked = new Set(store.db.prepare("SELECT collection_id FROM knowledge_collection_data_policies WHERE enabled=1 AND collection_id IN (SELECT id FROM knowledge_collections WHERE project_id=?)")
    .all(project).map(r => r.collection_id));
  const permitted = new Set(sources.filter(s => s.provenance.projectId === project && pack.knowledgeCollectionIds.includes(s.provenance.collectionId)
    && !blocked.has(s.provenance.collectionId)).map(s => s.marker));
  const claims = report.claims.filter(c => c.text.length <= 4000 && c.sourceRefs.every(ref => permitted.has(ref))
    && !detectDataCategories([{ role: "user", content: c.text }]).includes("secret"));
  return { agent, pack, claims };
}

// Project only claims that the reviewer can still save. No prompt, previous comments or eval data.
export function availableReportFacts(store: AgatStore, candidate: BusinessReportEvalCandidate,
  input: ReturnType<typeof parseReportFactBasis>, sources: KnowledgeSource[]) {
  const { agent, pack, claims } = eligibleClaims(store, candidate, input, sources);
  const { projectId, artifactId, sourceSha256, decisionId, decisionRevision } = candidate.source;
  const used = new Set(store.db.prepare("SELECT claim_id FROM report_memory_sources WHERE project_id=? AND decision_id=? AND agent_id=?")
    .all(projectId, decisionId, agent).map(r => r.claim_id));
  return { projectId, artifactId, sourceSha256, decisionId, decisionRevision, agentId: agent, version: pack.version,
    claims: claims.filter(claim => !used.has(claim.id)).map(({id, text, sourceRefs}) => ({id, text, sourceRefs})) };
}

export function recordReportFact(store: AgatStore, candidate: BusinessReportEvalCandidate,
  input: ReturnType<typeof parseReportFact>, sources: KnowledgeSource[], actor: string, writer: MemoryWriter) {
  const source = candidate.source, project = source.projectId;
  const { agent, pack, claims } = eligibleClaims(store, candidate, input, sources);
  const claim = claims.find(c => c.id === input.claimId);
  if (!claim) refused();
  const id = "rf-" + digest(JSON.stringify([project, agent, source.decisionId, claim.id]));
  const db = store.db;
  if (db.prepare("SELECT 1 FROM memory_entry_history WHERE project_id=? AND id=?").get(project, id)) refused();
  const prior = db.prepare("SELECT ttl_seconds FROM report_memory_sources WHERE project_id=? AND memory_id=? LIMIT 1").get(project, id);
  const visible = () => db.prepare(`SELECT m.expires_at FROM memory_entries m WHERE m.project_id=? AND m.id=? AND m.expires_at>? AND ${validMemory(db)} AND ${REPORT_MEMORY_VALID}`)
    .get(project, id, new Date().toISOString());
  if (prior) {
    const existing = visible();
    if (!existing || prior.ttl_seconds !== input.ttl) refused();
    return { id, agentId: agent, created: false, expiresAt: existing.expires_at };
  }
  const citations = claim.sourceRefs.map(marker => {
    const hit = sources.find(s => s.marker === marker)?.provenance;
    if (!hit || hit.projectId !== project || !pack.knowledgeCollectionIds.includes(hit.collectionId)) refused();
    const row = db.prepare("SELECT updated_at FROM knowledge_documents WHERE id=? AND collection_id=?").get(hit.documentId, hit.collectionId);
    if (!row) refused();
    return { marker, collectionId: hit.collectionId, documentId: hit.documentId, documentSha256: hit.documentSha256,
      chunkId: hit.chunkId, chunkSha256: hit.chunkSha256, updatedAt: String(row.updated_at) };
  });
  const provenance = { profile: "report-claim.v1", purpose: "internal-report", runId: source.runId,
    artifactId: source.artifactId, sourceSha256: source.sourceSha256, decisionId: source.decisionId,
    revision: source.decisionRevision, claimId: claim.id, citations };
  const now = new Date(), expiresAt = new Date(now.getTime() + input.ttl * 1000).toISOString();
  const hash = digest(claim.text);
  db.prepare(`INSERT INTO memory_entries(id,project_id,agent_id,kind,content,content_sha256,expires_at,explicitly_saved,created_at,updated_at,writer_ref)
    VALUES (?,?,?,'episodic',?,?,?,1,?,?,?)`).run(id, project, agent, claim.text, hash, expiresAt, now.toISOString(), now.toISOString(), writer);
  for (const cite of citations) db.prepare(`INSERT INTO report_memory_sources(
    project_id,memory_id,agent_id,process_id,process_version,decision_id,artifact_id,artifact_sha256,
    claim_id,content_sha256,actor_sha256,source_count,marker,collection_id,document_id,document_sha256,
    document_updated_at,chunk_id,chunk_sha256,ttl_seconds,provenance_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(project,id,agent,pack.processId,pack.processVersion,
      source.decisionId,source.artifactId,source.sourceSha256,claim.id,hash,digest(actor),citations.length,
      cite.marker,cite.collectionId,cite.documentId,cite.documentSha256,cite.updatedAt,cite.chunkId,cite.chunkSha256,input.ttl,JSON.stringify(provenance));
  if (!visible()) refused();
  return { id, agentId: agent, created: true, expiresAt };
}

export function reportMemoryTarget(endpoint: unknown) {
  if (typeof endpoint !== "string") return false;
  try {
    const url = new URL(endpoint);
    return ["127.0.0.1", "[::1]"].includes(url.hostname) && ["http:", "https:"].includes(url.protocol)
      && !url.username && !url.password;
  } catch { return false; }
}
