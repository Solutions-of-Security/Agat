import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import test from "node:test";
import {AgatStore} from "../src/database.js";
import {getInternalReportPack} from "../src/process-packs.js";

const question = "Разбери 🍎\nПредыдущий результат:\nконец";
const marker = {profile: "internal-report.v1", bytes: Buffer.byteLength(question),
  sha256: createHash("sha256").update(question).digest("hex")};

function fixture() {
  const store = new AgatStore(":memory:", {seedDemo: false});
  const pack = getInternalReportPack();
  const installation = store.installProcessPack(pack.id,
    {version: 1, manifestSha256: pack.manifestSha256, model: pack.defaults.model}).installation!;
  const node = store.registerNode({name: "fixture", platform: "test", models: [pack.defaults.model],
    embeddingModels: [pack.defaults.embeddingModel]}).id;
  for (;;) {
    const job = store.leaseKnowledgeEmbedding(node);
    if (!job) break;
    store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
  }
  const start = () => store.startProcess(installation.processId, {input: question, version: installation.processVersion,
    knowledgeCollectionIds: installation.knowledgeCollectionIds, resultDestination: "history"})!;
  return {store, installation, node, start};
}

test("installed report v1 identifies the complete question without copying it into lease metadata", () => {
  const {store, node, start} = fixture();
  try {
    start();
    for (const role of ["researcher", "analyst", "reviewer"]) {
      const lease = store.leaseNext(node)!;
      assert.equal(lease.stage.processNodeId, role);
      assert.deepEqual(lease.knowledge.reportQuestion, role === "researcher" ? undefined : marker);
      assert.equal(lease.context.at(-1)?.output, lease.run.input);
      const history = lease.context.map(c => [c.agentName, c.output]);
      const digest = createHash("sha256").update(JSON.stringify(history)).digest("hex");
      assert.equal(lease.knowledge.reportHistorySha256, role === "researcher" ? undefined : digest);
      assert.ok(lease.run.input.includes(question));
      assert.ok(!JSON.stringify(lease.knowledge).includes("Разбери"));
      store.completeLease(node, lease.leaseId, "Доказательство " + role);
    }
  } finally { store.close(); }
});

test("a mismatched process, version, graph, agent, question or installation cannot supply a retrieval question", () => {
  for (const variant of ["uninstalled", "version", "graph", "agent", "question", "manifest"] as const) {
    const {store, node, start, installation} = fixture();
    try {
      const instance = start();
      store.completeLease(node, store.leaseNext(node)!.leaseId, "First");
      const run = String(instance.runId);
      if (variant === "version") store.db.prepare("UPDATE process_instances SET process_version=2 WHERE run_id=?").run(run);
      if (variant === "graph") {
        const data = store.db.prepare("SELECT graph_json FROM process_instances WHERE run_id = ?").get(run)!;
        const graph = JSON.parse(String(data.graph_json));
        graph.nodes[1].name = "Modified";
        store.db.prepare("UPDATE process_instances SET graph_json=? WHERE run_id=?").run(JSON.stringify(graph), run);
      }
      if (variant === "agent") {
        const data = store.db.prepare("SELECT agent_snapshot_json FROM stages WHERE run_id=? AND status='queued'").get(run)!;
        const snapshot = JSON.parse(String(data.agent_snapshot_json));
        snapshot.systemPrompt = "Modified";
        store.db.prepare("UPDATE stages SET agent_snapshot_json=? WHERE run_id=? AND status='queued'").run(JSON.stringify(snapshot), run);
      }
      if (variant === "question") store.db.prepare("UPDATE runs SET input = 'unrelated input' WHERE id=?").run(run);
      if (variant === "uninstalled" || variant === "manifest") {
        const changed = variant === "uninstalled" ? {...installation, processId: "other"} : {...installation, manifestSha256: "0".repeat(64)};
        store.db.prepare("UPDATE process_pack_history SET installation_json=? WHERE version=1").run(JSON.stringify(changed));
      }
      const lease = store.leaseNext(node)!;
      assert.equal(lease.stage.processNodeId, "analyst", variant);
      assert.equal(lease.knowledge.inputFromLastTransform, true, variant);
      assert.equal(lease.knowledge.reportQuestion, undefined, variant);
      assert.equal(lease.knowledge.reportHistorySha256, undefined, variant);
    } finally { store.close(); }
  }
});

test("a changed transform, prior response, token or node cannot authorize history references", () => {
  for (const edit of [
    "output = output || 'x' WHERE position = 0",
    "output = 'different' WHERE position = 1",
    "process_token_id = NULL WHERE position = 0",
    "process_node_id = 'other' WHERE position = 1",
    "stage_kind = 'agent' WHERE position = 0",
  ]) {
    const {store, node, start} = fixture();
    try {
      const instance = start();
      store.completeLease(node, store.leaseNext(node)!.leaseId, "First");
      store.db.prepare(`UPDATE stages SET ${edit} AND run_id = ?`).run(String(instance.runId));
      const lease = store.leaseNext(node)!;
      assert.equal(lease.stage.processNodeId, "analyst", edit);
      assert.deepEqual(lease.knowledge.reportQuestion, marker, edit);
      assert.equal(lease.knowledge.reportHistorySha256, undefined, edit);
    } finally { store.close(); }
  }
});

test("an unreadable inactive SQL version disables only the optional v1 retrieval hint", () => {
  const {store, node, start, installation} = fixture();
  try {
    const other = getInternalReportPack(2);
    store.installProcessPack(other.id, {version: 2, manifestSha256: other.manifestSha256,
      model: other.defaults.model, knowledgeCollectionIds: installation.knowledgeCollectionIds});
    start();
    store.completeLease(node, store.leaseNext(node)!.leaseId, "First");
    store.db.prepare("UPDATE process_pack_history SET version=9223372036854775807 WHERE version=2").run();
    assert.throws(() => store.getProcessPackHistory(other.id), /История пакета повреждена/);
    const lease = store.leaseNext(node)!;
    assert.equal(lease.stage.processNodeId, "analyst");
    assert.equal(lease.knowledge.reportQuestion, undefined);
    assert.equal(lease.knowledge.reportHistorySha256, undefined);
  } finally { store.close(); }
});
