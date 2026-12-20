import { createHmac, randomUUID } from "node:crypto";
import type { ChatConfig } from "./chat-transport.js";
import type { SyncDatabase } from "./sync-database.js";

type Bot = NonNullable<ChatConfig["telegram"]>;

export function telegramState(db: SyncDatabase, bot: Bot) {
  const row = db.prepare("SELECT enabled, revision FROM chat_telegram_controls WHERE project = ? AND installation = ?")
    .get(bot.project, bot.installation);
  // Installations provisioned from the environment predate local controls.
  return row ? { enabled: row.enabled === 1, revision: String(row.revision) } : { enabled: true, revision: null };
}

export function telegramControl(db: SyncDatabase, bot: Bot, credential: string, origin: string,
  now: number, previous?: string) {
  const expires = previous === undefined ? now + 900_000 : Number(previous.split(".", 1)[0]);
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + 900_000) return null;
  const state = telegramState(db, bot);
  const operation = webhookOperation(db, bot, now);
  const shared = webhookShared(db, bot);
  const conversations = db.prepare(`SELECT s.id FROM chat_sessions s
    JOIN local_channel_bindings b ON b.id = s.binding AND b.project_id = s.project AND b.subject = s.subject
    WHERE s.project = ? AND s.closed = 0 AND b.provider = 'telegram' AND b.installation_id = ?
    ORDER BY s.id`).all(bot.project, bot.installation).map(row => String(row.id));
  // Bind the decision to the exact set, even if one conversation is replaced
  // and the count stays the same. The administrator sees only the count.
  const signature = createHmac("sha256", bot.secret).update(JSON.stringify([
    "agat.telegram-control.v2", credential, bot.project, bot.installation, origin, bot.token,
    state.revision, state.enabled, conversations, operation.id, operation.busy, shared, expires,
  ])).digest("hex");
  return { conversations, expires, preview: { installationId: bot.installation, enabled: state.enabled,
    ...(operation.busy && { webhookBusy: true }), ...(shared && { webhookShared: true }),
    openConversations: conversations.length, controlVersion: expires + "." + signature } };
}

// Caller rechecks the preview and closes the affected queues under the same
// SQLite write lock. Always rotate the revision, including off -> on -> off.
export function changeTelegramState(db: SyncDatabase, bot: Bot, enabled: boolean) {
  const revision = randomUUID();
  const saved = db.prepare(`INSERT INTO chat_telegram_controls(project,installation,enabled,revision) VALUES(?,?,?,?)
    ON CONFLICT(project,installation) DO UPDATE SET enabled = excluded.enabled, revision = excluded.revision`)
    .run(bot.project, bot.installation, enabled ? 1 : 0, revision);
  const current = telegramState(db, bot);
  return Number(saved.changes) === 1 && current.revision === revision && current.enabled === enabled;
}

// A bot has one webhook even if multiple projects or coordinator processes
// share this database. A timed-out request may already have reached Telegram.
// Keep its reservation until expiry and never replay that operation.
export function webhookOperation(db: SyncDatabase, bot: Bot, now: number) {
  const row = db.prepare("SELECT id, deadline FROM chat_telegram_webhooks WHERE installation = ?").get(bot.installation);
  return { id: row ? String(row.id) : null, busy: Boolean(row && Number(row.deadline) > now) };
}

export function reserveWebhook(db: SyncDatabase, bot: Bot, now: number) {
  const id = randomUUID();
  const saved = db.prepare(`INSERT INTO chat_telegram_webhooks(installation, id, deadline) VALUES(?,?,?)
    ON CONFLICT(installation) DO UPDATE SET id = excluded.id, deadline = excluded.deadline
    WHERE chat_telegram_webhooks.deadline <= ?`).run(bot.installation, id, now + 60_000, now);
  return Number(saved.changes) === 1 ? id : null;
}

export function releaseWebhook(db: SyncDatabase, bot: Bot, id: string) {
  // Keep the generation to invalidate previews from before the change.
  db.prepare("UPDATE chat_telegram_webhooks SET deadline = 0 WHERE installation = ? AND id = ?").run(bot.installation, id);
}

// Older installations have no control row until the first local toggle.
// A binding in such a project is sufficient evidence of a shared webhook.
export function webhookShared(db: SyncDatabase, bot: Bot) {
  return Boolean(db.prepare(`SELECT 1 WHERE EXISTS (
      SELECT 1 FROM chat_telegram_controls WHERE installation = ? AND project <> ? AND enabled = 1
    ) OR EXISTS (
      SELECT 1 FROM local_channel_bindings b
      WHERE b.provider = 'telegram' AND b.installation_id = ? AND b.project_id <> ?
        AND NOT EXISTS (SELECT 1 FROM chat_telegram_controls c
          WHERE c.project = b.project_id AND c.installation = b.installation_id AND c.enabled = 0)
    )`).get(bot.installation, bot.project, bot.installation, bot.project));
}

export function renewWebhook(db: SyncDatabase, bot: Bot, id: string, now: number) {
  const saved = db.prepare(`UPDATE chat_telegram_webhooks SET deadline = ?
    WHERE installation = ? AND id = ? AND deadline > ?`).run(now + 60_000, bot.installation, id, now);
  return Number(saved.changes) === 1;
}
