import { createHash, createHmac } from "node:crypto";
import { a2aHttpRequest, isPartialResponse, type A2ATransportResponse } from "./a2a-transport.js";
import type { RunNotification } from "./chat-run-events.js";
import { parseStrictJson } from "./strict-json.js";

export interface ChatConfig {
  enabled: boolean;
  telegram?: { project: string; installation: string; token: string; secret: string };
  callback?: { project: string; url: string; secret: string };
}

function validProject(id: string | undefined): id is string {
  return Boolean(id && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id));
}

/** Secrets are read from the coordinator environment, never chat records or worker leases. */
export function chatConfig(env: NodeJS.ProcessEnv): ChatConfig {
  const config: ChatConfig = { enabled: env.AGAT_CHAT_ENABLED === "true" };
  if (!config.enabled) return config;
  const token = env.AGAT_TELEGRAM_BOT_TOKEN;
  const secret = env.AGAT_TELEGRAM_WEBHOOK_SECRET;
  const project = env.AGAT_TELEGRAM_PROJECT_ID;
  if (token || secret || project) {
    if (!token || !/^[1-9]\d{0,19}:[A-Za-z0-9_-]{24,200}$/.test(token)
        || !secret || !/^[A-Za-z0-9_-]{32,256}$/.test(secret) || !validProject(project)) {
      throw new Error("Проверьте AGAT_TELEGRAM_BOT_TOKEN, AGAT_TELEGRAM_WEBHOOK_SECRET и AGAT_TELEGRAM_PROJECT_ID");
    }
    config.telegram = { project, token, secret, installation: token.split(":")[0]! };
  }
  const callbackUrl = env.AGAT_CHAT_CALLBACK_URL;
  const callbackSecret = env.AGAT_CHAT_CALLBACK_SECRET;
  const callbackProject = env.AGAT_CHAT_CALLBACK_PROJECT_ID;
  if (callbackUrl || callbackSecret || callbackProject) {
    const url = callbackUrl && URL.canParse(callbackUrl) ? new URL(callbackUrl) : null;
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash
        || !callbackSecret || callbackSecret.length < 32 || !validProject(callbackProject)) {
      throw new Error("Проверьте AGAT_CHAT_CALLBACK_URL, AGAT_CHAT_CALLBACK_SECRET и AGAT_CHAT_CALLBACK_PROJECT_ID");
    }
    config.callback = { project: callbackProject, url: url.href, secret: callbackSecret };
  }
  return config;
}

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export interface TelegramInput { userId: string; updateId: string; messageId: string; date: number; text: string }
type ObjectRecord = Record<string, unknown>;
export const record = (input: unknown): ObjectRecord =>
  input && typeof input === "object" && !Array.isArray(input) ? input as ObjectRecord : {};
const positiveId = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;

// Check integer spelling before JSON rounding can turn a different value
// into a known sender, event or timestamp. Ignore unrelated fields such as
// locations and message entities, which may legitimately contain decimals.
const integerFields = new Set(["id", "update_id", "message_id", "date"]);
export const telegramNumbers = {
  child: "message", details: new Set(["from", "chat"]),
  record(_parent: ObjectRecord, key: string, value: number, source: string) {
    if (integerFields.has(key) && (!Number.isSafeInteger(value) || source !== String(value))) {
      throw new SyntaxError("Invalid Telegram integer");
    }
  },
};

// Commands and per-message consent must come directly from the bound user.
// Ordinary replies may contain a quoted message. Only the new text is used.
const privateTextFields = new Set([
  "message_id", "from", "chat", "date", "text", "entities", "link_preview_options", "effect_id", "paid_star_count",
  "reply_to_message", "external_reply", "quote", "reply_to_story", "reply_to_checklist_task_id", "reply_to_poll_option_id",
]);

export function telegramInput(body: unknown): TelegramInput | null {
  const update = record(body);
  const message = record(update.message);
  const from = record(message.from);
  const chat = record(message.chat);
  if (Object.keys(update).length !== 2 || !positiveId(update.update_id) || !positiveId(message.date)
      || !positiveId(message.message_id) || chat.type !== "private" || !positiveId(from.id)
      || from.id !== chat.id || from.is_bot !== false || chat.is_direct_messages !== undefined
      || Object.keys(message).some(key => !privateTextFields.has(key))
      || typeof message.text !== "string" || !message.text.trim() || message.text.length > 8192) return null;
  return { userId: String(from.id), updateId: String(update.update_id), messageId: String(message.message_id), date: Number(message.date), text: message.text.trim() };
}

// Split without breaking surrogate pairs; the limit is conservative in UTF-16 as well.
export function splitTelegram(text: string, limit = 4096): string[] {
  if (!Number.isSafeInteger(limit) || limit < 2 || limit > 4096) throw new RangeError("Некорректный размер части");
  if (!text) return [];
  const parts: string[] = [];
  const segments = new Intl.Segmenter("ru", { granularity: "grapheme" }).segment(text);
  const links = text.matchAll(/https?:\/\/[^\s<>"']+/gi);
  let link = links.next().value;
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + limit, text.length);
    while (link && link.index + link[0].length <= end) link = links.next().value;
    if (link && link.index > start && link.index < end && link[0].length <= limit) end = link.index;
    if (end < text.length) {
      const boundary = segments.containing(end)!.index;
      if (boundary > start) end = boundary;
      // One combining sequence can itself exceed the transport limit.
      else if (/[\ud800-\udbff]/.test(text[end - 1]!)) end--;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

// Include the event ID on multipart notifications. Reserve room for the
// entire heading before splitting and keep a trailing run link intact.
export function telegramParts(text: string, link?: string): string[] {
  if (text.length <= 4096) return text ? [text] : [];
  const limit = 4096 - 64;
  const newline = link && text.endsWith("\r\n" + link) ? "\r\n" : "\n";
  const suffix = link && text.endsWith(newline + link) ? newline + link : "";
  if (!suffix || suffix.length > limit) return splitTelegram(text, limit);
  const parts = splitTelegram(text.slice(0, -suffix.length), limit);
  if (parts.at(-1)!.length + suffix.length <= limit) parts[parts.length - 1] += suffix;
  else parts.push(suffix);
  return parts;
}

export interface TelegramPart { index: number; total: number }

export function telegramHeading(id: string, part: TelegramPart): string {
  return `Часть ${part.index} из ${part.total} · ${id}\n\n`;
}

interface EventMetadata {
  version: 1;
  eventId: string;
  sequence: number;
  type: string;
  projectId: string;
  telegramPart?: TelegramPart;
}
export type ChatEvent = EventMetadata & ({
  conversationId: string;
  turnId: string | null;
  runId: string | null;
  subscriptionId?: never;
} | (RunNotification & {
  conversationId: null;
  subscriptionId: string;
  turnId: null;
  telegramPart?: never;
}));

export interface Delivery {
  event: ChatEvent;
  telegram?: { recipient: string; text: string };
}
export type Outcome = { status: "delivered" | "dead-letter" | "unknown" | "retry"; delaySeconds?: number };
export type ChatDispatch = (start: () => void) => void;
export type ChatSender = (delivery: Delivery, beforeSend: () => void, dispatch?: ChatDispatch) => Promise<Outcome>;

const policy = { allowLoopback: false, maxResponseBytes: 64 * 1024, timeoutMs: 10_000 };
type PostJson = (url: string, body: string, headers: Record<string, string>, beforeSend: () => void,
  dispatch?: ChatDispatch) => ReturnType<typeof a2aHttpRequest>;
const postJson: PostJson = (url, body, headers, beforeSend, dispatch) => a2aHttpRequest(url, {
  method: "POST", signal: AbortSignal.timeout(12_000), headers: { accept: "application/json", "content-type": "application/json", ...headers }, body,
  beforeSend, dispatch,
}, policy);

function telegramResponse(response: A2ATransportResponse): ObjectRecord | undefined {
  if (isPartialResponse(response) || response.duplicateHeaders?.includes("content-type") ||
    response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return;
  }
  try {
    const payload = record(parseStrictJson(response.body, "round-trip"));
    if (typeof payload.ok === "boolean") return payload;
  } catch { /* A malformed receipt cannot confirm a send or authorize another. */ }
}

function matchesMessage(payload: ObjectRecord, bot: NonNullable<ChatConfig["telegram"]>, telegram: NonNullable<Delivery["telegram"]>) {
  const message = record(payload.result);
  const chat = record(message.chat);
  const from = record(message.from);
  const plain = (text: string) => text.replaceAll("\r\n", "\n").trim();
  return payload.error_code === undefined && payload.parameters === undefined &&
    positiveId(message.message_id) && positiveId(message.date) &&
    message.business_connection_id === undefined && message.sender_business_bot === undefined && message.sender_chat === undefined &&
    message.message_thread_id === undefined && message.is_topic_message === undefined && message.direct_messages_topic === undefined &&
    chat.type === "private" && positiveId(chat.id) && String(chat.id) === telegram.recipient &&
    from.is_bot === true && positiveId(from.id) && String(from.id) === bot.installation &&
    typeof message.text === "string" && plain(message.text) !== "" && plain(message.text) === plain(telegram.text);
}

// Accept all three HTTP-date forms. Date.parse alone also accepts strings
// like "-1" and interprets asctime in the local time zone.
function httpDate(value: string, now: number): number | undefined {
  let canonical = value;
  const short = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( [1-9]|\d\d) (\d\d:\d\d:\d\d) (\d{4})$/.exec(value);
  const old = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d\d)-([A-Z][a-z]{2})-(\d\d) (\d\d:\d\d:\d\d) GMT$/.exec(value);
  if (short) {
    canonical = `${short[1]}, ${short[3]!.trim().padStart(2, "0")} ${short[2]} ${short[5]} ${short[4]} GMT`;
  } else if (old) {
    const limit = new Date(now);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    const year = limit.getUTCFullYear() - ((limit.getUTCFullYear() - Number(old[4])) % 100);
    const format = (y: number) => `${old[1]!.slice(0, 3)}, ${old[2]} ${old[3]} ${y} ${old[5]} GMT`;
    canonical = format(year);
    if (Date.parse(canonical) > limit.getTime()) canonical = format(year - 100);
  } else if (!/^[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(value)) return;
  const time = Date.parse(canonical);
  if (Number.isFinite(time) && new Date(time).toUTCString() === canonical) return time;
}

function retryOutcome(response: A2ATransportResponse, telegram?: unknown): Outcome {
  if (telegram !== undefined && (typeof telegram !== "number" || !Number.isSafeInteger(telegram) || telegram < 0)) {
    return { status: "dead-letter" };
  }
  if (response.duplicateHeaders?.includes("retry-after")) return { status: "dead-letter" };
  const header = response.headers["retry-after"]?.trim();
  let delaySeconds = typeof telegram === "number" ? telegram : undefined;
  if (header !== undefined) {
    let wait: number;
    if (/^\d+$/.test(header)) {
      wait = Number(header);
      if (!Number.isSafeInteger(wait)) return { status: "dead-letter" };
    } else {
      const now = Date.now();
      const after = httpDate(header, now);
      if (response.duplicateHeaders?.includes("date")) return { status: "dead-letter" };
      const date = response.headers.date;
      const start = date === undefined ? now : httpDate(date.trim(), now);
      if (after === undefined || start === undefined) return { status: "dead-letter" };
      wait = Math.ceil((after - start) / 1000);
    }
    delaySeconds = Math.max(delaySeconds ?? 0, wait);
  }
  return { status: "retry", delaySeconds };
}

export function createChatSender(config: ChatConfig, post = postJson): ChatSender {
  return async ({ event, telegram }, beforeSend, dispatch) => {
    if (telegram) {
      const bot = config.telegram;
      if (!bot || bot.project !== event.projectId) return { status: "dead-letter" };
      const response = await post(`https://api.telegram.org/bot${bot.token}/sendMessage`, JSON.stringify({
        chat_id: telegram.recipient, text: telegram.text, protect_content: true, link_preview_options: { is_disabled: true },
      }), {}, beforeSend, dispatch);
      const payload = telegramResponse(response);
      if (!payload || response.status === 408 || response.status >= 500) return { status: "unknown" };
      if (payload.ok) {
        return { status: response.status === 200 && matchesMessage(payload, bot, telegram) ? "delivered" : "unknown" };
      }
      // A conflicting success/result must never trigger an automatic resend.
      const code = response.status === 200 ? payload.error_code : response.status;
      if (payload.result !== undefined || typeof code !== "number" || !Number.isInteger(code) ||
        code < 400 || code >= 500 || code === 408 || (payload.error_code !== undefined && payload.error_code !== code)) {
        return { status: "unknown" };
      }
      if (code === 429) {
        const parameters = payload.parameters;
        if (parameters !== undefined && (!parameters || typeof parameters !== "object" || Array.isArray(parameters))) {
          return { status: "dead-letter" };
        }
        return retryOutcome(response, record(parameters).retry_after);
      }
      return { status: "dead-letter" };
    }
    const callback = config.callback;
    if (!callback || callback.project !== event.projectId) return { status: "dead-letter" };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify(event);
    const signature = createHmac("sha256", callback.secret).update(timestamp + "." + body).digest("hex");
    const response = await post(callback.url, body, {
      "x-agat-timestamp": timestamp, "x-agat-signature": "sha256=" + signature, "idempotency-key": event.eventId,
    }, beforeSend, dispatch);
    if (isPartialResponse(response)) return { status: "unknown" };
    if (response.status >= 200 && response.status < 300) return { status: "delivered" };
    if (response.status >= 500 || response.status === 429 || response.status === 408) return retryOutcome(response);
    return { status: "dead-letter" };
  };
}

type TelegramBot = NonNullable<ChatConfig["telegram"]>;

function webhookUrl(origin: string) {
  const url = new URL("/api/v1/chat/telegram/webhook", origin);
  if (url.protocol !== "https:" || url.username || url.password || !["", "80", "88", "8443"].includes(url.port)) {
    throw new Error("Для Telegram требуется публичный HTTPS origin на порту 443, 80, 88 или 8443");
  }
  return url.href;
}

// The webhook secret is write-only. Even a matching configuration does not
// confirm the secret, a working endpoint, or the delivery of any update.
export interface TelegramWebhookInfo {
  configuration: "absent" | "other-address" | "other-settings" | "matches";
  pendingUpdateCount: number;
  lastErrorAt: number | null;
  lastSynchronizationErrorAt: number | null;
  webhookVersion?: string;
}

function optionalUnixSeconds(value: unknown) {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 253402300799) {
    throw new Error("Некорректное время события");
  }
  return value;
}

function validWebhookFields(info: ObjectRecord) {
  const count = info.max_connections;
  const updates = info.allowed_updates;
  return typeof info.url === "string" && (info.url === "" || URL.canParse(info.url)) &&
    typeof info.has_custom_certificate === "boolean" &&
    (count === undefined || (typeof count === "number" && Number.isSafeInteger(count) && count > 0 && count <= 100)) &&
    (updates === undefined || (Array.isArray(updates) && updates.every(name => typeof name === "string" && name !== ""))) &&
    (info.ip_address === undefined || typeof info.ip_address === "string") &&
    (info.last_error_message === undefined || typeof info.last_error_message === "string");
}

export async function checkWebhook(bot: TelegramBot, origin: string, beforeSend: () => void,
  post = postJson, dispatch?: ChatDispatch, controlVersion?: string): Promise<TelegramWebhookInfo> {
  const expected = webhookUrl(origin);
  try {
    const response = await post(`https://api.telegram.org/bot${bot.token}/getWebhookInfo`, "{}", {}, beforeSend, dispatch);
    const payload = telegramResponse(response);
    const info = record(payload?.result);
    const pending = info.pending_update_count;
    if (response.status === 200 && payload?.ok === true && payload.error_code === undefined && payload.parameters === undefined &&
        validWebhookFields(info) && typeof pending === "number" && Number.isSafeInteger(pending) && pending >= 0) {
      const settings = !info.has_custom_certificate && info.max_connections === 1 &&
        Array.isArray(info.allowed_updates) && info.allowed_updates.length === 1 && info.allowed_updates[0] === "message";
      return {
        configuration: info.url === "" ? "absent" : info.url !== expected ? "other-address"
          : settings ? "matches" : "other-settings",
        pendingUpdateCount: pending, lastErrorAt: optionalUnixSeconds(info.last_error_date),
        lastSynchronizationErrorAt: optionalUnixSeconds(info.last_synchronization_error_date),
        // Delivery counters, errors and the resolved IP may change independently.
        // Bind the local review to the actual destination and settings, including
        // changes within the same "other-settings" category.
        ...(controlVersion && { webhookVersion: createHmac("sha256", bot.secret).update(JSON.stringify([
          "agat.telegram-webhook.v1", controlVersion, info.url, info.has_custom_certificate,
          info.max_connections, info.allowed_updates,
        ])).digest("hex") }),
      };
    }
  } catch { /* The response, including URLs, error messages and IPs, stays private. */ }
  throw new Error("Telegram не подтвердил состояние webhook");
}

async function changeWebhook(bot: TelegramBot, method: "setWebhook" | "deleteWebhook", body: object,
  beforeSend: () => void, post: PostJson, dispatch?: ChatDispatch): Promise<void> {
  try {
    const response = await post(`https://api.telegram.org/bot${bot.token}/${method}`, JSON.stringify(body), {}, beforeSend, dispatch);
    const payload = telegramResponse(response);
    if (response.status === 200 && payload?.ok === true && payload.result === true &&
        payload.error_code === undefined && payload.parameters === undefined) return;
  } catch { /* No upstream URL, token or response in the API error. */ }
  throw new Error(method === "deleteWebhook" ? "Telegram не подтвердил удаление webhook"
    : "Telegram не подтвердил регистрацию webhook. Проверьте конфигурацию и статус у провайдера.");
}

export function unregisterWebhook(bot: TelegramBot, beforeSend: () => void, post = postJson, dispatch?: ChatDispatch) {
  return changeWebhook(bot, "deleteWebhook", { drop_pending_updates: false }, beforeSend, post, dispatch);
}

/** Called only by an installation admin. Never interpolate Telegram errors (may contain secrets). */
export async function registerWebhook(bot: TelegramBot, origin: string, beforeSend: () => void,
  post = postJson, dispatch?: ChatDispatch): Promise<void> {
  return changeWebhook(bot, "setWebhook", {
    url: webhookUrl(origin), secret_token: bot.secret, allowed_updates: ["message"], max_connections: 1,
  }, beforeSend, post, dispatch);
}
