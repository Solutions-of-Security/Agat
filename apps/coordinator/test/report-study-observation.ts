import assert from "node:assert/strict";
import {exactAnswer,preservesNumbers} from "../../../scripts/lib/report-comparison-answer.js";
import {requestFor,sha,type Task} from "../../../scripts/lib/report-comparison-cases.js";
import {models,study} from "../../../scripts/lib/report-profile-study.js";
import {businessOutputSystemPrompt,reportEvidenceContext,TABLE_REPORT_INPUT_CONTRACT,validateBusinessReportOutput,
  type BusinessReport} from "../src/business-contracts.js";
import {extractCsv} from "../src/knowledge-tables.js";
import {getInternalReportPack} from "../src/process-packs.js";
import type {StudyLab,StudyRun} from "./report-study-lab.js";
import {normalizeProcessGraph} from "../src/process-engine.js";
import {renderProcessTemplate} from "../src/process-expressions.js";
import {rulesAdapter,studyGraph} from "./report-study-profiles.js";
import {tableRulesDraft} from "./report-table-rules.js";
import {verifiedTrialSources} from "./report-table-pair.js";
import {trialValidation} from "./report-trial-validation.js";

const chain = getInternalReportPack(2).roles.slice(0,2);
const table = getInternalReportPack(4).roles;
const digest = (s:string)=>/^[a-f0-9]{64}$/.test(s);

// Keep only the observable projection. In particular, a worker failure
// or a blocked answer is never a correct refusal by itself.
export function studyObservation(lab:StudyLab,task:Task,r:StudyRun) {
  const {arm,trace,stages,ids,meter,sources,elapsedMs,stop} = r;
  const input = requestFor(task), {status} = trace.run;
  assert.equal(trace.run.input,input);
  assert.equal(r.inputSha256,sha(input));
  assert.equal(trace.run.id,r.runId);
  assert.equal(trace.truncated,false);
  const {manifestSha256,...manifest} = trace.manifest;
  assert.equal(sha(JSON.stringify(manifest)),manifestSha256);
  assert.equal(manifest.inputSha256,r.inputSha256);
  assert.equal(manifest.runId,r.runId);
  assert.deepEqual(manifest.knowledgeCollectionIds,[lab.collection]);
  assert.equal(trace.artifacts.length,0);
  assert.ok(!trace.events.some(e=>e.data?.kind==="tool_call"),"Tool attempt in the study");
  const pinned = lab.processes.get(arm)!;
  assert.deepEqual(ids,pinned.ids);
  assert.equal(trace.run.process.processId,pinned.id);
  assert.equal(trace.run.process.version,pinned.version);
  const graph = normalizeProcessGraph(studyGraph(arm,ids,lab.collection),new Set(Object.values(ids)));
  assert.deepEqual(lab.store.getProcessVersion(pinned.id,pinned.version)!.graph,graph);
  assert.deepEqual(stages,trace.run.stages.filter(s=>s.kind==="agent"));
  assert.equal(trace.run.stages.length,manifest.stages.length);
  let lastOutput:string|null = null;
  for (const [i,s] of trace.run.stages.entries()) {
    const node = graph.nodes[i+1]!;
    assert.ok(["transform","agent","approval"].includes(node.type));
    assert.equal(s.processNodeId,node.id);
    assert.equal(s.kind,node.type);
    assert.equal(s.input??null,lastOutput);
    assert.equal(manifest.stages[i]!.stageId,s.id);
    assert.equal(manifest.stages[i]!.stageInputSha256,lastOutput===null ? null : sha(lastOutput));
    if (s.kind==="transform" && s.status==="completed") {
      assert.equal(s.output,renderProcessTemplate(node.config.template!,{input,lastOutput}));
    }
    if (i<trace.run.stages.length-1) assert.equal(s.status,"completed");
    lastOutput = s.output;
  }
  const approvals = trace.run.stages.filter(s=>s.processNodeId==="approval");
  assert.ok(!approvals.some(s=>s.status==="completed"));
  const waiting = approvals.length===1 && approvals[0]!.status==="waiting_approval";
  const roles = arm==="chain" ? [...chain,...table] : table;
  assert.ok(stages.length<=roles.length);
  const profiles = stages.map((stage,i)=>{
    const role=roles[i]!, a=stage.agent;
    assert.equal(stage.processNodeId,role.id);
    assert.equal(a.id,ids[role.id as keyof typeof ids]);
    const prompt = role.id==="reviewer" ? businessOutputSystemPrompt(role.systemPrompt,"business-report.v1") : role.systemPrompt;
    const saved = manifest.stages.find(s=>s.stageId===stage.id)!.agent;
    assert.equal(saved.id,a.id);
    assert.equal(saved.definitionVersion,a.definitionVersion);
    assert.equal(saved.systemPrompt,prompt);
    assert.equal(a.promptVersion,sha(prompt));
    assert.equal(saved.promptVersion,a.promptVersion);
    assert.equal(saved.specialists.length,arm==="team" ? 2 : 0);
    for (const [index,specialist] of saved.specialists.entries()) {
      assert.equal(specialist.id,index===0 ? ids.researcher : ids.analyst);
      assert.equal(specialist.model,models[0].name);
      assert.equal(specialist.promptVersion,sha(chain[index]!.systemPrompt));
      assert.equal(specialist.systemPrompt,chain[index]!.systemPrompt);
      assert.ok(digest(specialist.definitionVersion));
    }
    assert.ok(digest(a.definitionVersion));
    assert.equal(a.runtime,arm==="team" ? "langgraph" : "single");
    assert.deepEqual(a.runtimeConfig,arm==="team"
      ? {profile:"specialist_team_v1",stateSchema:"specialist_team_state_v1",maxHandoffs:study.handoffs,
        specialistAgentIds:[ids.researcher,ids.analyst],maxIterations:3}
      : {profile:"tool_loop_v1",maxIterations:3});
    assert.equal(a.model,arm==="rules" ? rulesAdapter : models[0].name);
    assert.ok(!stage.metrics?.toolCalls,"Unexpected tool use");
    return {role:role.id,definition:a.definitionVersion,prompt:a.promptVersion,status:stage.status,attempt:stage.attempt};
  });
  const retries = stages.reduce((sum,s)=>sum+Math.max(0,s.attempt-1),0);
  const events = trace.events.filter(e=>e.type==="worker.log" && e.data?.kind==="agent_handoff");
  for (const event of events) {
    assert.equal(event.stageId,stages[0]?.id);
    assert.ok(event.data?.specialistId===ids.researcher || event.data?.specialistId===ids.analyst);
    const member = manifest.stages.find(s=>s.stageId===event.stageId)!.agent.specialists
      .find(s=>s.id===event.data?.specialistId);
    assert.ok(member);
    assert.equal(event.data.handoff,1);
    assert.equal(event.data.definitionVersion,member.definitionVersion);
  }
  const transfers = events.map(({data})=>({phase:data!.phase,handoff:data!.handoff,
    role:data!.specialistId===ids.researcher ? "researcher" : "analyst",definition:data!.definitionVersion}));
  const assigned = events.filter(e=>e.data?.phase==="started").length;
  const returned = events.filter(e=>e.data?.phase==="completed").length;
  assert.ok(arm==="team" || events.length===0);
  const final = stages.at(-1), terminal = final?.processNodeId==="reviewer";
  const complete = stages.length===roles.length && terminal && stages.slice(0,-1).every(s=>s.status==="completed");
  const verified = stages.length>0 && stages.every(stage => verifiedTrialSources(lab.store.db,lab.collection,lab.document,
    lab.source,"csv",study.collection,sources.filter(s=>s.stageId===stage.id)));
  const calls = arm==="rules" ? meter.generations===0 && meter.ruleCalls===1
    : meter.ruleCalls===0 && meter.generations===(arm==="team" ? (assigned ? 3 : 1) : roles.length);
  const trajectory = complete && !retries && calls && meter.searches===roles.length &&
    assigned===returned && assigned<=study.handoffs && events.length===2*assigned &&
    (!assigned || (events[0]!.data!.phase==="started" && events[1]!.data!.phase==="completed" &&
      events[0]!.data!.specialistId===events[1]!.data!.specialistId));
  const context = reportEvidenceContext(TABLE_REPORT_INPUT_CONTRACT,input,sources,()=>sources.length
    ? [{...sources[0]!.provenance,content:extractCsv(lab.source).content}] : []);
  const sourceMarkers = new Set(sources.map(s=>s.marker));
  const output = terminal ? final.output ?? "" : "";
  const check = validateBusinessReportOutput(output,{...context,sourceMarkers,artifactSha256:()=>null});
  const receipt = trialValidation(trace.events,terminal ? final.id : undefined,check);
  const coverage = context.tableEvidence!;
  const usable = !stop && elapsedMs<=study.timeMs && !meter.problem && trajectory && verified && receipt.matched &&
    meter.inputTokens!==null && meter.outputTokens!==null;
  let answer = null;
  if (usable && terminal && output) {
    if (check.status==="review_required" && check.codes.length===1 && check.codes[0]==="insufficient_evidence" &&
        status==="failed" && final.status==="failed" && !waiting) {
      const raw = JSON.parse(output) as BusinessReport;
      if (raw.status==="insufficient" && !raw.claims.length && !raw.calculations.length &&
          !raw.artifactRefs.length && raw.limitations.length) answer = {status:"insufficient"};
    }
    if (check.status==="validated" && !check.codes.length && check.tableCells && status==="waiting_approval" &&
        final.status==="completed" && waiting && preservesNumbers(output)) {
      const report = JSON.parse(output) as BusinessReport;
      if (report.status==="ready" && report.calculations.length===1) {
        const {operation,operands,result} = report.calculations[0]!;
        answer = {status:"ready",operation,operands,result,cells:check.tableCells};
      }
    }
  }
  if (arm==="rules" && usable) assert.equal(JSON.stringify(tableRulesDraft(input,sources)),output);
  const limits = trace.events.flatMap(e=>e.type==="stage.failed" && typeof e.data?.contextLimit==="string"
    ? [e.data.contextLimit] : []);
  return {runId:r.runId,manifestSha256,status,elapsedMs,stop:stop??null,meter,transfers,assigned,returned,retries,profiles,waiting,verified,trajectory,
    ...receipt,limits,coverage:"error" in coverage ? coverage.error : coverage.values.map(c=>c.address),
    hits:sources.map(s=>({marker:s.marker,stage:stages.findIndex(t=>t.id===s.stageId),
      ordinal:s.provenance.chunkOrdinal,sha256:s.provenance.chunkSha256})),
    answer,passed:exactAnswer(task,answer)};
}
