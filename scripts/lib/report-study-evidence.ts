import assert from "node:assert/strict";
import {reportEvidenceContext,TABLE_REPORT_INPUT_CONTRACT,validateBusinessReportOutput}
  from "../../apps/coordinator/src/business-contracts.js";
import {embeddingChunkByteLimit} from "../../apps/coordinator/src/knowledge.js";
import {chunkTabularKnowledgeText,extractCsv} from "../../apps/coordinator/src/knowledge-tables.js";
import type {KnowledgeSource} from "../../apps/coordinator/src/types.js";
import {tableRulesDraft} from "../../apps/coordinator/test/report-table-rules.js";
import {requestFor,sha,type Task} from "./report-comparison-cases.js";
import {study,studyCases} from "./report-profile-study.js";
import {duration,fields} from "./report-trial-checks.js";

const {csv,sourceSha256} = studyCases();
const {content} = extractCsv(Buffer.from(csv));
const extracted = sha(content);
const {chunkSize,chunkOverlap,topK} = study.collection;
const chunks = chunkTabularKnowledgeText(content,chunkSize,chunkOverlap,embeddingChunkByteLimit("embeddinggemma"));

// Rebuild only the selected cells of this fixed CSV. A retry may leave gaps
// before a stage's surviving markers, but not inside a retrieval. Neither
// the supplied hit hash nor the recorded answer is used as a source.
export function replayStudyEvidence(task:Task,hits:unknown,attempts:readonly number[],searches:number,verified:boolean) {
  assert.ok(Array.isArray(hits) && hits.length<=topK*searches);
  const seen = attempts.map(()=>new Set<number>());
  let priorStage = -1, priorMarker = 0;
  const sources = hits.map((hit):KnowledgeSource=>{
    fields(hit,["marker","stage","ordinal","sha256"]);
    const stage = duration(hit.stage), ordinal = duration(hit.ordinal), marker = hit.marker;
    const selected = seen[stage], chunk = chunks[ordinal];
    assert.ok(stage>=priorStage && selected && chunk && selected.size<topK && !selected.has(ordinal));
    assert.ok(typeof marker==="string" && /^K[1-9][0-9]*$/.test(marker));
    const number = Number(marker.slice(1));
    const offset = number-priorMarker-1;
    assert.ok(number<=searches*topK && offset>=0);
    if (stage===priorStage) assert.equal(offset,0);
    else assert.ok(offset<=(attempts[stage]!-1)*topK && offset%topK===0);
    assert.equal(hit.sha256,sha(chunk.content));
    selected.add(ordinal);
    priorMarker=number;
    priorStage=stage;
    return {marker,stageId:String(stage),stageAttempt:attempts[stage]!,retrievalId:"query-"+stage,
      createdAt:"replay",excerpt:chunk.content,content:chunk.content,provenance:{
        projectId:"default",collectionId:"study",collectionName:"Districts",documentId:"replay",documentName:"study.csv",
        chunkId:String(ordinal),chunkOrdinal:ordinal,pageNumber:1,sourceUri:null,
        originalSha256:sourceSha256,documentSha256:extracted,chunkSha256:hit.sha256,
        charStart:chunk.charStart,charEnd:chunk.charEnd,extraction:{
          profile:"csv-values.v1",reportSha256:sha("replay"),extractionRevision:"replay",
          reviewSha256:null,decision:null,emptyPageCount:null,omittedPartsCount:null,features:[],fidelity:"not_assessed"}}};
  });
  if (verified) assert.ok(seen.length && seen.every(group=>group.size===topK));
  const input = requestFor(task);
  const contextFor = (part:KnowledgeSource[])=>reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,input,part,
    ()=>part.length ? [{...part[0]!.provenance,content}] : []);
  const context = contextFor(sources);
  const coverage = context.tableEvidence!;
  const stagesWithBothCells = attempts.map((_,i)=>
    "values" in contextFor(sources.filter(s=>s.stageId===String(i))).tableEvidence!);
  const cells = "error" in coverage ? coverage.error : coverage.values.map(c=>c.address);
  if (Array.isArray(cells)) assert.deepEqual(cells,task.cells);
  const validate = (output:string)=>validateBusinessReportOutput(output,{...context,
    sourceMarkers:new Set(sources.map(s=>s.marker)),artifactSha256:()=>null});
  const fragments = sources.map(source=>({marker:source.marker,content:source.content!}));
  return {cells,stagesWithBothCells,fragments,validate,rule(){
    const draft = tableRulesDraft(input,sources);
    if (!draft) return null;
    const check = validate(JSON.stringify(draft));
    const calc = draft.calculations[0];
    const answer = check.codes[0]==="insufficient_evidence" && draft.status==="insufficient"
      ? {status:"insufficient"} : check.status==="validated" && calc && check.tableCells
        ? {status:"ready",operation:calc.operation,operands:calc.operands,result:calc.result,cells:check.tableCells} : null;
    return {outputSha256:check.outputSha256,codes:check.codes,answer};
  }};
}
