import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { verifyControlJoin } from "./control-join-fixture.js";
import { AgatStore } from "../src/database.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { enterLocalIdentity, withLocalIdentityScope } from "../src/local-identity-context.js";
import { readRunDeliverySource } from "../src/chat-run-events.js";
import type { ProcessGraph, ProcessGraphNode } from "../src/types.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "chat-events-"));
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: root });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const identities = new LocalIdentityProvider(store.db, "https://agat.example");
  const owner = identities.verify(identities.bootstrap("owner").token);
  const asOwner = <T>(work: () => T) => withLocalIdentityScope(() => { enterLocalIdentity(owner); return work(); });
  const agent = store.createAgent({ name: "Synthetic", role: "Analyst", model: "synthetic", systemPrompt: "Private instructions" });
  const worker = store.registerNode({ name: "fixture", enrollmentToken: "unused", platform: "test", models: ["synthetic"] });
  store.setRunIdentityGuard(identities);
  const read = (runId: string, cursor = 0, now = Date.now()) => store.atomic(() =>
    readRunDeliverySource(store.db, { project: "default", subject: owner.subject, runId }, cursor, now));
  const start = (approvalRequired = true) => asOwner(() => store.createRun({
    name: "Private name", input: "Private request", agentIds: [String(agent.id)], approvalRequired, resultDestination: "artifacts",
  })).id;
  return { store, db: store.db, owner, worker, asOwner, start, read };
}

test("a run produces only a live action or a terminal event with bounded result references", t => {
  const { db, store, worker, asOwner, start, read } = fixture(t);
  const runId = start();
  const first = read(runId)!.next!;
  assert.ok(first.cursor && first.notification.stageId);
  assert.deepEqual(first.notification, {
    type: "approval-requested", runId, stageId: first.notification.stageId, instanceId: null, artifactIds: [],
  });
  assert.equal(read(runId, first.cursor)?.next, null);
  const stage = first.notification.stageId;
  asOwner(() => store.decideApproval(stage, true));
  assert.equal(read(runId)?.next, null);
  const lease = store.leaseNext(worker.id);
  assert.ok(lease);
  assert.equal(read(runId)?.next, null);
  store.completeLease(worker.id, lease.leaseId, "Private output");
  const reference = db.prepare("SELECT id FROM artifacts WHERE run_id = ? AND kind = 'result'").get(runId)!.id;
  assert.ok(typeof reference === "string");
  assert.deepEqual(read(runId, first.cursor), { instanceId: null, next: { cursor: null, notification: {
    type: "completed", runId, stageId: null, instanceId: null, artifactIds: [reference],
  } } });
  const insert = db.prepare(`INSERT INTO artifacts(id, run_id, stage_id, name, kind, media_type, relative_path, size_bytes, sha256, created_at, project_id)
    VALUES (?, ?, ?, 'Private file', 'result', 'text/plain', ?, 3, 'private-digest', '2026-01-01', 'default')`);
  db.prepare("UPDATE artifacts SET storage_state = 'pending' WHERE id = ?").run(reference);
  assert.deepEqual(read(runId)?.next?.notification.artifactIds, []);
  db.prepare("UPDATE artifacts SET storage_state = 'ready', deleted_at = '2026-01-01' WHERE id = ?").run(reference);
  assert.deepEqual(read(runId)?.next?.notification.artifactIds, []);
  db.prepare("UPDATE artifacts SET deleted_at = NULL, project_id = 'another' WHERE id = ?").run(reference);
  assert.deepEqual(read(runId)?.next?.notification.artifactIds, []);
  db.prepare("UPDATE artifacts SET project_id = 'default', stage_id = NULL WHERE id = ?").run(reference);
  assert.deepEqual(read(runId)?.next?.notification.artifactIds, []);
  db.prepare("UPDATE artifacts SET stage_id = ? WHERE id = ?").run(stage, reference);
  const ids = [reference];
  for (let i = 0; i < 12; i++) {
    const id = randomUUID();
    ids.push(id);
    insert.run(id, runId, stage, "Private path " + i);
  }
  const complete = read(runId)!;
  assert.deepEqual(complete.next?.notification.artifactIds, ids.sort().slice(0, 8));
  assert.doesNotMatch(JSON.stringify(complete), /private|output|md|prompt|approvalForm|subject|credential|https:/i);
});

test("the notification source requires the initiating subject, project and an unprotected launch", t => {
  const { db, owner, start, read, store } = fixture(t);
  const runId = start(false);
  const who = { subject: owner.subject, project: "default", runId };
  assert.deepEqual(read(runId), { instanceId: null, next: null });
  for (const mismatch of [{ subject: "different" }, { project: "other" }, { runId: randomUUID() }]) {
    assert.equal(readRunDeliverySource(db, { ...who, ...mismatch }, 0, Date.now()), undefined);
  }
  store.cancelRun(runId);
  assert.equal(read(runId)?.next?.notification.type, "cancelled");
  db.prepare(`INSERT INTO request_data_runs(run_id, project_id, input_public, declared_json, target_json, created_at)
    VALUES (?, 'default', 0, '{}', '{}', ?)`).run(runId, new Date().toISOString());
  assert.equal(read(runId), undefined);
  db.prepare("DELETE FROM request_data_runs WHERE run_id = ?").run(runId);
  db.prepare("DELETE FROM local_run_identities WHERE run_id = ?").run(runId);
  assert.equal(read(runId), undefined);
});

const node = (id: string, type: ProcessGraphNode["type"], config: ProcessGraphNode["config"] = {}): ProcessGraphNode =>
  ({ id, type, name: id, position: { x: 0, y: 0 }, config });
const linear = (nodes: ProcessGraphNode[]): ProcessGraph => ({ nodes, edges: nodes.slice(1).map((next, index) =>
  ({ id: "edge-" + index, source: nodes[index]!.id, target: next.id, branch: "default" })) });

test("process approval, signal and terminal result use the same instance without exporting step inputs", t => {
  const { store, db, asOwner, read } = fixture(t);
  const process = store.createProcess({ name: "Private process", graph: linear([
    node("start", "start"), node("review", "approval", { approvalMessage: "Private instruction" }),
    node("resume", "signal", { signalName: "resume", signalCorrelationKey: "Private correlation", signalTimeoutSeconds: 300 }),
    node("end", "end"),
  ]) });
  const processId = String(process.id);
  store.publishProcess(processId);
  const run = asOwner(() => store.startProcess(processId, { input: "Private data" })!);
  const runId = String(run.runId);
  const instanceId = String(db.prepare("SELECT id FROM process_instances WHERE run_id = ?").get(runId)!.id);
  const first = read(runId)!.next!;
  assert.equal(first.notification.type, "approval-requested");
  assert.equal(first.notification.instanceId, instanceId);
  assert.ok(first.cursor && first.notification.stageId);
  asOwner(() => store.decideApproval(first.notification.stageId!, true));
  const second = read(runId, first.cursor)!.next!;
  assert.equal(second.notification.type, "signal-waiting");
  assert.equal(second.notification.instanceId, instanceId);
  assert.ok(second.cursor && second.cursor > first.cursor);
  assert.deepEqual(read(runId)?.next, second);
  assert.equal(read(runId, second.cursor)?.next, null);
  assert.equal(read(runId, 0, Date.now() + 600_000)?.next, null);
  assert.doesNotMatch(JSON.stringify([first, second]), /resume|private|correlation|\.example/i);
  db.prepare("UPDATE process_signal_waits SET expires_at = 'unknown' WHERE instance_id = ?").run(instanceId);
  assert.equal(read(runId)?.next, null);
  db.prepare("UPDATE process_signal_waits SET expires_at = NULL WHERE instance_id = ?").run(instanceId);
  assert.deepEqual(read(runId, 0, Date.now() + 600_000)?.next, second);
  db.prepare("UPDATE process_instances SET status = 'compensating' WHERE run_id = ?").run(runId);
  assert.equal(read(runId)?.next, null);
  db.prepare("UPDATE process_instances SET status = 'waiting_external' WHERE run_id = ?").run(runId);
  asOwner(() => store.deliverProcessSignal(processId, "resume", { instanceId, payload: "Private decision" }));
  const result = read(runId, second.cursor)!.next!;
  assert.equal(result.notification.type, "completed");
  assert.equal(result.notification.instanceId, instanceId);
  assert.equal(result.cursor, null);
  db.prepare("UPDATE process_instances SET status = 'running' WHERE run_id = ?").run(runId);
  assert.equal(read(runId), undefined);
});

test("the final failed event is held through worker retries and contains no error text", t => {
  const { store, worker, start, read } = fixture(t);
  const runId = start(false);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const lease = store.leaseNext(worker.id);
    assert.ok(lease);
    assert.equal(store.failLease(worker.id, lease.leaseId, "ModelError: private").retrying, attempt < 3);
    if (attempt < 3) assert.equal(read(runId)?.next, null);
  }
  assert.deepEqual(read(runId)?.next, { cursor: null, notification: {
    type: "failed", runId, stageId: null, instanceId: null, artifactIds: [],
  } });
});

test("a control-only process join has a run-level result with no stage", t => {
  const { store, db, asOwner, read } = fixture(t);
  asOwner(() => verifyControlJoin(store, store));
  const row = db.prepare(`SELECT id, run_id FROM artifacts WHERE kind = 'result' AND stage_id IS NULL LIMIT 1`).get()!;
  const runId = String(row.run_id);
  assert.deepEqual(read(runId)?.next?.notification.artifactIds, [row.id]);
  db.prepare("UPDATE process_instances SET sanitization_files_json = '{}' WHERE run_id = ?").run(runId);
  assert.equal(read(runId), undefined);
});

test("independent approvals are delivered in event order and obsolete duplicates are skipped", t => {
  const { store, db, asOwner, read } = fixture(t);
  const graph: ProcessGraph = {
    nodes: [node("start", "start"), node("fork", "parallel_fork"),
      node("left", "approval", { approvalMessage: "Left" }), node("right", "approval", { approvalMessage: "Right" }),
      node("join", "parallel_join", { forkId: "fork" }), node("end", "end")],
    edges: [["start", "fork"], ["fork", "left"], ["fork", "right"], ["left", "join"], ["right", "join"], ["join", "end"]]
      .map(([source, target]) => ({ source: source!, target: target!, id: source + "-" + target, branch: "default" })),
  };
  const processId = String(store.createProcess({ name: "Approvals", graph }).id);
  store.publishProcess(processId);
  const runId = String(asOwner(() => store.startProcess(processId, { input: "Private" })!).runId);
  const left = read(runId)!.next!;
  assert.ok(left.cursor && left.notification.stageId);
  const right = read(runId, left.cursor)!.next!;
  assert.ok(right.cursor && right.notification.stageId && right.cursor > left.cursor);
  assert.notEqual(left.notification.stageId, right.notification.stageId);
  assert.equal(read(runId, right.cursor)?.next, null);
  db.prepare(`INSERT INTO events(run_id, stage_id, level, type, message, project_id, created_at)
    SELECT run_id, stage_id, level, type, message, project_id, created_at FROM events WHERE id = ?`).run(left.cursor);
  assert.deepEqual(read(runId)?.next, right);
  const replacement = read(runId, right.cursor)!.next!;
  assert.deepEqual(replacement.notification, left.notification);
  assert.ok(replacement.cursor && replacement.cursor > right.cursor);
  asOwner(() => store.decideApproval(left.notification.stageId!, true));
  assert.equal(read(runId, right.cursor)?.next, null);
  assert.deepEqual(read(runId)?.next, right);
});
