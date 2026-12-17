import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { programmaticFixture } from "./helpers/programmatic-access.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => !key.startsWith("AGAT_") && value !== undefined)) as Record<string, string>;

async function command(args: string[], env: Record<string, string> = cleanEnv, entry = cli) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ["--import", "tsx", entry, ...args], { cwd: root, env, timeout: 15_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? typeof error.code === "number" ? error.code : 1 : 0, stdout, stderr });
    });
  });
}

function data(result: unknown): Record<string, unknown> {
  const payload = result as { content: Array<{ type: string; text?: string }> };
  const text = payload.content.find((item) => item.type === "text")?.text;
  assert.ok(text); return JSON.parse(text);
}

test("CLI executes tasks and processes with caller identity, JSON input and actionable nonzero errors", async (t) => {
  const f = await programmaticFixture(); t.after(() => f.cleanup());
  const dir = await mkdtemp(path.join(os.tmpdir(), "agat-cli-test-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "access-token");
  await writeFile(tokenFile, f.token("operator"), { mode: 0o600 });
  const connection = ["--url", f.url, "--project", "alpha", "--token-file", tokenFile];
  const help = await command(["--help"]); assert.equal(help.code, 0); assert.match(help.stdout, /Agat CLI/);
  const executable = path.join(dir, "agat"); await symlink(cli, executable);
  const installed = await command(["--version"], cleanEnv, executable); assert.equal(installed.code, 0, installed.stderr);
  assert.equal(installed.stdout.trim(), "1.7.0");
  const list = await command(["agents", "list", ...connection]); assert.equal(list.code, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).agents.some((agent: { id: string }) => agent.id === f.agentId), true);
  assert.equal(list.stdout.includes("Private beta"), false);
  const a2a = await command(["api", "GET", "/a2a", ...connection]); assert.equal(a2a.code, 0, a2a.stderr);
  const deployment = await command(["api", "GET", "/deployment", ...connection]);
  assert.equal(deployment.code, 0, deployment.stderr);
  assert.equal(JSON.parse(deployment.stdout).profile, "lite");
  for (const args of [["runs", "replay", "absent"], ["call", "agents.list"]]) {
    const invalid = await command([...args, "--data", "null", ...connection]);
    assert.equal(invalid.code, 2, invalid.stderr);
    assert.equal(JSON.parse(invalid.stderr).error.code, "USAGE");
  }
  const absent = await command(["runs", "replay", f.foreignRunId, "--data", "{}", ...connection]);
  assert.equal(absent.code, 5, absent.stderr);
  const inputFile = path.join(dir, "input.txt"); await writeFile(inputFile, "Task from a file");
  const created = await command(["run", "--agent", f.agentId, "--input", `@${inputFile}`, "--name", "CLI test", ...connection]);
  assert.equal(created.code, 0, created.stderr);
  const runId = JSON.parse(created.stdout).id;
  assert.equal(f.store.getRun(runId, "alpha")?.input, "Task from a file");
  const read = await command(["runs", "get", runId, ...connection]); assert.equal(read.code, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).id, runId);
  const started = await command(["processes", "start", f.processId, "--data", '{"input":"CLI review"}', ...connection]);
  assert.equal(started.code, 0, started.stderr); assert.equal(JSON.parse(started.stdout).status, "waiting_approval");
  const fileBody = path.join(dir, "start.json");
  await writeFile(fileBody, JSON.stringify({ files: [{ name: "source.txt", contentBase64: Buffer.from("CLI document").toString("base64") }] }));
  const fileStart = await command(["processes", "start", f.processId, "--data", `@${fileBody}`, ...connection]);
  assert.equal(fileStart.code, 0, fileStart.stderr);
  assert.equal(f.store.getRun(JSON.parse(fileStart.stdout).runId, "alpha")?.input, "CLI document");
  await writeFile(tokenFile, f.token("viewer"));
  const denied = await command(["run", "--agent", f.agentId, "--input", "Denied", ...connection]);
  assert.equal(denied.code, 4, denied.stderr); assert.equal(denied.stdout, ""); assert.equal(JSON.parse(denied.stderr).error.status, 403);
  const directDenied = await command(["api", "POST", "/runs", "--data", JSON.stringify({ name: "Denied", input: "Denied", agentIds: [f.agentId] }), ...connection]);
  assert.equal(directDenied.code, 4);
  const foreign = await command(["runs", "get", f.foreignRunId, ...connection]); assert.equal(foreign.code, 5);
  const malformed = await command(["runs", "create", "--data", "{bad", ...connection]); assert.equal(malformed.code, 2);
  assert.equal((await command(["agents", "list", "--url", f.url, "--project", "alpha"])).code, 3);
});

test("CLI publishes only the reviewed draft on request and still accepts a bare ID", async (t) => {
  const f = await programmaticFixture(); t.after(() => f.cleanup());
  const env = { ...cleanEnv, AGAT_ACCESS_TOKEN: f.token("designer") };
  const call = (...args: string[]) => command([...args, "--url", f.url, "--project", "alpha"], env);
  const id = f.processId;
  const original = await call("processes", "get", id);
  assert.equal(original.code, 0, original.stderr);
  const { draftRevision, draftGraph } = JSON.parse(original.stdout);
  const input = { name: "First edit", graph: draftGraph, expectedDraftRevision: draftRevision };
  const write = await call("processes", "update", id, "--data", JSON.stringify(input));
  assert.equal(write.code, 0, write.stderr);
  const saved = JSON.parse(write.stdout);
  assert.notEqual(saved.draftRevision, draftRevision);
  const stale = JSON.stringify({ expectedDraftRevision: draftRevision });
  for (const result of [
    await call("processes", "publish", id, "--data", stale),
    await call("call", "processes.update", "--data", JSON.stringify({ id, body: { ...input, name: "Stale edit" } })),
  ]) {
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).error.code, "PROCESS_DRAFT_CONFLICT");
    assert.equal(JSON.parse(result.stderr).error.status, 409);
    assert.equal(result.stderr.includes(env.AGAT_ACCESS_TOKEN), false);
  }
  for (const invalid of ["null", "{}", JSON.stringify({ expectedRevision: saved.draftRevision })]) {
    assert.equal((await call("processes", "publish", id, "--data", invalid)).code, 2);
  }
  assert.equal((await call("processes", "get", id, "--data", stale)).code, 2);
  assert.equal(f.store.getProcess(id, "alpha")?.draftRevision, saved.draftRevision);
  assert.equal(f.store.getProcess(id, "alpha")?.publishedVersion, 1);
  const publish = await call("processes", "publish", id, "--data", JSON.stringify({ expectedDraftRevision: saved.draftRevision }));
  assert.equal(publish.code, 0, publish.stderr);
  assert.equal(JSON.parse(publish.stdout).publishedVersion, 2);
  assert.equal(JSON.parse(publish.stdout).name, "First edit");
  const legacy = await call("processes", "update", id, "--data", JSON.stringify({ name: "Without guard", graph: draftGraph }));
  assert.equal(legacy.code, 0, legacy.stderr);
  const byId = await call("processes", "publish", id);
  assert.equal(byId.code, 0, byId.stderr);
  assert.equal(JSON.parse(byId.stdout).publishedVersion, 3);
});

for (const modern of [false, true]) {
  test(`MCP stdio ${modern ? "2026" : "legacy"} uses role-filtered discovery and rechecks identity after token rotation`, async (t) => {
    const f = await programmaticFixture(); t.after(() => f.cleanup());
    const dir = await mkdtemp(path.join(os.tmpdir(), "agat-mcp-test-")); t.after(() => rm(dir, { recursive: true, force: true }));
    const tokenFile = path.join(dir, "access-token"); await writeFile(tokenFile, f.token("viewer"), { mode: 0o600 });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", cli, "mcp", "--url", f.url, "--project", "alpha", "--token-file", tokenFile],
      env: cleanEnv, cwd: root, stderr: "pipe" });
    let stderr = ""; transport.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    const client = new Client({ name: "agat-integration-test", version: "1.0.0" }, modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
    t.after(() => client.close());
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes("agat_runs_get")); assert.equal(names.includes("agat_runs_create"), false);
    const directDenied = await client.callTool({ name: "agat_api", arguments: { method: "POST", path: "/runs",
      body: { name: "Direct denied", input: "Denied", agentIds: [f.agentId] } } });
    assert.equal((data(directDenied).error as { status: number }).status, 403);
    const arbitrary = await client.callTool({ name: "agat_api", arguments: { method: "GET", path: "https://evil.example/api/v1/agents" } });
    assert.equal(arbitrary.isError, true);
    const impersonation = await client.callTool({ name: "agat_api", arguments: { method: "GET", path: "/runs",
      projectId: "beta", headers: { "x-agat-role": "admin" } } });
    assert.equal(impersonation.isError, true);
    const denied = await client.callTool({ name: "agat_runs_create", arguments: { body: { name: "Denied", input: "Denied", agentIds: [f.agentId] } } });
    assert.equal(denied.isError, true); assert.equal((data(denied).error as { status: number }).status, 403);
    await writeFile(tokenFile, f.token("operator"));
    const adminDenied = await client.callTool({ name: "agat_api", arguments: { method: "PATCH", path: "/settings/scheduler", body: { mode: "sequential" } } });
    assert.equal((data(adminDenied).error as { status: number }).status, 403);
    assert.ok((await client.listTools()).tools.some((tool) => tool.name === "agat_runs_create"));
    const created = await client.callTool({ name: "agat_runs_create", arguments: { body: { name: "MCP task", input: "MCP input", agentIds: [f.agentId] } } });
    assert.equal(created.isError, undefined);
    const runId = String(data(created).id); assert.equal(f.store.getRun(runId, "alpha")?.input, "MCP input");
    const read = await client.callTool({ name: "agat_runs_get", arguments: { id: runId } }); assert.equal(data(read).id, runId);
    const started = await client.callTool({ name: "agat_processes_start", arguments: { id: f.processId, body: { input: "MCP review" } } });
    assert.equal(data(started).status, "waiting_approval");
    const fileStart = await client.callTool({ name: "agat_processes_start", arguments: { id: f.processId,
      body: { files: [{ name: "source.txt", contentBase64: Buffer.from("MCP document").toString("base64") }] } } });
    assert.equal(fileStart.isError, undefined);
    assert.equal(f.store.getRun(String(data(fileStart).runId), "alpha")?.input, "MCP document");
    const approvalId = (f.store.getOverview("alpha").approvals as Array<{ stageId: string; runId: string }>)
      .find((item) => item.runId === data(started).runId)!.stageId;
    const approval = await client.callTool({ name: "agat_approvals_decide", arguments: { id: approvalId, body: { decision: "approve" } } });
    assert.equal(approval.isError, undefined); assert.equal(f.store.getProcessInstance(String(data(started).id), "alpha")?.status, "completed");
    await writeFile(tokenFile, f.token("viewer"));
    const id = f.processId;
    const draft = data(await client.callTool({ name: "agat_processes_get", arguments: { id } }));
    const publish = (revision?: unknown, processId = id) => client.callTool({ name: "agat_processes_publish",
      arguments: { id: processId, ...(revision === undefined ? {} : { body: { expectedDraftRevision: revision } }) } });
    assert.equal((data(await publish(draft.draftRevision)).error as { status: number }).status, 403);
    await writeFile(tokenFile, f.token("designer"));
    const tool = (await client.listTools()).tools.find(entry => entry.name === "agat_processes_publish");
    assert.deepEqual(tool?.inputSchema.required, ["id"]);
    assert.match(JSON.stringify(tool?.inputSchema), /expectedDraftRevision/);
    const saved = data(await client.callTool({ name: "agat_processes_update", arguments: { id, body: {
      name: "Reviewed in MCP", graph: draft.draftGraph, expectedDraftRevision: draft.draftRevision,
    } } }));
    assert.match(String(saved.draftRevision), /^[0-9a-f]{64}$/);
    assert.notEqual(saved.draftRevision, draft.draftRevision);
    assert.equal((data(await publish(saved.draftRevision, f.foreignProcessId)).error as { status: number }).status, 404);
    const stale = data(await publish(draft.draftRevision)).error as { code: string; status: number };
    assert.equal(stale.code, "PROCESS_DRAFT_CONFLICT");
    assert.equal(stale.status, 409);
    assert.equal(f.store.getProcess(id, "alpha")?.publishedVersion, 1);
    assert.equal(data(await publish(saved.draftRevision)).publishedVersion, 2);
    assert.equal((data(await publish(saved.draftRevision)).error as { status: number }).status, 409);
    assert.equal(data(await publish()).publishedVersion, 2);
    await writeFile(tokenFile, f.token("viewer"));
    const forbiddenAgain = await client.callTool({ name: "agat_runs_cancel", arguments: { id: runId } });
    assert.equal(forbiddenAgain.isError, true); assert.notEqual(f.store.getRun(runId, "alpha")?.status, "cancelled");
    const foreign = await client.callTool({ name: "agat_runs_get", arguments: { id: f.foreignRunId } });
    assert.equal((data(foreign).error as { status: number }).status, 404);
    await writeFile(tokenFile, f.token("viewer", { exp: 1 }));
    const expired = await client.callTool({ name: "agat_runs_get", arguments: { id: runId } });
    assert.equal((data(expired).error as { status: number }).status, 401);
    assert.equal(stderr.includes("access-token"), false);
  });
}
