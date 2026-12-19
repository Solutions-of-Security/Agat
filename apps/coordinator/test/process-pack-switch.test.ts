import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { AuthContext } from "../src/auth.js";
import { startReportTask } from "../src/business-report-pilot.js";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";

const auth: AuthContext & { projectId: string } = {
  subject: "tester", username: "tester", email: null, local: true, principalKind: "user",
  roles: new Set(["operator"]), projectIds: new Set(["default"]), projectId: "default",
};
const context = { runtime: { mode: "database" as const, connected: true }, mcpEnabled: false };
const initial = getInternalReportPack(1), release = getInternalReportPack(2);
const id = initial.id;
function setup(store: AgatStore) {
  const previous = store.installProcessPack(id, { version: 1, manifestSha256: initial.manifestSha256,
    model: initial.defaults.model }).installation!;
  const options = { version: 2, manifestSha256: release.manifestSha256, model: release.defaults.model,
    knowledgeCollectionIds: previous.knowledgeCollectionIds };
  const preview = store.installProcessPack(id, options);
  const expectedDefinitionSha256 = preview.installedDefinition!.definitionSha256!;
  const next = preview.installation!;
  const activation = { version: 2, manifestSha256: next.manifestSha256,
    expectedActiveManifestSha256: previous.manifestSha256, expectedDefinitionSha256 };
  const events = () => store.listEvents(0, 500).filter(event => event.type === "process.pack.activated");
  return { previous, next, activation, events, options };
}

test("a preview binds the exact installation, checks both digests and tolerates a lost acknowledgement", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { previous, next, activation, events } = setup(store);
    const history = store.getProcessPackHistory(id);
    const other = new AgatStore(":memory:", { seedDemo: false });
    try {
      const { activation: foreign } = setup(other);
      assert.notEqual(foreign.expectedDefinitionSha256, activation.expectedDefinitionSha256);
      assert.throws(() => store.activateProcessPack(id, foreign), { code: "pack_changed", status: 409 });
    } finally { other.close(); }
    for (const key of ["expectedDefinitionSha256", "expectedActiveManifestSha256"] as const) {
      assert.throws(() => store.activateProcessPack(id, { ...activation, [key]: [activation[key]] }), /manifest/);
    }
    assert.deepEqual(store.getProcessPackInstallation(id), previous);
    assert.equal(events().length, 0);
    assert.deepEqual(store.activateProcessPack(id, activation).activeInstallation, next);
    assert.deepEqual(store.activateProcessPack(id, activation).activeInstallation, next);
    assert.equal(events().length, 1);
    assert.equal(events()[0]!.data?.definitionSha256, activation.expectedDefinitionSha256);
    assert.deepEqual(store.getProcessPackHistory(id), history);
  } finally { store.close(); }
});

test("a valid replacement prompt record changes the identity even with identical text and model", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { activation, previous, next, events, options } = setup(store);
    store.db.prepare("DELETE FROM prompt_registry WHERE agent_id=?").run(next.agentIds.analyst!);
    // An independent registry maintenance operation re-imports the same template.
    store.listAgents();
    const changed = store.preflightProcessPack(id, options).installedDefinition!;
    assert.deepEqual(changed.issues, []);
    assert.notEqual(changed.definitionSha256, activation.expectedDefinitionSha256);
    assert.throws(() => store.activateProcessPack(id, activation), { code: "pack_changed", status: 409 });
    assert.deepEqual(store.getProcessPackInstallation(id), previous);
    assert.equal(events().length, 0);
    assert.deepEqual(store.activateProcessPack(id, { ...activation, expectedDefinitionSha256: changed.definitionSha256! }).activeInstallation, next);
  } finally { store.close(); }
});

test("new report tasks recheck roles while receipts and existing instances remain valid", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { activation, next } = setup(store);
    store.activateProcessPack(id, activation);
    const requestId = randomUUID();
    const start = (key: string) => startReportTask(store, next.processId, auth, {
      requestId: key, input: release.sample.input, manifestSha256: release.manifestSha256, startMode: "queue",
    }, context);
    const receipt = start(requestId);
    assert.equal(receipt.created, true);
    const before = store.getRun(receipt.runId);
    store.db.prepare("UPDATE prompt_registry SET active_model='another' WHERE agent_id=?").run(next.agentIds.researcher!);
    assert.throws(() => start(randomUUID()), { code: "pack_changed", status: 409 });
    assert.deepEqual(start(requestId), { ...receipt, created: false });
    assert.deepEqual(store.getRun(receipt.runId), before);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM report_pilot_runs").get()!.n, 1);
  } finally { store.close(); }
});

test("a caught failure in an enclosing write cannot detach an activation from its event or a task from its receipt", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { activation, next, previous, events } = setup(store);
    store.db.exec(`CREATE TEMP TRIGGER fail_switch BEFORE INSERT ON events
      WHEN NEW.type='process.pack.activated' BEGIN SELECT RAISE(ABORT, 'no event'); END;`);
    assert.throws(() => store.atomic(() => {
      assert.throws(() => store.activateProcessPack(id, activation), /no event/);
    }), /no event/);
    assert.deepEqual(store.getProcessPackInstallation(id), previous);
    assert.deepEqual(events(), []);
    store.db.exec("DROP TRIGGER fail_switch");
    store.activateProcessPack(id, activation);
    store.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON report_pilot_runs
      BEGIN SELECT RAISE(ABORT, 'no receipt'); END;`);
    assert.throws(() => store.atomic(() => {
      assert.throws(() => startReportTask(store, next.processId, auth, { requestId: randomUUID(),
        input: release.sample.input, manifestSha256: release.manifestSha256, startMode: "queue" }, context), /no receipt/);
    }), /no receipt/);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM report_pilot_runs").get()!.n, 0);
  } finally { store.close(); }
});

test("a newly failed source cancels the entire switch including its event", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { activation, previous, events } = setup(store);
    store.db.exec(`CREATE TEMP TRIGGER fail_sources AFTER UPDATE ON process_pack_installations
      BEGIN UPDATE knowledge_documents SET status='failed'; END;`);
    assert.throws(() => store.activateProcessPack(id, activation), /индексац/i);
    assert.deepEqual(store.getProcessPackInstallation(id), previous);
    assert.deepEqual(events(), []);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_documents WHERE status='failed'").get()!.n, 0);
  } finally { store.close(); }
});

test("active revision rejects a delayed retry after switching back, even with an identical version and definition", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { previous, next, activation, options, events } = setup(store);
    const preview = () => store.preflightProcessPack(id, options);
    const expectedActiveRevision = preview().activeRevision!;
    assert.match(expectedActiveRevision, /^[0-9a-f]{64}$/);
    const command = { ...activation, expectedActiveRevision };
    assert.throws(() => store.activateProcessPack(id, { ...command, expectedActiveRevision: "" }), /manifest/);
    assert.throws(() => store.activateProcessPack(id, { ...command, expectedActiveRevision: ["0".repeat(64)] as unknown as string }), /manifest/);
    const active = store.activateProcessPack(id, command);
    assert.notEqual(active.activeRevision, expectedActiveRevision);
    assert.equal(store.activateProcessPack(id, command).activeRevision, active.activeRevision);
    assert.equal(events().length, 1);
    const restored = store.activateProcessPack(id, { version: 1, manifestSha256: previous.manifestSha256,
      expectedActiveManifestSha256: next.manifestSha256, expectedActiveRevision: active.activeRevision! });
    assert.notEqual(restored.activeRevision, expectedActiveRevision);
    assert.equal(preview().activeRevision, restored.activeRevision);
    assert.equal(preview().installedDefinition?.definitionSha256, activation.expectedDefinitionSha256);
    assert.throws(() => store.activateProcessPack(id, command), { code: "pack_changed", status: 409 });
    assert.deepEqual(store.getProcessPackInstallation(id), previous);
    assert.equal(events().length, 2);
    assert.deepEqual(store.activateProcessPack(id, { ...command, expectedActiveRevision: restored.activeRevision! }).activeInstallation, next);
  } finally { store.close(); }
});

test("a new installation and switches in another project do not invalidate this selection", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const { previous, options } = setup(store);
    const before = store.preflightProcessPack(id, options).activeRevision;
    const third = getInternalReportPack(3);
    store.installProcessPack(id, { ...options, version: 3, manifestSha256: third.manifestSha256 });
    const project = "independent";
    store.createProject({ id: project, name: project });
    const old = store.installProcessPack(id, { version: 1, manifestSha256: initial.manifestSha256, model: initial.defaults.model }, project);
    const target = store.installProcessPack(id, { ...options, knowledgeCollectionIds: old.installation!.knowledgeCollectionIds }, project);
    store.activateProcessPack(id, { version: 2, manifestSha256: target.manifest.manifestSha256,
      expectedActiveManifestSha256: previous.manifestSha256, expectedActiveRevision: target.activeRevision! }, project);
    assert.equal(store.preflightProcessPack(id, options).activeRevision, before);
  } finally { store.close(); }
});
