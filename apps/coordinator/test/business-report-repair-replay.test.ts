import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { repairCode } from "../../../scripts/run-report-repair.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { models, study } from "../../../scripts/lib/report-profile-study.js";
import { draftByteLimit, repairCases } from "../../../scripts/lib/report-repair-case.js";
import { journalLimit, privatePath } from "../../../scripts/lib/report-repair-journal.js";
import { localVersion } from "../../../scripts/lib/report-repair-local.js";
import { replayRepair } from "../../../scripts/lib/report-repair-replay.js";
import { compareSeries, repairLimits } from "../../../scripts/lib/report-repair-trial.js";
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
async function events(followUp: (index: number) => string = () => invalid.text) {
  const lines = [JSON.stringify({
    format: "agat.report-repair.v1", scope: "open-synthetic-local", sourceHash, codeHash, implementation: repairCode(),
    schema: study.version, runtime: localVersion, node: "v22.13.0", platform: "linux", arch: "x64",
    model: models[0], temperature: study.temperature, think: false, draftByteLimit, limits: repairLimits,
    positions: 120, prompts: sha(JSON.stringify(items.map(item => item.original()))), humanDecision: null,
  })];
  for await (const pair of compareSeries(items, async request => {
    const { id, trial, arm, body } = request;
    const identity = { id, trial, arm, requestSha256: sha(body) };
    const reply = arm === "original" ? invalid : { ...invalid, text: followUp(lines.length),
      finish: arm === "repeat" ? "length" as const : "stop" as const };
    lines.push(JSON.stringify({ event: "dispatch", ...identity }));
    lines.push(JSON.stringify({ event: "reply", ...identity, ...reply }));
    return reply;
  })) {
    lines.push(JSON.stringify({ event: "position", id: pair.id, trial: pair.trial, branch: "paired",
      calls: 3, resultSha256: sha(JSON.stringify(pair)) }));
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
