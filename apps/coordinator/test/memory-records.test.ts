import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgatStore } from "../src/database.js";
import { MemoryConflict, memoryWriter } from "../src/memory-lifecycle.js";

const editor = memoryWriter({local: true, principalKind: "user", subject: "synthetic editor"}, "default");
const correct = (expectedVersion: number, content: string) => ({version: 1, action: "correct", expectedVersion, content});
const revoke = (expectedVersion: number) => ({version: 1, action: "revoke", expectedVersion});
const history = (s: AgatStore) => s.db.prepare("SELECT * FROM memory_entry_history ORDER BY entry_version").all();
const audit = (s: AgatStore) => s.db.prepare("SELECT type, data_json FROM events WHERE type LIKE 'memory.%' ORDER BY id").all();
const count = (s: AgatStore) => (s.knowledgeOverview().counts as {activeMemory: number}).activeMemory;

function lease(s: AgatStore) {
  const node = s.registerNode({enrollmentToken: "test", name: "Context fixture", platform: "test", models: ["test"]});
  const run = s.createRun({name: "Recall", input: "Repeated task", agentIds: ["collector"], approvalRequired: false});
  const lease = s.leaseNext(node.id)!;
  assert.equal(lease.run.id, run.id);
  return lease.knowledge.memory;
}

test("a correction is a new immutable version in the same project, agent and original time window", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    s.createProject({id: "other", name: "Other"});
    const saved = s.saveMemory({kind: "working", content: "OBSOLETE-ALPHA", agentId: "collector", ttlSeconds: 300});
    const id = String(saved.id);
    for (const [project, change] of [["other", correct(1, "foreign")], ["default", correct(2, "stale")],
      ["other", revoke(1)]] as const) {
      assert.throws(() => s.changeMemory(id, change, project, editor), MemoryConflict);
    }
    assert.throws(() => s.changeMemory(id, {...correct(1, "x"), agentId: null}, "default", editor));
    assert.deepEqual(history(s), []);
    const prior = s.knowledgeOverview().memoryRevision;
    const other = s.knowledgeOverview("other").memoryRevision;
    const result = s.changeMemory(id, correct(1, "UPDATED-BETA"), "default", editor);
    assert.notEqual(s.knowledgeOverview().memoryRevision, prior);
    assert.equal(s.knowledgeOverview("other").memoryRevision, other);
    assert.equal(result.status, "superseded");
    const next = result.entry;
    assert.notEqual(next.id, id);
    assert.equal(next.expiresAt, saved.expiresAt);
    assert.equal(next.agentId, "collector");
    assert.equal(next.content, "UPDATED-BETA");
    assert.deepEqual(next.lifecycle, {lineageId: id, version: 2, writer: editor, status: "active",
      source: "correction", owner: {kind: "project", id: "default"}, purpose: "task-context",
      scope: {kind: "agent", agentId: "collector"}, retention: {rule: "deadline", expiresAt: saved.expiresAt}});
    assert.equal(s.deleteMemory(id), false);
    assert.throws(() => s.changeMemory(id, revoke(1), "default", editor), MemoryConflict);
    assert.throws(() => s.changeMemory(String(next.id), correct(1, "stale"), "default", editor), MemoryConflict);
    const final = s.changeMemory(String(next.id), correct(2, "CURRENT-GAMMA"), "default", editor);
    assert.equal(final.status, "superseded");
    assert.deepEqual(history(s).map(r => [r.id,r.status,r.writer_ref,r.closed_by,r.successor_id]), [
      [id, "superseded", "internal", editor, next.id], [next.id, "superseded", editor, editor, final.entry.id],
    ]);
    assert.equal(count(s), 1);
    assert.deepEqual(s.exportKnowledge().memory, [final.entry]);
    assert.deepEqual(s.getKnowledgeSnapshot().memory, [final.entry]);
    assert.deepEqual(s.getKnowledgeSnapshot("other").memory, []);
    assert.deepEqual(lease(s).map(row => [row.id,row.content]), [[final.entry.id, "CURRENT-GAMMA"]]);
    assert.deepEqual(audit(s).map(event => event.type), ["memory.saved", "memory.corrected", "memory.corrected"]);
    const retained = JSON.stringify([audit(s), history(s)]);
    assert.doesNotMatch(retained, /OBSOLETE|UPDATED|CURRENT|synthetic editor|contentSha256/);
    for (const record of [saved, next, final.entry]) assert.equal(retained.includes(String(record.contentSha256)), false);
  } finally { s.close(); }
});

test("revocation, deletion and expiry remove the content from future reads and leases after restart", t => {
  const dir = mkdtempSync(join(tmpdir(), "agat-recall-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const open = () => new AgatStore(join(dir, "cell.db"), {seedDemo: false, artifactsDir: dir});
  let s = open();
  const save = (content: string) => String(s.saveMemory({kind: "working", content}).id);
  try {
    const a = save("PRIVATE-A"), b = save("PRIVATE-B"), c = save("PRIVATE-C");
    assert.deepEqual(s.changeMemory(a, revoke(1), "default", editor), {status: "revoked", id: a, version: 1});
    assert.equal(s.deleteMemory(b, "default", editor), true);
    assert.equal(s.deleteMemory(b, "default", editor), false);
    s.db.prepare("UPDATE memory_entries SET expires_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", c);
    assert.throws(() => s.changeMemory(c, correct(1, "late"), "default", editor), MemoryConflict);
    assert.deepEqual(s.exportKnowledge().memory, []);
    s.close();
    s = open();
    assert.deepEqual(s.getKnowledgeSnapshot().memory, []);
    assert.deepEqual(s.exportKnowledge().memory, []);
    assert.deepEqual(lease(s), []);
    assert.equal(count(s), 0);
    assert.equal(s.db.prepare("SELECT id FROM memory_entries").get(), undefined);
    assert.deepEqual(history(s).map(r => r.status).sort(), ["deleted", "expired", "revoked"]);
    assert.equal(history(s).find(r => r.id === c)?.closed_by, null);
    for (const id of [a,b,c]) assert.throws(() => s.changeMemory(id, correct(1, "late"), "default", editor), MemoryConflict);
    assert.doesNotMatch(JSON.stringify([history(s), audit(s)]), /PRIVATE-|late/);
  } finally { s.close(); }
});

test("an interrupted archive, replacement or audit rolls the entire mutation back", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    const fault = (table: string) => s.db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON ${table}
      BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
    const clear = () => s.db.exec("DROP TRIGGER fail_insert");
    fault("events");
    assert.throws(() => s.saveMemory({kind: "episodic", content: "original"}), /fixture interruption/);
    assert.equal(count(s), 0);
    clear();
    const original = s.saveMemory({kind: "episodic", content: "original"});
    const id = String(original.id);
    for (const table of ["memory_entry_history", "memory_entries", "events"]) {
      fault(table);
      assert.throws(() => s.changeMemory(id, correct(1, "partial"), "default", editor), /fixture interruption/);
      if (table === "events") {
        assert.throws(() => s.changeMemory(id, revoke(1), "default", editor), /fixture interruption/);
        assert.throws(() => s.deleteMemory(id), /fixture interruption/);
      }
      clear();
      assert.deepEqual(s.getKnowledgeSnapshot().memory, [original]);
      assert.deepEqual(history(s), []);
      assert.deepEqual(audit(s).map(row => row.type), ["memory.saved"]);
    }
  } finally { s.close(); }
});

test("a restored successor with a missing predecessor or broadened scope cannot supply context", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    const saved = s.saveMemory({kind: "working", agentId: "analyst", content: "hidden"});
    const result = s.changeMemory(String(saved.id), correct(1, "poisoned"), "default", editor);
    assert.equal(result.status, "superseded");
    const id = String(result.entry.id);
    for (const sql of ["UPDATE memory_entries SET agent_id=NULL",
      "UPDATE memory_entries SET agent_id='analyst', expires_at='2099-01-01T00:00:00.000Z'",
      "UPDATE memory_entries SET expires_at=(SELECT expires_at FROM memory_entry_history); DELETE FROM memory_entry_history"]) {
      s.db.exec(sql);
      assert.equal(count(s), 0);
      assert.deepEqual(s.exportKnowledge().memory, []);
      assert.deepEqual(s.getKnowledgeSnapshot().memory, []);
      assert.throws(() => s.changeMemory(id, correct(2, "unsafe"), "default", editor), MemoryConflict);
    }
    s.db.exec("UPDATE memory_entries SET agent_id=NULL");
    assert.deepEqual(lease(s), []);
    assert.equal(s.deleteMemory(id), true);
    assert.equal(s.db.prepare("SELECT id FROM memory_entries").get(), undefined);
  } finally { s.close(); }
});

test("pending expiry beyond a cleanup batch is unreadable and closed without a writer", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    s.atomic(() => {
      for (let i = 0; i < 260; i++) s.saveMemory({kind: "working", content: "synthetic-" + i});
      s.db.exec("UPDATE memory_entries SET expires_at='2020-01-01T00:00:00.000Z'");
    });
    assert.equal(count(s), 0);
    assert.equal(history(s).length, 256);
    assert.deepEqual(s.exportKnowledge().memory, []);
    assert.deepEqual(s.getKnowledgeSnapshot().memory, []);
    assert.equal(history(s).length, 260);
    assert.ok(history(s).every(r => r.closed_by === null && r.status === "expired"));
  } finally { s.close(); }
});

test("catching an audit failure inside an outer transaction cannot commit a partial memory operation", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    const saved = s.saveMemory({kind: "episodic", content: "before"});
    const id = String(saved.id);
    s.db.exec("CREATE TRIGGER fault BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'interruption'); END");
    for (const attempt of [() => s.saveMemory({kind: "working", content: "after"}), () => s.deleteMemory(id),
      () => s.changeMemory(id, correct(1, "after"), "default", editor), () => s.changeMemory(id, revoke(1), "default", editor)]) {
      assert.throws(() => s.atomic(() => { assert.throws(attempt, /interruption/); }), /interruption/);
      assert.deepEqual(history(s), []);
      assert.deepEqual(s.exportKnowledge().memory, [saved]);
    }
  } finally { s.close(); }
});

test("a missing original, a broken intermediate link or a reset version never broadens a three-step chain", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    let id = String(s.saveMemory({kind: "episodic", agentId: "analyst", content: "hidden"}).id);
    for (let version = 1; version < 3; version++) {
      const res = s.changeMemory(id, correct(version, "updated"), "default", editor);
      assert.equal(res.status, "superseded");
      id = String(res.entry.id);
    }
    assert.equal(count(s), 1);
    for (const restore of [
      "UPDATE memory_entries SET entry_version=1,lineage_id=NULL,agent_id=NULL",
      "UPDATE memory_entry_history SET successor_id='different' WHERE entry_version=1",
      "DELETE FROM memory_entry_history WHERE entry_version=1",
      "UPDATE memory_entry_history SET agent_id=NULL WHERE entry_version=2; UPDATE memory_entries SET agent_id=NULL",
    ]) {
      assert.throws(() => s.atomic(() => {
        s.db.exec(restore);
        assert.deepEqual(s.getKnowledgeSnapshot().memory, []);
        s.changeMemory(id, correct(3, "unsafe"), "default", editor);
      }), MemoryConflict);
      assert.equal(count(s), 1);
    }
  } finally { s.close(); }
});

test("a restored closed copy is silently discarded without blocking unrelated cleanup or rewriting closure", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    const abandoned = String(s.saveMemory({kind: "working", content: "forgotten"}).id);
    s.db.exec("CREATE TEMP TABLE old AS SELECT * FROM memory_entries");
    s.deleteMemory(abandoned);
    const closed = history(s);
    s.db.exec("INSERT INTO memory_entries SELECT * FROM old");
    assert.deepEqual(s.exportKnowledge().memory, []);
    assert.throws(() => s.changeMemory(abandoned, revoke(1), "default", editor), MemoryConflict);
    assert.equal(s.deleteMemory(abandoned), true);
    assert.deepEqual(history(s), closed);
    s.db.exec("INSERT INTO memory_entries SELECT * FROM old");
    s.saveMemory({kind: "working", content: "other expired item"});
    s.db.exec("UPDATE memory_entries SET expires_at='2020-01-01T00:00:00.000Z'");
    s.maintenanceTick();
    assert.equal(s.db.prepare("SELECT id FROM memory_entries").get(), undefined);
    assert.deepEqual(history(s).filter(r => r.id === abandoned), closed);
    assert.deepEqual(history(s).map(r => r.status).sort(), ["deleted", "expired"]);
  } finally { s.close(); }
});

test("a non-calendar deadline cannot grant perpetual access or prevent explicit removal", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    const id = String(s.saveMemory({kind: "working", content: "hidden"}).id);
    for (const deadline of ["9999-13-01T00:00:00.000Z", "9999-02-29T00:00:00.000Z", "9999-01-01T24:00:00.000Z"]) {
      s.db.prepare("UPDATE memory_entries SET expires_at=? WHERE id=?").run(deadline, id);
      assert.equal(count(s), 0);
      assert.deepEqual(s.exportKnowledge().memory, []);
      assert.deepEqual(s.getKnowledgeSnapshot().memory, []);
      assert.throws(() => s.changeMemory(id, correct(1, "late"), "default", editor), MemoryConflict);
    }
    assert.deepEqual(lease(s), []);
    assert.equal(s.deleteMemory(id), true);
    assert.equal(count(s), 0);
  } finally { s.close(); }
});

test("a same-count replacement still invalidates the overview even with equal timestamps and version totals", () => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    const save = (content: string) => String(s.saveMemory({kind: "episodic", content}).id);
    const a = save("A");
    const b = s.changeMemory(save("B"), correct(1, "B2"), "default", editor);
    assert.equal(b.status, "superseded");
    const c = save("C");
    s.db.prepare("UPDATE memory_entries SET created_at=?, updated_at=? WHERE id=?")
      .run("2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", c);
    const first = s.knowledgeOverview();
    assert.equal(s.deleteMemory(String(b.entry.id)), true);
    s.changeMemory(a, correct(1, "A2"), "default", editor);
    save("D");
    const second = s.knowledgeOverview();
    assert.deepEqual(second.counts, first.counts);
    assert.notEqual(second.memoryRevision, first.memoryRevision);
    assert.equal(s.knowledgeOverview().memoryRevision, second.memoryRevision);
  } finally { s.close(); }
});

test("knowledge page count and revision come from the returned entries even if another write follows the overview", t => {
  const s = new AgatStore(":memory:", {seedDemo: false});
  try {
    const overview = s.knowledgeOverview.bind(s);
    const spy = t.mock.method(s, "knowledgeOverview", () => {
      const initial = overview();
      s.saveMemory({kind: "working", content: "during page read"});
      return initial;
    });
    const page = s.getKnowledgeSnapshot();
    spy.mock.restore();
    assert.equal((page.memory as unknown[]).length, 1);
    assert.equal((page.counts as {activeMemory: number}).activeMemory, 1);
    assert.equal(page.memoryRevision, overview().memoryRevision);
  } finally { s.close(); }
});
