import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {getInternalReportPack} from "../src/process-packs.js";
import {collectionSettings, generationSettings} from "./report-comparison-pilot.js";
import {comparisonCases, requestFor, sha} from "../../../scripts/lib/report-comparison-cases.js";
import {compareReports} from "../../../scripts/lib/report-comparison-summary.js";
import {driver, workflowHash, version} from "../../../scripts/lib/report-comparison-n8n.js";
import {image} from "../../../scripts/lib/report-comparison-workflow.js";

type Row = Record<string, unknown>;
const {tasks, sourceSha256, casesSha256, planSha256} = comparisonCases();
const log = (rows: Row[]) => rows.map(row => JSON.stringify(row)).join("\n");
const fixture = (agat: boolean) => {
  const profile = agat ? sha("trial") : workflowHash;
  const header = {suite:agat ? "comparison" : "comparison-n8n", attemptsPerCase:3, humanReview:false,
    sourceSha256, casesSha256, planSha256, setupMs:321,
    ...(agat ? {collectionSettings, generationSettings, profile:getInternalReportPack(4).manifestSha256,
      inventoryBefore:["qwen3:8b","embeddinggemma:latest"].map(name => ({name,digest:sha(name)}))}
      : {version, image, driver:sha(driver), profile})};
  const rows: Row[] = [header];
  for (let trial = 1; trial <= 3; trial++) {
    for (const task of tasks) {
      const result = task.expected;
      const answer = result ? {status:"ready", cells:task.cells, operation:result[0],
        operands:result.slice(1,3), result:result[3]} : {status:"insufficient"};
      rows.push({id:task.id, trial, inputSha256:sha(requestFor(task)), requestId:randomUUID(), elapsedMs:rows.length,
        profile, passed:true, answer, ...(agat ? {runId:randomUUID(), trajectory:true, matched:true, verifiedSources:true,
          activeContext:16384, usage:{modelCalls:1, toolCalls:0, modelDurationMs:1, inputTokens:32, outputTokens:23}, outputSha256:sha(JSON.stringify(answer)),
          ...(result ? {status:"waiting_approval", finalStatus:"completed", waiting:true, tableCells:task.cells, codes:[]}
            : {status:"failed", finalStatus:"failed", waiting:false, codes:["insufficient_evidence"]})}
          : {runId:String(rows.length), status:"success"})});
    }
  }
  rows.push({completedSeries:planSha256, failures:0, profiles:[profile]});
  return rows;
};

test("all-three, any, individual attempts and paired counts keep the same denominators after failures", () => {
  const a = fixture(true), b = fixture(false);
  for (const i of [1, 9]) {
    Object.assign(a[i]!, {passed:false, status:"failed", finalStatus:"failed", waiting:false, codes:["table_citation_mismatch"], answer:null});
    delete a[i]!.tableCells;
  }
  for (const i of [1, 2, 42, 82]) {
    Object.assign(b[i]!, {passed:false, status:"timeout", elapsedMs:300000, answer:null});
    delete b[i]!.runId;
  }
  a.at(-1)!.failures = 2;
  b.at(-1)!.failures = 4;
  const result = compareReports("runner\n# " + log(a).replaceAll("\n", "\n# ") + "\nexit", log(b));
  assert.deepEqual(result.agat.total, {tasks:40, all:38, any:40, correct:118, attempts:120});
  assert.deepEqual(result.n8n.total, {tasks:40, all:38, any:39, correct:116, attempts:120});
  assert.deepEqual(result.agat.missing, {tasks:8, all:7, any:8, correct:23, attempts:24});
  assert.equal(result.agat.calculation.all, 31);
  assert.equal(result.agat.medianMs, 60);
  assert.equal(result.agat.p95Ms, 114);
  assert.equal(result.agat.reportedGenerationCalls, 120);
  assert.equal(result.costPerAccepted, null);
  assert.equal(result.accepted, null);
  assert.deepEqual(result.agat.failures, {table_citation_mismatch:2});
  assert.deepEqual(result.n8n.failures, {timeout:4});
  assert.equal(result.paired.both.length, 37);
  assert.deepEqual(result.paired.onlyAgat, ["case-102"]);
  assert.deepEqual(result.paired.onlyN8n, ["case-109"]);
  assert.deepEqual(result.paired.neither, ["case-101"]);
});

test("a partial, reordered, duplicated or edited run cannot be reported as a complete pair", () => {
  const a = fixture(true), b = fixture(false);
  const full = [log(a),log(b)] as const;
  assert.equal(compareReports(...full).paired.both.length, 40);
  for (const side of [0,1]) {
    const rows = side === 0 ? a : b;
    function reject(list: Row[]) {
      assert.throws(() => side === 0 ? compareReports(log(list),full[1]) : compareReports(full[0],log(list)));
    }
    reject(rows.slice(0, -1));
    reject(rows.concat(rows));
    reject([rows[0]!,rows[2]!,rows[1]!,...rows.slice(3)]);
    for (const [index, overrides] of [
      [0, {planSha256:sha("drift")}], [0, {sourceSha256:sha("drift")}], [0, {humanReview:true}],
      [1, {passed:false}], [1, {elapsedMs:-1}], [1, {answer:{status:"insufficient"}}],
      [9, {answer:{status:"insufficient", result:0}}], [41, {trial:1}], [41, {requestId:rows[1]!.requestId}],
      [41, {runId:rows[1]!.runId}], [119, {inputSha256:rows[1]!.inputSha256}], [120, {profile:sha("drift")}],
      [121, {failures:1}],
    ] as const) {
      reject(rows.map((r, i) => i === index ? {...r, ...overrides} : r));
    }
  }
  for (const fields of [{trajectory:false},{matched:false},{activeContext:8192},{verifiedSources:false},
    {waiting:false},{usage:{toolCalls:1,modelCalls:1}},{tableCells:["C1","C2"]},{codes:["insufficient_evidence"]}]) {
    assert.throws(() => compareReports(log(a.map((r,i) => i === 1 ? {...r,...fields} : r)), full[1]));
  }
  assert.throws(() => compareReports(full[0], full[1].replace('"result":99', '"result":99.000000000000001')));
  assert.throws(() => compareReports(full[0].replace('"name":"qwen3:8b"','"name":"qwen3:8b","raw":"extra"'),full[1]));
  assert.throws(() => compareReports(full[0].replace('"trial":1', '"trial":2,"trial":1'), full[1]));
});

test("missing or contradictory evidence never counts as a valid answer or inflates usage", () => {
  const a = fixture(true), full = log(fixture(false));
  const changed = (index: number, update: Row) => log(a.map((row,i) => i === index ? {...row, ...update} : row));
  for (const patch of [{traceUnavailable:true}, {noReceipt:true}, {contextLimit:{}}, {schemaIssue:{path:"$",rule:"type"}}]) {
    for (const index of [1,9]) assert.throws(() => compareReports(changed(index, patch),full));
  }
  const before = a[1]!;
  a[1] = {id:before.id, trial:1, inputSha256:before.inputSha256, requestId:before.requestId, elapsedMs:33,
    stop:"start_unavailable", status:"unavailable", passed:false, answer:null};
  a.at(-1)!.failures = 1;
  const report = compareReports(log(a),full);
  assert.equal(report.agat.reportedGenerationCalls, null);
  assert.deepEqual(report.agat.failures, {start_unavailable:1});
  assert.equal(report.agat.total.correct, 119);
  for (const extra of [{profile:sha("other")}, {usage:{modelCalls:900,toolCalls:3}}, {traceUnavailable:true}, {matched:true}]) {
    assert.throws(() => compareReports(changed(1, extra),full));
  }
  a[1] = {...before, answer:null, passed:false};
  for (const [key, value, reason] of [["elapsedMs",300001,"timeout"],["activeContext",null,"context_unverified"],
    ["matched",false,"receipt_mismatch"],["verifiedSources",false,"sources_unverified"]] as const) {
    const result = compareReports(changed(1,{[key]:value}),full);
    assert.deepEqual(result.agat.failures, {[reason]:1});
  }
  for (const key of ["waiting","finalStatus","trajectory","matched","verifiedSources"]) {
    assert.throws(() => compareReports(changed(1, {[key]:undefined}),full));
  }
});

test("the JSONL runner has no framing messages and diagnostic output cannot interrupt the Agat records", () => {
  const a = log(fixture(true)), b = log(fixture(false));
  for (const extra of ['ERROR {"id":"another"}', '[{"id":"extra"}]', '"id": "hidden"']) {
    assert.throws(() => compareReports(a, extra + "\n" + b));
    assert.throws(() => compareReports(a, b + "\n" + extra));
    const [header,...attempts] = a.split("\n");
    assert.throws(() => compareReports([header,extra,...attempts].join("\n"), b));
  }
});

test("a complete Agat series requires a trace and diagnoses only known worker or schema failures", () => {
  const rows = fixture(true), b = log(fixture(false));
  const first = rows[1]!;
  const missing = {...first, passed:false, status:"failed", waiting:false, finalStatus:"failed", answer:null, matched:false,
    codes:[], noReceipt:true, outputSha256:undefined, tableCells:undefined};
  rows.at(-1)!.failures = 1;
  const from = (row: Row) => compareReports(log(rows.map((v,i) => i === 1 ? row : v)), b);
  assert.deepEqual(from({...missing,contextLimit:"model_output"}).agat.failures, {context_limit:1});
  for (const patch of [{contextLimit:"a2a_input"}, {contextLimit:{}}, {finalStatus:"unknown"}])
    assert.throws(() => from({...missing, ...patch}));
  const invalid = {...first, codes:["schema_invalid"], passed:false, answer:null, status:"failed",
    finalStatus:"failed", waiting:false, tableCells:undefined};
  assert.deepEqual(from({...invalid, schemaIssue:{path:"/claims/0/text",rule:"type"}}).agat.failures, {schema_invalid:1});
  for (const schemaIssue of [null,{path:"/madeUp",rule:"type"},{path:"/summary",rule:"invalidRule"}])
    assert.throws(() => from({...invalid, schemaIssue}));
  assert.throws(() => from({...invalid, codes:["insufficient_evidence"], tableCells:["C2","C3"]}));
  assert.throws(() => from({...invalid, codes:["source_scope_unconfirmed"]}));
  const absent = rows.map((v, i) => i > 0 && i <= 120 ? {id:v.id, trial:v.trial, inputSha256:v.inputSha256, requestId:v.requestId,
    elapsedMs:1, answer:null, status:"unavailable", passed:false, stop:"start_unavailable"} : v);
  absent.at(-1)!.failures = 120;
  assert.throws(() => compareReports(log(absent), b), /No trace/);
  const extra = fixture(true);
  extra.at(-1)!.humanReview = true;
  assert.throws(() => compareReports(log(extra), b));
});

test("a missing answer cannot hide a verified refusal or contradictory validation metadata", () => {
  const a = fixture(true), b = log(fixture(false));
  a.at(-1)!.failures = 1;
  const from = (i:number,patch:Row) => compareReports(log(a.map((row,n) => i === n
    ? {...row,answer:null,passed:false,...patch} : row)),b);
  const refusal = a.findIndex(row => (row.answer as Row | undefined)?.status === "insufficient");
  assert.ok(refusal > 0);
  for (const patch of [{}, {codes:["not_a_receipt"]}, {codes:["table_citation_mismatch","calculation_mismatch"]},
    {waiting:true}, {finalStatus:"completed"}, {status:"waiting_approval", waiting:true, codes:["table_citation_mismatch"]}]) {
    assert.throws(() => from(refusal,patch));
  }
  for (const patch of [{stop:"wait_timeout"}, {elapsedMs:300001}, {verifiedSources:false}, {usage:{...a[refusal]!.usage as Row,modelCalls:null}},
    {matched:false, status:"waiting_approval", waiting:true, finalStatus:"completed"}]) {
    assert.equal(from(refusal,patch).agat.total.correct,119);
  }
  assert.throws(() => from(1,{tableCells:undefined}));
  assert.throws(() => from(1,{waiting:false}));
  assert.throws(() => from(1,{finalStatus:"failed"}));
  assert.equal(from(1,{}).agat.total.correct,119);
});

test("totals for a verified table series reject overflow without rounding the call count",()=>{
  const rows = fixture(true), other = log(fixture(false));
  const counter = rows[1]!.usage as Row;
  counter.modelCalls = Number.MAX_SAFE_INTEGER - 119;
  assert.equal(compareReports(log(rows),other).agat.reportedGenerationCalls,Number.MAX_SAFE_INTEGER);
  counter.modelCalls = Number.MAX_SAFE_INTEGER - 118;
  assert.throws(()=>compareReports(log(rows),other),/Unsafe call total/);
});
