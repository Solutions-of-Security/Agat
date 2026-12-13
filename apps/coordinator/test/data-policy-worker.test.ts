import assert from "node:assert/strict";
import test from "node:test";
import { dataPolicyWorker } from "./helpers/data-policy-worker.js";

// Both "internal" and "cloud" providers are local HTTP fixtures. Use a real
// Python worker and coordinator for every lease, including the policy check.
test("file-only machine starts reach a cloud worker only after confirmed internal classification", { timeout: 60_000 }, async t => {
  const { store, calls, api, internal, cloud, start } = await dataPolicyWorker(t, {
    classifier: "classifier", responder: "cloud-answer", embedding: "embed", prompt: "Use only the file",
    async reply({ body }) {
      if (body.model === "embed") {
        return { data: body.input!.map((_, index) => ({ index, embedding: [1, 0] })) };
      }
      const content = body.model === "classifier" ? '{"categories":[],"uncertain":false}' : "Synthetic answer";
      return { choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] };
    },
  });
  const first = await start("Public sample", { inputIsPublic: true });
  assert.equal(store.leaseNext(cloud.id), null);
  await internal.execute();
  assert.equal(store.dataPolicies.get(first.runId)?.verdict?.cloudAllowed, true);
  await cloud.execute();
  assert.equal(store.getProcessInstance(first.id)?.status, "completed");
  assert.deepEqual(calls.map(call => call.path), ["/internal/v1/chat/completions", "/cloud/v1/chat/completions"]);
  assert.deepEqual(calls[1]!.body.messages, JSON.parse(calls[0]!.body.messages[1]!.content));
  assert.match(calls[1]!.body.messages[1]!.content, /Public sample/);

  const collection = store.createKnowledgeCollection({ name: "Knowledge", embeddingModel: "embed", chunkSize: 400, chunkOverlap: 40, topK: 3 });
  const collectionId = String(collection.id);
  await api.request("PUT", `/knowledge/collections/${collectionId}/data-protection`, {});
  const doc = store.ingestKnowledgeDocument(collectionId, { name: "Public source", content: "Synthetic document body.", mediaType: "text/plain" });
  await internal.execute();
  await api.request("PUT", `/knowledge/documents/${doc.id}/publication`, {
    isPublic: true, revisionSha256: (doc.publication as { revisionSha256: string }).revisionSha256,
  });

  const withKnowledge = { inputIsPublic: true, knowledgeCollectionIds: [collectionId] };
  const grounded = await start("Public sample", withKnowledge);
  await internal.execute();
  assert.equal(store.dataPolicies.get(grounded.runId)?.verdict?.cloudAllowed, true);
  await cloud.execute();
  assert.equal(store.getProcessInstance(grounded.id)?.status, "completed");
  assert.deepEqual(calls.slice(2).map(call => call.path), [
    "/internal/v1/embeddings", "/internal/v1/embeddings", "/internal/v1/chat/completions", "/cloud/v1/chat/completions",
  ]);
  assert.deepEqual(calls[5]!.body.messages, JSON.parse(calls[4]!.body.messages[1]!.content));
  assert.match(calls[5]!.body.messages[1]!.content, /Synthetic document body/);

  const second = await start("confidential-note", { ...withKnowledge, dataCategories: ["commercial"] });
  await internal.execute();
  assert.equal(store.dataPolicies.get(second.runId)?.verdict?.cloudAllowed, false);
  assert.equal(store.leaseNext(cloud.id), null);
  assert.deepEqual(calls.slice(6).map(call => call.path), ["/internal/v1/embeddings", "/internal/v1/chat/completions"]);
});
