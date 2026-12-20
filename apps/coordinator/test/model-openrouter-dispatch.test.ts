import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns/promises";
import { reconcileModelCall } from "../src/model-reconciliation.js";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { AgatStore } from "../src/database.js";
import type { ProcessGraph, ProcessGraphNode } from "../src/types.js";
import { EXECUTOR, pinned } from "../src/model-connections.js";
import { runServerModel } from "../src/model-executor.js";
import { setModelPolicy } from "../src/model-transfer-policy.js";

const endpoint="https://openrouter.ai/api/v1";
const options={name:"Writer",provider:"openrouter",model:"org/writer",upstream:"vendor",apiKey:"synthetic-format-key",
  budgetMicros:100000,contextWindow:4096,maxTokens:256,inputMicros:1,outputMicros:1};
const formats=["json_schema","answer_tool"] as const;
const params=["tools","tool_choice","response_format","structured_outputs"];
const listing={data:{id:options.model,architecture:{input_modalities:["text"],output_modalities:["text"]},
  endpoints:[{tag:"vendor",supported_parameters:params},{tag:"vendor/us",supported_parameters:params}]}};
const answer=JSON.stringify({answer:"Verified output"});
const tool={id:"call_01",type:"function",function:{name:"return_answer",arguments:answer}};
const statement={prompt_tokens:100,completion_tokens:12,total_tokens:112,cost:0.000203};

function execution(store:AgatStore,runId:string) {
  const manifest=store.getRunTrace(runId)!.manifest as {
    manifestSha256:string;stages:Array<{processNodeId:string|null;worker:{nodeId:string}|null;serverModel?:Record<string,unknown>}>;
  };
  const {manifestSha256,...content}=manifest;
  assert.equal(manifestSha256,createHash("sha256").update(JSON.stringify(content)).digest("hex"));
  return manifest;
}

function failure(store:AgatStore,runId:string) {
  return String(store.db.prepare("SELECT message FROM events WHERE run_id=? AND type='stage.failed'").get(runId)?.message);
}

function fixture(t:TestContext,answerFormat:typeof formats[number]) {
  const store=new AgatStore(":memory:",{seedDemo:false,credentialsKey:"synthetic-format-store-test-key",
    modelEndpoints:[endpoint,"http://127.0.0.1:11434"]});
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();store.close();});
  const registry=store.modelConnections;
  const connection=registry.create("default",{...options,answerFormat},"admin");
  registry.limits("default",{budgetMicros:100000,runMicros:10000},"admin");
  const agent=store.createAgent({name:"Writer",role:"Test",model:connection.reference,systemPrompt:"Reply concisely"});
  const submit=(reference=pinned(connection))=>store.createRun({name:"Draft",agentIds:[String(agent.id)],input:"Prepared input",approvalRequired:false,
    publicModelContext:[reference]});
  const named=answerFormat==="answer_tool";
  const state={catalog:listing as object,code:200,lookup:()=>{},afterLookup:()=>{},malformed:false,
    status:200,reply:null as object|null,network:""};
  const requests:{method?:string|undefined;path?:string|null|undefined;body:string;calls:number}[]=[];
  t.mock.method(dns,"lookup",async (host:string)=>{
    assert.equal(host,"openrouter.ai");
    state.lookup();
    return [{address:"2001:4860:abcd::1",family:6}];
  });
  t.mock.method(https,"request",(options:https.RequestOptions,callback:(response:EventEmitter)=>void)=>{
    const request={method:options.method,path:options.path,body:"",calls:Number(store.db.prepare("SELECT COUNT(*) AS n FROM model_calls").get()!.n)};
    requests.push(request);
    const metadata=request.method==="GET";
    const events=new EventEmitter();
    let expire=()=>{};
    return Object.assign(events,{
      setTimeout(_ms:number,callback:()=>void){expire=callback;},
      destroy(error:Error){events.emit("error",error);},
      write(bytes:Buffer){request.body+=bytes.toString();},
      end(){
        if (!metadata && state.network==="timeout") return expire();
        if (!metadata && state.network && state.network!=="body") {events.emit("error",new Error(state.network));return;}
        const response=Object.assign(new EventEmitter(),{statusCode:metadata?state.code:state.status,headers:{}});
        callback(response);
        if (state.network===(metadata?"catalog-body":"body")) {
          response.emit("data",Buffer.from('{"usage":{"cost":0},'));
          response.emit("error",new Error("Timeout inside untrusted error"));
          return;
        }
        queueMicrotask(()=>{
          if (metadata) state.afterLookup();
          const message=named ? {content:null,tool_calls:state.malformed?[tool,tool]:[tool]}
            : {content:state.malformed?"unstructured":answer};
          const body=metadata ? state.catalog : state.reply ?? {usage:statement,model:"org/actual",provider:"Selected",id:"reply-id",
            choices:[{finish_reason:named?"tool_calls":"stop",message:{role:"assistant",...message}}]};
          response.emit("data",Buffer.from(JSON.stringify(body)));
          response.emit("end");
        });
      },
    });
  });
  syncBuiltinESMExports();
  return {store,agent,registry,connection,submit,state,requests};
}

for (const format of formats) test(format+" checks every stage before reserving, then returns only the final text",async t=>{
  const {store,registry,connection,submit,state,requests}=fixture(t,format);
  assert.equal(registry.runOptions("default")[0]?.recipient.includes(format==="answer_tool"?"return_answer":"JSON"),true);
  assert.equal(registry.summary("default").connections[0]?.answerFormat,format);
  const run=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed",failure(store,run.id));
  assert.deepEqual(requests.map(r=>[r.method,r.path,r.calls]),[
    ["GET","/api/v1/models/org/writer/endpoints",0],["POST","/api/v1/chat/completions",1]]);
  assert.equal(requests[0]?.body,"");
  const sent=JSON.parse(requests[1]!.body);
  assert.equal(sent.model,connection.model);
  assert.deepEqual(sent.provider,{order:["vendor"],only:["vendor"],allow_fallbacks:false,require_parameters:true,
    data_collection:"deny",max_price:{prompt:"1",completion:"1",request:"0"}});
  assert.equal(sent.tool_choice?.function.name,format==="answer_tool"?"return_answer":undefined);
  assert.equal(sent.response_format?.type,format==="json_schema"?"json_schema":undefined);
  assert.equal(store.db.prepare("SELECT output FROM stages WHERE run_id=?").get(run.id)?.output,"Verified output");
  const charged=registry.summary("default").calls[0]!;
  assert.equal(charged.details.answerFormat,format);
  assert.equal(charged.details.actualModel,"org/actual");
  assert.equal(charged.details.actualProvider,"Selected");
  assert.equal(charged.details.requestId,"reply-id");
  const manifest=execution(store,run.id);
  assert.deepEqual(manifest.stages[0]!.serverModel,{
    version:1,connectionId:connection.id,revision:1,adapter:"openrouter",local:false,
    requestedModel:sent.model,reportedModel:"org/actual",reportedProvider:"Selected",answerFormat:format,
    routing:{upstream:sent.provider.only[0],allowFallbacks:false,requireParameters:true,dataCollection:"deny"},
  });
  assert.doesNotMatch(JSON.stringify(manifest),/synthetic-format-key|reply-id|openrouter\.ai|charged_micros|Verified output/);
  assert.equal(charged.charged_micros,203);
  assert.equal(charged.details.budget.requestBytes,Buffer.byteLength(requests[1]!.body));

  state.catalog={data:{...listing.data,endpoints:[...listing.data.endpoints,{tag:"vendor/new",supported_parameters:[]}]}};
  const incompatible=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.match(failure(store,incompatible.id),/не подтвердил параметры формата ответа для всех маршрутов/);
  assert.deepEqual(requests.map(r=>r.method),["GET","POST","GET"]);
  assert.equal(registry.summary("default").calls.length,1);
  state.catalog=listing;
  state.malformed=true;
  const failed=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  const receipt=registry.summary("default").calls.find(c=>c.run_id===failed.id)!;
  assert.equal(receipt.status,"failed_settled");
  assert.equal(receipt.charged_micros,203);
  assert.equal(receipt.details.answerFormat,format);
  assert.equal(await runServerModel(store),null);
  assert.deepEqual(requests.map(r=>r.method),["GET","POST","GET","GET","POST"]);
});

test("the format is immutable, validated for the selected provider and survives rotation and archival",t=>{
  const {registry,connection}=fixture(t,"answer_tool");
  for (const change of [{answerFormat:null},{answerFormat:"text"},{answerFormat:{}},{answerFormat:"dynamic"},
    {answerFormat:"json_schema",upstream:"vendor//eu"},{answerFormat:"answer_tool",model:"test"},
    {answerFormat:"json_schema",provider:"ollama",endpoint:"http://127.0.0.1:11434"}]) {
    assert.throws(()=>registry.create("default",{...options,name:"Other",...change},"admin"));
  }
  const id=connection.id;
  assert.throws(()=>registry.update("default",id,{revision:1,answerFormat:"json_schema"},"admin"));
  const rotated=registry.update("default",id,{revision:1,apiKey:"rotated-test-key"},"admin");
  assert.equal(rotated.answerFormat,"answer_tool");
  registry.retire("default",id,2,"admin");
  assert.equal(registry.update("default",id,{revision:3,restore:true,apiKey:"restored-test-key"},"admin").answerFormat,"answer_tool");
});

for (const point of ["dns","catalog","rotate","policy","before-send","rate-limit","abort","format","expiry","slow-review","budget"]) {
  test("the profile cannot dispatch after a change during "+point,async t=>{
    const {store,registry,connection,submit,state,requests}=fixture(t,"json_schema");
    const run=submit();
    const revoke=()=>{store.db.prepare("DELETE FROM model_approvals WHERE run_id=?").run(run.id);};
    if (point==="dns") state.lookup=revoke;
    if (point==="catalog") state.afterLookup=revoke;
    if (point==="rotate") state.afterLookup=()=>{registry.update("default",connection.id,{revision:1,apiKey:"changed-key"},"admin");};
    if (point==="policy") state.afterLookup=()=>{setModelPolicy(store,"default","owner",{enabled:false,revision:0});};
    if (point==="before-send") state.afterLookup=()=>{state.lookup=revoke;};
    if (point==="rate-limit") state.code=429;
    if (point==="budget") state.afterLookup=()=>{registry.limits("default",{revision:1,budgetMicros:1,runMicros:1},"admin");};
    if (point==="slow-review") {
      const now=performance.now.bind(performance);
      const resolve=registry.resolve.bind(registry);
      state.afterLookup=()=>{
        let elapsed=0;
        t.mock.method(performance,"now",()=>now()+elapsed);
        t.mock.method(registry,"resolve",(...args:Parameters<typeof resolve>)=>{
          elapsed=16000;
          return resolve(...args);
        });
      };
    }
    if (point==="expiry") {
      const now=performance.now.bind(performance);
      state.afterLookup=()=>{state.lookup=()=>{t.mock.method(performance,"now",()=>now()+16000);};};
    }
    if (point==="abort") {
      const lease=store.leaseServerModel()!;
      const controller=new AbortController();
      state.afterLookup=()=>controller.abort();
      await assert.rejects(registry.execute(lease,controller.signal));
    } else {
      if (point==="format") {
        const row=store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(connection.id)!;
        const config=JSON.parse(String(row.config_json));
        config.answerFormat="answer_tool";
        store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(JSON.stringify(config),connection.id);
      }
      assert.equal((await runServerModel(store))?.reason,"lease.failed");
    }
    assert.deepEqual(requests.map(r=>r.method),point==="dns"||point==="format"?[]:["GET"]);
    if (point==="expiry" || point==="slow-review") assert.match(failure(store,run.id),/Сведения устарели до отправки запроса/);
    if (point==="budget") assert.match(failure(store,run.id),/Недостаточный бюджет/);
    const summary=registry.summary("default");
    assert.equal(summary.spentMicros,0);
    assert.deepEqual(summary.calls.map(c=>c.status),point==="before-send"||point==="expiry"?["blocked"]:[]);
  });
}

test("the HTTP status remains authoritative and never exposes error metadata or waives a bill",async t=>{
  const {store,registry,submit,state,requests}=fixture(t,"json_schema");
  for (const [status,kind,source] of [
    [401,"authentication"],[402,"payment"],[402,"in_flight","openrouter_in_flight_budget"],
    [403,"access"],[408,"timeout"],[429,"rate_limit","openrouter_in_flight_budget"],
    [502,"upstream"],[503,"unavailable"],[504,"timeout"],[500,"http"],
  ] as const) {
    const start=requests.length;
    state.status=status;
    state.reply={id:"inv-"+status,model:"org/actual",provider:"Selected",usage:statement,
      error:{code:status===401?429:401,message:"private-details",metadata:{limit_source:source,raw:"do not copy"}}};
    const run=submit();
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    const message=failure(store,run.id);
    assert.match(message,new RegExp("Провайдер HTTP "+status+" "));
    const receipt=registry.summary("default").calls.find(c=>c.run_id===run.id)!;
    assert.deepEqual(receipt.details.providerFailure,{kind,httpStatus:status});
    assert.equal(receipt.details.requestId,"inv-"+status);
    assert.equal(receipt.status,"failed_settled");
    assert.equal(receipt.charged_micros,203);
    assert.doesNotMatch(JSON.stringify([message,receipt]),/private-details|do not copy|openrouter_in_flight_budget/);
    assert.deepEqual(requests.slice(start).map(r=>r.method),["GET","POST"]);
  }
});

test("an error inside a completed HTTP response is distinct and cannot trigger a second call",async t=>{
  const {store,registry,submit,state,requests}=fixture(t,"answer_tool");
  for (const [code,kind] of [[429,"rate_limit"],[402,"in_flight"],["402",null],[600,null],[null,null]] as const) {
    const initial=requests.length;
    state.reply={usage:{...statement,server_tool_use:{web_search_requests:1}},
      error:{code,message:"sensitive reply",metadata:{limit_source:"openrouter_in_flight_budget"}}};
    const run=submit();
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    const message=failure(store,run.id);
    const receipt=registry.summary("default").calls.find(c=>c.run_id===run.id)!;
    assert.deepEqual(receipt.details.providerFailure,kind?{kind,code}:undefined);
    if (kind) assert.match(message,new RegExp("Провайдер вернул ошибку "+code));
    assert.doesNotMatch(message,/sensitive reply|HTTP 200/);
    assert.equal(receipt.details.serverTools,"reported");
    assert.equal(receipt.status,"failed_settled");
    assert.equal(receipt.charged_micros,203);
    assert.equal(requests.length,initial+2);
  }
});

test("network failures after sending retain a reservation, with no guessed provider status",async t=>{
  const {store,registry,submit,state,requests}=fixture(t,"json_schema");
  for (const [network,kind] of [["timeout","timeout"],["body","transport"],["Timeout inside untrusted error","transport"]] as const) {
    state.network=network;
    const run=submit();
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    const receipt=registry.summary("default").calls.find(c=>c.run_id===run.id)!;
    assert.deepEqual(receipt.details.providerFailure,{kind});
    assert.equal(receipt.status,"failed_unknown");
    assert.equal(receipt.charged_micros,receipt.details.reservation.reservedMicros);
    assert.match(failure(store,run.id),kind==="timeout" ? /Таймаут модели/ : /Транспорт модели недоступен/);
    assert.doesNotMatch(failure(store,run.id),/untrusted error/);
  }
  assert.deepEqual(requests.map(r=>r.method),["GET","POST","GET","POST","GET","POST"]);
  state.network="catalog-body";
  const interrupted=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.match(failure(store,interrupted.id),/Транспорт модели недоступен/);
  assert.doesNotMatch(failure(store,interrupted.id),/untrusted error/);
  assert.equal(registry.summary("default").calls.length,3);
  assert.equal(requests.length,7);
});

test("a malformed usage block cannot suppress an independent provider error or confirm a zero charge",async t=>{
  const {store,registry,submit,state,requests}=fixture(t,"json_schema");
  for (const [status,code] of [[200,429],[402,402]] as const) {
    state.status=status;
    state.reply={usage:[{cost:0,server_tool_use:{web_search_requests:1}}],
      error:{code,metadata:{limit_source:"openrouter_in_flight_budget"}}};
    const run=submit();
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    const receipt=registry.summary("default").calls.find(c=>c.run_id===run.id)!;
    assert.deepEqual(receipt.details.providerFailure,status===402 ? {kind:"in_flight",httpStatus:402} : {kind:"rate_limit",code:429});
    assert.equal(receipt.details.serverTools,"unverified");
    assert.equal(receipt.status,"failed_unknown");
    assert.equal(receipt.charged_micros,receipt.details.reservation.reservedMicros);
  }
  assert.equal(requests.length,4);
});

test("an updated ceiling is pinned to the new approval, routing filter and original reservation",async t=>{
  const {store,registry,connection,submit,requests}=fixture(t,"json_schema");
  const first=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const updated=registry.update("default",connection.id,{revision:1,inputMicros:2,outputMicros:6},"admin");
  assert.throws(()=>submit(),/получателей/);
  const next=submit(pinned(updated));
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const history=registry.summary("default");
  assert.deepEqual(requests.map(r=>r.method),["GET","POST","GET","POST"]);
  for (const [run,at,prompt,completion] of [[first,1,1,1],[next,3,2,6]] as const) {
    const row=history.calls.find(c=>c.run_id===run.id)!;
    const request=requests[at]!.body;
    assert.deepEqual(JSON.parse(request).provider.max_price,{prompt:String(prompt),completion:String(completion),request:"0"});
    assert.equal(row.details.reservation.inputMicros,prompt);
    assert.equal(row.details.reservation.outputMicros,completion);
    assert.equal(row.details.reservation.reservedMicros,prompt*options.contextWindow+completion*options.maxTokens);
    assert.equal(row.details.budget.requestBytes,Buffer.byteLength(request));
    assert.equal(row.charged_micros,203);
  }
});

test("unusable saved prices stop a model before route lookup and explain the missing ceiling",async t=>{
  const {store,registry,connection,submit,requests}=fixture(t,"json_schema");
  const run=submit();
  const raw=store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(connection.id)!;
  const config=JSON.parse(String(raw.config_json));
  delete config.outputMicros;
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(JSON.stringify(config),connection.id);
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.match(failure(store,run.id),/Подключение OpenRouter не позволяет подтвердить верхнюю границу тарифа/);
  assert.deepEqual(requests,[]);
  assert.deepEqual(registry.summary("default").calls,[]);
});

test("the completed model snapshot survives a later bill, registry changes and loss of catalog access",async t=>{
  const {store,registry,connection,submit,state}=fixture(t,"json_schema");
  state.reply={choices:[{finish_reason:"stop",message:{role:"assistant",content:answer}}]};
  const run=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const before=execution(store,run.id);
  const selected=before.stages[0]?.serverModel;
  assert.equal(selected?.requestedModel,options.model);
  assert.equal(selected?.reportedModel,null);
  assert.equal(selected?.reportedProvider,null);
  const call=registry.summary("default").calls[0]!;
  assert.equal(call.status,"unknown");
  reconcileModelCall(store,"default",String(call.id),{connectionId:connection.id,runId:run.id,revision:1,
    receiptSha256:"7".repeat(64),reservedMicros:call.charged_micros,costMicros:42},"admin");
  assert.equal(registry.summary("default").calls[0]?.status,"settled");
  registry.update("default",connection.id,{revision:1,enabled:false,inputMicros:5,outputMicros:6},"admin");
  setModelPolicy(store,"default","admin",{revision:0,enabled:false});
  assert.deepEqual(execution(store,run.id),before);
});

test("traces never inherit another call or fill missing legacy information from live settings",async t=>{
  const {store,registry,submit}=fixture(t,"json_schema");
  const first=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const second=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const call=registry.summary("default").calls.find(c=>c.run_id===first.id)!;
  const stage=()=>execution(store,first.id).stages[0]!;
  assert.equal(stage().serverModel?.reportedModel,"org/actual");
  const write=store.db.prepare("UPDATE model_calls SET details_json=? WHERE id=?");
  const details=call.details;
  for (const value of [{...details,execution:undefined},{...details,execution:{version:1,local:false}},
    {...details,execution:{version:2,local:false}},null]) {
    write.run(JSON.stringify(value),String(call.id));
    assert.equal("serverModel" in stage(),false);
  }
  write.run("{",String(call.id));
  assert.equal("serverModel" in stage(),false);
  for (const [model,provider] of [["org/reported",null],[null,"Example Host"]] as const) {
    write.run(JSON.stringify({...details,actualModel:model,actualProvider:provider}),String(call.id));
    assert.equal(stage().serverModel?.reportedModel,model);
    assert.equal(stage().serverModel?.reportedProvider,provider);
  }
  write.run(JSON.stringify({...details,actualModel:"user@example.org",actualProvider:"sk-syntheticfixture12345",
    extra:"not-a-manifest-field"}),String(call.id));
  assert.equal(stage().serverModel?.reportedModel,null);
  assert.equal(stage().serverModel?.reportedProvider,null);
  assert.doesNotMatch(JSON.stringify(stage()),/example.org|syntheticfixture|not-a-manifest-field/);
  write.run(JSON.stringify(details),String(call.id));
  store.createProject({id:"other",name:"Other"});
  store.db.prepare("UPDATE model_calls SET status='failed_settled' WHERE id=?").run(String(call.id));
  assert.equal("serverModel" in stage(),false);
  store.db.prepare("UPDATE model_calls SET status='settled' WHERE id=?").run(String(call.id));
  for (const [key,other] of [["run_id",second.id],["revision",2],["project_id","other"],["id","different-lease"]] as const) {
    const id=String(call.id);
    store.db.prepare("UPDATE model_calls SET "+key+"=? WHERE id=?").run(other,id);
    assert.equal("serverModel" in stage(),false);
    const original=key==="id" ? id : key==="project_id" ? "default" : key==="revision" ? 1 : first.id;
    store.db.prepare("UPDATE model_calls SET "+key+"=? WHERE id=?").run(original,key==="id"?other:id);
    assert.equal(stage().serverModel?.reportedModel,"org/actual");
  }
});

test("public labels cannot repeat the provider key on creation, rotation or a legacy call",async t=>{
  const {store,registry,connection,requests,submit}=fixture(t,"json_schema");
  const conflict=/ключ в идентификаторе/;
  assert.throws(()=>registry.create("default",{...options,name:"Other",upstream:options.apiKey},"admin"),conflict);
  assert.throws(()=>registry.create("default",{...options,name:"Other",model:"org/"+options.apiKey},"admin"),conflict);
  assert.throws(()=>registry.update("default",connection.id,{revision:1,apiKey:options.model},"admin"),conflict);
  const saved=registry.summary("default");
  assert.equal(saved.connections.length,1);
  assert.equal(saved.connections[0]?.revision,1);
  const run=submit();
  const row=store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(connection.id)!;
  const config=JSON.parse(String(row.config_json));
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?")
    .run(JSON.stringify({...config,upstream:options.apiKey}),connection.id);
  await assert.rejects(registry.catalogSnapshot("default",connection.id),conflict);
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.match(failure(store,run.id),conflict);
  assert.doesNotMatch(JSON.stringify(execution(store,run.id)),/synthetic-format-key/);
  assert.equal(requests.length,0);
  assert.equal(registry.summary("default").calls.length,0);
});

test("a pre-profile receipt keeps the original version-three manifest hash across settlement and rotation",async t=>{
  const {store,registry,connection,submit,state}=fixture(t,"json_schema");
  state.reply={provider:"Old provider",model:"org/old",choices:[{finish_reason:"stop",message:{role:"assistant",content:answer}}]};
  const run=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const call=registry.summary("default").calls[0]!;
  const {execution:profile,...legacy}=call.details;
  assert.ok(profile);
  const prior=store.getRunTrace(run.id)!.manifest as Record<string,unknown>;
  // Reproduce the ordered v3 projection before removing the new field.
  // A change in key order is observable to clients comparing these hashes.
  const pick=(row:Record<string,unknown>,names:string)=>
    Object.fromEntries(names.split(" ").map(key=>[key,row[key]]));
  const stages=(prior.stages as Array<Record<string,unknown>>).map(stage=>
    pick(stage,"stageId position kind processNodeId stageInputSha256 agent worker routing metrics"));
  const original={...pick(prior,"schemaVersion runId traceId sourceRunId inputSha256 executionMode knowledgeCollectionIds createdAt"),
    stages,guarantees:prior.guarantees};
  const digest=createHash("sha256").update(JSON.stringify(original)).digest("hex");
  assert.notEqual(prior.manifestSha256,digest);
  store.db.prepare("UPDATE model_calls SET details_json=? WHERE id=?").run(JSON.stringify(legacy),String(call.id));
  assert.equal(execution(store,run.id).manifestSha256,digest);
  reconcileModelCall(store,"default",String(call.id),{connectionId:connection.id,runId:run.id,revision:1,
    receiptSha256:"9".repeat(64),reservedMicros:call.charged_micros,costMicros:25},"admin");
  registry.update("default",connection.id,{revision:1,apiKey:"replacement-synthetic-key"},"admin");
  assert.equal(execution(store,run.id).manifestSha256,digest);
});

for (const outcome of ["success","timeout","rejection"] as const) test("a process keeps its worker and reviewed server assignments on "+outcome,async t=>{
  const {store,agent,connection,requests,state,registry}=fixture(t,"json_schema");
  const editor=store.createAgent({name:"Local editor",role:"Editor",model:"local-draft",systemPrompt:"Verify totals."});
  // The worker even advertises the requested model. It must never lease the server step.
  const worker=store.registerNode({name:"Worker",models:["local-draft",options.model],enrollmentToken:"fake",platform:"test"}).id;
  const node=(id:string,type:ProcessGraphNode["type"],agentId?:string):ProcessGraphNode=>
    ({id,name:id,type,position:{x:0,y:0},config:agentId?{agentId}:{}});
  const nodes=[node("start","start"),node("draft","agent",String(editor.id)),node("review","agent",String(agent.id)),
    node("publish","agent",String(editor.id)),node("end","end")];
  const graph:ProcessGraph={nodes,edges:nodes.slice(1).map((n,i)=>({
    id:"edge-"+i,source:nodes[i]!.id,target:n.id,branch:"default"
  }))};
  const processId=String(store.createProcess({name:"Mixed review",graph}).id);
  store.publishProcess(processId);
  const instance=store.startProcess(processId,{input:"Verify the figures",publicModelContext:[pinned(connection)]})!;
  const first=store.leaseNext(worker)!;
  const runId=first.run.id;
  assert.equal(first.stage.processNodeId,"draft");
  assert.doesNotMatch(JSON.stringify(first),/synthetic-format-key/);
  store.completeLease(worker,first.leaseId,"Public draft for review");
  const stage=store.db.prepare("SELECT id,status FROM stages WHERE run_id=? AND process_node_id='review'").get(runId)!;
  assert.equal(stage.status,"waiting_approval");
  const id=String(stage.id);
  assert.equal(await runServerModel(store),null);
  assert.equal(store.leaseNext(worker),null);
  const review=store.reviewModelStage(id,"default","operator");
  assert.equal(review.model,connection.model);
  assert.equal(review.reference,pinned(connection));
  assert.match(JSON.stringify(review.messages),/Public draft for review/);
  assert.doesNotMatch(JSON.stringify(review),/synthetic-format-key/);
  assert.equal(requests.length,0);
  assert.deepEqual(registry.summary("default").calls,[]);
  const checkHistory=()=>{
    const manifest=execution(store,runId);
    const success=outcome==="success";
    assert.deepEqual(manifest.stages.map(s=>[s.processNodeId,s.worker?.nodeId]),[
      ["draft",worker],["review",outcome==="rejection"?undefined:EXECUTOR],...(success?[["publish",worker]]:[])
    ]);
    const statuses=store.db.prepare("SELECT status FROM stages WHERE run_id=? ORDER BY position").all(runId);
    assert.deepEqual(statuses.map(s=>s.status),success?["completed","completed","completed"]:
      ["completed",outcome==="rejection"?"cancelled":"failed"]);
    const models=manifest.stages.filter(s=>s.serverModel);
    assert.deepEqual(models.map(s=>s.processNodeId),success?["review"]:[]);
    if (success) assert.equal(models[0]!.serverModel!.reportedModel,"org/actual");
    assert.doesNotMatch(JSON.stringify(manifest),/synthetic-format-key|openrouter\.ai|reply-id/);
  };
  const changed=(review.reviewSha256[0]==="0"?"1":"0")+review.reviewSha256.slice(1);
  for (const confirmation of [{actor:"other",reviewSha256:review.reviewSha256},{actor:"operator",reviewSha256:changed}]) {
    assert.throws(()=>store.decideApproval(id,true,"default",undefined,confirmation),/Данные передачи изменились/);
    assert.equal(await runServerModel(store),null);
    assert.equal(store.leaseNext(worker),null);
    assert.equal(requests.length,0);
    assert.deepEqual(registry.summary("default").calls,[]);
  }
  if (outcome==="rejection") {
    store.decideApproval(id,false,"default");
    assert.equal(await runServerModel(store),null);
    assert.equal(store.leaseNext(worker),null);
    assert.equal(requests.length,0);
    assert.deepEqual(registry.summary("default").calls,[]);
    assert.equal(store.getProcessInstance(String(instance.id))?.status,"cancelled");
    checkHistory();
    return;
  }
  store.decideApproval(id,true,"default",undefined,{actor:"operator",reviewSha256:review.reviewSha256});
  assert.equal(store.leaseNext(worker),null);
  if (outcome==="timeout") state.network="timeout";
  const result=await runServerModel(store);
  assert.equal(result?.reason,outcome==="success"?"lease.completed":"lease.failed");
  assert.equal(await runServerModel(store),null);
  assert.deepEqual(requests.map(r=>[r.method,r.path,r.calls]),[
    ["GET","/api/v1/models/org/writer/endpoints",0],["POST","/api/v1/chat/completions",1]]);
  const sent=JSON.parse(requests[1]!.body);
  assert.deepEqual(sent.messages,review.messages);
  assert.equal(sent.model,connection.model);
  assert.deepEqual(sent.provider.only,[options.upstream]);
  assert.equal(sent.provider.allow_fallbacks,false);
  const calls=registry.summary("default").calls;
  assert.equal(calls.length,1);
  assert.equal(calls[0]!.run_id,runId);
  assert.equal(calls[0]!.revision,connection.revision);
  assert.equal(calls[0]!.connection_id,connection.id);
  const receiptId=calls[0]!.id;
  assert.ok(typeof receiptId==="string");
  assert.equal(store.db.prepare("SELECT stage_id FROM model_calls WHERE id=?").get(receiptId)?.stage_id,id);
  if (outcome==="success") {
    assert.equal(calls[0]!.status,"settled");
    assert.equal(calls[0]!.charged_micros,203);
    const final=store.leaseNext(worker)!;
    assert.equal(final.stage.processNodeId,"publish");
    assert.equal(final.run.id,runId);
    assert.match(final.run.input,/Verified output/);
    assert.doesNotMatch(JSON.stringify(final),/synthetic-format-key|openrouter\.ai|reply-id/);
    store.completeLease(worker,final.leaseId,"Approved");
  } else {
    assert.equal(calls[0]!.status,"failed_unknown");
    assert.deepEqual(calls[0]!.details.providerFailure,{kind:"timeout"});
    assert.equal(calls[0]!.charged_micros,calls[0]!.details.reservation.reservedMicros);
    assert.equal(store.leaseNext(worker),null);
  }
  assert.equal(store.getProcessInstance(String(instance.id))?.status,outcome==="success"?"completed":"failed");
  checkHistory();
});

for (const format of formats) test("agent model preview measures "+format+" locally without authorizing a call",async t=>{
  const {store,registry,connection,requests,submit}=fixture(t,format);
  const agent={name:"Draft preview",role:"Editor",systemPrompt:"Reply concisely",model:connection.reference};
  const input={agent,sample:"Prepared input",revision:1};
  const before=registry.summary("default");
  const preview=store.checkAgentModel(input);
  assert.equal(preview.answerFormat,format);
  assert.equal(preview.model,options.model);
  assert.equal(preview.requestSha256,createHash("sha256").update(JSON.stringify(input)).digest("hex"));
  assert.ok(preview.budget);
  assert.doesNotMatch(JSON.stringify(preview),/synthetic-format-key|Reply concisely|Prepared input/);
  assert.throws(()=>store.checkAgentModel({...input,agent:{...agent,systemPrompt:"alice@example.org"}}),/защищённые данные/);
  assert.throws(()=>store.checkAgentModel({...input,sample:"alice@example.org"}),/защищённые данные/);
  assert.equal(requests.length,0);
  assert.deepEqual(registry.summary("default"),before);
  assert.throws(()=>store.createRun({name:"No grant",input:input.sample,approvalRequired:false,
    agentIds:[String(store.createCheckedAgent({draft:input,checkSha256:preview.checkSha256}).id)]}),/подтвердите публичность/);
  assert.equal(requests.length,0);
  const run=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed",failure(store,run.id));
  assert.deepEqual(requests.map(r=>r.method),["GET","POST"]);
  assert.equal(preview.budget.requestBytes,Buffer.byteLength(requests[1]!.body));
  assert.deepEqual(registry.summary("default").calls[0]!.details.budget,preview.budget);
  const draft={...input,agent:{...agent,name:"Blocked"}};
  const checked={draft,checkSha256:store.checkAgentModel(draft).checkSha256};
  setModelPolicy(store,"default","owner",{enabled:false,revision:0});
  assert.throws(()=>store.checkAgentModel(draft),/внешним моделям запрещена/);
  assert.throws(()=>store.createCheckedAgent(checked),/внешним моделям запрещена/);
  setModelPolicy(store,"default","owner",{enabled:true,revision:1});
  assert.throws(()=>store.createCheckedAgent(checked),/условия проверки/);
  assert.equal(requests.length,2);
});
