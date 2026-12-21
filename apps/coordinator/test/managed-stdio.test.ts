import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { test, type TestContext } from "node:test";
import { WorkerLauncherError, KubernetesApiError, parseSandboxLog } from "../src/local-workers.js";
import { createCoordinatorServer } from "../src/server.js";
import { close, listen } from "./helpers/programmatic-access.js";
import { bridgeCatalogText } from "../src/sandbox-messages.js";
import { buildSandboxSecret } from "../src/sandbox.js";
import { AgatStore } from "../src/database.js";
import { deploymentSnapshot, deploymentPreflight } from "../src/deployment.js";
import { loadConfig } from "../src/config.js";
import { McpGateway, normalizeCatalogTools, normalizeMcpServerInput } from "../src/mcp.js";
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

const pathSchema = { type: "string", pattern: "^[A-Za-z0-9_][a-zA-Z0-9_./-]{0,239}$" };
const editsSchema = {
  type: "array", minItems: 1, maxItems: 8, items: {
    type: "object", additionalProperties: false,
    properties: { path: pathSchema, beforeSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
      text: { type: "string", minLength: 1, maxLength: 65536 } },
    required: ["path", "beforeSha256", "text"],
  },
};

function profile(name = "verify"): CreateMcpServerInput {
  return {
    name: "git " + name, namespace: "dev_" + name, transport: "container", defaultPolicy: "approval",
    sandbox: {
      image, command: ["/opt/agat/stdio-bridge", "2025-11-25", "/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"],
      tool: {
        name, annotations: name === "inspect" ? { readOnlyHint: true } : {},
        inputSchema: {
          type: "object", additionalProperties: false, required: name === "inspect" ? ["baseCommit"] : ["baseCommit", "edits"],
          properties: { baseCommit: { type: "string", const: commit },
            ...(name === "inspect" ? { path: pathSchema } : { edits: editsSchema }) },
        },
      },
    },
  };
}

function fixture(t: TestContext, run?: (request: SandboxExecution) => unknown, badHandshake = false, directCall = true) {
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "test-only" });
  t.after(() => store.close());
  const executions: SandboxExecution[] = [];
  const identity = { probe: "1".repeat(64), response: "1".repeat(64) };
  const sandbox: SandboxExecutor = {
    snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "isolated", wasiImage: "test",
      runtimeClass: "gvisor", networkPolicyEnforced: true }),
    execute: async (request) => {
      request.assertAllowed("before-submit");
      assert.equal(request.credential, null);
      if (request.arguments.mode === "catalog") return { protocolVersion: badHandshake ? "other" : "2025-11-25",
        serverSha256: identity.probe, profile: request.profile.profileSha256, verified: true, ...(directCall && { directCall }) };
      executions.push(request);
      const reply = run ? await run(request) : textResult(evidence);
      if (request.profile.command[0] !== "/opt/agat/stdio-bridge") return reply;
      return reply && typeof reply === "object" ? { ...reply, serverSha256: identity.response } : reply;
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
  return { store, gateway, sandbox, executions, lease, telemetry, identity };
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
  const { gateway, store, lease, executions } = fixture(t, req => ({
    ...textResult(evidence), workspaceCallId: req.callId, workspaceProfile: req.profile.profileSha256,
  }));
  const input = profile();
  await gateway.createServer({ ...input, sandbox: { ...input.sandbox!, command: ["/opt/demo/verify"] } }, "default");
  const pending = await gateway.callLeaseTool(lease());
  const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(result.status, "completed");
  // Keep the arbitrary OCI output intact, but extra fields rule it out as a pinned Git response.
  assert.deepEqual(result.result, { ...textResult(evidence), workspaceCallId: pending.callId,
    workspaceProfile: executions[0]!.profile.profileSha256 });
  assert.equal(workspaceEvidence(result.result), null);
  assert.equal(store.listEvents().find(e => e.type === "mcp.call.completed")?.data?.workspaceProfileSha256, undefined);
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
  const { gateway, store, lease, executions } = fixture(t, req => {
    req.assertAllowed("submitted");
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

test("a retired worker leaves its cleanup event on the original run", async t => {
  const { gateway, store, lease } = fixture(t, req => {
    assert.equal(store.cancelRun(runId, "default"), true);
    assert.equal(store.deleteWorkerPoolNodes("gone"), 1);
    req.onCleanup?.({ job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
    return textResult(evidence);
  });
  await gateway.createServer(profile(), "default");
  const request = lease();
  const runId = store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName)!.runId;
  store.db.prepare("UPDATE nodes SET labels_json = ? WHERE id = ?")
    .run(JSON.stringify({ managed: "local-launcher", pool: "gone" }), request.nodeId);
  const pending = await gateway.callLeaseTool(request);
  await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(store.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(pending.callId)?.status, "expired");
  const audit = store.db.prepare("SELECT node_id, data_json FROM events WHERE run_id = ? AND type = 'mcp.sandbox.cleanup'").all(runId);
  assert.deepEqual(audit.map(e => [e.node_id, JSON.parse(String(e.data_json)).callId]), [[null, pending.callId]]);
});

test("cleanup distinguishes a local refusal from an unconfirmed Job POST", async t => {
  for (const started of [false, true]) {
    const { gateway, store, lease } = fixture(t, req => {
      req.onCleanup?.(started
        ? { job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" }
        : { job: "not_submitted", secret: "not_submitted", networkPolicy: "not_submitted" });
      throw new Error("private transport detail");
    });
    await gateway.createServer(profile(), "default");
    const pending = await gateway.callLeaseTool(lease());
    assert.equal((await gateway.decideCall(pending.callId, "approve", "default", "operator")).status, "failed");
    const audit = store.listEvents().filter(e => e.type === "mcp.sandbox.cleanup");
    assert.deepEqual(audit.map(e => [e.data?.status, e.data?.networkPolicy]), [
      started ? ["review", "retained"] : ["not_started", "not_submitted"],
    ]);
    const runId = audit[0]!.runId!;
    assert.equal(store.listRunMcpActions(runId, "default")!.actions[0]!.sandboxCleanup, started ? "review" : "not_started");
  }
});

test("external actions keep cleanup separate from the result and only trust the original call profile", async t => {
  const { store, gateway, lease } = fixture(t);
  await gateway.createServer(profile(), "default");
  const input = lease();
  const run = store.resolveMcpLeaseTool(input.nodeId, input.leaseId, input.publicName)!.runId;
  const pending = await gateway.callLeaseTool(input);
  const id = pending.callId;
  const action = () => store.listRunMcpActions(run, "default")!.actions[0]!;
  assert.equal(store.listRunMcpActions(run, "other"), null);
  assert.equal(store.listRunMcpActions(run, "default")!.actions.length, 0);
  assert.equal((await gateway.decideCall(id, "approve", "default", "operator")).status, "completed");
  assert.equal(action().sandboxCleanup, "missing");
  const report = { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" } as const;
  store.recordMcpSandboxCleanup(id, report);
  const event = store.db.prepare("SELECT id, data_json FROM events WHERE run_id = ? AND type = 'mcp.sandbox.cleanup'").get(run)!;
  const original = JSON.parse(String(event.data_json));
  assert.equal(action().sandboxCleanup, "requested");
  const change = (fields: object) => store.db.prepare("UPDATE events SET data_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...original, ...fields }), String(event.id));
  for (const fields of [
    { transport: "wasi" }, { sandboxProfileSha256: "0".repeat(64) }, { status: "not_started" },
    { job: "not_submitted" }, { secret: "unconfirmed" }, { uncertain: true },
    { status: "not_started", job: "not_submitted", secret: "not_submitted", networkPolicy: "not_submitted" },
  ]) {
    change(fields);
    assert.equal(action().sandboxCleanup, "review");
    assert.equal(action().outcome, "response_received");
  }
  change({ callId: "another" });
  assert.equal(action().sandboxCleanup, "missing");
  change({ extra: "private-adapter-field" });
  assert.equal(action().sandboxCleanup, "requested");
  assert.doesNotMatch(JSON.stringify(action()), /private-adapter-field|sandboxProfileSha256|delete_requested/);
  store.recordMcpSandboxCleanup(id, report);
  assert.equal(action().sandboxCleanup, "review");
  assert.deepEqual(store.developerWorkspaceEvidence(id, "default")?.evidence, evidence);
});

test("a conflicting or oversized cleanup entry cannot confirm a result, even beside a valid report", async t => {
  const { store, gateway, lease } = fixture(t);
  await gateway.createServer(profile(), "default");
  const input = lease();
  const run = store.resolveMcpLeaseTool(input.nodeId, input.leaseId, input.publicName)!.runId;
  const id = (await gateway.callLeaseTool(input)).callId;
  await gateway.decideCall(id, "approve", "default", "operator");
  store.recordMcpSandboxCleanup(id, { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
  const row = store.db.prepare("SELECT id, stage_id, data_json FROM events WHERE run_id = ? AND type = 'mcp.sandbox.cleanup'").get(run)!;
  const original = String(row.data_json);
  const change = (data: string) => store.db.prepare("UPDATE events SET data_json = ? WHERE id = ?").run(data, String(row.id));
  const read = () => store.listRunMcpActions(run, "default")!.actions[0]!.sandboxCleanup;
  const duplicate = '{"status":"requested",' + original.slice(1);
  change(duplicate);
  assert.equal(read(), "review");
  change('{"padding":"' + "a".repeat(8192) + '",' + original.slice(1));
  assert.equal(read(), "review");
  change(original);
  store.db.prepare(`WITH RECURSIVE counter(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM counter WHERE n < 10000)
    INSERT INTO events (run_id, stage_id, project_id, level, type, message, created_at, data_json)
      SELECT ?, ?, 'default', 'info', 'mcp.sandbox.cleanup', 'fixture', ?, json_object('callId', 'other-' || n)
      FROM counter`).run(run, String(row.stage_id), new Date().toISOString());
  assert.equal(read(), "requested");
  store.recordMcpSandboxCleanup(id, { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
  change(duplicate);
  assert.equal(read(), "review");
  const other = store.createRun({ name: "other", input: "other", agentIds: ["collector"], approvalRequired: false });
  const foreignStage = String(store.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(other.id)!.id);
  store.db.prepare("UPDATE mcp_tool_calls SET stage_id = ? WHERE id = ?").run(foreignStage, id);
  store.db.prepare("UPDATE events SET stage_id = ? WHERE id = ?").run(foreignStage, String(row.id));
  assert.equal(store.listRunMcpActions(run, "default"), null);
  assert.equal(store.listRunMcpActions(run, "default", id), null);
});

test("a denied submit cannot report a stopped job", async t => {
  for (const ignoreDenial of [false, true]) {
    const { gateway, store, lease } = fixture(t, req => {
      store.updateMcpServer(id, { enabled: false });
      try { req.assertAllowed("before-submit"); }
      catch (error) { if (!ignoreDenial) throw error; }
      finally { req.onCleanup?.({ job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" }); }
      return textResult(evidence);
    });
    const id = String((await gateway.createServer(profile(), "default")).id);
    const pending = await gateway.callLeaseTool(lease());
    assert.equal((await gateway.decideCall(pending.callId, "approve", "default", "operator")).status, "rejected");
    const audit = store.listEvents().filter(e => e.type === "mcp.sandbox.cleanup");
    assert.deepEqual(audit.map(e => [e.data?.status, e.data?.job]), [["review", "unconfirmed"]]);
  }
});

test("a cleanup report cannot change a managed tool result or carry adapter fields", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  for (const mode of ["retained", "extra", "contradiction", "not-started", "duplicate", "unreadable", "write-error"]) {
    const { gateway, store, executions, lease } = fixture(t, req => {
      const report = { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested",
        status: "private-field", callId: "private-id" } as const;
      if (mode === "retained") req.onCleanup?.({ ...report, job: "unconfirmed", networkPolicy: "retained" });
      else if (mode === "not-started") req.onCleanup?.({ job: "not_submitted", secret: "not_submitted", networkPolicy: "not_submitted" });
      else if (mode === "contradiction") req.onCleanup?.({ ...report, secret: "not_submitted" });
      else if (mode === "unreadable") req.onCleanup?.({ ...report, get job(): never { throw new Error("private-error"); } });
      else {
        req.onCleanup?.(report);
        if (mode === "duplicate") req.onCleanup?.(report);
      }
      return textResult(evidence);
    });
    await gateway.createServer(profile(), "default");
    if (mode === "write-error") {
      store.db.exec(`CREATE TRIGGER audit_error BEFORE INSERT ON events WHEN NEW.type='mcp.sandbox.cleanup'
        BEGIN SELECT RAISE(ABORT, 'private-db-error'); END;`);
    }
    const request = lease();
    const pending = await gateway.callLeaseTool(request);
    assert.equal((await gateway.decideCall(pending.callId, "approve", "default", "operator")).status, "completed", mode);
    assert.equal((await gateway.callLeaseTool(request)).callId, pending.callId);
    assert.equal(executions.length, 1);
    assert.deepEqual(store.developerWorkspaceEvidence(pending.callId, "default")?.evidence, evidence);
    const events = store.listEvents();
    const reports = events.filter(e => e.type === "mcp.sandbox.cleanup");
    assert.equal(events.filter(e => e.type === "mcp.call.completed").length, 1);
    assert.equal(reports.length, mode === "write-error" ? 0 : 1, mode);
    const runId = store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName)!.runId;
    assert.equal(store.listRunMcpActions(runId, "default")!.actions[0]!.sandboxCleanup,
      mode === "write-error" ? "missing" : mode === "extra" ? "requested" : "review");
    assert.doesNotMatch(JSON.stringify(events), /private-(field|id|error|db-error)/);
    if (mode !== "write-error") {
      assert.equal(reports[0]?.data?.callId, pending.callId);
      assert.equal(reports[0]?.data?.status, mode === "extra" ? "requested" : "review");
      assert.equal(reports[0]?.data?.networkPolicy, mode === "extra" ? "delete_requested" :
        mode === "retained" ? "retained" : "unconfirmed");
    }
  }
  assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [["Не удалось записать состояние очистки sandbox"]]);
});

test("a changed image invalidates approval, cancellation prevents late completion and replay", async (t) => {
  const { gateway, lease, executions, store } = fixture(t, (req) => {
    assert.equal(gateway.cancelLeaseCall(nextRequest.nodeId, nextRequest.leaseId, req.callId)?.status, "expired");
    req.onCleanup?.({ job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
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
  const cleanup = store.listEvents().filter(e => e.type === "mcp.sandbox.cleanup" && e.data?.callId === next.callId);
  assert.deepEqual(cleanup.map(e => e.data?.status), ["review"]);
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
  let request = lease();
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
  assert.equal(connection().catalog[0]?.verifiedStdioProfile, fingerprint);
  for (const [field, value] of [
    ["verifiedStdioProfile", undefined], ["verifiedStdioProfile", "legacy"], ["verifiedStdioProfile", "b".repeat(64)],
    ["verifiedStdioServer", undefined], ["verifiedStdioServer", "old"], ["verifiedStdioRevision", undefined],
    ["verifiedStdioRevision", "wrong"],
  ] as const) {
    assert.ok(allowed());
    const row = store.db.prepare("SELECT catalog_json FROM mcp_servers WHERE id = ?").get(id)!;
    const entries = JSON.parse(String(row.catalog_json));
    entries[0][field] = value;
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(JSON.stringify(entries), id);
    assert.equal(allowed(), null);
    assert.deepEqual(connection().catalog, []);
    const servers = gateway.listServers("default");
    assert.equal(managedTools(servers).stdio, false);
    assert.equal(servers[0]?.lastSyncAt, null);
    assert.equal(servers[0]?.catalogExpiresAt, null);
    assert.deepEqual(store.updateMcpServer(id, { name: "Updated" })!.tools, []);
    await gateway.syncServer(id);
    assert.equal(connection().catalog[0]?.verifiedStdioProfile, fingerprint);
    assert.ok(store.listMcpServers()[0]?.lastSyncAt);
    assert.equal(allowed(), null);
    store.completeLease(request.nodeId, request.leaseId, "New probe");
    request = lease();
    assert.ok(allowed());
  }
  assert.equal(executions.length, 0);
});

test("only a continuous probe of the same STDIO implementation preserves the pending approval", async t => {
  for (const transition of ["same", "version", "rollback"]) {
    const { gateway, store, lease, identity, executions } = fixture(t);
    const id = String((await gateway.createServer(profile(), "default")).id);
    const probe = () => store.getMcpServerConnection(id)!.catalog[0]!;
    const first = probe();
    assert.equal(first.verifiedStdioServer, identity.probe);
    assert.ok(first.verifiedStdioRevision);
    const request = lease();
    const pending = await gateway.callLeaseTool(request);
    assert.equal(pending.status, "waiting_approval");
    if (transition !== "same") identity.probe = "2".repeat(64);
    await gateway.syncServer(id);
    if (transition === "rollback") {
      assert.notEqual(probe().verifiedStdioRevision, first.verifiedStdioRevision);
      identity.probe = "1".repeat(64);
      await gateway.syncServer(id);
    }
    assert.equal(probe().verifiedStdioServer, identity.probe);
    assert.equal(probe().verifiedStdioRevision === first.verifiedStdioRevision, transition === "same");
    identity.response = identity.probe;
    const decided = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    if (transition === "same") {
      assert.equal(decided.status, "completed");
      assert.equal(executions[0]?.arguments.serverSha256, identity.probe);
      assert.deepEqual(decided.result, textResult(evidence));
    } else {
      assert.equal(decided.status, "rejected");
      assert.equal(executions.length, 0);
      assert.ok(store.listEvents().some(e => e.type === "mcp.call.profile_changed" && e.data?.callId === pending.callId));
      store.completeLease(request.nodeId, request.leaseId, "Changed");
      const next = await gateway.callLeaseTool(lease());
      assert.equal(next.status, "waiting_approval");
      assert.equal((await gateway.decideCall(next.callId, "approve", "default", "operator")).status, "completed");
      assert.equal(executions[0]?.arguments.serverSha256, identity.probe);
    }
    assert.equal(executions.length, 1);
  }
});

test("an old bridge cannot advertise a server and a different implementation cannot return a result", async t => {
  const old = fixture(t);
  old.identity.probe = "";
  const unavailable = await old.gateway.createServer(profile(), "default");
  assert.deepEqual(unavailable.tools, []);
  assert.match(String(unavailable.lastError), /имя и версию/);
  assert.equal(old.executions.length, 0);

  for (const response of ["", "2".repeat(64)]) {
    const { gateway, store, lease, identity, executions } = fixture(t);
    await gateway.createServer(profile(), "default");
    const request = lease();
    const pending = await gateway.callLeaseTool(request);
    identity.response = response;
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, "failed");
    assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
    assert.ok(!JSON.stringify(result).includes("demo.py"));
    assert.equal(gateway.getLeaseCall(request.nodeId, request.leaseId, pending.callId)?.status, "failed");
    await assert.rejects(gateway.callLeaseTool(request), /не разрешён/);
    assert.equal(executions.length, 1);
  }
});

test("settlement checks the probe again after telemetry and before saving the result", async t => {
  for (const changed of [false, true]) {
    const { gateway, store, telemetry, lease, identity, executions } = fixture(t);
    const id = String((await gateway.createServer(profile(), "default")).id);
    const request = lease();
    const pending = await gateway.callLeaseTool(request);
    telemetry.withMcpRequest = async (_input, execute) => {
      const value = await execute();
      if (changed) {
        identity.probe = "2".repeat(64);
        await gateway.syncServer(id);
        identity.probe = "1".repeat(64);
      }
      await gateway.syncServer(id);
      return value;
    };
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, changed ? "failed" : "completed");
    assert.equal(!!store.developerWorkspaceEvidence(pending.callId, "default"), !changed);
    assert.equal(gateway.getLeaseCall(request.nodeId, request.leaseId, pending.callId)?.status, result.status);
    if (changed) await assert.rejects(gateway.callLeaseTool(request), /не разрешён/);
    else assert.equal((await gateway.callLeaseTool(request)).status, result.status);
    assert.equal(executions.length, 1);
  }
});

test("a late report can revoke only the checked generation in the original project", async t => {
  const { gateway, store, identity, lease, executions } = fixture(t, () => ({ serverChanged: true }));
  const id = String((await gateway.createServer(profile(), "default")).id);
  const current = () => store.getMcpServerConnection(id)!.catalog[0]!;
  const old = current().verifiedStdioRevision!;
  assert.ok(old);
  store.revokeStdioProbe(id, "other", old);
  assert.equal(current().verifiedStdioRevision, old);
  const pending = await gateway.callLeaseTool(lease());
  assert.equal((await gateway.decideCall(pending.callId, "approve", "default", "operator")).status, "failed");
  assert.equal(store.getMcpServerConnection(id)?.catalogFailed, true);
  assert.equal(executions.length, 1);
  await gateway.syncServer(id);
  const renewed = current();
  assert.equal(renewed.verifiedStdioServer, identity.probe);
  assert.notEqual(renewed.verifiedStdioRevision, old);
  store.revokeStdioProbe(id, "default", old);
  assert.deepEqual(current(), renewed);
  assert.equal(managedTools(gateway.listServers("default")).stdio, true);
});

test("an observed version change revokes the probe even if the call is cancelled during cleanup", async t => {
  const { gateway, store, sandbox, lease } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const first = await gateway.callLeaseTool(request);
  const second = await gateway.callLeaseTool({ ...request, clientCallId: "verify-2" });
  const original = sandbox.execute;
  let calls = 0;
  sandbox.execute = async input => {
    if (input.arguments.mode === "catalog") return original(input);
    calls++;
    input.assertAllowed("submitted");
    gateway.cancelLeaseCall(request.nodeId, request.leaseId, first.callId);
    return { serverChanged: true };
  };
  assert.equal((await gateway.decideCall(first.callId, "approve", "default", "operator")).status, "expired");
  assert.equal(store.developerWorkspaceEvidence(first.callId, "default"), null);
  assert.equal(store.getMcpServerConnection(id)?.catalogFailed, true);
  await gateway.syncServer(id);
  assert.equal((await gateway.decideCall(second.callId, "approve", "default", "operator")).status, "rejected");
  assert.equal(calls, 1);
});

test("a live identity mismatch invalidates other approvals even after a refresh of the original version", async t => {
  const { gateway, store, lease, identity, executions } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const first = await gateway.callLeaseTool(request);
  const second = await gateway.callLeaseTool({ ...request, clientCallId: "verify-2" });
  assert.equal(second.status, "waiting_approval");
  identity.response = "2".repeat(64);
  assert.equal((await gateway.decideCall(first.callId, "approve", "default", "operator")).status, "failed");
  assert.equal(store.getMcpServerConnection(id)?.catalogFailed, true);
  assert.equal(managedTools(gateway.listServers("default")).stdio, false);
  identity.response = identity.probe;
  await gateway.syncServer(id);
  assert.equal((await gateway.decideCall(second.callId, "approve", "default", "operator")).status, "rejected");
  assert.equal(executions.length, 1);
});

test("a failed STDIO handshake remains blocking across edits until a successful probe", async t => {
  const { gateway, store, lease, sandbox } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const allowed = () => store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName);
  assert.ok(allowed());
  const execute = sandbox.execute;
  sandbox.execute = async () => { throw new Error("Probe unavailable"); };
  await assert.rejects(gateway.syncServer(id), /каталог изолированного инструмента/);
  assert.doesNotMatch(JSON.stringify(gateway.listServers("default")), /Probe unavailable/);
  for (const patch of [{ name: "Renamed" }, { enabled: false }, { enabled: true }]) {
    assert.ok(store.updateMcpServer(id, patch)!.lastError);
    assert.equal(allowed(), null);
  }
  sandbox.execute = execute;
  await gateway.syncServer(id);
  assert.equal(allowed(), null);
  store.completeLease(request.nodeId, request.leaseId, "New probe");
  const next = lease();
  assert.ok(store.resolveMcpLeaseTool(next.nodeId, next.leaseId, next.publicName));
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
  assert.ok(store.listMcpServers()[0]?.requiresToolReview);
  await assert.rejects(gateway.syncServer(id), /заново/);
  assert.ok(store.updateMcpServer(id, { name: "Legacy" })!.requiresToolReview);
  assert.throws(() => store.updateMcpServer(id, { sandbox: input.sandbox }), /подтвердите/);
  const edited = store.updateMcpServer(id, { sandbox: input.sandbox, confirmToolDefinition: true })!;
  assert.ok(!edited.requiresToolReview);
  assert.deepEqual(edited.tools, []);
  await gateway.syncServer(id);
  assert.equal(store.getMcpServerConnection(id)!.catalog[0]?.description, input.sandbox!.tool.description);
});

// Produced by developer.workspace.snapshot_manifest and manifest_hash. Python sorts numeric-looking file names lexically.
const snapshotSha256 = "c0fc237c9b02e83687ce436e765f01ae34728d4ecfbf7c53cdd12c85c655c0c7";
const snapshot = {
  contract: "agat.git-snapshot.v1", repository: "demo", baseCommit: commit, editable: ["demo.py"],
  files: { "2": sha("two\n"), "10": sha("ten\n"), "demo.py": sha("a\n"), "test.py": sha("assert True\n") },
  runner: {
    version: "agat.python-test.v1", command: evidence.command, cwd: ".", environment: { LANG: "C.UTF-8" },
    timeoutSeconds: 10, maxOutputBytes: 8192,
  },
};
const versionedEvidence = { ...evidence, snapshot, snapshotSha256 };
const versionedArgs = { ...args, snapshotSha256 };

test("workspace receipt matches the Python snapshot including numeric file names and failed test outcomes", () => {
  assert.deepEqual(checkedWorkspaceEvidence(textResult(versionedEvidence), versionedArgs), versionedEvidence);
  const failure = { ...versionedEvidence, passed: false, exitCode: 1, stderr: "failed" };
  assert.deepEqual(checkedWorkspaceEvidence(textResult(failure, true), versionedArgs), failure);
  assert.deepEqual(checkedWorkspaceEvidence(textResult(evidence), args), evidence);
  assert.throws(() => checkedWorkspaceEvidence(textResult(versionedEvidence), args));
  assert.throws(() => checkedWorkspaceEvidence(textResult(evidence), versionedArgs));
  assert.throws(() => checkedWorkspaceEvidence(textResult(versionedEvidence), { ...args, snapshotSha256: "f".repeat(64) }));
  assert.equal(workspaceEvidence({ ...textResult(versionedEvidence), content: [{ type: "text",
    text: '{"snapshotSha\\u003256":"stale",' + JSON.stringify(versionedEvidence).slice(1) }] }), null);
});

test("snapshot verification rejects drift of runner, files, edits and receipt metadata", () => {
  const changed = (fields: object) => ({ ...snapshot, ...fields });
  for (const update of [
    { snapshot: undefined }, { snapshotSha256: undefined }, { snapshot: null }, { snapshotSha256: "a".repeat(64) },
    { baseCommit: "f".repeat(40) }, { repository: "another" }, { command: [...evidence.command, "extra"] }, { cwd: "nested" },
    { changes: { "demo.py": { ...evidence.changes["demo.py"], beforeSha256: sha("different\n") } } },
    { changes: { "test.py": { beforeSha256: snapshot.files["test.py"], afterSha256: sha("other\n") } } },
    { changes: { "2": { beforeSha256: snapshot.files["2"], afterSha256: sha("other\n") } } },
    ...[changed({ files: { ...snapshot.files, "10": sha("different\n") } }), changed({ editable: ["2", "demo.py"] }),
      changed({ files: { ...snapshot.files, "test.py/child": sha("x") } }), changed({ repository: "another" }),
      changed({ runner: { ...snapshot.runner, timeoutSeconds: 20 } }), changed({ runner: { ...snapshot.runner, command: [] } }),
      changed({ runner: { ...snapshot.runner, environment: { LANG: "C.UTF-8", EXTRA: "extra" } } }),
    ].map(snapshot => ({ snapshot })),
  ]) assert.equal(workspaceEvidence(textResult({ ...versionedEvidence, ...update })), null);
});

function versionedProfile(name = "verify", version = snapshotSha256, base = commit) {
  const input = profile(name);
  input.sandbox!.tool.inputSchema = {
    type: "object", additionalProperties: false, required: name === "inspect" ? ["baseCommit"] : ["baseCommit", "snapshotSha256", "edits"],
    properties: { baseCommit: { type: "string", const: base }, snapshotSha256: { type: "string", const: version },
      ...(name === "inspect" ? { path: pathSchema } : { edits: editsSchema }) },
  };
  return input;
}

test("approved snapshot is checked on completion and again when reading its stored receipt", async t => {
  const { gateway, store, lease } = fixture(t, () => textResult(versionedEvidence));
  const server = await gateway.createServer(versionedProfile(), "default");
  const request = { ...lease(), arguments: versionedArgs };
  const pending = await gateway.callLeaseTool(request);
  assert.equal(pending.status, "waiting_approval");
  const completed = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(completed.status, "completed");
  gateway.updateServer(String(server.id), { enabled: false }, "default");
  const read = () => store.developerWorkspaceEvidence(pending.callId, "default");
  assert.deepEqual(read()?.evidence, versionedEvidence);
  // A storage mismatch must not pair a valid result with a different approved input.
  const payload = JSON.stringify({ ...versionedArgs, snapshotSha256: "e".repeat(64) });
  store.db.prepare("UPDATE mcp_tool_calls SET arguments_blob = ? WHERE id = ?")
    .run(encryptCredential({ payload }, "test-only"), pending.callId);
  assert.throws(read, /патч/);
});

test("a Git receipt links to the owning trace and cannot follow a different project, stage or run", async t => {
  const { gateway, store, lease } = fixture(t, () => textResult(sizedEvidence));
  const profile = await gateway.createServer(manifestProfile("verify"), "default");
  const request = { ...lease(), arguments: sizedArgs };
  const { callId } = await gateway.callLeaseTool(request);
  assert.equal((await gateway.decideCall(callId, "approve", "default", "operator")).status, "completed");
  gateway.updateServer(String(profile.id), { enabled: false }, "default");
  const get = () => store.developerWorkspaceEvidence(callId, "default");
  const original = get();
  assert.ok(original);
  const { runId, stageId } = original;
  const marker = store.listEvents().find(e => e.type === "mcp.call.completed")?.data;
  assert.equal(marker?.workspaceProfileSha256, original.profileSha256);
  assert.equal(marker?.resultSha256, original.resultSha256);
  assert.equal(marker?.workspaceEvidenceSha256, sha(JSON.stringify(original.evidence)));
  assert.ok(!JSON.stringify(marker).includes("demo.py"));
  const traceId = store.db.prepare("SELECT trace_id FROM runs WHERE id = ?").get(runId)!.trace_id;
  assert.ok(typeof traceId === "string" && /^[0-9a-f]{32}$/.test(traceId));
  assert.deepEqual(original.trace, { id: traceId, href: "/api/v1/runs/" + runId + "/trace", binding: "sealed" });
  const sibling = store.createRun({ name: "other", input: "other", agentIds: ["collector"], approvalRequired: false });
  const stage = store.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(sibling.id)!.id;
  assert.ok(typeof stage === "string" && stage !== stageId);
  const move = store.db.prepare("UPDATE mcp_tool_calls SET project_id = ?, run_id = ?, stage_id = ? WHERE id = ?");
  move.run("default", runId, stage, callId);
  assert.equal(get(), null);
  move.run("default", sibling.id, stage, callId);
  assert.equal(get(), null);
  store.createProject({ id: "other", name: "Other" });
  move.run("other", runId, stageId, callId);
  assert.equal(store.developerWorkspaceEvidence(callId, "other"), null);
  move.run("default", runId, stageId, callId);
  const replaceTrace = store.db.prepare("UPDATE runs SET trace_id = ? WHERE id = ?");
  replaceTrace.run("f".repeat(32), runId);
  assert.equal(get(), null);
  replaceTrace.run(traceId, runId);
  assert.deepEqual(get(), original);

  const adminToken = "local-git-receipt-fixture";
  const server = createCoordinatorServer({
    ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, deploymentProfile: "single-user",
    authMode: "legacy", adminToken, oidcEnabled: false, temporalEnabled: false, mcpEnabled: true,
    a2aEnabled: false, localWorkerLauncherEnabled: false,
  }, store, undefined, undefined, gateway);
  const base = await listen(server);
  t.after(() => close(server));
  const url = base + "/api/v1/mcp/tool-calls/" + callId + "/workspace-evidence";
  const headers = { "x-agat-admin-token": adminToken };
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), original);
  const trace = await fetch(base + original.trace.href, { headers });
  assert.equal(trace.status, 200);
  const body = await trace.json() as { manifest: {traceId: string}; events: Array<{type: string; data?: {callId?: string}}> };
  assert.equal(body.manifest.traceId, traceId);
  assert.ok(body.events.some(event => event.type === "mcp.call.completed" && event.data?.callId === callId));
  const foreign = await fetch(url, { headers: { ...headers, "x-agat-project-id": "other" } });
  assert.equal(foreign.status, 404);
  assert.ok(!(await foreign.text()).includes("demo.py"));

  // A historical envelope can still point to a valid trace but does not attest to that association.
  const legacy = encryptCredential({ payload: JSON.stringify(textResult(sizedEvidence)),
    workspaceCallId: callId, workspaceProfile: String(original.profileSha256) }, "test-only");
  store.db.prepare("UPDATE mcp_tool_calls SET result_blob = ? WHERE id = ?").run(legacy, callId);
  assert.deepEqual(get()?.trace, { ...original.trace, binding: "legacy" });
  move.run("default", runId, stage, callId);
  assert.equal(get(), null);
  move.run("default", sibling.id, stage, callId);
  assert.equal(get(), null);
  move.run("default", runId, stageId, callId);
  store.db.prepare("UPDATE events SET data_json = ? WHERE type = 'mcp.call.completed' AND run_id = ?")
    .run(JSON.stringify({ callId, tool: original.tool, resultSha256: sha("different") }), runId);
  assert.equal(get(), null);
});

test("a workspace receipt requires a valid trace matching the coordinator's original lease", async t => {
  for (const id of ["", "malformed", "0".repeat(32), "a".repeat(32)]) {
    const { gateway, store, lease, executions } = fixture(t, () => textResult(sizedEvidence));
    await gateway.createServer(manifestProfile("verify"), "default");
    const pending = await gateway.callLeaseTool({ ...lease(), arguments: sizedArgs });
    store.db.prepare("UPDATE runs SET trace_id = ?").run(id);
    const done = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(executions.length, 1);
    assert.equal(done.status, "failed");
    assert.equal(store.developerWorkspaceEvidence(done.callId, "default"), null);
    assert.equal(store.db.prepare("SELECT result_blob FROM mcp_tool_calls WHERE id = ?").get(done.callId)!.result_blob, null);
    assert.equal(store.db.prepare("SELECT id FROM events WHERE type = 'mcp.call.completed'").get(), undefined);
  }
});

test("a versioned verifier cannot complete with an older receipt for the same commit", async t => {
  const { gateway, store, lease } = fixture(t);
  await gateway.createServer(versionedProfile(), "default");
  const pending = await gateway.callLeaseTool({ ...lease(), arguments: versionedArgs });
  assert.equal(pending.status, "waiting_approval");
  const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(result.status, "failed");
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
});

test("an internally consistent fingerprint cannot authorize a different runner or conflicting paths", () => {
  // Construct the object in lexical key order for this independent JSON fixture.
  function report(command: string[], files: Record<string, string>) {
    const manifest = {
      baseCommit: commit, contract: snapshot.contract, editable: snapshot.editable, files, repository: "demo",
      runner: { command, cwd: ".", environment: { LANG: "C.UTF-8" }, maxOutputBytes: 8192,
        timeoutSeconds: 10, version: "agat.python-test.v1" },
    };
    return textResult({ ...evidence, command, snapshot: manifest, snapshotSha256: sha(JSON.stringify(manifest)) });
  }
  const files = { "demo.py": sha("a\n"), "test.py": sha("assert True\n") };
  assert.ok(workspaceEvidence(report(evidence.command, files)));
  assert.equal(workspaceEvidence(report([...evidence.command, "extra"], files)), null);
  assert.equal(workspaceEvidence(report(evidence.command, { ...files, "test.py/child": sha("b\n") })), null);
});

test("malformed failed verification is neither a tool refusal nor a completed action", async t => {
  const broken = textResult({ ...versionedEvidence, command: ["other"], exitCode: 1, passed: false }, true);
  assert.throws(() => checkedWorkspaceEvidence(broken, versionedArgs), /результат тестов/);
  assert.throws(() => checkedWorkspaceEvidence(textResult({}, true), versionedArgs));
  const { gateway, store, lease } = fixture(t, () => broken);
  await gateway.createServer(versionedProfile(), "default");
  const pending = await gateway.callLeaseTool({ ...lease(), arguments: versionedArgs });
  const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(result.status, "failed");
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
});

test("the runner may reject arguments without reporting that a test ran", async t => {
  const refusal = (text: string) => ({ content: [{ type: "text", text }], isError: true });
  const rejected = refusal("Workspace operation rejected. Check base, snapshotSha256, editable paths, hashes and limits.");
  assert.equal(checkedWorkspaceEvidence(refusal("Workspace operation rejected. Check base, editable paths, hashes and limits."), args), null);
  assert.equal(checkedWorkspaceEvidence(rejected, versionedArgs), null);
  const { gateway, store, lease } = fixture(t, () => rejected);
  await gateway.createServer(versionedProfile(), "default");
  const pending = await gateway.callLeaseTool({ ...lease(), arguments: versionedArgs });
  const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.result, rejected);
  assert.equal(store.listEvents().find(e => e.type === "mcp.call.completed")?.data?.workspaceProfileSha256, undefined);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
});

const sizedVersion = "116b6720ca7ffe656cdedf8dd5b5f8f2c700077ddde1db3328fe11563470c9e1";
const sizedSnapshot = {
  ...snapshot, contract: "agat.git-snapshot.v2",
  runner: { ...snapshot.runner, version: "agat.python-test.v2", encoding: "utf-8" },
  fileBytes: { "2": 4, "10": 4, "demo.py": 2, "test.py": 12 },
  limits: {
    maxSnapshotBytes: 4194304, maxFileBytes: 131072, maxPatchBytes: 131072,
    maxFiles: 128, maxEdits: 8, maxEditCharacters: 65536,
  },
};
const sizedEvidence = { ...evidence, snapshot: sizedSnapshot, snapshotSha256: sizedVersion, invalidUtf8: false, workspaceBytes: 22 };
const sizedArgs = { ...args, snapshotSha256: sizedVersion };

test("recomputing the patch hash cannot substitute paths, ranges, bytes or file contents", () => {
  for (const changed of [
    patch.replace("a/demo.py", "a/other.py"), patch.replace("b/demo.py", "b/other.py"),
    patch.replace("-a\n", "-z\n"), patch.replace("+b\n", "+z\n"),
    patch.replace("-1 ", "-2 "), patch.replace("+1 ", "+2 "), patch.replace("-1 ", "-0 "),
    patch.replace("+1 ", "+1,1 "), patch.replace("-1 ", "-1,2 "), patch.replace("+1 ", "+1,2 "),
    patch.slice(0, -1), patch.replaceAll("\n", "\r\n"), patch + "\n", patch + patch,
    patch.slice(0, patch.indexOf("@@")), patch + "@@ -2 +2 @@\n-z\n+z\n",
    patch.replace("-a\n+b\n", " b\n"), patch.replace("+b\n", "+b\0\n"),
  ]) {
    const fields = { patch: changed, patchSha256: sha(changed) };
    for (const [report, request] of [[evidence, args], [versionedEvidence, versionedArgs], [sizedEvidence, sizedArgs]] as const) {
      assert.throws(() => checkedWorkspaceEvidence(textResult({ ...report, ...fields }), request), /патч/);
    }
    const failed = { ...sizedEvidence, ...fields, passed: false, exitCode: 1 };
    assert.throws(() => checkedWorkspaceEvidence(textResult(failed, true), sizedArgs), /патч/);
  }
});

test("Python splits hunks after six common lines and emits removals before additions", () => {
  const check = (count: number, reversed = false) => {
    const original = "a\n" + "x\n".repeat(count) + "c\n";
    const text = "b\n" + "x\n".repeat(count) + "d\n";
    const patch = "--- a/demo.py\n+++ b/demo.py\n@@ -1," + (count + 2) + " +1," + (count + 2) + " @@\n"
      + (reversed ? "+b\n-a\n" : "-a\n+b\n") + " x\n".repeat(count) + "-c\n+d\n";
    const beforeSha256 = sha(original);
    const changes = { "demo.py": { beforeSha256, afterSha256: sha(text) } };
    return checkedWorkspaceEvidence(textResult({ ...evidence, patch, patchSha256: sha(patch), changes }),
      { baseCommit: commit, edits: [{ path: "demo.py", beforeSha256, text }] });
  };
  assert.ok(check(6));
  assert.throws(() => check(6, true), /патч/);
  assert.throws(() => check(7), /патч/);
});

test("patch reconstruction preserves LF, numeric path order and offsets after insertions", () => {
  const original = "-- a/2\n1\n2\n3\n4\n5\n6\n7\n🌍\u2028Z\n";
  const text = "++ b/2\n\n1\n2\n3\n4\n5\n6\n7\nя\n";
  const first = "--- a/10\n+++ b/10\n@@ -1,4 +1,5 @@\n--- a/2\n+++ b/2\n+\n 1\n 2\n 3\n"
    + "@@ -6,4 +7,4 @@\n 5\n 6\n 7\n-🌍\u2028Z\n+я\n";
  const second = "--- a/2\n+++ b/2\n@@ -1 +1 @@\n-a\n+b\n";
  const edits = [{ path: "2", beforeSha256: sha("a\n"), text: "b\n" }, { path: "10", beforeSha256: sha(original), text }];
  const changes = { "10": { beforeSha256: sha(original), afterSha256: sha(text) }, "2": evidence.changes["demo.py"] };
  const check = (patch: string) => checkedWorkspaceEvidence(textResult({ ...evidence, patch, patchSha256: sha(patch), changes }),
    { baseCommit: commit, edits });
  assert.ok(check(first + second));
  assert.deepEqual(edits.map(edit => edit.path), ["2", "10"]);
  assert.throws(() => check(second + first), /патч/);
  assert.throws(() => check(first.replace(" 5\n", " X\n") + second), /патч/);
  assert.throws(() => check(first.replace("-6,4", "-5,4") + second), /патч/);
  assert.throws(() => check(first.replace("+7,4", "+6,4") + second), /патч/);
  assert.throws(() => check(first.replace("-1,4 +1,5", "-1,3 +1,4").replace(" 3\n", "") + second), /патч/);
});

test("a mismatched patch is rejected at the gateway and when reading a previously sealed receipt", async t => {
  let changed = false;
  const bad = patch.replace("+b\n", "+other\n");
  const substituted = textResult({ ...sizedEvidence, patch: bad, patchSha256: sha(bad) });
  const { gateway, store, lease } = fixture(t, () => changed ? substituted : textResult(sizedEvidence));
  await gateway.createServer(versionedProfile("verify", sizedVersion), "default");
  const request = { ...lease(), arguments: sizedArgs };
  const pending = await gateway.callLeaseTool(request);
  const approved = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(approved.status, "completed");
  const read = () => store.developerWorkspaceEvidence(pending.callId, "default");
  const receipt = read();
  assert.ok(receipt);
  const payload = JSON.stringify(substituted);
  const blob = encryptCredential({ payload, workspaceCallId: pending.callId, workspaceProfile: receipt.profileSha256 }, "test-only");
  store.db.prepare("UPDATE mcp_tool_calls SET result_blob = ?, result_sha256 = ? WHERE id = ?")
    .run(blob, sha(payload), pending.callId);
  assert.throws(read, /патч/);

  changed = true;
  const next = await gateway.callLeaseTool({ ...request, clientCallId: "verify-2" });
  const rejected = await gateway.decideCall(next.callId, "approve", "default", "operator");
  assert.equal(rejected.status, "failed");
  assert.equal(store.developerWorkspaceEvidence(next.callId, "default"), null);
});

test("the coordinator rechecks the final UTF-8 size and both output limits for the new runner", () => {
  const check = (data: object) => checkedWorkspaceEvidence(textResult({ ...sizedEvidence, ...data }), sizedArgs);
  assert.ok(check({ stdout: "я".repeat(4096), stderr: "x".repeat(8192) }));
  for (const invalid of [
    { stdout: "я".repeat(4096) + "x" }, { stderr: "x".repeat(8193) }, { invalidUtf8: true }, { invalidUtf8: null },
    { invalidUtf8: undefined }, { workspaceBytes: 23 }, { workspaceBytes: undefined }, { workspaceBytes: 4194305 },
    { snapshot: { ...sizedSnapshot, fileBytes: {} } },
  ]) assert.throws(() => check(invalid));
  const badText = { ...sizedEvidence, invalidUtf8: true, passed: false, stderr: "bad output" };
  assert.deepEqual(checkedWorkspaceEvidence(textResult(badText, true), sizedArgs), badText);
  assert.throws(() => checkedWorkspaceEvidence(textResult({ ...badText, stdout: "replacement" }, true), sizedArgs));
  const larger = { ...sizedEvidence, workspaceBytes: 23,
    patch: patch.replace("+b", "+я"), patchSha256: sha(patch.replace("+b", "+я")),
    changes: { "demo.py": { beforeSha256: sha("a\n"), afterSha256: sha("я\n") } } };
  const edited = { ...sizedArgs, edits: [{ ...args.edits[0]!, text: "я\n" }] };
  assert.ok(checkedWorkspaceEvidence(textResult(larger), edited));
  assert.throws(() => checkedWorkspaceEvidence(textResult({ ...larger, workspaceBytes: 22 }), edited));
});

test("the edited workspace may use exactly four MiB in either edit order, but never an extra byte", () => {
  const source: Record<string, string> = { "a.py": "a\n", "b.py": "bbbb\n", "test.py": "assert True\n" };
  const cap = 4 * 1024 * 1024;
  let remaining = cap - Object.values(source).reduce((n, text) => n + Buffer.byteLength(text), 0);
  while (remaining > 0) {
    const size = Math.min(128 * 1024, remaining);
    source["data" + Object.keys(source).length] = "x".repeat(size - 1) + "\n";
    remaining -= size;
  }
  const manifest = {
    ...sizedSnapshot, editable: ["a.py", "b.py"],
    files: Object.fromEntries(Object.entries(source).map(([path, text]) => [path, sha(text)])),
    fileBytes: Object.fromEntries(Object.entries(source).map(([path, text]) => [path, Buffer.byteLength(text)])),
  };
  // Digest of this exact 35-file manifest, computed by the Python runner.
  const version = "c887965e39257dd206ba494da4261f2406b3f315421cb02e8109c1daad46774e";
  function verify(growing: string, reverse: boolean) {
    const grow = { path: "a.py", beforeSha256: sha("a\n"), text: growing };
    const shrink = { path: "b.py", beforeSha256: sha("bbbb\n"), text: "b\n" };
    const edits = reverse ? [shrink, grow] : [grow, shrink];
    const diff = "--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-a\n+" + growing + "--- a/b.py\n+++ b/b.py\n@@ -1 +1 @@\n-bbbb\n+b\n";
    const receipt = {
      ...sizedEvidence, snapshot: manifest, snapshotSha256: version, patch: diff, patchSha256: sha(diff),
      workspaceBytes: cap + Buffer.byteLength(growing) - 5,
      changes: Object.fromEntries(edits.map(({ path, beforeSha256, text }) => [path, { beforeSha256, afterSha256: sha(text) }])),
    };
    return checkedWorkspaceEvidence(textResult(receipt), { baseCommit: commit, snapshotSha256: version, edits });
  }
  for (const reverse of [false, true]) {
    assert.equal(verify("aaaa\n", reverse)?.workspaceBytes, cap);
    assert.throws(() => verify("aaaя\n", reverse));
  }
});

function manifestProfile(name: string, version = sizedVersion) {
  const input = versionedProfile(name, version);
  input.sandbox!.tool.inputSchema.$id = "urn:agat:git-workspace:1.3:" + name + ":" + version;
  return input;
}

const identified = { contract: evidence.contract, baseCommit: commit, repository: "demo" };
const read = { ...identified, operation: "inspect", path: "demo.py", text: "a\n", sha256: sha("a\n"), editable: true };
const preview = { ...identified, operation: "diff", patch, patchSha256: sha(patch), changes: evidence.changes };
const receiptFields = { snapshot: sizedSnapshot, snapshotSha256: sizedVersion };

async function previewFixture(t: TestContext, input: CreateMcpServerInput) {
  let response: unknown;
  const { gateway, lease } = fixture(t, () => response);
  await gateway.createServer(input, "default");
  const current = lease();
  const name = input.sandbox!.tool.name;
  let calls = 0;
  return async (data: object, args: Record<string, unknown>, expected = "completed", raw = false) => {
    response = raw ? data : textResult(data);
    const pending = await gateway.callLeaseTool({ ...current, publicName: "dev_" + name + "__" + name,
      arguments: args, clientCallId: name + "-" + ++calls });
    assert.equal(pending.status, "waiting_approval");
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, expected, JSON.stringify({ name, calls, error: result.error }));
    if (expected === "completed") assert.deepEqual(result.result, response);
    else assert.ok(result.result == null);
  };
}

test("inspect binds file contents and the complete list to the registered snapshot even without a supplied hash", async t => {
  const call = await previewFixture(t, manifestProfile("inspect"));
  const args = { baseCommit: commit, path: read.path };
  const report = { ...read, ...receiptFields };
  await call(report, args);
  await call(report, { ...args, snapshotSha256: sizedVersion });
  for (const update of [
    { snapshot: undefined }, { snapshotSha256: snapshotSha256, snapshot }, { snapshotSha256: undefined },
    { path: "2" }, { repository: "other" }, { baseCommit: "c".repeat(40) }, { editable: false },
    { sha256: sha("b\n"), text: "b\n" }, { text: "b\n" }, { operation: "verify" }, { passed: true },
  ]) await call({ ...report, ...update }, args, "failed");
  const test = { ...report, path: "test.py", sha256: sha("assert True\n"), text: "assert True\n", editable: false };
  await call(test, { ...args, path: test.path });
  await call({ ...test, editable: true }, { ...args, path: test.path }, "failed");
  const listing = { ...identified, ...receiptFields, operation: "inspect", files: ["10", "2", "demo.py", "test.py"],
    editable: ["demo.py"], test: "test.py" };
  await call(listing, { baseCommit: commit });
  for (const update of [
    { test: "demo.py" }, { editable: ["2"] }, { files: ["2", "10", "demo.py", "test.py"] },
    { files: ["demo.py", "test.py"] }, { files: ["10", "2", "demo.py", "demo.py", "test.py"] },
  ]) await call({ ...listing, ...update }, { baseCommit: commit }, "failed");
});

test("diff checks the manifest, patch text, byte totals and edit hashes before returning a preview", async t => {
  const call = await previewFixture(t, manifestProfile("diff"));
  const data = { ...preview, ...receiptFields, workspaceBytes: 22 };
  await call(data, sizedArgs);
  const altered = patch.replace("+b\n", "+c\n");
  for (const update of [
    { patch: altered, patchSha256: sha(altered) }, { patchSha256: sha("other") }, { snapshot: undefined },
    { workspaceBytes: 23 }, { workspaceBytes: undefined }, { changes: null }, { changes: {} }, { changes: [] },
    { changes: { "demo.py": { ...evidence.changes["demo.py"], afterSha256: sha("c\n") } } },
    { snapshot: { ...sizedSnapshot, editable: ["2"] } }, { command: evidence.command }, { passed: true },
  ]) await call({ ...data, ...update }, sizedArgs, "failed");
  await call(textResult(data, true), sizedArgs, "failed", true);
  await call({ ...textResult(data), structuredContent: { passed: true } }, sizedArgs, "failed", true);
  await call({ content: [{ ...textResult(data).content[0], other: "different" }], isError: false }, sizedArgs, "failed", true);
  await call({ content: [...textResult(data).content, ...textResult(data).content], isError: false }, sizedArgs, "failed", true);
  const refused = { content: [{ type: "text", text:
    "Workspace operation rejected. Check base, snapshotSha256, editable paths, hashes and limits." }], isError: true };
  await call(refused, sizedArgs, "completed", true);
  await call({ ...refused, structuredContent: {} }, sizedArgs, "failed", true);
});

test("older pinned checkouts keep their proven read and preview formats", async t => {
  const request = { baseCommit: commit, path: read.path };
  const inspect = await previewFixture(t, profile("inspect"));
  await inspect(read, request);
  await inspect({ ...read, text: "b\n" }, request, "failed");
  const oldDiff = await previewFixture(t, profile("diff"));
  await oldDiff(preview, args);
  const list = { ...identified, operation: "inspect", files: ["10", "2", "demo.py", "test.py"], editable: ["demo.py"], test: "test.py" };
  await inspect(list, { baseCommit: commit });
  const versioned = await previewFixture(t, versionedProfile("inspect"));
  await versioned({ ...read, snapshotSha256 }, request);
  await versioned({ ...list, snapshotSha256, snapshot }, { baseCommit: commit });
  const sized = await previewFixture(t, versionedProfile("inspect", sizedVersion));
  await sized({ ...list, ...receiptFields }, { baseCommit: commit });
  await sized({ ...read, snapshotSha256: sizedVersion }, request);
  const previous = await previewFixture(t, versionedProfile("diff", sizedVersion));
  await previous({ ...preview, snapshotSha256: sizedVersion, workspaceBytes: 22 }, sizedArgs);
  await versioned({ ...read, snapshotSha256: sizedVersion }, request, "failed");
  const diff = await previewFixture(t, versionedProfile("diff"));
  await diff({ ...preview, snapshotSha256 }, versionedArgs);
  await diff({ ...preview, snapshotSha256, patch: patch + patch, patchSha256: sha(patch + patch) }, versionedArgs, "failed");
});

test("new profiles require byte accounting even for an internally valid v1 snapshot", async t => {
  const inspect = await previewFixture(t, manifestProfile("inspect", snapshotSha256));
  await inspect({ ...read, snapshotSha256, snapshot }, { baseCommit: commit, path: read.path }, "failed");
  const diff = await previewFixture(t, manifestProfile("diff", snapshotSha256));
  await diff({ ...preview, snapshotSha256, snapshot }, versionedArgs, "failed");
  const verify = await previewFixture(t, manifestProfile("verify", snapshotSha256));
  await verify(versionedEvidence, versionedArgs, "failed");
  const current = await previewFixture(t, manifestProfile("verify"));
  await current(sizedEvidence, sizedArgs);
  await current({ ...sizedEvidence, other: true }, sizedArgs, "failed");
  assert.throws(() => checkedWorkspaceEvidence({ ...textResult(sizedEvidence), structuredContent: {} }, sizedArgs));
});

test("readiness requires all three profiles to use the same manifest mode", async t => {
  const { gateway } = fixture(t);
  const ready = () => managedTools(gateway.listServers("default")).workspace;
  await gateway.createServer(manifestProfile("inspect"), "default");
  await gateway.createServer(manifestProfile("diff"), "default");
  await gateway.createServer(versionedProfile("verify", sizedVersion), "default");
  assert.equal(ready(), false);
  await gateway.createServer({ ...manifestProfile("verify"), namespace: "new_verify", name: "new verify" }, "default");
  assert.equal(ready(), true);
  const missing = profile("inspect");
  missing.sandbox!.tool.inputSchema.$id = manifestProfile("inspect").sandbox!.tool.inputSchema.$id;
  assert.throws(() => normalizeMcpServerInput(missing), /схеме/);
  for (const name of ["inspect", "diff", "verify"]) {
    const other = manifestProfile(name);
    other.sandbox!.command!.push("extra");
    assert.throws(() => normalizeMcpServerInput(other), /схеме/);
  }
});

test("Git readiness cannot combine probes for different checkouts or edit schemas", async t => {
  const { gateway } = fixture(t);
  const ready = () => managedTools(gateway.listServers("default"));
  const unavailable = { stdio: true, workspace: false };
  await gateway.createServer(versionedProfile("inspect"), "default");
  await gateway.createServer(versionedProfile("diff"), "default");
  const other = await gateway.createServer(versionedProfile("verify", "a".repeat(64)), "default");
  assert.deepEqual(ready(), unavailable);
  async function add(prefix: string, input: CreateMcpServerInput) {
    return gateway.createServer({ ...input, name: prefix + " git", namespace: prefix + "_git" }, "default");
  }
  await add("old", profile("verify"));
  await add("commit", versionedProfile("verify", snapshotSha256, "b".repeat(40)));
  await add("short", versionedProfile("verify", snapshotSha256, commit.slice(1)));
  await add("partial", versionedProfile("verify", snapshotSha256.slice(1)));
  const otherImage = versionedProfile();
  otherImage.sandbox!.image = image.replace(/a{64}$/, "b".repeat(64));
  await add("image", otherImage);
  const incompatible = versionedProfile();
  const properties = incompatible.sandbox!.tool.inputSchema.properties as Record<string, unknown>;
  properties.edits = { type: "array", maxItems: 3 };
  await add("limited", incompatible);
  const optional = versionedProfile();
  optional.sandbox!.tool.inputSchema.required = ["baseCommit", "edits"];
  await add("optional", optional);
  assert.deepEqual(ready(), unavailable);

  const settings = await add("compatible", versionedProfile());
  assert.deepEqual(ready(), { stdio: true, workspace: true });
  const servers = gateway.listServers("default");
  const match = servers.find(item => item.id === settings.id)!;
  const probe = (match.tools as Record<string, unknown>[])[0]!;
  for (const invalid of [
    { tools: [{ ...probe, verifiedStdioProfile: "0".repeat(64) }] },
    { tools: [{ ...probe, verifiedStdioServer: "2".repeat(64) }] },
    { tools: [] }, { requiresToolReview: true }, { enabled: false }, { lastError: "offline" },
  ]) assert.deepEqual(managedTools(servers.map(row => row === match ? { ...row, ...invalid } : row)), unavailable);
  gateway.setToolPolicy(String(settings.id), "verify", "deny", "default");
  assert.deepEqual(ready(), unavailable);
  // A second complete set stays usable regardless of the first one's policy.
  await add("anotherread", versionedProfile("inspect", "a".repeat(64)));
  await add("anotherdiff", versionedProfile("diff", "a".repeat(64)));
  assert.deepEqual(ready(), { stdio: true, workspace: true });
  gateway.updateServer(String(other.id), { enabled: false }, "default");
  assert.deepEqual(ready(), unavailable);
});

test("matching arrays that cannot accept a file replacement are not a Git workspace", async t => {
  const { gateway } = fixture(t);
  await gateway.createServer(versionedProfile("inspect"), "default");
  for (const name of ["diff", "verify"]) {
    const input = versionedProfile(name);
    const properties = input.sandbox!.tool.inputSchema.properties as Record<string, unknown>;
    properties.edits = { type: "array", maxItems: 0 };
    const server = await gateway.createServer(input, "default");
    assert.equal(server.lastError, null);
    assert.equal((server.tools as unknown[]).length, 1);
  }
  assert.deepEqual(managedTools(gateway.listServers("default")), { stdio: true, workspace: false });
});

test("STDIO catalog cleanup follows each probe and never becomes a tool call", async t => {
  const { gateway, sandbox, store } = fixture(t);
  store.createProject({ id: "other", name: "Other" });
  const probes: string[] = [];
  const execute = sandbox.execute.bind(sandbox);
  sandbox.execute = async request => {
    assert.equal(request.arguments.mode, "catalog");
    probes.push(request.callId);
    const result = await execute(request);
    const report = { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested",
      projectId: "default", probeId: "private-probe", token: "private-option" } as const;
    request.onCleanup?.(report);
    if (probes.length === 2) request.onCleanup?.(report);
    if (probes.length === 3) throw new Error("private-exception");
    return result;
  };
  const server = await gateway.createServer(profile(), "other");
  const serverId = String(server.id);
  const digest = store.getMcpServerConnection(serverId, "other")!.sandbox!.profileSha256;
  assert.equal(server.lastError, null);
  assert.equal((await gateway.syncServer(serverId))?.lastError, null);
  await assert.rejects(gateway.syncServer(serverId, "other"), /./);
  assert.ok(gateway.listServers("other")[0]!.lastError);
  const audit = store.listEvents(0, 200, "other").filter(e => e.type === "mcp.catalog.cleanup");
  assert.equal(new Set(probes).size, 3);
  assert.deepEqual(audit.map(e => e.data?.probeId), probes);
  assert.deepEqual(audit.map(e => e.data?.status), ["requested", "review", "requested"]);
  assert.deepEqual(audit.map(e => e.level), ["info", "warn", "info"]);
  for (const event of audit) {
    assert.equal(event.runId, null);
    assert.equal(event.data?.projectId, "other");
    assert.equal(event.data?.serverId, serverId);
    assert.equal(event.data?.sandboxProfileSha256, digest);
    assert.equal(event.data?.callId, undefined);
  }
  assert.doesNotMatch(JSON.stringify(audit), /private-/);
  assert.equal(store.listEvents().some(e => e.type === "mcp.catalog.cleanup"), false);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM mcp_tool_calls").get()?.n, 0);
});

test("removing or changing a server mid-probe keeps the original project and profile for cleanup", async t => {
  for (const mode of ["remove", "change"]) {
    const { gateway, store, sandbox } = fixture(t);
    store.createProject({ id: "other", name: "Other" });
    const id = String((await gateway.createServer(profile(), "other")).id);
    const digest = store.getMcpServerConnection(id, "other")!.sandbox!.profileSha256;
    const execute = sandbox.execute.bind(sandbox);
    sandbox.execute = async request => {
      const result = await execute(request);
      request.assertAllowed("submitted");
      if (mode === "remove") assert.equal(gateway.deleteServer(id, "other"), true);
      else gateway.updateServer(id, { sandbox: { ...profile().sandbox!, image: image.replace(/a{64}$/, "b".repeat(64)) } }, "other");
      request.onCleanup?.({ job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
      return result;
    };
    await assert.rejects(gateway.syncServer(id, "other"), { message: bridgeCatalogText.changed });
    const events = store.listEvents(0, 200, "other");
    const audit = events.filter(e => e.type === "mcp.catalog.cleanup");
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.data?.status, "review");
    assert.equal(audit[0]?.data?.networkPolicy, "retained");
    assert.equal(audit[0]?.data?.serverId, id);
    assert.equal(audit[0]?.data?.sandboxProfileSha256, digest);
    assert.equal(events.filter(e => e.type === "mcp.catalog.synced").length, 1);
    assert.equal(store.listEvents().some(e => e.type === "mcp.catalog.cleanup"), false);
    assert.equal(managedTools(gateway.listServers("other")).stdio, false);
  }
});

test("the project named global keeps MCP events local while shared notices remain visible", async t => {
  const { gateway, store, sandbox } = fixture(t);
  store.createProject({ id: "global", name: "Team" });
  const execute = sandbox.execute.bind(sandbox);
  sandbox.execute = async request => {
    request.onCleanup?.({ job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
    return execute(request);
  };
  store.db.prepare("INSERT INTO events (level,type,message,project_id,created_at) VALUES (?,?,?,?,?)")
    .run("info", "system.ready", "ready", "global", new Date().toISOString());
  const id = String((await gateway.createServer(profile(), "global")).id);
  const last = store.listEvents().at(-1)!.id;
  const actor = { subject: "test", display: "operator" };
  store.setMcpEmergencyDeny(true, "pause", actor);
  store.setMcpEmergencyDeny(false, "resume", actor);
  const switches = ["mcp.emergency_deny.enabled", "mcp.emergency_deny.disabled"];
  const byProject = (project: string) => [
    store.listEvents(0, 200, project),
    store.getOverview(project).events as ReturnType<typeof store.listEvents>,
  ];
  for (const events of byProject("global")) {
    assert.ok(events.some(e => e.type === "mcp.catalog.cleanup" && e.data?.serverId === id));
    assert.ok(events.some(e => e.type === "mcp.catalog.synced" && e.data?.serverId === id));
    assert.deepEqual(events.map(e => e.type).filter(type => switches.includes(type)), switches);
    assert.ok(events.some(e => e.type === "system.ready"));
  }
  for (const events of byProject("default")) {
    assert.deepEqual(events.map(e => e.type).filter(type => type.startsWith("mcp.")), switches);
    assert.ok(events.some(e => e.type === "system.ready"));
  }
  assert.deepEqual(store.listEvents(last).map(e => e.type), switches);
  assert.equal(store.listEvents(store.listEvents().at(-1)!.id).length, 0);
});

test("a legacy catalog check can follow submission even when it omits the phase", async t => {
  for (const retained of [true, false]) {
    const { store, sandbox, gateway } = fixture(t);
    const id = String((await gateway.createServer(profile(), "default")).id);
    sandbox.execute = async request => {
      gateway.updateServer(id, { sandbox: { ...profile().sandbox!, image: image.replace(/a{64}$/, "b".repeat(64)) } }, "default");
      try { request.assertAllowed(); }
      finally {
        request.onCleanup?.(retained
          ? { job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" }
          : { job: "not_submitted", secret: "not_submitted", networkPolicy: "not_submitted" });
      }
      throw new Error("unexpected approval");
    };
    await assert.rejects(gateway.syncServer(id), { message: bridgeCatalogText.changed });
    assert.equal(managedTools(gateway.listServers("default")).stdio, false);
    const audit = store.listEvents().filter(e => e.type === "mcp.catalog.cleanup");
    assert.deepEqual(audit.map(e => [e.data?.status, e.data?.networkPolicy]), [
      ["review", retained ? "retained" : "unconfirmed"],
    ]);
  }
});

test("probe cleanup never changes catalog state on failed audit or contradictory adapter report", async t => {
  const { gateway, store, sandbox } = fixture(t);
  const execute = sandbox.execute.bind(sandbox);
  sandbox.execute = async request => {
    const result = await execute(request);
    request.onCleanup?.({ job: "not_submitted", secret: "not_submitted", networkPolicy: "not_submitted" });
    return result;
  };
  const id = String((await gateway.createServer(profile(), "default")).id);
  const audit = () => store.listEvents().filter(e => e.type === "mcp.catalog.cleanup");
  assert.deepEqual(audit().map(e => e.data?.status), ["review"]);
  const warnings = t.mock.method(console, "warn", () => {});
  store.db.exec(`CREATE TRIGGER probe_error BEFORE INSERT ON events WHEN NEW.type='mcp.catalog.cleanup'
    BEGIN SELECT RAISE(ABORT, 'private-db-error'); END;`);
  assert.equal((await gateway.syncServer(id))?.lastError, null);
  assert.equal(managedTools(gateway.listServers("default")).stdio, true);
  sandbox.execute = async req => {
    req.onCleanup?.({ job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
    throw new WorkerLauncherError(503, "private-transport");
  };
  await assert.rejects(gateway.syncServer(id), e => e instanceof WorkerLauncherError && e.status === 503);
  assert.equal(managedTools(gateway.listServers("default")).stdio, false);
  assert.equal(audit().length, 1);
  assert.deepEqual(warnings.mock.calls.map(c => c.arguments), Array(2).fill(["Не удалось записать состояние очистки sandbox"]));
});

test("isolated catalog failures never expose an adapter exception in storage or historical views", async t => {
  const { store, gateway, sandbox } = fixture(t);
  const foreign = new Error("PRIVATE catalog\u0000input", { cause: "PRIVATE cause" });
  foreign.name = "PRIVATE status";
  sandbox.execute = async () => { throw foreign; };
  const id = String((await gateway.createServer(profile(), "default")).id);
  const message = gateway.listServers("default")[0]!.lastError;
  assert.match(String(message), /каталог изолированного инструмента/);
  await assert.rejects(gateway.syncServer(id), error => {
    assert.ok(error instanceof Error);
    assert.deepEqual([error.name, error.message, error.cause], ["Error", message, undefined]);
    assert.doesNotMatch(String(error.stack), /PRIVATE/);
    return true;
  });
  const saved = () => store.db.prepare("SELECT last_error FROM mcp_servers WHERE id=?").get(id)!.last_error;
  assert.equal(saved(), message);
  const events = store.db.prepare("SELECT id, data_json FROM events WHERE type='mcp.catalog.failed'").all();
  assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  store.db.prepare("UPDATE mcp_servers SET last_error=? WHERE id=?").run("PRIVATE history", id);
  store.db.prepare("UPDATE events SET data_json=? WHERE id=?")
    .run(JSON.stringify({ serverId: id, transport: "container", error: "PRIVATE history" }), String(events[0]!.id));
  assert.equal(gateway.listServers("default")[0]!.lastError, message);
  assert.equal(store.listEvents().find(e => e.id === events[0]!.id)?.data?.error, message);
  assert.equal(saved(), "PRIVATE history");
});

for (const kind of ["stdio", "container", "wasi"]) {
  test("only local diagnostics reach telemetry, storage, events and retries for " + kind, async t => {
    const { store, gateway, telemetry, lease, executions } = fixture(t, () => {
      const error = new Error("PRIVATE message\u0000", { cause: "PRIVATE cause" });
      error.name = "PRIVATE type";
      if (kind === "wasi") Object.defineProperty(error, "message", { get() { throw new Error("PRIVATE getter"); } });
      throw error;
    });
    const recorded: unknown[] = [];
    const stacks: string[] = [];
    telemetry.withMcpRequest = async (_input, execute) => {
      try { return await execute(); }
      catch (error) {
        assert.ok(error instanceof Error);
        recorded.push([error.name, error.message, error.cause]);
        stacks.push(String(error.stack));
        throw error;
      }
    };
    const input = profile();
    if (kind === "container") input.sandbox!.command = ["/opt/demo/verify"];
    if (kind === "wasi") {
      input.transport = "wasi";
      input.sandbox = { tool: input.sandbox!.tool, moduleBase64: "AGFzbQEAAAA=" };
    }
    await gateway.createServer(input, "default");
    const request = lease();
    const pending = await gateway.callLeaseTool(request);
    assert.equal(pending.status, "waiting_approval");
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /изолированного вызова MCP неизвестен/);
    assert.deepEqual(recorded, [["Error", result.error, undefined]]);
    assert.equal(stacks.length, 1);
    assert.doesNotMatch(stacks[0]!, /PRIVATE/);
    const runId = store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName)!.runId;
    const action = () => store.listRunMcpActions(runId, "default")!.actions[0]!;
    assert.equal(action().sandboxCleanup, "missing");
    store.recordMcpSandboxCleanup(result.callId, {
      job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested",
    });
    assert.equal(action().sandboxCleanup, "requested");
    assert.equal(action().outcome, "unknown");
    const saved = () => store.db.prepare("SELECT error FROM mcp_tool_calls WHERE id=?").get(result.callId)!.error;
    assert.equal(saved(), result.error);
    const events = store.db.prepare("SELECT id, data_json FROM events WHERE type='mcp.call.failed'").all();
    assert.equal(events.length, 1);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
    const legacy = { ...JSON.parse(String(events[0]!.data_json)), error: "PRIVATE history" };
    store.db.prepare("UPDATE events SET data_json=? WHERE id=?").run(JSON.stringify(legacy), String(events[0]!.id));
    store.db.prepare("UPDATE mcp_tool_calls SET error=? WHERE id=?").run("PRIVATE history", result.callId);
    assert.equal(store.listEvents().find(e => e.id === events[0]!.id)?.data?.error, result.error);
    delete legacy.transport;
    store.db.prepare("UPDATE events SET data_json=? WHERE id=?").run(JSON.stringify(legacy), String(events[0]!.id));
    assert.equal(store.listEvents().find(e => e.id === events[0]!.id)?.data?.error, result.error);
    assert.equal(gateway.getLeaseCall(request.nodeId, request.leaseId, result.callId)?.error, result.error);
    assert.equal((await gateway.callLeaseTool(request)).error, result.error);
    assert.doesNotMatch(JSON.stringify(store.listRecentMcpToolCalls()), /PRIVATE/);
    assert.equal(saved(), "PRIVATE history");
    assert.equal(executions.length, 1);
  });
}

test("STDIO sync preserves trusted HTTP status codes without forwarding the Kubernetes response", async t => {
  const { store, gateway, sandbox } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const adminToken = "local-sandbox-diagnostics-fixture";
  const server = createCoordinatorServer({
    ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, deploymentProfile: "single-user",
    authMode: "legacy", adminToken, oidcEnabled: false, temporalEnabled: false, mcpEnabled: true,
    a2aEnabled: false, localWorkerLauncherEnabled: false,
  }, store, undefined, undefined, gateway);
  const base = await listen(server);
  t.after(() => close(server));
  const unreadable = Object.defineProperty(new WorkerLauncherError(502, "PRIVATE status"), "status", {
    get() { throw new Error("PRIVATE status getter"); },
  });
  for (const [failure, status] of [
    [unreadable, 400],
    [new KubernetesApiError(403, { message: "PRIVATE status" }), 503],
    [new WorkerLauncherError(502, "PRIVATE body"), 502],
    [new WorkerLauncherError(418, "PRIVATE body"), 400],
    [Object.assign(new Error("PRIVATE message"), { status: 503 }), 400],
  ] as const) {
    sandbox.execute = async () => { throw failure; };
    const response = await fetch(base + "/api/v1/mcp/servers/" + id + "/sync", {
      method: "POST", body: "{}", headers: { "content-type": "application/json", "x-agat-admin-token": adminToken },
    });
    const body = await response.text();
    assert.equal(response.status, status, body);
    assert.match(body, /каталог изолированного инструмента/);
    assert.doesNotMatch(body, /PRIVATE/);
  }
});

test("preparation and output limits remain actionable in the isolated tool diagnostic", async t => {
  for (const field of ["arguments", "credential"]) {
    const { gateway, lease } = fixture(t, request => buildSandboxSecret({
      ...request, [field]: field === "arguments" ? { text: "x".repeat(131072) }
        : { type: "test", data: { value: "x".repeat(131072) } },
    }, "fixture"));
    await gateway.createServer(profile(), "default");
    const pending = await gateway.callLeaseTool(lease());
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /128 КиБ. Задание не отправлено/);
  }
  const { gateway, lease } = fixture(t, () => parseSandboxLog(Buffer.from('{"ok":true}'), 2));
  await gateway.createServer(profile(), "default");
  const pending = await gateway.callLeaseTool(lease());
  const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /превышает лимит байтов/);
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test("shutdown drains a tool and a catalog probe through cleanup, refusing new work before mutations", async t => {
  const { gateway, store, sandbox, lease } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const pending = await gateway.callLeaseTool(request);
  const waiting = await gateway.callLeaseTool({ ...request, clientCallId: "another" });
  const execute = sandbox.execute.bind(sandbox);
  const tool = latch(), probe = latch(), entered = latch();
  let count = 0;
  sandbox.execute = async input => {
    const result = await execute(input);
    input.assertAllowed("submitted");
    if (++count === 2) entered.release();
    await (input.arguments.mode === "catalog" ? probe : tool).wait;
    input.onCleanup?.({ job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
    return result;
  };
  const call = gateway.decideCall(pending.callId, "approve", "default", "operator");
  const syncing = assert.rejects(gateway.syncServer(id), { message: bridgeCatalogText.interrupted, status: 503 });
  await entered.wait;
  const stop = gateway.shutdown();
  assert.equal(gateway.shutdown(), stop);
  let done = false;
  const drained = stop.then(() => { done = true; });
  assert.equal(gateway.sandboxSnapshot()?.available, false);
  await assert.rejects(gateway.createServer(profile("inspect"), "default"), { status: 503 });
  await assert.rejects(gateway.syncServer(id), { status: 503 });
  await assert.rejects(gateway.callLeaseTool({ ...request, clientCallId: "late" }), { status: 503 });
  await assert.rejects(gateway.decideCall(waiting.callId, "approve", "default", "operator"), { status: 503 });
  const original = store.listMcpServers("default");
  for (const access of [
    () => gateway.updateServer(id, { enabled: false }, "default"),
    () => gateway.setToolPolicy(id, "verify", "deny", "default"),
    () => gateway.deleteServer(id, "default"),
    () => gateway.listServers("default"),
    () => gateway.getLeaseCall(request.nodeId, request.leaseId, waiting.callId),
    () => gateway.cancelLeaseCall(request.nodeId, request.leaseId, waiting.callId),
  ]) assert.throws(access, { status: 503 });
  assert.equal(original.length, 1);
  assert.deepEqual(store.listMcpServers("default"), original);
  assert.equal(store.getMcpToolCallForLease(request.nodeId, request.leaseId, waiting.callId)?.status, "waiting_approval");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_calls").get()?.n, 2);
  assert.equal(done, false);
  tool.release();
  const failed = await call;
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /неизвестен/);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
  assert.equal(done, false);
  probe.release();
  await drained;
  assert.equal(store.getMcpServerConnection(id)?.catalogFailed, true);
  const events = store.listEvents(0, 200, "default");
  for (const type of ["mcp.catalog.cleanup", "mcp.sandbox.cleanup"]) {
    assert.deepEqual(events.filter(e => e.type === type).map(e => e.data?.status), ["requested"]);
  }
  await syncing;
  assert.equal(count, 2);
});

test("shutdown before a probe submission preserves the verified catalog", async t => {
  const { gateway, store, sandbox } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const revision = store.getMcpServerConnection(id)!.catalog[0]!.verifiedStdioRevision;
  assert.ok(revision);
  sandbox.execute = async request => {
    void gateway.shutdown();
    try { request.assertAllowed("before-submit"); }
    finally { request.onCleanup?.({ job: "not_submitted", secret: "delete_requested", networkPolicy: "not_submitted" }); }
    throw new Error("unexpected submit");
  };
  await assert.rejects(gateway.syncServer(id), { message: bridgeCatalogText.interrupted, status: 503 });
  await gateway.shutdown();
  const current = store.getMcpServerConnection(id)!;
  assert.equal(current.catalogFailed, false);
  assert.equal(current.catalog[0]!.verifiedStdioRevision, revision);
  assert.equal(store.listEvents().filter(e => e.type === "mcp.catalog.cleanup").length, 1);
});

test("shutdown between adapter return and settlement discards the result and waits for audit", async t => {
  const { gateway, telemetry, store, lease } = fixture(t, input => {
    input.onCleanup?.({ job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
    return textResult(evidence);
  });
  await gateway.createServer(profile(), "default");
  const pending = await gateway.callLeaseTool(lease());
  let drain!: Promise<void>;
  telemetry.withMcpRequest = async (_input, execute) => {
    const result = await execute();
    drain = gateway.shutdown();
    return result;
  };
  const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  await drain;
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /неизвестен/);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
  assert.equal(store.listEvents().filter(e => e.type === "mcp.sandbox.cleanup").length, 1);
});

test("shutdown revokes exactly the probed generation across a concurrent rename or new probe", async t => {
  for (const replaced of [false, true]) {
    const { gateway, store, sandbox, identity } = fixture(t);
    const id = String((await gateway.createServer(profile(), "default")).id);
    const original = store.getMcpServerConnection(id)!.catalog[0]!.verifiedStdioRevision;
    assert.ok(original);
    const execute = sandbox.execute.bind(sandbox);
    sandbox.execute = async request => {
      const result = await execute(request);
      request.assertAllowed("submitted");
      sandbox.execute = execute;
      if (replaced) {
        identity.probe = "2".repeat(64);
        await gateway.syncServer(id);
      } else {
        store.updateMcpServer(id, { name: "renamed" }, "default");
      }
      void gateway.shutdown();
      return result;
    };
    await assert.rejects(gateway.syncServer(id), { status: 503, message: bridgeCatalogText.interrupted });
    await gateway.shutdown();
    const current = store.getMcpServerConnection(id)!;
    assert.equal(current.catalogFailed, !replaced);
    if (replaced) {
      assert.equal(current.catalog[0]!.verifiedStdioServer, identity.probe);
      assert.notEqual(current.catalog[0]!.verifiedStdioRevision, original);
    } else {
      assert.equal(current.name, "renamed");
      assert.equal(current.catalog.length, 0);
    }
    const failures = store.listEvents().filter(e => e.type === "mcp.catalog.failed");
    assert.deepEqual(failures.map(e => e.data?.error), replaced ? [] : [bridgeCatalogText.interrupted]);
  }
});

function coordinatorWithGateway(store: AgatStore, gateway: McpGateway, signal?: AbortSignal) {
  const adminToken = "shutdown-test-only";
  const server = createCoordinatorServer({
    ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, deploymentProfile: "single-user",
    authMode: "legacy", adminToken, oidcEnabled: false, temporalEnabled: false, mcpEnabled: true,
    a2aEnabled: false, localWorkerLauncherEnabled: false,
  }, store, undefined, undefined, gateway, undefined, undefined, signal);
  return { server, headers: { "content-type": "application/json", "x-agat-admin-token": adminToken } };
}

for (const mode of ["call", "probe"] as const) {
  test(`coordinator waits for detached MCP ${mode} cleanup after the HTTP server closes`, { timeout: 10_000 }, async t => {
    const { store, gateway, sandbox, lease } = fixture(t);
    const id = String((await gateway.createServer(profile(), "default")).id);
    const pending = mode === "call" ? await gateway.callLeaseTool(lease()) : undefined;
    const entered = latch(), resume = latch(), detached = latch();
    const execute = sandbox.execute.bind(sandbox);
    sandbox.execute = async input => {
      const result = await execute(input);
      input.assertAllowed("submitted");
      entered.release();
      await resume.wait;
      input.onCleanup?.({ job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
      return result;
    };
    const { server, headers } = coordinatorWithGateway(store, gateway);
    const base = await listen(server);
    const client = new AbortController();
    server.once("request", (_request, response) => {
      response.once("close", () => { if (!response.writableFinished) detached.release(); });
    });
    try {
      const path = pending ? "tool-calls/" + pending.callId + "/decision" : "servers/" + id + "/sync";
      const request = fetch(base + "/api/v1/mcp/" + path, {
        method: "POST", body: JSON.stringify(pending ? { decision: "approve" } : {}), headers, signal: client.signal,
      }).then(response => response.status, error => (error as Error).name);
      assert.equal(await Promise.race([entered.wait, request]), undefined);
      client.abort();
      assert.equal(await request, "AbortError");
      await detached.wait;
      const closed = once(server, "close");
      const stopping = server.closeAndDrain();
      assert.equal(server.closeAndDrain(), stopping);
      let drained = false;
      void stopping.then(() => { drained = true; });
      await closed;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(drained, false);
      assert.equal(gateway.sandboxSnapshot()?.available, false);
      resume.release();
      await stopping;
      const events = store.listEvents(0, 200, "default");
      const cleanup = pending ? "mcp.sandbox.cleanup" : "mcp.catalog.cleanup";
      assert.deepEqual(events.filter(e => e.type === cleanup).map(e => e.data?.status), ["requested"]);
      if (pending) {
        assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
        const failed = events.filter(e => e.type === "mcp.call.failed" && e.data?.callId === pending.callId);
        assert.equal(failed.length, 1);
        assert.match(String(failed[0]?.data?.error), /неизвестен/);
      } else {
        assert.equal(store.getMcpServerConnection(id)?.catalogFailed, true);
        assert.equal(events.filter(e => e.type === "mcp.catalog.synced").length, 1);
      }
    } finally {
      client.abort();
      resume.release();
      await server.closeAndDrain();
    }
  });
}

test("an external stop serves 503 until final close drains even a later browser preconnect", { timeout: 10_000 }, async t => {
  for (const alreadyStopped of [true, false]) {
    const { store, gateway } = fixture(t);
    const stop = new AbortController();
    if (alreadyStopped) stop.abort();
    const { server } = coordinatorWithGateway(store, gateway, stop.signal);
    const base = await listen(server);
    stop.abort();
    const accepted = once(server, "connection");
    const idle = connect(Number(new URL(base).port), "127.0.0.1");
    try {
      await accepted;
      const disconnected = once(idle, "close");
      assert.equal(gateway.sandboxSnapshot()?.available, false);
      const refused = await fetch(base + "/api/v1/health");
      assert.equal(refused.status, 503);
      await refused.text();
      await server.closeAndDrain();
      await disconnected;
    } finally {
      idle.destroy();
      await server.closeAndDrain();
    }
  }
});

test("final shutdown bounds a pending request body and permits a prompt finish", { timeout: 12_000 }, async t => {
  for (const finish of [true, false]) {
    const { gateway, store } = fixture(t);
    const id = String((await gateway.createServer(profile(), "default")).id);
    const { server, headers } = coordinatorWithGateway(store, gateway);
    const base = await listen(server);
    const admission = once(server, "request");
    const request = httpRequest(base + "/api/v1/mcp/servers/" + id + "/sync", {
      method: "POST", headers, agent: false,
    });
    let body = "";
    const reply = new Promise<number | string>((resolve, reject) => {
      request.on("error", error => resolve((error as NodeJS.ErrnoException).code ?? "error"));
      request.on("response", response => {
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { body += chunk; });
        response.on("error", reject);
        response.on("end", () => resolve(response.complete ? response.statusCode! : "incomplete"));
      });
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      request.write("{");
      await admission;
      const stopping = server.closeAndDrain();
      if (finish) request.end("}");
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Incomplete request blocked shutdown")), 8_000);
      });
      const [, status] = await Promise.race([Promise.all([stopping, reply]), timeout]);
      assert.equal(status, finish ? 503 : "ECONNRESET");
      if (finish) assert.match(JSON.parse(body).error, /операции MCP временно недоступны/);
      assert.equal(store.listEvents().filter(e => e.type === "mcp.catalog.synced").length, 1);
    } finally {
      clearTimeout(timer);
      request.destroy();
      await server.closeAndDrain();
    }
  }
});

test("a rapid STDIO disable and re-enable ends previous approvals and grants even after a new probe", async t => {
  const { gateway, store, lease, executions } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const tool = { name: "read", inputSchema: { type: "object" as const } };
  const remote = store.createMcpServer({ name: "Remote", namespace: "remote",
    endpoint: "https://tools.invalid", defaultPolicy: "approval" });
  store.saveMcpCatalog(String(remote.id), normalizeCatalogTools("remote", [tool]), 600_000, "private");
  store.createMcpServer({ name: "Local", namespace: "local", transport: "container", defaultPolicy: "approval",
    sandbox: { image, command: ["/tool"], tool } });
  store.createMcpServer({ name: "WASI", namespace: "wasi", transport: "wasi", defaultPolicy: "approval",
    sandbox: { moduleBase64: "AGFzbQEAAAA=", tool } });
  const revision = () => store.getMcpServerConnection(id)!.catalog[0]?.verifiedStdioRevision;
  const original = revision();
  assert.ok(original);
  const request = lease();
  const pending = await gateway.callLeaseTool(request);
  assert.equal(pending.status, "waiting_approval");
  const checkOthers = () => {
    for (const name of ["remote__read", "wasi__read", "local__read"]) {
      assert.ok(store.resolveMcpLeaseTool(request.nodeId, request.leaseId, name), name);
    }
  };
  checkOthers();
  const disabled = gateway.updateServer(id, { enabled: false }, "default")!;
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.tools, []);
  assert.equal(disabled.lastSyncAt, null);
  assert.equal(disabled.catalogExpiresAt, null);
  assert.equal(revision(), undefined);
  checkOthers();
  const resumed = gateway.updateServer(id, { enabled: true }, "default")!;
  assert.equal(resumed.lastSyncAt, null);
  assert.deepEqual(resumed.tools, []);
  const changes = store.listEvents().filter(e => e.type === "mcp.server.updated" && e.data?.serverId === id);
  assert.deepEqual(changes.map(e => [e.data?.enabled, e.data?.catalogReset]), [[false, true], [true, false]]);
  assert.equal(managedTools(gateway.listServers("default")).stdio, false);
  await gateway.syncServer(id);
  assert.ok(revision());
  assert.notEqual(revision(), original);
  checkOthers();
  assert.equal(managedTools(gateway.listServers("default")).stdio, true);
  const decision = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(decision.status, "rejected");
  await assert.rejects(gateway.callLeaseTool({ ...request, clientCallId: "stale" }), /не разрешён/);
  assert.equal(executions.length, 0);
  store.completeLease(request.nodeId, request.leaseId, "New check");
  const next = await gateway.callLeaseTool(lease());
  assert.equal((await gateway.decideCall(next.callId, "approve", "default", "operator")).status, "completed");
  assert.equal(executions.length, 1);
});

test("a rapid STDIO disable and re-enable cannot finish a submitted job or repeat its possible write", async t => {
  const { gateway, store, lease, executions } = fixture(t, async input => {
    input.assertAllowed("submitted");
    store.updateMcpServer(id, { enabled: false });
    store.updateMcpServer(id, { enabled: true });
    await gateway.syncServer(id);
    try { input.assertAllowed("submitted"); }
    finally { input.onCleanup?.({ job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" }); }
    return textResult(evidence);
  });
  const id = String((await gateway.createServer(profile(), "default")).id);
  const request = lease();
  const run = store.resolveMcpLeaseTool(request.nodeId, request.leaseId, request.publicName)!.runId;
  const pending = await gateway.callLeaseTool(request);
  const decision = await gateway.decideCall(pending.callId, "approve", "default", "operator");
  assert.equal(decision.status, "failed");
  assert.match(decision.error ?? "", /неизвестен/);
  assert.equal(store.developerWorkspaceEvidence(pending.callId, "default"), null);
  const actions = store.listRunMcpActions(run, "default")!.actions;
  assert.deepEqual(actions.map(item => [item.outcome, item.sandboxCleanup]), [["unknown", "requested"]]);
  assert.equal(store.failLease(request.nodeId, request.leaseId, "interrupted").retrying, false);
  assert.equal(executions.length, 1);
});

test("a rapid STDIO disable and re-enable interrupts an earlier probe before its next submit", async t => {
  for (const previous of [true, false]) {
    const { store, sandbox, gateway } = fixture(t);
    const id = String((previous ? await gateway.createServer(profile(), "default") : store.createMcpServer(profile())).id);
    const execute = sandbox.execute.bind(sandbox);
    let submitted = 0;
    sandbox.execute = async input => {
      store.updateMcpServer(id, { enabled: false });
      store.updateMcpServer(id, { enabled: true });
      input.assertAllowed("before-submit");
      submitted++;
      return execute(input);
    };
    await assert.rejects(gateway.syncServer(id), { message: bridgeCatalogText.changed });
    assert.equal(submitted, 0);
    assert.equal(managedTools(gateway.listServers("default")).stdio, false);
    sandbox.execute = execute;
    await gateway.syncServer(id);
    assert.equal(managedTools(gateway.listServers("default")).stdio, true);
  }
});

test("a retained STDIO server with history cannot restore the old probe on reactivation", async t => {
  const { store, gateway, lease } = fixture(t);
  const id = String((await gateway.createServer(profile(), "default")).id);
  const original = store.getMcpServerConnection(id)!.catalog[0]!.verifiedStdioRevision;
  const pending = await gateway.callLeaseTool(lease());
  assert.equal((await gateway.decideCall(pending.callId, "approve", "default", "operator")).status, "completed");
  assert.equal(gateway.deleteServer(id, "default"), true);
  assert.equal(store.getMcpServerConnection(id)!.enabled, false);
  const restored = gateway.updateServer(id, { enabled: true }, "default")!;
  assert.deepEqual(restored.tools, []);
  const update = store.listEvents().find(e => e.type === "mcp.server.updated" && e.data?.serverId === id);
  assert.equal(update?.data?.catalogReset, true);
  await gateway.syncServer(id);
  const revision = store.getMcpServerConnection(id)!.catalog[0]!.verifiedStdioRevision;
  assert.ok(revision);
  assert.notEqual(original, revision);
  assert.deepEqual(store.developerWorkspaceEvidence(pending.callId, "default")?.evidence, evidence);
});
