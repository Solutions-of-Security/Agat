import { createHash, randomUUID } from "node:crypto";
import type { AuthContext } from "./auth.js";
import { validateBusinessReportInput } from "./business-contracts.js";
import { BusinessReportDecisionError } from "./business-report-decisions.js";
import type { AgatStore } from "./database.js";
import { getProcessPackReleases, isDocumentReportPack } from "./process-packs.js";
import { productUsageParticipantKey } from "./product-usage.js";
import type { ScenarioPreflightContext } from "./scenario-preflight.js";

// A receipt survives run retention so that retried submissions cannot silently
// start new work. No document bytes, private prompts or decision reasons here.
export const REPORT_PILOT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS report_pilot_runs (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    actor_sha256 TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_sha256 TEXT NOT NULL,
    task_id TEXT NOT NULL,
    process_id TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    instance_id TEXT NOT NULL,
    participant_key TEXT,
    parent_decision_id TEXT,
    intent TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(project_id, actor_sha256, request_id)
  );
  CREATE INDEX IF NOT EXISTS idx_report_pilot_project ON report_pilot_runs(project_id, process_id, created_at);
`;

interface PreviousReport {
  artifactId: string;
  expectedSha256: string;
  expectedRevision: number;
  decisionId: string;
}
interface ReportTask {
  requestId: string;
  manifestSha256: string;
  input: string;
  previous?: PreviousReport;
  startMode?: "queue" | "now";
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const invalid = () => new BusinessReportDecisionError("invalid_request", "Проверьте UUID запроса, manifest, параметры отчёта и ссылку на предыдущее решение");
function parseTask(raw: unknown): ReportTask {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const item = raw as ReportTask;
  if (Object.keys(item).some(key => !["requestId", "manifestSha256", "input", "previous", "startMode"].includes(key))
    || typeof item.requestId !== "string" || !uuid.test(item.requestId)
    || typeof item.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.manifestSha256)
    || (item.startMode !== undefined && item.startMode !== "queue" && item.startMode !== "now")
    || typeof item.input !== "string") throw invalid();
  const pack = getProcessPackReleases().find(release => release.manifestSha256 === item.manifestSha256);
  const contract = pack?.process.graph.nodes.find(node => node.type === "start")?.config.inputContract;
  if (!contract) throw invalid();
  validateBusinessReportInput(item.input, contract);
  const task: ReportTask = { requestId: item.requestId, manifestSha256: item.manifestSha256, input: item.input };
  // Keep the original request digest for explicit and implicit immediate starts.
  if (item.startMode === "queue") task.startMode = "queue";
  if (item.previous !== undefined) {
    const p = item.previous;
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).length !== 4
      || typeof p.artifactId !== "string" || !uuid.test(p.artifactId)
      || typeof p.decisionId !== "string" || !uuid.test(p.decisionId)
      || typeof p.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.expectedSha256)
      || !Number.isSafeInteger(p.expectedRevision) || p.expectedRevision < 1) throw invalid();
    task.previous = { artifactId: p.artifactId, expectedSha256: p.expectedSha256, expectedRevision: p.expectedRevision, decisionId: p.decisionId };
  }
  return task;
}

type ReportActor = AuthContext & { projectId: string };
const actorHash = (auth: ReportActor) => sha(JSON.stringify([auth.projectId, auth.local, auth.subject]));

/** The browser can recover after losing a response without storing document text. */
export function readReportReceipt(store: AgatStore, processId: string, auth: ReportActor, requestId: string, expectedHash?: string) {
  if (!uuid.test(requestId)) throw invalid();
  const row = store.db.prepare(`SELECT request_sha256, process_id, task_id, run_id, instance_id, intent
    FROM report_pilot_runs WHERE project_id = ? AND actor_sha256 = ? AND request_id = ?`)
    .get(auth.projectId, actorHash(auth), requestId);
  if (!row) return null;
  if (expectedHash !== undefined && row.request_sha256 !== expectedHash)
    throw new BusinessReportDecisionError("idempotency_conflict", "Этот UUID уже использован для другой задачи", 409);
  if (row.process_id !== processId) return null;
  return { taskId: String(row.task_id), runId: String(row.run_id), instanceId: String(row.instance_id),
    intent: String(row.intent), created: false };
}

/** A person supplies a fresh request. Never put a review comment or the old output into a prompt automatically. */
export function startReportTask(store: AgatStore, processId: string, auth: ReportActor,
  raw: unknown, context: ScenarioPreflightContext, participantSecret?: string) {
  const input = parseTask(raw), project = auth.projectId;
  const actor = actorHash(auth);
  const requestHash = sha(JSON.stringify([processId, input]));
  const priorReceipt = () => readReportReceipt(store, processId, auth, input.requestId, requestHash);
  const existing = priorReceipt();
  if (existing) return existing;
  if (input.previous) {
    // Offline or S3 reads must precede acquiring the project write lock.
    const source = store.getArtifactDownload(input.previous.artifactId, project);
    if (!source || source.artifact.sha256 !== input.previous.expectedSha256) {
      throw new BusinessReportDecisionError("source_changed", "Предыдущий отчёт недоступен или изменён", 409);
    }
  }
  return store.atomic(() => {
    if (store.db.dialect === "postgresql") store.db.prepare("SELECT id FROM projects WHERE id = ? FOR UPDATE").get(project);
    const duplicate = priorReceipt();
    if (duplicate) return duplicate;
    const active = store.getProcessPackInstallation("internal-report", project);
    if (!isDocumentReportPack(active) || active.processId !== processId || active.manifestSha256 !== input.manifestSha256) {
      throw new BusinessReportDecisionError("pack_changed", "Проверьте активную версию пакета отчётов по документам", 409);
    }
    const key = Buffer.from(participantSecret ?? "");
    let participant = key.length >= 32 && (!auth.local || auth.principalKind === "user")
      ? productUsageParticipantKey(project, auth.subject, key) : null;
    let taskId: string = randomUUID(), intent = "initial";
    if (input.previous) {
      const p = input.previous;
      const history = store.getBusinessReportDecisions(p.artifactId, project);
      const decision = history?.decisions[0];
      if (!history?.sourceReady || history.sourceSha256 !== p.expectedSha256 || history.revision !== p.expectedRevision
        || !decision || decision.id !== p.decisionId || decision.binding.processId !== processId
        || decision.binding.processVersion !== active.processVersion) {
        throw new BusinessReportDecisionError("decision_changed", "Обновите решение и версию предыдущего отчёта", 409);
      }
      intent = decision.decision === "accepted" ? "repeat" : "rework";
      if (intent === "rework") {
        // A correction is another attempt at the original task, even when
        // a different operator submits it. Only one attempt per revision.
        const previous = store.db.prepare("SELECT task_id, participant_key FROM report_pilot_runs WHERE project_id = ? AND run_id = ?")
          .get(project, decision.runId);
        taskId = String(previous?.task_id ?? decision.runId);
        participant = previous?.participant_key ? String(previous.participant_key) : null;
        if (store.db.prepare("SELECT run_id FROM report_pilot_runs WHERE project_id = ? AND parent_decision_id = ?").get(project, decision.id)) {
          throw new BusinessReportDecisionError("rework_submitted", "Исправление по этому решению уже запущено", 409);
        }
      }
    }
    const instance = store.startProcess(processId, { input: input.input, version: active.processVersion,
      knowledgeCollectionIds: active.knowledgeCollectionIds, startMode: input.startMode ?? "now", resultDestination: "history" }, project, context);
    if (!instance) throw new BusinessReportDecisionError("process_missing", "Процесс не найден", 404);
    const runId = String(instance.runId), instanceId = String(instance.id);
    store.db.prepare(`INSERT INTO report_pilot_runs(project_id, actor_sha256, request_id, request_sha256, task_id, process_id,
      manifest_sha256, run_id, instance_id, participant_key, parent_decision_id, intent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(project, actor, input.requestId, requestHash, taskId, processId,
      active.manifestSha256, runId, instanceId, participant, input.previous?.decisionId ?? null, intent, new Date().toISOString());
    return { taskId, runId, instanceId, intent, created: true };
  });
}

interface Attempt {
  task_id: string; participant_key: string | null; created_at: string; completed_at: string | null;
  status: string | null; decided_at: string | null; decision: string | null; had_rework: number; intent: string;
}

export function reportMetrics(rows: Attempt[], asOf = Date.now()) {
  const tasks = new Map<string, Attempt>(), participants = new Map<string, number[]>(), rework = new Set<string>();
  const durations: number[] = [];
  let missing = 0, failed = 0, cancelled = 0, newTasks = 0;
  for (const row of rows) {
    if (!row.status) missing++;
    if (row.status === "failed") failed++;
    if (row.status === "cancelled") cancelled++;
    if (row.had_rework || row.intent === "rework") rework.add(row.task_id);
    if (row.completed_at && row.status === "completed") {
      const duration = Date.parse(row.completed_at) - Date.parse(row.created_at);
      if (duration >= 0) durations.push(duration);
    }
    if (!tasks.has(row.task_id) && row.intent !== "rework") {
      newTasks++;
      if (row.participant_key && !participants.has(row.participant_key)) participants.set(row.participant_key, []);
    }
    tasks.set(row.task_id, row);
  }
  const final = [...tasks.values()];
  const reviewed = final.filter(r => r.status === "completed" && !!r.decision);
  const accepted = reviewed.filter(r => r.decision === "accepted").length;
  const week = 7 * 86400_000;
  // Start the observation window at the first acceptance. Count each task
  // once, using its latest decision, and exclude same-day repeat approvals.
  for (const row of reviewed) {
    if (row.decision === "accepted" && row.participant_key && row.decided_at) {
      participants.get(row.participant_key)?.push(Date.parse(row.decided_at));
    }
  }
  const firstAccepted = [...participants.values()].filter(times => times.length > 0).map(times => times.sort((a, b) => a - b));
  const eligible = firstAccepted.filter(times => asOf - times[0]! >= week);
  const returned = eligible.filter(times => times.some(t => t - times[0]! <= week
    && Math.floor(t / 86400000) > Math.floor(times[0]! / 86400000))).length;
  durations.sort((a, b) => a - b);
  return { asOf: new Date(asOf).toISOString(), scope: "report_tasks_only", attempts: rows.length, tasks: tasks.size, newTasks,
    failedAttempts: failed, cancelledAttempts: cancelled, missingAttempts: missing, tasksWithRework: rework.size,
    awaitingApproval: final.filter(r => r.status === "waiting_approval").length,
    inProgress: final.filter(r => ["queued", "running", "waiting_external"].includes(r.status ?? "")).length,
    awaitingReview: final.filter(r => r.status === "completed" && !r.decision).length,
    reviewed: reviewed.length, accepted, acceptanceRate: reviewed.length ? accepted / reviewed.length : null,
    knownParticipants: participants.size, participantsWithAcceptance: firstAccepted.length, timeZone: "UTC",
    firstAcceptanceRate: participants.size ? firstAccepted.length / participants.size : null, eligible7d: eligible.length, returned7d: returned,
    returnRate7d: eligible.length ? returned / eligible.length : null,
    completedWithDuration: durations.length, p95CompletedMs: durations[Math.ceil(durations.length * .95) - 1] ?? null,
    cost: null, humanMinutes: null };
}

export function readReportMetrics(store: AgatStore, project: string, processId: string) {
  const rows = store.db.prepare(`SELECT p.task_id, p.intent, p.participant_key, p.created_at, r.completed_at, r.status,
    (SELECT d.decision FROM business_report_decisions d WHERE d.project_id=p.project_id AND d.run_id=p.run_id
      ORDER BY d.revision DESC LIMIT 1) AS decision,
    (SELECT d.created_at FROM business_report_decisions d WHERE d.project_id=p.project_id AND d.run_id=p.run_id
      ORDER BY d.revision DESC LIMIT 1) AS decided_at,
    CASE WHEN EXISTS (SELECT 1 FROM business_report_decisions d WHERE d.project_id=p.project_id AND d.run_id=p.run_id
      AND d.decision='rework_requested') THEN 1 ELSE 0 END AS had_rework
    FROM report_pilot_runs p LEFT JOIN runs r ON r.id=p.run_id AND r.project_id=p.project_id
    WHERE p.project_id=? AND p.process_id=? ORDER BY p.created_at, p.run_id LIMIT 10001`).all(project, processId);
  if (rows.length > 10000) throw new BusinessReportDecisionError("metrics_limit", "Превышен лимит выборки пилота", 409);
  return reportMetrics(rows as unknown as Attempt[]);
}
