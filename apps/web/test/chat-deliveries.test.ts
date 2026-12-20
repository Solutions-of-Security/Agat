import assert from "node:assert/strict";
import test from "node:test";
import { readDeliveryPage } from "../src/lib/chatDeliveries";

const id = "session";
const item = {
  eventId: "89617ca1-e00a-4828-a67b-2dc9d01a1b63", type: "completed", status: "unknown",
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
