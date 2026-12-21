import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { models, study } from "../../../scripts/lib/report-profile-study.js";
import { repairCases } from "../../../scripts/lib/report-repair-case.js";
import { localComparisons, localVersion, type RepairEvent } from "../../../scripts/lib/report-repair-local.js";
import { studySeries } from "./report-study-log-fixture.js";

const fixture = studySeries();
const raw = fixture.log();
const cases = repairCases(raw, fixture.header.codeSha256, sha(raw));
const model = models[0];
const ready = { ...model, context_length: study.contextWindow };
const reply = {
  model: model.name, message: { role: "assistant", content: "broken" }, done: true, done_reason: "stop",
  prompt_eval_count: 33, prompt_eval_cached_count: 32, eval_count: 2,
};
const responses: Record<string, object> = {
  status: { cloud: { disabled: true } }, version: { version: localVersion },
  tags: { models: [model] }, ps: { models: [ready] },
  generate: { model: model.name, response: "", done: true, done_reason: "load" }, chat: reply,
};

type Modification = { path: string; body: object | string; code?: number; afterDispatch?: boolean };
async function localTest(change?: Modification, writeError?: RepairEvent["event"]) {
  const events: RepairEvent[] = [];
  const calls: string[] = [];
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    const path = req.url!.slice("/api/".length);
    req.setEncoding("utf8");
    let body = "";
    for await (const part of req) body += part;
    calls.push(path);
    if (path === "chat") prompts.push(body);
    const altered = change?.path === path && (!change.afterDispatch || prompts.length > 0);
    const output = altered ? change.body : responses[path];
    if (output === "connection closed") {
      res.writeHead(200, { "content-type": "application/json", "content-length": "9999", connection: "close" });
      res.write(JSON.stringify(reply));
      res.socket?.end();
      return;
    }
    res.writeHead(altered ? change.code ?? 200 : 200, {
      "content-type": "application/json; charset=utf-8", location: "/api/unexpected",
    }).end(typeof output === "string" ? output : JSON.stringify(output));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const iterator = localComparisons(cases, address.port, async event => {
      await Promise.resolve();
      if (event.event === writeError) throw new Error("Recording failed");
      events.push(event);
    });
    if (change || writeError) {
      await assert.rejects(iterator.next());
      assert.ok((await iterator.next()).done);
    } else {
      const first = await iterator.next();
      assert.ok(!first.done && first.value.branch === "paired");
      await iterator.return(undefined);
    }
    return { prompts, calls, events };
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
}

test("each measured call is bound to a dispatch and cached tokens are part of the input", async () => {
  const { prompts, events, calls } = await localTest();
  assert.equal(prompts.length, 3);
  assert.equal(events.length, 6);
  assert.equal(calls.filter(path => path === "generate").length, 1);
  assert.equal(calls.filter(path => path === "ps").length, 6);
  for (const [i, arm] of ["original", "repair", "repeat"].entries()) {
    const start = events[i * 2]!;
    const end = events[i * 2 + 1]!;
    const identity = { id: cases[0]!.id, trial: cases[0]!.trial, arm, requestSha256: sha(prompts[i]!) };
    assert.deepEqual(start, { event: "dispatch", ...identity });
    assert.ok(end.event === "reply" && end.elapsedMs > 0);
    assert.deepEqual(end, { event: "reply", ...identity, inputTokens: 33, cachedTokens: 32,
      outputTokens: 2, text: "broken", finish: "stop", elapsedMs: end.elapsedMs });
  }
});

test("a different offline runtime, model or window cannot receive the task", async () => {
  for (const change of [
    { path: "status", body: { cloud: { disabled: false } } },
    { path: "version", body: { version: "old" } },
    { path: "tags", body: { models: [model, model] } },
    { path: "tags", body: { models: [{ ...model, digest: sha("unknown") }] } },
    { path: "generate", body: { ...responses.generate, response: "unexpected" } },
    { path: "generate", body: { ...responses.generate, eval_count: 1 } },
    { path: "generate", body: { ...responses.generate, prompt_eval_count: 30 } },
    { path: "generate", body: { ...responses.generate, thinking: "unexpected" } },
    { path: "ps", body: { models: [{ ...ready, context_length: 4096 }] } },
  ]) {
    const result = await localTest(change);
    assert.deepEqual(result.prompts, []);
    assert.deepEqual(result.events, []);
  }
  const changed = await localTest({ path: "ps", body: { models: [] }, afterDispatch: true });
  assert.equal(changed.prompts.length, 1);
  assert.deepEqual(changed.events.map(e => e.event), ["dispatch", "reply"]);
});

test("redirects, missing usage, malformed envelopes and unfinished messages leave an unmatched dispatch", async () => {
  for (const body of [
    { ...reply, response: "another" }, { ...reply, thinking: "unexpected" }, { ...reply, tool_calls: [] },
    { ...reply, model: "other" }, { ...reply, done: false }, { ...reply, done_reason: "unknown" },
    { ...reply, prompt_eval_cached_count: undefined }, { ...reply, prompt_eval_cached_count: 34 },
    { ...reply, message: { ...reply.message, tool_calls: [] } }, { ...reply, error: "unknown" },
    JSON.stringify(reply).replace('"eval_count":2', '"eval_count":2,"eval_count":1'),
    JSON.stringify(reply).replace('"eval_count":2', '"eval_count":2.00000000000000000001'),
    " ".repeat(262145), "redirect", "connection closed",
  ]) {
    const result = await localTest({ path: "chat", body, code: body === "redirect" ? 307 : 200 });
    assert.equal(result.prompts.length, 1);
    assert.ok(!result.calls.includes("unexpected"));
    assert.deepEqual(result.events.map(e => e.event), ["dispatch"]);
  }
});

test("a failed journal write stops before the first or the next dispatch", async () => {
  assert.equal((await localTest(undefined, "dispatch")).prompts.length, 0);
  const stopped = await localTest(undefined, "reply");
  assert.equal(stopped.prompts.length, 1);
  assert.deepEqual(stopped.events.map(e => e.event), ["dispatch"]);
});
