import assert from "node:assert/strict";
import fs from "node:fs";
import type { AgatStore } from "../src/database.js";
import type { ProcessGraph, ProcessGraphNode } from "../src/types.js";

function node(id: string, type: ProcessGraphNode["type"], config: ProcessGraphNode["config"] = {}): ProcessGraphNode {
  return {id, type, config, name: id, position: {x: 10, y: 10}};
}

// The loop exits immediately. Both branches reach the join without creating
// any stage to own result.md. A start form gives the branches a nonempty value.
export function verifyControlJoin(author: AgatStore, reader: AgatStore, project = "default") {
  const nodes = [
    node("start", "start", {inputForm: {title: "Заявка", description: "Введите код заявки", fields: [{id: "ref", type: "text", label: "Код", required: true}]}}),
    node("fork", "parallel_fork"),
    node("loop", "loop", {condition: {source: "last_output", operator: "contains", value: "again", caseSensitive: true}, maxIterations: 1}),
    node("redo", "transform", {template: "unexpected"}),
    node("join", "parallel_join", {forkId: "fork"}), node("end", "end"),
  ];
  const graph: ProcessGraph = {nodes, edges: [
    ["start", "fork"], ["fork", "join"], ["fork", "loop"], ["loop", "join", "exit"],
    ["loop", "redo", "repeat"], ["redo", "loop"], ["join", "end"],
  ].map(([source, target, branch]) => ({id: source + "-" + target, source: source!, target: target!,
    branch: branch === "exit" || branch === "repeat" ? branch : "default"}))};
  const id = String(author.createProcess({name: "Управляющие переходы", graph}, project).id);
  author.publishProcess(id, project);
  const input = JSON.stringify({ref: "Д-18"});
  const instance = author.startProcess(id, {input, resultDestination: "artifacts", artifactPath: "checks/control"}, project)!;
  const expected = JSON.stringify(["fork-join", "fork-loop"].map(branch => ({branch, output: input})));
  const check = (runId: string) => {
    const run = reader.getRun(runId, project)!;
    assert.equal(run.status, "completed");
    assert.deepEqual(run.stages, []);
    assert.deepEqual((run.process as {result: unknown}).result, {source: "instance", text: expected});
    const files = reader.listRunArtifacts(runId);
    assert.equal(files.length, 1);
    const result = files[0]!;
    assert.equal(result.kind, "result");
    assert.equal(result.name, "result.md");
    assert.equal(result.stageId, null);
    const file = reader.getArtifactDownload(String(result.id), project)!;
    assert.equal(fs.readFileSync(file.filePath, "utf8"), expected);
    assert.equal(reader.getArtifactDownload(String(result.id), "another"), null);
    return result.id;
  };
  const original = check(String(instance.runId));
  const replay = author.replayProcessInstance(String(instance.id), {mode: "safe"}, project)!;
  assert.notEqual(check(String(replay.runId)), original);
  assert.equal(check(String(instance.runId)), original);
  const history = author.startProcess(id, {input, resultDestination: "history"}, project)!;
  assert.deepEqual(reader.listRunArtifacts(String(history.runId)), []);

  // No join, no computed output. Never export the raw form by default.
  const empty = String(author.createProcess({name: "Только форма", graph: {
    nodes: [nodes[0]!, nodes.at(-1)!], edges: [{id: "direct", source: "start", target: "end", branch: "default"}],
  }}, project).id);
  author.publishProcess(empty, project);
  const blank = author.startProcess(empty, {input, resultDestination: "artifacts"}, project)!;
  assert.deepEqual(reader.listRunArtifacts(String(blank.runId)), []);
}
