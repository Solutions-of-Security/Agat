import assert from "node:assert/strict";
import test from "node:test";
import { mayChangeWebhook, readTelegramChange, readTelegramControl, readWebhook, readWebhookChange } from "../src/lib/telegramControl";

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

const binding = { installationId: view.installationId, controlVersion: view.controlVersion, webhookVersion: "f".repeat(64) };
const webhook = { ...binding, configuration: "matches" as const, pendingUpdateCount: 14,
  lastErrorAt: null, lastSynchronizationErrorAt: 1_700_000_000 };

test("Telegram registration details are bound to the current local version and omit upstream fields", async () => {
  assert.deepEqual(await readWebhook(Response.json({ ...webhook, url: "hidden", error: "hidden" }), view), webhook);
  for (const patch of [{ configuration: "unknown" }, { configuration: null }, { installationId: "21" },
    { controlVersion: "1800000000010." + "e".repeat(64) }, { webhookVersion: "x" }, { webhookVersion: undefined },
    { pendingUpdateCount: -1 }, { pendingUpdateCount: 3.7 }, { lastErrorAt: 253402300800 }, { lastErrorAt: undefined },
    { lastSynchronizationErrorAt: -2 }, { lastSynchronizationErrorAt: "0" }]) {
    await assert.rejects(readWebhook(Response.json({ ...webhook, ...patch }), view));
  }
  await assert.rejects(readWebhook(Response.json(webhook, { status: 206 }), view));
  await assert.rejects(readWebhook(new Response('{"configuration":"absent",' + JSON.stringify(webhook).slice(1),
    { headers: { "content-type": "application/json" } }), view));
});

test("Telegram registration requires an exclusive current review and removal requires a stopped channel", () => {
  const disabled = { ...view, enabled: false };
  assert.ok(mayChangeWebhook(view, webhook, "register"));
  assert.ok(!mayChangeWebhook(view, webhook, "unregister"));
  assert.ok(mayChangeWebhook(disabled, webhook, "unregister"));
  assert.ok(!mayChangeWebhook(disabled, { ...webhook, configuration: "absent" }, "unregister"));
  for (const operation of ["register", "unregister"] as const) {
    assert.ok(!mayChangeWebhook(disabled, { ...webhook, configuration: "other-address" }, operation));
    for (const patch of [{ installationId: "654321" }, { controlVersion: "changed" },
      { webhookBusy: true as const }, { webhookShared: true as const }]) {
      assert.ok(!mayChangeWebhook({ ...disabled, ...patch }, webhook, operation));
    }
  }
});

test("Telegram registration confirms only the exact reviewed change", async () => {
  for (const operation of ["register", "unregister"] as const) {
    const remove = operation === "unregister";
    const receipt = { ...binding, registered: !remove, ...(remove && { removed: true }) };
    await readWebhookChange(Response.json(receipt), webhook, operation);
    for (const patch of [{ registered: remove }, { registered: 1 }, { installationId: "1" }, { removed: false },
      { controlVersion: "another" }, { webhookVersion: "e".repeat(64) }, { removed: remove ? undefined : true }]) {
      await assert.rejects(readWebhookChange(Response.json({ ...receipt, ...patch }), webhook, operation));
    }
    await assert.rejects(readWebhookChange(Response.json(receipt, { headers: { "content-range": "bytes 0-6/21" } }),
      webhook, operation));
  }
});
