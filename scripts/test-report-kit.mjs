// Integration check for an extracted maintainer-built kit. The external
// service is an explicitly selected, local test Ollama with both models.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const port = Number(process.env.AGAT_TEST_REPORT_OLLAMA_PORT);
assert.ok(Number.isInteger(port) && port > 1023 && port <= 65535, "Set AGAT_TEST_REPORT_OLLAMA_PORT");
assert.equal(process.argv.length, 3, "Expected the extracted agat-report directory");
const kit = path.resolve(process.argv[2]);
const meta = JSON.parse(readFileSync(path.join(kit, "kit.json"), "utf8"));
assert.deepEqual([meta.platform, meta.arch, meta.profile, meta.backend], [process.platform, process.arch, "lite", "sqlite"]);
assert.ok(!existsSync(path.join(kit, "node_modules/tsx")));
const dir = mkdtempSync(path.join(tmpdir(), "agat kit test "));
const current = path.join(dir, "current");
const script = path.join(current, "scripts/report-pilot.js");
const profile = path.join(dir, "clean profile");
const vault = path.join(profile, "vault"), state = path.join(profile, "state");
const env = {PATH: process.env.PATH, HOME: dir, HTTP_PROXY: "http://127.0.0.1:1", PYTHONNOUSERSITE: "1"};
let url;
const children = [];
function command(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: dir, encoding: "utf8", timeout: 30000,
    env: {...env, AGAT_URL: url, AGAT_PROJECT_ID: "default", AGAT_ACCESS_TOKEN_FILE: path.join(vault, "admin.token")},
  });
  assert.ok(result.status === 0 || (args[0] === "health" && result.status === 2), "CLI failure: " + args[0]);
  return JSON.parse(result.stdout);
}
const launcher = path.join(current, "scripts/report-local.mjs");
const service = (...args) => startProcess(script, ...args);
function startProcess(...args) {
  const child = spawn(process.execPath, args, { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const item = {child, output: "", errors: "", done: new Promise(resolve => child.on("exit", resolve))};
  children.push(item);
  child.stderr.on("data", data => { item.errors = (item.errors + data).slice(-8192); });
  child.stdout.on("data", data => { item.output = (item.output + data).slice(-8192); });
  return item;
}
async function waitFor(check) {
  for (let i = 0; i < 90; i++) {
    for (const item of children) {
      assert.ok(item.child.exitCode === null && !item.child.signalCode, "Runtime stopped " +
        (item.output.match(/"code":"([a-z_]+)"/)?.[1] ?? item.child.signalCode ?? item.child.exitCode));
    }
    if (await check()) return;
    await delay(400);
  }
  assert.fail("Kit readiness timed out");
}
function signalGroup(child, signal) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
}
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => {
  for (const {child} of children) signalGroup(child, "SIGTERM");
  process.exitCode = 1;
});
async function stopAll(expectClean = true) {
  for (const item of children.reverse()) {
    signalGroup(item.child, "SIGTERM");
    const time = setTimeout(() => signalGroup(item.child, "SIGKILL"), 20000);
    try { await item.done; } finally {
      clearTimeout(time);
      signalGroup(item.child, "SIGKILL"); // catch an orphan after an unexpected wrapper exit
    }
  }
  const clean = children.every(x => x.child.exitCode === 0);
  children.length = 0;
  if (expectClean) assert.ok(clean, "Runtime shutdown failed");
}
function indexed(directory, documentId) {
  const db = new DatabaseSync(path.join(directory, "agat.db"), {readOnly: true});
  try {
    const status = db.prepare("SELECT status FROM knowledge_documents WHERE id = ?").get(documentId)?.status;
    if (status !== "ready") return null;
    const rows = db.prepare("SELECT id, ordinal, content_sha256, embedding_model, embedding_json FROM knowledge_chunks WHERE document_id = ? ORDER BY ordinal")
      .all(documentId);
    if (!rows.length || rows.some(row => !row.embedding_json)) return null;
    return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  } finally { db.close(); }
}

function diagnose(local, expectedStatus, stateName = "state") {
  const run = spawnSync(process.execPath, [path.join(current, "scripts/report-local.mjs"), "check", profile, local, String(port), "--state", stateName],
    {cwd: dir, env, encoding: "utf8", timeout: 35000});
  assert.equal(run.status, expectedStatus, "Local diagnostic exit code");
  assert.ok(!run.stdout.includes(profile) && !run.stderr.includes(profile));
  return JSON.parse(run.stdout);
}
async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
  const local = String(socket.address().port);
  await new Promise(resolve => socket.close(resolve));
  return local;
}
async function serve(directory = state) {
  const local = await freePort();
  url = "http://127.0.0.1:" + local;
  const host = service("serve", directory, vault, local);
  await waitFor(() => host.output.includes("АГАТ слушает " + url + "\n"));
  const get = p => fetch(url + p, {redirect: "error", signal: AbortSignal.timeout(5000)});
  const health = await (await get("/api/v1/health")).json();
  assert.deepEqual([health.status, health.version, health.deployment.profile], ["ok", meta.version, "lite"]);
  const html = await (await get("/")).text();
  const bundle = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(bundle);
  assert.match((await get(bundle)).headers.get("content-type") ?? "", /javascript/);
  return local;
}
try {
  symlinkSync(kit, current, "dir");
  const help = spawnSync(process.execPath, [script, "help"], {cwd: dir, env, timeout: 30000, encoding: "utf8"});
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("docs/report-kit.md") && existsSync(path.join(kit, "docs/report-kit.md")));
  const portHint = await freePort();
  const initial = diagnose(portHint, 0);
  assert.equal(initial.canInitialize, true);
  assert.equal(initial.canStart, false);
  assert.equal(initial.ollama.models.length, 2);
  assert.equal(initial.kit.revision, meta.revision);
  assert.equal(existsSync(profile), false);
  assert.ok(command("init", profile, "operator").initialized);
  const configured = diagnose(portHint, 0);
  assert.equal(configured.canStart, true);
  assert.equal(configured.data.schema, meta.schema);
  const early = path.join(dir, "initial");
  const before = command("backup", state, vault, early, "--stopped");
  const local = await serve();
  const busy = diagnose(local, 2);
  assert.equal(busy.canStart, false);
  assert.deepEqual(busy.blockers.map(b => b.code), ["profile_busy", "port_unavailable"]);
  const liveBackup = spawnSync(process.execPath, [script, "backup", state, vault, path.join(dir, "busy"), "--stopped"],
    {cwd: dir, env, encoding: "utf8", timeout: 15000});
  assert.equal(liveBackup.status, 1);
  assert.match(liveBackup.stderr, /Профиль занят/);
  assert.ok(!existsSync(path.join(dir, "busy")));
  for (const name of ["restore", "rollback", "upgrade"]) {
    const target = path.join(dir, name);
    const maintenance = spawnSync(process.execPath, [script, name, early, before.snapshotSha256, vault, target, "--stopped"],
      {cwd: dir, env, encoding: "utf8", timeout: 15000});
    assert.equal(maintenance.status, 1);
    assert.match(maintenance.stderr, /Профиль занят/);
    assert.ok(!existsSync(target));
  }
  const empty = command("health");
  assert.equal(empty.ready, false);
  assert.deepEqual(empty.blockers, ["internal_report_documents_required"]);
  const { collectionId } = command("collection", "--compact-table", "Учебная", "embeddinggemma");
  const csv = path.join(dir, "monthly.csv");
  writeFileSync(csv, "Отдел,Месяц,Заявки\nБухгалтерия,Январь,8\nБухгалтерия,Февраль,10\n");
  const doc = command("upload", collectionId, csv);
  assert.equal(command("upload", collectionId, csv).documentId, doc.documentId);
  const install = command("install", "--table", "qwen3:8b", collectionId);
  assert.equal(install.active, 4);
  assert.equal(command("health").ready, false);
  service("worker", vault, local, "qwen3:8b", "embeddinggemma", "http://127.0.0.1:" + port + "/v1");
  await waitFor(() => indexed(state, doc.documentId) && command("health").ready);
  await stopAll();
  assert.equal(diagnose(portHint, 0).canStart, true);
  const originalIndex = indexed(state, doc.documentId);
  assert.ok(originalIndex);
  const snapshot = path.join(profile, "copy");
  const {snapshotSha256} = command("backup", state, vault, snapshot, "--stopped");
  assert.match(snapshotSha256, /^[0-9a-f]{64}$/);
  const blocked = diagnose(portHint, 2, "copy");
  assert.deepEqual(blocked.blockers.map(b => b.code), ["backup_selected"]);
  const manual = spawnSync(process.execPath, [script, "serve", snapshot, vault, portHint],
    {cwd: dir, env, encoding: "utf8", timeout: 15000});
  assert.equal(manual.status, 1);
  assert.match(manual.stderr, /резервную копию/);
  command("restore", early, before.snapshotSha256, vault, path.join(profile, "before"), "--stopped");
  const older = diagnose(portHint, 2, "before");
  assert.deepEqual(older.blockers.map(x => x.code), ["worker_registration"]);
  // Simulate an old diagnosis whose registration became stale while
  // waiting for Ollama. Revalidation under reservation must block the start.
  const {checkData} = await import(pathToFileURL(launcher));
  const {runLocal} = await import(pathToFileURL(path.join(current, "scripts/lib/report-control.mjs")));
  const registered = readFileSync(path.join(vault, "worker.json"), "utf8");
  assert.equal(await runLocal({root: profile, state: "before", port: Number(portHint), ollama: port},
    undefined, assert.fail, meta.schema, checkData), "worker_registration");
  assert.equal(readFileSync(path.join(vault, "worker.json"), "utf8"), registered);
  const restored = path.join(profile, "restored");
  command("restore", snapshot, snapshotSha256, vault, restored, "--stopped");
  assert.equal(indexed(restored, doc.documentId), originalIndex, "The stored index changed before the worker restarted");
  assert.ok(diagnose(portHint, 0, "restored").canStart);
  const other = await serve(restored);
  assert.equal(command("health").activeSha256, install.activeSha256);
  assert.equal(command("upload", collectionId, csv).documentId, doc.documentId);
  service("worker", vault, other, "qwen3:8b", "embeddinggemma", "http://127.0.0.1:" + port + "/v1");
  const second = path.join(dir, "second.csv");
  writeFileSync(second, "Отдел,Месяц,Заявки\nАналитика,Март,5\n");
  const next = command("upload", collectionId, second);
  assert.notEqual(next.documentId, doc.documentId);
  await waitFor(() => indexed(restored, next.documentId) && command("health").ready);
  await stopAll();
  const quick = path.join(dir, "one terminal");
  const stopped = (...args) => {
    const run = spawnSync(process.execPath, [launcher, ...args], {cwd: dir, env, encoding: "utf8", timeout: 35000});
    assert.equal(run.status, 2);
    assert.ok(!run.stdout.includes(dir) && !run.stderr.includes(dir));
    return JSON.parse(run.stdout);
  };
  const start = async (settings, expectedEvents) => {
    const item = startProcess(launcher, ...settings);
    await waitFor(() => item.output.includes('"event":"running"'));
    const events = item.output.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(x => x.event), expectedEvents);
    assert.equal(events.at(-1).url, url);
    assert.ok(!item.output.includes(dir) && !/[0-9a-f]{64}/.test(item.output));
    assert.ok(!item.errors.includes(dir) && !/[0-9a-f]{64}/.test(item.errors));
    assert.equal((await (await fetch(url + "/api/v1/health", {signal: AbortSignal.timeout(5000)})).json()).status, "ok");
    return item;
  };
  const chosen = await freePort();
  const pair = [chosen, String(port)];
  url = "http://127.0.0.1:" + chosen;
  assert.equal(stopped("start", quick, ...pair).code, "profile_mode");
  assert.equal(existsSync(quick), false);
  const first = await start(["new", quick, "test-owner", ...pair], ["initialized", "running"]);
  for (const name of ["state/agat.db", "state/.coordinator.lock", "vault/admin.token", "vault/worker.json", "vault/.worker.lock"]) {
    assert.equal(statSync(path.join(quick, name)).mode & 0o077, 0, name);
  }
  const quickToken = readFileSync(path.join(quick, "vault/admin.token"), "utf8");
  assert.equal(stopped("start", quick, await freePort(), String(port)).blockers[0].code, "profile_busy");
  await stopAll();
  assert.match(first.output, /"event":"stopped"/);
  const denied = stopped("new", quick, "other-owner", ...pair);
  assert.equal(denied.code, "profile_mode", JSON.stringify(denied.blockers?.map(x => x.code)));
  assert.equal(readFileSync(path.join(quick, "vault/admin.token"), "utf8"), quickToken);
  const secondStart = await start(["start", quick, ...pair], ["running"]);
  const probeServiceLocks = (profile, names, held) => {
    for (const name of names) {
      const db = new DatabaseSync(path.join(profile, name), {readOnly: true});
      try {
        const probe = () => db.prepare("PRAGMA schema_version").get();
        if (held) assert.throws(probe, /locked/); else probe();
      } finally { db.close(); }
    }
  };
  const locks = ["state/.coordinator.lock", "vault/.coordinator.lock", "vault/.worker.lock"];
  probeServiceLocks(quick, locks, true);
  const loseParent = async (wrapper, root, names) => {
    wrapper.child.kill("SIGKILL");
    await wrapper.done;
    assert.equal(wrapper.child.signalCode, "SIGKILL");
    children.splice(children.indexOf(wrapper), 1);
    await waitFor(async () => {
      try { probeServiceLocks(root, names, false); }
      catch { return false; }
      try { await fetch(url + "/api/v1/health", {signal: AbortSignal.timeout(1000)}); }
      catch { return true; }
      return false;
    });
  };
  await loseParent(secondStart, quick, locks);
  const separate = service("serve", path.join(quick, "state"), path.join(quick, "vault"), chosen);
  await waitFor(() => separate.output.includes("АГАТ слушает " + url + "\n"));
  probeServiceLocks(quick, locks.slice(0, 2), true);
  await loseParent(separate, quick, locks.slice(0, 2));
  await start(["start", profile, ...pair, "--state", "restored"], ["running"]);
  assert.equal(command("health").activeSha256, install.activeSha256);
  const third = path.join(dir, "third.csv");
  writeFileSync(third, "Отдел,Месяц,Заявки\nАналитика,Апрель,6\n");
  const latest = command("upload", collectionId, third);
  await waitFor(() => indexed(restored, latest.documentId) && command("health").ready);
  assert.equal(indexed(state, latest.documentId), null);
  await stopAll();
  assert.ok(diagnose(chosen, 0, "restored").canStart);
  console.log(JSON.stringify({version: meta.version, supervised: true, profileLock: true, revision: meta.revision, active: install.active,
    profile: meta.profile, diagnostic: true, healthWithoutWorker: false, healthAfterIndexing: true, restart: true, restored: true, indexPreserved: true}));
} finally {
  try { await stopAll(false); } finally { rmSync(dir, {recursive: true, force: true}); }
}
