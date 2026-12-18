import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { ModelContextError } from "../src/model-context.js";
import { test, type TestContext } from "node:test";
import { dispatchA2A, prepareA2ADraft, requireA2AAgent } from "../src/a2a-agent.js";
import { discoverA2ARemote } from "../src/a2a-transport.js";
import { AgatStore } from "../src/database.js";
import { runServerModel } from "../src/model-executor.js";

const policy = { allowLoopback: true, timeoutMs: 2000, maxResponseBytes: 200000 };
const token = "only-for-the-controlled-test-peer";
async function fixture(t: TestContext, maxResponseBytes = policy.maxResponseBytes) {
  const outbound = { ...policy, maxResponseBytes };
  const state = { cardVersion: "1", cardReads: 0, card: null as Buffer | null,
    status: 200, contentRange: false, reply: undefined as ((contextId:string)=>string|Buffer) | undefined, sends: 0, polls: 0, context: "", mode: "async", auth: "", payload: "" };
  let base = "";
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/card") {
      state.cardReads++;
      if (state.card) return res.end(state.card);
      res.end(JSON.stringify({ name: "Author", version: state.cardVersion, defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"], skills: [{ id: "draft", name: "Draft text" }],
        supportedInterfaces: [{ protocolBinding: "HTTP+JSON", protocolVersion: "1.0", url: base + "/a2a" }] }));
      return;
    }
    if (req.url === "/a2a/message:send" && req.method === "POST") {
      state.sends++;
      state.auth = req.headers.authorization ?? "";
      state.payload = "";
      req.setEncoding("utf8");
      for await (const chunk of req) state.payload += chunk;
      const payload = JSON.parse(state.payload);
      state.context = payload.message.contextId;
      if (state.mode === "drop") return res.destroy();
      res.statusCode = state.status;
      if (state.contentRange) res.setHeader("content-range","bytes 0-99/200");
      if (state.reply) return res.end(state.reply(state.context));
      if (state.mode === "sync") {
        res.end(JSON.stringify({ message: { messageId: "answer", contextId: state.context, role: "ROLE_AGENT", parts: [{ text: "OK" }] } }));
        return;
      }
      res.end(JSON.stringify({ task: { id: "work-1", contextId: state.context, status: { state: "TASK_STATE_WORKING" } } }));
      return;
    }
    if (req.method === "GET" && req.url === "/a2a/tasks/work-1?historyLength=0") {
      state.polls++;
      res.end(JSON.stringify({ id: state.mode === "foreign" ? "another" : "work-1", contextId: state.context,
        status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "draft", parts: [{ text: "Result" }] }] }));
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve, reject) => { server.on("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;
  const card = await discoverA2ARemote(base + "/card", "draft", policy);
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "a2a-test-key-for-the-local-fixture",
    modelEndpoints: [card.interfaceUrl], modelA2APolicy: outbound });
  t.after(() => store.close());
  const remote = store.createA2ARemote({ agentCardUrl: card.agentCardUrl, maxResponseBytes, auth: { mode: "bearer", bearerToken: token } }, card);
  const connection = { model: String(remote.id), endpoint: card.interfaceUrl, upstream: String(remote.cardSha256), priceMicros: 50 };
  const node = store.registerNode({ name: "node", platform: "test", models: ["test-model"], enrollmentToken: "" });
  store.createRun({ name: "draft", input: "text", approvalRequired: false, agentIds: ["collector"] });
  const lease = store.leaseNext(node.id)!;
  assert.ok(lease);
  const invoke = (guard = () => {}, signal = AbortSignal.timeout(5000)) => dispatchA2A(store, "default", connection,
    lease, prepareA2ADraft(card.skillId,[{ role: "user", content: "example-public-text" }]), guard, signal, outbound,
    register => store.atomic(register));
  return { invoke, state, store, connection, lease, card };
}

test("A2A draft reserves one send, binds task to stage and accepts one completed text artifact", async (t) => {
  const { invoke, state, store, connection } = await fixture(t);
  let checks = 0;
  const answer = await invoke(() => { checks++; });
  assert.equal(answer.text, "Result");
  assert.equal(answer.costMicros, 50);
  assert.equal(answer.model, "draft");
  assert.ok(checks >= 2);
  assert.equal(state.auth, "Bearer " + token);
  assert.ok(!state.payload.includes(token));
  const sent = JSON.parse(state.payload);
  assert.equal(sent.metadata.contract, "agat.text-draft.v1");
  assert.equal(sent.metadata.maxCostMicros, 50);
  assert.deepEqual(sent.configuration.acceptedOutputModes, ["text/plain"]);
  assert.ok(!("tools" in sent));
  const task = store.getA2AOutboundTask(answer.requestId!, "default");
  assert.equal(task?.state, "TASK_STATE_COMPLETED");
  assert.equal(task?.remoteTaskId, "work-1");
  assert.throws(() => store.updateA2AOutboundTask(connection.model, "work-1", { id: "work-1", contextId: task?.contextId,
    status: { state: "TASK_STATE_WORKING" } }, "default", answer.requestId!), /конечное состояние/);
  assert.throws(() => store.deleteA2ARemote(connection.model), /История/);
  assert.equal(store.getA2AOutboundTask(answer.requestId!, "other"), null);
  assert.equal(store.listRecentA2AOutboundTasks("default").length, 1);
  assert.throws(() => requireA2AAgent(store, "other", connection));
  await assert.rejects(invoke(), /уже зарегистрирован/);
  assert.equal(state.sends, 1);
  assert.equal(state.polls, 1);
});

test("direct text response and simultaneous duplicate requests never cause a second POST", async (t) => {
  const { invoke, state } = await fixture(t);
  state.mode = "sync";
  const results = await Promise.allSettled([invoke(), invoke()]);
  assert.equal(results.filter(x => x.status === "fulfilled" && x.value.text === "OK").length, 1);
  assert.equal(state.sends, 1);
});

test("cost, approval, card drift, cancellation, auth and project changes block the send", async (t) => {
  const { invoke, state, store, connection } = await fixture(t);
  assert.throws(() => requireA2AAgent(store, "default", { ...connection, priceMicros: 0 }));
  assert.throws(() => requireA2AAgent(store, "default", { ...connection, endpoint: "https://another.example" }));
  await assert.rejects(invoke(() => { throw new Error("revoked"); }), /revoked/);
  await assert.rejects(invoke(() => {}, AbortSignal.abort()));
  state.cardVersion = "2";
  await assert.rejects(invoke(), /Agent Card/);
  store.updateA2ARemote(connection.model, { auth: { mode: "oauth2_token_exchange", tokenUrl: "https://id.example/token",
    clientId: "demo", clientSecret: "test" } });
  assert.throws(() => requireA2AAgent(store, "default", connection));
  store.updateA2ARemote(connection.model, { enabled: false });
  await assert.rejects(invoke());
  assert.equal(state.sends, 0);
  assert.equal(store.listRecentA2AOutboundTasks().length, 0);
});

test("ambiguous disconnect remains unknown and cannot trigger another send", async (t) => {
  const { invoke, state, store } = await fixture(t);
  state.mode = "drop";
  await assert.rejects(invoke());
  assert.equal(store.listRecentA2AOutboundTasks()[0]?.state, "AGAT_OUTCOME_UNKNOWN");
  await assert.rejects(invoke(), /уже зарегистрирован/);
  assert.equal(state.sends, 1);
});

test("a different upstream task cannot overwrite the last confirmed state", async (t) => {
  const { invoke, state, store } = await fixture(t);
  state.mode = "foreign";
  await assert.rejects(invoke(), /чужую задачу/);
  assert.equal(store.listRecentA2AOutboundTasks()[0]?.state, "TASK_STATE_WORKING");
  assert.equal(store.listRecentA2AOutboundTasks()[0]?.remoteTaskId, "work-1");
});

test("a reusable A2A agent executes through the ordinary scheduler subject to approval and a fixed budget", async (t) => {
  const { state, store, connection, lease } = await fixture(t);
  store.cancelRun(lease.run.id);
  const models = store.modelConnections;
  models.limits("default", { budgetMicros: 100, runMicros: 50 }, "admin");
  const c = models.create("default", { ...connection, provider: "a2a", name: "remote author", budgetMicros: 50 }, "admin");
  const writer = store.createAgent({ model: c.reference, name: "remote author", role: "writer", systemPrompt: "Draft a summary." });
  const run = (approved: boolean) => store.createRun({ name: "public report", input: "Write a short summary.", agentIds: [String(writer.id)],
    approvalRequired: false, publicModelContext: approved ? [c.reference + ":" + c.revision] : undefined });
  assert.throws(() => run(false), /публичность/);
  const started = run(true);
  assert.equal((await runServerModel(store))?.reason, "lease.completed");
  assert.equal(store.db.prepare("SELECT status FROM runs WHERE id=?").get(started.id)?.status, "completed");
  const summary = models.summary("default");
  assert.equal(summary.spentMicros, 50);
  assert.ok(summary.calls[0] && "status" in summary.calls[0]);
  assert.equal(summary.calls[0].status, "settled");
  assert.equal(summary.calls[0]?.details.requestId, store.listRecentA2AOutboundTasks()[0]?.id);
  assert.ok(!JSON.stringify(summary).includes(token));
  run(true);
  assert.equal((await runServerModel(store))?.reason, "lease.failed");
  assert.equal(state.sends, 1);
});

test("only an unambiguous text skill can be registered from a well-formed Agent Card", async t => {
  const { state, card, invoke, store, connection } = await fixture(t);
  const skill = { id:"draft", name:"Shared name", inputModes:["text/plain"] };
  const cardBody = (skills: unknown[]) => JSON.stringify({
    defaultInputModes:["text/plain"], defaultOutputModes:["text/plain"],
    supportedInterfaces:[{ protocolBinding:"HTTP+JSON", protocolVersion:"1.0", url:card.interfaceUrl }],
    skills,
  });
  const other = { ...skill, id:"summary" };
  const discover = (id = "draft") => discoverA2ARemote(card.agentCardUrl, id, policy);
  const valid = cardBody([other,skill]);
  state.card = Buffer.from(valid);
  assert.equal((await discover()).skillId, "draft");
  assert.equal((await discover("summary")).skillId, "summary");
  assert.equal((await discoverA2ARemote(card.agentCardUrl,undefined,policy)).skillId, "summary");
  const reads = state.cardReads;
  for (const invalid of [false, 0, null, "", " ", " draft "]) {
    await assert.rejects(discoverA2ARemote(card.agentCardUrl,invalid as string,policy),/непустой идентификатор/);
  }
  assert.equal(state.cardReads,reads);
  for (const tenant of [" editor ", ".", ".."]) {
    state.card = Buffer.from(valid.replace('"protocolBinding":', '"tenant":"'+tenant+'","protocolBinding":'));
    await assert.rejects(discover(), /tenant/);
  }
  state.card = Buffer.from(cardBody([{ ...skill, inputModes:[], outputModes:[] }]));
  const empty = await discover();
  assert.deepEqual(empty.inputModes, []);
  assert.deepEqual(empty.outputModes, []);
  state.card = Buffer.from(cardBody([{ id:"draft",name:"Draft" }]).replaceAll('["text/plain"]','[]'));
  assert.deepEqual((await discover()).inputModes, []);
  assert.deepEqual((await discover()).outputModes, []);
  const changed = await discover();
  // A prior build could have inferred a text mode even when it was not declared.
  store.db.prepare("UPDATE a2a_remotes SET card_sha256=? WHERE id=?").run(changed.cardSha256,connection.model);
  connection.upstream = changed.cardSha256;
  await assert.rejects(invoke(), /Agent Card/);
  assert.equal(state.sends,0);
  for (const body of [
    valid.replace('"defaultInputModes":["text/plain"],', ""),
    valid.replace('"defaultOutputModes":["text/plain"],', ""),
    cardBody([skill,skill]), cardBody([{...skill,id:" draft "},skill]),
    cardBody([{...skill,inputModes:"text/plain"}]), cardBody([{...skill,outputModes:null}]),
    valid.replace('"id":"draft"', '"id":"other","\\u0069d":"draft"'),
    valid.replace('"skills":', '"skills":[],"skills":'),
    valid.replace("Shared name", "\\ud800"),
  ]) {
    state.card = Buffer.from(body);
    await assert.rejects(discover(), /неоднозначен|media type|невалидный JSON/);
  }
  state.card = Buffer.from(valid);
  state.card[state.card.indexOf("Shared name")] = 255;
  await assert.rejects(discover(), /невалидный JSON/);
  await assert.rejects(invoke(), /невалидный JSON/);
  assert.equal(state.sends, 0);
});

test("the registry lists only eligible draft recipients and stores the resolved skill even for older clients", async t => {
  const { store, connection, card, state } = await fixture(t);
  const registry = store.modelConnections;
  const input = { ...connection, name:"Draft", provider:"a2a", budgetMicros:100 };
  const summary = () => registry.summary("default").remotes;
  assert.deepEqual(summary(), [{ id:connection.model, name:card.name, skill:card.skillName, skillId:"draft",
    endpoint:card.interfaceUrl, tenant:null, cardSha256:card.cardSha256 }]);
  for (const change of [{ skillId:"summarize" }, { tenant:"wrong" }, { skillId:null }]) {
    assert.throws(()=>registry.create("default",{...input, ...change},"owner"), /не совпадает/);
  }
  const next = registry.create("default",input,"owner");
  assert.ok(next.provider==="a2a");
  assert.equal(next.skillId,"draft");
  assert.equal(next.tenant,null);
  assert.match(next.recipient,/draft/);
  assert.throws(()=>requireA2AAgent(store,"default",{...next,skillId:"summary"}));
  assert.throws(()=>requireA2AAgent(store,"default",{...next,tenant:"tenant"}));
  assert.equal(registry.resolve("default",next.reference).model,connection.model);
  // The original registration id pins the immutable skill for pre-upgrade records.
  const old = store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(next.id)!;
  const config = JSON.parse(String(old.config_json));
  delete config.skillId;
  delete config.tenant;
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(JSON.stringify(config),next.id);
  assert.equal(registry.resolve("default",next.reference).model,connection.model);
  assert.match(registry.resolve("default",next.reference).recipient,/draft/);
  assert.match(registry.summary("default").connections[0]!.recipient,/draft/);
  assert.match(registry.list("default")[0]!.recipient,/draft/);
  const unchanged = store.db.prepare("SELECT revision,config_json FROM model_connections WHERE id=?").get(next.id)!;
  assert.equal(unchanged.revision,1);
  assert.equal(unchanged.config_json,JSON.stringify(config));
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?")
    .run(JSON.stringify({...config,upstream:"f".repeat(64)}),next.id);
  assert.doesNotMatch(registry.list("default")[0]!.recipient,/draft/);
  assert.throws(()=>registry.resolve("default",next.reference));
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(JSON.stringify(config),next.id);
  for (const change of [{ inputModes:["application/json"] }, { outputModes:["image/png"] },
    { agentCardUrl:"https://another.invalid/card" }, { tenant:".." }]) {
    const discovered = { ...card, ...change, skillId:"unusable" };
    const bad = store.createA2ARemote({agentCardUrl:discovered.agentCardUrl,auth:{mode:"none"}},discovered);
    assert.deepEqual(summary().map(r=>r.id),[connection.model]);
    assert.throws(()=>registry.create("default",{...input,model:bad.id,name:"Invalid"},"owner"),/текстовый skill/);
    store.deleteA2ARemote(String(bad.id));
  }
  store.updateA2ARemote(connection.model,{enabled:false});
  assert.deepEqual(summary(),[]);
  assert.throws(()=>registry.resolve("default",next.reference));
  assert.equal(state.sends,0);
});

function metadata(text: string) {
  return { bytes:Buffer.byteLength(text), sha256:createHash("sha256").update(text).digest("hex") };
}

async function paidDraft(t: TestContext) {
  const {store,lease,state,connection} = await fixture(t);
  store.cancelRun(lease.run.id);
  const registry = store.modelConnections;
  registry.limits("default",{budgetMicros:5000,runMicros:100},"owner");
  const c = registry.create("default",{...connection,provider:"a2a",name:"Draft",budgetMicros:5000},"owner");
  const writer = store.createAgent({name:"Draft",model:c.reference,role:"Editor",systemPrompt:"Draft"});
  const submit = (input:string, next=false) => store.createRun({name:"Draft",input,approvalRequired:false,
    agentIds:[String(writer.id), ...(next ? [String(writer.id)] : [])],publicModelContext:[c.reference+":1"]});
  const failed = (id:string) => (store.getRunTrace(id)!.events as Array<{type:string;data:Record<string,unknown>}>)
    .find(event=>event.type==="stage.failed")?.data;
  return {state,store,submit,registry,failed};
}

test("invalid input is rejected before database replacement or truncation", async t => {
  const {state, store, submit, registry} = await paidDraft(t);
  const process = store.createProcess({name:"Input validation"});
  store.publishProcess(String(process.id));
  for (const input of ["a\uD800z", "a\uDC00z", "a\0z"]) {
    assert.throws(() => submit(input), /Некорректный текст/);
    assert.throws(() => store.startProcess(String(process.id), { input }), /Некорректный текст.*процесса/);
    assert.throws(() => store.createAgent({name:"Malformed", model:"test-model", role:"Writer", systemPrompt:input}),
      /Некорректный текст.*промпт/);
    assert.throws(() => prepareA2ADraft("draft", [{ role:"user", content:input }]),
      (e:unknown) => e instanceof ModelContextError && e.limit === "a2a_input");
  }
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM runs WHERE name = 'Draft'").get()?.n, 0);
  assert.equal(state.sends, 0);
  assert.equal(registry.summary("default").calls.length, 0);
});

for (const unit of ["x","я"]) test("the exact escaped draft fits at the boundary before reservation or send: "+unit,async t=>{
  const {state,store,submit,registry,failed} = await paidDraft(t);
  const wire = (value:string) => JSON.stringify({operation:"draft-only",skillId:"draft",messages:[
    {role:"system",content:"Draft"},{role:"user",content:value}
  ]});
  const prefix = '🙂"Пример"\\\n';
  const edge = prefix + unit.repeat(100_000-wire(prefix).length);
  assert.equal(wire(edge).length,100_000);
  const reads=state.cardReads;
  const big = submit(edge+"x",true);
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(failed(big.id)?.contextLimit,"a2a_input");
  assert.equal(await runServerModel(store),null);
  assert.equal(state.cardReads,reads);
  assert.equal(state.sends,0);
  assert.equal(registry.summary("default").calls.length,0);
  assert.equal(registry.summary("default").spentMicros,0);
  assert.equal(store.listRecentA2AOutboundTasks().length,0);
  assert.throws(()=>prepareA2ADraft("draft",[{role:"user",content:"\ud800"}]),
    (e:unknown)=>e instanceof ModelContextError && e.limit==="a2a_input");

  state.mode = "sync";
  const exact = submit(edge);
  const outcome = await runServerModel(store);
  assert.equal(outcome?.reason,"lease.completed",JSON.stringify({
    failure:failed(exact.id),reads:state.cardReads,sends:state.sends,status:registry.summary("default").calls[0]?.status,
    detail:store.db.prepare("SELECT message FROM events WHERE run_id=? AND type='stage.failed'").get(exact.id)?.message,
  }));
  const actual = JSON.parse(state.payload).message.parts[0].text;
  assert.equal(actual.length,100_000);
  assert.deepEqual(metadata(actual),metadata(wire(edge)));
  assert.equal(state.sends,1);
  assert.equal(registry.summary("default").spentMicros,50);
});

test("one complete artifact is verified on UTF-8 bytes and returned without the status message",async t=>{
  const {state,invoke} = await fixture(t);
  const parts = ["Недельная сводка","Собрано 25 🙂"];
  const text = parts.join("\n");
  state.reply = contextId => JSON.stringify({task:{id:"ready",contextId,status:{
    state:"TASK_STATE_COMPLETED",message:{role:"ROLE_AGENT",messageId:"msg",taskId:"ready",contextId,parts:[{text:"Готово"}]}},
    artifacts:[{artifactId:"result",parts:parts.map(text=>({text,mediaType:"text/plain",metadata:metadata(text)})),
      metadata:metadata(text)}]}});
  assert.equal((await invoke()).text,text);
  assert.equal(state.sends,1);
});

test("ambiguous paid answers retain one reservation with the local task id and never propagate incomplete text",async t=>{
  const {state,store,submit,registry,failed} = await paidDraft(t);
  const text = "partial-draft-private-fixture";
  const message = (contextId:string) => ({role:"ROLE_AGENT",messageId:"m",contextId,parts:[{text}]});
  const artifact = {artifactId:"a",parts:[{text}]};
  const task = (contextId:string,artifacts:unknown[]) => JSON.stringify({task:{id:"work",contextId,artifacts,
    status:{state:"TASK_STATE_COMPLETED",message:message(contextId)}}});
  const replies: Array<(contextId:string)=>string|Buffer> = [
    id=>task(id,[]),
    id=>task(id,[artifact,{...artifact,artifactId:"b"}]),
    id=>task(id,[artifact]).replace('"task":{','"task":{"metadata":{"partial":true},'),
    id=>task(id,[{...artifact,metadata:{bytes:text.length+1}}]),
    id=>task(id,[{...artifact,metadata:{sha256:"f".repeat(64)}}]),
    id=>task(id,[{...artifact,metadata:{truncated:true}}]),
    id=>task(id,[{...artifact,parts:[{text,metadata:{bytes:"0"}}]}]),
    id=>task(id,[{...artifact,parts:[{text,mediaType:""}]}]),
    id=>task(id,[{...artifact,parts:[{text,mediaType:false}]}]),
    id=>task(id,[{...artifact,parts:[{text:text+"\0tail"}]}]),
    id=>JSON.stringify({message:{...message(id),metadata:{complete:false}}}),
    id=>JSON.stringify({message:{...message(id),metadata:{complete:"false"}}}),
    id=>JSON.stringify({message:{...message(id),metadata:{partial:"true"}}}),
    id=>JSON.stringify({message:{...message(id),metadata:{truncated:0}}}),
    id=>JSON.stringify({message:message(id),error:{message:"do not use"}}),
    id=>JSON.stringify({message:{...message(id),error:{code:"PARTIAL_OUTPUT"}}}),
    id=>task(id,[artifact]).replace('"status":{','"status":{"error":{"code":"PARTIAL_OUTPUT"},'),
    id=>task(id,[{...artifact,error:{code:"PARTIAL_OUTPUT"}}]),
    id=>task(id,[{...artifact,parts:[{text,error:{code:"PARTIAL_OUTPUT"}}]}]),
    id=>JSON.stringify({message:message(id)}).replace('"text":','"text":"other","text":'),
    id=>JSON.stringify({message:message(id)}).replace(text,"x".repeat(210_000)),
    id=>JSON.stringify({message:message(id)}).replace(text,"   "),
    id=>JSON.stringify({message:message(id)}).replace(text,"\\udc00"),
    ()=>Buffer.from([0xff]),
  ];
  for (const [i, reply] of replies.entries()) {
    state.reply=reply;
    const run = submit("Public",true);
    assert.equal((await runServerModel(store))?.reason,"lease.failed","answer "+i);
    assert.equal(await runServerModel(store),null);
    assert.equal(failed(run.id)?.contextLimit,"a2a_output");
    const summary=registry.summary("default");
    const call=summary.calls.find(c=>c.run_id===run.id)!;
    const task=store.listRecentA2AOutboundTasks().find(item=>item.id===call.details.requestId);
    assert.equal(task?.state,"AGAT_OUTCOME_UNKNOWN");
    assert.equal(call.status,"failed_unknown");
    assert.equal(call.details.contextLimit,"a2a_output");
    assert.equal(call.charged_micros,50);
    assert.equal(summary.spentMicros,50*(i+1));
    assert.equal(state.sends,i+1);
    const rows=store.db.prepare("SELECT attempt,output FROM stages WHERE run_id=?").all(run.id);
    assert.deepEqual(rows.map(r=>Number(r.attempt)).sort(),[0,1]);
    assert.ok(rows.every(r=>r.output===null));
    assert.ok(!JSON.stringify([store.getRunTrace(run.id),call,task]).includes(text));
  }
});

test("failure before recording an A2A send is blocked and consumes no budget", async t=>{
  const {state,store,submit,registry} = await paidDraft(t);
  t.mock.method(store,"recordA2AOutboundTask",()=>{throw new Error("No durable reservation");});
  const run=submit("Public");
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  const call = registry.summary("default").calls.find(c=>c.run_id===run.id)!;
  assert.equal(call.status,"blocked");
  assert.equal(call.charged_micros,0);
  assert.equal(call.details.requestId,undefined);
  assert.equal(state.sends,0);
  assert.equal(store.listRecentA2AOutboundTasks().length,0);
});

test("the outbox and its event roll back together if the reserved receipt cannot be linked",async t=>{
  const {store,state,submit,registry} = await paidDraft(t);
  store.db.exec(`CREATE TEMP TRIGGER fail_draft_link BEFORE UPDATE OF details_json ON model_calls
    WHEN NEW.status='reserved' BEGIN SELECT RAISE(ABORT,'temporary failure'); END;`);
  const run = submit("Public");
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(state.sends,0);
  assert.equal(store.listRecentA2AOutboundTasks().length,0);
  assert.equal(store.db.prepare("SELECT 1 FROM events WHERE type='a2a.draft.reserved' AND run_id=?").get(run.id),undefined);
  assert.equal(registry.summary("default").calls[0]?.status,"blocked");
  assert.equal(registry.summary("default").spentMicros,0);
});

test("a parseable partial HTTP response is not a finished draft", async t=>{
  const {store,state,submit,registry} = await paidDraft(t);
  state.mode = "sync";
  for (const [status,contentRange] of [[206,false],[200,true]] as const) {
    state.status=status; state.contentRange=contentRange;
    const run=submit("Public");
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    const call = registry.summary("default").calls.find(c=>c.run_id===run.id)!;
    assert.equal(call.status,"failed_unknown");
    assert.equal(call.details.contextLimit,"a2a_output");
    assert.equal(call.charged_micros,50);
  }
  assert.equal(state.sends,2);
});

for (const units of [900_000,900_001]) test("response budget is separate from transport bytes: "+units, async t=>{
  const {invoke,state} = await fixture(t,4*1024*1024);
  const text = "я".repeat(units);
  state.reply = contextId => JSON.stringify({message:{messageId:"response",contextId,role:"ROLE_AGENT",parts:[{text}],
    metadata:metadata(text)}});
  if (units===900_000) assert.deepEqual(metadata((await invoke()).text),metadata(text));
  else await assert.rejects(invoke(),(e:unknown)=>e instanceof ModelContextError && e.limit==="a2a_output");
  assert.equal(state.sends,1);
});

test("source-bound reports cannot spend an A2A budget even with recipient consent", async t => {
  const {state, store, connection, lease} = await fixture(t);
  store.cancelRun(lease.run.id);
  const models = store.modelConnections;
  models.limits("default", {budgetMicros: 100, runMicros: 50}, "admin");
  const c = models.create("default", {...connection, provider: "a2a", name: "Report peer", budgetMicros: 50}, "admin");
  const agent = store.createAgent({model: c.reference, name: "Remote writer", role: "Writer", systemPrompt: "Write a report."});
  const position = {x: 0, y: 0};
  const nodes = [
    {id: "start", name: "Start", type: "start" as const, position, config: {}},
    {id: "writer", name: "Writer", type: "agent" as const, position,
      config: {agentId: String(agent.id), outputContract: "business-report.v1" as const}},
    {id: "end", name: "End", type: "end" as const, position, config: {}},
  ];
  const edges = nodes.slice(1).map((node, i) => ({id: "e" + i, source: nodes[i]!.id, target: node.id, branch: "default" as const}));
  const id = String(store.createProcess({name: "Remote report", graph: {nodes, edges}}).id);
  store.publishProcess(id);
  const input = {input: "Describe July", publicModelContext: [c.reference + ":" + c.revision]};
  const before = store.listProcessInstances().length;
  const plan = store.preflightProcess(id, {version: 1})!;
  assert.equal(plan.queueable, false);
  assert.ok(plan.blockers.some(item => item.code === "server_report_contract:" + id + ":writer"));
  assert.throws(() => store.startProcess(id, input), /модель на воркере/u);
  assert.equal(store.listProcessInstances().length, before);
  assert.equal(await runServerModel(store), null);

  // A standalone node test left in the queue by a previous version has
  // the descriptor in its activity but no process instance.
  const old = store.createRun({name: "Legacy node", ...input, approvalRequired: false, agentIds: [String(agent.id)]});
  store.db.prepare("UPDATE stages SET activity_json = ? WHERE run_id = ?")
    .run(JSON.stringify({businessOutputContract: {id: "business-report.v1"}}), old.id);
  const reads = state.cardReads;
  assert.equal((await runServerModel(store))?.reason, "lease.failed");
  assert.equal(store.getRun(old.id)?.status, "failed");
  assert.equal(state.cardReads, reads);
  assert.equal(state.sends, 0);
  assert.equal(models.summary("default").spentMicros, 0);
  assert.equal(models.summary("default").calls.length, 0);
  assert.equal(store.listRecentA2AOutboundTasks().length, 0);
});
