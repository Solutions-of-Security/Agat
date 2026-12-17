import {parentPort, workerData} from "node:worker_threads";
import {AgatStore} from "../dist/database.js";

const {options, nodeId} = workerData;
const store = new AgatStore(":postgresql:", options);
try {
  // Pause the real SELECT after it acquired a statement snapshot but
  // before LockRows. Do not substitute any eligibility predicates.
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => prepare(sql.includes("FOR UPDATE OF p, s SKIP LOCKED")
    ? sql.replace("ORDER BY r.priority DESC",
      "AND (SELECT TRUE FROM pg_advisory_xact_lock(hashtext('agat-test-stage-quota'))) ORDER BY r.priority DESC")
    : sql);
  parentPort.postMessage(store.leaseNext(nodeId)?.run.id ?? null);
} finally {
  store.close();
}
