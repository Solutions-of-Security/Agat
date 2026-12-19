import assert from "node:assert/strict";
import {createServer} from "node:http";
import {test} from "node:test";
import {arms,models,studyCases} from "../../../../scripts/lib/report-profile-study.js";
import {close,listen} from "../helpers/programmatic-access.js";
import {openStudy,studyEnvironment,studyStop} from "../report-study-lab.js";
import {studyObservation} from "../report-study-observation.js";
import {verifiedTrialSources} from "../report-table-pair.js";

test("a temporary worker completes all study paths with isolated accounting and no operator decision",
  {timeout:120_000},async t=>{
  const refusal = JSON.stringify({schemaVersion:"business-report.v1",status:"insufficient",summary:"Нет данных.",
    claims:[],calculations:[],limitations:["Нет данных за период."],artifactRefs:[]});
  let generations = 0, searches = 0;
  let direct:string|undefined;
  const provider = createServer(async (req,res)=>{
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) raw+=part;
    const {messages,input,model} = JSON.parse(raw);
    res.writeHead(200,{"Content-Type":"application/json"});
    if (req.url==="/v1/embeddings") {
      searches++;
      res.end(JSON.stringify({model,data:input.map((_:string,index:number)=>({index,embedding:[1,0]}))}));
      return;
    }
    assert.equal(req.url,"/v1/chat/completions");
    assert.equal(model,models[0].name);
    generations++;
    const systems = messages.filter((m:{role:string})=>m.role==="system");
    const supervisor = systems.find((m:{content:string})=>m.content.includes('"action":"delegate"'));
    let content = refusal;
    if (supervisor) {
      assert.equal(systems.length,1);
      assert.match(supervisor.content,/business-report\.v1/);
      assert.match(supervisor.content,/"action":"finish"/);
      const catalog = JSON.parse(supervisor.content.split("\nКаталог: ").at(-1).split("\n")[0]);
      assert.equal(catalog.length,2);
      content = direct===undefined
        ? JSON.stringify({action:"delegate",specialistId:catalog[0].id,task:"Сверь записи"})
        : JSON.stringify({action:"finish",answer:direct});
    }
    res.end(JSON.stringify({model,choices:[{finish_reason:"stop",message:{role:"assistant",content}}],
      usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}}));
  });
  const url = await listen(provider);
  const lab = await openStudy(t,Number(new URL(url).port)).catch(async e=>{await close(provider);throw e;});
  t.after(()=>close(provider));
  const task = studyCases().tasks[0]!;
  assert.equal(process.env.NO_PROXY,"*");
  assert.equal(process.env.no_proxy,"*");
  assert.equal(searches,lab.setup.indexRequests);
  for (const arm of arms) {
    const r = await lab.run(arm,task);
    assert.equal(r.stop,undefined);
    assert.equal(r.trace.run.status,"failed",arm);
    assert.equal(r.meter.problem,null,arm);
    const n = arm==="chain" ? 3 : 1;
    assert.equal(r.stages.length,n,arm);
    assert.equal(r.sources.length,3*n,arm);
    assert.equal(r.meter.searches,n);
    for (const stage of r.stages) {
      assert.ok(verifiedTrialSources(lab.store.db,lab.collection,lab.document,lab.source,"csv",
        {chunkSize:400,chunkOverlap:80,topK:3},r.sources.filter(s=>s.stageId===stage.id)));
    }
    assert.equal(r.meter.generations,arm==="rules" ? 0 : arm==="single" ? 1 : 3,arm);
    assert.equal(r.meter.ruleCalls,arm==="rules" ? 1 : 0);
    assert.equal(r.meter.inputTokens,100*r.meter.generations);
    assert.equal(r.meter.outputTokens,30*r.meter.generations);
    const transfers = r.trace.events.filter(e=>e.type==="worker.log" && e.data?.kind==="agent_handoff");
    assert.deepEqual(transfers.map(e=>[e.data?.specialistId,e.data?.phase]),arm==="team"
      ? [[r.ids.researcher,"started"],[r.ids.researcher,"completed"]] : []);
    const outcome = studyObservation(lab,task,r);
    assert.ok(outcome.matched && outcome.trajectory && outcome.verified && outcome.passed,JSON.stringify(outcome));
    assert.equal(outcome.assigned,arm==="team" ? 1 : 0);
    assert.equal(outcome.returned,outcome.assigned);
    assert.deepEqual(outcome.transfers.map(x=>x.role),arm==="team" ? ["researcher","researcher"] : []);
    assert.deepEqual(outcome.answer,{status:"insufficient"});
    const other = structuredClone(r);
    other.trace.run.process.version++;
    assert.throws(()=>studyObservation(lab,task,other));
    const tool = structuredClone(r);
    tool.trace.events.push({type:"worker.log",stageId:r.stages[0]!.id,data:{kind:"tool_call",phase:"started"}});
    assert.throws(()=>studyObservation(lab,task,tool));
    if (arm==="chain") {
      const broken = structuredClone(r);
      broken.trace.run.stages.at(-2)!.output = "Missing earlier result";
      assert.throws(()=>studyObservation(lab,task,broken));
    }
    if (arm==="team") for (const patch of [{handoff:2},{definitionVersion:"0".repeat(64)}]) {
      const altered = structuredClone(r);
      Object.assign(altered.trace.events.find(e=>e.data?.kind==="agent_handoff")!.data!,patch);
      assert.throws(()=>studyObservation(lab,task,altered));
    }
    const receipts = r.trace.events.filter(e=>e.type==="business.output.validated");
    assert.equal(receipts.length,1,arm);
    assert.deepEqual(receipts[0]!.data?.codes,["insufficient_evidence"]);
  }
  assert.equal(generations,7);
  assert.equal(searches,lab.setup.indexRequests+6);
  for (const [value,code] of [[refusal,"insufficient_evidence"],['{"status":',"invalid_json"]] as const) {
    direct = value;
    const r = await lab.run("team",task);
    const outcome = studyObservation(lab,task,r);
    assert.equal(r.stop,undefined);
    assert.equal(r.meter.problem,null);
    assert.equal(r.meter.generations,1);
    assert.equal(r.meter.searches,1);
    assert.equal(r.stages[0]!.output,value);
    assert.ok(outcome.matched && outcome.trajectory && outcome.verified);
    assert.equal(outcome.retries,0);
    assert.deepEqual(outcome.transfers,[]);
    assert.deepEqual(outcome.codes,[code]);
    assert.equal(outcome.passed,value===refusal);
    assert.equal(outcome.status,"failed");
    assert.equal(outcome.waiting,false);
  }
  assert.equal(generations,9);
  assert.equal(searches,lab.setup.indexRequests+8);
  const result = await lab.run("rules",studyCases().tasks[1]!);
  assert.equal(result.trace.run.status,"waiting_approval");
  assert.equal(result.meter.generations,0);
  assert.equal(result.meter.problem,null);
  const task2 = studyCases().tasks[1]!;
  const ready = studyObservation(lab,task2,result);
  assert.equal(ready.passed,true);
  assert.equal(ready.answer?.status,"ready");
  assert.equal(studyObservation(lab,task2,{...result,sources:result.sources.slice(0,1)}).passed,false);
  assert.equal(studyObservation(lab,task2,{...result,elapsedMs:300_001}).passed,false);
  assert.equal(studyObservation(lab,task2,{...result,meter:{...result.meter,problem:"timeout"}}).passed,false);
  assert.throws(()=>studyObservation(lab,task,result));
  assert.equal(lab.store.getRun(result.runId)!.status,"cancelled");
  assert.equal(lab.store.getProcessPackInstallation("internal-report"),null);
});

test("the study child receives only local configuration and a disposable home",()=>{
  const env = studyEnvironment("/local","/runtime","enroll","local");
  assert.deepEqual(Object.keys(env).sort(),["PATH","HOME","TMPDIR","TEMP","TMP","LANG","NO_PROXY",
    "AGAT_REPORT_CONTROL","AGAT_ENROLLMENT_TOKEN","AGAT_MODEL_API_KEY"].sort());
  assert.equal(env.HOME,"/local");
  assert.equal(env.AGAT_REPORT_CONTROL,"monitor-v1");
});

test("a decision reached during the last poll is observed before cancellation",async()=>{
  for (const offset of [-12,0,4,null]) {
    let clock = 299980, cancelled = false;
    const end = await studyStop(0,0,{
      read:()=>offset!=null && clock>=300000+offset
        ? {status:"waiting_approval",updated_at:new Date(300000+offset).toISOString()}
        : {status:"running",updated_at:new Date(clock).toISOString()},
      cancel:()=>{cancelled=true;},running:()=>true,
    },()=>clock,async ms=>{clock+=ms+6;});
    assert.equal(cancelled,offset===null);
    assert.equal(end.stop,offset===null || offset>0 ? "wait_timeout" : undefined);
    if (offset!==null) assert.equal(end.elapsedMs,300000+offset);
  }
});
