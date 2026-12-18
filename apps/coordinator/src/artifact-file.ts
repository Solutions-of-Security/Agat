import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Local publication belongs to the outer database transaction. */
export interface ArtifactFile {
  artifactId: string;
  file: string;
  directory: string;
  identity: fs.BigIntStats;
  sha256: string;
}

export function publishArtifactFile(
  files: Set<ArtifactFile>, artifactId: string, temporary: string, file: string, buffer: Buffer, sha256: string,
): void {
  const directory = fs.realpathSync(path.dirname(file));
  const fd = fs.openSync(temporary, "wx", 0o600);
  let pending: ArtifactFile;
  try {
    try {
      fs.writeFileSync(fd, buffer);
      pending = {artifactId, file: temporary, directory, identity: fs.fstatSync(fd, {bigint: true}), sha256};
    } catch (error) {
      // The open file can contain a short write (e.g. ENOSPC). Do not
      // delete a replacement if somebody already moved the entry.
      try {
        const actual = fs.lstatSync(temporary, {bigint: true});
        const owned = fs.fstatSync(fd, {bigint: true});
        if (actual.dev === owned.dev && actual.ino === owned.ino) fs.unlinkSync(temporary);
      } catch { cleanupWarning(); }
      throw error;
    }
    files.add(pending);
  } finally { fs.closeSync(fd); }
  // Record each entry as soon as it belongs to this transaction. A failed
  // unlink of the temporary name must not strand either file on rollback.
  fs.linkSync(temporary, file);
  files.add({...pending, file});
  fs.unlinkSync(temporary);
  files.delete(pending);
}

function cleanupWarning(): void {
  process.emitWarning("Не удалось очистить локальный артефакт после отката", {code: "AGAT_ARTIFACT_CLEANUP"});
}

// Never delete an existing file on EEXIST, a replacement, a symlink or a
// locally modified copy. Cleanup failure must not mask the database error.
export function discardArtifactFile({file, directory, identity, sha256}: ArtifactFile): void {
  try {
    if (fs.realpathSync(path.dirname(file)) !== directory) return;
    const current = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
    if (!current?.isFile() || current.dev !== identity.dev || current.ino !== identity.ino
      || current.size !== identity.size || current.mtimeNs !== identity.mtimeNs
      || current.birthtimeNs !== identity.birthtimeNs) return;
    if (createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== sha256) return;
    fs.unlinkSync(file);
  } catch {
    cleanupWarning();
  }
}
