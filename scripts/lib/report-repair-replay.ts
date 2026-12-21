import assert from "node:assert/strict";
import { parseStrictJsonText } from "../../apps/coordinator/src/strict-json.js";
import { repairCode } from "../run-report-repair.js";
import { sha } from "./report-comparison-cases.js";
import { models, study } from "./report-profile-study.js";
import { draftByteLimit } from "./report-repair-case.js";
import { journalLimit, readRecording, sourceCases } from "./report-repair-journal.js";
import { localVersion } from "./report-repair-local.js";
import { compareSeries, repairLimits, type Comparison } from "./report-repair-trial.js";

function row(line: string | undefined) {
  assert.ok(line && line.length <= 6 * repairLimits.replyBytes + 4096, "Missing or oversized event");
  let value: unknown;
  try {
    value = parseStrictJsonText(line, "round-trip");
  } catch {
    throw new Error("Invalid recording JSON");
  }
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value) &&
    JSON.stringify(value) === line, "Noncanonical recording");
  return value as Record<string, unknown>;
}

function expectRow(actual: object, expected: object) {
  // Compare the exact fields and field order produced by the writer. Never
  // attach the recorded text to a diagnostic.
  assert.ok(JSON.stringify(actual) === JSON.stringify(expected), "Unexpected event or content");
}

function environment({ node, platform, arch }: Record<string, unknown>) {
  assert.ok(typeof node === "string" && /^v[1-9]\d{0,2}\.\d{1,4}\.\d{1,4}$/.test(node), "Invalid Node version");
  const [major, minor] = node.slice(1).split(".").map(Number);
  assert.ok(major! > 22 || major === 22 && minor! >= 13, "Unsupported Node version");
  assert.ok(typeof platform === "string" && /^[a-z0-9_]{1,24}$/.test(platform) &&
    typeof arch === "string" && /^[a-z0-9_]{1,24}$/.test(arch), "Invalid runtime labels");
  return { node, platform, arch };
}

// Source, original code and comparison digests are provided separately by
// the operator. The comparison implementation must match the checkout.
export async function replayRepair(args: readonly string[]) {
  const [source, sourceHash, codeHash, recording, recordingHash] = args;
  assert.ok(source && sourceHash && codeHash && recording && recordingHash &&
    args.length === 5 && source !== recording, "Expected two independent recordings and three digests");
  const raw = readRecording(recording, recordingHash, journalLimit);
  assert.ok(raw.endsWith("\n"), "Unterminated recording");
  const items = sourceCases(source, sourceHash, codeHash);
  // Two events per generation, at most three generations per position.
  const max = 2 + 7 * items.length;
  const lines = raw.slice(0, -1).split("\n", max + 1);
  assert.ok(lines.length >= 2 + 3 * items.length && lines.length <= max, "Invalid event count");
  let index = 0, used = 0;
  const next = () => {
    const line = lines[index++];
    const value = row(line);
    used += Buffer.byteLength(line!) + 1;
    return value;
  };
  const header = next();
  const implementation = repairCode();
  const metadata = {
    format: "agat.report-repair.v1", scope: "open-synthetic-local", sourceHash, codeHash, implementation,
    schema: study.version, runtime: localVersion, ...environment(header),
    model: models[0], temperature: study.temperature, think: false, draftByteLimit, limits: repairLimits,
    positions: items.length, prompts: sha(JSON.stringify(items.map(item => item.original()))), humanDecision: null,
  };
  expectRow(header, metadata);
  const comparisons: Comparison[] = [];
  let calls = 0;
  const results = compareSeries(items, async ({ id, trial, arm, body }) => {
    const identity = { id, trial, arm, requestSha256: sha(body) };
    expectRow(next(), { event: "dispatch", ...identity });
    // The writer reserves capacity for the most heavily escaped possible
    // reply before dispatch, even if the actual answer turns out shorter.
    assert.ok(used + 6 * repairLimits.replyBytes + 4096 <= journalLimit, "Insufficient dispatch reserve");
    const recorded = next();
    const { text, finish, inputTokens, cachedTokens, outputTokens, elapsedMs } = recorded;
    const measurement = { text, finish, inputTokens, cachedTokens, outputTokens, elapsedMs };
    expectRow(recorded, { event: "reply", ...identity, ...measurement });
    assert.ok(typeof text === "string" && (finish === "stop" || finish === "length") &&
      typeof inputTokens === "number" && typeof cachedTokens === "number" &&
      typeof outputTokens === "number" && typeof elapsedMs === "number", "Invalid recorded reply");
    // The transport envelope is not archived. Its smallest possible encoding
    // with all mandatory fields must still fit the original local HTTP cap.
    const envelope = { model: models[0].name, message: { role: "assistant", content: text },
      done: true, done_reason: finish, prompt_eval_count: inputTokens,
      prompt_eval_cached_count: cachedTokens, eval_count: outputTokens };
    assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= 256 * 1024, "Impossible local response size");
    calls++;
    // compareSeries validates every value and applies the original eligibility,
    // token, length and timing rules before using the result.
    return { text, finish, inputTokens, cachedTokens, outputTokens, elapsedMs };
  });
  for await (const pair of results) {
    expectRow(next(), { event: "position", id: pair.id, trial: pair.trial, branch: pair.branch,
      calls: pair.calls.length, resultSha256: sha(JSON.stringify(pair)) });
    comparisons.push(pair);
  }
  assert.ok(index === lines.length - 1 && comparisons.length === items.length, "Missing or extra events");
  const contentSha256 = sha(raw.slice(0, raw.length - lines[index]!.length - 1));
  expectRow(next(), { event: "complete", positions: comparisons.length, calls, contentSha256 });
  assert.ok(repairCode() === implementation, "Implementation changed during replay");
  return { metadata, recordingHash, calls, comparisons };
}
