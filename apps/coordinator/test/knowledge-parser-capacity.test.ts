import assert from "node:assert/strict";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { AgatStore } from "../src/database.js";
import { KnowledgeParserBusyError } from "../src/knowledge-files.js";

function csv(name: string) {
  return { name: name + ".csv", mediaType: "text/csv", contentBase64: Buffer.from("id,value\n1," + name).toString("base64") };
}

test("timeout returns a failed document but keeps both slots until the actual parser threads exit", async context => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const exits: Promise<number>[] = [];
  const observe = (worker: Worker) => exits.push(new Promise<number>(resolve => worker.once("exit", resolve)));
  const busy = (error: unknown) => error instanceof KnowledgeParserBusyError && error.status === 503;
  try {
    const collection = String(store.createKnowledgeCollection({ name: "Capacity", embeddingModel: "fixture" }).id);
    const upload = (name: string): Promise<Record<string, unknown>> => store.uploadKnowledgeDocument(collection, csv(name));
    const count = () => store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_documents WHERE collection_id = ?").get(collection)?.n;
    const prior = await upload("previous");
    const before = store.getKnowledgeDocument(String(prior.id));
    process.on("worker", observe);
    let now = 100;
    context.mock.method(performance, "now", () => now);
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const uploads = Promise.all([upload("first"), upload("second")]);
    // The worker events are delivered on nextTick. No thread can report
    // completion back to the main event loop before the assertions below.
    await new Promise<void>(resolve => process.nextTick(resolve));
    process.off("worker", observe);
    assert.equal(exits.length, 2);
    now += 19_999;
    context.mock.timers.tick(19_999);
    await assert.rejects(upload("third"), busy);
    assert.equal(count(), 1);
    now++;
    context.mock.timers.tick(1);
    const failed = await uploads;
    for (const doc of failed) {
      assert.equal(doc.status, "failed");
      assert.match(String(doc.parseError), /20 секунд/);
      assert.equal(doc.chunkCount, 0);
      const file = store.getKnowledgeDocumentFile(String(doc.id))!;
      assert.equal(file.bytes.toString("base64"), csv(String(doc.name).replace(/\.csv$/, "")).contentBase64);
    }
    assert.equal(count(), 3);
    // The caller has its timeout response. Node has not emitted exit yet.
    await assert.rejects(upload("third"), busy);
    await assert.rejects(store.reindexKnowledgeDocument(String(prior.id)), busy);
    assert.equal(count(), 3);
    assert.deepEqual(store.getKnowledgeDocument(String(prior.id)), before);
    context.mock.timers.reset();
    await Promise.all(exits);
    const existing = await upload("first");
    assert.equal(existing.id, failed[0].id);
    assert.deepEqual(existing.upload, { disposition: "existing", requestedName: "first.csv" });
    const [recovered, third] = await Promise.all([store.reindexKnowledgeDocument(String(existing.id)), upload("third")]);
    assert.equal(recovered?.status, "pending");
    assert.ok(Number(recovered?.chunkCount) > 0);
    assert.equal(third.status, "pending");
    assert.equal(count(), 4);
  } finally {
    process.off("worker", observe);
    store.close();
  }
});

test("a parser result cannot beat an overdue timer while the coordinator event loop is busy", async context => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const collection = String(store.createKnowledgeCollection({ name: "Deadline", embeddingModel: "fixture" }).id);
    // Deliver a real matching CSV reply before processing the timeout callback.
    let now = 10;
    context.mock.method(performance, "now", () => now);
    const pending: Promise<Record<string, unknown>> = store.uploadKnowledgeDocument(collection, csv("late"));
    now += 20_000;
    const late = await pending;
    assert.equal(late.status, "failed");
    assert.match(String(late.parseError), /20 секунд/);
    assert.equal(late.chunkCount, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_embedding_jobs").get()?.n, 0);
    const retry = store.reindexKnowledgeDocument(String(late.id));
    now += 19_999;
    assert.equal((await retry)?.status, "pending");
  } finally {
    store.close();
  }
});
