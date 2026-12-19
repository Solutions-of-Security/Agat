import assert from "node:assert/strict";
import {businessOutputSystemPrompt} from "../../apps/coordinator/src/business-contracts.js";
import {isWorkerContextLimit} from "../../apps/coordinator/src/context-limits.js";
import {getInternalReportPack} from "../../apps/coordinator/src/process-packs.js";
import {exactAnswer} from "./report-comparison-answer.js";
import {requestFor,sha,type Task} from "./report-comparison-cases.js";
import {study,type Arm} from "./report-profile-study.js";
import {replayStudyEvidence} from "./report-study-evidence.js";
import {checkedArithmetic,checkTrialReceipt,digest,duration,fields,uuid} from "./report-trial-checks.js";

type Row = Record<string,unknown>;
const table = getInternalReportPack(4).roles;
const chain = [...getInternalReportPack(2).roles.slice(0,2),...table];

function choice<T extends string|null>(v:unknown,options:readonly T[]):T {
  assert.ok(options.includes(v as T));
  return v as T;
}

function readMeter(value:unknown,arm:Arm) {
  const meter = value as Row;
  fields(meter,["generations","searches","ruleCalls","inputTokens","outputTokens","problem"]);
  const searches = duration(meter.searches), generations = duration(meter.generations);
  const ruleCalls = duration(meter.ruleCalls);
  const problem = choice(meter.problem,["budget","provider","usage","unsupported","timeout",null]);
  assert.ok(generations<=study.calls && searches<=study.embeddingRequests);
  assert.ok(arm==="rules" ? generations===0 && ruleCalls<=1 : !ruleCalls && problem!=="unsupported");
  if (generations || ruleCalls) assert.ok(searches>0);
  if (problem==="unsupported") assert.equal(ruleCalls,1);
  const inputTokens = meter.inputTokens===null ? null : duration(meter.inputTokens);
  const outputTokens = meter.outputTokens===null ? null : duration(meter.outputTokens);
  if (problem==="usage") assert.ok(inputTokens===null && outputTokens===null);
  if (inputTokens===null || outputTokens===null) {
    assert.ok(inputTokens===outputTokens && generations>0 &&
      (problem==="usage" || problem==="provider" || problem==="timeout"));
  } else if (!generations) {
    assert.ok(!inputTokens && !outputTokens);
  } else if (problem!=="budget") {
    // The fixed worker reserves a full completion before dispatch. A short
    // answer cannot retroactively enlarge the input budget.
    assert.ok(inputTokens<=(study.contextWindow-study.maxOutputTokens)*generations);
    assert.ok(outputTokens<=study.maxOutputTokens*generations);
  }
  return {searches,generations,ruleCalls,inputTokens,outputTokens,problem};
}

function readRoles(row:Row,arm:Arm,meter:ReturnType<typeof readMeter>) {
  const roles = arm==="chain" ? chain : table;
  assert.ok(Array.isArray(row.profiles) && row.profiles.length<=roles.length);
  const profiles = row.profiles.map((p:Row,i:number)=>{
    const expected = roles[i]!;
    fields(p,["role","definition","prompt","status","attempt"]);
    assert.equal(p.role,expected.id);
    const text = expected.id==="reviewer" ? businessOutputSystemPrompt(expected.systemPrompt,"business-report.v1")
      : expected.systemPrompt;
    assert.equal(p.prompt,sha(text));
    assert.ok(digest(p.definition));
    const attempt = duration(p.attempt);
    const status = choice(p.status,["completed","failed","cancelled"]);
    assert.ok(attempt<=3 && (attempt>0 || status==="cancelled"));
    return {role:expected.id,definition:p.definition,attempt,status};
  });
  assert.ok(profiles.slice(0,-1).every(p=>p.status==="completed"));
  const retries = profiles.reduce((n,p)=>n+Math.max(0,p.attempt-1),0);
  assert.equal(row.retries,retries);
  assert.ok(Array.isArray(row.transfers) && (!row.transfers.length || (arm==="team" && profiles.length===1)));
  const transfers = row.transfers.map((t:Row)=>{
    fields(t,["role","definition","phase","handoff"]);
    assert.equal(t.handoff,1);
    assert.ok(digest(t.definition));
    return {definition:t.definition,role:choice(t.role,["researcher","analyst"]),
      phase:choice(t.phase,["started","completed","failed"])};
  });
  // A worker event can be missing. Even granting that, all events have to
  // fit at most one delegation per lease, with an unchanged specialist.
  let leases = 0;
  for (let i=0;i<transfers.length;i++) {
    const first = transfers[i]!, next = transfers[i+1];
    leases++;
    if (first.phase==="started" && next && next.phase!=="started" &&
        first.role===next.role && first.definition===next.definition) i++;
  }
  assert.ok(leases<=(profiles[0]?.attempt ?? 0) && leases<=meter.generations);
  const assigned = transfers.filter(t=>t.phase==="started").length;
  const returned = transfers.filter(t=>t.phase==="completed").length;
  assert.equal(row.assigned,assigned);
  assert.equal(row.returned,returned);
  // Missing worker events can conceal a call, never create an output
  // without one. Count the reviewer only once when it also has a receipt.
  if (arm!=="rules") {
    const completed = profiles.filter(p=>p.status==="completed" || (p.role==="reviewer" && !row.noReceipt)).length;
    assert.ok(meter.generations>=completed+leases+returned && meter.searches>=completed);
  }
  const calls = arm==="rules" ? meter.ruleCalls===1 : meter.generations===(arm==="team" ? (assigned ? 3 : 1) : roles.length);
  const complete = profiles.length===roles.length;
  const trajectory = complete && !retries && calls && meter.searches===roles.length &&
    assigned===returned && assigned<=study.handoffs && transfers.length===2*assigned &&
    (!assigned || (transfers[0]!.phase==="started" && transfers[1]!.phase==="completed" &&
      transfers[0]!.role===transfers[1]!.role && transfers[0]!.definition===transfers[1]!.definition));
  assert.equal(row.trajectory,trajectory);
  return {profiles,retries,transfers,assigned,returned,trajectory,complete};
}

// This validates the observable projection. The checks cannot recreate a
// model's text, prove that an event occurred or authenticate a local file.
export function replayStudyTrial(value:unknown,task:Task,arm:Arm) {
  const row = value as Row;
  fields(row,["id","trial","position","arm","inputSha256","window","runId","manifestSha256",
    "status","elapsedMs","stop","meter","transfers","assigned","returned","retries","profiles","waiting","verified",
    "trajectory","matched","codes","limits","coverage","hits","answer","passed"],
    ["noReceipt","contextLimit","tableCells","schemaIssue","outputSha256"]);
  assert.equal(row.id,task.id);
  assert.equal(row.arm,arm);
  assert.equal(row.inputSha256,sha(requestFor(task)));
  assert.equal(row.window,study.contextWindow);
  const trial = duration(row.trial), position = duration(row.position);
  assert.ok(trial>=1 && trial<=study.repetitions && position>=1 && position<=study.arms.length);
  assert.ok(uuid(row.runId) && digest(row.manifestSha256));
  const status = choice(row.status,["waiting_approval","failed","cancelled"]);
  const stop = choice(row.stop,[null,"wait_timeout","worker_exited"]);
  const elapsedMs = duration(row.elapsedMs);
  const meter = readMeter(row.meter,arm);
  if (elapsedMs>study.timeMs) assert.ok(stop==="wait_timeout" && meter.problem);
  if (stop==="wait_timeout") assert.ok(elapsedMs>=study.timeMs);
  if (status==="cancelled") assert.ok(stop);
  assert.equal(row.waiting,status==="waiting_approval");
  assert.ok(typeof row.verified==="boolean" && typeof row.matched==="boolean");
  assert.ok(Array.isArray(row.limits) && row.limits.length<=1 && row.limits.every(isWorkerContextLimit));
  if (row.contextLimit!==undefined) assert.ok(isWorkerContextLimit(row.contextLimit) && row.limits.includes(row.contextLimit));
  const roles = readRoles(row,arm,meter);
  const evidence = replayStudyEvidence(task,row.hits,roles.profiles.map(p=>p.attempt),meter.searches,row.verified);
  assert.deepEqual(row.coverage,evidence.cells);
  checkTrialReceipt(row,task);
  const last = roles.profiles.at(-1), code = row.codes[0] ?? null;
  if (row.waiting) assert.ok(roles.complete && last!.status==="completed" && !row.noReceipt);
  if (row.limits.length) {
    assert.ok(status==="failed" && last?.status==="failed" && row.noReceipt);
    assert.equal(row.contextLimit,roles.complete ? row.limits[0] : undefined);
  }
  if (!row.noReceipt) {
    assert.ok(roles.complete && meter.inputTokens!==null && meter.outputTokens!==null);
    // After the first blocked request the meter refuses all subsequent
    // requests. The deadline can still pass after the final reply.
    assert.ok(!meter.problem || (meter.problem==="timeout" && elapsedMs>study.timeMs));
    if (!code) {
      assert.ok(row.tableCells && Array.isArray(evidence.cells));
      assert.deepEqual(row.tableCells,evidence.cells);
    } else if (["table_evidence_missing","table_coverage_incomplete","table_evidence_ambiguous"].includes(code)) {
      assert.equal(code,evidence.cells);
    } else if (code==="table_calculation_mismatch" || code==="table_citation_mismatch") {
      assert.ok(Array.isArray(evidence.cells));
    }
    if (row.matched) {
      assert.equal(status,code ? "failed" : "waiting_approval");
      assert.equal(last!.status,code ? "failed" : "completed");
    }
  }
  const usable = !stop && !meter.problem && roles.trajectory && row.verified && row.matched &&
    meter.inputTokens!==null && meter.outputTokens!==null;
  if (!usable || (code && code!=="insufficient_evidence")) assert.equal(row.answer,null);
  else if (code==="insufficient_evidence") assert.deepEqual(row.answer,{status:"insufficient"});
  else if (row.answer!==null) {
    // A receipt admits small rounding differences. Scoring requires an
    // exact result, and a lost JSON literal can leave the projection null.
    const {status:state,cells,...arithmetic} = row.answer as Row;
    assert.equal(state,"ready");
    assert.deepEqual(cells,evidence.cells);
    checkedArithmetic(task,arithmetic);
  }
  if (arm==="rules") {
    const draft = evidence.rule();
    if (meter.problem==="unsupported" && !roles.retries) assert.equal(draft,null);
    if (!row.noReceipt) {
      assert.ok(meter.ruleCalls===1 && draft && meter.problem!=="unsupported");
      assert.equal(row.outputSha256,draft.outputSha256);
      assert.deepEqual(row.codes,draft.codes);
      if (usable) assert.deepEqual(row.answer,draft.answer);
    }
  }
  const passed = exactAnswer(task,row.answer);
  assert.equal(row.passed,passed);
  if (passed) {
    assert.ok(usable && !row.limits.length);
    if (arm!=="rules") assert.ok(meter.inputTokens!>0 && meter.outputTokens!>0);
  }
  return {id:task.id,trial,position,arm,runId:row.runId,manifestSha256:row.manifestSha256,
    status,elapsedMs,stop,meter,...roles,verified:row.verified,matched:row.matched,noReceipt:!!row.noReceipt,
    coverage:evidence.cells,stagesWithBothCells:evidence.stagesWithBothCells,limits:row.limits,code,passed};
}
export type StudyTrial = ReturnType<typeof replayStudyTrial>;
