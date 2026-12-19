import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseStrictJsonText } from "./strict-json.js";
import { BusinessReportDecisionError } from "./business-report-decisions.js";
import type { AgatStore } from "./database.js";
import { normalizeKnowledgeDocumentInput } from "./knowledge.js";
import { getInternalReportPack, type ProcessPackHistoryEntry } from "./process-packs.js";
import { inspectPackOutcome } from "./process-pack-outcome.js";
import type { ScenarioPreflightContext } from "./scenario-preflight.js";
import type { SyncDatabase } from "./sync-database.js";

export interface ReleaseTarget {
  version: number;
  manifestSha256: string;
}

export function releaseTarget(raw: unknown): ReleaseTarget {
  const input = raw as Partial<ReleaseTarget> | null;
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 2
    || !Object.hasOwn(input, "version") || !Object.hasOwn(input, "manifestSha256")
    || typeof input.version !== "number" || ![1, 2, 3, 4].includes(input.version)
    || typeof input.manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.manifestSha256)) {
    throw new BusinessReportDecisionError("pack_target", "Укажите версию пакета и контрольную сумму выпуска.");
  }
  return { version: input.version, manifestSha256: input.manifestSha256 };
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// Only the two original built-in texts are eligible for the example track.
// Project documents never cross the database bridge during this comparison.
function originalExample(db: SyncDatabase, project: string, { installation, manifest }: ProcessPackHistoryEntry): boolean {
  const [id] = installation.knowledgeCollectionIds;
  if (!id || installation.knowledgeCollectionIds.length !== 1 || manifest.version !== 1
    || manifest.knowledge.documents.length !== 2) return false;
  const row = db.prepare(`SELECT COUNT(*) AS total FROM knowledge_documents d
    JOIN knowledge_collections c ON c.id = d.collection_id
    WHERE c.project_id = ? AND c.id = ? AND c.embedding_model = ?`).get(project, id, manifest.defaults.embeddingModel);
  if (Number(row?.total) !== manifest.knowledge.documents.length) return false;
  const read = db.prepare(`SELECT d.name FROM knowledge_documents d JOIN knowledge_collections c ON c.id = d.collection_id
    WHERE c.project_id = ? AND c.id = ? AND d.name = ? AND d.source_uri = ? AND d.media_type = ?
    AND d.content_sha256 = ? AND d.content = ? AND d.original_sha256 IS NULL AND d.original_base64 IS NULL`);
  return manifest.knowledge.documents.every(item => {
    const doc = normalizeKnowledgeDocumentInput(item);
    return read.get(project, id, doc.name, doc.sourceUri, doc.mediaType, digest(doc.content), doc.content)?.name === doc.name;
  });
}

// A scheduler may use defaults when a setting is damaged. A release needs
// the stored values to match the effective settings without such a fallback.
interface PackCell { region: string; residencyDomain: string }

function projectPolicy(store: AgatStore, project: string, cell: PackCell) {
  const row = store.db.prepare(`SELECT home_region, allowed_regions_json, residency_domain, queue_name,
    max_queued_tasks, max_running_tasks, fleet_revision FROM projects WHERE id = ?`).get(project);
  const raw = store.getSetting("model_router_policy");
  const router = store.getModelRouterPolicy();
  const scheduler = store.getSetting("scheduler_mode");
  const capacity = store.getSetting("global_max_concurrency");
  const identifier = (s: unknown) => typeof s === "string" && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(s);
  const positive = (v: unknown, max = Number.MAX_SAFE_INTEGER) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;
  if (!row || !raw || !scheduler || !["sequential", "parallel", "auto"].includes(scheduler)
    || !capacity || String(Number(capacity)) !== capacity || !positive(Number(capacity), 128)
    || row.home_region !== cell.region || row.residency_domain !== cell.residencyDomain || !identifier(row.queue_name)
    || !positive(row.max_queued_tasks, 100_000) || !positive(row.max_running_tasks, 10_000)
    || !positive(row.fleet_revision) || typeof row.allowed_regions_json !== "string") return null;
  try {
    const regions = parseStrictJsonText(row.allowed_regions_json);
    if (!isDeepStrictEqual(parseStrictJsonText(raw), router) || !isDeepStrictEqual(regions, [cell.region])) return null;
    return { router, scheduler, capacity, placement: [
      row.home_region, regions, row.residency_domain, row.queue_name, row.max_queued_tasks, row.max_running_tasks, row.fleet_revision,
    ] };
  } catch { return null; }
}

// Protection is one-way. A retained project decision must not vanish if a
// policy row is missing or hidden by tenant filtering after a bad restore.
function protectionConsistent(db: SyncDatabase, project: string, unprotected: Set<string>): boolean {
  if (!unprotected.size) return true;
  for (const row of db.prepare(`SELECT data_json FROM events
    WHERE project_id = ? AND run_id IS NULL AND type = 'data.collection.protected'`).iterate(project)) {
    try {
      const item = parseStrictJsonText(String(row.data_json)) as {projectId?:unknown; collectionId?:unknown};
      if (item.projectId !== project || typeof item.collectionId !== "string" || unprotected.has(item.collectionId)) return false;
    } catch { return false; }
  }
  return true;
}

export type ReleaseBlocker = "definition" | "selection" | "queue" | "protected" | "policy" | "example_changed"
  | "profile_unqualified" | "scenario_unverified" | "example_outcome";

// Called in one repeatable read snapshot or inside a serialized pack operation.
export function inspectPackRelease(store: AgatStore, project: string, target: ReleaseTarget, cell: PackCell,
  context?: ScenarioPreflightContext) {
  const manifest = getInternalReportPack(target.version);
  if (manifest.manifestSha256 !== target.manifestSha256) {
    throw new BusinessReportDecisionError("pack_changed", "Описание выпуска изменилось. Обновите каталог.", 409);
  }
  const { activeInstallation, history } = store.getProcessPackState(manifest.id, project);
  const installation = history.find(entry => entry.manifest.version === manifest.version)?.installation;
  if (!installation) throw new BusinessReportDecisionError("pack_missing", "Сначала установите выбранную версию пакета.", 404);
  if (installation.model.startsWith("connection:")) {
    throw new BusinessReportDecisionError("pack_legacy", "Старая установка доступна только для чтения. Выберите выпуск с моделью воркера.", 409);
  }
  const settings = projectPolicy(store, project, cell);
  const ids = installation.knowledgeCollectionIds;
  const preview = settings && store.preflightProcessPack(manifest.id, {
    version: manifest.version, manifestSha256: manifest.manifestSha256, model: installation.model,
    ...(manifest.version === 1 ? {} : { knowledgeCollectionIds: ids }),
  }, project, context);
  const preflight = preview?.preflight;
  const activeRevision = preview?.activeRevision ?? null;
  const definition = preview?.installedDefinition?.definitionSha256 ?? null;
  const selected = installation.version === activeInstallation?.version
    && installation.manifestSha256 === activeInstallation.manifestSha256
    && installation.processId === activeInstallation.processId;
  const rows = store.db.prepare(`SELECT c.id,
    CASE WHEN p.project_id <> c.project_id THEN -1 ELSE p.enabled END AS enabled,
    CASE WHEN p.project_id = c.project_id THEN p.updated_at END AS updated_at
    FROM knowledge_collections c LEFT JOIN knowledge_collection_data_policies p ON p.collection_id = c.id
    WHERE c.project_id = ? AND c.id IN (${ids.map(() => "?").join(",")}) ORDER BY c.id`).all(project, ...ids);
  const protectedCount = rows.filter(row => row.enabled === 1).length;
  const example = originalExample(store.db, project, { manifest, installation });
  const policyKnown = settings !== null && rows.length === ids.length
    && rows.every(row => row.enabled === null || ((row.enabled === 0 || row.enabled === 1) && typeof row.updated_at === "string" && row.updated_at))
    && protectionConsistent(store.db, project, new Set(rows.filter(row => row.enabled !== 1).map(row => String(row.id))));
  const graph = manifest.process.graph;
  const closed = graph.mcpToolAllowlist?.length === 0 && graph.allowPartialStart === false
    && !preflight?.externalModels?.length && graph.nodes.at(-3)?.type === "approval" && graph.nodes.at(-2)?.type === "artifact";
  const policy = {
    scope: example ? "example" as const : "project" as const,
    collections: ids.length, protectedCollections: policyKnown ? protectedCount : null,
    controls: definition && policyKnown && closed
      ? { execution: "worker" as const, externalTools: "denied" as const, partialStart: "denied" as const, reportApproval: "required" as const }
      : null,
    requiresIndependentReview: !example || protectedCount !== 0 || !policyKnown || !definition || !closed,
    requiresProfileQualification: Boolean(manifest.evaluation),
  };
  const blockers: ReleaseBlocker[] = [];
  if (preview && !definition) blockers.push("definition");
  if (!selected || (preview && !activeRevision)) blockers.push("selection");
  if (preflight && !preflight.queueable) blockers.push("queue");
  if (protectedCount) blockers.push("protected");
  if (!policyKnown || !closed) blockers.push("policy");
  if (manifest.version === 1 && !example) blockers.push("example_changed");
  if (manifest.evaluation) blockers.push("profile_unqualified");
  if (preflight && !preflight.scenarioVerified) blockers.push("scenario_unverified");

  const policySha256 = policy.controls ? digest(JSON.stringify([
    "report.policy.v1", project, manifest.manifestSha256, policy, rows.map(r => [r.id, r.enabled, r.updated_at]),
    settings,
  ])) : null;
  const candidateSha256 = preflight && definition && activeRevision && policySha256 ? digest(JSON.stringify([
    "report.candidate.v1", project, manifest.id, manifest.version, manifest.manifestSha256,
    definition, activeRevision, preflight.fingerprint, policySha256,
  ])) : null;
  const outcome = candidateSha256 && example && preflight?.verification && !blockers.length
    ? inspectPackOutcome(store.db, project, {manifest, installation}, preflight, candidateSha256) : null;
  if (outcome && !outcome.outcomeSha256) blockers.push("example_outcome");
  return {
    outcome,
    version: manifest.version, manifestSha256: manifest.manifestSha256,
    activeVersion: activeInstallation?.version ?? null, activeRevision,
    candidateSha256, policySha256, policy, definitionSha256: definition, scenarioSha256: preflight?.fingerprint ?? null,
    queueable: preflight?.queueable ?? false, scenarioVerified: preflight?.scenarioVerified ?? false,
    blockers,
  };
}

export type ReleasePreview = ReturnType<typeof inspectPackRelease>;
