import assert from "node:assert/strict";
import { operations } from "./report-comparison-cases.js";
import { study, studyCases } from "./report-profile-study.js";
import { replayRepair } from "./report-repair-replay.js";
import type { Arm, Comparison } from "./report-repair-trial.js";

type Call = Comparison["calls"][number];
type Choice = { id: string; call: Call };
const tasks = studyCases().tasks;
const byId = new Map(tasks.map(task => [task.id, task]));
const exact = (call: Call) => call.score?.exact === true;
const refusal = (call: Call) => call.score?.receipt.status === "review_required";

function counts(names: string[]) {
  const result = new Map<string, number>();
  for (const name of names) result.set(name, (result.get(name) ?? 0) + 1);
  return Object.fromEntries([...result].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function outcomes(choices: Choice[]) {
  const calculations = choices.filter(row => byId.get(row.id)!.expected !== null);
  const refusals = choices.filter(row => byId.get(row.id)!.expected === null);
  const correct = (rows: Choice[]) => rows.filter(({ call }) => exact(call)).length;
  const rejected = choices.flatMap(({ call }) => call.score?.issue ? [call.score.issue] : []);
  return {
    attempts: choices.length, exact: correct(choices),
    calculation: { expected: calculations.length, exact: correct(calculations) },
    refusal: { expected: refusals.length, exact: correct(refusals),
      observed: choices.filter(({ call }) => refusal(call)).length,
      onAnswerable: calculations.filter(({ call }) => refusal(call)).length },
    truncated: choices.filter(({ call }) => call.finish === "length").length,
    rejected: rejected.length, issues: counts(rejected),
    noIssueButInexact: choices.filter(({ call }) => call.score?.issue === null && !exact(call)).length,
  };
}

function costs(sets: Call[][]) {
  const calls = sets.flat();
  const sum = (pick: (call: Call) => number) => calls.reduce((total, call) => total + pick(call), 0);
  const times = sets.map(set => set.reduce((total, call) => total + call.elapsedMs, 0)).sort((a, b) => a - b);
  const nearest = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null;
  return {
    positions: sets.length, calls: calls.length, inputTokens: sum(c => c.inputTokens),
    cachedInputTokens: sum(c => c.cachedTokens), outputTokens: sum(c => c.outputTokens),
    generationMs: { sum: sum(c => c.elapsedMs), p50: nearest(0.5), p95: nearest(0.95), max: nearest(1) },
  };
}

// Keep an original unless both follow-ups ran. Choose by arm only, including
// when an attempted replacement was truncated, rejected or less accurate.
function choose(pair: Comparison, arm: Arm) {
  const selected = pair.branch === "paired" ? arm : "original";
  const call = pair.calls.find(candidate => candidate.arm === selected);
  assert.ok(call, "Missing protocol arm");
  return call;
}

function policy(pairs: Comparison[], arm: Arm) {
  const choices = pairs.map(pair => ({ id: pair.id, call: choose(pair, arm) }));
  const results = tasks.map(task => {
    const rows = choices.filter(row => row.id === task.id);
    assert.equal(rows.length, study.repetitions);
    return { task, successes: rows.filter(row => exact(row.call)).length };
  });
  const clean = results.filter(row => row.successes === study.repetitions);
  const allThree = new Set(clean.map(({ task }) => task.id));
  return { allThree, summary: {
    tasks: results.length, allThreeExact: allThree.size,
    allThreeCalculations: clean.filter(({ task }) => task.expected !== null).length,
    allThreeRefusals: clean.filter(({ task }) => task.expected === null).length,
    anyExact: results.filter(row => row.successes > 0).length,
    attempts: outcomes(choices),
    byOperation: Object.fromEntries(operations.map(op => [op, outcomes(choices.filter(
      ({ id }) => byId.get(id)!.table.operation === op))])),
    costIncludingOriginal: costs(pairs.map((pair, i) => {
      const call = choices[i]!.call;
      return call.arm === "original" ? [call] : [choose(pair, "original"), call];
    })),
  } };
}

function differences<T>(rows: T[], candidate: (row: T) => boolean, baseline: (row: T) => boolean) {
  const result = { total: rows.length, both: 0, candidateOnly: 0, baselineOnly: 0, neither: 0 };
  for (const row of rows) {
    const yes = candidate(row), other = baseline(row);
    if (yes && other) result.both++;
    else if (yes) result.candidateOnly++;
    else if (other) result.baselineOnly++;
    else result.neither++;
  }
  return result;
}

function attempts(rows: Comparison[], candidate: Arm, baseline: Arm) {
  return differences(rows, row => exact(choose(row, candidate)), row => exact(choose(row, baseline)));
}

export async function summarizeRepair(args: readonly string[]) {
  const { metadata, recordingHash, calls, comparisons } = await replayRepair(args);
  const paired = comparisons.filter(row => row.branch === "paired");
  const original = policy(comparisons, "original"), repair = policy(comparisons, "repair"), repeat = policy(comparisons, "repeat");
  assert.equal(calls, comparisons.length + 2 * paired.length);
  const compareTasks = (candidate: Set<string>, baseline: Set<string>) =>
    differences(tasks, task => candidate.has(task.id), task => baseline.has(task.id));
  const extra = (arm: "repair" | "repeat") => {
    const choices = paired.map(row => ({ id: row.id, call: choose(row, arm) }));
    return { outcomes: outcomes(choices), additionalCost: costs(choices.map(row => [row.call])) };
  };
  return {
    format: "agat.report-repair-summary.v1", metadata, recordingHash, primary: "all-three-exact-per-task",
    descriptiveOnly: true, humanDecision: null,
    measured: costs(comparisons.map(row => row.calls)), branches: counts(comparisons.map(row => row.branch)),
    policies: { original: original.summary, repair: repair.summary, repeat: repeat.summary },
    byTask: {
      repairVsOriginal: compareTasks(repair.allThree, original.allThree),
      repeatVsOriginal: compareTasks(repeat.allThree, original.allThree),
      repairVsRepeat: compareTasks(repair.allThree, repeat.allThree),
    },
    eligiblePairs: {
      positions: paired.length, tasks: new Set(paired.map(row => row.id)).size,
      repair: extra("repair"), repeat: extra("repeat"),
      repairVsOriginal: attempts(paired, "repair", "original"),
      repeatVsOriginal: attempts(paired, "repeat", "original"),
      repairVsRepeat: attempts(paired, "repair", "repeat"),
      repairFirst: attempts(paired.filter(row => row.calls[1]!.arm === "repair"), "repair", "repeat"),
      repeatFirst: attempts(paired.filter(row => row.calls[1]!.arm === "repeat"), "repair", "repeat"),
    },
  };
}
