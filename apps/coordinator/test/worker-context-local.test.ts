import assert from "node:assert/strict";
import test from "node:test";
import { offlineOllama } from "../../../scripts/lib/offline-ollama.js";
import { fixture } from "./worker-context-server.js";

test("warm once and keep a separate measurement before and after each read", async t => {
  const { run, requests, events } = await fixture(t);
  for (let i = 0; i < 2; i++) {
    const result = await run.next();
    assert.ok(!result.done);
    assert.equal(result.value.outcome, "exact");
    assert.equal(result.value.reads, 1);
    assert.deepEqual(result.value.costs.map(cost => cost.requestSha256),
      events.slice(i * 5).filter(e => e.event === "dispatch").map(e => e.requestSha256));
  }
  await run.return(undefined);
  assert.equal(requests.filter(p => p === "/api/generate").length, 1);
  assert.equal(requests.filter(p => p === "/api/chat").length, 4);
  assert.equal(requests.filter(p => p === "/api/ps").length, 8);
  assert.deepEqual(events.map(e => e.event), [
    "dispatch", "reply", "read", "dispatch", "reply", "dispatch", "reply", "read", "dispatch", "reply",
  ]);
});

test("a lost second reply or final model check cannot undo a measured generation", async t => {
  for (const fail of ["missing", "revision", "journal"] as const) {
    const { run, requests, events } = await fixture(t, fail);
    await assert.rejects(run.next(), fail === "revision" ? /Unexpected model revision/ :
      fail === "journal" ? /cannot write/ : /Missing field eval_count/);
    const expected = ["dispatch", "reply", "read"];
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
