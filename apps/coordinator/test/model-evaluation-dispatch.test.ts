import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test, type TestContext } from "node:test";

import { AgatStore } from "../src/database.js";
import { runServerModel } from "../src/model-executor.js";
import { pinned } from "../src/model-connections.js";

async function fixture(t: TestContext) {
  const calls: string[] = [];
  const labels = new Map<string,unknown>();
  const server = http.createServer(async (req,res)=>{
    let body = "";
    for await (const chunk of req) body += chunk;
    const {model} = JSON.parse(body);
    calls.push(model);
    const content = model === "judge" ? JSON.stringify({overallScore:93,rationale:"Correct"}) : "approved";
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({model:labels.has(model) ? labels.get(model) : model,done:true,done_reason:"stop",
      prompt_eval_count:12,eval_count:4,message:{role:"assistant",content}}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = "http://127.0.0.1:" + address.port;
  const store = new AgatStore(":memory:",{seedDemo:false,modelEndpoints:[endpoint]});
  t.after(()=>store.close());
  const connect = (model:string)=>store.modelConnections.create("default",{
    name:model,provider:"ollama",endpoint,model,maxTokens:256,contextWindow:8192,
  },"owner");
  const writer=connect("writer"), judge=connect("judge");
  const draft={agent:{name:"Writer",role:"Editor",systemPrompt:"Answer briefly.",model:writer.reference},
    revision:writer.revision,sample:"Another example"};
  const agentId=String(store.createCheckedAgent({draft,checkSha256:store.checkAgentModel(draft).checkSha256}).id);
  const promptId=String(store.listPromptRegistry().find(p=>p.agentId===agentId)!.id);
  const datasetId=String(store.createEvalDataset({name:"Review",examples:[{input:"Question",requiredTerms:["approved"]}]}).id);
  const input={agentId,promptId,datasetId,name:"Local check",promptVersion:1,model:pinned(writer)};
  const id=String(store.createEvalExperiment(input).id);
  const submit=()=>store.judgeEvalExperiment(id,{model:pinned(judge)});
  const promote=()=>store.promotePrompt(promptId,{version:1,experimentId:id});
  const read=()=>store.getEvalExperiment(id)!;
  const receipts=()=>store.modelConnections.summary("default").calls;
  return {store,calls,labels,writer,judge,input,id,submit,promote,read,receipts};
}

test("a checked local agent and its judge run through the adapters and keep separate receipts",async t=>{
  const {store,writer,judge,input,submit,promote,read,receipts,calls}=await fixture(t);
  assert.deepEqual(calls,[]);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  assert.equal((read().gates as Record<string,unknown>).overall,"pending");
  assert.throws(promote,/quality gate/);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(read().qualityScore,93);
  assert.equal(promote()?.activeModel,writer.reference);
  assert.deepEqual(calls,["writer","judge"]);
  const history=receipts();
  assert.equal(history.length,2);
  for (const connection of [writer,judge]) {
    const row=history.find(call=>call.connection_id===connection.id)!;
    assert.equal(row.revision,connection.revision);
    assert.equal(row.details.actualModel,connection.model);
    assert.equal(row.status,"settled");
    assert.equal(row.charged_micros,0);
  }
  store.modelConnections.update("default",writer.id,{revision:1,enabled:true},"owner");
  assert.throws(promote,/Версия подключения|quality gate|проверку/);
  assert.throws(()=>store.createEvalExperiment(input),/версия/);
  assert.equal(await runServerModel(store),null);
  assert.equal(receipts().length,2);
});

for (const stage of ["writer","judge"]) {
  for (const label of ["different",{name:"writer"},null]) {
    test("a conflicting "+stage+" response cannot pass a Golden evaluation: "+JSON.stringify(label),async t=>{
      const {store,calls,labels,submit,promote,read,receipts}=await fixture(t);
      labels.set(stage,label);
      if (stage==="judge") {
        assert.equal((await runServerModel(store))?.reason,"lease.completed");
        submit();
      }
      assert.equal((await runServerModel(store))?.reason,"lease.failed");
      const row=receipts().find(call=>call.details.model===stage)!;
      assert.equal(row.status,"failed_settled");
      assert.equal(row.charged_micros,0);
      assert.equal(row.details.actualModel,typeof label==="string" ? label : undefined);
      assert.notEqual((read().gates as Record<string,unknown>).overall,"pass");
      assert.throws(promote,/quality gate/);
      assert.equal(await runServerModel(store),null);
      assert.deepEqual(calls,stage==="judge" ? ["writer","judge"] : ["writer"]);
    });
  }
}

test("missing optional labels stay absent and ordinary text runs can report a different alias",async t=>{
  const {store,labels,input,submit,read,receipts,calls}=await fixture(t);
  labels.set("writer",undefined);
  labels.set("judge",undefined);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(read().qualityScore,93);
  assert.equal(receipts().length,2);
  for (const call of receipts()) assert.equal(call.details.actualModel,undefined);
  assert.equal((read().items as {metrics:{model?:string}}[])[0]!.metrics.model,undefined);
  labels.set("writer","writer:latest");
  const run=store.createRun({name:"Ordinary",input:"Question",agentIds:[input.agentId],approvalRequired:false});
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const receipt=receipts().find(call=>call.run_id===run.id)!;
  assert.equal(receipt.status,"settled");
  assert.equal(receipt.details.actualModel,"writer:latest");
  const metrics=store.db.prepare("SELECT metrics_json FROM stages WHERE run_id=?").get(String(run.id))!;
  assert.equal(JSON.parse(String(metrics.metrics_json)).model,"writer");
  assert.deepEqual(calls,["writer","judge","writer"]);
});

test("rotating a checked connection while an evaluation waits cannot redirect the request",async t=>{
  const {store,writer,promote,receipts,calls}=await fixture(t);
  store.modelConnections.update("default",writer.id,{revision:1,enabled:true},"owner");
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.throws(promote,/quality gate/);
  assert.deepEqual(calls,[]);
  assert.deepEqual(receipts(),[]);
});

for (const evidence of ["candidate","batch","review"]) test("removing a judge run cannot restore an automatic pass: "+evidence,async t=>{
  const {store,submit,read,promote}=await fixture(t);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  const judge=String((read().items as {judgeRunId:string}[])[0]!.judgeRunId);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  if (evidence==="review") assert.equal(read().qualityScore,93);
  const remove = evidence==="batch" ? "eval.judge.requested" : "eval.judge.batch.created";
  assert.equal(store.db.prepare("DELETE FROM events WHERE type=?").run(remove).changes,1);
  if (evidence==="review") {
    assert.equal(store.db.prepare("DELETE FROM events WHERE type='eval.judge.requested'").run().changes,1);
  }
  assert.equal(store.db.prepare("DELETE FROM runs WHERE id=?").run(judge).changes,1);
  assert.equal(read().qualityScore,null);
  assert.notEqual((read().gates as Record<string,unknown>).overall,"pass");
  assert.throws(promote,/quality gate/);
});
