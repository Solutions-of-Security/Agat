import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { checkData, checkOllama, checkPort, localOptions, runtimeDigest } from "../report-local.mjs";

function directory(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "agat local test "));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test("local checks accept two distinct loopback ports, never URLs", () => {
  const base = localOptions(["folder"]);
  assert.deepEqual(base, {root: path.resolve("folder"), port: 8797, ollama: 11434, state: "state"});
  assert.equal(localOptions(["folder", "--state", "restored-1"]).state, "restored-1");
  for (const name of ["", "..", ".", "vault", "a/../b", "/tmp", "a\\b"]) {
    assert.throws(() => localOptions(["folder", "--state", name]));
  }
  for (const values of [[], [""], ["x", "1023"], ["x", "65536"], ["x", "8797", "8797"], ["x", "08797"],
    ["x", "+8797"], ["x", "8797", "http://localhost"], ["x", "2000", "3000", "4000"]]) {
    assert.throws(() => localOptions(values));
  }
});

test("checking a new location leaves it empty and refuses existing unrelated data", async t => {
  const parent = directory(t), root = path.join(parent, "profile");
  const codes = [], issue = code => codes.push(code);
  assert.deepEqual(await checkData(root, 42, issue), {mode: "new"});
  assert.equal(existsSync(root), false);
  assert.deepEqual(codes, []);
  mkdirSync(root, {mode: 0o700});
  assert.equal((await checkData(root, 42, issue)).mode, "unknown");
  const alias = path.join(parent, "active");
  symlinkSync(root, alias);
  assert.equal((await checkData(alias, 42, issue)).mode, "unknown");
  assert.equal((await checkData(path.resolve("scripts"), 42, issue)).mode, "unknown");
  assert.deepEqual(codes, Array(3).fill("data_unavailable"));
});

test("SQLite schema and private vault are checked without upgrade or key disclosure", async t => {
  const root = directory(t);
  for (const name of ["vault", "state", "state/artifacts"]) mkdirSync(path.join(root, name), {mode: 0o700});
  for (const name of ["enrollment.token", "credentials.key", "participant.key"]) {
    writeFileSync(path.join(root, "vault", name), "a".repeat(64), {mode: 0o600});
  }
  const file = path.join(root, "state/agat.db");
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA user_version=41;
    CREATE TABLE local_principals (disabled INTEGER, kind TEXT);
    CREATE TABLE local_identity_schema (id INTEGER PRIMARY KEY, version INTEGER);
    INSERT INTO local_identity_schema VALUES(1, 1);
    CREATE TABLE nodes (id TEXT, name TEXT, token_hash TEXT, credential_state TEXT, revoked_at TEXT);`);
  db.close();
  chmodSync(file, 0o600);
  const findings = [];
  const issue = (...fields) => findings.push(fields);
  assert.deepEqual(await checkData(root, 42, issue), {mode: "existing", schema: 41});
  assert.deepEqual(await checkData(root, 41, issue), {mode: "existing", schema: 41});
  const marker = path.join(root, "state/snapshot.json");
  writeFileSync(marker, "{}");
  const backups = [];
  assert.equal((await checkData(root, 41, x => backups.push(x))).mode, "unknown");
  assert.deepEqual(backups, ["backup_selected"]);
  rmSync(marker);
  const writable = new DatabaseSync(file);
  writable.exec("UPDATE local_identity_schema SET version=2");
  await checkData(root, 41, issue);
  writable.exec("UPDATE local_identity_schema SET version=1; INSERT INTO local_principals VALUES(0,'user')");
  const credential = path.join(root, "vault/worker.json");
  for (const value of ["[]", "null", "{", '{"id":"my-id","token":"private-test-string"}']) {
    writeFileSync(credential, value, {mode: 0o600});
    await checkData(root, 41, issue);
  }
  writable.prepare("INSERT INTO nodes VALUES('my-id','report-pilot',?,'active',NULL)")
    .run(createHash("sha256").update("private-test-string").digest("hex"));
  const good = [];
  assert.equal((await checkData(root, 41, x => good.push(x))).mode, "existing");
  assert.deepEqual(good, []);
  writable.exec("UPDATE nodes SET credential_state='revoked'");
  writable.close();
  await checkData(root, 41, issue);
  chmodSync(path.join(root, "vault/credentials.key"), 0o644);
  assert.equal((await checkData(root, 41, issue)).mode, "unknown");
  assert.deepEqual(findings.map(x => x[0]), ["schema_mismatch", "no_local_user", "identity_schema",
    ...Array(5).fill("worker_registration"), "data_unavailable"]);
  assert.doesNotMatch(JSON.stringify(findings), /a{64}|private-test-string|my-id/);
});

async function fixture(t) {
  const model = {name: "qwen3:8b", digest: "1".repeat(64)};
  const vector = {name: "embeddinggemma:latest", digest: "2".repeat(64)};
  const defaults = { version: {version: "0.40.22"}, status: {cloud: {disabled: true}}, tags: {models: [model, vector]},
    [model.name]: {details: {family: "qwen3"}, capabilities: ["completion", "tools"]},
    [vector.name]: {details: {family: "gemma3"}, capabilities: ["embedding"]} };
  const calls = [];
  let answers = defaults;
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    const key = req.url === "/api/show" ? JSON.parse(data).model : req.url.slice(5);
    calls.push([req.method, req.url, data]);
    const reply = answers[key];
    if (reply === "redirect") res.writeHead(302, {location: "/api/tags"});
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  async function check(patch = {}) {
    calls.length = 0;
    answers = {...defaults, ...patch};
    const errors = [];
    const info = await checkOllama(port, (code, action) => errors.push({code, action}));
    assert.doesNotMatch(JSON.stringify({info, errors}), /untrusted/);
    return {info, codes: errors.map(e => e.code)};
  }
  return {check, calls, model, vector, port};
}

test("an occupied port blocks launch and model diagnostics send only known model names", async t => {
  const {check, calls, model, vector, port} = await fixture(t);
  assert.equal(await checkPort(port), false);
  const {info, codes} = await check();
  assert.deepEqual(codes, []);
  assert.deepEqual(info.models, [model, vector]);
  assert.deepEqual(calls, [["GET", "/api/version", ""], ["GET", "/api/status", ""], ["GET", "/api/tags", ""],
    ["POST", "/api/show", '{"model":"qwen3:8b"}'], ["POST", "/api/show", '{"model":"embeddinggemma:latest"}']]);
});

test("cloud, missing capabilities, malformed inventory and redirects cannot claim readiness", async t => {
  const {check, calls, model, vector} = await fixture(t);
  assert.deepEqual((await check({version: "redirect"})).codes, ["ollama_unavailable"]);
  assert.equal(calls.length, 1);
  for (const status of [null, {cloud: {disabled: "true"}}, {cloud: {disabled: false}}, "redirect"]) {
    assert.deepEqual((await check({status})).codes, ["cloud_unconfirmed"]);
    assert.equal(calls.length, 2);
  }
  assert.deepEqual((await check({tags: {}})).codes, ["inventory_unavailable"]);
  for (const models of [[vector], [vector, model, model], [vector, {...model, digest: "untrusted"}],
    [vector, {...model, remote_host: "untrusted"}]]) {
    assert.deepEqual((await check({tags: {models}})).codes, ["local_model_required"]);
  }
  for (const reply of [{details: {family: "qwen3"}, capabilities: ["completion"]},
    {details: {family: "llama"}, capabilities: ["completion", "tools"]},
    {remote_model: "untrusted", details: {family: "qwen3"}, capabilities: ["completion", "tools"]},
    {capabilities: "untrusted"}, {extra: "untrusted".repeat(230000)}]) {
    assert.deepEqual((await check({[model.name]: reply})).codes, ["capabilities_unconfirmed"]);
  }
});

test("the runtime digest covers modules, relative links and binary contents, independently of timestamps", t => {
  const dir = directory(t);
  for (const item of ["apps", "node_modules", "scripts", "workers"]) mkdirSync(path.join(dir, item));
  writeFileSync(path.join(dir, "package.json"), "{}");
  const module = path.join(dir, "workers/data_policy.py");
  writeFileSync(module, "x");
  const hash = runtimeDigest(dir);
  writeFileSync(module, "x");
  assert.equal(runtimeDigest(dir), hash);
  writeFileSync(module, "y");
  assert.notEqual(runtimeDigest(dir), hash);
  rmSync(module);
  assert.notEqual(runtimeDigest(dir), hash);
  symlinkSync("../package.json", module);
  assert.notEqual(runtimeDigest(dir), hash);
});
