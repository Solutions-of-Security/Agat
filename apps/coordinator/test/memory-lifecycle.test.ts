import assert from "node:assert/strict";
import {test} from "node:test";
import {normalizeMemoryInput} from "../src/knowledge.js";
import {MemoryConflict, memoryMetadata, memoryTransition, memoryWriter, parseMemoryChange, type MemoryHead} from "../src/memory-lifecycle.js";
import type {SaveMemoryInput} from "../src/types.js";
import {programmaticFixture} from "./helpers/programmatic-access.js";

const expiresAt = "2027-03-25T00:00:00.000Z";
const before = Date.parse(expiresAt) - 1;
const current: MemoryHead = {
  projectId: "alpha", id: "second", lineageId: "first", version: 2,
  kind: "working", agentId: "trusted", expiresAt, writer: "internal",
};
const change = {version: 1, action: "correct", expectedVersion: 2, content: "  revised  "};
const revoke = parseMemoryChange({version: 1, action: "revoke", expectedVersion: 2});

test("memory entry scope, deadline and source cannot be reclassified by the writer", () => {
  const command = parseMemoryChange(change);
  assert.deepEqual(memoryTransition(current, command, before), {
    close: "superseded", next: {projectId: "alpha", kind: "working", agentId: "trusted",
      lineageId: "first", version: 3, content: "revised", expiresAt},
  });
  assert.deepEqual(memoryTransition(current, revoke, before), {close: "revoked"});
  for (const extra of ["agentId", "owner", "writer", "lineageId", "projectId", "ttlSeconds", "expiresAt", "purpose",
    "kind", "source", "grant", "instructions", "approved", "status", "__proto__"]) {
    assert.throws(() => parseMemoryChange({...change, [extra]: null}));
  }
  for (const bad of [null, [], "", {...change, version: 2}, {...change, action: "revoke"}, {...change, action: "replace"},
    ...["", "   ", "\u0000", "\ud801", "x".repeat(20001), {}, undefined].map(content => ({...change, content})),
    ...[0, "2", -1, 1.5, 2 ** 31, NaN, Infinity, null].map(expectedVersion => ({...change, expectedVersion})),
  ]) assert.throws(() => parseMemoryChange(bad));
});

test("old, expired, ambiguous, and report-derived entries never become editable evidence", () => {
  const correct = parseMemoryChange(change);
  for (const invalid of [{version: 3}, {expiresAt: null}, {expiresAt: "invalid"}]) {
    for (const action of [correct, revoke]) assert.throws(() => memoryTransition({...current, ...invalid}, action, before), MemoryConflict);
  }
  for (const invalid of ["2028", "2028-02-30T00:00:00.000Z", "2028-01-01T00:00:00Z"]) {
    assert.throws(() => memoryTransition({...current, expiresAt: invalid}, correct, before), MemoryConflict);
  }
  for (const at of [Date.parse(expiresAt), Date.parse(expiresAt) + 1, NaN]) {
    assert.throws(() => memoryTransition(current, correct, at), MemoryConflict);
  }
  const report: MemoryHead = {...current, version: 1, id: "rf-proof", lineageId: "rf-proof", kind: "episodic"};
  const binding = {processId: "report", processVersion: 3};
  const metadata = memoryMetadata(report, binding);
  assert.equal(metadata.source, "report-claim.v1");
  assert.equal(metadata.purpose, "internal-report");
  assert.deepEqual(metadata.scope, {kind: "report-claim", agentId: "trusted", ...binding});
  assert.throws(() => memoryMetadata(report), MemoryConflict);
  assert.throws(() => memoryMetadata(current, binding), MemoryConflict);
  assert.throws(() => memoryMetadata({...current, lineageId: report.id}), MemoryConflict);
  for (const invalid of [{processId: "", processVersion: 1}, {...binding, processVersion: 0}]) {
    assert.throws(() => memoryMetadata(report, invalid), MemoryConflict);
  }
  assert.throws(() => memoryTransition(report, {...correct, expectedVersion: 1}, before), MemoryConflict);
  assert.throws(() => memoryTransition({...current, lineageId: report.id}, correct, before), MemoryConflict);
  assert.deepEqual(memoryTransition(report, {...revoke, expectedVersion: 1}, before), {close: "revoked"});
  const old: MemoryHead = {...current, lineageId: current.id, version: 1, writer: "legacy", kind: "episodic", expiresAt: null};
  assert.deepEqual(memoryMetadata(old), {lineageId: "second", version: 1, status: "active", owner: {kind: "project", id: "alpha"},
    scope: {kind: "agent", agentId: "trusted"}, purpose: "reference", source: "legacy", writer: "legacy", retention: {rule: "until-removed"}});
  const episodic = {...old, agentId: null, version: 2};
  assert.equal(memoryMetadata(episodic).scope.kind, "project");
  assert.equal(memoryTransition(episodic, correct, before).next?.expiresAt, null);
});

test("writer references isolate projects, providers and principal kinds without copying identifiers", () => {
  const principal = {subject: "synthetic-principal", principalKind: "user", local: true} as const;
  const ref = memoryWriter(principal, "alpha");
  assert.match(ref, /^user:[0-9a-f]{64}$/);
  assert.equal(memoryWriter({...principal}, "alpha"), ref);
  assert.equal(new Set([ref, memoryWriter(principal, "beta"), memoryWriter({...principal, principalKind: "service"}, "alpha"),
    memoryWriter({...principal, local: false}, "alpha", "https://issuer.example/a"),
    memoryWriter({...principal, local: false}, "alpha", "https://issuer.example/b"),
    memoryWriter({...principal, subject: "another"}, "alpha")]).size, 6);
  assert.throws(() => memoryWriter({...principal, local: false}, "alpha"));
  assert.throws(() => memoryWriter({local: true, subject: principal.subject}, "alpha"));
  assert.throws(() => memoryWriter({local: false, subject: ""}, "alpha"));
});

test("manual memory rejects fake provenance and silent indefinite retention on HTTP", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const token = f.token("operator");
  const endpoint = "/knowledge/memory";
  const note = {kind: "working", content: "synthetic untrusted note", agentId: f.agentId} as const;
  const operations = await (await f.api(token, "/openapi.json")).json();
  const options = operations.paths[endpoint].post.requestBody.content["application/json"].schema.oneOf;
  assert.equal(options.length, 2);
  const [working, episodic] = options;
  assert.equal(working.properties.kind.const, "working");
  assert.match(working.properties.content.description, /UTF-16/);
  assert.equal(normalizeMemoryInput({...note, content: " " + "🧭".repeat(10000)}).content.length, 20000);
  assert.throws(() => normalizeMemoryInput({...note, content: "🧭".repeat(10001)}));
  assert.equal(working.properties.ttlSeconds.maximum, 2_592_000);
  assert.equal(episodic.properties.kind.const, "episodic");
  assert.equal("ttlSeconds" in episodic.properties, false);
  assert.equal(episodic.additionalProperties, false);
  assert.equal(normalizeMemoryInput(note).ttlSeconds, 86400);
  for (const bad of [null, [], {...note, writer: "admin"}, {...note, kind: "preference"}, {...note, kind: "episodic", ttlSeconds: 90},
    {...note, kind: "episodic", ttlSeconds: null},
    {...note, source: "report-claim.v1"}, {...note, purpose: "policy"}]) {
    assert.throws(() => normalizeMemoryInput(bad as unknown as SaveMemoryInput));
    const result = await f.api(token, endpoint, "POST", bad);
    assert.equal(result.status, 400);
    assert.doesNotMatch(await result.text(), /synthetic untrusted/);
  }
  const duplicate = await fetch(f.url + "/api/v1" + endpoint, {method: "POST", headers: {"content-type": "application/json",
    authorization: "Bearer " + token, "x-agat-project-id": "alpha"},
    body: '{"kind":"working","kind":"episodic","content":"duplicate"}'});
  assert.equal(duplicate.status, 400);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM memory_entries WHERE project_id='alpha'").get()?.n, 0);
  const saved = await f.api(token, endpoint, "POST", note);
  assert.equal(saved.status, 201);
  const record = await saved.json();
  assert.equal(record.lifecycle.writer, memoryWriter({local: false, subject: "subject-operator"}, "alpha",
    "https://identity.example/realms/agat"));
  assert.doesNotMatch(JSON.stringify(record), /subject-operator|identity\.example/);
  assert.equal(record.lifecycle.version, 1);
});
