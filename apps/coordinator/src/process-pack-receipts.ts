import { createHash } from "node:crypto";

type State = Record<string, unknown>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Bind the terminal worker response to the exact attempt. Historic
// experiments remain readable, but cannot certify a new release.
export function reportEvaluationStamp(stage: State, outputSha256: string, metrics: string, model: unknown): string {
  return digest(["report.completion.v1", stage.project_id, stage.run_id, stage.id, stage.lease_id,
    stage.node_id, stage.attempt, stage.agent_id, stage.agent_snapshot_json, stage.routing_json,
    stage.stage_input, outputSha256, metrics, model]);
}
