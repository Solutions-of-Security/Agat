import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { AgatApiClient } from "../src/api-client.js";
import { loadConfig } from "../src/config.js";
import { AgatStore } from "../src/database.js";
import { reconcileModelCall } from "../src/model-reconciliation.js";
import { fitsModelBudget } from "../src/model-journal.js";
import { createCoordinatorServer } from "../src/server.js";
import { close, listen } from "./helpers/programmatic-access.js";

const digest = () => createHash("sha256").update(randomUUID()).digest("hex");
const budget = {contextWindow:1024,maxTokens:100,estimatedInputTokens:700,requestBytes:156};
const reservation = {kind:"tokens",inputMicros:2,outputMicros:7,inputLimit:1024,outputLimit:100,reservedMicros:2748};
function fixture(t:TestContext) {
  const store = new AgatStore(":memory:", {seedDemo:false,credentialsKey:randomUUID(),modelEndpoints:["https://openrouter.ai/api/v1"]});
  t.after(()=>store.close());
  store.createProject({id:"other",name:"Other"});
  const registry=store.modelConnections;
  const connection=registry.create("default",{provider:"openrouter",name:"Synthetic",model:"fixture",upstream:"vendor",
    apiKey:"synthetic-test-key",inputMicros:2,outputMicros:7,contextWindow:1024,maxTokens:100,budgetMicros:9000},"admin");
  registry.limits("default",{budgetMicros:9000,runMicros:3000},"admin");
  function call(status="unknown",details:object={reservation,budget}) {
    const id=randomUUID(),runId=randomUUID();
    const body={connectionId:connection.id,runId,revision:1,reservedMicros:2748,receiptSha256:digest()};
    store.db.prepare(`INSERT INTO model_calls(id,project_id,connection_id,revision,run_id,stage_id,context_sha256,
      status,charged_micros,details_json,created_at) VALUES (?,'default',?,1,?,?,?,?,2748,?,?)`)
      .run(id,connection.id,runId,randomUUID(),digest(),status,JSON.stringify(details),new Date().toISOString());
    return {id,body,settle:(input:unknown)=>reconcileModelCall(store,"default",id,input,"operator")};
  }
  const summary=()=>registry.summary("default");
  const audits=()=>summary().audit.filter(row=>row.action==="reconcile");
  return {store,registry,connection,call,summary,audits};
}

test("the original rate replaces one hold, a retry is stable and a receipt cannot pay for a different call", t => {
  const {call,summary,registry,connection,audits,store}=fixture(t);
  const a=call("failed_unknown",{reservation,budget,requestId:"provider-id",inputTokens:10});
  const b=call();
  const updated=registry.update("default",connection.id,
    {revision:1,enabled:false,contextWindow:8192,inputMicros:30,outputMicros:50},"admin");
  assert.equal(updated.revision,2);
  assert.equal(updated.spentMicros,5496);
  assert.equal(updated.spentMicros,summary().connections[0]?.spentMicros);
  assert.equal(updated.inputMicros,30);
  assert.equal(updated.outputMicros,50);
  registry.limits("default",{revision:1,budgetMicros:0,runMicros:0},"admin");
  const usage={...a.body,inputTokens:10,outputTokens:5};
  assert.throws(()=>a.settle({...usage,inputTokens:11}),{status:409});
  const first=a.settle(usage);
  assert.equal(first.status,"failed_settled");
  assert.equal(first.chargedMicros,55);
  assert.deepEqual(a.settle({outputTokens:5,inputTokens:10,...a.body}),{...first,replayed:true});
  assert.throws(()=>a.settle({...usage,outputTokens:6}),{status:409});
  assert.throws(()=>a.settle({...a.body,costMicros:55}),{status:409});
  assert.throws(()=>b.settle({...b.body,costMicros:0,receiptSha256:usage.receiptSha256}),{status:409});
  assert.equal(summary().spentMicros,55+2748);
  assert.equal(summary().calls.find(x=>x.id===a.id)!.details.requestId,"provider-id");
  assert.equal(b.settle({...b.body,costMicros:5000}).chargedMicros,5000);
  assert.throws(()=>b.settle({...b.body,inputTokens:Number.MAX_SAFE_INTEGER,outputTokens:1}),{status:409});
  assert.equal(summary().spentMicros,5055);
  assert.deepEqual(audits().map(x=>x.actor),["operator","operator"]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM stages").get()!.n,0);
});

test("late amount requires an exact call and a terminal unknown charge, and commits with its audit", t=>{
  const {store,call,audits}=fixture(t);
  const a=call("unknown",{});
  const body={...a.body,costMicros:0};
  assert.throws(()=>reconcileModelCall(store,"other",a.id,body,"admin"),{status:404});
  for (const patch of [{connectionId:randomUUID()},{runId:randomUUID()},{revision:2},{reservedMicros:20}]) {
    assert.throws(()=>a.settle({...body,...patch}),{status:409});
  }
  for (const bad of [null,[],{...body,extra:true},{...body,inputTokens:1,outputTokens:2},
    {...body,costMicros:-1},{...body,costMicros:1.5},{...body,receiptSha256:"invoice text"},
    {...a.body,inputTokens:5},{...a.body,costMicros:2**53}]) {
    assert.throws(()=>a.settle(bad),{status:400});
  }
  for (const status of ["reserved","blocked","settled","failed_settled"]) {
    const locked=call(status);
    assert.throws(()=>locked.settle({...locked.body,costMicros:2}),{status:409});
  }
  // Older rows have no tariff. Only a confirmed statement amount can settle one.
  assert.throws(()=>a.settle({...a.body,inputTokens:1,outputTokens:2}),{status:409});
  assert.throws(()=>a.settle({...body,interrupted:true}),{status:409});
  const orphan=call("reserved");
  store.db.prepare("UPDATE model_calls SET created_at=? WHERE id=?").run("2000-01-01T00:00:00.000Z",orphan.id);
  assert.throws(()=>orphan.settle({...orphan.body,inputTokens:1,outputTokens:2,interrupted:true}),{status:409});
  store.db.exec("CREATE TEMP TRIGGER failure BEFORE UPDATE ON model_calls BEGIN SELECT RAISE(ABORT,'write failed'); END;");
  assert.throws(()=>a.settle(body),/write failed/);
  store.db.exec("DROP TRIGGER failure");
  assert.equal(audits().length,0);
  assert.equal(a.settle(body).chargedMicros,0);
  assert.equal(audits().length,1);
});

test("HTTP settlement validates the admin, project, receipt shape and replay without a provider request", async t=>{
  const {store,call,audits}=fixture(t);
  const {id,body}=call();
  const adminToken=randomUUID();
  const server=createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port:0,authMode:"legacy",adminToken,
    modelEndpoints:[],serveWeb:false,oidcEnabled:false,temporalEnabled:false,mcpEnabled:false,a2aEnabled:false,
    sandboxEnabled:false,localWorkerLauncherEnabled:false},store);
  const url=await listen(server);
  try {
    const path="/model-calls/"+id+"/settlement";
    const put=async (text:string,token:string=adminToken,project="default")=>{
      const response=await fetch(url+"/api/v1"+path,{method:"PUT",body:text,headers:{
        "content-type":"application/json","x-agat-admin-token":token,"x-agat-project-id":project}});
      await response.text();
      return response.status;
    };
    for (const invalid of [
      '{"revision":1,"inputMicros":10,"outputMicros":2,"inputMicros":1}',
      '{"revision":1,"inputMicros":1.0000000000000001,"outputMicros":2}',
    ]) {
      const patch=await fetch(url+"/api/v1/model-connections/"+body.connectionId,{method:"PATCH",headers:{
        "content-type":"application/json","x-agat-admin-token":adminToken},body:invalid});
      assert.equal(patch.status,400);
      await patch.text();
    }
    const limits=await fetch(url+"/api/v1/model-budgets",{method:"PUT",headers:{
      "content-type":"application/json","x-agat-admin-token":adminToken},
      body:'{"budgetMicros":9000,"runMicros":-1e-400}'});
    assert.equal(limits.status,400);
    await limits.text();
    assert.equal(store.modelConnections.summary("default").runMicros,3000);
    assert.equal(store.modelConnections.summary("default").connections[0]?.revision,1);
    const amount={...body,costMicros:200};
    const wire=JSON.stringify(amount);
    assert.ok([401,403].includes(await put(wire,"")));
    assert.equal(await put(wire,adminToken,"other"),404);
    assert.equal(await put('{"costMicros":0,'+wire.slice(1)),400);
    assert.equal(await put(wire+" ".repeat(4096)),413);
    for (const number of ["-1e-400","1.0000000000000001","0.1","1e2","-0"]) {
      const invalid='{"costMicros":'+number+','+JSON.stringify(body).slice(1);
      assert.equal(await put(invalid),400,number);
    }
    assert.equal(store.modelConnections.summary("default").spentMicros,2748);
    assert.equal(audits().length,0);
    const client=new AgatApiClient({url,adminToken});
    const pathForJournal="/model-connections?calls=held";
    const get=async (query:string,project="default",token:string=adminToken)=>{
      const result=await fetch(url+"/api/v1/model-connections?"+query,{headers:{
        "x-agat-admin-token":token,"x-agat-project-id":project}});
      await result.text();
      return result.status;
    };
    assert.ok([401,403].includes(await get("calls=held","default","wrong")));
    for (const query of ["calls=x","?calls=held","calls=held&calls=all","before=","extra=held","before="+id+"&before="+id]) {
      assert.equal(await get(query),400);
      await assert.rejects(client.request("GET","/model-connections?"+query),{code:"USAGE"});
    }
    assert.equal(await get("before="+id,"other"),400);
    assert.equal(await get("before="+randomUUID()),400);
    const holds=async(suffix="")=>await client.request("GET",pathForJournal+suffix) as ReturnType<typeof store.modelConnections.summary>;
    const pending=await holds();
    assert.equal(pending.heldMicros,2748);
    assert.equal(pending.confirmedMicros,0);
    assert.deepEqual(pending.calls.map(c=>c.id),[id]);
    assert.deepEqual((await holds("&before="+id)).calls,[]);
    assert.equal(JSON.stringify(pending).includes("synthetic-test-key"),false);
    const response=await client.request("PUT",path,amount) as {id:string;chargedMicros:number;status:string;replayed:boolean};
    assert.equal(response.id,id);
    assert.equal(response.chargedMicros,200);
    assert.equal(response.status,"settled");
    assert.equal(response.replayed,false);
    const after=await holds();
    assert.equal(after.confirmedMicros,200);
    assert.equal(after.heldMicros,0);
    assert.deepEqual(after.calls,[]);
    assert.deepEqual(await client.request("PUT",path,amount),{...response,replayed:true});
    assert.equal(await put(JSON.stringify({...amount,costMicros:1})),409);
    for (const wrong of [path+"?method=PUT",path+"/more",path.replace(id,"other")]) {
      await assert.rejects(client.request("PUT",wrong,amount),{code:"USAGE"});
    }
    assert.equal(audits().length,1);
  } finally { await close(server); }
});

test("a present but inconsistent tariff snapshot blocks either type of manual receipt", t=>{
  const {call,audits}=fixture(t);
  for (const details of [
    {reservation:null,budget},{reservation},{reservation:{...reservation,reservedMicros:1},budget},
    {reservation:{...reservation,inputLimit:512,inputMicros:4},budget},
    {reservation:{...reservation,outputLimit:50,outputMicros:14},budget},
    {reservation:{kind:"fixed",reservedMicros:2748},budget},
  ]) {
    const a=call("unknown",details);
    assert.throws(()=>a.settle({...a.body,costMicros:5}),{status:409});
    assert.throws(()=>a.settle({...a.body,inputTokens:10,outputTokens:2}),{status:409});
  }
  assert.deepEqual(audits(),[]);
});

test("the ledger separates holds from confirmed charges across pages, stages and connections", t=>{
  const {store,registry,connection,call,summary}=fixture(t);
  const other=registry.create("default",{provider:"openrouter",name:"Second",model:"test",upstream:"vendor",
    apiKey:"synthetic-other-key",inputMicros:2,outputMicros:7,contextWindow:1024,maxTokens:100,budgetMicros:9000},"admin");
  const reserved=call("reserved"), pending=call("failed_unknown"), paid=call("unknown"), blocked=call("blocked");
  store.db.prepare("UPDATE model_calls SET charged_micros=0 WHERE id=?").run(blocked.id);
  store.db.prepare("UPDATE model_calls SET run_id=? WHERE id=?").run(pending.body.runId,paid.id);
  store.db.prepare("UPDATE model_calls SET connection_id=? WHERE id=?").run(other.id,reserved.id);
  paid.settle({...paid.body,runId:pending.body.runId,costMicros:55});
  const held=registry.summary("default",{calls:"held"});
  assert.deepEqual(held.calls.map(c=>c.id).sort(),[reserved.id,pending.id].sort());
  assert.equal(held.nextBefore,null);
  assert.equal(held.callFilter,"held");
  assert.deepEqual(held.calls.find(c=>c.id===pending.id)?.runSpend,
    {spentMicros:2803,confirmedMicros:55,heldMicros:2748});
  const charges=({spentMicros,confirmedMicros,heldMicros}:typeof held.calls[number]["runSpend"])=>
    [spentMicros,confirmedMicros,heldMicros];
  assert.deepEqual(charges(held),[5551,55,5496]);
  assert.deepEqual(charges(held.connections.find(c=>c.id===connection.id)!),[2803,55,2748]);
  assert.deepEqual(charges(held.connections.find(c=>c.id===other.id)!),[2748,0,2748]);
  pending.settle({...pending.body,costMicros:3000});
  const final=summary();
  assert.deepEqual(charges(final),[5803,3055,2748]);
  assert.deepEqual(charges(final.calls.find(c=>c.id===paid.id)!.runSpend),[3055,3055,0]);
  assert.equal(final.calls.find(c=>c.id===pending.id)?.status,"failed_settled");
  assert.deepEqual(charges(registry.summary("other")),[0,0,0]);
});

test("equal timestamps, late settlement and filtered pages keep older charges reachable exactly once", t=>{
  const {store,call,registry,summary}=fixture(t);
  const pending=Array.from({length:32},()=>call());
  const paid=Array.from({length:31},()=>call("settled"));
  store.db.prepare(`UPDATE model_calls SET created_at=CASE WHEN status='settled'
    THEN '2026-01-02T00:00:00.000Z' ELSE '2026-01-01T00:00:00.000Z' END`).run();
  const ordered=(calls:typeof pending)=>calls.map(c=>c.id).sort().reverse();
  const first=summary();
  assert.equal(first.callFilter,"all");
  assert.equal(first.calls.length,30);
  assert.equal(first.nextBefore,first.calls.at(-1)?.id);
  const second=registry.summary("default",{calls:"all",before:first.nextBefore!});
  const third=registry.summary("default",{calls:"all",before:second.nextBefore!});
  assert.equal(third.nextBefore,null);
  assert.deepEqual([...first.calls,...second.calls,...third.calls].map(c=>c.id),[...ordered(paid),...ordered(pending)]);
  const page=registry.summary("default",{calls:"held"});
  assert.equal(page.calls.length,30);
  const last=pending.find(c=>c.id===page.nextBefore)!;
  last.settle({...last.body,costMicros:0});
  const older=registry.summary("default",{calls:"held",before:page.nextBefore!});
  assert.deepEqual([...page.calls,...older.calls].map(c=>c.id),ordered(pending));
  assert.equal(older.nextBefore,null);
  assert.equal(older.heldMicros,31*2748);
  assert.equal(older.confirmedMicros,31*2748);
  assert.equal(older.spentMicros,62*2748);
});

test("a late settlement and a larger provider response cannot overflow the ledger or reopen a budget", t=>{
  const {store,call,summary,connection}=fixture(t);
  const manual=call(), provider=call("reserved");
  const max=Number.MAX_SAFE_INTEGER;
  manual.settle({...manual.body,costMicros:max-2748});
  assert.equal(summary().spentMicros,max);
  // The already dispatched provider confirms one unit above its ceiling.
  store.db.prepare("UPDATE model_calls SET status='settled', charged_micros=2749 WHERE id=?").run(provider.id);
  const first=summary();
  assert.equal(first.spentMicros,"9007199254740992");
  assert.equal(first.confirmedMicros,"9007199254740992");
  assert.equal(first.heldMicros,0);
  assert.equal(first.connections[0]!.spentMicros,first.spentMicros);
  const late=call();
  late.settle({...late.body,costMicros:1});
  assert.equal(summary().confirmedMicros,"9007199254740993");

  // Also exceed SQLite's signed SUM accumulator, keeping individual lines valid.
  const insert=store.db.prepare(`INSERT INTO model_calls(id,project_id,connection_id,revision,run_id,stage_id,
    context_sha256,status,charged_micros,details_json,created_at)
    VALUES (?,'default',?,1,?,?,?,'failed_settled',?,'{}',?)`);
  store.atomic(()=>{
    for (let i=0;i<1025;i++) insert.run(randomUUID(),connection.id,provider.body.runId,randomUUID(),
      digest(),max,"2026-01-01T00:00:00.000Z");
  });
  const result=summary();
  const batch=BigInt(max)*1025n;
  assert.equal(result.spentMicros,String(batch+BigInt(max)+2n));
  assert.equal(result.confirmedMicros,result.spentMicros);
  assert.equal(result.connections[0]?.spentMicros,result.spentMicros);
  assert.equal(result.calls.find(c=>c.id===provider.id)?.runSpend.spentMicros,String(batch+2749n));
  assert.equal(fitsModelBudget(store.db,"default",connection.id,provider.body.runId,1,max,max,max),false);
  assert.doesNotThrow(()=>JSON.stringify(result));
});
