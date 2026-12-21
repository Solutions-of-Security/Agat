import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AgatStore } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { goldenFixture, pack, target } from "./pack-golden-fixture.js";

test("the exact role gates are stable across reads, bind reselection and cannot qualify a scenario", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const {command, output, items, installation} = goldenFixture(store);
    const before = store.db.prepare("SELECT total_changes() AS n").get()!.n;
    const checked = store.evaluatePackRelease(command);
    assert.deepEqual(checked.roles.map(r => r.status), ["passed", "passed", "passed"]);
    assert.match(checked.goldenSha256!, /^[0-9a-f]{64}$/);
    assert.deepEqual(checked.preview.blockers, ["scenario_unverified"]);
    assert.deepEqual(store.evaluatePackRelease(command), checked);
    assert.equal(store.db.prepare("SELECT total_changes() AS n").get()!.n, before);
    const encoded = JSON.stringify(checked);
    for (const value of [pack.sample.input, pack.sample.expected, output, command.experiments.researcher!, items.reviewer!,
      installation.knowledgeCollectionIds[0]!, installation.agentIds.analyst!, installation.model]) assert.equal(encoded.includes(value), false);
    const review = (overallScore: number) => store.reviewEvalItem(items.reviewer!, {
      overallScore, rationale: "Checked against the original case",
    }, "default", "reviewer");
    review(100);
    const revised = store.evaluatePackRelease(command);
    assert.equal(revised.roles[0]!.evidenceSha256, checked.roles[0]!.evidenceSha256);
    assert.notEqual(revised.roles[2]!.evidenceSha256, checked.roles[2]!.evidenceSha256);
    assert.ok(revised.goldenSha256);
    assert.notEqual(revised.goldenSha256, checked.goldenSha256);
    review(0);
    const denied = store.evaluatePackRelease(command);
    assert.equal(denied.roles[2]!.status, "failed");
    assert.equal(denied.goldenSha256, null);
    store.updateScheduler("parallel");
    assert.throws(() => store.evaluatePackRelease(command), {code:"pack_changed", status:409});
  } finally { store.close(); }
});

test("a golden case uses the stamped stage metrics even when the event omits its metrics copy", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const {command, items} = goldenFixture(store);
    const before = store.evaluatePackRelease(command);
    assert.ok(before.goldenSha256);
    const run = String(store.db.prepare("SELECT run_id FROM eval_experiment_items WHERE id = ?").get(items.analyst!)!.run_id);
    const change = store.db.prepare(`UPDATE events SET data_json=json_remove(data_json,'$.metrics')
      WHERE run_id=? AND type='stage.completed' AND json_type(data_json,'$.metrics')='object'`).run(run);
    assert.equal(change.changes, 1);
    assert.equal(store.evaluatePackRelease(command).goldenSha256, before.goldenSha256);
    store.db.prepare("UPDATE stages SET attempt=attempt+1 WHERE run_id=?").run(run);
    assert.equal(store.evaluatePackRelease(command).goldenSha256, null);
  } finally { store.close(); }
});

test("missing, repeated, unrelated or swapped experiment IDs never cover a role", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const {command} = goldenFixture(store);
    const {experiments} = command;
    for (const input of [null, true, { ...command, approved:true }, { ...command, candidateSha256:[command.candidateSha256] },
      ...[{}, null, { ...experiments, extra:randomUUID() }, { ...experiments, analyst:experiments.reviewer },
        { ...experiments, analyst:[experiments.analyst] }].map(value => ({ ...command, experiments:value }))]) {
      assert.throws(() => store.evaluatePackRelease(input), {code:"pack_evidence"});
    }
    const read = () => store.evaluatePackRelease(command);
    const { analyst, reviewer } = experiments;
    experiments.analyst = reviewer!;
    experiments.reviewer = analyst!;
    assert.deepEqual(read().roles.map(r => r.status), ["passed", "unavailable", "unavailable"]);
    experiments.analyst = analyst!;
    experiments.reviewer = randomUUID();
    assert.equal(read().goldenSha256, null);
    experiments.reviewer = reviewer!;
    store.createProject({id:"different", name:"Different"});
    store.db.prepare("UPDATE eval_experiments SET project_id='different' WHERE id=?").run(reviewer!);
    assert.equal(read().roles[2]!.status, "unavailable");
    assert.equal(read().goldenSha256, null);
  } finally { store.close(); }
});

test("passing scores for a different example, reference or source selection cannot support a release", () => {
  for (const alternate of [{input:"Other input"}, {referenceOutput:"Other reference"}, {differentKnowledge:true}]) {
    const store = new AgatStore(":memory:", {seedDemo:false});
    try {
      const {command} = goldenFixture(store, alternate);
      for (const id of Object.values(command.experiments)) {
        assert.equal((store.getEvalExperiment(id)!.gates as {overall:string}).overall, "pass");
      }
      const result = store.evaluatePackRelease(command);
      assert.ok(result.roles.every(role => role.status === "coverage"));
      assert.equal(result.goldenSha256, null);
    } finally { store.close(); }
  }
});

test("the read does not finish pending scoring and a failed gate stays closed", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const {command} = goldenFixture(store, {deferScoring:true, missingTerms:true});
    const result = store.evaluatePackRelease(command);
    assert.equal(result.goldenSha256, null);
    assert.ok(result.roles.every(role => role.status === "pending"));
    for (const id of Object.values(command.experiments)) store.getEvalExperiment(id);
    const scored = store.evaluatePackRelease(command);
    assert.equal(scored.goldenSha256, null);
    assert.ok(scored.roles.every(role => role.status === "failed"));
  } finally { store.close(); }
});

test("a matching aggregate cannot hide a missing execution snapshot or incomplete dataset", () => {
  for (const defect of ["snapshot", "route", "item", "agent", "version", "model"]) {
    const store = new AgatStore(":memory:", {seedDemo:false});
    try {
      const {command, items, installation} = goldenFixture(store);
      const item = items.analyst!, experiment = command.experiments.analyst!;
      const run = String(store.db.prepare("SELECT run_id FROM eval_experiment_items WHERE id=?").get(item)!.run_id);
      if (defect === "snapshot") store.db.prepare("UPDATE stages SET agent_snapshot_json='{}' WHERE run_id=?").run(run);
      if (defect === "route") store.db.prepare("UPDATE stages SET routing_json=? WHERE run_id=?").run('{"selectedModel":"other"}',run);
      if (defect === "item") store.db.prepare("DELETE FROM eval_experiment_items WHERE id=?").run(item);
      if (defect === "agent") store.db.prepare("UPDATE stages SET agent_id=? WHERE run_id=?").run(installation.agentIds.researcher!, run);
      if (defect === "version") store.db.prepare("UPDATE stages SET agent_snapshot_json=replace(agent_snapshot_json,?,?) WHERE run_id=?")
        .run('"registryPromptVersion":1','"registryPromptVersion":2',run);
      if (defect === "model") store.db.prepare("UPDATE eval_experiments SET model='other' WHERE id=?").run(experiment);
      const result = store.evaluatePackRelease(command);
      assert.equal(result.goldenSha256, null, defect);
      assert.notEqual(result.roles[1]!.status, "passed", defect);
      assert.equal(result.roles[0]!.status, "passed", defect);
    } finally { store.close(); }
  }
});

test("the server derives release checks from its authenticated project and rejects ambiguous input", async () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  const config = { ...loadConfig(), host:"127.0.0.1", port:0, serveWeb:false, adminToken:"sample-test-only",
    oidcEnabled:false, mcpEnabled:false, sandboxEnabled:false, a2aEnabled:false, localWorkerLauncherEnabled:false };
  const server = createCoordinatorServer(config, store);
  try {
    const { command } = goldenFixture(store);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const post = async (path: string, body: string, token = config.adminToken) => {
      const response = await fetch("http://127.0.0.1:" + address.port + "/api/v1/process-packs/internal-report/release/" + path, {
        method:"POST", headers:{"content-type":"application/json","x-agat-admin-token":token}, body,
      });
      return {code:response.status, data: await response.json() as {candidateSha256?:string; goldenSha256?:string}};
    };
    assert.equal((await post("evaluate", JSON.stringify(command), "wrong")).code, 401);
    assert.equal((await post("preview", '{"version":1,' + JSON.stringify(target).slice(1))).code, 400);
    const latest = await post("preview", JSON.stringify(target));
    assert.equal(latest.code, 200);
    const input = {...command,candidateSha256:latest.data.candidateSha256};
    assert.equal((await post("evaluate", '{"version":1,' + JSON.stringify(input).slice(1))).code, 400);
    const response = await post("evaluate", JSON.stringify(input));
    assert.equal(response.code, 200);
    assert.match(response.data.goldenSha256!, /^[0-9a-f]{64}$/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); }
});

test("a different worker model, missing calls or a temporarily redefined role cannot certify a pack", () => {
  for (const options of [{metrics:{model:"other",modelCalls:1}}, {metrics:{model:pack.defaults.model,modelCalls:0}},
    {metrics:{}}, {differentRole:true}]) {
    const store = new AgatStore(":memory:", {seedDemo:false});
    try {
      const {command} = goldenFixture(store, options);
      const result = store.evaluatePackRelease(command);
      assert.equal(result.goldenSha256, null);
      assert.ok(result.roles.every(role => role.status !== "passed"));
    } finally { store.close(); }
  }
});

test("one failed repetition of the control cannot hide behind a passing average", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const { command } = goldenFixture(store, {repeat:true});
    const experiment = store.getEvalExperiment(command.experiments.reviewer!)!;
    assert.equal(experiment.qualityScore, 50);
    assert.equal((experiment.gates as {overall:string}).overall, "pass");
    const result = store.evaluatePackRelease(command);
    assert.equal(result.goldenSha256, null);
    assert.ok(result.roles.every(role => role.status === "coverage"));
  } finally { store.close(); }
});

test("an outstanding judge cannot inherit the previous phrase score, even after the worker replies", () => {
  const store = new AgatStore(":memory:", {seedDemo:false});
  try {
    const { command } = goldenFixture(store);
    const id = command.experiments.reviewer!;
    const judge = store.registerNode({name:"judge", platform:"test", enrollmentToken:"test", models:["judge"]}).id;
    const read = () => store.evaluatePackRelease(command).goldenSha256;
    assert.ok(read());
    store.judgeEvalExperiment(id, {model:"judge"}, "default", "operator");
    assert.equal(read(), null);
    const task = store.leaseNext(judge)!;
    assert.equal(task.agent.id, "__agat_eval_judge__");
    store.completeLease(judge, task.leaseId, JSON.stringify({overallScore:0, rationale:"Incorrect"}), [], {model:"judge", modelCalls:1});
    assert.equal(read(), null);
    store.getEvalExperiment(id);
    assert.equal(read(), null);
  } finally { store.close(); }
});

test("recovery cannot reuse a score after its answer, grouping, input or knowledge binding changes", () => {
  for (const edit of [
    "UPDATE stages SET output='Edited' WHERE run_id=?",
    "UPDATE stages SET stage_input='Another task' WHERE run_id=?",
    "UPDATE stages SET metrics_json='{}' WHERE run_id=?",
    "UPDATE runs SET evaluation_group_id='other' WHERE id=?",
    "DELETE FROM events WHERE run_id=? AND type='stage.completed'",
    "UPDATE eval_experiments SET knowledge_snapshot_json='{}' WHERE id=(SELECT evaluation_group_id FROM runs WHERE id=?)",
  ]) {
    const store = new AgatStore(":memory:", {seedDemo:false});
    try {
      const {command, items} = goldenFixture(store);
      const item = items.analyst!;
      const run = String(store.db.prepare("SELECT run_id FROM eval_experiment_items WHERE id=?").get(item)!.run_id);
      assert.ok(store.evaluatePackRelease(command).goldenSha256);
      assert.equal(store.db.prepare(edit).run(run).changes, 1);
      const result = store.evaluatePackRelease(command);
      assert.equal(result.goldenSha256, null, edit);
      assert.notEqual(result.roles[1]!.status, "passed", edit);
    } finally { store.close(); }
  }
});

test("a model judge must report the selected model and actual calls before a positive verdict can count", () => {
  for (const metrics of [{model:"unexpected",modelCalls:1}, {model:"judge",modelCalls:0}, {model:"judge",modelCalls:1}]) {
    const store = new AgatStore(":memory:", {seedDemo:false});
    try {
      const {command} = goldenFixture(store, {missingTerms:true});
      const judge = store.registerNode({name:"judge", platform:"test", enrollmentToken:"test", models:["judge"]}).id;
      for (const id of Object.values(command.experiments)) {
        store.judgeEvalExperiment(id, {model:"judge"}, "default", "operator");
        const task = store.leaseNext(judge)!;
        assert.equal(task.agent.id, "__agat_eval_judge__");
        store.completeLease(judge, task.leaseId, JSON.stringify({overallScore:100, rationale:"Positive review"}), [], metrics);
        store.getEvalExperiment(id);
      }
      assert.equal(Boolean(store.evaluatePackRelease(command).goldenSha256), metrics.model === "judge" && metrics.modelCalls === 1);
    } finally { store.close(); }
  }
});

test("edited reference, criteria, cached phrase score and threshold cannot convert failure into release evidence", () => {
  for (const action of ["reference", "criteria", "score", "threshold", "queue"]) {
    const store = new AgatStore(":memory:", {seedDemo:false});
    try {
      const {command} = goldenFixture(store, {referenceOutput:action === "reference" ? "Other" : undefined, missingTerms:action === "score"});
      if (action === "reference") store.db.prepare("UPDATE eval_examples SET reference_output=?").run(pack.sample.expected);
      if (action === "criteria") store.db.prepare("UPDATE eval_examples SET required_terms_json=?").run('["Answer"]');
      if (action === "score") store.db.prepare("UPDATE eval_experiment_items SET deterministic_score=100").run();
      if (action === "threshold") store.db.prepare("UPDATE eval_experiments SET min_quality_score=10").run();
      if (action === "queue") store.db.prepare("DELETE FROM events WHERE type='eval.candidate.queued'").run();
      assert.equal(store.evaluatePackRelease(command).goldenSha256, null, action);
    } finally { store.close(); }
  }
});

test("a judge must receive the whole answer and retain the run, instruction and original verdict", () => {
  for (const change of ["length", "missing", "score", "input", "manual"]) {
    const store = new AgatStore(":memory:", {seedDemo:false});
    try {
      const {command, items} = goldenFixture(store, {longOutput:change === "length"});
      const id = command.experiments.reviewer!;
      const judge = store.registerNode({name:"judge", platform:"test", enrollmentToken:"test", models:["judge"]}).id;
      const changeScore = (key: string) => {
        // Some stores already reject the damaged state at write time.
        try { assert.equal(store.db.prepare("UPDATE eval_reviews SET overall_score=100 WHERE item_id=?").run(key).changes, 1); }
        catch (error) { assert.match(String(error), /Evaluation history is append-only/); }
      };
      if (change === "manual") {
        store.reviewEvalItem(items.reviewer!, {overallScore:0, rationale:"Wrong"}, "default", "human");
        changeScore(items.reviewer!);
      } else {
        store.judgeEvalExperiment(id, {model:"judge"}, "default", "operator");
        const task = store.leaseNext(judge)!;
        store.completeLease(judge, task.leaseId, JSON.stringify({overallScore:change === "score" ? 0 : 100, rationale:"Checked"}),
          [], {model:"judge", modelCalls:1});
        const refreshed = store.getEvalExperiment(id)!;
        const run = (refreshed.items as {judgeRunId:string}[])[0]!.judgeRunId;
        if (change === "missing") store.db.prepare("DELETE FROM runs WHERE id=?").run(run);
        if (change === "score") changeScore(items.reviewer!);
        if (change === "input") store.db.prepare("UPDATE runs SET input='{}' WHERE id=?").run(run);
      }
      assert.equal(store.evaluatePackRelease(command).goldenSha256, null, change);
    } finally { store.close(); }
  }
});
