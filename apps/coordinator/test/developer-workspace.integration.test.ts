// Local, opt-in check. Only the Kubernetes control plane is a fixture.
// The immutable Git snapshot, MCP gateway, Job payload, isolated bridge,
// program under test and persisted receipts all use the regular code.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { AgatStore } from "../src/database.js";
import { KubernetesApiError, parseSandboxLog, type KubernetesTransport } from "../src/local-workers.js";
import { managedTools } from "../src/managed-stdio.js";
import { McpGateway } from "../src/mcp.js";
import { KubernetesSandboxExecutor } from "../src/sandbox.js";
import { CoordinatorTelemetry } from "../src/telemetry.js";
import type { CreateMcpServerInput, McpToolCallResponse } from "../src/types.js";

type Json = Record<string, unknown>;
const namespace = "workspace-test";
const maxBytes = 1_000_000;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const command = ["/opt/agat/stdio-bridge", "2025-11-25", "/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"];

function object(value: unknown): Json {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Json;
}

function toolData(response: McpToolCallResponse, failure = false) {
  assert.equal(response.status, "completed", response.error ?? "expected a completed call");
  const result = object(response.result);
  assert.equal(result.isError, failure);
  assert.ok(Array.isArray(result.content));
  return object(JSON.parse(String(object(result.content[0]).text)));
}

class LocalJobs implements KubernetesTransport {
  readonly invoked: string[] = [];
  readonly closed: string[] = [];
  private name = "";
  private ticket = "";
  private done: Promise<void> | undefined;
  private error: unknown;
  private log: Buffer | undefined;
  private live = false;
  private readonly resources = new Map<string, string>();

  constructor(readonly image: string) {}

  private run(body: Json) {
    const spec = object(object(object(body.spec).template).spec);
    assert.equal(spec.automountServiceAccountToken, false);
    assert.equal(spec.restartPolicy, "Never");
    assert.ok(Array.isArray(spec.containers) && spec.containers.length === 1);
    assert.deepEqual(spec.volumes, [
      { name: "invocation", secret: { secretName: this.name, defaultMode: 0o440 } },
      { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
    ]);
    const security = object(spec.securityContext);
    assert.deepEqual([security.runAsNonRoot, security.runAsUser, security.runAsGroup], [true, 65532, 65532]);
    const container = object(spec.containers[0]);
    assert.deepEqual(container.volumeMounts, [
      { name: "invocation", mountPath: "/run/agat", readOnly: true }, { name: "tmp", mountPath: "/tmp" },
    ]);
    assert.equal(container.image, "test/workspace@" + this.image);
    assert.deepEqual(container.command, command);
    assert.ok(Array.isArray(container.env));
    assert.deepEqual(object(container.resources).limits, { cpu: "1000m", memory: "256Mi" });
    const env = Object.fromEntries(container.env.map(row => [object(row).name, object(row).value]));
    assert.equal(env.AGAT_TOOL_INPUT_FILE, "/run/agat/input.json");
    assert.equal(env.AGAT_MAX_OUTPUT_BYTES, String(maxBytes));
    const envelope = object(JSON.parse(this.ticket));
    this.invoked.push(String(envelope.mode) + "/" + object(envelope.tool).name);
    // Feed only the Secret's input bytes through stdin. No host mounts,
    // network, Docker socket or repository checkout inside the container.
    const args = [
      "run", "--rm", "--pull=never", "--user=65532:65532", "--network=none", "--read-only", "--cap-drop=ALL",
      "--pids-limit=40", "--memory=256m", "--cpus=1", "--security-opt=no-new-privileges",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m", "-e", "AGAT_TOOL_INPUT_FILE=/dev/stdin",
      "-e", "AGAT_MAX_OUTPUT_BYTES=" + maxBytes, "-i", "--entrypoint", command[0]!, this.image, ...command.slice(1),
    ];
    return new Promise<Buffer>((resolve, reject) => {
      const child = execFile("docker", args, { encoding: "buffer", timeout: 35_000, maxBuffer: maxBytes + 2 },
        (error, output) => error ? reject(error) : resolve(output));
      child.stdin?.on("error", reject);
      child.stdin?.end(this.ticket);
    });
  }

  async request<T>(method: string, url: string, body?: Json, _type?: string, signal?: AbortSignal, limit?: number): Promise<T> {
    signal?.throwIfAborted();
    const resource = url.split("/").at(-1)!;
    if (method === "POST") {
      const metadata = object(body?.metadata);
      assert.equal(metadata.namespace, namespace);
      if (resource === "secrets") {
        assert.equal(this.resources.size, 0);
        this.name = String(metadata.name);
        const data = object(body?.data);
        assert.equal(Buffer.from(String(data["credential.json"]), "base64").toString(), "{}");
        this.ticket = Buffer.from(String(data["input.json"]), "base64").toString();
      } else if (resource === "networkpolicies") {
        assert.deepEqual(object(body?.spec).egress, []);
      } else {
        assert.equal(resource, "jobs");
        assert.deepEqual([...this.resources.keys()], ["secrets", "networkpolicies"]);
      }
      assert.equal(metadata.name, this.name);
      const uid = randomUUID();
      this.resources.set(resource, uid);
      if (resource === "jobs") {
        this.live = true;
        // A POST acknowledges creation. Poll the Job separately, even
        // when Docker startup takes longer than an individual API call.
        this.error = undefined;
        this.done = this.run(object(body)).then(log => { this.log = log; }, error => { this.error = error; });
      }
      return { metadata: { ...metadata, uid } } as T;
    }
    if (method === "DELETE") {
      const kind = url.split("/").at(-2)!;
      assert.equal(resource, this.name);
      assert.ok(this.resources.has(kind));
      assert.equal(object(body?.preconditions).uid, this.resources.get(kind));
      if (kind === "jobs") {
        await this.done;
        this.live = false;
      }
      if (kind === "networkpolicies") assert.equal(this.live, false);
      this.resources.delete(kind);
      if (!this.resources.size) {
        this.closed.push(this.name);
        this.ticket = "";
        this.log = undefined;
      }
      return {} as T;
    }
    assert.equal(method, "GET");
    const uid = this.resources.get("jobs");
    if (url.includes("/jobs/")) {
      assert.equal(resource, this.name);
      if (!this.live) throw new KubernetesApiError(404, {
        kind: "Status", code: 404, reason: "NotFound", details: { group: "batch", kind: "jobs", name: this.name },
      });
      if (this.error) throw this.error;
      if (!this.log) return { metadata: { namespace, name: this.name, uid }, status: { active: 1 } } as T;
      return { metadata: { namespace, name: this.name, uid },
        status: { succeeded: 1, conditions: [{ type: "Complete", status: "True" }] } } as T;
    }
    if (url.includes("/pods?")) {
      return { kind: "PodList", metadata: { resourceVersion: "1" }, items: this.live ? [{
        metadata: { name: "tool-pod", namespace, uid: "pod-" + uid,
          ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", controller: true, uid, name: this.name }] },
        status: { phase: "Succeeded", containerStatuses: [{ name: "tool", restartCount: 0, state: { terminated: { exitCode: 0 } } }] },
      }] : [] } as T;
    }
    assert.match(url, /\/pods\/tool-pod\/log\?container=tool$/);
    assert.equal(limit, maxBytes);
    assert.ok(this.log);
    return parseSandboxLog(this.log, maxBytes) as T;
  }
}

test("checks a Git change through the gateway and recovers its receipt without repeating a Job", {
  skip: process.env.AGAT_TEST_DEVELOPER_DOCKER !== "1",
  timeout: 360_000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-developer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const context = path.join(root, "context");
  const prepare = fileURLToPath(new URL("../../../sandbox/developer/prepare.py", import.meta.url));
  fs.mkdirSync(repo);
  const git = (args: string[], input?: string) => execFileSync("git", [
    "-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args,
  ], { timeout: 10_000, encoding: "utf8", input, env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  } });
  git(["init", "-q"]);
  const original = "def add(a,b):\n    return a-b\n";
  const testSource = "import lib\nassert lib.add(3,2) == 5\nprint('ok')\n";
  fs.writeFileSync(path.join(repo, "lib.py"), original);
  fs.writeFileSync(path.join(repo, "test.py"), testSource);
  git(["add", "lib.py", "test.py"]);
  git(["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "fixture"]);
  const baseCommit = git(["rev-parse", "HEAD"]).trim();
  execFileSync("python3", ["-B", prepare, context, "--repo", repo, "--name", "demo", "--commit", baseCommit,
    "--test", "test.py", "--edit", "lib.py"], { timeout: 25_000 });
  const tag = "agat-mcp-workspace:" + randomUUID();
  execFileSync("docker", ["buildx", "build", "--load", "--network=none", "-t", tag, context], { timeout: 180_000 });
  t.after(() => { execFileSync("docker", ["image", "rm", tag], { timeout: 30_000 }); });
  const image = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag], { encoding: "utf8", timeout: 10_000 }).trim();
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  const profiles = execFileSync("python3", ["-B", prepare, context, "--image", "test/workspace@" + image], {
    encoding: "utf8", timeout: 10_000,
  }).trim().split("\n").map(line => JSON.parse(line) as CreateMcpServerInput);

  const jobs = new LocalJobs(image);
  const sandbox = new KubernetesSandboxExecutor({
    enabled: true, namespace, wasiImage: "unused", runtimeClass: "", networkPolicyEnforced: true,
  }, jobs, async ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 50))));
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "fixture", exporterEndpoint: "" });
  const open = () => new AgatStore(path.join(root, "coordinator.db"), {
    artifactsDir: path.join(root, "artifacts"), credentialsKey: "fixture-only",
  });
  const connect = (store: AgatStore) => new McpGateway(store, telemetry, {
    enabled: true, requestTimeoutSeconds: 35, maxResponseBytes: maxBytes, approvalTtlSeconds: 300,
  }, undefined, sandbox);
  let store = open();
  t.after(() => store.close());
  let gateway = connect(store);
  for (const profile of profiles) await gateway.createServer(profile, "default");
  assert.deepEqual(managedTools(gateway.listServers("default")), { workspace: true, stdio: true });
  assert.deepEqual(jobs.invoked.slice().sort(), ["catalog/diff", "catalog/inspect", "catalog/verify"]);
  const nodeId = store.registerNode({ name: "test", enrollmentToken: "", platform: "test", models: ["test-model"] }).id;
  const run = store.createRun({ name: "check", input: "check patch", agentIds: ["collector"], approvalRequired: false });
  const lease = store.leaseNext(nodeId);
  assert.ok(lease);
  const leaseId = lease.leaseId;
  const request = (name: string, args: Json) => ({
    nodeId, leaseId, publicName: "demo_" + name + "__" + name, clientCallId: randomUUID(), arguments: args,
  });
  const submit = async (input: ReturnType<typeof request>) => {
    const count = jobs.invoked.length;
    const pending = await gateway.callLeaseTool(input);
    assert.equal(pending.status, "waiting_approval", pending.error ?? "expected a new approval");
    assert.equal((await gateway.callLeaseTool(input)).callId, pending.callId);
    assert.equal(jobs.invoked.length, count);
    return pending.callId;
  };
  const approve = (id: string) => gateway.decideCall(id, "approve", "default", "operator");
  const inspect = toolData(await approve(await submit(request("inspect", { baseCommit, path: "lib.py" }))));
  assert.equal(inspect.text, original);
  assert.equal(inspect.sha256, sha(original));
  const changes = (text: string) => ({
    baseCommit, snapshotSha256: inspect.snapshotSha256, edits: [{ path: "lib.py", beforeSha256: inspect.sha256, text }],
  });
  const valid = changes(original.replace("a-b", "a+b"));
  const diff = toolData(await approve(await submit(request("diff", valid))));
  assert.equal(diff.snapshotSha256, valid.snapshotSha256);
  assert.equal(object(inspect.snapshot).contract, "agat.git-snapshot.v2");
  assert.deepEqual(diff.snapshot, inspect.snapshot);
  assert.equal(diff.patch, [
    "--- a/lib.py", "+++ b/lib.py", "@@ -1,2 +1,2 @@", " def add(a,b):", "-    return a-b", "+    return a+b", "",
  ].join("\n"));
  git(["apply", "--check", "--cached", "-"], String(diff.patch));
  const cancelled = await submit(request("verify", valid));
  assert.equal(gateway.cancelLeaseCall(nodeId, leaseId, cancelled)?.status, "expired");
  await assert.rejects(approve(cancelled));
  assert.equal(store.developerWorkspaceEvidence(cancelled, "default"), null);
  assert.equal(jobs.invoked.length, 5);

  const failed = await approve(await submit(request("verify", changes(original.replace("a-b", "a*b")))));
  const rejection = toolData(failed, true);
  assert.equal(rejection.passed, false);
  assert.notEqual(rejection.exitCode, 0);
  assert.deepEqual(store.developerWorkspaceEvidence(failed.callId, "default")?.evidence, rejection);
  const verify = request("verify", valid);
  const id = await submit(verify);
  store.close();
  store = open();
  gateway = connect(store);
  assert.equal(gateway.getLeaseCall(nodeId, leaseId, id)?.status, "waiting_approval");
  const result = await approve(id);
  const receipt = toolData(result);
  assert.equal(receipt.passed, true);
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.stdout, "ok\n");
  assert.deepEqual(receipt.command, object(object(receipt.snapshot).runner).command);
  assert.deepEqual(receipt.snapshot, inspect.snapshot);
  assert.equal(receipt.patch, diff.patch);
  assert.equal(receipt.patchSha256, sha(String(diff.patch)));
  assert.equal(receipt.baseCommit, baseCommit);
  assert.equal(receipt.snapshotSha256, valid.snapshotSha256);
  store.close();
  store = open();
  gateway = connect(store);
  const replay = await gateway.callLeaseTool(verify);
  assert.equal(replay.callId, id);
  assert.deepEqual(replay.result, result.result);
  assert.deepEqual(store.developerWorkspaceEvidence(id, "default")?.evidence, receipt);
  assert.equal(store.developerWorkspaceEvidence(id, "other"), null);
  assert.deepEqual(jobs.invoked.slice(3), ["call/inspect", "call/diff", "call/verify", "call/verify"]);
  assert.equal(jobs.closed.length, 7);
  assert.equal(new Set(jobs.closed).size, 7);
  const cleanups = store.db.prepare("SELECT data_json FROM events WHERE type = 'mcp.sandbox.cleanup' AND run_id = ?")
    .all(run.id);
  assert.equal(cleanups.length, 4);
  for (const row of cleanups) {
    const event = JSON.parse(String(row.data_json));
    assert.deepEqual([event.job, event.secret, event.networkPolicy], ["stopped", "delete_requested", "delete_requested"]);
  }
  assert.equal(cleanups.filter(row => JSON.parse(String(row.data_json)).callId === id).length, 1);
  assert.equal(git(["status", "--porcelain"]), "");
  assert.equal(git(["rev-parse", "HEAD"]).trim(), baseCommit);
  assert.equal(fs.readFileSync(path.join(repo, "lib.py"), "utf8"), original);
  assert.equal(fs.readFileSync(path.join(repo, "test.py"), "utf8"), testSource);
});
