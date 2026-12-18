import assert from "node:assert/strict";
import test from "node:test";
import {api, ApiError} from "../src/lib/api.ts";
import {setActiveProjectId} from "../src/lib/auth.ts";
import {intentActions, prepareIntent, readCommandReceipt, readIntentView,
  type IntentCommand, type IntentReceipt, type IntentView} from "../src/processIntent.ts";

const target = {projectId: "alpha", instanceId: "instance-a"};
const progress = {kind: "reads", confirmed: 1, limit: 2, pendingAssignment: false, leased: true, issuedRevision: null} as const;
const view: IntentView = {
  ...target, stageId: "stage-a", mode: "active", revision: 0, appliedRevision: 0, resuming: false,
  sealed: false, attempt: 1, maxAttempts: 3, checkpointRevision: 1, progress,
  guidance: {}, question: null, questionExpired: false, receipt: null,
};
const question = {id: "question", question: "year", reason: "choose a period", askedAtMs: 2, expiresAtMs: 60002};
const pause = prepareIntent(view, {kind: "pause"}, "pause-1");
const now = "2026-12-18T12:00:00.000Z";
function receipt(command: IntentCommand): IntentReceipt {
  return {commandId: command.commandId, stageId: command.stageId, kind: command.kind, expectedRevision: command.expectedRevision,
    revision: command.expectedRevision + 1, checkpointRevision: 1, actorSubject: "operator", status: "applied",
    reason: null, createdAt: now, decidedAt: now};
}

test("the intent view binds to a project and instance and fails closed for missing or inconsistent progress", () => {
  assert.deepEqual(readIntentView(view, target), view);
  for (const patch of [
    {instanceId: "other"}, {projectId: "other"}, {revision: -1}, {mode: "waiting"}, {question},
    {stageId: null}, {attempt: 0.5}, {receipt: receipt(pause)}, {resuming: true},
    {progress: {...progress, issuedRevision: 3}}, {progress: {...progress, confirmed: 2}}, {guidance: {goal: []}},
  ]) assert.throws(() => readIntentView({...view, ...patch}, target));
  assert.deepEqual(intentActions(readIntentView({...view, progress: undefined}, target)), ["cancel"]);
  assert.deepEqual(intentActions({...view, obstacle: "effect_pending"}), ["cancel"]);
  assert.deepEqual(intentActions({...view, obstacle: "restart_required"}), ["cancel"]);
  assert.deepEqual(intentActions({...view, obstacle: "terminal"}), []);
  assert.deepEqual(intentActions({...view, mode: "paused", sealed: true}), ["cancel", "resume"]);
  assert.deepEqual(intentActions({...view, mode: "active", resuming: true}), ["cancel", "pause"]);
  assert.deepEqual(intentActions({...view, mode: "waiting", question}), ["cancel", "pause", "answer"]);
  assert.deepEqual(intentActions({...view, mode: "waiting", question, questionExpired: true}), ["cancel", "pause"]);
});

test("the client shares command decoding with the coordinator and binds replies to the question", () => {
  const goal = "📊".repeat(2000);
  const before = {...view, revision: 8};
  const change = prepareIntent(before, {kind: "steer", goal}, "new-goal");
  before.revision++;
  assert.deepEqual(change, {...pause, commandId: "new-goal", kind: "steer", expectedRevision: 8, goal});
  assert.throws(() => prepareIntent(view, {kind: "steer", goal: goal + "a"}));
  assert.throws(() => prepareIntent(view, {kind: "steer", goal: "\uFEFF"}));
  assert.throws(() => prepareIntent(view, {kind: "resume"}));
  assert.throws(() => prepareIntent(view, {kind: "ask", question: "q", reason: "r", ttlSeconds: 59}));
  const waiting = {...view, mode: "waiting" as const, question};
  assert.throws(() => prepareIntent(waiting, {kind: "answer", questionId: "old", answer: "a"}));
  assert.equal(prepareIntent(waiting, {kind: "answer", questionId: question.id, answer: "a"}).kind, "answer");
  const four = Array.from({length: 4}, () => ({question: "q", answer: "a"}));
  assert.ok(!intentActions({...view, guidance: {clarifications: four}}).includes("ask"));
});

test("a receipt must match the exact operation, response status and request revision", () => {
  const applied = receipt(pause);
  const send = (r: unknown, status = 200) => readCommandReceipt({duplicate: false, receipt: r}, pause, status);
  assert.deepEqual(send(applied), applied);
  for (const patch of [
    {commandId: "other"}, {actorSubject: ""}, {kind: "cancel"}, {stageId: "other"}, {revision: 0},
    {expectedRevision: 9, revision: 10}, {status: "accepted", decidedAt: null}, {decidedAt: null}, {status: "submitted"},
  ]) assert.throws(() => send({...applied, ...patch}));
  for (const status of [201, 202, 204, 206, 409]) assert.throws(() => send(applied, status));
  const resume = prepareIntent({...view, mode: "paused"}, {kind: "resume"});
  const pending = {...receipt(resume), status: "accepted", decidedAt: null};
  assert.deepEqual(readCommandReceipt({duplicate: true, receipt: pending}, resume, 202), pending);
  assert.deepEqual(readCommandReceipt(receipt(resume), resume), receipt(resume));
  const retired = {...receipt(resume), status: "rejected", reason: "superseded"};
  assert.deepEqual(readCommandReceipt({duplicate: true, receipt: retired, code: "INTENT_REJECTED"}, resume, 409), retired);
  const stale = {...applied, revision: null, status: "stale", reason: "revision_changed"};
  assert.deepEqual(readCommandReceipt({duplicate: false, receipt: stale, code: "INTENT_STALE"}, pause, 409), stale);
  assert.throws(() => readCommandReceipt({duplicate: false, receipt: stale, code: "INTENT_REJECTED"}, pause, 409));
});

test("the transport fixes the project before and after fetch and never prompts on background reads", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {value: {localStorage: {getItem: () => null}}, configurable: true});
  t.after(() => {
    setActiveProjectId("default");
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  setActiveProjectId("alpha");
  const path = "/api/v1/process-instances/instance-a/intent";
  const calls: Array<[string, string, BodyInit | null | undefined]> = [];
  let reply = () => Response.json(view);
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    calls.push([url, options.method ?? "GET", options.body]);
    assert.equal(new Headers(options.headers).get("x-agat-project-id"), "alpha");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    return reply();
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.processIntent(target, signal), view);
  assert.deepEqual(calls[0], [path, "GET", undefined]);
  reply = () => Response.json({duplicate: false, receipt: receipt(pause)});
  assert.deepEqual(await api.sendProcessIntent(target, pause, signal), receipt(pause));
  assert.deepEqual(calls[1], [path + "/commands", "POST", JSON.stringify(pause)]);
  reply = () => Response.json(receipt(pause));
  assert.deepEqual(await api.processIntentReceipt(target, pause, signal), receipt(pause));
  assert.deepEqual(calls[2], [path + "/commands/pause-1", "GET", undefined]);
  reply = () => Response.json({code: "INTENT_CONFLICT"}, {status: 409});
  await assert.rejects(api.sendProcessIntent(target, pause, signal), e => e instanceof ApiError && e.code === "INTENT_CONFLICT");
  reply = () => Response.json({error: "unauthorized"}, {status: 401});
  await assert.rejects(api.processIntent(target, signal), e => e instanceof ApiError && e.status === 401);
  for (const init of [{status: 206}, {headers: {"content-range": "bytes 0-1/2"}}]) {
    reply = () => Response.json(view, init);
    await assert.rejects(api.processIntent(target, signal));
  }
  reply = () => {
    setActiveProjectId("beta");
    return Response.json(view);
  };
  await assert.rejects(api.processIntent(target, signal), {name: "AbortError"});
  const before = calls.length;
  await assert.rejects(api.sendProcessIntent(target, pause, signal), {name: "AbortError"});
  assert.equal(calls.length, before);
});

test("pending resumes cannot be mistaken for an issued revision or silently enable steering", () => {
  const resume = prepareIntent({...view, mode: "paused", revision: 3}, {kind: "resume"});
  const applied = receipt(resume);
  const pending: IntentView = {...view, revision: 4, appliedRevision: 3, resuming: true, progress: {...progress, leased: false},
    receipt: {...applied, status: "accepted", decidedAt: null}};
  assert.deepEqual(intentActions(readIntentView(pending, target)), ["cancel", "pause"]);
  for (const patch of [{resuming: false}, {appliedRevision: 4}, {progress},
    {progress: {...progress, issuedRevision: 4}}, {mode: "paused"}, {receipt: applied, resuming: false}]) {
    assert.throws(() => readIntentView({...pending, ...patch}, target));
  }
  const delivered = {...view, revision: 4, appliedRevision: 4, receipt: applied, progress: {...progress, issuedRevision: 4}};
  assert.deepEqual(readIntentView(delivered, target), delivered);
  assert.throws(() => readIntentView({...delivered, stageId: "next-stage"}, target));
  const next = {...delivered, stageId: "next-stage", progress};
  assert.deepEqual(readIntentView(next, target), next);
  const ended = {...pending, mode: null, stageId: null, progress: undefined, resuming: false, obstacle: "terminal",
    receipt: {...applied, status: "rejected", reason: "process_ended"}};
  assert.deepEqual(readIntentView(ended, target), ended);
});

test("an outdated response cannot open the credential prompt or expose an old error after cancellation", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  let removals = 0;
  Object.defineProperty(globalThis, "window", {value: {localStorage: {
    getItem: () => "test", removeItem: () => { removals++; throw new Error("unexpected token removal"); },
  }}, configurable: true});
  t.after(() => {
    setActiveProjectId("default");
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  let respond: () => Response;
  t.mock.method(globalThis, "fetch", async () => respond());
  for (const mode of ["project", "abort"]) for (const post of [true, false]) for (const status of [401, 404, 409, 503]) {
    setActiveProjectId("alpha");
    const controller = new AbortController();
    respond = () => {
      if (mode === "project") setActiveProjectId("beta");
      else controller.abort();
      return Response.json({error: "previous project"}, {status});
    };
    await assert.rejects(post ? api.sendProcessIntent(target, pause, controller.signal) : api.processIntent(target, controller.signal),
      {name: "AbortError"});
    assert.equal(removals, 0);
  }
  setActiveProjectId("alpha");
  respond = () => Object.assign(Response.json({}, {status: 503}), {json: async () => {
    setActiveProjectId("beta");
    return {error: "previous project"};
  }});
  await assert.rejects(api.processIntent(target, new AbortController().signal), {name: "AbortError"});
});
