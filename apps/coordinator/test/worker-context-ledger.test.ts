import assert from "node:assert/strict";
import test from "node:test";
import { openLedger } from "../../../scripts/lib/worker-context-ledger.js";

test("the same four installed skills use the same governed reads in either mode", async () => {
  for (const [task, name, ref, value] of [
    ["available", "ledger__reserved", "R01", 13], ["total", "ledger__rate", "R02", 12],
    ["balance", "ledger__advance", "R03", 47], ["received", "ledger__extra", "R04", 14],
  ] as const) {
    for (const onDemand of [false, true]) {
      const ledger = await openLedger(task, onDemand);
      try {
        assert.equal(ledger.reads(), 0);
        assert.equal(ledger.definitions.length, onDemand ? 1 : 4);
        const view = JSON.parse(ledger.instructions);
        assert.equal(view.requested, task);
        assert.equal(view.skills.find((row: { name: string }) => row.name === task).tool, name);
        assert.ok(ledger.definitions.some(definition => definition.function.name === name));
        const response = await ledger.read(name, ref, "first");
        assert.equal(response.status, "completed");
        const result = response.result as { content: Array<{ text: string }> };
        assert.equal(result.content.length, 1);
        assert.deepEqual(JSON.parse(result.content[0]!.text), { ref, value });
        const repeated = await ledger.read(name, ref, "first");
        assert.equal(repeated.callId, response.callId);
        assert.deepEqual(repeated.result, response.result);
        assert.equal(ledger.reads(), 1);
      } finally {
        ledger.close();
      }
    }
  }
});

test("the selected subset cannot add a tool and the gateway rechecks access after selection", async () => {
  const ledger = await openLedger("available", true);
  try {
    await assert.rejects(ledger.read("ledger__rate", "R01", "other"), /not selected/);
    await assert.rejects(ledger.read("ledger__reserved", "R00", "missing"), /Unknown local record/);
    assert.equal(ledger.reads(), 0);
    ledger.revoke();
    const blocked = await ledger.read("ledger__reserved", "R01", "revoked");
    assert.equal(blocked.status, "rejected");
    assert.match(blocked.error ?? "", /emergency-deny/);
    assert.equal(ledger.reads(), 0);
  } finally {
    ledger.close();
  }
});

test("revocation stops new reads in both modes, including after one successful call", async () => {
  for (const mode of [false, true]) {
    const ledger = await openLedger("balance", mode);
    try {
      const first = await ledger.read("ledger__advance", "R03", "before");
      assert.equal(first.status, "completed");
      assert.equal(ledger.reads(), 1);
      ledger.revoke();
      const next = await ledger.read("ledger__advance", "R03", "after");
      assert.equal(next.status, "rejected");
      assert.match(next.error ?? "", /emergency-deny/);
      assert.notEqual(next.callId, first.callId);
      const saved = await ledger.read("ledger__advance", "R03", "before");
      assert.equal(saved.callId, first.callId);
      assert.equal(saved.status, "completed");
      assert.deepEqual(saved.result, first.result);
      assert.equal(ledger.reads(), 1);
    } finally {
      ledger.close();
    }
  }
});

test("a slow first turn can still read, and the local lease eventually expires", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const ledger = await openLedger("available", true);
  try {
    t.mock.timers.tick(330_000);
    assert.equal((await ledger.read("ledger__reserved", "R01", "slow")).status, "completed");
    t.mock.timers.tick(271_000);
    await assert.rejects(ledger.read("ledger__reserved", "R01", "late"), /MCP-инструмент не разрешён для этой аренды/);
    assert.equal(ledger.reads(), 1);
  } finally {
    ledger.close();
  }
});
