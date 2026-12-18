import assert from "node:assert/strict";
import test from "node:test";
import {activeRunStage, approvalGuidance, pendingRunApproval, stageTitleWithAgent, lastCompletedStage, retainResultMarkers} from "../src/runProgress.ts";
import type {Approval, Overview, Run} from "../src/types.ts";

const run = {
  id: "r", process: {version: 2}, status: "running",
  stages: [
    {id: "pending", status: "queued"}, {id: "wait", status: "waiting_external"},
    {id: "human", status: "waiting_approval"}, {id: "active", status: "running"},
    {id: "new", status: "queued"}, {id: "undo", status: "queued", kind: "compensation"},
  ],
} as Run;
const approval = {kind: "stage", mode: "input", stageId: "human", runId: "r"} as Approval;

test("a process describes its active branch, queued reason or compensation", () => {
  assert.equal(activeRunStage(run)?.id, "active");
  assert.equal(activeRunStage({...run, status: "queued", queueHint: {stageId: "new", reason: "model_missing"}})?.id, "new");
  assert.equal(activeRunStage({...run, status: "waiting_approval"})?.id, "human");
  assert.equal(activeRunStage({...run, status: "waiting_external"})?.id, "wait");
  assert.equal(activeRunStage({...run, status: "compensating"})?.id, "undo");
  assert.equal(activeRunStage({...run, stages: []}), undefined);
});

test("a pending request is tied to the run, live stage and request type, including a parallel branch", () => {
  assert.equal(pendingRunApproval(run, approval), approval);
  assert.match(approvalGuidance(approval, false), /с правом согласования/);
  assert.match(approvalGuidance(approval, true), /данные от человека/);
  assert.equal(pendingRunApproval(run, {...approval, runId: "other"}), null);
  assert.equal(pendingRunApproval(run, {...approval, stageId: "active"}), null);
  assert.equal(pendingRunApproval({...run, status: "cancelled"}, approval), null);
  assert.equal(pendingRunApproval({...run, stages: []}, approval), null);
  const tool = {kind: "mcp_tool", runId: run.id, stageId: "active"} as Approval;
  assert.equal(pendingRunApproval(run, tool), tool);
  assert.equal(pendingRunApproval(run, {...tool, stageId: "human"}), null);
});

test("run labels retain the executing agent but omit the internal placeholder for human steps", () => {
  const stage = {agent: {name: "Редактор"}, kind: "agent", processNodeName: "Проверка"} as Run["stages"][number];
  assert.equal(stageTitleWithAgent(stage), "Проверка · Редактор");
  assert.equal(stageTitleWithAgent({...stage, processNodeName: "Редактор"}), "Редактор");
  assert.equal(stageTitleWithAgent({...stage, kind: "approval"}), "Проверка");
  const {processNodeName: _name, ...legacy} = stage;
  assert.equal(stageTitleWithAgent(legacy), "Редактор");
});

test("simultaneous approvals follow the chosen request and completed branches follow finishing time", () => {
  const stages = ["first", "second"].map((id, position) =>
    ({id, position, status: "waiting_approval"} as Run["stages"][number]));
  const parallel = {...run, status: "waiting_approval" as const, stages};
  assert.equal(activeRunStage(parallel, {...approval, stageId: "second"})?.id, "second");
  const completed = stages.map((s, i) => ({...s, status: "completed" as const, completedAt: `2026-12-18T00:00:0${2-i}Z`}));
  assert.equal(lastCompletedStage(completed)?.id, "first");
  assert.equal(lastCompletedStage(completed.map(s => ({...s, completedAt: null})))?.id, "second");
});

test("a legacy refresh retains only a matching completed result marker, never its text or access", () => {
  const process = {name: "test", instanceId: "i", processId: "p", version: 1};
  const item = {...run, status: "completed", process} as Run;
  const overview = (row: Run, project = "alpha") => ({runs: [row], project: {id: project}} as Overview);
  const previous = overview({...item, process: {...process, result: {source: "instance", text: "private"}}});
  const next = overview({...item, name: "New name"});
  const kept = retainResultMarkers(previous, next);
  assert.deepEqual(kept.runs[0]!.process?.result, {source: "instance"});
  assert.equal(kept.runs[0]!.name, "New name");
  assert.equal(next.runs[0]!.process?.result, undefined);
  for (const different of [
    overview(item, "beta"), overview({...item, id: "x"}), overview({...item, status: "running"}),
    overview({...item, process: {...process, processId: "other"}}),
    overview({...item, process: {...process, instanceId: "other"}}),
    overview({...item, process: {...process, version: 2}}),
  ]) assert.deepEqual(retainResultMarkers(previous, different), different);
});
