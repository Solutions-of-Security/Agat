import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { api } from "../src/lib/api.ts";
import { setActiveProjectId } from "../src/lib/auth.ts";
import { modelEditContext } from "../src/components/model-edit-context.ts";
import type { ModelCallSummary } from "../src/types.ts";
import { canSettle, canSettleTokens, checkedSettlement, previewSettlement, receiptDigest, receiptLineValid } from "../src/components/model-settlement.ts";

const row: ModelCallSummary={
  id:randomUUID(),connection_id:randomUUID(),run_id:randomUUID(),revision:4,status:"failed_unknown",
  charged_micros:2748,created_at:"2026-01-01T00:00:00.000Z",details:{
    reservation:{kind:"tokens",reservedMicros:2748,inputLimit:1024,outputLimit:100,inputMicros:2,outputMicros:7},
    budget:{contextWindow:1024,maxTokens:100,estimatedInputTokens:800,requestBytes:256},inputTokens:10,totalTokens:15
  }
};
const fields={mode:"amount" as const,amount:"0.000123",input:"10",output:"5"};
const line={method:"id" as const,value:"Редакция / 23 / 7"};
const digest=createHash("sha256").update(line.value,"utf8").digest("hex");
const expected={callId:row.id,failed:true,costMicros:123,body:{runId:row.run_id,connectionId:row.connection_id,
  revision:4,reservedMicros:2748,receiptSha256:digest,costMicros:123}};
const reply={id:row.id,chargedMicros:123,status:"failed_settled",replayed:false,recordedAt:"2026-01-02T00:00:00.000Z"};

test("receipt matching uses only a validated line digest",async()=>{
  assert.equal(await receiptDigest(line),digest);
  assert.equal(await receiptDigest({method:"hash",value:digest}),digest);
  assert.equal(receiptLineValid({method:"hash",value:line.value}),false);
  for (const value of [""," a","a ","a\tb","a\nb","\ud800","a".repeat(513)]) {
    await assert.rejects(receiptDigest({method:"id",value}));
  }
  assert.deepEqual(checkedSettlement(reply,expected),{recordedAt:reply.recordedAt,replayed:false});
  assert.deepEqual(checkedSettlement({...reply,status:"settled",replayed:true},{...expected,failed:false}),
    {recordedAt:reply.recordedAt,replayed:true});
  for (const patch of [{id:"other"},{status:"settled"},{replayed:1},{chargedMicros:0},{recordedAt:"yesterday"}]) {
    assert.throws(()=>checkedSettlement({...reply,...patch},expected));
  }
});

test("only a held charge from a finished dispatch can be reconciled using its saved rates",()=>{
  for (const status of ["reserved","settled","blocked","failed_settled"] as const) {
    assert.equal(canSettle({...row,status}),false);
  }
  assert.equal(canSettle({...row,charged_micros:0}),false);
  assert.equal(canSettle({...row,charged_micros:2747}),false);
  const byTokens={...fields,mode:"tokens" as const};
  const preview=previewSettlement(row,byTokens)!;
  assert.equal(preview.costMicros,55);
  assert.deepEqual(preview.body,{connectionId:row.connection_id,runId:row.run_id,revision:4,reservedMicros:2748,inputTokens:10,outputTokens:5});
  for(const patch of [{input:"9",output:"6"},{output:"6"},{input:""},{output:"2e0"}]) {
    assert.equal(previewSettlement(row,{...byTokens,...patch}),null);
  }
  const legacy={...row,details:{}};
  assert.equal(previewSettlement(legacy,byTokens),null);
  assert.equal(previewSettlement(legacy,fields)?.costMicros,123);
  const fixed:ModelCallSummary={...row,details:{reservation:{kind:"fixed",reservedMicros:2748}}};
  assert.equal(previewSettlement(fixed,byTokens),null);
  for(const amount of ["","0,0000001","-0","1e5","1.50.3","9007199254.740992"]) {
    assert.equal(previewSettlement(fixed,{...fields,amount}),null);
  }
  for (const [amount,cost] of [["0",0],["9007199254,740991",Number.MAX_SAFE_INTEGER],["0.002749",2749]] as const) {
    assert.equal(previewSettlement(fixed,{...fields,amount})?.costMicros,cost);
  }
});

test("settlement sends a single PUT and does not accept a partial, stale or unauthorized response",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"window");
  Object.defineProperty(globalThis,"window",{value:{localStorage:{getItem:()=>null}},configurable:true});
  t.after(()=>{
    setActiveProjectId("default");
    if(previous) Object.defineProperty(globalThis,"window",previous);
    else Reflect.deleteProperty(globalThis,"window");
  });
  setActiveProjectId("alpha");
  let calls=0,status=401;
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    calls++;
    assert.equal(url,"/api/v1/model-calls/"+row.id+"/settlement");
    assert.equal(init.method,"PUT");
    assert.equal(init.redirect,"error");
    assert.equal(new Headers(init.headers).get("x-agat-project-id"),"alpha");
    assert.deepEqual(JSON.parse(String(init.body)),expected.body);
    return Response.json(reply,{status});
  });
  const check=modelEditContext();
  await assert.rejects(api.settleModelCall(expected,check),{status:401});
  status=206;
  await assert.rejects(api.settleModelCall(expected,check));
  status=200;
  assert.equal((await api.settleModelCall(expected,check)).replayed,false);
  setActiveProjectId("beta");
  await assert.rejects(api.settleModelCall(expected,check),/Проект или сеанс/);
  assert.equal(calls,3);
});

test("only a server-confirmed interruption opens a reservation and binds both receipt formats",()=>{
  const pending={...row,status:"reserved" as const};
  const stopped={...pending,interrupted:true as const};
  assert.equal(previewSettlement(pending,fields),null);
  assert.equal(canSettle({...row,interrupted:true}),false);
  assert.equal(canSettle({...stopped,charged_micros:0}),false);
  assert.equal(canSettle({...stopped,interrupted:"true"} as unknown as ModelCallSummary),false);
  assert.equal(canSettle({...stopped,status:"failed_settled"}),false);
  const amount=previewSettlement(stopped,fields)!;
  const tokens=previewSettlement(stopped,{...fields,mode:"tokens"})!;
  assert.equal(amount.body.interrupted,true);
  assert.equal(amount.costMicros,123);
  assert.equal(tokens.body.interrupted,true);
  assert.equal(tokens.costMicros,55);
  assert.equal(previewSettlement({...stopped,details:{}},fields)?.body.interrupted,true);
  assert.equal(previewSettlement({...stopped,details:{}},{...fields,mode:"tokens"}),null);
});

test("a receipt with possible server tools requires a full amount even with coherent counters",()=>{
  const tokens={...fields,mode:"tokens" as const};
  assert.equal(canSettleTokens(row),true);
  assert.equal(previewSettlement(row,tokens)?.costMicros,55);
  for (const serverTools of ["reported","unverified",null,undefined,"unknown"]) {
    const marked={...row,details:{...row.details,serverTools}} as ModelCallSummary;
    assert.equal(canSettle(marked),true);
    assert.equal(canSettleTokens(marked),false);
    assert.equal(previewSettlement(marked,tokens),null);
    for (const amount of ["0","0.000123"]) {
      assert.deepEqual(previewSettlement(marked,{...fields,amount}),previewSettlement(row,{...fields,amount}));
    }
  }
});
