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

test("part labels require a Telegram conversation and a possible position", async () => {
  const partial = (telegramPart: unknown) => ({ ...page, deliveries: [{ ...item, telegramPart }] });
  const readParts = (part: unknown) => readDeliveryPage(Response.json(partial(part)), id, "all", undefined, true);
  const part = { index: 2, total: 3 };
  assert.deepEqual((await readParts(part)).deliveries[0]?.telegramPart, part);
  await assert.rejects(read(partial(part)));
  for (const value of [null, {}, { index: 1, total: 1 }, { index: "1", total: 2 }, { index: 0, total: 2 },
    { index: 3, total: 2 }, { index: 1, total: 100 }]) await assert.rejects(readParts(value));
});

test("run notices accept only the selected subscription, notice types and consistent obsolete flags", async () => {
  const subscriptionId = "2516b75e-2e2a-49c6-b4ff-2eeceae0a479";
  const receipt = { eventId: item.eventId, subscriptionId, replayedVersion: item.deliveryVersion, replays: 1, status: "pending" };
  const notice = { ...page, subscriptionId, conversationId: undefined };
  const load = (data: unknown) => readDeliveryPage(Response.json(data), subscriptionId, "all", undefined, false, "subscription");
  const stale = { ...item, obsolete: true };
  assert.deepEqual((await load({ ...notice, deliveries: [stale] })).deliveries, [stale]);
  await readReplayReceipt(Response.json(receipt), subscriptionId, item, "subscription");
  await assert.rejects(readReplayReceipt(Response.json(receipt), subscriptionId, item));
  await assert.rejects(readReplayReceipt(Response.json({ ...receipt, conversationId: id }), subscriptionId, item, "subscription"));
  await assert.rejects(readDeliveryPage(Response.json(notice), subscriptionId, "all"));
  for (const mixed of [{ conversationId: id }, { subscriptionId: item.eventId }, { subscriptionId: undefined, conversationId: subscriptionId },
    { deliveries: [{ ...item, type: "reset" }] }, { deliveries: [{ ...item, obsolete: "true" }] },
    { deliveries: [{ ...stale, status: "pending" }] }, { deliveries: [{ ...item, telegramPart: { index: 1, total: 2 } }] }]) {
    await assert.rejects(load({ ...notice, ...mixed }));
  }
  await assert.rejects(read({ ...page, deliveries: [stale] }));
});

test("MCP notices can flag restricted replay only for a subscription approval", async () => {
  const subscriptionId = "55f5d26a-4025-4a73-b85e-567fc251f886";
  const approve = { ...item, type: "mcp-approval-requested", approvalRestricted: true };
  const load = (entry: object) => readDeliveryPage(Response.json({ subscriptionId, deliveries: [entry], nextBefore: null }),
    subscriptionId, "attention", undefined, false, "subscription");
  assert.deepEqual((await load(approve)).deliveries, [approve]);
  await assert.rejects(load({ ...item, approvalRestricted: true }));
  await assert.rejects(load({ ...approve, approvalRestricted: "false" }));
  await assert.rejects(read({ ...page, deliveries: [approve] }));
});
