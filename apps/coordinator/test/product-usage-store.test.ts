import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { AuthContext } from "../src/auth.js";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { observeReportStart, readUsageMetrics, reportParticipant, reportSubmitted, reportUsageStart, reportOpeningEnabled, reportUsageEnabled } from "../src/product-usage-store.js";
import { reportTaskOrigin, startReportTask } from "../src/business-report-pilot.js";

const pack = getInternalReportPack(2);
const actor = (subject: string): AuthContext & { projectId: string } => ({
  subject, username: subject, local: true, principalKind: "user", projectId: "default",
  email: null, roles: new Set(["operator"]), projectIds: new Set(["default"]),
});
const begin = () => ({ requestId: randomUUID(), manifestSha256: pack.manifestSha256, entryPoint: "pack" });
const key = randomUUID();
const alice = actor("alice"), bob = actor("bob");
function fixture(callback: (store: AgatStore) => void) {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const env = { AGAT_REPORT_PILOT_KEY: key, AGAT_REPORT_USAGE_SAMPLE: "real", AGAT_REPORT_USAGE_PROJECT: "default",
    AGAT_REPORT_USAGE_COHORT_ID: randomUUID(), AGAT_REPORT_USAGE_PARTICIPANTS: '["local:bob","local:alice"]' };
  const previous = Object.keys(env).map(k => [k, process.env[k]] as const);
  try {
    Object.assign(process.env, env);
    callback(store);
  } finally {
    store.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
function install(store: AgatStore) {
  const collection = String(store.createKnowledgeCollection({ name: "Example", embeddingModel: pack.defaults.embeddingModel }).id);
  store.ingestKnowledgeDocument(collection, { name: "Counts", content: "Synthetic counts, July 100 and August 120 requests" });
  return store.installProcessPack(pack.id, { version: 2, manifestSha256: pack.manifestSha256,
    model: pack.defaults.model, knowledgeCollectionIds: [collection] }).installation!;
}
const events = (store: AgatStore) => store.db.prepare("SELECT event_json FROM product_usage_events").all()
  .map(row => JSON.parse(String(row.event_json)));

test("only explicit project, cohort and verified individual enrollments supply real starts", () => fixture(store => {
  const request = begin();
  assert.equal(reportUsageEnabled(actor("outside")), false);
  assert.equal(reportOpeningEnabled("default"), true);
  assert.equal(reportOpeningEnabled("foreign"), false);
  for (const user of [actor("other"), { ...alice, principalKind: "service" as const }, { ...alice, principalKind: undefined },
    { ...alice, local: false }, { ...alice, projectId: "foreign" }]) {
    assert.deepEqual(observeReportStart(store, user, request), { recorded: false });
  }
  for (const [field, malformed] of [["AGAT_REPORT_USAGE_COHORT_ID", "invalid"], ["AGAT_REPORT_PILOT_KEY", "short"],
    ["AGAT_REPORT_USAGE_PARTICIPANTS", "invalid"], ["AGAT_REPORT_USAGE_SAMPLE", "typo"],
    ["AGAT_REPORT_USAGE_PARTICIPANTS", '["local:   ","local:alice"]'],
    ["AGAT_REPORT_USAGE_PARTICIPANTS", JSON.stringify(["oidc:" + "a".repeat(4092), "local:alice"])]] as const) {
    const saved = process.env[field]!;
    process.env[field] = malformed;
    assert.deepEqual(observeReportStart(store, alice, request), { recorded: false });
    process.env[field] = saved;
  }
  assert.equal(events(store).length, 0);
  assert.throws(() => store.atomic(() => { observeReportStart(store, alice, request); throw new Error("rollback"); }), /rollback/);
  assert.equal(events(store).length, 0);
  for (const user of [alice, bob, alice]) assert.deepEqual(observeReportStart(store, user, request), { recorded: true });
  assert.equal(new Set(events(store).map(e => e.taskId)).size, 2);
  assert.equal(new Set(events(store).map(e => e.participantKey)).size, 2);
  assert.throws(() => store.db.prepare("UPDATE product_usage_events SET name=name").run(), /append-only/);
  assert.throws(() => store.db.prepare("DELETE FROM product_usage_events").run(), /append-only/);
  const end = new Date().toISOString();
  const params = new URLSearchParams({ from: "2020-01-01T00:00:00.000Z", to: end, asOf: end, sample: "real",
    cohortId: process.env.AGAT_REPORT_USAGE_COHORT_ID!, timeZone: "UTC" });
  assert.equal(readUsageMetrics(store, "foreign", params).funnel.started, 0);
  params.append("sample", "demo");
  assert.throws(() => readUsageMetrics(store, "default", params), /параметры/);
}));

test("reopening a database under a different sample, cohort or roster cannot extend real observations", () => fixture(store => {
  const active = install(store);
  process.env.AGAT_REPORT_USAGE_COHORT_ID = randomUUID().replace(/^(........-....-)4/, "$18");
  const first = begin(), second = begin();
  assert.deepEqual(observeReportStart(store, alice, first), { recorded: true });
  assert.deepEqual(observeReportStart(store, alice, second), { recorded: true });
  const submit = (requestId: string) => startReportTask(store, active.processId, alice, { requestId,
    manifestSha256: pack.manifestSha256, input: pack.sample.input, startMode: "queue" },
    { runtime: { mode: "database", connected: true } }, key);
  const receipt = submit(first.requestId);
  assert.equal(events(store).length, 3);
  const cohort = process.env.AGAT_REPORT_USAGE_COHORT_ID;
  process.env.AGAT_REPORT_USAGE_COHORT_ID = randomUUID();
  assert.throws(() => observeReportStart(store, alice, first), /другим действием/);
  assert.equal(reportUsageStart(store, alice, first.requestId, 2), null);
  process.env.AGAT_REPORT_USAGE_COHORT_ID = cohort;
  process.env.AGAT_REPORT_USAGE_PARTICIPANTS = '["local:bob"]';
  assert.equal(reportUsageStart(store, alice, first.requestId, 2), null);
  store.cancelRun(receipt.runId);
  process.env.AGAT_REPORT_USAGE_SAMPLE = "demo";
  assert.throws(() => observeReportStart(store, alice, second), /другим действием/);
  const later = submit(second.requestId);
  store.cancelRun(later.runId);
  store.replayProcessInstance(receipt.instanceId, { mode: "safe" });
  assert.equal(events(store).length, 3);
}));

test("a missing original never enrolls the person submitting a correction", () => fixture(store => {
  const active = install(store);
  const instance = store.startProcess(active.processId, { input: pack.sample.input, startMode: "queue" })!;
  const original = randomUUID(), taskId = randomUUID(), request = begin();
  process.env.AGAT_REPORT_USAGE_PARTICIPANTS = '["local:bob"]';
  assert.deepEqual(observeReportStart(store, alice, request), { recorded: false });
  reportSubmitted(store, bob, randomUUID(), active, taskId, String(instance.runId), null, original);
  assert.equal(events(store).length, 0);
}));

test("process replay inherits the task and records the real terminal status only once", () => fixture(store => {
  const active = install(store);
  const request = begin();
  observeReportStart(store, alice, request);
  const started = reportUsageStart(store, alice, request.requestId, 2)!;
  const receipt = startReportTask(store, active.processId, alice, { requestId: request.requestId,
    manifestSha256: pack.manifestSha256, input: pack.sample.input, startMode: "queue" },
    { runtime: { mode: "database", connected: true } }, key);
  assert.equal(receipt.taskId, started.taskId);
  store.cancelRun(receipt.runId);
  const child = store.replayProcessInstance(receipt.instanceId, { mode: "safe" })!;
  store.cancelRun(String(child.runId));
  const facts = events(store);
  assert.equal(facts.length, 5);
  assert.equal(facts.find(e => e.name === "run_submitted" && e.data.runId === child.runId).data.replayOfRunId, receipt.runId);
  assert.equal(facts.filter(e => e.name === "run_completed" && e.data.status === "cancelled").length, 2);
  for (const fact of facts) {
    assert.equal(fact.taskId, receipt.taskId);
    assert.equal(fact.participantKey, reportParticipant(alice, Buffer.from(key)));
  }
  delete process.env.AGAT_REPORT_USAGE_SAMPLE;
  const next = store.replayProcessInstance(String(child.id), { mode: "safe" })!;
  assert.equal(reportTaskOrigin(store, "default", String(next.runId))?.task_id, receipt.taskId);
  assert.equal(reportTaskOrigin(store, "default", String(next.runId))?.participant_key, started.participantKey);
  assert.equal(reportTaskOrigin(store, "foreign", String(next.runId)), undefined);
}));

test("failure in observation storage does not roll back the task receipt or run", () => fixture(store => {
  const active = install(store);
  const request = begin();
  observeReportStart(store, alice, request);
  store.db.exec(`CREATE TRIGGER fail_usage BEFORE INSERT ON product_usage_events
    BEGIN SELECT RAISE(ABORT, 'synthetic write error'); END;`);
  const receipt = startReportTask(store, active.processId, alice, { requestId: request.requestId,
    manifestSha256: pack.manifestSha256, input: pack.sample.input, startMode: "queue" },
    { runtime: { mode: "database", connected: true } }, key);
  assert.equal(receipt.created, true);
  assert.equal(store.getRun(receipt.runId)?.status, "queued");
  assert.equal(events(store).length, 1);
  assert.equal(store.db.prepare("SELECT run_id FROM report_pilot_runs").get()?.run_id, receipt.runId);
}));

for (const change of ["keep","disable","sample","roster","cohort"] as const) {
  test("report operations respect collection at completion: " + change, () => fixture(store => {
    store.updateModelRouterPolicy({enabled:false});
    const installed=install(store), request=begin();
    const cohortId=process.env.AGAT_REPORT_USAGE_COHORT_ID!;
    const embeddingModel=pack.defaults.embeddingModel;
    const node=store.registerNode({name:"Example",platform:"test",models:[installed.model],embeddingModels:[embeddingModel]}).id;
    for (let job=store.leaseKnowledgeEmbedding(node); job; job=store.leaseKnowledgeEmbedding(node)) {
      store.completeKnowledgeEmbedding(node,job.leaseId,job.chunks.map(chunk=>({chunkId:chunk.id,embedding:[1,0]})));
    }
    assert.deepEqual(observeReportStart(store,alice,request),{recorded:true});
    const receipt=startReportTask(store,installed.processId,alice,{requestId:request.requestId,
      manifestSha256:pack.manifestSha256,input:pack.sample.input,startMode:"queue"},
      {runtime:{mode:"database",connected:true}},key);
    for (const role of pack.roles) {
      const lease=store.leaseNext(node)!;
      const source=store.searchKnowledge(node,lease.leaseId,{queries:[{
        collectionIds:installed.knowledgeCollectionIds,embeddingModel,vector:[1,0]}]}).hits[0]!;
      store.completeLease(node,lease.leaseId,role.id!=="reviewer"?"draft":JSON.stringify({
        schemaVersion:"business-report.v1",status:"ready",summary:"Synthetic report",
        claims:[{id:"volume",text:"100",sourceRefs:[source.marker]}],calculations:[],artifactRefs:[],limitations:[],
      }));
    }
    const read=()=>readUsageMetrics(store,"default",new URLSearchParams({
      sample:"real",cohortId,from:"2020-01-01T00:00:00.000Z",to:"now",asOf:"now",timeZone:"UTC",
    })).packOutcomes.versions[0]!.operations!;
    const pending=read();
    assert.equal(pending.attempts,1);
    assert.equal(pending.checks.unknown,1);
    if (change==="disable") delete process.env.AGAT_REPORT_USAGE_SAMPLE;
    if (change==="sample") process.env.AGAT_REPORT_USAGE_SAMPLE="demo";
    if (change==="roster") process.env.AGAT_REPORT_USAGE_PARTICIPANTS='["local:bob"]';
    if (change==="cohort") process.env.AGAT_REPORT_USAGE_COHORT_ID=randomUUID();
    const stage=store.db.prepare("SELECT id FROM stages WHERE run_id=? AND status='waiting_approval'").get(receipt.runId)!;
    store.decideApproval(String(stage.id),false);
    assert.equal(store.getRun(receipt.runId)!.status,"cancelled");
    if (change==="keep") {
      assert.equal(read().checks.validated,1);
      assert.equal(read().approvals.rejected,1);
      delete process.env.AGAT_REPORT_USAGE_SAMPLE;
      assert.equal(read().approvals.rejected,1);
    } else {
      assert.deepEqual(read(),pending);
      process.env.AGAT_REPORT_USAGE_SAMPLE="real";
      process.env.AGAT_REPORT_USAGE_COHORT_ID=cohortId;
      process.env.AGAT_REPORT_USAGE_PARTICIPANTS='["local:alice"]';
      assert.deepEqual(read(),pending);
    }
  }));
}
