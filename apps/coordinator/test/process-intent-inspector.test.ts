import assert from "node:assert/strict";
import { test } from "node:test";
import { IntentJournalConflict } from "../src/process-intent-journal.js";
import { localIntent } from "./helpers/intent.js";

test("the inspector requires enrollment, checks project and exposes no saved text", t => {
  const {store, view, claim, save, node, instanceId} = localIntent(t);
  assert.equal(view().obstacle, "unsupported");
  assert.equal(store.getProcessIntent(instanceId, "elsewhere"), null);
  const lease = claim();
  assert.equal(view().stageId, lease.stage.id);
  assert.equal(view().checkpointRevision, 0);
  assert.equal(view().revision, 0);
  assert.equal(view().obstacle, undefined);
  assert.equal(view().sealed, false);
  const output = "private-result";
  save(lease, {kind: "finish", output});
  assert.equal(view().sealed, true);
  assert.equal(view().checkpointRevision, 1);
  assert.ok(!JSON.stringify(view()).includes(output));
  store.completeLease(node.id, lease.leaseId, output);
  assert.equal(view().obstacle, "terminal");
  assert.equal(view().stageId, null);
});

test("legacy execution, exhausted attempts, missing checkpoints and expired leases cannot be resumed", t => {
  for (const [obstacle, sql] of [
    ["restart_required", ""],
    ["attempt_limit", "UPDATE stages SET max_attempts = attempt"],
    ["lease_expired", "UPDATE stages SET lease_expires_at = 'bad'"],
    ["checkpoint_conflict", "DELETE FROM stage_checkpoints"],
    ["checkpoint_conflict", "UPDATE stage_checkpoints SET binding_sha256 = 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'"],
  ] as const) {
    const {store, claim, view} = localIntent(t);
    claim(sql ? undefined : null);
    if (sql) store.db.exec(sql);
    assert.equal(view().obstacle, obstacle);
  }
});

test("reads require a confirmed receipt, an intact result and the same MCP policy", t => {
  for (const policy of [true, false]) {
    const {store, view, claim, save, serverId, call} = localIntent(t, "tools");
    const lease = claim();
    const {callId} = call(lease, "read")!.call;
    assert.equal(view().obstacle, "effect_pending");
    store.completeMcpToolCall(callId, {text: "private-result"});
    save(lease, {kind: "read", callId});
    assert.equal(view().checkpointRevision, 1);
    assert.equal(view().obstacle, undefined);
    assert.ok(!JSON.stringify(view()).includes("private-"));
    if (policy) store.setMcpToolPolicy(serverId, "read", "approval");
    else store.db.exec("UPDATE mcp_tool_calls SET result_sha256 = 'damaged'");
    assert.equal(view().obstacle, "checkpoint_conflict");
  }
});

test("write approval, execution, uncertain failure and completion each fence steering", t => {
  for (const success of [true, false]) {
    const {store, view, claim, call} = localIntent(t, "tools");
    const lease = claim();
    assert.equal(view().obstacle, undefined);
    const {callId} = call(lease, "send")!.call;
    assert.equal(view().obstacle, "effect_pending");
    assert.ok(store.approveMcpToolCall(callId, "default", "operator", 90)?.execution);
    assert.equal(view().obstacle, "effect_pending");
    if (success) store.completeMcpToolCall(callId, {ok: true});
    else store.failMcpToolCall(callId, "unknown");
    assert.equal(view().obstacle, success ? "effect_committed" : "effect_pending");
  }
});

test("an issued assignment stays fenced until an independent specialist response is recorded", t => {
  const {member, claim, view, save} = localIntent(t, "team");
  const lease = claim();
  assert.equal(view().obstacle, undefined);
  const task = save(lease, {kind: "assign", attempt: 1, specialistId: member, goal: "private-assignment"}).assignment!;
  assert.equal(view().obstacle, "assignment_pending");
  assert.ok(!JSON.stringify(view()).includes("private-assignment"));
  save(lease, {kind: "result", taskId: task.taskId, taskSha256: task.taskSha256,
    attempt: 1, specialistId: member, output: "private-output", tokens: 10}, 2);
  assert.equal(view().obstacle, undefined);
  assert.equal(view().checkpointRevision, 2);
  assert.ok(!JSON.stringify(view()).includes("private-output"));
});

test("a fork cannot be mistaken for a serial stage when its other branch is waiting", t => {
  const {store, view, claim} = localIntent(t);
  claim();
  assert.equal(view().obstacle, undefined);
  store.db.exec("UPDATE process_tokens SET status = 'forked'");
  assert.equal(view().obstacle, "concurrent");
});

test("inspection checks the original binding at zero progress and the stage input after finish", t => {
  for (const sealed of [true, false]) {
    const {store, node, claim, view, save} = localIntent(t);
    const lease = claim();
    if (sealed) save(lease, {kind: "finish", output: "saved"});
    store.failLease(node.id, lease.leaseId, "worker offline");
    assert.equal(view().obstacle, undefined);
    if (sealed) store.db.exec("UPDATE stages SET stage_input = 'replacement'");
    else store.db.prepare("UPDATE stage_checkpoints SET binding_sha256 = ?").run("a".repeat(64));
    assert.equal(view().obstacle, "checkpoint_conflict");
    assert.equal(claim(), null);
  }
});

test("external writes take precedence over a legacy lease and policy drift", t => {
  for (const legacy of [true, false]) {
    const {store, claim, view, call, serverId} = localIntent(t, "tools");
    const lease = claim(legacy ? null : undefined);
    const {callId} = call(lease, "send")!.call;
    assert.equal(view().obstacle, "effect_pending");
    assert.ok(store.approveMcpToolCall(callId, "default", "operator", 90)?.execution);
    store.completeMcpToolCall(callId, {ok: true});
    store.setMcpToolPolicy(serverId, "send", "deny");
    assert.equal(view().obstacle, "effect_committed");
  }
});

test("an out-of-scope direct inspection discloses no stage or revision", t => {
  const {store, instanceId, runId, claim} = localIntent(t);
  claim();
  const scope = {instanceId, runId, projectId: "other"};
  assert.throws(() => store["intentInspector"].inspect(scope), IntentJournalConflict);
  assert.throws(() => store["intentInspector"].view(scope), IntentJournalConflict);
});

test("a clock before the question cannot show a usable answer window", t => {
  const {store, instanceId, runId, view, claim} = localIntent(t);
  const stageId = claim().stage.id;
  const scope = {instanceId, runId, projectId: "default"};
  const future = Date.now() + 600_000;
  store.db.exec("BEGIN IMMEDIATE");
  store["intents"].record(scope, "operator", {version: 1, commandId: "question", stageId,
    expectedRevision: 0, kind: "ask", reason: "missing date", question: "when?", ttlSeconds: 90},
    () => ({stageId, checkpointRevision: 0, sealed: false}), () => future);
  store.db.exec("COMMIT");
  assert.equal(view().questionExpired, true);
  assert.equal(view().mode, "waiting");
});

test("a team that expires while reading the checkpoint must be rejected before the next claim", t => {
  const {store, view, claim} = localIntent(t, "team");
  const deadline = claim().checkpoint!.team!.deadlineMs;
  store.db.prepare("UPDATE stages SET lease_expires_at = ?").run(new Date(deadline + 60_000).toISOString());
  const checkpoints = store["checkpoints"];
  const read = checkpoints.progress.bind(checkpoints);
  t.mock.method(checkpoints, "progress", (...args: Parameters<typeof read>) => {
    const progress = read(...args);
    t.mock.method(Date, "now", () => deadline);
    return progress;
  });
  assert.equal(view().obstacle, "checkpoint_conflict");
});

test("a blocked write still shows verified progress and the presence of a sealed result", t => {
  const {store, view, claim, call, save} = localIntent(t, "tools");
  const lease = claim();
  const read = call(lease, "read")!.call;
  store.completeMcpToolCall(read.callId, {text: "ok"});
  save(lease, {kind: "read", callId: read.callId});
  const send = call(lease, "send")!.call;
  assert.equal(view().obstacle, "effect_pending");
  assert.equal(view().checkpointRevision, 1);
  assert.ok(store.approveMcpToolCall(send.callId, "default", "operator", 90)?.execution);
  store.completeMcpToolCall(send.callId, {ok: true});
  save(lease, {kind: "finish", output: "ready"}, 2);
  assert.equal(view().obstacle, "effect_committed");
  assert.equal(view().checkpointRevision, 2);
  assert.equal(view().sealed, true);
});

test("a different team start time or a shadow decision invalidates an enrolled stage", t => {
  for (const profile of ["team", "plain"] as const) {
    const {store, node, claim, view} = localIntent(t, profile);
    const lease = claim();
    store.failLease(node.id, lease.leaseId, "worker offline");
    assert.equal(view().obstacle, undefined);
    if (profile === "team") store.db.exec("UPDATE stages SET started_at = '2025-12-30T10:00:00.000Z'");
    else store.db.prepare("UPDATE stages SET activity_json = ?").run(JSON.stringify({decisionShadowConfig: {}}));
    assert.equal(view().obstacle, "checkpoint_conflict");
  }
});
