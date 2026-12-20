import type { AgatStore } from "../src/database.js";
import type { LeasePayload } from "../src/types.js";

// Tests completing an evaluation directly must supply the same local
// settlement record the adapter writes before completing its lease.
export function recordLocalCall(store: AgatStore, lease: LeasePayload, project="default") {
  const c=store.modelConnections.resolve(project,lease.agent.model!);
  if (!c.local) throw new Error("Expected a local server connection");
  const details={provider:c.provider,model:c.model,reservation:{kind:"local",reservedMicros:0},
    execution:{version:1,local:true,route:null}};
  store.db.prepare(`INSERT INTO model_calls (id,project_id,connection_id,revision,run_id,stage_id,
    context_sha256,status,charged_micros,details_json,created_at)
    VALUES (?,?,?,?,?,?,?,'settled',0,?,?)`).run(lease.leaseId,project,c.id,c.revision,lease.run.id,lease.stage.id,
      "0".repeat(64),JSON.stringify(details),new Date().toISOString());
  return lease.leaseId;
}
