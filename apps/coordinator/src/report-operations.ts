import { BUSINESS_REPORT_CONTRACT, businessOutputContractDescriptor } from "./business-contracts.js";
import type { ReportOperations } from "./product-usage-contract.js";
import type { ProductUsageEvent } from "./product-usage.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { SyncDatabase } from "./sync-database.js";

export type Submission = Extract<ProductUsageEvent, {name:"run_submitted"}> & {confirmedAt?: string};
type Check = keyof ReportOperations["checks"];
type Approval = keyof ReportOperations["approvals"];

const fields = new Set(["invalid_json", "output_too_large", "schema_invalid", "duplicate_item_id", "duplicate_artifact_id",
  "missing_claims", "missing_limitations"]);
const calculations = new Set(["undefined_calculation", "calculation_mismatch", "table_calculation_mismatch"]);
const sources = new Set(["source_out_of_scope", "source_scope_unconfirmed", "artifact_unavailable_or_mismatched",
  "table_evidence_ambiguous", "table_evidence_missing", "table_coverage_incomplete", "table_citation_mismatch", "table_refusal_mismatch"]);

// This receipt can establish a structural or arithmetic failure. It never
// attests to the factual accuracy of a free-text claim.
function classify(raw: unknown): Check {
  if (typeof raw !== "string") return "unknown";
  let value: Record<string, unknown>;
  try { value = parseStrictJsonText(raw) as Record<string, unknown>; }
  catch { return "unknown"; }
  if (value?.contract !== BUSINESS_REPORT_CONTRACT
    || value.schemaSha256 !== businessOutputContractDescriptor(BUSINESS_REPORT_CONTRACT).schemaSha256
    || typeof value.outputSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.outputSha256)
    || value.factualClaims !== "human_review_required" || !Array.isArray(value.codes)) return "unknown";
  if (value.status === "validated" && value.codes.length === 0) return "validated";
  const [code] = value.codes;
  if (value.codes.length !== 1 || typeof code !== "string") return "unknown";
  if (value.status === "review_required" && code === "insufficient_evidence") return "reviewRequired";
  if (value.status !== "invalid") return "unknown";
  if (fields.has(code)) return "fieldError";
  if (calculations.has(code)) return "calculationError";
  if (sources.has(code)) return "evidenceError";
  return "unknown";
}

// Keep only the six machine-readable fields in the database projection.
// Building the object from entries preserves duplicate keys for the strict
// decoder. No actor, initiator, human explanation or free-text output leaves SQL.
function receiptProjection(db: SyncDatabase) {
  const fields = "'contract','schemaSha256','outputSha256','factualClaims','status','codes'";
  return db.dialect === "postgresql"
    ? `(SELECT json_object_agg(j.key,j.value)::text FROM json_each(
        CASE WHEN pg_input_is_valid(e.data_json,'json') THEN
          CASE WHEN json_typeof(e.data_json::json)='object' THEN e.data_json::json END END
      ) j WHERE j.key IN (${fields}))`
    : `(SELECT json_group_object(j.key,CASE WHEN j.type IN ('array','object') THEN json(j.value) ELSE j.value END)
      FROM json_each(CASE WHEN json_valid(e.data_json) THEN e.data_json END) j WHERE j.key IN (${fields}))`;
}

function empty(): ReportOperations {
  return {
    attempts: 0,
    checks: { validated: 0, reviewRequired: 0, fieldError: 0, calculationError: 0, evidenceError: 0, unknown: 0 },
    approvals: { approved: 0, rejected: 0, unknown: 0 },
  };
}

// The usage reader supplies only deduplicated submissions in the selected
// cohort. Bind them to the original instance and its own reviewer/approval
// stages. Keep retries as separate attempts. Discard all per-run keys here.
export function reportOperations(db: SyncDatabase, project: string, asOf: string, input: Submission[]) {
  const totals = new Map<number, ReportOperations>();
  const selected = new Map<string, Submission>();
  for (const event of input) {
    const version = event.definition.packVersion;
    if (event.projectId !== project || !version || version < 2 || version > 4 || event.recordedAt > asOf) continue;
    selected.set(event.data.runId, event);
  }
  const ids: string[] = [];
  for (const [id,event] of selected) {
    const version = event.definition.packVersion!;
    const result = totals.get(version) ?? empty();
    totals.set(version,result);
    result.attempts++;
    if (event.confirmedAt && event.confirmedAt <= asOf && event.confirmedAt >= event.recordedAt) ids.push(id);
    else {
      result.checks.unknown++;
      result.approvals.unknown++;
    }
  }
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i+100);
    // Aggregate duplicates before returning rows over the PostgreSQL bridge.
    // Do not select stage output, approval forms, actor data or explanations.
    const windows = batch.flatMap(id => [id, selected.get(id)!.confirmedAt!]);
    const rows = db.prepare(`WITH observed_runs(run_id, confirmed_at) AS (VALUES ${batch.map(()=>"(?,?)").join(",")})
      SELECT e.run_id, e.type, COUNT(*) AS copies,
        i.process_id, i.process_version, r.created_at AS submitted, MIN(e.created_at) AS observed,
        MAX(CASE WHEN e.type='business.output.validated' AND length(e.data_json)<=4096 THEN ${receiptProjection(db)} END) AS receipt
      FROM observed_runs w JOIN events e ON e.run_id=w.run_id AND e.created_at<=w.confirmed_at
      JOIN runs r ON r.id=e.run_id AND r.project_id=e.project_id AND e.created_at>=r.created_at
      JOIN process_instances i ON i.run_id=r.id JOIN processes p ON p.id=i.process_id AND p.project_id=r.project_id
      JOIN stages s ON s.id=e.stage_id AND s.run_id=e.run_id
      WHERE e.project_id=?
        AND ((e.type='business.output.validated' AND s.process_node_id='reviewer')
          OR (e.type IN ('approval.approved','approval.rejected') AND s.process_node_id='approval'))
      GROUP BY e.run_id, e.type, i.process_id, i.process_version, r.created_at`).all(...windows,project);
    const checks = new Map<string, Check>();
    const approvals = new Map<string, Approval>();
    for (const row of rows) {
      const id = String(row.run_id), event = selected.get(id);
      if (!event || row.process_id !== event.definition.processId || Number(row.process_version) !== event.definition.processVersion
        || row.submitted !== event.occurredAt) continue;
      const single = Number(row.copies) === 1 && String(row.observed) >= event.occurredAt
        && String(row.observed) <= event.confirmedAt!;
      if (row.type === "business.output.validated") checks.set(id, single ? classify(row.receipt) : "unknown");
      else approvals.set(id, !single || approvals.has(id) ? "unknown" : row.type === "approval.approved" ? "approved" : "rejected");
    }
    for (const id of batch) {
      const version = selected.get(id)!.definition.packVersion!;
      const result = totals.get(version)!;
      result.checks[checks.get(id) ?? "unknown"]++;
      result.approvals[approvals.get(id) ?? "unknown"]++;
    }
  }
  return totals;
}
