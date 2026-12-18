import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { localEndpoint, snapshot } from "./compose-ha-snapshot.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const previous = "aab9ba8a10f8a8b7880f65156087152660cef20b";
const secret = () => randomBytes(32).toString("hex");
const keys = () => JSON.stringify({ drill: generateKeyPairSync("ed25519").publicKey.export({type: "spki", format: "pem"}) });
const project = "agat-drill-" + secret().slice(0, 16);
const tag = project + ":previous";
const services = ["compose", "--profile", "ha"];
const defaults = { AGAT_STATE_STORE_DRIVER: "postgresql", AGAT_HTTP_PORT: "0", AGAT_POSTGRES_PORT: "0",
  AGAT_ADMIN_TOKEN: "snapshot-test-" + secret(), AGAT_ENROLLMENT_TOKEN: secret(), AGAT_CREDENTIALS_KEY: secret(),
  AGAT_WORKER_RELEASE_PUBLIC_KEYS: keys(), AGAT_WORKER_PROVENANCE_PUBLIC_KEYS: keys(),
  AGAT_WORKER_RUNTIME_ATTESTATION_PUBLIC_KEYS: keys(), AGAT_POSTGRES_ADMIN_PASSWORD: secret(),
  COMPOSE_DISABLE_ENV_FILE: "true", COMPOSE_PROGRESS: "plain" };
for (const [key, role] of [["SYSTEM", "system"], ["TENANT", "tenant"], ["MIGRATION", "migrator"]]) {
  const pass = secret();
  defaults["AGAT_POSTGRES_" + key + "_PASSWORD"] = pass;
  defaults["AGAT_POSTGRES_" + (key === "SYSTEM" ? "" : key + "_") + "URL"] =
    "postgresql://agat_" + role + ":" + pass + "@postgres:5432/agat";
}
for (const key of ["PATH", "HOME", "TMPDIR", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"]) {
  if (process.env[key]) defaults[key] = process.env[key];
}
const run = (program, args, { cwd = root, env = defaults, input } = {}) => {
  const result = spawnSync(program, args, { cwd, env, input, encoding: "utf8", maxBuffer: 16 * 1024 ** 2 });
  if (result.status !== 0) {
    // Never forward unfiltered container environments or arbitrary application logs.
    const tail = (result.stderr ?? "").split("\n").filter(line => /^\s*at |^AssertionError|^Error:|^failed to solve:/.test(line));
    const detail = tail.filter(line => !Object.values(env).some(v => v.length > 8 && line.includes(v)))
      .slice(-5).join("\n").slice(0, 600);
    throw new Error(program + " " + args[0] + " failed (" + (result.error?.code ?? result.status) + ")\n" + detail);
  }
  return result.stdout.trim();
};
const docker = (...args) => run("docker", args);
defaults.DOCKER_HOST = localEndpoint(args => docker(...args), defaults);
delete defaults.DOCKER_CONTEXT;
const take = args => snapshot(args, undefined, defaults);
for (const resource of ["container", "volume", "network"]) {
  assert.equal(docker(resource, "ls", ...(resource === "container" ? ["-a"] : []), "-q", "--filter", "name=" + project), "");
}
const dir = mkdtempSync(join(tmpdir(), "agat-drill-"));
const old = join(dir, "previous");
const overlay = join(dir, "keys.yml");
const override = `services:
  coordinator:
    environment:
      AGAT_REQUIRE_SIGNED_WORKER_RELEASES: "true"
      AGAT_WORKER_RELEASE_PUBLIC_KEYS: \${AGAT_WORKER_RELEASE_PUBLIC_KEYS:?}
      AGAT_WORKER_PROVENANCE_PUBLIC_KEYS: \${AGAT_WORKER_PROVENANCE_PUBLIC_KEYS:?}
      AGAT_WORKER_RUNTIME_ATTESTATION_PUBLIC_KEYS: \${AGAT_WORKER_RUNTIME_ATTESTATION_PUBLIC_KEYS:?}`;
const assigned = new Map();
const options = (name, cwd, extra) => ({cwd, env: {...defaults, COMPOSE_PROJECT_NAME: name,
  COMPOSE_FILE: [join(cwd, "docker-compose.yml"), extra].filter(Boolean).join(delimiter)}});
const compose = (opt, ...args) => run("docker", [...services, ...args], opt);
const probe = (opt, action, schema, expected = "") => {
  const fixture = readFileSync(join(root, "apps/coordinator/test/business-report-office-fixtures.ts"), "utf8")
    .replaceAll("../src/", "./apps/coordinator/dist/");
  const input = fixture + "\n" + readFileSync(join(root, "scripts/test/fixtures/compose-ha-recovery.mjs"), "utf8");
  const payload = run("docker", [...services, "exec", "-T", "coordinator", "node", "--input-type=module-typescript",
    "-", action, String(schema), expected], { ...opt, input });
  const result = JSON.parse(payload.split("\n").at(-1));
  assert.equal(result.schema, schema);
  assert.equal(result.action, action);
  console.log(JSON.stringify(result));
  return result;
};
const up = (opt, name) => compose(opt, "up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "150", name);
const verify = (opt, schema) => {
  const input = readFileSync(join(root, "scripts/compose-ha-verify.sql"), "utf8");
  const result = run("docker", [...services, "exec", "-T", "postgres", "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
    "-U", "postgres", "-d", "agat"], { ...opt, input });
  const inventory = JSON.parse(result);
  assert.equal(inventory.schema, schema);
  assert.ok(inventory.artifacts >= 1 && inventory.bytes > 0);
  return inventory;
};
const copy = (opt, schema) => {
  compose(opt, "stop", "coordinator");
  const inventory = verify(opt, schema);
  compose(opt, "stop", "-t", "120", "postgres");
  const path = join(dir, "schema-" + schema);
  const receipt = take(["backup", project, path]);
  console.log(JSON.stringify({ inventory, ...receipt }));
  return { path, inventory, ...receipt };
};
let tagged = false, failure;
try {
  const archive = join(dir, "previous.tar");
  run("git", ["archive", previous, "--prefix=previous/", "--output=" + archive]);
  run("tar", ["-xf", archive, "-C", dir]);
  writeFileSync(overlay, override);
  const start = options(project, old, overlay), current = options(project, root);
  assigned.set(project, start);
  console.log("Preparing PostgreSQL and coordinator at " + previous);
  compose(start, "build", "coordinator", "postgres-migrate");
  compose(start, "up", "-d", "--wait", "--wait-timeout", "150", "postgres");
  for (const name of ["postgres-role-bootstrap", "postgres-migrate"]) {
    compose(start, "run", "-T", "--rm", "--no-deps", name);
  }
  up(start, "coordinator");
  const seed = probe(start, "seed", 44);
  assert.throws(() => take(["backup", project, join(dir, "busy")]), /остановите/);
  const before = copy(start, 44);
  docker("image", "tag", before.coordinatorImage, tag);
  tagged = true;

  console.log("Upgrading through compose-ha-up.sh");
  assigned.set(project, current);
  run("bash", ["scripts/compose-ha-up.sh"], current);
  const updated = probe(current, "upgraded", 45, seed.digest);
  assert.ok(updated.marker);
  assert.match(seed.checkpoint, /^[0-9a-f]{64}$/);
  assert.equal(updated.checkpoint, seed.checkpoint);
  assert.match(seed.intent, /^[0-9a-f]{64}$/);
  assert.equal(updated.intent, seed.intent);
  assert.equal(seed.history, null);
  assert.match(updated.history, /^[0-9a-f]{64}$/);
  compose(current, "stop", "coordinator");
  const rollback = join(dir, "rollback.yml");
  writeFileSync(rollback, override + "\n    image: " + tag + "\n");
  compose(options(project, root, rollback), "run", "-T", "--rm", "--no-deps", "--pull", "never",
    "coordinator", "node", "--input-type=module", "-e", `
      import { spawnSync } from "node:child_process";
      const result = spawnSync("node", ["apps/coordinator/dist/server.js"], { timeout: 15_000, encoding: "utf8" });
      if (!result.status || !result.stderr.includes("PostgreSQL schema v45 новее поддерживаемой версии")) process.exit(1);
      console.log("Schema mismatch rejected");
    `);
  const after = copy(current, 45);
  for (const [schema, manifest] of [[45, after], [44, before]]) {
    const restored = take(["restore", manifest.path, manifest.manifestSha256]);
    assert.match(restored.project, /^agat-restore-[0-9a-f]{16}$/);
    const config = join(dir, "restored-" + schema + ".yml");
    const documented = readFileSync(join(root, "docs/compose-ha-recovery.md"), "utf8").split("```yaml\n")[1]?.split("```")[0];
    assert.ok(documented, "Missing recovery override");
    writeFileSync(config, documented);
    const target = options(restored.project, schema === 44 ? old : root, config);
    target.env.RECOVERY_IMAGE = schema === 44 ? tag : project + "-coordinator:latest";
    assigned.set(restored.project, target);
    up(target, "postgres");
    assert.equal(docker("network", "inspect", "--format", "{{.Internal}}", restored.project + "_default"), "true");
    assert.deepEqual(verify(target, schema), manifest.inventory);
    up(target, "coordinator");
    const cid = compose(target, "ps", "-q", "coordinator");
    assert.equal(docker("inspect", "--format", "{{.Image}}", cid), manifest.coordinatorImage);
    const outcome = probe(target, "restored", schema, seed.digest);
    assert.equal(outcome.marker, schema === 44 ? null : updated.marker);
    assert.equal(outcome.checkpoint, seed.checkpoint);
    assert.equal(outcome.intent, seed.intent);
    assert.equal(outcome.history, schema === 44 ? null : updated.history);
    compose(target, "stop", "coordinator");
    compose(target, "stop", "postgres");
  }
} catch (error) {
  failure = error;
} finally {
  const cleanup = [];
  for (const [name, opt] of [...assigned].reverse()) {
    try {
      assert.equal(name, opt.env.COMPOSE_PROJECT_NAME);
      compose(opt, "down", "--volumes", ...(name === project ? ["--rmi", "local"] : []));
    } catch {
      cleanup.push(name);
    }
  }
  if (tagged) {
    try {
      if (docker("image", "ls", "-q", "--filter", "reference=" + tag)) docker("image", "rm", tag);
    } catch { cleanup.push(tag); }
  }
  if (cleanup.length) {
    const message = "Проверьте ресурсы стенда " + cleanup.join(", ") + " и " + dir;
    throw new Error(message, { cause: failure });
  }
  rmSync(dir, {recursive: true, force: true});
}
if (failure) throw failure;
console.log("Cold restore and rollback passed.");
