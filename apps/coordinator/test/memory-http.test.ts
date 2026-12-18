import assert from "node:assert/strict";
import {test} from "node:test";
import {memoryWriter} from "../src/memory-lifecycle.js";
import {programmaticFixture} from "./helpers/programmatic-access.js";

const path = "/knowledge/memory";
const edit = {version: 1, action: "correct", expectedVersion: 1, content: "UPDATED-SENSITIVE"};
const withdraw = {version: 1, action: "revoke", expectedVersion: 2};

test("only the selected project's editor can correct and revoke by immutable id and expected version", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const admin = f.token("admin"), designer = f.token("designer"), operator = f.token("operator");
  const save = await f.api(operator, path, "POST", {kind: "working", agentId: f.agentId, content: "INITIAL-SENSITIVE"});
  assert.equal(save.status, 201);
  const original = await save.json();
  const endpoint = path + "/" + original.id;
  const change = (token: string, body: unknown) => f.api(token, endpoint + "/changes", "POST", body);
  for (const role of ["operator", "viewer", "auditor"] as const) {
    assert.equal((await change(f.token(role), edit)).status, 403);
    assert.equal((await f.api(f.token(role), endpoint + "/history")).status, 403);
  }
  assert.equal((await f.api(designer, endpoint + "/changes", "POST", edit, "beta")).status, 403);
  const beta = f.token("designer", {agat_projects: ["beta"]});
  const foreign = await f.api(beta, endpoint + "/changes", "POST", edit, "beta");
  assert.equal(foreign.status, 409);
  assert.equal((await f.api(beta, endpoint + "/history", "GET", undefined, "beta")).status, 404);
  const initial = await f.api(admin, endpoint + "/history");
  assert.deepEqual(await initial.json(), {lineageId: original.id, history: [], nextBefore: null});
  const response = await change(designer, edit);
  assert.equal(response.status, 200);
  const {entry} = await response.json();
  assert.notEqual(entry.id, original.id);
  assert.equal(entry.agentId, f.agentId);
  assert.equal(entry.content, edit.content);
  assert.equal(entry.expiresAt, original.expiresAt);
  assert.equal(entry.lifecycle.writer, memoryWriter({local: false, subject: "subject-designer"}, "alpha",
    "https://identity.example/realms/agat"));
  const conflict = await change(designer, edit);
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), await foreign.json());
  assert.equal((await f.api(admin, endpoint, "DELETE")).status, 404);
  const active = path + "/" + entry.id;
  const stale = await f.api(admin, active + "/changes", "POST", edit);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "MEMORY_VERSION_CONFLICT");
  const revoked = await f.api(admin, active + "/changes", "POST", withdraw);
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), {status: "revoked", id: entry.id, version: 2});
  assert.equal((await f.api(admin, active + "/changes", "POST", withdraw)).status, 409);
  assert.deepEqual((await (await f.api(operator, "/knowledge")).json()).memory, []);
  const closed = await (await f.api(designer, active + "/history")).json();
  assert.deepEqual(await (await f.api(designer, endpoint + "/history")).json(), closed);
  assert.equal(closed.lineageId, original.id);
  assert.deepEqual(closed.history.map((r: Record<string, unknown>) => [r.id,r.version,r.status,r.successorId]), [
    [entry.id,2,"revoked",null], [original.id,1,"superseded",entry.id],
  ]);
  assert.doesNotMatch(JSON.stringify(closed), /SENSITIVE|subject-|content|sha256|credential/i);
  const openapi = await (await f.api(admin, "/openapi.json")).json();
  assert.equal(Object.keys(openapi.paths).some(k => k.startsWith(path + "/") && /changes|history/.test(k)), false);
});

test("strict commands cannot grant authority, change scope or inject new retention", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const token = f.token("designer");
  const note = f.store.saveMemory({kind: "episodic", content: "secret-initial"}, "alpha");
  const route = path + "/" + String(note.id) + "/changes";
  for (const raw of [{...edit, writer: "fake"}, {...edit, ttlSeconds: 90}, {...edit, agentId: f.agentId},
    {...edit, expectedVersion: "1"}, {...edit, expectedVersion: 0}, {...edit, version: 2},
    {...edit, content: " "}, {...edit, action: "revoke"}, {...edit, extra: true}]) {
    const failed = await f.api(token, route, "POST", raw);
    assert.equal(failed.status, 400);
    assert.doesNotMatch(await failed.text(), /secret-initial|SENSITIVE/);
  }
  const duplicate = await fetch(f.url + "/api/v1" + route, {method: "POST", headers: {"content-type": "application/json",
    authorization: "Bearer " + token, "x-agat-project-id": "alpha"},
    body: '{"version":1,"action":"revoke","expectedVersion":2,"expectedVersion":1}'});
  assert.equal(duplicate.status, 400);
  assert.equal((await f.api(token, route + "?force=true", "POST", edit)).status, 400);
  assert.deepEqual(f.store.getKnowledgeSnapshot("alpha").memory, [note]);
});

test("closed versions page backwards without repeating a page when a new version closes", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const token = f.token("admin");
  let id = String(f.store.saveMemory({kind: "episodic", content: "first"}, "alpha").id);
  const route = path + "/" + id + "/history";
  for (let i = 1; i <= 52; i++) {
    const result = f.store.changeMemory(id, {...edit, expectedVersion: i}, "alpha", "internal");
    assert.equal(result.status, "superseded");
    id = String(result.entry.id);
  }
  for (const query of ["?other=1", "?before=01", "?before=2&before=2", "?before=0", "?before=2147483648", "?before=1.1"]) {
    assert.equal((await f.api(token, route + query)).status, 400);
  }
  const first = await (await f.api(token, route)).json();
  assert.equal(first.history.length, 50);
  assert.equal(first.nextBefore, 3);
  f.store.deleteMemory(id, "alpha");
  const second = await (await f.api(token, route + "?before=" + first.nextBefore)).json();
  assert.equal(second.nextBefore, null);
  assert.deepEqual([...first.history, ...second.history].map(row => row.version), Array.from({length: 52}, (_, i) => 52 - i));
});
