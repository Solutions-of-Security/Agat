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
  const verdict={text:JSON.stringify({overallScore:93,rationale:"Correct"})};
  const server = http.createServer(async (req,res)=>{
    let body = "";
    for await (const chunk of req) body += chunk;
    const {model} = JSON.parse(body);
    calls.push(model);
    const content = model === "judge" ? verdict.text : "approved";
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
  return {store,calls,labels,writer,judge,input,id,submit,promote,read,receipts,verdict};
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

const damage = {
  missing:"DELETE FROM model_calls",
  project:"UPDATE model_calls SET project_id='other'",
  tools:"UPDATE model_calls SET details_json=json_set(details_json,'$.serverTools','reported')",
  failure:"UPDATE model_calls SET details_json=json_set(details_json,'$.providerFailure','unknown')",
  route:"UPDATE model_calls SET details_json=json_set(details_json,'$.execution.route','another')",
  attempt:"UPDATE model_calls SET id='other-'||id",
  stage:"UPDATE model_calls SET stage_id='other-'||stage_id",
  run:"UPDATE model_calls SET run_id='other-'||run_id",
  revision:"UPDATE model_calls SET revision=revision+1",
  status:"UPDATE model_calls SET status='failed_settled'",
  cost:"UPDATE model_calls SET charged_micros=1",
  malformed:"UPDATE model_calls SET details_json='{'",
  reported:"UPDATE model_calls SET details_json=json_set(details_json,'$.actualModel','another')",
  requested:"UPDATE model_calls SET details_json=json_set(details_json,'$.model','another')",
  provider:"UPDATE model_calls SET details_json=json_set(details_json,'$.provider','openrouter')",
};

for (const stage of ["writer","judge"]) {
  for (const [fault,sql] of Object.entries(damage)) test("invalid "+stage+" receipt blocks promotion: "+fault,async t=>{
    const {store,submit,read,promote,receipts,writer,judge,calls}=await fixture(t);
    assert.equal((await runServerModel(store))?.reason,"lease.completed");
    submit();
    assert.equal((await runServerModel(store))?.reason,"lease.completed");
    assert.equal(read().qualityScore,93);
    assert.equal((read().gates as Record<string,unknown>).overall,"pass");
    const row=receipts().find(c=>c.connection_id===(stage==="writer" ? writer : judge).id)!;
    if (fault==="project") store.createProject({id:"other",name:"Other"});
    assert.equal(store.db.prepare(sql+" WHERE id=?").run(String(row.id)).changes,1);
    assert.notEqual((read().gates as Record<string,unknown>).overall,"pass");
    assert.throws(promote,/quality gate|проверку/);
    assert.deepEqual(calls,["writer","judge"]);
  });
}

for (const stage of ["writer","judge"]) test("a second output cannot reuse a "+stage+" receipt",async t=>{
  const {store,submit,read,promote,receipts,writer,judge}=await fixture(t);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(read().qualityScore,93);
  const row=receipts().find(c=>c.connection_id===(stage==="writer" ? writer : judge).id)!;
  store.db.prepare(`INSERT INTO stages(id,run_id,agent_id,position,status,output,agent_snapshot_json,created_at,updated_at)
    SELECT 'extra-'||id,run_id,agent_id,1,status,output,agent_snapshot_json,created_at,updated_at
    FROM stages WHERE run_id=?`).run(String(row.run_id));
  assert.notEqual((read().gates as Record<string,unknown>).overall,"pass");
  assert.throws(promote,/quality gate|проверку/);
});

test("a server judge needs one review event for this exact item and experiment", async t => {
  const {store, submit, read, promote} = await fixture(t);
  assert.equal((await runServerModel(store))?.reason, "lease.completed");
  submit();
  assert.equal((await runServerModel(store))?.reason, "lease.completed");
  const result = read();
  assert.equal(result.qualityScore, 93);
  const run = (result.items as {judgeRunId: string}[])[0]!.judgeRunId;
  const original = String(store.db.prepare(`SELECT data_json FROM events
    WHERE type='eval.judge.review.created' AND run_id=?`).get(run)!.data_json);
  const event = JSON.parse(original);
  const update = store.db.prepare("UPDATE events SET data_json=? WHERE type='eval.judge.review.created' AND run_id=?");
  const expectRejected = () => {
    assert.notEqual((read().gates as Record<string,unknown>).overall, "pass");
    assert.throws(promote, /quality gate|проверку/);
  };
  for (const data of [
    JSON.stringify({...event, itemId: "another-item"}),
    JSON.stringify({...event, experimentId: "another-experiment"}),
    JSON.stringify({...event, overallScore: 100}),
    JSON.stringify({...event, rawOutputSha256: "0".repeat(64)}),
    "{",
  ]) {
    assert.equal(update.run(data, run).changes, 1);
    expectRejected();
    update.run(original, run);
    assert.equal(read().qualityScore, 93);
  }
  assert.equal(store.db.prepare(`INSERT INTO events(run_id, stage_id, node_id, level, type, message, data_json, project_id, created_at)
    SELECT run_id, stage_id, node_id, level, type, message, data_json, project_id, created_at
    FROM events WHERE type='eval.judge.review.created' AND run_id=?`).run(run).changes, 1);
  expectRejected();
  assert.equal(store.db.prepare("DELETE FROM events WHERE type='eval.judge.review.created' AND run_id=?").run(run).changes, 2);
  expectRejected();
});

test("an unreadable judge response does not report a receipt failure",async t=>{
  const {store,verdict,submit,read,promote}=await fixture(t);
  verdict.text="invalid";
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const item=(read().items as {judgeError:string}[])[0]!;
  assert.ok(item.judgeError);
  assert.doesNotMatch(item.judgeError,/квитанци/);
  assert.throws(promote,/quality gate/);
});

for (const field of ["output","metrics","grade"]) test("a valid call cannot certify a changed judge "+field,async t=>{
  const {store,submit,read,promote}=await fixture(t);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const result=read();
  assert.equal(result.qualityScore,93);
  const id=(result.items as {judgeRunId:string}[])[0]!.judgeRunId;
  const query=field==="output" ? "UPDATE stages SET output='other' WHERE run_id=?"
    :field==="metrics" ? "UPDATE stages SET metrics_json='{}' WHERE run_id=?"
    : "UPDATE eval_reviews SET overall_score=100 WHERE run_id=?";
  try {
    assert.equal(store.db.prepare(query).run(id).changes,1);
  } catch (error) {
    if (field!=="grade") throw error;
    assert.match(String(error),/Evaluation history is append-only/);
    return;
  }
  assert.notEqual((read().gates as Record<string,unknown>).overall,"pass");
  assert.throws(promote,/quality gate|проверку/);
});

for (const human of [false,true]) test("only an explicit human review may replace an unverified judge: "+human,async t=>{
  const {store,submit,read,promote}=await fixture(t);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const item=(read().items as {id:string;judgeRunId:string}[])[0]!;
  if (human) {
    store.reviewEvalItem(item.id,{overallScore:95,rationale:"Manually checked"},"default","operator");
  } else {
    try {
      assert.equal(store.db.prepare("UPDATE eval_reviews SET kind='human' WHERE run_id=?").run(item.judgeRunId).changes,1);
    } catch (error) {
      assert.match(String(error),/Evaluation history is append-only/);
      return;
    }
  }
  assert.equal(store.db.prepare("DELETE FROM model_calls WHERE run_id=?").run(item.judgeRunId).changes,1);
  if (human) {
    assert.equal(read().qualityScore,95);
    assert.equal((read().items as {qualitySource:string}[])[0]!.qualitySource,"human");
  } else {
    assert.notEqual((read().gates as Record<string,unknown>).overall,"pass");
    assert.throws(promote,/quality gate/);
  }
});

test("an older judge score remains visible but cannot activate an instruction after rotation",async t=>{
  const {store,judge,submit,read,promote,calls}=await fixture(t);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(read().qualityScore,93);
  store.modelConnections.update("default",judge.id,{revision:1,enabled:true},"owner");
  const history=read();
  assert.equal(history.qualityScore,93);
  assert.notEqual((history.gates as Record<string,unknown>).overall,"pass");
  assert.throws(promote,/судьи изменились/);
  assert.deepEqual(calls,["writer","judge"]);
  assert.equal(store.db.prepare("SELECT id FROM events WHERE type='prompt.promoted'").get(),undefined);
});

test("a failed activation event rolls back changes to the agent and prompt",async t=>{
  const {store,input,promote,read}=await fixture(t);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal((read().gates as Record<string,unknown>).overall,"pass");
  const before="2000-01-01T00:00:00.000Z";
  store.db.prepare("UPDATE prompt_registry SET updated_at=? WHERE id=?").run(before,input.promptId);
  store.db.prepare("UPDATE agents SET updated_at=? WHERE id=?").run(before,input.agentId);
  store.db.exec(`CREATE TRIGGER reject_activation BEFORE INSERT ON events WHEN NEW.type='prompt.promoted'
    BEGIN SELECT RAISE(ABORT,'activation unavailable'); END`);
  assert.throws(promote,/activation unavailable/);
  assert.equal(store.db.prepare("SELECT updated_at FROM prompt_registry WHERE id=?").get(input.promptId)!.updated_at,before);
  assert.equal(store.db.prepare("SELECT updated_at FROM agents WHERE id=?").get(input.agentId)!.updated_at,before);
  store.db.exec("DROP TRIGGER reject_activation");
  assert.ok(promote());
  assert.equal(store.db.prepare("SELECT id FROM events WHERE type='prompt.promoted'").all().length,1);
});

test("a transaction rollback during judge recording prevents activation even with a passing human score",async t=>{
  const {store,input,promote,submit,read}=await fixture(t);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const item=(read().items as {id:string}[])[0]!;
  store.reviewEvalItem(item.id,{overallScore:95,rationale:"Manually checked"},"default","operator");
  submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const before="2000-01-01T00:00:00.000Z";
  store.db.prepare("UPDATE prompt_registry SET updated_at=? WHERE id=?").run(before,input.promptId);
  store.db.prepare("UPDATE agents SET updated_at=? WHERE id=?").run(before,input.agentId);
  store.db.exec(`CREATE TRIGGER reject_judge_event BEFORE INSERT ON events WHEN NEW.type='eval.judge.review.created'
    BEGIN SELECT RAISE(ROLLBACK,'judge recording unavailable'); END`);
  assert.throws(promote,/judge recording unavailable/);
  assert.equal(store.db.prepare("SELECT updated_at FROM prompt_registry WHERE id=?").get(input.promptId)!.updated_at,before);
  assert.equal(store.db.prepare("SELECT updated_at FROM agents WHERE id=?").get(input.agentId)!.updated_at,before);
  assert.equal(store.db.prepare("SELECT id FROM eval_reviews WHERE kind='model_judge'").get(),undefined);
  assert.equal(store.db.prepare("SELECT id FROM events WHERE type='prompt.promoted'").get(),undefined);
  store.db.exec("DROP TRIGGER reject_judge_event");
  assert.ok(promote());
  assert.equal(store.db.prepare("SELECT id FROM events WHERE type='prompt.promoted'").all().length,1);
});
