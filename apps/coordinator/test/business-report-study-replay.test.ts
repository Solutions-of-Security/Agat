import assert from "node:assert/strict";
import {test} from "node:test";
import {sha} from "../../../scripts/lib/report-comparison-cases.js";
import {study,studyCases,studySchedule,type Arm} from "../../../scripts/lib/report-profile-study.js";
import {replayStudyTrial} from "../../../scripts/lib/report-study-trial.js";
import {studySample} from "./report-study-replay-fixture.js";

const {tasks} = studyCases(), schedule = studySchedule(tasks);
function sample(arm:Arm,i=1) {
  const task = tasks[i]!;
  const entry = schedule.find(t=>t.id===task.id && t.arm===arm)!;
  const row = studySample(entry,arm==="team" ? "researcher" : undefined);
  return {row,read:(patch:Record<string,unknown>)=>replayStudyTrial({...row,...patch},task,arm)};
}

test("all four profiles reconstruct cells or explicit refusals across the complete schedule",()=>{
  const counts = new Map<Arm,number>();
  for (const entry of schedule) {
    const task = tasks.find(t=>t.id===entry.id)!;
    const specialist = entry.arm==="team" ? ([undefined,"researcher","analyst"] as const)[entry.trial-1] : undefined;
    const row = studySample(entry,specialist);
    const result = replayStudyTrial(row,task,entry.arm);
    assert.equal(result.passed,true);
    assert.deepEqual(result.coverage,task.cells ?? "table_evidence_missing");
    assert.equal(result.assigned,Number(!!specialist));
    counts.set(entry.arm,(counts.get(entry.arm) ?? 0)+1);
  }
  assert.deepEqual(study.arms.map(a=>counts.get(a)),[120,120,120,120]);
});

test("an attempt binds the current retrievals, role prompts and both handoff events",()=>{
  const {row,read} = sample("chain");
  for (const [index,patch] of [[0,{ordinal:300}],[0,{sha256:sha("wrong")}],[1,{stage:2}],[3,{marker:"K2"}],
    [8,{marker:"K10"}],[6,{...row.hits[7],marker:"K7"}]] as const) {
    assert.throws(()=>read({hits:row.hits.map((h,i)=>i===index ? {...h,...patch} : h)}));
  }
  for (const patch of [{hits:row.hits.slice(0,-1)},{profiles:row.profiles.slice(1)},{profiles:row.profiles.slice().reverse()},
    {profiles:row.profiles.map((p,i)=>i===1 ? {...p,prompt:sha("other")} : p)},{verified:false},{matched:false},
    {retries:1},{trajectory:false},{limits:["model_output"]},{waiting:false},{status:"completed"},{unrecognized:42},
    {tableCells:row.tableCells!.slice().reverse()},{coverage:"table_coverage_incomplete"},{passed:false}]) {
    assert.throws(()=>read(patch));
  }
  const team = sample("team");
  const [start,done] = team.row.transfers;
  for (const transfers of [[done,start],[start],[start,{...done,role:"analyst"}],
    [start,{...done,definition:sha("new")}],[{...start,handoff:2},done]]) {
    assert.throws(()=>team.read({transfers}));
  }
  assert.throws(()=>read({transfers:team.row.transfers}));
});

test("budget, units, output projection and the independent rule receipt must agree",()=>{
  const {row,read} = sample("single");
  const {meter,answer} = row;
  const inputLimit = study.contextWindow-study.maxOutputTokens;
  assert.equal(read({meter:{...meter,inputTokens:inputLimit}}).passed,true);
  for (const patch of [{inputTokens:inputLimit+1},{inputTokens:30000},{inputTokens:32768},{outputTokens:4097},{inputTokens:null},{outputTokens:-1},
    {generations:4},{generations:0},{ruleCalls:1},{searches:4},{searches:0},{problem:"budget"},{extra:15}]) {
    assert.throws(()=>read({meter:{...meter,...patch}}));
  }
  assert.equal(read({elapsedMs:study.timeMs}).passed,true);
  assert.throws(()=>read({elapsedMs:study.timeMs+1}));
  assert.throws(()=>read({stop:"wait_timeout"}));
  const late = read({elapsedMs:study.timeMs+1,stop:"wait_timeout",meter:{...meter,problem:"timeout"},
    passed:false,answer:null});
  assert.equal(late.passed,false);
  for (const change of [{operands:answer.operands!.slice().reverse()},{cells:["C1","C2"]},{operation:"ratio"},
    {result:answer.result!+1},{other:1}]) assert.throws(()=>read({answer:{...answer,...change},passed:false}));
  assert.equal(read({answer:{...answer,result:answer.result!+1e-10},passed:false}).passed,false);
  const rule = sample("rules");
  assert.throws(()=>rule.read({outputSha256:sha("substitute")}));
  assert.throws(()=>rule.read({meter:{...rule.row.meter,inputTokens:1}}));
  assert.throws(()=>rule.read({answer:null,passed:false}));
  const missing = sample("chain",0);
  assert.throws(()=>missing.read({answer:null,passed:false}));
  assert.throws(()=>missing.read({answer:{status:"insufficient",calculation:1}}));
});

test("the last retry may have fresh markers but cannot earn a successful attempt",()=>{
  const {row,read} = sample("team",0);
  const failure = {meter:{...row.meter,searches:3},retries:2,profiles:[{...row.profiles[0],attempt:3}],
    transfers:[],assigned:0,returned:0,trajectory:false,matched:false,noReceipt:true,codes:[],
    hits:row.hits.map((h,i)=>({...h,marker:"K"+(7+i)})),answer:null,passed:false};
  const stale = {...row,...failure};
  const {outputSha256,...withoutReceipt} = stale;
  assert.equal(replayStudyTrial(withoutReceipt,tasks[0]!,"team").passed,false);
  assert.throws(()=>read(failure));
  assert.throws(()=>replayStudyTrial({...withoutReceipt,passed:true},tasks[0]!,"team"));
  assert.throws(()=>replayStudyTrial({...withoutReceipt,profiles:row.profiles,retries:0},tasks[0]!,"team"));
});

test("unknown usage, terminal limits and cancelled attempts preserve only feasible observations",()=>{
  const {row,read} = sample("team");
  const failed = {status:"failed",profiles:[{...row.profiles[0],status:"failed"}],
    waiting:false,noReceipt:true,codes:[],matched:false,answer:null,passed:false};
  const {tableCells,outputSha256,...withoutReceipt} = {...row,...failed};
  const check = (patch:Record<string,unknown>) => replayStudyTrial({...withoutReceipt,...patch},tasks[1]!,"team");
  assert.equal(check({limits:["model_output"],contextLimit:"model_output"}).passed,false);
  for (const patch of [{limits:["model_output"]},{limits:["model_output","model_output"],contextLimit:"model_output"},
    {profiles:[],hits:[],verified:false,trajectory:false,transfers:[],assigned:0,returned:0,status:"waiting_approval",waiting:true},
    {profiles:[{...row.profiles[0],attempt:77}],retries:76,trajectory:false},
    {transfers:[...row.transfers,...row.transfers],assigned:2,returned:2,trajectory:false},
    {transfers:[...row.transfers].reverse(),trajectory:false}]) assert.throws(()=>check(patch));
  const noTokens = {...row.meter,inputTokens:null,outputTokens:null};
  assert.equal(check({meter:{...noTokens,problem:"usage"}}).passed,false);
  assert.throws(()=>check({meter:{...noTokens,problem:"budget"}}));
  assert.throws(()=>check({meter:{...row.meter,problem:"usage"}}));
  assert.throws(()=>read({...failed,limits:["model_input"]}));
});

test("the rule output remains verifiable past the deadline",()=>{
  const {row,read} = sample("rules");
  const late = {stop:"wait_timeout",elapsedMs:study.timeMs+1,meter:{...row.meter,problem:"timeout"},
    answer:null,passed:false};
  assert.equal(read(late).passed,false);
  assert.throws(()=>read({...late,outputSha256:sha("invented")}));
  assert.throws(()=>read({...late,meter:{...late.meter,ruleCalls:0},trajectory:false}));
  const {outputSha256,tableCells,...noReceipt} = row;
  assert.throws(()=>replayStudyTrial({...noReceipt,status:"failed",profiles:[{...row.profiles[0],status:"failed"}],
    waiting:false,matched:false,noReceipt:true,passed:false,answer:null,
    meter:{...row.meter,problem:"unsupported"}},tasks[1]!,"rules"));
});

test("combined coverage is separate from evidence available to one chain stage",()=>{
  const {row,read} = sample("chain");
  const other = sample("chain",21).row;
  const mixed = row.hits.map((h,i)=>h.stage===2 ? other.hits[i]! : h);
  const result = read({hits:mixed});
  assert.equal(result.passed,true);
  assert.deepEqual(result.stagesWithBothCells,[true,true,false]);
  assert.throws(()=>read({hits:other.hits}));
});

test("a completed role and a recorded delegation require enough successful calls even with no score",()=>{
  for (const arm of ["single","chain","team"] as const) {
    const {row,read} = sample(arm);
    const unscored = {trajectory:false,answer:null,passed:false};
    const calls = arm==="team" ? 2 : 0;
    assert.throws(()=>read({...unscored,meter:{...row.meter,generations:calls,inputTokens:0,outputTokens:0}}));
    assert.throws(()=>read({answer:null,passed:false,meter:{...row.meter,inputTokens:null,outputTokens:null,problem:"usage"}}));
  }
});
