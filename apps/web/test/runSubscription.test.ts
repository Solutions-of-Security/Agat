import assert from "node:assert/strict";
import test from "node:test";
import { readSubscription, readSubscriptionReceipt } from "../src/lib/runSubscription";

const run = "f4b02e27-82a8-425f-8823-b4f57ba19e2d";
const instance = "812ab211-9ef3-4694-839b-eb1034642df2";
const id = "52e88689-04bc-4480-ba23-6ba0e11f9c53";
const targetVersion = "1800000000000." + "f".repeat(64);
const state = { runId: run, instanceId: instance, subscription: null, targetVersion };
const subscription = { id, deadline: 1900000000000, closed: false, canReplay: true, finalQueued: false, deliveryIssues: 2 };
const receipt = { subscriptionId: id, runId: run, closed: false };

test("subscription preview and state bind run and process without a second opt-in", async () => {
  const read = (change: object) => readSubscription(Response.json({ ...state, ...change }), run, instance);
  assert.deepEqual(await read({}), { subscription: null, targetVersion });
  assert.deepEqual(await read({ subscription, targetVersion: null }), { subscription, targetVersion: null });
  for (const change of [{ runId: instance }, { instanceId: null }, { instanceId: run }, { targetVersion: "wrong" },
    { subscription }, { subscription: {}, targetVersion: null }]) await assert.rejects(read(change));
  for (const change of [{ id: "invalid" }, { deadline: -1 }, { closed: true }, { canReplay: "true" }, { deliveryIssues: -1 }]) {
    await assert.rejects(read({ targetVersion: null, subscription: { ...subscription, ...change } }));
  }
});

test("acknowledgements are bound to the submitted operation, run and disabled subscription", async () => {
  const created = (response: Response) => readSubscriptionReceipt(response, run);
  assert.equal(await created(Response.json(receipt)), id);
  const disabled = { ...receipt, closed: true };
  assert.equal(await readSubscriptionReceipt(Response.json(disabled), run, id), id);
  await assert.rejects(readSubscriptionReceipt(Response.json(disabled), run, instance));
  await assert.rejects(readSubscriptionReceipt(Response.json(receipt), run, id));
  for (const response of [Response.json(disabled), Response.json({ ...receipt, runId: id }),
    Response.json(receipt, { status: 206 }), Response.json(receipt, { headers: { "content-range": "bytes 0-1/2" } }),
    new Response(JSON.stringify(receipt))]) await assert.rejects(created(response));
  for (const fields of [
    '"closed":false,"closed":false', '"closed":true,"closed":false', '"closed":false,"closed":true',
  ]) {
    const body = `{"subscriptionId":"${id}","runId":"${run}",${fields}}`;
    const json = () => new Response(body, { headers: { "content-type": "application/json" } });
    await assert.rejects(created(json()));
    await assert.rejects(readSubscriptionReceipt(json(), run, id));
  }
});
