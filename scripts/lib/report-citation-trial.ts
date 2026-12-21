import assert from "node:assert/strict";
import { citationInputs } from "./report-citation-input.js";
import { operations, sha } from "./report-comparison-cases.js";
import { models, study, studyCases, studySchedule } from "./report-profile-study.js";
import type { RepairCase } from "./report-repair-case.js";
import { repairLimits, type Measurement } from "./report-repair-trial.js";
import { fields } from "./report-trial-checks.js";

export const citationLimits = Object.freeze({ ...repairLimits, positions: 120, generations: 240 });
type Arm = "control" | "guided";
export type CitationRequest = Readonly<{ id: string; trial: number; position: number;
  arm: Arm; body: string; requestSha256: string }>;
type Generate = (request: CitationRequest) => Promise<Measurement>;
type Pair = ReturnType<typeof citationInputs>[number];

function request(item: Pick<RepairCase, "id" | "trial">, pair: Pair, arm: Arm, position: number): CitationRequest {
  const { id, trial } = item;
  // Reproduce the first draft's seed. Both variants get the same full budget.
  const seed = parseInt(sha(JSON.stringify([id, trial, "first"])).slice(0, 7), 16);
  const body = JSON.stringify({ model: models[0].name, messages: pair[arm], stream: false, think: false,
    options: { temperature: study.temperature, num_predict: citationLimits.outputTokens,
      num_ctx: citationLimits.context, seed } });
  const size = Buffer.byteLength(body);
  assert.ok(size <= citationLimits.requestBytes && size + 512 + 32 + citationLimits.outputTokens <= citationLimits.context,
    "Excessive citation request");
  return Object.freeze({ id, trial, position, arm, body, requestSha256: sha(body) });
}

export function checkCitationMeasurement(data: Measurement) {
  fields({ ...data }, ["text", "finish", "inputTokens", "cachedTokens", "outputTokens", "elapsedMs"]);
  const { text, finish, inputTokens, cachedTokens, outputTokens, elapsedMs } = data;
  assert.ok(typeof text === "string" && Buffer.byteLength(text) <= citationLimits.replyBytes &&
    Buffer.from(text).toString("utf8") === text && (finish === "stop" || finish === "length"), "Invalid citation reply");
  assert.ok(Number.isSafeInteger(inputTokens) && inputTokens > 0 &&
    inputTokens + citationLimits.outputTokens <= citationLimits.context &&
    Number.isSafeInteger(cachedTokens) && cachedTokens >= 0 && cachedTokens <= inputTokens &&
    Number.isSafeInteger(outputTokens) && outputTokens > 0 && outputTokens <= citationLimits.outputTokens &&
    Number.isSafeInteger(elapsedMs) && elapsedMs > 0 && elapsedMs <= citationLimits.timeoutMs,
    "Invalid citation measurement");
}

async function observe(job: CitationRequest, score: RepairCase["score"], generate: Generate) {
  const observation = await generate(job);
  checkCitationMeasurement(observation);
  const { text, finish, inputTokens, cachedTokens, outputTokens, elapsedMs } = observation;
  return {
    arm: job.arm, position: job.position, requestSha256: job.requestSha256, requestBytes: Buffer.byteLength(job.body),
    replySha256: sha(text), finish, inputTokens, cachedTokens, outputTokens, elapsedMs,
    score: finish === "stop" ? score(text) : null,
  };
}

// Preflight all requests before contacting the runtime. Balance first position
// within operation, repetition and notice availability. Zero-notice pairs are
// repeated controls, not an excuse to skip a generation or borrow its budget.
export function planCitations(cases: readonly RepairCase[]) {
  const order = studySchedule(studyCases().tasks).filter(row => row.arm === "single");
  assert.ok(cases.length === order.length && order.length === citationLimits.positions, "Incomplete citation schedule");
  const items = cases.map((item, i) => {
    const slot = order[i]!;
    assert.ok(item.id === slot.id && item.trial === slot.trial, "Unexpected citation position");
    return { id: item.id, trial: item.trial, score: item.score, original: item.original() };
  });
  const inputs = citationInputs(items.map(item => item.original));
  const counts = new Map<string, number>();
  const schedule = items.map((item, i) => {
    const pair = inputs[i]!;
    const { id, trial, score } = item;
    const payload = JSON.parse(pair.control[1]!.content);
    assert.ok(sha(JSON.stringify(payload.request)) === order[i]!.inputSha256, "Unexpected question");
    const operation = payload.request.table.operation;
    const stratum = JSON.stringify([trial, operation, pair.hasHint]);
    const index = counts.get(stratum) ?? 0;
    counts.set(stratum, index + 1);
    const first = (index + trial) % 2 === 1 ? "control" : "guided";
    const a = request(item, pair, first, 1);
    const b = request(item, pair, first === "guided" ? "control" : "guided", 2);
    assert.ok((a.body !== b.body) === pair.hasHint, "Unmatched prompts");
    return { id, trial, score, hasHint: pair.hasHint, a, b };
  });
  for (let trial = 1; trial <= study.repetitions; trial++) {
    for (const op of operations) {
      for (const hasHint of [true, false]) {
        assert.equal(counts.get(JSON.stringify([trial, op, hasHint])), hasHint ? 8 : 2, "Unexpected notice coverage");
      }
    }
  }
  const planSha256 = sha(JSON.stringify(schedule.map(({ id, trial, hasHint, a, b }) =>
    [id, trial, hasHint, a.arm, a.requestSha256, b.arm, b.requestSha256])));
  async function* run(generate: Generate): AsyncGenerator<CitationResult> {
    for (const { id, trial, score, hasHint, a, b } of schedule) {
      const first = await observe(a, score, generate);
      const second = await observe(b, score, generate);
      yield { id, trial, hasHint, calls: [first, second], humanDecision: null };
    }
  }
  return Object.freeze({ planSha256, run });
}

export type CitationResult = {
  id: string; trial: number; hasHint: boolean; calls: Awaited<ReturnType<typeof observe>>[]; humanDecision: null;
};
