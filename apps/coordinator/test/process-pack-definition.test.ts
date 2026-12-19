import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack, type ProcessPackInput } from "../src/process-packs.js";
import { inspectProcessPackDefinition } from "../src/process-pack-definition.js";
import type { ProcessGraph } from "../src/types.js";

function fixture(store: AgatStore, version: number, project = "default") {
  const manifest = getInternalReportPack(version);
  const options: ProcessPackInput = { version, manifestSha256: manifest.manifestSha256, model: manifest.defaults.model };
  if (version > 1) {
    const source = store.createKnowledgeCollection({ name: "Source " + version + " " + project, embeddingModel: manifest.defaults.embeddingModel }, project);
    options.knowledgeCollectionIds = [String(source.id)];
  }
  const preview = () => store.preflightProcessPack(manifest.id, options, project);
  assert.equal(preview().installedDefinition, undefined);
  const result = store.installProcessPack(manifest.id, options, project);
  const installation = result.installation!;
  const inspect = (scope = project) => inspectProcessPackDefinition(store.db, scope, { manifest, installation });
  assert.deepEqual(result.installedDefinition, inspect());
  const clean = inspect();
  assert.deepEqual(clean.issues, []);
  assert.match(clean.definitionSha256!, /^[0-9a-f]{64}$/);
  return { manifest, installation, clean, inspect, preview };
}

test("definition follows the pinned release across draft edits and later publications for all four versions", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const identities = new Set<string>();
    for (const version of [1, 2, 3, 4]) {
      const { installation, clean, inspect, preview } = fixture(store, version);
      const { processId } = installation;
      identities.add(clean.definitionSha256!);
      const standard = store.preflightProcess(processId, { version: installation.processVersion,
        knowledgeCollectionIds: installation.knowledgeCollectionIds })!;
      assert.equal(preview().preflight.fingerprint, standard.fingerprint);
      assert.deepEqual(preview().preflight.blockers, standard.blockers);
      const graph = store.getProcess(processId)!.draftGraph as ProcessGraph;
      graph.nodes[0]!.name = "A newer draft";
      store.updateProcess(processId, { name: "Draft " + version, graph });
      assert.deepEqual(inspect(), clean);
      store.publishProcess(processId);
      assert.equal(store.getProcess(processId)!.publishedVersion, 2);
      assert.deepEqual(preview().installedDefinition, clean);
      assert.deepEqual(store.getProcessPackInstallation(installation.packId, "default", version), installation);
    }
    assert.equal(identities.size, 4);
  } finally { store.close(); }
});

test("changing only the effective prompt or model is visible without exposing either value", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { installation, clean, inspect, preview } = fixture(store, 2);
    const agent = installation.agentIds.analyst!;
    const prior = preview().preflight.fingerprint;
    store.ingestKnowledgeDocument(installation.knowledgeCollectionIds[0]!, { name: "change.txt", content: "additional synthetic content" });
    assert.notEqual(preview().preflight.fingerprint, prior);
    assert.deepEqual(preview().installedDefinition, clean);
    const prompt = String(store.db.prepare("SELECT id FROM prompt_registry WHERE agent_id=?").get(agent)!.id);
    const changed = "private test input";
    const digest = createHash("sha256").update(changed).digest("hex");
    store.db.prepare("UPDATE prompt_registry SET active_model=? WHERE id=?").run(changed, prompt);
    assert.deepEqual(preview().installedDefinition, { definitionSha256: null, issues: [{ code: "model", role: "analyst" }] });
    store.db.prepare("UPDATE prompt_registry SET active_model=? WHERE id=?").run(installation.model, prompt);
    assert.deepEqual(inspect(), clean);
    store.db.prepare("UPDATE prompt_versions SET content=?,content_sha256=? WHERE prompt_id=? AND version=1").run(changed, digest, prompt);
    assert.deepEqual(inspect(), { definitionSha256: null, issues: [{ code: "prompt", role: "analyst" }] });
    store.db.prepare("DELETE FROM prompt_registry WHERE id=?").run(prompt);
    const count = store.listEvents(0, 500).length;
    const result = inspect();
    assert.equal(result.definitionSha256, null);
    assert.ok(result.issues.some(issue => issue.code === "prompt"));
    for (let i = 0; i < 2; i++) {
      const review = preview();
      assert.deepEqual(review.installedDefinition, result);
      assert.equal(review.preflight.queueable, false);
      assert.ok(review.preflight.blockers.some(issue => issue.code === "pack_prompt:analyst"));
    }
    assert.equal(store.db.prepare("SELECT id FROM prompt_registry WHERE agent_id=?").get(agent), undefined);
    assert.equal(store.listEvents(0, 500).length, count);
  } finally { store.close(); }
});

test("versioned graph, role bindings and collection visibility are checked within the owning project", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    store.createProject({ id: "another", name: "Another" });
    const { installation, inspect, clean, preview } = fixture(store, 4);
    const other = fixture(store, 4, "another");
    assert.notEqual(other.clean.definitionSha256, clean.definitionSha256);
    assert.deepEqual(inspect("another"), { definitionSha256: null, issues: [{ code: "process" }] });
    const { processId, agentIds } = installation;
    const graph = store.getProcessVersion(processId, 1)!.graph as ProcessGraph;
    const update = store.db.prepare("UPDATE process_versions SET graph_json=? WHERE process_id=? AND version=1");
    const original = JSON.stringify(graph);
    graph.nodes.find(node => node.id === "reviewer")!.config.agentId = other.installation.agentIds.reviewer!;
    for (const raw of [JSON.stringify(graph), '{"nodes":[],' + original.slice(1), "broken", "null", "{}", "[]",
      '{"nodes":[{}],"edges":[]}']) {
      update.run(raw, processId);
      const state = { definitionSha256: null, issues: [{ code: "graph" }] };
      assert.deepEqual(inspect(), state);
      const result = preview();
      assert.deepEqual(result.installedDefinition, state);
      assert.equal(result.preflight.queueable, false);
      assert.equal(result.preflight.scenarioVerified, false);
      assert.equal(result.preflight.blockers[0]?.code, "pack_graph");
      assert.equal(result.preflight.blockers[0]?.recovery.href, "#processes?processId=" + processId + "&tab=versions");
    }
    update.run(original, processId);
    assert.deepEqual(inspect(), clean);
    store.db.prepare("UPDATE agents SET name='edited',runtime_config_json=? WHERE id=?")
      .run('{"profile":"tool_loop_v1","maxIterations":1,"maxIterations":3}', agentIds.reviewer!);
    assert.deepEqual(inspect(), { definitionSha256: null, issues: [
      { code: "role", role: "reviewer" }, { code: "runtime", role: "reviewer" },
    ] });
    store.db.prepare("UPDATE agents SET project_id='another' WHERE id=?").run(agentIds.reviewer!);
    store.db.prepare("UPDATE knowledge_collections SET project_id='another' WHERE id=?").run(installation.knowledgeCollectionIds[0]!);
    assert.deepEqual(inspect(), { definitionSha256: null, issues: [
      { code: "collections", collectionId: installation.knowledgeCollectionIds[0]! }, { code: "agent", role: "reviewer" },
    ] });
    assert.deepEqual(preview().preflight.blockers.map(b => b.recovery.href),
      [`#processes?processId=${processId}&tab=readiness&field=requiredKnowledge`, "#agents"]);
  } finally { store.close(); }
});

test("only missing pinned sources link to the required collections editor, including the last slot", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const manifest = getInternalReportPack(4);
    const ids = Array.from({ length: 20 }, (_, i) => String(store.createKnowledgeCollection({
      name: "Source " + i, embeddingModel: manifest.defaults.embeddingModel,
    }).id)).sort();
    const options = { version: 4, manifestSha256: manifest.manifestSha256, model: manifest.defaults.model, knowledgeCollectionIds: ids };
    const { installation, installedDefinition } = store.installProcessPack(manifest.id, options);
    assert.ok(installedDefinition?.definitionSha256);
    const missing = [ids[2]!, ids[19]!];
    for (const id of missing) store.deleteKnowledgeCollection(id);
    const result = store.preflightProcessPack(manifest.id, options);
    assert.equal(result.preflight.queueable, false);
    assert.equal(result.installedDefinition?.definitionSha256, null);
    assert.deepEqual(result.preflight.blockers.map(item => item.code), missing.map(id => "knowledge_missing:" + id));
    for (const blocker of result.preflight.blockers) {
      assert.equal(blocker.category, "knowledge");
      assert.equal(blocker.recovery.href, `#processes?processId=${installation!.processId}&tab=readiness&field=requiredKnowledge`);
    }
  } finally { store.close(); }
});

test("activation rejects a changed target while leaving the current installation and drafts alone", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const first = fixture(store, 1);
    const second = fixture(store, 3);
    const { installation, inspect, preview } = second;
    const { packId, version, manifestSha256, processId } = installation;
    const current = first.installation;
    const activate = () => store.activateProcessPack(packId, { version, manifestSha256,
      expectedActiveManifestSha256: current.manifestSha256 });
    const before = store.getProcess(processId);
    const original = store.getProcessPackHistory(packId);
    const reviewer = installation.agentIds.reviewer!;
    store.db.prepare("UPDATE agents SET runtime='langgraph' WHERE id=?").run(reviewer);
    assert.throws(activate, /исполнитель/);
    assert.equal(store.getProcessPackInstallation(packId)?.processId, current.processId);
    assert.deepEqual(store.getProcessPackHistory(packId), original);
    assert.deepEqual(store.getProcess(processId), before);
    store.db.prepare("DELETE FROM process_versions WHERE process_id=? AND version=1").run(processId);
    assert.deepEqual(inspect().issues, [{ code: "process" }]);
    assert.equal(preview().preflight.version, null);
    assert.equal(preview().preflight.blockers[0]?.recovery.href, "#processes");
    assert.equal(preview().preflight.queueable, false);
    assert.throws(activate, /публикация/);
    assert.equal(store.getProcessPackInstallation(packId)?.processId, current.processId);
  } finally { store.close(); }
});
