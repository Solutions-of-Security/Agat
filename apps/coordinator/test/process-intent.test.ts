import assert from "node:assert/strict";
import {test} from "node:test";
import {decideIntent, intentCommand, intentRequestDigest, InvalidIntentCommand,
  type IntentBoundary, type IntentDecision, type ProcessIntent} from "../src/process-intent.js";
import {parseStrictJson} from "../src/strict-json.js";

const base = {version: 1, commandId: "request-1", stageId: "stage-A", expectedRevision: 0};
const ready: IntentBoundary = {stageId: base.stageId, sealed: false, resuming: false};
const pause = {kind: "pause"};
const steer = {kind: "steer", goal: "Сверить значения за октябрь"};
const ask = {kind: "ask", question: "В какой валюте?", reason: "Обе колонки заполнены", ttlSeconds: 60};
const answer = {kind: "answer", questionId: "request-2", answer: "Рубли"};

function act(current: ProcessIntent | null, op: object, boundary: Partial<IntentBoundary> = {}, time = 1_000) {
  const revision = current?.revision ?? 0;
  const command = intentCommand({...base, commandId: "request-" + (revision + 1), expectedRevision: revision, ...op});
  return decideIntent(current, {...ready, ...boundary}, command, time);
}

function applied(result: IntentDecision) {
  assert.equal(result.status, "applied");
  return result.state;
}

test("v1 has exact fields, bounded user text and an actor-bound digest", () => {
  const full = {...base, ...steer};
  const command = intentCommand(full);
  const hash = (op: unknown, actor = "owner", instance = "one") =>
    intentRequestDigest(instance, actor, intentCommand(op));
  assert.equal(hash(command), hash({...steer, ...base}));
  for (const changed of [hash(command, "another"), hash(command, "owner", "other"),
    hash({...full, expectedRevision: 1}), hash({...full, goal: steer.goal + " "}), hash({...full, stageId: "B"})]) {
    assert.notEqual(changed, hash(command));
  }
  assert.throws(() => hash(full, "   "), InvalidIntentCommand);
  for (const id of [" ", "../", "a".repeat(81)]) assert.throws(() => hash(full, "a", id), InvalidIntentCommand);
  assert.throws(() => parseStrictJson(Buffer.from('{"kind":"resume","kind":"pause"}')));
  const large = "🙂".repeat(2_000);
  assert.doesNotThrow(() => intentCommand({...full, goal: large}));
  for (const invalid of [[], null, undefined, {}, {...full, version: 2}, {...full, actor: "root"}, {...full, grants: []},
    {...full, policy: "auto"}, {...full, args: "{}"}, {...full, commandId: "../stage"}, {...full, kind: "run"},
    {...full, expectedRevision: true}, {...full, expectedRevision: 1.5}, {...full, expectedRevision: -1},
    {...full, goal: ""}, {...full, goal: large + "!"}, {...full, goal: "X\u0000Y"}, {...full, goal: "\uD800"},
    {...base, ...ask, ttlSeconds: 0}, {...base, ...ask, ttlSeconds: 86401}, {...base, ...ask, reason: " "},
    {...base, ...answer, answer: 1}, {...base, ...answer, questionId: ""}, {...base, ...pause, goal: "hidden"}]) {
    assert.throws(() => intentCommand(invalid), InvalidIntentCommand);
  }
});

test("the answer applies to one question and a separate resume must reach a lease", () => {
  const first = applied(act(null, steer));
  const waiting = applied(act(first, ask));
  assert.equal(waiting.revision, 2);
  assert.equal(waiting.mode, "waiting");
  assert.deepEqual(waiting.question, {id: "request-2", question: ask.question, reason: ask.reason, askedAtMs: 1_000, expiresAtMs: 61_000});
  assert.deepEqual(act(waiting, {kind: "resume"}), {status: "rejected", reason: "state"});
  assert.deepEqual(act(waiting, {...answer, questionId: "other"}), {status: "stale", reason: "question_changed"});
  for (const bad of [-1, -Infinity, NaN, 1000.5]) {
    assert.throws(() => act(waiting, answer, {}, bad), InvalidIntentCommand);
    assert.throws(() => act(first, ask, {}, bad), InvalidIntentCommand);
  }
  assert.equal(act(waiting, answer, {}, 999).status, "stale");
  assert.deepEqual(act(waiting, answer, {}, 61_000), {status: "stale", reason: "question_expired"});
  const paused = applied(act(waiting, answer, {}, 60_999));
  assert.deepEqual(paused, {stageId: base.stageId, revision: 3, mode: "paused",
    guidance: {goal: steer.goal, clarifications: [{question: ask.question, answer: answer.answer}]}});
  const resume = act(paused, {kind: "resume"});
  assert.equal(resume.status, "accepted");
  assert.equal(resume.state.revision, 4);
  assert.equal(resume.state.mode, "active");
  assert.deepEqual(act(resume.state, steer, {resuming: true}), {status: "rejected", reason: "resume_pending"});
  assert.equal(applied(act(resume.state, pause, {resuming: true})).mode, "paused");
  const replaced = applied(act(paused, {...steer, goal: "Новая цель"}));
  assert.equal(replaced.mode, "paused");
  assert.deepEqual(replaced.guidance, {goal: "Новая цель"});
  const abandoned = applied(act(waiting, pause, {}, 61_000));
  assert.equal(abandoned.question, undefined);
  assert.equal(act(abandoned, answer).status, "stale");
});

test("successive answers survive up to the limit and a new goal explicitly resets them", () => {
  let state = applied(act(null, steer));
  const pairs = [];
  for (const [question, response] of [["Валюта?", "Рубли"], ["Период?", "Ноябрь"], ["Зона?", "Москва"], ["Код?", "01"]] as const) {
    const waiting = applied(act(state, {...ask, question}));
    state = applied(act(waiting, {...answer, questionId: waiting.question!.id, answer: response}));
    pairs.push({question, answer: response});
    assert.deepEqual(state.guidance.clarifications, pairs);
  }
  assert.deepEqual(act(state, ask), {status: "rejected", reason: "clarification_limit"});
  assert.deepEqual(act(state, steer), {status: "rejected", reason: "unchanged"});
  assert.deepEqual(state.guidance.clarifications, pairs);
  const resumed = act(state, {kind: "resume"});
  assert.equal(resumed.status, "accepted");
  assert.deepEqual(resumed.state.guidance.clarifications, pairs);
  const changed = applied(act(state, {...steer, goal: "Обновлённая цель"}));
  assert.equal(changed.guidance.clarifications, undefined);
  assert.equal(act(changed, ask).status, "applied");
});

test("stale edits never cross stages or overwrite a later answer", () => {
  const previous = applied(act(null, steer));
  for (const op of [pause, steer, {kind: "cancel"}]) {
    assert.deepEqual(act(previous, {...op, expectedRevision: 0}), {status: "stale", reason: "revision_changed"});
    assert.deepEqual(act(previous, op, {stageId: "second"}), {status: "stale", reason: "stage_changed"});
  }
  const fresh = applied(act(previous, {...pause, stageId: "second"}, {stageId: "second"}));
  assert.equal(fresh.revision, 2);
  assert.deepEqual(fresh.guidance, {});
});

test("blocked work cannot be described as resumable and cancellation cannot claim remote reversal", () => {
  for (const obstacle of ["terminal", "unsupported", "restart_required", "attempt_limit", "concurrent", "effect_pending",
    "effect_committed", "assignment_pending", "lease_expired", "checkpoint_conflict"] as const) {
    for (const op of [steer, pause, ask, {kind: "resume"}]) {
      assert.deepEqual(act(null, op, {obstacle}), {status: "rejected", reason: obstacle});
    }
    const cancellation = act(null, {kind: "cancel"}, {obstacle});
    if (obstacle === "terminal") assert.equal(cancellation.status, "rejected");
    else {
      const cancelled = applied(cancellation);
      assert.equal(cancelled.mode, "cancelled");
      assert.deepEqual(act(cancelled, steer), {status: "rejected", reason: "terminal"});
    }
  }
  assert.deepEqual(act(null, steer, {sealed: true}), {status: "rejected", reason: "sealed"});
  const held = applied(act(null, pause, {sealed: true}));
  assert.equal(act(held, {kind: "resume"}, {sealed: true}).status, "accepted");
});
