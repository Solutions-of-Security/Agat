// Never retain the old content or its digest here. This table is also the
// tombstone for commands addressed to an obsolete, immutable entry ID.
function revision(sqlite: boolean) {
  return `INTEGER NOT NULL DEFAULT 1 CHECK (
  id IS NOT NULL AND length(id) > 0
  ${sqlite ? "AND typeof(id) = 'text' AND (lineage_id IS NULL OR typeof(lineage_id) = 'text')" : ""}
  AND kind IN ('working', 'episodic')
  AND (kind <> 'working' OR expires_at IS NOT NULL)
  AND (expires_at IS NULL OR (${sqlite ? "typeof(expires_at) = 'text' AND " : ""}expires_at LIKE '____-__-__T__:__:__.___Z'))
  AND entry_version BETWEEN 1 AND 2147483647 AND entry_version = CAST(entry_version AS INTEGER)
  AND ((entry_version = 1 AND lineage_id IS NULL)
    OR (entry_version > 1 AND lineage_id IS NOT NULL AND length(lineage_id) > 0 AND lineage_id <> id
        AND id NOT LIKE 'rf-%' AND lineage_id NOT LIKE 'rf-%'))
)`;
}

export function memoryColumns(sqlite: boolean) {
  return {
    lineage_id: "TEXT",
    entry_version: revision(sqlite),
    writer_ref: "TEXT NOT NULL DEFAULT 'legacy'",
  };
}

export function memoryHistorySchema(sqlite: boolean) {
  return `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_current_lineage
    ON memory_entries(project_id, COALESCE(lineage_id, id));
  CREATE TABLE IF NOT EXISTS memory_entry_history (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    lineage_id TEXT,
    entry_version ${revision(sqlite)},
    kind TEXT NOT NULL,
    agent_id TEXT,
    writer_ref TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('expired','deleted','revoked','superseded')),
    closed_at TEXT NOT NULL,
    closed_by TEXT,
    successor_id TEXT,
    PRIMARY KEY (project_id, id),
    UNIQUE (project_id, successor_id),
    CHECK ((status = 'superseded' AND successor_id IS NOT NULL AND length(successor_id) > 0
      AND successor_id <> id AND id NOT LIKE 'rf-%' AND successor_id NOT LIKE 'rf-%')
      OR (status <> 'superseded' AND successor_id IS NULL)),
    CHECK ((status = 'expired' AND expires_at IS NOT NULL AND closed_by IS NULL)
      OR (status <> 'expired' AND closed_by IS NOT NULL))
  )${sqlite ? ' STRICT' : ''};
  CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_history_lineage
    ON memory_entry_history(project_id, COALESCE(lineage_id, id), entry_version);
`;
}
