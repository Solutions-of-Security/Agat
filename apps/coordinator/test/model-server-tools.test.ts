import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { AgatStore } from "../src/database.js";
import { modelCharge } from "../src/model-billing.js";
import { pinned } from "../src/model-connections.js";
import { parseModelJson } from "../src/model-context.js";
import { runServerModel } from "../src/model-executor.js";
import { adapters, type ModelReceipt } from "../src/model-providers.js";
import { reconcileModelCall } from "../src/model-reconciliation.js";

const reservation={kind:"tokens" as const,reservedMicros:4224,inputLimit:4096,outputLimit:128,inputMicros:1,outputMicros:1};
const router=adapters.openrouter;
const answer={id:"reply-1",model:"vendor/fixture",provider:"Vendor",
  choices:[{finish_reason:"stop",message:{content:"only for approved calls"}}]};
const counts={prompt_tokens:11,completion_tokens:5,total_tokens:16};
const raw=(value:string)=>parseModelJson(Buffer.from(value)) as Record<string,unknown>;

test("explicit zero, null and missing server counts do not add a usage charge",()=>{
  for(const usage of [{}, {server_tool_use:null},{server_tool_use:{}},
    {server_tool_use:{tool_calls_requested:0,tool_calls_executed:0,web_search_requests:null},
      server_tool_use_details:{web_search_requests:0}}]) {
    const result=router.parse({...answer,usage:{...counts,...usage}});
    assert.equal(result.text,"only for approved calls");
    assert.equal(result.serverTools,undefined);
    assert.equal(modelCharge(reservation,result),16);
  }
  const compatible=adapters["openai-compatible"].parse({...answer,usage:{...counts,server_tool_use:{other:2}}});
  assert.equal(compatible.serverTools,undefined);
});

test("reported and uncertain server activity reject the text after recording the full cost or holding the reserve",()=>{
  for(const field of ["server_tool_use","server_tool_use_details"]) {
    for (const counter of ["web_search_requests","tool_calls_requested","tool_calls_executed"]) {
      for (const [value,flag] of [[1,"reported"],[-1,"unverified"],["0","unverified"],[0.1,"unverified"]] as const) {
        const body={...answer,usage:{...counts,[field]:{[counter]:value}}};
        let recorded:ModelReceipt|undefined;
        assert.throws(()=>router.parse(body,r=>{recorded=r;}),/серверн/);
        assert.equal(recorded?.serverTools,flag);
        assert.equal(modelCharge(reservation,recorded),null);
        for (const [cost,expected] of [[0,0],[0.000004,4]] as const) {
          const receipt=router.receipt({...answer,usage:{...body.usage,cost}});
          assert.equal(modelCharge(reservation,receipt),expected);
        }
      }
    }
    for (const value of [[],true,1,{unknown_counter:1}]) {
      assert.equal(router.receipt({usage:{[field]:value}}).serverTools,"unverified");
    }
  }
  const mixed=router.receipt({usage:{server_tool_use:"wrong",server_tool_use_details:{web_search_requests:1}}});
  assert.equal(mixed.serverTools,"reported");
  const invalid=router.receipt({usage:{...counts,cost:-1,server_tool_use:{web_search_requests:1}}});
  assert.deepEqual(invalid,{serverTools:"reported"});
  assert.equal(modelCharge(reservation,invalid),null);
});

test("tool counters retain their raw precision in the two selected nested objects only",()=>{
  for (const number of ["1e-400","-0","1.00000000000000000001","1e999"]) {
    const body=raw('{"usage":{"server_tool_use":{"web_search_requests":'+number+'}}}');
    assert.equal(router.receipt(body).serverTools,"unverified");
  }
  const data=raw('{"usage":{"server_tool_use":{"tool_calls_executed":0.00},'+
    '"array":[{"tool_calls_executed":1.0}],"server_tool_use_details":{"tool_calls_requested":2e0}},'+
    '"unrelated":{"server_tool_use_details":{"tool_calls_requested":1e-400}}}');
  assert.equal(router.receipt(data).serverTools,"reported");
  assert.deepEqual(data.unrelated,{server_tool_use_details:{tool_calls_requested:0}});
  assert.throws(()=>raw('{"usage":{"server_tool_use":{"tool_calls_executed":0,"tool_calls_\\u0065xecuted":1}}}'));
});

test("server tool charges stay visible on HTTP success and failure and only a full statement amount can replace a hold",async t=>{
  const store=new AgatStore(":memory:",{seedDemo:false,credentialsKey:"synthetic-tools-receipt-key",
    modelEndpoints:["https://openrouter.ai/api/v1"]});
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();store.close();});
  const registry=store.modelConnections;
  const connection=registry.create("default",{name:"Cloud",provider:"openrouter",model:"vendor/fixture",upstream:"vendor",
    apiKey:"synthetic-provider-key",budgetMicros:100000,contextWindow:4096,maxTokens:128,inputMicros:1,outputMicros:1},"admin");
  registry.limits("default",{budgetMicros:100000,runMicros:10000},"admin");
  const agent=store.createAgent({name:"Writer",role:"Test",model:connection.reference,systemPrompt:"Reply"});
  let sends=0;
  let statusCode=200;
  let payload="";
  t.mock.method(dns,"lookup",async ()=>[{address:"2001:4860:abcd::1",family:6}]);
  t.mock.method(https,"request",(_options:unknown,callback:(response:EventEmitter)=>void)=>{
    sends++;
    return Object.assign(new EventEmitter(),{
      setTimeout(){},write(){},
      end(){
        const response=Object.assign(new EventEmitter(),{statusCode,headers:{}});
        callback(response);
        response.emit("data",Buffer.from(payload));
        response.emit("end");
      },
    });
  });
  syncBuiltinESMExports();
  for (const [http,extra,flag,cost,shape] of [
    [200,'"server_tool_use":{"web_search_requests":1},"cost":0.000123',"reported",123],
    [200,'"server_tool_use":{"tool_calls_requested":1},"cost":0',"reported",0],
    [200,'"server_tool_use":{"tool_calls_executed":1}',"reported",null],
    [200,'"server_tool_use_details":{"web_search_requests":1e-400}',"unverified",null],
    [429,'"server_tool_use_details":{"web_search_requests":3},"cost":0.000002',"reported",2],
    [429,'"server_tool_use_details":{"tool_calls_executed":1},"cost":-1',"reported",null],
    [429,'"server_tool_use":{"web_search_requests":"bad"}',"unverified",null],
    [200,'"server_tool_use":{"tool_calls_executed":1,"tool_calls_executed":0},"cost":0',"unverified",null],
    [429,'"\\u0073erver_tool_use_details":{"tool_calls_executed":0,"tool_calls_\\u0065xecuted":1},"cost":0',"unverified",null],
    [200,'"server_tool_use":{"web_search_requests":1},"duplicate":1,"duplicate":2',"unverified",null],
    [200,'"server_tool_use":{"web_search_requests":1},"cost":0',"unverified",null,"usage-array"],
    [429,'"server_tool_use":{"web_search_requests":1},"cost":0',"unverified",null,"usage-array"],
    [200,'"server_tool_use":{"web_search_requests":1},"cost":0',"unverified",null,"root-array"],
    [429,'"server_tool_use":{"web_search_requests":1},"cost":0',"unverified",null,"root-array"],
  ] as const) {
    const start=sends;
    statusCode=http;
    payload=JSON.stringify(http===200 ? answer : {error:{message:"untrusted"}}).slice(0,-1)
      +',"usage":{"prompt_tokens":11,"completion_tokens":5,"total_tokens":16,'+extra+'}}';
    if (shape==="usage-array") payload='{"usage":[{'+extra+'}]}';
    if (shape==="root-array") payload="["+payload+"]";
    const run=store.createRun({name:"Test",agentIds:[String(agent.id)],input:"Example",approvalRequired:false,
      publicModelContext:[pinned(connection)]});
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    assert.equal(await runServerModel(store),null);
    assert.equal(sends,start+1);
    const summary=registry.summary("default");
    const call=summary.calls.find(row=>row.run_id===run.id)!;
    assert.equal(call.details.serverTools,flag);
    assert.equal(call.status,cost===null ? "failed_unknown" : "failed_settled");
    assert.equal(call.charged_micros,cost ?? reservation.reservedMicros);
    assert.doesNotMatch(JSON.stringify([call,store.getRunTrace(run.id)]),/only for approved calls|untrusted/);
    if (cost===null) {
      const base={connectionId:connection.id,runId:run.id,revision:1,reservedMicros:reservation.reservedMicros,
        receiptSha256:String(sends).padStart(64,"0")};
      const settle=(fields:object)=>reconcileModelCall(store,"default",String(call.id),{...base,...fields},"admin");
      assert.throws(()=>settle({inputTokens:11,outputTokens:5}),{status:409});
      assert.equal(registry.summary("default").calls.find(row=>row.run_id===run.id)!.status,"failed_unknown");
      const costMicros=flag==="unverified" ? 0 : 201;
      const receipt=settle({costMicros});
      assert.equal(receipt.status,"failed_settled");
      assert.equal(receipt.chargedMicros,costMicros);
      assert.deepEqual(settle({costMicros}),{...receipt,replayed:true});
      const updated=registry.summary("default").calls.find(row=>row.run_id===run.id)!;
      assert.equal(updated.details.serverTools,flag);
      assert.equal(updated.details.reconciliation?.source,"amount");
      assert.equal(updated.charged_micros,costMicros);
      assert.equal(sends,start+1);
    }
  }
});
