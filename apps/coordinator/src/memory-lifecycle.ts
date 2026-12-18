import { createHash } from "node:crypto";
import type { AuthContext } from "./auth.js";
import { normalizeMemoryContent } from "./knowledge.js";
import type { MemoryKind } from "./types.js";

export type MemoryCloseReason = "deleted" | "revoked" | "expired" | "superseded";
export type MemoryWriter = "legacy" | "internal" | `${"user" | "service" | "oidc" | "local-admin"}:${string}`;

export interface MemoryHead {
  projectId: string;
  id: string;
  kind: MemoryKind;
  agentId: string | null;
  expiresAt: string | null;
  lineageId: string;
  version: number;
  writer: MemoryWriter;
}

export type MemoryChange =
  | { version: 1; action: "correct"; expectedVersion: number; content: string }
  | { version: 1; action: "revoke"; expectedVersion: number };

// A credential can rotate. Bind the writer to the authenticated principal
// inside this project, without copying profile or credential data.
export function memoryWriter(auth: Pick<AuthContext, "subject" | "local" | "principalKind">, projectId: string, verifiedIssuer?: string): MemoryWriter {
  const kind = auth.local ? auth.principalKind ?? "local-admin" : "oidc";
  const issuer = auth.local ? null : verifiedIssuer?.replace(/\/+$/, "");
  if (!projectId || !auth.subject || (!auth.local && !issuer) || (kind === "local-admin" && auth.subject !== "local-admin")) {
    throw new Error("Не удалось определить автора записи памяти");
  }
  const digest = createHash("sha256")
    .update(JSON.stringify(["memory-writer.v1", projectId, kind, issuer, auth.subject])).digest("hex");
  return `${kind}:${digest}`;
}

export function parseMemoryChange(raw: unknown): MemoryChange {
  const invalid = () => new Error("Укажите действие, ожидаемую версию и только необходимые поля записи");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const {version, action, expectedVersion, content} = raw as Record<string, unknown>;
  const keys = action === "correct" ? ["version", "action", "expectedVersion", "content"] : ["version", "action", "expectedVersion"];
  if (version !== 1 || typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion)
    || expectedVersion < 1 || expectedVersion > 2_147_483_647
    || Object.keys(raw).length !== keys.length || keys.some(key => !Object.hasOwn(raw, key))) throw invalid();
  if (action === "correct") return {version, action, expectedVersion, content: normalizeMemoryContent(content)};
  if (action === "revoke") return {version, action, expectedVersion};
  throw invalid();
}

export class MemoryConflict extends Error {
  constructor() { super("Запись уже изменилась, истекла или требует нового подтверждения источников"); }
}

type ReportScope = {processId: string; processVersion: number};

function isReport(head: MemoryHead) {
  const report = head.id.startsWith("rf-");
  if (report !== head.lineageId.startsWith("rf-") ||
    (report && (head.lineageId !== head.id || head.version !== 1 || head.kind !== "episodic" || !head.agentId || !head.expiresAt))) {
    throw new MemoryConflict();
  }
  return report;
}

// Only the validated report_memory_sources binding can supply the process.
export function memoryMetadata(head: MemoryHead, binding?: ReportScope) {
  const report = isReport(head);
  if (report !== !!binding || (binding && (!binding.processId || !Number.isSafeInteger(binding.processVersion)
    || binding.processVersion < 1))) throw new MemoryConflict();
  return {
    lineageId: head.lineageId,
    version: head.version,
    status: "active",
    owner: {kind: "project", id: head.projectId},
    scope: binding
      ? {kind: "report-claim", agentId: head.agentId!, processId: binding.processId, processVersion: binding.processVersion}
      : head.agentId ? {kind: "agent", agentId: head.agentId} : {kind: "project"},
    purpose: report ? "internal-report" : head.kind === "working" ? "task-context" : "reference",
    writer: head.writer,
    source: report ? "report-claim.v1" : head.version > 1 ? "correction" : head.writer === "legacy" ? "legacy" : "manual",
    retention: head.expiresAt ? {rule: "deadline", expiresAt: head.expiresAt} : {rule: "until-removed"},
  } as const;
}

// The target is an immutable entry id from the authenticated project.
// Never spread a command onto a row or reissue a TTL on correction.
export function memoryTransition(head: MemoryHead, change: MemoryChange, now: number) {
  const deadline = head.expiresAt === null ? null : Date.parse(head.expiresAt);
  if (head.version !== change.expectedVersion || !Number.isFinite(now)
    || (deadline !== null && (!(deadline > now) || new Date(deadline).toISOString() !== head.expiresAt))
    || (head.kind === "working" && head.expiresAt === null)) throw new MemoryConflict();
  const report = isReport(head);
  if (change.action === "revoke") return {close: "revoked"} as const;
  if (report || head.version >= 2_147_483_647) throw new MemoryConflict();
  return {
    close: "superseded",
    next: {
      projectId: head.projectId, agentId: head.agentId, kind: head.kind, expiresAt: head.expiresAt,
      lineageId: head.lineageId, version: head.version + 1, content: change.content,
    },
  } as const;
}
