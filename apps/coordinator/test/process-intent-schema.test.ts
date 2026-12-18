import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {AgatStore, POSTGRES_SCHEMA_VERSION} from "../src/database.js";
import {encryptCredential} from "../src/credentials.js";
import {approvalGraph} from "./helpers/programmatic-access.js";

test("SQLite 43 gains an empty journal, enforces one head and preserves the previous cold copy", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-intent-test-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, "state.sqlite"), backup = path.join(dir, "previous.sqlite");
  const open = () => new AgatStore(file, {artifactsDir: dir, seedDemo: false});
  let store = open();
  const processId = String(store.createProcess({name: "Approval", graph: approvalGraph}).id);
  store.publishProcess(processId);
  const instance = store.startProcess(processId, {input: "fixture"})!;
  const stage = String(store.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(String(instance.runId))!.id);
  store.db.exec("DROP TABLE process_intent_commands; DROP INDEX idx_stage_run_key; DROP INDEX idx_instance_run_key; PRAGMA user_version = 43;");
  store.close();
  fs.copyFileSync(file, backup);

  const state = encryptCredential({text: "Fixture response"}, randomUUID());
  const now = new Date().toISOString();
  store = open();
  try {
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, POSTGRES_SCHEMA_VERSION);
    assert.equal(store.db.prepare("SELECT 1 FROM process_intent_commands").get(), undefined);
    const insert = (id: string, revision: number, head: number | null, mode = "paused") => store.db.prepare(`
      INSERT INTO process_intent_commands(instance_id, command_id, stage_id, run_id, actor_subject, request_sha256,
        kind, expected_revision, revision, head, status, mode, state_json, created_at, decided_at)
      VALUES (?, ?, ?, ?, 'owner', ?, 'pause', ?, ?, ?, 'applied', ?, ?, ?, ?)`)
      .run(String(instance.id), id, stage, String(instance.runId), "a".repeat(64), revision - 1, revision, head, mode, state, now, now);
    insert("first", 1, 1);
    const sibling = store.startProcess(processId, {input: "other"})!;
    const other = store.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(String(sibling.runId))!;
    for (const run of [instance.runId, sibling.runId]) {
      assert.throws(() => store.db.prepare("UPDATE process_intent_commands SET stage_id = ?, run_id = ?")
        .run(String(other.id), String(run)), /FOREIGN KEY/);
    }
    assert.throws(() => store.db.exec("UPDATE process_intent_commands SET checkpoint_revision = 'abc'"), /INTEGER/);
    assert.throws(() => store.db.exec("UPDATE process_intent_commands SET checkpoint_revision = 2147483648"), /CHECK/);
    assert.throws(() => insert("overflow", 2147483648, null), /CHECK/);
    assert.throws(() => insert("float", 4.5, null), /INTEGER/);
    assert.throws(() => store.db.exec(`UPDATE process_intent_commands SET status = 'accepted', kind = 'resume',
      mode = 'active', decided_at = NULL, head = NULL`), /CHECK/);
    assert.throws(() => store.db.exec(`UPDATE process_intent_commands SET status = 'rejected',
      reason = 'superseded'`), /CHECK/);
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.throws(() => insert("second", 2, 1), /UNIQUE/);
    assert.throws(() => insert("first", 2, null), /UNIQUE/);
    assert.throws(() => insert("duplicate", 1, null), /UNIQUE/);
    assert.throws(() => insert("invalid", 2, null, "unknown"), /CHECK/);
    assert.throws(() => insert("zero", 0, null), /CHECK/);
    store.db.prepare("UPDATE process_intent_commands SET head = NULL WHERE instance_id = ?").run(String(instance.id));
    insert("second", 2, 1);
  } finally { store.close(); }

  store = open();
  try {
    const entries = store.db.prepare("SELECT * FROM process_intent_commands ORDER BY revision").all();
    assert.deepEqual(entries.map(r => [r.command_id, r.head, r.state_json]), [["first", null, state], ["second", 1, state]]);
    store.db.prepare("DELETE FROM runs WHERE id = ?").run(String(instance.runId));
    assert.equal(store.db.prepare("SELECT 1 FROM process_intent_commands").get(), undefined);
  } finally { store.close(); }

  const old = new DatabaseSync(backup, {readOnly: true});
  try {
    assert.equal(old.prepare("PRAGMA user_version").get()?.user_version, 43);
    assert.equal(old.prepare("SELECT id FROM stages WHERE id = ?").get(stage)?.id, stage);
    assert.equal(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'process_intent_commands'").get(), undefined);
  } finally { old.close(); }
});
