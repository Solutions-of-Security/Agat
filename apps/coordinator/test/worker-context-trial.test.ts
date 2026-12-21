import assert from "node:assert/strict";
import test from "node:test";
import { contextSchedule } from "../../../scripts/lib/worker-context-cases.js";
import { contextLimits, runContextTrial, type ContextMeasurement } from "../../../scripts/lib/worker-context-trial.js";

const plan = contextSchedule();
const first = plan[0]!;
const call = { id: "call_1", function: { index: 0, name: "ledger__reserved", arguments: { ref: "R01" } } };
const measure = { inputTokens: 50, cachedTokens: 35, outputTokens: 20, elapsedMs: 150, finish: "stop" as const };
const selection = { ...measure, message: { role: "assistant", content: "", tool_calls: [call] } };
const answer = { ...measure, message: { role: "assistant", content: JSON.stringify({
  ref: "R01", value: 13, result: 69, sources: ["K1", "K3"],
}) } };

test("each variant delivers exactly the chosen observation and keeps all measurements", async () => {
  for (const slot of plan.slice(0, 4)) {
    const trial = await runContextTrial(slot, async (turn, body) => {
      const input = JSON.parse(body);
      assert.equal(input.think, false);
      assert.equal(input.stream, false);
      assert.equal(input.options.num_predict, contextLimits.output);
      assert.equal(input.messages[1].content, slot.text);
      if (turn === "select") {
        assert.equal(input.tools.length, slot.onDemand ? 1 : 4);
        assert.equal(input.messages.length, 2);
        assert.equal(input.options.seed, slot.seed);
        return selection;
      }
      assert.ok(!("tools" in input));
      assert.equal(input.options.seed, slot.seed + 1000);
      assert.equal(input.format, "json");
      assert.equal(input.messages.length, 4);
      assert.deepEqual(input.messages[2], selection.message);
      assert.deepEqual(input.messages[3], { role: "tool", tool_name: call.function.name,
        tool_call_id: call.id, content: '{"ref":"R01","value":13}' });
      return answer;
    });
    assert.equal(trial.outcome, "exact");
    assert.equal(trial.humanDecision, null);
    assert.equal(trial.reads, 1);
    assert.deepEqual(trial.costs.map(cost => [cost.turn, cost.outputTokens]), [["select", 20], ["answer", 20]]);
    assert.ok(!JSON.stringify(trial).includes("ledger__reserved"));
  }
});

test("no action or synthesis on a truncated, ambiguous or wrong choice, even for a leased tool", async () => {
  for (const tool_calls of [[], [call, call], [{ ...call, id: "" }], [{ ...call, extra: true }],
    [{ ...call, function: { ...call.function, name: "ledger__rate" } }],
    [{ ...call, function: { ...call.function, arguments: { ref: "R02" } } }],
    [{ ...call, function: { ...call.function, arguments: { ref: "R01", extra: true } } }]]) {
    const trial = await runContextTrial(first, async turn => {
      assert.equal(turn, "select");
      return { ...selection, message: { ...selection.message, tool_calls } };
    });
    assert.equal(trial.outcome, "wrong_selection");
    assert.equal(trial.reads, 0);
    assert.equal(trial.costs.length, 1);
  }
  const partial = await runContextTrial(first, async () => ({ ...selection, finish: "length" }));
  assert.equal(partial.outcome, "selection_limit");
  assert.equal(partial.reads, 0);
});

test("a second request, a truncated answer or an inexact response never earns credit", async () => {
  for (const [last, expected] of [
    [selection, "second_call"], [{ ...answer, finish: "length" }, "answer_limit"],
    [{ ...answer, message: { role: "assistant", content: "{}" } }, "inexact"],
  ] as const) {
    const trial = await runContextTrial(first, async turn => turn === "select" ? selection : last);
    assert.equal(trial.outcome, expected);
    assert.equal(trial.reads, 1);
    assert.equal(trial.costs.length, 2);
  }
});

test("check context before generation and reject a call with unknown cost", async () => {
  let calls = 0;
  await assert.rejects(runContextTrial({ ...first, text: "я".repeat(17000) }, async () => {
    calls++;
    return selection;
  }), /Insufficient comparison context/);
  assert.equal(calls, 0);
  for (const changes of [{ cachedTokens: 51 }, { outputTokens: 513 }, { inputTokens: 32768 }, { elapsedMs: 90001 },
    { inputTokens: undefined }, { cachedTokens: -1 }]) {
    await assert.rejects(runContextTrial(first, async turn => {
      assert.equal(turn, "select");
      return { ...selection, ...changes } as ContextMeasurement;
    }), /Invalid comparison measurement/);
  }
});

test("an empty final tool list is no new call and a malformed one is not a completion", async () => {
  const run = (tool_calls: unknown) => runContextTrial(first, async turn => turn === "select"
    ? selection : { ...answer, message: { ...answer.message, tool_calls } });
  const success = await run([]);
  assert.equal(success.outcome, "exact");
  assert.equal(success.reads, 1);
  await assert.rejects(run({}), /Invalid final tool list/);
  const withText = await runContextTrial(first, async () => ({
    ...selection, message: { ...selection.message, content: "Сначала прочитаю." },
  }));
  assert.equal(withText.outcome, "wrong_selection");
  assert.equal(withText.reads, 0);
});
