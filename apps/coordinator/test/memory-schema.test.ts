import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {AgatStore, POSTGRES_SCHEMA_VERSION} from "../src/database.js";

test("SQLite 44 preserves the original scope, writer uncertainty, TTL and cold copy when adding memory history", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-memory-schema-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, "memory.sqlite");
  const open = () => new AgatStore(file, {seedDemo: false, artifactsDir: dir});
  let store = open();
  const working = store.saveMemory({kind: "working", content: "Temporary", ttlSeconds: 3600, agentId: "collector"});
  const note = store.saveMemory({kind: "episodic", content: "General"});
  store.db.exec(`
    DROP INDEX idx_memory_current_lineage;
    DROP TABLE memory_entry_history;
    ALTER TABLE memory_entries DROP COLUMN entry_version;
    ALTER TABLE memory_entries DROP COLUMN lineage_id;
    ALTER TABLE memory_entries DROP COLUMN writer_ref;
    PRAGMA user_version = 44;
  `);
  store.close();
  const copy = path.join(dir, "before.sqlite");
  fs.copyFileSync(file, copy);
  const backup = new DatabaseSync(copy, {readOnly: true});
  try {
    const old = backup.prepare("SELECT * FROM memory_entries ORDER BY id").all().map(row => ({...row}));
    assert.equal(old.length, 2);
    assert.equal(old.find(row => row.id === working.id)?.expires_at, working.expiresAt);
    assert.equal(old.find(row => row.id === note.id)?.agent_id, null);
    for (let pass = 0; pass < 2; pass++) {
      store = open();
      try {
        assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, POSTGRES_SCHEMA_VERSION);
        assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal(store.db.prepare("SELECT 1 FROM memory_entry_history").get(), undefined);
        assert.deepEqual(store.db.prepare("SELECT * FROM memory_entries ORDER BY id").all().map(row => ({...row})),
          old.map(row => ({...row, lineage_id: null, entry_version: 1, writer_ref: "legacy"})));
      } finally { store.close(); }
    }
    assert.equal(backup.prepare("PRAGMA user_version").get()?.user_version, 44);
    assert.equal(backup.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_entry_history'").get(), undefined);
    assert.deepEqual(backup.prepare("SELECT * FROM memory_entries ORDER BY id").all().map(row => ({...row})), old);
  } finally { backup.close(); }
});

test("memory history has no content columns and rejects impossible chains or concurrent heads", () => {
  const store = new AgatStore(":memory:", {seedDemo: false});
  try {
    const db = store.db;
    assert.deepEqual(db.prepare("PRAGMA table_info(memory_entry_history)").all().map(row => row.name), [
      "project_id", "id", "lineage_id", "entry_version", "kind", "agent_id", "writer_ref", "created_at", "expires_at",
      "status", "closed_at", "closed_by", "successor_id",
    ]);
    const saved = store.saveMemory({kind: "working", content: "private fixture"});
    const id = String(saved.id);
    const active = db.prepare(`INSERT INTO memory_entries(id, project_id, kind, content, content_sha256, created_at, updated_at,
      lineage_id, entry_version) VALUES (?,'default','episodic','new','fixture','now','now',?,?)`);
    assert.throws(() => active.run("second", id, 2), /UNIQUE/);
    for (const invalid of [null, "", Buffer.from(id)]) assert.throws(() => active.run(invalid, null, 1), /CHECK|NOT NULL/);
    for (const invalid of [Buffer.from(id), "rf-source"]) assert.throws(() => active.run("second", invalid, 2), /CHECK/);
    assert.throws(() => active.run("rf-manual", "other", 2), /CHECK/);
    const changeDeadline = db.prepare("UPDATE memory_entries SET expires_at = ? WHERE id = ?");
    for (const invalid of [null, "", "forever", Buffer.from("2020-10-01T00:00:00.000Z")]) {
      assert.throws(() => changeDeadline.run(invalid, id), /CHECK/);
    }
    for (const version of [0, 1, 2.5, 2147483648]) assert.throws(() => active.run("second", "other", version), /CHECK/);
    assert.throws(() => active.run("second", null, 2), /CHECK/);
    const close = db.prepare(`INSERT INTO memory_entry_history(project_id,id,lineage_id,entry_version,kind,writer_ref,
      created_at,status,closed_at,closed_by,successor_id) VALUES ('default',?,?,?,'episodic','legacy','now',?,'now','internal',?)`);
    assert.throws(() => close.run("one", null, 1, "superseded", null), /CHECK/);
    assert.throws(() => close.run("one", null, 1, "superseded", "one"), /CHECK/);
    assert.throws(() => close.run("rf-proof", null, 1, "superseded", "two"), /CHECK/);
    assert.throws(() => close.run("one", null, 1, "superseded", "rf-fake"), /CHECK/);
    assert.throws(() => close.run("one", "rf-proof", 2, "revoked", null), /CHECK/);
    assert.throws(() => close.run("one", Buffer.from(id), 2, "revoked", null), /BLOB/);
    for (const status of ["expired", "active", "revoked", "deleted"]) {
      assert.throws(() => close.run("one", null, 1, status, "two"), /CHECK/);
    }
    close.run("one", null, 1, "superseded", "two");
    close.run("two", "one", 2, "revoked", null);
    assert.throws(() => close.run("sibling", "one", 2, "deleted", null), /UNIQUE/);
    assert.throws(() => close.run("other", null, 1, "superseded", "two"), /UNIQUE/);
    assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM memory_entry_history").all()), /private fixture/);
  } finally { store.close(); }
});
