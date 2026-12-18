import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptDelegation, delegationDigest, DelegationError, issueDelegation, textDraft,
  type DelegationParent, type DelegationReceipt,
} from "../src/delegation.js";

const parent: DelegationParent = {projectId: "p", runId: "r", stageId: "s", binding: delegationDigest("pinned"),
  profile: "specialist_team_v1", deadlineMs: 1000, maxHandoffs: 2, memberIds: ["a", "b"],
  sourceRefs: ["read/1"], artifactRefs: ["file/1"], maxCostMicros: 7, maxTokens: 100};
const work = {attempt: 1, memberId: "a", goal: "draft", inputSha256: delegationDigest("abc"),
  reservedMicros: 4, reservedTokens: 60};
const task = issueDelegation(parent, [], work, 1);
const result = {...textDraft(task, "draft", 3), usage: {costMicros: 3, tokens: 41},
  claims: [{id: "q", text: "value", sourceRefs: ["read/1"]}], artifactRefs: ["file/1"], limitations: []};
const rejected = (reason: DelegationError["reason"]) => (error: unknown) =>
  error instanceof DelegationError && error.reason === reason;

test("a completed assignment survives JSON storage, deduplicates and cannot be overwritten", () => {
  const first = acceptDelegation(task, result, 2);
  assert.equal(first.duplicate, false);
  const stored: DelegationReceipt = JSON.parse(JSON.stringify(first.receipt));
  assert.deepEqual(acceptDelegation(task, {...result, usage: {tokens: 41, costMicros: 3}}, 3, stored),
    {receipt: stored, duplicate: true});
  for (const patch of [{text: "different"}, {limitations: ["partial"]}, {claims: []}, {attempt: 2}, {version: 2},
      {usage: {costMicros: 4, tokens: 41}}]) {
    assert.throws(() => acceptDelegation(task, {...result, ...patch}, 4, stored), rejected("conflict"));
  }
  for (const field of Object.keys(stored)) {
    const damaged = {...stored, [field]: field === "usage" ? {costMicros: 0, tokens: 0} : "tampered"};
    assert.throws(() => acceptDelegation(task, result, 4, damaged), rejected("conflict"));
  }
  const retry = issueDelegation(parent, [], {...work, attempt: 2}, 800);
  assert.equal(task.taskId, retry.taskId);
  assert.notEqual(task.taskSha256, retry.taskSha256);
  assert.throws(() => acceptDelegation(retry, result, 900), rejected("conflict"));
  for (const changed of [{projectId: "other"}, {stageId: "other"}, {runId: "other"}, {binding: delegationDigest("new") }]) {
    const other = issueDelegation({...parent, ...changed}, [], work, 2);
    assert.throws(() => acceptDelegation(other, result, 3), rejected("conflict"));
    assert.throws(() => issueDelegation({...parent, ...changed}, [stored], work, 3), rejected("conflict"));
  }
  assert.throws(() => acceptDelegation(task, result, 1000), rejected("expired"));
  assert.throws(() => issueDelegation(parent, [stored], work, 1000), rejected("expired"));
});

test("prior reservations count at full value even when the peer reports less", () => {
  const first = acceptDelegation(task, result, 2).receipt;
  const next = {...work, memberId: "b", reservedTokens: 40, reservedMicros: 3, attempt: 2};
  for (const excess of [{reservedTokens: 41}, {reservedMicros: 4}, {reservedTokens: null}]) {
    assert.throws(() => issueDelegation(parent, [first], {...next, ...excess}, 4), rejected("budget"));
  }
  const nextTask = issueDelegation(parent, [first], next, 3);
  const done = acceptDelegation(nextTask, {...textDraft(nextTask, "ok", 3), usage: {tokens: 40, costMicros: 3}}, 4);
  assert.throws(() => issueDelegation(parent, [first, done.receipt], next, 5), rejected("budget"));
  for (const usage of [{tokens: 61, costMicros: 0}, {tokens: 1, costMicros: 5}, {tokens: null, costMicros: null}]) {
    assert.throws(() => acceptDelegation(task, {...result, usage}, 4), rejected("budget"));
  }
  assert.throws(() => issueDelegation(parent, [], {...work, memberId: "foreign"}, 5), rejected("scope"));
  assert.throws(() => issueDelegation({...parent, maxHandoffs: 9}, [], work, 2), rejected("budget"));
});

test("unknown usage is explicit and terminal failures never advance the parent", () => {
  const p = {...parent, maxTokens: null};
  const w = {...work, reservedTokens: null};
  const legacy = issueDelegation(p, [], w, 1);
  const draft = textDraft(legacy, "untrusted", null);
  assert.deepEqual(acceptDelegation(legacy, draft, 2).receipt.usage, {tokens: null, costMicros: null});
  for (const status of ["incomplete", "cancelled", "failed", "rejected"]) {
    const raw = {...draft, status, text: null, limitations: ["unavailable"]};
    const receipt = acceptDelegation(legacy, raw, 2).receipt;
    assert.equal(receipt.status, status);
    assert.throws(() => acceptDelegation(legacy, {...raw, text: "ok"}, 2), rejected("contract"));
    assert.throws(() => issueDelegation(p, [receipt], w, 3), rejected("incomplete"));
  }
});

test("peer input cannot extend authority, assert outside evidence or hide incomplete claims", () => {
  const claim = result.claims[0]!;
  for (const bad of [
    {status: "success"}, {status: "working"}, {text: " "}, {text: "x".repeat(60_001)}, {text: "\udfff"},
    {memberId: "b"}, {approval: true}, {tools: ["write"]}, {partial: true}, {artifactRefs: ["file/2"]},
    {claims: [{...claim, sourceRefs: ["read/2"]}]}, {claims: [{...claim, sourceRefs: []}]},
    {claims: [claim, {...claim, text: "opposite"}]}, {claims: [{...claim, grant: true}]},
    {usage: {tokens: -1, costMicros: 0}}, {usage: {tokens: "2", costMicros: 0}},
    {usage: {tokens: 1, costMicros: 0, scope: "admin"}}, {usage: {tokens: 0, costMicros: 1.2}},
  ]) assert.throws(() => acceptDelegation(task, {...result, ...bad}, 2), DelegationError);
});
