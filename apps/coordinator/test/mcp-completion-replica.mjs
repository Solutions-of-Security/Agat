import { parentPort, workerData } from "node:worker_threads";
import { AgatStore } from "../dist/database.js";

// The store is synchronous. Let the main test hold a real row lock and
// release it only after it has observed this replica waiting for the row.
const store = new AgatStore(":postgresql:", workerData);
parentPort.on("message", ({ callId, fail, stop }) => {
  if (stop) {
    store.close();
    parentPort.close();
    return;
  }
  try {
    if (fail) store.failMcpToolCall(callId, "failed after wait");
    else store.completeMcpToolCall(callId, { content: [{ type: "text", text: "fixture" }] });
    parentPort.postMessage({ ok: true });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error.message });
  }
});
parentPort.postMessage("ready");
