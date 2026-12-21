import assert from "node:assert/strict";
import test from "node:test";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { models } from "../../../scripts/lib/report-profile-study.js";
import { draftByteLimit, repairCases } from "../../../scripts/lib/report-repair-case.js";
import { compareDraft, compareSeries, repairLimits, timedMeasure, type Generation, type Measurement }
  from "../../../scripts/lib/report-repair-trial.js";
import { studySeries } from "./report-study-log-fixture.js";

const sample = studySeries();
const log = sample.log();
const cases = repairCases(log, sample.header.codeSha256, sha(log));
const first = cases[0]!;
const refusal = JSON.stringify({ schemaVersion: "business-report.v1", status: "insufficient",
  summary: "Недостаточно данных.", claims: [], calculations: [], artifactRefs: [], limitations: ["Нет пары."] });
const invalid: Measurement = { text: "broken", finish: "stop", inputTokens: 10, cachedTokens: 0, outputTokens: 3, elapsedMs: 40 };

test("one paired correction and one repeat, same source, separate measurements and no best-of selection", async () => {
  const seen: Generation[] = [];
  const result = await compareDraft(first, async request => {
    seen.push(request);
    return request.arm === "repair" ? { ...invalid, text: refusal, outputTokens: 70 } : invalid;
  });
  assert.equal(result.branch, "paired");
  assert.deepEqual(result.calls.map(c => c.arm), ["original", "repair", "repeat"]);
  assert.deepEqual(result.calls.map(c => c.outputTokens), [3, 70, 3]);
  assert.deepEqual(result.calls.map(c => c.score?.exact), [false, true, false]);
  assert.ok(result.calls.every(c => c.score?.humanDecision === null));
  const [base, repair, repeat] = seen.map(request => JSON.parse(request.body));
  assert.deepEqual(repeat.messages, base.messages);
  assert.deepEqual(repair.options, repeat.options);
  assert.notEqual(base.options.seed, repeat.options.seed);
  assert.deepEqual(JSON.parse(repair.messages[1].content),
    { ...JSON.parse(base.messages[1].content), draft: invalid.text, issue: "invalid_json" });
  for (const [i, request] of seen.entries()) {
    const body = JSON.parse(request.body);
    assert.equal(result.calls[i]!.requestSha256, sha(request.body));
    assert.equal(body.model, models[0].name);
    assert.equal(body.options.num_predict, repairLimits.outputTokens);
    assert.equal(body.options.num_ctx, repairLimits.context);
    assert.equal(body.think, false);
    assert.equal(body.stream, false);
    assert.equal(body.tools, undefined);
  }
});

test("an incomplete response, refusal, oversized draft or escaped request never unlocks another call", async () => {
  for (const [reply, branch] of [
    [{ ...invalid, text: refusal }, "unchanged"],
    [{ ...invalid, text: refusal, finish: "length" }, "incomplete"],
    [{ ...invalid, text: "x".repeat(draftByteLimit + 1) }, "draft_limit"],
    [{ ...invalid, text: "\u0000".repeat(5000) }, "input_limit"],
  ] as const) {
    let calls = 0;
    const record = await compareDraft(first, async () => { calls++; return reply; });
    assert.equal(calls, 1);
    assert.equal(record.branch, branch);
    if (branch === "incomplete") assert.equal(record.calls[0]!.score, null);
  }
  const partial = await compareDraft(first, async r => r.arm === "original" ? invalid :
    { ...invalid, text: refusal, finish: "length" });
  assert.deepEqual(partial.calls.map(r => r.score?.exact), [false, undefined, undefined]);
});

test("invalid usage, missing measurements and exhausted budgets stop the series at the offending call", async () => {
  for (const changes of [
    { outputTokens: 0 }, { outputTokens: 0.4 }, { outputTokens: repairLimits.outputTokens + 1 },
    { inputTokens: repairLimits.context - repairLimits.outputTokens + 1 }, { inputTokens: NaN },
    { cachedTokens: undefined }, { cachedTokens: -1 }, { cachedTokens: 11 }, { cachedTokens: 0.5 },
    { elapsedMs: 0 }, { elapsedMs: repairLimits.timeoutMs + 1 }, { text: "x".repeat(repairLimits.replyBytes + 1) },
    { text: "\ud800" }, { text: undefined }, { finish: "unknown" }, { cost: null },
  ]) {
    const order: string[] = [];
    await assert.rejects(compareDraft(first, async request => {
      order.push(request.arm);
      return request.arm === "original" ? invalid : { ...invalid, ...changes } as Measurement;
    }));
    assert.deepEqual(order, ["original", "repair"]);
  }
});

test("timeout aborts the pending local request even when the sender never settles", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals: AbortSignal[] = [];
  const result = compareDraft(first, timedMeasure((_, signal) => {
    signals.push(signal);
    return new Promise(() => {});
  }));
  t.mock.timers.tick(repairLimits.timeoutMs);
  await assert.rejects(result, /timed out/);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, true);
});

test("the full prechecked schedule caps each arm and a failed call cannot advance the experiment", async () => {
  let calls = 0;
  const run = compareSeries(cases, async () => { calls++; return invalid; });
  let repairedFirst = 0;
  let rows = 0;
  for await (const pair of run) {
    assert.deepEqual(pair.calls.map(c => c.arm).sort(), ["original", "repair", "repeat"]);
    if (pair.calls[1]!.arm === "repair") repairedFirst++;
    rows++;
  }
  assert.equal(rows, 120);
  assert.equal(calls, 360);
  assert.equal(repairedFirst, 60);
  for (const changed of [cases.slice(1), [...cases.slice(0, -1), first]]) {
    await assert.rejects(compareSeries(changed, async () => { calls++; return invalid; }).next());
    assert.equal(calls, 360);
  }
  const interrupted = compareSeries(cases, async request => {
    calls++;
    if (request.arm === "repair") throw new Error("no measurement");
    return invalid;
  });
  await assert.rejects(interrupted.next(), /no measurement/);
  assert.ok((await interrupted.next()).done);
  assert.equal(calls, 362);
});

test("a truncated arm never changes the other score in either order", async () => {
  for (const trial of [1, 2]) {
    const item = cases.find(entry => entry.id === first.id && entry.trial === trial)!;
    const record = await compareDraft(item, async request => request.arm === "original" ? invalid :
      { ...invalid, text: refusal, finish: request.arm === "repair" ? "length" : "stop" });
    assert.deepEqual(record.calls.map(c => c.finish), trial === 1 ? ["stop", "length", "stop"] : ["stop", "stop", "length"]);
    assert.equal(record.calls.find(c => c.arm === "repair")!.score, null);
    assert.equal(record.calls.find(c => c.arm === "repeat")!.score?.exact, true);
  }
});

test("record each measurement before the next call, even if the pair never finishes", async () => {
  for (const failed of ["request", "write"]) {
    const actions: string[] = [];
    const run = compareSeries(cases, async request => {
      actions.push("request " + request.arm);
      if (request.arm === "repeat") throw new Error("request");
      return invalid;
    }, async call => {
      assert.equal(call.id, first.id);
      assert.equal(call.trial, first.trial);
      assert.equal(call.outputTokens, invalid.outputTokens);
      assert.ok(Object.isFrozen(call));
      await Promise.resolve();
      actions.push("write " + call.arm);
      if (failed === "write" && call.arm === "repair") throw new Error("write");
    });
    await assert.rejects(run.next(), { message: failed });
    assert.deepEqual(actions, ["request original", "write original", "request repair", "write repair",
      ...(failed === "request" ? ["request repeat"] : [])]);
    assert.ok((await run.next()).done);
  }
});
