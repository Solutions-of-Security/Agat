import {parentPort,workerData} from "node:worker_threads";
import {AgatStore} from "../dist/database.js";
import {enterPostgresTenantScope,runWithPostgresSystemScope} from "../dist/postgres-database.js";

const {options,project,item}=workerData;
const store=new AgatStore(":postgresql:",options);
try {
  enterPostgresTenantScope(project);
  const result=store.reviewEvalItem(item,{overallScore:97,rationale:"Confirmed"},project,"operator");
  parentPort.postMessage(!!result);
} finally {
  runWithPostgresSystemScope(()=>store.close());
}
