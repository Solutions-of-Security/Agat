import assert from "node:assert/strict";
import test from "node:test";
import { checkCitationMeasurement, citationLimits, planCitations, type CitationRequest }
  from "../../../scripts/lib/report-citation-trial.js";
import { citationInputs } from "../../../scripts/lib/report-citation-input.js";
import { compareDraft } from "../../../scripts/lib/report-repair-trial.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { studyCases } from "../../../scripts/lib/report-profile-study.js";
import { repairCases } from "../../../scripts/lib/report-repair-case.js";
import { studySeries } from "./report-study-log-fixture.js";

const fixture = studySeries();
const raw = fixture.log();
const items = repairCases(raw, fixture.header.codeSha256, sha(raw));
const plan = planCitations(items);
const refusal = JSON.stringify({ schemaVersion: "business-report.v1", status: "insufficient", summary: "Нет данных.",
  claims: [], calculations: [], limitations: ["Нет пары значений."], artifactRefs: [] });
const reply = { text: refusal, finish: "stop" as const, inputTokens: 800, cachedTokens: 650, outputTokens: 70, elapsedMs: 400 };

test("one matched pair per position, balanced within operation, repetition and notice availability", async () => {
  const { tasks } = studyCases();
  const expected = citationInputs(items.map(item => item.original()));
  const groups = new Map<string, string[]>();
  const jobs: CitationRequest[] = [];
  const seeds = new Set<number>();
  let index = 0;
  for await (const pair of plan.run(async job => {
    assert.ok(Object.isFrozen(job));
    assert.equal(job.requestSha256, sha(job.body));
    assert.ok(Buffer.byteLength(job.body) <= citationLimits.requestBytes);
    jobs.push(job);
    return reply;
  })) {
    const source = items[index++]!;
    const task = tasks.find(t => t.id === pair.id)!;
    assert.deepEqual([pair.id, pair.trial], [source.id, source.trial]);
    assert.equal(pair.calls.length, 2);
    assert.equal(pair.humanDecision, null);
    assert.equal(pair.hasHint, task.expected !== null);
    const key = [task.table.operation, pair.trial, pair.hasHint].join("/");
    const group = groups.get(key) ?? [];
    group.push(pair.calls[0]!.arm);
    groups.set(key, group);
    const both = jobs.slice(-2);
    assert.deepEqual(both.map(job => job.position), [1, 2]);
    assert.deepEqual(both.map(job => job.arm).sort(), ["control", "guided"]);
    const plain = JSON.parse(both.find(job => job.arm === "control")!.body);
    const shown = JSON.parse(both.find(job => job.arm === "guided")!.body);
    assert.deepEqual(plain.messages, source.original());
    assert.deepEqual(shown.messages, expected[index - 1]!.guided);
    await compareDraft(source, async previous => {
      assert.equal(previous.arm, "original");
      assert.equal(previous.body, both.find(job => job.arm === "control")!.body);
      return { ...reply, finish: "length" };
    });
    assert.deepEqual(plain, { ...shown, messages: plain.messages });
    assert.equal(plain.options.num_predict, 1536);
    assert.equal(plain.options.num_ctx, 32768);
    seeds.add(plain.options.seed);
    assert.equal(both[0]!.body !== both[1]!.body, pair.hasHint);
    assert.deepEqual(pair.calls.map(call => call.requestSha256), both.map(job => job.requestSha256));
    assert.ok(pair.calls.every(call => call.score?.exact === !pair.hasHint && call.score.humanDecision === null));
    assert.ok(!JSON.stringify(pair).includes("Нет пары значений."));
  }
  assert.equal(index, 120);
  assert.equal(jobs.length, 240);
  assert.equal(seeds.size, 120);
  assert.equal(groups.size, 24);
  for (const group of groups.values()) {
    assert.equal(group.filter(arm => arm === "control").length, group.length / 2);
  }
  assert.equal(planCitations(items).planSha256, plan.planSha256);
});

test("a truncated plausible refusal consumes a turn but receives no credit", async () => {
  let count = 0;
  const run = plan.run(async () => ++count === 1 ? { ...reply, finish: "length" } : reply);
  const first = await run.next();
  assert.ok(!first.done);
  assert.ok(!first.value.hasHint);
  const [a, b] = first.value.calls;
  assert.equal(a!.score, null);
  assert.equal(a!.outputTokens, 70);
  assert.equal(b!.score?.exact, true);
  assert.equal(a!.requestSha256, b!.requestSha256);
  await run.return(undefined);
  assert.equal(count, 2);
});

test("an unknown expense or a rejected measurement ends the series without a retry", async () => {
  let count = 0;
  const failed = plan.run(async () => {
    if (++count === 2) throw new Error("lost second reply");
    return reply;
  });
  await assert.rejects(failed.next(), /lost second reply/);
  assert.equal((await failed.next()).done, true);
  assert.equal(count, 2);
  count = 0;
  const invalid = plan.run(async () => {
    count++;
    return { ...reply, cachedTokens: 801 };
  });
  await assert.rejects(invalid.next(), /Invalid citation measurement/);
  assert.equal((await invalid.next()).done, true);
  assert.equal(count, 1);
  for (const patch of [{ inputTokens: 32768 }, { inputTokens: 0 }, { cachedTokens: -1 }, { elapsedMs: 0 },
    { outputTokens: 0 }, { elapsedMs: 90001 }, { outputTokens: 1537 }, { text: "ю".repeat(32769) },
    { text: "\ud800" }, { extra: true }]) {
    assert.throws(() => checkCitationMeasurement({ ...reply, ...patch }));
  }
});

test("the last question and both request sizes are checked before the first model call", () => {
  assert.throws(() => planCitations(items.slice(1)), /Incomplete citation schedule/);
  assert.throws(() => planCitations(items.slice().reverse()), /Unexpected citation position/);
  const original = items.at(-1)!;
  const oversized = original.original();
  oversized[0]!.content += "x".repeat(25_000);
  assert.throws(() => planCitations([...items.slice(0, -1), { ...original, original: () => oversized }]),
    /Excessive citation request/);
  assert.throws(() => planCitations([...items.slice(0, -1), { ...original, original: items[0]!.original }]),
    /Unexpected question/);
});

test("a second request that exceeds the byte limit only with the hint stops the whole plan", async () => {
  const selected = items[1]!;
  const messages = selected.original();
  const [pair] = citationInputs([messages]);
  assert.ok(pair?.hasHint);
  let padding = -1;
  await compareDraft(selected, async previous => {
    padding = citationLimits.requestBytes - Buffer.byteLength(previous.body);
    return { ...reply, finish: "length" };
  });
  assert.ok(padding > 0);
  messages[0]!.content += "x".repeat(padding);
  const atLimit = { ...selected, original: () => messages };
  await compareDraft(atLimit, async previous => {
    assert.equal(Buffer.byteLength(previous.body), citationLimits.requestBytes);
    return { ...reply, finish: "length" };
  });
  assert.throws(() => planCitations([items[0]!, atLimit, ...items.slice(2)]), /Excessive citation request/);
});

test("two identical requests of exactly the allowed size can actually run", async () => {
  const source = items[0]!;
  const messages = source.original();
  await compareDraft(source, async previous => {
    messages[0]!.content += "x".repeat(citationLimits.requestBytes - Buffer.byteLength(previous.body));
    return { ...reply, finish: "length" };
  });
  const bounded = planCitations([{ ...source, original: () => messages }, ...items.slice(1)]);
  const sizes: number[] = [];
  const run = bounded.run(async job => {
    sizes.push(Buffer.byteLength(job.body));
    return reply;
  });
  const first = await run.next();
  assert.ok(!first.done && !first.value.hasHint);
  assert.deepEqual(sizes, [24_576, 24_576]);
  await run.return(undefined);
});
