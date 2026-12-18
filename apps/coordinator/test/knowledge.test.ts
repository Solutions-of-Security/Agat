import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { AgatStore } from "../src/database.js";
import { chunkKnowledgeText, cosineSimilarity, normalizeEmbeddingVector } from "../src/knowledge.js";

const stores: AgatStore[] = [];

afterEach(() => {
  while (stores.length) stores.pop()?.close();
});

function createStore(): AgatStore {
  const store = new AgatStore(":memory:", { seedDemo: false });
  stores.push(store);
  return store;
}

function createEmbeddingNode(store: AgatStore, name = "rag-node"): string {
  return store.registerNode({
    enrollmentToken: "unused-at-store-layer",
    name,
    platform: "test",
    models: ["test-model"],
    embeddingModels: ["embeddinggemma"],
    maxConcurrency: 1,
  }).id;
}

describe("local knowledge and memory", () => {
  it("reports queued, leased and ready states for a document that needs a second batch", () => {
    const store = createStore();
    const node = createEmbeddingNode(store);
    const { id } = store.createKnowledgeCollection({ name: "Batches", embeddingModel: "embeddinggemma", chunkSize: 400, chunkOverlap: 0 }) as { id: string };
    const document = store.ingestKnowledgeDocument(id, { name: "Index", content: "a".repeat(33 * 400) }) as { id: string };
    function check(expected: string, embedded: number) {
      const row = store.getKnowledgeDocument(document.id)!;
      assert.equal(row.status, expected);
      assert.equal(row.embeddedCount, embedded);
      const overview = store.knowledgeOverview() as { collections: Array<{ indexingDocuments: number; pendingJobs: number }> };
      assert.equal(overview.collections[0]!.indexingDocuments, Number(expected === "indexing"));
      assert.equal(overview.collections[0]!.pendingJobs, Number(expected !== "ready"));
    }
    check("pending", 0);
    for (const count of [0, 32]) {
      const lease = store.leaseKnowledgeEmbedding(node)!;
      check("indexing", count);
      store.completeKnowledgeEmbedding(node, lease.leaseId, lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
      if (count === 0) check("pending", 32);
    }
    check("ready", 33);
  });

  it("leases beyond the oldest 100 incompatible or protected embedding jobs without bypassing policy", () => {
    const store = createStore();
    const node = createEmbeddingNode(store);
    const blocked = String(store.createKnowledgeCollection({name: "Only internal", embeddingModel: "embeddinggemma"}).id);
    const unavailable = String(store.createKnowledgeCollection({name: "Different model", embeddingModel: "other"}).id);
    const allowed = String(store.createKnowledgeCollection({name: "Allowed", embeddingModel: "embeddinggemma"}).id);
    store.protectKnowledgeCollection(blocked, "default", "fixture");
    store.atomic(() => {
      for (const collection of [unavailable, blocked]) {
        for (let i = 0; i < 101; i++) store.ingestKnowledgeDocument(collection, {name: "Backlog " + i, content: "Private " + i});
      }
    });
    store.db.prepare("UPDATE knowledge_embedding_jobs SET created_at = ?").run("2026-01-01T00:00:00.000Z");
    const doc = store.ingestKnowledgeDocument(allowed, {name: "Reachable", content: "Target."});
    const lease = store.leaseKnowledgeEmbedding(node);
    assert.ok(lease);
    assert.equal(lease.document.id, doc.id);
    store.completeKnowledgeEmbedding(node, lease.leaseId, lease.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
    assert.equal(store.leaseKnowledgeEmbedding(node), null);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_embedding_jobs WHERE status = 'pending'").get()!.n, 202);
  });

  it("pages attention documents deterministically through equal timestamps and a changing boundary", () => {
    const store = createStore();
    const collection = String(store.createKnowledgeCollection({name: "Manual review", embeddingModel: "embeddinggemma"}).id);
    const other = String(store.createKnowledgeCollection({name: "Other", embeddingModel: "embeddinggemma"}).id);
    const ids = Array.from({length: 52}, (_, i) => String(store.ingestKnowledgeDocument(collection,
      {name: "File " + i, content: "Private source " + i}).id)).sort().reverse();
    store.db.prepare("UPDATE knowledge_documents SET created_at = ?, status = 'failed' WHERE collection_id = ?")
      .run("2026-01-01T00:00:00.000Z", collection);
    const pending = store.ingestKnowledgeDocument(collection, {name: "Pending", content: "Awaiting the worker."});
    assert.equal(store.listKnowledgeDocuments(collection)!.documents[0]!.id, pending.id);
    const list = (cursor?: string) => store.listKnowledgeDocuments(collection, "default", "attention", cursor)!;
    const first = list();
    assert.deepEqual(first.documents.map(d => d.id), ids.slice(0, 50));
    assert.doesNotMatch(JSON.stringify(first), /Private source/);
    const cursor = first.nextCursor!;
    assert.ok(cursor);
    assert.throws(() => store.listKnowledgeDocuments(other, "default", "attention", cursor), /первой страницы/);
    assert.throws(() => store.listKnowledgeDocuments(collection, "default", "all", cursor), /первой страницы/);
    assert.throws(() => list(cursor + "z"), /первой страницы/);
    store.db.prepare("UPDATE knowledge_documents SET status = 'ready' WHERE id = ?").run(ids[49]!);
    const second = list(cursor);
    assert.deepEqual(second.documents.map(d => d.id), ids.slice(50));
    assert.equal(second.nextCursor, null);
    assert.equal(list().documents[49]!.id, ids[50]);
  });

  it("indexes locally, retrieves with provenance and records an auditable trace", () => {
    const store = createStore();
    const nodeId = createEmbeddingNode(store);
    const collection = store.createKnowledgeCollection({
      name: "Product handbook",
      description: "Internal product facts",
      embeddingModel: "embeddinggemma",
      chunkSize: 400,
      chunkOverlap: 40,
      topK: 3,
    }) as { id: string };
    const document = store.ingestKnowledgeDocument(collection.id, {
      name: "Pricing policy",
      sourceUri: "agat://handbook/pricing",
      mediaType: "text/markdown",
      content: "Enterprise pricing requires an annual contract. All customer data remains on the local deployment.",
    }) as { id: string; status: string; chunkCount: number };
    assert.equal(document.status, "pending");
    assert.equal(document.chunkCount, 1);

    const embeddingLease = store.leaseKnowledgeEmbedding(nodeId);
    assert.ok(embeddingLease);
    assert.equal(embeddingLease.collection.id, collection.id);
    assert.equal(embeddingLease.collection.embeddingModel, "embeddinggemma");
    assert.equal(embeddingLease.chunks.length, 1);
    assert.deepEqual(
      store.completeKnowledgeEmbedding(nodeId, embeddingLease.leaseId, [{
        chunkId: embeddingLease.chunks[0]!.id,
        embedding: [1, 0, 0],
      }]),
      { completed: true, remainingChunks: 0 },
    );

    const memory = store.saveMemory({
      kind: "episodic",
      agentId: "collector",
      content: "The operator explicitly approved using the 2026 product handbook.",
    }) as { id: string; kind: string; explicitlySaved: boolean };
    assert.equal(memory.kind, "episodic");
    assert.equal(memory.explicitlySaved, true);

    const run = store.createRun({
      name: "Answer from handbook",
      input: "Where is customer data stored?",
      approvalRequired: false,
      agentIds: ["collector"],
      knowledgeCollectionIds: [collection.id],
    });
    const stageLease = store.leaseNext(nodeId)!;
    assert.deepEqual(stageLease.knowledge.groups, [{
      embeddingModel: "embeddinggemma",
      collectionIds: [collection.id],
      topK: 3,
    }]);
    assert.equal(stageLease.knowledge.memory.some((entry) => entry.id === memory.id), true);
    assert.throws(
      () => store.deleteKnowledgeCollection(collection.id),
      /активный запуск/,
    );

    const search = store.searchKnowledge(nodeId, stageLease.leaseId, {
      queries: [{
        embeddingModel: "embeddinggemma",
        collectionIds: [collection.id],
        topK: 3,
        vector: [1, 0, 0],
      }],
    });
    assert.equal(search.hits.length, 1);
    assert.equal(search.hits[0]?.marker, "K1");
    assert.equal(search.hits[0]?.provenance.documentId, document.id);
    assert.equal(search.hits[0]?.provenance.sourceUri, "agat://handbook/pricing");
    assert.equal(search.hits[0]?.provenance.chunkSha256.length, 64);

    const trace = store.getRunTrace(run.id)!;
    const events = trace.events as Array<{ type: string; data: Record<string, unknown> | null }>;
    const retrieval = events.find((event) => event.type === "knowledge.retrieved");
    assert.equal(retrieval?.data?.kind, "knowledge");
    assert.equal(Array.isArray(retrieval?.data?.hits), true);

    const snapshot = store.getKnowledgeSnapshot() as {
      documents: Array<{ id: string; status: string; embeddedCount: number }>;
      counts: { embeddedChunks: number; pendingJobs: number; activeMemory: number };
    };
    assert.equal(snapshot.documents.find((item) => item.id === document.id)?.status, "ready");
    assert.equal(snapshot.counts.embeddedChunks, 1);
    assert.equal(snapshot.counts.pendingJobs, 0);
    assert.equal(snapshot.counts.activeMemory, 1);

    const exported = store.exportKnowledge() as {
      schemaVersion: number;
      collections: Array<{ documents: Array<{ content: string; chunks: Array<{ contentSha256: string }> }> }>;
      retrievals: Array<{ runId: string }>;
    };
    assert.equal(exported.schemaVersion, 1);
    assert.equal(exported.collections[0]?.documents[0]?.content, "Enterprise pricing requires an annual contract. All customer data remains on the local deployment.");
    assert.equal(exported.collections[0]?.documents[0]?.chunks[0]?.contentSha256.length, 64);
    assert.equal(exported.retrievals[0]?.runId, run.id);
  });

  it("enforces project snapshots and embedding dimensions", () => {
    const store = createStore();
    store.createProject({ id: "research", name: "Research" });
    const nodeId = createEmbeddingNode(store, "isolation-node");
    const collection = store.createKnowledgeCollection({
      name: "Research only",
      embeddingModel: "embeddinggemma",
    }, "research") as { id: string };
    store.ingestKnowledgeDocument(collection.id, {
      name: "First",
      content: "A project-scoped fact.",
    }, "research");
    const firstLease = store.leaseKnowledgeEmbedding(nodeId)!;
    store.completeKnowledgeEmbedding(nodeId, firstLease.leaseId, [{
      chunkId: firstLease.chunks[0]!.id,
      embedding: [1, 0],
    }]);

    store.ingestKnowledgeDocument(collection.id, {
      name: "Second",
      content: "Another project-scoped fact.",
    }, "research");
    const secondLease = store.leaseKnowledgeEmbedding(nodeId)!;
    assert.throws(() => store.completeKnowledgeEmbedding(nodeId, secondLease.leaseId, [{
      chunkId: secondLease.chunks[0]!.id,
      embedding: [1, 0, 0],
    }]), /Размерность embeddings/);

    assert.throws(() => store.createRun({
      name: "Cross-project run",
      input: "Must fail",
      approvalRequired: false,
      knowledgeCollectionIds: [collection.id],
    }), /неизвестную knowledge collection/);
    assert.equal(store.deleteKnowledgeCollection(collection.id), false);
    assert.equal((store.getKnowledgeSnapshot() as { collections: unknown[] }).collections.length, 0);
    assert.equal((store.getKnowledgeSnapshot("research") as { collections: unknown[] }).collections.length, 1);
  });

  it("accounts embedding work in the same global scheduler budget", () => {
    const store = createStore();
    store.updateModelRouterPolicy({ enabled: false });
    const stageNodeId = store.registerNode({
      enrollmentToken: "unused",
      name: "stage-node",
      platform: "test",
      models: ["test-model"],
    }).id;
    const embeddingNodeId = createEmbeddingNode(store, "embedding-node");
    const collection = store.createKnowledgeCollection({
      name: "Queued knowledge",
      embeddingModel: "embeddinggemma",
    }) as { id: string };
    store.ingestKnowledgeDocument(collection.id, {
      name: "Queued document",
      content: "A fact waiting for an embedding slot.",
    });
    store.createRun({
      name: "Busy stage",
      input: "Keep the sequential slot busy",
      approvalRequired: false,
      agentIds: ["collector"],
    });

    assert.ok(store.leaseNext(stageNodeId));
    assert.equal(store.leaseKnowledgeEmbedding(embeddingNodeId), null);

    store.updateScheduler("parallel");
    assert.ok(store.leaseKnowledgeEmbedding(embeddingNodeId));
  });

  it("chunks at readable boundaries and rejects unsafe vectors", () => {
    const chunks = chunkKnowledgeText(
      `${"A".repeat(260)}. ${"B".repeat(260)}. ${"C".repeat(260)}`,
      400,
      40,
    );
    assert.equal(chunks.length >= 2, true);
    assert.equal(chunks[0]!.charEnd > chunks[0]!.charStart, true);
    assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([1], [1, 0]), null);
    assert.throws(() => normalizeEmbeddingVector([0, 0]), /нулевым/);
    assert.throws(() => normalizeEmbeddingVector([Number.NaN]), /некорректное/);
  });
});
