import { randomBytes, createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { holdReportLocks } from "../../apps/coordinator/src/report-service-lock.js";
import { decryptCredential } from "../../apps/coordinator/src/credentials.js";
import { AgatStore } from "../../apps/coordinator/src/database.js";
import { LocalIdentityProvider } from "../../apps/coordinator/src/local-identities.js";

const secret = () => randomBytes(32).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
async function hashFile(file: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}
function plain(file: string) {
  if (!lstatSync(file).isFile()) throw new Error("Ожидается обычный файл");
  return file;
}
function staged<T>(destination: string, work: (tmp: string) => Promise<T>) {
  if (existsSync(destination)) throw new Error("Нужен новый каталог. Действующие данные не заменяются");
  const tmp = mkdtempSync(path.join(path.dirname(destination), ".agat-"));
  return work(tmp).then(result => {
    if (existsSync(destination)) throw new Error("Каталог уже занят");
    renameSync(tmp, destination);
    return result;
  }).catch(error => { rmSync(tmp, { recursive: true, force: true }); throw error; });
}
export function initPilot(destination: string, username: string) {
  return staged(destination, async tmp => {
    const state = path.join(tmp, "state"), vault = path.join(tmp, "vault");
    mkdirSync(state, { mode: 0o700 });
    mkdirSync(vault, { mode: 0o700 });
    const credentialsKey = secret(), artifactsDir = path.join(state, "artifacts");
    mkdirSync(artifactsDir, { mode: 0o700 });
    const db = new AgatStore(path.join(state, "agat.db"), { seedDemo: false, artifactsDir, credentialsKey });
    try {
      const provider = new LocalIdentityProvider(db.db, undefined, (kind, info) => db.recordPlatformEvent(kind, "Инициализация пилота", info));
      const admin = provider.bootstrap(username);
      for (const [name, value] of Object.entries({ "admin.token": admin.token, "credentials.key": credentialsKey,
        "participant.key": secret(), "enrollment.token": secret() })) {
        writeFileSync(path.join(vault, name), value, { flag: "wx", mode: 0o600 });
      }
      return { profile: "lite", backend: "sqlite", initialized: true,
        subject: admin.principal.subject, expiresAt: admin.credential.expiresAt };
    } finally { db.close(); }
  });
}

export function readSecret(vault: string, name: string) {
  const key = readFileSync(plain(path.join(vault, name)), "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Проверьте хранилище ключей пилота");
  return key;
}

function check(db: DatabaseSync, credentialsKey: string) {
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
    throw new Error("Нарушена целостность SQLite");
  }
  for (const table of ["credentials", "model_connections"]) {
    // Older SQLite releases predate the model registry.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    for (const row of db.prepare(`SELECT secret_blob FROM ${table} WHERE secret_blob<>''`).iterate()) {
      decryptCredential(String(row.secret_blob), credentialsKey);
    }
  }
  if (!db.prepare("SELECT 1 FROM local_principals WHERE disabled=0 AND kind='user' LIMIT 1").get()) throw new Error("Ожидается локальный профиль с пользователями");
  if (db.prepare("SELECT 1 FROM artifacts WHERE deleted_at IS NULL AND (storage_backend != 'filesystem' OR storage_state != 'ready') LIMIT 1").get()) {
    throw new Error("Поддерживаются только готовые локальные файлы");
  }
}
async function copyArtifacts(db: DatabaseSync, source: string, destination: string) {
  let files = 0;
  mkdirSync(path.join(destination, "artifacts"), { mode: 0o700 });
  for (const row of db.prepare("SELECT relative_path, sha256, size_bytes FROM artifacts WHERE deleted_at IS NULL").iterate()) {
    const parts = String(row.relative_path).split("/");
    if (parts.some(p => !p || p === "." || p === ".." || p.includes("\\"))) throw new Error("Недопустимый путь файла");
    const original = path.join(source, "artifacts", ...parts), target = path.join(destination, "artifacts", ...parts);
    if (realpathSync(plain(original)) !== original) throw new Error("Ссылки в хранилище запрещены");
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(original, target);
    if (lstatSync(target).size !== row.size_bytes || await hashFile(target) !== row.sha256) throw new Error("Файл не совпадает с контрольной суммой в SQLite");
    files++;
  }
  return files;
}
const manifestName = "snapshot.json";
export function backupPilot(state: string, destination: string, vault: string) {
  const source = realpathSync(state), credentialsKey = readSecret(vault, "credentials.key");
  return staged(destination, async tmp => {
    const authority = plain(path.join(source, "agat.db"));
    const writer = new DatabaseSync(authority);
    try {
      // Freeze writes while a second connection snapshots the committed WAL.
      writer.exec("BEGIN IMMEDIATE");
      const reader = new DatabaseSync(authority, { readOnly: true });
      const copied = path.join(tmp, "agat.db");
      try { check(reader, credentialsKey); reader.prepare("VACUUM INTO ?").run(copied); }
      finally { reader.close(); }
      const db = new DatabaseSync(copied, { readOnly: true });
      try {
        check(db, credentialsKey);
        const files = await copyArtifacts(db, source, tmp);
        const manifest = JSON.stringify({ format: "agat-lite-backup.v1", files,
          createdAt: new Date().toISOString(), credentialsKeySha256: digest(credentialsKey),
          participantKeySha256: digest(readSecret(vault, "participant.key")), dbSha256: await hashFile(copied) });
        writeFileSync(path.join(tmp, manifestName), manifest, { mode: 0o600, flag: "wx" });
        return { files, snapshotSha256: digest(manifest) };
      } finally { db.close(); }
    } finally { writer.close(); }
  });
}

/** Restore/rollback never opens the copy with the new application. Migration is
 * explicitly requested and always targets a new directory, preserving rollback. */
export function restorePilot(snapshot: string, expectedSha256: string, destination: string, vault: string, migrate = false) {
  const source = realpathSync(snapshot);
  const raw = readFileSync(plain(path.join(source, manifestName)), "utf8");
  if (digest(raw) !== expectedSha256) throw new Error("Контрольная сумма снимка не совпала");
  const manifest = JSON.parse(raw), credentialsKey = readSecret(vault, "credentials.key");
  if (manifest.format !== "agat-lite-backup.v1" || manifest.credentialsKeySha256 !== digest(credentialsKey)
    || manifest.participantKeySha256 !== digest(readSecret(vault, "participant.key"))) throw new Error("Снимок не соответствует хранилищу ключей");
  return staged(destination, async tmp => {
    const copied = path.join(tmp, "agat.db");
    await copyFile(plain(path.join(source, "agat.db")), copied);
    if (await hashFile(copied) !== manifest.dbSha256) throw new Error("Контрольная сумма базы не совпала");
    const db = new DatabaseSync(copied, { readOnly: true });
    try {
      check(db, credentialsKey);
      if (await copyArtifacts(db, source, tmp) !== manifest.files) throw new Error("Состав файлов изменён");
    } finally { db.close(); }
    if (migrate) {
      const upgraded = new AgatStore(copied, { seedDemo: false, credentialsKey, artifactsDir: path.join(tmp, "artifacts") });
      upgraded.close();
      const verified = new DatabaseSync(copied, { readOnly: true });
      try { check(verified, credentialsKey); } finally { verified.close(); }
    }
    return { files: manifest.files, migrated: migrate, restored: true };
  });
}

// A reservation covers the whole startup, including revalidation. A service
// holds its own lock until it actually exits, even if its launcher dies.
export function lockPilotServices(states: string[], vault: string, mode: "serve" | "worker" | "both" | "maintenance") {
  const files = states.map(state => path.join(state, ".coordinator.lock"));
  if (mode !== "worker") files.push(path.join(vault, ".coordinator.lock"));
  if (mode !== "serve") files.push(path.join(vault, ".worker.lock"));
  const release = holdReportLocks(files.map(file => file + ".launch"));
  try {
    const releaseProbe = holdReportLocks(files);
    if (mode === "maintenance") return () => {
      try { releaseProbe(); } finally { release(); }
    };
    releaseProbe();
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
