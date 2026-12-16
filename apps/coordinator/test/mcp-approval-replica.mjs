import { parentPort, workerData } from "node:worker_threads";
import { AgatStore } from "../dist/database.js";

// The synchronous store must run off the test thread for both transactions
// to be able to wait on the same PostgreSQL row at the same time.
const { options, callId, project, subject } = workerData;
const store = new AgatStore(":postgresql:", options);
try {
  const vote = store.approveMcpToolCall(callId, project, subject, 30);
  parentPort.postMessage({ call: vote?.call, claimed: Boolean(vote?.execution) });
} finally {
  store.close();
}
