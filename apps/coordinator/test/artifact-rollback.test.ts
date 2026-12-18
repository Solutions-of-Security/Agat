import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AgatStore } from "../src/database.js";
import type { ProcessGraph } from "../src/types.js";

function fixture(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-rollback-"));
  const store = new AgatStore(":memory:", {seedDemo: false, artifactsDir: dir});
  t.after(() => { store.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  const graph: ProcessGraph = {
    nodes: [
      {id: "start", type: "start", name: "Start", config: {}, position: {x: 0, y: 0}},
      {id: "a", type: "transform", name: "A", config: {template: "answer"}, position: {x: 1, y: 0}},
      {id: "b", type: "artifact", name: "B", config: {artifactName: "copy.txt", artifactContent: "{{ lastOutput }}"}, position: {x: 2, y: 0}},
      {id: "end", type: "end", name: "End", config: {}, position: {x: 3, y: 0}},
    ],
    edges: ["start", "a", "b"].map((source, i) => ({id: String(i), source, target: ["a", "b", "end"][i]!, branch: "default"})),
  };
  const id = String(store.createProcess({name: "Files", graph}).id);
  store.publishProcess(id);
  const start = () => String(store.startProcess(id, {input: "data", resultDestination: "artifacts"})!.runId);
  const files = () => fs.readdirSync(dir, {recursive: true, withFileTypes: true})
    .filter(entry => !entry.isDirectory()).map(entry => path.join(entry.parentPath, entry.name)).sort();
  return {store, start, files};
}

test("a failure after both publications removes only the files from the rolled back transaction", t => {
  const {store, start, files} = fixture(t);
  const retained = start();
  const before = files();
  assert.equal(before.length, 2);
  store.db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON events
    WHEN NEW.type = 'process.instance.completed' BEGIN SELECT RAISE(ABORT, 'test failed event'); END;`);
  assert.throws(start, /test failed event/);
  assert.deepEqual(files(), before);
  assert.equal(store.listRunArtifacts(retained).length, 2);
  assert.equal(store.listProcessInstances().length, 1);
  store.db.exec("DROP TRIGGER fail_event");
  start();
  assert.equal(files().length, 4);
});

test("nested successful writes survive a commit but not an explicit outer rollback", t => {
  const {store, start, files} = fixture(t);
  assert.throws(() => store.atomic(() => {
    start();
    store.atomic(start);
    assert.equal(files().length, 4);
    throw new Error("outer failure");
  }), /outer failure/);
  assert.deepEqual(files(), []);
  store.atomic(() => store.atomic(start));
  assert.equal(files().length, 2);
});

test("rollback leaves a replacement or edited file alone", t => {
  const {store, start, files} = fixture(t);
  assert.throws(() => store.atomic(() => {
    start();
    const [edited, replaced] = files();
    fs.writeFileSync(edited!, "different");
    fs.renameSync(replaced!, replaced! + ".moved");
    fs.writeFileSync(replaced!, "replacement");
    throw new Error("rollback");
  }), /rollback/);
  assert.deepEqual(files().map(file => fs.readFileSync(file, "utf8")).sort(), ["answer", "different", "replacement"]);
});

test("a lost commit response never triggers deletion of committed files", t => {
  const {store, start, files} = fixture(t);
  const db = store.db;
  const original = db.exec.bind(db);
  const lost = Object.assign(new Error("lost commit"), {code: "AGAT_COMMIT_UNKNOWN"});
  db.exec = (sql: string) => {
    const result = original(sql);
    if (sql === "COMMIT") throw lost;
    return result;
  };
  try {
    assert.throws(() => store.atomic(start), error => error === lost);
  } finally { db.exec = original; }
  assert.equal(store.listProcessInstances().length, 1);
  assert.throws(() => store.atomic(() => { throw new Error("another"); }), /another/);
  assert.equal(files().length, 2);
});

test("a rejected metadata insert removes both earlier and pending publications", t => {
  const {store, start, files} = fixture(t);
  store.db.exec(`CREATE TRIGGER fail_artifact BEFORE INSERT ON artifacts
    WHEN NEW.kind = 'result' BEGIN SELECT RAISE(ABORT, 'artifact not saved'); END;`);
  assert.throws(start, /artifact not saved/);
  assert.deepEqual(files(), []);
  assert.equal(store.listProcessInstances().length, 0);
});

test("cleanup continues after a failed unlink and preserves the original failure", t => {
  const {store, start, files} = fixture(t);
  const remove = fs.unlinkSync;
  const warn = t.mock.method(process, "emitWarning", () => {});
  const blocked = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
    if (String(target).endsWith(".txt")) throw new Error("cleanup failure");
    remove(target);
  });
  try {
    assert.throws(() => store.atomic(() => {
      start();
      throw new Error("original failure");
    }), /original failure/);
    assert.equal(files().length, 1);
    assert.match(files()[0]!, /copy\.txt$/);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(warn.mock.calls[0]!.arguments[1].code, "AGAT_ARTIFACT_CLEANUP");
    assert.equal(store.listProcessInstances().length, 0);
  } finally {
    blocked.mock.restore();
    warn.mock.restore();
  }
});

test("SQLite can roll back the transaction itself when it runs out of pages", t => {
  const {store, start, files} = fixture(t);
  store.db.exec("CREATE TABLE fill_space(payload BLOB)");
  const used = Number(store.db.prepare("PRAGMA page_count").get()!.page_count);
  store.db.exec("PRAGMA max_page_count = " + (used + 40));
  assert.throws(() => store.atomic(() => {
    start();
    assert.equal(files().length, 2);
    store.db.exec("INSERT INTO fill_space VALUES (zeroblob(4000000))");
  }), /database or disk is full/);
  assert.equal(store.listProcessInstances().length, 0);
  assert.deepEqual(files(), []);
});

for (const [timing, action] of [["AFTER", "FAIL, 'failed insert'"], ["BEFORE", "IGNORE"]] as const) {
  test("a caught " + timing + " " + action + " cannot commit an incomplete publication", t => {
    const {store, start, files} = fixture(t);
    store.db.exec(`CREATE TRIGGER fail_insert ${timing} INSERT ON artifacts
      WHEN NEW.kind = 'result' BEGIN SELECT RAISE(${action}); END;`);
    assert.throws(() => store.atomic(() => {
      try { start(); } catch { /* a caller can handle an inner exception */ }
    }), /failed insert|не записаны/i);
    assert.equal(store.listProcessInstances().length, 0);
    assert.deepEqual(files(), []);
    store.db.exec("DROP TRIGGER fail_insert");
    start();
    assert.equal(files().length, 2);
  });
}

test("a failed temporary unlink still tracks the linked file and retries cleanup", t => {
  const {store, start, files} = fixture(t);
  let injected = false;
  const remove = fs.unlinkSync;
  const unlink = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
    if (!injected && /\.result\.md\..*\.tmp$/.test(String(target))) {
      injected = true;
      throw new Error("temporary cleanup");
    }
    remove(target);
  });
  try {
    assert.throws(start, /temporary cleanup/);
    assert.equal(injected, true);
    assert.equal(store.listProcessInstances().length, 0);
    assert.deepEqual(files(), []);
  } finally { unlink.mock.restore(); }
});

test("an unexpected early commit is never mistaken for an automatic SQLite rollback", t => {
  const {store, start, files} = fixture(t);
  assert.throws(() => store.atomic(() => {
    start();
    store.db.exec("COMMIT");
    throw new Error("callback failure");
  }), /callback failure/);
  assert.equal(store.listProcessInstances().length, 1);
  assert.equal(files().length, 2);
});

test("a trigger rolling SQLite back keeps its error and discards both publications", t => {
  const {store, start, files} = fixture(t);
  store.db.exec(`CREATE TRIGGER abort_event BEFORE INSERT ON events
    WHEN NEW.type = 'process.instance.completed' BEGIN SELECT RAISE(ROLLBACK, 'automatic rollback'); END;`);
  assert.throws(start, /automatic rollback/);
  assert.equal(store.listProcessInstances().length, 0);
  assert.deepEqual(files(), []);
});

for (const legacy of [false, true]) test("an inner start cannot autocommit after a caught rollback, legacy=" + legacy, t => {
  const {store, start, files} = fixture(t);
  if (legacy) {
    const db = store.db;
    // Bind the real connection while hiding the newer native accessor.
    Object.defineProperty(store, "db", {value: Object.assign(Object.create(Object.getPrototypeOf(db)), {
      prepare: db.prepare.bind(db), exec: db.exec.bind(db), close: db.close.bind(db), dialect: db.dialect,
    })});
  }
  store.db.exec(`CREATE TRIGGER abort_start BEFORE INSERT ON events
    WHEN NEW.type = 'process.instance.completed' BEGIN SELECT RAISE(ROLLBACK, 'automatic rollback'); END;`);
  assert.throws(() => store.atomic(() => {
    assert.throws(start, /automatic rollback/);
    start();
  }), /Транзакция SQLite уже завершена/);
  assert.equal(store.listProcessInstances().length, 0);
  assert.deepEqual(files(), []);
});

test("a later transaction rollback cannot delete files already committed by the callback", t => {
  const {store, start, files} = fixture(t);
  assert.throws(() => store.atomic(() => {
    start();
    store.db.exec("COMMIT");
    store.db.exec("BEGIN IMMEDIATE");
    throw new Error("second transaction");
  }), /second transaction/);
  assert.equal(store.listProcessInstances().length, 1);
  assert.equal(files().length, 2);
});

test("an interrupted metadata read after writing does not strand a temporary file", t => {
  const {store, start, files} = fixture(t);
  const stat = t.mock.method(fs, "fstatSync");
  stat.mock.mockImplementationOnce(() => { throw new Error("file status"); });
  try {
    assert.throws(start, /file status/);
    assert.equal(store.listProcessInstances().length, 0);
    assert.deepEqual(files(), []);
  } finally { stat.mock.restore(); }
});
