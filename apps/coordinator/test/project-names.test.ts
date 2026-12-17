import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgatStore, POSTGRES_SCHEMA_VERSION } from "../src/database.js";
import { approvalGraph } from "./helpers/programmatic-access.js";

const options = { seedDemo: false, credentialsKey: "project-name-tests-only" };
const processInput = { name: "Review", graph: approvalGraph };
const credentialInput = { name: "Reports", type: "api_key" as const, data: { apiKey: "synthetic-only" } };

function fixture(path: string, seedDemo = false) {
  const store = new AgatStore(path, { ...options, seedDemo });
  try {
    for (const project of ["alpha", "beta"]) store.createProject({ id: project, name: project });
    const id = String(store.createProcess(processInput, "alpha").id);
    const published = store.publishProcess(id, "alpha")!;
    const instance = store.startProcess(id, { input: "Review this" }, "alpha")!;
    const key = String(store.createCredential(credentialInput, "alpha").id);
    const server = store.createMcpServer({ name: "Example", namespace: "example", endpoint: "https://example.invalid/mcp",
      enabled: true, defaultPolicy: "auto", trustAnnotations: true, credentialId: key }, "alpha");
    const encrypted = store.db.prepare("SELECT secret_blob FROM credentials WHERE id = ?").get(key)!.secret_blob;
    assert.equal(instance.status, "waiting_approval");
    return { id, key, encrypted, server: String(server.id), instance: String(instance.id), revision: published.draftRevision };
  } finally { store.close(); }
}

// Put the original v40 constraints back on populated parent tables, keeping all real child rows.
function legacy(path: string, extra = "", seedDemo = false) {
  const result = fixture(path, seedDemo);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      PRAGMA legacy_alter_table = ON;
      BEGIN IMMEDIATE;
      CREATE TABLE old_processes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft',
        draft_graph_json TEXT NOT NULL, published_version INTEGER NOT NULL DEFAULT 0,
        has_unpublished_changes INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        published_at TEXT, project_id TEXT NOT NULL DEFAULT 'default', is_template INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO old_processes SELECT id,name,description,status,draft_graph_json,published_version,
        has_unpublished_changes,created_at,updated_at,published_at,project_id,is_template FROM processes;
      DROP TABLE processes;
      ALTER TABLE old_processes RENAME TO processes;
      CREATE TABLE old_credentials (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, type TEXT NOT NULL,
        secret_blob TEXT NOT NULL, fields_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT 'default', scope_json TEXT NOT NULL${extra}
      );
      INSERT INTO old_credentials SELECT id,name,type,secret_blob,fields_json,created_at,updated_at,project_id,scope_json FROM credentials;
      DROP TABLE credentials;
      ALTER TABLE old_credentials RENAME TO credentials;
      CREATE UNIQUE INDEX idx_credentials_project_name_ci ON credentials(project_id, LOWER(name));
      CREATE UNIQUE INDEX idx_processes_project_name_ci ON processes(project_id, LOWER(name));
      CREATE INDEX extra_update_time ON processes(updated_at);
      CREATE VIEW project_names AS SELECT name FROM processes;
      CREATE TRIGGER test_protect_name BEFORE UPDATE OF name ON credentials
        WHEN NEW.name = 'blocked' BEGIN SELECT RAISE(ABORT, 'name is blocked'); END;
      PRAGMA user_version = 40;
      COMMIT;
    `);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
  return result;
}

for (const upgrade of [false, true]) {
  test(`SQLite ${upgrade ? "v40 upgrade" : "fresh database"} scopes names without breaking references`, t => {
    const dir = mkdtempSync(join(tmpdir(), "agat-project-names-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "data.sqlite");
    const before = (upgrade ? legacy : fixture)(path);
    for (const first of [true, false]) {
      const store = new AgatStore(path, options);
      try {
        const { db } = store;
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, POSTGRES_SCHEMA_VERSION);
        assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
        assert.equal(db.prepare("PRAGMA legacy_alter_table").get()?.legacy_alter_table, 0);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal(store.getProcess(before.id, "alpha")?.draftRevision, before.revision);
        assert.equal(store.getProcessVersion(before.id, 1, "alpha")?.version, 1);
        assert.equal(store.getProcessInstance(before.instance, "alpha")?.status, "waiting_approval");
        assert.equal(db.prepare("SELECT secret_blob FROM credentials WHERE id=?").get(before.key)?.secret_blob, before.encrypted);
        assert.equal(db.prepare("SELECT credential_id FROM mcp_servers WHERE id=?").get(before.server)?.credential_id, before.key);
        assert.equal(store.getProcess(before.id, "beta"), null);
        assert.equal(store.updateCredential(before.key, credentialInput, "beta"), null);
        if (upgrade) {
          assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='extra_update_time'").get());
          assert.ok(db.prepare("SELECT name FROM project_names WHERE name='Review'").get());
          assert.throws(() => db.prepare("UPDATE credentials SET name='blocked' WHERE id=?").run(before.key), /name is blocked/);
        }
        if (first) {
          const copy = store.createProcess(processInput, "beta");
          assert.notEqual(copy.id, before.id);
          const other = store.createCredential(credentialInput, "beta");
          assert.notEqual(other.id, before.key);
          const draft = store.createProcess({ ...processInput, name: "Second" }, "beta");
          const key = store.createCredential({ ...credentialInput, name: "Another key" }, "beta");
          assert.throws(() => store.updateProcess(String(draft.id), processInput, "beta"), /названием/);
          assert.throws(() => store.updateCredential(String(key.id), credentialInput, "beta"), /названием/);
          assert.equal(store.getProcess(String(draft.id), "beta")?.draftRevision, draft.draftRevision);
        }
        for (const project of ["alpha", "beta"]) {
          assert.throws(() => store.createProcess({ ...processInput, name: "REVIEW" }, project), /названием/);
          assert.throws(() => store.createCredential({ ...credentialInput, name: "REPORTS" }, project), /названием/);
        }
      } finally { store.close(); }
    }
  });
}

test("SQLite rolls back both parent tables on a failure after the first rebuild", t => {
  const dir = mkdtempSync(join(tmpdir(), "agat-project-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "data.sqlite");
  const before = legacy(path);
  const changed = new DatabaseSync(path);
  try { changed.exec("ALTER TABLE credentials ADD COLUMN future_field TEXT DEFAULT 'retain'"); }
  finally { changed.close(); }
  assert.throws(() => new AgatStore(path, options), /Неизвестные колонки SQLite в credentials/);
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 40);
    assert.equal(db.prepare("SELECT future_field FROM credentials WHERE id=?").get(before.key)?.future_field, "retain");
    assert.equal(db.prepare("SELECT secret_blob FROM credentials WHERE id=?").get(before.key)?.secret_blob, before.encrypted);
    assert.equal(db.prepare("SELECT status FROM process_instances WHERE id=?").get(before.instance)?.status, "waiting_approval");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_index_list('processes') WHERE origin='u'").get()?.n, 1);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'agat_v41_%'").get(), undefined);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});

test("SQLite schema-only upgrades retain demo rows and do not register a coordinator", t => {
  const dir = mkdtempSync(join(tmpdir(), "agat-project-offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "data.sqlite");
  legacy(path, "", true);
  const before = new DatabaseSync(path);
  const snapshots = (db: DatabaseSync | AgatStore["db"]) =>
    ["nodes", "runs", "agents", "coordinator_replicas"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const original = snapshots(before);
  before.close();
  assert.ok(original[0]!.some(row => row.id === "demo-studio"));
  assert.ok(original[1]!.some(row => row.name === "Проверка релиза"));
  const offline = new AgatStore(path, { ...options, schemaOnly: true });
  try {
    assert.equal(offline.db.prepare("PRAGMA user_version").get()?.user_version, POSTGRES_SCHEMA_VERSION);
    assert.deepEqual(snapshots(offline.db), original);
  } finally { offline.close(); }
});

for (const [label, constraint, change] of [
  ["additional CHECK", ", CHECK(type='api_key')", ""],
  ["additional UNIQUE", ", UNIQUE(project_id, type)", ""],
  ["global unique index", "", "CREATE UNIQUE INDEX global_name ON credentials(name)"],
  ["nonunique project index", "", "DROP INDEX idx_credentials_project_name_ci; CREATE INDEX idx_credentials_project_name_ci ON credentials(name)"],
  ["index on another table", "", "DROP INDEX idx_credentials_project_name_ci; CREATE UNIQUE INDEX idx_credentials_project_name_ci ON processes(id)"],
  ["broken foreign key", "", "PRAGMA foreign_keys=OFF; UPDATE mcp_servers SET credential_id='missing'"],
  ["future database", "", "PRAGMA user_version = 99"],
] as const) {
  test("SQLite stops without changing the source with " + label, t => {
    const dir = mkdtempSync(join(tmpdir(), "agat-project-stop-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "data.sqlite");
    legacy(path, constraint);
    const before = new DatabaseSync(path);
    if (change) before.exec(change);
    const snapshot = (db: DatabaseSync) => [
      db.prepare("PRAGMA user_version").get(), db.prepare("SELECT * FROM sqlite_schema ORDER BY rowid").all(),
      db.prepare("SELECT * FROM credentials").all(), db.prepare("SELECT * FROM processes").all(),
    ];
    const expected = snapshot(before);
    before.close();
    assert.throws(() => new AgatStore(path, { ...options, schemaOnly: true }), /ограничения SQLite|внешние ключи SQLite|новее/);
    const after = new DatabaseSync(path);
    try { assert.deepEqual(snapshot(after), expected); } finally { after.close(); }
  });
}

test("SQLite verifies scoped indexes even when the schema is current", t => {
  const dir = mkdtempSync(join(tmpdir(), "agat-project-drift-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "data.sqlite");
  fixture(path);
  const db = new DatabaseSync(path);
  try {
    db.exec("DROP INDEX idx_processes_project_name_ci; CREATE UNIQUE INDEX idx_processes_project_name_ci ON processes(project_id, name)");
  } finally { db.close(); }
  assert.throws(() => new AgatStore(path, options), /проектный индекс/);
});
