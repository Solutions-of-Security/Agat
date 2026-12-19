import { randomUUID } from "node:crypto";
import type { AgatStore } from "./database.js";

export class ModelTransferError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, message: string) { super(message); }
}

export type TransferPolicy = { enabled: boolean; revision: number; configurable: boolean };
const invalid = () => new ModelTransferError(503,"Проверьте настройки передачи данных проекта");
const conflict = () => new ModelTransferError(409,"Разрешение проекта изменилось. Обновите настройки и подтвердите заново.");
const denied = () => new ModelTransferError(403,"Передача данных внешним моделям запрещена в этом проекте");
const lastRevision = 2_147_483_647;

// Read the same project row as the active lease. An older PostgreSQL
// admission may lack both additive columns. Such a replica cannot edit them.
export function decodeModelPolicy(row: Record<string,unknown>): TransferPolicy {
  const { external_models_enabled: enabled, external_models_revision: revision } = row;
  if (enabled === undefined && revision === undefined) return { enabled:true, revision:0, configurable:false };
  if ((enabled !== 1 && enabled !== 0) || typeof revision !== "number" ||
      !Number.isInteger(revision) || revision < 0 || revision > lastRevision || !enabled && !revision) throw invalid();
  return { enabled:enabled === 1, revision, configurable:true };
}

export function modelPolicy(store: AgatStore, project: string) {
  const row = store.db.prepare("SELECT * FROM projects WHERE id=?").get(project);
  if (!row) throw new ModelTransferError(404,"Проект недоступен");
  return decodeModelPolicy(row);
}

export function approvedReference(policy: TransferPolicy, reference: string) {
  if (!policy.enabled) throw denied();
  return policy.revision ? reference + ":policy:" + policy.revision : reference;
}

export function setModelPolicy(store: AgatStore, project: string, actor: string, input: unknown) {
  const body = input as Record<string,unknown>;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2 ||
      typeof body.enabled !== "boolean" || typeof body.revision !== "number" ||
      !Number.isInteger(body.revision) || body.revision < 0 || body.revision > lastRevision) {
    throw new ModelTransferError(400,"Укажите разрешение на внешние модели и текущую версию");
  }
  const { enabled, revision } = body;
  return store.modelCostWrite(() => {
    const lock = store.db.dialect === "postgresql" ? " FOR NO KEY UPDATE" : "";
    const row = store.db.prepare("SELECT * FROM projects WHERE id=?" + lock).get(project);
    if (!row) throw new ModelTransferError(404,"Проект недоступен");
    const current = decodeModelPolicy(row);
    if (!current.configurable) throw new ModelTransferError(503,"Для изменения разрешения обновите схему координатора");
    if (current.revision !== revision) throw conflict();
    if (enabled === current.enabled) return current;
    if (revision === lastRevision) throw invalid();
    const timestamp = new Date().toISOString();
    const result = store.db.prepare(`UPDATE projects SET external_models_enabled=?, external_models_revision=?, updated_at=?
      WHERE id=? AND external_models_revision=?`).run(enabled ? 1 : 0,revision+1,timestamp,project,revision);
    if (Number(result.changes) !== 1) throw conflict();
    store.db.prepare(`INSERT INTO model_audit(id,project_id,target,actor,action,revision,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(randomUUID(),project,"policy:external-models",actor.slice(0,200),
        enabled ? "allow-external-models" : "deny-external-models",revision+1,timestamp);
    return { enabled, revision:revision+1, configurable:true };
  });
}
