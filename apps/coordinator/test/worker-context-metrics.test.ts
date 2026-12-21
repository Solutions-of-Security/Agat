import assert from "node:assert/strict";
import test from "node:test";
import { summarizeContext } from "../../../scripts/summarize-worker-context.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { contextSchedule } from "../../../scripts/lib/worker-context-cases.js";
import { contextMetrics as compute } from "../../../scripts/lib/worker-context-metrics.js";
import type { ContextResult } from "../../../scripts/lib/worker-context-replay.js";

const plan = contextSchedule();
const contextMetrics = (rows: ContextResult[]) => compute(rows, plan);

// Know the answer independently: a question can switch which attempts
// succeeded without changing the all-three outcome.
function fixture(): ContextResult[] {
  return plan.map(({ ref, trial, arm, position, logicalSha256, text, onDemand, references }) => {
    const exact = arm === "full"
      ? ref === "R01" || ref === "R02" && trial < 3 || ref === "R03" && trial === 1
      : arm === "compact" && (ref === "R02" || ref === "R04" || ref === "R03" && trial === 2);
    const reads = ref === "R08" ? 0 : 1;
    const size = 1000 - (references ? 100 : 0) - (onDemand ? 200 : 0);
    const first = { turn: "select" as const, requestSha256: sha(JSON.stringify([trial, text, onDemand])),
      messageSha256: sha("selection"), requestBytes: size, inputTokens: 100, cachedTokens: 30,
      outputTokens: 20, elapsedMs: trial * 10, finish: "stop" as const };
    const last = { turn: "answer" as const, requestSha256: sha("request"), messageSha256: sha("reply"),
      requestBytes: size + 50, inputTokens: 120, cachedTokens: 80, outputTokens: 30, elapsedMs: trial, finish: "stop" as const };
    return { ref, trial, arm, position, logicalSha256,
      outcome: exact ? "exact" : reads ? "inexact" : "wrong_selection", reads,
      costs: reads ? [first, last] : [first], humanDecision: null };
  });
}

test("all three, individual attempts and matched trial differences are separate counts", () => {
  const { all, withoutCalibration, duplicates, distinct } = contextMetrics(fixture());
  assert.deepEqual([all.questions, withoutCalibration.questions, duplicates.questions, distinct.questions], [8, 7, 4, 4]);
  const full = all.arms.find(a => a.arm === "full")!;
  assert.deepEqual([full.allThree, full.any, full.exact, full.attempts], [1, 3, 6, 24]);
  assert.deepEqual([full.calls, full.reads, full.firstRequestBytes, full.requestBytes], [45, 21, 24000, 46050]);
  assert.deepEqual([full.inputTokens, full.cachedTokensWithinInput, full.outputTokens], [4920, 2400, 1110]);
  assert.deepEqual([full.measuredMs, full.p50Ms, full.p95Ms], [522, 22, 33]);
  assert.deepEqual(full.outcomes, [
    { outcome: "exact", count: 6 }, { outcome: "inexact", count: 15 }, { outcome: "wrong_selection", count: 3 },
  ]);
  assert.equal(all.pairs.length, 5);
  assert.deepEqual(all.pairs.find(p => p.from === "full" && p.to === "compact"), {
    from: "full", to: "compact", gains: ["R02", "R04"], losses: ["R01"], attemptGains: 5, attemptLosses: 4,
    identicalFirstRequests: 12, deltaFirstRequestBytes: -1200, deltaRequestBytes: -2400,
    deltaInputTokens: 0, deltaOutputTokens: 0, deltaCalls: 0, deltaMeasuredMs: 0,
  });
  assert.deepEqual(withoutCalibration.arms.map(a => [a.arm, a.allThree, a.exact]),
    [["full", 0, 3], ["compact", 2, 7], ["selected", 0, 0], ["both", 0, 0]]);
  assert.ok(withoutCalibration.arms.every(a => a.questions.every(q => q.ref !== "R01") && a.attempts === 21));
  assert.ok(duplicates.arms.every(a => a.reads === 12));
  assert.ok(distinct.arms.every(a => a.reads === 9));
});

test("no summary for missing positions, reordered pairs, changed controls or missing digests", async () => {
  const rows = fixture();
  assert.throws(() => compute(rows, plan.slice(1)), /Changed schedule/);
  assert.throws(() => contextMetrics(rows.slice(1)), /Incomplete position set/);
  assert.throws(() => contextMetrics(rows.slice().reverse()), /Unexpected position/);
  rows.find(row => row.ref === "R05" && row.arm === "compact")!.costs[0]!.requestSha256 = sha("changed");
  assert.throws(() => contextMetrics(rows), /Unexpected first-request control/);
  await assert.rejects(summarizeContext(["missing.jsonl"]), /independent digest/);
});

test("differences count an extra generation on either side of a pair with the right sign", () => {
  const rows = fixture();
  const changed = rows.find(r => r.arm === "compact" && r.ref === "R08" && r.trial === 1)!;
  changed.reads = 1;
  changed.outcome = "inexact";
  const first = changed.costs[0]!;
  first.inputTokens -= 9;
  first.outputTokens += 7;
  first.elapsedMs++;
  changed.costs.push({ ...first, turn: "answer", requestBytes: 366, inputTokens: 100, outputTokens: 50,
    elapsedMs: 617, requestSha256: sha("extra answer") });
  const { all } = contextMetrics(rows);
  const changes = (from: string, to: string) => {
    const pair = all.pairs.find(p => p.from === from && p.to === to)!;
    return [pair.deltaCalls, pair.deltaInputTokens, pair.deltaOutputTokens, pair.deltaMeasuredMs];
  };
  assert.deepEqual(changes("full", "compact"), [1, 91, 57, 618]);
  assert.deepEqual(changes("compact", "both"), [-1, -91, -57, -618]);
  assert.deepEqual(changes("full", "both"), [0, 0, 0, 0]);
});
