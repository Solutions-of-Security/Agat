import { randomUUID } from "node:crypto";
import type { AgatStore } from "./database.js";

// Identifiers and audit names come from this closed list, never from a request.
const channels = {
  model: {
    columns: "external_models", target: "external-models", code: "MODEL_TRANSFER_POLICY",
    denied: "Передача данных внешним моделям запрещена в этом проекте",
    input: "Укажите разрешение на внешние модели и текущую версию",
  },
  mcp: {
    columns: "mcp_http", target: "mcp-http", code: "MCP_TRANSFER_POLICY",
    denied: "Передача данных серверам MCP по HTTP запрещена в этом проекте",
    input: "Укажите разрешение на обращения к MCP по HTTP и текущую версию",
  },
  push: {
    columns: "a2a_push", target: "a2a-push", code: "A2A_PUSH_POLICY",
    denied: "Уведомления A2A запрещены в этом проекте",
    input: "Укажите разрешение на уведомления A2A и текущую версию",
  },
  agent: {
    columns: "direct_agents", target: "direct-agents", code: "AGENT_TRANSFER_POLICY",
    denied: "Прямые обращения к агентам A2A запрещены в этом проекте",
    input: "Укажите разрешение на прямые обращения к агентам и текущую версию",
  },
} as const;
type Channel = keyof typeof channels;
export type TransferPolicy = { enabled: boolean; revision: number; configurable: boolean };
const lastRevision = 2_147_483_647;

export class TransferPolicyError extends Error {
  constructor(readonly channel: Channel, readonly status: 400 | 403 | 404 | 409 | 503, message: string) {
    super(message);
  }
  get code() { return channels[this.channel].code; }
}

const invalid = (channel: Channel) =>
  new TransferPolicyError(channel,503,"Проверьте настройки передачи данных проекта");
const conflict = (channel: Channel) =>
  new TransferPolicyError(channel,409,"Разрешение проекта изменилось. Обновите настройки и подтвердите заново.");

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= lastRevision;
}

// A previous PostgreSQL admission may lack both additive columns.
// Such an installation retains the original behaviour and cannot edit it.
export function decodePolicy(row: Record<string,unknown>, channel: Channel): TransferPolicy {
  const { columns } = channels[channel];
  const enabled = row[columns + "_enabled"];
  const revision = row[columns + "_revision"];
  if (enabled === undefined && revision === undefined) return { enabled:true, revision:0, configurable:false };
  if ((enabled !== 1 && enabled !== 0) || !validRevision(revision) || enabled !== 1 - revision % 2) throw invalid(channel);
  return { enabled:enabled === 1, revision, configurable:true };
}

export function projectPolicy(store: AgatStore, project: string, channel: Channel,
  lock: "" | " FOR SHARE" | " FOR NO KEY UPDATE" = "") {
  const suffix = store.db.dialect === "postgresql" ? lock : "";
  const row = store.db.prepare("SELECT * FROM projects WHERE id=?" + suffix).get(project);
  if (!row) throw new TransferPolicyError(channel,404,"Проект недоступен");
  return decodePolicy(row,channel);
}

export function requireTransfer(store: AgatStore, project: string, channel: Channel, expected?: number,
  lock: "" | " FOR SHARE" | " FOR NO KEY UPDATE" = "") {
  return checkTransfer(projectPolicy(store,project,channel,lock),channel,expected);
}

export function checkTransferRevision(channel: Channel, revision: number, expected: unknown) {
  if (expected !== undefined && revision !== expected) throw conflict(channel);
}

export function checkTransfer(policy: TransferPolicy, channel: Channel, expected?: number) {
  if (!policy.enabled) throw new TransferPolicyError(channel,403,channels[channel].denied);
  checkTransferRevision(channel,policy.revision,expected);
  return policy.revision;
}

export function setProjectPolicy(store: AgatStore, project: string, channel: Channel, actor: string, input: unknown) {
  const { columns, target } = channels[channel];
  const body = input as Record<string,unknown>;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2 ||
      typeof body.enabled !== "boolean" || !validRevision(body.revision)) {
    throw new TransferPolicyError(channel,400,channels[channel].input);
  }
  const { enabled, revision } = body;
  return store.modelCostWrite(() => {
    const current = projectPolicy(store,project,channel," FOR NO KEY UPDATE");
    if (!current.configurable) throw new TransferPolicyError(channel,503,"Для изменения разрешения обновите схему координатора");
    if (current.revision !== revision) throw conflict(channel);
    if (enabled === current.enabled) return current;
    if (revision === lastRevision) throw invalid(channel);
    const timestamp = new Date().toISOString();
    const result = store.db.prepare(`UPDATE projects SET ${columns}_enabled=?, ${columns}_revision=?, updated_at=?
      WHERE id=? AND ${columns}_revision=?`).run(enabled ? 1 : 0,revision+1,timestamp,project,revision);
    if (Number(result.changes) !== 1) throw conflict(channel);
    store.db.prepare(`INSERT INTO model_audit(id,project_id,target,actor,action,revision,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(randomUUID(),project,"policy:" + target,actor.slice(0,200),
        (enabled ? "allow-" : "deny-") + target,revision+1,timestamp);
    return { enabled, revision:revision+1, configurable:true };
  });
}
