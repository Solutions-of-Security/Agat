import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { postgresMigrationPlan } from "../src/postgres-schema-migrator.js";
import { checkedReceipt, prepareCoordinator, prepareMigration, verifyRunningStore } from "../src/compose-admission.js";
import { POSTGRES_SCHEMA_CONTRACT, POSTGRES_SCHEMA_VERSION } from "../src/database.js";

const receipt = { schemaVersion: POSTGRES_SCHEMA_VERSION, contractId: POSTGRES_SCHEMA_CONTRACT, admissionReportSha256: "a".repeat(64) };

test("Compose validates only the exact current release admission before starting the service", () => {
  assert.deepEqual(checkedReceipt(JSON.stringify({ ...receipt, admissionP99Ms: 100 })), receipt);
  for (const malformed of ["", "bad-report", "null", "{}", "[]", JSON.stringify({ ...receipt, schemaVersion: POSTGRES_SCHEMA_VERSION - 1 }),
    JSON.stringify({ ...receipt, schemaVersion: POSTGRES_SCHEMA_VERSION + 1 }), JSON.stringify({ ...receipt, contractId: "other" }),
    JSON.stringify({ ...receipt, admissionReportSha256: "z".repeat(64) })]) {
    assert.throws(() => checkedReceipt(malformed), /PostgreSQL/);
  }
});

test("Compose requires a live PostgreSQL coordinator with the same successful admission receipt", () => {
  const health = { driver: "postgresql", admissionStatus: "passed", schemaVersion: POSTGRES_SCHEMA_VERSION,
    schemaContract: POSTGRES_SCHEMA_CONTRACT, reachable: true, admissionReportSha256: receipt.admissionReportSha256 };
  verifyRunningStore(receipt, health);
  assert.throws(() => verifyRunningStore(receipt, undefined));
  for (const changed of [{ driver: "sqlite" }, { admissionStatus: "pending" }, { schemaVersion: POSTGRES_SCHEMA_VERSION - 1 },
    { schemaContract: "other" }, { reachable: false }, { admissionReportSha256: "b".repeat(64) }]) {
    assert.throws(() => verifyRunningStore(receipt, { ...health, ...changed }), /подтвердил/);
  }
});

function testEnvironment() {
  const publicKey = () => JSON.stringify({
    test: generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  });
  return {
    AGAT_STATE_STORE_DRIVER: "postgresql",
    AGAT_POSTGRES_URL: "postgresql://agat_system:test@postgres:5432/agat",
    AGAT_POSTGRES_TENANT_URL: "postgresql://agat_tenant:test@postgres:5432/agat",
    AGAT_POSTGRES_MIGRATION_URL: "postgresql://agat_migrator:test@postgres:5432/agat",
    AGAT_WORKER_RELEASE_PUBLIC_KEYS: publicKey(),
    AGAT_WORKER_PROVENANCE_PUBLIC_KEYS: publicKey(),
    AGAT_WORKER_RUNTIME_ATTESTATION_PUBLIC_KEYS: publicKey(),
  };
}

test("Prepare validates identity, worker trust and the SQLite volume even on a PostgreSQL update", t => {
  const env = process.env;
  const dir = mkdtempSync(path.join(tmpdir(), "agat-compose-"));
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
  process.env = { ...testEnvironment(), AGAT_DB_PATH: path.join(dir, "agat.db") };
  const config = loadConfig();
  prepareCoordinator(config);
  assert.throws(() => prepareCoordinator({ ...config, authMode: "local" }), /Локальный вход/);
  assert.throws(() => prepareCoordinator({ ...config, deploymentProfile: "production-ha" }), /индивидуальной/);
  assert.throws(() => prepareCoordinator({ ...config, workerReleasePublicKeys: { test: "bad" } }), /public key/);
  assert.throws(() => prepareCoordinator({ ...config, workerProvenancePublicKeys: config.workerReleasePublicKeys }), /trust roots/);
  assert.throws(() => prepareCoordinator({ ...config, workerRuntimeAttestationProviders: ["?#"] }), /provider/);
  writeFileSync(config.dbPath, "SQLite");
  assert.throws(() => prepareCoordinator(config), /SQLite/);
});

test("Prepare migration checks both role URLs and admission settings without a database connection", t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = testEnvironment();
  postgresMigrationPlan();
  process.env.AGAT_POSTGRES_ADMISSION_DURATION_MS = "1";
  assert.throws(() => postgresMigrationPlan(), /AGAT_POSTGRES_ADMISSION_DURATION_MS/);
  process.env.AGAT_POSTGRES_MIGRATION_URL = process.env.AGAT_POSTGRES_URL;
  assert.throws(() => postgresMigrationPlan(), /roles должны различаться/);
});

test("Compose never migrates a different database even if all three URLs agree", t => {
  const env = process.env;
  const dir = mkdtempSync(path.join(tmpdir(), "agat-compose-"));
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
  const local = { ...testEnvironment(), AGAT_DB_PATH: path.join(dir, "agat.db") };
  process.env = local;
  prepareMigration();
  for (const endpoint of ["remote.invalid:5432/agat", "postgres:5432/other", "postgres:5444/agat", "postgres:5432/agat?host=other"]) {
    process.env = Object.fromEntries(Object.entries(local).map(([k, v]) => [k, v.replace("postgres:5432/agat", endpoint)]));
    assert.throws(() => prepareMigration(), /локального Compose/);
    assert.throws(() => prepareCoordinator(), /локального Compose/);
  }
  process.env = { ...local, AGAT_POSTGRES_MIGRATION_URL: local.AGAT_POSTGRES_MIGRATION_URL.replace("agat_migrator", "other") };
  assert.throws(() => prepareMigration(), /роль agat_migrator/);
});
