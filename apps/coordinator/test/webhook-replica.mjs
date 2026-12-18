import {parentPort, workerData} from "node:worker_threads";
import {AgatStore} from "../dist/database.js";

const {options, webhookId, token, input, key} = workerData;
const store = new AgatStore(":postgresql:", options);
try {
  const result = store.invokeProcessWebhook(webhookId, token, input, key);
  parentPort.postMessage(result && {
    duplicate: result.duplicate, instance: result.instance?.id,
    priority: result.priority, delivered: result.delivered, instanceIds: result.instanceIds,
  });
} finally {
  store.close();
}
