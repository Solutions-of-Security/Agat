import type {BusinessReport, BusinessValidationReceipt} from "../src/business-contracts.js";
import {preservesNumbers} from "../../../scripts/lib/report-comparison-answer.js";
import {protocol, sha} from "../../../scripts/lib/report-comparison-cases.js";

export const collectionSettings = {chunkSize: 400, chunkOverlap: 80, topK: 3};
export const generationSettings = {contextWindow: 16384, maxOutputTokens: 4096};

export interface Observation {
  status: string;
  finalStatus: string;
  waiting: boolean;
  output: string;
  check: BusinessValidationReceipt;
  matched: boolean;
  trajectory: boolean;
  verifiedSources: boolean;
  activeContext: number | null;
  modelCalls: number | null;
  toolCalls: number | null;
  elapsedMs: number;
  stop?: string;
}

// check is recomputed with the current attempt's sources. matched also
// requires one identical coordinator receipt for this stage. No access to
// expected cells, operands or outcome when extracting the observed answer.
export function observedAnswer(o: Observation) {
  if (o.stop || !Number.isFinite(o.elapsedMs) || o.elapsedMs < 0 || o.elapsedMs > protocol.timeoutMs ||
    !o.matched || !o.trajectory || !o.verifiedSources || o.activeContext !== generationSettings.contextWindow ||
    !Number.isSafeInteger(o.modelCalls) || o.modelCalls === null || o.modelCalls < 1 || o.toolCalls !== 0 || o.check.outputSha256 !== sha(o.output)) return null;
  if (o.check.status === "review_required" && o.check.codes.length === 1 && o.check.codes[0] === "insufficient_evidence"
    && o.status === "failed" && o.finalStatus === "failed" && !o.waiting) {
    const message = JSON.parse(o.output) as BusinessReport;
    return message.status === "insufficient" && !message.claims.length && !message.calculations.length &&
      !message.artifactRefs.length && message.limitations.length ? {status: "insufficient"} : null;
  }
  if (o.status !== "waiting_approval" || !o.waiting || o.finalStatus !== "completed" ||
    o.check.status !== "validated" || o.check.codes.length || !o.check.tableCells) return null;
  if (!preservesNumbers(o.output)) return null;
  const report = JSON.parse(o.output) as BusinessReport;
  if (report.status !== "ready" || report.calculations.length !== 1) return null;
  const {operation, operands, result} = report.calculations[0]!;
  return {status: "ready", operation, operands, result, cells: o.check.tableCells};
}
