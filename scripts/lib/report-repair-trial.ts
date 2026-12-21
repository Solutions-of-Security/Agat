import assert from "node:assert/strict";
import { operations, sha } from "./report-comparison-cases.js";
import { models, study, studyCases, studySchedule } from "./report-profile-study.js";
import { draftByteLimit, type RepairCase } from "./report-repair-case.js";
import { fields } from "./report-trial-checks.js";

export const repairLimits = Object.freeze({
  callsPerArmPerTrial: 1, outputTokens: 1536, context: study.contextWindow,
  requestBytes: 24_576, replyBytes: 65_536, timeoutMs: 90_000,
  paidRequests: 0, toolCalls: 0,
});
export type Arm = "original" | "repair" | "repeat";
export type Generation = Readonly<{ id: string; trial: number; arm: Arm; body: string }>;
export type Reply = { text: string; finish: "stop" | "length"; inputTokens: number; cachedTokens: number; outputTokens: number };
export type Measurement = Reply & { elapsedMs: number };
export type Measure = (request: Generation) => Promise<Measurement>;
export type ObservedCall = Readonly<Measurement & {
  id: string; trial: number; arm: Arm; requestSha256: string;
}>;
type RecordCall = (call: ObservedCall) => void | Promise<void>;
export type Send = (body: string, signal: AbortSignal) => Promise<Reply>;

// Charge the time until the full response has been read. A timeout aborts the
// series, including the other arm. Never reissue a generation with unknown cost.
export function timedMeasure(send: Send): Measure {
  return async ({ body }) => {
    const control = new AbortController();
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        control.abort();
        reject(new Error("Local generation timed out"));
      }, repairLimits.timeoutMs);
    });
    try {
      const result = await Promise.race([send(body, control.signal), deadline]);
      return { ...result, elapsedMs: Math.ceil(performance.now() - start) };
    } finally {
      clearTimeout(timer);
    }
  };
}

function request(item: RepairCase, arm: Arm, messages: ReturnType<RepairCase["original"]>): Generation {
  // Use the same new seed for both second calls. Neither sees the other's output.
  const phase = arm === "original" ? "first" : "second";
  const seed = parseInt(sha(JSON.stringify([item.id, item.trial, phase])).slice(0, 7), 16);
  const body = JSON.stringify({ model: models[0].name, messages, stream: false, think: false,
    options: { temperature: study.temperature, num_predict: repairLimits.outputTokens, num_ctx: repairLimits.context, seed } });
  return Object.freeze({ id: item.id, trial: item.trial, arm, body });
}

async function capture(item: RepairCase, generation: Generation, measure: Measure, record?: RecordCall) {
  assert.ok(Buffer.byteLength(generation.body) <= repairLimits.requestBytes, "Request exceeds local budget");
  const result = await measure(generation);
  fields({ ...result }, ["text", "finish", "inputTokens", "cachedTokens", "outputTokens", "elapsedMs"]);
  const { text, finish, inputTokens, cachedTokens, outputTokens, elapsedMs } = result;
  assert.ok(typeof text === "string" && Buffer.byteLength(text) <= repairLimits.replyBytes &&
    Buffer.from(text).toString("utf8") === text, "Unusable reply");
  assert.ok(finish === "stop" || finish === "length", "Unknown stop reason");
  assert.ok(Number.isSafeInteger(inputTokens) && inputTokens > 0 &&
    inputTokens + repairLimits.outputTokens <= repairLimits.context, "Missing or excessive input token count");
  assert.ok(Number.isSafeInteger(cachedTokens) && cachedTokens >= 0 &&
    cachedTokens <= inputTokens, "Missing or invalid cached input count");
  assert.ok(Number.isSafeInteger(outputTokens) && outputTokens > 0 &&
    outputTokens <= repairLimits.outputTokens, "Missing or excessive output token count");
  assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs > 0 &&
    elapsedMs <= repairLimits.timeoutMs, "Missing duration or generation timeout");
  // Persist the measured cost before scoring or dispatching the next arm.
  const call = { arm: generation.arm, requestSha256: sha(generation.body), text, finish, inputTokens, cachedTokens, outputTokens, elapsedMs };
  await record?.(Object.freeze({ id: item.id, trial: item.trial, ...call }));
  // Never grant credit for a partial JSON reply, even if it happens to parse.
  return { ...call, score: finish === "stop" ? item.score(text) : null };
}

const blocks = new Map(studyCases().tasks.map(({ id }, index) => [id, Math.floor(index / operations.length)]));

export async function compareDraft(item: RepairCase, measure: Measure, observe?: RecordCall) {
  const original = await capture(item, request(item, "original", item.original()), measure, observe);
  const calls = [original];
  const record = { id: item.id, trial: item.trial, calls };
  if (original.finish !== "stop") return { ...record, branch: "incomplete" as const };
  if (Buffer.byteLength(original.text) > draftByteLimit) return { ...record, branch: "draft_limit" as const };
  const messages = item.repair(original.text);
  if (!messages) return { ...record, branch: "unchanged" as const };

  const repair = request(item, "repair", messages);
  const repeat = request(item, "repeat", item.original());
  // Bound the fully serialized prompt, including escaping, before either call.
  if (Buffer.byteLength(repair.body) > repairLimits.requestBytes) return { ...record, branch: "input_limit" as const };
  // Balance order by repetition and block of four operations, not by the observed scores.
  const order = (blocks.get(item.id)! + item.trial) % 2 === 1 ? [repair, repeat] : [repeat, repair];
  for (const next of order) calls.push(await capture(item, next, measure, observe));
  return { ...record, branch: "paired" as const };
}

export type Comparison = Awaited<ReturnType<typeof compareDraft>>;

// Every arm has one slot per scheduled pair. Unused calls cannot be borrowed.
// Read the entire schedule before dispatching even the first generation.
export async function* compareSeries(items: readonly RepairCase[], measure: Measure, observe?: RecordCall) {
  const order = studySchedule(studyCases().tasks).filter(row => row.arm === "single");
  const cases = [...items];
  assert.equal(cases.length, order.length);
  for (const [i, item] of cases.entries()) {
    assert.ok(item.id === order[i]!.id && item.trial === order[i]!.trial, "Unexpected trial order");
  }
  for (const item of cases) yield await compareDraft(item, measure, observe);
}
