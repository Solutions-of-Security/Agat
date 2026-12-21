import assert from "node:assert/strict";
import { contextArms, verifyContextSchedule, type ContextArm, type ContextSlot } from "./worker-context-cases.js";
import type { ContextResult } from "./worker-context-replay.js";

const contrasts = [
  ["full", "compact"], ["selected", "both"], // change the evidence representation
  ["full", "selected"], ["compact", "both"], // change the catalog
  ["full", "both"],
] as const;

function armStats(results: readonly ContextResult[], arm: ContextArm) {
  const rows = results.filter(item => item.arm === arm);
  const costs = rows.flatMap(item => item.costs);
  const refs = [...new Set(rows.map(item => item.ref))].sort();
  const questions = refs.map(ref => {
    const attempts = rows.filter(row => row.ref === ref);
    assert.equal(attempts.length, 3);
    const exact = attempts.filter(row => row.outcome === "exact").length;
    return { ref, exact, allThree: exact === 3 };
  });
  const outcomes = [...new Set(rows.map(item => item.outcome))].sort().map(outcome => ({
    outcome, count: rows.filter(item => item.outcome === outcome).length,
  }));
  // Sum measured turns per position. These times exclude the gateway, warmup,
  // durable writes and inventory checks. Use the nearest-rank convention.
  const times = rows.map(row => row.costs.reduce((n, c) => n + c.elapsedMs, 0)).sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p / 100) - 1]!;
  return {
    arm, allThree: questions.filter(q => q.allThree).length, any: questions.filter(q => q.exact > 0).length,
    exact: questions.reduce((n, q) => n + q.exact, 0), attempts: rows.length, questions, outcomes,
    calls: costs.length, reads: rows.reduce((n, row) => n + row.reads, 0),
    firstRequestBytes: rows.reduce((n, row) => n + row.costs[0]!.requestBytes, 0),
    requestBytes: costs.reduce((n, c) => n + c.requestBytes, 0),
    inputTokens: costs.reduce((n, c) => n + c.inputTokens, 0),
    cachedTokensWithinInput: costs.reduce((n, c) => n + c.cachedTokens, 0),
    outputTokens: costs.reduce((n, c) => n + c.outputTokens, 0),
    measuredMs: times.reduce((n, t) => n + t, 0), p50Ms: percentile(50), p95Ms: percentile(95),
  };
}

function subset(results: readonly ContextResult[]) {
  const arms = contextArms.map(arm => armStats(results, arm));
  const pairs = contrasts.map(([from, to]) => {
    const a = arms.find(row => row.arm === from)!;
    const b = arms.find(row => row.arm === to)!;
    const gains: string[] = [], losses: string[] = [];
    for (const q of a.questions) {
      const next = b.questions.find(row => row.ref === q.ref)!;
      if (!q.allThree && next.allThree) gains.push(q.ref);
      if (q.allThree && !next.allThree) losses.push(q.ref);
    }
    let attemptGains = 0, attemptLosses = 0, identicalFirstRequests = 0;
    for (const left of results.filter(row => row.arm === from)) {
      const right = results.find(row => row.arm === to && row.ref === left.ref && row.trial === left.trial)!;
      const identical = left.costs[0]!.requestSha256 === right.costs[0]!.requestSha256;
      if (identical) identicalFirstRequests++;
      if (left.outcome !== "exact" && right.outcome === "exact") attemptGains++;
      if (left.outcome === "exact" && right.outcome !== "exact") attemptLosses++;
    }
    return {
      from, to, gains, losses, attemptGains, attemptLosses, identicalFirstRequests,
      deltaFirstRequestBytes: b.firstRequestBytes - a.firstRequestBytes, deltaRequestBytes: b.requestBytes - a.requestBytes,
      deltaInputTokens: b.inputTokens - a.inputTokens, deltaOutputTokens: b.outputTokens - a.outputTokens,
      deltaCalls: b.calls - a.calls, deltaMeasuredMs: b.measuredMs - a.measuredMs,
    };
  });
  return { questions: arms[0]!.questions.length, arms, pairs };
}

// Descriptive statistics over a complete replay. A different question mix,
// order or first-request control invalidates the paired interpretation.
export function contextMetrics(results: readonly ContextResult[], plan: readonly ContextSlot[]) {
  verifyContextSchedule(plan);
  assert.ok(results.length === plan.length, "Incomplete position set");
  for (const [index, slot] of plan.entries()) {
    const row = results[index]!;
    assert.ok(row.ref === slot.ref && row.trial === slot.trial && row.arm === slot.arm &&
      row.position === slot.position && row.logicalSha256 === slot.logicalSha256 &&
      row.costs.length === 1 + row.reads && row.costs[0]?.turn === "select", "Unexpected position");
  }
  const repeats = new Set(plan.filter(slot => slot.references > 0).map(slot => slot.ref));
  const duplicates = subset(results.filter(row => repeats.has(row.ref)));
  const distinct = subset(results.filter(row => !repeats.has(row.ref)));
  assert.ok(duplicates.questions === 4 && distinct.questions === 4 &&
    duplicates.pairs.every(pair => pair.identicalFirstRequests === 0) &&
    distinct.pairs.every(pair => pair.identicalFirstRequests ===
      (pair.from === "full" && pair.to === "compact" || pair.from === "selected" && pair.to === "both" ? 12 : 0)),
    "Unexpected first-request control");
  return {
    all: subset(results), withoutCalibration: subset(results.filter(row => row.ref !== "R01")),
    duplicates, distinct,
  };
}
