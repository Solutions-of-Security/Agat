import assert from "node:assert/strict";
import type { AgatStore } from "../src/database.js";
import type { ProcessGraph } from "../src/types.js";

function node(id: string, type: ProcessGraph["nodes"][number]["type"], config: ProcessGraph["nodes"][number]["config"] = {}) {
  return {id, type, name: id, position: {x: 100, y: 100}, config};
}

export function verifyReversedSignals(first: AgatStore, second: AgatStore, project: string, worker: string, answered: boolean) {
  const graph: ProcessGraph = {
    nodes: [
      node("start", "start"), node("fork", "parallel_fork"),
      node("left", "signal", {signalName: "left", signalTimeoutSeconds: 300}),
      node("right", "signal", {signalName: "right", signalTimeoutSeconds: 300}),
      node("http", "http", {method: "POST", url: "https://example.test/orders", headers: {}, body: "{{ lastOutput }}", timeoutSeconds: 10}),
      node("choice", "condition", {condition: {source: "last_output", operator: "contains", value: "alpha", caseSensitive: false}}),
      node("join", "parallel_join", {forkId: "fork"}), node("end", "end"),
    ],
    edges: [
      ["start", "fork"], ["fork", "left"], ["fork", "right"], ["left", "http"], ["right", "http"], ["http", "choice"],
      ["choice", "join", "true"], ["choice", "join", "false"], ["join", "end"],
    ].map(([source, target, branch], i) => ({
      id: "e" + i, source: source!, target: target!, branch: (branch ?? "default") as "default" | "true" | "false",
    })),
  };
  const processId = String(first.createProcess({name: "Orders-" + answered, graph}, project).id);
  first.publishProcess(processId, project);
  const signal = (id: string, name: string, payload: string) =>
    first.deliverProcessSignal(processId, name, {instanceId: id, payload}, project);
  const source = first.startProcess(processId, {input: "orders"}, project)!;
  signal(String(source.id), "left", "order A");
  const left = first.leaseNext(worker)!;
  first.completeLease(worker, left.leaseId, "alpha");
  signal(String(source.id), "right", "order B");
  const right = first.leaseNext(worker)!;
  if (answered) first.completeLease(worker, right.leaseId, "beta");
  else first.cancelProcessInstance(String(source.id), project);
  const replay = second.replayProcessInstance(String(source.id), {mode: "safe"}, project)!;
  signal(String(replay.id), "right", "order B");
  if (answered) signal(String(replay.id), "left", "order A");
  assert.ok(typeof replay.runId === "string" && replay.runId.length > 0);
  const rows = first.db.prepare("SELECT stage_input, output FROM stages WHERE run_id = ? AND stage_kind = 'http' ORDER BY position").all(replay.runId);
  assert.deepEqual(rows.map(r => [r.stage_input, r.output]), answered
    ? [["order B", "beta"], ["order A", "alpha"]]
    : [["order B", ""]]);
  assert.equal(second.getProcessInstance(String(replay.id), project)!.status, answered ? "completed" : "failed");
  const events = second.listEvents(0, 1000, project).filter(e => e.runId === replay.runId && e.data?.sourceStageId);
  assert.deepEqual(events.map(e => e.data!.sourceStageId), answered ? [right.stage.id, left.stage.id] : [right.stage.id]);
  assert.equal(second.leaseNext(worker), null);
}

export function issueParallelRequests(first: AgatStore, second: AgatStore, project: string, worker: string, name: string) {
  const request = {method: "POST" as const, url: "https://example.test/items", headers: {}, body: "{}"};
  const graph: ProcessGraph = {
    nodes: [
      node("start", "start"), node("fork", "parallel_fork"), node("left", "http", request), node("right", "http", request),
      node("join", "parallel_join", {forkId: "fork"}), node("end", "end"),
    ],
    edges: [
      ["start", "fork"], ["fork", "left"], ["fork", "right"], ["left", "join"], ["right", "join"], ["join", "end"],
    ].map(([source, target], i) => ({id: "e" + i, source: source!, target: target!, branch: "default"})),
  };
  const processId = String(first.createProcess({name, graph}, project).id);
  first.publishProcess(processId, project);
  const run = first.startProcess(processId, {input: "Test"}, project)!;
  const left = first.leaseNext(worker)!;
  const right = second.leaseNext(worker)!;
  assert.equal(left.stage.processNodeId, "left");
  assert.equal(right.stage.processNodeId, "right");
  return {run, left, right};
}

export function verifyInterruptedLeases(first: AgatStore, second: AgatStore, project: string, worker: string, max: number) {
  const {run, left, right} = issueParallelRequests(first, second, project, worker, "Expired siblings " + max);
  assert.ok(typeof run.runId === "string" && run.runId.length > 0);
  first.db.prepare("UPDATE stages SET max_attempts = CASE WHEN lease_id = ? THEN 1 ELSE ? END, lease_expires_at = ? WHERE run_id = ?")
    .run(left.leaseId, max, "2000-01-01T00:00:00.000Z", run.runId);
  assert.equal(second.leaseNext(worker), null);
  assert.equal(first.getProcessInstance(String(run.id), project)?.status, "failed");
  const stages = first.db.prepare("SELECT status, lease_id FROM stages WHERE run_id = ?").all(run.runId);
  assert.deepEqual(stages.map(s => s.status).sort(), ["cancelled", "failed"]);
  assert.equal(stages.every(s => s.lease_id === null), true);
  assert.throws(() => first.completeLease(worker, right.leaseId, "late"), /аренд/);
  const history = second.listRunHttpActions(String(run.runId), project)!;
  assert.deepEqual(history.actions.map(a => [a.stageId, a.outcome, a.key]), [right, left].map(lease =>
    [lease.stage.id, "unknown", lease.activity!.request.headers["Idempotency-Key"]]));
  assert.deepEqual(first.listRunHttpActions(String(run.runId), project, right.stage.id)!.actions, history.actions.slice(1));
}
