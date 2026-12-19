import assert from "node:assert/strict";
import type {Task} from "./report-comparison-cases.js";
import {validReportIssue} from "../../apps/coordinator/src/business-contracts.js";
import {isWorkerContextLimit} from "../../apps/coordinator/src/context-limits.js";

type Row = Record<string, unknown>;
export const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export const uuid = (v: unknown): v is string => typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
export function duration(value: unknown): number {
  assert.ok(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

export function fields(row: Row, required: string[], optional: string[] = []) {
  assert.ok(row && typeof row==="object" && !Array.isArray(row));
  for (const name of required) assert.ok(Object.hasOwn(row, name), "Missing field " + name);
  const allowed = new Set([...required, ...optional]);
  for (const name of Object.keys(row)) assert.ok(allowed.has(name), "Unexpected field " + name);
}

// validateBusinessReportOutput returns at most one failure. Do not let
// arbitrary log strings become failure categories in the published counts.
const receiptCodes = new Set([
  "output_too_large", "invalid_json", "schema_invalid", "duplicate_item_id", "source_out_of_scope",
  "undefined_calculation", "calculation_mismatch", "duplicate_artifact_id",
  "artifact_unavailable_or_mismatched", "missing_limitations", "table_refusal_mismatch", "insufficient_evidence",
  "missing_claims", "table_evidence_ambiguous", "table_evidence_missing", "table_coverage_incomplete",
  "table_calculation_mismatch", "table_citation_mismatch",
]);

// A ready v4 receipt has already checked the selected operation, ordered
// values, and ordinary arithmetic tolerance. The study scores exact equality
// separately. This projection is valid only for the fixed unambiguous CSV.
export function checkedArithmetic(task: Task, value: unknown) {
  const expected = task.expected;
  assert.ok(expected && value && typeof value === "object" && !Array.isArray(value));
  const {result} = value as Row;
  assert.ok(typeof result === "number" && Number.isFinite(result));
  assert.deepEqual(value, {operation: expected[0], operands: [expected[1],expected[2]], result});
  const tolerance = Math.max(1e-9,Number.EPSILON*8*Math.max(Math.abs(expected[3]),Math.abs(result)));
  assert.ok(Math.abs(expected[3] - result) <= tolerance);
  return result === expected[3];
}

export function checkTrialReceipt(row:Row,task:Task):asserts row is Row & {codes:string[]} {
  assert.ok(Array.isArray(row.codes) && row.codes.length <= 1 && row.codes.every(c => receiptCodes.has(c)));
  if (row.noReceipt !== undefined) {
    assert.ok(row.noReceipt === true && !row.matched && !row.codes.length && row.outputSha256 === undefined);
    assert.ok(row.tableCells === undefined && row.schemaIssue === undefined);
    assert.ok(row.contextLimit === undefined || isWorkerContextLimit(row.contextLimit));
  } else {
    assert.ok(digest(row.outputSha256) && row.contextLimit === undefined);
    if (row.schemaIssue !== undefined) {
      assert.deepEqual(row.codes, ["schema_invalid"]);
      const issue = row.schemaIssue as Row;
      assert.ok(issue && typeof issue === "object" && !Array.isArray(issue));
      fields(issue, ["path","rule"]);
      assert.ok(validReportIssue(issue.path, issue.rule));
    }
  }
  if (row.tableCells !== undefined) {
    assert.deepEqual(row.codes, []);
    assert.ok(task.cells);
    assert.deepEqual(row.tableCells,task.cells);
  }
}
