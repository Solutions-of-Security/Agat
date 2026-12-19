import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";

const original = getInternalReportPack();
const target = (version: number) => ({ version, manifestSha256: getInternalReportPack(version).manifestSha256 });
const first = target(1);
const install = (store: AgatStore, project = "default") =>
  store.installProcessPack(original.id, { ...first, model: original.defaults.model }, project).installation!;

test("an immutable preview shows the effective controls without approving the untested example", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const pack = install(store);
    const before = store.listEvents(0, 1000).length;
    const review = store.previewPackRelease(first);
    assert.equal(review.activeVersion, 1);
    assert.equal(review.policy.scope, "example");
    assert.deepEqual(review.policy.controls, { execution: "worker", externalTools: "denied", partialStart: "denied", reportApproval: "required" });
    assert.equal(review.policy.requiresIndependentReview, false);
    assert.equal(review.policy.requiresProfileQualification, false);
    assert.deepEqual(review.blockers, ["scenario_unverified"]);
    for (const value of [review.candidateSha256, review.policySha256, review.definitionSha256, review.scenarioSha256]) {
      assert.match(value!, /^[0-9a-f]{64}$/);
    }
    assert.deepEqual(store.previewPackRelease(first), review);
    for (const value of [original.sample.input, original.roles[0]!.systemPrompt, pack.model, pack.knowledgeCollectionIds[0]!,
      pack.processId, original.knowledge.documents[0]!.name]) assert.equal(JSON.stringify(review).includes(value), false);
    assert.equal(store.listEvents(0, 1000).length, before);
    assert.deepEqual(store.getProcessPackInstallation(original.id), pack);
  } finally { store.close(); }
});

test("the candidate follows project policy, routing policy and runtime but ignores live worker failures", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    install(store);
    const read = (connected = true) => store.previewPackRelease(first, "default", {runtime: {mode: "database", connected}, mcpEnabled: false});
    const initial = read();
    assert.equal(read(false).candidateSha256, initial.candidateSha256);
    store.createProject({ id: "other", name: "Other" });
    install(store, "other");
    assert.deepEqual(read(), initial);
    const foreign = store.previewPackRelease(first, "other");
    assert.notEqual(foreign.policySha256, initial.policySha256);
    assert.notEqual(foreign.candidateSha256, initial.candidateSha256);
    store.db.prepare("UPDATE projects SET fleet_revision = fleet_revision + 1 WHERE id = ?").run("default");
    const placement = read();
    assert.notEqual(placement.policySha256, initial.policySha256);
    assert.notEqual(placement.candidateSha256, initial.candidateSha256);
    assert.equal(placement.definitionSha256, initial.definitionSha256);
    assert.deepEqual(store.previewPackRelease(first, "other"), foreign);
    store.updateModelRouterPolicy({ minQualityScore: 73 });
    const routed = read();
    assert.notEqual(routed.policySha256, placement.policySha256);
    assert.notEqual(routed.candidateSha256, placement.candidateSha256);
    const temporal = store.previewPackRelease(first, "default", {runtime:{mode: "temporal", connected: true}, mcpEnabled:false});
    assert.notEqual(temporal.scenarioSha256, routed.scenarioSha256);
    assert.notEqual(temporal.candidateSha256, routed.candidateSha256);
  } finally { store.close(); }
});

test("a new file, changed text, origin or protected collection cannot inherit the example policy", () => {
  for (const change of ["file", "text", "origin", "protected"]) {
    const store = new AgatStore(":memory:", { seedDemo: false });
    try {
      const pack = install(store);
      const id = pack.knowledgeCollectionIds[0]!;
      const previous = store.previewPackRelease(first);
      if (change === "file") store.ingestKnowledgeDocument(id, {name: "Third", content: "New material"});
      if (change === "text") store.db.prepare("UPDATE knowledge_documents SET content=? WHERE collection_id=?").run("Different text", id);
      if (change === "origin") store.db.prepare("UPDATE knowledge_documents SET source_uri=? WHERE collection_id=?").run("urn:test:other", id);
      if (change === "protected") store.protectKnowledgeCollection(id, "default", "tester");
      const review = store.previewPackRelease(first);
      assert.equal(review.policy.requiresIndependentReview, true);
      assert.notEqual(review.policySha256, previous.policySha256);
      assert.notEqual(review.candidateSha256, previous.candidateSha256);
      assert.equal(review.definitionSha256, previous.definitionSha256);
      assert.ok(review.blockers.includes(change === "protected" ? "protected" : "example_changed"));
      assert.equal(review.policy.protectedCollections, change === "protected" ? 1 : 0);
    } finally { store.close(); }
  }
});

test("the version and activation revision remain mandatory independently of the selected sources", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const pack = install(store);
    const before = store.previewPackRelease(first);
    for (const version of [2, 3, 4]) {
      const release = target(version);
      store.installProcessPack(original.id, { ...release, model: original.defaults.model, knowledgeCollectionIds: pack.knowledgeCollectionIds });
      const review = store.previewPackRelease(release);
      assert.equal(review.policy.scope, "project");
      assert.equal(review.policy.requiresIndependentReview, true);
      assert.equal(review.policy.requiresProfileQualification, true);
      assert.ok(review.blockers.includes("selection"));
      assert.ok(review.blockers.includes("profile_unqualified"));
      store.activateProcessPack(original.id, { ...release, expectedActiveManifestSha256: first.manifestSha256 });
      const active = store.previewPackRelease(release);
      assert.ok(!active.blockers.includes("selection"));
      assert.ok(active.blockers.includes("profile_unqualified"));
      assert.notEqual(active.candidateSha256, review.candidateSha256);
      store.activateProcessPack(original.id, { ...first, expectedActiveManifestSha256: release.manifestSha256 });
    }
    const after = store.previewPackRelease(first);
    assert.notEqual(after.candidateSha256, before.candidateSha256);
    assert.equal(after.policySha256, before.policySha256);
    store.db.prepare("DELETE FROM prompt_registry WHERE agent_id=?").run(pack.agentIds.reviewer!);
    const drift = store.previewPackRelease(first);
    assert.ok(drift.blockers.includes("definition"));
    assert.equal(drift.candidateSha256, null);
    assert.equal(drift.policySha256, null);
    assert.equal(drift.policy.controls, null);
    assert.equal(drift.policy.requiresIndependentReview, true);
  } finally { store.close(); }
});

test("the release preview is a bounded authenticated read and refuses client-supplied review results", async () => {
  const store = new AgatStore(":memory:", {seedDemo: false});
  const config = { ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "preview-test-only",
    oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false };
  const server = createCoordinatorServer(config, store);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const send = async (data: unknown, token = config.adminToken) => {
      const response = await fetch("http://127.0.0.1:" + address.port + "/api/v1/process-packs/internal-report/release/preview", {
        method: "POST", headers: { "content-type": "application/json", "x-agat-admin-token": token }, body: JSON.stringify(data),
      });
      return {status: response.status, result: await response.json() as {code?:string; candidateSha256?:string}};
    };
    assert.equal((await send(first, "wrong")).status, 401);
    assert.equal((await send(first)).status, 404);
    install(store);
    for (const input of [null, {}, ["1"], { ...first, version: [1] }, { ...first, policySha256: "0".repeat(64) },
      { ...first, projectId: "other" }, { ...first, scenarioVerified: true }, { ...first, manifestSha256: [first.manifestSha256] }]) {
      assert.equal((await send(input)).status, 400);
    }
    assert.equal((await send({ ...first, manifestSha256: "0".repeat(64) })).status, 409);
    const review = await send(first);
    assert.equal(review.status, 200);
    assert.match(review.result.candidateSha256!, /^[0-9a-f]{64}$/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); }
});

test("damaged routing and placement settings cannot pass through scheduler defaults", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    install(store);
    const before = store.previewPackRelease(first);
    assert.ok(before.candidateSha256);
    const deny = () => {
      const result = store.previewPackRelease(first);
      assert.ok(result.blockers.includes("policy"));
      assert.equal(result.policy.controls, null);
      assert.equal(result.policy.requiresIndependentReview, true);
      assert.equal(result.policySha256, null);
      assert.equal(result.candidateSha256, null);
    };
    for (const [key, value] of [
      ["scheduler_mode", "unknown"], ["global_max_concurrency", "0"],
      ["model_router_policy", "{"], ["model_router_policy", "{}"],
      ["model_router_policy", '{"enabled":true,' + store.getSetting("model_router_policy")!.slice(1)],
    ] as const) {
      const originalValue = store.getSetting(key)!;
      const update = store.db.prepare("UPDATE settings SET value=? WHERE key=?");
      update.run(value, key);
      deny();
      update.run(originalValue, key);
    }
    const update = store.db.prepare("UPDATE projects SET allowed_regions_json=? WHERE id='default'");
    const originalRegions = JSON.stringify(store.getProjectFleetPolicy().allowedRegions);
    for (const regions of ["{", "{}", "null", "[]", '["local","local"]', '["local","region1"]']) {
      update.run(regions);
      deny();
    }
    update.run(originalRegions);
    const placement = store.getProjectFleetPolicy();
    const move = store.db.prepare("UPDATE projects SET home_region=?, residency_domain=? WHERE id='default'");
    update.run('["another"]');
    move.run("another", String(placement.residencyDomain));
    deny();
    update.run(originalRegions);
    move.run(String(placement.homeRegion), "another");
    deny();
    move.run(String(placement.homeRegion), String(placement.residencyDomain));
    assert.deepEqual(store.previewPackRelease(first), before);
    store.updateScheduler("sequential", 5);
    assert.notEqual(store.previewPackRelease(first).candidateSha256, before.candidateSha256);
  } finally { store.close(); }
});

test("a lost or misplaced protection row cannot reopen the example after restoring a project", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const id = install(store).knowledgeCollectionIds[0]!;
    store.createProject({id:"other", name:"Other"});
    install(store, "other");
    const other = store.previewPackRelease(first, "other");
    store.protectKnowledgeCollection(id, "default", "tester");
    for (const query of [
      "UPDATE knowledge_collection_data_policies SET project_id='other' WHERE collection_id=?",
      "DELETE FROM knowledge_collection_data_policies WHERE collection_id=?",
    ]) {
      store.db.prepare(query).run(id);
      const result = store.previewPackRelease(first);
      assert.ok(result.blockers.includes("policy"));
      assert.equal(result.policy.requiresIndependentReview, true);
      assert.equal(result.policy.protectedCollections, null);
      assert.equal(result.policy.controls, null);
      assert.equal(result.candidateSha256, null);
      assert.deepEqual(store.previewPackRelease(first, "other"), other);
    }
  } finally { store.close(); }
});

test("selection matches the release itself and does not infer it from a shared process id", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const pack = install(store);
    const next = store.installProcessPack(original.id, { ...target(2), model: original.defaults.model,
      knowledgeCollectionIds: pack.knowledgeCollectionIds }).installation!;
    const value = JSON.stringify({ ...next, processId: pack.processId });
    store.db.prepare("UPDATE process_pack_history SET installation_json=? WHERE version=2").run(value);
    store.db.prepare("UPDATE process_pack_installations SET installation_json=?").run(value);
    const result = store.previewPackRelease(first);
    assert.equal(result.activeVersion, 2);
    assert.ok(result.blockers.includes("selection"));
    store.db.prepare("DELETE FROM process_pack_history WHERE version=1").run();
    store.db.prepare("UPDATE process_pack_installations SET installation_json=?")
      .run(JSON.stringify({ ...pack, model: "connection:latest" }));
    assert.throws(() => store.previewPackRelease(first), {code:"pack_legacy", status:409});
  } finally { store.close(); }
});
