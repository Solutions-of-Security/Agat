import { parentPort, workerData } from "node:worker_threads";
import { AgatStore } from "../dist/database.js";

// The main test keeps the collection locked while this replica verifies the report.
const { options, project, basis } = workerData;
const store = new AgatStore(":postgresql:", options);
try {
  parentPort.postMessage(store.saveReportFact(basis, project, "test-operator"));
} finally {
  store.close();
}
