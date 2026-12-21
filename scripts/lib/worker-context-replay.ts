import assert from "node:assert/strict";
import { contextCode, contextReceipt } from "../run-worker-context.js";
import { environment, eventRow, expectRow } from "./local-recording-checks.js";
import { localVersion } from "./offline-ollama.js";
import { sha } from "./report-comparison-cases.js";
import { models } from "./report-profile-study.js";
import { journalLimit, readRecording } from "./report-repair-journal.js";
import { repairLimits } from "./report-repair-trial.js";
import { contextSchedule } from "./worker-context-cases.js";
import { contextLimits, contextTemperature, runContextTrial, type ContextMeasurement } from "./worker-context-trial.js";

export type ContextResult = Awaited<ReturnType<typeof runContextTrial>>;
const lineLimit = contextLimits.responseBytes + 4096;

// Only tool arguments can contain non-integer JSON numbers. For those,
// account for shorter decimal spellings on the wire (e.g. 1e20 instead of
// 21 digits). Shifting the decimal point into the coefficient costs at
// least as much as the digit removed from the exponent.
function checkNumbers(value: unknown, argument = false): number {
  if (typeof value === "number") {
    if (!argument) {
      assert.ok(Number.isSafeInteger(value) && value >= 0, "Invalid runtime number");
      return 0;
    }
    const [mantissa, exponent] = Math.abs(value).toExponential().split("e");
    const digits = mantissa!.replace(".", "");
    const power = Number(exponent) - digits.length + 1;
    const shortest = digits.length + (power === 0 ? 0 : 1 + String(power).length);
    return Math.max(0, String(Math.abs(value)).length - shortest);
  }
  let saved = 0;
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) saved += checkNumbers(item, argument || key === "arguments");
  }
  return saved;
}

// Never ask the model again. Rebuild both prompts using the actual worker,
// tool catalog and a new in-memory gateway for each position.
export async function replayContextWithSchedule(args: readonly string[]) {
  const [name, recordingSha256] = args;
  assert.ok(name && recordingSha256 && args.length === 2, "Expected a recording and its independent digest");
  const raw = readRecording(name, recordingSha256, journalLimit);
  assert.ok(raw.endsWith("\n"), "Unterminated recording");
  const implementation = contextCode();
  const schedule = contextSchedule();
  // A failed selection has three rows. A two-turn position adds one
  // confirmed read and another dispatch/reply pair.
  const max = 2 + schedule.length * 6;
  const lines = raw.slice(0, -1).split("\n", max + 1);
  assert.ok(lines.length >= 2 + schedule.length * 3 && lines.length <= max, "Invalid event count");
  const footer = eventRow(lines.pop(), lineLimit);
  const contentSha256 = sha(raw.slice(0, raw.lastIndexOf("\n", raw.length - 2) + 1));
  assert.ok(footer.event === "complete" && footer.contentSha256 === contentSha256, "Incomplete comparison");
  let cursor = 0, used = 0;
  const next = () => {
    const line = lines[cursor++];
    const value = eventRow(line, lineLimit);
    used += Buffer.byteLength(line!) + 1;
    return value;
  };
  const header = next();
  const { python } = header;
  assert.ok(typeof python === "string" && /^3\.[1-9]\d{1,2}\.(?:0|[1-9]\d{0,3})$/.test(python),
    "Invalid Python version");
  const host = environment(header);
  assert.ok(!/\.0\d/.test(host.node), "Invalid Node version");
  const metadata = {
    format: "agat.worker-context.v1", scope: "open-synthetic-local", implementation,
    scheduleSha256: sha(JSON.stringify(schedule)), positions: schedule.length, calibration: "R01",
    runtime: localVersion, ...host, python,
    model: models[0], temperature: contextTemperature, think: false, limits: contextLimits, humanDecision: null,
  };
  expectRow(header, metadata);
  const results: ContextResult[] = [];
  let calls = 0, reads = 0;
  for (const slot of schedule) {
    const { ref, trial, arm } = slot;
    const result = await runContextTrial(slot, async (turn, body) => {
      const identity = { ref, trial, arm, turn, requestSha256: sha(body) };
      expectRow(next(), { event: "dispatch", ...identity });
      // Mirror newJournal's exact reservation before accepting an observed dispatch.
      assert.ok(used + 6 * repairLimits.replyBytes + 4096 <= journalLimit, "Insufficient dispatch reserve");
      const reply = next();
      const { message, finish, inputTokens, cachedTokens, outputTokens, elapsedMs } = reply;
      const measurement = { message, finish, inputTokens, cachedTokens, outputTokens, elapsedMs };
      expectRow(reply, { event: "reply", ...identity, ...measurement });
      // A message that fits on its own may still exceed the response limit
      // once the required runtime fields are included.
      const envelope = { model: models[0].name, message, done: true, done_reason: finish,
        prompt_eval_count: inputTokens, prompt_eval_cached_count: cachedTokens, eval_count: outputTokens };
      assert.ok(message && typeof message === "object" && !Array.isArray(message) &&
        Object.keys(message).every(key => ["role", "content", "tool_calls"].includes(key)), "Invalid message fields");
      assert.ok(Buffer.byteLength(JSON.stringify(envelope)) - checkNumbers(message) <= contextLimits.responseBytes,
        "Impossible local response size");
      calls++;
      // runContextTrial validates every field before using any recorded data.
      return measurement as ContextMeasurement;
    }, receipt => {
      expectRow(next(), receipt);
      reads++;
    });
    expectRow(next(), contextReceipt(result));
    results.push(result);
  }
  assert.ok(cursor === lines.length && calls === results.length + reads &&
    implementation === contextCode(), "Unexpected events or changed implementation");
  expectRow(footer, { event: "complete", positions: results.length, calls, reads, contentSha256 });
  const replay = { metadata, recordingSha256, contentSha256, calls, reads, results };
  return { replay, schedule };
}

export async function replayContext(args: readonly string[]) {
  return (await replayContextWithSchedule(args)).replay;
}
