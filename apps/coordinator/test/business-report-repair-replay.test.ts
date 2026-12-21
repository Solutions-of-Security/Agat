import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { reportSummary } from "../../../scripts/summarize-report-repair.js";
import { summarizeRepair } from "../../../scripts/lib/report-repair-summary.js";
import { repairCode } from "../../../scripts/run-report-repair.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { models, study } from "../../../scripts/lib/report-profile-study.js";
import { draftByteLimit, repairCases } from "../../../scripts/lib/report-repair-case.js";
import { journalLimit, privatePath } from "../../../scripts/lib/report-repair-journal.js";
import { localVersion } from "../../../scripts/lib/report-repair-local.js";
import { replayRepair } from "../../../scripts/lib/report-repair-replay.js";
import { compareSeries, repairLimits, type Generation, type Measurement } from "../../../scripts/lib/report-repair-trial.js";
import { studySeries } from "./report-study-log-fixture.js";

const sample = studySeries();
const raw = sample.log(), sourceHash = sha(raw), codeHash = sample.header.codeSha256;
const items = repairCases(raw, codeHash, sourceHash);
const invalid = { text: "плохой\nчерновик", finish: "stop", inputTokens: 99, cachedTokens: 1,
  outputTokens: 7, elapsedMs: 55 } as const;

function write(t: TestContext, content: string) {
  const name = "test-" + randomUUID() + ".jsonl";
  writeFileSync(privatePath(name), content, { mode: 0o600, flag: "wx" });
  t.after(() => unlinkSync(privatePath(name)));
  return name;
}

// Build every pair and both possible follow-up orders, independently of the
// file writer. Tests recompute both content and external hashes after edits.
async function events(followUp: (index: number) => string = () => invalid.text,
  respond?: (request: Generation) => Measurement) {
  const lines = [JSON.stringify({
    format: "agat.report-repair.v1", scope: "open-synthetic-local", sourceHash, codeHash, implementation: repairCode(),
    schema: study.version, runtime: localVersion, node: "v22.13.0", platform: "linux", arch: "x64",
    model: models[0], temperature: study.temperature, think: false, draftByteLimit, limits: repairLimits,
    positions: 120, prompts: sha(JSON.stringify(items.map(item => item.original()))), humanDecision: null,
  })];
  for await (const pair of compareSeries(items, async request => {
    const { id, trial, arm, body } = request;
    const identity = { id, trial, arm, requestSha256: sha(body) };
    const reply = respond ? respond(request) : arm === "original" ? invalid : { ...invalid, text: followUp(lines.length),
      finish: arm === "repeat" ? "length" as const : "stop" as const };
    lines.push(JSON.stringify({ event: "dispatch", ...identity }));
    lines.push(JSON.stringify({ event: "reply", ...identity, ...reply }));
    return reply;
  })) {
    lines.push(JSON.stringify({ event: "position", id: pair.id, trial: pair.trial, branch: pair.branch,
      calls: pair.calls.length, resultSha256: sha(JSON.stringify(pair)) }));
  }
  return lines;
}

function changed(lines: string[], index: number, replacement: string) {
  return lines.map((value, i) => i === index ? replacement : value);
}

function archive(lines: string[], overrides = {}) {
  const content = lines.join("\n") + "\n";
  return content + JSON.stringify({ event: "complete", positions: 120, calls: 360, contentSha256: sha(content), ...overrides }) + "\n";
}

test("replay reconstructs all 360 generations and gives no credit to a truncated follow-up", async t => {
  const source = write(t, raw);
  const text = archive(await events());
  const args = [source, sourceHash, codeHash, write(t, text), sha(text)];
  const result = await replayRepair(args);
  assert.equal(result.calls, 360);
  assert.equal(result.comparisons.length, 120);
  assert.equal(result.metadata.humanDecision, null);
  assert.equal(result.comparisons.filter(row => row.calls[1]?.arm === "repair").length, 60);
  for (const row of result.comparisons) {
    assert.equal(row.calls.find(call => call.arm === "repeat")!.score, null);
    assert.equal(row.calls.find(call => call.arm === "repair")!.score?.exact, false);
  }
  for (const index of [1, 2, 4]) await assert.rejects(replayRepair(changed(args, index, sha("other"))));
  await assert.rejects(replayRepair([...args, "extra"]));
});

test("replay rejects changed policy, order, evidence, usage, scoring and noncanonical events", async t => {
  const source = write(t, raw);
  const lines = await events();
  const reject = async (text: string, reason = /./) => {
    await assert.rejects(replayRepair([source, sourceHash, codeHash, write(t, text), sha(text)]), reason);
  };
  for (const [patch, reason] of [
    [{ inputTokens: 0 }, /Missing or excessive input token count/],
    [{ cachedTokens: 100 }, /Missing or invalid cached input count/],
    [{ elapsedMs: 90_001 }, /Missing duration or generation timeout/],
    [{ outputTokens: 1537 }, /Missing or excessive output token count/],
  ] as const) {
    await reject(archive(changed(lines, 2, JSON.stringify({ ...JSON.parse(lines[2]!), ...patch }))), reason);
  }
  for (const [index, patch] of [
    [0, { implementation: sha("other") }], [0, { sourceHash: sha("other") }], [0, { prompts: sha("other") }],
    [0, { temperature: 0.5 }], [0, { humanDecision: "accepted" }], [0, { model: models[1] }],
    [1, { requestSha256: sha("other") }], [2, { arm: "repeat" }], [2, { trial: 2 }], [2, { extra: null }],
    [2, { text: "иной ответ" }], [7, { branch: "unchanged" }], [7, { resultSha256: sha("other") }],
  ] as const) {
    await reject(archive(changed(lines, index, JSON.stringify({ ...JSON.parse(lines[index]!), ...patch }))));
  }
  await reject(archive(changed(lines, 2, lines[2]!.replace('"inputTokens":99', '"inputTokens":99,"inputTokens":99'))));
  await reject(archive(changed(lines, 2, lines[2]!.replace('"inputTokens":99', '"inputTokens":99.0'))));
  await reject(archive(changed(lines, 1, " " + lines[1])));
  await reject(archive([...lines.slice(0, 3), ...lines.slice(5, 7), ...lines.slice(3, 5), ...lines.slice(7)]));
  await reject(archive([...lines.slice(0, 5), ...lines.slice(7)]));
  await reject(archive(lines.slice(0, -1)));
  await reject(archive(lines, { calls: 359 }));
  await reject(archive(lines, { contentSha256: sha("other") }));
  await reject(archive(lines).trimEnd());
  await reject(archive(lines) + "{}\n");
});

test("replay enforces both pre-dispatch file capacity and minimum encoded HTTP reply size", async t => {
  const source = write(t, raw);
  const replay = (text: string) => replayRepair([source, sourceHash, codeHash, write(t, text), sha(text)]);
  const excessive = archive(await events(index => index === 5 ? "\x00".repeat(44_000) : invalid.text));
  await assert.rejects(replay(excessive), /Impossible local response size/);
  const escaped = "\x00".repeat(23_050);
  const crowded = archive(await events(() => escaped));
  assert.ok(Buffer.byteLength(crowded) < journalLimit);
  await assert.rejects(replay(crowded), /Insufficient dispatch reserve/);
});

const refusal = JSON.stringify({ schemaVersion: "business-report.v1", status: "insufficient", summary: "Нет данных",
  claims: [], calculations: [], artifactRefs: [], limitations: ["Нет пары значений."] });
const ready = JSON.stringify({ schemaVersion: "business-report.v1", status: "ready", summary: "По таблице.",
  claims: [{ id: "fact", text: "Разница 64.", sourceRefs: ["K3"] }],
  calculations: [{ id: "calc", operation: "difference", operands: [256, 192], result: 64, sourceRefs: ["K1", "K2", "K3"] }],
  artifactRefs: [], limitations: [] });

test("summary keeps all 120 positions, separate budgets and both directions of paired changes", async t => {
  const eligible = new Set(["district-301", "district-302", "district-307", "district-314"]);
  const text = archive(await events(undefined, ({ id, arm, trial }) => {
    if (arm === "original") return { ...invalid, text: eligible.has(id) ? invalid.text : refusal };
    const answer = id === "district-302" ? ready : refusal;
    if (arm === "repair") {
      const pass = id === "district-301" || id === "district-302" && trial !== 3 || id === "district-307" && trial === 3;
      return { ...invalid, text: answer, finish: pass ? "stop" : "length", elapsedMs: 12 };
    }
    const pass = id === "district-302" || id !== "district-314" && trial !== 1;
    return { ...invalid, text: pass ? answer : invalid.text, elapsedMs: 22 };
  }), { calls: 144 });
  const args = [write(t, raw), sourceHash, codeHash, write(t, text), sha(text)];
  const result = await summarizeRepair(args);
  const { original, repair, repeat } = result.policies;
  assert.deepEqual(result.branches, { paired: 12, unchanged: 108 });
  assert.deepEqual([original, repair, repeat].map(p => [p.tasks, p.allThreeExact, p.anyExact, p.attempts.exact]),
    [[40, 5, 5, 15], [40, 6, 8, 21], [40, 6, 8, 22]]);
  assert.deepEqual(result.byTask.repairVsRepeat, { total: 40, both: 5, candidateOnly: 1, baselineOnly: 1, neither: 33 });
  assert.equal(repeat.allThreeCalculations, 1);
  assert.equal(repair.allThreeRefusals, 6);
  assert.deepEqual(repair.attempts.calculation, { expected: 96, exact: 2 });
  assert.deepEqual(repair.attempts.refusal, { expected: 24, exact: 19, observed: 112, onAnswerable: 93 });
  assert.equal(repair.attempts.noIssueButInexact, 93);
  assert.equal(repair.attempts.truncated, 6);
  assert.equal(repeat.attempts.rejected, 5);
  assert.deepEqual(repeat.attempts.issues, { invalid_json: 5 });
  assert.equal(repair.byOperation.difference!.calculation.exact, 2);
  const paired = result.eligiblePairs;
  assert.deepEqual([paired.tasks, paired.positions, paired.repairFirst.total, paired.repeatFirst.total], [4, 12, 6, 6]);
  assert.deepEqual(paired.repairVsRepeat, { total: 12, both: 5, candidateOnly: 1, baselineOnly: 2, neither: 4 });
  assert.equal(paired.repairVsOriginal.candidateOnly, 6);
  assert.equal(paired.repeatVsOriginal.candidateOnly, 7);
  assert.equal(paired.repair.additionalCost.generationMs.sum, 144);
  assert.equal(paired.repeat.additionalCost.generationMs.sum, 264);
  assert.equal(result.measured.calls, 144);
  assert.deepEqual(result.measured.generationMs, { sum: 7008, p50: 55, p95: 89, max: 89 });
  assert.deepEqual(repair.costIncludingOriginal.generationMs, { sum: 6744, p50: 55, p95: 67, max: 67 });
  assert.equal(repeat.costIncludingOriginal.generationMs.sum, 6864);
  assert.equal(repair.costIncludingOriginal.inputTokens, 132 * 99);
  assert.equal(repair.costIncludingOriginal.cachedInputTokens, 132);
  assert.equal(repair.costIncludingOriginal.outputTokens, 132 * 7);
  assert.equal(result.humanDecision, null);
  assert.equal(result.descriptiveOnly, true);
});

test("no eligible draft means identical policies and no additional latency sample", async t => {
  const text = archive(await events(undefined, () => ({ ...invalid, text: refusal })), { calls: 120 });
  const args = [write(t, raw), sourceHash, codeHash, write(t, text), sha(text)];
  const output = await reportSummary(args);
  assert.doesNotMatch(output, /Нет данных|Нет пары|district-|requestSha256/);
  const result = JSON.parse(output);
  assert.deepEqual(result.policies.repair, result.policies.original);
  assert.deepEqual(result.policies.repeat, result.policies.original);
  assert.equal(result.policies.original.allThreeExact, 8);
  assert.deepEqual(result.eligiblePairs.repair.additionalCost.generationMs, { sum: 0, p50: null, p95: null, max: null });
  await assert.rejects(reportSummary(args.slice(0, 4)));
  const short = text.trimEnd();
  await assert.rejects(reportSummary([...args.slice(0, 3), write(t, short), sha(short)]));
});

test("one eligible trial can change the primary score without replacing the other two originals", async t => {
  const text = archive(await events(undefined, ({ id, trial, arm }) => {
    if (id !== "district-301" || trial !== 2) return { ...invalid, text: refusal };
    if (arm === "original") return invalid;
    return { ...invalid, text: refusal.replace("Нет данных", "Только дополнительный ответ"),
      finish: arm === "repair" ? "stop" : "length" };
  }), { calls: 122 });
  const args = [write(t, raw), sourceHash, codeHash, write(t, text), sha(text)];
  const result = await summarizeRepair(args);
  const { original, repair, repeat } = result.policies;
  assert.equal(result.measured.calls, 122);
  assert.equal(result.eligiblePairs.positions, 1);
  assert.deepEqual([original, repair, repeat].map(row => [row.allThreeExact, row.attempts.exact]),
    [[7, 23], [8, 24], [7, 23]]);
  assert.equal(result.byTask.repairVsRepeat.candidateOnly, 1);
  assert.equal(repeat.attempts.truncated, 1);
  assert.equal(repair.costIncludingOriginal.calls, 121);
  assert.equal(repeat.costIncludingOriginal.calls, 121);
  assert.doesNotMatch(JSON.stringify(result), /Только дополнительный ответ|черновик|Нет данных|district-|requestSha256/);
});
