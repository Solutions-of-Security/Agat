import assert from "node:assert/strict";
import test from "node:test";
import { AgatStore } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { contextLimitHints, type ContextLimit } from "../src/context-limits.js";
import { createCoordinatorServer } from "../src/server.js";

function fixture() {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const worker = store.registerNode({ enrollmentToken: "test", name: "Context fixture", platform: "test", models: ["test"] });
  function start() {
    const run = store.createRun({ name: "Context limit", input: "Fixture", agentIds: ["collector"], approvalRequired: false });
    const lease = store.leaseNext(worker.id)!;
    assert.equal(lease.run.id, run.id);
    const events = () => store.getRunTrace(run.id)!.events as Array<{ type: string; data: Record<string, unknown>; message: string }>;
    return { lease, events };
  }
  return { store, worker, start };
}

test("only known structured limits stop a valid HTTP lease without retries", async () => {
  const { store, worker, start } = fixture();
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    adminToken: "limit-http-test", oidcEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    for (const code of Object.keys(contextLimitHints) as ContextLimit[]) {
      const { lease, events } = start();
      const fail = (contextLimit: unknown, error: unknown = "private text") =>
        fetch(`http://127.0.0.1:${address.port}/api/v1/leases/${lease.leaseId}/fail`, {
          method: "POST", headers: { authorization: "Bearer " + worker.token, "content-type": "application/json" },
          body: JSON.stringify({ error, contextLimit }),
        });
      if (code === "a2a_input" || code === "a2a_output") {
        assert.equal((await fail(code)).status,400);
        assert.equal(events().some(e=>e.type==="stage.failed"),false);
        store.cancelRun(lease.run.id);
        continue;
      }
      for (const bad of [null, true, [code], "__proto__", "constructor", "private text"]) {
        assert.equal((await fail(bad)).status, 400);
      }
      assert.equal((await fail(code, 12)).status, 400);
      assert.equal(events().some(e => e.type === "stage.failed"), false);
      const response = await fail(code);
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { retrying: boolean }).retrying, false);
      assert.equal(store.leaseNext(worker.id), null);
      assert.equal(events().some(e => e.type === "stage.retrying"), false);
      assert.equal(JSON.stringify(events()).includes("private text"), false);
      const failure = events().find(e => e.type === "stage.failed")!;
      assert.equal(failure.data.attempt, 1);
      assert.equal(failure.data.contextLimit, code);
      assert.equal(failure.message, contextLimitHints[code]);
    }
    const { lease } = start();
    assert.ok(store.failLease(worker.id, lease.leaseId, "Context limit exceeded: memory").retrying);
    assert.equal(store.leaseNext(worker.id)?.stage.attempt, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

for (const mode of ["count", "length"] as const) {
  test(`memory selection reports the ${mode} bound only when eligible entries were left out`, () => {
    const { store, worker, start } = fixture();
    try {
      const save = (content: string, agentId = "collector") => store.saveMemory({ kind: "episodic", content, agentId });
      if (mode === "length") save("🌍".repeat(9999) + "OK");
      else for (let i = 1; i <= 40; ++i) save("entry " + i);
      save("belongs to another agent", "analyst");
      const exact = start();
      assert.equal(exact.lease.knowledge.memoryLimited, undefined);
      assert.equal(exact.lease.knowledge.memory.length, mode === "length" ? 1 : 40);
      if (mode === "length") assert.equal(exact.lease.knowledge.memory[0]!.content.length, 20000);
      assert.equal(exact.events().some(event => event.type === "memory.limited"), false);
      store.completeLease(worker.id, exact.lease.leaseId, "done");
      save("one extra");
      const partial = start();
      assert.equal(partial.lease.knowledge.memoryLimited, true);
      const notices = partial.events().filter(e => e.type === "memory.limited");
      assert.equal(notices.length, 1);
      assert.equal(notices[0]!.data.attempt, 1);
      assert.equal(notices[0]!.data.selected, partial.lease.knowledge.memory.length);
      assert.equal(JSON.stringify(notices).includes("one extra"), false);
    } finally { store.close(); }
  });
}
