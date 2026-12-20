import assert from "node:assert/strict";
import { once } from "node:events";
import { afterEach, test } from "node:test";
import { loadConfig } from "../src/config.js";
import { AgatStore, McpCallConflict } from "../src/database.js";
import { normalizeCatalogTools } from "../src/mcp.js";
import { createCoordinatorServer } from "../src/server.js";
import { CheckpointConflict, checkpointCapability } from "../src/stage-checkpoints.js";
import type { LeasePayload, ProcessGraph } from "../src/types.js";

const capability = {version: 1, fallbackModel: "local", maxToolRounds: 6} as const;
const stores: AgatStore[] = [];
afterEach(() => { while (stores.length) stores.pop()!.close(); });

function fixture(team = false) {
  const store = new AgatStore(":memory:", {seedDemo: false});
  stores.push(store);
  const info = {name: "Read", role: "Analyst", systemPrompt: "Return confirmed evidence.", model: "local",
    runtime: "langgraph", runtimeConfig: {profile: "tool_loop_v1", maxIterations: 3}} as const;
  const member = String(store.createAgent(info).id);
  const agentId = team ? String(store.createAgent({...info, name: "Team", runtimeConfig: {
    profile: "specialist_team_v1", maxIterations: 3, maxHandoffs: 2, stateSchema: "specialist_team_state_v1",
    specialistAgentIds: [member, String(store.createAgent({...info, name: "Review"}).id)],
  }}).id) : member;
  const node = (name: string) => store.registerNode({name, platform: "test", models: ["local"],
    agentRuntimes: ["single", "langgraph"], agentRuntimeProfiles: ["tool_loop_v1", "specialist_team_v1"],
    enrollmentToken: "unused"});
  const a = node("first"), b = node("second");
  const run = (id = agentId) => String(store.createRun({input: "test", name: "Run",
    approvalRequired: false, agentIds: [id]}).id);
  const claim = (id: string) => store.leaseNext(id, "test", true, undefined, capability)!;
  const saved = () => store.db.prepare("SELECT * FROM stage_checkpoints").get();
  return {store, a, b, claim, member, run, saved, agentId};
}

function write(lease: LeasePayload, operation: object, revision = lease.checkpoint!.revision + 1) {
  return {version: 1, binding: lease.checkpoint!.binding, revision, operationId: lease.stage.id + "/" + revision, operation};
}
const answer = {kind: "finish", output: "exact private result"};

test("checkpoint is opt-in, stage-scoped and fenced from legacy and previous workers", () => {
  const {store, a, b, run, claim, saved} = fixture();
  const id = run();
  const original = claim(a.id);
  assert.equal(original.checkpoint?.revision, 0);
  const update = write(original, answer);
  const save = (input: object, node = a.id) => store.saveCheckpoint(node, original.leaseId, input);
  assert.throws(() => save(update, b.id), CheckpointConflict);
  for (const invalid of [
    {...update, binding: "a".repeat(64)}, {...update, version: 2}, {...update, operationId: "foreign"},
    write(original, answer, 2), write(original, {...answer, reasoning: "hidden"}), write(original, {kind: "read", callId: "missing"}),
    write(original, {kind: "handoff", specialistId: "foreign", output: "result"}),
  ]) assert.throws(() => save(invalid), CheckpointConflict);
  assert.equal(saved()!.revision, 0);
  assert.throws(() => store.completeLease(a.id, original.leaseId, "invalid"), CheckpointConflict);
  const receipt = save(update);
  const persisted = saved();
  assert.equal(persisted!.revision, 1);
  assert.equal(JSON.stringify(persisted).includes(answer.output), false);
  assert.deepEqual(save(update), receipt);
  assert.deepEqual(saved(), persisted);
  assert.throws(() => save(write(original, {...answer, output: "other"})), CheckpointConflict);
  assert.throws(() => save(write(original, answer, 2)), CheckpointConflict);
  assert.equal(store.failLease(a.id, original.leaseId, "lost ack").retrying, true);
  assert.equal(store.leaseNext(b.id), null);
  assert.equal(store.leaseNext(b.id, "legacy", true, undefined, {...capability, maxToolRounds: 0}), null);
  assert.equal(JSON.stringify([store.getRun(id), store.getRunTrace(id), store.listEvents(0, 100)]).includes(answer.output), false);
  const next = claim(b.id);
  assert.deepEqual(next.checkpoint?.operations, [answer]);
  assert.equal(next.stage.attempt, 2);
  assert.throws(() => save(update), CheckpointConflict);
  assert.throws(() => store.saveCheckpoint(b.id, next.leaseId, update), CheckpointConflict);
  assert.throws(() => store.completeLease(b.id, next.leaseId, "other"), CheckpointConflict);
  assert.deepEqual(saved(), persisted);
  store.completeLease(b.id, next.leaseId, answer.output);
  assert.equal(store.getRun(id)!.status, "completed");
  assert.equal(saved(), undefined);
  for (const type of ["stage.resumed", "stage.checkpoint"]) {
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE type = ?").get(type)?.n, 1);
  }
});

test("team checkpoint preserves completed handoffs across retry and enforces pinned members and budget", () => {
  const {store, a, b, run, claim, member, saved} = fixture(true);
  run();
  const first = claim(a.id);
  const result = {kind: "handoff", specialistId: member, output: "verified 1"};
  assert.throws(() => store.saveCheckpoint(a.id, first.leaseId, write(first, {...answer, output: "x".repeat(200_001)})), CheckpointConflict);
  assert.throws(() => store.saveCheckpoint(a.id, first.leaseId, write(first, {...result, specialistId: "unknown"})), CheckpointConflict);
  store.saveCheckpoint(a.id, first.leaseId, write(first, result));
  store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(0).toISOString(), first.leaseId);
  assert.throws(() => store.saveCheckpoint(a.id, first.leaseId, write(first, result, 2)), CheckpointConflict);
  const second = claim(b.id);
  assert.deepEqual(second.checkpoint?.operations, [result]);
  store.saveCheckpoint(b.id, second.leaseId, write(second, {...result, output: "verified 2"}));
  assert.equal(saved()?.source_attempt, 2);
  assert.equal(saved()?.source_lease_id, second.leaseId);
  assert.throws(() => store.saveCheckpoint(b.id, second.leaseId, write(second, result, 3)), CheckpointConflict);
  store.saveCheckpoint(b.id, second.leaseId, write(second, answer, 3));
  assert.equal(store.cancelRun(first.run.id), true);
  assert.equal(saved(), undefined);
  assert.throws(() => store.saveCheckpoint(b.id, second.leaseId, write(second, answer, 3)), CheckpointConflict);
  assert.equal(claim(a.id), null);
});

test("incompatible format, damaged progress or changed input cannot restart as an empty stage", () => {
  for (const update of [
    "UPDATE stage_checkpoints SET format_version = 2",
    "UPDATE stage_checkpoints SET source_lease_id = 'unknown'",
    "UPDATE stage_checkpoints SET state_json = 'damaged'",
    "UPDATE runs SET input = 'changed'",
  ]) {
    const {store, a, b, run, claim, saved} = fixture();
    const id = run();
    const lease = claim(a.id);
    store.saveCheckpoint(a.id, lease.leaseId, write(lease, answer));
    store.failLease(a.id, lease.leaseId, "lost");
    store.db.exec(update);
    assert.equal(claim(b.id), null, update);
    assert.equal(store.getRun(id)!.status, "failed", update);
    assert.equal(saved(), undefined);
  }
});

test("legacy retries and unsupported runtimes keep their previous completion contract", () => {
  const {store, a, b, run, claim, saved} = fixture();
  assert.equal(checkpointCapability({...capability, version: 2}), undefined);
  run();
  const first = store.leaseNext(a.id)!;
  assert.equal(first.checkpoint, undefined);
  store.failLease(a.id, first.leaseId, "lost");
  const second = claim(b.id);
  assert.equal(second.checkpoint, undefined);
  store.completeLease(b.id, second.leaseId, "legacy");
  run("collector");
  const single = claim(a.id);
  assert.equal(single.checkpoint, undefined);
  store.completeLease(a.id, single.leaseId, "single");
  assert.equal(saved(), undefined);
});

function withTools(maxToolRounds = 6) {
  const data = fixture();
  const {store, agentId} = data;
  const server = store.createMcpServer({name: "CRM", namespace: "crm", endpoint: "https://private.invalid",
    defaultPolicy: "auto", trustAnnotations: true});
  const serverId = String(server.id);
  store.saveMcpCatalog(serverId, normalizeCatalogTools("crm", [
    {name: "read", annotations: {readOnlyHint: true}, inputSchema: {type: "object", properties: {id: {type: "string"}}}},
    {name: "send", inputSchema: {type: "object"}},
  ]), 600_000, "private");
  const graph: ProcessGraph = {
    nodes: [
      {id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
      {id: "work", name: "Work", type: "agent", position: {x: 200, y: 0}, config: {agentId}},
      {id: "end", name: "End", type: "end", position: {x: 400, y: 0}, config: {}},
    ],
    edges: [{id: "first", source: "start", target: "work", branch: "default"},
      {id: "last", source: "work", target: "end", branch: "default"}],
  };
  const process = store.createProcess({name: "Agent with read", graph});
  store.publishProcess(String(process.id));
  const instance = store.startProcess(String(process.id), {input: "read", version: 1, resultDestination: "history"})!;
  const lease = store.leaseNext(data.a.id, "test", true, undefined, {...capability, maxToolRounds})!;
  const execute = (name: string, clientCallId: string) => store.beginMcpToolCall({
    nodeId: data.a.id, leaseId: lease.leaseId, publicName: "crm__" + name, clientCallId,
    arguments: {id: "42"}, approvalTtlSeconds: 180, executionTtlSeconds: 90,
  })!.call;
  return {...data, serverId, instance, lease, execute};
}

test("only coordinator-confirmed reads are restored and policy changes stop continuation", () => {
  for (const change of ["none", "policy", "receipt"]) {
    const {store, a, b, lease, execute, serverId, instance, claim} = withTools();
    const call = execute("read", "one");
    const value = {kind: "read", callId: call.callId};
    const input = write(lease, value);
    const save = (data: object) => store.saveCheckpoint(a.id, lease.leaseId, data);
    assert.equal(call.status, "executing");
    assert.throws(() => save(input), CheckpointConflict);
    store.completeMcpToolCall(call.callId, {text: "private tool value"});
    save(input);
    assert.throws(() => save(write(lease, value, 2)), CheckpointConflict);
    assert.equal(store.failLease(a.id, lease.leaseId, "power").retrying, true);
    if (change === "policy") store.setMcpToolPolicy(serverId, "read", "approval");
    if (change === "receipt") store.db.exec("UPDATE mcp_tool_calls SET result_sha256 = 'damaged'");
    const next = claim(b.id);
    if (change !== "none") {
      assert.equal(next, null);
      assert.equal(store.getRun(String(instance.runId))!.status, "failed");
      continue;
    }
    assert.deepEqual(next.checkpoint!.operations, [{...value, name: "crm__read", clientCallId: "one",
      arguments: {id: "42"}, result: {text: "private tool value"}}]);
    const repeat = (publicName: string, id = "42") => store.beginMcpToolCall({
      nodeId: b.id, leaseId: next.leaseId, publicName, arguments: {id}, clientCallId: "one",
      approvalTtlSeconds: 180, executionTtlSeconds: 90,
    });
    assert.equal(repeat("crm__read")?.execution, null);
    assert.equal(repeat("crm__read")?.call.callId, call.callId);
    assert.throws(() => repeat("crm__send"), McpCallConflict);
    assert.throws(() => repeat("crm__read", "other"), McpCallConflict);
    assert.equal(store.listRecentMcpToolCalls().length, 1);
    store.saveCheckpoint(b.id, next.leaseId, write(next, answer));
    store.completeLease(b.id, next.leaseId, answer.output);
    assert.equal(store.getRun(String(instance.runId))!.status, "completed");
  }
});

test("a preferred legacy poller or incompatible round budget cannot strand or consume a checkpoint", () => {
  const {store, a, b, claim, run} = fixture();
  run();
  const first = claim(a.id);
  store.saveCheckpoint(a.id, first.leaseId, write(first, answer));
  store.failLease(a.id, first.leaseId, "lost");
  assert.equal(store.leaseNext(b.id), null);
  assert.equal(store.leaseNext(b.id, "other", true, undefined, {...capability, maxToolRounds: 3}), null);
  const second = claim(a.id);
  assert.equal(second.stage.attempt, 2);
  assert.equal(second.checkpoint?.revision, 1);
});

test("strict lease checkpoint API checks authorization, duplicate keys and conflicting edits", async () => {
  const {store, a, b, run} = fixture();
  run();
  const server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    adminToken: "admin-token", enrollmentToken: "unused", mcpEnabled: false}, store);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const post = (path: string, body: string, token = a.token) => fetch(`http://127.0.0.1:${address.port}/api/v1/${path}`, {
      method: "POST", headers: {authorization: "Bearer " + token, "content-type": "application/json"}, body,
    });
    const response = await post("workers/lease", JSON.stringify({workerVersion: "dev", stageCheckpoints: capability}));
    assert.equal(response.status, 200);
    const lease = await response.json() as LeasePayload;
    const path = "leases/" + lease.leaseId + "/checkpoint";
    const update = write(lease, answer);
    const body = JSON.stringify(update);
    assert.equal((await post(path, body, "invalid")).status, 401);
    assert.equal((await post(path, body, b.token)).status, 409);
    assert.equal((await post(path, '{"version":1,' + body.slice(1))).status, 400);
    assert.equal((await post(path, " ".repeat(1_048_577))).status, 413);
    for (const repeat of [false, true]) {
      const saved = await post(path, body);
      assert.equal(saved.status, 200, String(repeat));
      assert.deepEqual(await saved.json(), {version: 1, revision: 1, operationId: update.operationId});
    }
    assert.equal((await post(path, body.replace(answer.output, "other"))).status, 409);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
});

test("losing the progress row cannot turn an enrolled operation into a legacy attempt", () => {
  for (const legacy of [true, false]) {
    const {store, a, b, run, claim} = fixture();
    const id = run();
    const first = claim(a.id);
    store.saveCheckpoint(a.id, first.leaseId, write(first, answer));
    store.db.exec("DELETE FROM stage_checkpoints");
    assert.throws(() => store.completeLease(a.id, first.leaseId, "arbitrary"), CheckpointConflict);
    assert.equal(store.failLease(a.id, first.leaseId, "lost").retrying, true);
    assert.equal(legacy ? store.leaseNext(b.id) : claim(b.id), null);
    assert.equal(store.getRun(id)!.status, "failed");
  }
});

test("checkpoint reads use the smaller limit negotiated with the worker", () => {
  const {store, a, b, lease, execute} = withTools(1);
  const read = (key: string, n: number) => {
    const {callId} = execute("read", key);
    store.completeMcpToolCall(callId, {text: key});
    store.saveCheckpoint(a.id, lease.leaseId, write(lease, {kind: "read", callId}, n));
  };
  read("first", 1);
  assert.throws(() => read("second", 2), CheckpointConflict);
  store.failLease(a.id, lease.leaseId, "lost");
  const next = store.leaseNext(b.id, "test", true, undefined, {...capability, maxToolRounds: 1})!;
  assert.equal(next.checkpoint?.revision, 1);
});

test("policy revocation fences renewal, new operations and both sides of a saved answer", () => {
  for (const ready of [true, false]) {
    const {store, a, b, lease, execute, serverId, claim} = withTools();
    const {callId} = execute("read", "one");
    store.completeMcpToolCall(callId, {text: "result"});
    store.saveCheckpoint(a.id, lease.leaseId, write(lease, {kind: "read", callId}));
    store.failLease(a.id, lease.leaseId, "lost");
    const next = claim(b.id);
    const finish = () => store.saveCheckpoint(b.id, next.leaseId, write(next, answer));
    if (ready) finish();
    store.setMcpToolPolicy(serverId, "read", "deny");
    assert.equal(store.renewLease(b.id, next.leaseId), false);
    assert.throws(finish, CheckpointConflict);
    assert.throws(() => store.completeLease(b.id, next.leaseId, answer.output), CheckpointConflict);
    assert.equal(store.resolveMcpLeaseTool(b.id, next.leaseId, "crm__send"), null);
  }
});

test("ready answers cannot race open calls, or grant tools to the current or next owner", () => {
  for (const name of ["read", "send"]) {
    const {store, a, lease, execute} = withTools();
    const request = execute(name, "live");
    assert.equal(request.status, name === "read" ? "executing" : "waiting_approval");
    assert.throws(() => store.saveCheckpoint(a.id, lease.leaseId, write(lease, answer)), CheckpointConflict);
  }
  const {store, a, b, lease, execute, claim} = withTools();
  const {callId} = execute("read", "done");
  store.completeMcpToolCall(callId, {text: "ok"});
  store.saveCheckpoint(a.id, lease.leaseId, write(lease, {kind: "read", callId}));
  store.saveCheckpoint(a.id, lease.leaseId, write(lease, answer, 2));
  const denied = (nodeId: string, leaseId: string) => assert.equal(store.beginMcpToolCall({nodeId, leaseId,
    publicName: "crm__send", clientCallId: "late", arguments: {}, approvalTtlSeconds: 180, executionTtlSeconds: 90}), null);
  denied(a.id, lease.leaseId);
  store.failLease(a.id, lease.leaseId, "lost");
  const next = claim(b.id);
  assert.equal(next.checkpoint?.revision, 2);
  assert.deepEqual(next.checkpoint?.operations, [answer]);
  assert.deepEqual(next.mcpTools, []);
  denied(b.id, next.leaseId);
  store.completeLease(b.id, next.leaseId, answer.output);
});

test("after a confirmed read, started MCP writes fence failure and expiration retries", () => {
  for (const expiry of [false, true]) for (const state of ["executing", "completed", "failed"]) {
    const {store, a, b, lease, execute, claim, saved} = withTools();
    const {callId} = execute("read", "read");
    store.completeMcpToolCall(callId, {text: "ok"});
    store.saveCheckpoint(a.id, lease.leaseId, write(lease, {kind: "read", callId}));
    const send = execute("send", "send");
    assert.ok(store.approveMcpToolCall(send.callId, "default", "operator", 90)?.execution);
    if (state === "completed") store.completeMcpToolCall(send.callId, {ok: true});
    if (state === "failed") store.failMcpToolCall(send.callId, "lost");
    if (expiry) store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(0).toISOString(), lease.leaseId);
    else assert.equal(store.failLease(a.id, lease.leaseId, "lost").retrying, false);
    assert.equal(claim(b.id), null);
    assert.equal(store.getRun(lease.run.id)?.status, "failed");
    assert.equal(saved(), undefined);
  }
});

test("a different valid encrypted read cannot be substituted for the original receipt", () => {
  const {store, a, b, lease, execute, claim} = withTools();
  const first = execute("read", "first");
  store.completeMcpToolCall(first.callId, {text: "original"});
  store.saveCheckpoint(a.id, lease.leaseId, write(lease, {kind: "read", callId: first.callId}));
  const other = execute("read", "other");
  store.completeMcpToolCall(other.callId, {text: "other"});
  store.failLease(a.id, lease.leaseId, "lost");
  store.db.prepare("UPDATE mcp_tool_calls SET arguments_blob = (SELECT arguments_blob FROM mcp_tool_calls WHERE id = ?) WHERE id = ?")
    .run(other.callId, first.callId);
  assert.equal(claim(b.id), null);
  assert.equal(store.getRun(lease.run.id)?.status, "failed");
});

test("fallback compatibility is applied before the scheduler queue limit", () => {
  const {store, a, b} = fixture();
  store.updateModelRouterPolicy({enabled: false});
  const member = String(store.createAgent({name: "No pin", role: "Test", systemPrompt: "Test", model: null, runtime: "langgraph"}).id);
  function create(priority: number) {
    return store.createRun({name: "Unpinned", input: "test", agentIds: [member], approvalRequired: false, priority}).id;
  }
  for (let priority = 1; priority <= 100; priority++) {
    const id = create(priority);
    const current = store.leaseNext(a.id, "worker", true, undefined, {...capability, fallbackModel: "old"})!;
    assert.equal(current.run.id, id);
    store.failLease(a.id, current.leaseId, "lost");
  }
  const last = create(0);
  const available = store.leaseNext(b.id, "worker", true, undefined, {...capability, fallbackModel: "new"});
  assert.equal(available?.run.id, last);
});

test("terminal lease expiry wakes the process only after the outer commit and never after rollback", () => {
  const {store, b, lease, execute, claim, instance} = withTools();
  const send = execute("send", "send");
  assert.ok(store.approveMcpToolCall(send.callId, "default", "operator", 90)?.execution);
  store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(0).toISOString(), lease.leaseId);
  const notices: unknown[] = [];
  const inactive = store.onProcessLeaseFailure(() => notices.push("detached"));
  inactive();
  store.onProcessLeaseFailure(id => {
    // Starting a distinct SQLite transaction is also supported on older Node releases.
    store.db.exec("BEGIN");
    notices.push([id, store.getRun(lease.run.id)?.status, store.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'stage.failed'").get()?.n]);
    store.db.exec("COMMIT");
  });
  const aborted = new Error("rollback snapshot");
  assert.throws(() => store.connectionRead(() => {
    store.getOverview();
    assert.equal(store.db.prepare("SELECT status FROM stages WHERE id = ?").get(lease.stage.id)?.status, "failed");
    assert.deepEqual(notices, []);
    throw aborted;
  }), error => error === aborted);
  store.atomic(() => {});
  assert.deepEqual(notices, []);
  assert.equal(store.db.prepare("SELECT status FROM stages WHERE id = ?").get(lease.stage.id)?.status, "running");
  store.db.exec(`CREATE TRIGGER interrupt_expiry BEFORE INSERT ON events WHEN NEW.type = 'stage.failed'
    BEGIN SELECT RAISE(ABORT, 'interrupt expiry'); END`);
  assert.throws(() => claim(b.id), /interrupt expiry/);
  assert.deepEqual(notices, []);
  assert.equal(store.db.prepare("SELECT status FROM stages WHERE id = ?").get(lease.stage.id)?.status, "running");
  store.db.exec("DROP TRIGGER interrupt_expiry");
  assert.equal(store.renewLease(b.id, "not-owned"), false);
  assert.deepEqual(notices, []);
  assert.equal(claim(b.id), null);
  assert.equal(claim(b.id), null);
  assert.deepEqual(notices, [[instance.id, "failed", 1]]);
});

test("rejected recovery wakes the process exactly once, while an ordinary retry stays silent", () => {
  for (const change of ["none", "policy", "receipt"]) {
    const {store, a, b, lease, execute, claim, serverId, instance} = withTools();
    const {callId} = execute("read", "read");
    store.completeMcpToolCall(callId, {text: "ok"});
    store.saveCheckpoint(a.id, lease.leaseId, write(lease, {kind: "read", callId}));
    const notices: unknown[] = [];
    store.onProcessLeaseFailure(id => notices.push([id, store.getRun(lease.run.id)?.status]));
    store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(0).toISOString(), lease.leaseId);
    if (change === "policy") store.setMcpToolPolicy(serverId, "read", "approval");
    if (change === "receipt") store.db.exec("UPDATE mcp_tool_calls SET result_sha256 = 'damaged'");
    const next = claim(b.id);
    assert.equal(next === null, change !== "none");
    store.maintenanceTick();
    assert.deepEqual(notices, change === "none" ? [] : [[instance.id, "failed"]]);
  }
});

const teams = {...capability, teamAssignments: 1} as const;

function negotiatedTeam() {
  const data = fixture(true);
  const {store, member, run, a} = data;
  const runId = run();
  const acquire = (node: string) => store.leaseNext(node, "with-team-assignments", true, undefined, teams);
  const initial = acquire(a.id)!;
  const task = {kind: "assign", attempt: 1, specialistId: member, goal: "private assignment"};
  const submit = (operation: object, revision: number) =>
    store.saveCheckpoint(a.id, initial.leaseId, write(initial, operation, revision));
  return {...data, initial, runId, task, submit, acquire};
}

test("team v2 binds one result to each issued assignment and resumes only committed pairs", () => {
  const {store, runId, a, b, task, member, initial, submit, acquire, claim, saved} = negotiatedTeam();
  const budget = initial.checkpoint?.team;
  assert.equal(budget?.version, 1);
  assert.equal(budget.tokenWindow, 16_384);
  assert.ok(budget.deadlineMs > Date.now());
  assert.equal(saved()?.format_version, 2);
  for (const invalid of [{...task, attempt: 2}, {...task, specialistId: "foreign"}, {...task, grant: true},
      {kind: "handoff", specialistId: member, output: "unbound"}]) {
    assert.throws(() => submit(invalid, 1), CheckpointConflict);
  }
  const receipt = submit(task, 1);
  assert.deepEqual(submit(task, 1), receipt);
  const issued = receipt.assignment!;
  assert.equal(issued.slot, 1);
  assert.equal(issued.reservedTokens, budget.tokenWindow);
  const result = {kind: "result", taskId: issued.taskId, taskSha256: issued.taskSha256, attempt: 1,
    specialistId: member, output: "private result", tokens: 40};
  for (const invalid of [task, answer, {...result, tokens: 16_385}, {...result, attempt: 2},
      {...result, specialistId: initial.agent.specialists[1]!.id}, {...result, taskId: "wrong"},
      {...result, taskSha256: "mismatch"}, {...result, tokens: null}]) {
    assert.throws(() => submit(invalid, 2), CheckpointConflict);
  }
  const done = submit(result, 2);
  assert.deepEqual(submit(result, 2), done);
  assert.throws(() => submit({...result, output: "conflict"}, 2), CheckpointConflict);
  const audit = store.db.prepare("SELECT data_json FROM events WHERE type = 'stage.checkpoint' ORDER BY id").all();
  assert.equal(audit.length, 2);
  const recorded = JSON.parse(String(audit[1]!.data_json)).result;
  assert.equal(recorded.taskId, issued.taskId);
  assert.deepEqual(recorded.usage, {costMicros: null, tokens: 40});
  assert.doesNotMatch(JSON.stringify([saved(), audit]), /private assignment|private result/);
  assert.equal(store.failLease(a.id, initial.leaseId, "lost").retrying, true);
  assert.equal(claim(b.id), null, "an older worker must leave the new checkpoint intact");
  const second = acquire(b.id)!;
  assert.equal(second.stage.attempt, 2);
  assert.deepEqual(second.checkpoint?.team, budget);
  assert.equal(second.checkpoint?.revision, 2);
  assert.deepEqual(second.checkpoint?.operations, [{kind: "handoff", specialistId: member, output: result.output}]);
  assert.throws(() => submit(result, 2), CheckpointConflict);
  const resume = (op: object, revision: number) => store.saveCheckpoint(b.id, second.leaseId, write(second, op, revision));
  const next = resume({...task, attempt: 2}, 3).assignment!;
  assert.equal(next.slot, 2);
  assert.notEqual(next.taskId, issued.taskId);
  assert.throws(() => resume({...result, attempt: 2}, 4), CheckpointConflict);
  resume({...result, taskId: next.taskId, taskSha256: next.taskSha256, attempt: 2}, 4);
  assert.throws(() => resume({...task, attempt: 2}, 5), CheckpointConflict);
  resume(answer, 5);
  store.completeLease(b.id, second.leaseId, answer.output);
  assert.equal(store.getRun(runId)?.status, "completed");
  assert.equal(saved(), undefined);
});

test("a lost specialist invocation cannot restart with a new budget", () => {
  for (const reason of ["failure", "expiry", "cancellation"]) {
    const {store, initial, runId, submit, task, a, b, acquire, saved} = negotiatedTeam();
    submit(task, 1);
    if (reason === "failure") assert.equal(store.failLease(a.id, initial.leaseId, "lost").retrying, false);
    if (reason === "expiry") store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
      .run(new Date(0).toISOString(), initial.leaseId);
    if (reason === "cancellation") store.cancelRun(runId);
    assert.equal(acquire(b.id), null);
    assert.equal(store.getRun(runId)?.status, reason === "cancellation" ? "cancelled" : "failed");
    assert.equal(saved(), undefined);
    assert.throws(() => submit(task, 1), CheckpointConflict);
  }
});

for (const contextWindow of [8192, 32768]) {
  test("a replacement offering " + contextWindow + " tokens keeps the original assignment allowance", () => {
    const {store, initial, submit, task, acquire, a} = negotiatedTeam();
    const {taskId, taskSha256} = submit(task, 1).assignment!;
    submit({kind: "result", taskId, taskSha256, attempt: 1, specialistId: task.specialistId, output: "first", tokens: 40}, 2);
    assert.equal(store.failLease(a.id, initial.leaseId, "lost").retrying, true);
    const next = store.registerNode({name: "replacement", platform: "test", models: ["local"],
      modelProfiles: [{name: "local", contextWindow}], agentRuntimes: ["single", "langgraph"],
      agentRuntimeProfiles: ["tool_loop_v1", "specialist_team_v1"], enrollmentToken: "unused"});
    const resumed = acquire(next.id)!;
    assert.deepEqual(resumed.checkpoint?.team, initial.checkpoint!.team);
    assert.equal(resumed.checkpoint?.revision, 2);
    const issued = store.saveCheckpoint(next.id, resumed.leaseId, write(resumed, {...task, attempt: 2}));
    assert.equal(issued.assignment?.reservedTokens, 16_384);
    assert.equal(issued.assignment?.slot, 2);
  });
}

test("the assignment deadline is absolute even when the lease is renewed", t => {
  const {store, a, initial, submit, task, saved} = negotiatedTeam();
  const deadline = initial.checkpoint!.team!.deadlineMs;
  store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
    .run(new Date(deadline + 50_000).toISOString(), initial.leaseId);
  t.mock.method(Date, "now", () => deadline);
  assert.equal(store.renewLease(a.id, initial.leaseId), false);
  assert.throws(() => submit(task, 1), CheckpointConflict);
  assert.equal(saved()?.revision, 0);
});

test("an already sealed team answer cannot be completed after the deadline", t => {
  const {store, a, initial, submit} = negotiatedTeam();
  const deadline = initial.checkpoint!.team!.deadlineMs;
  submit(answer, 1);
  store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
    .run(new Date(deadline + 50_000).toISOString(), initial.leaseId);
  t.mock.method(Date, "now", () => deadline);
  assert.throws(() => store.completeLease(a.id, initial.leaseId, answer.output), CheckpointConflict);
});

for (const action of ["renew", "complete"]) {
  test("the deadline passes during the last policy read for " + action, t => {
    const {store, a, initial, submit, saved} = negotiatedTeam();
    const deadline = initial.checkpoint!.team!.deadlineMs;
    submit(answer, 1);
    const expires = new Date(deadline + 50_000).toISOString();
    store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(expires, initial.leaseId);
    // Simulate a blocked policy lookup, without racing a real clock.
    const policies = store as unknown as {checkpointPolicy(id: string): string};
    const read = policies.checkpointPolicy.bind(store);
    let reads = 0, now = deadline - 1;
    t.mock.method(Date, "now", () => now);
    t.mock.method(policies, "checkpointPolicy", (id: string) => {
      const result = read(id);
      if (++reads === (action === "renew" ? 2 : 1)) now = deadline;
      return result;
    });
    if (action === "renew") {
      assert.equal(store.renewLease(a.id, initial.leaseId), false);
      assert.equal(store.db.prepare("SELECT lease_expires_at FROM stages WHERE lease_id = ?")
        .get(initial.leaseId)?.lease_expires_at, expires);
    } else {
      assert.throws(() => store.completeLease(a.id, initial.leaseId, answer.output), CheckpointConflict);
    }
    assert.equal(now, deadline);
    assert.equal(saved()?.revision, 1);
  });
}

for (const mode of ["fail", "running", "queued"]) {
  test("an expired team cannot be requeued or stranded without a new worker, " + mode, t => {
    const {store, a, initial, submit, task, saved, runId} = negotiatedTeam();
    const {taskId, taskSha256} = submit(task, 1).assignment!;
    submit({kind: "result", taskId, taskSha256, attempt: 1, specialistId: task.specialistId, output: "first", tokens: 40}, 2);
    const deadline = initial.checkpoint!.team!.deadlineMs;
    if (mode === "queued") assert.equal(store.failLease(a.id, initial.leaseId, "lost").retrying, true);
    else store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
      .run(new Date(deadline + 50_000).toISOString(), initial.leaseId);
    t.mock.method(Date, "now", () => deadline);
    if (mode === "fail") assert.equal(store.failLease(a.id, initial.leaseId, "late").retrying, false);
    store.maintenanceTick();
    store.maintenanceTick();
    assert.equal(saved(), undefined);
    assert.equal(store.db.prepare("SELECT status FROM runs WHERE id = ?").get(runId)?.status, "failed");
    const events = store.db.prepare("SELECT data_json FROM events WHERE type = 'stage.failed' AND stage_id = ?")
      .all(initial.stage.id);
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(String(events[0]!.data_json)).teamExpired, true);
  });
}

for (const afterDispatch of [false, true]) {
  test("a changed window cannot replace a reservation, dispatched=" + afterDispatch, () => {
    const {store, initial, submit, task, saved} = negotiatedTeam();
    if (afterDispatch) submit(task, 1);
    const row = store.db.prepare("SELECT worker_snapshot_json FROM stages WHERE id = ?").get(initial.stage.id)!;
    const snapshot = JSON.parse(String(row.worker_snapshot_json));
    snapshot.checkpointWorker.team.tokenWindow = 32768;
    store.db.prepare("UPDATE stages SET worker_snapshot_json = ? WHERE id = ?")
      .run(JSON.stringify(snapshot), initial.stage.id);
    assert.throws(() => submit(task, 1), CheckpointConflict);
    assert.equal(saved()?.revision, afterDispatch ? 1 : 0);
  });
}

for (const damage of ["later", "missing", "json", "null", "empty", "stripped"]) {
  test("team maintenance isolates a damaged deadline, " + damage, () => {
    const {store, a, initial, saved, runId} = negotiatedTeam();
    const row = store.db.prepare("SELECT worker_snapshot_json FROM stages WHERE id = ?").get(initial.stage.id)!;
    const snapshot = JSON.parse(String(row.worker_snapshot_json));
    if (damage === "later") snapshot.checkpointWorker.team.deadlineMs += 100_000;
    else delete snapshot.checkpointWorker.team.deadlineMs;
    if (damage === "stripped") {
      delete snapshot.checkpointWorker.teamVersion;
      delete snapshot.checkpointWorker.team;
    }
    const value = damage === "json" ? "{" : damage === "null" ? null : damage === "empty" ? "" : JSON.stringify(snapshot);
    store.db.prepare("UPDATE stages SET worker_snapshot_json = ? WHERE id = ?").run(value, initial.stage.id);
    assert.equal(store.renewLease(a.id, initial.leaseId), false);
    store.maintenanceTick();
    assert.equal(saved(), undefined);
    assert.equal(store.db.prepare("SELECT status FROM runs WHERE id = ?").get(runId)?.status, "failed");
    const event = store.db.prepare("SELECT data_json FROM events WHERE type = 'stage.failed' AND stage_id = ?")
      .get(initial.stage.id);
    assert.equal(JSON.parse(String(event!.data_json)).reason, "checkpoint_conflict");
  });
}

test("a deadline during the sealed read rolls back removal on completion", t => {
  const {store, a, initial, submit, saved} = negotiatedTeam();
  submit(answer, 1);
  const deadline = initial.checkpoint!.team!.deadlineMs;
  store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
    .run(new Date(deadline + 50_000).toISOString(), initial.leaseId);
  let now = deadline - 1;
  t.mock.method(Date, "now", () => now);
  const {checkpoints} = store as unknown as {checkpoints: {forget(stage: string): void}};
  const remove = checkpoints.forget.bind(checkpoints);
  t.mock.method(checkpoints, "forget", (id: string) => {
    remove(id);
    now = deadline;
  });
  assert.throws(() => store.completeLease(a.id, initial.leaseId, answer.output), CheckpointConflict);
  assert.equal(saved()?.revision, 1);
});

test("a capable worker still restores the existing handoff format without promotion", () => {
  const {store, a, b, claim, member, run} = fixture(true);
  run();
  const legacy = claim(a.id);
  const old = {kind: "handoff", specialistId: member, output: "kept"};
  store.saveCheckpoint(a.id, legacy.leaseId, write(legacy, old));
  assert.equal(store.failLease(a.id, legacy.leaseId, "lost").retrying, true);
  const next = store.leaseNext(b.id, "new", true, undefined, teams)!;
  assert.equal(next.checkpoint?.team, undefined);
  assert.deepEqual(next.checkpoint?.operations, [old]);
  store.saveCheckpoint(b.id, next.leaseId, write(next, answer));
  store.completeLease(b.id, next.leaseId, answer.output);
});
