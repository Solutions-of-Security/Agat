import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import type { ChatConfig } from "../src/chat-transport.js";
import { AgatStore } from "../src/database.js";
import { createCoordinatorServer } from "../src/server.js";
import { createDatabaseProcessRuntime } from "../src/process-runtime.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { scopesForRoles, type LocalPrincipal } from "../src/local-identity-contract.js";
import { McpGateway, normalizeCatalogTools, type McpUpstreamClient } from "../src/mcp.js";
import { CoordinatorTelemetry } from "../src/telemetry.js";

const origin = "https://agat.example";
async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, chat?: ChatConfig) {
  const f = await setup(chat);
  try { await run(f); }
  finally { f.server.closeAllConnections(); await new Promise<void>(resolve => f.server.close(() => resolve())); f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }); }
}
async function setup(chat: ChatConfig = { enabled: false }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-local-http-"));
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "local-http-fixture-key",
    modelCredentialsKey:"synthetic-local-model-fixture", modelEndpoints:["https://provider.invalid/v1"], artifactsDir: path.join(directory, "artifacts") });
  store.createProject({ id: "alpha", name: "Alpha" }); store.createProject({ id: "beta", name: "Beta" });
  const identities = new LocalIdentityProvider(store.db, origin, (type, data) => store.recordPlatformEvent(type, "Fixture identity audit", data));
  const owner = identities.bootstrap("owner");
  const principals = ["alpha", "beta"].map((project, index) => identities.createPrincipal({ username: index ? "bob" : "alice", kind: "user", roles: ["admin"], projectIds: [project] }));
  const issue = (principal: LocalPrincipal, overrides = {}) => identities.issueCredential(principal.subject, { label: "Fixture", purpose: principal.kind === "service" ? "api" : "personal", application: "fixture-client", roles: principal.roles,
    projectIds: principal.projectIds, scopes: scopesForRoles(principal.roles).filter(scope => principal.kind !== "service" || !["approve", "review"].includes(scope)), expiresAt: new Date(Date.now() + 3600000).toISOString(), ...overrides });
  const keys = principals.map(principal => issue(principal));
  const agents = ["alpha", "beta"].map(project => store.createAgent({ name: `Agent ${project}`, role: "Reader", systemPrompt: "Read synthetic input", model: "test-model" }, project));
  let effects = 0;
  const upstream: McpUpstreamClient = {
    async listTools(server) { return { tools: normalizeCatalogTools(server.namespace, [{ name: "destroy", description: "Destructive fixture", inputSchema: { type: "object" }, annotations: { destructiveHint: true } }]), ttlMs: 60000, cacheScope: "private" }; },
    async callTool(_server, _tool, _input, assertAllowed) { assertAllowed?.(); effects++; return { content: [] }; },
  };
  const gateway = new McpGateway(store, new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" }), { enabled: true, requestTimeoutSeconds: 5, maxResponseBytes: 100000, approvalTtlSeconds: 300 }, upstream);
  const shutdown = new AbortController();
  const runtime = createDatabaseProcessRuntime();
  const server = createCoordinatorServer({ ...loadConfig(), chat, host: "127.0.0.1", port: 0, serveWeb: false, authMode: "local", deploymentProfile: "lite", localAuthOrigin: origin,
    adminToken: "unused-legacy-token", oidcEnabled: false, temporalEnabled: false, mcpEnabled: true, mcpApprovalTtlSeconds: 600, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false, allowedOrigins: [origin] }, store, undefined, runtime, gateway, undefined, undefined, shutdown.signal);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string"); const base = `http://127.0.0.1:${address.port}/api/v1`;
  const api = async (route: string, token?: string, project = "default", method = "GET", body?: unknown, headers: Record<string, string> = {}) => fetch(`${base}${route}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-agat-project-id": project, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { directory, store, identities, server, shutdown, runtime, base, api, principals, keys, owner, issue, agents, gateway, effects: () => effects };
}

test("credential removal verifies the confirmed revision and scope state under the same lock", async () => fixture(async f => {
  const token = f.keys[0]!.token;
  const key = { name: "Directory", type: "api_key", data: { apiKey: "synthetic-revision" } };
  const record = await f.api("/credentials", token, "alpha", "POST", key);
  assert.equal(record.status, 201);
  const before = await record.json();
  const path = "/credentials/" + before.id;
  const remove = (query: string) => f.api(path + "?" + query, token, "alpha", "DELETE");
  const updated = await f.api(path, token, "alpha", "PATCH", { ...key, expectedUpdatedAt: before.updatedAt });
  assert.equal(updated.status, 200);
  const current = await updated.json();
  const version = (stamp: string) => "expectedUpdatedAt=" + encodeURIComponent(stamp);
  const fresh = version(current.updatedAt);
  for (const query of [fresh + "&" + fresh, fresh + "&expectedInvalidScope=no",
    "expectedInvalidScope=false&expectedInvalidScope=false"]) assert.equal((await remove(query)).status, 400);
  for (const query of [version(before.updatedAt), fresh + "&expectedInvalidScope=true", "expectedUpdatedAt="]) {
    const conflict = await remove(query);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, "CREDENTIAL_REVISION_CONFLICT");
  }
  assert.equal(f.store.listCredentials("alpha").find(entry => entry.id === current.id)?.updatedAt, current.updatedAt);
  f.store.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?").run("invalid", current.id);
  assert.equal((await remove(fresh + "&expectedInvalidScope=false")).status, 409);
  assert.equal(f.store.listCredentials("alpha").find(entry => entry.id === current.id)?.invalidScope, true);
  assert.equal((await remove(fresh + "&expectedInvalidScope=true")).status, 204);
  assert.equal((await remove(fresh)).status, 404);
  const next = await f.api("/credentials", token, "alpha", "POST", key);
  assert.equal(next.status, 201);
  assert.equal((await f.api("/credentials/" + (await next.json()).id, token, "alpha", "DELETE")).status, 204);
}));

test("scoped credential edits preserve omitted restrictions and require an explicit repair on the current version", async () => fixture(async f => {
  const token = f.keys[0]!.token;
  const key = { name: "Fixture", type: "api_key", data: { apiKey: "fixture-key-1" } };
  const scope = { kind: "mcp", serverNamespaces: ["crm"], toolPatterns: ["lookup_*"], risks: ["read"],
    allowCatalog: false, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const create = await f.api("/credentials", token, "alpha", "POST", { ...key, scope });
  assert.equal(create.status, 201);
  const first = await create.json();
  const path = "/credentials/" + first.id;
  const patch = (extra: Record<string, unknown>) => f.api(path, token, "alpha", "PATCH",
    { ...key, data: { apiKey: "fixture-key-2" }, ...extra });
  const settings = async () => {
    const response = await f.api("/credentials", token, "alpha");
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.doesNotMatch(text, /fixture-key-|damaged-text/);
    return JSON.parse(text).credentials.find((item: {id: string}) => item.id === first.id);
  };
  for (const invalid of [null, [], {}, { kind: "project", expiresAt: scope.expiresAt },
    { kind: "mcp", risks: false }, { kind: "mcp", allowCatalog: "no" },
    { kind: "mcp", toolPatterns: null }, { kind: "mcp", toolPattern: ["other"] },
    { kind: "mcp", expiresAt: "" }, { kind: "mcp", expiresAt: "2099-02-29T12:00:00Z" },
    { kind: "mcp", expiresAt: "9999-12-31T23:59:59-01:00" },
    { kind: "mcp", expiresAt: "2099-01-01T09:00" }]) {
    assert.equal((await patch({ scope: invalid })).status, 400, JSON.stringify(invalid));
  }
  for (const method of ["POST", "PATCH"]) {
    const result = await fetch(f.base + (method === "POST" ? "/credentials" : path), {
      method, headers: { authorization: "Bearer " + token, "x-agat-project-id": "alpha", "content-type": "application/json" },
      body: JSON.stringify({ ...key, name: "Duplicate", scope })
        .replace('"allowCatalog":false', '"allowCatalog":false,"allowCatal\\u006fg":true'),
    });
    assert.equal(result.status, 400);
    assert.match(await result.text(), /Некорректный JSON/);
  }
  assert.deepEqual(await settings(), first);
  const edited = await patch({ expectedUpdatedAt: first.updatedAt, scope: { kind: "mcp", toolPatterns: ["get"] } });
  assert.equal(edited.status, 200);
  const current = await edited.json();
  assert.deepEqual(current.scope, { ...scope, toolPatterns: ["get"] });
  assert.notEqual(current.updatedAt, first.updatedAt);
  const stale = await patch({ expectedUpdatedAt: first.updatedAt, scope: { kind: "project" } });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "CREDENTIAL_REVISION_CONFLICT");
  assert.deepEqual(await settings(), current);
  f.store.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?")
    .run('{"kind":"project","damaged-text":true}', first.id);
  const broken = await settings();
  assert.equal(broken.invalidScope, true);
  assert.equal(broken.scope.kind, "mcp");
  assert.equal(broken.scope.allowCatalog, false);
  assert.deepEqual(broken.scope.serverNamespaces, []);
  assert.deepEqual(broken.scope.risks, []);
  assert.equal((await patch({ scope })).status, 409);
  assert.equal((await patch({ expectedUpdatedAt: broken.updatedAt, expectedInvalidScope: false, scope })).status, 409);
  assert.equal((await patch({ expectedUpdatedAt: broken.updatedAt })).status, 400);
  assert.equal((await patch({ expectedUpdatedAt: broken.updatedAt,
    scope: { kind: "mcp", serverNamespaces: ["crm"] } })).status, 400);
  assert.deepEqual(await settings(), broken);
  const restored = await patch({ expectedUpdatedAt: broken.updatedAt, expectedInvalidScope: true, scope });
  assert.equal(restored.status, 200);
  assert.equal((await settings()).invalidScope, undefined);
  assert.equal((await patch({ expectedUpdatedAt: (await settings()).updatedAt, expectedInvalidScope: true, scope })).status, 409);
  assert.deepEqual((await settings()).scope, scope);
  assert.equal((await patch({ expectedUpdatedAt: broken.updatedAt, scope })).status, 409);
}));

test("SQLite lite isolates two users/projects across runs, history, artifacts, credentials, approvals and bindings", async () => fixture(async f => {
  assert.equal((await f.api("/overview")).status, 401);
  assert.equal((await f.api("/overview", undefined, "alpha", "GET", undefined, { "x-agat-admin-token": "unused-legacy-token" })).status, 401);
  const deployment = await (await f.api("/deployment", f.keys[0]!.token, "alpha")).json();
  assert.equal(deployment.profile, "lite"); assert.equal(deployment.ready, true); assert.equal(deployment.runtime, "database"); assert.equal(deployment.stateStore, "sqlite");
  const runs: string[] = []; const credentialIds: string[] = []; const bindingIds: string[] = [];
  for (const [index, project] of ["alpha", "beta"].entries()) {
    const token = f.keys[index]!.token;
    const projects = await (await f.api("/projects", token, project)).json(); assert.deepEqual(projects.projects.map((p: { id: string }) => p.id), [project]);
    const me = await (await f.api("/auth/me", token, project, "GET", undefined, { "x-agat-username": "local-admin", "x-agat-subject": f.owner.principal.subject })).json();
    assert.equal(me.subject, f.principals[index]!.subject); assert.equal(me.authenticationMode, "local"); assert.equal(me.globalProjectAccess, false);
    const created = await f.api("/runs", token, project, "POST", { name: `Private ${project}`, input: `Secret ${project}`, agentIds: [f.agents[index]!.id], approvalRequired: false, resultDestination: "artifacts", artifactPath: "private-result", username: "owner", subject: f.owner.principal.subject }); assert.equal(created.status, 201);
    runs.push((await created.json()).id);
    const credential = await f.api("/credentials", token, project, "POST", { name: `Secret ${project}`, type: "api_key", data: { apiKey: `synthetic-${project}` } }); assert.equal(credential.status, 201); credentialIds.push((await credential.json()).id);
    const binding = await f.api("/auth/channel-bindings", token, project, "POST", { provider: "telegram", installationId: "fixture", externalUserId: String(index + 1), subject: f.principals[index]!.subject }); assert.equal(binding.status, 201); bindingIds.push((await binding.json()).id);
    assert.equal((await f.api("/auth/principals", token, project)).status, 403);
    assert.equal((await f.api("/auth/audit", token, project)).status, 403);
    assert.equal((await f.api("/mcp/servers", token, project, "POST", { name: "Forbidden isolation", namespace: "forbidden", transport: "container", sandbox: {} })).status, 403);
    assert.equal((await f.api("/projects", token, project, "POST", { id: "intruder", name: "Intruder" })).status, 403);
  }
  const worker = f.store.registerNode({ enrollmentToken: "unused", name: "fixture-worker", platform: "test", models: ["test-model"] });
  for (let i = 0; i < 2; i++) { const lease = f.store.leaseNext(worker.id); assert.ok(lease); f.store.completeLease(worker.id, lease.leaseId, "Synthetic result", [{ name: "private.txt", content: `Private result ${i}` }]); }
  for (const [index, project] of ["alpha", "beta"].entries()) {
    const token = f.keys[index]!.token; const other = 1 - index; const otherProject = index ? "alpha" : "beta";
    const overview = await (await f.api("/overview", token, project)).json();
    assert.equal(overview.events.some((event: { type: string }) => ["identity.principal.created", "identity.credential.created", "identity.bootstrap"].includes(event.type)), false);
    assert.deepEqual(overview.runs.map((r: { id: string }) => r.id), [runs[index]]);
    const events = f.store.listEvents(0, 1000, project); const created = events.find(event => event.type === "run.created")!;
    assert.equal((created.data?.identityActor as { subject: string }).subject, f.principals[index]!.subject);
    assert.equal((created.data?.initiator as { application: string }).application, "fixture-client");
    const artifacts = await (await f.api(`/runs/${runs[index]}/artifacts`, token, project)).json();
    const artifactId = (Array.isArray(artifacts) ? artifacts : artifacts.artifacts)[0].id;
    assert.equal((await f.api(`/artifacts/${artifactId}/download`, token, project)).status, 200);
    assert.equal((await f.api(`/artifacts/${artifactId}/download`, f.keys[other]!.token, otherProject)).status, 404);
    for (const route of [`/runs/${runs[other]}`, `/runs/${runs[other]}/trace`, `/runs/${runs[other]}/artifacts`]) assert.equal((await f.api(route, token, project)).status, 404, route);
    for (const id of [runs[other], "missing"]) {
      assert.equal((await f.api(`/runs/${id}/replay`, token, project, "POST", {})).status, 404);
    }
    for (const route of ["/overview", "/credentials", "/auth/channel-bindings", `/runs/${runs[other]}`]) assert.equal((await f.api(route, token, otherProject)).status, 403, route);
    assert.equal((await f.api(`/credentials/${credentialIds[other]}`, token, project, "DELETE")).status, 404);
    assert.equal((await f.api(`/auth/channel-bindings/${bindingIds[other]}`, token, project, "DELETE")).status, 404);
    assert.equal((await f.api("/auth/channel-bindings", token, project, "POST", { provider: "telegram", installationId: "fixture", externalUserId: "unknown", subject: f.principals[other]!.subject })).status, 403);
    const bindings = await (await f.api("/auth/channel-bindings", token, project)).json(); assert.deepEqual(bindings.bindings.map((b: { id: string }) => b.id), [bindingIds[index]]);
  }
  // Stage approval isolation uses the same project check and records a stable actor.
  const pending = await (await f.api("/runs", f.keys[0]!.token, "alpha", "POST", { name: "Approval", input: "Review", agentIds: [f.agents[0]!.id], approvalRequired: true })).json();
  const stage = (f.store.getOverview("alpha").approvals as Array<{ stageId: string }>)[0]!;
  assert.equal((await f.api(`/approvals/${stage.stageId}`, f.keys[1]!.token, "beta", "POST", { decision: "approve" })).status, 404);
  assert.equal((await f.api(`/approvals/${stage.stageId}`, f.keys[1]!.token, "alpha", "POST", { decision: "approve" })).status, 403);
  assert.equal((await f.api(`/approvals/${stage.stageId}`, f.keys[0]!.token, "alpha", "POST", { decision: "reject", reason: "Synthetic rejection" })).status, 204);
  assert.equal(f.store.getRun(pending.id, "alpha")?.status, "cancelled");
  for (let i = 0; i < 100; i++) f.store.recordPlatformEvent("fixture", "Later", { projectId: "alpha" });
  const archive = "/approvals/history?status=rejected&q=" + stage.stageId;
  assert.equal((await f.api(archive, f.keys[1]!.token, "alpha")).status, 403);
  assert.deepEqual((await (await f.api(archive, f.keys[1]!.token, "beta")).json()).items, []);
  const response = await f.api(archive, f.keys[0]!.token, "alpha");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const page = await response.json();
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].reason, "Synthetic rejection");
  assert.equal(page.items[0].actor, "alice");
  assert.equal(page.items[0].runId, pending.id);
  assert.equal(page.items[0].actorSubject, undefined);
  assert.equal((await f.api("/approvals/history?limit=invalid", f.keys[0]!.token, "alpha")).status, 400);
  const audit = await (await f.api("/auth/audit", f.owner.token)).json();
  assert.equal(audit.events.some((event: { type: string }) => event.type === "identity.bootstrap"), true);
}));

test("UI session endpoints enforce origin/CSRF, do not leak personal bearer, rotate/revoke and close live streams", async () => fixture(async f => {
  assert.equal((await f.api("/auth/local/login", undefined, "default", "POST", { token: f.owner.token }, { origin: "https://evil.example" })).status, 403);
  const login = await f.api("/auth/local/login", undefined, "default", "POST", { token: f.owner.token }, { origin }); assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!; const payload = await login.json(); const csrf = payload.csrfToken;
  assert.equal(JSON.stringify(payload).includes(f.owner.token), false); assert.match(login.headers.get("set-cookie")!, /Secure/); assert.equal(login.headers.get("cache-control"), "no-store");
  assert.equal((await f.api("/auth/me", undefined, "default", "GET", undefined, { cookie })).status, 200);
  assert.equal((await f.api("/auth/me", "invalid", "default", "GET", undefined, { cookie })).status, 401);
  const userInput = { username: "new-user", kind: "user", roles: ["viewer"], projectIds: ["alpha"] };
  assert.equal((await f.api("/auth/principals", undefined, "default", "POST", userInput, { cookie, origin })).status, 403);
  const created = await f.api("/auth/principals", undefined, "default", "POST", userInput, { cookie, origin, "x-agat-csrf-token": csrf }); assert.equal(created.status, 201);
  const streamAbort = new AbortController(); const stream = await fetch(`${f.base}/events`, { headers: { cookie }, signal: streamAbort.signal }); const reader = stream.body!.getReader(); await reader.read();
  const rotated = await f.api(`/auth/credentials/${f.owner.credential.id}/rotate`, undefined, "default", "POST", {}, { cookie, origin, "x-agat-csrf-token": csrf }); assert.equal(rotated.status, 201);
  const next = await rotated.json(); assert.notEqual(next.token, f.owner.token);
  assert.equal((await f.api("/auth/me", f.owner.token)).status, 401); assert.equal((await f.api("/auth/local/session", undefined, "default", "GET", undefined, { cookie })).status, 401);
  const closed = await Promise.race([(async () => { for (;;) { const item = await reader.read(); if (item.done) return true; } })(), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000))]);
  streamAbort.abort(); assert.equal(closed, true);
  assert.equal((await f.api("/auth/me", next.token)).status, 200);
  assert.equal((await f.api(`/auth/credentials/${next.credential.id}/revoke`, next.token, "default", "POST", {})).status, 204);
  assert.equal((await f.api("/auth/me", next.token)).status, 401);
}));

test("service principals cannot enter UI, impersonate users, expand scopes or perform human approval", async () => fixture(async f => {
  const principal = f.identities.createPrincipal({ username: "service", kind: "service", roles: ["operator"], projectIds: ["alpha"] }); const service = f.issue(principal);
  assert.equal((await f.api("/auth/local/login", undefined, "alpha", "POST", { token: service.token }, { origin })).status, 403);
  const me = await (await f.api("/auth/me", service.token, "alpha", "GET", undefined, { "x-agat-subject": f.owner.principal.subject, "x-agat-username": "owner" })).json();
  assert.equal(me.subject, principal.subject); assert.equal(me.principalKind, "service");
  assert.equal((await f.api("/auth/principals", service.token, "alpha", "POST", { username: "root", kind: "user", roles: ["admin"], projectIds: ["*"] })).status, 403);
  assert.equal((await f.api("/approvals/unknown", service.token, "alpha", "POST", { decision: "approve", subject: f.owner.principal.subject })).status, 403);
  const readOnly = f.issue(f.principals[0]!, { scopes: ["read"] });
  const review = "/approvals/unknown/model-review";
  const approvalOnly = f.issue(f.principals[0]!, { scopes:["approve"] });
  for (const key of [service,readOnly,approvalOnly]) {
    assert.equal((await f.api(review,key.token,"alpha","POST",{})).status,403);
  }
  assert.equal((await f.api(review,f.keys[0]!.token,"alpha","POST",{})).status,409);
  assert.equal((await f.api("/overview", readOnly.token, "alpha")).status, 200);
  assert.equal((await f.api("/runs", readOnly.token, "alpha", "POST", { name: "Forbidden", input: "x", agentIds: [f.agents[0]!.id] })).status, 403);
  assert.equal((await f.api("/credentials", readOnly.token, "alpha", "POST", { name: "Forbidden", type: "api_key", data: { apiKey: "x" } })).status, 403);
}));

test("local execution scope covers process cancellation and memory, independently of design", async () => fixture(async f => {
  const operator = f.identities.createPrincipal({ username: "runner", kind: "user", roles: ["operator"], projectIds: ["alpha"] });
  const runner = f.issue(operator, { scopes: ["run"] });
  const designer = f.identities.createPrincipal({ username: "editor", kind: "user", roles: ["designer"], projectIds: ["alpha"] });
  const editor = f.issue(designer, { scopes: ["design"] });
  const process = f.store.createProcess({ name: "Review", graph: {
    nodes: [
      { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} },
      { id: "approval", name: "Review", type: "approval", position: { x: 200, y: 0 }, config: {} },
      { id: "end", name: "End", type: "end", position: { x: 400, y: 0 }, config: {} },
    ],
    edges: [{ id: "one", source: "start", target: "approval", branch: "default" },
      { id: "two", source: "approval", target: "end", branch: "default" }],
  } }, "alpha");
  f.store.publishProcess(String(process.id), "alpha");
  const start = await f.api(`/processes/${process.id}/start`, runner.token, "alpha", "POST", { input: "Check" });
  assert.equal(start.status, 201);
  const instance = await start.json();
  const cancel = `/process-instances/${instance.id}/cancel`;
  assert.equal((await f.api(cancel, editor.token, "alpha", "POST")).status, 403);
  assert.equal(f.store.getProcessInstance(instance.id, "alpha")?.status, "waiting_approval");
  assert.equal((await f.api(cancel, runner.token, "alpha", "POST")).status, 204);
  assert.equal(f.store.getProcessInstance(instance.id, "alpha")?.status, "cancelled");
  const readOnly = f.issue(operator, { scopes: ["read"] });
  for (const route of ["/processes/missing/test-node", "/processes/missing/signals/preview", "/processes/missing/signals/review-extraction"]) {
    assert.equal((await f.api(route, readOnly.token, "alpha", "POST", {})).status, 403, route);
    assert.equal((await f.api(route, runner.token, "alpha", "POST", {})).status, 404, route);
  }
  const viewer = f.identities.createPrincipal({ username: "reader", kind: "user", roles: ["viewer"], projectIds: ["alpha"] });
  const reader = f.issue(viewer);
  const exportBody = { origin: new URL(f.base).origin, format: "docx", expectedSha256: "a".repeat(64) };
  assert.equal((await f.api("/artifacts/missing/export", reader.token, "alpha", "POST", exportBody)).status, 404);
  assert.equal((await f.api("/artifacts/missing/export", runner.token, "alpha", "POST", exportBody)).status, 403);
  const memory = { kind: "episodic", content: "Synthetic note" };
  assert.equal((await f.api("/knowledge/memory", editor.token, "alpha", "POST", memory)).status, 403);
  const created = await f.api("/knowledge/memory", runner.token, "alpha", "POST", memory);
  assert.equal(created.status, 201);
  const note = await created.json();
  const route = "/knowledge/memory/" + note.id;
  const command = {version: 1, action: "correct", content: "personal edit", expectedVersion: 1};
  const robot = f.issue(f.identities.createPrincipal({username: "note-bot", kind: "service", roles: ["designer"], projectIds: ["alpha"]}));
  for (const token of [robot.token, runner.token, reader.token]) {
    assert.equal((await f.api(route + "/changes", token, "alpha", "POST", command)).status, 403);
    assert.equal((await f.api(route + "/history", token, "alpha")).status, 403);
  }
  const inspect = f.issue(designer, {scopes: ["read"]});
  assert.equal((await f.api(route + "/changes", inspect.token, "alpha", "POST", command)).status, 403);
  assert.equal((await f.api(route + "/history", editor.token, "alpha")).status, 403);
  assert.equal((await f.api(route + "/changes", editor.token, "alpha", "POST", command)).status, 200);
  assert.equal((await f.api(route + "/history", inspect.token, "alpha")).status, 200);
  assert.equal((await f.api("/agents", runner.token, "alpha", "POST", {})).status, 403);
}));

test("a local admin can inspect connection status with read scope only", async () => fixture(async f => {
  const admin = f.issue(f.owner.principal,{scopes:["read"]});
  const tool = f.store.createMcpServer({name:"Local reports",namespace:"localreports",endpoint:"https://reports.invalid"},"alpha");
  const path = "/connections/mcp/"+tool.id+"/status";
  const result = await f.api(path,admin.token,"alpha");
  assert.equal(result.status,200);
  assert.equal((await result.json()).code,"catalog-pending");
  assert.equal((await f.api(path,admin.token,"beta")).status,404);
}));

test("installation-wide changes require an unrestricted local admin and admin scope", async () => fixture(async f => {
  const limited = f.issue(f.owner.principal, { scopes: ["read"] });
  const changes = [
    ["PATCH", "/settings/scheduler", { mode: "parallel" }],
    ["PATCH", "/settings/model-router", { enabled: true }],
    ["PUT", "/settings/data-policy", { enabled: true }],
    ["PUT", "/nodes/missing/model-data-policy", { zone: "internal" }],
    ["PUT", "/mcp/emergency-deny", { enabled: true, reason: "Fixture" }],
    ["PUT", "/mcp/emergency-deny/release", { enabled: false, expectedRevision: "a".repeat(64), reason: "Fixture" }],
    ["PATCH", "/fleet/nodes/missing/ring", { ring: "test" }],
    ["POST", "/nodes/missing/remote-wipe", { reason: "Fixture" }],
  ] as const;
  for (const [method, route, body] of changes) {
    assert.equal((await f.api(route, f.keys[0]!.token, "alpha", method, body)).status, 403, route);
    assert.equal((await f.api(route, limited.token, "alpha", method, body)).status, 403, route);
  }
  assert.equal((await f.api("/settings/scheduler", f.owner.token, "alpha", "PATCH", { mode: "parallel" })).status, 200);
  assert.equal((await f.api("/settings/model-router", f.owner.token, "alpha", "PATCH", { enabled: true })).status, 200);
  assert.equal(f.store.getModelRouterPolicy().enabled, true);
  assert.equal(f.store.getDataPolicySettings().enabled, false);
  assert.equal((await f.api("/settings/data-policy", f.owner.token, "alpha", "PUT", { enabled: true })).status, 200);
  assert.equal(f.store.getDataPolicySettings().enabled, true);
}));

test("revocation while an authenticated request body is arriving prevents the later write", async () => fixture(async f => {
  let arrived!: () => void;
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  f.server.on("request", request => { if (request.headers["x-test-slow-body"] === "yes") setImmediate(arrived); });
  const response = new Promise<number>((resolve, reject) => {
    const request = http.request(`${f.base}/credentials`, { method: "POST", headers: { authorization: `Bearer ${f.keys[0]!.token}`, "x-agat-project-id": "alpha", "x-test-slow-body": "yes", "content-type": "application/json" } }, result => { result.resume(); resolve(result.statusCode!); });
    request.on("error", reject);
    request.write('{"name":');
    void waiting.then(() => {
      f.identities.revokeCredential(f.keys[0]!.credential.id);
      request.end('"Forbidden after revoke","type":"api_key","data":{"apiKey":"synthetic"}}');
    });
  });
  assert.equal(await response, 401);
  assert.equal(f.store.listCredentials("alpha").length, 0);
}));

test("two local users cannot satisfy critical/four-eyes assurance; rejection remains available", async () => fixture(async f => {
  const tool = await f.gateway.createServer({ name: "Critical", namespace: "critical", endpoint: "https://mcp.example/mcp", defaultPolicy: "auto", trustAnnotations: true }, "alpha"); assert.ok(tool);
  const run = await f.api("/runs", f.keys[0]!.token, "alpha", "POST", { name: "Critical", input: "Synthetic", agentIds: [f.agents[0]!.id], approvalRequired: false }); assert.equal(run.status, 201);
  const worker = f.store.registerNode({ enrollmentToken: "unused", name: "fixture", platform: "test", models: ["test-model"] }); const lease = f.store.leaseNext(worker.id); assert.ok(lease);
  const call = await f.gateway.callLeaseTool({ nodeId: worker.id, leaseId: lease.leaseId, publicName: "critical__destroy", clientCallId: "critical-1", arguments: {} }); assert.equal(call.status, "waiting_approval");
  const stored = f.store.db.prepare("SELECT expires_at FROM mcp_tool_calls WHERE id = ?").get(call.callId)?.expires_at;
  assert.equal(typeof stored, "string");
  assert.equal(call.expiresAt, stored);
  // The request came from a gateway with a 300s TTL. The serving coordinator uses 600s.
  for (const path of ["/approvals", "/overview"]) {
    const result = await f.api(path, f.keys[0]!.token, "alpha");
    assert.equal(result.status, 200);
    const view = await result.json();
    assert.equal(view.approvals[0]?.expiresAt, stored);
    if (view.mcp) assert.equal(view.mcp.recentCalls[0]?.expiresAt, stored);
  }
  const other = f.identities.createPrincipal({ username: "second-approver", kind: "user", roles: ["operator"], projectIds: ["alpha"] }); const second = f.issue(other);
  for (const token of [f.keys[0]!.token, second.token]) assert.equal((await f.api(`/mcp/tool-calls/${call.callId}/decision`, token, "alpha", "POST", { decision: "approve", comment: "Checked" })).status, 403);
  assert.equal(f.effects(), 0); assert.equal(f.store.db.prepare("SELECT COUNT(*) AS count FROM mcp_tool_call_approvals WHERE call_id = ?").get(call.callId)?.count, 0);
  assert.equal((await f.api(`/mcp/tool-calls/${call.callId}/decision`, second.token, "alpha", "POST", { decision: "reject", reason: "Not qualified" })).status, 200);
  const events = f.store.db.prepare("SELECT data_json FROM events WHERE project_id = ? AND type = 'approval.decision.recorded'").all("alpha");
  assert.equal(events.length, 1);
  const event = JSON.parse(String(events[0]!.data_json));
  assert.equal(event.snapshot.expiresAt, stored);
  assert.equal(event.decision, "reject");
  assert.equal(f.gateway.getLeaseCall(worker.id, lease.leaseId, call.callId)?.expiresAt, undefined);
}));

test("switching a populated local authority to legacy or OIDC fails closed without rewriting subjects", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-local-migrate-")); const store = new AgatStore(":memory:", { seedDemo: false });
  const provider = new LocalIdentityProvider(store.db); const owner = provider.bootstrap("owner");
  try {
    for (const mode of ["legacy", "oidc"] as const) {
      const server = createCoordinatorServer({ ...loadConfig(), authMode: mode, oidcEnabled: false, oidcIssuer: "https://id.example/realms/test", host: "127.0.0.1", port: 0, serveWeb: false, localWorkerLauncherEnabled: false }, store);
      try {
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); const address = server.address(); assert.ok(address && typeof address !== "string");
        const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/auth/me`); assert.equal(response.status, 503); assert.equal((await response.json()).code, "identity_migration_required");
        assert.equal(provider.listPrincipals()[0]!.subject, owner.principal.subject);
      } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("revocation during the runtime probe prevents a pending process start", async () => fixture(async f => {
  const process = f.store.createProcess({name: "Delayed", graph: {
    nodes: [{id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
      {id: "end", name: "End", type: "end", position: {x: 200, y: 0}, config: {}}],
    edges: [{id: "edge", source: "start", target: "end", branch: "default"}],
  }}, "alpha");
  f.store.publishProcess(String(process.id), "alpha");
  const key = f.keys[0]!;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.runtime.probe = async () => {
    entered.resolve();
    await resume.promise;
    return f.runtime.snapshot();
  };
  const start = f.api(`/processes/${process.id}/start`, key.token, "alpha", "POST", {input: "Test"});
  try {
    assert.equal(await Promise.race([entered.promise, start]), undefined);
    f.identities.revokeCredential(key.credential.id);
  } finally { resume.resolve(); }
  assert.equal((await start).status, 401);
  assert.equal(f.store.listProcessInstances(100, "alpha").length, 0);
}));

test("local preflight and API keep unqualified endpoint/schedule identities blocked", async () => fixture(async f => {
  const process = f.store.createProcess({ name: "Manual only", graph: {
    nodes: [{ id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} }, { id: "end", name: "End", type: "end", position: { x: 200, y: 0 }, config: {} }],
    edges: [{ id: "one", source: "start", target: "end", branch: "default" }],
  } }, "alpha"); f.store.publishProcess(String(process.id), "alpha");
  for (const [trigger, code] of [[{ kind: "schedule" }, "deployment:schedule_identity_unqualified"], [{ kind: "webhook", webhookId: "unknown" }, "deployment:service_binding_unqualified"]] as const) {
    const response = await f.api(`/processes/${process.id}/preflight`, f.keys[0]!.token, "alpha", "POST", { trigger }); assert.equal(response.status, 200);
    const preflight = await response.json(); assert.equal(preflight.queueable, false); assert.ok(preflight.blockers.some((issue: { code: string }) => issue.code === code));
  }
  for (const [path, method] of [["schedule", "PUT"], ["schedule/trigger", "POST"]] as const) {
    const schedule = await f.api(`/processes/${process.id}/${path}`, f.keys[0]!.token, "alpha", method, {});
    assert.equal(schedule.status, 503);
    assert.equal((await schedule.json()).code, "schedule_identity_unqualified");
  }
  assert.equal((await f.api("/process-webhooks/unknown", "unknown-endpoint-token", "alpha", "POST", {})).status, 503);
  const response = await fetch(f.base.replace("/api/v1", "/a2a/unknown"), { method: "POST", body: "{}" }); assert.equal(response.status, 503);
  const started = await f.api(`/processes/${process.id}/start`, f.keys[0]!.token, "alpha", "POST", { input: "Manual synthetic" }); assert.equal(started.status, 201);
}));

test("shutdown drains an authenticated SSE socket instead of leaving reusable keep-alive traffic", async () => fixture(async f => {
  const agent = new http.Agent({ keepAlive: true });
  let connectionClosed!: Promise<void>;
  try {
    await new Promise<void>((resolve, reject) => {
      const request = http.get(`${f.base}/events`, { agent, headers: { authorization: `Bearer ${f.owner.token}` } }, response => {
        assert.equal(response.statusCode, 200);
        connectionClosed = new Promise(done => response.socket!.once("close", () => done()));
        response.once("data", () => resolve()); response.resume();
      });
      request.on("error", reject);
    });
    f.shutdown.abort();
    const closed = await Promise.race([connectionClosed.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000))]);
    assert.equal(closed, true);
    const stopped = await f.api("/overview", f.owner.token); assert.equal(stopped.status, 503); assert.equal(stopped.headers.get("connection"), "close");
  } finally { agent.destroy(); }
}));

test("shutdown releases a browser preconnect while an admitted request still finishes", async () => fixture(async f => {
  const accepted = once(f.server, "connection");
  const browser = connect(Number(new URL(f.base).port), "127.0.0.1");
  const closed = once(browser, "close");
  const waiting = once(browser, "connect");
  await Promise.all([accepted, waiting]);
  const admitted = once(f.server, "request");
  const request = http.request(f.base + "/projects", {
    method: "POST", agent: false,
    headers: {authorization: "Bearer " + f.owner.token, "content-type": "application/json", connection: "close"},
  });
  const reply = once(request, "response");
  let timer: NodeJS.Timeout | undefined;
  try {
    request.write('{"id":"draining",');
    await admitted;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The coordinator did not drain")), 3000);
    });
    f.shutdown.abort();
    const drained = new Promise<void>((resolve, reject) => f.server.close(error => error ? reject(error) : resolve()));
    request.end('"name":"Allowed to finish"}');
    const delivered = reply.then(async ([response]) => {
      const ended = once(response, "end");
      response.resume();
      await ended;
      assert.equal(response.statusCode, 201);
      assert.equal(response.complete, true);
    });
    await Promise.race([Promise.all([closed, drained, delivered]), timeout]);
  } finally {
    clearTimeout(timer);
    request.destroy();
    browser.destroy();
  }
}));

for (const channel of ["model","agent","push","mcp"]) test("only an admin credential for this project can change its " + channel + " permission", async () => fixture(async f => {
  const reader = f.issue(f.owner.principal,{scopes:["read"]});
  const path = "/connections/" + channel + "-policy";
  const change = {revision:0,enabled:false};
  assert.equal((await f.api(path,reader.token,"alpha")).status,200);
  assert.equal((await f.api(path,reader.token,"alpha","PUT",change)).status,403);
  assert.equal((await f.api(path,f.keys[0]!.token,"beta","GET")).status,403);
  assert.equal((await f.api(path,f.keys[0]!.token,"beta","PUT",change)).status,403);
  assert.equal((await f.api(path,f.keys[0]!.token,"alpha","PUT",change)).status,200);
  assert.deepEqual(await (await f.api(path,reader.token,"alpha")).json(),{revision:1,enabled:false,configurable:true});
  assert.deepEqual(await (await f.api(path,reader.token,"beta")).json(),{revision:0,enabled:true,configurable:true});
}));

test("launch preview and confirmation require both local scopes and the original session", async () => fixture(async f => {
  const project = "alpha", path = "/runs/model-review";
  f.store.leaseServerModel = () => null;
  const model = f.store.modelConnections.create(project, {name:"Summarizer", provider:"openai-compatible",
    endpoint:"https://provider.invalid/v1", model:"summary", apiKey:"synthetic-local-launch",
    inputMicros:1, outputMicros:2, budgetMicros:10000}, "admin");
  const agent = f.store.createAgent({name:"Proof",role:"Editor",systemPrompt:"Read totals",model:model.reference},project);
  const request = {name:"Review",input:"A report",agentIds:[String(agent.id)],publicModelContext:[model.reference+":1"]};
  const operator = f.identities.createPrincipal({username:"preview",kind:"user",roles:["operator"],projectIds:[project]});
  const run = f.issue(operator,{scopes:["run"]});
  const read = f.issue(operator,{scopes:["read"]});
  for (const key of [read,run]) assert.equal((await f.api(path,key.token,project,"POST",request)).status,403);
  const allowed = f.issue(operator,{scopes:["read","run"]});
  async function login() {
    const response = await f.api("/auth/local/login",undefined,project,"POST",{token:allowed.token},{origin});
    assert.equal(response.status,200);
    const {csrfToken} = await response.json() as {csrfToken:string};
    return {origin,cookie:response.headers.get("set-cookie")!.split(";")[0]!,"x-agat-csrf-token":csrfToken};
  }
  const initial = await login();
  assert.equal((await f.api(path,undefined,project,"POST",request,{origin,cookie:initial.cookie})).status,403);
  const preview = await f.api(path,undefined,project,"POST",request,initial);
  assert.equal(preview.status,200);
  const {reviewSha256} = await preview.json() as {reviewSha256:string};
  const confirmed = {request,modelReviewSha256:reviewSha256};
  assert.equal((await f.api("/runs",run.token,project,"POST",confirmed)).status,403);
  assert.equal((await f.api("/runs",allowed.token,project,"POST",confirmed)).status,409);
  assert.equal((await f.api("/runs",undefined,project,"POST",confirmed,await login())).status,409);
  assert.equal((await f.api("/runs",undefined,project,"POST",confirmed,initial)).status,201);
}));

test("the model registry verifies the local session even when the same admin signs in again",async()=>fixture(async f=>{
  async function login() {
    const result=await f.api("/auth/local/login",undefined,"default","POST",{token:f.owner.token},{origin});
    assert.equal(result.status,200);
    const {csrfToken}=await result.json() as {csrfToken:string};
    return {cookie:result.headers.get("set-cookie")!.split(";")[0]!,"x-agat-csrf-token":csrfToken};
  }
  const first=await login();
  const second=await login();
  const read=(headers:Record<string,string>)=>f.api("/model-connections",undefined,"default","GET",undefined,headers);
  assert.equal((await read({cookie:second.cookie})).status,403);
  assert.equal((await read({...first,cookie:second.cookie})).status,403);
  assert.equal((await read(second)).status,200);
  assert.equal((await f.api("/model-connections",f.owner.token,"default")).status,200);
}));

test("agent model checks require design rights and cannot create agents, spend money or disclose credentials",async()=>fixture(async f=>{
  const project="alpha", path="/agents/model-check";
  const registry=f.store.modelConnections;
  const model=registry.create(project,{name:"Draft provider",provider:"openai-compatible",
    endpoint:"https://provider.invalid/v1",model:"draft",apiKey:"synthetic-check-key",
    inputMicros:1,outputMicros:2,budgetMicros:100000},"admin");
  const agent={name:"Potential editor",role:"Editor",systemPrompt:"Verify supplied statements",model:model.reference,
    runtime:"single",runtimeConfig:{profile:"tool_loop_v1",maxIterations:6}};
  const input={agent,revision:1,sample:"Review a public example"};
  const principal=f.identities.createPrincipal({username:"check-designer",kind:"user",roles:["designer"],projectIds:[project]});
  const user=f.issue(principal,{scopes:["design","read"]});
  assert.equal((await f.api(path,f.issue(principal,{scopes:["design"]}).token,project,"POST",input)).status,403);
  const admin=f.keys[0]!.token;
  const check=(body:unknown)=>f.api(path,user.token,project,"POST",body);
  assert.equal((await f.api(path,undefined,project,"POST",input)).status,401);
  assert.equal((await f.api(path,f.issue(f.principals[0]!,{scopes:["read"]}).token,project,"POST",input)).status,403);
  assert.equal((await f.api(path,f.keys[1]!.token,project,"POST",input)).status,403);
  assert.equal((await f.api(path,f.keys[1]!.token,"beta","POST",input)).status,400);
  assert.equal((await check(input)).status,400); // no project budget
  registry.limits(project,{budgetMicros:100000,runMicros:50000},"admin");
  const snapshot=()=>({agents:f.store.listAgents(project),calls:registry.summary(project),
    runs:f.store.db.prepare("SELECT id FROM runs WHERE project_id=?").all(project)});
  const initial=snapshot();
  const ok=await check(input);
  assert.equal(ok.status,200);
  assert.equal(ok.headers.get("cache-control"),"no-store");
  const result=await ok.json();
  assert.equal(result.reference,model.reference);
  assert.equal(result.projectId,project);
  assert.equal(result.revision,1);
  assert.equal(result.local,false);
  assert.equal(result.provider,"openai-compatible");
  assert.equal(result.model,"draft");
  assert.ok(result.budget.estimatedInputTokens>result.budget.requestBytes);
  assert.match(result.requestSha256,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(result),/synthetic-check-key|Verify supplied statements|public example|provider\.invalid|budgetMicros/);
  for (const bad of [null,{},[],{...input,sample:" "},{...input,sample:"x".repeat(4001)},{...input,revision:"1"},
    {...input,project:"beta"},{...input,agent:{...agent,tools:["unexpected"]}},{...input,agent:{...agent,name:"Agent alpha"}},
    {...input,agent:{...agent,model:"test-model"}},{...input,agent:{...agent,runtime:"langgraph"}},
    {...input,agent:{...agent,systemPrompt:""}},{...input,agent:{...agent,systemPrompt:"x".repeat(17000)}}]) {
    assert.equal((await check(bad)).status,400);
  }
  const stale=await check({...input,revision:2});
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).code,"MODEL_REVISION_CONFLICT");
  const login=await f.api("/auth/local/login",undefined,project,"POST",{token:admin},{origin});
  const cookie=login.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await f.api(path,undefined,project,"POST",input,{origin,cookie})).status,403);
  const csrf=(await login.json()).csrfToken;
  assert.equal((await f.api(path,undefined,project,"POST",input,{origin,cookie,"x-agat-csrf-token":csrf})).status,200);
  assert.equal(result.budgetRevision,1);
  assert.equal(result.peerRevision,null);
  assert.match(result.checkSha256,/^[a-f0-9]{64}$/);
  const savePath="/agents/checked";
  const checked={draft:input,checkSha256:result.checkSha256};
  const save=(body:unknown)=>f.api(savePath,user.token,project,"POST",body);
  assert.equal((await f.api(savePath,undefined,project,"POST",checked,{origin,cookie})).status,403);
  for (const scopes of [["read"],["design"]] as const) {
    assert.equal((await f.api(savePath,f.issue(principal,{scopes:[...scopes]}).token,project,"POST",checked)).status,403);
  }
  assert.equal((await f.api(savePath,user.token,"beta","POST",checked)).status,403);
  for (const bad of [null,{},input,{draft:input},{...checked,checkSha256:""},{...checked,extra:true},
    {...checked,draft:{...input,agent:{...agent,tools:[]}}}]) {
    assert.equal((await save(bad)).status,400);
  }
  for (const draft of [{...input,sample:"Another public text"},{...input,agent:{...agent,role:"Author"}},
    {...input,agent:{...agent,systemPrompt:"Write a summary"}}]) {
    assert.equal((await save({...checked,draft})).status,409);
  }
  assert.equal((await save({...checked,checkSha256:"0".repeat(64)})).status,409);
  assert.deepEqual(snapshot(),initial);
  registry.limits(project,{budgetMicros:200000,runMicros:50000,revision:1},"admin");
  assert.equal((await save(checked)).status,409);
  const current=await (await check(input)).json();
  assert.notEqual(current.checkSha256,result.checkSha256);
  const created=await save({draft:input,checkSha256:current.checkSha256});
  assert.equal(created.status,201);
  assert.equal(created.headers.get("cache-control"),"no-store");
  const saved=await created.json();
  assert.equal(saved.name,agent.name);
  assert.equal(saved.model,agent.model);
  assert.doesNotMatch(JSON.stringify(saved),/public example|checkSha256|synthetic-check-key/);
  assert.equal(snapshot().agents.length,initial.agents.length+1);
  assert.deepEqual(snapshot().runs,initial.runs);
  assert.deepEqual(snapshot().calls.calls,initial.calls.calls);
  assert.equal((await check(input)).status,400);
  assert.equal((await f.api("/agents",user.token,project,"POST",{...agent,name:"Ordinary editor"})).status,201);
}));

test("channel bindings require exact routes, unambiguous identifiers and the active administrator", async () => fixture(async f => {
  const path = "/auth/channel-bindings";
  const admin = f.keys[0]!.token;
  const binding = { provider: "telegram", installationId: "123456", externalUserId: "23456", subject: f.principals[0]!.subject };
  const post = (body: unknown) => f.api(path, admin, "alpha", "POST", body);
  const limited = f.issue(f.principals[0]!, { scopes: ["read"] });
  assert.equal((await f.api(path, limited.token, "alpha", "POST", binding)).status, 403);
  for (const body of [null, [], {}, { ...binding, projectId: null }, { ...binding, externalUserId: 23456 },
    { ...binding, installationId: "123456 " }, { ...binding, provider: "\udabc" }, { ...binding, subject: binding.subject + "\0" },
    { ...binding, subject: [binding.subject] }, { ...binding, id: "supplied" }, { ...binding, externalUserId: "9".repeat(129) }]) {
    assert.equal((await post(body)).status, 400);
  }
  for (const externalUserId of ["0", "00123", "-1", "9.0", "9007199254740992", "user"]) {
    assert.equal((await post({ ...binding, externalUserId })).status, 400);
  }
  assert.equal((await post({ ...binding, projectId: "beta" })).status, 403);
  assert.equal((await post({ ...binding, externalUserId: "9".repeat(4096) })).status, 413);
  const duplicate = await fetch(f.base + path, { method: "POST", headers: { authorization: "Bearer " + admin,
    "x-agat-project-id": "alpha", "content-type": "application/json" },
    body: '{"subj\\u0065ct":"other",' + JSON.stringify(binding).slice(1) });
  assert.equal(duplicate.status, 400);
  for (const suffix of ["/", "/nested/path"]) {
    assert.equal((await f.api(path + suffix, admin, "alpha", "GET")).status, 405);
    assert.equal((await f.api(path + suffix, admin, "alpha", "POST", binding)).status, 405);
  }
  const login = await f.api("/auth/local/login", undefined, "alpha", "POST", { token: admin }, { origin });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = (await login.json()).csrfToken;
  const list = (token: string) => f.api(path, undefined, "alpha", "GET", undefined, { cookie, "x-agat-csrf-token": token });
  assert.equal((await list("previous-tab")).status, 403);
  assert.deepEqual(await (await list(csrf)).json(), { bindings: [] });
  assert.equal((await post({ ...binding, externalUserId: "9007199254740991" })).status, 201);
  assert.equal((await post({ ...binding, provider: "other", externalUserId: "abc" })).status, 201);
}));

test("one project binding wins and an old deletion cannot remove its replacement", async () => fixture(async f => {
  const path = "/auth/channel-bindings";
  const token = f.keys[0]!.token;
  const subject = f.principals[0]!.subject;
  const alternate = f.owner.principal.subject;
  const values = { provider: "telegram", installationId: "123456", externalUserId: "23456", projectId: "alpha" };
  const add = (subject: string) => f.api(path, token, "alpha", "POST", { ...values, subject });
  const remove = (id: string, body?: unknown) => f.api(path + "/" + id, token, "alpha", "DELETE", body);
  const results = await Promise.all([add(subject), add(alternate)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const first = await results.find(r => r.status === 201)!.json();
  assert.match(await results.find(r => r.status === 409)!.text(), /Привязка уже существует/);
  assert.deepEqual(f.identities.listBindings("alpha"), [first]);
  assert.equal((await remove(first.id, {})).status, 400);
  assert.equal((await remove(first.id + "%00")).status, 404);
  assert.equal((await remove(first.id)).status, 204);
  const nextSubject = first.subject === subject ? alternate : subject;
  const next = await add(nextSubject);
  assert.equal(next.status, 201);
  const replacement = await next.json();
  assert.notEqual(replacement.id, first.id);
  assert.equal((await remove(first.id)).status, 404);
  assert.deepEqual(f.identities.listBindings("alpha"), [{ ...values, subject: nextSubject, id: replacement.id }]);
  const events = (await (await f.api("/auth/audit", f.owner.token)).json()).events;
  assert.deepEqual(events.filter((e: { type: string }) => e.type.startsWith("identity.binding."))
    .map((e: { type: string }) => e.type).sort(), ["identity.binding.created", "identity.binding.created", "identity.binding.deleted"]);
}));

test("channel binding operations see revocation between body validation and SQLite lock acquisition", async t => fixture(async f => {
  const { db } = f.store;
  const exec = db.exec.bind(db);
  let pending: { sql: string; revoke: () => void } | undefined;
  t.mock.method(db, "exec", (sql: string) => {
    if (pending?.sql === sql) {
      const { revoke } = pending;
      pending = undefined;
      revoke();
    }
    exec(sql);
  });
  const path = "/auth/channel-bindings";
  const binding = { provider: "telegram", installationId: "123456", externalUserId: "23456", projectId: "alpha", subject: f.principals[0]!.subject };
  const existing = f.identities.createBinding(binding);
  for (const method of ["POST", "DELETE", "GET"]) {
    const admin = f.issue(f.principals[0]!);
    pending = { sql: method === "GET" ? "BEGIN" : "BEGIN IMMEDIATE", revoke: () => f.identities.revokeCredential(admin.credential.id) };
    const result = await f.api(method === "DELETE" ? path + "/" + existing.id : path, admin.token, "alpha", method,
      method === "POST" ? { ...binding, externalUserId: "98765" } : undefined);
    assert.equal(pending, undefined, method);
    assert.equal(result.status, 401, method);
    assert.deepEqual(f.identities.listBindings("alpha"), [existing]);
  }
}));

function projectBot(): ChatConfig {
  return { enabled: true, telegram: { installation: "123456", project: "alpha",
    token: "123456:" + "t".repeat(32), secret: "s".repeat(32) } };
}

test("project admin manages only the configured bot even when the installation admin paused delivery", async () => fixture(async f => {
  const token = f.keys[0]!.token;
  const subset = f.issue(f.principals[0]!, { scopes: ["read"] }).token;
  const project = { installationId: "123456", projectId: "alpha" };
  const config = async (key: string, name = "alpha") => (await f.api("/chat/config", key, name)).json();
  assert.deepEqual((await config(token)).telegramBindingAdmin, project);
  assert.equal((await config(token)).telegramAdmin, undefined);
  assert.equal((await config(subset)).telegramBindingAdmin, undefined);
  assert.equal((await config(f.keys[1]!.token, "beta")).telegramBindingAdmin, undefined);
  assert.equal((await f.api("/chat/telegram/control", token, "alpha", "POST", {})).status, 403);
  const control = await f.api("/chat/telegram/control", f.owner.token, "alpha", "POST", {});
  assert.equal(control.status, 200);
  const { controlVersion } = await control.json();
  const disabled = await f.api("/chat/telegram/disable", f.owner.token, "alpha", "POST", { controlVersion, confirmClose: true });
  assert.equal(disabled.status, 200);
  const settings = await config(token);
  assert.equal(settings.telegram, null);
  assert.deepEqual(settings.telegramBindingAdmin, project);
  const path = "/auth/channel-bindings";
  const query = "?telegram=123456";
  const body = { ...project, subject: f.principals[0]!.subject, provider: "telegram", externalUserId: "23456" };
  const post = (value: unknown, target = query) => f.api(path + target, token, "alpha", "POST", value);
  for (const value of [{ ...body, provider: "callback" }, { ...body, installationId: "9876" }, { ...body, projectId: undefined }]) {
    assert.equal((await post(value)).status, 409);
  }
  assert.equal((await post({ ...body, installationId: "9876" }, "?telegram=9876")).status, 409);
  assert.equal((await f.api(path + query, f.keys[1]!.token, "beta")).status, 409);
  assert.equal((await f.api(path + query, subset, "alpha", "POST", body)).status, 403);
  const registered = await post(body);
  assert.equal(registered.status, 201);
  const { id } = await registered.json();
  const different = [
    f.identities.createBinding({ ...body, installationId: "9876" }),
    f.identities.createBinding({ ...body, provider: "callback" }),
    f.identities.createBinding({ ...body, subject: f.principals[1]!.subject, projectId: "beta" }),
  ];
  const list = await f.api(path + query, token, "alpha");
  assert.deepEqual(await list.json(), { ...project, bindings: [{ id, subject: body.subject, externalUserId: body.externalUserId }], next: null });
  const remove = (key: string, target = query) => f.api(path + "/" + key + target, token, "alpha", "DELETE");
  for (const other of different) assert.equal((await remove(other.id)).status, 404);
  assert.equal((await remove(id, "?telegram=9876")).status, 409);
  assert.equal((await remove(id, query + "&after=" + id)).status, 400);
  assert.equal((await remove(id)).status, 204);
  assert.deepEqual(f.identities.listBindings("alpha").map(item => item.id).sort(), different.slice(0, 2).map(item => item.id).sort());
  assert.deepEqual(f.identities.listBindings("beta"), [different[2]]);
  assert.equal((await config(token)).telegram, null);
}, projectBot()));

test("bot binding list checks the browser session and uses an exclusive cursor even after removal", async () => fixture(async f => {
  const path = "/auth/channel-bindings?";
  const query = "telegram=123456";
  const admin = f.keys[0]!.token;
  const login = await f.api("/auth/local/login", undefined, "alpha", "POST", { token: admin }, { origin });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await login.json();
  const list = (params: string, csrf?: string) => f.api(path + params, undefined, "alpha", "GET", undefined,
    { cookie, ...(csrf ? { "x-agat-csrf-token": csrf } : {}) });
  assert.equal((await list(query)).status, 403);
  assert.equal((await list(query, "stale")).status, 403);
  const subject = f.principals[0]!.subject;
  const items = Array.from({ length: 52 }, (_, index) => {
    const externalUserId = String(12345 + index);
    const { id } = f.identities.createBinding({ subject, externalUserId, provider: "telegram", installationId: "123456", projectId: "alpha" });
    return { id, externalUserId, subject };
  }).sort((a, b) => a.id < b.id ? -1 : 1);
  // A pre-index database keeps the same personal choices after the additive upgrade.
  f.store.db.exec("DROP INDEX idx_local_telegram_page");
  const restored = new LocalIdentityProvider(f.store.db, origin);
  assert.ok(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_local_telegram_page'").get());
  assert.deepEqual(restored.personalTelegramBindings("alpha", "123456", subject),
    items.map(({ id, externalUserId }) => ({ id, externalUserId })));
  assert.deepEqual(restored.personalTelegramBindings("alpha", "123456", f.owner.principal.subject), []);
  assert.deepEqual(restored.personalTelegramBindings("alpha", "654321", subject), []);
  const after = items[49]!.id;
  for (const params of ["telegram=", "telegram=0123", "after=" + after, query + "&other=x", query + "&" + query, query + "&after=",
    query + "&after=x", query + "&after=" + after + "&after=" + after]) {
    assert.equal((await list(params, csrfToken)).status, 400);
  }
  const first = await (await list(query, csrfToken)).json();
  assert.deepEqual(first.bindings, items.slice(0, 50));
  assert.equal(first.next, after);
  assert.equal(f.identities.deleteBinding(after, "alpha"), true);
  const last = await (await list(query + "&after=" + first.next, csrfToken)).json();
  assert.deepEqual(last.bindings, items.slice(50));
  assert.equal(last.next, null);
}, projectBot()));

test("failure to reconcile running jobs after a binding removal does not report a rejected command", async t => fixture(async f => {
  const binding = f.identities.createBinding({ subject: f.principals[0]!.subject, projectId: "alpha", provider: "telegram",
    installationId: "123456", externalUserId: "23456" });
  t.mock.method(f.store, "enforceRunIdentities", () => { throw new Error("synthetic failure"); });
  const result = await f.api("/auth/channel-bindings/" + binding.id + "?telegram=123456", f.keys[0]!.token, "alpha", "DELETE");
  assert.equal(result.status, 503);
  assert.match(await result.text(), /Привязка отозвана/);
  assert.deepEqual(f.identities.listBindings("alpha"), []);
}, projectBot()));
