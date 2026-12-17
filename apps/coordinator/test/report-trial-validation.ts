import type { BusinessValidationReceipt } from "../src/business-contracts.js";
import { isWorkerContextLimit } from "../src/context-limits.js";

export interface TrialEvent {
  type: string;
  stageId: string | null;
  data?: Partial<BusinessValidationReceipt> & {
    contextLimit?: unknown;
    attempt?: unknown;
    transformInputReferenced?: unknown;
  };
}

// Do not mistake offline parsing of an empty string for a rejected model answer.
export function trialValidation(events: readonly TrialEvent[], stageId: string | undefined, check: BusinessValidationReceipt) {
  const relevant = stageId ? events.filter(e => e.stageId === stageId) : [];
  const receipts = relevant.filter(e => e.type === "business.output.validated");
  const receipt = receipts[0]?.data;
  if (!receipt) {
    const limit = relevant.find(e => e.type === "stage.failed")?.data?.contextLimit;
    return { matched: false, noReceipt: true, codes: [], ...(isWorkerContextLimit(limit) ? { contextLimit: limit } : {}) };
  }
  const matched = receipts.length === 1 && receipt.contract === check.contract
    && receipt.schemaSha256 === check.schemaSha256 && receipt.factualClaims === check.factualClaims
    && receipt.status === check.status && receipt.outputSha256 === check.outputSha256
    && JSON.stringify(receipt.tableCells) === JSON.stringify(check.tableCells)
    && JSON.stringify(receipt.schemaIssue) === JSON.stringify(check.schemaIssue)
    && JSON.stringify(receipt.codes) === JSON.stringify(check.codes);
  return { matched, codes: check.codes, tableCells: check.tableCells, schemaIssue: check.schemaIssue, outputSha256: check.outputSha256 };
}
