
// Appended to the office fixture by test-compose-ha-recovery.mjs and run
// inside a disposable coordinator. No external worker participates.
import assert from "node:assert/strict";
import { AgatStore as Store } from "./apps/coordinator/dist/database.js";
import { existsSync } from "node:fs";
const [action, schema, expected] = process.argv.slice(2);
const env = process.env;
assert.equal(env.AGAT_STATE_STORE_DRIVER, "postgresql");
assert.ok(env.AGAT_ADMIN_TOKEN?.startsWith("snapshot-test-"));
const api = async (path, project = "default") => fetch("http://127.0.0.1:8787/api/v1/" + path, {
  headers: { "x-agat-admin-token": env.AGAT_ADMIN_TOKEN, "x-agat-project-id": project },
  signal: AbortSignal.timeout(10_000), redirect: "error",
});
const health = await (await api("health")).json();
assert.equal(health.stateStore.schemaVersion, Number(schema));
const store = new Store(":postgresql:", {
  stateStoreDriver: "postgresql", artifactStoreDriver: "postgresql",
  postgresSchemaMode: "runtime", coordinatorInstanceId: "drill-" + randomUUID(), seedDemo: false,
  artifactsDir: env.AGAT_ARTIFACTS_DIR, credentialsKey: env.AGAT_CREDENTIALS_KEY, region: "local", residencyDomain: "local",
  postgres: { systemUrl: env.AGAT_POSTGRES_URL, tenantUrl: env.AGAT_POSTGRES_TENANT_URL,
    roleMode: "runtime", applicationName: "restore-drill", poolMax: 1, connectTimeoutMs: 5000,
    idleTimeoutMs: 30000, statementTimeoutMs: 30000, sslMode: "disable" },
});
const sha = value => createHash("sha256").update(value).digest("hex");
try {
  const secondary = "restore-check";
  if (action === "seed") {
    assert.equal(store.listProjects().length, 1);
    store.createProject({ id: secondary, name: "Restore drill" });
    const credential = store.createCredential({ name: "Synthetic", type: "api_key",
      data: { apiKey: randomUUID() }, scope: { kind: "mcp", serverNamespaces: ["drill"], toolPatterns: ["read"],
        risks: ["read"], allowCatalog: false, expiresAt: null } });
    store.createMcpServer({ name: "Local fixture", namespace: "drill", endpoint: "https://drill.invalid/mcp",
      credentialId: credential.id, enabled: false, defaultPolicy: "approval" });
    const { runId } = completedOfficeReport(store);
    store.db.prepare(`UPDATE audit_export_outbox SET attempts = 2, last_failure_code = 'test.retry'
      WHERE event_id = (SELECT min(id) FROM events WHERE run_id = ?)`).run(runId);
  }
  const projects = store.listProjects().map(p => [p.id, p.name]).sort();
  assert.equal(projects.length, 2);
  const [credential] = store.listCredentials();
  const [binding] = store.listMcpServers();
  assert.ok(credential && binding && binding.credentialId === credential.id);
  if (action === "upgraded") {
    store.createCredential({ name: "After update", type: "api_key", data: { apiKey: randomUUID() } }, secondary);
  }
  let checkpoint = null;
  {
    // Seed only the storage contract. No active workers or model calls.
    const state = JSON.stringify({output: "synthetic restored result"});
    if (action === "seed") {
      assert.equal(store.db.prepare("SELECT 1 FROM stage_checkpoints").get(), undefined);
      const queued = store.createRun({name: "Recovery", input: "test", agentIds: ["collector"], approvalRequired: false});
      const stage = store.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(queued.id);
      store.db.prepare("UPDATE stages SET attempt = 1 WHERE id = ?").run(stage.id);
      store.db.prepare(`INSERT INTO stage_checkpoints(stage_id, format_version, binding_sha256, revision, source_attempt,
        source_lease_id, state_json, state_sha256, updated_at) VALUES (?, 1, ?, 1, 1, ?, ?, ?, ?)`)
        .run(stage.id, sha(stage.id), randomUUID(), state, sha(state), new Date().toISOString());
    }
    const entries = store.db.prepare(`SELECT c.* FROM stage_checkpoints c JOIN stages s ON c.stage_id = s.id
      WHERE s.status = 'queued' AND s.attempt = c.source_attempt ORDER BY c.stage_id`).all();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].state_json, state);
    assert.equal(entries[0].state_sha256, sha(state));
    assert.equal(entries[0].binding_sha256, sha(entries[0].stage_id));
    checkpoint = sha(JSON.stringify(entries[0]));
  }
  let intent = null;
  if (schema === "44") {
    if (action === "upgraded") {
      assert.equal(store.db.prepare("SELECT 1 FROM process_intent_commands").get(), undefined);
      const completed = store.db.prepare(`
        SELECT pi.id AS instance, pi.run_id, s.id AS stage FROM process_instances pi JOIN stages s ON pi.run_id = s.run_id
        WHERE pi.status = 'completed' ORDER BY s.position LIMIT 1`).get();
      const at = new Date().toISOString();
      store.db.prepare(`INSERT INTO process_intent_commands(instance_id, command_id, stage_id, run_id, actor_subject,
        request_sha256, kind, expected_revision, status, reason, created_at, decided_at)
        VALUES (?, ?, ?, ?, 'operator', ?, 'pause', 0, 'rejected', 'terminal', ?, ?)`)
        .run(completed.instance, randomUUID(), completed.stage, completed.run_id, sha(completed.stage), at, at);
    }
    const commands = store.db.prepare("SELECT * FROM process_intent_commands").all();
    assert.equal(commands.length, 1);
    assert.equal(commands[0].reason, "terminal");
    intent = sha(JSON.stringify(commands[0]));
  } else {
    assert.equal(store.db.prepare("SELECT to_regclass('public.process_intent_commands') AS name").get().name, null);
  }
  const afterUpdate = store.listCredentials(secondary);
  assert.deepEqual(afterUpdate.map(c => c.name), schema === "44" ? ["After update"] : []);
  const content = store.credentialData(credential.id, "default")?.data.apiKey;
  assert.ok(content && content.length === 36, "Не сохранился учебный ключ");
  const rows = store.db.prepare("SELECT id, run_id, sha256, relative_path, storage_backend FROM artifacts WHERE kind = 'process_artifact'").all();
  assert.equal(rows.length, 1);
  const artifact = rows[0];
  assert.equal(artifact.storage_backend, "postgresql");
  const run = store.getRun(artifact.run_id);
  assert.equal(run.status, "completed");
  assert.ok(run.stages.some(s => s.kind === "approval" && s.status === "completed"));
  const events = store.db.prepare(`
    SELECT e.id, e.type, e.message, e.created_at, e.data_json, e.project_id, a.event_id, a.status,
           a.attempts, a.last_failure_code, a.project_id AS delivery_project
    FROM events e LEFT JOIN audit_export_outbox a ON e.id = a.event_id WHERE e.run_id = ? ORDER BY e.id
  `).all(artifact.run_id);
  assert.ok(events.length > 0 && events.every(e => e.id === e.event_id && e.status === "pending"
    && e.project_id === e.delivery_project));
  assert.equal(events.filter(e => e.attempts === 2 && e.last_failure_code === "test.retry").length, 1);
  if (action === "restored") assert.ok(!existsSync("/data/artifacts/" + artifact.relative_path), "Восстановление требует нового кеша");
  const path = "artifacts/" + artifact.id + "/download";
  const response = await api(path);
  assert.equal(response.status, 200);
  const payload = Buffer.from(await response.arrayBuffer());
  assert.equal(sha(payload), artifact.sha256);
  assert.match(payload.toString("utf8"), /обращений/);
  assert.ok(existsSync("/data/artifacts/" + artifact.relative_path));
  assert.equal((await api(path, secondary)).status, 404);
  const digest = sha(JSON.stringify({ projects, events, artifact, credential: credential.id, binding: binding.id, key: sha(content) }));
  if (action !== "seed") assert.equal(digest, expected);
  console.log(JSON.stringify({ action, schema: Number(schema), digest, events: events.length, bytes: payload.length,
    checkpoint, intent, marker: afterUpdate[0]?.id ?? null }));
} finally {
  store.close();
}
