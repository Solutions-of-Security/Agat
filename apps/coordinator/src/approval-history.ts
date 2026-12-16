import { createHmac, timingSafeEqual } from "node:crypto";

import type { ApprovalHistoryPage, HistoryEntry } from "./approval-history-contract.js";
import type { DatabaseValue, SyncDatabase } from "./sync-database.js";

interface HistoryFilters {
  q: string;
  status: string;
  kind: string;
  from: string | null;
  to: string | null;
}

function instant(value: string | null): string | null {
  if (value === null) return null;
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value))) {
    const canonical = new Date(value).toISOString();
    if (canonical === value || canonical.replace(".000Z", "Z") === value) return canonical;
  }
  throw new Error("Для периода укажите дату и время в UTC");
}

function parseQuery(params: URLSearchParams) {
  for (const name of params.keys()) {
    if (!["q", "status", "kind", "from", "to", "limit", "cursor"].includes(name) || params.getAll(name).length !== 1) {
      throw new Error("Неизвестный или повторяющийся параметр журнала решений");
    }
  }
  const limit = params.get("limit") ?? "25";
  if (!/^(?:[1-9]\d?|100)$/.test(limit)) throw new Error("Размер страницы должен быть от 1 до 100");
  const filters: HistoryFilters = {
    q: (params.get("q") ?? "").trim().normalize("NFC").toLowerCase(),
    status: params.get("status") ?? "",
    kind: params.get("kind") ?? "",
    from: instant(params.get("from")),
    to: instant(params.get("to")),
  };
  if (filters.q.length > 200) throw new Error("Поиск ограничен 200 символами");
  if (!["", "approved", "rejected", "partial"].includes(filters.status)) throw new Error("Неизвестный статус решения");
  if (!["", "stage", "mcp_tool"].includes(filters.kind)) throw new Error("Неизвестный тип согласования");
  if (filters.from && filters.to && filters.from >= filters.to) throw new Error("Начало периода должно быть раньше конца");
  return { filters, limit: Number(limit), cursor: params.get("cursor") };
}

function string(value: unknown, max = 300) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function actorLabel(data: Record<string, unknown>) {
  const actor = string(data.actor, 200);
  // OIDC without preferred_username falls back to sub. Older records may
  // contain only its first 200 characters in the display field.
  const subject = typeof data.actorSubject === "string" ? data.actorSubject.slice(0, 200).trim() : null;
  if (actor && actor === subject) return actor === "local-admin" ? "Локальный администратор" : null;
  return actor;
}

// Keep the historical projection independent of mutable runs and agents. Do
// not copy the raw event, arguments, form data or identity claims into the API.
function entry(row: Record<string, unknown>, project: string): HistoryEntry | null {
  let data: Record<string, unknown> | null;
  try { data = record(JSON.parse(String(row.data_json))); }
  catch { return null; }
  if (!data || data.projectId !== project || (data.decision !== "approve" && data.decision !== "reject")) return null;
  const snapshot = record(data.snapshot);
  const kind = data.kind ?? snapshot?.kind;
  const runId = string(data.runId), stageId = string(data.stageId);
  const callId = kind === "mcp_tool" ? string(data.callId) : null;
  if (!runId || !stageId || (kind !== "stage" && kind !== "mcp_tool") || (kind === "mcp_tool" && !callId)) return null;
  const approvalId = callId ? `mcp:${callId}` : `stage:${stageId}`;
  if (approvalId !== data.approvalId) return null;
  const approvalCount = callId ? count(snapshot?.approvalCount) : null;
  const requiredApprovals = callId ? count(snapshot?.requiredApprovals) : null;
  const status = data.decision === "reject" ? "rejected"
    : callId && (!requiredApprovals || (approvalCount ?? 0) < requiredApprovals) ? "partial" : "approved";
  return {
    id: String(row.event_id), decidedAt: String(row.created_at), kind, approvalId, runId, stageId, callId,
    runName: string(snapshot?.runName), agentName: string(snapshot?.agentName), toolName: string(snapshot?.toolName),
    status, actor: actorLabel(data), comment: string(data.comment, 1_000),
    reason: status === "rejected" ? string(data.reason, 1_000) : null, approvalCount, requiredApprovals,
  };
}

function matches(item: HistoryEntry, filters: HistoryFilters): boolean {
  if (filters.kind && filters.kind !== item.kind) return false;
  if (filters.status && filters.status !== item.status) return false;
  return !filters.q || [item.approvalId, item.runId, item.stageId, item.callId, item.runName, item.agentName, item.toolName]
    .some(value => value?.normalize("NFC").toLowerCase().includes(filters.q));
}

export function approvalHistory(db: SyncDatabase, project: string, params: URLSearchParams, key: string): ApprovalHistoryPage {
  const { filters, limit, cursor } = parseQuery(params);
  const token = (id: string) => {
    const signature = createHmac("sha256", key)
      .update(JSON.stringify(["approval-history-v1", project, filters, id])).digest("base64url");
    return `1.${id}.${signature}`;
  };
  let before: string | null = null;
  if (cursor !== null) {
    const match = /^1\.([1-9]\d{0,18})\.[\w-]{43}$/.exec(cursor);
    if (!match || !timingSafeEqual(Buffer.from(cursor), Buffer.from(token(match[1]!)))) {
      throw new Error("Страница журнала устарела. Начните поиск заново");
    }
    before = match[1]!;
  }
  const items: HistoryEntry[] = [];
  // Bound work per request, including a search with no matches. Keyset
  // pagination consumes only inspected rows. The first extra match is
  // deliberately left for the next page even when the batch is full.
  const batchSize = 32;
  for (let scanned = 0; scanned < 512; scanned += batchSize) {
    const conditions = ["project_id = ?", "type = 'approval.decision.recorded'"];
    const values: DatabaseValue[] = [project];
    if (before !== null) { conditions.push("id < ?"); values.push(before); }
    if (filters.from) { conditions.push("created_at >= ?"); values.push(filters.from); }
    if (filters.to) { conditions.push("created_at < ?"); values.push(filters.to); }
    const rows = db.prepare(`
      SELECT CAST(id AS TEXT) AS event_id, created_at, data_json FROM events
      WHERE ${conditions.join(" AND ")} ORDER BY id DESC LIMIT ?
    `).all(...values, batchSize);
    for (const row of rows) {
      const item = entry(row, project);
      if (item && matches(item, filters)) {
        if (items.length === limit) return { items, nextCursor: token(before!) };
        items.push(item);
      }
      before = String(row.event_id);
    }
    if (rows.length < batchSize) return { items, nextCursor: null };
  }
  return { items, nextCursor: token(before!) };
}
