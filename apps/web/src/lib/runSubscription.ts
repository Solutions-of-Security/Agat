import { validChatId } from "./chatTurns";
import { chatJson } from "./chatDeliveries";

export interface RunWatch {
  id: string;
  closed: boolean;
  deadline: number;
  finalQueued: boolean;
  deliveryIssues: number;
  canReplay: boolean;
}

export interface SubscriptionState {
  targetVersion: string | null;
  subscription: RunWatch | null;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validSubscription(value: unknown): value is RunWatch {
  return object(value) && validChatId(value.id) &&
    typeof value.closed === "boolean" && typeof value.finalQueued === "boolean" &&
    typeof value.canReplay === "boolean" && !(value.closed && value.canReplay) &&
    typeof value.deadline === "number" && Number.isSafeInteger(value.deadline) &&
    value.deadline > 0 && Number.isFinite(new Date(value.deadline).getTime()) &&
    typeof value.deliveryIssues === "number" && Number.isSafeInteger(value.deliveryIssues) && value.deliveryIssues >= 0;
}

export async function readSubscription(response: Response, runId: string, instanceId: string | null): Promise<SubscriptionState> {
  const value = await chatJson(response);
  const invalid = new Error("Не удалось проверить сведения о подписке.");
  if (!object(value) || !validChatId(runId) || value.runId !== runId ||
      value.instanceId !== instanceId || !(instanceId === null || validChatId(instanceId))) throw invalid;
  const { targetVersion, subscription } = value;
  if (targetVersion !== null && (typeof targetVersion !== "string" ||
      !/^[1-9]\d{12,14}\.[0-9a-f]{64}$/.test(targetVersion) || subscription !== null)) throw invalid;
  if (subscription !== null && !validSubscription(subscription)) throw invalid;
  return { targetVersion, subscription };
}

export async function readSubscriptionReceipt(response: Response, runId: string, disabling?: string) {
  const value = await chatJson(response);
  if (!object(value) || !validChatId(runId) || value.runId !== runId || !validChatId(value.subscriptionId) ||
      value.closed !== (disabling !== undefined) || (disabling !== undefined && disabling !== value.subscriptionId)) {
    throw new Error("Не удалось подтвердить изменение подписки.");
  }
  return value.subscriptionId;
}
