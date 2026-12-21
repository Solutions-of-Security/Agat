import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { offlineOllama, localVersion } from "../../../scripts/lib/offline-ollama.js";
import { models, study } from "../../../scripts/lib/report-profile-study.js";
import { localContextComparisons, type ContextEvent } from "../../../scripts/lib/worker-context-local.js";

const model = models[0];
const selection = { role: "assistant", content: "", tool_calls: [
  { id: "demo", function: { index: 0, name: "ledger__reserved", arguments: { ref: "R01" } } },
] };
const answer = { role: "assistant", content: '{"ref":"R01","value":13,"result":69,"sources":["K1","K3"]}' };

async function fixture(t: TestContext, fail: "none" | "missing" | "revision" | "journal" | "argument" | "counter" | "index" = "none") {
  const requests: string[] = [];
  const events: ContextEvent[] = [];
  let checks = 0, generations = 0;
  const server = createServer((req, res) => {
    req.resume();
    const path = req.url!;
    requests.push(path);
    let result: object;
    switch (path) {
      case "/api/status": result = { cloud: { disabled: true } }; break;
      case "/api/version": result = { version: localVersion }; break;
      case "/api/tags": result = { models: [model] }; break;
      case "/api/generate": result = { model: model.name, response: "", done: true, done_reason: "load" }; break;
      case "/api/ps":
        checks++;
        result = { models: fail === "revision" && checks === 4 ? [] : [{ ...model, context_length: study.contextWindow }] };
        break;
      case "/api/chat":
        generations++;
        const message = fail === "argument" && generations <= 2
          ? { ...selection, tool_calls: [{ id: "demo", function: { index: 0, name: "ledger__reserved",
              arguments: generations === 1 ? { ref: "R01", extra: -1 } : { ref: 0.5 } } }] }
          : generations % 2 ? selection : answer;
        result = { model: model.name, message, done: true, done_reason: "stop",
          prompt_eval_count: 50, prompt_eval_cached_count: 10, eval_count: fail === "missing" && generations === 2 ? undefined : 15 };
        break;
      default: res.writeHead(404).end(); return;
    }
    let body = JSON.stringify(result);
    if (fail === "counter") body = body.replace('"eval_count":15', '"eval_count":15.0');
    if (fail === "index") body = body.replace('"index":0', '"index":-0');
    res.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const run = localContextComparisons(address.port, event => {
    if (fail === "journal" && event.turn === "answer") throw new Error("cannot write");
    events.push(event);
    if (event.event === "reply") event.message.content = "mutated observer copy";
  });
  return { run, requests, events, port: address.port };
}

test("warm once and keep a separate measurement before and after each read", async t => {
  const { run, requests, events } = await fixture(t);
  for (let i = 0; i < 2; i++) {
    const result = await run.next();
    assert.ok(!result.done);
    assert.equal(result.value.outcome, "exact");
    assert.equal(result.value.reads, 1);
    assert.deepEqual(result.value.costs.map(cost => cost.requestSha256),
      events.slice(i * 4).filter(e => e.event === "dispatch").map(e => e.requestSha256));
  }
  await run.return(undefined);
  assert.equal(requests.filter(p => p === "/api/generate").length, 1);
  assert.equal(requests.filter(p => p === "/api/chat").length, 4);
  assert.equal(requests.filter(p => p === "/api/ps").length, 8);
  assert.deepEqual(events.map(e => e.event), ["dispatch", "reply", "dispatch", "reply", "dispatch", "reply", "dispatch", "reply"]);
});

test("a lost second reply or final model check cannot undo a measured generation", async t => {
  for (const fail of ["missing", "revision", "journal"] as const) {
    const { run, requests, events } = await fixture(t, fail);
    await assert.rejects(run.next(), fail === "revision" ? /Unexpected model revision/ :
      fail === "journal" ? /cannot write/ : /Missing field eval_count/);
    const expected = ["dispatch", "reply"];
    if (fail !== "journal") expected.push("dispatch");
    if (fail === "revision") expected.push("reply");
    assert.deepEqual(events.map(e => e.event), expected);
    assert.equal(requests.filter(p => p === "/api/chat").length, fail === "journal" ? 1 : 2);
    assert.equal((await run.next()).done, true);
  }
});

test("only a checked model can generate and an unfinished exchange blocks another call", async t => {
  const { port, requests } = await fixture(t);
  const runtime = offlineOllama(port);
  const signal = AbortSignal.timeout(3000);
  await assert.rejects(runtime.chat("{}", signal), /Unverified/);
  assert.equal(requests.length, 0);
  await runtime.prepare();
  await assert.rejects(runtime.prepare(), /Unfinished/);
  await assert.rejects(runtime.chat(JSON.stringify({ model: "other", options: {} }), signal), /Unexpected local model/);
  await assert.rejects(runtime.prepare(), /Unfinished/);
  assert.ok(!requests.includes("/api/chat"));
});

test("numeric argument errors count as wrong choices and the series continues", async t => {
  const { run, events } = await fixture(t, "argument");
  for (const expected of ["wrong_selection", "wrong_selection", "exact"]) {
    const result = await run.next();
    assert.ok(!result.done);
    assert.equal(result.value.outcome, expected);
    assert.equal(result.value.reads, expected === "exact" ? 1 : 0);
    assert.equal(result.value.costs.length, expected === "exact" ? 2 : 1);
  }
  await run.return(undefined);
  assert.equal(events.filter(e => e.event === "reply").length, 4);
});

test("tool responses still require exact unsigned runtime counters and indexes", async t => {
  for (const fail of ["counter", "index"] as const) {
    const { run, events } = await fixture(t, fail);
    await assert.rejects(run.next(), /Expected an unsigned integer/);
    assert.deepEqual(events.map(e => e.event), ["dispatch"]);
  }
});
