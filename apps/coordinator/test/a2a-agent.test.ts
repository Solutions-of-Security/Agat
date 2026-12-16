import assert from "node:assert/strict";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { dispatchA2A, requireA2AAgent } from "../src/a2a-agent.js";
import { discoverA2ARemote } from "../src/a2a-transport.js";
import { AgatStore } from "../src/database.js";
import { runServerModel } from "../src/model-executor.js";

const policy = { allowLoopback: true, timeoutMs: 2000, maxResponseBytes: 200000 };
const token = "only-for-the-controlled-test-peer";
async function fixture(t: TestContext) {
  const state = { cardVersion: "1", sends: 0, polls: 0, context: "", mode: "async", auth: "", payload: "" };
  let base = "";
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/card") {
      res.end(JSON.stringify({ name: "Author", version: state.cardVersion, defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"], skills: [{ id: "draft", name: "Draft text" }],
        supportedInterfaces: [{ protocolBinding: "HTTP+JSON", protocolVersion: "1.0", url: base + "/a2a" }] }));
      return;
    }
    if (req.url === "/a2a/message:send" && req.method === "POST") {
      state.sends++;
      state.auth = req.headers.authorization ?? "";
      for await (const chunk of req) state.payload += chunk;
      const payload = JSON.parse(state.payload);
      state.context = payload.message.contextId;
      if (state.mode === "drop") return res.destroy();
      if (state.mode === "sync") {
        res.end(JSON.stringify({ message: { messageId: "answer", contextId: state.context, role: "ROLE_AGENT", parts: [{ text: "OK" }] } }));
        return;
      }
      res.end(JSON.stringify({ task: { id: "work-1", contextId: state.context, status: { state: "TASK_STATE_WORKING" } } }));
      return;
    }
    if (req.method === "GET" && req.url === "/a2a/tasks/work-1") {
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
    modelEndpoints: [card.interfaceUrl], modelA2APolicy: policy });
  t.after(() => store.close());
  const remote = store.createA2ARemote({ agentCardUrl: card.agentCardUrl, auth: { mode: "bearer", bearerToken: token } }, card);
  const connection = { model: String(remote.id), endpoint: card.interfaceUrl, upstream: String(remote.cardSha256), priceMicros: 50 };
  const node = store.registerNode({ name: "node", platform: "test", models: ["test-model"], enrollmentToken: "" });
  store.createRun({ name: "draft", input: "text", approvalRequired: false, agentIds: ["collector"] });
  const lease = store.leaseNext(node.id)!;
  assert.ok(lease);
  const invoke = (guard = () => {}, signal = AbortSignal.timeout(5000)) => dispatchA2A(store, "default", connection,
    lease, [{ role: "user", content: "example-public-text" }], guard, signal, policy);
  return { invoke, state, store, connection, lease };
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
