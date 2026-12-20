import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { AgatStore } from "../src/database.js";
import { deploymentSnapshot, deploymentPreflight } from "../src/deployment.js";
import { loadConfig } from "../src/config.js";
import { McpGateway, normalizeMcpServerInput } from "../src/mcp.js";
import { checkedWorkspaceEvidence, managedTools, workspaceEvidence } from "../src/managed-stdio.js";
import { encryptCredential } from "../src/credentials.js";
import { sandboxSummary, type SandboxExecution, type SandboxExecutor } from "../src/sandbox.js";
import { CoordinatorTelemetry } from "../src/telemetry.js";
import type { CreateMcpServerInput } from "../src/types.js";

const commit = "d".repeat(40);
const patch = "--- a/demo.py\n+++ b/demo.py\n@@ -1 +1 @@\n-a\n+b\n";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const evidence = {
  contract: "agat.git-workspace.v1", operation: "verify", repository: "demo", baseCommit: commit,
  command: ["/usr/local/bin/python", "-B", "-s", "-S", "test.py"], cwd: ".", python: "3.13",
  passed: true, exitCode: 0, timedOut: false, truncated: false, stdout: "", stderr: "",
  patch, patchSha256: sha(patch), changes: { "demo.py": { beforeSha256: sha("a\n"), afterSha256: sha("b\n") } },
};
const args = { baseCommit: commit, edits: [{ path: "demo.py", beforeSha256: sha("a\n"), text: "b\n" }] };
const textResult = (data: object, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(data) }], isError });
const image = "registry.example/fixture@sha256:" + "a".repeat(64);

function profile(name = "verify"): CreateMcpServerInput {
  return {
    name: "git " + name, namespace: "dev_" + name, transport: "container", defaultPolicy: "approval",
    sandbox: {
      image, command: ["/opt/agat/stdio-bridge", "2025-11-25", "/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"],
      tool: {
        name, annotations: name === "inspect" ? { readOnlyHint: true } : {},
        inputSchema: {
          type: "object", additionalProperties: false, required: ["baseCommit"],
          properties: { baseCommit: { type: "string", const: commit }, edits: { type: "array" } },
        },
      },
    },
  };
}

function fixture(t: TestContext, run?: (request: SandboxExecution) => unknown, badHandshake = false, directCall = true) {
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "test-only" });
  t.after(() => store.close());
  const executions: SandboxExecution[] = [];
  const sandbox: SandboxExecutor = {
    snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "isolated", wasiImage: "test",
      runtimeClass: "gvisor", networkPolicyEnforced: true }),
    execute: async (request) => {
      request.assertAllowed();
      assert.equal(request.credential, null);
      if (request.arguments.mode === "catalog") return { protocolVersion: badHandshake ? "other" : "2025-11-25",
        profile: request.profile.profileSha256, verified: true, ...(directCall && { directCall }) };
      executions.push(request);
      return run ? run(request) : textResult(evidence);
    },
  };
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "fixture", exporterEndpoint: "" });
  const gateway = new McpGateway(store, telemetry, {
    enabled: true, requestTimeoutSeconds: 10, maxResponseBytes: 1_000_000, approvalTtlSeconds: 300,
  }, undefined, sandbox);
  function lease() {
    const nodeId = store.registerNode({ name: "test", enrollmentToken: "", platform: "test", models: ["test-model"] }).id;
    store.createRun({ name: "check", input: "check patch", agentIds: ["collector"], approvalRequired: false });
    const job = store.leaseNext(nodeId);
    assert.ok(job);
    return { nodeId, leaseId: job.leaseId, publicName: "dev_verify__verify", clientCallId: "verify-1", arguments: args };
  }
  return { store, gateway, sandbox, executions, lease };
}

test("managed stdio never registers secrets, egress or an unpinned command", () => {
  const input = profile();
  const sandbox = input.sandbox!;
  assert.throws(() => normalizeMcpServerInput({ ...input, credentialId: "not-allowed" }), /credentials/);
  assert.throws(() => normalizeMcpServerInput({ ...input, sandbox: { ...sandbox, egress: [{ip: "93.184.216.34", port: 443}] } }), /сетевого/);
  assert.throws(() => normalizeMcpServerInput({ ...input, sandbox: { ...sandbox, command: ["/opt/agat/stdio-bridge", "old", "/bin/tool"] } }), /протокол/);
  assert.throws(() => normalizeMcpServerInput({ ...input, sandbox: { ...sandbox, image: "repo:latest" } }), /digest/);
  assert.deepEqual(normalizeMcpServerInput(input).catalog, []);
});

test("probe, project-scoped readiness, approval, deduplication and encrypted evidence", async (t) => {
  const { store, gateway, sandbox, executions, lease } = fixture(t);
  for (const name of ["inspect", "verify"]) await gateway.createServer(profile(name), "default");
  assert.deepEqual(managedTools(gateway.listServers("default")), { stdio: true, workspace: false });
  const diff = await gateway.createServer(profile("diff"), "default");
  const capabilities = managedTools(gateway.listServers("default"));
  assert.deepEqual(capabilities, { stdio: true, workspace: true });
  assert.equal(deploymentPreflight(deploymentSnapshot({ ...loadConfig(), mcpEnabled: true, authMode: "legacy",
    deploymentProfile: "single-user", oidcEnabled: false }, { runtime: { mode: "database", connected: true },
    sandbox: sandbox.snapshot(), managedTools: capabilities }), ["workspace", "stdio"]).allowed, true);
  gateway.setToolPolicy(String(diff.id), "diff", "deny", "default");
  assert.equal(managedTools(gateway.listServers("default")).workspace, false);
  const request = lease();
  const pending = await gateway.callLeaseTool(request);
  assert.equal(pending.status, "waiting_approval");
  assert.equal(executions.length, 0);
  assert.equal((await gateway.decideCall(pending.callId, "approve", "default", "operator")).status, "completed");
  assert.equal((await gateway.callLeaseTool(request)).callId, pending.callId);
  assert.equal(executions.length, 1);
  assert.deepEqual(executions[0]!.arguments.arguments, args);
  assert.deepEqual(store.developerWorkspaceEvidence(pending.callId, "default")?.evidence, evidence);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "another"), null);
  const row = store.db.prepare("SELECT result_blob FROM mcp_tool_calls WHERE id = ?").get(pending.callId);
  assert.ok(row && !String(row.result_blob).includes("demo.py"));
  // Changing the live catalog does not change or remove the historical receipt.
  const verifier = gateway.listServers("default").find(s => s.namespace === "dev_verify")!;
  gateway.updateServer(String(verifier.id), { enabled: false }, "default");
  assert.deepEqual(store.developerWorkspaceEvidence(pending.callId, "default")?.evidence, evidence);
  assert.deepEqual(gateway.getLeaseCall(request.nodeId, request.leaseId, pending.callId)?.result, textResult(evidence));
});

test("an ordinary OCI tool called verify cannot mint a workspace receipt through its payload", async t => {
  const { gateway, store, lease } = fixture(t, req => ({
    ...textResult(evidence), workspaceCallId: req.callId, workspaceProfile: req.profile.profileSha256,
  }));
  const input = profile();
  await gateway.createServer({ ...input, sandbox: { ...input.sandbox!, command: ["/opt/demo/verify"] } }, "default");
  const pending = await gateway.callLeaseTool(lease());
  const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(result.status, "completed");
  assert.deepEqual(workspaceEvidence(result.result), evidence);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
});

test("workspace receipt requires unique edits and binds every path to both hashes", () => {
  const extra = { ...evidence, changes: { ...evidence.changes, "unrequested.py": evidence.changes["demo.py"] } };
  assert.throws(() => checkedWorkspaceEvidence(textResult(extra), { ...args, edits: [...args.edits, ...args.edits] }));
  assert.throws(() => checkedWorkspaceEvidence(textResult(evidence), { ...args, baseCommit: "0".repeat(40) }));
  assert.throws(() => checkedWorkspaceEvidence(textResult(evidence), { ...args, edits: [{ ...args.edits[0], text: "other\n" }] }));
});

test("a lost completion or failure cannot emit a terminal event after cancellation", async t => {
  const { gateway, store, lease } = fixture(t);
  await gateway.createServer(profile(), "default");
  const request = lease();
  const pending = await gateway.callLeaseTool(request);
  assert.ok(store.approveMcpToolCall(pending.callId, "default", "operator", 60)?.execution);
  assert.equal(gateway.cancelLeaseCall(request.nodeId, request.leaseId, pending.callId)?.status, "expired");
  assert.throws(() => store.completeMcpToolCall(pending.callId, textResult(evidence)), /не найден/);
  store.failMcpToolCall(pending.callId, "late");
  assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE type IN ('mcp.call.failed','mcp.call.completed')").get()?.n, 0);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
});

test("a failed handshake publishes no tools and wrong input never reaches the executor", async (t) => {
  const bad = fixture(t, undefined, true);
  const failed = await bad.gateway.createServer(profile(), "default");
  assert.deepEqual(failed.tools, []);
  assert.match(String(failed.lastError), /не подтвердил/);
  const { gateway, executions, lease } = fixture(t);
  await gateway.createServer(profile(), "default");
  const pending = await gateway.callLeaseTool({ ...lease(), arguments: { ...args, command: "not allowed" } });
  const blocked = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(blocked.status, "failed");
  assert.equal(executions.length, 0);
});

test("an STDIO write can have run when access is revoked after the job starts", async t => {
  const { gateway, store, lease, executions } = fixture(t, () => {
    store.updateMcpServer(id, { enabled: false });
    return textResult(evidence);
  });
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const runId = store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName)!.runId;
  const pending = await gateway.callLeaseTool(request);
  const result = await gateway.decideCall(pending.callId, "approve", "default", "reviewer");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /неизвестен/);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
  assert.equal(executions.length, 1);
  assert.equal(store.listRunMcpActions(runId, "default")!.actions[0]!.outcome, "unknown");
  assert.equal(store.failLease(request.nodeId, request.leaseId, "worker stopped").retrying, false);
});

test("a changed image invalidates approval, cancellation prevents late completion and replay", async (t) => {
  const { gateway, lease, executions, store } = fixture(t, (req) => {
    assert.equal(gateway.cancelLeaseCall(nextRequest.nodeId, nextRequest.leaseId, req.callId)?.status, "expired");
    return textResult(evidence);
  });
  const server = await gateway.createServer(profile(), "default");
  const request = lease();
  const old = await gateway.callLeaseTool(request);
  gateway.updateServer(String(server.id), { sandbox: { ...profile().sandbox!, image: image.replace(/a{64}$/, "b".repeat(64)) } }, "default");
  assert.deepEqual(gateway.listServers("default")[0]!.tools, []);
  await gateway.syncServer(String(server.id), "default");
  assert.equal((await gateway.decideCall(old.callId, "approve", "default", "operator")).status, "rejected");
  await assert.rejects(gateway.callLeaseTool({ ...request, clientCallId: "verify-2" }), /не разрешён/);
  store.completeLease(request.nodeId, request.leaseId, "Образ изменён");
  const nextRequest = { ...lease(), clientCallId: "verify-2" };
  const next = await gateway.callLeaseTool(nextRequest);
  assert.equal((await gateway.decideCall(next.callId, "approve", "default", "operator")).status, "expired");
  assert.equal((await gateway.callLeaseTool(nextRequest)).status, "expired");
  assert.equal(store.developerWorkspaceEvidence(next.callId, "default"), null);
  assert.equal(executions.length, 1);
});

test("failed tests, absent evidence and invalid hashes cannot produce a passing report", () => {
  assert.equal(workspaceEvidence(textResult({ ...evidence, exitCode: 1 })), null);
  assert.equal(workspaceEvidence(textResult({ ...evidence, patch: patch + "extra" })), null);
  assert.equal(workspaceEvidence(textResult({ ...evidence, timedOut: true })), null);
  assert.equal(workspaceEvidence(textResult({ ...evidence, passed: false, exitCode: 1 }, true))?.passed, false);
  assert.equal(workspaceEvidence({}), null);
});

test("managed STDIO requires a direct-call probe for the pinned profile before publishing a tool", async t => {
  const legacy = fixture(t, undefined, false, false);
  const failed = await legacy.gateway.createServer(profile(), "default");
  assert.deepEqual(failed.tools, []);
  assert.match(String(failed.lastError), /Обновите образ/);

  const { gateway, store, lease, executions } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const allowed = () => store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName);
  const connection = () => store.getMcpServerConnection(id)!;
  const connector = store.listMcpServers()[0]!.connector as Record<string, unknown>;
  assert.equal(connector.version, "agat.mcp.v1");
  assert.equal(connector.adapter, "stdio");
  assert.equal(connector.credentials, "none");
  assert.equal(connector.protocol, "2025-11-25");
  assert.equal(connector.healthCheck, "stdio-probe");
  assert.equal(connector.cancelRunning, "request-stop");
  const fingerprint = connection().sandbox!.profileSha256;
  assert.equal(connection().catalog[0].verifiedStdioProfile, fingerprint);
  const row = store.db.prepare("SELECT catalog_json FROM mcp_servers WHERE id = ?").get(id)!;
  for (const probe of [undefined, "legacy", "b".repeat(64)]) {
    assert.ok(allowed());
    const entries = JSON.parse(String(row.catalog_json));
    entries[0].verifiedStdioProfile = probe;
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(JSON.stringify(entries), id);
    assert.equal(allowed(), null);
    assert.deepEqual(connection().catalog, []);
    const servers = gateway.listServers("default");
    assert.equal(managedTools(servers).stdio, false);
    assert.equal(servers[0].lastSyncAt, null);
    assert.equal(servers[0].catalogExpiresAt, null);
    assert.deepEqual(store.updateMcpServer(id, { name: "Updated" })!.tools, []);
    await gateway.syncServer(id);
    assert.equal(connection().catalog[0].verifiedStdioProfile, fingerprint);
    assert.ok(store.listMcpServers()[0].lastSyncAt);
    assert.ok(allowed());
  }
  assert.equal(executions.length, 0);
});

test("a failed STDIO handshake remains blocking across edits until a successful probe", async t => {
  const { gateway, store, lease, sandbox } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const allowed = () => store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName);
  assert.ok(allowed());
  const execute = sandbox.execute;
  sandbox.execute = async () => { throw new Error("Probe unavailable"); };
  await assert.rejects(gateway.syncServer(id), /Probe unavailable/);
  for (const patch of [{ name: "Renamed" }, { enabled: false }, { enabled: true }]) {
    assert.ok(store.updateMcpServer(id, patch)!.lastError);
    assert.equal(allowed(), null);
  }
  sandbox.execute = execute;
  await gateway.syncServer(id);
  assert.ok(allowed());
});

test("an old STDIO profile cannot promote a truncated description even with an empty catalog", async t => {
  const { store, gateway } = fixture(t);
  const input = profile();
  input.sandbox!.tool.description = "я".repeat(8000);
  const id = String(store.createMcpServer(input).id);
  const legacy = store.getMcpServerConnection(id)!.sandbox!;
  assert.ok(legacy.verifiedFullDescription);
  delete legacy.verifiedFullDescription;
  legacy.profileSha256 = "a".repeat(64);
  store.db.prepare("UPDATE mcp_servers SET catalog_json = '[]', endpoint = ?, sandbox_blob = ?, sandbox_summary_json = ? WHERE id = ?")
    .run("sandbox://container/" + legacy.profileSha256, encryptCredential({ payload: JSON.stringify(legacy) }, "test-only"),
      JSON.stringify(sandboxSummary(legacy)), id);
  assert.ok(store.listMcpServers()[0].requiresToolReview);
  await assert.rejects(gateway.syncServer(id), /заново/);
  assert.ok(store.updateMcpServer(id, { name: "Legacy" })!.requiresToolReview);
  assert.throws(() => store.updateMcpServer(id, { sandbox: input.sandbox }), /подтвердите/);
  const edited = store.updateMcpServer(id, { sandbox: input.sandbox, confirmToolDefinition: true })!;
  assert.ok(!edited.requiresToolReview);
  assert.deepEqual(edited.tools, []);
  await gateway.syncServer(id);
  assert.equal(store.getMcpServerConnection(id)!.catalog[0].description, input.sandbox!.tool.description);
});
