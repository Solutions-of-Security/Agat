import assert from "node:assert/strict";
import test from "node:test";
import { readChatReceipt, validHistoryVersion } from "../src/lib/chatTurns";

const turnId = "965b5cb2-4dae-4ad9-a6b1-67785ca3af51";
const runId = "995e0e89-befa-4f24-853d-ae15dc655bb2";
const record = { conversationId: "one", eventId: "web", duplicate: false, turnId, runId };
const read = (response: Response) => readChatReceipt(response, "one", "web");

test("the chat accepts a complete receipt for this exact message and conversation", async () => {
  for (const duplicate of [true, false]) {
    assert.deepEqual(await read(Response.json({ ...record, duplicate })), { turnId, runId, duplicate });
  }
  for (const invalid of [{conversationId:"two"}, {eventId:"other"}, {duplicate:"false"}, {runId:42},
    {turnId:null}, {runId:"00000000-0000-0000-0000-000000000000"}, {runId:""}, {turnId:undefined}, {runId:runId + " "}]) {
    await assert.rejects(read(Response.json({...record, ...invalid})));
  }
  for (const response of [
    new Response(null, {status: 204}), Response.json(record, {status:202}), Response.json(record, {status:206}),
    Response.json(record, {headers: {"Content-Range":"bytes 0-9/10"}}),
    new Response(JSON.stringify(record)), Response.json(null),
    new Response(JSON.stringify(record).replace("{", '{"eventId":"other",'), {headers: {"Content-Type":"application/json"}}),
  ]) await assert.rejects(read(response));
  assert.equal(validHistoryVersion("a".repeat(64)), true);
  for (const invalid of [undefined, null, "", 1, "a".repeat(63), "z".repeat(64), ["a".repeat(64)]]) {
    assert.equal(validHistoryVersion(invalid), false);
  }
});
