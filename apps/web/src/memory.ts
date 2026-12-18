import type {MemoryEntry} from "./types";

export type MemoryTarget = {
  projectId: string; id: string; lineageId: string; version: number;
  kind: MemoryEntry["kind"]; agentId: string | null; expiresAt: string | null;
};
export type MemoryEdit = {action: "correct"; content: string} | {action: "revoke"};
export type ClosedVersion = {
  id: string;
  version: number;
  status: "deleted" | "revoked" | "expired" | "superseded";
  closedAt: string;
  writer: string;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

function invalid() {
  return new Error("Не удалось проверить ответ о версии памяти. Обновите список.");
}

function version(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
}

function readTarget(projectId: string, raw: unknown): MemoryTarget {
  const {id, kind, agentId, expiresAt, lifecycle} = object(raw);
  const meta = object(lifecycle);
  const owner = object(meta.owner);
  const scope = object(meta.scope);
  const retention = object(meta.retention);
  if (!projectId || typeof id !== "string" || !id || meta.status !== "active" || owner.kind !== "project"
    || owner.id !== projectId || !version(meta.version) || typeof meta.lineageId !== "string" || !meta.lineageId
    || (meta.version === 1) !== (meta.lineageId === id) || (kind !== "working" && kind !== "episodic")
    || !(agentId === null || (typeof agentId === "string" && agentId))
    || !(expiresAt === null || (typeof expiresAt === "string" && Number.isFinite(Date.parse(expiresAt))
      && new Date(expiresAt).toISOString() === expiresAt))) throw invalid();
  const report = id.startsWith("rf-");
  if (report !== meta.lineageId.startsWith("rf-")
    || (report && (meta.version !== 1 || !agentId || !expiresAt || kind !== "episodic"))
    || (kind === "working" && expiresAt === null)
    || scope.kind !== (report ? "report-claim" : agentId ? "agent" : "project")
    || (scope.agentId ?? null) !== agentId
    || retention.rule !== (expiresAt ? "deadline" : "until-removed")
    || (retention.expiresAt ?? null) !== expiresAt) throw invalid();
  return {projectId, id, lineageId: meta.lineageId, version: meta.version, kind, agentId, expiresAt};
}

export function memoryTarget(projectId: string, entry: MemoryEntry): MemoryTarget {
  return readTarget(projectId, entry);
}

export function memoryCommand(target: MemoryTarget, edit: MemoryEdit) {
  if (!version(target.version) || !target.id || !target.projectId) throw invalid();
  const base = {version: 1, expectedVersion: target.version};
  if (edit.action === "revoke") return {...base, action: edit.action};
  if (edit.action !== "correct" || target.id.startsWith("rf-") || target.lineageId.startsWith("rf-")
    || !edit.content.trim() || edit.content.trim().length > 20_000) throw invalid();
  return {...base, action: edit.action, content: edit.content.trim()};
}

export function readMemoryReceipt(raw: unknown, target: MemoryTarget, edit: MemoryEdit) {
  const receipt = object(raw);
  if (receipt.id !== target.id || receipt.version !== target.version) throw invalid();
  if (edit.action === "revoke") {
    if (receipt.status !== "revoked" || "entry" in receipt) throw invalid();
    return {status: "revoked", target} as const;
  }
  if (receipt.status !== "superseded") throw invalid();
  const next = object(receipt.entry);
  if (typeof next.id !== "string" || next.id === target.id || next.id.startsWith("rf-")
    || next.content !== edit.content.trim()) throw invalid();
  const replacement = readTarget(target.projectId, next);
  if (replacement.lineageId !== target.lineageId || replacement.version !== target.version + 1
    || replacement.agentId !== target.agentId || replacement.kind !== target.kind
    || replacement.expiresAt !== target.expiresAt) throw invalid();
  return {status: "superseded", target: replacement} as const;
}

export function readHistoryPage(raw: unknown, target: MemoryTarget, before?: number) {
  const page = object(raw);
  if (page.lineageId !== target.lineageId || !Array.isArray(page.history) || page.history.length > 50) throw invalid();
  const ids = new Set<string>();
  let prior = before ?? 2_147_483_648;
  const history = page.history.map((item): ClosedVersion => {
    const {id, version: current, status, closedAt, writer} = object(item);
    if (typeof id !== "string" || !id || !version(current) || current >= prior
      || (current === 1) !== (id === target.lineageId) || (current === target.version) !== (id === target.id) || ids.has(id)
      || typeof closedAt !== "string" || !Number.isFinite(Date.parse(closedAt)) || typeof writer !== "string"
      || !(status === "deleted" || status === "revoked" || status === "expired" || status === "superseded")) throw invalid();
    ids.add(id);
    prior = current;
    return {id, version: current, status, closedAt, writer};
  });
  if (page.nextBefore !== null && (history.length !== 50 || page.nextBefore !== prior || prior <= 1)) throw invalid();
  return {history, nextBefore: page.nextBefore === null ? null : prior};
}
