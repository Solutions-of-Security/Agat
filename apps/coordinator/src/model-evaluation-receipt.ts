import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { EXECUTOR, isBinding } from "./model-connections.js";
import { isLocal } from "./model-providers.js";
import { reportEvaluationStamp } from "./process-pack-receipts.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { SyncDatabase } from "./sync-database.js";

type Fields = Record<string, unknown>;
const record = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);

function object(value: unknown): Fields | null {
  if (typeof value !== "string") return null;
  const parsed = parseStrictJsonText(value);
  return record(parsed) ? parsed : null;
}

function settledLocalModel(config: Fields, details: Fields): string | null {
  if (typeof config.endpoint !== "string" || !isLocal(config.endpoint)
    || (config.provider !== "ollama" && config.provider !== "openai-compatible")) return null;
  const {model, actualModel, reservation, execution} = details;
  if (details.provider !== config.provider || typeof model !== "string" || !model
    || (actualModel !== undefined && actualModel !== model) || details.serverTools !== undefined
    || details.providerFailure !== undefined || details.contextLimit !== undefined) return null;
  if (!record(reservation) || reservation.kind !== "local" || reservation.reservedMicros !== 0) return null;
  if (execution !== undefined && (!record(execution) || execution.version !== 1
    || execution.local !== true || execution.route !== null)) return null;
  return model;
}

// Verify the receipt for the exact attempt. Reading an old grade must not
// resolve the connection to its current revision or require access to a key.
export function evaluationReceipt(db: SyncDatabase, project: string, run: string, executor: string,
  source: "evaluation" | "model_judge") {
  const row = db.prepare(`SELECT r.project_id,s.id,s.run_id,s.lease_id,s.agent_snapshot_json,
    s.node_id,s.attempt,s.agent_id,s.stage_input,s.routing_json,s.output,s.metrics_json,
    e.data_json AS completion,e.node_id AS executor,count(*) OVER () AS completions,
    m.connection_id,m.revision,m.details_json,c.config_json,c.enabled,c.revision AS live_revision
    FROM runs r JOIN stages s ON s.run_id=r.id AND s.position=0
    JOIN model_calls m ON m.stage_id=s.id AND m.id=s.lease_id AND m.run_id=r.id AND m.project_id=r.project_id
    JOIN model_connections c ON c.id=m.connection_id AND c.project_id=r.project_id
    JOIN events e ON e.project_id=r.project_id AND e.run_id=r.id AND e.stage_id=s.id AND e.type='stage.completed'
    WHERE r.id=? AND r.project_id=? AND s.node_id=? AND s.stage_kind='agent'
      AND r.status='completed' AND s.status='completed' AND m.status='settled' AND m.charged_micros=0
      AND NOT EXISTS (SELECT 1 FROM stages other WHERE other.run_id=r.id AND other.id<>s.id) LIMIT 1`)
    .get(run, project, executor);
  if (!row || Number(row.completions) !== 1 || row.executor !== executor || typeof row.output !== "string"
    || typeof row.metrics_json !== "string" || row.stage_input !== null) return null;
  try {
    const revision = Number(row.revision);
    const reference = "connection:" + row.connection_id;
    const pin = reference + ":" + revision;
    const agent = object(row.agent_snapshot_json);
    if (!Number.isSafeInteger(revision) || revision < 1 || !(Number(row.live_revision) >= revision)
      || agent?.source !== source || agent.model !== pin || agent.runtime !== "single") return null;

    const config = object(row.config_json);
    const details = object(row.details_json);
    if (!config || !details) return null;
    const model = settledLocalModel(config, details);
    if (model === null) return null;

    const metrics = object(row.metrics_json);
    const completion = object(row.completion);
    if (!metrics || (metrics.model !== undefined && metrics.model !== model)
      || (metrics.provider !== undefined && metrics.provider !== config.provider)
      || completion?.kind !== "output" || !isDeepStrictEqual(metrics, completion.metrics)) return null;
    const outputSha256 = createHash("sha256").update(row.output).digest("hex");
    if (completion.reportEvaluationSha256 !== reportEvaluationStamp(row, outputSha256, row.metrics_json, metrics.model)) return null;
    return {
      stage: row.id, lease: row.lease_id, reference, pin, model, outputSha256,
      matchesConfig: model === config.model,
      current: Number(row.live_revision) === revision && Number(row.enabled) === 1 && !config.archive,
    };
  } catch {
    return null;
  }
}

type JudgeReview = {
  model: string | null;
  rawOutputSha256: string | null;
  overallScore: number;
};

function matchesJudgeEvent(db: SyncDatabase, experiment: Fields, item: Fields, review: JudgeReview,
  receipt: NonNullable<ReturnType<typeof evaluationReceipt>>): boolean {
  if (receipt.pin !== review.model || receipt.outputSha256 !== review.rawOutputSha256) return false;
  const event = db.prepare(`SELECT data_json, count(*) OVER () AS total FROM events
    WHERE project_id=? AND run_id=? AND type='eval.judge.review.created' AND stage_id IS NULL LIMIT 1`)
    .get(String(experiment.project_id), String(item.judge_run_id));
  if (Number(event?.total) !== 1) return false;
  try {
    const score = object(event?.data_json);
    return score?.rawOutputSha256 === receipt.outputSha256 && score.overallScore === review.overallScore
      && score.itemId === item.id && score.experimentId === experiment.id;
  } catch { return false; }
}

// Keep receipt validity separate from how the caller treats a rotated
// connection, an unfinished judge or a subsequent human review.
export function checkEvaluationReceipts(db: SyncDatabase, experiment: Fields, item: Fields, review: JudgeReview | undefined) {
  const project = String(experiment.project_id);
  const serverCandidate = item.candidate_status === "completed"
    && (item.candidate_node === EXECUTOR || isBinding(experiment.model));
  const candidate = serverCandidate
    ? evaluationReceipt(db, project, String(item.run_id), EXECUTOR, "evaluation") : null;
  const invalidCandidate = serverCandidate
    && (!candidate || candidate.reference !== experiment.model || !candidate.matchesConfig);

  const serverJudge = item.judge_status === "completed" && (item.judge_node === EXECUTOR || isBinding(review?.model));
  const judge = serverJudge
    ? evaluationReceipt(db, project, String(item.judge_run_id), EXECUTOR, "model_judge") : null;
  const invalidJudge = serverJudge && (!judge || (review !== undefined
    && (item.judge_error != null || !matchesJudgeEvent(db, experiment, item, review, judge))));
  return {invalidCandidate, staleCandidate: candidate?.current === false, invalidJudge, judge};
}

// Call after locking the experiment items, before assessing the stored grades.
// Acquire connections first, then the receipts in a deterministic order.
export function lockEvaluationModels(db:SyncDatabase,project:string,experiment:string,candidate:unknown) {
  if (db.dialect !== "postgresql") return;
  const id = typeof candidate==="string" && candidate.startsWith("connection:") ? candidate.split(":")[1] : "";
  db.prepare(`SELECT c.id FROM model_connections c WHERE c.project_id=? AND
    (c.id=? OR EXISTS (SELECT 1 FROM eval_experiment_items i JOIN eval_reviews r ON r.item_id=i.id
      WHERE i.experiment_id=? AND r.kind='model_judge' AND r.model LIKE 'connection:%'
        AND split_part(r.model,':',2)=c.id)) ORDER BY c.id FOR SHARE OF c`)
    .all(project,id ?? "",experiment);
  db.prepare(`SELECT m.id FROM model_calls m WHERE m.project_id=? AND m.run_id IN (
    SELECT run_id FROM eval_experiment_items WHERE experiment_id=?
    UNION ALL SELECT judge_run_id FROM eval_experiment_items WHERE experiment_id=? AND judge_run_id IS NOT NULL
  ) ORDER BY m.id FOR SHARE OF m`).all(project,experiment,experiment);
}
