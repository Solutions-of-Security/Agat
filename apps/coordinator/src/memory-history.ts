import { MemoryConflict } from "./memory-lifecycle.js";
import type { SyncDatabase } from "./sync-database.js";

export function historyCursor(params: URLSearchParams) {
  const values = params.getAll("before");
  if (params.size === 0) return undefined;
  const raw = values[0];
  if (params.size !== 1 || !raw || !/^[1-9][0-9]{0,9}$/.test(raw) || Number(raw) > 2_147_483_647) {
    throw new Error("Для продолжения истории укажите один номер версии before");
  }
  return Number(raw);
}

// Read under one snapshot. The addressed immutable id can have moved to
// history since the client displayed it. Never select content or its digest.
export function readMemoryHistory(db: SyncDatabase, project: string, id: string, before?: number) {
  const anchors = db.prepare(`
    SELECT COALESCE(lineage_id,id) AS lineage FROM memory_entries WHERE project_id=? AND id=?
    UNION
    SELECT COALESCE(lineage_id,id) FROM memory_entry_history WHERE project_id=? AND id=?
  `).all(project, id, project, id);
  if (!anchors.length) return null;
  if (anchors.length !== 1 || typeof anchors[0]?.lineage !== "string") throw new MemoryConflict();
  const lineageId = anchors[0].lineage;
  const rows = db.prepare(`SELECT id,entry_version,kind,agent_id,writer_ref,created_at,expires_at,
      status,closed_at,closed_by,successor_id
    FROM memory_entry_history
    WHERE project_id=? AND COALESCE(lineage_id,id)=? AND entry_version<=?
    ORDER BY entry_version DESC LIMIT 51`).all(project, lineageId, before === undefined ? 2_147_483_647 : before - 1);
  const history = rows.slice(0, 50).map(row => ({
    id: row.id, version: Number(row.entry_version), kind: row.kind, agentId: row.agent_id, writer: row.writer_ref,
    createdAt: row.created_at, expiresAt: row.expires_at, status: row.status, closedAt: row.closed_at,
    closedBy: row.closed_by, successorId: row.successor_id,
  }));
  return {lineageId, history, nextBefore: rows.length > 50 ? history[49]!.version : null};
}
