import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AgatStore } from "../src/database.js";
import { packOutcomeAvailable } from "../src/process-pack-outcome.js";
import { goldenFixture, pack, sampleRun, target } from "./pack-golden-fixture.js";

function setup(t: TestContext) {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pack-outcome-"));
  const store = new AgatStore(":memory:", {seedDemo:false, artifactsDir});
  t.after(() => {store.close(); fs.rmSync(artifactsDir, {recursive:true, force:true});});
  const fixture = goldenFixture(store);
  const read = () => store.evaluatePackRelease(fixture.command);
  return { store, read, run:(options?:Parameters<typeof sampleRun>[2]) => sampleRun(store, fixture, options) };
}

test("a recorded example binds source events, current attempts, a human vote and the exact downloadable report", t => {
  const {store, run, read} = setup(t);
  const initial = read();
  assert.equal(initial.preview.outcome, null);
  assert.ok(initial.goldenSha256);
  const runId = run();
  const count = () => store.db.prepare("SELECT COUNT(*) AS n FROM events").get()!.n;
  const before = count();
  const result = read();
  assert.equal(initial.goldenSha256, result.goldenSha256);
  assert.equal(result.preview.candidateSha256, initial.preview.candidateSha256);
  assert.deepEqual(result.preview.blockers, []);
  const receipt = result.preview.outcome;
  assert.ok(receipt?.status === "recorded");
  assert.equal(receipt.runId, runId);
  assert.match(receipt.outcomeSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(store.previewPackRelease(target), result.preview);
  assert.equal(before, count());
  for (const secret of [pack.sample.input, pack.sample.expected, pack.defaults.model, pack.knowledge.documents[0]!.sourceUri]) {
    assert.ok(!JSON.stringify(result).includes(secret!));
  }
  assert.equal(packOutcomeAvailable(store, "default", receipt), true);
  assert.equal(packOutcomeAvailable(store, "other", receipt), false);
  const file = store.getArtifactDownload(receipt.artifactId)!;
  const content = fs.readFileSync(file.filePath);
  assert.ok(content.toString().includes(pack.sample.expected));
  fs.writeFileSync(file.filePath, Buffer.alloc(content.length, 32));
  assert.equal(packOutcomeAvailable(store, "default", receipt), false);
  assert.deepEqual(read().preview.outcome, receipt); // metadata preview has no file or object-store side effects
  fs.unlinkSync(file.filePath);
  assert.equal(packOutcomeAvailable(store, "default", receipt), false);
});

test("an unrelated later completion cannot silently reuse an earlier successful example", t => {
  const {run,read,store} = setup(t);
  const earlier = run();
  const original = read().preview.outcome;
  assert.ok(original?.status === "recorded");
  store.db.prepare("UPDATE process_instances SET completed_at = ? WHERE run_id=?").run("2000-01-01T00:00:00.000Z", earlier);
  const other = run({input: "Произвольная задача"});
  const next = read().preview;
  assert.ok(next.scenarioVerified);
  assert.deepEqual(next.blockers, ["example_outcome"]);
  assert.equal(next.outcome?.status, "run");
  store.db.prepare("UPDATE process_instances SET completed_at = ? WHERE run_id=?").run("2000-01-02T00:00:00.000Z", other);
  run();
  assert.notEqual(read().preview.outcome?.outcomeSha256, original.outcomeSha256);
  assert.equal(read().preview.outcome?.status, "recorded");
});

for (const [label, options, reason] of [
  ["fabricated references", {skipSearch:true}, "sources"],
  ["only one document", {citations:"[K1]"}, "sources"],
  ["unknown source", {citations:"[K1][K2][K50]"}, "sources"],
  ["no reported inference", {calls:0}, "worker"],
  ["another model", {model:"model-other"}, "worker"],
  ["other numbers", {answer:"Учебный отчёт за июль и август 2026. " + pack.sample.expected.replace("= 4 ч","= 8 ч")}, "report"],
  ["incorrect request counts", {answer:"Учебные данные за июль и август 2026. " + pack.sample.expected.replace("100 → 120","900 → 930")}, "report"],
  ["wrong unit", {answer:"Учебный отчёт за июль и август 2026. " + pack.sample.expected.replace("−3 п.п.","−3 процентных балла")}, "report"],
  ["contradictory claims", {answer:"Учебный отчёт за июль и август 2026. " + pack.sample.expected + " 360/120 = 2 ч"}, "report"],
] as const) test("a completed process does not establish the outcome with " + label, t => {
  const {run,read} = setup(t);
  run(options);
  const {preview, goldenSha256} = read();
  assert.ok(goldenSha256 && preview.scenarioVerified);
  assert.deepEqual(preview.blockers, ["example_outcome"]);
  assert.deepEqual(preview.outcome, {status:reason, outcomeSha256:null});
});

test("a rejected report cannot become release evidence", t => {
  const {run,read} = setup(t);
  run({reject:true});
  assert.equal(read().preview.outcome, null);
  assert.ok(read().preview.blockers.includes("scenario_unverified"));
});

test("missing or inconsistent records invalidate the receipt in the current snapshot", t => {
  const {store,run,read} = setup(t);
  const id = run();
  const expected = read().preview.outcome;
  assert.equal(expected?.status, "recorded");
  for (const sql of [
    "UPDATE process_instances SET replay_mode='exact' WHERE run_id=?",
    "UPDATE process_instances SET graph_json='{}' WHERE run_id=?",
    "UPDATE process_instances SET completed_at=NULL WHERE run_id=?",
    "DELETE FROM events WHERE run_id=? AND type='run.completed'",
    "DELETE FROM events WHERE run_id=? AND type='process.instance.completed'",
    "UPDATE stages SET stage_input='different' WHERE run_id=? AND process_node_id='analyst'",
    "UPDATE stages SET attempt=2 WHERE run_id=? AND process_node_id='researcher'",
    "UPDATE stages SET metrics_json='{}' WHERE run_id=? AND process_node_id='reviewer'",
    "UPDATE events SET data_json=json_remove(data_json,'$.metrics') WHERE run_id=? AND type='stage.completed'",
    "UPDATE events SET data_json=json_set(data_json,'$.metrics.modelCalls',9) WHERE run_id=? AND type='stage.completed'",
    "UPDATE knowledge_retrievals SET hits_json='[]' WHERE run_id=?",
    "UPDATE knowledge_retrievals SET queries_json='{}' WHERE run_id=?",
    "UPDATE events SET data_json='{}' WHERE run_id=? AND type='stage.completed'",
    "UPDATE events SET data_json='{bad' WHERE run_id=? AND type='knowledge.retrieved'",
    "DELETE FROM events WHERE run_id=? AND type='approval.approved'",
    "UPDATE events SET data_json='{}' WHERE run_id=? AND type='approval.approved'",
    "UPDATE stages SET output='other' WHERE run_id=? AND stage_kind='approval'",
    "DELETE FROM events WHERE run_id=? AND type='process.artifact.completed'",
    "UPDATE artifacts SET sha256='other' WHERE run_id=?",
    "UPDATE artifacts SET size_bytes=1 WHERE run_id=?",
    "UPDATE artifacts SET id='changed' WHERE run_id=?",
    "UPDATE events SET data_json='{}' WHERE run_id=? AND type='artifact.created'",
    "UPDATE events SET data_json='{}' WHERE run_id=? AND type='routing.selected'",
    "UPDATE artifacts SET deleted_at='2026-01-01' WHERE run_id=?",
  ]) {
    store.atomic(() => {
      store.db.exec("SAVEPOINT inconsistent");
      try {
        assert.ok(Number(store.db.prepare(sql).run(id).changes) > 0, sql);
        const result = read().preview;
        assert.equal(result.outcome?.outcomeSha256, null, sql);
        assert.ok(result.blockers.includes("example_outcome"), sql);
      } finally { store.db.exec("ROLLBACK TO inconsistent; RELEASE inconsistent"); }
    });
    assert.deepEqual(read().preview.outcome, expected);
  }
});

test("the last completion is determined by the journal with tied or skewed replica clocks", t => {
  const {store,run,read} = setup(t);
  const deferred = run({input:"Another question", deferVote:true});
  const example = run();
  assert.equal(read().preview.outcome?.status, "recorded");
  const vote = store.db.prepare("SELECT id FROM stages WHERE run_id=? AND status='waiting_approval'").get(deferred)!;
  store.decideApproval(String(vote.id), true);
  for (const later of ["2026-01-01T00:00:00.000Z","2025-12-31T23:59:59.000Z"]) {
    for (const [id, value] of [[example,"2026-01-01T00:00:00.000Z"],[deferred,later]] as const) {
      store.db.prepare("UPDATE process_instances SET completed_at=? WHERE run_id=?").run(value,id);
      store.db.prepare("UPDATE runs SET completed_at=? WHERE id=?").run(value,id);
    }
    const preview = read().preview;
    assert.equal(preview.outcome?.status, "run");
    assert.ok(preview.blockers.includes("example_outcome"));
  }
  store.db.prepare("DELETE FROM events WHERE run_id=? AND type IN ('run.completed','process.instance.completed','process.artifact.completed')").run(deferred);
  assert.equal(read().preview.outcome?.status, "run");
  store.db.prepare("UPDATE events SET data_json='null' WHERE run_id=? AND type='process.scenario.started'").run(deferred);
  assert.equal(read().preview.outcome?.status, "run");
});

test("an unreadable scenario start cannot certify this installation", t => {
  const {store,run,read} = setup(t);
  const id = run();
  store.db.prepare("UPDATE events SET data_json='null' WHERE run_id=? AND type='process.scenario.started'").run(id);
  assert.equal(read().preview.outcome, null);
  assert.deepEqual(read().preview.blockers, ["scenario_unverified"]);
});

test("the worker cannot certify a changed instruction, runtime or model assignment", t => {
  const {store,run,read} = setup(t);
  for (const field of ["systemPrompt","runtimeConfig.maxIterations","registryPromptId","specialists"]) {
    run({beforeLease:id => {
      store.db.prepare("UPDATE stages SET agent_snapshot_json=json_set(agent_snapshot_json, ?, ?) WHERE run_id=? AND process_node_id='researcher'")
        .run("$." + field, field === "runtimeConfig.maxIterations" ? 2 : "changed", id);
    }});
    assert.equal(read().preview.outcome?.status, "worker", field);
  }
  run({afterLease:id => {
    store.db.prepare("UPDATE stages SET routing_json=json_set(routing_json, '$.selectedModel', 'other') WHERE run_id=? AND process_node_id='researcher'").run(id);
  }});
  assert.equal(read().preview.outcome?.status, "worker");
});

test("saving all stage outputs keeps the process artifact distinct from the generic final result", t => {
  const {store,run,read} = setup(t);
  const id = run({saveOutputs:true});
  const outcome = read().preview.outcome;
  assert.ok(outcome?.status === "recorded");
  assert.equal(store.db.prepare("SELECT kind FROM artifacts WHERE id=?").get(outcome.artifactId)?.kind, "process_artifact");
  assert.ok(packOutcomeAvailable(store, "default", outcome));
  store.db.prepare("UPDATE events SET data_json='{}' WHERE run_id=? AND type='artifact.created' AND json_extract(data_json,'$.artifactKind')='process_artifact'").run(id);
  assert.equal(read().preview.outcome?.status, "artifact");
});

test("the request counts can be presented in either order or in separate paragraphs", t => {
  const {run,read} = setup(t);
  for (const replacement of ["В августе 120 заявок против 100 в июле",
    "100 заявок в июле. Среднее время составило 4 часа, а доля повторных обращений была равна 8 процентам. В августе — 120 заявок"]) {
    run({answer:"Учебный отчёт за июль и август 2026. " + pack.sample.expected.replace("100 → 120 заявок", replacement)});
    assert.equal(read().preview.outcome?.status, "recorded");
  }
});
