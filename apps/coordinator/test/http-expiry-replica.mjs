import {parentPort, workerData} from "node:worker_threads";
import {AgatStore} from "../dist/database.js";

const store = new AgatStore(":postgresql:", workerData);
try {
  store.maintenanceTick();
  parentPort.postMessage("done");
} finally {
  store.close();
}
