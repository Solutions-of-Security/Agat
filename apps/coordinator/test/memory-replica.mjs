import {parentPort, workerData} from "node:worker_threads";

// Each contender uses the shipped coordinator, a separate PostgreSQL pool
// and the same tenant role as an authenticated request.
/** @type {typeof import("../src/database.js")} */
const {AgatStore} = await import(new URL("../dist/database.js", import.meta.url).href);
/** @type {typeof import("../src/postgres-database.js")} */
const {enterPostgresTenantScope, runWithPostgresSystemScope} = await import(new URL("../dist/postgres-database.js", import.meta.url).href);
/** @type {typeof import("../src/memory-lifecycle.js")} */
const {MemoryConflict, memoryWriter} = await import(new URL("../dist/memory-lifecycle.js", import.meta.url).href);

const {options, project, id, change, subject} = workerData;
const store = new AgatStore(":postgresql:", options);
try {
  enterPostgresTenantScope(project);
  const writer = memoryWriter({local: true, principalKind: "user", subject}, project);
  const result = store.changeMemory(id, change, project, writer);
  parentPort?.postMessage({status: result.status, writer});
} catch (error) {
  if (!(error instanceof MemoryConflict)) throw error;
  parentPort?.postMessage({status: "conflict"});
} finally {
  // As in the server, end the coordinator lifecycle outside tenant scope.
  runWithPostgresSystemScope(() => store.close());
}
