import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test,type TestContext} from "node:test";
import {fileURLToPath} from "node:url";
import {requestFor} from "../../../../scripts/lib/report-comparison-cases.js";
import {models,study} from "../../../../scripts/lib/report-profile-study.js";
import {BUSINESS_REPORT_CONTRACT,validateBusinessReportOutput} from "../../src/business-contracts.js";
import {AgatStore} from "../../src/database.js";
import {KNOWLEDGE_CSV_MEDIA_TYPE} from "../../src/knowledge-tables.js";
import {parseStrictJsonText} from "../../src/strict-json.js";
import {prepareStudy} from "../report-study-profiles.js";
import {studyRuntime} from "../report-study-runtime.js";

// A syntax diagnostic only. Fixed embeddings remove the embedding model as
// a variable. These four public examples never enter the quality comparison.
async function examples(t:TestContext) {
  const root = mkdtempSync(join(tmpdir(),"agat-team-format-"));
  const s = new AgatStore(":memory:",{seedDemo:false,artifactsDir:root});
  t.after(()=>{s.close();rmSync(root,{recursive:true,force:true});});
  s.updateModelRouterPolicy({enabled:false});
  const embeddingModel = "embeddinggemma";
  const id = String(s.createKnowledgeCollection({name:"Stations",embeddingModel,...study.collection}).id);
  const csv = ["Станция,Неделя,Посылки","Кедр,Первая,17","Пихта,Первая,34","Липа,Первая,28",
    "Бук,Первая,47","Липа,Вторая,7","Пихта,Вторая,19","Кедр,Вторая,23",""].join("\n");
  await s.uploadKnowledgeDocument(id,{name:"stations.csv",mediaType:KNOWLEDGE_CSV_MEDIA_TYPE,
    contentBase64:Buffer.from(csv).toString("base64")});
  const node = s.registerNode({name:"station",platform:"test",enrollmentToken:"test",models:[models[0].name],
    embeddingModels:[embeddingModel],agentRuntimes:["single","langgraph"],
    agentRuntimeProfiles:["tool_loop_v1","specialist_team_v1"]}).id;
  for (let job=s.leaseKnowledgeEmbedding(node);job;job=s.leaseKnowledgeEmbedding(node)) {
    s.completeKnowledgeEmbedding(node,job.leaseId,job.chunks.map(chunk=>({chunkId:chunk.id,embedding:[1,0]})));
  }
  const profile = prepareStudy(s,id).get("team")!;
  return ["Кедр","Пихта","Липа","Бук"].map((group,index)=>{
    const operation = (["sum","difference","ratio","sum"] as const)[index]!;
    const instruction = {sum:"Сложи оба числа.",difference:"Из первого числа вычти второе.",
      ratio:"Раздели первое число на второе."}[operation];
    const input = requestFor({question:"Каков результат расчёта по посылкам на станции «"+group+"» за две недели?",
      instruction:instruction+" Используй только эту станцию. Если пропущена неделя, укажи нехватку данных.",
      table:{sheet:"CSV",groupColumn:"Станция",group,periodColumn:"Неделя",firstPeriod:"Первая",
        secondPeriod:"Вторая",valueColumn:"Посылки",operation}});
    const instance = s.startProcess(profile.id,{input,version:profile.version,startMode:"now",resultDestination:"history"})!;
    const lease = s.leaseNext(node)!;
    assert.equal(lease.run.id,instance.runId);
    assert.equal(lease.stage.processNodeId,"reviewer");
    const retrieval = s.searchKnowledge(node,lease.leaseId,
      {queries:[{embeddingModel,collectionIds:[id],vector:[1,0],topK:study.collection.topK}]});
    assert.ok(retrieval.hits.length);
    assert.equal(Boolean(retrieval.tableCitations),group!=="Бук");
    assert.ok(s.cancelRun(lease.run.id));
    return {input,lease,retrieval,study};
  });
}
type Example = Awaited<ReturnType<typeof examples>>[number];

function format(answer:string,example:Example) {
  const receipt = validateBusinessReportOutput(answer,{
    sourceMarkers:new Set(example.retrieval.hits.map(hit=>hit.marker)),artifactSha256:()=>null});
  const issue = receipt.codes[0];
  if (issue==="output_too_large") return issue;
  if (issue==="invalid_json") {
    // A permissive parse is a diagnostic label only. Never reserialize
    // a rejected answer or pass it back for acceptance.
    try { JSON.parse(answer); return "strict_rejection"; } catch { /* invalid syntax */ }
    const start = answer.trimStart();
    if (start.startsWith("```")) return "invalid_fenced";
    if (start.startsWith("{")) return "invalid_object_prefix";
    if (start.startsWith("[")) return "invalid_array_prefix";
    return "invalid_other";
  }
  if (issue==="schema_invalid") {
    const value:unknown = parseStrictJsonText(answer);
    return typeof value==="string" ? "json_string" : "wrong_schema";
  }
  // Semantic checks (sources, arithmetic, etc.) are outside this probe.
  return "schema_match";
}

type Observation = {request:string,response?:string,decision:"delegate"|"invalid"|"finish"|"no_decision"|"parser_type_error",
  answer?:string,code?:string};
function observe(example:Example,port:number|null,controls?:(string|{truncated:string})[]) {
  const check = fileURLToPath(new URL("./report_team_format.py",import.meta.url));
  const result = spawnSync("python3",["-I","-B",check],{encoding:"utf8",timeout:180_000,maxBuffer:4_000_000,
    input:JSON.stringify({...example,port,controls}),env:{PATH:process.env.PATH,NO_PROXY:"*",no_proxy:"*"}});
  assert.equal(result.status,0,port===null ? result.error?.message ?? result.stderr : "Local model observation failed");
  const rows = parseStrictJsonText(result.stdout) as Observation[];
  assert.equal(rows.length,controls?.length ?? 1);
  return rows.map(({request,response,decision,answer,code})=>{
    assert.match(request,/^[a-f0-9]{64}$/);
    assert.ok(["delegate","invalid","finish","no_decision","parser_type_error"].includes(decision));
    assert.equal(typeof answer==="string",decision==="finish");
    assert.equal(typeof code==="string",decision==="no_decision");
    if (decision!=="no_decision") assert.match(response!,/^[a-f0-9]{64}$/);
    return {request,response,decision,code,report:answer===undefined ? null : format(answer,example)};
  });
}

test("the first team decision and the strict report inside finish are checked separately",async t=>{
  const example = (await examples(t))[0]!;
  const finish = (answer:unknown)=>JSON.stringify({action:"finish",answer});
  const report = JSON.stringify({schemaVersion:BUSINESS_REPORT_CONTRACT,status:"insufficient",
    summary:'Строка с "кавычками"\nи переносом',claims:[],calculations:[],artifactRefs:[],limitations:["Нет ряда"]});
  const delegate = JSON.stringify({action:"delegate",specialistId:example.lease.agent.specialists[0]!.id,task:"Проверь"});
  const rows = observe(example,null,[finish(report),finish('{"x":'),finish("```json\n"+report+"\n```"),
    finish("ответ"),finish('{"a":1,"a":1}'),finish("[1,"),finish(JSON.stringify(report)),finish("{}"),
    delegate,"{",finish({}),JSON.stringify({action:"finish",answer:report,extra:true}),
    '{"action":"delegate","action":"finish","answer":"{}"}',
    ...[[],{}].map(specialistId=>JSON.stringify({action:"delegate",specialistId,task:"Проверь"})),
    {truncated:delegate},""]);
  assert.equal(new Set(rows.map(row=>row.request)).size,1);
  assert.deepEqual(rows.map(row=>row.decision),[...Array(8).fill("finish"),"delegate",...Array(4).fill("invalid"),
    "parser_type_error","parser_type_error","no_decision","no_decision"]);
  assert.deepEqual(rows.slice(-2).map(row=>row.code),["model_output","incomplete_output"]);
  assert.deepEqual(rows.map(row=>row.report),["schema_match","invalid_object_prefix","invalid_fenced",
    "invalid_other","strict_rejection","invalid_array_prefix","json_string","wrong_schema",...Array(9).fill(null)]);
});

const localPort = process.env.AGAT_TEST_TEAM_FORMAT_PORT;
if (localPort!==undefined) test("observe one isolated local supervisor turn per example and trial",
  {timeout:2_500_000},async t=>{
    assert.match(localPort,/^\d{4,5}$/);
    assert.equal(process.env.NO_PROXY,"*");
    assert.equal(process.env.no_proxy,"*");
    assert.equal(process.env.NODE_USE_ENV_PROXY,"0");
    const runtime = studyRuntime(Number(localPort));
    const probes = await examples(t);
    const version = await runtime.prepare();
    console.log(JSON.stringify({version,model:models[0],window:study.contextWindow,
      maxOutputTokens:study.maxOutputTokens,temperature:study.temperature}));
    const requests = new Map<number,string>();
    for (let trial=0;trial<3;trial++) for (let i=0;i<probes.length;i++) {
      const index = (i+trial)%probes.length;
      await runtime.verifyWindow(false);
      const row:ReturnType<typeof observe>[number] = observe(probes[index]!,Number(localPort))[0]!;
      if (trial===0) requests.set(index,row.request);
      assert.equal(row.request,requests.get(index));
      await runtime.verifyWindow(false);
      console.log(JSON.stringify({trial,index,...row}));
    }
    assert.equal(new Set(requests.values()).size,probes.length);
    assert.equal(await runtime.inventory(),version);
  });
