import { parseStrictJson } from "../../../coordinator/src/strict-json";
import { validChatId } from "./chatTurns";

export const deliveryStates = {
  pending: "Ожидает отправки", sending: "Отправляется", retry: "Ожидает повтора",
  unknown: "Нет подтверждения", "dead-letter": "Доставка остановлена", delivered: "Доставлено",
};
export type DeliveryFilter = "all" | "attention";
export interface ChatDelivery {
  eventId: string;
  type: string;
  status: keyof typeof deliveryStates;
  deliveryVersion: string;
  created: number;
  due: number;
  attempts: number;
  replays: number;
  invalidContent?: true;
  obsolete?: true;
  approvalRestricted?: true;
  telegramPart?: { index: number; total: number };
}
export interface DeliveryPage { deliveries: ChatDelivery[]; nextBefore: string | null }

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const time = (value: unknown) => count(value) && Number.isFinite(new Date(value).getTime());

export function needsReview(status: string) {
  return status === "unknown" || status === "dead-letter";
}

function validPart(part: unknown, telegram: boolean) {
  return part === undefined || (telegram && object(part) && count(part.index) && count(part.total) &&
    Number(part.total) >= 2 && Number(part.total) <= 99 && Number(part.index) > 0 && Number(part.index) <= Number(part.total));
}

function isDelivery(item: unknown, telegram: boolean): item is ChatDelivery {
  return object(item) && validChatId(item.eventId) && typeof item.type === "string" && /^[a-z-]{1,48}$/.test(item.type) &&
    typeof item.status === "string" && Object.hasOwn(deliveryStates, item.status) &&
    typeof item.deliveryVersion === "string" && /^[0-9a-f]{64}$/.test(item.deliveryVersion) &&
    (item.invalidContent === undefined || (item.invalidContent === true && item.type === "invalid" && item.telegramPart === undefined)) &&
    time(item.created) && time(item.due) && count(item.attempts) && count(item.replays) && validPart(item.telegramPart, telegram);
}

export async function chatJson(response: Response, status: 200 | 201 = 200): Promise<unknown> {
  if (response.status !== status || response.redirected || response.headers.has("content-range") ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return;
  return parseStrictJson(new Uint8Array(await response.arrayBuffer()), "unsigned-integer");
}

type DeliverySource = "conversation" | "subscription";

function matches(value: Record<string, unknown>, id: string, source: DeliverySource) {
  return source === "subscription"
    ? validChatId(id) && value.subscriptionId === id && value.conversationId === undefined
    : value.conversationId === id && value.subscriptionId === undefined;
}

const noticeTypes = new Set(["completed", "failed", "cancelled", "approval-requested", "mcp-approval-requested", "signal-waiting"]);

export async function readDeliveryPage(response: Response, id: string, filter: DeliveryFilter,
  before?: string, telegram = false, source: DeliverySource = "conversation"): Promise<DeliveryPage> {
  const value = await chatJson(response);
  const invalid = new Error("Не удалось проверить список уведомлений.");
  if (!object(value) || !matches(value, id, source) || !Array.isArray(value.deliveries) || value.deliveries.length > 50) throw invalid;
  const deliveries: ChatDelivery[] = [];
  const ids = new Set([before]);
  for (const item of value.deliveries) {
    if (!isDelivery(item, telegram) || ids.has(item.eventId) || (filter === "attention" && !needsReview(item.status))) throw invalid;
    if (item.approvalRestricted !== undefined && (item.approvalRestricted !== true || source !== "subscription" ||
        (item.type !== "approval-requested" && item.type !== "mcp-approval-requested"))) throw invalid;
    if (item.obsolete !== undefined && (source !== "subscription" || item.obsolete !== true ||
        !needsReview(item.status) || item.invalidContent)) throw invalid;
    if (source === "subscription" && (telegram || (!item.invalidContent && !noticeTypes.has(item.type)))) throw invalid;
    ids.add(item.eventId);
    deliveries.push(item);
  }
  const nextBefore = value.nextBefore;
  if (nextBefore !== null && (!validChatId(nextBefore) || nextBefore !== deliveries.at(-1)?.eventId)) throw invalid;
  return { deliveries, nextBefore };
}

export async function readReplayReceipt(response: Response, id: string, item: ChatDelivery, source: DeliverySource = "conversation") {
  const value = await chatJson(response);
  if (!object(value) || !matches(value, id, source) || value.eventId !== item.eventId ||
      value.replayedVersion !== item.deliveryVersion || value.status !== "pending" ||
      !count(value.replays) || value.replays !== item.replays + 1) {
    throw new Error("Не удалось проверить постановку уведомления в очередь.");
  }
}
