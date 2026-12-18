import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { IntentJournalConflict } from "../src/process-intent-journal.js";
import type { IntentCommand } from "../src/process-intent.js";
import { localIntent, recovery } from "./helpers/intent.js";

const interactive = {...recovery, processIntent: 1} as const;

function controls(t: TestContext, profile: "plain" | "tools" | "team" = "tools") {
  const f = localIntent(t, profile);
  const {store, instanceId, claim} = f;
  const lease = claim();
  const stageId = lease.stage.id;
  const command = (kind: IntentCommand["kind"], expectedRevision: number, extra = {}) =>
    ({version: 1, commandId: randomUUID(), stageId, expectedRevision, kind, ...extra});
  const send = (cmd: unknown, user = "operator") => store.commandProcessIntent(instanceId, user, cmd)!;
  const issue = (kind: IntentCommand["kind"], revision: number, extra = {}) => send(command(kind, revision, extra)).receipt;
  const receipt = (id: string) => store.getProcessIntentReceipt(instanceId, id);
  const claimAgain = () => claim(interactive);
  return {...f, lease, stageId, command, send, issue, receipt, claimAgain};
}

test("pause closes the lease, keeps confirmed reads, and resumes only with the advertised protocol", t => {
  const {store, lease, node, view, save, claim, claimAgain, issue, receipt, send, command, call} = controls(t);
  const read = call(lease, "read")!.call;
  store.completeMcpToolCall(read.callId, {text: "ok"});
  save(lease, {kind: "read", callId: read.callId});
  const pause = command("pause", 0);
  const first = send(pause);
  assert.equal(first.receipt.status, "applied");
  assert.equal(first.receipt.checkpointRevision, 1);
  assert.deepEqual(send(pause), {...first, duplicate: true});
  assert.throws(() => send(pause, "another-user"), IntentJournalConflict);
  assert.equal(store.renewLease(node.id, lease.leaseId), false);
  assert.throws(() => store.completeLease(node.id, lease.leaseId, "old"));
  assert.throws(() => store.failLease(node.id, lease.leaseId, "late failure"));
  assert.throws(() => save(lease, {kind: "finish", output: "old"}, 2));
  assert.equal(call(lease, "send"), null);
  assert.equal(view().mode, "paused");
  assert.equal(view().obstacle, undefined);
  assert.equal(claimAgain(), null);
  assert.equal(issue("steer", 1, {goal: "private-goal"}).status, "applied");
  const resume = command("resume", 2);
  assert.equal(send(resume).receipt.status, "accepted");
  assert.equal(view().resuming, true);
  assert.equal(view().appliedRevision, 2);
  assert.equal(claim(), null);
  assert.equal(claim({...recovery, processIntent: 2 as 1}), null);
  assert.equal(receipt(resume.commandId)?.status, "accepted");
  const next = claimAgain();
  assert.equal(next.checkpoint?.revision, 1);
  assert.equal(next.checkpoint?.operations[0]?.kind, "read");
  assert.deepEqual(next.intent, {version: 1, revision: 3, guidance: {goal: "private-goal"}});
  assert.equal(send(resume).receipt.status, "applied");
  assert.equal(receipt(resume.commandId)?.status, "applied");
  assert.equal(view().appliedRevision, 3);
  assert.equal(view().resuming, false);
  const events = store.db.prepare("SELECT type, data_json FROM events WHERE type LIKE 'process.intent.%' OR type = 'stage.intent'").all();
  assert.equal(events.length, 5);
  assert.ok(!JSON.stringify(events).includes("private-goal"));
  save(next, {kind: "finish", output: "done"});
  store.completeLease(node.id, next.leaseId, "done");
  assert.equal(view().obstacle, "terminal");
  assert.equal(issue("pause", 3).reason, "terminal");
});

test("questions stop dispatch, matching answers stay paused, and a newer command supersedes pending delivery", t => {
  const {store, view, issue, claimAgain, receipt} = controls(t, "plain");
  const ask = issue("ask", 0, {question: "period?", reason: "missing date", ttlSeconds: 60});
  assert.equal(view().mode, "waiting");
  assert.equal(view().question?.reason, "missing date");
  assert.equal(issue("resume", 1).status, "rejected");
  assert.equal(claimAgain(), null);
  assert.equal(issue("answer", 1, {questionId: "other", answer: "never"}).status, "stale");
  assert.equal(issue("answer", 1, {questionId: ask.commandId, answer: "May"}).status, "applied");
  assert.equal(claimAgain(), null);
  const pending = issue("resume", 2);
  assert.equal(issue("pause", 3).status, "applied");
  assert.equal(receipt(pending.commandId)?.reason, "superseded");
  const outcomes = store.db.prepare("SELECT data_json FROM events WHERE type = 'process.intent.rejected'").all();
  assert.ok(outcomes.some(row => {
    const event = JSON.parse(String(row.data_json));
    return event.commandId === pending.commandId && event.reason === "superseded";
  }));
  assert.equal(claimAgain(), null);
  assert.equal(issue("resume", 4).status, "accepted");
  assert.deepEqual(claimAgain().intent?.guidance.clarifications, [{question: "period?", answer: "May"}]);
});

test("an audit write failure restores both the old lease and the journal", t => {
  const {store, lease, node, view, issue, claimAgain, receipt} = controls(t);
  store.db.exec(`CREATE TRIGGER fail_intent BEFORE INSERT ON events WHEN NEW.type = 'process.intent.applied'
    BEGIN SELECT RAISE(ABORT, 'audit failure'); END;`);
  assert.throws(() => issue("pause", 0), /audit failure/);
  assert.equal(view().revision, 0);
  assert.equal(store.renewLease(node.id, lease.leaseId), true);
  store.db.exec("DROP TRIGGER fail_intent");
  issue("pause", 0);
  const pending = issue("resume", 1);
  store.db.exec(`CREATE TRIGGER fail_delivery BEFORE INSERT ON events WHEN NEW.type = 'stage.intent'
    BEGIN SELECT RAISE(ABORT, 'claim failure'); END;`);
  assert.throws(claimAgain, /claim failure/);
  assert.equal(receipt(pending.commandId)?.status, "accepted");
  assert.equal(view().attempt, 1);
  store.db.exec("DROP TRIGGER fail_delivery");
  assert.equal(claimAgain().intent?.revision, 2);
});

test("command cancellation, regular cancellation and policy failure resolve a pending resume", t => {
  for (const path of ["command", "legacy", "policy"]) {
    const {store, instanceId, serverId, issue, receipt, view, claimAgain} = controls(t);
    assert.equal(issue("pause", 0).status, "applied");
    const pending = issue("resume", 1);
    if (path === "command") assert.equal(issue("cancel", 2).status, "applied");
    if (path === "legacy") assert.equal(store.cancelProcessInstance(instanceId), true);
    if (path === "policy") store.setMcpToolPolicy(serverId, "read", "deny");
    assert.equal(claimAgain(), null);
    assert.equal(view().obstacle, "terminal");
    assert.equal(view().resuming, false);
    assert.equal(receipt(pending.commandId)?.status, "rejected");
    assert.equal(receipt(pending.commandId)?.reason, path === "command" ? "superseded" : "process_ended");
  }
});

test("a running steer revokes the old lease, preserves the original input and requires approval before writing", t => {
  const {store, instanceId, serverId, call, claim, view, node} = localIntent(t, "tools");
  store.setMcpToolPolicy(serverId, "send", "allow");
  const candidate = {
    ...store.getMcpPolicySnapshot("default").document, name: "test-policy",
    rules: [{id: "allow_send", description: "fixture",
      match: {serverNamespaces: ["crm"], toolPatterns: ["send"], risks: ["unknown", "write"]},
      decision: {tier: "elevated", effect: "allow", approvals: 0}}],
  };
  const preview = store.previewMcpPolicy(candidate, "default");
  store.activateMcpPolicy(candidate, preview.baseSha256, "default", {subject: "designer", display: "Designer"});
  const lease = claim();
  assert.equal(lease.mcpTools.find(tool => tool.publicName === "crm__send")?.policy, "allow");
  const command = {version: 1, kind: "steer", commandId: "new", stageId: lease.stage.id, expectedRevision: 0, goal: "new task"};
  const send = (extra = {}) => store.commandProcessIntent(instanceId, "user", {...command, ...extra})!;
  assert.equal(send().receipt.status, "applied");
  assert.equal(store.renewLease(node.id, lease.leaseId), false);
  assert.equal(call(lease, "send"), null);
  const next = claim(interactive);
  assert.equal(next.intent?.guidance.goal, "new task");
  assert.equal(next.checkpoint?.binding, lease.checkpoint?.binding);
  assert.equal(next.mcpTools.find(tool => tool.publicName === "crm__send")?.policy, "approval");
  const write = call(next, "send")!;
  assert.equal(write.execution, null);
  assert.equal(write.call.status, "waiting_approval");
  assert.equal(send({commandId: "wait", expectedRevision: 1, goal: "another"}).receipt.reason, "effect_pending");
  assert.ok(store.approveMcpToolCall(write.call.callId, "default", "author", 90)?.execution);
  assert.equal(send({commandId: "during", expectedRevision: 1, goal: "different"}).receipt.reason, "effect_pending");
  store.completeMcpToolCall(write.call.callId, {ok: true});
  assert.equal(send({commandId: "after", expectedRevision: 1, goal: "modified"}).receipt.reason, "effect_committed");
  assert.equal(view().revision, 1);
});

test("a sealed answer can be held for delivery but a steer cannot replace it", t => {
  const {store, lease, node, save, issue, claimAgain} = controls(t, "plain");
  save(lease, {kind: "finish", output: "existing answer"});
  assert.equal(issue("steer", 0, {goal: "rewrite"}).reason, "sealed");
  assert.equal(issue("pause", 0).status, "applied");
  assert.equal(issue("resume", 1).status, "accepted");
  const next = claimAgain();
  assert.deepEqual(next.checkpoint?.operations, [{kind: "finish", output: "existing answer"}]);
  store.completeLease(node.id, next.leaseId, "existing answer");
});

test("a full candidate page of held stages does not starve a different process", t => {
  const {store, processId, node, claim} = localIntent(t);
  for (let i = 0; i < 101; ++i) {
    const lease = claim();
    assert.ok(lease?.checkpoint);
    const instance = store.db.prepare("SELECT id FROM process_instances WHERE run_id = ?").get(lease.run.id)!;
    const pause = store.commandProcessIntent(String(instance.id), "operator", {
      version: 1, commandId: "pause", kind: "pause", expectedRevision: 0, stageId: lease.stage.id,
    });
    assert.equal(pause?.receipt.status, "applied");
    store.startProcess(processId, {input: "next"});
  }
  const fresh = store.leaseNext(node.id, "interactive", true, undefined, interactive)!;
  assert.equal(fresh.checkpoint?.revision, 0);
  assert.equal(fresh.intent, undefined);
});

test("a corrupted pending resume cannot start, block cancellation or starve other jobs", t => {
  for (const cancel of [false, true]) {
    const {store, instanceId, runId, issue, processId, claimAgain} = controls(t, "plain");
    issue("pause", 0);
    issue("resume", 1);
    store.db.exec("UPDATE process_intent_commands SET state_json = 'corrupt' WHERE head = 1");
    if (cancel) assert.equal(store.cancelProcessInstance(instanceId), true);
    else assert.equal(claimAgain(), null);
    assert.equal(store.getRun(runId)?.status, cancel ? "cancelled" : "failed");
    assert.ok(store.db.prepare("SELECT id FROM events WHERE type = 'process.intent.conflict'").get());
    const other = store.startProcess(processId, {input: "unrelated"})!;
    assert.equal(claimAgain().run.id, other.runId);
  }
});

test("a paused confirmed answer cannot regress to an empty checkpoint", t => {
  const {store, save, lease, view, issue, claimAgain} = controls(t, "plain");
  save(lease, {kind: "finish", output: "accepted"});
  assert.equal(issue("pause", 0).checkpointRevision, 1);
  store.db.exec("UPDATE stage_checkpoints SET revision = 0, state_json = NULL, state_sha256 = NULL");
  assert.equal(view().obstacle, "checkpoint_conflict");
  assert.equal(issue("steer", 1, {goal: "replace"}).reason, "checkpoint_conflict");
  assert.equal(issue("resume", 1).reason, "checkpoint_conflict");
  assert.equal(claimAgain(), null);
  assert.equal(issue("cancel", 1).status, "applied");
});

test("losing the only receipt cannot downgrade a paused or steered stage to a legacy lease", t => {
  for (const kind of ["pause", "steer"] as const) {
    const {store, issue, runId, claim, view} = controls(t, "plain");
    issue(kind, 0, kind === "steer" ? {goal: "next"} : {});
    store.db.exec("DELETE FROM process_intent_commands");
    assert.equal(view().obstacle, "checkpoint_conflict");
    assert.equal(claim(), null);
    assert.equal(store.getRun(runId)?.status, "failed");
  }
});

test("a reduced attempt limit and an unreadable worker snapshot cannot claim or block the next run", t => {
  for (const damage of ["max_attempts = 1", "worker_snapshot_json = 'bad'", "worker_snapshot_json = 'null'"]) {
    const {store, runId, processId, issue, claimAgain} = controls(t, "plain");
    issue("pause", 0);
    issue("resume", 1);
    store.db.exec("UPDATE stages SET " + damage);
    const next = store.startProcess(processId, {input: "next"})!;
    assert.equal(claimAgain(), null);
    assert.equal(store.getRun(runId)?.status, "failed");
    assert.equal(claimAgain().run.id, next.runId);
  }
});

test("an old valid checkpoint cannot erase an answer saved after intervention", t => {
  for (const path of ["resume", "steer"]) {
    const {store, claimAgain, issue, save, view, node} = controls(t, "plain");
    if (path === "resume") {
      issue("pause", 0);
      issue("resume", 1);
    } else issue("steer", 0, {goal: "next"});
    const next = claimAgain();
    const before = store.db.prepare("SELECT source_attempt, source_lease_id FROM stage_checkpoints").get()!;
    save(next, {kind: "finish", output: "confirmed"});
    assert.equal(view().sealed, true);
    store.db.prepare(`UPDATE stage_checkpoints SET revision = 0, state_json = NULL, state_sha256 = NULL,
      source_attempt = ?, source_lease_id = ?`).run(Number(before.source_attempt), String(before.source_lease_id));
    assert.equal(view().obstacle, "checkpoint_conflict");
    assert.equal(issue("steer", view().revision, {goal: "replace"}).reason, "checkpoint_conflict");
    assert.throws(() => save(next, {kind: "finish", output: "other"}));
    assert.throws(() => store.completeLease(node.id, next.leaseId, "other"));
  }
});
