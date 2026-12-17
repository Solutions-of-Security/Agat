import {parentPort, workerData} from "node:worker_threads";
import {AgatStore} from "../dist/database.js";

const {options, instanceId, projectId} = workerData;
const store = new AgatStore(":postgresql:", {...options, temporalProcesses: true});
try {
  parentPort.postMessage(store.temporalProcessTick(instanceId, projectId)?.status);
} finally {
  store.close();
}
