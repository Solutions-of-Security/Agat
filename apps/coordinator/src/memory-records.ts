import { createHash, randomUUID } from "node:crypto";
import { MemoryConflict, memoryMetadata, type MemoryCloseReason, type MemoryHead, type MemoryWriter } from "./memory-lifecycle.js";
import type { SyncDatabase } from "./sync-database.js";

// Every reader, including workers, must see the same scope. The unique
// lineage/version index makes a complete set of N-1 edges necessary. A
// matching last hop alone cannot prove the original scope after a restore.
const CLOSED = `EXISTS (SELECT 1 FROM memory_entry_history t
  WHERE t.project_id=memory_entries.project_id AND t.id=memory_entries.id)`;

const MEMORY_CHAIN_VALID = `(
  NOT EXISTS (SELECT 1 FROM memory_entry_history t WHERE t.project_id=m.project_id AND t.id=m.id)
  AND NOT EXISTS (SELECT 1 FROM memory_entry_history t WHERE t.project_id=m.project_id
    AND t.successor_id=COALESCE(m.lineage_id,m.id))
  AND NOT EXISTS (
    SELECT 1 FROM memory_entry_history t
    WHERE t.project_id=m.project_id AND COALESCE(t.lineage_id,t.id)=COALESCE(m.lineage_id,m.id)
      AND t.entry_version>=m.entry_version
  )
  AND (m.entry_version=1 OR m.entry_version-1=(
    SELECT COUNT(*) FROM memory_entry_history p
    WHERE p.project_id=m.project_id AND COALESCE(p.lineage_id,p.id)=m.lineage_id
      AND p.entry_version<m.entry_version AND p.status='superseded'
      AND p.kind=m.kind AND p.agent_id IS NOT DISTINCT FROM m.agent_id
      AND p.expires_at IS NOT DISTINCT FROM m.expires_at
      AND ((p.entry_version=m.entry_version-1 AND p.successor_id=m.id) OR EXISTS (
        SELECT 1 FROM memory_entry_history n
        WHERE n.project_id=p.project_id AND n.id=p.successor_id AND n.lineage_id=m.lineage_id
          AND n.entry_version=p.entry_version+1
      ))
  ))
)`;

// Lexical ordering is meaningful only for canonical UTC timestamps.
export function validMemory(db: SyncDatabase) {
  const calendar = db.dialect === "postgresql"
    ? `m.expires_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
       AND pg_input_is_valid(m.expires_at,'timestamp with time zone')`
    : "strftime('%Y-%m-%dT%H:%M:%fZ',m.expires_at,'+0 seconds')=m.expires_at";
  return `${MEMORY_CHAIN_VALID} AND (m.expires_at IS NULL OR (${calendar}))`;
}

function memoryHead(row: Record<string, unknown>, removing = false): MemoryHead {
  const { id, project_id: projectId, agent_id: agentId, kind, expires_at: expiresAt,
    writer_ref: writer, entry_version: version, lineage_id: lineage } = row;
  if (typeof id !== "string" || !id || typeof projectId !== "string" || !projectId
    || !(agentId === null || (typeof agentId === "string" && agentId))
    || !(kind === "working" || kind === "episodic")
    || (kind === "working" && expiresAt === null)
    || !(expiresAt === null || (typeof expiresAt === "string" && (removing ||
      (Number.isFinite(Date.parse(expiresAt)) && new Date(expiresAt).toISOString() === expiresAt))))
    || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1
    || !(version === 1 ? lineage === null : typeof lineage === "string" && lineage && lineage !== id)
    || typeof writer !== "string" || !/^(?:internal|legacy|(?:local-admin|oidc|user|service):[a-f0-9]{64})$/.test(writer)) {
    throw new MemoryConflict();
  }
  return {id, projectId, agentId, kind, expiresAt, writer: writer as MemoryWriter, version, lineageId: String(lineage ?? id)};
}

export function activeMemoryMetadata(row: Record<string, unknown>) {
  const head = memoryHead(row);
  const processId = row.report_process_id;
  return memoryMetadata(head, typeof processId === "string"
    ? {processId, processVersion: Number(row.report_process_version)} : undefined);
}

export function addManualEntry(db: SyncDatabase, head: Omit<MemoryHead, "lineageId"> & {lineageId: string | null},
  content: string, timestamp: string) {
  db.prepare(`INSERT INTO memory_entries(id,project_id,agent_id,kind,content,content_sha256,
      expires_at,explicitly_saved,created_at,updated_at,lineage_id,entry_version,writer_ref)
    VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?)`).run(
    head.id, head.projectId, head.agentId, head.kind, content, createHash("sha256").update(content).digest("hex"),
    head.expiresAt, timestamp, timestamp, head.lineageId, head.version, head.writer);
  const row = db.prepare(`SELECT m.*, a.name AS agent_name FROM memory_entries m
    LEFT JOIN agents a ON a.id=m.agent_id
    WHERE m.project_id=? AND m.id=? AND ${validMemory(db)}`).get(head.projectId, head.id);
  if (!row) throw new MemoryConflict();
  return row;
}

// Caller holds the transaction through archival, insertion and audit.
// Invalid or outdated facts can still be removed without returning their text.
export function lockMemory(db: SyncDatabase, project: string, id: string, action: "correct" | "revoke" | "delete") {
  const row = db.prepare(`SELECT m.id,m.project_id,m.agent_id,m.kind,m.expires_at,m.writer_ref,m.entry_version,m.lineage_id
    FROM memory_entries m WHERE m.project_id=? AND m.id=? ${action === "delete" ? "" : "AND " + validMemory(db)}
    ${db.dialect === "postgresql" ? "FOR UPDATE OF m" : ""}`).get(project, id);
  return row ? memoryHead(row, action === "delete") : undefined;
}

const ARCHIVE = `INSERT INTO memory_entry_history
  (project_id,id,lineage_id,entry_version,kind,agent_id,writer_ref,created_at,expires_at,status,closed_at,closed_by,successor_id)
  SELECT project_id,id,lineage_id,entry_version,kind,agent_id,writer_ref,created_at,expires_at,?,?,?,?
  FROM memory_entries`;

// A restored copy of a closed id must never replace its original audit.
export function discardClosedCopy(db: SyncDatabase, project: string, id: string) {
  return Number(db.prepare(`DELETE FROM memory_entries WHERE project_id=? AND id=? AND ${CLOSED}`)
    .run(project, id).changes) === 1;
}

export function closeMemory(db: SyncDatabase, head: MemoryHead, status: MemoryCloseReason,
  closedAt: string, actor: MemoryWriter) {
  const successor = status === "superseded" ? randomUUID() : null;
  const filter = " WHERE project_id=? AND id=? AND entry_version=?";
  const key = [head.projectId, head.id, head.version];
  if (Number(db.prepare(ARCHIVE + filter).run(status, closedAt, status === "expired" ? null : actor, successor, ...key).changes) !== 1
    || Number(db.prepare("DELETE FROM memory_entries" + filter).run(...key).changes) !== 1) throw new MemoryConflict();
  return successor;
}

// Bound the write lock on a read path. Every reader also applies its own
// deadline, even when another transaction owns the lock or more batches remain.
export function expireMemory(db: SyncDatabase, now: string, project?: string) {
  const pending = db.prepare(`SELECT id FROM memory_entries
    WHERE expires_at IS NOT NULL AND expires_at<=? ${project ? "AND project_id=?" : ""}
    ORDER BY expires_at,id LIMIT 256 ${db.dialect === "postgresql" ? "FOR UPDATE SKIP LOCKED" : ""}`)
    .all(now, ...(project ? [project] : [])).map(row => String(row.id));
  if (!pending.length) return;
  const filter = ` WHERE id IN (${pending.map(() => "?").join(",")}) AND expires_at<=?`;
  db.prepare(ARCHIVE + filter + " AND NOT " + CLOSED).run("expired", now, null, null, ...pending, now);
  if (Number(db.prepare("DELETE FROM memory_entries" + filter + " AND " + CLOSED).run(...pending, now).changes) !== pending.length) {
    throw new MemoryConflict();
  }
}
