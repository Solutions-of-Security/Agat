import { chatJson } from "./chatDeliveries";

export interface TelegramControlState {
  installationId: string;
  enabled: boolean;
  openConversations: number;
  controlVersion: string;
  webhookBusy?: true;
  webhookShared?: true;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export async function readTelegramControl(response: Response): Promise<TelegramControlState> {
  const value = await chatJson(response);
  if (!object(value) || typeof value.installationId !== "string" || !/^[1-9]\d{0,19}$/.test(value.installationId) ||
      typeof value.enabled !== "boolean" || !count(value.openConversations) ||
      typeof value.controlVersion !== "string" || !/^[1-9]\d{11,13}\.[0-9a-f]{64}$/.test(value.controlVersion) ||
      (value.webhookBusy !== undefined && value.webhookBusy !== true) ||
      (value.webhookShared !== undefined && value.webhookShared !== true)) {
    throw new Error("Не удалось проверить состояние Telegram");
  }
  return { installationId: value.installationId, enabled: value.enabled, openConversations: value.openConversations,
    controlVersion: value.controlVersion, ...(value.webhookBusy && { webhookBusy: true }),
    ...(value.webhookShared && { webhookShared: true }) };
}

export async function readTelegramChange(response: Response, preview: TelegramControlState) {
  const value = await chatJson(response);
  if (!object(value) || value.installationId !== preview.installationId || value.enabled !== !preview.enabled ||
      value.closedConversations !== (preview.enabled ? preview.openConversations : 0)) {
    throw new Error("Не удалось проверить результат операции с Telegram");
  }
}

const states = ["absent", "matches", "other-settings", "other-address"] as const;
export interface TelegramWebhook {
  configuration: typeof states[number];
  webhookVersion: string;
  controlVersion: string;
  installationId: string;
  pendingUpdateCount: number;
  lastErrorAt: number | null;
  lastSynchronizationErrorAt: number | null;
}

type WebhookAction = "register" | "unregister";

function unixTime(value: unknown): value is number | null {
  return value === null || (count(value) && value <= 253402300799);
}

export async function readWebhook(response: Response, preview: TelegramControlState): Promise<TelegramWebhook> {
  const result = await chatJson(response);
  if (!object(result)) throw new Error("Нет сведений о регистрации Telegram");
  const configuration = states.find(value => value === result.configuration);
  if (!configuration || result.installationId !== preview.installationId ||
      result.controlVersion !== preview.controlVersion ||
      typeof result.webhookVersion !== "string" || !/^[0-9a-f]{64}$/.test(result.webhookVersion) ||
      !count(result.pendingUpdateCount) || !unixTime(result.lastErrorAt) || !unixTime(result.lastSynchronizationErrorAt)) {
    throw new Error("Не удалось проверить ответ о регистрации Telegram");
  }
  return { installationId: preview.installationId, controlVersion: preview.controlVersion,
    webhookVersion: result.webhookVersion, configuration, pendingUpdateCount: result.pendingUpdateCount,
    lastErrorAt: result.lastErrorAt, lastSynchronizationErrorAt: result.lastSynchronizationErrorAt };
}

export function mayChangeWebhook(preview: TelegramControlState, review: TelegramWebhook, operation: WebhookAction) {
  return preview.installationId === review.installationId && preview.controlVersion === review.controlVersion &&
    !preview.webhookBusy && !preview.webhookShared && review.configuration !== "other-address" &&
    (operation === "register" || (!preview.enabled && review.configuration !== "absent"));
}

export async function readWebhookChange(response: Response, review: TelegramWebhook, operation: WebhookAction) {
  const result = await chatJson(response);
  const register = operation === "register";
  if (!object(result) || result.installationId !== review.installationId ||
      result.controlVersion !== review.controlVersion || result.webhookVersion !== review.webhookVersion ||
      result.registered !== register || (register ? result.removed !== undefined : result.removed !== true)) {
    throw new Error("Результат изменения регистрации Telegram не подтверждён");
  }
}
