import type { SyncDatabase } from "./sync-database.js";

export function mcpStartLimit(input: unknown = 60): number {
  const limit = typeof input === "string" && /^\d+$/.test(input.trim()) ? Number(input) : input;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 2_147_483_647) {
    throw new Error("AGAT_MCP_TOOL_STARTS_PER_MINUTE требует положительное целое число до 2147483647");
  }
  return limit;
}

export class McpStartLimitExceeded extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Достигнут лимит запусков MCP. Голос не сохранён. Повторите согласование через ${retryAfterSeconds} сек., если запрос ещё действует.`);
  }
}

export const MCP_START_DENIED = "Достигнут минутный лимит запусков этого сервера MCP. Вызов не отправлен.";

// The caller holds the server write lock until started_at commits. Use a
// fresh statement and a shared clock after any wait, including after a
// failover. A lowered limit may leave more than a full window of starts.
export function mcpStartWindowSql(dialect: SyncDatabase["dialect"]) {
  const clock = dialect === "postgresql" ? "floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint" : "NULL";
  return `SELECT (
    SELECT started_at FROM mcp_tool_calls
    WHERE project_id = ? AND server_id = ? AND started_at IS NOT NULL
    ORDER BY started_at DESC LIMIT 1 OFFSET ?
  ) AS boundary, ${clock} AS now_ms`;
}

export function mcpStartWindow(db: SyncDatabase, project: string, serverId: string, limit: number) {
  const row = db.prepare(mcpStartWindowSql(db.dialect)).get(project, serverId, limit - 1);
  const now = db.dialect === "postgresql" ? Number(row?.now_ms) : Date.now();
  const boundary = row?.boundary === null ? null : Date.parse(String(row?.boundary));
  if (!Number.isSafeInteger(now) || (boundary !== null && !Number.isFinite(boundary))) {
    throw new Error("Не удалось проверить время запусков MCP");
  }
  const remaining = boundary === null ? 0 : Math.max(0, boundary + 60_000 - now);
  return { startedAt: new Date(now).toISOString(), retryAfterSeconds: Math.ceil(remaining / 1000) };
}
