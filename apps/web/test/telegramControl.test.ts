import assert from "node:assert/strict";
import test from "node:test";
import { readTelegramChange, readTelegramControl } from "../src/lib/telegramControl";

const view = { installationId: "12345678901234567890", enabled: true, openConversations: 2,
  controlVersion: "1800000000000." + "e".repeat(64) };

test("Telegram control requires the bot, version and number of open conversations", async () => {
  assert.deepEqual(await readTelegramControl(Response.json({ ...view, extra: "ignored" })), view);
  const busy = { ...view, webhookBusy: true, webhookShared: true };
  assert.deepEqual(await readTelegramControl(Response.json(busy)), busy);
  for (const patch of [{ installationId: 42 }, { installationId: "01" }, { enabled: 0 },
    { openConversations: -1 }, { openConversations: 0.2 }, { openConversations: "2" },
    { controlVersion: "x" }, { webhookBusy: "true" }, { webhookShared: false }]) {
    await assert.rejects(readTelegramControl(Response.json({ ...view, ...patch })));
  }
  await assert.rejects(readTelegramControl(Response.json(view, { status: 206 })));
});

test("Telegram change receipts must match the bot, direction and closed count", async () => {
  const receipt = { installationId: view.installationId, enabled: false, closedConversations: 2 };
  await readTelegramChange(Response.json(receipt), view);
  await readTelegramChange(Response.json({ ...receipt, enabled: true, closedConversations: 0 }),
    { ...view, enabled: false, openConversations: 0 });
  for (const patch of [{ enabled: true }, { installationId: "321" }, { closedConversations: 1 }, { closedConversations: "2" }]) {
    await assert.rejects(readTelegramChange(Response.json({ ...receipt, ...patch }), view));
  }
  await assert.rejects(readTelegramChange(new Response(JSON.stringify(receipt)), view));
  await assert.rejects(readTelegramChange(Response.json(receipt, { headers: { "content-range": "bytes 0-1/2" } }), view));
  const repeated = `{"installationId":"${view.installationId}","enabled":false,"enabled":false,"closedConversations":2}`;
  await assert.rejects(readTelegramChange(new Response(repeated, { headers: { "content-type": "application/json" } }), view));
});
