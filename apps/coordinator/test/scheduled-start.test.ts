import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgatStore, POSTGRES_SCHEMA_VERSION, ScheduledStartConflictError } from "../src/database.js";
import { randomUUID } from "node:crypto";
import { scheduleDelivery, scheduleEvidence, type ScenarioPreflightContext } from "../src/scenario-preflight.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { createDatabaseProcessRuntime, ScheduleUpdateConflictError } from "../src/process-runtime.js";
import type { ProcessGraph } from "../src/types.js";

const key = (value: string) => `agat-scheduled-v1:${value.repeat(64)}`;
const graph: ProcessGraph = {
  nodes: [
    { id: "start", type: "start", name: "Start", position: { x: 0, y: 0 }, config: {} },
    { id: "end", type: "end", name: "End", position: { x: 200, y: 0 }, config: {} },
  ], edges: [{ id: "e", source: "start", target: "end", branch: "default" }],
};

test("scheduled-start receipt survives restart, publication, capacity changes and run retention", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-scheduled-start-"));
  const database = path.join(directory, "state.sqlite");
  const options = { seedDemo: false, temporalProcesses: true, artifactsDir: path.join(directory, "artifacts") };
  let store = new AgatStore(database, options);
  try {
    store.close();
    const legacy = new DatabaseSync(database);
    legacy.exec("DROP TABLE process_scheduled_start_receipts; ALTER TABLE process_instances DROP COLUMN workflow_start_owner; PRAGMA user_version = 27"); legacy.close();
    store = new AgatStore(database, options);
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version, POSTGRES_SCHEMA_VERSION);
    const processId = String(store.createProcess({ name: "Scheduled", graph }).id);
    store.publishProcess(processId);
    const input = { input: "Synthetic input", priority: 50, knowledgeCollectionIds: [] };
    const first = store.startScheduledProcess(processId, input, "default", key("a"))!;
    const runId = String(store.getProcessInstance(first.instanceId)!.runId);
    const before = store.listEvents(0, 100).length;
    store.close(); store = new AgatStore(database, options);
    assert.deepEqual(store.startScheduledProcess(processId, { knowledgeCollectionIds: [], priority: 50, input: "Synthetic input" }, "default", key("a")), first);
    assert.equal(store.listEvents(0, 100).length, before, "A receipt replay must not repeat events or create stages");
    store.updateProcess(processId, { name: "Scheduled v2", graph }); store.publishProcess(processId);
    assert.deepEqual(store.startScheduledProcess(processId, input, "default", key("a")), first);
    assert.equal(store.getProcessInstance(first.instanceId)!.processVersion, 1);
    const second = store.startScheduledProcess(processId, input, "default", key("b"))!;
    assert.notEqual(second.instanceId, first.instanceId);
    assert.equal(store.getProcessInstance(second.instanceId)!.processVersion, 2);
    for (const changed of [{ ...input, input: "Changed" }, { ...input, priority: 90 }, { ...input, knowledgeCollectionIds: ["other"] }]) {
      assert.throws(() => store.startScheduledProcess(processId, changed, "default", key("a")), ScheduledStartConflictError);
    }
    assert.throws(() => store.startScheduledProcess("other-process", input, "default", key("a")), ScheduledStartConflictError);
    const db = new DatabaseSync(database);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      db.prepare("DELETE FROM runs WHERE id = ?").run(runId);
      db.exec("UPDATE projects SET max_queued_tasks = 0 WHERE id = 'default'");
      assert.deepEqual(store.startScheduledProcess(processId, input, "default", key("a")), first);
      assert.equal(store.getProcessInstance(first.instanceId), null);
      assert.equal(store.listProcessInstances().length, 1, "Retention must not allow a retry to recreate its deleted run");
    } finally { db.close(); }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("scheduled-start rolls back all process writes if receipt persistence fails and leaves rejected starts retryable", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-scheduled-rollback-"));
  const database = path.join(directory, "state.sqlite");
  const store = new AgatStore(database, { seedDemo: false, temporalProcesses: true, artifactsDir: path.join(directory, "artifacts") });
  const db = new DatabaseSync(database);
  try {
    const processId = String(store.createProcess({ name: "Atomic scheduled", graph }).id);
    assert.throws(() => store.startScheduledProcess(processId, { input: "Synthetic" }, "default", key("a")));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM process_scheduled_start_receipts").get()!.n, 0);
    store.publishProcess(processId);
    const before = store.listEvents(0, 100).length;
    db.exec(`CREATE TRIGGER fail_scheduled_receipt BEFORE INSERT ON process_scheduled_start_receipts
      BEGIN SELECT RAISE(ABORT, 'fixture receipt write failure'); END`);
    assert.throws(() => store.startScheduledProcess(processId, { input: "Synthetic" }, "default", key("a")), /fixture receipt write failure/);
    assert.equal(store.listProcessInstances().length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 0);
    assert.equal(store.listEvents(0, 100).length, before);
    db.exec("DROP TRIGGER fail_scheduled_receipt");
    assert.ok(store.startScheduledProcess(processId, { input: "Synthetic" }, "default", key("a")));
    assert.equal(store.listProcessInstances().length, 1);
  } finally { db.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("schema 28 receipts restore scheduled ownership without taking over manual or foreign-project instances", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-scheduled-owner-upgrade-"));
  const database = path.join(directory, "state.sqlite");
  const options = { seedDemo: false, temporalProcesses: true, artifactsDir: path.join(directory, "artifacts") };
  let store = new AgatStore(database, options);
  const activeGraph: ProcessGraph = { nodes: [graph.nodes[0]!,
    { id: "wait", type: "signal", name: "Hold", position: { x: 100, y: 0 }, config: { signalName: "resume", signalTimeoutSeconds: 3600 } }, graph.nodes[1]!],
    edges: [{ id: "a", source: "start", target: "wait", branch: "default" }, { id: "b", source: "wait", target: "end", branch: "default" }] };
  try {
    const processId = String(store.createProcess({ name: "Ownership", graph: activeGraph }).id); store.publishProcess(processId);
    const scheduled = store.startScheduledProcess(processId, { input: "Synthetic" }, "default", key("a"))!;
    const manual = store.startProcess(processId, { input: "Manual" })!;
    store.createProject({ id: "foreign", name: "Foreign" });
    const foreignProcess = String(store.createProcess({ name: "Foreign ownership", graph: activeGraph }, "foreign").id); store.publishProcess(foreignProcess, "foreign");
    const foreign = store.startProcess(foreignProcess, { input: "Foreign manual" }, "foreign")!;
    assert.deepEqual(store.listActiveDurableProcesses().map(row => row.instanceId).sort(), [String(manual.id), String(foreign.id)].sort());
    // A receipt naming an ID from another project must never cross that boundary
    // when the migration role backfills ownership with system privileges.
    store.db.prepare(`INSERT INTO process_scheduled_start_receipts(project_id, idempotency_key, request_sha256, response_json, created_at)
      VALUES ('default', ?, ?, ?, ?)`).run(key("c"), "a".repeat(64), JSON.stringify({ instanceId: foreign.id, processId: foreignProcess, projectId: "default" }), new Date().toISOString());
    store.close();
    const legacy = new DatabaseSync(database);
    legacy.exec("ALTER TABLE process_instances DROP COLUMN workflow_start_owner; PRAGMA user_version = 28"); legacy.close();
    store = new AgatStore(database, options);
    const owner = (id: string) => store.db.prepare("SELECT workflow_start_owner FROM process_instances WHERE id = ?").get(id)!.workflow_start_owner;
    assert.equal(owner(scheduled.instanceId), "temporal_parent");
    assert.equal(owner(String(manual.id)), "coordinator"); assert.equal(owner(String(foreign.id)), "coordinator");
    assert.deepEqual(store.listActiveDurableProcesses().map(row => row.instanceId).sort(), [String(manual.id), String(foreign.id)].sort());
    assert.deepEqual(store.startScheduledProcess(processId, { input: "Synthetic" }, "default", key("a")), scheduled);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("scheduled-start HTTP requires a bounded key and internal auth, rejects mismatches and isolates projects", async () => {
  const store = new AgatStore(":memory:", { seedDemo: false, temporalProcesses: true });
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false,
    temporalEnabled: true, temporalInternalToken: "scheduled-test-only" }, store);
  try {
    store.createProject({ id: "isolated", name: "Isolated" });
    const processId = String(store.createProcess({ name: "HTTP scheduled", graph }).id); store.publishProcess(processId);
    const otherId = String(store.createProcess({ name: "Other scheduled", graph }, "isolated").id); store.publishProcess(otherId, "isolated");
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    const send = async (id: string, projectId: string, idempotencyKey: string | undefined, input = "Synthetic", token = "scheduled-test-only") => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/internal/processes/${id}/scheduled-start`, {
        method: "POST", headers: { "content-type": "application/json", "x-agat-temporal-token": token,
          ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }) },
        body: JSON.stringify({ projectId, input }),
      });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await send(processId, "default", key("a"), "Synthetic", "wrong")).status, 401);
    for (const invalid of [undefined, "", "a".repeat(512), "agat-scheduled-v1:bad"]) {
      assert.equal((await send(processId, "default", invalid)).status, 400);
    }
    assert.equal(store.listProcessInstances().length, 0);
    assert.equal((await send(processId, "isolated", key("a"))).status, 404);
    const first = await send(processId, "default", key("a")); assert.equal(first.status, 201);
    assert.deepEqual(await send(processId, "default", key("a")), first);
    const conflict = await send(processId, "default", key("a"), "Changed");
    assert.equal(conflict.status, 409);
    assert.equal((conflict.body as { code: string }).code, "SCHEDULED_START_IDEMPOTENCY_CONFLICT");
    const other = await send(otherId, "isolated", key("a")); assert.equal(other.status, 201);
    assert.notDeepEqual(other.body, first.body);
    assert.equal(store.listProcessInstances().length, 1); assert.equal(store.listProcessInstances(100, "isolated").length, 1);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close();
  }
});

test("schedule evidence needs both the saved revision and one observed parent Run", () => {
  const store = new AgatStore(":memory:", { seedDemo: false, temporalProcesses: true });
  try {
    const id = String(store.createProcess({ name: "Scheduled receipt", graph }).id);
    store.publishProcess(id);
    const revision = randomUUID(), runId = randomUUID(), other = randomUUID();
    const context: ScenarioPreflightContext = {runtime: {mode: "temporal", connected: true}, mcpEnabled: true};
    const read = (rev: string, recentRunIds: string[]) => store.preflightProcess(id, {
      version: 1, trigger: { kind: "schedule" },
    }, "default", {
      ...context, schedule: {paused: false, nextActionTimes: ["2030-01-01"], [scheduleEvidence]: {revision: rev, recentRunIds}},
    })!;
    for (const invalid of [undefined, [runId], revision, revision + ":" + runId + " ", revision + ":invalid"]) {
      assert.equal(scheduleDelivery(invalid), undefined);
    }
    const delivery = scheduleDelivery(revision + ":" + runId);
    assert.deepEqual(delivery, {revision, runId});
    const input = {input: "Scheduled"};
    const first = store.startScheduledProcess(id, input, "default", key("a"), {...context, delivery})!;
    assert.equal(read(revision, [runId]).scenarioVerified, false);
    assert.equal(store.temporalProcessTick(first.instanceId, "default")!.status, "completed");
    const proof = read(revision, [other, runId]);
    assert.equal(proof.verification?.instanceId, first.instanceId);
    assert.equal(read(revision, [other]).fingerprint, proof.fingerprint);
    assert.equal(read(revision, [other]).scenarioVerified, false);
    assert.equal(read(other, [runId]).scenarioVerified, false);
    assert.equal(read(revision, []).scenarioVerified, false);
    assert.equal(JSON.stringify(proof).includes(runId), false);
    assert.equal(JSON.stringify(proof).includes(revision), false);
    // An old worker can still return a receipt, even across a rolling update.
    const old = store.startScheduledProcess(id, input, "default", key("b"), context)!;
    store.temporalProcessTick(old.instanceId, "default");
    assert.deepEqual(store.startScheduledProcess(id, input, "default", key("b"),
      {...context, delivery: {revision, runId: other}}), old);
    assert.equal(read(revision, [other]).scenarioVerified, false, "a retry cannot rewrite provenance");
    assert.equal(read(revision, [other, runId]).verification?.instanceId, first.instanceId);
  } finally { store.close(); }
});

test("schedule guards expire stale writers and keep transport or audit failures distinct from conflicts", async t => {
  const store = new AgatStore(":memory:", {seedDemo: false, temporalProcesses: true});
  const runtime = createDatabaseProcessRuntime();
  const snapshot = runtime.snapshot();
  runtime.snapshot = () => ({...snapshot, mode: "temporal", target: "local", namespace: "test", taskQueue: "test"});
  const config = {...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "schedule-test",
    oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false,
    temporalEnabled: true, temporalInternalToken: "schedule-internal"};
  const server = createCoordinatorServer(config, store, undefined, runtime);
  const claim = store.claimScheduleWrite.bind(store);
  const failure = () => { throw new Error("PRIVATE transport detail"); };
  try {
    const id = String(store.createProcess({name: "Write test", graph}).id);
    store.publishProcess(id);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address(); assert.ok(addr && typeof addr === "object");
    const endpoint = "http://127.0.0.1:" + addr.port + "/api/v1/processes/" + id + "/schedule";
    const remove = async (status: number) => {
      const response = await fetch(endpoint, {method: "DELETE", headers: {"x-agat-admin-token": config.adminToken}});
      const text = await response.text();
      assert.equal(response.status, status, text);
      assert.doesNotMatch(text, /PRIVATE/);
    };
    let attempts = 0;
    const complete = async (_id: string, _project: string, check?: () => number) => {
      const deadline = check!();
      assert.ok(deadline > Date.now() && deadline <= Date.now() + 20_000);
      attempts++;
      return true;
    };
    runtime.deleteProcessSchedule = complete;
    const delayed = t.mock.method(store, "claimScheduleWrite", (processId: string) => {
      const lock = claim(processId)!;
      return {...lock, current: () => {
        const result = lock.current();
        const now = performance.now();
        t.mock.method(performance, "now", () => now + 25_000, {times: 1});
        return result;
      }};
    });
    await remove(409);
    assert.equal(attempts, 0);
    delayed.mock.restore();
    const audit = t.mock.method(store, "recordProcessScheduleEvent", failure);
    await remove(503);
    audit.mock.restore();
    const releaseFailure = t.mock.method(store, "claimScheduleWrite", (processId: string) => {
      const lock = claim(processId)!;
      return {...lock, release: () => { lock.release(); failure(); }};
    });
    await remove(503);
    runtime.deleteProcessSchedule = async () => { throw new ScheduleUpdateConflictError(); };
    await remove(409);
    releaseFailure.mock.restore();
    runtime.deleteProcessSchedule = async (...args) => { await complete(...args); return failure(); };
    await remove(503);
    assert.equal(claim(id), null, "an uncertain mutation must keep the claim until expiry");
    await remove(409);
    assert.equal(attempts, 3);
    store.db.prepare("UPDATE settings SET updated_at = ? WHERE key LIKE 'schedule_write:%'").run("2000-01-01 00:00:00");
    runtime.deleteProcessSchedule = async (...args) => {
      await complete(...args);
      throw new ScheduleUpdateConflictError(true);
    };
    await remove(409);
    assert.equal(claim(id), null, "a changed reread after a timeout is not definitive rejection");
    store.db.prepare("UPDATE settings SET updated_at = ? WHERE key LIKE 'schedule_write:%'").run("2000-01-01 00:00:00");
    runtime.deleteProcessSchedule = complete;
    await remove(204);
    assert.equal(attempts, 5);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close();
  }
});
