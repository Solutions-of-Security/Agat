import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { observeTrial, readTrialEvidence } from "./report-trial-runtime.js";
import { selectionSample } from "./knowledge-table-selection-fixtures.js";
import { citationPlan, citationSummary, trialCitations, usage, type CitationTrial } from "./report-citation-trial.js";
import type { TableEvidence } from "../src/business-report-table.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const comparisonSha = "391dca684d9694e998a16ae87f53c32d393a84e90283a7762188543b4723263b";
const csv = selectionSample("csv");
const input = JSON.parse(csv.input);
const plan = citationPlan("table-csv", csv.input, comparisonSha);

test("each plan alternates control and hint and changes just one requirement", () => {
  for (const mode of ["guided", "brief"] as const) {
    for (const format of ["csv", "xlsx"] as const) {
      const sample = selectionSample(format), suite = "table-" + format;
      const series = citationPlan(suite, sample.input, comparisonSha, mode);
      assert.equal(series.attempts.map(a => a.arm[0]).join(""), format === "csv" ? "cggccg" : "gccggc");
      assert.deepEqual(series.attempts.map(a => a.trial), [1, 1, 2, 2, 3, 3]);
      for (const attempt of series.attempts) {
        const data = JSON.parse(attempt.request);
        if (attempt.arm === "guided") {
          const hint = data.requirements.pop();
          assert.ok(hint.includes("claims") && hint.includes("calculations"));
          assert.doesNotMatch(hint, /C125|C370|\bK[1-3]\b|25%/);
        }
        assert.equal(JSON.stringify(data), sample.input);
      }
      assert.throws(() => citationPlan(suite, sample.input + " ", comparisonSha, mode));
      assert.throws(() => citationPlan(suite, sample.input, "unrelated", mode));
    }
  }
});

test("one claim must cover both values without citing a header-only fragment", () => {
  const cell = (marker: string) => ({ address: "C2", value: "8", type: "number", markers: new Set([marker]) });
  const evidence: TableEvidence = { table: input.table, values: [cell("K2"), cell("K1")], operands: [8, 10], required: [] };
  const report = (sourceRefs: string[]) => JSON.stringify({
    claims: [{sourceRefs}], calculations: [{sourceRefs: ["K1", "K2", "K3"]}],
  });
  const diagnosis = trialCitations(report(["K1", "K2"]), evidence);
  assert.deepEqual(diagnosis, { coversValues: true, claimRefs: ["K1", "K2"], calculationRefs: ["K1", "K2", "K3"] });
  assert.ok(trialCitations(report(["K4", "K6"]), { ...evidence, values: [cell("K6"), cell("K4")] }).coversValues);
  assert.ok(!trialCitations(report(["K1", "K2"]), { ...evidence, values: [cell("K6"), cell("K4")] }).coversValues);
  for (const markers of [[], ["K1"], ["K2"], ["K1", "K2", "K3"], ["K1", "K1", "K2"], ["K1", "K2", "extra"]]) {
    assert.ok(!trialCitations(report(markers), evidence).coversValues);
  }
  for (const output of [undefined, "not-json", "null", "{}", '{"claims":[{},{}]}', '{"claims":[null]}']) {
    assert.ok(!trialCitations(output, evidence).coversValues);
  }
  assert.equal(trialCitations(report(["K1", "K2"])).coversValues, false);
  assert.ok(trialCitations(report(["K1"]), {...evidence, values: [cell("K1"), cell("K1")]}).coversValues);
  assert.deepEqual(usage({ modelCalls: 1, inputTokens: -1, outputTokens: 0, toolCalls: "0" }),
    { modelCalls: 1, inputTokens: null, outputTokens: 0, modelDurationMs: null, toolCalls: null });
});

const observations = (): CitationTrial[] => plan.attempts.map(({ trial, position, arm, request }) => ({
  trial, position, arm, inputSha256: hash(request), passed: true, status: "waiting_approval", profile: hash("role"),
  verifiedSources: true, fullEvidence: true, windowVerified: true, trajectory: true, readyBeforeExtraChecks: true,
  matched: true, rules: { passed: true }, citations: { coversValues: true }, usage: usage({ toolCalls: 0 }),
  sourceChunks: ["K1", "K2", "K3"].map(marker => ({ marker, sha256: hash(marker) })),
}));

test("moved fragments, failed search and missing launches remain in the denominator", () => {
  const trials = observations();
  trials[0]!.sourceChunks!.reverse();
  Object.assign(trials[2]!, { status: "failed", fullEvidence: false, verifiedSources: false, passed: false });
  Object.assign(trials[4]!, { status: "unavailable", profile: undefined, windowVerified: false, passed: false });
  const summary = citationSummary(plan, trials);
  assert.deepEqual(summary.pairs.map(p => p.sameEvidence), [false, false, false]);
  assert.deepEqual(summary.pairs.map(p => [p.control, p.guided]), [[true, true], [true, false], [false, true]]);
  for (const arm of ["guided", "control"] as const) {
    assert.deepEqual(summary[arm], {passed: 2, total: 3, any: true, all: false});
  }
  const fresh = observations();
  assert.ok(citationSummary(plan, fresh).pairs.every(p => p.sameEvidence));
  const retried = observations();
  retried[0]!.stageAttempt = 2;
  retried[0]!.sourceChunks!.forEach((s, i) => { s.marker = "K" + (i + 4); });
  assert.equal(citationSummary(plan, retried).control.total, 3);
  assert.ok(!citationSummary(plan, retried).pairs[0]!.sameEvidence);
  fresh[0]!.sourceChunks![1]!.sha256 = hash("other");
  assert.ok(!citationSummary(plan, fresh).pairs[0]!.sameEvidence);
});

test("evidence must justify a success, preserve the schedule and use one role version", () => {
  assert.throws(() => citationSummary(plan, observations().slice(0, 5)));
  for (const patch of [{status: "failed"}, {trajectory: false}, {profile: hash("new role")}, {position: 3},
    {matched: false}, {usage: usage({})}, {usage: usage({toolCalls: 1})}, {stop: "wait_timeout"},
    {verifiedSources: false}, {windowVerified: false}, {citations: { coversValues: false }},
    {inputSha256: hash("other")}, {arm: "guided"}, {sourceChunks: []}, {readyBeforeExtraChecks: false}]) {
    const rows = observations();
    Object.assign(rows[0]!, patch);
    assert.throws(() => citationSummary(plan, rows), JSON.stringify(patch));
  }
});

test("a truncated trace on HTTP 200 keeps the failed attempt and does not request its history", async () => {
  let cleaned = 0, reads = 0;
  for (const truncated of [true, false]) {
    let starts = 0;
    const result = await observeTrial({
      start: async () => ({ runId: "run", created: ++starts === 1 }),
      wait: async () => undefined,
      read: () => readTrialEvidence(async () => ({truncated}), async () => { reads++; return []; }),
      cleanup: () => { cleaned++; },
    });
    assert.equal(result.ok, !truncated);
    if (!result.ok) assert.equal(result.stop, "trace_unavailable");
  }
  assert.equal(cleaned, 1);
  assert.equal(reads, 1);
});

test("both full series retain every scheduled trial and the interrupted start stays separate", () => {
  const archive = JSON.parse(readFileSync(new URL("../../../docs/examples/report-pilot-2026-12-17/citation-results.json",
    import.meta.url), "utf8"));
  assert.equal(archive.humanReview, false);
  assert.equal(archive.qualification, false);
  assert.deepEqual(archive.interrupted.setup, archive.guided[1].setup);
  assert.equal(archive.interrupted.trials.length, 1);
  const first = archive.interrupted.trials[0];
  assert.deepEqual([first.position, first.trial, first.arm, first.passed, first.contextLimit, first.inputSha256],
    [1, 1, "guided", false, "embedding_input", archive.guided[1].trials[0].inputSha256]);
  assert.deepEqual(first.sourceChunks, []);
  for (const mode of ["guided", "brief"] as const) {
    assert.equal(archive[mode].length, 2);
    for (const [i, format] of (["csv", "xlsx"] as const).entries()) {
      const sample = selectionSample(format);
      const schedule = citationPlan("table-" + format, sample.input, comparisonSha, mode);
      const { setup, trials } = archive[mode][i];
      assert.deepEqual([setup.suite, setup.planSha256, setup.citationPlanSha256, setup.humanReview,
        setup.pairsPerCase, setup.attemptsPerCase], ["table-" + format, comparisonSha, schedule.citationPlanSha256, false, 3, 6]);
      const summary = citationSummary(schedule, trials);
      const none = {passed: 0, total: 3, any: false, all: false};
      assert.deepEqual(summary.control, none);
      assert.deepEqual(summary.guided, none);
      assert.deepEqual(summary.pairs.map(p => p.sameEvidence),
        mode === "guided" ? [false, false, false] : [format === "csv", true, true]);
      const ref = "table_citation_mismatch", value = "table_calculation_mismatch";
      const blocked = mode === "guided" ? "embedding_input" : "model_input";
      const stops = mode === "guided"
        ? [[ref, blocked, blocked, ref, "model_output", blocked], [blocked, ref, ref, blocked, blocked, value]]
        : [[value, ref, ref, "model_output", ref, ref], [blocked, ref, ref, blocked, blocked, ref]];
      for (const [position, trial] of trials.entries()) {
        assert.deepEqual(trial.contextLimit ?? trial.codes[0], stops[i]![position]);
        if (trial.codes.includes(ref)) {
          assert.deepEqual([...trial.citations.claimRefs].sort(), ["K1", "K2"]);
          assert.deepEqual([...trial.citations.calculationRefs].sort(), ["K1", "K2"]);
          assert.equal(trial.citations.coversValues, true);
        }
        const noSources = trial.contextLimit === "embedding_input";
        assert.equal(trial.id, "accounting_growth");
        assert.equal(trial.status, "failed");
        assert.equal(trial.trajectory, true);
        assert.equal(trial.readyBeforeExtraChecks, false);
        assert.equal(trial.fullEvidence, !noSources);
        assert.equal(trial.verifiedSources, !noSources);
        assert.equal(trial.windowVerified, trial.contextWindow === 16384);
        assert.equal(trial.matched, !trial.contextLimit);
        assert.equal(trial.usage.toolCalls, trial.contextLimit ? null : 0);
        assert.deepEqual(trial.usage, usage(trial.usage));
        assert.ok(trial.elapsedMs > 0);
        if (trial.contextLimit) {
          assert.equal(trial.noReceipt, true);
          assert.deepEqual(trial.codes, []);
          assert.equal(trial.outputSha256, undefined);
          assert.deepEqual(trial.usage, usage());
        } else {
          assert.match(trial.outputSha256, /^[a-f0-9]{64}$/);
          assert.equal(trial.usage.modelCalls, 1);
          assert.ok(trial.usage.inputTokens > 0 && trial.usage.outputTokens > 0);
        }
      }
    }
  }
});
