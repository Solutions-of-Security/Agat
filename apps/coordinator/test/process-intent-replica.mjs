import { parentPort, workerData } from "node:worker_threads";
// Use the shipped coordinator in the worker. Type-check against the source
// even on a clean tree where the compiled directory does not yet exist.
/** @type {typeof import("../src/database.js")} */
const { AgatStore } = await import(new URL("../dist/database.js", import.meta.url).href);

// An independent connection must be able to wait for a stage lock while
// the test thread watches PostgreSQL and releases the competing writer.
const { options, instanceId, nodeId, command, actor, capability } = workerData;
const store = new AgatStore(":postgresql:", options);
try {
  if (workerData.barrier) {
    if (store.db.prepare("SHOW default_transaction_isolation").get()?.default_transaction_isolation !== "repeatable read") {
      throw new Error("test requires repeatable read as the role default");
    }
    // Hold the real SELECT after its snapshot, before the stage row lock.
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = sql => prepare(sql.includes("FOR UPDATE OF p, s SKIP LOCKED")
      ? sql.replace("ORDER BY r.priority DESC",
        "AND (SELECT TRUE FROM pg_advisory_xact_lock(hashtext('agat-test-intent-snapshot'))) ORDER BY r.priority DESC")
      : sql);
  }
  const result = workerData.cancel
    ? store.temporalProcessCancel(instanceId, "default")
    : command
      ? store.commandProcessIntent(instanceId, actor, command)
      : store.leaseNext(nodeId, "intent-test", true, undefined, capability);
  parentPort?.postMessage(result);
} finally {
  store.close();
}
