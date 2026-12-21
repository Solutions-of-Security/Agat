import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import pg, { type ClientConfig } from "pg";

import {
  AgatStore,
  POSTGRES_SCHEMA_CONTRACT,
  POSTGRES_SCHEMA_VERSION,
} from "./database.js";
import {
  postgresAdmissionOptionsFromEnv,
  runPostgresAdmission,
} from "./postgres-admission.js";
import type { PostgresDatabaseOptions } from "./postgres-database.js";
import { POSTGRES_CELL_MARKER, REGION_LOSS_LOCK_ID, validatePostgresCell } from "./postgres-cell.js";

const POSTGRES_RELEASE_GATE_LOCK_ID = 867_530_904;

interface SchemaMigrationEnvironment {
  migrationUrl: string;
  runtimeUrl: string;
  tenantUrl: string;
  runtimeRole: string;
  region: string;
  residencyDomain: string;
  regionLossDrActivationId: string;
  regionLossDrWriteEpoch: number;
  recoveryBucket: string | null;
  migrationDatabase: PostgresDatabaseOptions;
  runtimeDatabase: PostgresDatabaseOptions;
  directSsl: ClientConfig["ssl"];
}

function role(url: URL, field: string): string {
  const value = decodeURIComponent(url.username);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error(`${field} должен быть lowercase PostgreSQL role`);
  return value;
}

function integer(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Некорректное bounded integer: ${value ?? fallback}`);
  }
  return parsed;
}

function file(pathname: string | undefined): string {
  return pathname ? fs.readFileSync(path.resolve(pathname), "utf8") : "";
}

function environment(): SchemaMigrationEnvironment {
  const migrationUrl = process.env.AGAT_POSTGRES_MIGRATION_URL
    ?? process.env.AGAT_MIGRATION_POSTGRES_URL
    ?? "";
  const runtimeUrl = process.env.AGAT_POSTGRES_URL ?? "";
  const tenantUrl = process.env.AGAT_POSTGRES_TENANT_URL ?? "";
  if (!migrationUrl || !runtimeUrl || !tenantUrl) {
    throw new Error("Нужны AGAT_POSTGRES_MIGRATION_URL, AGAT_POSTGRES_URL и AGAT_POSTGRES_TENANT_URL");
  }
  let migration: URL;
  let runtime: URL;
  let tenant: URL;
  try {
    migration = new URL(migrationUrl);
    runtime = new URL(runtimeUrl);
    tenant = new URL(tenantUrl);
  } catch {
    throw new Error("PostgreSQL migration/runtime/tenant URL некорректен");
  }
  for (const url of [migration, runtime, tenant]) {
    if (!url.password || (url.protocol !== "postgres:" && url.protocol !== "postgresql:")) {
      throw new Error("PostgreSQL roles требуют password credential и postgresql:// URL");
    }
    if (url.hostname !== migration.hostname || url.port !== migration.port || url.pathname !== migration.pathname) {
      throw new Error("PostgreSQL migration/runtime/tenant URLs должны указывать на одну database");
    }
  }
  const roles = [role(migration, "Migration role"), role(runtime, "Runtime role"), role(tenant, "Tenant role")];
  if (new Set(roles).size !== 3) throw new Error("PostgreSQL migration/runtime/tenant roles должны различаться");

  const sslMode = process.env.AGAT_POSTGRES_SSL_MODE ?? "disable";
  if (sslMode !== "disable" && sslMode !== "require" && sslMode !== "verify-full") {
    throw new Error("AGAT_POSTGRES_SSL_MODE: disable, require или verify-full");
  }
  const sslCa = file(process.env.AGAT_POSTGRES_CA_CERT_PATH);
  const sslCert = file(process.env.AGAT_POSTGRES_CLIENT_CERT_PATH);
  const sslKey = file(process.env.AGAT_POSTGRES_CLIENT_KEY_PATH);
  if (Boolean(sslCert) !== Boolean(sslKey)) throw new Error("PostgreSQL client certificate и key задаются вместе");
  const regionLossDrActivationId = process.env.AGAT_REGION_LOSS_DR_ACTIVATION_ID?.trim() ?? "";
  const recoveryBucket = regionLossDrActivationId && process.env.AGAT_ARTIFACT_STORE_DRIVER?.trim().toLowerCase() === "s3"
    ? process.env.AGAT_ARTIFACT_S3_BUCKET?.trim() || null : null;
  if (recoveryBucket && (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(recoveryBucket) || recoveryBucket.includes(".."))) {
    throw new Error("Некорректное имя целевой корзины S3");
  }
  const common = {
    tenantUrl,
    applicationName: "agat-postgres-schema-v25",
    poolMax: 1,
    connectTimeoutMs: integer(process.env.AGAT_POSTGRES_CONNECT_TIMEOUT_MS, 5_000, 500, 60_000),
    idleTimeoutMs: integer(process.env.AGAT_POSTGRES_IDLE_TIMEOUT_MS, 30_000, 1_000, 600_000),
    statementTimeoutMs: integer(process.env.AGAT_POSTGRES_MIGRATION_STATEMENT_TIMEOUT_MS, 600_000, 1_000, 3_600_000),
    sslMode,
    sslCa,
    sslCert,
    sslKey,
  } as const;
  return {
    migrationUrl,
    runtimeUrl,
    tenantUrl,
    runtimeRole: roles[1]!,
    region: process.env.AGAT_REGION ?? "local",
    residencyDomain: process.env.AGAT_RESIDENCY_DOMAIN ?? process.env.AGAT_REGION ?? "local",
    regionLossDrActivationId,
    recoveryBucket,
    regionLossDrWriteEpoch: integer(process.env.AGAT_REGION_LOSS_DR_WRITE_EPOCH, 1, 1, 1_000_000_000),
    migrationDatabase: { ...common, systemUrl: migrationUrl, roleMode: "migration" },
    runtimeDatabase: { ...common, systemUrl: runtimeUrl, roleMode: "runtime", statementTimeoutMs: 30_000 },
    directSsl: sslMode === "disable" ? false : {
      rejectUnauthorized: sslMode === "verify-full",
      ...(sslCa ? { ca: sslCa } : {}),
      ...(sslCert ? { cert: sslCert, key: sslKey } : {}),
    },
  };
}

// The release gate covers other migrations, while the activation gate
// keeps the region and write epoch fixed through both admission checks.
async function checkCellBeforeMigration(connection: pg.Client, config: SchemaMigrationEnvironment): Promise<void> {
  const lock = await connection.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_lock($1) AS acquired", [REGION_LOSS_LOCK_ID],
  );
  if (!lock.rows[0]?.acquired) throw new Error("Нельзя обновлять схему во время region-loss DR activation");
  const presence = await connection.query<{ marker: boolean; ledger: boolean; versions: boolean }>(`
    SELECT to_regclass(format('%I.%I', current_schema(), 'agat_cell_runtime')) IS NOT NULL AS marker,
      to_regclass(format('%I.%I', current_schema(), 'region_loss_dr_activations')) IS NOT NULL AS ledger,
      to_regclass(format('%I.%I', current_schema(), 'agat_schema_migrations')) IS NOT NULL AS versions
  `);
  const tables = presence.rows[0];
  if (!tables || tables.marker !== tables.ledger) throw new Error("PostgreSQL cell runtime marker или журнал отсутствует");
  if (!tables.marker) {
    // Schema 24 introduced the marker and ledger together. Do not recreate
    // a recovered cell as a primary if both identity tables were lost.
    if (tables.versions && (await connection.query(
      "SELECT 1 FROM agat_schema_migrations WHERE version >= 24 LIMIT 1",
    )).rowCount) throw new Error("PostgreSQL cell runtime marker и журнал отсутствуют после обновления");
    if (config.regionLossDrActivationId || config.regionLossDrWriteEpoch !== 1) {
      throw new Error("Нет исходного маркера для этого восстановления PostgreSQL");
    }
    return;
  }
  const marker = await connection.query(POSTGRES_CELL_MARKER);
  validatePostgresCell(marker.rows[0], config);
}

async function acquireMigrationGate(config: SchemaMigrationEnvironment): Promise<pg.Client> {
  const connection = new pg.Client({
    connectionString: config.migrationUrl,
    application_name: "agat-schema-active-replica-preflight",
    ssl: config.directSsl,
  });
  await connection.connect();
  try {
    await connection.query("SELECT pg_advisory_lock($1)", [POSTGRES_RELEASE_GATE_LOCK_ID]);
    const presence = await connection.query<{ present: boolean }>(`
      SELECT to_regclass(format('%I.%I', current_schema(), 'coordinator_replicas')) IS NOT NULL AS present
    `);
    if (presence.rows[0]?.present) {
      const active = await connection.query<{ count: string }>(`
        SELECT COUNT(*)::text AS count FROM coordinator_replicas
        WHERE status = 'ready' AND last_seen::timestamptz >= CURRENT_TIMESTAMP - INTERVAL '3 minutes'
      `);
      if (Number(active.rows[0]?.count ?? 0) > 0) {
        throw new Error("Schema migration запрещена при active coordinator replicas; scale runtime to zero");
      }
    }
    await checkCellBeforeMigration(connection, config);
    return connection;
  } catch (error) {
    await connection.end();
    throw error;
  }
}

function validateRuntime(config: SchemaMigrationEnvironment, requireAdmission: boolean): void {
  const store = new AgatStore(":postgresql:", {
    stateStoreDriver: "postgresql",
    postgres: config.runtimeDatabase,
    postgresSchemaMode: "runtime",
    postgresRuntimeRole: config.runtimeRole,
    schemaOnly: true,
    requirePostgresAdmission: requireAdmission,
    region: config.region,
    residencyDomain: config.residencyDomain,
    regionLossDrActivationId: config.regionLossDrActivationId,
    regionLossDrWriteEpoch: config.regionLossDrWriteEpoch,
    ...(config.recoveryBucket && {
      artifactStoreDriver: "s3" as const,
      schemaOnlyS3Bucket: config.recoveryBucket,
    }),
    coordinatorInstanceId: "schema-runtime-validation",
  });
  store.close();
}

async function markAdmissionPassed(connection: pg.Client, reportSha256: string): Promise<void> {
  try {
    await connection.query("BEGIN");
    await connection.query("SELECT pg_advisory_xact_lock($1)", [867_530_901]);
    const updated = await connection.query(`
      UPDATE agat_schema_migrations SET
        admission_status = 'passed',
        admission_report_sha256 = $1,
        admission_checked_at = CURRENT_TIMESTAMP::text
      WHERE version = $2 AND contract_id = $3
    `, [reportSha256, POSTGRES_SCHEMA_VERSION, POSTGRES_SCHEMA_CONTRACT]);
    if (updated.rowCount !== 1) throw new Error("Schema admission marker не найден");
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export function postgresMigrationPlan() {
  return { config: environment(), options: postgresAdmissionOptionsFromEnv() };
}

export async function migratePostgresSchemaAndAdmit(): Promise<{
  schemaVersion: number;
  contractId: string;
  admissionReportSha256: string;
  admissionOperations: number;
  admissionP99Ms: number;
}> {
  const { config, options } = postgresMigrationPlan();
  const gate = await acquireMigrationGate(config);
  try {
    const migrator = new AgatStore(":postgresql:", {
      stateStoreDriver: "postgresql",
      postgres: config.migrationDatabase,
      postgresSchemaMode: "migration",
      postgresRuntimeRole: config.runtimeRole,
      schemaOnly: true,
      requirePostgresAdmission: false,
      region: config.region,
      residencyDomain: config.residencyDomain,
      regionLossDrActivationId: config.regionLossDrActivationId,
      regionLossDrWriteEpoch: config.regionLossDrWriteEpoch,
      coordinatorInstanceId: "schema-migration-v25",
    });
    migrator.close();

    validateRuntime(config, false);
    const admission = await runPostgresAdmission(options);
    if (!admission.success) {
      throw new Error(`PostgreSQL connection admission failed: ${admission.reportSha256}`);
    }
    await markAdmissionPassed(gate, admission.reportSha256);
    validateRuntime(config, true);
    return {
      schemaVersion: POSTGRES_SCHEMA_VERSION,
      contractId: POSTGRES_SCHEMA_CONTRACT,
      admissionReportSha256: admission.reportSha256,
      admissionOperations: admission.load.operations,
      admissionP99Ms: admission.load.p99Ms,
    };
  } finally {
    await gate.query("SELECT pg_advisory_unlock($1)", [REGION_LOSS_LOCK_ID]).catch(() => undefined);
    await gate.query("SELECT pg_advisory_unlock($1)", [POSTGRES_RELEASE_GATE_LOCK_ID]).catch(() => undefined);
    await gate.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  process.stdout.write(`${JSON.stringify(await migratePostgresSchemaAndAdmit())}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "PostgreSQL schema migration failed"}\n`);
    process.exitCode = 1;
  });
}
