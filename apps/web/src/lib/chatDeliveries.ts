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
}
export interface DeliveryPage { deliveries: ChatDelivery[]; nextBefore: string | null }

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const time = (value: unknown) => count(value) && Number.isFinite(new Date(value).getTime());

export function needsReview(status: string) {
  return status === "unknown" || status === "dead-letter";
}

function isDelivery(item: unknown): item is ChatDelivery {
  return object(item) && validChatId(item.eventId) && typeof item.type === "string" && /^[a-z-]{1,48}$/.test(item.type) &&
    typeof item.status === "string" && Object.hasOwn(deliveryStates, item.status) &&
    typeof item.deliveryVersion === "string" && /^[0-9a-f]{64}$/.test(item.deliveryVersion) &&
    time(item.created) && time(item.due) && count(item.attempts) && count(item.replays);
}

async function chatJson(response: Response): Promise<unknown> {
  if (response.status !== 200 || response.redirected || response.headers.has("content-range") ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return;
  return parseStrictJson(new Uint8Array(await response.arrayBuffer()), "unsigned-integer");
}

export async function readDeliveryPage(response: Response, id: string, filter: DeliveryFilter, before?: string): Promise<DeliveryPage> {
  const value = await chatJson(response);
  const invalid = new Error("Не удалось проверить список уведомлений.");
  if (!object(value) || value.conversationId !== id || !Array.isArray(value.deliveries) || value.deliveries.length > 50) throw invalid;
  const deliveries: ChatDelivery[] = [];
  const ids = new Set([before]);
  for (const item of value.deliveries) {
    if (!isDelivery(item) || ids.has(item.eventId) || (filter === "attention" && !needsReview(item.status))) throw invalid;
    ids.add(item.eventId);
    deliveries.push(item);
  }
  const nextBefore = value.nextBefore;
  if (nextBefore !== null && (!validChatId(nextBefore) || nextBefore !== deliveries.at(-1)?.eventId)) throw invalid;
  return { deliveries, nextBefore };
}

export async function readReplayReceipt(response: Response, id: string, item: ChatDelivery) {
  const value = await chatJson(response);
  if (!object(value) || value.conversationId !== id || value.eventId !== item.eventId ||
      value.replayedVersion !== item.deliveryVersion || value.status !== "pending" ||
      !count(value.replays) || value.replays !== item.replays + 1) {
    throw new Error("Не удалось проверить постановку уведомления в очередь.");
  }
}
