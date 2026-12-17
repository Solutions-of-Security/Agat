import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localEndpoint, snapshot } from "../compose-ha-snapshot.mjs";

const image = "sha256:" + "a".repeat(64), app = "sha256:" + "b".repeat(64);
const volume = "local_agat-postgres-data", data = "/var/lib/postgresql/data";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

function lab(t) {
  const root = mkdtempSync(join(tmpdir(), "agat-restore-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, "snapshot");
  const state = {
    containers: {
      postgres: { Id: "p", Image: image, State: {Status: "exited", FinishedAt: "1"},
        Mounts: [{Type: "volume", Name: volume, Destination: data}], Config: { Env: ["PGDATA=" + data + "/pgdata"] } },
      coordinator: { Id: "a", Image: app, State: {Status: "exited", FinishedAt: "1"}, Config: { Env: [
        "AGAT_STATE_STORE_DRIVER=postgresql", "AGAT_POSTGRES_URL=postgresql://agat_system:test@postgres:5432/agat",
        "AGAT_POSTGRES_TENANT_URL=postgresql://agat_tenant:test@postgres:5432/agat", "AGAT_ADMIN_TOKEN=private",
      ] } },
    },
    labels: {"com.docker.compose.project":"local", "com.docker.compose.volume":"agat-postgres-data"},
    calls: [], image,
  };
  function run(args, io = {}) {
    state.calls.push(args);
    const first = args[0], second = args[1], last = args.at(-1);
    if (first === "context") return "unix:///run/docker.sock";
    assert.equal(io.host, "unix:///run/docker.sock");
    if (first === "image") return state.image;
    if (first === "ps") {
      if (last.endsWith("service=coordinator")) return "a".repeat(12);
      if (last.endsWith("service=postgres")) return "b".repeat(12);
      return state.busy ? "in-use" : "";
    }
    if (first === "container") return JSON.stringify([last.startsWith("a") ? state.containers.coordinator : state.containers.postgres]);
    if (first === "volume" && second === "inspect") {
      return JSON.stringify([{ Name: last, Driver: "local", Labels: last === volume ? state.labels : state.fresh,
        Options: state.options }]);
    }
    if (first === "volume" && second === "create") {
      if (state.uncertain) throw new Error("response lost");
      state.fresh = Object.fromEntries(args.filter(a => a.includes("=")).map(a => a.split("=")));
      if (state.foreign) delete state.fresh["agat.restore"];
      return last;
    }
    if (second === "ls") return state.collision ? "owned" : "";
    if (first === "run") {
      assert.ok(args.includes("--network=none") && args.includes("--read-only") && args.includes("--pull=never"));
      assert.equal(args[args.indexOf("--entrypoint") + 2], image);
      if (last.includes("tar -cf - pgdata | sha256sum")) {
        assert.ok(last.includes("set -o pipefail"));
        return sha(Buffer.alloc(state.truncated ? 2048 : 1024, 9)) + "  -";
      }
      if (io.output) {
        assert.ok(args.some(a => a.includes("src=" + volume) && a.endsWith(",readonly")));
        writeFileSync(io.output, Buffer.alloc(1024, 9));
        if (state.changed) state.containers.postgres.State.FinishedAt = "2";
      } else {
        assert.ok(io.input && args.includes("-i"));
        assert.ok(!args.join(" ").includes(volume));
        assert.equal(sha(readFileSync(io.input)), last);
        if (state.full) throw new Error("disk full");
      }
      return "";
    }
    assert.fail("Unexpected command " + first);
  }
  return { dir, state, backup: () => snapshot(["backup", "local", dir], run, {}),
    restore: digest => snapshot(["restore", dir, digest], run, {}) };
}

test("cold copy is exclusive, private, and restores only into new marked volumes", t => {
  const {dir, state, backup, restore} = lab(t);
  const manifest = backup();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const file of ["manifest.json", "postgres.tar"]) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
  const bytes = readFileSync(join(dir, "manifest.json"));
  assert.equal(sha(bytes), manifest.manifestSha256);
  assert.ok(!bytes.toString().includes("private") && !bytes.toString().includes("postgresql://"));
  assert.throws(backup, /EEXIST/);
  const first = restore(manifest.manifestSha256), second = restore(manifest.manifestSha256);
  assert.notEqual(first.project, second.project);
  assert.match(first.project, /^agat-restore-[a-f0-9]{16}$/);
  assert.equal(first.volume, first.project + "_agat-postgres-data");
  assert.equal(first.coordinatorImage, app);
  assert.equal(state.calls.filter(args => args[1] === "create").length, 2);
});

test("copy rejects busy, external or mixed storage before copying and notices an intervening restart", t => {
  for (const change of [
    state => { state.busy = true; },
    state => { state.containers.coordinator.State.Status = "running"; },
    state => { state.containers.postgres.Image = app; },
    state => { state.options = { type: "nfs" }; },
    state => { state.labels["com.docker.compose.volume"] = "other"; },
    state => { state.containers.postgres.Mounts.push({Destination: data + "/pgdata/pg_wal"}); },
    state => { state.containers.coordinator.Config.Env.push("AGAT_ARTIFACT_STORE_DRIVER=s3"); },
    state => { state.containers.coordinator.Config.Env.push("AGAT_STATE_STORE_DRIVER=sqlite"); },
    state => { state.containers.coordinator.Config.Env.push("AGAT_POSTGRES_URL=postgresql://agat_system:pw@elsewhere:5432/agat"); },
  ]) {
    const { state, backup } = lab(t);
    change(state);
    assert.throws(backup);
    assert.ok(!state.calls.some(c => c[0] === "run"));
  }
  const {dir, state, backup} = lab(t);
  state.changed = true;
  assert.throws(backup, /изменилось/);
  assert.throws(() => statSync(join(dir, "manifest.json")), /ENOENT/);
});

test("reject unpinned manifests, same-length corruption and links before Docker creates any volume", t => {
  const {dir, state, backup, restore} = lab(t);
  const {manifestSha256} = backup();
  const tar = join(dir, "postgres.tar");
  state.calls.length = 0;
  assert.throws(() => restore(""), /см\.|SHA-256/i);
  assert.throws(() => restore("0".repeat(64)), /хеш/);
  state.image = app;
  assert.throws(() => restore(manifestSha256), /образ/);
  writeFileSync(tar, Buffer.alloc(1024, 6));
  assert.throws(() => restore(manifestSha256), /повреждён/);
  rmSync(tar);
  symlinkSync("manifest.json", tar);
  assert.throws(() => restore(manifestSha256), /ELOOP/);
  assert.ok(!state.calls.some(c => c[1] === "create" || c[0] === "run"));
});

test("exclude occupied destinations and never remove a volume after failed restore", t => {
  const {state, backup, restore} = lab(t);
  const {manifestSha256} = backup();
  state.calls.length = 0;
  state.collision = true;
  assert.throws(() => restore(manifestSha256), /новый проект/);
  assert.ok(!state.calls.some(c => c[1] === "create"));
  state.collision = false;
  state.uncertain = true;
  assert.throws(() => restore(manifestSha256), /Проверьте том agat-restore-[a-f0-9]+_agat-postgres-data/);
  state.uncertain = false;
  state.foreign = true;
  assert.throws(() => restore(manifestSha256), /Не запускайте/);
  assert.ok(!state.calls.some(c => c[0] === "run"));
  state.foreign = false;
  state.full = true;
  assert.throws(() => restore(manifestSha256), /Не запускайте/);
  assert.ok(!state.calls.some(c => c.includes("rm")));
});

test("resolve a local socket before accessing a project, including explicit context precedence", () => {
  const local = "unix:///local/docker.sock", remote = "tcp://invalid:1234";
  assert.equal(localEndpoint(() => remote, { DOCKER_HOST: local }), local);
  assert.equal(localEndpoint(() => local, { DOCKER_CONTEXT: "desktop", DOCKER_HOST: remote }), local);
  for (const env of [{}, {DOCKER_CONTEXT: "other", DOCKER_HOST: local}, {DOCKER_HOST: remote}]) {
    for (const mode of ["backup", "restore"]) {
      assert.throws(() => snapshot([mode, "local", "unused"], cmd => {
        assert.equal(cmd[0], "context");
        return remote;
      }, env), /локальный сокет/);
    }
  }
});

test("independent source digest catches aligned truncation and accepts default PostgreSQL port", t => {
  const {dir, state, backup} = lab(t);
  state.containers.coordinator.Config.Env[1] = "AGAT_POSTGRES_URL=postgres://agat_system:test@postgres/agat";
  state.truncated = true;
  assert.throws(backup, /контрольным чтением/);
  assert.throws(() => statSync(join(dir, "manifest.json")), /ENOENT/);
});

test("CLI reached through a symlink cannot silently skip validation", t => {
  const root = mkdtempSync(join(tmpdir(), "agat-socket-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const cli = join(root, "linked.mjs");
  symlinkSync(new URL("../compose-ha-snapshot.mjs", import.meta.url), cli);
  const usage = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /compose-ha-recovery/);
  const run = host => spawnSync(process.execPath, [cli, "socket"], {env: {DOCKER_HOST: host}, encoding: "utf8"});
  assert.equal(run("unix:///tmp/fixture").stdout.trim(), "unix:///tmp/fixture");
  assert.equal(run("tcp://invalid:1234").status, 1);
});
