import { parseStrictJson } from "../../../coordinator/src/strict-json";

export interface ChatMessage {
  eventId: string;
  historyVersion: string;
  text: string;
  publicContextCode: string | null;
}

export function validHistoryVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function validChatId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

// A completed HTTP request alone does not establish which message was accepted.
export async function readChatReceipt(response: Response, conversationId: string, eventId: string) {
  const invalid = new Error("Не удалось подтвердить приём сообщения.");
  if (response.status !== 200 || response.redirected || response.headers.has("content-range") ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw invalid;
  const value = parseStrictJson(new Uint8Array(await response.arrayBuffer()));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid;
  const record = value as Record<string, unknown>;
  if (record.conversationId !== conversationId || record.eventId !== eventId ||
      typeof record.duplicate !== "boolean" || !validChatId(record.turnId) || !validChatId(record.runId)) throw invalid;
  return { turnId: record.turnId, runId: record.runId, duplicate: record.duplicate };
}
