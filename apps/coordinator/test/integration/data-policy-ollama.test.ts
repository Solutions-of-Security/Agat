import assert from "node:assert/strict";
import test from "node:test";
import { dataPolicyWorker } from "../helpers/data-policy-worker.js";

const chat = "qwen3:8b";
const embedding = "embeddinggemma:latest";

// Opt-in only. Both zones terminate at the same local Ollama process. Keep the
// path seen by each worker so the test can also assert the routing decision.
test("local Ollama classifies and answers protected files with RAG and fresh replay", { timeout: 720_000 }, async t => {
  const port = Number(process.env.AGAT_TEST_ROUTING_OLLAMA_PORT ?? "11434");
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, "Invalid local Ollama port");
  const origin = `http://127.0.0.1:${port}`;
  const inventory = await fetch(origin + "/api/tags", { redirect: "error", signal: AbortSignal.timeout(5_000) });
  assert.ok(inventory.ok, "Local Ollama is unavailable");
  const { models } = await inventory.json() as { models: { name: string; digest: string }[] };
  for (const name of [chat, embedding]) {
    const local = models.find(model => model.name === name);
    assert.ok(local, `Install ${name} in the local Ollama instance first`);
    t.diagnostic(`${name} ${local.digest}`);
  }
  const { store, calls, api, internal, cloud, start } = await dataPolicyWorker(t, {
    classifier: chat, responder: chat, embedding, timeoutMs: 135_000,
    prompt: "Ответь одним предложением на вопрос из файла. Если дан источник, используй его. /no_think",
    async reply({ path, body }) {
      assert.match(path, /^\/(internal|cloud)\/v1\/(embeddings|chat\/completions)$/);
      const route = path.endsWith("/embeddings") ? "/embeddings" : "/chat/completions";
      assert.equal(body.model, route === "/embeddings" ? embedding : chat);
      const result = await fetch(origin + "/v1" + route, {
        method: "POST", redirect: "error", headers: { "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
      });
      assert.ok(result.ok, "Local Ollama did not answer");
      return result.json();
    },
  });
  // The public worker polls first. Both workers have the same chat model.
  // Category checks must still apply when model ranking is switched off.
  store.updateModelRouterPolicy({ enabled: false, allowUnknownProfiles: true });
  async function source(name: string, content: string) {
    const collection = store.createKnowledgeCollection({ name, embeddingModel: embedding, chunkSize: 400, chunkOverlap: 40, topK: 3 });
    const id = String(collection.id);
    await api.request("PUT", `/knowledge/collections/${id}/data-protection`, {});
    const doc = store.ingestKnowledgeDocument(id, { name, content, mediaType: "text/plain" });
    const before = calls.length;
    await internal.execute();
    assert.deepEqual(calls.slice(before).map(call => call.path), ["/internal/v1/embeddings"]);
    await api.request("PUT", `/knowledge/documents/${doc.id}/publication`, {
      isPublic: true, revisionSha256: (doc.publication as { revisionSha256: string }).revisionSha256,
    });
    return { inputIsPublic: true, knowledgeCollectionIds: [id] };
  }

  async function exercise(instance: { id: string; runId: string }, expected: "public" | "commercial" | "medical") {
    const before = calls.length;
    assert.equal(store.leaseNext(cloud.id), null);
    await internal.execute();
    const state = store.dataPolicies.get(instance.runId);
    assert.ok(state?.verdict);
    assert.equal(state.verdict.cloudAllowed, expected === "public");
    assert.deepEqual(state.declared, expected === "commercial" ? ["commercial"] : []);
    if (expected !== "public") {
      assert.ok(state.verdict.categories.includes(expected));
      assert.equal(store.leaseNext(cloud.id), null);
    }
    await (expected === "public" ? cloud : internal).execute();
    const actual = calls.slice(before);
    assert.deepEqual(actual.map(call => call.path), [
      "/internal/v1/embeddings", "/internal/v1/chat/completions",
      expected === "public" ? "/cloud/v1/chat/completions" : "/internal/v1/chat/completions",
    ]);
    const messages = actual[2]!.body.messages;
    assert.deepEqual(messages, JSON.parse(actual[1]!.body.messages[1]!.content));
    assert.match(messages[1]!.content, expected === "medical" ? /карта пациента/ : /Солнечный свет/);
    assert.match(messages[1]!.content, /учебного задания/);
    assert.equal(store.getProcessInstance(instance.id)?.status, "completed");
    t.diagnostic(`${expected}: verified route and identical context`);
  }

  const open = await source("Радуга", "Солнечный свет преломляется в каплях воды и разделяется на цвета спектра. Так образуется радуга.");
  const question = "Объясни для учебного задания, как образуется радуга.";
  await exercise(await start(question, open), "public");
  const restricted = await start(question, { ...open, dataCategories: ["commercial"] });
  await exercise(restricted, "commercial");
  const replay = store.replayProcessInstance(restricted.id, { mode: "safe" })!;
  assert.equal(store.dataPolicies.get(String(replay.runId))?.verdict, null);
  await exercise({ id: String(replay.id), runId: String(replay.runId) }, "commercial");

  // The file and both publication flags are public. Only the retrieved text
  // contains the synthetic medical record and must restrict the answer.
  const record = await source("Пример", "Учебная карта пациента. Диагноз указан только в синтетическом примере.");
  await exercise(await start("Составь краткое резюме для учебного задания.", record), "medical");
});
