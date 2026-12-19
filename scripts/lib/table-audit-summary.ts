import assert from "node:assert/strict";
import {TABLE_REPORT_INPUT_CONTRACT, reportEvidenceContext, validateBusinessReportOutput} from "../../apps/coordinator/src/business-contracts.js";
import {embeddingChunkByteLimit} from "../../apps/coordinator/src/knowledge.js";
import {chunkTabularKnowledgeText, extractCsv} from "../../apps/coordinator/src/knowledge-tables.js";
import type {KnowledgeSource} from "../../apps/coordinator/src/types.js";
import {tableAuditProfile} from "../../apps/coordinator/test/report-table-audit.js";
import {tableRulesDraft} from "../../apps/coordinator/test/report-table-rules.js";
import {collectionSettings} from "../../apps/coordinator/test/report-comparison-pilot.js";
import {comparisonCases, protocol, requestFor, sha} from "./report-comparison-cases.js";
import {exactAnswer} from "./report-comparison-answer.js";
import {checkedArithmetic} from "./report-trial-checks.js";
import {outcomes, totalCalls, validatedTableSeries} from "./report-comparison-summary.js";

type Pair = ReturnType<typeof validatedTableSeries>["rows"][number];
type Row = Record<string,unknown>;
const {csv,tasks,sourceSha256,planSha256} = comparisonCases();
const {content} = extractCsv(Buffer.from(csv));
const chunks = chunkTabularKnowledgeText(content,collectionSettings.chunkSize,collectionSettings.chunkOverlap,
  embeddingChunkByteLimit("embeddinggemma"));

// Only the public fixed CSV is replayed. Database IDs are synthetic here.
// We can verify the selected content, not prove that it came from a live run.
function sourcesFrom(value:unknown): KnowledgeSource[] {
  assert.ok(Array.isArray(value) && value.length === collectionSettings.topK);
  const ordinals = new Set<number>();
  let previous: number | undefined;
  return value.map(entry => {
    const {marker,ordinal} = entry;
    assert.ok(typeof marker === "string" && /^K[1-9][0-9]{0,7}$/.test(marker));
    // A retry can begin above K1, but one retrieval assigns consecutive markers.
    const sequence = Number(marker.slice(1));
    if (previous !== undefined) assert.equal(sequence,previous + 1);
    previous = sequence;
    assert.ok(Number.isSafeInteger(ordinal) && ordinal >= 0 && !ordinals.has(ordinal));
    ordinals.add(ordinal);
    const chunk = chunks[ordinal];
    assert.ok(chunk);
    const chunkSha256 = sha(chunk.content);
    assert.deepEqual(entry,{marker,ordinal,sha256:chunkSha256});
    return {marker,retrievalId:"replay",stageId:"stage",stageAttempt:1,createdAt:"replay",
      excerpt:chunk.content,content:chunk.content,provenance:{
        projectId:"default",collectionId:"csv",collectionName:"CSV",documentId:"file",documentName:"monthly.csv",
        sourceUri:null,chunkId:String(ordinal),chunkOrdinal:ordinal,pageNumber:1,originalSha256:sourceSha256,
        documentSha256:sha(content),charStart:chunk.charStart,charEnd:chunk.charEnd,chunkSha256,
        extraction:{profile:"csv-values.v1",reportSha256:sha("replay"),extractionRevision:"replay",
          reviewSha256:null,decision:null,emptyPageCount:null,omittedPartsCount:null,features:[],fidelity:"not_assessed"},
      }};
  });
}

function citationIssue(review:unknown, groups:string[][], values:string[][], sources:KnowledgeSource[],task:Pair["task"]) {
  const evidence = review as Row;
  const known = new Set(sources.map(s => s.marker));
  function markers(value:unknown):string[] {
    assert.ok(Array.isArray(value) && value.length && value.every(ref => known.has(ref)));
    assert.deepEqual(value,[...new Set(value)].sort());
    return value;
  }
  const calculation = markers(evidence.calculation), claims = markers(evidence.claims);
  assert.equal(typeof evidence.numbersPreserved,"boolean");
  const arithmetic = evidence.arithmetic as Row;
  const exactArithmetic = checkedArithmetic(task,arithmetic) && evidence.numbersPreserved;
  assert.deepEqual(review,{claims,calculation,numbersPreserved:evidence.numbersPreserved,arithmetic});
  const missed = groups.map(group => !group.some(marker => calculation.includes(marker)));
  const issues = {
    missingHeader:missed.slice(0,3).some(Boolean),
    missingOperandRow:missed.slice(3).some(Boolean),
    extraneousCalculation:calculation.some(marker => !groups.some(group => group.includes(marker))),
    claimWithoutValue:claims.some(marker => !values.some(group => group.includes(marker))),
  };
  assert.ok(Object.values(issues).some(Boolean),"Citation error has no inconsistent references");
  return {...issues,lossyNumbers:!evidence.numbersPreserved,exactArithmetic};
}

function replay({task,model,audit}:Pair) {
  const skipped = model.status === "unavailable" ? "unavailable"
    : model.stop || Number(model.elapsedMs) > protocol.timeoutMs ? "interrupted"
    : !model.verifiedSources ? "unverified_sources" : null;
  if (skipped) {
    assert.deepEqual(audit,{skipped,answer:null,passed:false});
    return {id:task.id,passed:false,skipped};
  }
  const input = requestFor(task);
  const sources = sourcesFrom(audit.chunks);
  // trialValidation records the local fragment check even when the
  // coordinator receipt differs. Only the rule check sees the full file.
  const local = reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,input,sources).tableEvidence!;
  const [code] = model.codes as string[];
  if (code === "table_evidence_missing" || code === "table_coverage_incomplete" || code === "table_evidence_ambiguous") {
    assert.ok("error" in local && local.error === code);
  } else if (code === "table_calculation_mismatch" || code === "table_citation_mismatch" || (!code && !model.noReceipt)) {
    assert.ok("values" in local);
    if (!code) assert.deepEqual(model.tableCells,local.values.map(cell => cell.address));
  }
  const draft = tableRulesDraft(input,sources);
  if (!draft) {
    assert.deepEqual(audit,{skipped:"unsupported",chunks:audit.chunks,answer:null,passed:false});
    return {id:task.id,passed:false,skipped:"unsupported"};
  }
  const context = reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,input,sources,
    () => [{...sources[0]!.provenance,content}]);
  const check = validateBusinessReportOutput(JSON.stringify(draft),{...context,
    sourceMarkers:new Set(sources.map(s => s.marker)),artifactSha256:()=>null});
  const evidence = context.tableEvidence!;
  const coverage = "error" in evidence ? {error:evidence.error} : {
    required:evidence.required.map(c => [...c.markers].sort()),values:evidence.values.map(c => [...c.markers].sort()),
    cells:evidence.values.map(c => c.address),
  };
  const [calc] = draft.calculations;
  const answer = check.status === "review_required" && draft.status === "insufficient" &&
    check.codes.length === 1 && check.codes[0] === "insufficient_evidence" ? {status:"insufficient"}
    : check.status === "validated" && calc && draft.calculations.length === 1 && check.tableCells
      ? {status:"ready",operation:calc.operation,operands:calc.operands,result:calc.result,cells:check.tableCells} : null;
  const passed = exactAnswer(task,answer);
  const draftRefs = {calculation:[...new Set(draft.calculations.flatMap(c => c.sourceRefs))].sort(),
    claims:[...new Set(draft.claims.flatMap(c => c.sourceRefs))].sort()};
  assert.ok(typeof audit.computeUs === "number" && Number.isSafeInteger(audit.computeUs) && audit.computeUs >= 0);
  const matchedIssue = model.matched && (model.codes as string[])[0] === "table_citation_mismatch";
  if (model.tableCells !== undefined) assert.deepEqual(model.tableCells,coverage.cells);
  let issue;
  if (matchedIssue) {
    assert.ok(coverage.required && coverage.values);
    issue = citationIssue(audit.review,coverage.required,coverage.values,sources,task);
  } else assert.equal(audit.review,null);
  assert.deepEqual(audit,{answer,passed,draftRefs,outputSha256:check.outputSha256,codes:check.codes,coverage,
    chunks:audit.chunks,review:audit.review,computeUs:audit.computeUs});
  return {id:task.id,passed,issue,computeUs:audit.computeUs,covered:!!coverage.cells};
}

export function summarizeTableAudit(raw:string) {
  const profile = tableAuditProfile(planSha256);
  const {model,rows,failures} = validatedTableSeries(raw,profile);
  const rules = rows.map(replay);
  assert.equal(failures,rules.filter(r => !r.passed).length);
  const generated = rows.map(({task,model}) => ({id:task.id,passed:model.passed === true}));
  const paired = {both:0,onlyRules:0,onlyModel:0,neither:0};
  for (const task of tasks) {
    const a = outcomes([task],rules).all, b = outcomes([task],generated).all;
    paired[a ? b ? "both" : "onlyRules" : b ? "onlyModel" : "neither"]++;
  }
  const issues = rules.flatMap(r => r.issue ? [r.issue] : []);
  // Keep the marginal counts, and also partition failed attempts without
  // counting a single answer twice when the same reference breaks two rules.
  const groups = new Map<string,number>();
  for (const issue of issues) {
    const key = (["missingHeader","missingOperandRow","extraneousCalculation","claimWithoutValue"] as const)
      .filter(name=>issue[name]).join("+");
    assert.ok(key);
    groups.set(key,(groups.get(key) ?? 0)+1);
  }
  const combinations = [...groups.keys()].sort().map(key=>({reasons:key.split("+"),attempts:groups.get(key)!}));
  function usageTotal(name:"modelCalls"|"toolCalls") {
    return totalCalls(rows.map(({model})=>(model.usage as Row|undefined)?.[name]));
  }
  const times = rules.flatMap(r => r.computeUs === undefined ? [] : [r.computeUs]).sort((a,b) => a-b);
  const quantile = (p:number) => times[Math.ceil(p*times.length)-1] ?? null;
  return {profile,planSha256,humanReview:false,accepted:null,manualEffort:null,costPerAccepted:null,model,
    rules:{total:outcomes(tasks,rules),calculation:outcomes(tasks.filter(t => t.expected),rules),
      missing:outcomes(tasks.filter(t => !t.expected),rules),skipped:rules.filter(r => r.skipped).length,
      measured:times.length,medianComputeUs:quantile(0.5),p95ComputeUs:quantile(0.95)},
    quantiles:"nearest-rank",usage:{modelCalls:usageTotal("modelCalls"),toolCalls:usageTotal("toolCalls")},
    paired,covered:rules.filter(r => r.covered).length,blockedCitations:{reviewed:issues.length,combinations,
      exactArithmetic:issues.filter(x => x.exactArithmetic).length,
      missingHeader:issues.filter(x => x.missingHeader).length,missingOperandRow:issues.filter(x => x.missingOperandRow).length,
      extraneousCalculation:issues.filter(x => x.extraneousCalculation).length,
      claimWithoutValue:issues.filter(x => x.claimWithoutValue).length,lossyNumbers:issues.filter(x => x.lossyNumbers).length}};
}
