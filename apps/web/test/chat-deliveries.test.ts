import assert from "node:assert/strict";
import test from "node:test";
import { readDeliveryPage, readReplayReceipt } from "../src/lib/chatDeliveries";

const id = "session";
const item = {
  eventId: "89617ca1-e00a-4828-a67b-2dc9d01a1b63", type: "completed", status: "unknown" as const,
  attempts: 1, replays: 0, created: 1700000000, due: 1700001000, deliveryVersion: "f".repeat(64),
};
const page = { conversationId: id, deliveries: [item], nextBefore: null };
const read = (value: unknown) => readDeliveryPage(Response.json(value), id, "attention");

test("delivery pages reject mixed conversations, stale cursors, duplicate IDs and contradictory fields", async () => {
  assert.deepEqual(await read(page), { deliveries: [item], nextBefore: null });
  const { eventId } = item;
  assert.equal((await read({ ...page, nextBefore: eventId })).nextBefore, eventId);
  for (const change of [
    { conversationId: "another" }, { deliveries: null }, { deliveries: [item, item] },
    { deliveries: [], nextBefore: eventId }, { nextBefore: "49617ca1-e00a-4828-a67b-2dc9d01a1b64" },
    { nextBefore: undefined },
  ]) await assert.rejects(read({ ...page, ...change }));
  for (const change of [
    { status: "delivered" }, { status: "not-a-status" }, { status: "constructor" }, { attempts: -1 },
    { replays: true }, { deliveryVersion: [] }, { eventId: "bad" }, { due: Number.MAX_SAFE_INTEGER },
  ]) await assert.rejects(read({ ...page, deliveries: [{ ...item, ...change }] }));
  await assert.rejects(readDeliveryPage(Response.json(page), id, "all", eventId));
  await assert.rejects(readDeliveryPage(Response.json(page, { status: 206 }), id, "all"));
  await assert.rejects(readDeliveryPage(Response.json(page, { headers: { "Content-Range": "bytes 0-20/30" } }), id, "all"));
  const ambiguous = `{"conversationId":"other","conversationId":"session","deliveries":[],"nextBefore":null}`;
  await assert.rejects(readDeliveryPage(new Response(ambiguous, { headers: { "Content-Type": "application/json" } }), id, "all"), SyntaxError);
});

test("a replay receipt must acknowledge the selected event, previous version and next replay count", async () => {
  const receipt = { conversationId: id, eventId: item.eventId, status: "pending", replays: 1, replayedVersion: item.deliveryVersion };
  const check = (response: Response) => readReplayReceipt(response, id, item);
  await check(Response.json(receipt));
  for (const change of [
    { conversationId: "another" }, { eventId: "different" }, { status: "delivered" }, { replays: 0 },
    { replays: 2 }, { replays: "1" }, { replayedVersion: undefined }, { replayedVersion: "0".repeat(64) },
  ]) await assert.rejects(check(Response.json({ ...receipt, ...change })));
  await assert.rejects(check(Response.json(receipt, { status: 206 })));
  await assert.rejects(check(Response.json(receipt, { headers: { "Content-Type": "text/plain" } })));
  await assert.rejects(check(new Response(JSON.stringify(receipt).slice(0, -1) + ',"replays":1}', {
    headers: { "Content-Type": "application/json" },
  })), SyntaxError);
});
