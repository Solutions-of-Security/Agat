import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { ProcessPackHistoryError } from "../src/process-pack-history.js";

const first = getInternalReportPack(1);
const next = getInternalReportPack(2);
const id = first.id;
const initial = { version: 1, manifestSha256: first.manifestSha256, model: first.defaults.model };

function setup(store: AgatStore) {
  const active = store.installProcessPack(id, initial).installation!;
  const options = { version: 2, manifestSha256: next.manifestSha256, model: next.defaults.model,
    knowledgeCollectionIds: active.knowledgeCollectionIds };
  const target = store.installProcessPack(id, options).installation!;
  return { active, target, options, switchToNext: { version: 2, manifestSha256: next.manifestSha256,
    expectedActiveManifestSha256: first.manifestSha256 } };
}

test("catalog, history, preflight, install and activate reject inconsistent stored releases without repair or a new event", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { active, target, options, switchToNext } = setup(store);
    store.createProject({ id: "unrelated", name: "Unrelated" });
    const before = store.listEvents(0, 500);
    const activeText = JSON.stringify(active);
    const normal = JSON.stringify(target);
    const { manifestSha256: _old, ...body } = next;
    const changed = { ...body, name: "Changed locally" };
    const digest = createHash("sha256").update(JSON.stringify(changed)).digest("hex");
    const change = store.db.prepare("UPDATE process_pack_history SET manifest_json=?, installation_json=? WHERE version=2");
    const attempts = [
      [JSON.stringify({ ...changed, manifestSha256: digest }), JSON.stringify({ ...target, manifestSha256: digest })],
      [JSON.stringify(first), activeText], // both JSON documents agree, but the SQL version does not
      [JSON.stringify(next), JSON.stringify({ ...target, packId: "elsewhere" })],
      [JSON.stringify(next), JSON.stringify({ ...target, model: "connection:demo" })],
      [JSON.stringify(next), JSON.stringify({ ...target, agentIds: { ...target.agentIds, reviewer: target.agentIds.analyst } })],
      [JSON.stringify(next), JSON.stringify({ ...target, agentIds: { reviewer: "one" } })],
      [JSON.stringify(next), JSON.stringify({ ...target, processVersion: 0 })],
      [JSON.stringify(next), JSON.stringify({ ...target, knowledgeCollectionIds: [...target.knowledgeCollectionIds, ...target.knowledgeCollectionIds] })],
      [JSON.stringify(next), JSON.stringify({ ...target, installedAt: "invalid" })],
      [JSON.stringify(next), '{"version":3,'+normal.slice(1)],
      ['{"id":"different",'+JSON.stringify(next).slice(1), normal],
      ["{private-diagnostic", normal],
      [JSON.stringify(next), "null"],
    ] as const;
    for (const [manifest, installation] of attempts) {
      change.run(manifest, installation);
      for (const read of [
        () => store.getProcessPackState(id), () => store.getProcessPackInstallation(id),
        () => store.getProcessPackHistory(id), () => store.preflightProcessPack(id, options),
        () => store.installProcessPack(id, options), () => store.activateProcessPack(id, switchToNext),
      ]) {
        assert.throws(read, error => error instanceof ProcessPackHistoryError && !error.message.includes("private-diagnostic"));
      }
      assert.deepEqual(store.getProcessPackState(id, "unrelated"), { history: [], activeInstallation: null });
      assert.equal(store.db.prepare("SELECT installation_json FROM process_pack_installations").get()!.installation_json, activeText);
      assert.equal(store.db.prepare("SELECT installation_json FROM process_pack_history WHERE version=2").get()!.installation_json, installation);
    }
    change.run(JSON.stringify(next), normal);
    assert.deepEqual(store.getProcessPackInstallation(id), active);
    assert.deepEqual(store.getProcessPackInstallation(id, "default", 2), target);
    assert.deepEqual(store.listEvents(0, 500), before);
  } finally { store.close(); }
});

test("a v1 pointer may predate history, but may never contradict it or stand in for a later release", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { active, target, switchToNext } = setup(store);
    const pointer = store.db.prepare("UPDATE process_pack_installations SET installation_json=?");
    pointer.run(JSON.stringify({ ...active, processId: target.processId }));
    assert.throws(() => store.activateProcessPack(id, switchToNext), ProcessPackHistoryError);
    assert.throws(() => store.getProcessPackHistory(id), ProcessPackHistoryError);
    pointer.run(JSON.stringify(active));
    store.db.prepare("DELETE FROM process_pack_history WHERE version=1").run();
    assert.deepEqual(store.getProcessPackState(id).history.map(entry => entry.installation), [target, active]);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM process_pack_history").get()!.n, 1);
    pointer.run(JSON.stringify(target));
    store.db.prepare("DELETE FROM process_pack_history").run();
    assert.throws(() => store.getProcessPackState(id), ProcessPackHistoryError);
    assert.throws(() => store.activateProcessPack(id, switchToNext), ProcessPackHistoryError);
  } finally { store.close(); }
});

test("history alone cannot be reinterpreted as a first installation", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    setup(store);
    store.db.prepare("DELETE FROM process_pack_installations").run();
    assert.throws(() => store.installProcessPack(id, initial), ProcessPackHistoryError);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM process_pack_installations").get()!.n, 0);
  } finally { store.close(); }
});

test("preflight and history agree on the local model name", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    assert.throws(() => store.preflightProcessPack(id, { ...initial, model: "bad\0model" }), /Модель/);
    const options = { ...initial, model: "synthetic\tmodel" };
    assert.equal(store.preflightProcessPack(id, options).installation, null);
    store.installProcessPack(id, options);
    assert.equal(store.getProcessPackInstallation(id)?.model, options.model);
  } finally { store.close(); }
});

test("the HTTP overview remains available without report shortcuts when one release is inconsistent", async () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const config = { ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "history-test-only",
    oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false };
  const server = createCoordinatorServer(config, store);
  try {
    const { switchToNext, target } = setup(store);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const get = (route: string) => fetch("http://127.0.0.1:" + address.port + "/api/v1/" + route, {
      headers: { "x-agat-admin-token": config.adminToken },
    });
    const overview = async (expectedEvent?:number) => {
      const response = await get("overview");
      assert.equal(response.status, 200);
      const data = await response.json() as { reportPack: unknown; reportExampleEventId?:number; runs: unknown[] };
      assert.equal(data.reportExampleEventId,expectedEvent);
      const marker = await get("process-packs/internal-report/release/marker");
      assert.equal(marker.status,200);
      assert.deepEqual(await marker.json(),{projectId:"default",eventId:expectedEvent ?? null});
      assert.ok(Array.isArray(data.runs));
      return data.reportPack;
    };
    assert.equal(await overview(0),null);
    const plan=store.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM events WHERE project_id=?
      AND type IN ('process.pack.decision', 'process.pack.activated') ORDER BY id DESC LIMIT 1`).all("default");
    assert.match(JSON.stringify(plan), /idx_pack_status_project/);
    store.db.exec("DROP INDEX idx_pack_status_project");
    store.createProject({id:"foreign",name:"Foreign"});
    store.recordPlatformEvent("process.pack.decision","Synthetic other project",{projectId:"foreign"});
    assert.equal(await overview(0),null);
    store.activateProcessPack(id, switchToNext);
    assert.deepEqual(await overview(), target);
    store.db.prepare("UPDATE process_pack_history SET manifest_json='bad-json' WHERE version=1").run();
    assert.equal(await overview(), null);
    for (const route of ["process-packs", "process-packs/internal-report/history"]) {
      const response = await get(route);
      assert.equal(response.status, 400);
      assert.ok(!(await response.text()).includes("bad-json"));
    }
    assert.throws(() => store.getProcessPackHint(id, "project-does-not-exist"));
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test("a legacy v1 model name stays readable for migration without authorizing activation or retrieval", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { active, target, switchToNext } = setup(store);
    const legacy = { ...active, model: "connection:latest" };
    store.db.prepare("DELETE FROM process_pack_history WHERE version=1").run();
    store.db.prepare("UPDATE process_pack_installations SET installation_json=?").run(JSON.stringify(legacy));
    assert.deepEqual(store.getProcessPackInstallation(id), legacy);
    assert.equal(store.getProcessPackHint(id, "default", 1), null);
    assert.throws(() => store.installProcessPack(id, { ...initial, model: legacy.model }), /воркере/);
    assert.deepEqual(store.activateProcessPack(id, switchToNext).activeInstallation, target);
    assert.deepEqual(store.getProcessPackHistory(id)[1]?.installation, legacy);
    assert.throws(() => store.activateProcessPack(id, { version: 1, manifestSha256: first.manifestSha256,
      expectedActiveManifestSha256: next.manifestSha256 }), /воркере/);
    assert.deepEqual(store.getProcessPackInstallation(id), target);
  } finally { store.close(); }
});
