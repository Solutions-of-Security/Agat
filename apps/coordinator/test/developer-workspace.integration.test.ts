// Local, opt-in check. Only the Kubernetes control plane is a fixture.
// The immutable Git snapshot, MCP gateway, Job payload, isolated bridge,
// program under test and persisted receipts all use the regular code.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { observeDocker, type DockerTiming } from "./developer-docker-observer.js";
import { ApprovalConflict } from "../src/approval-decisions.js";
import { AgatStore, McpCallConflict } from "../src/database.js";
import { KubernetesApiError, parseSandboxLog, type KubernetesTransport } from "../src/local-workers.js";
import { checkedWorkspaceEvidence, managedTools } from "../src/managed-stdio.js";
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
  readonly removed: DockerTiming[] = [];
  readonly invoked: string[] = [];
  readonly closed: string[] = [];
  private name = "";
  private ticket = "";
  private done: Promise<void> | undefined;
  private error: unknown;
  private log: Buffer | undefined;
  private live = false;
  private readonly resources = new Map<string, string>();

  constructor(readonly image: string, private root: string, private interrupt?: (stop: "claimed" | "produced") => void) {}

  private async run(body: Json) {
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
    const cidFile = path.join(this.root, "cid-" + randomUUID());
    const args = [
      "run", "--rm", "--cidfile", cidFile, "--pull=never", "--user=65532:65532", "--network=none", "--read-only", "--cap-drop=ALL",
      "--pids-limit=40", "--memory=256m", "--cpus=1", "--security-opt=no-new-privileges",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m", "-e", "AGAT_TOOL_INPUT_FILE=/dev/stdin",
      "-e", "AGAT_MAX_OUTPUT_BYTES=" + maxBytes, "-i", "--entrypoint", command[0]!, this.image, ...command.slice(1),
    ];
    const { output, timing } = await observeDocker(cidFile, () => new Promise<Buffer>((resolve, reject) => {
      let inputError: Error | undefined;
      const child = execFile("docker", args, { encoding: "buffer", timeout: 35_000, maxBuffer: maxBytes + 2 },
        (error, output) => {
          const failure = error ?? inputError;
          if (failure) reject(failure);
          else resolve(output);
        });
      // A broken pipe must not short-circuit waiting for the CLI and CID.
      child.stdin?.on("error", error => { inputError = error; });
      child.stdin?.end(this.ticket);
    }));
    this.removed.push(timing);
    return output;
  }

  async request<T>(method: string, url: string, body?: Json, _type?: string, signal?: AbortSignal, limit?: number): Promise<T> {
    signal?.throwIfAborted();
    const resource = url.split("/").at(-1)!;
    if (method === "POST") {
      const metadata = object(body?.metadata);
      assert.equal(metadata.namespace, namespace);
      if (resource === "secrets") {
        this.interrupt?.("claimed");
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
    const result = parseSandboxLog(this.log, maxBytes);
    if (this.interrupt) {
      const envelope = object(JSON.parse(this.ticket));
      const { serverSha256, ...reply } = object(result);
      assert.equal(serverSha256, envelope.serverSha256);
      const receipt = checkedWorkspaceEvidence(reply, envelope.arguments);
      assert.ok(receipt);
      assert.equal(receipt.passed, true);
      this.interrupt("produced");
    }
    return result as T;
  }
}

const stops = { claimed: 81, produced: 82, saved: 83, settled: 84 } as const;
type Stop = keyof typeof stops;

function openStore(root: string) {
  return new AgatStore(path.join(root, "coordinator.db"), {
    artifactsDir: path.join(root, "artifacts"), credentialsKey: "fixture-only",
  });
}

function connectStore(store: AgatStore, jobs: LocalJobs) {
  const sandbox = new KubernetesSandboxExecutor({
    enabled: true, namespace, wasiImage: "unused", runtimeClass: "", networkPolicyEnforced: true,
  }, jobs, async ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 50))));
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "fixture", exporterEndpoint: "" });
  return new McpGateway(store, telemetry, {
    enabled: true, requestTimeoutSeconds: 35, maxResponseBytes: maxBytes, approvalTtlSeconds: 300,
  }, undefined, sandbox);
}

// Exit without closing SQLite or unwinding the gateway. The Docker container
// is either not started or already finished, so it cannot outlive this child.
async function interruptApproval(input: { root: string; image: string; id: string; stop: Stop }) {
  const { root, image, id, stop } = input;
  assert.ok(Object.hasOwn(stops, stop));
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  const store = openStore(root);
  const interrupt = (position: Stop) => {
    if (position !== stop) return;
    const row = store.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(id);
    fs.writeSync(1, JSON.stringify({ position, id, status: row?.status, invoked: jobs.invoked,
      removed: jobs.removed.length, closed: jobs.closed.length }));
    process.exit(stops[stop]);
  };
  const jobs = new LocalJobs(image, root, interrupt);
  const gateway = connectStore(store, jobs);
  const commit = store.completeMcpToolCall.bind(store);
  store.completeMcpToolCall = (...args) => {
    commit(...args);
    interrupt("saved");
  };
  const result = await gateway.decideCall(id, "approve", "default", "operator");
  assert.equal(result.status, "completed");
  interrupt("settled");
  throw new Error("The coordinator did not reach the interruption point");
}

function runChild(root: string, image: string, id: string, stop: Stop) {
  const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--interrupt-git"], {
    input: JSON.stringify({ root, image, id, stop }), encoding: "utf8", timeout: 60_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, stops[stop], child.stderr);
  const saved = stop === "saved" || stop === "settled";
  const interrupted = JSON.parse(child.stdout);
  assert.deepEqual(interrupted, {
    position: stop, id, status: saved ? "completed" : "executing",
    invoked: stop === "claimed" ? [] : ["call/verify"], removed: stop === "claimed" ? 0 : 1, closed: saved ? 1 : 0,
  });
  return interrupted.removed as number;
}

if (process.argv[2] === "--interrupt-git") {
  assert.equal(process.env.AGAT_TEST_DEVELOPER_DOCKER, "1");
  await interruptApproval(JSON.parse(fs.readFileSync(0, "utf8")));
}

type WorkspaceTask = {
  title: string; testSource: string; patch: (kind: "correct" | "incorrect") => string;
  files: Array<{ path: string; before: string; correct: string; incorrect: string }>;
};

function stockProgram(update: string, predicate: string) {
  return [
    "def counts(rows):", "    data = {}", "    for name, amount in rows:", "        data[name] = " + update,
    "    return data", "", "",
    "def active(rows):", "    totals = counts(rows)", "    selected = []", "    for name, count in totals.items():",
    "        if count " + predicate + ":", "            selected.append(name)", "    return selected", "",
  ].join("\n");
}

const tasks: WorkspaceTask[] = [
  {
    title: "addition", testSource: "import lib\nassert lib.add(3,2) == 5\nprint('ok')\n",
    files: [{
      path: "lib.py", before: "def add(a,b):\n    return a-b\n", correct: "def add(a,b):\n    return a+b\n",
      incorrect: "def add(a,b):\n    return a*b\n",
    }],
    patch: kind => [
      "--- a/lib.py", "+++ b/lib.py", "@@ -1,2 +1,2 @@", " def add(a,b):", "-    return a-b",
      kind === "correct" ? "+    return a+b" : "+    return a*b", "",
    ].join("\n"),
  },
  {
    title: "Unicode label across two files",
    testSource: "from labels import label\nassert label('  ЁЖ  ') == 'Метка: ёж'\nprint('ok')\n",
    // Send the edits in reverse order, so the preview cannot use insertion order.
    files: [
      {
        path: "normalize.py", before: "def key(text):\n    return text\n",
        correct: "def key(text):\n    return text.strip().casefold()\n",
        incorrect: "def key(text):\n    return text.strip()\n",
      },
      {
        path: "labels.py", before: "def label(text):\n    return 'Имя: ' + text\n",
        correct: "from normalize import key\n\ndef label(text):\n    return 'Метка: ' + key(text)\n",
        incorrect: "from normalize import key\n\ndef label(text):\n    return 'Метка: ' + key(text)\n",
      },
    ],
    patch: kind => [
      "--- a/labels.py", "+++ b/labels.py", "@@ -1,2 +1,4 @@", "+from normalize import key", "+",
      " def label(text):", "-    return 'Имя: ' + text", "+    return 'Метка: ' + key(text)",
      "--- a/normalize.py", "+++ b/normalize.py", "@@ -1,2 +1,2 @@", " def key(text):", "-    return text",
      kind === "correct" ? "+    return text.strip().casefold()" : "+    return text.strip()", "",
    ].join("\n"),
  },
  {
    title: "inventory adjustments in two hunks",
    testSource: [
      "from stock import active, counts",
      "rows = [('z', 3), ('b', 1), ('a', 4), ('z', -1), ('b', -1), ('c', -2)]",
      "assert counts(rows) == {'z': 2, 'b': 0, 'a': 4, 'c': -2}",
      "assert active(rows) == ['z', 'a']",
      "assert active([]) == []",
      "print('ok')", "",
    ].join("\n"),
    files: [{
      path: "stock.py",
      before: stockProgram("amount", ">= 0"),
      correct: stockProgram("data.get(name, 0) + amount", "> 0"),
      incorrect: stockProgram("data.get(name, 0) + amount", "!= 0"),
    }],
    patch: kind => [
      "--- a/stock.py", "+++ b/stock.py", "@@ -1,7 +1,7 @@",
      " def counts(rows):", "     data = {}", "     for name, amount in rows:",
      "-        data[name] = amount", "+        data[name] = data.get(name, 0) + amount",
      "     return data", " ", " ",
      "@@ -9,6 +9,6 @@", "     totals = counts(rows)", "     selected = []",
      "     for name, count in totals.items():", "-        if count >= 0:",
      kind === "correct" ? "+        if count > 0:" : "+        if count != 0:",
      "             selected.append(name)", "     return selected", "",
    ].join("\n"),
  },
];

for (const task of tasks) test("checks and replays Git workspace receipts for " + task.title, {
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
  const { files, testSource } = task;
  const paths = files.map(file => file.path);
  for (const file of files) fs.writeFileSync(path.join(repo, file.path), file.before);
  fs.writeFileSync(path.join(repo, "test.py"), testSource);
  git(["add", ...paths, "test.py"]);
  git(["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "fixture"]);
  const baseCommit = git(["rev-parse", "HEAD"]).trim();
  execFileSync("python3", ["-B", prepare, context, "--repo", repo, "--name", "demo", "--commit", baseCommit,
    "--test", "test.py", ...paths.flatMap(name => ["--edit", name])], { timeout: 25_000 });
  const tag = "agat-mcp-workspace:" + randomUUID();
  execFileSync("docker", ["buildx", "build", "--load", "--network=none", "-t", tag, context], { timeout: 180_000 });
  t.after(() => { execFileSync("docker", ["image", "rm", tag], { timeout: 30_000 }); });
  const image = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag], { encoding: "utf8", timeout: 10_000 }).trim();
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  const profiles = execFileSync("python3", ["-B", prepare, context, "--image", "test/workspace@" + image], {
    encoding: "utf8", timeout: 10_000,
  }).trim().split("\n").map(line => JSON.parse(line) as CreateMcpServerInput);

  const jobs = new LocalJobs(image, root);
  const open = () => openStore(root);
  const connect = (store: AgatStore) => connectStore(store, jobs);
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
  const calls = new Set<string>();
  const submit = async (input: ReturnType<typeof request>) => {
    const count = jobs.invoked.length;
    const pending = await gateway.callLeaseTool(input);
    assert.equal(pending.status, "waiting_approval", pending.error ?? "expected a new approval");
    assert.equal((await gateway.callLeaseTool(input)).callId, pending.callId);
    assert.equal(jobs.invoked.length, count);
    assert.ok(!calls.has(pending.callId));
    calls.add(pending.callId);
    return pending.callId;
  };
  const approve = (id: string) => gateway.decideCall(id, "approve", "default", "operator");
  const listing = toolData(await approve(await submit(request("inspect", { baseCommit }))));
  assert.deepEqual(listing.files, [...paths, "test.py"].sort());
  assert.deepEqual(listing.editable, [...paths].sort());
  assert.equal(object(listing.snapshot).contract, "agat.git-snapshot.v2");
  const sources = [...files, { path: "test.py", before: testSource }];
  assert.deepEqual(object(listing.snapshot).files, Object.fromEntries(sources.map(file => [file.path, sha(file.before)])));
  assert.deepEqual(object(listing.snapshot).fileBytes,
    Object.fromEntries(sources.map(file => [file.path, Buffer.byteLength(file.before)])));
  const snapshotSha256 = listing.snapshotSha256;
  for (const file of files) {
    const read = toolData(await approve(await submit(request("inspect", { baseCommit, path: file.path }))));
    assert.equal(read.text, file.before);
    assert.equal(read.sha256, sha(file.before));
    assert.deepEqual(read.snapshot, listing.snapshot);
  }
  const changes = (kind: "correct" | "incorrect") => ({
    baseCommit, snapshotSha256,
    edits: files.map(file => ({ path: file.path, beforeSha256: sha(file.before), text: file[kind] })),
  });
  const variants = ["incorrect", "correct"] as const;
  assert.notEqual(task.patch("correct"), task.patch("incorrect"));
  for (const kind of variants) {
    const diff = toolData(await approve(await submit(request("diff", changes(kind)))));
    assert.equal(diff.snapshotSha256, snapshotSha256);
    assert.deepEqual(diff.snapshot, listing.snapshot);
    assert.equal(diff.patch, task.patch(kind));
    assert.equal(diff.patchSha256, sha(task.patch(kind)));
    git(["apply", "--check", "--cached", "-"], task.patch(kind));
  }
  const cancelled = await submit(request("verify", changes("correct")));
  assert.equal(gateway.cancelLeaseCall(nodeId, leaseId, cancelled)?.status, "expired");
  await assert.rejects(approve(cancelled));
  assert.equal(store.developerWorkspaceEvidence(cancelled, "default"), null);
  assert.equal(jobs.invoked.length, 6 + files.length);

  const reopen = () => {
    store.close();
    store = open();
    gateway = connect(store);
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const kind of variants) {
      const passed = kind === "correct";
      const verify = request("verify", changes(kind));
      const id = await submit(verify);
      reopen();
      assert.equal(gateway.getLeaseCall(nodeId, leaseId, id)?.status, "waiting_approval");
      const prior = jobs.invoked.length;
      const started = performance.now();
      const result = await approve(id);
      const verifyMs = Math.round(performance.now() - started);
      assert.equal(jobs.removed.length, prior + 1);
      const { runMs, absenceCheckMs } = jobs.removed[prior]!;
      assert.ok(verifyMs > 0 && runMs > 0 && absenceCheckMs >= 0 && runMs + absenceCheckMs <= verifyMs + 1);
      assert.equal(result.callId, id);
      assert.equal(jobs.invoked.length, prior + 1);
      const receipt = toolData(result, !passed);
      assert.equal(receipt.passed, passed);
      assert.equal(receipt.exitCode, passed ? 0 : 1);
      assert.equal(receipt.stdout, passed ? "ok\n" : "");
      if (!passed) assert.match(String(receipt.stderr), /AssertionError/);
      assert.deepEqual(receipt.command, ["/usr/local/bin/python", "-B", "-s", "-S", "test.py"]);
      assert.deepEqual(receipt.command, object(object(receipt.snapshot).runner).command);
      assert.deepEqual(receipt.snapshot, listing.snapshot);
      assert.equal(receipt.baseCommit, baseCommit);
      assert.equal(receipt.snapshotSha256, snapshotSha256);
      assert.equal(typeof receipt.patch, "string");
      const patch = String(receipt.patch);
      assert.equal(receipt.patchSha256, sha(patch));
      assert.equal(patch, task.patch(kind));

      // Each receipt gets a private object database and index at the exact base.
      // Comparing the blobs independently also catches an internally consistent
      // but wrong patch or an unexpected change to the test itself.
      const scratch = path.join(root, kind + "-" + attempt);
      git(["clone", "--local", "--no-hardlinks", "--no-checkout", "-q", "--", repo, scratch]);
      const check = (args: string[], input?: string) => git(["-C", scratch, ...args], input);
      check(["read-tree", baseCommit]);
      check(["apply", "--cached", "-"], patch);
      assert.deepEqual(check(["diff", "--cached", "--name-only", baseCommit]).trim().split("\n"), [...paths].sort());
      for (const file of files) assert.equal(check(["show", ":" + file.path]), file[kind]);
      assert.equal(check(["show", ":test.py"]), testSource);

      reopen();
      const saved = store.developerWorkspaceEvidence(id, "default");
      assert.deepEqual(saved?.evidence, receipt);
      assert.equal(saved?.runId, run.id);
      assert.equal(saved?.stageId, lease.stage.id);
      assert.equal(saved?.projectId, "default");
      assert.deepEqual(saved?.trace, { id: lease.traceContext.traceId, href: "/api/v1/runs/" + run.id + "/trace", binding: "sealed" });
      assert.equal(store.developerWorkspaceEvidence(id, "other"), null);
      const replayed = performance.now();
      const replay = await gateway.callLeaseTool(verify);
      const replayMs = Math.round(performance.now() - replayed);
      assert.equal(replay.status, "completed");
      assert.equal(replay.callId, id);
      assert.deepEqual(replay.result, result.result);
      assert.equal(jobs.invoked.length, prior + 1);
      t.diagnostic(JSON.stringify({ task: task.title, attempt, passed, runId: run.id, stageId: lease.stage.id,
        traceId: lease.traceContext.traceId, callId: id, image, verifyMs, runMs, absenceCheckMs, replayMs,
        baseCommit, snapshotSha256, patchSha256: receipt.patchSha256, command: receipt.command, exitCode: receipt.exitCode }));
    }
  }
  const expected = [...Array<string>(1 + files.length).fill("call/inspect"),
    "call/diff", "call/diff", ...Array<string>(6).fill("call/verify")];
  assert.deepEqual(jobs.invoked.slice(3), expected);
  assert.equal(jobs.removed.length, jobs.invoked.length);
  assert.equal(jobs.closed.length, jobs.invoked.length);
  assert.equal(new Set(jobs.closed).size, jobs.invoked.length);
  const cleanups = store.db.prepare("SELECT data_json FROM events WHERE type = 'mcp.sandbox.cleanup' AND run_id = ?")
    .all(run.id);
  assert.equal(cleanups.length, expected.length);
  for (const row of cleanups) {
    const event = JSON.parse(String(row.data_json));
    assert.deepEqual([event.job, event.secret, event.networkPolicy], ["stopped", "delete_requested", "delete_requested"]);
    assert.notEqual(event.callId, cancelled);
    assert.ok(calls.delete(event.callId), "expected one cleanup per executed call");
  }
  assert.deepEqual([...calls], [cancelled]);
  // Each cut gets a fresh stage so a prior write cannot mask a retry.
  store.completeLease(nodeId, leaseId, "done");
  for (const stop of Object.keys(stops) as Stop[]) {
    const trial = store.createRun({ name: "interruption", input: "check", agentIds: ["collector"], approvalRequired: false });
    const active = store.leaseNext(nodeId)!;
    assert.equal(active.run.id, trial.id);
    const input = { ...request("verify", changes("correct")), leaseId: active.leaseId };
    const pending = await gateway.callLeaseTool(input);
    assert.equal(pending.status, "waiting_approval");
    const id = pending.callId;
    const submitted = jobs.invoked.length;
    let removed: number;
    store.close();
    try {
      removed = runChild(root, image, id, stop);
    } finally {
      store = open();
      gateway = connect(store);
    }
    const saved = stop === "saved" || stop === "settled";
    const assertNoResult = (response: McpToolCallResponse) => {
      assert.equal(response.callId, id);
      assert.equal(response.result, undefined);
      const row = store.db.prepare("SELECT result_blob, result_sha256, result_bytes FROM mcp_tool_calls WHERE id = ?").get(id);
      assert.ok(row);
      assert.deepEqual([row.result_blob, row.result_sha256, row.result_bytes], [null, null, null]);
      assert.equal(store.developerWorkspaceEvidence(id, "default"), null);
    };
    const replay = await gateway.callLeaseTool(input);
    assert.equal(replay.callId, id);
    assert.equal(replay.status, saved ? "completed" : "executing");
    await assert.rejects(approve(id), ApprovalConflict);
    await assert.rejects(gateway.callLeaseTool({ ...input, arguments: changes("incorrect") }), McpCallConflict);
    if (saved) {
      const receipt = toolData(replay);
      assert.equal(receipt.passed, true);
      assert.equal(receipt.snapshotSha256, snapshotSha256);
      assert.equal(receipt.patch, task.patch("correct"));
      assert.deepEqual(store.developerWorkspaceEvidence(id, "default")?.evidence, receipt);
    } else {
      assertNoResult(replay);
      // Advance only this execution window. Keep the worker lease alive.
      assert.equal(store.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ? AND status = 'executing'")
        .run(new Date(0).toISOString(), id).changes, 1);
      const expired = await gateway.callLeaseTool(input);
      assert.equal(expired.status, "expired");
      assertNoResult(expired);
    }
    reopen();
    const final = await gateway.callLeaseTool(input);
    assert.equal(final.callId, id);
    assert.equal(final.status, saved ? "completed" : "expired");
    if (saved) assert.deepEqual(final.result, replay.result);
    else assertNoResult(final);
    assert.equal(jobs.invoked.length, submitted);
    const actions = store.listRunMcpActions(trial.id, "default")!.actions;
    assert.equal(actions.length, 1);
    assert.equal(actions[0]!.callId, id);
    assert.equal(actions[0]!.outcome, saved ? "response_received" : "unknown");
    assert.equal(actions[0]!.sandboxCleanup, stop === "settled" ? "requested" : "missing");
    const events = store.db.prepare("SELECT type, data_json FROM events WHERE run_id = ?").all(trial.id)
      .filter(row => JSON.parse(String(row.data_json)).callId === id);
    const count = (name: string) => events.filter(event => event.type === name).length;
    assert.equal(count("mcp.approval.approved"), 1);
    assert.equal(count("mcp.call.completed"), saved ? 1 : 0);
    assert.equal(count("mcp.call.outcome_unknown"), saved ? 0 : 1);
    assert.equal(count("mcp.sandbox.cleanup"), stop === "settled" ? 1 : 0);
    if (stop === "settled") {
      const cleanup = JSON.parse(String(events.find(row => row.type === "mcp.sandbox.cleanup")!.data_json));
      assert.deepEqual([cleanup.job, cleanup.secret, cleanup.networkPolicy, cleanup.uncertain],
        ["stopped", "delete_requested", "delete_requested", false]);
    }
    assert.equal(store.failLease(nodeId, active.leaseId, "interrupted worker").retrying, false);
    const failure = store.db.prepare("SELECT data_json FROM events WHERE run_id = ? AND stage_id = ? AND type = 'stage.failed'")
      .get(trial.id, active.stage.id);
    const reason = JSON.parse(String(failure?.data_json));
    assert.equal(reason.sideEffectGuard, true);
    assert.ok(reason.attempt < reason.maxAttempts);
    assert.equal(store.leaseNext(nodeId), null);
    t.diagnostic(JSON.stringify({ stop, task: task.title, callId: id, runId: trial.id, outcome: actions[0]!.outcome,
      cleanup: count("mcp.sandbox.cleanup"), removed, replayedJobs: jobs.invoked.length - submitted }));
  }
  assert.equal(git(["status", "--porcelain"]), "");
  assert.equal(git(["rev-parse", "HEAD"]).trim(), baseCommit);
  for (const file of files) assert.equal(fs.readFileSync(path.join(repo, file.path), "utf8"), file.before);
  assert.equal(fs.readFileSync(path.join(repo, "test.py"), "utf8"), testSource);
});
