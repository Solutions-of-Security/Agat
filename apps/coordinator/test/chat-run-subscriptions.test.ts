import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { parallelApprovals } from "./chat-parallel-approvals.js";
import { AgatStore } from "../src/database.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { enterLocalIdentity, withLocalIdentityScope } from "../src/local-identity-context.js";
import { McpGateway, normalizeCatalogTools } from "../src/mcp.js";
import { CoordinatorTelemetry } from "../src/telemetry.js";
import { SubscriptionRecovery } from "../src/chat-run-subscriptions.js";
import { ChatService } from "../src/chat-service.js";
import { createCoordinatorServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { a2aHttpRequest } from "../src/a2a-transport.js";
import { chatConfig, createChatSender, type ChatEvent, type ChatSender, type Outcome } from "../src/chat-transport.js";

const base = "/api/v1/chat/";
const route = (id: string) => base + "run-subscriptions/" + id;
const origin = "https://agat.example";
const settings = () => chatConfig({ AGAT_CHAT_ENABLED: "true", AGAT_CHAT_CALLBACK_PROJECT_ID: "default",
  AGAT_CHAT_CALLBACK_URL: "https://example.org/internal", AGAT_CHAT_CALLBACK_SECRET: "S".repeat(44) });

function fixture(t: TestContext, sender?: ChatSender) {
  const root = mkdtempSync(path.join(os.tmpdir(), "agat-notices-"));
  const createStore = () => new AgatStore(path.join(root, "store.db"), { seedDemo: false, artifactsDir: path.join(root, "files"), credentialsKey: "test-only-mcp" });
  const store = createStore();
  const db = store.db;
  const auth = new LocalIdentityProvider(db, origin);
  const admin = auth.bootstrap("first");
  const actor = { ...auth.verify(admin.token), projectId: "default" };
  const asOwner = <T>(work: () => T) => withLocalIdentityScope(() => { enterLocalIdentity(actor); return work(); });
  const agent = store.createAgent({ name: "Synthetic", role: "Analyst", model: "test", systemPrompt: "Private instructions" });
  const worker = store.registerNode({ name: "worker", enrollmentToken: "unused", platform: "test", models: ["test"] });
  store.setRunIdentityGuard(auth);
  const start = (approvalRequired = true) => asOwner(() => store.createRun({ name: "Private name", input: "Private input",
    agentIds: [String(agent.id)], resultDestination: "artifacts", approvalRequired })).id;
  const config = settings();
  const sent: ChatEvent[] = [];
  const outcomes: Outcome[] = [];
  let now = Date.now();
  const clock = () => now;
  const chat = new ChatService(store, auth, config, sender ?? (async (item, check, dispatch) => {
    check();
    assert.equal(item.telegram, undefined);
    dispatch!(() => sent.push(item.event));
    return outcomes.shift() ?? { status: "delivered" };
  }), clock);
  t.after(() => { chat.stop(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const request = (method: string, url: string, data?: unknown) => chat.request(actor, method, url, data);
  const preview = (id: string) => request("GET", route(id)) as Promise<{ runId: string; targetVersion: string | null;
    subscription: { id: string; closed: boolean; finalQueued: boolean; canReplay: boolean; deliveryIssues: number } | null }>;
  const subscribe = async (id: string, version?: string) => request("POST", route(id), {
    targetVersion: version ?? (await preview(id)).targetVersion,
  }) as Promise<{ subscriptionId: string; runId: string; closed: boolean }>;
  const deliveries = async (id: string) => request("GET", route(id) + "/deliveries") as Promise<{
    subscriptionId: string; deliveries: { eventId: string; type: string; status: string; deliveryVersion: string; attempts: number }[];
  }>;
  const key = (subject: string, write = true) => {
    const issued = auth.issueCredential(subject, { label: "personal", purpose: "personal", roles: ["admin"], projectIds: ["default"],
      application: "test", scopes: write ? ["read", "run"] : ["read"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    return { ...auth.verify(issued.token), projectId: "default" };
  };
  return { store, createStore, db, config, auth, admin, actor, key, asOwner, worker, start, request, preview,
    subscribe, deliveries, sent, outcomes, clock, chat, advance: (ms: number) => { now += ms; } };
}

test("a run owner subscribes once and shares the durable queue without creating a conversation", async t => {
  const f = fixture(t);
  const runId = f.start();
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  const initial = await f.preview(runId);
  assert.equal(initial.subscription, null);
  assert.ok(initial.targetVersion);
  const receipt = await f.subscribe(runId, initial.targetVersion);
  const { subscriptionId } = receipt;
  assert.deepEqual(await f.subscribe(runId, initial.targetVersion), receipt);
  assert.deepEqual(await f.request("GET", base + "conversations"), { conversations: [] });
  for (const [method, path] of [["GET", ""], ["DELETE", ""], ["GET", "/deliveries"], ["POST", "/turns"], ["POST", "/reset"]]) {
    await assert.rejects(f.request(method!, base + "conversations/" + subscriptionId + path), { status: 404 });
  }
  await f.chat.pump();
  const first = f.sent[0]!;
  const stageId = String(f.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(runId)!.id);
  assert.deepEqual(first, { version: 1, sequence: 1, eventId: first.eventId, type: "approval-requested", projectId: "default",
    conversationId: null, subscriptionId, turnId: null, runId, stageId, instanceId: null, artifactIds: [] });
  f.asOwner(() => f.store.decideApproval(stageId, true));
  const lease = f.store.leaseNext(f.worker.id)!;
  f.store.completeLease(f.worker.id, lease.leaseId, "Private output");
  await f.chat.pump();
  await f.chat.pump();
  const artifact = f.db.prepare("SELECT id FROM artifacts WHERE run_id = ? AND kind = 'result'").get(runId)!;
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1], { ...first, version: 1, sequence: 2, eventId: f.sent[1]!.eventId, type: "completed",
    stageId: null, artifactIds: [artifact.id] });
  assert.notEqual(f.sent[1]!.eventId, first.eventId);
  assert.equal((await f.preview(runId)).subscription?.finalQueued, true);
  const page = await f.deliveries(runId);
  assert.equal(page.subscriptionId, subscriptionId);
  assert.deepEqual(page.deliveries.map(d => d.status), ["delivered", "delivered"]);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'chat.subscription.created'").get()!.n, 1);
  assert.doesNotMatch(JSON.stringify([initial, receipt, page, f.sent]), /private|internal|secret|sourceCursor|credential|subject|https:/i);
});

test("subscription confirmation is scoped, expires and cannot point at a caller-supplied address", async t => {
  const f = fixture(t);
  const id = f.start(false);
  const version = (await f.preview(id)).targetVersion!;
  await assert.rejects(f.request("POST", route(id), { targetVersion: version, url: "https://example.org/other" }), { status: 400 });
  await assert.rejects(f.subscribe(f.start(), version), { status: 409 });
  await assert.rejects(f.chat.request(f.key(f.actor.subject), "POST", route(id), { targetVersion: version }), { status: 409 });
  await assert.rejects(f.chat.request(f.key(f.actor.subject, false), "POST", route(id), { targetVersion: version }), { status: 403 });
  const peer = f.auth.createPrincipal({ username: "other", kind: "user", roles: ["admin"], projectIds: ["default"] });
  const other = f.key(peer.subject);
  await assert.rejects(f.chat.request(other, "GET", route(id)), { status: 404 });
  await assert.rejects(f.chat.request(other, "POST", route(id), { targetVersion: version }), { status: 404 });
  f.config.callback!.url += "/changed";
  await assert.rejects(f.subscribe(id, version), { status: 409 });
  const refreshed = await f.preview(id);
  f.advance(900_000);
  await assert.rejects(f.subscribe(id, refreshed.targetVersion!), { status: 409 });
  assert.equal((await f.preview(id)).subscription, null);
  const { subscriptionId } = await f.subscribe(id);
  await assert.rejects(f.chat.request(other, "POST", route(id) + "/disable", { subscriptionId }), { status: 404 });
  await assert.rejects(f.chat.request(other, "GET", route(id) + "/deliveries"), { status: 404 });
  assert.equal((await f.preview(id)).subscription?.id, subscriptionId);
});

test("disable is idempotent after rotation, stops delivery and leaves the run alone", async t => {
  const f = fixture(t);
  const id = f.start();
  const before = (await f.preview(id)).targetVersion!;
  const { subscriptionId } = await f.subscribe(id, before);
  const disable = (value: string) => f.request("POST", route(id) + "/disable", { subscriptionId: value });
  await assert.rejects(disable(randomUUID()), { status: 404 });
  const current = f.key(f.actor.subject);
  f.auth.revokeCredential(f.admin.credential.id);
  f.config.enabled = false;
  delete f.config.callback;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await f.chat.request(current, "POST", route(id) + "/disable", { subscriptionId }),
      { runId: id, subscriptionId, closed: true });
  }
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'chat.subscription.disabled'").get()!.n, 1);
  assert.equal(f.db.prepare("SELECT status FROM chat_outbox").get()!.status, "dead-letter");
  f.config.enabled = true;
  f.config.callback = settings().callback!;
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.getRun(id)?.status, "waiting_approval");
  f.advance(31 * 86400_000);
  await f.chat.pump();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM chat_sessions").get()!.n, 0);
  assert.equal(f.store.getRun(id)?.status, "waiting_approval");
});

test("a failed cursor update or outbox write rolls back without losing the final state", async t => {
  const f = fixture(t);
  const id = f.start(false);
  await f.subscribe(id);
  f.store.cancelRun(id);
  const trigger = (fragment: string) => f.db.exec(`CREATE TRIGGER interrupt BEFORE ${fragment} BEGIN SELECT RAISE(IGNORE); END;`);
  for (const fragment of ["UPDATE OF watch_done ON chat_sessions", "INSERT ON chat_outbox", "UPDATE OF body ON chat_outbox"]) {
    trigger(fragment);
    await assert.rejects(f.chat.pump(), { status: 503 });
    assert.equal(f.store.getRun(id)?.status, "cancelled");
    assert.equal((await f.preview(id)).subscription?.finalQueued, false);
    assert.equal((await f.deliveries(id)).deliveries.length, 0);
    f.db.exec("DROP TRIGGER interrupt");
  }
  await f.chat.pump();
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.type), ["cancelled"]);
  const another = f.start();
  trigger("INSERT ON chat_outbox");
  await assert.rejects(f.subscribe(another), { status: 503 });
  assert.equal((await f.preview(another)).subscription, null);
  f.db.exec("DROP TRIGGER interrupt");
  const accepted = await f.subscribe(another);
  trigger("UPDATE OF status ON chat_outbox");
  await assert.rejects(f.request("POST", route(another) + "/disable", { subscriptionId: accepted.subscriptionId }), { status: 503 });
  assert.equal((await f.preview(another)).subscription?.closed, false);
  assert.equal((await f.deliveries(another)).deliveries[0]!.status, "pending");
});

test("a resolved approval cannot be retried or replayed and the same queue still delivers the result", async t => {
  const f = fixture(t);
  const id = f.start();
  const { subscriptionId } = await f.subscribe(id);
  f.outcomes.push({ status: "retry", delaySeconds: 4 });
  await f.chat.pump();
  const stage = String(f.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(id)!.id);
  f.asOwner(() => f.store.decideApproval(stage, true));
  f.advance(4100);
  await f.chat.pump();
  const [stale] = (await f.deliveries(id)).deliveries;
  assert.equal(stale!.status, "dead-letter");
  await assert.rejects(f.request("POST", route(id) + "/replay", {
    subscriptionId, eventId: stale!.eventId, deliveryVersion: stale!.deliveryVersion,
  }), { status: 409 });
  f.store.cancelRun(id);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.type), ["approval-requested", "cancelled"]);
  assert.equal((await f.preview(id)).subscription!.deliveryIssues, 1);
});

test("terminal replay preserves the receipt after an ambiguous send and requires explicit confirmation", async t => {
  const f = fixture(t);
  const id = f.start(false);
  f.store.cancelRun(id);
  const { subscriptionId } = await f.subscribe(id);
  f.outcomes.push({ status: "unknown" });
  await f.chat.pump();
  await f.chat.pump();
  assert.equal(f.sent.length, 1);
  const [delivery] = (await f.deliveries(id)).deliveries;
  const body = { subscriptionId, deliveryVersion: delivery!.deliveryVersion, eventId: delivery!.eventId };
  const replay = (extra = {}) => f.request("POST", route(id) + "/replay", { ...body, ...extra });
  await assert.rejects(replay(), { status: 409 });
  await assert.rejects(replay({ subscriptionId: randomUUID(), confirmNotDelivered: true }), { status: 409 });
  assert.deepEqual(await replay({ confirmNotDelivered: true }), { subscriptionId, eventId: delivery!.eventId,
    status: "pending", replays: 1, replayedVersion: delivery!.deliveryVersion });
  await assert.rejects(replay({ confirmNotDelivered: true }), { status: 409 });
  await f.chat.pump();
  assert.deepEqual(f.sent[1], f.sent[0]);
  assert.equal((await f.preview(id)).subscription!.deliveryIssues, 0);
});

for (const change of ["owner", "callback", "grant", "policy", "body", "disable"] as const) {
  test("recheck the subscription at the last handoff after a change in " + change, async t => {
    let seen = 0, handedOff = false;
    const f = fixture(t, async (_event, verify, dispatch) => {
      verify();
      seen++;
      if (change === "owner") f.db.prepare("DELETE FROM local_run_identities WHERE run_id = ?").run(id);
      if (change === "callback") f.config.callback!.url += "/rotated";
      if (change === "grant") f.auth.revokeCredential(f.admin.credential.id);
      if (change === "policy") f.db.prepare(`INSERT INTO request_data_runs(run_id, project_id, input_public, declared_json, target_json, created_at)
        VALUES (?, 'default', 0, '{}', '{}', ?)`).run(id, new Date().toISOString());
      if (change === "body") f.db.exec("UPDATE chat_outbox SET body = '{}'");
      if (change === "disable") await f.request("POST", route(id) + "/disable", { subscriptionId });
      dispatch!(() => { handedOff = true; });
      return { status: "delivered" };
    });
    const id = f.start();
    const { subscriptionId } = await f.subscribe(id);
    await f.chat.pump();
    assert.equal(seen, 1);
    assert.equal(handedOff, false);
    assert.equal(f.db.prepare("SELECT status FROM chat_outbox").get()!.status, "dead-letter");
    assert.equal(f.store.getRun(id)?.status, "waiting_approval");
  });
}

test("a pending retry of a resolved action cannot hold a newer action or terminal event", async t => {
  const f = fixture(t);
  const id = f.start();
  await f.subscribe(id);
  f.outcomes.push({ status: "retry", delaySeconds: 86_400 });
  await f.chat.pump();
  assert.equal((await f.deliveries(id)).deliveries[0]!.status, "retry");
  f.store.cancelRun(id);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(event => event.type), ["approval-requested", "cancelled"]);
  assert.deepEqual((await f.deliveries(id)).deliveries.map(row => row.status), ["delivered", "dead-letter"]);
});

test("a failed attempt cannot be scheduled at or after the end of a subscription", async t => {
  const f = fixture(t);
  const id = f.start();
  await f.subscribe(id);
  f.outcomes.push({ status: "retry", delaySeconds: 30 * 86_400 });
  await f.chat.pump();
  assert.equal((await f.deliveries(id)).deliveries[0]!.status, "dead-letter");
});

test("a late 429 cannot reactivate an old action after another coordinator observed the terminal state", async t => {
  let sent = 0;
  const f = fixture(t, async (item, _verify, dispatch) => {
    dispatch!(() => { sent++; });
    if (item.event.type !== "approval-requested") return { status: "delivered" };
    f.store.cancelRun(id);
    const peer = f.createStore();
    const auth = new LocalIdentityProvider(peer.db, origin);
    peer.setRunIdentityGuard(auth);
    const second = new ChatService(peer, auth, settings(), async () => assert.fail("must wait for the first outcome"), f.clock);
    try {
      await second.pump();
      const rows = (await f.deliveries(id)).deliveries;
      assert.deepEqual(rows.map(row => row.status), ["pending", "sending"]);
    } finally { second.stop(); peer.close(); }
    return { status: "retry", delaySeconds: 7200 };
  });
  const id = f.start();
  await f.subscribe(id);
  await f.chat.pump();
  assert.equal(sent, 2);
  const page = (await f.deliveries(id)).deliveries;
  assert.deepEqual(page.map(row => row.status), ["delivered", "dead-letter"]);
  assert.equal("obsolete" in page[1]! && page[1].obsolete, true);
});

test("a new credential sees no confirmation for a launch with a revoked grant", async t => {
  const f = fixture(t);
  const id = f.start();
  const next = f.key(f.actor.subject);
  f.auth.revokeCredential(f.admin.credential.id);
  const preview = await f.chat.request(next, "GET", route(id)) as { targetVersion: unknown };
  assert.equal(preview.targetVersion, null);
});

test("a live parallel approval waits its turn only until the earlier approval resolves", async t => {
  const f = fixture(t);
  const process = String(f.store.createProcess({ name: "Parallel", graph: parallelApprovals() }).id);
  f.store.publishProcess(process);
  const runId = String(f.asOwner(() => f.store.startProcess(process, { input: "Private" })!).runId);
  await f.subscribe(runId);
  f.outcomes.push({ status: "retry", delaySeconds: 86_400 });
  await f.chat.pump();
  await f.chat.pump();
  assert.deepEqual((await f.deliveries(runId)).deliveries.map(d => d.status), ["pending", "retry"]);
  assert.equal(f.sent.length, 1);
  const first = f.sent[0]!;
  assert.ok(first.conversationId === null && first.instanceId && first.stageId);
  const left = first.stageId;
  f.asOwner(() => f.store.decideApproval(left, true));
  await f.chat.pump();
  assert.equal(f.sent.length, 2);
  const second = f.sent[1]!;
  assert.ok(second.conversationId === null && second.stageId && second.instanceId === first.instanceId);
  assert.notEqual(second.stageId, left);
  assert.deepEqual((await f.deliveries(runId)).deliveries.map(d => d.status), ["delivered", "dead-letter"]);
});

async function listen(server: http.Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

test("HTTP subscription to a process uses the signed callback queue and an independently authorized replay", async t => {
  // Drive the outbox explicitly with an injected loopback receiver. The
  // coordinator's normal interval must not start an external connection.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture(t);
  const process = String(f.store.createProcess({ name: "Private name", graph: {
    nodes: [
      { id: "start", type: "start", name: "Private", position: { x: 0, y: 0 }, config: {} },
      { id: "wait", type: "signal", name: "Private wait", position: { x: 1, y: 0 },
        config: { signalName: "receive", signalCorrelationKey: "Private correlation", signalTimeoutSeconds: 3600 } },
      { id: "end", type: "end", name: "End", position: { x: 2, y: 0 }, config: {} },
    ], edges: [{ id: "a", source: "start", target: "wait", branch: "default" }, { id: "b", source: "wait", target: "end", branch: "default" }],
  } }).id);
  f.store.publishProcess(process);
  const launched = f.asOwner(() => f.store.startProcess(process, { input: "Private data" })!);
  const runId = String(launched.runId), instanceId = String(launched.id);
  const endpoint = route(runId);
  const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  const replies = [429, 503, 206, 204, 204];
  const receiver = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.writeHead(replies.shift() ?? 500, { "Retry-After": "7" });
      res.end();
    });
  });
  const server = createCoordinatorServer({ ...loadConfig(), localAuthOrigin: origin, authMode: "local", chat: f.config,
    deploymentProfile: "lite", oidcEnabled: false, temporalEnabled: false, serveWeb: false, allowedOrigins: [origin] }, f.store);
  try {
    const api = await listen(server), sink = await listen(receiver);
    const delivery = new ChatService(f.store, f.auth, f.config,
      createChatSender(f.config, async (url, body, headers, beforeSend, dispatch) => {
        assert.equal(url, f.config.callback!.url);
        return a2aHttpRequest(sink + "/hook", { method: "POST", body, headers, beforeSend, dispatch },
          { allowLoopback: true, maxResponseBytes: 4096, timeoutMs: 4000 });
      }), f.clock);
    const call = (path = "", body?: unknown, token = f.admin.token, project = "default") =>
      fetch(api + endpoint + path, { method: body === undefined ? "GET" : "POST", headers: {
        "x-agat-project-id": project, "content-type": "application/json", ...(token && { authorization: "Bearer " + token }),
      }, body: typeof body === "string" ? body : JSON.stringify(body) });
    assert.equal((await call("", undefined, "")).status, 401);
    assert.equal((await call("?url=elsewhere")).status, 400);
    assert.equal((await call("", undefined, f.admin.token, "other")).status, 404);
    const initial = await call();
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("cache-control"), "no-store");
    const preview = await initial.json();
    assert.equal(preview.instanceId, instanceId);
    const consent = { targetVersion: preview.targetVersion };
    assert.equal((await call("", '{"targetVersion":"a","targetVersion":"b"}')).status, 400);
    assert.equal((await call("", { ...consent, url: "https://example.org/other" })).status, 400);
    const issued = await call("", consent);
    assert.equal(issued.status, 200);
    const receipt = await issued.json();
    assert.deepEqual(await (await call("", consent)).json(), receipt);
    const { subscriptionId } = receipt;
    assert.equal((await call("/deliveries?before=x&before=y")).status, 400);
    const page = async (query = "") => (await call("/deliveries" + query)).json();
    assert.deepEqual((await page()).deliveries.map((row: {status: string}) => row.status), ["pending"]);
    // The HTTP coordinator uses real time. Advance the receiver's manual
    // clock to the enqueue time before controlling retry deadlines.
    f.advance(Math.max(0, Date.now() - f.clock()));
    for (let i = 1; i <= 2; i++) {
      await delivery.pump();
      assert.equal(received.length, i);
      assert.equal((await page()).deliveries[0].status, "retry");
      f.advance(6999);
      await delivery.pump();
      assert.equal(received.length, i);
      f.advance(1);
    }
    await delivery.pump();
    await delivery.pump();
    assert.equal(received.length, 3);
    const [unknown] = (await page("?filter=attention")).deliveries;
    assert.equal(unknown.status, "unknown");
    assert.equal(unknown.attempts, 3);
    const replay = { subscriptionId, eventId: unknown.eventId, deliveryVersion: unknown.deliveryVersion };
    assert.equal((await call("/replay", replay)).status, 409);
    const readOnly = f.auth.issueCredential(f.actor.subject, { roles: ["admin"], projectIds: ["default"], purpose: "api",
      application: "test", label: "read", scopes: ["read"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const confirmed = { ...replay, confirmNotDelivered: true };
    assert.equal((await call("/replay", confirmed, readOnly.token)).status, 403);
    const accepted = await call("/replay", confirmed);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { subscriptionId, eventId: unknown.eventId,
      replayedVersion: unknown.deliveryVersion, replays: 1, status: "pending" });
    assert.equal((await call("/replay", confirmed)).status, 409);
    await delivery.pump();
    assert.equal(received.length, 4);
    assert.equal(new Set(received.map(row => row.body)).size, 1);
    assert.equal(f.store.getRun(runId)?.status, "waiting_external");
    f.asOwner(() => f.store.deliverProcessSignal(process, "receive", { instanceId, payload: "Private decision" }));
    await delivery.pump();
    assert.equal(received.length, 5);
    const first = JSON.parse(received[0]!.body);
    assert.equal(first.type, "signal-waiting");
    assert.equal(first.instanceId, instanceId);
    assert.ok(first.stageId);
    const final = JSON.parse(received[4]!.body);
    assert.equal(final.type, "completed");
    assert.equal(final.instanceId, instanceId);
    assert.equal(final.stageId, null);
    assert.ok(first.sequence < final.sequence);
    assert.notEqual(first.eventId, final.eventId);
    for (const { headers, body } of received) {
      const event = JSON.parse(body);
      assert.equal(event.projectId, "default");
      assert.equal(event.version, 1);
      assert.equal(event.runId, runId);
      assert.equal(event.subscriptionId, subscriptionId);
      assert.equal(headers["idempotency-key"], event.eventId);
      const timestamp = headers["x-agat-timestamp"];
      assert.match(String(timestamp), /^\d+$/);
      const expected = createHmac("sha256", f.config.callback!.secret).update(timestamp + "." + body).digest("hex");
      assert.equal(headers["x-agat-signature"], "sha256=" + expected);
      assert.doesNotMatch(body, /private|receive|sourceCursor|targetVersion|credential|internal|secret|subject|https:/i);
    }
    const statuses = async () => (await page()).deliveries.map((row: {
      eventId: string; status: string; attempts: number; replays: number;
    }) => [row.eventId, row.status, row.attempts, row.replays]);
    const delivered = [[final.eventId, "delivered", 1, 0], [first.eventId, "delivered", 1, 1]];
    assert.deepEqual(await statuses(), delivered);
    f.advance(60_001);
    await delivery.pump();
    assert.deepEqual(await statuses(), delivered);
    assert.equal(received.length, 5);
    assert.deepEqual((await page("?filter=attention")).deliveries, []);
    assert.equal((await page("?before=" + final.eventId)).deliveries[0].eventId, first.eventId);
    assert.equal((await call("/disable", { subscriptionId })).status, 200);
    assert.equal((await call("", consent)).status, 409);
    assert.equal((await (await call()).json()).subscription.closed, true);
    assert.equal(f.store.getRun(runId)?.status, "completed");
    delivery.stop();
  } finally {
    for (const active of [server, receiver]) {
      await new Promise<void>(resolve => { active.close(() => resolve()); active.closeAllConnections(); });
    }
  }
});

test("migrate an older SQLite chat database twice without relabeling an existing callback", async t => {
  const f = fixture(t);
  const agent = f.store.listAgents("default")[0]!;
  const conversation = await f.request("POST", base + "conversations", { agentId: agent.id, callback: true }) as { id: string };
  const url = base + "conversations/" + conversation.id;
  const turn = await f.request("POST", url + "/turns", { eventId: randomUUID(), text: "Private request" }) as { runId: string };
  f.store.cancelRun(turn.runId);
  await f.request("GET", url);
  const before = f.db.prepare("SELECT * FROM chat_outbox WHERE session = ?").get(conversation.id)!;
  assert.equal(before.status, "pending");
  f.chat.stop();
  f.db.exec(`
    DROP INDEX idx_chat_watch_events;
    DROP INDEX idx_chat_watch_active;
    DROP INDEX idx_chat_watch_run;
    ALTER TABLE chat_sessions DROP COLUMN watch_run;
    ALTER TABLE chat_sessions DROP COLUMN watch_instance;
    ALTER TABLE chat_sessions DROP COLUMN watch_after;
    ALTER TABLE chat_sessions DROP COLUMN watch_done;
  `);
  const posted: ChatEvent[] = [];
  const reopen = () => new ChatService(f.store, f.auth, f.config, async (item, verify, dispatch) => {
    verify();
    dispatch!(() => posted.push(item.event));
    return { status: "delivered" };
  }, f.clock);
  reopen().stop();
  const upgraded = reopen();
  assert.ok(f.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_chat_watch_events'").get());
  assert.deepEqual(f.db.prepare("SELECT * FROM chat_outbox WHERE session = ?").get(conversation.id), before);
  assert.equal(f.db.prepare("SELECT watch_run FROM chat_sessions WHERE id = ?").get(conversation.id)!.watch_run, null);
  await upgraded.pump();
  assert.deepEqual(posted, [JSON.parse(String(before.body))]);
  assert.equal(posted[0]!.conversationId, conversation.id);
  assert.equal(posted[0]!.subscriptionId, undefined);
  upgraded.stop();
});

async function withApproval(t: TestContext, sender?: ChatSender) {
  const f = fixture(t, sender);
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "notices", exporterEndpoint: "" });
  const tools = normalizeCatalogTools("fixture", [{ name: "delete_item", inputSchema: { type: "object" },
    annotations: { destructiveHint: true } }]);
  const gateway = new McpGateway(f.store, telemetry, { enabled: true, requestTimeoutSeconds: 10,
    maxResponseBytes: 1_000_000, approvalTtlSeconds: 300 }, {
    async listTools() { return { tools, ttlMs: 60_000, cacheScope: "private" }; },
    async callTool() { return assert.fail("The fixture must not execute a tool"); },
  });
  const server = await gateway.createServer({ name: "Synthetic", namespace: "fixture", endpoint: "https://fixture.invalid/mcp",
    defaultPolicy: "approval", trustAnnotations: true }, "default");
  f.store.saveMcpCatalog(String(server.id), tools, 600_000, "private");
  const runId = f.start(false);
  const lease = f.store.leaseNext(f.worker.id, "test", true)!;
  const ask = async (clientCallId: string) => {
    const call = await gateway.callLeaseTool({ nodeId: f.worker.id, leaseId: lease.leaseId, clientCallId,
      publicName: "fixture__delete_item", arguments: { note: "Private input" } });
    assert.equal(call.status, "waiting_approval");
    return call.callId;
  };
  const vote = (id: string) => gateway.decideCall(id, "approve", "default", f.actor.subject);
  return { f, runId, ask, vote, lease };
}

test("two MCP requests on one lease stay distinct and a first vote retires only the owner's action", async t => {
  const { f, runId, ask, vote } = await withApproval(t);
  await f.subscribe(runId);
  const first = await ask("one"), second = await ask("two");
  f.outcomes.push({ status: "retry", delaySeconds: 7200 });
  await f.chat.pump();
  await f.chat.pump();
  const queued = await f.deliveries(runId);
  assert.deepEqual(queued.deliveries.map(d => d.status), ["pending", "retry"]);
  assert.equal(f.sent.length, 1);
  assert.equal((await vote(first)).approvalCount, 1);
  await f.chat.pump();
  assert.equal(f.sent.length, 2);
  const action = f.sent[0]!;
  assert.equal(action.type, "mcp-approval-requested");
  assert.ok(action.conversationId === null && action.stageId);
  assert.deepEqual(f.sent[1], { ...action, eventId: queued.deliveries[0]!.eventId, sequence: action.sequence + 1 });
  assert.equal(f.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(first)!.status, "waiting_approval");
  const messages = JSON.stringify(f.sent);
  assert.ok(!messages.includes(first) && !messages.includes(second));
  assert.doesNotMatch(messages, /delete_item|fixture|private|arguments|callId|callBinding|sourceCursor|lease|credential|subject|https:/i);
  await f.chat.pump();
  assert.equal(f.sent.length, 2);
  assert.deepEqual((await f.deliveries(runId)).deliveries.map(d => d.status), ["delivered", "dead-letter"]);
});

test("an owner with run but no approve scope receives only the outcome, including on a stage approval", async t => {
  const { f, runId, ask } = await withApproval(t);
  const limited = f.key(f.actor.subject);
  const stageRun = f.start();
  for (const id of [runId, stageRun]) {
    const preview = await f.chat.request(limited, "GET", route(id)) as { targetVersion: string };
    await f.chat.request(limited, "POST", route(id), { targetVersion: preview.targetVersion });
  }
  await ask("review");
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM chat_outbox").get()!.n, 0);
  for (const id of [runId, stageRun]) f.store.cancelRun(id);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(event => event.type), ["cancelled", "cancelled"]);
  assert.deepEqual(new Set(f.sent.map(event => event.runId)), new Set([runId, stageRun]));
});

test("both the replaying key and the bound grant need approval rights", async t => {
  const { f, runId, ask } = await withApproval(t);
  await ask("approval");
  const { subscriptionId } = await f.subscribe(runId);
  f.outcomes.push({ status: "dead-letter" });
  await f.chat.pump();
  const limited = f.key(f.actor.subject);
  const page = await f.chat.request(limited, "GET", route(runId) + "/deliveries") as {
    deliveries: { eventId: string; deliveryVersion: string; approvalRestricted?: boolean }[];
  };
  const { eventId, deliveryVersion, approvalRestricted } = page.deliveries[0]!;
  assert.equal(approvalRestricted, true);
  const replay = { eventId, deliveryVersion, subscriptionId };
  await assert.rejects(f.chat.request(limited, "POST", route(runId) + "/replay", replay), { status: 403 });
  assert.equal(f.db.prepare("SELECT replays FROM chat_outbox").get()?.replays, 0);
  await f.request("POST", route(runId) + "/replay", replay);
  // A concurrent scope change leaves read/run active while removing approve.
  f.db.prepare("UPDATE local_identity_credentials SET scopes_json = ? WHERE id = ?")
    .run('["read","run"]', f.admin.credential.id);
  assert.ok(f.auth.assertCurrent(f.actor, "default", "run"));
  await f.chat.pump();
  assert.equal(f.sent.length, 1);
  assert.equal(f.db.prepare("SELECT status FROM chat_outbox").get()!.status, "dead-letter");
});

for (const change of ["lease", "deadline", "invalid", "unrelated", "scope", "vote"] as const) {
  test("the final MCP handoff rechecks the live action after a change to " + change, async t => {
    let checked = 0, sent = 0;
    const { f, runId, ask, vote } = await withApproval(t, async (_event, verify, dispatch) => {
      verify();
      const now = new Date(f.clock()).toISOString();
      if (change === "lease") f.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE run_id = ?").run(now, runId);
      if (change === "deadline") f.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?").run(now, callId);
      if (change === "invalid") f.db.prepare("UPDATE events SET data_json = ? WHERE type = 'mcp.approval.requested'")
        .run('{"callId":"' + callId + '","callId":"' + callId + '"}');
      if (change === "unrelated") f.db.prepare("UPDATE mcp_tool_calls SET lease_id = ? WHERE id = ?").run(randomUUID(), callId);
      if (change === "scope") f.db.prepare("UPDATE local_identity_credentials SET scopes_json = ? WHERE id = ?")
        .run('["read","run"]', f.admin.credential.id);
      if (change === "vote") assert.equal((await vote(callId)).approvalCount, 1);
      checked++;
      dispatch!(() => { sent++; });
      return { status: "delivered" };
    });
    const callId = await ask("waiting");
    const { subscriptionId } = await f.subscribe(runId);
    await f.chat.pump();
    assert.equal(checked, 1);
    assert.equal(sent, 0);
    const [event] = (await f.deliveries(runId)).deliveries;
    assert.equal(event!.status, "dead-letter");
    await assert.rejects(f.request("POST", route(runId) + "/replay", {
      subscriptionId, eventId: event!.eventId, deliveryVersion: event!.deliveryVersion,
    }), { status: change === "scope" ? 403 : 409 });
  });
}

test("a delayed approval loses priority when the subscription loses only approve", async t => {
  const f = fixture(t);
  const graph = parallelApprovals();
  const right = graph.nodes.find(node => node.id === "right")!;
  right.type = "signal";
  right.config = { signalName: "receive", signalCorrelationKey: "Private", signalTimeoutSeconds: 3600 };
  const process = String(f.store.createProcess({ name: "Parallel", graph }).id);
  f.store.publishProcess(process);
  const runId = String(f.asOwner(() => f.store.startProcess(process, { input: "Private" })!).runId);
  await f.subscribe(runId);
  f.outcomes.push({ status: "retry", delaySeconds: 7200 });
  await f.chat.pump();
  assert.deepEqual(f.sent.map(event => event.type), ["approval-requested"]);
  assert.deepEqual((await f.deliveries(runId)).deliveries.map(d => d.status), ["pending", "retry"]);
  f.db.prepare("UPDATE local_identity_credentials SET scopes_json = ? WHERE id = ?")
    .run('["read","run"]', f.admin.credential.id);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(event => event.type), ["approval-requested", "signal-waiting"]);
  const { deliveries } = await f.deliveries(runId);
  assert.deepEqual(deliveries.map(d => d.status), ["delivered", "dead-letter"]);
  assert.equal("approvalRestricted" in deliveries[1]!, true);
  assert.equal("obsolete" in deliveries[1]!, false);
});

test("a changed MCP reference on the same lease cannot retarget a send or replay", async t => {
  let checked = 0, sent = 0, changed = 0;
  const { f, runId, ask, vote } = await withApproval(t, async (_item, verify, dispatch) => {
    verify();
    if (++checked === 2) {
      await vote(second);
      const change = f.db.prepare(`UPDATE events SET data_json = ? WHERE type = 'mcp.approval.requested'
        AND json_extract(data_json, '$.callId') = ?`).run(JSON.stringify({ callId: first }), second);
      changed = Number(change.changes);
    }
    dispatch!(() => { sent++; });
    return { status: "delivered" };
  });
  const first = await ask("one"), second = await ask("two");
  const { subscriptionId } = await f.subscribe(runId);
  await f.chat.pump();
  await f.chat.pump();
  assert.equal(checked, 2);
  assert.equal(changed, 1);
  assert.equal(sent, 1);
  const { deliveries } = await f.deliveries(runId);
  assert.deepEqual(deliveries.map(row => row.status), ["dead-letter", "delivered"]);
  assert.equal("obsolete" in deliveries[0]!, true);
  assert.doesNotMatch(JSON.stringify(deliveries), /callBinding|callId|sourceCursor/);
  const { eventId, deliveryVersion } = deliveries[0]!;
  await assert.rejects(f.request("POST", route(runId) + "/replay", { eventId, deliveryVersion, subscriptionId }), { status: 409 });
});

test("losing approve while awaiting a retry response cannot schedule another approval attempt", async t => {
  let sent = 0;
  const { f, runId, ask } = await withApproval(t, async (_event, check, dispatch) => {
    check();
    dispatch!(() => { sent++; });
    f.db.prepare("UPDATE local_identity_credentials SET scopes_json = ? WHERE id = ?")
      .run('["read","run"]', f.admin.credential.id);
    return { status: "retry", delaySeconds: 7200 };
  });
  await ask("one");
  await f.subscribe(runId);
  await f.chat.pump();
  assert.equal(sent, 1);
  const { deliveries } = await f.deliveries(runId);
  assert.deepEqual(deliveries.map(row => row.status), ["dead-letter"]);
  assert.equal("approvalRestricted" in deliveries[0]!, true);
  assert.equal("obsolete" in deliveries[0]!, false);
});

test("missing or malformed call bindings mark damaged history independently of delivery status", async t => {
  const { f, runId, ask } = await withApproval(t);
  await ask("one");
  await f.subscribe(runId);
  await f.chat.pump();
  assert.equal((await f.deliveries(runId)).deliveries[0]!.status, "delivered");
  const original = String(f.db.prepare("SELECT body FROM chat_outbox").get()!.body);
  for (const status of ["delivered", "dead-letter", "unknown"]) {
    for (const callBinding of [undefined, "X".repeat(64), "a".repeat(63), 12, null]) {
      const body = JSON.stringify({ ...JSON.parse(original), callBinding });
      f.db.prepare("UPDATE chat_outbox SET body = ?, status = ?").run(body, status);
      const row = (await f.deliveries(runId)).deliveries[0]!;
      assert.equal(row.type, "invalid");
      assert.equal("invalidContent" in row, true);
      assert.equal("obsolete" in row, false);
    }
  }
});

test("a skipped action leaves no idle recovery work, and restored rights do not revive old requests", async t => {
  const { f, runId, ask } = await withApproval(t);
  const { subscriptionId } = await f.subscribe(runId);
  const credential = f.admin.credential.id;
  const setScopes = (scopes: string) => f.db.prepare("UPDATE local_identity_credentials SET scopes_json = ? WHERE id = ?")
    .run(scopes, credential);
  const original = f.db.prepare("SELECT scopes_json FROM local_identity_credentials WHERE id = ?").get(credential)!.scopes_json;
  setScopes('["read","run"]');
  await ask("before");
  const lastAction = () => Number(f.db.prepare(`SELECT MAX(id) AS id FROM events WHERE run_id = ?
    AND type = 'mcp.approval.requested'`).get(runId)!.id);
  const cursor = () => Number(f.db.prepare("SELECT watch_after FROM chat_sessions WHERE id = ?").get(subscriptionId)!.watch_after);
  const recovery = new SubscriptionRecovery();
  let processed = 0;
  const probe = () => assert.ok(recovery.recover(f.store, f.clock, () => { processed++; }));
  probe();
  assert.equal(processed, 1);
  assert.equal(cursor(), 0);
  f.db.exec("CREATE TRIGGER skip_fail BEFORE UPDATE OF watch_after ON chat_sessions BEGIN SELECT RAISE(IGNORE); END");
  await assert.rejects(f.chat.pump(), { status: 503 });
  assert.equal(cursor(), 0);
  f.db.exec("DROP TRIGGER skip_fail");
  await f.chat.pump();
  assert.equal(cursor(), lastAction());
  assert.equal(f.sent.length, 0);
  assert.equal((await f.deliveries(runId)).deliveries.length, 0);
  for (let i = 0; i < 60; i++) probe();
  assert.equal(processed, 1);
  setScopes(String(original));
  const restarted = new ChatService(f.store, f.auth, f.config, async item => {
    f.sent.push(item.event);
    return { status: "delivered" };
  }, f.clock);
  try { await restarted.pump(); } finally { restarted.stop(); }
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  await ask("after");
  await f.chat.pump();
  assert.equal(cursor(), lastAction());
  assert.deepEqual(f.sent.map(e => e.type), ["mcp-approval-requested"]);
  f.store.cancelRun(runId);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.type), ["mcp-approval-requested", "cancelled"]);
});

test("a temporarily ineligible run keeps its cursor until a live request can be evaluated", async t => {
  const { f, runId, ask } = await withApproval(t);
  await f.subscribe(runId);
  await ask("wait");
  f.db.prepare("UPDATE runs SET status = 'compensating' WHERE id = ?").run(runId);
  const probe = new SubscriptionRecovery();
  let visited = 0;
  for (let i = 0; i < 60; i++) assert.ok(probe.recover(f.store, f.clock, () => { visited++; }));
  assert.equal(visited, 0);
  await f.chat.pump();
  assert.equal(f.db.prepare("SELECT watch_after FROM chat_sessions").get()!.watch_after, 0);
  f.db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(runId);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.type), ["mcp-approval-requested"]);
});

test("a vote before recovery consumes a stale action without losing the next one", async t => {
  const { f, runId, ask, vote } = await withApproval(t);
  await f.subscribe(runId);
  await vote(await ask("one"));
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  assert.ok(Number(f.db.prepare("SELECT watch_after FROM chat_sessions").get()!.watch_after) > 0);
  await ask("two");
  await ask("three");
  await f.chat.pump();
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.type), ["mcp-approval-requested", "mcp-approval-requested"]);
  assert.notEqual(f.sent[0]!.eventId, f.sent[1]!.eventId);
});

test("a compensating instance pauses action scans and preserves parallel actions until it resumes", async t => {
  const f = fixture(t);
  const process = String(f.store.createProcess({ name: "Parallel", graph: parallelApprovals() }).id);
  f.store.publishProcess(process);
  const runId = String(f.asOwner(() => f.store.startProcess(process, { input: "Private" })!).runId);
  const update = f.db.prepare("UPDATE process_instances SET status = ? WHERE run_id = ?");
  assert.equal(Number(update.run("compensating", runId).changes), 1);
  await f.subscribe(runId);
  const probe = new SubscriptionRecovery();
  let visited = 0;
  for (let i = 0; i < 60; i++) assert.ok(probe.recover(f.store, f.clock, () => { visited++; }));
  assert.equal(visited, 0);
  assert.equal(f.db.prepare("SELECT watch_after FROM chat_sessions").get()!.watch_after, 0);
  update.run("waiting_approval", runId);
  await f.chat.pump();
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.type), ["approval-requested", "approval-requested"]);
  f.store.cancelRun(runId);
  update.run("compensating", runId);
  assert.ok(probe.recover(f.store, f.clock, () => { visited++; }));
  assert.equal(visited, 0);
  update.run("cancelled", runId);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.type), ["approval-requested", "approval-requested", "cancelled"]);
});

test("entering a protected stage stops recovery through the final state without delaying other runs", async t => {
  const f = fixture(t);
  const agent = String(f.store.createAgent({ name: "Local", role: "Analyst", model: "test", systemPrompt: "Test" }).id);
  const nodes = ([
    { id: "start", type: "start", config: {} },
    { id: "agent", type: "agent", config: { agentId: agent } },
    { id: "clean", type: "data_sanitization", config: { sanitization: {
      source: "last_output", format: "text", personal: true, commercial: false,
      personalDictionary: "", commercialDictionary: "",
    } } },
    { id: "decision", type: "approval", config: { approvalMessage: "Private" } },
    { id: "end", type: "end", config: {} },
  ] as const).map((data, x) => ({ ...data, position: { x, y: 0 }, name: data.id }));
  const process = String(f.store.createProcess({ name: "Protected", graph: { nodes,
    edges: nodes.slice(1).map((n, i) => ({ id: "e" + i, source: nodes[i]!.id, target: n.id, branch: "default" })),
  } }).id);
  f.store.publishProcess(process);
  const runId = String(f.asOwner(() => f.store.startProcess(process, { input: "Private" })!).runId);
  await f.subscribe(runId);
  const worker = f.store.leaseNext(f.worker.id)!;
  f.store.completeLease(f.worker.id, worker.leaseId, "private@example.invalid");
  assert.equal(f.store.getRun(runId)?.status, "waiting_approval");
  const probe = new SubscriptionRecovery();
  let visits = 0;
  for (const finish of [false, true]) {
    if (finish) f.store.cancelRun(runId);
    assert.ok(probe.recover(f.store, f.clock, () => { visits++; }));
    assert.equal(visits, 0);
  }
  const other = f.start();
  await f.subscribe(other);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(e => e.runId), [other]);
  assert.equal(f.db.prepare("SELECT watch_after FROM chat_sessions WHERE watch_run = ?").get(runId)!.watch_after, 0);
});

test("skipping a later action leaves a live delayed attempt bound to the original event", async t => {
  const { f, runId, ask, vote } = await withApproval(t);
  await f.subscribe(runId);
  await ask("first");
  f.outcomes.push({ status: "retry", delaySeconds: 5 });
  await f.chat.pump();
  const position = () => Number(f.db.prepare("SELECT watch_after FROM chat_sessions").get()!.watch_after);
  const initial = position();
  await vote(await ask("second"));
  await f.chat.pump();
  assert.ok(position() > initial);
  assert.equal(f.sent.length, 1);
  f.advance(5100);
  await f.chat.pump();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1], f.sent[0]);
  assert.deepEqual((await f.deliveries(runId)).deliveries.map(d => d.status), ["delivered"]);
});
