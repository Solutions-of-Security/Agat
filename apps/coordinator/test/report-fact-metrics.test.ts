import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { PRODUCT_USAGE_SCHEMA } from "../src/product-usage.js";
import { reportFactCounts, type ObservedDecision } from "../src/report-fact-metrics.js";

const time = "2026-03-04T12:00:00.000Z", sha = "1".repeat(64);
const empty = {noErrorFound:0, errorFound:0, inconclusive:0, unassessed:0, unknown:0};

function setup(t: TestContext) {
  const db = Object.assign(new DatabaseSync(":memory:"), {dialect: "sqlite" as const});
  t.after(() => db.close());
  // No decision reason, reviewer, or other text is available to this read.
  db.exec(`CREATE TABLE business_report_decisions (id TEXT PRIMARY KEY, project_id TEXT, run_id TEXT, artifact_id TEXT,
    artifact_sha256 TEXT, decision TEXT, revision INTEGER, created_at TEXT, binding_json TEXT);
    CREATE TABLE artifacts (id TEXT PRIMARY KEY, run_id TEXT, project_id TEXT, sha256 TEXT, stage_id TEXT);
    CREATE TABLE process_instances (id TEXT PRIMARY KEY, run_id TEXT UNIQUE);
    BEGIN`);
  function add(version: number, factCheck?: unknown): ObservedDecision {
    const runId=randomUUID(), artifactId=randomUUID(), decisionId=randomUUID(), processId=randomUUID();
    const binding = {runId, artifactId, sourceSha256:sha, stageId:randomUUID(), processInstanceId:randomUUID(),
      processId, processVersion:1, graphSha256:sha, inputSha256:sha, schemaSha256:sha, factCheck};
    db.prepare("INSERT INTO artifacts VALUES (?, ?, 'default', ?, ?)").run(artifactId,runId,sha,binding.stageId);
    db.prepare("INSERT INTO process_instances VALUES (?, ?)").run(binding.processInstanceId,runId);
    db.prepare("INSERT INTO business_report_decisions VALUES (?, 'default', ?, ?, ?, 'accepted', 1, ?, ?)")
      .run(decisionId,runId,artifactId,sha,time,JSON.stringify(binding));
    return {schemaVersion:PRODUCT_USAGE_SCHEMA, name:"outcome_recorded", source:"server", eventId:randomUUID(),
      projectId:"default", taskId:randomUUID(), participantKey:null, scenario:"internal_report", sample:"test", cohortId:null,
      occurredAt:time, recordedAt:time, execution:{kind:"unknown",requestedModelSetSha256:null},
      definition:{packId:"internal-report",packVersion:version,processId,processVersion:1,graphSha256:sha},
      data:{runId,artifactId,decisionId,revision:1,decision:"accepted"}};
  }
  return {db,add};
}

test("reviewed tasks use bounded batches and keep the legacy, missing and inconclusive buckets separate", t => {
  const {db,add}=setup(t);
  const decisions = Array.from({length:201}, () => add(2,"no_error_found"));
  decisions.push(add(3),add(3,"inconclusive"),add(3,"error_found"),add(3,null));
  const counts = reportFactCounts(db,"default",[{version:2,reviewed:201},{version:3,reviewed:4},{version:4,reviewed:0}],decisions);
  assert.deepEqual(counts.get(2),{...empty,noErrorFound:201});
  assert.deepEqual(counts.get(3),{...empty,errorFound:1,inconclusive:1,unassessed:1,unknown:1});
  assert.deepEqual(counts.get(4),empty);
});

test("unreadable or mismatched receipts never assert an assessment", t => {
  const {db,add}=setup(t);
  const event=add(2,"no_error_found"), versions=[{version:2,reviewed:1}];
  const read = (item=event,project="default") => reportFactCounts(db,project,versions,[item]).get(2);
  const missing = {...empty,unknown:1};
  assert.deepEqual(read(),{...empty,noErrorFound:1});
  assert.deepEqual(read({...event,projectId:"other"},"other"),missing);
  assert.deepEqual(read({...event,occurredAt:"2026-03-04T12:00:00.001Z"}),missing);
  for (const patch of [{decisionId:randomUUID()},{revision:2},{runId:randomUUID()},{artifactId:randomUUID()},{decision:"rework_requested" as const}]) {
    assert.deepEqual(read({...event,data:{...event.data,...patch}}),missing);
  }
  for (const patch of [{processId:randomUUID()},{processVersion:2},{graphSha256:"2".repeat(64)}]) {
    assert.deepEqual(read({...event,definition:{...event.definition,...patch}}),missing);
  }
  const raw=String(db.prepare("SELECT binding_json FROM business_report_decisions").get()!.binding_json);
  for (const damaged of ["{","{}",raw.replace(sha,"2".repeat(64)),raw+" ".repeat(4096),
    ...[{stageId:" "},{processInstanceId:"x"},{stageId:randomUUID()},{processInstanceId:randomUUID()},{unexpected:true}]
      .map(patch => JSON.stringify({...JSON.parse(raw),...patch})),
    raw.replace("{", '{"factCheck":"error_found",')]) {
    db.prepare("UPDATE business_report_decisions SET binding_json=?").run(damaged);
    assert.deepEqual(read(),missing);
  }
  db.exec("DROP TABLE business_report_decisions");
  assert.deepEqual(read(),missing);
  assert.equal(db.prepare("SELECT 1 AS ok").get()!.ok,1);
  db.exec("COMMIT");
});
