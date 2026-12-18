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
  const rows = first.db.prepare("SELECT stage_input, output FROM stages WHERE run_id = ? AND stage_kind = 'http' ORDER BY position").all(replay.runId);
  assert.deepEqual(rows.map(r => [r.stage_input, r.output]), answered
    ? [["order B", "beta"], ["order A", "alpha"]]
    : [["order B", ""]]);
  assert.equal(second.getProcessInstance(String(replay.id), project)!.status, answered ? "completed" : "failed");
  const events = second.listEvents(0, 1000, project).filter(e => e.runId === replay.runId && e.data?.sourceStageId);
  assert.deepEqual(events.map(e => e.data!.sourceStageId), answered ? [right.stage.id, left.stage.id] : [right.stage.id]);
  assert.equal(second.leaseNext(worker), null);
}
