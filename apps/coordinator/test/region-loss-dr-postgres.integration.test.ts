import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import pg from "pg";

import { AgatStore, POSTGRES_SCHEMA_CONTRACT, POSTGRES_SCHEMA_VERSION } from "../src/database.js";
import type { ArtifactObjectStore } from "../src/artifact-object-store.js";
import { migratePostgresSchemaAndAdmit } from "../src/postgres-schema-migrator.js";
import { REGION_LOSS_LOCK_ID } from "../src/postgres-cell.js";
import {
  applyRegionLossActivation,
  buildRegionLossActivationPlan,
  parseRegionLossDrEvidence,
  parseRegionLossDrPolicy,
  readRegionLossDatabaseSnapshot,
  verifyRegionLossActivation,
} from "../src/region-loss-dr.js";
import { runWithPostgresSystemScope } from "../src/postgres-database.js";
import { sealPostgresEvidence } from "../src/postgres-resilience.js";

const migrationUrl = process.env.AGAT_POSTGRES_MIGRATION_URL ?? "";
const runtimeUrl = process.env.AGAT_POSTGRES_URL ?? "";
const tenantUrl = process.env.AGAT_POSTGRES_TENANT_URL ?? "";
const enabled = Boolean(migrationUrl && runtimeUrl && tenantUrl);
const unusedObjectStore: ArtifactObjectStore = {
  close() {},
  put() { throw new Error("not used"); },
  get() { throw new Error("not used"); },
  head() { throw new Error("not used"); },
  setProtection() { throw new Error("not used"); },
  delete() { throw new Error("not used"); },
  list() { throw new Error("not used"); },
  configureLifecycle() { throw new Error("not used"); },
  inspectBucket() { throw new Error("not used"); },
};

function databaseOptions(applicationName: string) {
  return {
    systemUrl: runtimeUrl,
    tenantUrl,
    roleMode: "runtime" as const,
    applicationName,
    poolMax: 2,
    connectTimeoutMs: 5_000,
    idleTimeoutMs: 5_000,
    statementTimeoutMs: 30_000,
    sslMode: "disable" as const,
  };
}

async function checkReadmission(plan: ReturnType<typeof buildRegionLossActivationPlan>) {
  const reader = new pg.Client({ connectionString: runtimeUrl, ssl: false });
  await reader.connect();
  try {
    const recovery = {
      AGAT_REGION: "eu-central-1",
      AGAT_RESIDENCY_DOMAIN: "eu",
      AGAT_REGION_LOSS_DR_ACTIVATION_ID: plan.activationId,
      AGAT_REGION_LOSS_DR_WRITE_EPOCH: String(plan.targetWriteEpoch),
      AGAT_ARTIFACT_STORE_DRIVER: "s3",
      AGAT_ARTIFACT_S3_BUCKET: plan.targetBucket,
    };
    const admission = async () => (await reader.query(
      "SELECT applied_at, admission_checked_at, admission_status, admission_report_sha256, manifest_sha256 FROM agat_schema_migrations WHERE version = $1",
      [POSTGRES_SCHEMA_VERSION],
    )).rows[0];
    const before = await admission();
    assert.equal(before.admission_status, "passed");
    const saved = process.env;
    try {
      const rejected = async (overrides: NodeJS.ProcessEnv, reason: RegExp) => {
        process.env = { ...saved, ...recovery, ...overrides };
        await assert.rejects(migratePostgresSchemaAndAdmit(), reason);
        assert.deepEqual(await admission(), before);
      };
      await rejected({ AGAT_REGION: "eu-west-1" }, /cell runtime marker/);
      await rejected({ AGAT_RESIDENCY_DOMAIN: "other" }, /cell runtime marker/);
      await rejected({ AGAT_REGION_LOSS_DR_ACTIVATION_ID: "wrong" }, /exact activation ID/);
      await rejected({ AGAT_REGION_LOSS_DR_WRITE_EPOCH: "1" }, /write epoch/);
      await rejected({ AGAT_ARTIFACT_STORE_DRIVER: "postgresql" }, /S3 Artifact Store/);
      await rejected({ AGAT_ARTIFACT_S3_BUCKET: "" }, /S3 Artifact Store/);
      await rejected({ AGAT_ARTIFACT_S3_BUCKET: "agat-eu-primary" }, /object bucket/);
      const primary = { AGAT_REGION_LOSS_DR_ACTIVATION_ID: "", AGAT_REGION_LOSS_DR_WRITE_EPOCH: "1" };
      // Only this disposable fixture uses the migration connection to
      // simulate an incomplete restore. No DDL should run in admission.
      const fixture = new pg.Client({ connectionString: migrationUrl, ssl: false });
      await fixture.connect();
      try {
        await fixture.query("ALTER TABLE agat_cell_runtime RENAME TO old_cell_runtime");
        try {
          await rejected(primary, /marker или журнал отсутствует/);
          await fixture.query("ALTER TABLE region_loss_dr_activations RENAME TO old_dr_activations");
          try {
            await rejected(primary, /marker и журнал отсутствуют/);
          } finally { await fixture.query("ALTER TABLE old_dr_activations RENAME TO region_loss_dr_activations"); }
        } finally { await fixture.query("ALTER TABLE old_cell_runtime RENAME TO agat_cell_runtime"); }
        await fixture.query("UPDATE agat_cell_runtime SET activation_id = NULL, write_epoch = 1 WHERE id = 'current'");
        try {
          await rejected(primary, /Primary cell marker/);
        } finally {
          await fixture.query("UPDATE agat_cell_runtime SET activation_id = $1, write_epoch = $2 WHERE id = 'current'",
            [plan.activationId, plan.targetWriteEpoch]);
        }
      } finally { await fixture.end(); }
      await reader.query("SELECT pg_advisory_lock($1)", [REGION_LOSS_LOCK_ID]);
      try {
        await rejected({}, /во время region-loss DR activation/);
      } finally { await reader.query("SELECT pg_advisory_unlock($1)", [REGION_LOSS_LOCK_ID]); }

      process.env = { ...saved, ...recovery, AGAT_ARTIFACT_STORE_DRIVER: " S3 " };
      delete process.env.AGAT_ARTIFACT_S3_ENDPOINT;
      const admitted = await migratePostgresSchemaAndAdmit();
      assert.equal(admitted.schemaVersion, POSTGRES_SCHEMA_VERSION);
      const after = await admission();
      assert.equal(after.admission_status, "passed");
      assert.equal(after.admission_report_sha256, admitted.admissionReportSha256);
      assert.notEqual(after.admission_checked_at, before.admission_checked_at);
      assert.equal(after.manifest_sha256, before.manifest_sha256);
      assert.equal((await verifyRegionLossActivation(reader, plan)).success, true);
    } finally { process.env = saved; }
  } finally { await reader.end(); }
}

describe("region-loss DR PostgreSQL activation", { skip: !enabled }, () => {
  it("increments the write epoch, relocates the cell atomically and gates runtime startup", async () => {
    await migratePostgresSchemaAndAdmit();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-region-loss-"));
    const source = new AgatStore(":postgresql:", {
      stateStoreDriver: "postgresql",
      postgres: databaseOptions("region-loss-source"),
      postgresSchemaMode: "runtime",
      postgresRuntimeRole: "agat_system",
      coordinatorInstanceId: "source-coordinator",
      region: "eu-west-1",
      residencyDomain: "eu",
      artifactsDir: path.join(root, "artifacts"),
      artifactStoreDriver: "postgresql",
      requireSignedWorkerReleases: false,
    });
    let queuedRunId = "";
    let artifactId = "";
    let nodeId = "";
    try {
      source.updateModelRouterPolicy({ enabled: false });
      source.createProject({
        id: "dr-project",
        name: "DR project",
        homeRegion: "eu-west-1",
        allowedRegions: ["eu-west-1"],
        residencyDomain: "eu",
      });
      const node = source.registerNode({
        enrollmentToken: "test",
        name: "dr-source-node",
        platform: "Linux",
        models: [],
        maxConcurrency: 1,
        region: "eu-west-1",
        residencyDomain: "eu",
      });
      nodeId = node.id;
      const artifactRun = source.createRun({
        name: "Artifact before region loss",
        input: "preserve exact version",
        agentIds: ["collector"],
        approvalRequired: false,
        resultDestination: "artifacts",
      }, "dr-project");
      const lease = source.leaseNext(node.id);
      assert.ok(lease);
      source.completeLease(node.id, lease.leaseId, "complete", [
        { name: "evidence.txt", mediaType: "text/plain", content: "region-loss-artifact" },
      ]);
      const artifact = source.listRunArtifacts(artifactRun.id)[0];
      assert.ok(artifact);
      artifactId = String(artifact.id);
      runWithPostgresSystemScope(() => source.db.prepare(`
        UPDATE artifacts SET storage_backend = 's3', content_blob = NULL,
          object_bucket = 'agat-eu-primary', object_key = 'agat/objects/v1/eu/project/artifact/version',
          object_version_id = 'version-source-1', retention_until = ?, project_id = 'dr-project'
        WHERE id = ?
      `).run(new Date(Date.now() + 86_400_000).toISOString(), artifactId));
      queuedRunId = source.createRun({
        name: "Queued across region loss",
        input: "resume in target",
        agentIds: ["collector"],
        approvalRequired: false,
        resultDestination: "history",
      }, "dr-project").id;
      runWithPostgresSystemScope(() => source.db.prepare(`
        INSERT INTO artifact_storage_outbox(
          id, dedupe_key, artifact_id, project_id, operation,
          object_bucket, object_key, object_version_id,
          status, attempts, available_at, created_at, updated_at
        ) VALUES (
          'dr-outbox', 'dr-outbox', ?, 'dr-project', 'delete',
          'agat-eu-primary', 'agat/objects/v1/eu/project/artifact/version', 'version-source-1',
          'delivering', 1, ?, ?, ?
        )
      `).run(artifactId, new Date().toISOString(), new Date().toISOString(), new Date().toISOString()));
    } finally {
      runWithPostgresSystemScope(() => source.close());
    }

    let targetPlan: ReturnType<typeof buildRegionLossActivationPlan>;
    const migration = new pg.Client({ connectionString: migrationUrl, ssl: false });
    await migration.connect();
    const evidenceKey = Buffer.alloc(32, 9);
    try {
      const snapshot = await readRegionLossDatabaseSnapshot(migration);
      const baseMs = Date.now();
      const iso = (seconds: number) => new Date(baseMs + seconds * 1_000).toISOString();
      const evidence = parseRegionLossDrEvidence({
        schemaVersion: 1,
        incidentId: `incident-${randomUUID()}`,
        incidentDeclaredAt: iso(-600),
        observedAt: iso(-10),
        source: { cellId: "eu-primary", region: "eu-west-1", residencyDomain: "eu" },
        target: { cellId: "eu-recovery", region: "eu-central-1", residencyDomain: "eu" },
        fencing: {
          completedAt: iso(-200),
          databaseWritesDisabled: true,
          artifactWritesDisabled: true,
          inboundTrafficDisabled: true,
          workerEnrollmentDisabled: true,
          credentialsRotated: true,
          activeWriters: 0,
        },
        postgres: {
          sourceClusterId: "pg-eu-primary",
          targetClusterId: "pg-eu-recovery",
          recoveryTargetAt: iso(-650),
          restoreCompletedAt: iso(-100),
          targetReadWrite: true,
          schemaVersion: POSTGRES_SCHEMA_VERSION,
          schemaContract: POSTGRES_SCHEMA_CONTRACT,
          restoreReportSha256: "3".repeat(64),
        },
        artifacts: {
          sourceBucket: "agat-eu-primary",
          targetBucket: "agat-eu-recovery",
          observedAt: iso(-20),
          latestReplicatedAt: iso(-645),
          sourceVersioning: true,
          targetVersioning: true,
          versionIdsPreserved: true,
          replicationLagSeconds: 40,
          pendingOperations: 0,
          failedOperations: 0,
          objectCount: snapshot.artifacts.count,
          totalBytes: snapshot.artifacts.totalBytes,
          databaseReferenceSha256: snapshot.artifacts.sha256,
        },
        temporal: {
          sourceNamespace: "agat-eu-primary",
          targetNamespace: "agat-eu-recovery",
          recoveryTargetAt: iso(-640),
          recovered: true,
          recoveryReportSha256: "4".repeat(64),
        },
        approvals: [
          { subject: "alice", role: "incident_commander", approvedAt: iso(-150), changeId: "chg-dr-1" },
          { subject: "bob", role: "data_owner", approvedAt: iso(-140), changeId: "chg-dr-1" },
        ],
      });
      const policy = parseRegionLossDrPolicy(JSON.parse(fs.readFileSync(
        new URL("../../../deploy/k8s/production/region-loss-dr-policy.json", import.meta.url),
        "utf8",
      )));
      const evidenceEnvelope = sealPostgresEvidence("region-loss-provider-evidence", evidence, evidenceKey);
      const plan = buildRegionLossActivationPlan(policy, evidenceEnvelope, snapshot, baseMs);
      targetPlan = plan;
      const planEnvelope = sealPostgresEvidence("region-loss-activation-plan", plan, evidenceKey);
      const activate = () => applyRegionLossActivation(
        migration, policy, evidenceEnvelope, planEnvelope, "incident-commander", "agat-eu-recovery", baseMs,
      );
      const gate = new pg.Client({ connectionString: runtimeUrl, ssl: false });
      await gate.connect();
      try {
        await gate.query("SELECT pg_advisory_lock($1)", [REGION_LOSS_LOCK_ID]);
        await migration.query("SET lock_timeout = '2s'");
        await assert.rejects(activate(), /activation conflicts with schema migration/);
      } finally {
        await gate.end();
        await migration.query("RESET lock_timeout");
      }
      await migration.query("UPDATE agat_schema_migrations SET admission_status = 'pending' WHERE version = $1",
        [POSTGRES_SCHEMA_VERSION]);
      try {
        await assert.rejects(activate(), /requires current PostgreSQL schema admission/);
        assert.deepEqual((await readRegionLossDatabaseSnapshot(migration)).cell, snapshot.cell);
      } finally {
        await migration.query("UPDATE agat_schema_migrations SET admission_status = 'passed' WHERE version = $1",
          [POSTGRES_SCHEMA_VERSION]);
      }
      const activated = await activate();
      assert.equal(activated.success, true);
      assert.equal(activated.idempotent, false);
      const verified = await verifyRegionLossActivation(migration, plan);
      assert.equal(verified.success, true);

      const state = await migration.query<{
        project_region: string;
        run_region: string;
        artifact_bucket: string;
        node_state: string;
        outbox_bucket: string;
        outbox_status: string;
      }>(`
        SELECT
          (SELECT home_region FROM projects WHERE id = 'dr-project') AS project_region,
          (SELECT region FROM runs WHERE id = $1) AS run_region,
          (SELECT object_bucket FROM artifacts WHERE id = $2) AS artifact_bucket,
          (SELECT credential_state FROM nodes WHERE id = $3) AS node_state,
          (SELECT object_bucket FROM artifact_storage_outbox WHERE id = 'dr-outbox') AS outbox_bucket,
          (SELECT status FROM artifact_storage_outbox WHERE id = 'dr-outbox') AS outbox_status
      `, [queuedRunId, artifactId, nodeId]);
      assert.deepEqual(state.rows[0], {
        project_region: "eu-central-1",
        run_region: "eu-central-1",
        artifact_bucket: "agat-eu-recovery",
        node_state: "revoked",
        outbox_bucket: "agat-eu-recovery",
        outbox_status: "pending",
      });
      const repeated = await applyRegionLossActivation(
        migration,
        policy,
        evidenceEnvelope,
        planEnvelope,
        "incident-commander",
        "agat-eu-recovery",
        baseMs,
      );
      assert.equal(repeated.idempotent, true);

      assert.throws(() => new AgatStore(":postgresql:", {
        stateStoreDriver: "postgresql",
        postgres: databaseOptions("wrong-source-runtime"),
        postgresSchemaMode: "runtime",
        postgresRuntimeRole: "agat_system",
        schemaOnly: true,
        region: "eu-west-1",
        residencyDomain: "eu",
        artifactStoreDriver: "postgresql",
      }), /cell runtime marker/);
      assert.throws(() => new AgatStore(":postgresql:", {
        stateStoreDriver: "postgresql",
        postgres: databaseOptions("missing-activation-runtime"),
        postgresSchemaMode: "runtime",
        postgresRuntimeRole: "agat_system",
        schemaOnly: true,
        region: "eu-central-1",
        residencyDomain: "eu",
        artifactStoreDriver: "postgresql",
      }), /write epoch|activation ID/);
      assert.throws(() => new AgatStore(":postgresql:", {
        stateStoreDriver: "postgresql",
        postgres: databaseOptions("target-runtime"),
        postgresSchemaMode: "runtime",
        postgresRuntimeRole: "agat_system",
        schemaOnly: true,
        region: "eu-central-1",
        residencyDomain: "eu",
        regionLossDrActivationId: plan.activationId,
        regionLossDrWriteEpoch: plan.targetWriteEpoch,
        artifactStoreDriver: "postgresql",
      }), /S3 Artifact Store/);
      const admissionOnly = {
        stateStoreDriver: "postgresql" as const,
        postgres: databaseOptions("schema-only"),
        artifactStoreDriver: "s3" as const,
        regionLossDrActivationId: plan.activationId,
        regionLossDrWriteEpoch: plan.targetWriteEpoch,
        schemaOnlyS3Bucket: plan.targetBucket,
      };
      // The offline check is never a substitute for a configured runtime
      // and cannot use an object-store connection, even a custom adapter.
      assert.throws(() => new AgatStore(":postgresql:", admissionOnly), /при допуске восстановленной схемы/);
      assert.throws(() => new AgatStore(":postgresql:", {
        ...admissionOnly, schemaOnly: true, artifactObjectStore: unusedObjectStore,
      }), /при допуске восстановленной схемы/);
      const target = new AgatStore(":postgresql:", {
        stateStoreDriver: "postgresql",
        postgres: databaseOptions("target-runtime"),
        postgresSchemaMode: "runtime",
        postgresRuntimeRole: "agat_system",
        schemaOnly: true,
        region: "eu-central-1",
        residencyDomain: "eu",
        regionLossDrActivationId: plan.activationId,
        regionLossDrWriteEpoch: plan.targetWriteEpoch,
        artifactStoreDriver: "s3",
        artifactRetentionDays: 30,
        artifactS3: {
          endpoint: "https://s3.invalid",
          region: "eu-central-1",
          bucket: "agat-eu-recovery",
          prefix: "agat",
          forcePathStyle: false,
          requestTimeoutMs: 5_000,
          maximumObjectBytes: 1_048_576,
          serverSideEncryption: "AES256",
          objectLockMode: "none",
          requireVersioning: true,
        },
        artifactObjectStore: unusedObjectStore,
      });
      target.close();
    } finally {
      await migration.end();
      fs.rmSync(root, { recursive: true, force: true });
    }

    await checkReadmission(targetPlan);
    const tenant = new pg.Client({ connectionString: tenantUrl, ssl: false });
    await tenant.connect();
    try {
      await assert.rejects(tenant.query("SELECT * FROM region_loss_dr_activations"), /permission denied/i);
    } finally {
      await tenant.end();
    }
  });
});
