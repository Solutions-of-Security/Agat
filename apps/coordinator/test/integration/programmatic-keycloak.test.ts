import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { AgatStore } from "../../src/database.js";
import { loadConfig } from "../../src/config.js";
import { createCoordinatorServer } from "../../src/server.js";
import type { AgatRole } from "../../src/auth.js";
import { approvalGraph, close, listen } from "../helpers/programmatic-access.js";
import { liveRoles, startKeycloak, type LiveIdentity } from "../helpers/live-keycloak.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const clientEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGAT_"))) as Record<string, string>;
const toolName = (operation: string) => `agat_${operation.replace(/[.-]/g, "_")}`;
const unauthorizedExit: Record<number, number> = { 401: 3, 403: 4, 404: 5 };
type Channel = "API" | "CLI" | "MCP";
type Json = Record<string, unknown>;
interface Invocation {
  operation: string;
  path: string;
  method?: string;
  id?: string;
  body?: Json;
  raw?: boolean;
}

async function connect(t: TestContext, channel: Channel, url: string, identity: LiveIdentity | null, project: string) {
  const flags = ["--url", url, "--project", project, ...(identity ? ["--token-file", identity.tokenFile] : [])];
  let mcp: Client | undefined;
  if (channel === "MCP") {
    const client = new Client({ name: "agat-live-keycloak", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [cli, "mcp", ...flags], env: clientEnv, stderr: "pipe" }));
    mcp = client;
  }

  async function cliCall(args: string[]) {
    return new Promise<{ exit: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(process.execPath, [cli, ...args, ...flags], { env: clientEnv, timeout: 15_000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(new Error("CLI did not return an exit code"));
        else resolve({ exit: error ? Number(error.code) : 0, stdout, stderr });
      });
    });
  }

  async function invoke(call: Invocation, expected: number): Promise<Json> {
    const { operation, path, method = "GET", id, body, raw } = call;
    const label = `${channel} ${identity?.username ?? "anonymous"} ${project} ${method} ${path}`;
    const args = { ...(id ? { id } : {}), ...(body ? { body } : {}) };
    if (channel === "API") {
      const response = await fetch(`${url}/api/v1${path}`, { method, headers: { "x-agat-project-id": project,
        ...(identity ? { authorization: `Bearer ${identity.accessToken}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}) },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, expected, label);
      return response.status === 204 ? {} : await response.json() as Json;
    }
    if (channel === "CLI") {
      const cliArgs = operation === "capabilities" ? ["capabilities"] : raw
        ? ["api", method, path, ...(body ? ["--data", JSON.stringify(body)] : [])]
        : ["call", operation, "--data", JSON.stringify(args)];
      const result = await cliCall(cliArgs);
      assert.equal(result.exit, expected < 400 ? 0 : unauthorizedExit[expected], label);
      if (expected >= 400) {
        assert.equal(result.stdout, "", label);
        assert.equal(JSON.parse(result.stderr).error.status, expected, label);
        return {};
      }
      return JSON.parse(result.stdout) as Json;
    }
    const result = await mcp!.callTool({ name: raw ? "agat_api" : toolName(operation),
      arguments: raw ? { method, path, ...(body ? { body } : {}) } : args });
    const payload = result.structuredContent as { result?: Json; error?: { status?: number } } | undefined;
    assert.equal(Boolean(result.isError), expected >= 400, label);
    if (expected >= 400) {
      assert.equal(payload?.error?.status, expected, label);
      return {};
    }
    assert.ok(payload?.result, label);
    return payload.result;
  }

  async function discovery() {
    if (mcp) return (await mcp.listTools()).tools.map(({ name }) => name);
    const result = await invoke({ operation: "capabilities", path: "/capabilities" }, 200);
    assert.equal(result.subject, identity?.subject);
    assert.equal(result.projectId, project);
    return (result.operations as Array<{ name: string }>).map(({ name }) => name);
  }

  return { invoke, discovery };
}

const permissions = {
  "runs.create": ["admin", "designer", "operator"],
  "processes.start": ["admin", "designer", "operator"],
  "agents.create": ["admin", "designer"],
  "approvals.decide": ["admin", "operator"],
  "knowledge.export": ["admin", "designer", "auditor"],
  "scheduler.update": ["admin"],
  "projects.create": ["admin"],
} satisfies Record<string, AgatRole[]>;
const permits = (role: AgatRole, operation: keyof typeof permissions) => (permissions[operation] as AgatRole[]).includes(role);
const channels = ["API", "CLI", "MCP"] as const;
const runGet = (id: string): Invocation => ({ operation: "runs.get", path: `/runs/${id}`, id });
const runList: Invocation = { operation: "runs.list", path: "/runs" };

test("Agat CLI, MCP and API use real Keycloak roles and project claims", { timeout: 240_000 }, async (t) => {
  const keycloak = await startKeycloak(t);
  const identities = new Map(await Promise.all(liveRoles.map(async (role) => [role, await keycloak.login(`test-${role}`)] as const)));
  const betaViewer = await keycloak.login("test-beta-viewer");
  const noRole = await keycloak.login("test-no-role");
  const unrelated = await keycloak.login("test-viewer", "unrelated-e2e-client");
  assert.equal(new Set([...identities.values(), betaViewer, noRole].map(({ subject }) => subject)).size, 7);

  const store = new AgatStore(":memory:", { seedDemo: false });
  const server = createCoordinatorServer({ ...loadConfig(), authMode: "oidc", deploymentProfile: "lite", oidcEnabled: true, oidcIssuer: keycloak.issuer, oidcJwksUrl: keycloak.jwksUrl,
    oidcClientId: "agat-web", adminToken: "", serveWeb: false, mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false,
    localWorkerLauncherEnabled: false }, store);
  t.after(async () => { await close(server); store.close(); });
  const url = await listen(server);
  const agentBody = { role: "Writer", systemPrompt: "Write a test result", model: null };
  function seed(project: string) {
    store.createProject({ id: project, name: `Project ${project}` });
    const agent = store.createAgent({ ...agentBody, name: `${project} agent` }, project);
    const run = store.createRun({ name: `${project} run`, input: `${project} input`, agentIds: [String(agent.id)] }, project);
    const process = store.createProcess({ name: `${project} review`, graph: approvalGraph }, project);
    store.publishProcess(String(process.id), project);
    store.createKnowledgeCollection({ name: `${project} collection`, embeddingModel: "embeddinggemma:latest" }, project);
    return { agentId: String(agent.id), runId: run.id, processId: String(process.id) };
  }
  const alpha = seed("alpha");
  const beta = seed("beta");
  const betaInstance = store.startProcess(beta.processId, { input: "beta review" }, "beta")!;
  function approvalId(instance: Json, project: string) {
    const approvals = store.getOverview(project).approvals as Array<{ runId: string; stageId: string }>;
    const approval = approvals.find(({ runId }) => runId === instance.runId);
    assert.ok(approval?.stageId);
    return approval.stageId;
  }
  const betaApproval = approvalId(betaInstance, "beta");
  const advertised = new Map<AgatRole, string[]>();

  for (const role of liveRoles) {
    const identity = identities.get(role)!;
    for (const channel of channels) {
      await t.test(`${channel} ${role}: identity, catalog, permissions and project scope`, async (row) => {
        const actor = await connect(row, channel, url, identity, "alpha");
        const me = await actor.invoke({ operation: "identity.get", path: "/auth/me" }, 200);
        assert.equal(me.subject, identity.subject);
        assert.equal(me.username, identity.username);
        assert.deepEqual(me.roles, [role]);
        assert.deepEqual(me.projectIds, ["alpha"]);
        assert.equal(me.activeProjectId, "alpha");
        assert.equal(me.local, false);
        const names = await actor.discovery();
        if (channel === "API") advertised.set(role, [...names].sort());
        if (channel === "CLI") assert.deepEqual([...names].sort(), advertised.get(role));
        if (channel === "MCP") assert.deepEqual([...names].sort(), [...advertised.get(role)!.map(toolName), "agat_api"].sort());
        const exportSpec = channel === "API" ? await actor.invoke({ operation: "openapi", path: "/openapi.json" }, 200) : null;
        const documented = exportSpec ? new Set(Object.values(exportSpec.paths as Record<string, Record<string, { operationId: string }>>)
          .flatMap((methods) => Object.values(methods).map(({ operationId }) => operationId))) : undefined;
        if (documented) assert.deepEqual([...documented].sort(), advertised.get(role));
        for (const operation of Object.keys(permissions) as Array<keyof typeof permissions>) {
          assert.equal(names.includes(channel === "MCP" ? toolName(operation) : operation), permits(role, operation), operation);
        }

        assert.equal((await actor.invoke(runGet(alpha.runId), 200)).id, alpha.runId);
        const runs = await actor.invoke(runList, 200);
        assert.ok((runs.runs as Json[]).some(({ id }) => id === alpha.runId));
        assert.ok(!(runs.runs as Json[]).some(({ id }) => id === beta.runId));
        assert.ok(!JSON.stringify(runs).includes("beta input"));
        await actor.invoke(runGet(beta.runId), 404);
        await actor.invoke({ operation: "processes.get", path: `/processes/${beta.processId}`, id: beta.processId }, 404);
        await actor.invoke({ operation: "instances.get", path: `/process-instances/${betaInstance.id}`, id: String(betaInstance.id) }, 404);
        const approvals = await actor.invoke({ operation: "approvals.list", path: "/approvals" }, 200);
        assert.ok(!(approvals.approvals as Json[]).some(({ stageId }) => stageId === betaApproval));

        const suffix = `${channel}-${role}`;
        const perform = async (call: Invocation & { operation: keyof typeof permissions }, success: number) =>
          actor.invoke(call, permits(role, call.operation) ? success : 403);
        const runCall = { operation: "runs.create", path: "/runs", method: "POST", body: {
          name: `Run ${suffix}`, input: "Keycloak test input", agentIds: [alpha.agentId] } } as const;
        const created = await perform(runCall, 201);
        if (permits(role, runCall.operation)) assert.equal(store.getRun(String(created.id), "alpha")?.input, "Keycloak test input");
        else {
          if (channel !== "API") await actor.invoke({ ...runCall, raw: true }, 403);
          assert.ok(!(store.getOverview("alpha").runs as Json[]).some(({ name }) => name === runCall.body.name));
        }
        const newAgent = await perform({ operation: "agents.create", path: "/agents", method: "POST", body: { ...agentBody, name: `Agent ${suffix}` } }, 201);
        if (permits(role, "agents.create")) assert.ok(newAgent.id);
        const instance = await perform({ operation: "processes.start", path: `/processes/${alpha.processId}/start`, method: "POST",
          id: alpha.processId, body: { input: `Review ${suffix}` } }, 201);
        const pending = permits(role, "processes.start") ? instance : store.startProcess(alpha.processId, { input: `Review ${suffix}` }, "alpha")!;
        assert.equal(pending.status, "waiting_approval");
        const decision = approvalId(pending, "alpha");
        await perform({ operation: "approvals.decide", path: `/approvals/${decision}`, method: "POST", id: decision, body: { decision: "approve" } }, 204);
        const approved = permits(role, "approvals.decide");
        assert.equal(store.getProcessInstance(String(pending.id), "alpha")?.status, approved ? "completed" : "waiting_approval");
        const event = store.listEvents(0, 500, "alpha").find(({ type, data }) => type === "approval.decision.recorded" && data?.stageId === decision);
        if (approved) assert.equal(event?.data?.actorSubject, identity.subject);
        else assert.equal(event, undefined);
        const archive = await perform({ operation: "knowledge.export", path: "/knowledge/export" }, 200);
        if (permits(role, "knowledge.export")) {
          assert.match(JSON.stringify(archive), /alpha collection/);
          assert.ok(!JSON.stringify(archive).includes("beta collection"));
        }
        const policySetting = { operation: "data-policy", path: "/settings/data-policy", raw: true };
        const before = await actor.invoke(policySetting, 200);
        assert.equal(before.enabled, false);
        const setPolicy = (enabled: boolean) => actor.invoke({ ...policySetting, method: "PUT", body: { enabled } }, role === "admin" ? 200 : 403);
        await setPolicy(true);
        assert.equal(store.getDataPolicySettings().enabled, role === "admin");
        if (role === "admin") await setPolicy(false);
        await perform({ operation: "scheduler.update", path: "/settings/scheduler", method: "PATCH", body: { mode: "sequential" } }, 200);
        const projectId = `created-${suffix.toLowerCase()}`;
        await perform({ operation: "projects.create", path: "/projects", method: "POST", body: { name: projectId, id: projectId } }, 201);
        assert.equal(store.listProjects().some(({ id }) => id === projectId), role === "admin");
        if (permits(role, "runs.create")) {
          await actor.invoke({ operation: "runs.cancel", path: `/runs/${beta.runId}/cancel`, id: beta.runId, method: "POST" }, 404);
          await actor.invoke({ operation: "processes.start", path: `/processes/${beta.processId}/start`, id: beta.processId,
            method: "POST", body: { input: "Foreign review" } }, 404);
        }
        if (approved) await actor.invoke({ operation: "approvals.decide", path: `/approvals/${betaApproval}`, id: betaApproval,
          method: "POST", body: { decision: "approve" } }, 404);

        const otherProject = await connect(row, channel, url, identity, "beta");
        const cross = await otherProject.invoke(runList, role === "admin" ? 200 : 403);
        if (role === "admin") {
          assert.ok((cross.runs as Json[]).some(({ id }) => id === beta.runId));
          assert.ok(!(cross.runs as Json[]).some(({ id }) => id === alpha.runId));
        }
      });
    }
  }
  for (const channel of channels) {
    await t.test(`${channel}: beta membership, missing token, missing role and unrelated client`, async (row) => {
      const betaActor = await connect(row, channel, url, betaViewer, "beta");
      assert.equal((await betaActor.invoke(runGet(beta.runId), 200)).id, beta.runId);
      await betaActor.invoke(runGet(alpha.runId), 404);
      await (await connect(row, channel, url, betaViewer, "alpha")).invoke(runList, 403);
      await (await connect(row, channel, url, null, "alpha")).invoke(runList, 401);
      await (await connect(row, channel, url, noRole, "alpha")).invoke(runList, 403);
      await (await connect(row, channel, url, unrelated, "alpha")).invoke(runList, 401);
    });
  }
  assert.notEqual(store.getRun(beta.runId, "beta")?.status, "cancelled");
  assert.equal(store.getProcessInstance(String(betaInstance.id), "beta")?.status, "waiting_approval");
});
