import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AgatStore, POSTGRES_SCHEMA_VERSION } from "../src/database.js";

test("SQLite 42 upgrades without synthesizing checkpoints, retains the queued stage and restores a cold copy", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-checkpoint-schema-"));
  t.after(() => fs.rmSync(dir, {force: true, recursive: true}));
  const file = path.join(dir, "state.sqlite");
  const backup = path.join(dir, "before.sqlite");
  const open = () => new AgatStore(file, {seedDemo: false, artifactsDir: dir});
  const initial = open();
  let id: string;
  try {
    id = String(initial.createRun({name: "Previous", input: "test", agentIds: ["collector"], approvalRequired: false}).id);
    initial.db.exec("DROP TABLE stage_checkpoints; PRAGMA user_version = 42;");
  } finally { initial.close(); }
  fs.copyFileSync(file, backup);
  const db = open();
  const state = JSON.stringify({output: "private-checkpoint-value"});
  try {
    assert.equal(Number(db.db.prepare("PRAGMA user_version").get()!.user_version), POSTGRES_SCHEMA_VERSION);
    assert.equal(db.getRun(id)!.status, "queued");
    const stage = String(db.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(id)!.id);
    assert.equal(db.db.prepare("SELECT 1 FROM stage_checkpoints").get(), undefined);
    const insert = db.db.prepare(`INSERT INTO stage_checkpoints(stage_id, format_version, binding_sha256, revision,
      source_attempt, source_lease_id, state_json, state_sha256, updated_at) VALUES (?, 1, ?, ?, 1, ?, ?, ?, ?)`);
    const save = (key: string, rev: number, value: string | null) =>
      insert.run(key, "a".repeat(64), rev, "lease", value, value && createHash("sha256").update(value).digest("hex"), new Date().toISOString());
    assert.throws(() => save("missing", 1, state), /FOREIGN KEY/);
    assert.throws(() => save(stage, 1, null), /CHECK/);
    assert.throws(() => save(stage, 0, state), /CHECK/);
    assert.throws(() => save(stage, 1.25, state), /INTEGER/);
    assert.throws(() => save(stage, 2 ** 31, state), /CHECK/);
    save(stage, 1, state);
    for (const column of ["format_version", "revision", "source_attempt"]) {
      assert.throws(() => db.db.exec(`UPDATE stage_checkpoints SET ${column} = 'invalid'`), /INTEGER/);
      assert.throws(() => db.db.exec(`UPDATE stage_checkpoints SET ${column} = 2147483648`), /CHECK/);
    }
    assert.throws(() => save(stage, 1, state), /UNIQUE/);
    for (const response of [db.getRun(id), db.getRunTrace(id), db.getOverview()]) {
      assert.equal(JSON.stringify(response).includes("private-checkpoint-value"), false);
    }
  } finally { db.close(); }
  const reopened = open();
  try {
    assert.equal(reopened.db.prepare("SELECT state_json FROM stage_checkpoints").get()!.state_json, state);
    reopened.db.prepare("DELETE FROM runs WHERE id = ?").run(id);
    assert.equal(reopened.db.prepare("SELECT 1 FROM stage_checkpoints").get(), undefined);
  } finally { reopened.close(); }
  const old = new DatabaseSync(backup, {readOnly: true});
  try {
    assert.equal(old.prepare("PRAGMA user_version").get()!.user_version, 42);
    assert.equal(old.prepare("SELECT status FROM runs WHERE id = ?").get(id)!.status, "queued");
    assert.equal(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'stage_checkpoints'").get(), undefined);
  } finally { old.close(); }
});
