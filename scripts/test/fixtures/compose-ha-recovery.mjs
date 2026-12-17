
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
  const afterUpdate = store.listCredentials(secondary);
  assert.deepEqual(afterUpdate.map(c => c.name), schema === "42" ? ["After update"] : []);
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
    marker: afterUpdate[0]?.id ?? null }));
} finally {
  store.close();
}
