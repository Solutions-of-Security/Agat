import type { SyncDatabase } from "./sync-database.js";

// Keep fresh and rebuilt tables identical, including defaults for old rows.
export const projectTableColumns = {
  processes: `
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    is_template INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    draft_graph_json TEXT NOT NULL,
    published_version INTEGER NOT NULL DEFAULT 0,
    has_unpublished_changes INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    published_at TEXT,
    project_id TEXT NOT NULL DEFAULT 'default'
  `,
  credentials: `
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE,
    type TEXT NOT NULL,
    secret_blob TEXT NOT NULL,
    fields_json TEXT NOT NULL DEFAULT '[]',
    scope_json TEXT NOT NULL DEFAULT '{"kind":"project","serverNamespaces":[],"toolPatterns":[],"risks":["read","write","destructive","unknown"],"allowCatalog":true,"expiresAt":null}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT 'default'
  `,
} as const;

const tables = ["processes", "credentials"] as const;
type ProjectTable = typeof tables[number];

function sqliteHasGlobalName(db: SyncDatabase, table: ProjectTable): boolean {
  // A column UNIQUE constraint owns an autoindex. The project index is explicit.
  return db.prepare("SELECT name FROM pragma_index_list(?) WHERE origin = 'u'").all(table).some(index => {
    const columns = db.prepare("SELECT name FROM pragma_index_info(?)").all(String(index.name));
    return columns.length === 1 && columns[0]?.name === "name";
  });
}

export function needsProjectNameMigration(db: SyncDatabase): boolean {
  return tables.some(table => sqliteHasGlobalName(db, table));
}

function checkLegacySchema(db: SyncDatabase, table: ProjectTable): void {
  // The replacement DDL describes the shipped schema. Never discard site-specific
  // constraints or leave a second global index silently blocking other projects.
  const definition = String(db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table)?.sql);
  const incompatible = () => new Error(`Дополнительные ограничения SQLite в ${table}. Перенос остановлен`);
  if (/\b(CHECK|REFERENCES|GENERATED|STRICT|CONFLICT|WITHOUT)\b/i.test(definition)) throw incompatible();
  const scopedIndex = `idx_${table}_project_name_ci`;
  for (const index of db.prepare("SELECT * FROM pragma_index_list(?)").all(table)) {
    if (index.origin === "pk") continue;
    const name = String(index.name);
    if (name !== scopedIndex && index.unique) {
      const columns = db.prepare("SELECT name FROM pragma_index_info(?)").all(name);
      const globalName = columns.length === 1 && columns[0]?.name === "name";
      if (index.origin === "u" && !globalName) throw incompatible();
      if (index.origin === "c" && (globalName || columns.some(row => row.name === null))) throw incompatible();
    }
  }
}

export function migrateProjectNames(db: SyncDatabase): void {
  if (db.dialect === "postgresql") {
    // PostgreSQL assigned these names to the original inline UNIQUE constraints.
    db.exec(`
      ALTER TABLE processes DROP CONSTRAINT IF EXISTS processes_name_key;
      ALTER TABLE credentials DROP CONSTRAINT IF EXISTS credentials_name_key;
    `);
    return;
  }

  for (const table of tables) {
    if (!sqliteHasGlobalName(db, table)) continue;
    if (Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys) !== 0) {
      throw new Error("Нельзя заменить таблицу с активными каскадными действиями SQLite");
    }
    checkLegacySchema(db, table);
    // Dropping the original table removes its explicit indexes and triggers.
    const objects = db.prepare(`
      SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL
      ORDER BY rowid
    `).all(table);
    const replacement = `agat_v41_${table}`;
    db.exec(`CREATE TABLE ${replacement} (${projectTableColumns[table]})`);
    // Old installations acquired columns with ALTER TABLE in different orders.
    const names = (name: string) => db.prepare("SELECT name FROM pragma_table_xinfo(?) ORDER BY name").all(name).map(row => String(row.name));
    const fields = names(replacement);
    if (JSON.stringify(fields) !== JSON.stringify(names(table))) {
      throw new Error(`Неизвестные колонки SQLite в ${table}. Перенос остановлен`);
    }
    const projection = ["rowid", ...fields].join(", ");
    db.exec(`
      INSERT INTO ${replacement} (${projection}) SELECT ${projection} FROM ${table};
      DROP TABLE ${table};
      ALTER TABLE ${replacement} RENAME TO ${table};
    `);
    for (const object of objects) db.prepare(String(object.sql)).run();
  }
}

// IF NOT EXISTS also succeeds when an unrelated table owns the expected name.
export function verifySqliteProjectIndexes(db: SyncDatabase): void {
  for (const table of tables) {
    const index = db.prepare(`
      SELECT i."unique" AS is_unique, i.partial, s.sql FROM pragma_index_list(?) i
      JOIN sqlite_schema s ON s.type = 'index' AND s.name = i.name AND s.tbl_name = ?
      WHERE i.name = ?
    `).get(table, table, `idx_${table}_project_name_ci`);
    if (!index?.is_unique || index.partial || !/\(project_id,lower\(name\)\)$/i.test(String(index.sql).replace(/\s/g, ""))) {
      throw new Error(`Нарушены ограничения SQLite для имён в ${table}. Проверьте проектный индекс`);
    }
  }
}
