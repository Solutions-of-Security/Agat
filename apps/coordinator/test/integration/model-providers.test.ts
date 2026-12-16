import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgatApiClient } from "../../src/api-client.js";
import { loadConfig } from "../../src/config.js";
import { AgatStore } from "../../src/database.js";
import { createCoordinatorServer } from "../../src/server.js";
import { close, listen } from "../helpers/programmatic-access.js";

const endpoint = process.env.AGAT_PROVIDER_TEST_URL;
test("Ollama and the compatible API complete a pinned chain through the coordinator without workers", {
  skip: !endpoint, timeout: 200000,
}, async t => {
  assert.match(endpoint!, /^http:\/\/127\.0\.0\.1:\d+$/);
  const model = process.env.AGAT_PROVIDER_TEST_MODEL ?? "qwen3:8b";
  const endpoints = [endpoint!, endpoint + "/v1"];
  const store = new AgatStore(":memory:", { seedDemo: false, modelEndpoints: endpoints });
  const adminToken = randomUUID();
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, authMode: "legacy", adminToken,
    modelEndpoints: endpoints, serveWeb: false, oidcEnabled: false, temporalEnabled: false, mcpEnabled: false, a2aEnabled: false,
    sandboxEnabled: false, localWorkerLauncherEnabled: false }, store);
  t.after(async () => { await close(server); store.close(); });
  const client = new AgatApiClient({ url: await listen(server), adminToken });
  const post = <T>(route: string, data: unknown) => client.request("POST", route, data) as Promise<T>;
  const agents: string[] = [], references: string[] = [];
  const budgets = { budgetMicros: 0, runMicros: 0 };
  assert.deepEqual(await client.request("PUT", "/model-budgets", budgets), budgets);
  for (const [i, provider] of ["ollama", "openai-compatible"].entries()) {
    const c = await post<{ id: string; reference: string; revision: number; local: boolean }>("/model-connections",
      { provider, model, name: provider, endpoint: endpoints[i], maxTokens: 1024 });
    assert.ok(c.local);
    const catalog = await post<{id: string}[]>("/model-connections/" + c.id + "/catalog", {});
    assert.ok(catalog.some(item => item.id === model));
    const agent = await post<{id: string}>("/agents", { name: provider, role: "Редактор", model: c.reference,
      systemPrompt: "/no_think Сохрани оба числа без изменений. Ответь только числами в исходном порядке." });
    agents.push(agent.id); references.push(c.reference + ":" + c.revision);
  }
  const run = await post<{id: string}>("/runs", { name: "Numbers", agentIds: agents,
    input: "/no_think Получено 47 заявок. Согласовано 29.", approvalRequired: false });
  type State = { status: string; stages: { output: string; agent: { model: string } }[] };
  const read = () => client.request("GET", "/runs/" + run.id) as Promise<State>;
  const deadline = Date.now() + 185000;
  let current = await read();
  while (["running", "queued"].includes(current.status) && Date.now() < deadline) {
    await delay(250);
    current = await read();
  }
  assert.equal(current.status, "completed");
  assert.deepEqual(current.stages.map(row => row.agent.model), references);
  for (const stage of current.stages) assert.match(stage.output, /47[\s\S]*29/);
  const summary = await client.request("GET", "/model-connections") as {
    spentMicros: number; connections: { id: string; revision: number }[];
    calls: { status: string; details: {provider: string; inputTokens: number; outputTokens: number} }[];
  };
  const { calls } = summary;
  assert.equal(calls.length, 2);
  assert.equal(summary.spentMicros, 0);
  assert.deepEqual(calls.map(call => call.details.provider).sort(), ["ollama", "openai-compatible"]);
  assert.ok(calls.every(call => call.status === "settled" && call.details.inputTokens > 0 && call.details.outputTokens > 0));
  const first = summary.connections[0]!;
  await client.request("PATCH", "/model-connections/" + first.id, { revision: first.revision, enabled: false });
  assert.equal(store.modelConnections.list("default").find(c => c.id === first.id)?.enabled, false);
  t.diagnostic(JSON.stringify(calls.map(call => call.details)));
});
