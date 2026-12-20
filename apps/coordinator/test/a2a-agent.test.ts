import assert from "node:assert/strict";
import { setModelPolicy } from "../src/model-transfer-policy.js";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoordinatorServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { listen, close } from "./helpers/temporal.js";
import { createHash } from "node:crypto";
import { encryptCredential } from "../src/credentials.js";
import { ModelContextError } from "../src/model-context.js";
import { test, type TestContext } from "node:test";
import { dispatchA2A, prepareA2ADraft, requireA2AAgent } from "../src/a2a-agent.js";
import { discoverA2ARemote } from "../src/a2a-transport.js";
import { AgatStore } from "../src/database.js";
import { reconcileModelCall } from "../src/model-reconciliation.js";
import { runServerModel } from "../src/model-executor.js";

const policy = { allowLoopback: true, timeoutMs: 2000, maxResponseBytes: 200000 };
const token = "only-for-the-controlled-test-peer";
async function fixture(t: TestContext, maxResponseBytes = policy.maxResponseBytes, persistent = false) {
  const outbound = { ...policy, maxResponseBytes };
  const state = { cardVersion: "1", cancellations: 0, cardReads: 0, card: null as Buffer | null,
    cancelReply: undefined as ((context: string) => string) | undefined,
    pollReply: undefined as ((context: string) => string | Promise<string>) | undefined,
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
      if (state.pollReply) return res.end(await state.pollReply(state.context));
      res.end(JSON.stringify({ id: state.mode === "foreign" ? "another" : "work-1", contextId: state.context,
        status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "draft", parts: [{ text: "Result" }] }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/a2a/tasks/work-1:cancel") {
      state.cancellations++;
      if (state.cancelReply) return res.end(state.cancelReply(state.context));
      return res.end(JSON.stringify({id: "work-1", contextId: state.context, status: {state: "TASK_STATE_CANCELED"}}));
    }
    res.writeHead(404).end();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve, reject) => { server.on("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}`;
  const card = await discoverA2ARemote(base + "/card", "draft", policy);
  const folder = persistent ? mkdtempSync(join(tmpdir(), "agat-draft-")) : null;
  const open = () => new AgatStore(folder ? join(folder, "state.sqlite") : ":memory:", {
    seedDemo: false, credentialsKey: "a2a-test-key-for-the-local-fixture",
    modelEndpoints: [card.interfaceUrl], modelA2APolicy: outbound });
  let store = open();
  const restart = () => { assert.ok(folder); store.close(); store = open(); return store; };
  t.after(() => {
    store.close();
    if (folder) rmSync(folder, {recursive: true, force: true});
  });
  const remote = store.createA2ARemote({ agentCardUrl: card.agentCardUrl, maxResponseBytes, auth: { mode: "bearer", bearerToken: token } }, card);
  const connection = { model: String(remote.id), endpoint: card.interfaceUrl, upstream: String(remote.cardSha256), priceMicros: 50 };
  const node = store.registerNode({ name: "node", platform: "test", models: ["test-model"], enrollmentToken: "" });
  store.createRun({ name: "draft", input: "text", approvalRequired: false, agentIds: ["collector"] });
  const lease = store.leaseNext(node.id)!;
  assert.ok(lease);
  const invoke = (guard = () => {}, signal = AbortSignal.timeout(5000), afterReserve?: () => void) => dispatchA2A(store, "default", connection,
    lease, prepareA2ADraft(card.skillId,[{ role: "user", content: "example-public-text" }]), guard, signal, outbound,
    register => {
      const id = store.atomic(register);
      afterReserve?.();
      return id;
    });
  return { invoke, state, store, connection, lease, card, restart, nodeId:node.id };
}

test("A2A draft reserves one send, binds task to stage and accepts one completed text artifact", async (t) => {
  const { invoke, state, store, connection, lease } = await fixture(t);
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
  const entries = store.db.prepare("SELECT type, data_json FROM events WHERE stage_id = ? AND type LIKE 'a2a.draft.%'")
    .all(lease.stage.id);
  assert.equal(entries.length, 2);
  const read = (kind: string) => JSON.parse(String(entries.find(e => e.type === "a2a.draft." + kind)?.data_json));
  const reserved = read("reserved"), result = read("result");
  assert.equal(result.version, 1);
  assert.match(result.taskSha256, /^[0-9a-f]{64}$/);
  assert.equal(result.taskSha256, reserved.delegation.taskSha256);
  assert.equal(result.taskId, reserved.delegation.taskId);
  assert.equal(result.attempt, lease.stage.attempt);
  assert.equal(result.outboundTaskId, answer.requestId);
  assert.deepEqual(result.usage, {tokens: null, costMicros: 50});
  assert.doesNotMatch(JSON.stringify(entries), /example-public-text|Result|only-for-the-controlled-test-peer/);
  assert.equal("taskSha256" in sent.metadata, false);
  assert.throws(() => store.updateA2AOutboundTask(connection.model, "work-1", { id: "work-1", contextId: task?.contextId,
    status: { state: "TASK_STATE_WORKING" } }, "default", answer.requestId!), /конечное состояние/);
  assert.equal(store.getA2AOutboundTask(answer.requestId!, "other"), null);
  assert.equal(store.listRecentA2AOutboundTasks("default").length, 1);
  assert.throws(() => requireA2AAgent(store, "other", connection));
  await assert.rejects(invoke(), /уже зарегистрирован/);
  const original = store.getA2AOutboundTask(answer.requestId!)!;
  assert.equal(store.deleteA2ARemote(connection.model), true);
  assert.equal(store.getA2ARemoteConnection(connection.model)?.enabled, false);
  assert.deepEqual(store.getA2AOutboundTask(answer.requestId!), original);
  await assert.rejects(invoke());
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
  const {store,lease,state,connection,nodeId} = await fixture(t);
  store.cancelRun(lease.run.id);
  const registry = store.modelConnections;
  registry.limits("default",{budgetMicros:5000,runMicros:100},"owner");
  const c = registry.create("default",{...connection,provider:"a2a",name:"Draft",budgetMicros:5000},"owner");
  const writer = store.createAgent({name:"Draft",model:c.reference,role:"Editor",systemPrompt:"Draft"});
  const submit = (input:string, next=false) => store.createRun({name:"Draft",input,approvalRequired:false,
    agentIds:[String(writer.id), ...(next ? [String(writer.id)] : [])],publicModelContext:[c.reference+":1"]});
  const failed = (id:string) => (store.getRunTrace(id)!.events as Array<{type:string;data:Record<string,unknown>}>)
    .find(event=>event.type==="stage.failed")?.data;
  return {state,store,submit,registry,failed,nodeId,writerId:String(writer.id),reference:c.reference+":1"};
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

test("a revoked draft after recording its outbound id but before POST releases the model reserve",async t=>{
  const {store,state,submit,registry} = await paidDraft(t);
  const record = store.recordA2AOutboundTask.bind(store);
  t.mock.method(store,"recordA2AOutboundTask",(...args:Parameters<typeof record>)=>{
    const row=record(...args);
    t.mock.method(store,"getA2ARemoteAuth",()=>null);
    return row;
  });
  const run=submit("Public");
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(state.sends,0);
  assert.equal(state.polls,0);
  const [task] = store.listRecentA2AOutboundTasks();
  assert.ok(task);
  const summary=registry.summary("default");
  const call=summary.calls.find(item=>item.run_id===run.id)!;
  assert.equal(call.details.requestId,task.id);
  assert.deepEqual(call.details.reservation,{kind:"fixed",reservedMicros:50});
  assert.equal(call.status,"blocked");
  assert.equal(call.charged_micros,0);
  assert.equal(summary.spentMicros,0);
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

for (const reason of ["cancel", "revoke", "expiry", "receipt rollback"]) {
  test("a paid draft cannot commit after " + reason, async t => {
    const {store, connection, invoke, lease, state} = await fixture(t);
    state.reply = contextId => {
      if (reason === "cancel") store.cancelRun(lease.run.id);
      if (reason === "revoke") store.updateA2ARemote(connection.model, {enabled: false});
      if (reason === "expiry") store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE id = ?")
        .run(new Date(0).toISOString(), lease.stage.id);
      if (reason === "receipt rollback") store.db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON events
        WHEN NEW.type='a2a.draft.result' BEGIN SELECT RAISE(ABORT,'receipt write failed'); END`);
      return JSON.stringify({message: {messageId: "m", contextId, role: "ROLE_AGENT", parts: [{text: "Do not accept"}]}});
    };
    await assert.rejects(invoke());
    assert.equal(store.listRecentA2AOutboundTasks()[0]?.state, "AGAT_OUTCOME_UNKNOWN");
    assert.equal(store.db.prepare("SELECT 1 FROM events WHERE type = 'a2a.draft.result'").get(), undefined);
    assert.equal(state.sends, 1);
  });
}

test("a peer requiring more input records an incomplete draft without a deliverable", async t => {
  const {store, invoke, state} = await fixture(t);
  state.reply = contextId => JSON.stringify({task: {id: "ask", contextId, status: {state: "TASK_STATE_INPUT_REQUIRED"}}});
  await assert.rejects(invoke());
  const row = store.db.prepare("SELECT data_json FROM events WHERE type = 'a2a.draft.result'").get();
  const receipt = JSON.parse(String(row?.data_json));
  assert.equal(receipt.status, "incomplete");
  assert.deepEqual(receipt.usage, {tokens: null, costMicros: null});
  assert.equal(receipt.reservedMicros, 50);
  assert.equal(state.sends, 1);
});

for (const change of ["deadline", "last read", "access", "cancel"]) {
  test("a change during the reservation blocks the paid send: " + change, async t => {
    const {invoke, store, state} = await fixture(t);
    let permitted = true;
    const controller = new AbortController();
    const before = () => { if (!permitted) throw new Error("revoked"); };
    const reserved = () => {
      if (change === "access") permitted = false;
      if (change === "cancel") controller.abort();
      const expire = () => {
        const after = Date.now() + 90_001;
        t.mock.method(Date, "now", () => after);
      };
      if (change === "deadline") expire();
      if (change === "last read") {
        const read = store.getA2ARemoteAuth.bind(store);
        t.mock.method(store, "getA2ARemoteAuth", (...args: Parameters<typeof read>) => {
          const result = read(...args);
          expire();
          return result;
        }, {times: 1});
      }
    };
    await assert.rejects(invoke(before, controller.signal, reserved));
    assert.equal(store.listRecentA2AOutboundTasks()[0]?.state, "AGAT_OUTCOME_UNKNOWN");
    assert.equal(state.sends, 0);
    assert.equal(state.polls, 0);
  });
}

async function dashboard(store: AgatStore, check: (url: string) => Promise<void>) {
  const server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "",
    a2aEnabled: true, a2aOutboundEnabled: true, a2aAllowLoopbackOutbound: true, a2aOutboundTimeoutSeconds: 2}, store);
  try {
    const task = store.listRecentA2AOutboundTasks()[0]!;
    const url = await listen(server) + "/api/v1/a2a/remotes/" + task.remoteId + "/outbound-tasks/" + task.id;
    await check(url);
  } finally { await close(server); }
}

function completed(contextId: string, text = "Result") {
  return {id: "work-1", contextId, status: {state: "TASK_STATE_COMPLETED"}, artifacts: [
    {artifactId: "draft", parts: [{text}]},
  ]};
}

test("after restarting, a repeated peer result must match the entire confirmed task", async t => {
  const f = await fixture(t, policy.maxResponseBytes, true);
  const answer = await f.invoke();
  const snapshot = f.store.getA2AOutboundTask(answer.requestId!)!;
  const store = f.restart();
  await dashboard(store, async url => {
    const duplicate = await fetch(url);
    assert.equal(duplicate.status, 200);
    assert.deepEqual((await duplicate.json() as {response: unknown}).response, completed(f.state.context));
    f.state.pollReply = id => JSON.stringify(completed(id, "contradictory-private-text"));
    const conflict = await fetch(url);
    assert.equal(conflict.status, 409);
    assert.doesNotMatch(await conflict.text(), /contradictory-private-text/);
    assert.deepEqual(store.getA2AOutboundTask(answer.requestId!), snapshot);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE type='a2a.draft.result'").get()?.n, 1);
    assert.equal(f.state.sends, 1);
  });
});

test("manual polling cannot upgrade partial output or bypass cancellation by changing the method", async t => {
  const {state, invoke, store} = await fixture(t);
  state.mode = "foreign";
  await assert.rejects(invoke(), /чужую задачу/);
  const first = store.listRecentA2AOutboundTasks()[0]!;
  assert.equal(first.state, "TASK_STATE_WORKING");
  await dashboard(store, async url => {
    for (const patch of [{artifacts: []}, {metadata: {partial: true}}, {history: [{role: "ROLE_AGENT",
        messageId: "old", parts: [{text: "not part of this task"}]}]}, {contextId: "another"}]) {
      state.pollReply = id => JSON.stringify({...completed(id), ...patch});
      const invalid = await fetch(url);
      assert.ok(invalid.status >= 400);
      assert.deepEqual(store.listRecentA2AOutboundTasks()[0], first);
    }
    assert.ok((await fetch(url + ":cancel")).status >= 400);
    assert.equal(state.cancellations, 0);
    const cancel = await fetch(url + ":cancel", {method: "POST"});
    assert.equal(cancel.status, 200);
    assert.equal(state.cancellations, 1);
    state.pollReply = id => JSON.stringify(completed(id));
    assert.equal((await fetch(url)).status, 409);
    assert.equal(store.listRecentA2AOutboundTasks()[0]?.state, "TASK_STATE_CANCELED");
    assert.equal(store.db.prepare("SELECT 1 FROM events WHERE type='a2a.draft.result'").get(), undefined);
    assert.equal(state.sends, 1);
  });
});

test("manual observations survive restart without creating a receipt or reviving a failed run", async t => {
  const f = await fixture(t, policy.maxResponseBytes, true);
  f.state.mode = "foreign";
  await assert.rejects(f.invoke(), /чужую задачу/);
  f.store.cancelRun(f.lease.run.id);
  const row = f.store.listRecentA2AOutboundTasks()[0]!;
  const observe = (store: AgatStore, text: string) => store.updateA2AOutboundTask(f.connection.model, "work-1",
    completed(f.state.context, text), "default", String(row.id));
  const settled = observe(f.store, "Late");
  const store = f.restart();
  assert.deepEqual(observe(store, "Late"), settled);
  assert.throws(() => observe(store, "Other"), /конечное состояние/);
  assert.equal(store.getRun(f.lease.run.id)?.status, "cancelled");
  assert.equal(store.db.prepare("SELECT 1 FROM events WHERE type='a2a.draft.result'").get(), undefined);
  assert.equal(f.state.sends, 1);
});

test("a concurrent manual observation cannot consume the executor's result transition", async t => {
  const {store, state, submit, registry} = await paidDraft(t);
  const run = submit("Public");
  let observation: unknown;
  state.pollReply = id => {
    const active = store.listRecentA2AOutboundTasks()[0]!;
    observation = store.updateA2AOutboundTask(String(active.remoteId), "work-1", completed(id), "default", String(active.id));
    return JSON.stringify(completed(id));
  };
  assert.equal((await runServerModel(store))?.reason, "lease.completed");
  assert.equal((observation as {state: string}).state, "TASK_STATE_WORKING");
  assert.equal(store.getRun(run.id)?.status, "completed");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE type='a2a.draft.result'").get()?.n, 1);
  assert.equal(store.listRecentA2AOutboundTasks()[0]!.state, "TASK_STATE_COMPLETED");
  assert.equal(registry.summary("default").spentMicros, 50);
  assert.equal(state.sends, 1);
});

for (const status of ["TASK_STATE_COMPLETED", "TASK_STATE_SUBMITTED"]) {
  test("an unconfirmed cancel cannot consume the live draft transition: " + status, async t => {
    const {store, state, submit, registry} = await paidDraft(t);
    const run = submit("Public");
    let observation: unknown;
    state.cancelReply = id => JSON.stringify(status === "TASK_STATE_COMPLETED" ? completed(id) :
      {id: "work-1", contextId: id, status: {state: status}});
    state.pollReply = async id => {
      try {
        await dashboard(store, async url => {
          const response = await fetch(url + ":cancel", {method: "POST"});
          observation = [response.status, store.listRecentA2AOutboundTasks()[0]?.state];
        });
      } catch (error) { observation = error; }
      return JSON.stringify(completed(id));
    };
    assert.equal((await runServerModel(store))?.reason, "lease.completed");
    assert.deepEqual(observation, [409, "TASK_STATE_WORKING"]);
    assert.equal(state.sends, 1);
    assert.equal(state.cancellations, 1);
    assert.equal(store.getRun(run.id)?.status, "completed");
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE type='a2a.draft.result'").get()?.n, 1);
    assert.equal(registry.summary("default").calls[0]!.status, "settled");
  });
}

test("a nested extension cannot replace the result of a legacy manual Task containing history", async t => {
  const {state, invoke, store, connection} = await fixture(t);
  const id = (await invoke()).requestId!;
  const extra = completed(state.context, "Nested");
  const primary = {...completed(state.context, "Primary"), task: extra};
  const old = {...primary, history: [{role: "ROLE_USER", messageId: "old", parts: [{text: "original input"}]}]};
  store.db.prepare("UPDATE a2a_outbound_tasks SET response_blob=? WHERE id=?")
    .run(encryptCredential({payload: JSON.stringify(old)}, "a2a-test-key-for-the-local-fixture"), id);
  const observe = (value: object) => store.updateA2AOutboundTask(connection.model, "work-1", {...value}, "default", id);
  assert.equal(observe(primary)?.state, "TASK_STATE_COMPLETED");
  assert.throws(() => observe(extra), /конечное состояние/);
  assert.throws(() => observe(completed(state.context, "Primary")), /конечное состояние/);
});

test("revising the fixed draft fee does not authorize an old approval",async t=>{
  const {registry,submit,state,store} = await paidDraft(t);
  const [c]=registry.list("default");
  assert.ok(c);
  assert.throws(()=>registry.update("default",c.id,{revision:1,inputMicros:2,outputMicros:3},"owner"));
  assert.throws(()=>registry.update("default",c.id,{revision:1,priceMicros:0},"owner"));
  const current=registry.update("default",c.id,{revision:1,priceMicros:80},"owner");
  assert.equal(current.priceMicros,80);
  assert.equal(current.revision,2);
  assert.throws(()=>submit("Public"),/получателей/);
  const writer=store.createAgent({name:"Updated",model:current.reference,role:"Editor",systemPrompt:"Draft"});
  store.createRun({name:"Draft",input:"Public",approvalRequired:false,agentIds:[String(writer.id)],
    publicModelContext:[current.reference+":2"]});
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(state.sends,1);
  const summary=registry.summary("default");
  assert.equal(summary.spentMicros,80);
  assert.deepEqual(summary.calls[0]?.details.reservation,{kind:"fixed",reservedMicros:80});
});

function pendingTransfer(store: AgatStore, runId: string) {
  const approval = (store.getOverview("default").approvals as {runId:string;stageId:string;modelReviewRequired?:boolean}[])
    .find(item=>item.runId===runId);
  assert.equal(approval?.modelReviewRequired,true);
  return approval!.stageId;
}

function confirmTransfer(store:AgatStore, stage:string, fields?:Record<string,string>) {
  const actor="reviewer";
  const review=store.reviewModelStage(stage,"default",actor,fields);
  store.decideApproval(stage,true,"default",fields,{actor,reviewSha256:review.reviewSha256});
  return review;
}

test("the next draft cannot reuse a run budget already charged for its first stage", async t => {
  const {registry, store, state, submit} = await paidDraft(t);
  registry.limits("default",{revision:1,budgetMicros:5000,runMicros:99},"owner");
  state.mode="sync";
  const run=submit("Public",true);
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(await runServerModel(store),null);
  assert.equal(state.sends,1);
  const review=confirmTransfer(store,pendingTransfer(store,run.id));
  assert.equal(review.historyCount,1);
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(store.getRun(run.id)?.status,"failed");
  assert.equal(store.db.prepare("SELECT message FROM events WHERE run_id=? AND type='stage.failed'").get(run.id)?.message,
    "Недостаточный бюджет проекта, запуска или подключения");
  assert.equal(await runServerModel(store),null);
  assert.equal(state.sends,1);
  const summary=registry.summary("default");
  assert.equal(summary.spentMicros,50);
  assert.deepEqual(summary.calls.map(call=>call.status),["settled"]);
  submit("Independent");
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(state.sends,2);
  assert.equal(registry.summary("default").spentMicros,100);
});

test("a connection budget counts its existing charges across runs", async t => {
  const {registry, store, state} = await paidDraft(t);
  const [c]=registry.list("default");
  assert.ok(c);
  const current=registry.update("default",c.id,{revision:1,budgetMicros:99},"owner");
  const agent=store.createAgent({name:"Writer",model:current.reference,role:"Editor",systemPrompt:"Draft"});
  const submit=()=>store.createRun({name:"Draft",input:"Public",approvalRequired:false,agentIds:[String(agent.id)],
    publicModelContext:[current.reference+":"+current.revision]});
  state.mode="sync";
  const run=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const second=submit();
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(store.getRun(second.id)?.status,"failed");
  assert.equal(store.db.prepare("SELECT message FROM events WHERE run_id=? AND type='stage.failed'").get(second.id)?.message,
    "Недостаточный бюджет проекта, запуска или подключения");
  assert.equal(await runServerModel(store),null);
  assert.equal(state.sends,1);
  const summary=registry.summary("default");
  assert.equal(summary.spentMicros,50);
  assert.deepEqual(summary.calls.map(call=>call.run_id),[run.id]);
});

test("cancelling a sent draft retains its unconfirmed charge without a second dispatch", async t => {
  const {registry, store, state, submit} = await paidDraft(t);
  const run=submit("Public");
  state.reply=contextId=>{
    store.cancelRun(run.id);
    return JSON.stringify({message:{messageId:"reply",contextId,role:"ROLE_AGENT",parts:[{text:"Draft"}]}});
  };
  assert.equal(await runServerModel(store),null);
  assert.equal(store.getRun(run.id)?.status,"cancelled");
  assert.equal(await runServerModel(store),null);
  assert.equal(state.sends,1);
  const summary=registry.summary("default");
  assert.equal(summary.spentMicros,50);
  assert.deepEqual(summary.calls.map(call=>call.status),["failed_unknown"]);
  assert.ok(summary.calls[0]?.details.requestId);
});

for (const outcome of ["failed","cancelled"]) test("an interrupted draft holds its cost through restart and "+outcome, async t=>{
  const {store,submit,state}=await paidDraft(t);
  const dir=mkdtempSync(join(tmpdir(),"agat-reserved-")), path=join(dir,"snapshot.sqlite");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const run=submit("Public");
  // Capture exactly what a replacement coordinator would see if the sender
  // died after the POST reached the peer, before processing its response.
  state.reply=contextId=>{
    store.db.prepare("VACUUM INTO ?").run(path);
    return JSON.stringify({message:{messageId:"reply",contextId,role:"ROLE_AGENT",parts:[{text:"Draft"}]}});
  };
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const recovered=new AgatStore(path,{seedDemo:false,credentialsKey:"a2a-test-key-for-the-local-fixture",
    modelEndpoints:[store.modelConnections.summary("default").connections[0]!.endpoint],modelA2APolicy:policy});
  try {
    const summary=()=>recovered.modelConnections.summary("default");
    const call=summary().calls[0]!;
    assert.equal(call.status,"reserved");
    assert.ok(call.details.requestId);
    const body={connectionId:call.connection_id,runId:run.id,revision:1,reservedMicros:50,
      receiptSha256:"c".repeat(64),costMicros:60};
    const settle=(args:object={...body,interrupted:true})=>reconcileModelCall(recovered,"default",String(call.id),args,"admin");
    const locked=()=>{
      assert.equal(summary().calls[0]?.interrupted,undefined);
      assert.throws(()=>settle(),{status:409});
      assert.equal(summary().heldMicros,50);
      assert.equal(summary().audit.some(row=>row.action==="reconcile"),false);
    };
    const old=new Date(Date.now()-180_000).toISOString();
    recovered.db.prepare("UPDATE model_calls SET created_at=? WHERE id=?").run(old,String(call.id));
    recovered.db.prepare("UPDATE stages SET updated_at=? WHERE run_id=?").run(old,run.id);
    locked();
    if (outcome==="cancelled") assert.equal(recovered.cancelRun(run.id),true);
    else {
      recovered.db.prepare("UPDATE stages SET lease_expires_at=? WHERE run_id=?").run(old,run.id);
      locked();
      recovered.maintenanceTick();
    }
    assert.equal(recovered.getRun(run.id)?.status,outcome);
    locked();
    const time=(stamp:string)=>recovered.db.prepare("UPDATE stages SET updated_at=? WHERE run_id=?").run(stamp,run.id);
    time("2000-01-01");
    locked();
    const now=Date.now();
    t.mock.timers.enable({apis:["Date"],now});
    const recent=new Date(now-119_999).toISOString();
    const boundary=new Date(now-120_000).toISOString();
    time(recent);
    locked();
    time(old);
    const setCreated=recovered.db.prepare("UPDATE model_calls SET created_at=? WHERE id=?");
    setCreated.run(recent,String(call.id));
    locked();
    setCreated.run(old,String(call.id));
    const stageId=recovered.db.prepare("SELECT id FROM stages WHERE run_id=?").get(run.id)!.id;
    const unrelated=recovered.db.prepare("SELECT id FROM stages WHERE run_id<>? LIMIT 1").get(run.id)!.id;
    const setStage=recovered.db.prepare("UPDATE model_calls SET stage_id=? WHERE id=?");
    recovered.db.prepare("UPDATE stages SET updated_at=? WHERE id=?").run(old,String(unrelated));
    setStage.run(String(unrelated),String(call.id));
    locked();
    setStage.run(String(stageId),String(call.id));
    recovered.createProject({id:"unrelated",name:"Other"});
    const setProject=recovered.db.prepare("UPDATE runs SET project_id=? WHERE id=?");
    setProject.run("unrelated",run.id);
    locked();
    setProject.run("default",run.id);
    const setLease=recovered.db.prepare("UPDATE stages SET lease_id=? WHERE id=?");
    setLease.run(String(call.id),String(stageId));
    locked();
    setLease.run(null,String(stageId));
    time(boundary);
    setCreated.run(boundary,String(call.id));
    assert.equal(summary().calls[0]?.interrupted,true);
    assert.throws(()=>settle(body),{status:409});
    assert.throws(()=>settle({...body,interrupted:false}),{status:400});
    assert.throws(()=>settle({...body,interrupted:true,extra:true}),{status:400});
    // A stale page must not authorize a write after a new stage update.
    time(new Date().toISOString());
    locked();
    time(boundary);
    const result=settle();
    assert.equal(result.status,"failed_settled");
    assert.deepEqual(settle(),{...result,replayed:true});
    assert.throws(()=>settle(body),{status:409});
    const after=summary();
    assert.equal(after.calls[0]?.interrupted,undefined);
    assert.equal(after.calls[0]?.details.reconciliation.priorStatus,"reserved");
    assert.equal(after.calls[0]?.details.requestId,call.details.requestId);
    assert.equal(after.confirmedMicros,60);
    assert.equal(after.heldMicros,0);
    assert.equal(after.audit.filter(row=>row.action==="reconcile").length,1);
    recovered.maintenanceTick();
    assert.equal(await runServerModel(recovered),null);
    assert.equal(recovered.getRun(run.id)?.status,outcome);
    assert.equal(state.sends,1);
  } finally { recovered.close(); }
});

for (const change of ["consent","context","amount","input","prompt","attempt","other recipient","final check","peer revision"]) {
  test("the paid draft checks approval and the exact reservation again: " + change, async t => {
    const {state,store,submit,registry} = await paidDraft(t);
    const {id} = submit("Public draft");
    const reads = state.cardReads;
    const withdraw = () => store.db.prepare("DELETE FROM model_approvals WHERE run_id=?").run(id);
    const read = store.enforceRunIdentities.bind(store);
    let checks = 0;
    t.mock.method(store,"enforceRunIdentities",() => {
      read();
      const row = store.db.prepare("SELECT id FROM model_calls WHERE run_id=? AND status='reserved'").get(id);
      if (!row) return;
      assert.ok(typeof row.id === "string");
      checks++;
      if (change === "consent" && checks === 1) withdraw();
      if (change === "final check" && store.listRecentA2AOutboundTasks().length) withdraw();
      if (change === "peer revision" && store.listRecentA2AOutboundTasks().length) {
        const remote = store.listRecentA2AOutboundTasks()[0]!;
        store.updateA2ARemote(String(remote.remoteId),{name:"Renamed after reservation"});
      }
      if (checks !== 2) return;
      if (change === "context") store.db.prepare("UPDATE model_calls SET context_sha256=? WHERE id=?").run("a".repeat(64),row.id);
      if (change === "amount") store.db.prepare("UPDATE model_calls SET charged_micros=1 WHERE id=?").run(row.id);
      if (change === "input") store.db.prepare("UPDATE stages SET stage_input='Another' WHERE run_id=?").run(id);
      if (change === "prompt") store.db.prepare("UPDATE stages SET agent_snapshot_json=json_set(agent_snapshot_json,'$.systemPrompt','Changed') WHERE run_id=?").run(id);
      if (change === "attempt") store.db.prepare("UPDATE stages SET attempt=attempt+1 WHERE run_id=?").run(id);
      if (change === "other recipient") {
        const before = store.db.prepare("SELECT targets_json FROM model_approvals WHERE run_id=?").get(id)!;
        const extra = "connection:2becfa70-e1c2-49c4-91f6-8e896382ecb4:1";
        const approval = JSON.parse(String(before.targets_json));
        approval.targets.push(extra);
        store.db.prepare("UPDATE model_approvals SET targets_json=? WHERE run_id=?").run(JSON.stringify(approval),id);
      }
    });
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    assert.equal(state.cardReads,reads+(change === "consent" ? 0 : 1));
    assert.equal(state.sends,0);
    assert.equal(state.polls,0);
    assert.equal(store.listRecentA2AOutboundTasks().length,change === "final check" || change === "peer revision" ? 1 : 0);
    const summary = registry.summary("default");
    assert.equal(summary.calls[0]?.status,"blocked");
    assert.equal(summary.spentMicros,0);
    assert.equal(await runServerModel(store),null);
  });
}

test("a lease expiring during the last credential read prevents the reserved POST", async t => {
  const {store,submit,state,registry} = await paidDraft(t);
  submit("Public draft");
  const lease = store.leaseServerModel()!;
  const until = Date.now() + 30_000;
  store.db.prepare("UPDATE stages SET lease_expires_at=? WHERE lease_id=?").run(new Date(until).toISOString(),lease.leaseId);
  const read = store.getA2ARemoteAuth.bind(store);
  let delayed = false;
  t.mock.method(store,"getA2ARemoteAuth",(...args: Parameters<typeof read>) => {
    const auth = read(...args);
    if (!delayed && store.listRecentA2AOutboundTasks().length) {
      delayed = true;
      // The delegation remains live but the authoritative stage lease has expired.
      t.mock.method(Date,"now",() => until);
    }
    return auth;
  });
  await assert.rejects(registry.execute(lease,AbortSignal.timeout(3000)),/Запуск больше не активен/);
  assert.ok(delayed);
  assert.equal(state.sends,0);
  assert.equal(state.polls,0);
  assert.equal(registry.summary("default").calls[0]?.status,"blocked");
  assert.equal(registry.summary("default").spentMicros,0);
});

for (const change of ["withdrawal","amount"]) {
  test("a sent draft keeps its original charge after a late change: " + change, async t => {
    const {store,submit,state,registry} = await paidDraft(t);
    const {id} = submit("Public draft");
    state.reply = contextId => {
      if (change === "withdrawal") store.db.prepare("DELETE FROM model_approvals WHERE run_id=?").run(id);
      else store.db.prepare("UPDATE model_calls SET charged_micros=1 WHERE run_id=?").run(id);
      return JSON.stringify({task:{id:"pending",contextId,status:{state:"TASK_STATE_WORKING"}}});
    };
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    assert.equal(await runServerModel(store),null);
    assert.equal(state.sends,1);
    assert.equal(state.polls,0);
    const summary = registry.summary("default");
    assert.deepEqual(summary.calls.map(call => call.status),["failed_unknown"]);
    assert.deepEqual(summary.calls[0]?.details.reservation,{kind:"fixed",reservedMicros:50});
    assert.equal(summary.heldMicros,50);
    assert.equal(summary.spentMicros,50);
    assert.equal(summary.confirmedMicros,0);
  });
}

test("a project policy change after granting an A2A draft blocks the POST even after re-enabling", async t => {
  const {store,state,registry,submit} = await paidDraft(t);
  submit("Public draft");
  const read = store.enforceRunIdentities.bind(store);
  let changed = false;
  t.mock.method(store,"enforceRunIdentities",() => {
    read();
    if (!changed && store.listRecentA2AOutboundTasks().length) {
      changed = true;
      setModelPolicy(store,"default","admin",{enabled:false,revision:0});
      setModelPolicy(store,"default","admin",{enabled:true,revision:1});
    }
  });
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.ok(changed);
  assert.equal(state.sends,0);
  assert.equal(registry.summary("default").spentMicros,0);
  assert.equal(registry.summary("default").calls[0]?.status,"blocked");
  const option = registry.runOptions("default").find(item=>item.provider==="a2a")!;
  const writer = store.listAgents("default").find(agent=>agent.model===option.reference)!;
  store.createRun({name:"New approval",agentIds:[String(writer.id)],input:"Public draft",approvalRequired:false,
    publicModelContext:[option.consentReference!]});
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(state.sends,1);
  assert.equal(registry.summary("default").spentMicros,50);
});

test("a queued draft explains an active project refusal before discovery or reservation",async t=>{
  const {store,state,registry,submit} = await paidDraft(t);
  const run = submit("Public text");
  const reads = state.cardReads;
  setModelPolicy(store,"default","admin",{enabled:false,revision:0});
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(state.cardReads,reads);
  assert.equal(state.sends,0);
  assert.equal(registry.summary("default").calls.length,0);
  const failure = store.db.prepare("SELECT message FROM events WHERE run_id=? AND type='stage.failed'").get(run.id);
  assert.match(String(failure?.message),/Передача данных внешним моделям запрещена/);
});

for (const phase of ["card","message","poll"] as const) test("an A2A draft rechecks the project during HTTP handoff: "+phase,async t=>{
  const {store,submit,state,registry}=await paidDraft(t);
  submit("Public draft");
  const initial=state.cardReads;
  const dispatch=store.withModelHttp.bind(store);
  let step=0;
  const target=phase==="card" ? 1 : phase==="message" ? 2 : 3;
  t.mock.method(store,"withModelHttp",(...args:Parameters<typeof dispatch>)=>{
    if (++step===target) {
      setModelPolicy(store,"default","admin",{enabled:false,revision:0});
      setModelPolicy(store,"default","admin",{enabled:true,revision:1});
    }
    dispatch(...args);
  });
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(step,target);
  assert.equal(state.cardReads-initial,phase==="card" ? 0 : 1);
  assert.equal(state.sends,phase==="poll" ? 1 : 0);
  assert.equal(state.polls,0);
  const summary=registry.summary("default");
  assert.equal(summary.calls[0]?.status,phase==="poll" ? "failed_unknown" : "blocked");
  assert.equal(summary.heldMicros,phase==="poll" ? 50 : 0);
  assert.equal(summary.confirmedMicros,0);
  assert.equal(await runServerModel(store),null);
});

test("the caller is still allowed when the model handoff starts after a lock wait",async t=>{
  const {store,state,submit,registry}=await paidDraft(t);
  const {id}=submit("Public draft");
  const lease=store.leaseServerModel()!;
  const dispatch=store.withModelHttp.bind(store);
  let revoked=false;
  t.mock.method(store,"withModelHttp",(...args:Parameters<typeof dispatch>)=>{
    if (store.listRecentA2AOutboundTasks().length) revoked=true;
    dispatch(...args);
  });
  store.setRunIdentityGuard({
    bindRun:()=>{},runAudit:()=>undefined,
    assertRunAllowed(run,project) {
      if (revoked && run===id && project==="default") throw new Error("actor removed");
    },
  });
  await assert.rejects(registry.execute(lease,AbortSignal.timeout(3000)),/actor removed/);
  assert.equal(revoked,true);
  assert.equal(state.sends,0);
  assert.equal(registry.summary("default").calls[0]?.status,"blocked");
  assert.equal(registry.summary("default").spentMicros,0);
});

test("a rejected HTTP header on a paid draft releases the reservation without a POST",async t=>{
  const {store,state,submit,registry}=await paidDraft(t);
  const id=String(store.listA2ARemotes("default")[0]!.id);
  store.updateA2ARemote(id,{auth:{mode:"bearer",bearerToken:"тестовый-заголовок"}});
  const initial=state.cardReads;
  submit("Public draft");
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(state.cardReads,initial+1);
  assert.equal(store.listRecentA2AOutboundTasks().length,1);
  assert.equal(state.sends,0);
  assert.equal(state.polls,0);
  const summary=registry.summary("default");
  assert.equal(summary.calls[0]?.status,"blocked");
  assert.equal(summary.spentMicros,0);
  assert.equal(summary.heldMicros,0);
});

test("an updated A2A registration invalidates a queued model approval before card fetch or spend",async t=>{
  const {store,registry,submit,state}=await paidDraft(t);
  const reads=state.cardReads;
  const run=submit("Public description");
  const lease=store.leaseServerModel()!;
  assert.equal(lease.run.id,run.id);
  const remote=registry.resolve("default",lease.agent.model!);
  store.updateA2ARemote(remote.model,{name:"Changed after consent"});
  await assert.rejects(registry.execute(lease,AbortSignal.timeout(2000)),/Нет разрешения/);
  assert.equal(state.cardReads,reads);
  assert.equal(state.sends,0);
  assert.equal(registry.summary("default").calls.length,0);
});

for (const phase of ["sanitization","parallel before lease","parallel after send"]) test("a paid model uses the reviewed history: "+phase,async t=>{
  const parallel=phase!=="sanitization";
  const {store,state,nodeId,writerId,reference}=await paidDraft(t);
  const node=(id:string,type:import("../src/types.js").ProcessGraphNode["type"],
    config:import("../src/types.js").ProcessGraphNode["config"]={})=>({id,name:id,type,config,position:{x:0,y:0}});
  const writer=node("writer","agent",{agentId:writerId});
  const nodes=[node("start","start"),...(parallel ? [
    node("fork","parallel_fork"),node("worker","agent",{agentId:"collector"}),writer,node("join","parallel_join",{forkId:"fork"}),
  ] : [node("mask","data_sanitization",{sanitization:{source:"input",format:"text",personal:true,commercial:false,
    personalDictionary:"Анна Петрова",commercialDictionary:""}}),writer]),node("end","end")];
  const edges=(parallel ? ["start fork","fork worker","fork writer","worker join","writer join","join end"]
    : ["start mask","mask writer","writer end"]).map((pair,i)=>{
      const [source,target]=pair.split(" ");
      return {id:"edge-"+i,source:source!,target:target!,branch:"default" as const};
    });
  const id=String(store.createProcess({name:"Branch data",graph:{nodes,edges}}).id);
  store.publishProcess(id);
  const run=store.startProcess(id,{input:parallel?"Public input":"Анна Петрова: результат",publicModelContext:[reference]})!;
  assert.equal(await runServerModel(store),null);
  const overview=store.getOverview("default");
  assert.equal((overview.counts as {waitingApprovals:number}).waitingApprovals,1);
  const review=confirmTransfer(store,pendingTransfer(store,String(run.runId)));
  assert.equal(state.sends,0);
  assert.equal(review.historyCount,0);
  assert.doesNotMatch(JSON.stringify(review),/Анна|Parallel output/);
  if (parallel) {
    store.updateScheduler("sequential",2);
    const other=store.leaseNext(nodeId)!;
    assert.equal(other.run.id,run.runId);
    if (phase==="parallel before lease") {
      store.completeLease(nodeId,other.leaseId,"Parallel output");
      state.mode="sync";
    } else state.reply=(contextId)=>{
      store.completeLease(nodeId,other.leaseId,"Parallel output");
      return JSON.stringify({message:{messageId:"answer",contextId,role:"ROLE_AGENT",parts:[{text:"OK"}]}});
    };
  } else state.mode="sync";
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  assert.equal(state.sends,1);
  const payload=JSON.parse(state.payload).message.parts[0].text;
  assert.match(payload,parallel?/Public input/:/PERSON_001/);
  assert.doesNotMatch(payload,/Анна|Parallel output/);
  assert.deepEqual(JSON.parse(payload).messages,review.messages);
  if (parallel) {
    const instance=store.db.prepare("SELECT last_output,status FROM process_instances WHERE id=?").get(String(run.id))!;
    assert.equal(instance.status,"completed");
    assert.deepEqual(JSON.parse(String(instance.last_output)).map((item:{output:string})=>item.output),["Parallel output","OK"]);
  }
});

test("process approval verifies the queued input and binds completed form values for the paid draft",async t=>{
  const {store,state,writerId,reference}=await paidDraft(t);
  const position={x:0,y:0};
  const nodes:import("../src/types.js").ProcessGraphNode[]=[
    {id:"start",type:"start",name:"Start",position,config:{}},
    {id:"agent",type:"agent",name:"Review",position,config:{agentId:writerId,approvalRequired:true,approvalForm:{
      title:"Review",description:"Review the public input",fields:[{id:"result",label:"Result",type:"text",required:true}],
    }}},
    {id:"end",type:"end",name:"End",position,config:{}},
  ];
  const edges=nodes.slice(1).map((node,i)=>({id:"edge-"+i,source:nodes[i]!.id,target:node.id,branch:"default" as const}));
  const id=String(store.createProcess({name:"Draft form",graph:{nodes,edges}}).id);
  store.publishProcess(id);
  const start=()=>{
    const run=store.startProcess(id,{input:"Current task",publicModelContext:[reference]})!;
    const stage=store.db.prepare("SELECT id FROM stages WHERE run_id=? AND status='waiting_approval'").get(String(run.runId))!;
    return String(stage.id);
  };
  const values={result:"Approved text"};
  const changed=start();
  store.db.prepare("UPDATE stages SET stage_input='Unexpected' WHERE id=?").run(changed);
  assert.throws(()=>store.decideApproval(changed,true,"default",values),/Входные данные этапа изменились/);
  store.decideApproval(changed,false);
  assert.equal(state.sends,0);
  const current=start();
  assert.equal(await runServerModel(store),null);
  assert.throws(()=>store.decideApproval(current,true,"default",values),/Сначала проверьте/);
  const checked=store.reviewModelStage(current,"default","reviewer",values);
  const consent={actor:"reviewer",reviewSha256:checked.reviewSha256};
  assert.throws(()=>store.decideApproval(current,true,"default",{result:"Changed"},consent),/Данные передачи изменились/);
  assert.throws(()=>store.decideApproval(current,true,"default",values,{...consent,actor:"other"}),/Данные передачи изменились/);
  assert.equal(await runServerModel(store),null);
  assert.equal(state.sends,0);
  store.decideApproval(current,true,"default",values,consent);
  state.mode="sync";
  assert.equal((await runServerModel(store))?.reason,"lease.completed");
  const draft=JSON.parse(JSON.parse(state.payload).message.parts[0].text);
  assert.equal(state.sends,1);
  assert.deepEqual(draft.messages,checked.messages);
  assert.deepEqual(JSON.parse(draft.messages[1].content),{input:"Current task",form:values});
});

async function pendingPaidStep(t:TestContext,output="Reviewed result") {
  const fixture = await paidDraft(t);
  const {store,nodeId,writerId,reference}=fixture;
  const run=store.createRun({name:"Forward result",input:"Original question",approvalRequired:false,
    agentIds:["collector",writerId],publicModelContext:[reference]});
  const first=store.leaseNext(nodeId)!;
  store.completeLease(nodeId,first.leaseId,output);
  const stage=pendingTransfer(store,run.id);
  assert.equal(store.leaseServerModel(),null);
  return {...fixture,first: first.stage.id,stage,run};
}

test("HTTP review of a paid stage discloses the exact messages and only the bound decision enables dispatch",async t=>{
  const {store,registry,stage,run,state}=await pendingPaidStep(t);
  const adminToken="local-review-http-only";
  const server=createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port:0,serveWeb:false,adminToken,
    authMode:"legacy",deploymentProfile:"single-user",oidcEnabled:false,a2aEnabled:true,a2aOutboundEnabled:true,
    a2aAllowLoopbackOutbound:true,temporalEnabled:false,sandboxEnabled:false,localWorkerLauncherEnabled:false},store);
  const path="/api/v1/approvals/"+stage;
  const base=await listen(server)+path;
  const post=(suffix:string,data:unknown,auth=true)=>fetch(base+suffix,{method:"POST",headers:{
    "content-type":"application/json",...(auth?{"x-agat-admin-token":adminToken}:{})},body:JSON.stringify(data)});
  try {
    const route="/model-review";
    const reads=state.cardReads;
    assert.equal((await post(route,{},false)).status,401);
    assert.equal((await post(route,{messages:[]})).status,400);
    assert.equal((await post("",{decision:"approve"})).status,409);
    const reply=await post(route,{});
    assert.equal(reply.status,200);
    assert.equal(reply.headers.get("content-location"),path+route);
    assert.equal(reply.headers.get("cache-control"),"no-store");
    assert.equal(reply.headers.get("x-agat-project-id"),"default");
    const review=await reply.json() as import("../src/model-review-contract.js").ModelReview;
    const {modelReviewContent}=await import("../src/model-review-contract.js");
    assert.equal(review.reviewSha256,createHash("sha256").update(modelReviewContent(review)).digest("hex"));
    assert.notEqual(review.reviewSha256,createHash("sha256").update(modelReviewContent({...review,recipient:"Other"})).digest("hex"));
    assert.equal(review.runId,run.id);
    assert.equal(review.stageId,stage);
    assert.equal(review.historyCount,1);
    assert.deepEqual(review.messages.map(m=>m.role),["system","user"]);
    assert.match(review.messages[1]!.content,/Reviewed result\n\nOriginal question/);
    assert.doesNotMatch(JSON.stringify(review),/local-review-http-only|controlled-test-peer/);
    assert.equal(review.contextSha256,createHash("sha256")
      .update(JSON.stringify(review.messages.map(m=>[m.role,m.content]))).digest("hex"));
    const request={decision:"approve",comment:"Inspected"};
    assert.equal((await post("",{request,modelReviewSha256:"0".repeat(64)})).status,409);
    assert.equal(await runServerModel(store),null);
    assert.equal(state.sends,0);
    assert.equal(state.cardReads,reads);
    assert.equal(registry.summary("default").calls.length,0);
    const confirm={request,modelReviewSha256:review.reviewSha256};
    state.mode="sync";
    assert.equal((await post("",confirm)).status,204);
    assert.equal((await post("",confirm)).status,404);
    // Only the coordinator's own executor may take the approved stage.
    const deadline=Date.now()+8000;
    while (Date.now()<deadline && store.getRun(run.id)?.status!=="completed")
      await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(store.getRun(run.id)?.status,"completed");
    assert.equal(state.sends,1);
    assert.deepEqual(JSON.parse(JSON.parse(state.payload).message.parts[0].text).messages,review.messages);
    assert.equal(await runServerModel(store),null);
  } finally { await close(server); }
});

for (const change of ["before approval","before lease","after lease","protected","rejected"]) {
  test("a paid stage cannot transmit unapproved earlier output: "+change,async t=>{
    const {store,registry,stage,first,state}=await pendingPaidStep(t,change==="protected" ? "alice@example.org" : "Draft");
    const replace=()=>store.db.prepare("UPDATE stages SET output='Replacement' WHERE id=?").run(first);
    const reads=state.cardReads;
    const actor="reviewer";
    if (change==="protected") {
      assert.throws(()=>store.reviewModelStage(stage,"default",actor),/запрещено/);
      store.decideApproval(stage,false);
    } else if (change==="rejected") store.decideApproval(stage,false);
    else if (change==="before approval") {
      const {reviewSha256}=store.reviewModelStage(stage,"default",actor);
      replace();
      assert.throws(()=>store.decideApproval(stage,true,"default",undefined,{actor,reviewSha256}),/Данные передачи изменились/);
    } else {
      confirmTransfer(store,stage);
      if (change==="before lease") replace();
      const lease=store.leaseServerModel()!;
      if (change==="after lease") lease.context[0]!.output="Unreviewed output";
      await assert.rejects(registry.execute(lease,AbortSignal.timeout(2000)),/Контекст этапа изменился|Не подтверждена/);
    }
    assert.equal(state.cardReads,reads);
    assert.equal(state.sends,0);
    assert.equal(registry.summary("default").calls.length,0);
  });
}

test("an A2A launch preview performs no I/O and binds the exact registration", async t => {
  const {store,registry,writerId,reference,state} = await paidDraft(t);
  const reads = state.cardReads;
  const request = {name:"Task",input:"Public text",agentIds:[writerId],publicModelContext:[reference]};
  const who = {actor:"user",requestSha256:"a".repeat(64)};
  const review = store.reviewRunLaunch(request,"default",who);
  const remote = registry.resolve("default",reference);
  assert.equal(review.recipients[0]?.recipient,remote.recipient);
  assert.equal(review.recipients[0]?.reference,reference);
  assert.equal(review.recipients[0]?.provider,"a2a");
  store.updateA2ARemote(remote.model,{name:"Changed after preview"});
  assert.throws(()=>store.createRun(request,"default",null,{...who,reviewSha256:review.reviewSha256}),/Данные запуска изменились/);
  assert.notEqual(store.reviewRunLaunch(request,"default",who).reviewSha256,review.reviewSha256);
  assert.equal(state.cardReads,reads);
  assert.equal(state.sends,0);
  assert.equal(registry.summary("default").calls.length,0);
});

test("agent model preview checks a draft peer fixed price without sending or renewing its card",async t=>{
  const {store,state,connection,lease}=await fixture(t);
  store.cancelRun(lease.run.id);
  const registry=store.modelConnections;
  const model=registry.create("default",{...connection,provider:"a2a",name:"Draft peer",budgetMicros:50},"admin");
  const input={agent:{model:model.reference,name:"Draft author",role:"Writer",systemPrompt:"Draft a summary."},
    revision:1,sample:"Check the draft."};
  const initial=[state.cardReads,state.sends];
  registry.limits("default",{budgetMicros:100,runMicros:1},"admin");
  assert.throws(()=>store.checkAgentModel(input),/Недостаточный бюджет/);
  registry.limits("default",{revision:1,budgetMicros:100,runMicros:50},"admin");
  const result=store.checkAgentModel(input);
  assert.equal(result.provider,"a2a");
  assert.equal(result.budget,null);
  assert.equal(result.local,false);
  assert.ok(result.peerRevision);
  store.updateA2ARemote(connection.model,{name:"Updated peer label"});
  assert.throws(()=>store.createCheckedAgent({draft:input,checkSha256:result.checkSha256}),/условия проверки/);
  assert.notEqual(store.checkAgentModel(input).peerRevision,result.peerRevision);
  store.saveMemory({kind:"episodic",content:"Shared context"});
  assert.throws(()=>store.checkAgentModel(input),/память/);
  assert.deepEqual(registry.summary("default").calls,[]);
  store.updateA2ARemote(connection.model,{auth:{mode:"oauth2_token_exchange",tokenUrl:"https://id.example/token",
    clientId:"preview",clientSecret:"test"}});
  // An incompatible authentication mode must be rejected without decrypting its configuration.
  store.db.prepare("UPDATE a2a_remotes SET auth_blob='invalid' WHERE id=?").run(connection.model);
  assert.throws(()=>store.checkAgentModel(input),/Подключение A2A требует/);
  assert.deepEqual([state.cardReads,state.sends],initial);
});
