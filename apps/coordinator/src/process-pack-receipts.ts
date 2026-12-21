import { createHash } from "node:crypto";
import { parseStrictJsonText } from "./strict-json.js";

type State = Record<string, unknown>;
const record = (v: unknown): v is State => !!v && typeof v === "object" && !Array.isArray(v);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Bind the terminal worker response to the exact attempt. Historic
// experiments remain readable, but cannot certify a new release.
export function reportEvaluationStamp(stage: State, outputSha256: string, metrics: string, model: unknown): string {
  return digest(["report.completion.v1", stage.project_id, stage.run_id, stage.id, stage.lease_id,
    stage.node_id, stage.attempt, stage.agent_id, stage.agent_snapshot_json, stage.routing_json,
    stage.stage_input, outputSha256, metrics, model]);
}

// Only worker runs require a positive call count. Server model receipts
// have their own settlement checks and may omit the model label.
export function workerCompletion(stage: State, outputSha256: string, model: string, receipt: unknown) {
  if (typeof stage.metrics_json !== "string" || typeof receipt !== "string") return null;
  const metrics = parseStrictJsonText(stage.metrics_json);
  const event = parseStrictJsonText(receipt);
  if (!record(metrics) || !record(event) || metrics.model !== model
    || typeof metrics.modelCalls !== "number" || !Number.isSafeInteger(metrics.modelCalls) || metrics.modelCalls < 1
    || event.reportEvaluationSha256 !== reportEvaluationStamp(stage, outputSha256, stage.metrics_json, model)) return null;
  return {metrics, eventMetrics: event.metrics};
}
