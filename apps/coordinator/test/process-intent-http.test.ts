import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { createDatabaseProcessRuntime } from "../src/process-runtime.js";
import { createCoordinatorServer } from "../src/server.js";
import { localIntent, recovery, setupIntent } from "./helpers/intent.js";
import { close, listen, programmaticFixture } from "./helpers/programmatic-access.js";

const secretGoal = "Use only the signed annual statement";
const pathFor = (id: string) => "/process-instances/" + id + "/intent";
const envelope = (stageId: string) => ({version: 1, stageId, expectedRevision: 0, commandId: randomUUID(), kind: "pause"});
const origin = "https://agat.example";

async function fixture(t: TestContext, local = false) {
  const f = localIntent(t);
  const lease = f.claim();
  const command = envelope(lease.stage.id);
  const runtime = createDatabaseProcessRuntime();
  const wakes: Array<Parameters<typeof runtime.notifyProcess>> = [];
  runtime.notifyProcess = async (...args) => { wakes.push(args); };
  const config = {...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    localAuthOrigin: origin, adminToken: "fixture-" + randomUUID(), oidcEnabled: false,
    mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false};
  const identities = local ? new LocalIdentityProvider(f.store.db, origin, () => {}) : null;
  identities?.bootstrap("owner");
  const server = createCoordinatorServer({...config, deploymentProfile: local ? "lite" : "single-user",
    authMode: local ? "local" : "legacy"}, f.store, undefined, runtime);
  const url = await listen(server) + "/api/v1" + pathFor(f.instanceId);
  t.after(() => close(server));
  const headers = {"x-agat-admin-token": config.adminToken, "content-type": "application/json"};
  const get = (id = "") => fetch(url + (id ? "/commands/" + id : ""), {headers});
  const post = (body: unknown) => fetch(url + "/commands", {headers, method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body)});
  return {...f, command, wakes, post, get, url, headers, identities, server, runtime};
}

test("intent HTTP scopes state, dispatch and receipts to the selected project and executor roles", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const {claim, instanceId} = setupIntent(f.store);
  const path = pathFor(instanceId);
  const pause = envelope(claim().stage.id);
  const token = (role: Parameters<typeof f.token>[0]) => f.token(role, {agat_projects: ["default", "beta"]});
  const operator = token("operator");
  const receipt = path + "/commands/" + pause.commandId;
  const post = (access: string, project = "default") => f.api(access, path + "/commands", "POST", pause, project);
  for (const role of ["viewer", "auditor"] as const) {
    const user = token(role);
    assert.equal((await f.api(user, path, "GET", undefined, "default")).status, 403);
    assert.equal((await post(user)).status, 403);
    assert.equal((await f.api(user, receipt, "GET", undefined, "default")).status, 403);
  }
  assert.equal((await f.api(null, path, "GET", undefined, "default")).status, 401);
  assert.equal((await post(operator, "alpha")).status, 403);
  assert.equal((await post(operator, "beta")).status, 404);
  assert.equal((await f.api(operator, receipt, "GET", undefined, "default")).status, 404);
  const result = await post(operator);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).receipt.actorSubject, "subject-operator");
  assert.equal((await post(token("designer"))).status, 409);
  for (const where of [path, receipt]) {
    assert.equal((await f.api(operator, where, "GET", undefined, "beta")).status, 404);
    for (const role of ["admin", "designer", "operator"] as const) {
      const read = await f.api(token(role), where, "GET", undefined, "default");
      assert.equal(read.status, 200);
      assert.equal(read.headers.get("cache-control"), "no-store");
    }
  }
});

test("receipt lookup tracks acceptance through delivery and retries wake only the same update", async t => {
  const f = await fixture(t);
  const pause = await f.post(f.command);
  assert.equal(pause.status, 200);
  const first = await pause.json();
  assert.equal(first.receipt.status, "applied");
  assert.equal(first.duplicate, false);
  assert.deepEqual(await (await f.post(f.command)).json(), {...first, duplicate: true});
  assert.equal(f.wakes.length, 2);
  assert.deepEqual(f.wakes[0], f.wakes[1]);
  assert.equal(f.wakes[0]?.[0], f.instanceId);
  assert.equal(f.wakes[0]?.[1], "process.intent.changed");
  assert.match(f.wakes[0]?.[2] ?? "", /^intent-v1-[0-9a-f]{64}$/);
  assert.deepEqual(await (await f.get(f.command.commandId)).json(), first.receipt);
  const stale = await f.post({...f.command, commandId: randomUUID()});
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).receipt.status, "stale");
  const rejected = await f.post({...f.command, expectedRevision: 1, commandId: randomUUID()});
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).receipt.status, "rejected");
  const steer = {...f.command, kind: "steer", expectedRevision: 1, goal: secretGoal};
  const conflict = await f.post(steer);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "INTENT_CONFLICT");
  assert.equal(f.wakes.length, 2);
  const steered = await f.post({...steer, commandId: randomUUID()});
  assert.equal(steered.status, 200);
  assert.ok(!(await steered.text()).includes(secretGoal));
  assert.equal((await (await f.get()).json()).guidance.goal, secretGoal);
  const resume = {...f.command, expectedRevision: 2, commandId: randomUUID(), kind: "resume"};
  const pending = await f.post(resume);
  assert.equal(pending.status, 202);
  assert.equal((await pending.json()).receipt.status, "accepted");
  assert.equal((await f.post(resume)).status, 202);
  assert.equal((await (await f.get(resume.commandId)).json()).status, "accepted");
  assert.equal(f.claim({...recovery, processIntent: 1}).intent?.revision, 3);
  const applied = await f.post(resume);
  assert.equal(applied.status, 200);
  const retried = await applied.json();
  assert.equal(retried.duplicate, true);
  assert.equal(retried.receipt.status, "applied");
  assert.deepEqual(await (await f.get(resume.commandId)).json(), retried.receipt);
  assert.equal(f.wakes.length, 6);
  assert.equal(new Set(f.wakes.map(wake => wake[2])).size, 3);
  for (const wake of f.wakes.slice(3)) assert.deepEqual(wake, f.wakes[3]);
  assert.ok(!JSON.stringify(f.wakes).includes(secretGoal));
});

test("legacy intent API refuses unauthenticated, malformed, ambiguous and excessive commands before mutation", async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.url)).status, 401);
  assert.equal((await fetch(f.url + "/commands", {method: "POST", body: JSON.stringify(f.command)})).status, 401);
  const clean = JSON.stringify(f.command);
  for (const invalid of [
    {...f.command, actorSubject: "owner"}, {...f.command, projectId: "other"}, {...f.command, kind: "approve"},
    clean.replace('"pause"', '"pause","kind":"cancel"'), clean.replace('"pause"', '"pause","k\\u0069nd":"cancel"'),
    clean.replace('"pause"', '"steer","goal":"\\ud800"'), "[]", "null", "{"
  ]) assert.equal((await f.post(invalid)).status, 400);
  const steer = clean.replace('"pause"', '"steer"');
  const invalidBytes = Buffer.concat([Buffer.from(steer.slice(0, -1) + ',"goal":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  assert.equal((await fetch(f.url + "/commands", {method: "POST", headers: f.headers, body: invalidBytes})).status, 400);
  assert.equal((await f.post(" ".repeat(32768) + clean)).status, 413);
  assert.equal((await fetch(f.url + "/commands", {headers: f.headers})).status, 405);
  assert.equal((await fetch(f.url, {method: "POST", headers: f.headers, body: clean})).status, 405);
  assert.equal((await f.get(f.command.commandId)).status, 404);
  assert.equal(f.wakes.length, 0);
  assert.equal(f.view().revision, 0);
  assert.equal((await f.post(f.command)).status, 200);
});

test("local read/run scopes are distinct and an interrupted request rechecks its credential before pausing", async t => {
  const f = await fixture(t, true);
  const identities = f.identities!;
  const user = identities.createPrincipal({username: "alex", kind: "user", roles: ["operator"], projectIds: ["default"]});
  const issue = (scope: "read" | "run") => identities.issueCredential(user.subject, {label: "test-" + scope, purpose: "personal",
    application: "fixture-client", roles: ["operator"], projectIds: ["default"], scopes: [scope],
    expiresAt: new Date(Date.now() + 3600000).toISOString()});
  const read = issue("read"), run = issue("run");
  const headers = (token: string) => ({"content-type": "application/json", authorization: "Bearer " + token});
  assert.equal((await fetch(f.url, {headers: headers(read.token)})).status, 200);
  assert.equal((await fetch(f.url, {headers: headers(run.token)})).status, 403);
  const url = f.url + "/commands";
  const body = JSON.stringify(f.command);
  assert.equal((await fetch(url, {method: "POST", headers: headers(read.token), body})).status, 403);
  const partial = new Promise<void>(resolve => f.server.once("request", req => req.once("readable", resolve)));
  const stream = http.request(url, {method: "POST", headers: headers(run.token)});
  const reply = once(stream, "response");
  stream.write(body.slice(0, -1));
  await Promise.race([partial, reply.then(() => assert.fail("premature response"))]);
  identities.revokeCredential(run.credential.id);
  stream.end("}");
  const [response] = await reply;
  response.resume();
  assert.equal(response.statusCode, 401);
  assert.equal(f.view().revision, 0);
  assert.equal(f.wakes.length, 0);
  const sent = await fetch(url, {method: "POST", headers: headers(issue("run").token), body});
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).receipt.actorSubject, user.subject);
});

test("an OIDC token that expires during a command upload grants no pause", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const {claim, instanceId, view} = setupIntent(f.store);
  const access = f.token("operator", {agat_projects: ["default"]});
  const pause = envelope(claim().stage.id);
  const path = pathFor(instanceId) + "/commands";
  const future = Date.now() + 601_000;
  let consumed = false;
  f.server.once("request", req => req.once("end", () => {
    consumed = true;
    t.mock.method(Date, "now", () => future);
  }));
  assert.equal((await f.api(access, path, "POST", pause, "default")).status, 401);
  assert.equal(consumed, true);
  t.mock.restoreAll();
  assert.equal(view().revision, 0);
  assert.equal((await f.api(access, path, "POST", pause, "default")).status, 200);
});

test("a failed owner lookup or async wake after commit preserves the receipt and permits redelivery", async t => {
  const f = await fixture(t);
  const log = t.mock.method(console, "warn", () => {});
  const lookup = t.mock.method(f.store, "processRuntimeOwnerInstance", () => { throw new Error(secretGoal); });
  const pause = await f.post(f.command);
  assert.equal(pause.status, 200);
  assert.equal(f.wakes.length, 0);
  const saved = (await pause.json()).receipt;
  assert.deepEqual(await (await f.get(f.command.commandId)).json(), saved);
  lookup.mock.restore();
  assert.deepEqual(await (await f.post(f.command)).json(), {duplicate: true, receipt: saved});
  assert.equal(f.wakes.length, 1);
  const wake = t.mock.method(f.runtime, "notifyProcess", async () => { throw new Error(secretGoal); });
  const resume = {...f.command, commandId: randomUUID(), kind: "resume", expectedRevision: 1};
  const pending = await f.post(resume);
  assert.equal(pending.status, 202);
  const accepted = (await pending.json()).receipt;
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(await (await f.get(resume.commandId)).json(), accepted);
  wake.mock.restore();
  assert.deepEqual(await (await f.post(resume)).json(), {duplicate: true, receipt: accepted});
  assert.equal(f.wakes.length, 2);
  assert.equal(f.view().revision, 2);
  assert.equal(log.mock.callCount(), 2);
  assert.ok(!JSON.stringify(log.mock.calls.map(c => c.arguments)).includes(secretGoal));
});

test("a linked execution is an optional project-scoped read and leaves the overview list intact", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const {instanceId, runId} = setupIntent(f.store);
  const viewer = f.token("viewer", {agat_projects: ["default", "beta"]});
  const get = (query: string, project = "default") => f.api(viewer, "/overview" + query, "GET", undefined, project);
  const ordinary = await (await get("")).json();
  assert.equal("linkedInstance" in ordinary, false);
  const query = "?instanceId=" + instanceId;
  assert.equal((await f.api(null, "/overview" + query, "GET", undefined, "default")).status, 401);
  assert.equal((await get(query, "alpha")).status, 403);
  const other = await get(query, "beta");
  assert.equal(other.status, 200);
  assert.equal((await other.json()).linkedInstance, null);
  for (const bad of ["?instanceId=", "?instanceId=%2F", query + "&instanceId=" + instanceId, "?instanceId=" + "a".repeat(81)]) {
    assert.equal((await get(bad)).status, 400);
  }
  const response = await get(query);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const snapshot = await response.json();
  assert.equal(snapshot.linkedInstance.id, instanceId);
  assert.equal(snapshot.linkedInstance.runId, runId);
  assert.deepEqual(snapshot.processInstances, ordinary.processInstances);
});
