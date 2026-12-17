import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import type { ProcessGraph, ProcessGraphNode } from "../src/types.js";
import { AgatStore } from "../src/database.js";
import { runServerModel } from "../src/model-executor.js";
import { adapters, approvedEndpoint } from "../src/model-providers.js";
import { EXECUTOR, pinned } from "../src/model-connections.js";

const options = { seedDemo:false, credentialsKey:"test-only-encryption-master-key-123" };
const remote = { provider:"openrouter", name:"cloud", model:"vendor/model", upstream:"vendor", inputMicros:2, outputMicros:8, maxTokens:100,
  budgetMicros:5000, apiKey:"synthetic-credit-key" };
const cloudOptions = { ...options,modelEndpoints:["https://openrouter.ai/api/v1"] };
function create(store:AgatStore, model:string, name="writer") {
  return String(store.createAgent({name, role:"Writer",systemPrompt:"Summarize",model}).id);
}
function launch(store:AgatStore,agentIds:string[],input="Hello",consent?:string[]) {
  return store.createRun({name:"demo", input, agentIds, publicModelContext:consent, approvalRequired:false});
}
function publish(store: AgatStore, ...agents: string[]) {
  const node = (id: string, type: ProcessGraphNode["type"], config: ProcessGraphNode["config"] = {}): ProcessGraphNode =>
    ({ id, name:id, type, config, position:{ x:0, y:0 } });
  const nodes = [node("start","start"), ...agents.map((agentId,i) => node("agent-"+i,"agent",{agentId})), node("end","end")];
  const graph: ProcessGraph = { nodes, edges:nodes.slice(1).map((n,i) => ({
    id:"edge-"+i, source:nodes[i]!.id, target:n.id, branch:"default"
  })) };
  const id = String(store.createProcess({ name:"Review", graph }).id);
  store.publishProcess(id);
  return id;
}

test("one process moves between a worker and a server connection and back", async t => {
  let body = "";
  const server = http.createServer(async (req,res) => {
    for await (const part of req) body += part;
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({done:true, done_reason:"stop", message:{content:"server draft"}}));
  });
  server.listen(0,"127.0.0.1"); await once(server,"listening"); t.after(() => server.close());
  const endpoint = "http://127.0.0.1:"+(server.address() as {port:number}).port;
  const store = new AgatStore(":memory:", {...options, modelEndpoints:[endpoint]});
  t.after(() => store.close());
  const c = store.modelConnections.create("default", {name:"local", provider:"ollama", endpoint, model:"alpha"}, "admin");
  const worker = store.registerNode({ name:"worker", models:["beta"], enrollmentToken:"fake", platform:"test" }).id;
  const editor = create(store, "beta");
  const id = publish(store, editor, create(store, c.reference, "reviewer"), editor);
  const instance = store.startProcess(id, { input:"public text", startMode:"now" })!;
  const first = store.leaseNext(worker)!;
  assert.equal(first.stage.processNodeId, "agent-0");
  store.completeLease(worker, first.leaseId, "first draft");
  assert.equal(store.leaseNext(worker), null);
  assert.equal((await runServerModel(store))?.reason, "lease.completed");
  assert.match(body, /first draft/);
  const last = store.leaseNext(worker)!;
  assert.equal(last.stage.processNodeId, "agent-2");
  assert.match(last.run.input, /server draft/);
  store.completeLease(worker, last.leaseId, "final draft");
  assert.equal(store.getProcessInstance(String(instance.id))?.status, "completed");
});

test("disabling a future connection commits the completed worker output and fails the process once", t => {
  const endpoint = "http://127.0.0.1:11434";
  const store = new AgatStore(":memory:", { ...options, modelEndpoints: [endpoint] });
  t.after(() => store.close());
  const c = store.modelConnections.create("default", {name:"local", provider:"ollama", endpoint, model:"alpha"}, "admin");
  const worker = store.registerNode({ name:"worker", models:["beta"], enrollmentToken:"fake", platform:"test" }).id;
  const id = publish(store, create(store, "beta"), create(store, c.reference, "reviewer"));
  const instance = store.startProcess(id, { input:"public text", startMode:"now" })!;
  const first = store.leaseNext(worker)!;
  store.modelConnections.update("default", c.id, { revision:1, enabled:false }, "operator");
  store.completeLease(worker, first.leaseId, "first draft");
  const row = store.db.prepare("SELECT status,output FROM stages WHERE id=?").get(first.stage.id);
  assert.equal(row?.status, "completed");
  assert.equal(row?.output, "first draft");
  assert.equal(store.getProcessInstance(String(instance.id))?.status, "failed");
  assert.equal(store.leaseNext(worker), null);
  assert.equal(store.leaseServerModel(), null);
});

test("a case-sensitive worker model cannot be stranded between the two queues", t => {
  const store = new AgatStore(":memory:", options);
  t.after(() => store.close());
  const model = "Connection:latest";
  const worker = store.registerNode({ name:"worker", models:[model], enrollmentToken:"fake", platform:"test" }).id;
  launch(store, [create(store, model)]);
  assert.equal(store.leaseServerModel(), null);
  assert.equal(store.leaseNext(worker)?.agent.model, model);
});

test("process preflight lists each recipient once and outdated consent cannot start a run", t => {
  const store = new AgatStore(":memory:", cloudOptions);
  t.after(() => store.close());
  const c = store.modelConnections.create("default", remote, "admin");
  const writer = create(store, c.reference);
  const processId = publish(store, writer, writer);
  const plan = store.preflightProcess(processId, {version:1})!;
  assert.equal(plan.runnableNow, true, JSON.stringify(plan.blockers));
  assert.deepEqual(plan.externalModels?.map(m => m.reference), [pinned(c)]);
  assert.match(plan.externalModels![0]!.recipient, /vendor.*openrouter.ai/);
  const automation = store.preflightProcess(processId, {version:1}, "default", {
    runtime:{mode:"temporal", connected:true}, mcpEnabled:false, executionTrigger:{kind:"schedule"}
  })!;
  assert.equal(automation.queueable, false);
  const current = store.modelConnections.update("default", c.id, {revision:1, budgetMicros:3000}, "admin");
  assert.throws(() => store.startProcess(processId, {input:"public", publicModelContext:[pinned(c)]}), /получателей/);
  assert.ok(store.startProcess(processId, {input:"public", publicModelContext:[pinned(current)]}));
});

test("two different protocols execute sequentially on the server, never on a wildcard worker",async t=>{
  const hits:string[]=[];
  const server = http.createServer(async(req,res)=>{
    let raw = "";
    for await (const buf of req) raw += buf;
    const data = raw ? JSON.parse(raw) : {};
    hits.push(req.url!);
    res.setHeader("Content-Type","application/json");
    if(req.url==="/api/tags") res.end(JSON.stringify({models:[{name:"alpha"}]}));
    else if(req.url==="/api/chat" && data.model==="alpha" && data.stream===false && data.options?.num_ctx===16384 && data.options.num_predict===1024)
      res.end(JSON.stringify({done:true, done_reason:"stop", message:{content:"first output"},prompt_eval_count:5,eval_count:2}));
    else if(req.url==="/v1/chat/completions" && data.model==="beta" && data.messages[1].content.includes("first output")
      && req.headers.authorization==="Bearer rotated-test-key")
      res.end(JSON.stringify({choices:[{message:{content:"final answer"},finish_reason:"stop"}],usage:{prompt_tokens:9,completion_tokens:2}}));
    else { res.writeHead(400); res.end(); }
  });
  server.listen(0,"127.0.0.1"); await once(server,"listening");t.after(()=>server.close());
  const endpoint = "http://127.0.0.1:"+(server.address() as {port:number}).port;
  const store=new AgatStore(":memory:",{...options,modelEndpoints:[endpoint,endpoint+"/v1"]});t.after(()=>store.close());
  const registry=store.modelConnections;
  const a=registry.create("default",{provider:"ollama",endpoint,name:"A",model:"alpha"},"admin");
  const b=registry.create("default",{provider:"openai-compatible",endpoint:endpoint+"/v1",name:"B",model:"beta",apiKey:"original-test-key"},"admin");
  assert.equal((await registry.catalog("default",a.id))[0]?.id,"alpha");
  registry.update("default",b.id,{revision:1,apiKey:"rotated-test-key"},"admin");
  const ids=[create(store,a.reference),create(store,b.reference,"editor-2")];
  const run=launch(store,ids);
  const worker=store.registerNode({name:"wild",models:[],enrollmentToken:"fake",platform:"test"});
  assert.equal(store.leaseNext(worker.id),null);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(store.leaseNext(worker.id),null);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(store.db.prepare("SELECT status FROM runs WHERE id=?").get(run.id)?.status,"completed");
  assert.deepEqual(hits,["/api/tags","/api/chat","/v1/chat/completions"]);
  assert.equal(registry.summary("default").calls.length,2);
  assert.doesNotMatch(JSON.stringify([store.getOverview(),registry.summary("default"),store.db.prepare("SELECT * FROM model_connections").all()]),/rotated-test-key|original-test-key/);
  assert.throws(()=>registry.resolve("other",b.reference));
  assert.throws(()=>registry.update("default",b.id,{revision:1,enabled:false},"admin"));
  launch(store,[ids[1]!]);
  registry.update("default",b.id,{revision:2,enabled:false},"admin");
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.throws(()=>launch(store,[ids[1]!]));
  assert.equal(hits.length,3);
  assert.equal(store.leaseNext(EXECUTOR),null);
});
test("external calls require approval, clean context and all budgets, before network access",async t=>{
  const store=new AgatStore(":memory:",cloudOptions); t.after(()=>store.close());
  const reg=store.modelConnections;
  const c=reg.create("default",remote,"admin");
  const id=create(store,c.reference);
  assert.throws(()=>launch(store,[id]),/публичность/);
  launch(store,[id],"hello",[pinned(c)]);
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  reg.limits("default",{budgetMicros:10000,runMicros:5000},"admin");
  launch(store,[id],"patient medical record",[pinned(c)]);
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(reg.summary("default").calls.length,0);
  assert.throws(()=>reg.create("default",{...remote,endpoint:"https://other.invalid/v1"},"admin"));
  assert.throws(()=>approvedEndpoint("openai-compatible","http://169.254.169.254",["http://169.254.169.254"]));
});
test("approval is bound to the complete set of current external recipients before queueing", t => {
  const store = new AgatStore(":memory:", cloudOptions);
  t.after(() => store.close());
  const reg = store.modelConnections;
  const a = reg.create("default", remote, "admin");
  const b = reg.create("default", {...remote, name:"second", upstream:"second"}, "admin");
  const ids = [create(store, a.reference), create(store, b.reference, "another")];
  const stale = [pinned(a), pinned(b)];
  assert.throws(() => launch(store, ids, "hello", [pinned(a)]), /получателей/);
  assert.throws(() => launch(store, ids, "hello", [pinned(a), pinned(a)]), /получателей/);
  assert.throws(() => launch(store, ids.slice(0, 1), "hello", stale), /получателей/);
  const rotated = reg.update("default", b.id, {revision:1, apiKey:"another-secret"}, "admin");
  assert.throws(() => launch(store, ids, "hello", stale), /получателей/);
  assert.throws(() => launch(store, ids, "hello", true as unknown as string[]), /публичность/);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 0);
  const run = launch(store, ids, "hello", [pinned(rotated), pinned(a)]);
  const row = store.db.prepare("SELECT targets_json FROM model_approvals WHERE run_id=?").get(run.id);
  assert.deepEqual(JSON.parse(String(row?.targets_json)), [pinned(a), pinned(rotated)]);
});

test("vendor contracts reject incomplete output, restrict upstream selection and keep missing usage unknown",()=>{
  const conf={provider:"openrouter" as const,endpoint:"https://openrouter.ai/api/v1",model:"m",upstream:"provider",maxTokens:256};
  const request=adapters.openrouter.request(conf,[{role:"system",content:"test"}]);
  assert.deepEqual(request.provider,{only:["provider"],order:["provider"],allow_fallbacks:false,data_collection:"deny",require_parameters:true});
  assert.throws(()=>adapters.openrouter.parse({choices:[{finish_reason:"length",message:{content:"cut"}}]}));
  const reply=adapters.anthropic.parse({stop_reason:"end_turn",content:[{type:"text",text:"hello"}]});
  assert.equal(reply.text,"hello");assert.equal(reply.inputTokens,undefined);
  assert.equal(adapters.anthropic.headers("key")["x-api-key"],"key");
});
