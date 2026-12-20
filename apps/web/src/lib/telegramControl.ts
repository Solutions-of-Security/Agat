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
