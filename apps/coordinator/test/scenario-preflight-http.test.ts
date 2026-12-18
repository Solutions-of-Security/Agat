import assert from "node:assert/strict";
import test from "node:test";
import { AgatStore } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { createDatabaseProcessRuntime } from "../src/process-runtime.js";
import { createCoordinatorServer } from "../src/server.js";
import type { ScenarioPreflight } from "../src/scenario-preflight.js";
import type { ProcessGraph } from "../src/types.js";

test("preflight HTTP is project-scoped and read-only; start returns actionable conflicts and preserves the reviewed pin", async () => {
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "preflight-http-test-only" });
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    adminToken: "preflight-http-test-only", oidcEnabled: false, mcpEnabled: true, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    store.createProject({ id: "isolated", name: "Isolated" });
    const process = store.createProcess({ name: "Scenario", catalogTemplateId: "research-to-report", catalogTemplateVersion: 1,
      templateBindings: { researcher: "collector", reviewer: "editor" } }, "isolated");
    const id = String(process.id);
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    const headers = { "content-type": "application/json", "x-agat-admin-token": "preflight-http-test-only", "x-agat-project-id": "isolated" };
    const post = (path: string, body: unknown, requestHeaders = headers) => fetch(`${base}${path}`, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
    const before = store.listEvents(0, 100, "isolated").length;
    const draft = await post(`/processes/${id}/preflight`, { version: 0 });
    assert.equal(draft.status, 200);
    const saved = await draft.json() as ScenarioPreflight;
    assert.equal(saved.saved, true);
    assert.equal(saved.queueable, false);
    assert.ok(saved.blockers.some((item) => item.category === "version" && item.recovery.href.includes(`processId=${id}`)));
    assert.equal(store.listEvents(0, 100, "isolated").length, before);
    const foreign = await post(`/processes/${id}/preflight`, { version: 1 }, { ...headers, "x-agat-project-id": "default" });
    assert.equal(foreign.status, 404);
    const preview = await post("/process-templates/research-to-report/preflight", { catalogTemplateVersion: 1 });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json() as ScenarioPreflight).saved, false);
    store.publishProcess(id, "isolated");
    const missingPin = await post(`/processes/${id}/preflight`, {});
    assert.equal((await missingPin.json() as ScenarioPreflight).queueable, false);
    const now = await post(`/processes/${id}/start`, { input: "Test", version: 1, startMode: "now" });
    assert.equal(now.status, 409);
    const conflict = await now.json() as { preflight: ScenarioPreflight };
    assert.equal(conflict.preflight.queueable, true);
    assert.equal(conflict.preflight.runnableNow, false);
    assert.ok(conflict.preflight.blockers.every((item) => item.recovery.href));
    const denied = await post(`/processes/${id}/start`, { input: "Test", version: 1, startMode: "queue" }, { ...headers, "x-agat-admin-token": "wrong" });
    assert.equal(denied.status, 401);
    const queued = await post(`/processes/${id}/start`, { input: "Test", version: 1, startMode: "queue" });
    assert.equal(queued.status, 201);
    assert.equal((await queued.json() as { processVersion: number }).processVersion, 1);
    store.createMcpServer({ name: "Local tool", namespace: "local", transport: "wasi", enabled: true, defaultPolicy: "auto", trustAnnotations: true,
      sandbox: { moduleBase64: Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]).toString("base64"),
        tool: { name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } } } }, "isolated");
    store.updateProcess(id, { name: "Scenario", graph: { ...(process.draftGraph as ProcessGraph), requiredTools: ["local__read"] } }, "isolated");
    store.publishProcess(id, "isolated");
    const isolated = await post(`/processes/${id}/preflight`, { version: 2 });
    const isolatedReport = await isolated.json() as ScenarioPreflight;
    assert.ok(isolatedReport.blockers.some((item) => item.code === "tool_sandbox:local__read"), "HTTP preflight includes the actual sandbox runtime state");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("synchronous completion before Temporal start is never proof of worker participation", async t => {
  const store = new AgatStore(":memory:", {seedDemo: false, temporalProcesses: true, credentialsKey: "only-tests"});
  const runtime = createDatabaseProcessRuntime();
  const baseSnapshot = runtime.snapshot();
  runtime.snapshot = () => ({...baseSnapshot, mode: "temporal", target: "local", namespace: "test", taskQueue: "test"});
  let connected = true;
  runtime.probe = async () => ({...runtime.snapshot(), connected});
  const starts: string[] = [];
  const priorities: number[] = [];
  let fail = true;
  runtime.startProcess = async input => {
    starts.push(input.instanceId);
    priorities.push(input.priority);
    if (fail) throw new Error("test startup failure");
  };
  const server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "admin-test",
    oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false,
    temporalEnabled: true, temporalInternalToken: "tick-test"}, store, undefined, runtime);
  try {
    const process = store.createProcess({name: "Synchronous", graph: {
      nodes: [{id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {}},
        {id: "end", type: "end", name: "End", position: {x: 200, y: 0}, config: {}}],
      edges: [{id: "e", source: "start", target: "end", branch: "default"}],
    }});
    const id = String(process.id);
    store.publishProcess(id);
    store.createProject({id: "other", name: "Other"});
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const post = (path: string, body: unknown, headers: Record<string, string> = {"x-agat-admin-token": "admin-test"}) =>
      fetch(`http://127.0.0.1:${address.port}/api/v1/${path}`, {method: "POST",
        headers: {"content-type": "application/json", ...headers}, body: JSON.stringify(body)});
    const preflight = async (trigger: object = {kind: "manual"}) => {
      const response = await post("processes/" + id + "/preflight", {version: 1, trigger});
      assert.equal(response.status, 200);
      return await response.json() as ScenarioPreflight;
    };
    assert.equal((await post("processes/" + id + "/start", {version: 1, input: "Test"})).status, 503);
    assert.equal(store.listProcessInstances()[0]?.status, "completed");
    assert.equal((await preflight()).scenarioVerified, false);
    const hook = store.createProcessWebhook(id, {kind: "start", name: "Retry"});
    const trigger = {kind: "webhook", webhookId: String(hook.id)};
    const deliver = (priority = 80) => post("process-webhooks/" + hook.id, {input: "Test", priority},
      {authorization: "Bearer " + hook.token, "idempotency-key": "same-delivery"});
    for (const code of ["55P03", "57014", "40P01", "40001", "AGAT_COMMIT_UNKNOWN", "AGAT_COMMIT_ROLLED_BACK", null]) {
      const lock = t.mock.method(store, "invokeProcessWebhook", () => {
        throw Object.assign(new Error(code ? "private diagnostic" : "Query read timeout"), {code});
      });
      try {
        const rejected = await deliver();
        assert.equal(rejected.status, 503);
        const message = await rejected.text();
        assert.match(message, /тем же Idempotency-Key/);
        assert.doesNotMatch(message, /private|same-delivery|Query read timeout/);
      } finally { lock.mock.restore(); }
    }
    assert.equal((await post("process-webhooks/" + hook.id, {input: "test"}, {authorization: "Bearer " + hook.token})).status, 400);
    const receiptUrl = new URL("process-webhooks/" + hook.id + "/receipt", `http://127.0.0.1:${address.port}/api/v1/`);
    const lookup = (key = "same-delivery", project = "default") => fetch(receiptUrl, {
      headers: {"x-agat-admin-token": "admin-test", "x-agat-project-id": project, "idempotency-key": key},
    });
    assert.equal((await lookup()).status, 404);
    assert.equal((await deliver()).status, 503);
    assert.equal((await preflight(trigger)).scenarioVerified, false);
    assert.equal((await fetch(receiptUrl, {headers: {authorization: "Bearer " + hook.token, "idempotency-key": "same-delivery"}})).status, 401);
    assert.equal((await lookup("")).status, 400);
    assert.equal((await lookup("x".repeat(201))).status, 400);
    const missing = await lookup("not-same-delivery");
    const foreign = await lookup("same-delivery", "other");
    assert.equal(foreign.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(await foreign.text(), await missing.text());
    const accepted = await lookup();
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers.get("cache-control"), "no-store");
    const receiptText = await accepted.text();
    assert.doesNotMatch(receiptText, /same-delivery|Test|input|token/);
    const snapshot = JSON.parse(receiptText);
    assert.deepEqual(snapshot, {kind: "start", acceptedAt: snapshot.acceptedAt, outcome: "matched",
      runId: store.getProcessInstance(starts[1]!)!.runId, runtime: "temporal", version: 1,
      status: "completed", temporalObserved: false});
    assert.ok(Number.isFinite(Date.parse(snapshot.acceptedAt)));
    fail = false;
    assert.equal((await deliver(1)).status, 200);
    assert.equal(starts.length, 3);
    assert.deepEqual(priorities.slice(1), [80, 80], "a retry must use the accepted priority even after an ambiguous failure");
    assert.equal(starts[1], starts[2]);
    assert.equal((await preflight(trigger)).scenarioVerified, false, "acceptance is not a terminal observation");
    const tick = (projectId = "default") => post("internal/processes/" + starts[1] + "/tick", {projectId}, {"x-agat-temporal-token": "tick-test"});
    assert.equal((await tick("other")).status, 404);
    assert.equal((await preflight(trigger)).scenarioVerified, false);
    assert.equal((await tick()).status, 200);
    assert.equal((await tick()).status, 200);
    assert.equal((await preflight(trigger)).verification?.instanceId, starts[1]);
    assert.deepEqual(await (await lookup()).json(), {...snapshot, temporalObserved: true});
    assert.equal((await preflight()).verification, null);

    connected = false;
    const offline = await preflight(trigger);
    assert.equal(offline.verification?.instanceId, starts[1]);
    assert.equal(offline.scenarioVerified, true);
    assert.equal(offline.runnableNow, false);
    assert.equal(offline.queueable, false);
    assert.ok(offline.blockers.some(item => item.code === "runtime_disconnected"));
    const before = store.listProcessInstances().length;
    for (const startMode of ["queue", "now"]) {
      const blocked = await post("processes/" + id + "/start", {version: 1, input: "Test", startMode});
      assert.equal(blocked.status, 409);
      assert.ok((await blocked.json() as {preflight: ScenarioPreflight}).preflight.blockers.some(item => item.code === "runtime_disconnected"));
    }
    for (const mode of ["safe", "live"]) {
      const replay = await post("process-instances/" + starts[1] + "/replay", {mode});
      assert.equal(replay.status, 409, mode);
      const {preflight} = await replay.json() as {preflight: ScenarioPreflight};
      assert.ok(preflight.blockers.some(item => item.code === "runtime_disconnected"));
    }
    assert.equal((await deliver()).status, 503, "retryable delivery must keep its receipt without calling an unavailable server");
    let triggers = 0;
    runtime.triggerProcessSchedule = async () => { triggers++; throw new Error("private"); };
    const triggerNow = () => post("processes/" + id + "/schedule/trigger", {});
    const refused = await triggerNow();
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).code, "temporal_unavailable");
    assert.equal(triggers, 0);
    const schedule = () => fetch(`http://127.0.0.1:${address.port}/api/v1/processes/${id}/schedule`,
      {headers: {"x-agat-admin-token": "admin-test"}});
    runtime.getProcessSchedule = async () => { throw new Error("private"); };
    const unavailable = await schedule();
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(await unavailable.text(), /private/);
    runtime.getProcessSchedule = async () => null;
    assert.equal((await schedule()).status, 404);
    assert.equal(starts.length, 3);
    assert.equal(store.listProcessInstances().length, before);
    const get = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/${path}`, {headers: {"x-agat-admin-token": "admin-test"}});
      return await response.json() as {processRuntime: {connected: boolean}, deployment: {capabilities: {operation: string, available: boolean}[]}};
    };
    for (const path of ["health", "overview"]) {
      const view = await get(path);
      assert.equal(view.processRuntime.connected, false);
      assert.equal(view.deployment.capabilities.find(item => item.operation === "processes")?.available, false);
    }
    connected = true;
    const unknown = await triggerNow();
    assert.equal(unknown.status, 503);
    const failure = await unknown.json();
    assert.equal(failure.code, undefined);
    assert.doesNotMatch(failure.error, /private/);
    assert.equal(triggers, 1);
    assert.equal((await preflight(trigger)).queueable, true);
    assert.equal((await deliver()).status, 200);
    assert.equal(starts.at(-1), starts[1]);
    assert.equal(store.listProcessInstances().length, before);
    assert.equal((await get("overview")).processRuntime.connected, true);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'process.scenario.temporal_observed'").get()?.n, 1);
    const dispatched = starts.length;
    store.db.prepare("DELETE FROM runs WHERE id = (SELECT run_id FROM process_instances WHERE id = ?)").run(starts[1]!);
    const archived = await deliver(1);
    assert.equal(archived.status, 200);
    const receipt = await archived.json() as {runUnavailable: boolean; priority: number};
    assert.equal(receipt.runUnavailable, true);
    assert.equal(receipt.priority, 80);
    assert.equal(starts.length, dispatched, "do not dispatch an instance removed by retention");
    assert.deepEqual(await (await lookup()).json(), {kind: "start", outcome: "unavailable", acceptedAt: snapshot.acceptedAt});
    store.deleteProcessWebhook(String(hook.id));
    assert.equal((await lookup()).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});
