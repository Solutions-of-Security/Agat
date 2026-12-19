import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import {getInternalReportPack} from "../src/process-packs.js";
import {summarizeTableAudit} from "../../../scripts/lib/table-audit-summary.js";
import {compareReports} from "../../../scripts/lib/report-comparison-summary.js";
import {TABLE_REPORT_INPUT_CONTRACT,reportEvidenceContext,validateBusinessReportOutput} from "../src/business-contracts.js";
import {tableCellCandidates} from "../src/business-report-table.js";
import {embeddingChunkByteLimit} from "../src/knowledge.js";
import {chooseTableChunks} from "../src/knowledge-table-ranking.js";
import {chunkTabularKnowledgeText,extractCsv} from "../src/knowledge-tables.js";
import type {KnowledgeSource} from "../src/types.js";
import {comparisonCases,requestFor,sha,type Task} from "../../../scripts/lib/report-comparison-cases.js";
import {exactAnswer} from "../../../scripts/lib/report-comparison-answer.js";
import {collectionSettings,generationSettings} from "./report-comparison-pilot.js";
import {tableAudit,tableAuditProfile} from "./report-table-audit.js";
import {tableRulesDraft} from "./report-table-rules.js";

const {csv,tasks,planSha256} = comparisonCases();
const file = Buffer.from(csv);
const {content} = extractCsv(file);
const chunks = chunkTabularKnowledgeText(content,collectionSettings.chunkSize,collectionSettings.chunkOverlap,
  embeddingChunkByteLimit("embeddinggemma")).map((row,i) => ({...row,id:String(i)}));

// Equal scores exercise fixed cell coverage independently of the local model.
function selected(task:Task) {
  const cells = tableCellCandidates(task.table,[chunks]);
  const keys = cells && chooseTableChunks(cells,new Map(chunks.map(c => [c.id,1])),collectionSettings.topK);
  const ids = [...new Set([...(keys ?? []),...chunks.map(c => c.id)])].slice(0,collectionSettings.topK);
  return ids.map((id,i):KnowledgeSource => {
    const c = chunks[Number(id)]!;
    return {marker:"K"+(i+1),retrievalId:"r",stageId:"s",stageAttempt:1,createdAt:"test",excerpt:c.content,content:c.content,
      provenance:{projectId:"default",collectionId:"c",collectionName:"C",documentId:"doc",documentName:"test.csv",
        sourceUri:null,chunkId:id,chunkOrdinal:Number(id),pageNumber:1,originalSha256:sha(file),documentSha256:sha(content),
        charStart:c.charStart,charEnd:c.charEnd,chunkSha256:sha(c.content),extraction:{
          profile:"csv-values.v1",reportSha256:sha("report"),extractionRevision:"r1",reviewSha256:null,
          decision:null,emptyPageCount:null,omittedPartsCount:null,features:[],fidelity:"not_assessed"}}};
  });
}

function observation(task:Task) {
  const input=requestFor(task), sources=selected(task);
  const output = JSON.stringify(tableRulesDraft(input,sources));
  const check=validateBusinessReportOutput(output,{...reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,input,sources),
    sourceMarkers:new Set(sources.map(s=>s.marker)),artifactSha256:()=>null});
  return {input,sources,file,verifiedSources:true,output,matched:true,check,elapsedMs:100};
}

test("the rule sees only selected fragments of the frozen 40-task CSV and returns exact cells or a refusal",() => {
  assert.notEqual(tableAuditProfile(planSha256),tableAuditProfile(sha("other plan")));
  for (const task of tasks) {
    const row = observation(task);
    const result = tableAudit(row);
    assert.ok("coverage" in result && result.coverage,task.id);
    assert.equal(result.review,null);
    assert.equal(result.chunks!.length,3);
    assert.ok(exactAnswer(task,result.answer),task.id);
    assert.deepEqual(result.codes,task.expected ? [] : ["insufficient_evidence"]);
    if (task.expected) {
      assert.deepEqual(result.coverage.cells,task.cells);
      assert.equal(result.coverage.required!.length,9);
    }
  }
});

test("the diagnostic distinguishes a reference to headers from a missing calculation citation without rewriting the model",() => {
  const row = observation(tasks[15]!);
  const draft = tableRulesDraft(row.input,row.sources)!;
  const header = draft.calculations[0]!.sourceRefs.find(ref => !draft.claims[0]!.sourceRefs.includes(ref));
  assert.ok(header);
  draft.claims[0]!.sourceRefs.push(header);
  draft.calculations[0]!.sourceRefs = draft.calculations[0]!.sourceRefs.filter(ref => ref !== header);
  row.output=JSON.stringify(draft);
  row.check=validateBusinessReportOutput(row.output,{...reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,row.input,row.sources),
    sourceMarkers:new Set(row.sources.map(s=>s.marker)),artifactSha256:()=>null});
  assert.deepEqual(row.check.codes,["table_citation_mismatch"]);
  const result=tableAudit(row);
  assert.ok(result.review && result.draftRefs);
  assert.ok(result.review.claims.includes(header));
  assert.ok(!result.review.calculation.includes(header));
  assert.ok(result.draftRefs.calculation.includes(header));
  assert.ok(!result.draftRefs.claims.includes(header));
  assert.ok(result.review.numbersPreserved);
  assert.ok(!JSON.stringify(result).includes(draft.summary));
  assert.ok(exactAnswer(tasks[15]!,result.answer));
  assert.equal(tableAudit({...row,matched:false}).review,null);
  assert.equal(tableAudit({...row,output:row.output+" "}).review,null);
  // Inside the normal tolerance, but not equal to the exact public key.
  const exact = draft.calculations[0]!.result;
  draft.calculations[0]!.result += 1e-10;
  row.output = JSON.stringify(draft);
  row.check=validateBusinessReportOutput(row.output,{...reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,row.input,row.sources),
    sourceMarkers:new Set(row.sources.map(s=>s.marker)),artifactSha256:()=>null});
  const changed = tableAudit(row);
  assert.ok(changed.review && changed.review.numbersPreserved);
  assert.equal(result.review.arithmetic.result,exact);
  assert.notEqual(changed.review.arithmetic.result,exact);
  assert.deepEqual(changed.answer,result.answer);
});

test("missing, unverifiable, stale and over-budget retrievals never provide a rule answer",() => {
  const row = observation(tasks[0]!);
  for (const patch of [{stop:"worker_exited"},{elapsedMs:300001},{sources:[]},{verifiedSources:false},
    {file:Buffer.from(csv+"\n")},{sources:row.sources.slice(0,2).map(s => ({...s,content:s.content+" "}))}]) {
    assert.equal(tableAudit({...row,...patch}).answer,null);
  }
  const stale=structuredClone(row.sources);
  stale[1]!.provenance.extraction!.extractionRevision="later";
  assert.equal(tableAudit({...row,sources:stale}).answer,null);
});

function auditFixture() {
  const {sourceSha256,casesSha256} = comparisonCases();
  const profile = sha("agent"), auditProfile = tableAuditProfile(planSha256);
  const header = {suite:"comparison",profile:getInternalReportPack(4).manifestSha256,planSha256,casesSha256,sourceSha256,
    humanReview:false,setupMs:17,attemptsPerCase:3,auditProfile,collectionSettings,generationSettings,
    inventoryBefore:["qwen3:8b","embeddinggemma:latest"].map(name=>({name,digest:sha(name)}))};
  const rows = [1,2,3].flatMap(trial => tasks.map(task => {
    const row = observation(task);
    if (task === tasks[15]) {
      const draft = tableRulesDraft(row.input,row.sources)!;
      const c = draft.calculations[0]!;
      const header = c.sourceRefs.find(ref => !draft.claims[0]!.sourceRefs.includes(ref))!;
      draft.claims[0]!.sourceRefs.push(header);
      c.sourceRefs = c.sourceRefs.filter(ref => ref !== header);
      if (trial === 2) c.result += 1e-10;
      row.output=JSON.stringify(draft);
      if (trial === 3) row.output = row.output.replace('"result":-50','"result":-50.000000000000001');
      row.check=validateBusinessReportOutput(row.output,{...reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,row.input,row.sources),
        sourceMarkers:new Set(row.sources.map(s=>s.marker)),artifactSha256:()=>null});
      assert.deepEqual(row.check.codes,["table_citation_mismatch"]);
    }
    const audit = tableAudit(row);
    const waiting = row.check.status === "validated";
    const answer = row.check.codes[0] === "table_citation_mismatch" ? null : audit.answer;
    return {id:task.id,trial,inputSha256:sha(row.input),requestId:randomUUID(),runId:randomUUID(),elapsedMs:row.elapsedMs,
      status:waiting ? "waiting_approval" : "failed",finalStatus:waiting ? "completed" : "failed",waiting,profile,
      matched:true,trajectory:true,verifiedSources:true,activeContext:generationSettings.contextWindow,
      usage:{modelCalls:1,toolCalls:0,modelDurationMs:5,inputTokens:100,outputTokens:20},codes:row.check.codes,
      tableCells:row.check.tableCells,outputSha256:row.check.outputSha256,answer,passed:exactAnswer(task,answer),
      audit:{...audit,passed:exactAnswer(task,audit.answer)}};
  }));
  const end = {completedSeries:planSha256,auditProfile,failures:3,ruleFailures:0,profiles:[profile]};
  const log = (entries:unknown[]=rows,tail:unknown=end) => [header,...entries,tail].map(x=>JSON.stringify(x)).join("\n");
  return {log,rows,end};
}

test("all 120 paired drafts replay from their own chunks and separate literal precision from exact arithmetic",() => {
  const {log,rows,end} = auditFixture();
  const summary = summarizeTableAudit(log());
  assert.deepEqual(summary.paired,{both:39,onlyRules:1,onlyModel:0,neither:0});
  assert.equal(summary.model.total.correct,117);
  assert.equal(summary.rules.total.correct,120);
  assert.equal(summary.rules.calculation.correct,96);
  assert.equal(summary.rules.missing.correct,24);
  assert.equal(summary.covered,96);
  assert.equal(summary.quantiles,"nearest-rank");
  assert.deepEqual(summary.usage,{modelCalls:120,toolCalls:0});
  assert.deepEqual(summary.blockedCitations,{reviewed:3,exactArithmetic:1,missingHeader:3,missingOperandRow:0,
    combinations:[{reasons:["missingHeader","claimWithoutValue"],attempts:3}],
    claimWithoutValue:3,extraneousCalculation:0,lossyNumbers:1});
  assert.throws(()=>compareReports(log(),""),/Unexpected field auditProfile/);
  assert.throws(()=>summarizeTableAudit(log(rows.slice(1))));
  for (const patch of [{ruleFailures:1},{auditProfile:sha("stale")},{failures:1}])
    assert.throws(()=>summarizeTableAudit(log(rows,{...end,...patch})));
  const row = rows[15]!;
  const {chunks,review} = row.audit;
  assert.ok(chunks && review);
  for (const patch of [{coverage:null},{outputSha256:sha("other")},{computeUs:-1},{review:null},{answer:null},
    {review:{...review,claims:["K999"]}},{review:{...review,arithmetic:{...review.arithmetic,result:888}}},
    {review:{...row.audit.draftRefs,arithmetic:review.arithmetic,numbersPreserved:true}},
    {chunks:chunks.slice(1)},{chunks:chunks.map(c=>({...c,ordinal:0}))},{chunks:chunks.map(c=>({...c,sha256:sha("wrong")}))},
    {codes:["table_citation_mismatch"]},{passed:false},{raw:"no raw payload"}]) {
    assert.throws(()=>summarizeTableAudit(log(rows.map(r=>r !== row ? r : {...r,audit:{...r.audit,...patch}}))));
  }
});

test("missing data, interrupted or unverified retrievals stay in both paired denominators",() => {
  const {log,rows,end} = auditFixture();
  const bad = rows.map((r,i) => {
    if (i > 2) return r;
    const skipped = ["unavailable","interrupted","unverified_sources"][i]!;
    const audit = {skipped,passed:false,answer:null};
    if (i === 0) return {id:r.id,trial:r.trial,inputSha256:r.inputSha256,requestId:r.requestId,
      status:"unavailable",elapsedMs:5,stop:"start_unavailable",answer:null,passed:false,audit};
    return {...r,answer:null,passed:false,...(i === 1 ? {stop:"wait_timeout"} : {verifiedSources:false}),audit};
  });
  const report = summarizeTableAudit(log(bad,{...end,failures:6,ruleFailures:3}));
  assert.deepEqual(report.usage,{modelCalls:null,toolCalls:null});
  assert.equal(report.rules.skipped,3);
  assert.equal(report.rules.measured,117);
  assert.equal(report.rules.total.attempts,120);
  assert.equal(report.rules.total.all,37);
  assert.equal(report.model.total.all,36);
  assert.equal(report.paired.neither,3);
});

test("paired citation groups partition all failed references and preserve unknown usage",()=>{
  const {log,rows,end} = auditFixture();
  const edits = rows.map((row,i)=>{
    if (i===0) return {...row,usage:{...row.usage,modelCalls:2}};
    if (row.id!==rows[15]!.id || row.trial===1) return row;
    const {review,draftRefs} = row.audit;
    assert.ok(review && draftRefs);
    return {...row,audit:{...row.audit,review:row.trial===2
      ? {...review,claims:draftRefs.claims}
      : {...review,calculation:draftRefs.calculation}}};
  });
  const summary = summarizeTableAudit(log(edits));
  assert.equal(summary.usage.modelCalls,121);
  const c = summary.blockedCitations;
  assert.deepEqual(c.combinations,[
    {reasons:["claimWithoutValue"],attempts:1},
    {reasons:["missingHeader"],attempts:1},
    {reasons:["missingHeader","claimWithoutValue"],attempts:1},
  ]);
  assert.equal(c.combinations.reduce((n,g)=>n+g.attempts,0),c.reviewed);
  assert.equal(c.missingHeader+c.claimWithoutValue,4);
  const unknown = rows.map((r,i)=>i ? r : {...r,usage:{...r.usage,modelCalls:null},answer:null,passed:false});
  assert.deepEqual(summarizeTableAudit(log(unknown,{...end,failures:4})).usage,{modelCalls:null,toolCalls:0});
  const unknownTools = rows.map((r,i)=>i ? r : {...r,usage:{...r.usage,toolCalls:null},answer:null,passed:false});
  assert.deepEqual(summarizeTableAudit(log(unknownTools,{...end,failures:4})).usage,{modelCalls:120,toolCalls:null});
  const overflow = rows.map((r,i)=>i ? r : {...r,usage:{...r.usage,modelCalls:Number.MAX_SAFE_INTEGER}});
  assert.throws(()=>summarizeTableAudit(log(overflow)));
  const partial = unknown.map((r,i)=>i!==2 ? r : {...r,usage:{...r.usage,modelCalls:Number.MAX_SAFE_INTEGER}});
  assert.throws(()=>summarizeTableAudit(log(partial,{...end,failures:4})));
});

test("one bad calculation can miss an operand and cite an unrelated fragment",()=>{
  const {log,rows,end} = auditFixture();
  const r = observation(tasks[0]!);
  const good = tableAudit(r);
  assert.ok(good.coverage?.required && good.chunks);
  const first = good.coverage.required[0]![0]!;
  const extra = good.chunks.find(c=>!good.coverage!.required!.flat().includes(c.marker))!.marker;
  const draft = tableRulesDraft(r.input,r.sources)!;
  draft.calculations[0]!.sourceRefs=[first,extra];
  r.output = JSON.stringify(draft);
  r.check=validateBusinessReportOutput(r.output,{...reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,r.input,r.sources),
    sourceMarkers:new Set(r.sources.map(s=>s.marker)),artifactSha256:()=>null});
  assert.deepEqual(r.check.codes,["table_citation_mismatch"]);
  const failing = {...rows[0],waiting:false,status:"failed",finalStatus:"failed",passed:false,answer:null,
    codes:r.check.codes,tableCells:undefined,outputSha256:r.check.outputSha256,audit:{...tableAudit(r),passed:true}};
  const {blockedCitations:c} = summarizeTableAudit(log([failing,...rows.slice(1)],{...end,failures:4}));
  assert.equal(c.missingOperandRow,1);
  assert.equal(c.extraneousCalculation,1);
  assert.equal(c.reviewed,4);
  assert.deepEqual(c.combinations.at(-1),{reasons:["missingOperandRow","extraneousCalculation"],attempts:1});
});

test("a failed score does not excuse an impossible receipt, different cells or unrelated markers",() => {
  const {log,rows,end} = auditFixture();
  const changed = (i:number,patch:Record<string,unknown>,failures=3) =>
    summarizeTableAudit(log(rows.map((r,j) => j === i ? {...r,...patch} : r),{...end,failures}));
  const first = rows[0]!, answer = first.answer;
  assert.ok(answer && answer.status === "ready");
  for (const patch of [{result:888},{operation:"ratio"},{operands:[55,44]},{result:undefined},{raw:"unwanted"}]) {
    assert.throws(()=>changed(0,{answer:{...answer,...patch},passed:false},4));
  }
  const wrongCells = ["C2","C3"];
  assert.throws(()=>changed(0,{answer:{...answer,cells:wrongCells},tableCells:wrongCells,passed:false},4));
  const near = changed(0,{answer:{...answer,result:answer.result+1e-10},passed:false},4);
  assert.equal(near.paired.both,38);
  const blocked = rows[15]!;
  for (const matched of [true,false]) {
    for (const code of ["table_evidence_missing","table_evidence_ambiguous","table_coverage_incomplete"]) {
      assert.throws(()=>changed(15,{codes:[code],matched,audit:{...blocked.audit,review:null}}));
    }
    for (const code of ["table_calculation_mismatch","table_citation_mismatch"]) {
      assert.throws(()=>changed(8,{codes:[code],matched,answer:null,passed:false},4));
    }
  }
  assert.throws(()=>changed(0,{audit:{...first.audit,chunks:[...first.audit.chunks!].reverse()}}));
  const refusal = rows[8]!.audit;
  assert.throws(()=>changed(8,{audit:{...refusal,chunks:refusal.chunks!.map((c,j)=>j ? c : {...c,marker:"K999"})}}));
  const shifted = refusal.chunks!.map((c,j)=>({...c,marker:"K"+(j+4)}));
  assert.equal(changed(8,{audit:{...refusal,chunks:shifted}}).rules.total.correct,120);
});
