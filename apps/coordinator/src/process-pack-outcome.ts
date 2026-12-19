import { createHash } from "node:crypto";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { AgatStore } from "./database.js";
import { reportRubric } from "./internal-report-rubric.js";
import { citationMarkers } from "./knowledge-attempts.js";
import { renderProcessTemplate } from "./process-expressions.js";
import { reportEvaluationStamp } from "./process-pack-receipts.js";
import { internalReportGraph, type ProcessPackHistoryEntry } from "./process-packs.js";
import type { ScenarioPreflight } from "./scenario-preflight.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { SyncDatabase } from "./sync-database.js";

type Row = Record<string, unknown>;
type Failure = "run" | "worker" | "sources" | "report" | "approval" | "artifact";
export type PackOutcome = { status: Failure; outcomeSha256: null }
  | { status: "recorded"; outcomeSha256: string; runId: string; artifactId: string; artifactSha256: string };

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function parse(value: unknown) {
  try { return text(value) ? parseStrictJsonText(value) : null; }
  catch { return null; }
}

// The download path validates the bytes against the stored size and digest.
// It may fill a cache, so do this before taking a lock, then compare the
// receipt again in the write transaction.
export function preparePackFile(store: AgatStore, project: string, receipt: PackOutcome | null) {
  if (receipt?.status !== "recorded") return null;
  try {
    const download = store.getArtifactDownload(receipt.artifactId, project);
    if (!download || download.artifact.id !== receipt.artifactId || download.artifact.runId !== receipt.runId
      || download.artifact.sha256 !== receipt.artifactSha256) return null;
    const {filePath, artifact:{sizeBytes}} = download;
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 800_000) return null;
    const path = fs.realpathSync(filePath);
    return () => {
      try {
        // This second check cannot refill the cache or perform network I/O.
        if (fs.realpathSync(filePath) !== path) return false;
        const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size !== sizeBytes) return false;
          const bytes = Buffer.alloc(sizeBytes + 1);
          return fs.readSync(fd, bytes) === sizeBytes &&
            createHash("sha256").update(bytes.subarray(0,sizeBytes)).digest("hex") === receipt.artifactSha256;
        } finally { fs.closeSync(fd); }
      } catch { return false; }
    };
  } catch { return null; }
}

export function packOutcomeAvailable(store: AgatStore, project: string, receipt: PackOutcome | null): boolean {
  return preparePackFile(store, project, receipt)?.() ?? false;
}

function checkWorker(stage: Row, end: Row, routeEvents: Row[], project: string, entry: ProcessPackHistoryEntry) {
  const {manifest, installation} = entry;
  const spec = manifest.roles.find(role => role.id === stage.process_node_id);
  const snapshot = parse(stage.agent_snapshot_json);
  if (!record(snapshot) || !spec) return false;
  // Preflight matched the version to the live definition. Recompute it
  // from the actual queue payload, including the full runtime and prompt.
  const {source, capturedAt, promptVersion, definitionVersion, ...definition} = snapshot;
  const {model} = installation;
  if (source !== "process_queue" || !text(capturedAt) || definitionVersion !== sha(JSON.stringify(definition))
    || promptVersion !== sha(spec.systemPrompt) || definition.systemPrompt !== spec.systemPrompt
    || definition.role !== spec.responsibility || definition.name !== manifest.name + " · " + spec.name
    || definition.model !== model || definition.id !== installation.agentIds[spec.id] || stage.agent_id !== definition.id
    || definition.runtime !== "single" || !isDeepStrictEqual(definition.runtimeConfig, {profile:"tool_loop_v1", maxIterations:3})
    || !isDeepStrictEqual(definition.specialists, []) || definition.registryPromptVersion !== 1) return false;
  const selected = routeEvents.at(-1);
  const route = parse(stage.routing_json);
  if (selected || stage.routing_json !== null) {
    const logged = parse(selected?.data_json);
    if (!record(route) || !record(logged) || selected?.node_id !== stage.node_id || route.requestedModel !== model
      || route.selectedModel !== model || route.nodeId !== stage.node_id
      || !Object.entries(route).every(([k,v]) => isDeepStrictEqual(logged[k], v))) return false;
  }
  const metrics = parse(stage.metrics_json);
  const data = parse(end.data_json);
  return text(stage.output) && text(stage.lease_id) && text(stage.node_id) && text(stage.metrics_json)
    && record(metrics) && metrics.model === model
    && typeof metrics.modelCalls === "number" && Number.isSafeInteger(metrics.modelCalls) && metrics.modelCalls > 0
    && record(data) && end.node_id === stage.node_id && isDeepStrictEqual(metrics, data.metrics)
    && data.reportEvaluationSha256 === reportEvaluationStamp({...stage, project_id:project}, sha(stage.output), stage.metrics_json, model);
}

// Each of the two built-in texts fits one chunk. Only accept one retrieval
// per role, matching both the stored result and its event from this attempt.
function checkSources(stage: Row, event: Row, retrieval: Row, project: string, embeddingModel: string,
  chunks: Row[], known: Map<string, string>): boolean {
  const queries = parse(retrieval.queries_json);
  const hits = parse(retrieval.hits_json);
  const data = parse(event.data_json);
  if (!text(stage.output) || typeof stage.attempt !== "number" || !Number.isSafeInteger(stage.attempt) || stage.attempt < 1
    || !record(data) || data.kind !== "knowledge" || data.stageAttempt !== stage.attempt || data.retrievalId !== retrieval.id
    || event.node_id !== stage.node_id || retrieval.node_id !== stage.node_id || !text(retrieval.queries_json)
    || retrieval.query_sha256 !== sha(retrieval.queries_json) || data.querySha256 !== retrieval.query_sha256
    || !Array.isArray(queries) || queries.length !== 1 || !isDeepStrictEqual(queries, data.queries)
    || !Array.isArray(hits) || hits.length !== 2 || !isDeepStrictEqual(hits, data.hits)) return false;
  const [query] = queries;
  if (!record(query) || query.stageAttempt !== stage.attempt || query.embeddingModel !== embeddingModel
    || !isDeepStrictEqual(query.collectionIds, [chunks[0]!.collection_id]) || !hash(query.vectorSha256)
    || Object.hasOwn(query, "vector")) return false;
  const seen = new Set<string>();
  for (const hit of hits) {
    if (!record(hit) || !record(hit.provenance) || !text(hit.content) || !Number.isFinite(hit.score)
      || !text(hit.marker) || !/^K[1-9]\d*$/.test(hit.marker) || known.has(hit.marker) || hit.stageAttempt !== stage.attempt) return false;
    const p = hit.provenance;
    const chunk = chunks.find(c => c.chunk_id === p.chunkId);
    if (!chunk || p.projectId !== project || p.collectionId !== chunk.collection_id || p.documentId !== chunk.document_id
      || !text(p.sourceUri) || p.sourceUri !== chunk.source_uri || p.documentSha256 !== chunk.content_sha256
      || p.chunkSha256 !== chunk.content_sha256 || sha(hit.content) !== p.chunkSha256
      || query.dimensions !== chunk.embedding_dimensions || seen.has(p.sourceUri)) return false;
    known.set(hit.marker, p.sourceUri);
    seen.add(p.sourceUri);
  }
  const markers = citationMarkers(stage.output);
  return markers.every(marker => known.has(marker)) && [...seen].every(source => markers.some(marker => known.get(marker) === source));
}

// Only for the original example after definition, scope and scenario checks.
// This is a database receipt. Reading the object's bytes is a separate
// operation at publication, outside a read-only preview.
export function inspectPackOutcome(db: SyncDatabase, project: string, {manifest, installation}: ProcessPackHistoryEntry,
  preflight: ScenarioPreflight, candidate: string): PackOutcome {
  const fail = (status: Failure): PackOutcome => ({status, outcomeSha256:null});
  if (!preflight.verification || manifest.version !== 1) return fail("run");
  const { instanceId, runId, runtime } = preflight.verification;
  const { agentIds, knowledgeCollectionIds: ids, processId, processVersion } = installation;
  const input = manifest.sample.input;
  // Other preflight callers may recover an older compatible run after
  // damaged evidence. Do not use such a fallback for release approval.
  const latest = db.prepare(`SELECT pi.id FROM process_instances pi JOIN runs r ON r.id = pi.run_id
    WHERE r.project_id = ? AND pi.process_id = ? AND pi.process_version = ? AND pi.runtime = ? AND pi.status = 'completed'
    ORDER BY COALESCE((SELECT MAX(done.id) FROM events done WHERE done.run_id = pi.run_id AND done.project_id = r.project_id
      AND done.type IN ('run.completed','process.instance.completed')),
      (SELECT MAX(ev.id) FROM events ev WHERE ev.run_id = pi.run_id AND ev.project_id = r.project_id), 0) DESC,
      pi.id DESC LIMIT 1`)
    .get(project, processId, processVersion, runtime);
  if (latest?.id !== instanceId) return fail("run");
  const run = db.prepare(`SELECT pi.graph_json, pi.last_output, r.knowledge_collection_ids_json
    FROM process_instances pi JOIN runs r ON r.id = pi.run_id
    WHERE r.project_id = ? AND r.id = ? AND pi.id = ? AND pi.process_id = ? AND pi.process_version = ?
      AND pi.runtime = ? AND pi.replay_mode = 'live' AND pi.replay_of_instance_id IS NULL AND r.replay_of_run_id IS NULL
      AND pi.status = 'completed' AND r.status = 'completed' AND r.input = ?
      AND pi.completed_at = r.completed_at AND pi.completed_at IS NOT NULL AND pi.completed_at <> ''`)
    .get(project, runId, instanceId, processId, processVersion, runtime, input);
  const graph = internalReportGraph(agentIds, ids, manifest.version);
  if (!run || !isDeepStrictEqual(parse(run.graph_json), graph) || !isDeepStrictEqual(parse(run.knowledge_collection_ids_json), ids)) return fail("run");
  const stages = db.prepare(`SELECT id, run_id, agent_id, position, status, node_id, lease_id, attempt, output, process_node_id,
    stage_kind, stage_input, agent_snapshot_json, routing_json, metrics_json FROM stages WHERE run_id = ? ORDER BY position LIMIT 9`).all(runId);
  const nodes = graph.nodes.slice(1, -1);
  if (stages.length !== nodes.length || stages.some((s,i) => s.position !== i || s.status !== "completed"
    || s.process_node_id !== nodes[i]!.id || s.stage_kind !== nodes[i]!.type)) return fail("run");
  const events = db.prepare(`SELECT id, stage_id, node_id, type, data_json FROM events WHERE project_id = ? AND run_id = ?
    AND type IN ('process.scenario.started', 'stage.completed', 'knowledge.retrieved', 'approval.approved',
      'approval.rejected', 'routing.selected', 'artifact.created', 'process.artifact.completed',
      'process.instance.completed', 'run.completed') ORDER BY id LIMIT 32`).all(project, runId);
  let cursor = -1;
  function receipt(type: string, stage?: Row) {
    const matches = events.filter(e => {
      if (e.type !== type || e.stage_id !== (stage?.id ?? null)) return false;
      if (type !== "artifact.created") return true;
      // With resultDestination=artifacts the same final stage also emits a
      // second event for the generic result file. Keep the process file.
      const data = parse(e.data_json);
      return !record(data) || data.artifactKind !== "result";
    });
    const event = matches[0];
    if (matches.length !== 1 || !event || events.indexOf(event) <= cursor) return null;
    cursor = events.indexOf(event);
    return event;
  }
  const started = parse(receipt("process.scenario.started")?.data_json);
  if (!record(started) || started.fingerprint !== preflight.fingerprint || started.processId !== processId
    || started.version !== processVersion || started.runtime !== runtime || events.length === 32
    || events.some(e => e.type === "approval.rejected")) return fail("run");
  const chunks = db.prepare(`SELECT d.collection_id, d.id AS document_id, d.source_uri, d.content_sha256, c.id AS chunk_id, c.embedding_dimensions
    FROM knowledge_documents d JOIN knowledge_chunks c ON c.document_id = d.id AND c.collection_id = d.collection_id
    JOIN knowledge_collections k ON k.id = d.collection_id
    WHERE k.project_id = ? AND d.collection_id = ? AND d.status = 'ready' AND d.chunk_count = 1 AND d.embedded_count = 1
      AND c.content_sha256 = d.content_sha256 AND c.content = d.content AND c.embedding_model = k.embedding_model
      AND c.embedding_dimensions > 0 AND c.embedding_json IS NOT NULL AND c.ordinal = 0 LIMIT 3`).all(project, ids[0]!);
  const retrievals = db.prepare(`SELECT id, node_id, stage_id, query_sha256, queries_json, hits_json
    FROM knowledge_retrievals WHERE project_id = ? AND run_id = ? LIMIT 4`).all(project,runId);
  if (chunks.length !== 2 || retrievals.length !== manifest.roles.length
    || events.filter(e => e.type === "knowledge.retrieved").length !== retrievals.length) return fail("sources");

  const known = new Map<string, string>();
  let lastOutput: string | null = null;
  for (const [i, node] of nodes.entries()) {
    const stage = stages[i]!;
    if (stage.stage_input !== lastOutput || !text(stage.output) || stage.output.length > 200_000) return fail("run");
    if (node.type === "transform") {
      try {
        if (!node.config.template || renderProcessTemplate(node.config.template, {input, lastOutput}) !== stage.output) return fail("run");
      } catch { return fail("run"); }
    } else if (node.type === "agent") {
      const source = retrievals.find(r => r.stage_id === stage.id);
      const search = receipt("knowledge.retrieved", stage);
      const end = receipt("stage.completed", stage);
      if (!source || !search || !checkSources(stage, search, source, project, manifest.defaults.embeddingModel, chunks, known)) return fail("sources");
      const routes = events.filter(e => e.stage_id === stage.id && e.type === "routing.selected");
      if (!end || !checkWorker(stage, end, routes, project, {manifest, installation})) return fail("worker");
    } else if (node.type === "approval") {
      if (!lastOutput || !reportRubric(lastOutput).passed) return fail("report");
      const decision = parse(receipt("approval.approved", stage)?.data_json);
      if (stage.output !== lastOutput || !record(decision) || decision.processNodeId !== node.id
        || decision.stageKind !== node.type || decision.approvedOutputSha256 !== sha(lastOutput)) return fail("approval");
    } else if (node.type === "artifact") {
      if (stage.output !== lastOutput || lastOutput !== run.last_output || !node.config.artifactContent) return fail("artifact");
      let content: string;
      try { content = renderProcessTemplate(node.config.artifactContent, {input, lastOutput}); }
      catch { return fail("artifact"); }
      const artifactSha256 = sha(content);
      const size = Buffer.byteLength(content);
      const created = parse(receipt("artifact.created", stage)?.data_json);
      const saved = parse(receipt("process.artifact.completed", stage)?.data_json);
      const complete = parse(receipt("process.instance.completed")?.data_json);
      if (!record(complete) || complete.processInstanceId !== instanceId || complete.processNodeId !== "end"
        || !receipt("run.completed")) return fail("run");
      const files = db.prepare(`SELECT id, stage_id, media_type, name, sha256, size_bytes, deleted_at, storage_state,
        relative_path, storage_backend, source_artifact_id FROM artifacts WHERE project_id = ? AND run_id = ? AND kind = 'process_artifact' LIMIT 2`).all(project, runId);
      const file = files[0];
      if (!record(saved) || saved.processInstanceId !== instanceId || saved.processNodeId !== node.id || saved.sizeBytes !== size
        || files.length !== 1 || !file || !text(file.id) || file.stage_id !== stage.id || file.name !== node.config.artifactName
        || file.media_type !== node.config.artifactMediaType || file.sha256 !== artifactSha256 || file.size_bytes !== size
        || file.storage_state !== "ready" || file.deleted_at !== null || file.source_artifact_id !== null
        || !record(created) || created.kind !== "artifact" || created.artifactKind !== "process_artifact" || created.artifactId !== file.id
        || created.name !== file.name || created.mediaType !== file.media_type || created.relativePath !== file.relative_path
        || created.storageBackend !== file.storage_backend || created.sizeBytes !== size || created.sha256 !== artifactSha256) return fail("artifact");
      const outcomeSha256 = sha(JSON.stringify(["report.outcome.v1", candidate, instanceId, runId, file.id, artifactSha256,
        events.map(e => [e.id, e.type, e.stage_id, e.node_id, e.data_json])]));
      return {status:"recorded", outcomeSha256, runId, artifactId:file.id, artifactSha256};
    } else return fail("run");
    lastOutput = stage.output;
  }
  return fail("artifact");
}
