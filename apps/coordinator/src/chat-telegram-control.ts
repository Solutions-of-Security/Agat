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
  const conversations = db.prepare(`SELECT s.id FROM chat_sessions s
    JOIN local_channel_bindings b ON b.id = s.binding AND b.project_id = s.project AND b.subject = s.subject
    WHERE s.project = ? AND s.closed = 0 AND b.provider = 'telegram' AND b.installation_id = ?
    ORDER BY s.id`).all(bot.project, bot.installation).map(row => String(row.id));
  // Bind the decision to the exact set, even if one conversation is replaced
  // and the count stays the same. The administrator sees only the count.
  const signature = createHmac("sha256", bot.secret).update(JSON.stringify([
    "agat.telegram-control.v1", credential, bot.project, bot.installation, origin, bot.token,
    state.revision, state.enabled, conversations, expires,
  ])).digest("hex");
  return { conversations, preview: { installationId: bot.installation, enabled: state.enabled,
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
