import {parentPort, workerData} from "node:worker_threads";
import {AgatStore} from "../dist/database.js";
import {ApprovalConflict} from "../dist/approval-decisions.js";

// Each independent store blocks on the same stage. Both actors report the
// same outcome, so a conflict must depend on their authenticated identity.
const {options, project, stageId, actor, observation} = workerData;
const store = new AgatStore(":postgresql:", options);
try {
  parentPort.postMessage({receipt: store.reconcileHttpAction(stageId, project, actor, observation)});
} catch (error) {
  if (!(error instanceof ApprovalConflict)) throw error;
  parentPort.postMessage({conflict: true});
} finally {
  store.close();
}
