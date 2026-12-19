import { readDecisionBinding } from "./business-report-decisions.js";
import type { ReportFactCounts, ReportVersionOutcomes } from "./product-usage-contract.js";
import { usageSavepoint } from "./product-usage-savepoint.js";
import { productUsageId, type ProductUsageEvent } from "./product-usage.js";
import type { SyncDatabase } from "./sync-database.js";

export type ObservedDecision = Extract<ProductUsageEvent, { name: "outcome_recorded" }>;
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const fields = ["artifactId", "sourceSha256", "runId", "stageId", "processInstanceId", "processId",
  "processVersion", "graphSha256", "inputSha256", "schemaSha256"];

function classify(event: ObservedDecision, row: Record<string, unknown>): keyof ReportFactCounts {
  const { data, definition } = event;
  if (row.id !== data.decisionId || row.run_id !== data.runId || row.artifact_id !== data.artifactId
    || row.decision !== data.decision || row.revision !== data.revision || row.created_at !== event.occurredAt
    || !digest(row.artifact_sha256) || !definition.processId || !definition.processVersion || !definition.graphSha256
    || typeof row.binding_json !== "string") return "unknown";
  try {
    const {binding, factCheck} = readDecisionBinding(row.binding_json);
    if (Object.keys(binding).length !== fields.length || !fields.every(key => Object.hasOwn(binding, key))
      || binding.runId !== data.runId || binding.artifactId !== data.artifactId || binding.sourceSha256 !== row.artifact_sha256
      || binding.processId !== definition.processId || binding.processVersion !== definition.processVersion
      || binding.graphSha256 !== definition.graphSha256 || !digest(binding.inputSha256) || !digest(binding.schemaSha256)
      || !productUsageId(binding.stageId) || !productUsageId(binding.processInstanceId)
      || binding.stageId !== row.stage_id || binding.processInstanceId !== row.instance_id) return "unknown";
    if (factCheck === "error_found") return "errorFound";
    if (factCheck === "no_error_found") return "noErrorFound";
    return factCheck === "inconclusive" ? "inconclusive" : "unassessed";
  } catch { return "unknown"; }
}

// The snapshot has already selected one final observed decision per reviewed
// task. Never substitute a later decision made after opt-out or after asOf.
export function reportFactCounts(db: SyncDatabase, project: string,
  versions: Pick<ReportVersionOutcomes, "version" | "reviewed">[], decisions: ObservedDecision[]) {
  const counts = new Map<number, ReportFactCounts>();
  for (const row of versions) {
    counts.set(row.version, { noErrorFound: 0, errorFound: 0, inconclusive: 0, unassessed: 0, unknown: row.reviewed });
  }
  if (!decisions.length) return counts;
  const receipts = usageSavepoint(db, () => {
    const results = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < decisions.length; i += 100) {
      const ids = decisions.slice(i, i + 100).map(event => event.data.decisionId);
      const rows = db.prepare(`SELECT d.id, d.artifact_id, d.run_id, d.artifact_sha256, d.decision, d.revision, d.created_at,
          a.stage_id, i.id AS instance_id, CASE WHEN length(d.binding_json) <= 4096 THEN d.binding_json END AS binding_json
        FROM business_report_decisions d
        JOIN artifacts a ON a.id = d.artifact_id AND a.project_id = d.project_id AND a.run_id = d.run_id AND a.sha256 = d.artifact_sha256
        JOIN process_instances i ON i.run_id = d.run_id
        WHERE d.project_id = ? AND d.id IN (${ids.map(() => "?").join(",")})`).all(project, ...ids);
      for (const row of rows) results.set(String(row.id), row);
    }
    return results;
  });
  if (!receipts) return counts;
  for (const event of decisions) {
    const row = receipts.get(event.data.decisionId);
    if (event.definition.packVersion === null) continue;
    const target = counts.get(event.definition.packVersion);
    if (!row || !target || event.projectId !== project) continue;
    const status = classify(event, row);
    if (status !== "unknown") {
      target.unknown--;
      target[status]++;
    }
  }
  return counts;
}
