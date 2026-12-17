import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {AgatStore} from "../src/database.js";
import {startupDiagnostic} from "./helpers/startup-diagnostic.js";

test("reopening repairs legacy built-ins without rewriting correctly scoped agents or project prompts", () => {
  const dir = mkdtempSync(join(tmpdir(), "agat-agent-reopen-"));
  const path = join(dir, "state.sqlite");
  const open = () => new AgatStore(path, {seedDemo: false, artifactsDir: dir});
  const first = open();
  try {
    const own = first.createAgent({name: "Custom", role: "Test", systemPrompt: "Keep my prompt", model: "local"});
    first.db.exec(`
      UPDATE agents SET project_id = 'default', is_builtin = 0 WHERE id = 'collector';
      -- This reserved ID is repaired by the seed step even if the legacy
      -- flag is absent. The general migration only handles flagged agents.
      UPDATE agents SET project_id = 'default', is_builtin = 0 WHERE id = '__agat_eval_judge__';
      CREATE TABLE seed_writes (id TEXT NOT NULL);
      CREATE TRIGGER record_agent_updates AFTER UPDATE ON agents
        BEGIN INSERT INTO seed_writes(id) VALUES (NEW.id); END;
    `);
    first.close();
    const repaired = open();
    try {
      const agents = repaired.db.prepare("SELECT id FROM agents WHERE project_id = '__system__' ORDER BY id").all();
      assert.equal(repaired.db.prepare("SELECT is_builtin FROM agents WHERE id = 'collector'").get()?.is_builtin, 1);
      assert.deepEqual(agents.map(row => String(row.id)), ["__agat_eval_judge__", "__agat_system__", "analyst", "collector", "editor"]);
      const custom = repaired.db.prepare("SELECT project_id, system_prompt FROM agents WHERE id = ?").get(String(own.id));
      assert.equal(custom?.project_id, "default");
      assert.equal(custom?.system_prompt, "Keep my prompt");
      assert.deepEqual(repaired.db.prepare("SELECT DISTINCT id FROM seed_writes ORDER BY id").all().map(row => row.id),
        ["__agat_eval_judge__", "collector"]);
      repaired.db.exec("DELETE FROM seed_writes");
    } finally { repaired.close(); }
    const again = open();
    try {
      assert.equal(again.db.prepare("SELECT COUNT(*) AS n FROM seed_writes").get()!.n, 0);
    } finally { again.close(); }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test("startup errors keep a bounded cause and phase without the connection string, SQL or paths", () => {
  const log = "error: canceling statement due to statement timeout\n"
    + "postgresql://example:synthetic@localhost/db SELECT private_field FROM table\n"
    + "x".repeat(1300) + "\nat AgatStore.seedAgents (file:///tmp/test/dist/database.js:3462:17)\n  code: '57014'";
  assert.equal(startupDiagnostic(log), "statement timeout / 57014 / seedAgents / database.js:3462:17");
  assert.equal(startupDiagnostic("Error: Query read timeout\ncode: undefined"), "client query timeout");
  assert.equal(startupDiagnostic("Unhandled detail from a model or SQL response"), "unclassified error");
});
