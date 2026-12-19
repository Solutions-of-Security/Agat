import assert from "node:assert/strict";
import {test} from "node:test";
import {comparisonCases, protocol, sha} from "../../../scripts/lib/report-comparison-cases.js";
import {exactAnswer} from "../../../scripts/lib/report-comparison-answer.js";
import {observedAnswer, type Observation} from "./report-comparison-pilot.js";

const {tasks} = comparisonCases();
const ready = tasks[0]!;
const missing = tasks.find(task => !task.expected)!;
const [operation, a, b, result] = ready.expected!;
const operands = [a, b];

function event(refusal = false): Observation {
  const output = JSON.stringify({schemaVersion: "business-report.v1", status: refusal ? "insufficient" : "ready",
    claims: refusal ? [] : [{id:"a", text:"Заявки", sourceRefs:["K1"]}],
    calculations: refusal ? [] : [{id:"c", operation, operands, result, sourceRefs:["K1"]}],
    artifactRefs: [], summary:"Проверка", limitations:["Одно подразделение"]});
  return {status: refusal ? "failed" : "waiting_approval", finalStatus: refusal ? "failed" : "completed",
    waiting: !refusal, matched: true, trajectory: true, verifiedSources: true, output, modelCalls: 1, toolCalls: 0,
    activeContext: 16384, elapsedMs: 1452, check: {contract:"business-report.v1", schemaSha256:"a".repeat(64),
      outputSha256: sha(output), status: refusal ? "review_required" : "validated", factualClaims:"human_review_required",
      ...(refusal ? {codes:["insufficient_evidence"]} : {codes:[], tableCells:[...ready.cells!] as [string, string]})}};
}

test("both systems need exact cells, operation, ordered operands and result, even within the usual numeric tolerance", () => {
  const observed = observedAnswer(event());
  assert.ok(observed && observed.status === "ready");
  assert.equal(exactAnswer(ready, observed), true);
  assert.equal(exactAnswer(missing, observed), false);
  for (const change of [{result: result + 1e-10}, {result: String(result)}, {operation: "ratio"}, {operands: [b, a]},
    {cells: [...ready.cells!].reverse()}, {cells: ["C2", "C71"]}, {cells: []}, {other: 0}]) {
    assert.equal(exactAnswer(ready, {...observed, ...change}), false);
  }
});

test("only a confirmed explicit refusal counts for absent data", () => {
  const o = event(true);
  const observed = observedAnswer(o);
  assert.equal(exactAnswer(missing, observed), true);
  assert.equal(exactAnswer(ready, observed), false);
  for (const reply of [null, undefined, {}, {status: "insufficient", result: 0}, {status: "unsupported"}]) {
    assert.equal(exactAnswer(missing, reply), false);
  }
  for (const change of [{codes:[]}, {codes:["table_evidence_missing"]}, {codes:["insufficient_evidence","schema_invalid"]}])
    assert.equal(observedAnswer({...o, check:{...o.check, ...change}}), null);
  const output = JSON.stringify({...JSON.parse(o.output), calculations:[{result: 0}]});
  assert.equal(observedAnswer({...o, output, check:{...o.check, outputSha256: sha(output)}}), null);
});

test("a correct model string cannot bypass receipt, execution, source or deadline checks", () => {
  for (const refusal of [true, false]) {
    const o = event(refusal);
    assert.ok(observedAnswer({...o, elapsedMs: protocol.timeoutMs}));
    for (const change of [{matched:false}, {trajectory:false}, {verifiedSources:false}, {activeContext:null},
      {activeContext:8192}, {modelCalls:null}, {modelCalls:0}, {toolCalls:null}, {toolCalls:1}, {waiting:!o.waiting},
      {elapsedMs:protocol.timeoutMs+1}, {elapsedMs:NaN}, {stop:"wait_timeout"}, {output:o.output+" "},
      {finalStatus:"running"}, {status:"completed"}]) {
      assert.equal(observedAnswer({...o, ...change}), null);
    }
  }
});

test("projection rejects decimal changes below one floating point step while accepting equivalent notation", () => {
  const receipt = event();
  for (const [field, alternate, pass] of [
    ['"result":99', '"result":99.000000000000001', false],
    ['"result":99', '"result":9.9000000000000001e1', false],
    ['"operands":[44,55]', '"operands":[44.000000000000001,55]', false],
    ['"result":99', '"result":0.9900E+02', true],
    ['"operands":[44,55]', '"operands":[4400e-2,55.00]', true],
  ] as const) {
    const output = receipt.output.replace(field, alternate);
    assert.notEqual(output, receipt.output);
    assert.deepEqual(JSON.parse(output), JSON.parse(receipt.output));
    const answer = observedAnswer({...receipt, output, check: {...receipt.check, outputSha256: sha(output)}});
    assert.equal(exactAnswer(ready, answer), pass);
  }
});
