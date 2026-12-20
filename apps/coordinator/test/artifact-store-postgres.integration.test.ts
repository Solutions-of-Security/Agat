import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, mock } from "node:test";

import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { AgatStore } from "../src/database.js";
import { S3ArtifactObjectStoreSync, type ArtifactObjectPutInput } from "../src/artifact-object-store.js";
import { BusinessReportOfficeError } from "../src/business-report-office-document.js";
import { migratePostgresSchemaAndAdmit } from "../src/postgres-schema-migrator.js";
import { enterPostgresTenantScope, runWithPostgresSystemScope } from "../src/postgres-database.js";
import { completedOfficeReport } from "./business-report-office-fixtures.js";

const endpoint = process.env.AGAT_TEST_S3_ENDPOINT ?? "";
const accessKeyId = process.env.AGAT_TEST_S3_ACCESS_KEY_ID ?? "";
const secretAccessKey = process.env.AGAT_TEST_S3_SECRET_ACCESS_KEY ?? "";
const bucket = process.env.AGAT_TEST_S3_BUCKET ?? "";
const systemUrl = process.env.AGAT_POSTGRES_URL ?? "";
const tenantUrl = process.env.AGAT_POSTGRES_TENANT_URL ?? "";

const enabled = Boolean(endpoint && accessKeyId && secretAccessKey && bucket && systemUrl && tenantUrl
  && process.env.AGAT_POSTGRES_MIGRATION_URL);

function database(instanceId: string, artifactsDir: string, artifactStoreDriver: "postgresql" | "s3"): AgatStore {
  return new AgatStore(":postgresql:", {
    stateStoreDriver: "postgresql",
    postgres: {
      systemUrl,
      tenantUrl,
      roleMode: "runtime",
      applicationName: instanceId,
      // The application allows a worker artifact whose base64 representation
      // is larger than the smallest PostgreSQL response buffer.
      responseBytes: 1_048_576,
      poolMax: 2,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
      sslMode: "disable",
    },
    postgresSchemaMode: "runtime",
    postgresRuntimeRole: "agat_system",
    coordinatorInstanceId: instanceId,
    region: "local",
    residencyDomain: "local",
    artifactsDir,
    requireSignedWorkerReleases: false,
    artifactStoreDriver,
    artifactRetentionDays: 30,
    ...(artifactStoreDriver === "s3" ? {
      artifactS3: {
        endpoint,
        region: "us-east-1",
        bucket,
        prefix: "agat-test",
        forcePathStyle: true,
        accessKeyId,
        secretAccessKey,
        requestTimeoutMs: 10_000,
        maximumObjectBytes: 1_048_576,
        serverSideEncryption: "none" as const,
        objectLockMode: "none" as const,
        requireVersioning: true,
      },
    } : {}),
  });
}

function createArtifact(store: AgatStore, suffix: string, content = `content-${suffix}-${randomUUID()}`): { projectId: string; runId: string; artifactId: string; content: string } {
  const projectId = `artifact-${suffix}`;
  store.createProject({
    id: projectId,
    name: `Artifact ${suffix}`,
    homeRegion: "local",
    allowedRegions: ["local"],
    residencyDomain: "local",
  });
  const node = store.registerNode({
    enrollmentToken: "test",
    name: `artifact-node-${suffix}`,
    platform: "Linux",
    models: [],
    maxConcurrency: 1,
    region: "local",
    residencyDomain: "local",
  });
  const run = store.createRun({
    name: `Artifact run ${suffix}`,
    input: "artifact contract",
    agentIds: ["collector"],
    approvalRequired: false,
    resultDestination: "artifacts",
  }, projectId);
  const lease = store.leaseNext(node.id);
  assert.ok(lease);
  store.completeLease(node.id, lease.leaseId, "completed", [
    { name: "evidence.txt", mediaType: "text/plain", content },
  ]);
  const artifacts = store.listRunArtifacts(run.id);
  const artifact = artifacts.find((candidate) => candidate.name === "evidence.txt");
  assert.ok(artifact);
  return { projectId, runId: run.id, artifactId: String(artifact.id), content };
}

function checkMigrationScope(first: AgatStore, second: AgatStore, file: ReturnType<typeof createArtifact>) {
  const files = first.listRunArtifacts(file.runId);
  const result = files.find(row => row.kind === "result")!;
  const stage = files.find(row => row.kind === "stage_output")!;
  const sibling = first.createRun({ name: "Adjacent", input: "input", approvalRequired: true, agentIds: ["collector"] }, file.projectId);
  const otherStage = String(first.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(sibling.id)!.id);
  first.db.prepare("UPDATE artifacts SET created_at = ?, project_id = 'default' WHERE id = ?")
    .run("2020-01-01T00:00:00.000Z", file.artifactId);
  first.db.prepare("UPDATE artifacts SET created_at = ?, stage_id = ? WHERE id = ?")
    .run("2020-01-02T00:00:00.000Z", otherStage, String(stage.id));
  first.db.prepare("UPDATE artifacts SET stage_id = NULL WHERE id = ?").run(String(result.id));
  const unlocked = () => second.db.prepare("SELECT id FROM artifacts WHERE id = ? FOR UPDATE SKIP LOCKED").get(String(result.id));
  assert.ok(unlocked());
  const put = S3ArtifactObjectStoreSync.prototype.put;
  const versions: string[] = [];
  const send = mock.method(S3ArtifactObjectStoreSync.prototype, "put", function (this: S3ArtifactObjectStoreSync, input: ArtifactObjectPutInput) {
    assert.equal(unlocked(), undefined);
    const stored = put.call(this, input);
    assert.ok(stored.versionId);
    versions.push(stored.versionId);
    // Lose the first response's version after the actual PUT. The next
    // transfer must confirm the same object before retiring the DB copy.
    return versions.length === 1 ? { ...stored, versionId: null } : stored;
  });
  try {
    assert.throws(() => first.migratePostgresArtifactsToS3(1), /Нет версии/);
    assert.equal(second.getArtifactDownload(String(result.id), file.projectId)!.artifact.storageBackend, "postgresql");
    assert.ok(unlocked());
    const batch = first.migratePostgresArtifactsToS3(1);
    assert.deepEqual(batch, { selected: 1, migrated: 1, bytes: result.sizeBytes });
    assert.equal(send.mock.callCount(), 2);
    assert.equal(versions[0], versions[1]);
  } finally { send.mock.restore(); }
  assert.ok(unlocked());
  assert.equal(second.getArtifactDownload(String(result.id), file.projectId)!.artifact.storageBackend, "s3");
  assert.throws(() => first.migratePostgresArtifactsToS3(10), /Перенос в S3 не завершён/);
  assert.equal(Number(second.db.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE run_id = ?
    AND content_blob IS NOT NULL AND storage_backend = 'postgresql'`).get(file.runId)!.n), 2);
  first.db.prepare("UPDATE artifacts SET project_id = ? WHERE id = ?").run(file.projectId, file.artifactId);
  first.db.prepare("UPDATE artifacts SET stage_id = ? WHERE id = ?").run(String(stage.stageId), String(stage.id));
  return { resultId: String(result.id), otherStage };
}

function checkExpiredScope(store: AgatStore, project: string, id: string, otherStage: string) {
  const cache = store.getArtifactDownload(id, project)!;
  assert.ok(fs.statSync(cache.filePath).isFile());
  const row = store.db.prepare("SELECT object_key, object_version_id FROM artifacts WHERE id = ?").get(id)!;
  const key = String(row.object_key), version = String(row.object_version_id);
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const expiry = "2020-01-01T00:00:00.000Z";
  const change = store.db.prepare(`UPDATE artifacts SET project_id = ?, stage_id = ?, object_bucket = ?, object_key = ?,
    object_version_id = ?, retention_until = ? WHERE id = ?`);
  for (const values of [
    ["default", null, bucket, key, version],
    [project, otherStage, bucket, key, version],
    [project, null, "another-bucket", key, version],
    [project, null, bucket, key + "-other", version],
    [project, null, bucket, key, null],
  ]) {
    change.run(...values, expiry, id);
    assert.equal(store.getArtifactDownload(id, project), null);
    assert.throws(() => store.setArtifactRetention(id, project, future, true, "fixture"), /не найден/);
    assert.deepEqual(store.runArtifactLifecycle(1), { staged: 0, delivered: 0, retried: 0, dead: 0 });
    assert.equal(store.db.prepare("SELECT id FROM artifact_storage_outbox WHERE artifact_id = ?").get(id), undefined);
  }
  // Leave the oldest row inconsistent. It must not displace a valid expiry
  // from the next one-item batch.
  change.run(project, otherStage, bucket, key, version, expiry, id);
  return () => {
    change.run(project, null, bucket, key, version, future, id);
    const restored = store.setArtifactRetention(id, project, future, true, "fixture");
    assert.equal(restored.legalHold, true);
    assert.equal(restored.stageId, null);
    assert.ok(store.getArtifactDownload(id, project));
  };
}

describe("S3-compatible Artifact Store integration", { skip: !enabled }, () => {
  it("migrates BYTEA, verifies cross-replica cache, isolates outbox, deletes by version and survives restart", async () => {
    const s3 = new S3Client({
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    await s3.send(new PutBucketVersioningCommand({
      Bucket: bucket,
      VersioningConfiguration: { Status: "Enabled" },
    }));
    await migratePostgresSchemaAndAdmit();

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-artifact-s3-"));
    const bytea = database(`bytea-${randomUUID().slice(0, 8)}`, path.join(root, "bytea"), "postgresql");
    // Artifact semantics must not depend on which same-capability worker wins Model Router ordering.
    bytea.updateModelRouterPolicy({ enabled: false });
    let legacy: ReturnType<typeof createArtifact>;
    try {
      legacy = createArtifact(bytea, randomUUID().slice(0, 8), "Ж".repeat(399_999) + "!!");
      const metadata = runWithPostgresSystemScope(() => bytea.db.prepare("SELECT storage_backend, length(content_blob) AS bytes FROM artifacts WHERE id = ?")
        .get(legacy.artifactId));
      assert.equal(metadata?.storage_backend, "postgresql");
      assert.equal(Number(metadata?.bytes), 800_000);
      assert.equal(bytea.getArtifactDownload(legacy.artifactId, "default"), null);
      const download = bytea.getArtifactDownload(legacy.artifactId, legacy.projectId);
      assert.ok(download);
      assert.equal(fs.readFileSync(download.filePath, "utf8"), legacy.content);
    } finally {
      runWithPostgresSystemScope(() => bytea.close());
    }

    const first = database(`s3-a-${randomUUID().slice(0, 8)}`, path.join(root, "first"), "s3");
    const second = database(`s3-b-${randomUUID().slice(0, 8)}`, path.join(root, "second"), "s3");
    try {
      const conformance = first.inspectArtifactBucket();
      assert.equal(conformance.versioning, "Enabled");
      const lifecycle = first.configureArtifactBucketLifecycle(30, 1);
      assert.deepEqual(lifecycle.lifecycleRuleIds, ["agat-storage-maintenance"]);

      const { resultId, otherStage } = checkMigrationScope(first, second, legacy);
      const migration = first.migratePostgresArtifactsToS3(10);
      assert.equal(migration.selected, migration.migrated);
      assert.deepEqual(first.migratePostgresArtifactsToS3(1), { selected: 0, migrated: 0, bytes: 0 });
      assert.equal(migration.migrated >= 1, true);
      assert.equal(migration.bytes >= Buffer.byteLength(legacy!.content), true);
      const migrated = runWithPostgresSystemScope(() => first.db.prepare(`
        SELECT storage_backend, storage_state, content_blob, object_key, object_version_id
        FROM artifacts WHERE id = ?
      `).get(legacy!.artifactId));
      assert.equal(migrated?.storage_backend, "s3");
      assert.equal(migrated?.storage_state, "ready");
      assert.equal(migrated?.content_blob, null);
      assert.equal(typeof migrated?.object_key, "string");
      assert.equal(typeof migrated?.object_version_id, "string");

      const officeProject = `office-s3-${randomUUID().slice(0, 8)}`;
      first.createProject({ id: officeProject, name: officeProject });
      const office = completedOfficeReport(first, officeProject);
      try {
        for (const format of ["docx", "pdf"]) {
          const input = { format, expectedSha256: office.canonical.sha256, origin: "https://s3.agat.example" };
          const exported = (await first.exportBusinessReportArtifact(String(office.canonical.id), input, officeProject))!;
          const repeated = (await second.exportBusinessReportArtifact(String(office.canonical.id), input, officeProject))!;
          assert.equal(repeated.created, false); assert.deepEqual(repeated.artifact, exported.artifact);
          const download = second.getArtifactDownload(String(exported.artifact.id), officeProject)!;
          assert.equal(createHash("sha256").update(fs.readFileSync(download.filePath)).digest("hex"), exported.artifact.sha256);
          const metadata = first.db.prepare("SELECT storage_backend, object_version_id, content_blob, rendering_json FROM artifacts WHERE id = ?").get(String(exported.artifact.id))!;
          assert.equal(metadata.storage_backend, "s3"); assert.equal(metadata.content_blob, null);
          assert.ok(metadata.object_version_id); assert.equal(JSON.parse(String(metadata.rendering_json)).sourceArtifactId, office.canonical.id);
          const versions = async () => {
            const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: "agat-test/objects/" }));
            assert.ok(!page.IsTruncated && page.Versions?.length);
            return page.Versions.map(row => [row.Key, row.VersionId]);
          };
          const before = await versions();
          const move = first.db.prepare("UPDATE artifacts SET run_id = ? WHERE id = ?");
          try {
            move.run(legacy.runId, String(exported.artifact.id));
            await runWithPostgresSystemScope(async () => {
              enterPostgresTenantScope(officeProject);
              assert.equal(second.db.prepare("SELECT id FROM artifacts WHERE id = ?").get(String(exported.artifact.id)), undefined);
              await assert.rejects(second.exportBusinessReportArtifact(String(office.canonical.id), input, officeProject),
                (error: unknown) => error instanceof BusinessReportOfficeError && error.code === "export_unavailable" && error.status === 503);
            });
            assert.deepEqual(await versions(), before);
          } finally { move.run(office.runId, String(exported.artifact.id)); }
          assert.equal((await second.exportBusinessReportArtifact(String(office.canonical.id), input, officeProject))!.created, false);
        }
      } finally { runWithPostgresSystemScope(() => first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(office.worker.id)); }
      const officeFiles = first.listRunArtifacts(office.runId).length;
      enterPostgresTenantScope(officeProject);
      assert.equal(first.db.prepare("DELETE FROM runs WHERE id = ?").run(office.runId).changes, 1);
      const officeDeletes = runWithPostgresSystemScope(() => first.db.prepare("SELECT COUNT(*) AS count FROM artifact_storage_outbox WHERE project_id = ? AND status = 'pending'").get(officeProject));
      assert.equal(Number(officeDeletes!.count), officeFiles, "cascade must enqueue the original and both office formats once");
      assert.equal(runWithPostgresSystemScope(() => first.runArtifactLifecycle(20)).delivered, officeFiles);
      enterPostgresTenantScope(legacy!.projectId);

      const firstDownload = first.getArtifactDownload(legacy!.artifactId, legacy!.projectId);
      const secondDownload = second.getArtifactDownload(legacy!.artifactId, legacy!.projectId);
      assert.ok(firstDownload);
      assert.ok(secondDownload);
      assert.equal(fs.readFileSync(secondDownload.filePath, "utf8"), legacy!.content);
      fs.writeFileSync(secondDownload.filePath, "corrupt cache", { mode: 0o600 });
      const repaired = second.getArtifactDownload(legacy!.artifactId, legacy!.projectId);
      assert.ok(repaired);
      assert.equal(fs.readFileSync(repaired.filePath, "utf8"), legacy!.content);

      enterPostgresTenantScope(legacy!.projectId);
      assert.throws(
        () => first.db.prepare("SELECT id FROM artifact_storage_outbox").all(),
        /permission denied/i,
      );
      runWithPostgresSystemScope(() => {
        first.setArtifactRetention(
          legacy!.artifactId,
          legacy!.projectId,
          new Date(Date.now() + 86_400_000).toISOString(),
          true,
          "integration-test",
        );
        first.db.prepare(`
          UPDATE artifacts SET retention_until = ? WHERE id = ?
        `).run(new Date(Date.now() - 60_000).toISOString(), legacy!.artifactId);
      });
      const restore = runWithPostgresSystemScope(() => checkExpiredScope(first, legacy.projectId, resultId, otherStage));
      const heldLifecycle = runWithPostgresSystemScope(() => first.runArtifactLifecycle(10));
      assert.deepEqual(heldLifecycle, { staged: 0, delivered: 0, retried: 0, dead: 0 });
      const heldOutbox = runWithPostgresSystemScope(() => first.db.prepare(`
        SELECT COUNT(*) AS count FROM artifact_storage_outbox WHERE artifact_id = ?
      `).get(legacy!.artifactId));
      assert.equal(Number(heldOutbox?.count), 0);
      runWithPostgresSystemScope(() => first.db.prepare(`
        UPDATE artifacts SET legal_hold = 0 WHERE id = ? AND storage_state = 'ready'
      `).run(legacy!.artifactId));
      const lifecycleResult = runWithPostgresSystemScope(() => first.runArtifactLifecycle(1));
      runWithPostgresSystemScope(restore);
      assert.deepEqual(lifecycleResult, { staged: 1, delivered: 1, retried: 0, dead: 0 });
      const deleted = runWithPostgresSystemScope(() => first.db.prepare(`
        SELECT storage_state, deleted_at FROM artifacts WHERE id = ?
      `).get(legacy!.artifactId));
      assert.equal(deleted?.storage_state, "deleted");
      assert.equal(typeof deleted?.deleted_at, "string");
      assert.equal(second.getArtifactDownload(legacy!.artifactId, legacy!.projectId), null);
      await assert.rejects(
        s3.send(new HeadObjectCommand({
          Bucket: bucket,
          Key: String(migrated?.object_key),
          VersionId: String(migrated?.object_version_id),
        })),
        /not.?found|specified key|specified version/i,
      );
      const delivered = runWithPostgresSystemScope(() => first.db.prepare(`
        SELECT status, attempts FROM artifact_storage_outbox WHERE artifact_id = ?
      `).get(legacy!.artifactId));
      assert.equal(delivered?.status, "delivered");
      assert.equal(Number(delivered?.attempts), 1);

      const cascaded = runWithPostgresSystemScope(() => createArtifact(first, randomUUID().slice(0, 8)));
      enterPostgresTenantScope(cascaded.projectId);
      assert.equal(first.db.prepare("DELETE FROM runs WHERE id = ?").run(cascaded.runId).changes, 1);
      const cascadeOutbox = runWithPostgresSystemScope(() => first.db.prepare(`
        SELECT COUNT(*) AS count FROM artifact_storage_outbox
        WHERE project_id = ? AND status = 'pending'
      `).get(cascaded.projectId));
      assert.equal(Number(cascadeOutbox?.count) >= 1, true);
      const cascadeLifecycle = runWithPostgresSystemScope(() => first.runArtifactLifecycle(20));
      assert.equal(cascadeLifecycle.delivered >= 1, true);

      const restartContainer = process.env.AGAT_TEST_S3_RESTART_CONTAINER;
      if (restartContainer) {
        // Only the disposable container created by the integration shell script.
        assert.match(restartContainer, /^agat-artifact-minio-[0-9]+-[0-9]+$/);
        assert.equal(new URL(endpoint).hostname, "127.0.0.1");
        const survivor = runWithPostgresSystemScope(() => createArtifact(first, randomUUID().slice(0, 8)));
        const saved = runWithPostgresSystemScope(() => first.db.prepare(`
          SELECT storage_backend, storage_state, object_key, object_version_id
          FROM artifacts WHERE id = ?
        `).get(survivor.artifactId));
        assert.equal(saved?.storage_backend, "s3");
        assert.equal(saved?.storage_state, "ready");
        assert.equal(typeof saved?.object_key, "string");
        assert.equal(typeof saved?.object_version_id, "string");

        execFileSync("docker", ["restart", "--timeout", "10", restartContainer], { timeout: 30_000, stdio: "pipe" });
        // Docker can allocate a different ephemeral host port on restart.
        const published = execFileSync("docker", ["port", restartContainer, "9000/tcp"], {
          encoding: "utf8", timeout: 10_000,
        }).trim();
        assert.match(published, /^127\.0\.0\.1:[0-9]+$/);
        const restartedEndpoint = `http://${published}`;
        const deadline = Date.now() + 30_000;
        let ready = false;
        while (Date.now() < deadline) {
          try { ready = (await fetch(new URL("/minio/health/ready", restartedEndpoint), { signal: AbortSignal.timeout(1000) })).ok; }
          catch { ready = false; }
          if (ready) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        assert.equal(ready, true, "the restarted local MinIO must become ready");
        const restarted = new S3Client({
          endpoint: restartedEndpoint, region: "us-east-1", forcePathStyle: true,
          credentials: { accessKeyId, secretAccessKey },
        });
        try {
          const persisted = await restarted.send(new GetObjectCommand({ Bucket: bucket,
            Key: String(saved?.object_key), VersionId: String(saved?.object_version_id) }));
          assert.equal(await persisted.Body!.transformToString(), survivor.content,
            "the exact version must survive the server restart on the mounted volume");
        } finally {
          restarted.destroy();
        }
      }
    } finally {
      runWithPostgresSystemScope(() => {
        first.close();
        second.close();
      });
      s3.destroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
