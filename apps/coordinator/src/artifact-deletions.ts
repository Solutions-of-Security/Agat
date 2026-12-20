import { createHash } from "node:crypto";

import { artifactObjectKey, type ArtifactObjectStore } from "./artifact-object-store.js";
import { artifactOwnership, S3_ARTIFACT_IDENTITY } from "./artifact-ownership.js";
import { databaseTimeMs, type SyncDatabase } from "./sync-database.js";

type Row = Record<string, unknown>;
type Delivery = {
  db: SyncDatabase;
  store: ArtifactObjectStore;
  scope: [bucket: string, prefix: string, requireVersion: number];
  coordinator: string;
  domain: string;
  transaction<T>(write: () => T): T;
  deleted(runId: string, stageId: string | null, artifactId: string, outboxId: string): void;
};

// An outbox command must survive deletion of its parent run. In that case
// the immutable key and the version are the remaining identity evidence.
function deletionTarget(row: Row, [bucket, prefix, requireVersion]: Delivery["scope"], domain: string) {
  const { artifact_id: id, project_id: project, object_key: key, object_version_id: version } = row;
  if (row.operation !== "delete" || row.object_bucket !== bucket
    || typeof id !== "string" || typeof project !== "string" || !project || typeof key !== "string"
    || (version !== null && (typeof version !== "string" || !version)) || (requireVersion && !version)
    || row.dedupe_key !== `${id}:${version ?? "current"}`) return null;
  if (String(row.id).startsWith("cascade-delete:") && row.id !== `cascade-delete:${row.dedupe_key}`) return null;
  const projectHash = createHash("sha256").update(project).digest("hex");
  try {
    if (key !== artifactObjectKey(prefix, domain, projectHash, id, key.split("/").at(-1) ?? "")) return null;
  } catch { return null; }
  return { id, project, key, version };
}

// A concurrent parent delete already owns the parent row and may be
// waiting for the artifact. Don't wait in the opposite order. Hold the
// references through both the provider request and event insertion.
function lockParents(db: SyncDatabase, artifact: Row) {
  return db.prepare("SELECT id FROM runs WHERE id = ? FOR SHARE SKIP LOCKED").get(String(artifact.run_id))
    && (artifact.stage_id == null ||
      db.prepare("SELECT id FROM stages WHERE id = ? FOR SHARE SKIP LOCKED").get(String(artifact.stage_id)))
    && (artifact.source_artifact_id == null ||
      db.prepare("SELECT id FROM artifacts WHERE id = ? FOR SHARE SKIP LOCKED").get(String(artifact.source_artifact_id)));
}

function deliverOne(job: Delivery, claim: Row): "delivered" | "retried" | "dead" | null {
  const { db, coordinator } = job;
  const id = String(claim.id), attempts = Number(claim.attempts);
  const identity = [id, coordinator, attempts, String(claim.lock_expires_at)] as const;
  const lease = "id = ? AND status = 'delivering' AND locked_by = ? AND attempts = ? AND lock_expires_at = ?";
  // Lock in the same order as cascade deletion. Check the original attempt
  // again after waiting, even if a replacement uses the same coordinator ID.
  const present = typeof claim.artifact_id === "string" &&
    db.prepare("SELECT run_id, stage_id, source_artifact_id FROM artifacts WHERE id = ? FOR UPDATE").get(claim.artifact_id);
  const item = db.prepare(`SELECT * FROM artifact_storage_outbox WHERE ${lease} FOR UPDATE`).get(...identity);
  if (!item) return null;
  const unchanged = ["operation", "artifact_id", "project_id", "dedupe_key", "object_bucket", "object_key", "object_version_id"]
    .every(field => item[field] === claim[field]);
  const target = unchanged ? deletionTarget(item, job.scope, job.domain) : null;
  if (target && present && !lockParents(db, present)) {
    // No send was possible. A busy parent should not exhaust the retry budget.
    const now = databaseTimeMs(db);
    if (!(Date.parse(String(item.lock_expires_at)) > now)) return null;
    db.prepare(`UPDATE artifact_storage_outbox SET status = 'pending', attempts = attempts - 1, available_at = ?,
      locked_by = NULL, lock_expires_at = NULL, updated_at = ? WHERE ${lease}`)
      .run(new Date(now + 2_000).toISOString(), new Date(now).toISOString(), ...identity);
    return "retried";
  }
  const artifact = present && target
    ? db.prepare(`SELECT a.run_id, a.stage_id, a.retention_until ${artifactOwnership(db.dialect).files}
        WHERE a.id = ? AND a.project_id = ? AND a.storage_backend = 's3' AND a.storage_state = 'delete_pending'
          AND a.legal_hold = 0 AND a.deleted_at IS NULL AND ${S3_ARTIFACT_IDENTITY}
          AND a.object_key = ? AND a.object_version_id IS NOT DISTINCT FROM ?`)
      .get(target.id, target.project, ...job.scope, target.key, target.version)
    : undefined;
  const orphan = !present && target && !db.prepare(
    "SELECT id FROM artifacts WHERE object_bucket = ? AND object_key = ?",
  ).get(job.scope[0], target.key);
  const now = databaseTimeMs(db);
  if (!(Date.parse(String(item.lock_expires_at)) > now)) return null;
  const eligible = orphan || (artifact && Date.parse(String(artifact.retention_until)) <= now);
  let failure = "Команда удаления не соответствует файлу или его сроку хранения";
  if (target && eligible) {
    try {
      job.store.delete(target.key, target.version);
      failure = "";
    } catch { failure = "S3 не подтвердил удаление объекта"; }
  }
  const finished = databaseTimeMs(db);
  const timestamp = new Date(finished).toISOString();
  if (failure) {
    const terminal = attempts >= 10;
    const retryAt = new Date(finished + Math.min(3_600, 2 ** Math.min(attempts, 12)) * 1_000).toISOString();
    const updated = db.prepare(`UPDATE artifact_storage_outbox SET status = ?, available_at = ?, locked_by = NULL,
      lock_expires_at = NULL, last_error = ?, updated_at = ? WHERE ${lease}`)
      .run(terminal ? "dead" : "pending", retryAt, failure, timestamp, ...identity);
    if (Number(updated.changes) !== 1) throw new Error("Попытка удаления файла изменилась");
    if (terminal && target && artifact && eligible) {
      db.prepare(`UPDATE artifacts SET storage_state = 'delete_failed', last_storage_error = ?
        WHERE id = ? AND storage_state = 'delete_pending'`).run(failure, target.id);
    }
    return terminal ? "dead" : "retried";
  }
  const completed = db.prepare(`UPDATE artifact_storage_outbox SET status = 'delivered', delivered_at = ?,
    locked_by = NULL, lock_expires_at = NULL, last_error = NULL, updated_at = ? WHERE ${lease}`)
    .run(timestamp, timestamp, ...identity);
  if (Number(completed.changes) !== 1) throw new Error("Попытка удаления файла изменилась");
  if (artifact && target) {
    const updated = db.prepare(`UPDATE artifacts SET storage_state = 'deleted', deleted_at = ?, content_blob = NULL,
      last_storage_error = NULL WHERE id = ? AND storage_state = 'delete_pending'`).run(timestamp, target.id);
    if (Number(updated.changes) !== 1) throw new Error("Статус удалённого файла изменился");
    job.deleted(String(artifact.run_id), artifact.stage_id == null ? null : String(artifact.stage_id), target.id, id);
  }
  return "delivered";
}

export function deliverArtifactDeletes(job: Delivery, cutoff: string, limit: number) {
  // Keep the claim durable across worker exit. Acquire only one at a time
  // so the next lease does not run down while waiting for a slow S3 call.
  const claim = job.db.prepare(`WITH claim AS (
      SELECT id FROM artifact_storage_outbox
      WHERE (status = 'pending' AND available_at <= ?)
        OR (status = 'delivering' AND lock_expires_at IS NOT NULL AND lock_expires_at <= ?)
      ORDER BY available_at, created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE artifact_storage_outbox AS outbox SET
      status = 'delivering', attempts = outbox.attempts + 1,
      locked_by = ?, lock_expires_at = ?, updated_at = ?
    FROM claim WHERE outbox.id = claim.id RETURNING outbox.*`);
  const counts = { delivered: 0, retried: 0, dead: 0 };
  let failed: { error: unknown } | undefined;
  for (let i = 0; i < limit; i++) {
    const now = databaseTimeMs(job.db);
    const row = claim.get(cutoff, cutoff, job.coordinator, new Date(now + 60_000).toISOString(), new Date(now).toISOString());
    if (!row) break;
    try {
      const result = job.transaction(() => deliverOne(job, row));
      if (result) counts[result]++;
    } catch (error) {
      // The claim survives rollback. Let unrelated commands progress, but
      // surface the failure to the scheduler after this bounded batch.
      failed ??= { error };
    }
  }
  if (failed) throw failed.error;
  return counts;
}
