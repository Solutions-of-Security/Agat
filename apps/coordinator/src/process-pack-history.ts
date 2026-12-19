import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { SyncDatabase } from "./sync-database.js";
import { getInternalReportPack, validateProcessPackInput, validateStoredPackModel, type ProcessPackHistoryEntry, type ProcessPackInstallation } from "./process-packs.js";
import { parseStrictJsonText } from "./strict-json.js";

export class ProcessPackHistoryError extends Error {
  constructor() { super("История пакета повреждена. Проверьте резервную копию проекта перед переключением."); }
}

export interface ProcessPackState {
  history: ProcessPackHistoryEntry[];
  activeInstallation: ProcessPackInstallation | null;
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 100 && value.trim() === value && !/[\u0000-\u001f]/.test(value);
}

function readEntry(packId: string, row: Record<string, unknown>): ProcessPackHistoryEntry {
  if (typeof row.installation_json !== "string") throw new ProcessPackHistoryError();
  const installation = parseStrictJsonText(row.installation_json) as ProcessPackInstallation;
  const { version, model, manifestSha256, agentIds, knowledgeCollectionIds, processId, processVersion, installedAt } = installation;
  if (!Number.isInteger(version) || (row.version !== null && row.version !== String(version))) throw new ProcessPackHistoryError();
  const manifest = getInternalReportPack(version);
  // Compare with the actual registered release, not a digest supplied by the same row.
  if (packId !== manifest.id || installation.packId !== packId || manifestSha256 !== manifest.manifestSha256
    || (row.version !== null && (typeof row.manifest_json !== "string"
      || JSON.stringify(parseStrictJsonText(row.manifest_json)) !== JSON.stringify(manifest)))) throw new ProcessPackHistoryError();

  // The original v1 installer accepted worker names that now use the
  // connection: prefix. Preserve that history, never authorize a new use.
  if (version === 1) validateStoredPackModel(model);
  else validateProcessPackInput(packId, { version, manifestSha256, model, knowledgeCollectionIds });
  const roles = manifest.roles.map(role => role.id);
  const fields = { packId, version, manifestSha256, model, processId, processVersion, agentIds, knowledgeCollectionIds, installedAt };
  if (!isDeepStrictEqual(installation, fields) || model.trim() !== model || !id(processId)
    || !Number.isSafeInteger(processVersion) || processVersion < 1
    || typeof installedAt !== "string" || new Date(installedAt).toISOString() !== installedAt
    || !agentIds || typeof agentIds !== "object" || Array.isArray(agentIds) || Object.keys(agentIds).length !== roles.length
    || roles.some(role => !Object.hasOwn(agentIds, role) || !id(agentIds[role]))
    || new Set(Object.values(agentIds)).size !== roles.length
    || !Array.isArray(knowledgeCollectionIds) || !knowledgeCollectionIds.every(id)
    || knowledgeCollectionIds.length < 1 || knowledgeCollectionIds.length > (version === 1 ? 1 : 20)
    || new Set(knowledgeCollectionIds).size !== knowledgeCollectionIds.length) throw new ProcessPackHistoryError();
  return { manifest, installation };
}

// Rows come from a single statement. A concurrent activation cannot mix a new
// pointer with the previous set of installed versions.
export function processPackState(packId: string, rows: Record<string, unknown>[]): ProcessPackState {
  try {
    const history: ProcessPackHistoryEntry[] = [];
    let active: ProcessPackHistoryEntry | undefined;
    for (const row of rows) {
      const entry = readEntry(packId, row);
      if (row.version === null) {
        if (active) throw new ProcessPackHistoryError();
        active = entry;
      } else {
        if (history.some(item => item.manifest.version === entry.manifest.version)) throw new ProcessPackHistoryError();
        history.push(entry);
      }
    }
    if (active) {
      const version = active.manifest.version;
      const same = history.find(item => item.manifest.version === version);
      if (same) {
        if (!isDeepStrictEqual(same.installation, active.installation)) throw new ProcessPackHistoryError();
      } else if (active.manifest.version === 1) {
        // Before v31 the only record was the v1 pointer. Materialize it in
        // the response without writing anything until the first activation.
        history.push(active);
      } else throw new ProcessPackHistoryError();
    } else if (history.length) throw new ProcessPackHistoryError();
    return { history: history.sort((a,b) => b.manifest.version - a.manifest.version), activeInstallation: active?.installation ?? null };
  } catch {
    // JSON parse diagnostics must never expose a fragment of stored state.
    throw new ProcessPackHistoryError();
  }
}

// The project lock serializes switches. Use the retained project audit
// count, not wall-clock order, to distinguish v1 -> v2 -> v1 from v1.
// There is currently one pack family. An unrelated project never advances it.
export function activePackRevision(db: SyncDatabase, project: string, active: ProcessPackInstallation): string {
  const row = db.prepare(`SELECT COUNT(*) AS switches FROM events
    WHERE project_id = ? AND run_id IS NULL AND type = 'process.pack.activated'`).get(project);
  if (!row || !Number.isSafeInteger(Number(row.switches))) throw new ProcessPackHistoryError();
  return createHash("sha256").update(JSON.stringify(["pack.selection.v1", project, active.packId,
    active.version, active.manifestSha256, active.processId, active.installedAt, String(row.switches)])).digest("hex");
}
