import assert from "node:assert/strict";
import test from "node:test";
import {api, ApiError} from "../src/lib/api.ts";
import {setActiveProjectId} from "../src/lib/auth.ts";
import {memoryCommand, readHistoryPage, readMemoryReceipt} from "../src/memory.ts";

const scope = {agentId: "agent", expiresAt: "2027-01-01T00:00:00.000Z", kind: "working"} as const;
const target = {projectId: "alpha", lineageId: "first", id: "second", version: 2, ...scope};
const edit = {action: "correct", content: " revised "} as const;
const meta = {lineageId: "first", version: 3, status: "active", scope: {kind: "agent", agentId: scope.agentId},
  retention: {rule: "deadline", expiresAt: scope.expiresAt}, owner: {kind: "project", id: "alpha"}};
const entry = {...scope, id: "third", content: "revised", lifecycle: meta};
const result = {id: "second", version: 2, status: "superseded", entry};

test("the change command uses the read version, excludes extra fields and validates the returned successor", () => {
  assert.deepEqual(memoryCommand(target, {...edit, ...{agentId: "forged", expectedVersion: 4}}),
    {version: 1, expectedVersion: 2, action: "correct", content: "revised"});
  assert.deepEqual(memoryCommand(target, {action: "revoke", ...{content: "discarded"}}),
    {version: 1, expectedVersion: 2, action: "revoke"});
  assert.throws(() => memoryCommand({...target, id: "rf-proof"}, edit));
  for (const content of [" ", "😀".repeat(10001)]) assert.throws(() => memoryCommand(target, {...edit, content}));
  assert.deepEqual(readMemoryReceipt(result, target, edit),
    {status: "superseded", target: {...target, id: "third", version: 3}});
  for (const bad of [{...result, id: "unknown"}, {...result, status: "revoked"}, {...result, version: 1},
    {...result, entry: {...entry, id: target.id}}, {...result, entry: {...entry, content: "unrelated"}}]) {
    assert.throws(() => readMemoryReceipt(bad, target, edit));
  }
  const broader = {...entry, kind: "episodic", agentId: null, expiresAt: null,
    lifecycle: {...meta, scope: {kind: "project"}, retention: {rule: "until-removed"}}};
  for (const changed of [broader, {...entry, kind: "episodic"}, {...entry, agentId: "other"}, {...entry, expiresAt: null}]) {
    assert.throws(() => readMemoryReceipt({...result, entry: changed}, target, edit));
  }
  for (const change of [{scope: {kind: "project"}}, {retention: {rule: "until-removed"}}, {lineageId: "other"}, {version: 4}, {owner: {kind: "project", id: "beta"}}, {status: "revoked"}]) {
    assert.throws(() => readMemoryReceipt({...result, entry: {...entry, lifecycle: {...meta, ...change}}}, target, edit));
  }
});

test("history reads reject a mismatched lineage or cursor and retain no content", () => {
  const closed = {id: "first", version: 1, closedAt: "2026-01-01T00:00:00.000Z", writer: "legacy", status: "superseded"};
  const page = {lineageId: "first", history: [{...closed, content: "SECRET"}], nextBefore: null};
  assert.deepEqual(readHistoryPage(page, target), {history: [closed], nextBefore: null});
  assert.throws(() => readHistoryPage({...page, lineageId: "foreign"}, target));
  assert.throws(() => readHistoryPage({...page, nextBefore: 1}, target));
  assert.throws(() => readHistoryPage({...page, history: [closed, closed]}, target));
  for (const version of [1,2]) {
    assert.throws(() => readHistoryPage({...page, history: [{...closed, id: "unrelated", version}]}, target));
  }
  assert.throws(() => readHistoryPage(page, target, 1));
});

test("amendments bind the project across the network and reject failed, partial or ambiguous responses", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {value: {localStorage: {getItem: () => null}}, configurable: true});
  t.after(() => {
    setActiveProjectId("default");
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  setActiveProjectId("alpha");
  let reply = () => Response.json(result);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    calls++;
    assert.equal(new Headers(options.headers).get("x-agat-project-id"), "alpha");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(url, "/api/v1/knowledge/memory/second/changes");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(String(options.body)), memoryCommand(target, edit));
    return reply();
  });
  assert.equal((await api.changeMemory(target, edit)).target.version, 3);
  reply = () => Response.json(result, {status: 206});
  await assert.rejects(api.changeMemory(target, edit));
  reply = () => Response.json({error: "Conflict", code: "MEMORY_VERSION_CONFLICT"}, {status: 409});
  await assert.rejects(api.changeMemory(target, edit), e => e instanceof ApiError && e.code === "MEMORY_VERSION_CONFLICT");
  reply = () => { setActiveProjectId("beta"); return Response.json(result); };
  await assert.rejects(api.changeMemory(target, edit), {name: "AbortError"});
  await assert.rejects(api.changeMemory(target, edit), {name: "AbortError"});
  assert.equal(calls, 4);
  setActiveProjectId("alpha");
  reply = () => {
    const response = Response.json({error: "foreign"}, {status: 409});
    response.json = async () => { setActiveProjectId("beta"); return {error: "foreign"}; };
    return response;
  };
  await assert.rejects(api.changeMemory(target, edit), {name: "AbortError"});
  setActiveProjectId("alpha");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(api.memoryHistory(target, controller.signal), {name: "AbortError"});
  assert.equal(calls, 5);
});
