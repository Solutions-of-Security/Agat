import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AgatApiClient } from "../../src/api-client.js";
import { loadConfig } from "../../src/config.js";
import { DATA_CATEGORIES } from "../../src/data-policy.js";
import { AgatStore } from "../../src/database.js";
import { createCoordinatorServer } from "../../src/server.js";
import { close, listen } from "./programmatic-access.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const runWorker = promisify(execFile);

type ProviderCall = { path: string; body: { model: string; messages: { content: string }[]; input?: string[] } };

export async function dataPolicyWorker(t: TestContext, options: {
  classifier: string; responder: string; embedding: string; prompt: string;
  reply: (call: ProviderCall) => Promise<unknown>;
  timeoutMs?: number;
}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-routing-worker-"));
  const calls: ProviderCall[] = [];
  const provider = http.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const call = { path: request.url!, body: JSON.parse(Buffer.concat(chunks).toString()) };
      calls.push(call);
      const result = await options.reply(call);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    } catch {
      response.writeHead(502).end();
    }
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
    const embeddingModels = zone === "internal" ? [options.embedding] : [];
    const credentials = store.registerNode({ enrollmentToken: "fixture", name: zone, platform: "test", endpoint,
      models: [model], embeddingModels, agentRuntimes: ["single"], labels: { dataPolicy: "sensitive-v1" } });
    await api.request("PUT", `/nodes/${credentials.id}/model-data-policy`, {
      model, endpoint, zone, allowedCategories: zone === "internal" ? DATA_CATEGORIES : [],
    });
    for (const name of embeddingModels) {
      await api.request("PUT", `/nodes/${credentials.id}/model-data-policy`, {
        model: name, endpoint, zone, allowedCategories: DATA_CATEGORIES,
      });
    }
    const file = path.join(directory, zone + ".json");
    await writeFile(file, JSON.stringify(credentials), { mode: 0o600 });
    return { id: credentials.id, async execute() {
      const { stdout, stderr } = await runWorker("python3", ["workers/agat_worker.py", "--coordinator", url,
        "--credentials", file, "--model-url", endpoint, "--name", zone, "--models", model,
        "--embedding-models", embeddingModels.join(","), "--model-discovery", "off", "--no-web", "--once"], { cwd: root, env, timeout: options.timeoutMs ?? 15_000 });
      assert.doesNotMatch(stdout + stderr, /confidential-note|Public sample|учебного задания|Солнечный свет|карта пациента/);
    } };
  }
  const internal = await node("internal", options.classifier);
  const cloud = await node("cloud", options.responder);
  await api.request("PUT", "/settings/data-policy", { enabled: true });
  const classifier = store.createAgent({ name: "Classify", role: "classify", systemPrompt: "Classify", model: options.classifier });
  const responder = store.createAgent({ name: "Answer", role: "answer", systemPrompt: options.prompt, model: options.responder });
  const workflow = store.createProcess({ name: "Policy", catalogTemplateId: "request-processing", catalogTemplateVersion: 1,
    templateBindings: { classifier: String(classifier.id), responder: String(responder.id) } });
  store.publishProcess(String(workflow.id));
  async function start(content: string, extra: Record<string, unknown>) {
    return await api.call("processes.start", { id: workflow.id, body: {
      files: [{ name: "file.txt", contentBase64: Buffer.from(content).toString("base64") }],
      resultDestination: "history", ...extra,
    } }) as { id: string; runId: string };
  }
  return { store, calls, api, internal, cloud, start };
}
