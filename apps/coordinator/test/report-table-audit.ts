import {readFileSync} from "node:fs";
import {TABLE_REPORT_INPUT_CONTRACT,reportEvidenceContext,validateBusinessReportOutput,
  type BusinessReport,type BusinessValidationReceipt} from "../src/business-contracts.js";
import {extractCsv} from "../src/knowledge-tables.js";
import type {KnowledgeSource} from "../src/types.js";
import {tableRulesDraft} from "./report-table-rules.js";
import {protocol,sha} from "../../../scripts/lib/report-comparison-cases.js";
import {preservesNumbers} from "../../../scripts/lib/report-comparison-answer.js";

// A second series on the same fixed requests. Keep this separate from the
// original comparison and bind the rule, the validator and the observation.
export function tableAuditProfile(planSha256:string) {
  const files = ["./report-table-rules.ts","./report-table-audit.ts","./report-table-pair.ts","./report-comparison-pilot.ts",
    "./integration/report-pilot-ollama.test.ts","../src/business-report-table.ts","../src/business-contracts.ts",
    "../src/knowledge-table-ranking.ts","../src/knowledge-tables.ts"];
  return sha(JSON.stringify({version:1, planSha256, files:files.map(file => [file,sha(readFileSync(new URL(file,import.meta.url)))])}));
}

type Attempt = {
  input:string; file:Uint8Array; sources:readonly KnowledgeSource[]; verifiedSources:boolean;
  stop?:string; elapsedMs:number; output:string; matched:boolean; check:BusinessValidationReceipt;
};

function refs(report:BusinessReport) {
  return {
    calculation:[...new Set(report.calculations.flatMap(c => c.sourceRefs))].sort(),
    claims:[...new Set(report.claims.flatMap(c => c.sourceRefs))].sort(),
  };
}

function blockedCalculation(output:string) {
  const report = JSON.parse(output) as BusinessReport;
  // The table validator requires exactly one calculation before it checks
  // references. Numeric JSON round-trip alone does not imply exact arithmetic.
  const {operation,operands,result} = report.calculations[0]!;
  return {...refs(report),numbersPreserved:preservesNumbers(output),arithmetic:{operation,operands,result}};
}

function ruleAnswer(draft:BusinessReport, check:BusinessValidationReceipt) {
  if (check.status === "review_required" && check.codes.length === 1 && check.codes[0] === "insufficient_evidence"
    && draft.status === "insufficient" && !draft.claims.length && !draft.calculations.length
    && !draft.artifactRefs.length && draft.limitations.length) return {status:"insufficient"} as const;
  if (check.status !== "validated" || check.codes.length || draft.status !== "ready" ||
    draft.calculations.length !== 1 || !check.tableCells) return null;
  const {operation,operands,result} = draft.calculations[0]!;
  return {status:"ready",operation,operands,result,cells:check.tableCells} as const;
}

// No expected answer, group list or row addresses enter the candidate. The
// caller independently verifies the retrieval against the stored revision.
export function tableAudit(a:Attempt) {
  if (a.stop || !Number.isSafeInteger(a.elapsedMs) || a.elapsedMs < 0 || a.elapsedMs > protocol.timeoutMs)
    return {skipped:"interrupted", answer:null} as const;
  if (!a.verifiedSources || !a.sources.length) return {skipped:"unverified_sources",answer:null} as const;
  const {input,sources} = a;
  const start = performance.now();
  const draft = tableRulesDraft(input,sources);
  const computeUs = Math.ceil((performance.now() - start)*1000);
  const chunks = sources.map(s => ({marker:s.marker,ordinal:s.provenance.chunkOrdinal,sha256:s.provenance.chunkSha256}));
  if (!draft) return {skipped:"unsupported",chunks,answer:null} as const;
  const {content} = extractCsv(a.file);
  const first = sources[0]!.provenance;
  if (sha(a.file) !== first.originalSha256 || sha(content) !== first.documentSha256 ||
    sources.some(({content:text,provenance:p}) => !text || p.documentId !== first.documentId ||
      p.projectId !== first.projectId || p.collectionId !== first.collectionId ||
      p.documentSha256 !== first.documentSha256 || p.originalSha256 !== first.originalSha256 ||
      p.extraction?.extractionRevision !== first.extraction?.extractionRevision ||
      p.extraction?.profile !== "csv-values.v1" || p.charStart < 0 || p.charEnd > content.length ||
      content.slice(p.charStart,p.charEnd) !== text || sha(text) !== p.chunkSha256)) {
    return {skipped:"unverified_sources",answer:null} as const;
  }
  const context = {
    ...reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,input,sources,() => [{...first,content}]),
    sourceMarkers:new Set(sources.map(s => s.marker)),artifactSha256:() => null,
  };
  const evidence = context.tableEvidence!;
  const coverage = "error" in evidence ? {error:evidence.error} : {
    required:evidence.required.map(cell => [...cell.markers].sort()),
    values:evidence.values.map(cell => [...cell.markers].sort()),
    cells:evidence.values.map(cell => cell.address),
  };
  const raw = JSON.stringify(draft);
  const ruleCheck = validateBusinessReportOutput(raw,context);
  // Record selected markers and numbers, never report text. Recompute using
  // the whole uploaded file before interpreting the cause of a blocked run.
  const review = a.matched && a.check.codes.length === 1 && a.check.codes[0] === "table_citation_mismatch"
    && a.check.outputSha256 === sha(a.output) && validateBusinessReportOutput(a.output,context).codes[0] === "table_citation_mismatch"
      ? blockedCalculation(a.output) : null;
  return {
    coverage, review, computeUs, draftRefs:refs(draft), codes:ruleCheck.codes,
    chunks,
    outputSha256:ruleCheck.outputSha256, answer:ruleAnswer(draft,ruleCheck),
  } as const;
}
