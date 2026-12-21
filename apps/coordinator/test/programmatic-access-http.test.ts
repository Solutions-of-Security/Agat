import assert from "node:assert/strict";
import test from "node:test";
import { AgatApiClient, AgatApiError } from "../src/api-client.js";
import { AgatStore } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { close, listen, programmaticFixture } from "./helpers/programmatic-access.js";
import type { AgatRole } from "../src/auth.js";

test("machine API enforces all five roles at the backend, including direct calls and forged role/admin headers", async (t) => {
  const f = await programmaticFixture(); t.after(() => f.cleanup());
  const roles: AgatRole[] = ["admin", "designer", "operator", "viewer", "auditor"];
  for (const role of roles) {
    const access = f.token(role);
    const read = await f.api(access, "/capabilities");
    assert.equal(read.status, 200);
    const capability = await read.json() as { projectId: string; subject: string; operations: Array<{ name: string }> };
    assert.equal(capability.projectId, "alpha");
    assert.equal(capability.subject, `subject-${role}`);
    const names = new Set(capability.operations.map((item) => item.name));
    const execute = ["admin", "designer", "operator"].includes(role);
    const design = ["admin", "designer"].includes(role);
    const approve = ["admin", "operator"].includes(role);
    assert.equal(names.has("runs.create"), execute, role);
    assert.equal(names.has("processes.start"), execute, role);
    assert.equal(names.has("agents.create"), design, role);
    assert.equal(names.has("approvals.decide"), approve, role);
    assert.equal(names.has("scheduler.update"), role === "admin", role);
    assert.equal(names.has("knowledge.export"), ["admin", "designer", "auditor"].includes(role), role);
    assert.ok(names.has("runs.get"), role);
    const spec = await (await f.api(access, "/openapi.json")).json() as { openapi: string; paths: Record<string, Record<string, unknown>> };
    assert.equal(spec.openapi, "3.1.0");
    assert.ok(spec.paths["/runs/{id}"]?.get);
    assert.equal(Boolean(spec.paths["/runs"]?.post), execute);
    assert.equal(names.has("processes.update"), design, role);
    assert.equal(names.has("processes.publish"), design, role);
    type Write = { requestBody: { required: boolean; content: { "application/json": { schema: {
      required: string[]; properties: { expectedDraftRevision: { pattern: string } };
    } } } } };
    const publish = spec.paths["/processes/{id}/publish"]?.post as Write | undefined;
    const save = spec.paths["/processes/{id}"]?.patch as Write | undefined;
    assert.equal(Boolean(publish), design);
    assert.equal(Boolean(save), design);
    if (design) {
      assert.equal(save?.requestBody.required, true);
      assert.equal(publish?.requestBody.required, false);
      assert.deepEqual(publish?.requestBody.content["application/json"].schema.required, ["expectedDraftRevision"]);
      assert.equal(save?.requestBody.content["application/json"].schema.properties.expectedDraftRevision.pattern, "^[0-9a-f]{64}$");
    }
    assert.equal(JSON.stringify(spec).includes(access), false);
    assert.equal((await f.api(access, "/runs", "POST", { name: `Task ${role}`, input: "Test", agentIds: [f.agentId] })).status, execute ? 201 : 403, role);
    assert.equal((await f.api(access, "/agents", "POST", { name: `Agent ${role}`, role: "Writer", systemPrompt: "Write", model: null })).status, design ? 201 : 403, role);
    assert.equal((await f.api(access, "/settings/scheduler", "PATCH", { mode: "sequential" })).status, role === "admin" ? 200 : 403, role);
    assert.equal((await f.api(access, "/approvals/missing", "POST", { decision: "approve" })).status, approve ? 404 : 403, role);
    assert.equal((await f.api(access, "/mcp/tool-calls/missing/decision", "POST", { decision: "approve" })).status, approve ? 404 : 403, role);
    assert.equal((await f.api(access, "/knowledge/export")).status, ["admin", "designer", "auditor"].includes(role) ? 200 : 403, role);
    assert.equal((await f.api(access, "/mcp/tool-calls/missing/workspace-evidence")).status,
      ["admin", "designer", "auditor"].includes(role) ? 404 : 403, role);
  }
});

test("machine API rejects invalid identity and cross-project reads, starts, cancellation and discovery", async (t) => {
  const f = await programmaticFixture(); t.after(() => f.cleanup());
  assert.equal((await f.api(null, "/capabilities")).status, 401);
  assert.equal((await f.api("not-a-jwt", "/capabilities")).status, 401);
  assert.equal((await f.api(f.token(null), "/capabilities")).status, 403);
  assert.equal((await f.api(f.token("operator", { exp: 1 }), "/runs")).status, 401);
  assert.equal((await f.api(f.token("operator", { aud: "other-client" }), "/capabilities")).status, 401);
  for (const role of ["designer", "operator", "viewer", "auditor"] as const) {
    for (const resource of [`/runs/${f.foreignRunId}`, `/processes/${f.foreignProcessId}`, `/process-instances/${f.foreignInstanceId}`]) {
      assert.equal((await f.api(f.token(role), resource)).status, 404, `${role} ${resource}`);
    }
    assert.equal((await f.api(f.token(role), "/capabilities", "GET", undefined, "beta")).status, 403);
    const runs = await (await f.api(f.token(role), "/runs")).json();
    const approvals = await (await f.api(f.token(role), "/approvals")).json();
    assert.equal(JSON.stringify({ runs, approvals }).includes("Private beta"), false);
  }
  const operator = f.token("operator");
  assert.equal((await f.api(operator, `/runs/${f.foreignRunId}/cancel`, "POST")).status, 404);
  assert.equal((await f.api(operator, `/processes/${f.foreignProcessId}/start`, "POST", { input: "Test" })).status, 404);
  assert.notEqual(f.store.getRun(f.foreignRunId, "beta")?.status, "cancelled");
  const client = new AgatApiClient({ url: f.url, projectId: "alpha", accessToken: operator });
  for (const path of ["/artifacts/missing/decisions?beforeRevision=1", "/report-rework-tasks/missing"]) {
    await assert.rejects(client.request("GET", path), (error: unknown) => error instanceof AgatApiError && error.status === 404);
  }
  await assert.rejects(client.request("GET", "/artifacts/missing/download"), (error: unknown) =>
    error instanceof AgatApiError && error.code === "USAGE");
  const instance = await client.call("processes.start", { id: f.processId, body: { input: "Review me" } }) as { id: string; status: string };
  assert.equal(instance.status, "waiting_approval");
  const pending = await client.call("approvals.list") as { approvals: Array<{ stageId: string }> };
  assert.equal(pending.approvals.length, 1);
  assert.deepEqual(await client.call("approvals.decide", { id: pending.approvals[0]!.stageId, body: { decision: "approve", comment: "Checked through API" } }), { ok: true });
  assert.equal((await client.call("instances.get", { id: instance.id }) as { status: string }).status, "completed");
  const event = f.store.listEvents(0, 100, "alpha").find((item) => item.type === "approval.decision.recorded");
  assert.equal(event?.data?.actorSubject, "subject-operator");
  await assert.rejects(() => client.call("runs.get", { id: f.foreignRunId, projectId: "beta" }), (error: unknown) => error instanceof AgatApiError && error.code === "USAGE");
});

test("legacy protected discovery requires the existing admin token without changing local dashboard read behavior", async (t) => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const server = createCoordinatorServer({ ...loadConfig(), authMode: "legacy", deploymentProfile: "single-user", oidcEnabled: false, adminToken: "legacy-machine-test", serveWeb: false,
    mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false }, store);
  t.after(async () => { await close(server); store.close(); });
  const url = await listen(server);
  assert.equal((await fetch(`${url}/api/v1/capabilities`)).status, 401);
  const client = new AgatApiClient({ url, adminToken: "legacy-machine-test" });
  assert.equal((await client.capabilities()).operations.some((item) => item.name === "scheduler.update"), true);
  assert.equal((await fetch(`${url}/api/v1/agents`)).status, 200);
});

test("local bearer discovery and direct calls enforce credential scopes as well as project and role", async (t) => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const provider = new LocalIdentityProvider(store.db);
  provider.bootstrap("owner");
  store.createProject({ id: "alpha", name: "Alpha" });
  const agent = store.createAgent({ name: "Test agent", role: "Writer", systemPrompt: "Write", model: null }, "alpha");
  const principal = provider.createPrincipal({ kind: "service", username: "designer-reader", roles: ["designer"], projectIds: ["alpha"] });
  const { token } = provider.issueCredential(principal.subject, {
    purpose: "api", application: "machine-access-test", label: "Read only", roles: ["designer"],
    projectIds: ["alpha"], scopes: ["read"], expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const server = createCoordinatorServer({
    ...loadConfig(), authMode: "local", deploymentProfile: "lite", oidcEnabled: false, localAuthOrigin: "http://127.0.0.1:8787",
    host: "127.0.0.1", serveWeb: false, mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false,
  }, store);
  t.after(async () => { await close(server); store.close(); });
  const url = await listen(server);
  const client = new AgatApiClient({ url, projectId: "alpha", accessToken: token });
  const capabilities = await client.capabilities();
  assert.equal(capabilities.subject, principal.subject);
  const names = new Set(capabilities.operations.map(({ name }) => name));
  assert.ok(names.has("runs.list"));
  assert.equal(names.has("runs.create"), false);
  assert.equal(names.has("agents.create"), false);
  const sanitization = { files: [{ name: "source.txt", content: "person@example.org" }] };
  await assert.rejects(() => client.request("POST", "/data/sanitize", sanitization), (error: unknown) =>
    error instanceof AgatApiError && error.status === 403);
  assert.deepEqual(await client.call("runs.list"), { runs: [] });
  await assert.rejects(() => client.request("POST", "/agents", { name: "Denied" }), (error: unknown) =>
    error instanceof AgatApiError && error.status === 403);
  const spec = await client.request("GET", "/openapi.json") as { security: unknown; paths: Record<string, Record<string, unknown>> };
  assert.deepEqual(spec.security, [{ localBearer: [] }]);
  assert.equal(spec.paths["/agents"]?.post, undefined);
  await assert.rejects(() => new AgatApiClient({ url, accessToken: token }).capabilities(), (error: unknown) =>
    error instanceof AgatApiError && error.status === 403);
  const executeOnly = provider.issueCredential(principal.subject, {
    purpose: "api", application: "machine-access-test", label: "Run only", roles: ["designer"],
    projectIds: ["alpha"], scopes: ["run"], expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const runner = new AgatApiClient({ url, projectId: "alpha", accessToken: executeOnly.token });
  const runNames = new Set((await runner.capabilities()).operations.map(({ name }) => name));
  assert.ok(runNames.has("runs.create"));
  assert.ok(runNames.has("instances.cancel"));
  assert.ok(runNames.has("knowledge.save-memory"));
  const sanitized = await runner.request("POST", "/data/sanitize", sanitization) as { files: { content: string }[] };
  assert.doesNotMatch(sanitized.files[0]!.content, /person@example.org/);
  assert.equal(runNames.has("runs.list"), false);
  const job = await runner.call("runs.create", { body: { name: "Allowed", input: "Run", agentIds: [String(agent.id)] } }) as { id: string };
  assert.equal(store.getRun(job.id, "alpha")?.input, "Run");
  await assert.rejects(() => runner.request("GET", "/runs"), (error: unknown) =>
    error instanceof AgatApiError && error.status === 403);
});
