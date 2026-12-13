import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AgatApiClient } from "../src/api-client.js";
import { loadConfig } from "../src/config.js";
import { DATA_CATEGORIES } from "../src/data-policy.js";
import { AgatStore } from "../src/database.js";
import { createCoordinatorServer } from "../src/server.js";
import { close, listen } from "./helpers/programmatic-access.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const runWorker = promisify(execFile);

// Both "internal" and "cloud" providers are local HTTP fixtures. Use a real
// Python worker and coordinator for every lease, including the policy check.
test("file-only machine starts reach a cloud worker only after confirmed internal classification", { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-routing-worker-"));
  const calls: Array<{ path: string; body: { model: string; messages: { content: string }[] } }> = [];
  const provider = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ path: request.url!, body });
    const content = body.model === "classifier" ? '{"categories":[],"uncertain":false}' : "Synthetic answer";
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] }));
  });
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: directory });
  const adminToken = "machine-routing-test";
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    authMode: "legacy", adminToken, deploymentProfile: "single-user", oidcEnabled: false,
    mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false }, store);
  t.after(async () => {
    await Promise.all([close(server), close(provider)]);
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = await listen(server);
  const providerUrl = await listen(provider);
  const api = new AgatApiClient({ url, adminToken });
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:AGAT_|OTEL_|(?:https?|all)_proxy$)/i.test(key)));
  async function node(zone: "internal" | "cloud", model: string) {
    const endpoint = `${providerUrl}/${zone}/v1`;
    const credentials = store.registerNode({ enrollmentToken: "fixture", name: zone, platform: "test", endpoint,
      models: [model], agentRuntimes: ["single"], labels: { dataPolicy: "sensitive-v1" } });
    await api.request("PUT", `/nodes/${credentials.id}/model-data-policy`, {
      model, endpoint, zone, allowedCategories: zone === "internal" ? DATA_CATEGORIES : [],
    });
    const file = path.join(directory, zone + ".json");
    await writeFile(file, JSON.stringify(credentials), { mode: 0o600 });
    return { id: credentials.id, async execute() {
      const { stdout, stderr } = await runWorker("python3", ["workers/agat_worker.py", "--coordinator", url,
        "--credentials", file, "--model-url", endpoint, "--name", zone, "--models", model,
        "--model-discovery", "off", "--no-web", "--once"], { cwd: root, env, timeout: 15_000 });
      assert.doesNotMatch(stdout + stderr, /confidential-note|Public sample/);
    } };
  }
  const internal = await node("internal", "classifier");
  const cloud = await node("cloud", "cloud-answer");
  await api.request("PUT", "/settings/data-policy", { enabled: true });
  const classifier = store.createAgent({ name: "Classify", role: "classify", systemPrompt: "Classify", model: "classifier" });
  const responder = store.createAgent({ name: "Answer", role: "answer", systemPrompt: "Use only the file", model: "cloud-answer" });
  const workflow = store.createProcess({ name: "Policy", catalogTemplateId: "request-processing", catalogTemplateVersion: 1,
    templateBindings: { classifier: String(classifier.id), responder: String(responder.id) } });
  store.publishProcess(String(workflow.id));
  async function start(content: string, extra: Record<string, unknown>) {
    return await api.call("processes.start", { id: workflow.id, body: {
      files: [{ name: "file.txt", contentBase64: Buffer.from(content).toString("base64") }],
      resultDestination: "history", ...extra,
    } }) as { id: string; runId: string };
  }
  const first = await start("Public sample", { inputIsPublic: true });
  assert.equal(store.leaseNext(cloud.id), null);
  await internal.execute();
  assert.equal(store.dataPolicies.get(first.runId)?.verdict?.cloudAllowed, true);
  await cloud.execute();
  assert.equal(store.getProcessInstance(first.id)?.status, "completed");
  assert.deepEqual(calls.map(call => call.path), ["/internal/v1/chat/completions", "/cloud/v1/chat/completions"]);
  assert.deepEqual(calls[1]!.body.messages, JSON.parse(calls[0]!.body.messages[1]!.content));
  assert.match(calls[1]!.body.messages[1]!.content, /Public sample/);

  const second = await start("confidential-note", { inputIsPublic: true, dataCategories: ["commercial"] });
  await internal.execute();
  assert.equal(store.dataPolicies.get(second.runId)?.verdict?.cloudAllowed, false);
  assert.equal(store.leaseNext(cloud.id), null);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]!.path, "/internal/v1/chat/completions");
});
