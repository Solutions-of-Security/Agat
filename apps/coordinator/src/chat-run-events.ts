import type { SyncDatabase } from "./sync-database.js";

export interface RunDeliveryOwner {
  project: string;
  subject: string;
  runId: string;
}

export type RunNotificationType = "completed" | "failed" | "cancelled" | "approval-requested" | "mcp-approval-requested" | "signal-waiting";

export interface RunNotification {
  type: RunNotificationType;
  runId: string;
  instanceId: string | null;
  stageId: string | null;
  artifactIds: string[];
}

// The partial index and both cursor reads must cover the same action types.
export const runActionTypes = "('approval.requested', 'process.signal.waiting', 'mcp.approval.requested')";

const activeStatuses = ["queued", "running", "waiting_approval", "waiting_external"];
export const activeRunStatusList = "('" + activeStatuses.join("','") + "')";

// Reuse the same run (r) and instance (i) exclusions in the read-only
// recovery scan, before acquiring the write lock for individual subscriptions.
export const runDeliveryFilter = `NOT EXISTS (SELECT 1 FROM request_data_runs d WHERE d.run_id = r.id)
      AND i.sanitization_files_json IS NULL
      AND NOT EXISTS (SELECT 1 FROM stages protected WHERE protected.run_id = r.id
        AND protected.stage_kind IN ('data_sanitization', 'data_classification'))
      AND (i.id IS NULL OR EXISTS (SELECT 1 FROM processes p WHERE p.id = i.process_id AND p.project_id = r.project_id))`;

export interface RunDeliverySource {
  // Set only after inspecting all candidates on an active run.
  skippedThrough?: number;
  instanceId: string | null;
  // The database event ID is an internal cursor. Never include it in the wire data.
  next: { cursor: number | null; callId?: string; notification: RunNotification } | null;
}

export function deliveryId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

// A stage may request multiple calls concurrently. Match only the single
// top-level call ID, never project argument previews into the application.
function callReference(alias: "e" | "later") {
  return `CASE WHEN json_valid(${alias}.data_json) THEN (
    SELECT CASE WHEN count(*) = 1 AND max(type) = 'text' THEN max(value) END
      FROM json_each(${alias}.data_json) WHERE key = 'callId'
  ) END`;
}

/**
 * Read inside a single SQLite snapshot. The caller authorizes the current
 * credential separately. A missing source cannot be subscribed to or sent.
 * Never export event payloads, artifacts, run inputs or approval forms.
 */
export function readRunDeliverySource(
  db: SyncDatabase, owner: RunDeliveryOwner, after: number, now: number, canApprove = false,
): RunDeliverySource | undefined {
  const { project, subject, runId } = owner;
  if (!Number.isSafeInteger(now) || Math.abs(now) > 8.64e15 || !deliveryId(runId) || !Number.isSafeInteger(after) || after < 0) return;
  const run = db.prepare(`SELECT r.status, i.id AS instance, i.status AS process_status
    FROM runs r
    JOIN local_run_identities a ON a.run_id = r.id AND a.project_id = r.project_id
    LEFT JOIN process_instances i ON i.run_id = r.id
    WHERE r.id = ? AND r.project_id = ? AND a.subject = ?
      AND ${runDeliveryFilter}`)
    .get(runId, project, subject);
  if (!run || (run.instance !== null && !deliveryId(run.instance))) return;
  const instanceId = run.instance;
  const status = run.status;
  if (status === "completed" || status === "failed" || status === "cancelled") {
    if (instanceId && run.process_status !== status) return;
    const artifactIds = status !== "completed" ? [] : db.prepare(`SELECT a.id FROM artifacts a
      WHERE a.run_id = ? AND a.project_id = ? AND a.kind = 'result'
        AND a.storage_state = 'ready' AND a.deleted_at IS NULL
        AND (EXISTS (SELECT 1 FROM stages s WHERE s.id = a.stage_id AND s.run_id = a.run_id AND s.status = 'completed')
          OR (a.stage_id IS NULL AND EXISTS (SELECT 1 FROM process_join_arrivals j WHERE j.instance_id = ?)
            AND NOT EXISTS (SELECT 1 FROM stages s WHERE s.run_id = a.run_id AND s.status = 'completed')))
      ORDER BY a.id LIMIT 8`)
      .all(runId, project, instanceId).map(row => row.id).filter(deliveryId);
    const notification = { type: status, runId, instanceId, stageId: null, artifactIds } as const;
    return { instanceId, next: { cursor: null, notification } };
  }
  // Never announce a final result while compensation or another branch can
  // still change it. A resolved approval is no longer a request for action.
  if (!activeStatuses.includes(String(status)) ||
      (instanceId && !activeStatuses.includes(String(run.process_status)))) {
    return { instanceId, next: null };
  }
  const stamp = new Date(now).toISOString();
  const action = db.prepare(`SELECT e.id, e.type, e.stage_id,
      CASE WHEN e.type = 'mcp.approval.requested' THEN ${callReference("e")} END AS call_id
    FROM events e
    JOIN stages s ON s.id = e.stage_id AND s.run_id = e.run_id
    WHERE e.run_id = ? AND e.project_id = ? AND e.id > ? AND e.type IN ${runActionTypes}
      AND ((? = 1 AND e.level = 'warn' AND (
          (e.type = 'approval.requested' AND s.status = 'waiting_approval')
          OR (e.type = 'mcp.approval.requested' AND s.status = 'running' AND e.node_id = s.node_id
            AND s.lease_expires_at > ? AND strftime('%Y-%m-%dT%H:%M:%fZ', s.lease_expires_at) = s.lease_expires_at
            AND EXISTS (SELECT 1 FROM mcp_tool_calls c
              WHERE c.id = ${callReference("e")} AND c.project_id = e.project_id AND c.run_id = e.run_id
                AND c.stage_id = s.id AND c.node_id = s.node_id AND c.lease_id = s.lease_id
                AND c.status = 'waiting_approval' AND c.expires_at > ?
                AND strftime('%Y-%m-%dT%H:%M:%fZ', c.expires_at) = c.expires_at
                AND NOT EXISTS (SELECT 1 FROM mcp_tool_call_approvals v WHERE v.call_id = c.id AND v.actor_subject = ?)))))
        OR (e.type = 'process.signal.waiting' AND e.level = 'info' AND s.status = 'waiting_external' AND EXISTS
          (SELECT 1 FROM process_signal_waits w WHERE w.instance_id = ? AND w.project_id = e.project_id
            AND w.stage_id = s.id AND w.status = 'waiting'
            AND (w.expires_at IS NULL OR (w.expires_at > ? AND
              strftime('%Y-%m-%dT%H:%M:%fZ', w.expires_at) = w.expires_at)))))
      AND NOT EXISTS (SELECT 1 FROM events later WHERE later.run_id = e.run_id AND later.project_id = e.project_id
        AND later.stage_id = e.stage_id AND later.type = e.type AND later.type IN ${runActionTypes} AND later.id > e.id
        AND (e.type <> 'mcp.approval.requested' OR (later.node_id = e.node_id AND later.level = 'warn'
          AND ${callReference("later")} = ${callReference("e")})))
    ORDER BY e.id LIMIT 1`).get(runId, project, after, canApprove ? 1 : 0, stamp, stamp, subject.slice(0, 300), instanceId, stamp);
  if (!action) {
    // The current snapshot contains no deliverable action. Never backfill an
    // approval skipped for lack of permission after a later change of role.
    const last = db.prepare(`SELECT id FROM events WHERE run_id = ? AND project_id = ?
      AND id > ? AND type IN ${runActionTypes} ORDER BY id DESC LIMIT 1`).get(runId, project, after);
    if (!last) return { instanceId, next: null };
    const skippedThrough = Number(last.id);
    if (!Number.isSafeInteger(skippedThrough) || skippedThrough <= after) return;
    return { instanceId, next: null, skippedThrough };
  }
  const cursor = Number(action.id);
  if (!Number.isSafeInteger(cursor) || cursor <= after || !deliveryId(action.stage_id)) return;
  if (action.type === "mcp.approval.requested" && !deliveryId(action.call_id)) return;
  return { instanceId, next: { cursor, ...(deliveryId(action.call_id) && { callId: action.call_id }), notification: {
    type: action.type === "mcp.approval.requested" ? "mcp-approval-requested"
      : action.type === "approval.requested" ? "approval-requested" : "signal-waiting",
    runId, instanceId, stageId: action.stage_id, artifactIds: [],
  } } };
}
