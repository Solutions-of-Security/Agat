import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { supervise } from "../lib/report-control.mjs";

const listen = 'process.send({type: "report.listening", host: "127.0.0.1", port: 8675});';
const ready = 'fs.writeSync(3, "ready\\n"); fs.closeSync(3);';
function fixtures(t, server = listen, agent = ready) {
  const cwd = mkdtempSync(path.join(tmpdir(), "agat-launch-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  function child(name, code) {
    const body = [
      'const fs = require("node:fs");',
      'if (process.env.AGAT_REPORT_CONTROL !== "pipe-v1") process.exit(42);',
      'fs.writeFileSync("' + name + '", String(process.pid));',
      'process.on("SIGTERM", () => { fs.appendFileSync("stops", "' + name + ' "); process.exit(0); });',
      'setInterval(() => {}, 500);',
      code,
    ].join("\n");
    return {command: process.execPath, argv: ["-e", body], cwd, env: {}};
  }
  return {coordinator: child("host", server), worker: child("worker", agent), port: 8675};
}
const read = (spec, name) => readFileSync(path.join(spec.coordinator.cwd, name), "utf8");
function gone(spec, ...names) {
  for (const name of names) {
    const pid = Number(read(spec, name));
    assert.throws(() => process.kill(pid, 0), {code: "ESRCH"});
  }
}

test("a running pair drains the worker before the coordinator on Ctrl+C and removes signal handlers", async t => {
  const spec = fixtures(t);
  const events = [];
  const before = process.listenerCount("SIGINT");
  assert.equal(await supervise(spec, event => {
    events.push(event);
    process.emit("SIGINT");
  }), "stopped");
  assert.deepEqual(events.map(({event, url}) => [event, url]), [["running", "http://127.0.0.1:8675"]]);
  assert.equal(process.listenerCount("SIGINT"), before);
  assert.equal(read(spec, "stops"), "worker host ");
  gone(spec, "worker", "host");
});

test("readiness requires our own listening coordinator and registering worker", async t => {
  for (const message of [listen.replace("8675", "8676"), listen.replace("127.0.0.1", "0.0.0.0")]) {
    const spec = fixtures(t, message);
    assert.equal(await supervise(spec, assert.fail), "coordinator_handshake");
    assert.equal(existsSync(path.join(spec.coordinator.cwd, "worker")), false);
    gone(spec, "host");
  }
  for (const message of [ready.replace("ready", "error"), ready.replace("ready", "readyready")]) {
    const spec = fixtures(t, listen, message);
    assert.equal(await supervise(spec, assert.fail), "worker_handshake");
    gone(spec, "worker", "host");
  }
});

test("a missing worker, a startup timeout and an interrupted startup leave no running coordinator", async t => {
  const spec = fixtures(t);
  spec.worker.command = path.join(spec.coordinator.cwd, "missing");
  assert.equal(await supervise(spec, assert.fail), "worker_stopped");
  gone(spec, "host");
  const blocked = fixtures(t, "");
  assert.equal(await supervise(blocked, assert.fail, 350), "startup_timeout");
  if (existsSync(path.join(blocked.coordinator.cwd, "host"))) gone(blocked, "host");
  const starting = fixtures(t, "");
  const result = supervise(starting, assert.fail);
  process.emit("SIGTERM");
  assert.equal(await result, "stopped");
  if (existsSync(path.join(starting.coordinator.cwd, "host"))) gone(starting, "host");
});

test("losing either registered service terminates the other and reports a failure", async t => {
  for (const name of ["host", "worker"]) {
    const spec = fixtures(t);
    const expected = name === "host" ? "coordinator_stopped" : "worker_stopped";
    assert.equal(await supervise(spec, () => process.kill(Number(read(spec, name)), "SIGKILL")), expected);
    gone(spec, "worker", "host");
  }
});

test("a second interrupt can stop a hung worker and never indicates a clean shutdown", async t => {
  const spec = fixtures(t, listen, 'process.removeAllListeners("SIGTERM"); process.on("SIGTERM", () => {}); ' + ready);
  assert.equal(await supervise(spec, () => {
    process.emit("SIGINT");
    setImmediate(() => process.emit("SIGINT"));
  }), "forced_shutdown");
  gone(spec, "worker", "host");
});

test("real worker saves credentials on interrupted registration and waits for an accepted heartbeat", async t => {
  for (const action of ["interrupt", "deny", "allow"]) {
    const spec = fixtures(t);
    const vault = spec.coordinator.cwd;
    const lock = path.join(vault, ".worker.lock");
    const key = path.join(vault, "worker.json");
    const credentials = {id: "fixture-id", token: "fixture-token"};
    writeFileSync(lock, "");
    let registered = false, accepted = false, running = false, heartbeats = 0;
    const server = createServer((req, res) => {
      req.resume();
      const respond = (status, data) => { res.writeHead(status, {"content-type": "application/json"}); res.end(JSON.stringify(data)); };
      if (req.url === "/api/v1/workers/register") {
        registered = true;
        const probe = new DatabaseSync(lock);
        try { assert.throws(() => probe.exec("BEGIN EXCLUSIVE"), /locked/); } finally { probe.close(); }
        if (action === "interrupt") process.emit("SIGINT");
        setTimeout(() => respond(200, credentials), 75);
      } else if (req.url === "/api/v1/workers/heartbeat") {
        heartbeats++;
        setTimeout(() => {
          assert.equal(running, false, "a pending heartbeat is not proof of readiness");
          accepted = action === "allow";
          respond(accepted ? 200 : 401, {});
        }, 75);
      } else respond(204, {});
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      spec.worker = {command: "python3", argv: ["-B", fileURLToPath(new URL("../../workers/agat_worker.py", import.meta.url))],
        cwd: vault, env: {PATH: process.env.PATH, PYTHONNOUSERSITE: "1", AGAT_MODEL_DISCOVERY: "off", NO_PROXY: "*",
          AGAT_ENROLLMENT_TOKEN: "fixture", AGAT_WORKER_CREDENTIALS: key, AGAT_REPORT_VAULT: vault,
          AGAT_COORDINATOR_URL: "http://127.0.0.1:" + server.address().port}};
      const result = await supervise(spec, () => {
        assert.ok(accepted);
        running = true;
        process.emit("SIGTERM");
      }, 10000);
      assert.ok(registered);
      assert.equal(heartbeats, action === "interrupt" ? 0 : 1);
      assert.equal(running, action === "allow");
      if (action === "deny") assert.ok(["worker_handshake", "worker_stopped"].includes(result));
      else assert.equal(result, "stopped");
      assert.deepEqual(JSON.parse(readFileSync(key, "utf8")), credentials);
      const db = new DatabaseSync(lock);
      try { db.exec("BEGIN EXCLUSIVE"); } finally { db.close(); }
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
});
