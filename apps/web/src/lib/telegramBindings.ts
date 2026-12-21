import { chatJson } from "./chatDeliveries";

export type BotTarget = { projectId: string; installationId: string };
export type BotUser = { externalUserId: string; subject: string };
export type UserBinding = BotUser & { id: string };
export type BotPage = { bindings: UserBinding[]; next: string | null };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

export function botTarget(value: unknown, projectId: string): BotTarget | undefined {
  if (object(value) && value.projectId === projectId && typeof value.installationId === "string"
    && /^[1-9]\d{0,19}$/.test(value.installationId)) return { projectId, installationId: value.installationId };
}

export const validBotUserId = (value: string) => /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
export const validBotSubject = (value: string) => value.startsWith("local-user:") && id(value.slice("local-user:".length));

function matches(value: unknown, target: BotTarget): value is Record<string, unknown> {
  return object(value) && value.projectId === target.projectId && value.installationId === target.installationId;
}

function binding(value: unknown): UserBinding {
  if (!object(value) || !id(value.id) || typeof value.subject !== "string" || !validBotSubject(value.subject)
      || typeof value.externalUserId !== "string" || !value.externalUserId.length || value.externalUserId.length > 128) {
    throw new Error("Некорректная привязка Telegram");
  }
  return { id: value.id, subject: value.subject, externalUserId: value.externalUserId };
}

export async function readBotPage(response: Response, target: BotTarget, after = ""): Promise<BotPage> {
  const result = await chatJson(response);
  if (!matches(result, target) || !Array.isArray(result.bindings) || result.bindings.length > 50) {
    throw new Error("Не удалось проверить список пользователей");
  }
  const bindings = result.bindings.map(binding);
  const { next } = result;
  if (bindings.some((row, index) => row.id <= (bindings[index - 1]?.id ?? after))
    || new Set(bindings.map(row => row.externalUserId)).size !== bindings.length
    || (next !== null && (!id(next) || bindings.length !== 50 || next !== bindings.at(-1)?.id))) {
    throw new Error("Нарушен порядок привязок");
  }
  return { bindings, next };
}

export async function checkNewBinding(response: Response, target: BotTarget, user: BotUser) {
  const result = await chatJson(response, 201);
  if (!matches(result, target) || result.provider !== "telegram" || binding(result).subject !== user.subject
    || result.externalUserId !== user.externalUserId || !validBotUserId(user.externalUserId)) {
    throw new Error("Не удалось проверить новую привязку");
  }
}

export function checkBindingRemoval(response: Response) {
  if (response.status !== 204 || response.redirected || response.headers.has("content-range")) {
    throw new Error("Не удалось проверить удаление привязки");
  }
}
