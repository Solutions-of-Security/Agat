import assert from "node:assert/strict";
import test from "node:test";
import {
  botTarget, checkBindingRemoval, checkNewBinding, readBotPage, validBotSubject, validBotUserId,
} from "../src/lib/telegramBindings";

const target = { projectId: "alpha", installationId: "123456" };
const uuid = (index: number) => "c0ffee00-0000-4000-b000-" + String(index).padStart(12, "0");
const subject = "local-user:" + uuid(101);
const user = { subject, externalUserId: "23456" };
const first = { id: uuid(1), ...user };
const page = { ...target, bindings: [first], next: null };

test("the bot target and identity cannot be inferred from the wrong project or a username", () => {
  assert.deepEqual(botTarget(target, "alpha"), target);
  assert.equal(botTarget(target, "beta"), undefined);
  assert.equal(botTarget({ ...target, installationId: 123456 }, "alpha"), undefined);
  assert.equal(validBotSubject(subject), true);
  for (const name of ["local-service:" + uuid(101), "alice", subject + " "]) assert.equal(validBotSubject(name), false);
  assert.equal(validBotUserId("9007199254740991"), true);
  for (const value of ["", "0", "012", "-1", "1.0", "1e4", "1 ", "@user", "9007199254740992"]) assert.equal(validBotUserId(value), false);
});

test("the binding list checks the exact bot, the page boundary and every row", async () => {
  const bindings = Array.from({ length: 50 }, (_, i) => ({ id: uuid(i + 1), subject, externalUserId: String(i + 1) }));
  const next = uuid(50);
  assert.deepEqual(await readBotPage(Response.json({ ...target, bindings, next }), target), { bindings, next });
  const legacy = { ...first, externalUserId: "unusable" };
  assert.deepEqual(await readBotPage(Response.json({ ...page, bindings: [legacy] }), target), { bindings: [legacy], next: null });
  for (const bad of [{ bindings: [first] }, { ...page, next }, { ...page, installationId: "777" }, { ...page, projectId: "other" },
    { ...page, bindings, next: uuid(49) }, { ...page, bindings: bindings.slice().reverse() },
    { ...page, bindings: [...bindings, { id: uuid(51), subject, externalUserId: "51" }] },
    { ...page, bindings: [first, { ...first, id: uuid(2) }] }, { ...page, bindings: [{ ...first, id: "/" }] },
    { ...page, bindings: [{ ...first, subject: "user" }] }]) await assert.rejects(readBotPage(Response.json(bad), target));
  await assert.rejects(readBotPage(Response.json(page), target, first.id));
  await assert.rejects(readBotPage(Response.json(page, { status: 206 }), target));
});

test("binding receipts must describe the confirmed user, installation and operation", async () => {
  const receipt = { ...target, ...first, provider: "telegram" };
  await checkNewBinding(Response.json(receipt, { status: 201 }), target, user);
  for (const patch of [{ provider: "callback" }, { id: null }, { projectId: "other" }, { subject: "local-user:" + uuid(2) },
    { externalUserId: "123" }, { installationId: "234" }]) {
    await assert.rejects(checkNewBinding(Response.json({ ...receipt, ...patch }, { status: 201 }), target, user));
  }
  await assert.rejects(checkNewBinding(Response.json(receipt), target, user));
  const duplicate = new Response('{"subject":"other",' + JSON.stringify(receipt).slice(1),
    { status: 201, headers: { "Content-Type": "application/json" } });
  await assert.rejects(checkNewBinding(duplicate, target, user));
  checkBindingRemoval(new Response(null, { status: 204 }));
  assert.throws(() => checkBindingRemoval(Response.json(receipt)));
});
