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
  PutObjectLegalHoldCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { AgatStore } from "../src/database.js";
import { S3ArtifactObjectStoreSync, type ArtifactObjectMetadata, type ArtifactObjectPutInput } from "../src/artifact-object-store.js";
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

function database(instanceId: string, artifactsDir: string, artifactStoreDriver: "postgresql" | "s3", lockedBucket?: string): AgatStore {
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
        bucket: lockedBucket ?? bucket,
        prefix: "agat-test",
        forcePathStyle: true,
        accessKeyId,
        secretAccessKey,
        requestTimeoutMs: 10_000,
        maximumObjectBytes: 1_048_576,
        serverSideEncryption: "none" as const,
        objectLockMode: lockedBucket ? "GOVERNANCE" as const : "none" as const,
        requireVersioning: true,
      },
    } : {}),
  });
}

function createArtifact(
  store: AgatStore, suffix: string, content = `content-${suffix}-${randomUUID()}`, projectId = `artifact-${suffix}`,
): { projectId: string; runId: string; artifactId: string; content: string } {
  if (projectId !== "default") store.createProject({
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

async function checkLockedRetry(s3: S3Client, root: string, store: AgatStore, retry: AgatStore, lockedBucket: string) {
  const old = database("old-file", path.join(root, "old-file"), "postgresql");
  try {
    const file = createArtifact(old, randomUUID().slice(0, 8));
    old.db.prepare("UPDATE artifacts SET created_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", file.artifactId);
    const stored = () => old.db.prepare(`SELECT storage_backend, object_version_id, retention_until,
      content_blob IS NOT NULL AS has_content FROM artifacts WHERE id = ?`).get(file.artifactId)!;
    const original = stored();
    const receipts: ArtifactObjectMetadata[] = [];
    const put = S3ArtifactObjectStoreSync.prototype.put;
    const missed = mock.method(S3ArtifactObjectStoreSync.prototype, "put", function (
      this: S3ArtifactObjectStoreSync, input: ArtifactObjectPutInput
    ) {
      const receipt = put.call(this, input);
      receipts.push(receipt);
      return { ...receipt, versionId: null };
    });
    try { assert.throws(() => store.migratePostgresArtifactsToS3(1), /Нет версии/); }
    finally { missed.mock.restore(); }
    assert.deepEqual(stored(), original);
    const first = receipts[0]!;
    assert.ok(first.versionId && first.retentionUntil);
    const object = { Bucket: lockedBucket, Key: first.key, VersionId: first.versionId };
    // A hold applied independently between attempts must stay in effect.
    await s3.send(new PutObjectLegalHoldCommand({ ...object, LegalHold: { Status: "ON" } }));
    assert.throws(() => retry.migratePostgresArtifactsToS3(1), /запрета удаления/);
    assert.deepEqual(stored(), original);
    assert.equal((await s3.send(new HeadObjectCommand(object))).ObjectLockLegalHoldStatus, "ON");
    await s3.send(new PutObjectLegalHoldCommand({ ...object, LegalHold: { Status: "OFF" } }));
    assert.equal(retry.migratePostgresArtifactsToS3(1).migrated, 1);
    const confirmed = stored();
    assert.equal(confirmed.storage_backend, "s3");
    assert.equal(confirmed.object_version_id, first.versionId);
    const remote = await s3.send(new HeadObjectCommand(object));
    assert.ok(remote.ObjectLockRetainUntilDate && remote.ObjectLockRetainUntilDate.getTime() >= Date.parse(String(confirmed.retention_until)));
    assert.equal(remote.ObjectLockLegalHoldStatus, "OFF");
    assert.equal((await s3.send(new ListObjectVersionsCommand({ Bucket: lockedBucket, Prefix: first.key }))).Versions?.length, 1);
  } finally { old.close(); }
}

// This exercise is only called for the disposable loopback MinIO. It
// creates a separate bucket with versioning and provider-side protection.
async function checkObjectLock(s3: S3Client, root: string) {
  const lockedBucket = "agat-locked-" + randomUUID();
  await s3.send(new CreateBucketCommand({ Bucket: lockedBucket, ObjectLockEnabledForBucket: true }));
  const writer = database("locked-writer", path.join(root, "locked-writer"), "s3", lockedBucket);
  const reader = database("locked-reader", path.join(root, "locked-reader"), "s3", lockedBucket);
  try {
    assert.equal(writer.inspectArtifactBucket().objectLockEnabled, true);
    const { artifactId, projectId, content } = createArtifact(writer, randomUUID().slice(0, 8));
    const read = () => reader.db.prepare(`SELECT object_key, object_version_id, retention_until, legal_hold
      FROM artifacts WHERE id = ?`).get(artifactId)!;
    const row = read();
    assert.ok(row.object_key && row.object_version_id);
    const check = async (until: string, held: boolean) => {
      const remote = await s3.send(new HeadObjectCommand({
        Bucket: lockedBucket, Key: String(row.object_key), VersionId: String(row.object_version_id),
      }));
      assert.equal(remote.VersionId, row.object_version_id);
      assert.equal(remote.ObjectLockMode, "GOVERNANCE");
      assert.ok(remote.ObjectLockRetainUntilDate && remote.ObjectLockRetainUntilDate.getTime() >= Date.parse(until));
      assert.equal(remote.ObjectLockLegalHoldStatus, held ? "ON" : "OFF");
      const local = read();
      assert.equal(local.retention_until, until);
      assert.equal(Number(local.legal_hold), held ? 1 : 0);
      assert.equal(local.object_version_id, row.object_version_id);
    };
    await check(String(row.retention_until), false);
    const extend = (days: number) => new Date(Date.parse(String(row.retention_until)) + days * 86_400_000).toISOString();
    const set = (until: string, hold: boolean) => writer.setArtifactRetention(artifactId, projectId, until, hold, "operator");
    const updates = () => reader.listEvents(0, 1000, projectId).filter(event => event.type === "artifact.retention.updated").length;
    const prior = updates();
    const expected = { key: String(row.object_key), versionId: String(row.object_version_id),
      sizeBytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"),
      objectLockMode: "GOVERNANCE" as const, retentionUntil: extend(1), legalHold: true, lastModified: null, etag: null };
    for (const changes of [
      { versionId: null }, { versionId: "other" }, { key: expected.key + "-other" }, { sha256: "0".repeat(64) },
      { sizeBytes: expected.sizeBytes + 1 }, { retentionUntil: "invalid" }, { retentionUntil: row.retention_until },
      { objectLockMode: null }, { objectLockMode: "COMPLIANCE" }, { legalHold: false },
    ]) {
      const mockProtection = mock.method(S3ArtifactObjectStoreSync.prototype, "setProtection", () => ({ ...expected, ...changes }));
      try {
        assert.throws(() => set(extend(1), true), /Object Lock не подтвердил/);
        assert.equal(mockProtection.mock.callCount(), 1);
      } finally { mockProtection.mock.restore(); }
      assert.deepEqual(read(), row);
      assert.equal(updates(), prior);
    }
    // An interrupted acknowledgement can leave the provider stricter than
    // the database. A second explicit request confirms the same version.
    const protect = S3ArtifactObjectStoreSync.prototype.setProtection;
    const missed = mock.method(S3ArtifactObjectStoreSync.prototype, "setProtection", function (
      this: S3ArtifactObjectStoreSync, ...args: Parameters<typeof protect>
    ) {
      const actual = protect.apply(this, args);
      return { ...actual, versionId: null };
    });
    try { assert.throws(() => set(extend(1), true), /Object Lock не подтвердил/); }
    finally { missed.mock.restore(); }
    assert.deepEqual(read(), row);
    assert.equal(updates(), prior);
    const remote = await s3.send(new HeadObjectCommand({ Bucket: lockedBucket, Key: expected.key, VersionId: expected.versionId }));
    assert.equal(remote.ObjectLockLegalHoldStatus, "ON");
    assert.equal(remote.VersionId, expected.versionId);
    set(extend(1), true);
    await check(extend(1), true);
    set(extend(2), false);
    await check(extend(2), false);
    assert.equal(updates(), prior + 2);
    const download = reader.getArtifactDownload(artifactId, projectId)!;
    assert.equal(fs.readFileSync(download.filePath, "utf8"), content);
    await checkLockedRetry(s3, root, writer, reader, lockedBucket);
  } finally { reader.close(); writer.close(); }
}

async function checkDeletionDelivery(first: AgatStore, second: AgatStore, s3: S3Client) {
  const { artifactId, runId, projectId } = createArtifact(first, randomUUID().slice(0, 8));
  const expired = "2020-01-01T00:00:00.000Z";
  const db = first.db;
  const read = () => second.db.prepare("SELECT * FROM artifact_storage_outbox WHERE artifact_id = ?").get(artifactId)!;
  const state = () => second.db.prepare("SELECT storage_state FROM artifacts WHERE id = ?").get(artifactId)!.storage_state;
  const next = () => db.prepare("UPDATE artifact_storage_outbox SET available_at = ? WHERE artifact_id = ?")
    .run(expired, artifactId);
  db.prepare("UPDATE artifacts SET retention_until = ? WHERE id = ?").run(expired, artifactId);
  const original = S3ArtifactObjectStoreSync.prototype.delete;
  let send = false;
  const checks: boolean[] = [];
  const request = mock.method(S3ArtifactObjectStoreSync.prototype, "delete", function (
    this: S3ArtifactObjectStoreSync, key: string, version?: string | null,
  ) {
    const current = second.db.prepare("SELECT id, stage_id, run_id FROM artifacts WHERE object_key = ?").get(key)!;
    checks.push([
      ["artifacts", "id", current.id], ["artifact_storage_outbox", "artifact_id", current.id],
      ["runs", "id", current.run_id], ["stages", "id", current.stage_id],
    ].every(([table, field, id]) => !second.db.prepare(
      `SELECT id FROM ${table} WHERE ${field} = ? FOR UPDATE SKIP LOCKED`,
    ).get(String(id))));
    if (!send) throw new Error("private provider response");
    original.call(this, key, version);
  });
  try {
    assert.deepEqual(first.runArtifactLifecycle(1), { staged: 1, delivered: 0, retried: 1, dead: 0 });
    const failed = read();
    assert.equal(failed.status, "pending");
    assert.equal(failed.last_error, "S3 не подтвердил удаление объекта");
    assert.equal(Date.parse(String(failed.available_at)) - Date.parse(String(failed.updated_at)), 2000);
    assert.equal(state(), "delete_pending");
    const key = String(failed.object_key), version = String(failed.object_version_id);
    const head = () => s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key, VersionId: version }));
    assert.equal((await head()).VersionId, version);
    const retry = () => {
      next();
      assert.deepEqual(first.runArtifactLifecycle(1), { staged: 0, delivered: 0, retried: 1, dead: 0 });
      assert.equal(state(), "delete_pending");
      assert.equal(request.mock.callCount(), 1);
    };
    db.prepare("UPDATE artifact_storage_outbox SET project_id = 'default' WHERE artifact_id = ?").run(artifactId);
    retry();
    db.prepare("UPDATE artifact_storage_outbox SET project_id = ?, object_key = ? WHERE artifact_id = ?")
      .run(projectId, key.slice(0, -64) + "a".repeat(64), artifactId);
    retry();
    db.prepare("UPDATE artifact_storage_outbox SET object_key = ?, object_version_id = 'other', dedupe_key = ? WHERE artifact_id = ?")
      .run(key, artifactId + ":other", artifactId);
    retry();
    db.prepare("UPDATE artifact_storage_outbox SET object_version_id = ?, dedupe_key = ? WHERE artifact_id = ?")
      .run(version, String(failed.dedupe_key), artifactId);
    db.prepare("UPDATE artifacts SET legal_hold = 1 WHERE id = ?").run(artifactId);
    retry();
    db.prepare("UPDATE artifacts SET legal_hold = 0, retention_until = ? WHERE id = ?")
      .run(new Date(Date.now() + 86_400_000).toISOString(), artifactId);
    retry();
    db.prepare("UPDATE artifacts SET retention_until = ? WHERE id = ?").run(expired, artifactId);
    next();
    const stageId = db.prepare("SELECT stage_id FROM artifacts WHERE id = ?").get(artifactId)!.stage_id;
    assert.equal(typeof stageId, "string");
    for (const [table, owner] of [["runs", runId], ["stages", String(stageId)]] as const) {
      const before = read().attempts;
      second.atomic(() => {
        assert.ok(second.db.prepare(`SELECT id FROM ${table} WHERE id = ? FOR UPDATE`).get(owner));
        retry();
      });
      assert.equal(read().attempts, before);
    }
    next();
    // A new attempt can start on the same coordinator before dispatch.
    const prepare = db.prepare.bind(db);
    const replace = mock.method(db, "prepare", (sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("UPDATE artifact_storage_outbox AS outbox")) {
        const get = statement.get.bind(statement);
        statement.get = (...args) => {
          const row = get(...args);
          if (row) second.db.prepare("UPDATE artifact_storage_outbox SET attempts = attempts + 1 WHERE id = ?")
            .run(String(row.id));
          return row;
        };
      }
      return statement;
    });
    try {
      assert.deepEqual(first.runArtifactLifecycle(1), { staged: 0, delivered: 0, retried: 0, dead: 0 });
    } finally { replace.mock.restore(); }
    assert.equal(read().status, "delivering");
    assert.equal(Number(read().attempts), 8);
    assert.equal(request.mock.callCount(), 1);
    send = true;
    db.prepare("UPDATE artifact_storage_outbox SET lock_expires_at = ? WHERE artifact_id = ?").run(expired, artifactId);
    assert.deepEqual(first.runArtifactLifecycle(1), { staged: 0, delivered: 1, retried: 0, dead: 0 });
    assert.equal(read().status, "delivered");
    assert.equal(state(), "deleted");
    assert.equal(request.mock.callCount(), 2);
    assert.deepEqual(checks, [true, true]);
    assert.deepEqual(request.mock.calls[1]!.arguments, [key, version]);
    await assert.rejects(head(), /not.?found|specified key|specified version/i);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND type = 'artifact.deleted'")
      .get(runId)!.n), 1);

    const other = createArtifact(first, randomUUID().slice(0, 8));
    send = false;
    db.prepare("UPDATE artifacts SET retention_until = ? WHERE id = ?").run(expired, other.artifactId);
    assert.equal(first.runArtifactLifecycle(1).retried, 1);
    const terminal = (project: string) => {
      db.prepare(`UPDATE artifact_storage_outbox SET attempts = 9, status = 'pending', project_id = ?, available_at = ?
        WHERE artifact_id = ?`).run(project, expired, other.artifactId);
      assert.equal(first.runArtifactLifecycle(1).dead, 1);
      assert.equal(db.prepare("SELECT status FROM artifact_storage_outbox WHERE artifact_id = ?").get(other.artifactId)!.status, "dead");
      return db.prepare("SELECT storage_state FROM artifacts WHERE id = ?").get(other.artifactId)!.storage_state;
    };
    assert.equal(terminal("default"), "delete_pending");
    assert.equal(request.mock.callCount(), 3);
    assert.equal(terminal(other.projectId), "delete_failed");
    assert.equal(request.mock.callCount(), 4);
  } finally { request.mock.restore(); }
}

async function checkDeleteCommitFailure(first: AgatStore, second: AgatStore, s3: S3Client) {
  const file = createArtifact(first, randomUUID().slice(0, 8));
  const expired = "2020-01-01T00:00:00.000Z";
  const db = first.db;
  db.prepare("UPDATE artifacts SET retention_until = ? WHERE run_id = ?").run(expired, file.runId);
  const prepare = db.prepare.bind(db);
  let interrupted = false;
  const failure = mock.method(db, "prepare", (sql: string) => {
    if (!interrupted && sql.includes("INSERT INTO events(")) {
      interrupted = true;
      throw new Error("synthetic commit failure after S3");
    }
    return prepare(sql);
  });
  try {
    assert.throws(() => first.runArtifactLifecycle(10), /synthetic commit failure after S3/);
  } finally { failure.mock.restore(); }
  const rows = second.db.prepare(`SELECT * FROM artifact_storage_outbox WHERE project_id = ?`).all(file.projectId);
  assert.ok(rows.length > 1);
  assert.equal(rows.filter(row => row.status === "delivered").length, rows.length - 1);
  const lost = rows.find(row => row.status === "delivering")!;
  assert.ok(lost);
  assert.equal(db.prepare("SELECT storage_state FROM artifacts WHERE id = ?").get(String(lost.artifact_id))!.storage_state, "delete_pending");
  await assert.rejects(s3.send(new HeadObjectCommand({
    Bucket: bucket, Key: String(lost.object_key), VersionId: String(lost.object_version_id),
  })), /not.?found|specified key|specified version/i);
  assert.equal(second.runArtifactLifecycle(1).delivered, 0);
  db.prepare("UPDATE artifact_storage_outbox SET lock_expires_at = ? WHERE id = ?").run(expired, String(lost.id));
  assert.deepEqual(second.runArtifactLifecycle(1), { staged: 0, delivered: 1, retried: 0, dead: 0 });
  const events = db.prepare("SELECT data_json FROM events WHERE run_id = ? AND type = 'artifact.deleted'").all(file.runId);
  assert.deepEqual(events.map(event => JSON.parse(String(event.data_json)).outboxId).sort(), rows.map(row => row.id).sort());
}

async function checkHeldCascade(first: AgatStore, second: AgatStore, s3: S3Client) {
  // This bucket has versioning but no provider Object Lock. The local hold
  // must survive both explicit deletion and a tenant deleting its parent.
  const file = createArtifact(first, randomUUID().slice(0, 8));
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const before = first.db.prepare("SELECT id FROM artifacts WHERE run_id = ? ORDER BY id").all(file.runId);
  assert.ok(before.length > 1);
  const object = first.db.prepare("SELECT object_key, object_version_id FROM artifacts WHERE id = ?").get(file.artifactId)!;
  const head = () => s3.send(new HeadObjectCommand({
    Bucket: bucket, Key: String(object.object_key), VersionId: String(object.object_version_id),
  }));
  const remove = () => runWithPostgresSystemScope(() => {
    enterPostgresTenantScope(file.projectId);
    return second.db.prepare("DELETE FROM runs WHERE id = ?").run(file.runId);
  });
  first.setArtifactRetention(file.artifactId, file.projectId, future, true, "integration-test");
  assert.throws(remove, /artifact legal hold/i);
  assert.throws(() => first.db.prepare("DELETE FROM artifacts WHERE id = ?").run(file.artifactId), /artifact legal hold/i);
  assert.ok(second.db.prepare("SELECT id FROM runs WHERE id = ?").get(file.runId));
  assert.deepEqual(second.db.prepare("SELECT id FROM artifacts WHERE run_id = ? ORDER BY id").all(file.runId), before);
  assert.equal(Number(second.db.prepare("SELECT legal_hold FROM artifacts WHERE id = ?").get(file.artifactId)!.legal_hold), 1);
  assert.equal(second.db.prepare("SELECT id FROM artifact_storage_outbox WHERE project_id = ?").get(file.projectId), undefined);
  assert.deepEqual(first.runArtifactLifecycle(10), { staged: 0, delivered: 0, retried: 0, dead: 0 });
  assert.equal((await head()).VersionId, object.object_version_id);

  first.setArtifactRetention(file.artifactId, file.projectId, future, false, "integration-test");
  assert.equal(remove().changes, 1);
  assert.equal(first.runArtifactLifecycle(10).delivered, before.length);
  await assert.rejects(head(), /not.?found|specified key|specified version/i);
}

function checkHeldDemo(first: AgatStore, root: string) {
  const file = createArtifact(first, randomUUID().slice(0, 8), "demo", "default");
  const until = new Date(Date.now() + 86_400_000).toISOString();
  first.setArtifactRetention(file.artifactId, file.projectId, until, true, "integration-test");
  const db = first.db;
  db.prepare(`UPDATE runs SET name = 'Сводка инцидентов',
    input = 'Собрать внутреннюю сводку по инцидентам за последние сутки.' WHERE id = ?`).run(file.runId);
  db.prepare(`INSERT INTO nodes(id, name, platform, token_hash, status, last_seen, created_at, updated_at)
    SELECT 'demo-studio', 'demo-test', 'Linux', ?, 'online', created_at, created_at, created_at FROM runs WHERE id = ?`)
    .run(randomUUID(), file.runId);
  db.prepare("UPDATE stages SET node_id = 'demo-studio' WHERE run_id = ?").run(file.runId);
  const sibling = randomUUID(), large = randomUUID();
  const extra = db.prepare(`INSERT INTO runs(id, name, input, status, created_at, updated_at, project_id)
    SELECT ?, ?, ?, 'completed', created_at, created_at, 'default' FROM runs WHERE id = ?`);
  extra.run(sibling, "Проверка релиза", "Проверить release notes, тесты и известные риски перед выкладкой.", file.runId);
  extra.run(large, "Пользовательский запуск", "x".repeat(1_100_000), file.runId);
  const restart = () => database("clean-" + randomUUID().slice(0, 8), root, "postgresql").close();
  restart();
  assert.equal(db.prepare("SELECT id FROM runs WHERE id = ?").get(sibling), undefined);
  assert.ok(db.prepare("SELECT id FROM runs WHERE id = ?").get(large));
  assert.equal(db.prepare("SELECT credential_state FROM nodes WHERE id = 'demo-studio'").get()?.credential_state, "revoked");
  first.heartbeatNode("demo-studio", {});
  assert.equal(db.prepare("SELECT status FROM nodes WHERE id = 'demo-studio'").get()?.status, "offline");
  restart();
  assert.ok(db.prepare("SELECT id FROM runs WHERE id = ?").get(file.runId));
  assert.equal(db.prepare("SELECT id FROM artifact_storage_outbox WHERE project_id = ?").get(file.projectId), undefined);
  first.setArtifactRetention(file.artifactId, file.projectId, until, false, "integration-test");
  restart();
  assert.equal(db.prepare("SELECT id FROM nodes WHERE id = 'demo-studio'").get(), undefined);
  assert.equal(db.prepare("SELECT id FROM runs WHERE id = ?").get(file.runId), undefined);
  assert.ok(first.runArtifactLifecycle(10).delivered > 0);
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
      const pendingExport = runWithPostgresSystemScope(() => {
        const item = first.db.prepare("SELECT id FROM artifacts WHERE source_artifact_id = ? ORDER BY id LIMIT 1")
          .get(String(office.canonical.id))!;
        const expired = "2020-01-01T00:00:00.000Z";
        first.db.prepare("UPDATE artifacts SET retention_until = ? WHERE id = ?").run(expired, String(item.id));
        second.atomic(() => {
          assert.ok(second.db.prepare("SELECT id FROM artifacts WHERE id = ? FOR UPDATE").get(String(office.canonical.id)));
          assert.deepEqual(first.runArtifactLifecycle(1), { staged: 1, delivered: 0, retried: 1, dead: 0 });
        });
        const command = first.db.prepare("SELECT id, attempts FROM artifact_storage_outbox WHERE artifact_id = ?")
          .get(String(item.id))!;
        assert.equal(Number(command.attempts), 0);
        assert.match(String(command.id), /^[0-9a-f-]{36}$/);
        first.db.prepare("UPDATE artifact_storage_outbox SET available_at = ? WHERE id = ?").run(expired, String(command.id));
        return String(command.id);
      });
      enterPostgresTenantScope(officeProject);
      assert.equal(first.db.prepare("DELETE FROM runs WHERE id = ?").run(office.runId).changes, 1);
      const officeDeletes = runWithPostgresSystemScope(() => first.db.prepare("SELECT COUNT(*) AS count FROM artifact_storage_outbox WHERE project_id = ? AND status = 'pending'").get(officeProject));
      assert.equal(Number(officeDeletes!.count), officeFiles, "cascade must enqueue the original and both office formats once");
      assert.equal(runWithPostgresSystemScope(() => first.runArtifactLifecycle(20)).delivered, officeFiles);
      const afterCascade = runWithPostgresSystemScope(() => second.db.prepare(
        "SELECT status, attempts FROM artifact_storage_outbox WHERE id = ?",
      ).get(pendingExport)!);
      assert.equal(afterCascade.status, "delivered");
      assert.equal(Number(afterCascade.attempts), 1);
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
      const cascade = runWithPostgresSystemScope(() => {
        const saved = first.db.prepare("SELECT * FROM artifact_storage_outbox WHERE artifact_id = ?").get(cascaded.artifactId)!;
        const point = (project: string) => first.db.prepare(
          "UPDATE artifact_storage_outbox SET project_id = ?, available_at = ? WHERE artifact_id = ?",
        ).run(project, "2020-01-01T00:00:00.000Z", cascaded.artifactId);
        const guard = mock.method(S3ArtifactObjectStoreSync.prototype, "delete", () => {});
        try {
          point("default");
          assert.deepEqual(first.runArtifactLifecycle(1), { staged: 0, delivered: 0, retried: 1, dead: 0 });
          const change = first.db.prepare(`UPDATE artifact_storage_outbox SET project_id = ?, object_version_id = ?,
            dedupe_key = ?, object_key = ?, available_at = ? WHERE id = ?`);
          for (const [version, key] of [
            ["other", String(saved.object_key)],
            [String(saved.object_version_id), String(saved.object_key).replace("/local/", "/foreign/")],
          ] as const) {
            change.run(cascaded.projectId, version, cascaded.artifactId + ":" + version, key,
              "2020-01-01T00:00:00.000Z", String(saved.id));
            assert.equal(first.runArtifactLifecycle(1).retried, 1);
          }
          change.run(cascaded.projectId, String(saved.object_version_id), String(saved.dedupe_key), String(saved.object_key),
            "2020-01-01T00:00:00.000Z", String(saved.id));
          assert.equal(guard.mock.callCount(), 0);
        } finally { guard.mock.restore(); }
        point(cascaded.projectId);
        assert.deepEqual(second.runArtifactLifecycle(20), { staged: 0, delivered: Number(cascadeOutbox!.count), retried: 0, dead: 0 });
        return { Bucket: bucket, Key: String(saved.object_key), VersionId: String(saved.object_version_id) };
      });
      await assert.rejects(s3.send(new HeadObjectCommand(cascade)), /not.?found|specified key|specified version/i);
      await runWithPostgresSystemScope(() => checkDeletionDelivery(first, second, s3));
      await runWithPostgresSystemScope(() => checkDeleteCommitFailure(first, second, s3));
      await runWithPostgresSystemScope(() => checkHeldCascade(first, second, s3));
      runWithPostgresSystemScope(() => checkHeldDemo(first, path.join(root, "demo")));

      const restartContainer = process.env.AGAT_TEST_S3_RESTART_CONTAINER;
      if (restartContainer) {
        // Only the disposable container created by the integration shell script.
        assert.match(restartContainer, /^agat-artifact-minio-[0-9]+-[0-9]+$/);
        assert.equal(new URL(endpoint).hostname, "127.0.0.1");
        await runWithPostgresSystemScope(() => checkObjectLock(s3, root));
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
