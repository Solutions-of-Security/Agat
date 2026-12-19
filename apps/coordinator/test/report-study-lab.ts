import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {TestContext} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {requestFor,sha,type Task} from "../../../scripts/lib/report-comparison-cases.js";
import {models,study,studyCases,type Arm} from "../../../scripts/lib/report-profile-study.js";
import {reportPilot} from "../../../scripts/report-pilot.js";
import {readSecret} from "../../../scripts/lib/report-pilot-profile.js";
import {AgatApiClient} from "../src/api-client.js";
import {loadConfig} from "../src/config.js";
import type {AgentExecutionSnapshot} from "../src/types.js";
import {AgatStore} from "../src/database.js";
import {KNOWLEDGE_CSV_MEDIA_TYPE} from "../src/knowledge-tables.js";
import {sourcesForAttempts} from "../src/knowledge-attempts.js";
import {createCoordinatorServer} from "../src/server.js";
import {close,listen} from "./helpers/programmatic-access.js";
import {studyMeter} from "./report-study-meter.js";
import {prepareStudy,rulesAdapter} from "./report-study-profiles.js";
import type {TrialEvent} from "./report-trial-validation.js";

export interface StudyStage {
  id:string; kind:string; processNodeId:string; status:string; attempt:number; input:string|null; output:string;
  metrics?:Record<string,unknown>;
  agent:{id:string; model:string; promptVersion:string; definitionVersion:string; runtime:string;
    runtimeConfig:{profile:string}};
}
interface Trace {
  truncated:boolean;
  manifest:{runId:string;inputSha256:string;manifestSha256:string;knowledgeCollectionIds:string[];stages:{stageId:string;agent:AgentExecutionSnapshot;stageInputSha256:string|null}[]};
  run:{id:string;input:string;status:string;process:{processId:string;version:number;instanceId:string};stages:StudyStage[]};
  events:(TrialEvent & {data?:{kind?:string;phase?:string;specialistId?:string;handoff?:number;definitionVersion?:string;contextLimit?:unknown}})[];
  artifacts:{kind:string}[];
}
const root = fileURLToPath(new URL("../../../",import.meta.url));

// Do not pass the developer's home, provider settings, cloud credentials,
// telemetry or tracing preferences to the study worker.
export function studyEnvironment(dir:string,path:string|undefined,enrollment:string,localKey:string) {
  return {PATH:path,HOME:dir,TMPDIR:dir,TEMP:dir,TMP:dir,LANG:"en_US.UTF-8",NO_PROXY:"*",
    AGAT_REPORT_CONTROL:"monitor-v1",AGAT_ENROLLMENT_TOKEN:enrollment,AGAT_MODEL_API_KEY:localKey};
}

export async function studyStop(start:number,wallStart:number,control:{
  read:()=>{status:string;updated_at:string};
  running:()=>boolean; cancel:()=>void;
},now=()=>performance.now(),pause:(ms:number)=>Promise<unknown>=delay) {
  for (;;) {
    const state = control.read();
    const elapsed = Math.max(0,Math.ceil(now()-start));
    if (["failed","cancelled","completed","waiting_approval"].includes(state.status)) {
      // At the deadline, read the final persisted status before cancelling.
      // The observation can follow the transition by up to one poll period.
      const duration = Date.parse(state.updated_at)-wallStart;
      const elapsedMs = Number.isSafeInteger(duration) && duration>=0 && duration<=elapsed+1
        ? duration : elapsed;
      return {elapsedMs,stop:elapsedMs>study.timeMs ? "wait_timeout" as const : undefined};
    }
    if (!control.running() || elapsed>=study.timeMs) {
      control.cancel();
      return {elapsedMs:elapsed,stop:elapsed>=study.timeMs ? "wait_timeout" as const : "worker_exited" as const};
    }
    await pause(Math.min(200,study.timeMs-elapsed));
  }
}

// For serial use in one isolated node:test process. Temporary credentials,
// database, embedded index and processes stay within this run.
export async function openStudy(t:TestContext,port:number,preflight?:()=>Promise<void>) {
  const started = performance.now();
  const {tasks,csv,sourceSha256} = studyCases();
  const gate = studyMeter(port);
  const previous = {...process.env};
  const dir = await mkdtemp(join(tmpdir(),"agat-profile-study-"));
  const profile = join(dir,"profile"), vault = join(profile,"vault");
  let child:ReturnType<typeof spawn>|undefined, db:AgatStore|undefined;
  let coordinator:ReturnType<typeof createCoordinatorServer>|undefined;
  t.after(async()=>{
    try {
      if (child?.pid && child.exitCode===null && child.signalCode===null) {
        const ended = once(child,"exit");
        child.kill("SIGTERM");
        const timer = setTimeout(()=>child?.kill("SIGKILL"),4000);
        try { await ended; } finally { clearTimeout(timer); }
      }
      if (gate.server.listening) await close(gate.server);
      if (coordinator?.listening) await close(coordinator);
      db?.close();
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
      Object.assign(process.env,previous);
      await rm(dir,{recursive:true,force:true});
    }
  });
  for (const name of Object.keys(previous)) {
    if (/^(?:AGAT_|OTEL_|LANGSMITH_|LANGCHAIN_|(?:https?|all)_proxy$)/i.test(name)) delete process.env[name];
  }
  // Node can cache the proxy agent at startup, before this disposable
  // process cleared the inherited settings. Keep loopback traffic local.
  process.env.NO_PROXY = process.env.no_proxy = "*";
  await preflight?.();
  await reportPilot(["init",profile,"trial"]);
  const key = readSecret(vault,"credentials.key"), enrollmentToken = readSecret(vault,"enrollment.token");
  const store = db = new AgatStore(join(profile,"state/agat.db"),{seedDemo:false,credentialsKey:key,
    artifactsDir:join(profile,"state/artifacts")});
  store.updateModelRouterPolicy({enabled:false});
  coordinator = createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port:0,serveWeb:false,
    authMode:"local",deploymentProfile:"lite",localAuthOrigin:"http://127.0.0.1:8787",
    credentialsKey:key,enrollmentToken,oidcEnabled:false,temporalEnabled:false,sandboxEnabled:false,
    mcpEnabled:false,a2aEnabled:false,localWorkerLauncherEnabled:false},store);
  // One worker, concurrency one. It polls for a new lease only after the
  // previous job is done. Require a fresh idle poll after cancellation so
  // an old request cannot be charged to the following arm of the same task.
  let idlePoll = 0;
  coordinator.on("request",(req,res)=>{
    if (req.method==="POST" && req.url==="/api/v1/workers/lease") {
      res.once("finish",()=>{if (res.statusCode===204) idlePoll++;});
    }
  });
  const url = await listen(coordinator), meterUrl = await listen(gate.server);
  const api = new AgatApiClient({url,accessTokenFile:join(vault,"admin.token")});
  const collection = String(store.createKnowledgeCollection({name:"Districts",embeddingModel:"embeddinggemma",
    ...study.collection}).id);
  const file = await store.uploadKnowledgeDocument(collection,{name:"study.csv",mediaType:KNOWLEDGE_CSV_MEDIA_TYPE,
    contentBase64:Buffer.from(csv).toString("base64")});
  assert.ok("id" in file && typeof file.id==="string");
  const document = file.id;
  const processes = prepareStudy(store,collection);
  const questions = join(dir,"questions.json");
  await writeFile(questions,JSON.stringify(tasks.map(requestFor)));
  const names = [models[0].name,rulesAdapter];
  const settings = {contextWindow:study.contextWindow,maxOutputTokens:study.maxOutputTokens};
  const worker = child = spawn("python3",["-I","-B",join(root,"apps/coordinator/test/integration/report_study_worker.py"),questions,
    "--coordinator",url,"--name","report-profile-study","--models",names.join(","),"--embedding-models","embeddinggemma",
    "--model-url",meterUrl+"/v1","--no-web","--credentials",join(vault,"worker.json"),"--model-discovery","off",
    "--model-profiles-json",JSON.stringify(Object.fromEntries(names.map(name=>[name,settings]))),
    "--poll-interval","0.3","--concurrency","1"],{cwd:dir,stdio:["pipe","ignore","ignore"],
      env:studyEnvironment(dir,previous.PATH,enrollmentToken,gate.key)});
  await once(worker,"spawn");
  const running = ()=>worker.exitCode===null && worker.signalCode===null;
  const status = store.db.prepare("SELECT status FROM knowledge_documents WHERE id=? AND collection_id=? AND original_sha256=?");
  for (;;) {
    assert.ok(running(),"Study worker exited before the index was ready");
    const row = status.get(document,collection,sourceSha256);
    assert.ok(row && row.status!=="failed" && performance.now()-started<180_000,"Unable to index the study CSV");
    if (row.status==="ready") break;
    await delay(300);
  }
  gate.check();
  const setup = {elapsedMs:Math.ceil(performance.now()-started),indexRequests:gate.setupRequests()};
  assert.ok(setup.indexRequests>0);
  const source = Buffer.from(csv);
  async function run(arm:Arm,task:Task) {
    assert.ok(running());
    const {id,version,ids} = processes.get(arm)!;
    const input = requestFor(task);
    const start = performance.now(),wallStart = Date.now();
    let runId = "";
    gate.begin(arm,input,()=>{
      const run = store.getRun(runId)!;
      const stages = (run.stages as StudyStage[]).filter(s=>s.kind==="agent");
      assert.equal(stages.length,1);
      assert.equal(stages[0]!.agent.id,ids.reviewer);
      return sourcesForAttempts(store.getRunKnowledgeSources(runId)!,stages);
    });
    const instance = await api.request("POST","/processes/"+id+"/start",
      {input,version,startMode:"now",resultDestination:"history"}) as {runId:string};
    assert.equal(typeof instance.runId,"string");
    runId = String(instance.runId);
    const cancel = ()=>{assert.ok(store.cancelRun(runId));};
    const query = store.db.prepare("SELECT status,updated_at FROM runs WHERE id=?");
    const {stop,elapsedMs} = await studyStop(start,wallStart,{
      running,read:()=>query.get(runId) as {status:string;updated_at:string},cancel});
    await gate.settle();
    if (stop) {
      const last = idlePoll, until = performance.now()+30_000;
      while (idlePoll===last) {
        assert.ok(running() && performance.now()<until,"The cancelled study worker did not return to idle");
        await delay(50);
      }
      await gate.settle();
    }
    const meter = gate.finish(elapsedMs);
    const trace = store.getRunTrace(runId) as unknown as Trace;
    assert.ok(trace.truncated===false && trace.run.id===runId && trace.run.input===input);
    assert.equal(trace.artifacts.length,0,"Unexpected artifact before approval");
    assert.ok(!trace.run.stages.some(s=>s.processNodeId==="approval" && s.status==="completed"));
    const stages = trace.run.stages.filter(s=>s.kind==="agent");
    const sources = sourcesForAttempts(store.getRunKnowledgeSources(runId)!,stages);
    if (trace.run.status==="waiting_approval") cancel();
    return {arm,runId,inputSha256:sha(input),elapsedMs,stop,meter,trace,sources,stages,ids};
  }
  return {setup,run,store,collection,document,source,processes};
}

export type StudyLab = Awaited<ReturnType<typeof openStudy>>;
export type StudyRun = Awaited<ReturnType<StudyLab["run"]>>;
