import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AgatStore } from "../src/database.js";
import { intentCommand, type IntentCommand } from "../src/process-intent.js";
import { IntentJournalConflict, ProcessIntentJournal } from "../src/process-intent-journal.js";
import { approvalGraph } from "./helpers/programmatic-access.js";

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-journal-"));
  const key = randomUUID(), file = path.join(dir, "state.sqlite");
  const open = () => new AgatStore(file, {seedDemo: false, artifactsDir: dir, credentialsKey: key});
  let store = open();
  t.after(() => {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const processId = String(store.createProcess({name: "test", graph: approvalGraph}).id);
  store.publishProcess(processId);
  const fixture = () => {
    const instance = store.startProcess(processId, {input: "fixture"})!;
    const runId = String(instance.runId);
    const stageId = String(store.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(runId)!.id);
    return {scope: {projectId: "default", instanceId: String(instance.id), runId}, stageId};
  };
  const {scope, stageId} = fixture();
  const journal = () => new ProcessIntentJournal(store.db, key);
  const command = (kind: IntentCommand["kind"], expectedRevision: number, extra = {}) =>
    intentCommand({version: 1, commandId: randomUUID(), stageId, kind, expectedRevision, ...extra});
  function transaction<T>(action: () => T) {
    store.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      store.db.exec("COMMIT");
      return result;
    } catch (err) {
      store.db.exec("ROLLBACK");
      throw err;
    }
  }
  const inspect = () => ({stageId, checkpointRevision: 4, sealed: false});
  const record = (cmd: IntentCommand, now = 1_000, actor = "user") =>
    transaction(() => journal().record(scope, actor, cmd, inspect, () => now));
  return {scope, stageId, fixture, command, inspect, journal, transaction, record,
    db: () => store.db, restart: () => { store.close(); store = open(); }};
}

test("exact command replay returns the original receipt after restart and skips repeated actions", t => {
  const f = setup(t);
  const cmd = f.command("steer", 0, {goal: "private-user-instruction"});
  const first = f.record(cmd);
  assert.equal(first.receipt.status, "applied");
  assert.equal(first.receipt.checkpointRevision, 4);
  assert.equal(first.duplicate, false);
  assert.ok(!JSON.stringify(first).includes("private-user-instruction"));
  assert.ok(!JSON.stringify(f.db().prepare("SELECT * FROM process_intent_commands").all()).includes("private-user-instruction"));
  f.restart();
  const {journal, scope} = f;
  assert.equal(journal().current(scope)?.state.guidance.goal, "private-user-instruction");
  const replay = f.transaction(() => journal().record(scope, "user", cmd, () => assert.fail("replayed action")));
  assert.deepEqual(replay, {...first, duplicate: true});
  assert.throws(() => f.record(cmd, 1000, "other"), IntentJournalConflict);
  assert.throws(() => f.record({...cmd, kind: "steer", goal: "modified"}), IntentJournalConflict);
  assert.deepEqual(f.journal().find(scope, cmd.commandId), first.receipt);
  const stale = f.command("pause", 0);
  const refused = f.record(stale);
  assert.equal(refused.receipt.status, "stale");
  assert.equal(refused.receipt.revision, null);
  assert.equal(f.record(f.command("pause", 1)).receipt.revision, 2);
  assert.deepEqual(f.record(stale), {...refused, duplicate: true});
  assert.deepEqual(f.record(cmd), replay);
});

test("a pending resume only applies at the matching lease and survives a transaction rollback", t => {
  const {command, record, journal, transaction, scope, stageId, restart} = setup(t);
  const resume = command("resume", 1);
  record(command("pause", 0));
  assert.equal(record(resume).receipt.status, "accepted");
  restart();
  const deliver = (id: string, rev: number) => transaction(() => journal().deliver(scope, id, rev, 2000));
  assert.throws(() => deliver("other", 2), IntentJournalConflict);
  assert.throws(() => deliver(stageId, 1), IntentJournalConflict);
  assert.throws(() => transaction(() => {
    journal().deliver(scope, stageId, 2);
    throw new Error("claim rolled back");
  }), /claim rolled back/);
  assert.equal(record(resume).receipt.status, "accepted");
  const applied = deliver(stageId, 2);
  assert.equal(applied.status, "applied");
  assert.equal(applied.decidedAt, new Date(2000).toISOString());
  assert.deepEqual(record(resume), {duplicate: true, receipt: applied});
  assert.throws(() => deliver(stageId, 2), IntentJournalConflict);
});

test("superseding a pending resume and saving a replacement must commit together", t => {
  const f = setup(t);
  const {record, command, scope, journal} = f;
  const resume = command("resume", 1);
  record(command("pause", 0));
  record(resume);
  assert.equal(record(command("steer", 2, {goal: "next"})).receipt.reason, "resume_pending");
  const pause = command("pause", 2);
  assert.throws(() => f.transaction(() => {
    journal().record(scope, "user", pause, f.inspect);
    throw new Error("event failed");
  }), /event failed/);
  assert.equal(journal().find(scope, pause.commandId), null);
  assert.equal(journal().current(scope)?.receipt.status, "accepted");
  assert.equal(record(pause).receipt.revision, 3);
  f.restart();
  assert.equal(journal().current(scope)?.state.mode, "paused");
  const superseded = record(resume);
  assert.equal(superseded.receipt.status, "rejected");
  assert.equal(superseded.receipt.reason, "superseded");
  assert.equal(superseded.receipt.revision, 2);
  assert.throws(() => journal().deliver(scope, f.stageId, 2), IntentJournalConflict);
});

test("a question expires across restart and a late answer cannot change the accepted intent", t => {
  const f = setup(t);
  const ask = f.command("ask", 0, {question: "period?", reason: "missing date", ttlSeconds: 60});
  f.record(ask);
  f.restart();
  const answer = f.command("answer", 1, {questionId: ask.commandId, answer: "May"});
  assert.equal(f.record(answer, 61_000).receipt.reason, "question_expired");
  assert.equal(f.journal().current(f.scope)?.state.question?.id, ask.commandId);
  assert.equal(f.record(f.command("pause", 1), 61_001).receipt.revision, 2);
  assert.equal(f.record(answer, 61_002).receipt.reason, "question_expired");
  assert.equal(f.journal().current(f.scope)?.state.question, undefined);
});

test("scope, ciphertext, key and latest revision are checked before using saved guidance", t => {
  const f = setup(t);
  const {stageId, scope, transaction, journal, inspect} = f;
  const other = f.fixture();
  const cmd = f.command("steer", 0, {goal: "first"});
  f.record(cmd);
  const foreign = {...scope, projectId: "other"};
  assert.equal(journal().current(foreign), null);
  assert.equal(journal().find(foreign, cmd.commandId), null);
  assert.throws(() => transaction(() => journal().record(foreign, "user", cmd, inspect)), IntentJournalConflict);
  assert.throws(() => transaction(() => journal().record(other.scope, "user", cmd, inspect)), IntentJournalConflict);
  assert.throws(() => transaction(() => journal().record({...scope, instanceId: other.scope.instanceId}, "user", cmd,
    inspect)), IntentJournalConflict);
  assert.throws(() => new ProcessIntentJournal(f.db(), randomUUID()).current(scope), IntentJournalConflict);
  f.record(f.command("pause", 1));
  for (const sql of [
    "UPDATE process_intent_commands SET head = NULL WHERE revision = 2",
    "UPDATE process_intent_commands SET actor_subject = 'forged' WHERE revision = 2",
    "UPDATE process_intent_commands SET state_json = (SELECT state_json FROM process_intent_commands WHERE revision = 1) WHERE revision = 2",
    "UPDATE process_intent_commands SET checkpoint_revision = 5 WHERE revision = 2",
  ]) {
    assert.throws(() => transaction(() => {
      f.db().exec(sql);
      journal().current(scope);
    }), IntentJournalConflict);
  }
  assert.equal(journal().current(scope)?.state.stageId, stageId);
});

test("stale commands never associate another stage's checkpoint with their own stage", t => {
  const {command, record, journal, transaction, scope, stageId} = setup(t);
  record(command("pause", 0));
  for (const revision of [1, 0]) {
    const old = command("pause", revision);
    const result = transaction(() => journal().record(scope, "user", old,
      () => ({stageId: "next", checkpointRevision: 99, sealed: false})));
    assert.equal(result.receipt.status, "stale");
    assert.equal(result.receipt.reason, revision === 1 ? "stage_changed" : "revision_changed");
    assert.equal(result.receipt.stageId, stageId);
    assert.equal(result.receipt.checkpointRevision, null);
    assert.deepEqual(record(old), {...result, duplicate: true});
    assert.deepEqual(journal().find(scope, old.commandId), result.receipt);
  }
});

test("a damaged refusal cannot masquerade as a replay of another command", t => {
  const f = setup(t);
  const cmd = f.command("pause", 3);
  const result = f.record(cmd);
  assert.equal(result.receipt.status, "stale");
  for (const change of ["kind = 'resume'", "expected_revision = 4", "reason = 'state'", "decided_at = 'other'"]) {
    assert.throws(() => f.transaction(() => {
      f.db().exec("UPDATE process_intent_commands SET " + change);
      f.journal().record(f.scope, "user", cmd, f.inspect);
    }), IntentJournalConflict);
  }
  assert.deepEqual(f.journal().find(f.scope, cmd.commandId), result.receipt);
});
