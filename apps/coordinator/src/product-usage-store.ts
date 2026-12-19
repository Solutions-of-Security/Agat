import { createHash, createHmac, randomUUID } from "node:crypto";
import type { AuthContext } from "./auth.js";
import { BusinessReportDecisionError } from "./business-report-decisions.js";
import type { AgatStore } from "./database.js";
import { getProcessPackReleases, isDocumentReportPack, type ProcessPackInstallation, type ProcessPackPreview } from "./process-packs.js";
import { PRODUCT_USAGE_LIMITS, PRODUCT_USAGE_SCHEMA, ProductUsageContractError, normalizeProductUsageEvent,
  productUsageFactKey, productUsageId, productUsageParticipantKey, type ProductUsageEvent } from "./product-usage.js";
import { usageSavepoint } from "./product-usage-savepoint.js";
import { reportProjectChanges } from "./report-project-changes.js";
import { reportFactCounts, type ObservedDecision } from "./report-fact-metrics.js";
import { reportOperations, type Submission } from "./report-operations.js";
import { productUsageMetrics, usageWindow } from "./product-usage-metrics.js";
import type { ScenarioPreflight } from "./scenario-preflight.js";

export const PRODUCT_USAGE_LEDGER = `
  CREATE TABLE IF NOT EXISTS product_usage_events (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sample TEXT NOT NULL,
    cohort_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    fact_sha256 TEXT NOT NULL,
    request_key TEXT,
    run_id TEXT,
    event_json TEXT NOT NULL,
    PRIMARY KEY(project_id, event_id),
    UNIQUE(project_id, fact_sha256),
    UNIQUE(project_id, request_key)
  );
  CREATE INDEX IF NOT EXISTS idx_usage_run ON product_usage_events(project_id, run_id, name);
  CREATE INDEX IF NOT EXISTS idx_usage_window ON product_usage_events(project_id, sample, cohort_id, recorded_at);
  CREATE INDEX IF NOT EXISTS idx_usage_task ON product_usage_events(project_id, task_id);
`;

type Actor = AuthContext & { projectId: string };
type Binding = Pick<ProductUsageEvent, "projectId" | "taskId" | "participantKey" | "sample" | "cohortId" | "definition" | "execution">;
type Details<T extends ProductUsageEvent = ProductUsageEvent> = T extends unknown ? Pick<T, "name" | "source" | "data"> : never;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const invalid = () => new BusinessReportDecisionError("invalid_usage", "Проверьте параметры наблюдения за отчётом");
const conflict = () => new BusinessReportDecisionError("usage_conflict", "Начало задачи уже связано с другим действием", 409);
const now = () => new Date().toISOString();
const unknown = { kind: "unknown", requestedModelSetSha256: null } as const;

function config() {
  const key = Buffer.from(process.env.AGAT_REPORT_PILOT_KEY ?? "");
  const sample = process.env.AGAT_REPORT_USAGE_SAMPLE;
  if (key.length < 32 || (sample !== "test" && sample !== "demo" && sample !== "unclassified" && sample !== "real")) return null;
  return { key, sample } as const;
}

function roster(): string[] {
  try {
    const list = JSON.parse(process.env.AGAT_REPORT_USAGE_PARTICIPANTS ?? "[]");
    return Array.isArray(list) && list.every(s => typeof s === "string" && /^(local|oidc):\S[^\r\n]*$/.test(s)
      && s === s.trim() && Buffer.byteLength(s.startsWith("local:") ? s.slice(6) : s) <= 4096) ? list : [];
  } catch { return []; }
}

function enrolled(auth: Actor) {
  // OIDC subject alone does not distinguish a client credential from a human.
  if (auth.principalKind === "service" || (auth.local && auth.principalKind !== "user")) return false;
  return roster().includes((auth.local ? "local:" : "oidc:") + auth.subject);
}

export function reportParticipant(auth: Actor, key: Buffer) {
  const subject = auth.local ? auth.subject : "oidc:" + auth.subject;
  return key.length >= 32 && subject.trim() && Buffer.byteLength(subject) <= 4096
    && (auth.local ? auth.principalKind === "user" : enrolled(auth))
    ? productUsageParticipantKey(auth.projectId, subject, key) : null;
}

function current(binding: Binding) {
  const settings = config();
  if (!settings || settings.sample !== binding.sample) return false;
  if (settings.sample !== "real") return binding.cohortId === null;
  return binding.projectId === process.env.AGAT_REPORT_USAGE_PROJECT && binding.cohortId === process.env.AGAT_REPORT_USAGE_COHORT_ID
    && roster().some(id => productUsageParticipantKey(binding.projectId,
      id.startsWith("local:") ? id.slice(6) : id, settings.key) === binding.participantKey);
}

function scope(auth: Actor, requestId: string) {
  const settings = config();
  if (!settings) return null;
  const { key, sample } = settings;
  const projectId = auth.projectId;
  const cohortId = sample === "real" ? process.env.AGAT_REPORT_USAGE_COHORT_ID ?? null : null;
  if (sample === "real" && (projectId !== process.env.AGAT_REPORT_USAGE_PROJECT || !cohortId
    || !productUsageId(cohortId) || !enrolled(auth))) return null;
  const requestKey = createHmac("sha256", key).update(JSON.stringify([
    PRODUCT_USAGE_SCHEMA, "request", projectId, auth.local, auth.subject, requestId,
  ])).digest("hex");
  return { projectId, participantKey: reportParticipant(auth, key), sample, cohortId, requestKey };
}

// Keep training out of the real cohort project, even for a non-participant
// or a server with an incomplete roster. No sample label is taken from the UI.
export function reportExampleAllowed(projectId: string) {
  return !(process.env.AGAT_REPORT_USAGE_SAMPLE === "real" && process.env.AGAT_REPORT_USAGE_PROJECT === projectId);
}

export function reportUsageEnabled(auth: Actor) {
  return scope(auth, "") !== null;
}

// A reviewer need not be a member of the cohort. The stored submission
// determines the participant, subject to a fresh check of current enrollment.
export function reportOpeningEnabled(project: string) {
  const settings = config();
  return !!settings && (settings.sample !== "real" || (project === process.env.AGAT_REPORT_USAGE_PROJECT
    && productUsageId(process.env.AGAT_REPORT_USAGE_COHORT_ID) && roster().length > 0));
}

function append(store: AgatStore, binding: Binding, detail: Details, occurredAt = now(), requestKey: string | null = null) {
  const { projectId, taskId, participantKey, sample, cohortId, definition, execution } = binding;
  const event = normalizeProductUsageEvent({ schemaVersion: PRODUCT_USAGE_SCHEMA, scenario: "internal_report",
    eventId: randomUUID(), projectId, taskId, participantKey, sample, cohortId, definition, execution,
    occurredAt, recordedAt: now(), ...detail });
  store.db.prepare(`INSERT INTO product_usage_events
    (project_id, event_id, task_id, name, sample, cohort_id, recorded_at, fact_sha256, request_key, run_id, event_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (project_id, fact_sha256) DO NOTHING`)
    .run(projectId, event.eventId, taskId, event.name, sample, cohortId ?? "", event.recordedAt, sha(productUsageFactKey(event)),
      requestKey, "runId" in detail.data ? detail.data.runId : null, JSON.stringify(event));
}

function unpack(row: { event_json?: unknown } | undefined) {
  return row ? normalizeProductUsageEvent(JSON.parse(String(row.event_json))) : null;
}

function start(store: AgatStore, identity: { projectId: string; requestKey: string }) {
  return unpack(store.db.prepare(`SELECT event_json FROM product_usage_events
    WHERE project_id = ? AND request_key = ? AND name = 'scenario_started'`).get(identity.projectId, identity.requestKey));
}

function submitted(store: AgatStore, projectId: string, runId: string) {
  const event = unpack(store.db.prepare(`SELECT event_json FROM product_usage_events
    WHERE project_id = ? AND run_id = ? AND name = 'run_submitted'`).get(projectId, runId));
  return event && current(event) ? event : null;
}

function pinned(store: AgatStore, project: string, installation: Pick<ProcessPackInstallation, "version" | "processId" | "processVersion">) {
  const { processId, processVersion, version: packVersion } = installation;
  const row = store.db.prepare(`SELECT v.graph_json FROM process_versions v JOIN processes p ON p.id = v.process_id
    WHERE p.project_id = ? AND v.process_id = ? AND v.version = ?`).get(project, processId, processVersion);
  if (!row) throw invalid();
  return { packId: "internal-report" as const, packVersion, processId, processVersion, graphSha256: sha(String(row.graph_json)) };
}

function fields(raw: unknown, keys: string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== keys.length
    || !keys.every(k => Object.hasOwn(raw, k) && typeof (raw as Record<string, unknown>)[k] === "string")) throw invalid();
  return raw as Record<string, string>;
}

export function observeReportStart(store: AgatStore, auth: Actor, raw: unknown) {
  const body = fields(raw, ["requestId", "manifestSha256", "entryPoint"]);
  const requestId = body.requestId!, entryPoint = body.entryPoint;
  const pack = getProcessPackReleases().find(item => item.manifestSha256 === body.manifestSha256 && item.version >= 2);
  if (!pack || !uuid.test(requestId) || (entryPoint !== "pack" && entryPoint !== "process")) throw invalid();
  const identity = scope(auth, requestId);
  if (!identity) return { recorded: false };
  const project = auth.projectId;
  return store.atomic(() => {
    if (store.db.dialect === "postgresql") store.db.prepare("SELECT id FROM projects WHERE id = ? FOR UPDATE").get(project);
    const prior = start(store, identity);
    if (prior) {
      if (!current(prior) || prior.name !== "scenario_started" || prior.definition.packVersion !== pack.version
        || prior.data.entryPoint !== entryPoint) throw conflict();
      return { recorded: true };
    }
    // Late telemetry must never invent an earlier start or a second task.
    const actor = sha(JSON.stringify([project, auth.local, auth.subject]));
    if (store.db.prepare("SELECT 1 FROM report_pilot_runs WHERE project_id = ? AND actor_sha256 = ? AND request_id = ?")
      .get(project, actor, requestId)) throw conflict();
    const active = store.getProcessPackInstallation("internal-report", project);
    if (entryPoint === "process" && active?.manifestSha256 !== pack.manifestSha256) throw conflict();
    const definition = active?.manifestSha256 === pack.manifestSha256 ? pinned(store, project, active)
      : { packId: "internal-report" as const, packVersion: pack.version, processId: null, processVersion: null, graphSha256: null };
    append(store, { ...identity, taskId: randomUUID(), definition, execution: unknown },
      { name: "scenario_started", source: "client", data: { entryPoint } }, now(), identity.requestKey);
    return { recorded: true };
  });
}

// Only wrap optional metadata writes. Rollback of a business operation still
// rolls back its events. A collector error never commits a partial operation.
function optional<T>(store: AgatStore, work: () => T): T | null {
  if (!config()) return null;
  return store.atomic(() => usageSavepoint(store.db, work));
}

export function reportUsageStart(store: AgatStore, auth: Actor, requestId: string, version: number) {
  return optional(store, () => {
    const identity = scope(auth, requestId);
    const prior = identity && start(store, identity);
    return prior?.definition.packVersion === version && current(prior) ? prior : null;
  });
}

function blocked(store: AgatStore, binding: Binding, preflight: ScenarioPreflight) {
  const categories = [...new Set(preflight.blockers.map(b => b.category))];
  if (!categories.length) return;
  const definition = preflight.processId && preflight.version && binding.definition.packVersion
    ? pinned(store, binding.projectId, { processId: preflight.processId, processVersion: preflight.version, version: binding.definition.packVersion })
    : binding.definition;
  append(store, { ...binding, definition }, { name: "readiness_blocked", source: "server", data: { categories } }, preflight.checkedAt);
}

export function reportPackUsage(store: AgatStore, auth: Actor, requestId: unknown, result: ProcessPackPreview, created: boolean) {
  if (typeof requestId !== "string" || !uuid.test(requestId)) return;
  const prior = reportUsageStart(store, auth, requestId, result.manifest.version);
  if (!prior) return;
  optional(store, () => {
    const pack = result.installation;
    if (created && isDocumentReportPack(pack)) append(store, { ...prior, definition: pinned(store, auth.projectId, pack) },
      { name: "template_installed", source: "server", data: { manifestSha256: pack.manifestSha256 } }, pack.installedAt);
    blocked(store, prior, result.preflight);
  });
}

export function reportBlocked(store: AgatStore, auth: Actor, requestId: string, version: number, preflight: ScenarioPreflight) {
  // This runs outside the transaction after an unsuccessful start or a
  // read-only preflight. Even failure to acquire a writer must preserve the response.
  try {
    if (!preflight.blockers.length) return;
    const prior = reportUsageStart(store, auth, requestId, version);
    if (prior) optional(store, () => blocked(store, prior, preflight));
  } catch { /* Reporting is optional. Preserve the original preflight. */ }
}

function submission(store: AgatStore, binding: Binding, runId: string, replayOfRunId: string | null) {
  const row = store.db.prepare(`SELECT r.created_at, i.process_id, i.process_version, i.graph_json
    FROM runs r JOIN process_instances i ON i.run_id = r.id WHERE r.project_id = ? AND r.id = ?`).get(binding.projectId, runId);
  if (!row) return;
  const definition = { ...binding.definition, processId: String(row.process_id), processVersion: Number(row.process_version),
    graphSha256: sha(String(row.graph_json)) };
  // Agent settings are resolved separately for each stage. Never attribute the
  // entire execution to the pack's original model or to one provider.
  append(store, { ...binding, definition, execution: unknown },
    { name: "run_submitted", source: "server", data: { runId, replayOfRunId } }, String(row.created_at));
  completion(store, binding.projectId, runId);
}

export function reportSubmitted(store: AgatStore, auth: Actor, requestId: string, pack: ProcessPackInstallation,
  taskId: string, runId: string, prior: ProductUsageEvent | null, parent: string | null) {
  optional(store, () => {
    // A missing original must not enroll the operator who submitted a fix.
    const identity = parent ? submitted(store, auth.projectId, parent) : prior ?? scope(auth, requestId);
    if (!identity) return;
    if ("requestKey" in identity && start(store, identity)) return;
    if ("taskId" in identity && identity.taskId !== taskId) return;
    submission(store, { ...identity, taskId, definition: pinned(store, auth.projectId, pack), execution: unknown }, runId, parent);
  });
}

export function reportReplayed(store: AgatStore, project: string, original: string, runId: string) {
  optional(store, () => {
    const parent = submitted(store, project, original);
    if (parent) submission(store, parent, runId, original);
  });
}

function completion(store: AgatStore, project: string, runId: string) {
  const row = store.db.prepare("SELECT status, completed_at FROM runs WHERE project_id = ? AND id = ?").get(project, runId);
  const status = row?.status;
  if (!row?.completed_at || (status !== "completed" && status !== "failed" && status !== "cancelled")) return;
  const binding = submitted(store, project, runId);
  if (binding) append(store, binding, { name: "run_completed", source: "server", data: { runId, status } }, String(row.completed_at));
}
export function reportCompleted(store: AgatStore, project: string, runId: string) {
  optional(store, () => completion(store, project, runId));
}

export function reportDecided(store: AgatStore, project: string, data: Extract<ProductUsageEvent, {name: "outcome_recorded"}>["data"], time: string) {
  optional(store, () => {
    const binding = submitted(store, project, data.runId);
    if (binding) append(store, binding, { name: "outcome_recorded", source: "server", data }, time);
  });
}

export function observeReportOpen(store: AgatStore, project: string, raw: unknown) {
  const { artifactId } = fields(raw, ["artifactId"]);
  if (!artifactId || !uuid.test(artifactId)) throw invalid();
  if (!reportOpeningEnabled(project)) return { recorded: false };
  return store.atomic(() => {
    const row = store.db.prepare(`SELECT r.id FROM artifacts a JOIN runs r ON r.id = a.run_id
      WHERE a.project_id = ? AND r.project_id = ? AND a.id = ? AND r.status = 'completed'`).get(project, project, artifactId);
    if (!row || !store.getBusinessReportDecisions(artifactId, project)?.sourceReady) {
      throw new BusinessReportDecisionError("report_missing", "Отчёт недоступен", 404);
    }
    const runId = String(row.id);
    const binding = submitted(store, project, runId);
    if (!binding) return { recorded: false };
    append(store, binding, { name: "result_opened", source: "client", data: { artifactId, runId } });
    return { recorded: true };
  });
}

export function readUsageMetrics(store: AgatStore, projectId: string, params: URLSearchParams) {
  const keys = ["from", "to", "asOf", "sample", "cohortId", "timeZone"];
  if ([...params].length !== keys.length || keys.some(k => !params.has(k))) throw invalid();
  let window;
  const serverTime = now();
  try {
    const fields = Object.fromEntries(params);
    if (fields.asOf === "now") fields.asOf = serverTime;
    if (fields.to === "now") fields.to = serverTime;
    window = usageWindow({ ...fields, projectId, cohortId: params.get("cohortId") || null });
  }
  catch { throw invalid(); }
  if (window.asOf > serverTime) throw invalid();
  try {
    return store.packDecisionRead(() => {
      const rows = store.db.prepare(`SELECT e.event_json FROM product_usage_events e
        WHERE e.project_id = ? AND e.sample = ? AND e.cohort_id = ? AND e.recorded_at <= ?
          AND e.task_id IN (SELECT task_id FROM product_usage_events WHERE project_id = ?
            AND sample = ? AND cohort_id = ? AND recorded_at >= ? AND recorded_at <= ?)
        ORDER BY e.recorded_at, e.event_id LIMIT ?`).all(projectId, window.sample, window.cohortId ?? "", window.asOf,
          projectId, window.sample, window.cohortId ?? "", window.from, window.asOf, PRODUCT_USAGE_LIMITS.events + 1);
      const submissions: Submission[] = [];
      const decisions: ObservedDecision[] = [];
      const metrics = productUsageMetrics(rows.map(row => JSON.parse(String(row.event_json))), window,
        (submission, confirmedAt) => submissions.push({ ...submission, confirmedAt }),
        decision => decisions.push(decision));
      const facts = reportFactCounts(store.db, projectId, metrics.packOutcomes.versions, decisions);
      const counts = reportOperations(store.db, projectId, window.asOf, submissions);
      for (const row of metrics.packOutcomes.versions) {
        row.factChecks = facts.get(row.version);
        const result = counts.get(row.version);
        if (result) row.operations = result;
      }
      return { source: "coordinator" as const, ...metrics, projectChanges: reportProjectChanges(store, window) };
    });
  } catch (error) {
    if (error instanceof ProductUsageContractError && error.code === "limit_exceeded") {
      throw new BusinessReportDecisionError("usage_limit", "Уменьшите период наблюдения", 413);
    }
    throw new BusinessReportDecisionError("usage_unavailable", "Не удалось проверить события наблюдения", 503);
  }
}
