import {randomUUID} from "node:crypto";
import {businessOutputSystemPrompt,reportEvidenceContext,TABLE_REPORT_INPUT_CONTRACT,validateBusinessReportOutput}
  from "../src/business-contracts.js";
import {tableCellCandidates} from "../src/business-report-table.js";
import {embeddingChunkByteLimit} from "../src/knowledge.js";
import {chooseTableChunks} from "../src/knowledge-table-ranking.js";
import {chunkTabularKnowledgeText,extractCsv} from "../src/knowledge-tables.js";
import {getInternalReportPack} from "../src/process-packs.js";
import type {KnowledgeSource} from "../src/types.js";
import {requestFor,sha} from "../../../scripts/lib/report-comparison-cases.js";
import {study,studyCases,type studySchedule} from "../../../scripts/lib/report-profile-study.js";
import {tableRulesDraft} from "./report-table-rules.js";

const {tasks,csv} = studyCases();
const {content} = extractCsv(Buffer.from(csv));
const {chunkSize,chunkOverlap,topK} = study.collection;
const chunks = chunkTabularKnowledgeText(content,chunkSize,chunkOverlap,embeddingChunkByteLimit("embeddinggemma"))
  .map((chunk,i)=>({...chunk,id:String(i)}));
const reviewers = getInternalReportPack(4).roles;

// Generate valid receipts using actual validation with synthetic equal scores.
// Every arm gets a copy of a deterministic answer, never an actual model result.
export function studySample(entry:ReturnType<typeof studySchedule>[number],specialist?:"researcher"|"analyst") {
  const task = tasks.find(t=>t.id===entry.id)!;
  const input = requestFor(task);
  const {arm} = entry;
  const roles = arm==="chain" ? [...getInternalReportPack(2).roles.slice(0,2),...reviewers] : reviewers;
  const cells = tableCellCandidates(task.table,[chunks]);
  const selected = cells && chooseTableChunks(cells,new Map(chunks.map(c=>[c.id,1])),topK);
  const ordinals = [...new Set([...(selected ?? []),...chunks.map(c=>c.id)])].slice(0,topK).map(Number);
  const sources = roles.flatMap((role,stage)=>ordinals.map((ordinal,i):KnowledgeSource=>{
    const c = chunks[ordinal]!;
    return {marker:"K"+(1+stage*topK+i),stageId:role.id,stageAttempt:1,retrievalId:"test-"+stage,
      createdAt:"test",excerpt:c.content,content:c.content,provenance:{
        projectId:"default",collectionId:"c",collectionName:"C",documentId:"doc",documentName:"study.csv",
        chunkId:c.id,chunkOrdinal:ordinal,sourceUri:null,pageNumber:1,originalSha256:sha(csv),documentSha256:sha(content),
        charStart:c.charStart,charEnd:c.charEnd,chunkSha256:sha(c.content),extraction:{
          profile:"csv-values.v1",reportSha256:sha("test"),extractionRevision:"r1",reviewSha256:null,
          decision:null,emptyPageCount:null,omittedPartsCount:null,features:[],fidelity:"not_assessed"}}};
  }));
  const draft = tableRulesDraft(input,sources)!;
  const context = reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,input,sources,()=>[{...sources[0]!.provenance,content}]);
  const check = validateBusinessReportOutput(JSON.stringify(draft),{...context,
    sourceMarkers:new Set(sources.map(s=>s.marker)),artifactSha256:()=>null});
  const coverage = context.tableEvidence!;
  const waiting = draft.status==="ready";
  const attempts = specialist ? 1 : 0;
  const runId = randomUUID();
  const generations = arm==="rules" ? 0 : specialist ? 3 : roles.length;
  const profiles = roles.map((role,i)=>({
    role:role.id,prompt:sha(role.id==="reviewer" ? businessOutputSystemPrompt(role.systemPrompt,"business-report.v1")
      : role.systemPrompt),definition:sha((arm==="chain" && role.id==="reviewer" ? "single" : arm)+role.id),
    status:waiting || i<roles.length-1 ? "completed" : "failed",attempt:1}));
  return {...entry,window:study.contextWindow,runId,manifestSha256:sha(runId),
    status:waiting ? "waiting_approval" : "failed",elapsedMs:200,stop:null,
    meter:{generations,searches:roles.length,ruleCalls:Number(arm==="rules"),
      inputTokens:100*generations,outputTokens:30*generations,problem:null},
    transfers:specialist ? ["started","completed"].map(phase=>({phase,handoff:1,role:specialist,
      definition:sha("specialist"+specialist)})) : [],
    assigned:attempts,returned:attempts,retries:0,profiles,waiting,verified:true,trajectory:true,matched:true,
    codes:check.codes,...(check.tableCells ? {tableCells:check.tableCells} : {}),outputSha256:check.outputSha256,
    limits:[],coverage:"error" in coverage ? coverage.error : coverage.values.map(c=>c.address),
    hits:sources.map((s,i)=>({marker:s.marker,stage:Math.trunc(i/topK),ordinal:s.provenance.chunkOrdinal,
      sha256:s.provenance.chunkSha256})),
    answer:waiting ? {status:"ready",operation:draft.calculations[0]!.operation,
      operands:draft.calculations[0]!.operands,result:draft.calculations[0]!.result,cells:check.tableCells}
      : {status:"insufficient"},passed:true};
}
