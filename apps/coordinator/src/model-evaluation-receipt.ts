import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isLocal } from "./model-providers.js";
import { reportEvaluationStamp } from "./process-pack-receipts.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { SyncDatabase } from "./sync-database.js";

type Fields = Record<string,unknown>;
function object(value: unknown): Fields | null {
  if (typeof value !== "string") return null;
  const parsed = parseStrictJsonText(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Fields : null;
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
    .get(run,project,executor);
  if (!row || Number(row.completions)!==1 || row.executor!==executor || typeof row.output!=="string" ||
      typeof row.metrics_json!=="string" || row.stage_input!==null) return null;
  try {
    const revision=Number(row.revision);
    const reference="connection:"+row.connection_id;
    const pin=reference+":"+revision;
    const agent=object(row.agent_snapshot_json), config=object(row.config_json), details=object(row.details_json);
    if (!Number.isSafeInteger(revision) || revision<1 || !(Number(row.live_revision)>=revision)
        || agent?.source!==source || agent.model!==pin || agent.runtime!=="single"
        || typeof config?.endpoint!=="string" || !isLocal(config.endpoint)
        || (config.provider!=="ollama" && config.provider!=="openai-compatible")
        || details?.serverTools!==undefined || details?.providerFailure!==undefined || details?.contextLimit!==undefined
        || typeof details?.model!=="string" || !details.model
        || details.provider!==config.provider || (details.actualModel!==undefined && details.actualModel!==details.model)) return null;
    const reservation=details.reservation as Fields | undefined;
    if (reservation?.kind!=="local" || reservation.reservedMicros!==0) return null;
    const execution=details.execution as Fields | undefined;
    if (execution!==undefined && (execution?.version!==1 || execution.local!==true || execution.route!==null)) return null;
    const metrics=object(row.metrics_json), completion=object(row.completion);
    const outputSha256=createHash("sha256").update(row.output).digest("hex");
    if (!metrics || (metrics.model!==undefined && metrics.model!==details.model) ||
        (metrics.provider!==undefined && metrics.provider!==config.provider) ||
        completion?.kind!=="output" || !isDeepStrictEqual(metrics,completion.metrics) ||
        completion.reportEvaluationSha256!==reportEvaluationStamp(row,outputSha256,row.metrics_json,metrics.model)) return null;
    return {stage:row.id,lease:row.lease_id,reference,pin,model:details.model,outputSha256,
      matchesConfig:details.model===config.model,
      current:Number(row.live_revision)===revision && Number(row.enabled)===1 && !config.archive};
  } catch {
    return null;
  }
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
