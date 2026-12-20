import { randomUUID } from "node:crypto";
import { APPROVE_ROLES, hasAllowedRole } from "./access-policy.js";
import {
  changeTelegramState, releaseWebhook, renewWebhook, reserveWebhook, telegramControl, telegramState, webhookOperation, webhookShared,
} from "./chat-telegram-control.js";
import { deliveryId, readRunDeliverySource } from "./chat-run-events.js";
import { migrateSubscriptions, observeSubscription, SubscriptionRecovery, subscriptionEvent, targetVersion,
  type Subscription } from "./chat-run-subscriptions.js";
import type { SyncDatabase } from "./sync-database.js";
import type { AgatStore } from "./database.js";
import { AuthenticationError, hasInstallationAdminAccess, type AuthContext } from "./auth.js";
import { enterLocalIdentity, withLocalIdentityScope } from "./local-identity-context.js";
import { telegramUserId } from "./local-identity-contract.js";
import type { LocalIdentityProvider } from "./local-identities.js";
import { EXECUTOR, isBinding, pinned } from "./model-connections.js";
import { approvedReference } from "./model-transfer-policy.js";
import { parseStrictJson } from "./strict-json.js";
import { tokensEqual } from "./security.js";
import {
  checkWebhook, createChatSender, digest, record, registerWebhook, telegramHeading, telegramInput, telegramParts,
  unregisterWebhook, type ChatConfig, type ChatDispatch, type ChatEvent, type ChatSender, type Outcome, type TelegramInput,
} from "./chat-transport.js";

type Actor = AuthContext & { projectId: string };
type Session = Partial<Pick<Subscription, "watch_after" | "watch_done" | "watch_run" | "watch_instance">> & {
  id: string; project: string; subject: string; credential: string; agent: string;
  history_epoch: string; definition: string; external: string | null; binding: string | null; callback: string | null; closed: number; opened: number; deadline: number;
};
type Turn = { id: string; run: string; prompt: string; status: string; answer: string | null };
type Outgoing = { seq: number; id: string; session: string; body: string; text: string | null; attempts: number };
type Claimed = Outgoing & { attemptId: string };
type DeliveryState = {
  eventId: string; status: string; attempts: number; replays: number; due: number; attemptId: string | null;
  seq: number; body: string; text: string | null;
};
const deliveryFields = "id AS eventId, status, attempts, replays, due, attempt_id AS attemptId, seq, body, text";

const telegramRunStates = new Map([
  ["queued", "в очереди"], ["running", "выполняется"], ["waiting_approval", "ожидает согласования"],
  ["waiting_external", "ожидает внешнего события"], ["compensating", "выполняется откат"],
  ["completed", "завершён"], ["cancelled", "отменён"], ["failed", "ошибка выполнения"],
]);
const unsupportedCommand = "Команда не выполнена. Для согласования войдите в Агат. /status — ссылка на запуск, /help — команды. Чтобы отправить текст, начните с пояснения.";

function mayApprove(actor: AuthContext) {
  return actor.scopes?.has("approve") === true && hasAllowedRole(actor.roles, APPROVE_ROLES);
}

function approvalNotice(event: ChatEvent | undefined) {
  return event?.subscriptionId != null && (event.type === "approval-requested" || event.type === "mcp-approval-requested");
}

function deliveryScope(session: Session) {
  return session.watch_run != null ? { subscriptionId: session.id } : { conversationId: session.id };
}

function deliveryVersion(sessionId: string, row: DeliveryState) {
  return digest(JSON.stringify([
    sessionId, row.seq, row.eventId, row.status, row.attemptId, row.attempts, row.replays, row.due, row.body, row.text,
  ]));
}
// Queue metadata and the message text are persisted separately. Never
// present a part label, authorize a replay or send a mismatched pair.
function storedEvent(session: Session, id: string, seq: number, body: string, text: string | null,
  current?: { db: SyncDatabase; now: number }): (ChatEvent & { statusApproval?: number }) | undefined {
  if (typeof body !== "string" || (text !== null && typeof text !== "string")) return;
  let raw;
  try { raw = record(parseStrictJson(Buffer.from(body), "unsigned-integer")); }
  catch { return; }
  const { type, turnId, runId } = raw;
  if (raw.version !== 1 || raw.eventId !== id || raw.sequence !== seq || raw.projectId !== session.project) return;
  if (session.watch_run != null) {
    if (session.binding !== null || !session.callback || text !== null) return;
    return subscriptionEvent(session as Subscription, id, seq, raw, current);
  }
  if (raw.subscriptionId !== undefined || raw.conversationId !== session.id || typeof type !== "string" || !/^[a-z-]{1,48}$/.test(type) ||
      !(turnId === null || typeof turnId === "string") || !(runId === null || typeof runId === "string") ||
      (session.binding ? !text || text.length > 4096 : text !== null)) return;
  const event: ChatEvent = { version: 1, eventId: id, type, sequence: seq, projectId: session.project,
    conversationId: session.id, turnId, runId };
  if (raw.telegramPart !== undefined || raw.partHash !== undefined ||
      (text && /^Часть \d+ из \d+ · /.test(text) && text.split("\n", 1)[0]?.endsWith(" · " + id))) {
    const { index, total } = record(raw.telegramPart);
    if (!session.binding || !text || typeof index !== "number" || typeof total !== "number" ||
        !Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || index > total || total < 2 || total > 99 ||
        raw.partHash !== digest(text) || !text.startsWith(telegramHeading(id, { index, total }))) return;
    event.telegramPart = { index, total };
  }
  if (type === "status" && session.binding && deliveryId(runId) && deliveryId(turnId) && !event.telegramPart &&
      typeof raw.statusApproval === "number" && Number.isSafeInteger(raw.statusApproval) && raw.statusApproval > 0) {
    return { ...event, statusApproval: raw.statusApproval };
  }
  return event;
}

const DAY = 86400_000;
const RETENTION = 30 * DAY;
const MAX_ATTEMPTS = 5;
const MAX_RESULT = 64_000;
const terminal = new Set(["completed", "failed", "cancelled"]);
const route = "/api/v1/chat/";

export class ChatError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

class StatusLinkWithdrawn extends ChatError {}

type QueuePosition = { due: number; seq: number };

class ClaimError extends ChatError {
  readonly position: QueuePosition;
  constructor({ due, seq }: QueuePosition, cause?: unknown) {
    super(503, "Не удалось начать доставку");
    this.position = { due, seq };
    this.cause = cause;
  }
}

// The original payload hash stays readable by earlier builds. Bind new API
// receipts separately so a restored pointer cannot silently select a second
// turn with identical text or another run in the same project.
function receiptHash(session: Session, eventKey: string, payloadHash: string, turnId: string, runId: string) {
  return digest(JSON.stringify([session.project, session.subject, session.id, eventKey, payloadHash, turnId, runId]));
}

const required = (value: unknown, max = 120) => {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000\uD800-\uDFFF]/u.test(value)) {
    throw new ChatError(400, "Некорректное поле диалога");
  }
  return value.trim();
};

/**
 * SQLite lite shares one write transaction with createRun. An incoming update,
 * run, turn and ack are either all committed, or all rolled back. The run's
 * immutable stage snapshot and terminal row are the durable source of truth.
 */
export class ChatService {
  private readonly db;
  private stopped = false;
  private processing = false;
  private lastCleanup = 0;
  private readonly subscriptions = new SubscriptionRecovery();
  private afterSession = "";
  private afterExpiry = "";
  private afterTimeout?: QueuePosition;
  private afterClaimError?: QueuePosition;

  constructor(private readonly store: AgatStore, private readonly auth: LocalIdentityProvider,
    private readonly config: ChatConfig, private readonly send: ChatSender = createChatSender(config),
    private readonly clock = Date.now) {
    this.db = store.db;
    store.atomic(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS chat_sessions (
          id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), subject TEXT NOT NULL,
          credential TEXT NOT NULL, agent TEXT NOT NULL, definition TEXT NOT NULL, external TEXT, binding TEXT, callback TEXT,
          closed INTEGER NOT NULL DEFAULT 0, opened INTEGER NOT NULL, deadline INTEGER NOT NULL,
          history_epoch TEXT NOT NULL DEFAULT ''
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_binding ON chat_sessions(binding) WHERE closed = 0;
        CREATE INDEX IF NOT EXISTS idx_chat_owner ON chat_sessions(project, subject, deadline);
        CREATE TABLE IF NOT EXISTS chat_telegram_webhooks (
          installation TEXT PRIMARY KEY NOT NULL, id TEXT NOT NULL, deadline INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_telegram_controls (
          project TEXT NOT NULL, installation TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
          revision TEXT NOT NULL, PRIMARY KEY(project, installation)
        );
        CREATE TABLE IF NOT EXISTS chat_telegram_positions (
          session TEXT PRIMARY KEY NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          sent_at INTEGER NOT NULL, update_id INTEGER NOT NULL, accept_after INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS chat_inbox (
          event_hash TEXT PRIMARY KEY, message_hash TEXT UNIQUE NOT NULL, payload_hash TEXT NOT NULL,
          turn_id TEXT, deadline INTEGER NOT NULL, receipt_sha256 TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_chat_inbox_expiry ON chat_inbox(deadline);
        CREATE TABLE IF NOT EXISTS chat_turns (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
          session TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          run TEXT UNIQUE NOT NULL REFERENCES runs(id), prompt TEXT NOT NULL, status TEXT NOT NULL, answer TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_chat_turn_order ON chat_turns(session, seq);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_one_pending ON chat_turns(session) WHERE status = 'active';
        CREATE TABLE IF NOT EXISTS chat_outbox (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
          session TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          body TEXT NOT NULL, text TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL, due INTEGER NOT NULL, attempt_id TEXT, replays INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_chat_outbox ON chat_outbox(status, due);
        CREATE INDEX IF NOT EXISTS idx_chat_order ON chat_outbox(session, seq);
        CREATE INDEX IF NOT EXISTS idx_chat_issues ON chat_outbox(session, seq) WHERE status IN ('unknown','dead-letter');
      `);
      // Legacy sessions have no reliable order in the hashed inbox. Resume
      // with the next full second instead of acting on queued old commands.
      this.db.prepare(`INSERT INTO chat_telegram_positions(session, sent_at, update_id)
        SELECT s.id, ?, -1 FROM chat_sessions s WHERE s.binding IS NOT NULL AND s.closed = 0
        AND NOT EXISTS (SELECT 1 FROM chat_telegram_positions p WHERE p.session = s.id)`)
        .run(Math.floor(this.clock() / 1000) + 1);
      if (!this.db.prepare("PRAGMA table_info(chat_sessions)").all().some(row => row.name === "history_epoch")) {
        this.db.exec("ALTER TABLE chat_sessions ADD COLUMN history_epoch TEXT NOT NULL DEFAULT ''");
      }
      if (!this.db.prepare("PRAGMA table_info(chat_inbox)").all().some(row => row.name === "receipt_sha256")) {
        // No independent evidence exists for older receipts. Keep them
        // readable via the session, project, prompt and turn checks below.
        this.db.exec("ALTER TABLE chat_inbox ADD COLUMN receipt_sha256 TEXT");
      }
      migrateSubscriptions(this.db);
      const outbox = this.db.prepare("PRAGMA table_info(chat_outbox)").all();
      if (!outbox.some(row => row.name === "replays")) {
        this.db.exec("ALTER TABLE chat_outbox ADD COLUMN replays INTEGER NOT NULL DEFAULT 0");
      }
      if (!outbox.some(row => row.name === "attempt_id")) {
        // Legacy in-flight sends remain unresolved until their original deadline.
        this.db.exec("ALTER TABLE chat_outbox ADD COLUMN attempt_id TEXT");
      }
    });
  }

  private enabled() {
    if (!this.config.enabled || this.stopped || !this.auth.available) throw new ChatError(503, "Диалоги отключены");
  }

  private owner(actor: Actor, id: string): Session {
    const session = this.db.prepare("SELECT * FROM chat_sessions WHERE id = ? AND project = ? AND subject = ? AND deadline > ? AND watch_run IS NULL")
      .get(id, actor.projectId, actor.subject, this.clock()) as Session | undefined;
    if (!session) throw new ChatError(404, "Диалог не найден");
    return session;
  }

  private recipient(session: Session): string | null {
    if (!session.binding) return null;
    const bot = this.config.telegram;
    if (bot && bot.project === session.project && !telegramState(this.db, bot).enabled) {
      throw new ChatError(409, "Telegram отключён для этого проекта");
    }
    const row = bot && bot.project === session.project && this.db.prepare(`
      SELECT external_user_id FROM local_channel_bindings WHERE id = ? AND project_id = ? AND subject = ?
        AND provider = 'telegram' AND installation_id = ?`).get(session.binding, session.project, session.subject, bot.installation);
    if (!row || !telegramUserId(row.external_user_id)) throw new AuthenticationError(403, "Нет личной привязки Telegram");
    return String(row.external_user_id);
  }

  private definition(project: string, id: string) {
    const agent = this.store.listAgents(project).find(candidate => candidate.id === id);
    if (!agent) throw new ChatError(404, "Агент не найден");
    const target = isBinding(agent.model) ? this.store.modelConnections.resolve(project, agent.model) : null;
    const recipient = target && !target.local
      ? approvedReference(this.store.modelConnections.transferPolicy(project),pinned(target)) : null;
    const definition = digest(JSON.stringify([agent.id, agent.role, agent.systemPrompt, agent.registryPromptVersion,
      agent.runtime, agent.runtimeConfig, target ? (recipient ?? pinned(target)) : agent.model]));
    const external = target && !target.local ? target.recipient : null;
    return { definition, external, recipient };
  }

  private open(actor: Actor, data: Record<string, unknown>) {
    this.enabled();
    const agent = required(data.agentId);
    const binding = data.bindingId === undefined ? null : required(data.bindingId);
    const callback = this.config.callback;
    if (data.callback !== undefined && typeof data.callback !== "boolean") throw new ChatError(400, "callback должен быть boolean");
    if (data.callback && (binding || !callback || callback.project !== actor.projectId)) throw new ChatError(403, "Callback не настроен для этого проекта");
    const snapshot = this.definition(actor.projectId, agent);
    if (!actor.credentialId) throw new AuthenticationError(403, "Нужен индивидуальный ключ");
    this.auth.chatActor(actor.subject, actor.credentialId, actor.projectId, binding);
    const session: Session = { id: randomUUID(), history_epoch: "", project: actor.projectId, subject: actor.subject, credential: actor.credentialId,
      agent, ...snapshot, binding, callback: data.callback && callback ? digest(callback.url) : null, closed: 0, opened: Math.floor(this.clock() / 1000), deadline: this.clock() + RETENTION };
    if (this.recipient(session) && this.db.prepare("SELECT 1 FROM chat_sessions WHERE binding = ? AND closed = 0").get(binding)) {
      throw new ChatError(409, "Закройте текущий диалог перед сменой агента");
    }
    this.db.prepare("INSERT INTO chat_sessions(id,project,subject,credential,agent,definition,external,binding,callback,opened,deadline) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(session.id, session.project, session.subject, session.credential, agent, session.definition, session.external, binding, session.callback, session.opened, session.deadline);
    if (binding) this.db.prepare("INSERT INTO chat_telegram_positions(session, sent_at, update_id) VALUES(?, ?, -1)")
      .run(session.id, session.opened);
    return { id: session.id, agentId: agent, bindingId: binding, callback: Boolean(session.callback) };
  }

  private latest(session: Session): Turn | undefined {
    return this.db.prepare("SELECT * FROM chat_turns WHERE session = ? ORDER BY seq DESC LIMIT 1").get(session.id) as Turn | undefined;
  }

  private approvalCursor(session: Session, actor: AuthContext, runId: string) {
    if (!mayApprove(actor)) return;
    const owner = { project: session.project, subject: session.subject, runId };
    const action = readRunDeliverySource(this.db, owner, 0, this.clock(), true)?.next;
    if (action?.notification.type === "mcp-approval-requested" || action?.notification.type === "approval-requested") {
      return action.cursor ?? undefined;
    }
  }

  private enqueue(session: Session, type: string, text: string, turn?: Turn, statusApproval?: number) {
    if (!session.binding && !(session.callback && turn && terminal.has(type))) return;
    const messages = session.binding ? telegramParts(text, turn ? this.link(turn) : undefined) : [null];
    for (const [offset, chunk] of messages.entries()) {
      const id = randomUUID();
      const telegramPart = messages.length > 1 ? { index: offset + 1, total: messages.length } : undefined;
      const part = telegramPart ? telegramHeading(id, telegramPart) + chunk : chunk;
      if (part && part.length > 4096) throw new ChatError(503, "Превышен размер части ответа");
      this.persistEvent(session.id, id, part, seq => {
        const event: ChatEvent = { version: 1, eventId: id, type, sequence: seq, projectId: session.project,
          conversationId: session.id, turnId: turn?.id ?? null, runId: turn?.run ?? null, telegramPart };
        return telegramPart && part ? { ...event, partHash: digest(part) } : statusApproval ? { ...event, statusApproval } : event;
      });
    }
  }

  private readonly saveNotice = (sessionId: string, id: string, build: (sequence: number) => object) =>
    this.persistEvent(sessionId, id, null, build);

  private retireObsoleteActions(sessionId: string, canApprove: boolean) {
    // A resolved request with a long Retry-After must not keep the next
    // live action or final event behind it. Preserve in-flight/unknown sends.
    const earlier = this.db.prepare(`SELECT * FROM chat_outbox WHERE session = ? AND status IN ('pending','retry')`)
      .all(sessionId) as Outgoing[];
    if (earlier.length) {
      const session = this.db.prepare("SELECT * FROM chat_sessions WHERE id = ?").get(sessionId) as Session;
      for (const row of earlier) {
        if (this.canRetryNotice(session, row, canApprove)) continue;
        const stopped = this.db.prepare("UPDATE chat_outbox SET status = 'dead-letter' WHERE id = ? AND session = ?")
          .run(row.id, sessionId);
        if (Number(stopped.changes) !== 1) throw new ChatError(503, "Не удалось остановить доставку устаревшего уведомления");
      }
    }
  }

  private canRetryNotice(session: Session, row: Outgoing, canApprove?: boolean) {
    const event = this.currentNotice(session, row);
    return !!event && (!approvalNotice(event) || (canApprove ?? this.subscriptionMayApprove(session)));
  }

  private currentNotice(session: Session, row: Outgoing) {
    return storedEvent(session, row.id, row.seq, row.body, row.text, { db: this.db, now: this.clock() });
  }

  private persistEvent(sessionId: string, id: string, part: string | null, build: (sequence: number) => object) {
    const now = this.clock();
    const seq = this.db.prepare(`INSERT INTO chat_outbox (id,session,body,text,status,created,due)
      VALUES(?,?,'',?,'pending',?,?) RETURNING seq`).get(id, sessionId, part, now, now)?.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
      throw new ChatError(503, "Не удалось сохранить уведомление диалога");
    }
    const saved = this.db.prepare("UPDATE chat_outbox SET body = ? WHERE id = ? AND seq = ?")
      .run(JSON.stringify(build(seq)), id, seq);
    if (Number(saved.changes) !== 1) throw new ChatError(503, "Не удалось сохранить уведомление диалога");
  }

  private historyContext(session: Session, last?: Turn) {
    const history = this.db.prepare(`SELECT prompt, answer FROM chat_turns WHERE session = ? AND status = 'completed'
      ORDER BY seq DESC LIMIT 8`).all(session.id).reverse();
    const historyVersion = digest(JSON.stringify([
      session.id, session.definition, session.history_epoch, last?.id, last?.status, history,
    ]));
    const consentCode = session.external ? digest("public:" + historyVersion).slice(0, 12) : null;
    return { history, historyVersion, consentCode };
  }

  private link(turn: Turn) { return `${this.auth.origin}/#runs/${turn.run}`; }

  private failureMessage(session: Session, turn: Turn) {
    const fallback = "Ошибка выполнения. Проверьте журнал запуска.";
    if (!session.binding) return fallback;
    // Only coordinator-generated metadata can select a public explanation.
    // Never relay worker messages, model inputs or the amount of a budget.
    const event = this.db.prepare(`SELECT e.node_id, e.data_json FROM events e
      JOIN stages s ON s.id = e.stage_id AND s.run_id = e.run_id AND s.status = 'failed'
      WHERE e.run_id = ? AND e.project_id = ? AND e.type = 'stage.failed'
        AND NOT EXISTS (SELECT 1 FROM request_data_runs d WHERE d.run_id = e.run_id)
      ORDER BY e.id DESC LIMIT 1`).get(turn.run, session.project);
    if (event?.node_id !== EXECUTOR || typeof event.data_json !== "string") return fallback;
    try {
      const data = record(parseStrictJson(Buffer.from(event.data_json)));
      if (data.modelFailure === "budget") {
        return "Недостаточно бюджета для вызова модели. Попросите администратора проверить лимиты проекта, запуска и подключения.";
      }
    } catch { /* Fall back to the run log if failure metadata is unavailable. */ }
    return fallback;
  }

  // The run can commit before the coordinator exits. A restart repeats this
  // join and atomically advances the turn together with its terminal event.
  private settle(session: Session) {
    const turn = this.latest(session);
    if (turn?.status !== "active") return;
    const run = this.db.prepare(`SELECT status, (SELECT output FROM stages WHERE run_id = r.id ORDER BY position DESC LIMIT 1) AS output
      FROM runs r WHERE r.id = ? AND r.project_id = ?`).get(turn.run, session.project);
    const status = String(run?.status);
    if (!terminal.has(status)) return;
    const answer = status === "completed" && typeof run?.output === "string" ? run.output : null;
    const settled = this.db.prepare("UPDATE chat_turns SET status = ?, answer = ? WHERE id = ? AND status = 'active'")
      .run(status, answer && answer.length > MAX_RESULT ? null : answer, turn.id);
    if (Number(settled.changes) !== 1) throw new ChatError(503, "Не удалось сохранить ответ диалога");
    const message = status === "cancelled" ? "Запуск отменён." : status === "failed" ? this.failureMessage(session, turn)
      : !answer ? "Запуск завершён без текста." : answer.length > MAX_RESULT ? "Ответ слишком длинный для чата. Откройте запуск." : answer;
    // Disabling Telegram closes delivery without cancelling the accepted run.
    if (!session.closed) this.enqueue(session, status, message + "\n" + this.link(turn), turn);
  }

  private confirmedLastTurn(session: Session, expected: unknown) {
    const last = this.latest(session);
    // An empty conversation has no turn to confirm. Once a new message is
    // accepted, even a previously valid empty view must fail closed.
    if ((last?.id ?? null) !== (expected ?? null)) throw new ChatError(409, "Запуск диалога изменился");
    return last;
  }

  private cancelActive(session: Session, turn: Turn | undefined) {
    if (turn?.status !== "active") return;
    // An ignored stage write can otherwise leave a live lease behind a
    // cancelled run. Keep the command and all cancellation writes atomic.
    if (!this.store.cancelRun(turn.run, session.project) || !this.db.prepare(`
      SELECT 1 FROM runs r WHERE id = ? AND project_id = ? AND status IN ('completed','cancelled','failed')
        AND NOT EXISTS (SELECT 1 FROM stages WHERE run_id = r.id AND status IN ('pending','queued','running','waiting_approval'))
        AND NOT EXISTS (SELECT 1 FROM mcp_tool_calls WHERE run_id = r.id AND status = 'waiting_approval')
    `).get(turn.run, session.project)) throw new ChatError(503, "Не удалось завершить запуск диалога");
  }

  private eraseHistory(session: Session) {
    if (!session.closed) this.cancelActive(session, this.latest(session));
    this.db.prepare("DELETE FROM chat_turns WHERE session = ?").run(session.id);
    this.db.prepare("DELETE FROM chat_outbox WHERE session = ?").run(session.id);
    if (this.latest(session) || this.db.prepare("SELECT 1 FROM chat_outbox WHERE session = ? LIMIT 1").get(session.id)) {
      throw new ChatError(503, "Не удалось очистить историю диалога");
    }
    // A reset must invalidate drafts and external consent even when a
    // conversation looks empty again. The epoch contains no message content.
    const renewed = this.db.prepare("UPDATE chat_sessions SET history_epoch = ? WHERE id = ?")
      .run(randomUUID(), session.id);
    if (Number(renewed.changes) !== 1) throw new ChatError(409, "Не удалось обновить историю диалога");
  }

  private removeSession(session: Session) {
    this.eraseHistory(session);
    const deleted = this.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(session.id);
    if (Number(deleted.changes) !== 1) throw new ChatError(503, "Не удалось удалить диалог");
  }

  private advanceTelegram(session: Session, input: TelegramInput): boolean {
    const previous = this.db.prepare("SELECT sent_at, update_id, accept_after FROM chat_telegram_positions WHERE session = ?").get(session.id);
    if (!previous) throw new ChatError(503, "Нет отметки порядка сообщений Telegram");
    const sent = Number(previous.sent_at), last = Number(previous.update_id);
    const next = Number(input.updateId);
    // Telegram can deliver webhooks out of order and choose a new update_id
    // after a week of inactivity. message_id identifies a duplicate, not an
    // ordering guarantee. Do not let a future date disable later commands.
    if (input.date > Math.floor(this.clock() / 1000) + 60) {
      throw new ChatError(503, "Проверьте дату сообщения и часы координатора");
    }
    // Telegram only supplies seconds. A message from the opening second
    // could still belong to another agent or to the previous binding owner.
    if (input.date <= Math.max(session.opened, Number(previous.accept_after)) || input.date < sent ||
        (input.date - sent < 7 * DAY / 1000 && next <= last)) return false;
    const advanced = this.db.prepare("UPDATE chat_telegram_positions SET sent_at = ?, update_id = ? WHERE session = ?")
      .run(input.date, next, session.id);
    if (Number(advanced.changes) !== 1) throw new ChatError(503, "Не удалось зафиксировать порядок сообщений Telegram");
    return true;
  }

  private append(session: Session, actor: AuthContext, input: TelegramInput | {
    eventId: string; text: string; consent: unknown; expectedHistory?: string;
  }) {
    const telegram = "updateId" in input;
    const eventId = telegram ? input.updateId : input.eventId;
    const messageId = telegram ? input.messageId : input.eventId;
    const consent = telegram ? undefined : input.consent;
    const expectedHistory = telegram ? undefined : input.expectedHistory;
    let text = input.text;
    this.enabled();
    if (session.closed) throw new ChatError(409, "Диалог закрыт");
    const recipient = this.recipient(session);
    const namespace = recipient ? `telegram:${this.config.telegram!.installation}` : "api:" + session.id;
    const eventKey = digest(namespace + ":" + eventId);
    const messageKey = digest(namespace + ":" + (recipient ?? "") + ":" + messageId);
    const payloadHash = digest(JSON.stringify([messageKey, text]));
    const duplicate = this.db.prepare(`SELECT event_hash, message_hash, turn_id, payload_hash, receipt_sha256 FROM chat_inbox
      WHERE event_hash = ? OR message_hash = ?`).get(eventKey, messageKey);
    if (duplicate) {
      // A Telegram command can legitimately have no turn. Webhook retries
      // are acknowledged without sending a second reply.
      if (recipient) return { duplicate: true, turnId: duplicate.turn_id };
      if (duplicate.event_hash !== eventKey || duplicate.message_hash !== messageKey || duplicate.payload_hash !== payloadHash) {
        throw new ChatError(409, "Событие уже связано с другим сообщением");
      }
      // Reset keeps the inbox marker to suppress repeats, but removes the
      // turn. A marker alone must never be presented as a live receipt.
      const receipt = typeof duplicate.turn_id === "string" && this.db.prepare(`SELECT t.id, t.run FROM chat_turns t
        JOIN runs r ON r.id = t.run AND r.project_id = ?
        WHERE t.id = ? AND t.session = ? AND t.prompt = ?`).get(session.project, duplicate.turn_id, session.id, text);
      if (!receipt || typeof receipt.id !== "string" || typeof receipt.run !== "string" || !receipt.run ||
          (duplicate.receipt_sha256 !== null &&
            duplicate.receipt_sha256 !== receiptHash(session, eventKey, payloadHash, receipt.id, receipt.run))) {
        throw new ChatError(409, "Реплика больше недоступна. Обновите диалог перед отправкой нового сообщения.");
      }
      return { duplicate: true, turnId: receipt.id, runId: receipt.run };
    }
    const recorded = this.db.prepare("INSERT INTO chat_inbox(event_hash,message_hash,payload_hash,deadline) VALUES(?,?,?,?)")
      .run(eventKey, messageKey, payloadHash, this.clock() + RETENTION);
    if (Number(recorded.changes) !== 1) throw new ChatError(503, "Не удалось сохранить событие диалога");
    if (telegram && !this.advanceTelegram(session, input)) {
      this.enqueue(session, "late", input.date === session.opened
        ? "Сообщение совпало с подключением диалога и пропущено. Повторите отправку через секунду."
        : "Сообщение пришло с опозданием и пропущено. Проверьте состояние командой /status.");
      return { late: true };
    }
    const renewed = this.db.prepare("UPDATE chat_sessions SET deadline = ? WHERE id = ?").run(this.clock() + RETENTION, session.id);
    if (Number(renewed.changes) !== 1) throw new ChatError(503, "Не удалось продлить срок диалога");
    this.settle(session);
    const last = this.latest(session);
    if (recipient && (text === "/start" || text === "/help")) {
      this.enqueue(session, "help", "Пришлите текст. /status — состояние, /cancel — отмена, /new — очистить историю и начать заново. Согласование доступно только в Агате. Знак / в начале сообщения зарезервирован для команд.");
      return { help: true };
    }
    if (recipient && text === "/new") {
      this.eraseHistory(session);
      this.enqueue(session, "reset", "Новый диалог. История предыдущих сообщений очищена.");
      return { reset: true };
    }
    if (recipient && text === "/cancel") {
      if (last?.status === "active") { this.cancelActive(session, last); this.settle(session); }
      else this.enqueue(session, "status", "Нет активного запуска.");
      return { cancelled: last?.status === "active" };
    }
    if (recipient && text === "/status") {
      const status = last && this.db.prepare("SELECT status FROM runs WHERE id = ? AND project_id = ?").get(last.run, session.project)?.status;
      const state = typeof status === "string" ? telegramRunStates.get(status) : undefined;
      const approval = last && (status === "running" || status === "waiting_approval")
        ? this.approvalCursor(session, actor, last.run) : undefined;
      const message = last
        ? `Запуск на момент запроса — ${state ?? "состояние недоступно"}.\n${this.link(last)}`
        : "Нет запусков.";
      this.enqueue(session, "status", message, last, approval);
      return { status };
    }
    // Reserve leading slashes for commands. Never turn an unknown command,
    // an attempted vote or stale external consent into a new model prompt.
    if (recipient && text.startsWith("/") && !(session.external && text.startsWith("/public "))) {
      this.enqueue(session, "blocked", unsupportedCommand);
      return { blocked: true };
    }
    if (last?.status === "active") {
      if (!recipient) throw new ChatError(409, "Дождитесь ответа или отмените запуск");
      this.enqueue(session, "busy", "Сообщение не принято. Дождитесь предыдущего ответа или отправьте /cancel.", last);
      return { busy: true };
    }
    // Replays have already returned the original receipt. Only a new
    // message can start a run and needs the current context to match.
    const { history, historyVersion, consentCode } = this.historyContext(session, last);
    if (expectedHistory !== undefined && expectedHistory !== historyVersion) {
      throw new ChatError(409, "История диалога изменилась. Проверьте её перед отправкой.");
    }
    const reject = (message: string) => {
      if (!recipient) throw new ChatError(409, message);
      this.enqueue(session, "blocked", message);
      return { blocked: true };
    };
    let current;
    try { current = this.definition(session.project, session.agent); }
    catch { return reject("Агент или подключение недоступны. Проверьте настройки в Агате."); }
    if (current.definition !== session.definition) return reject("Агент или подключение изменились. Начните новый диалог в Агате.");
    if (session.external) {
      if (recipient) {
        const prefix = "/public " + consentCode + " ";
        if (!text.startsWith(prefix) || !text.slice(prefix.length).trim()) {
          return reject(`Получатель — ${session.external}. Для передачи публичного запроса и истории повторите его в формате «${prefix}текст запроса».`);
        }
        text = text.slice(prefix.length).trim();
        if (text.startsWith("/")) return reject(unsupportedCommand);
      } else if (consent !== consentCode) {
        return reject("Подтвердите публичность сообщения и истории для выбранной внешней модели.");
      }
    }
    if (history.some(item => !item.answer)) return reject("Предыдущий ответ пуст или слишком велик. Начните новый диалог.");
    const prompt = history.length === 0 ? text : "История диалога (JSON)\n" + JSON.stringify(history) + "\nТекущий запрос\n" + text;
    if (prompt.length > 48_000) {
      if (!recipient) throw new ChatError(409, "История слишком велика. Начните новый диалог.");
      this.enqueue(session, "overflow", "История слишком велика. Начните новый диалог командой /new.");
      return { overflow: true };
    }
    const run = withLocalIdentityScope(() => {
      enterLocalIdentity(actor);
      return this.store.createRun({ name: "Диалог", input: prompt, agentIds: [session.agent], approvalRequired: false,
        publicModelContext: current.recipient ? [current.recipient] : undefined }, session.project);
    });
    const turn: Turn = { id: randomUUID(), run: run.id, status: "active", prompt: text, answer: null };
    const inserted = this.db.prepare("INSERT INTO chat_turns(id, session, run, prompt, status) VALUES(?,?,?,?,?)")
      .run(turn.id, session.id, run.id, text, turn.status);
    if (Number(inserted.changes) !== 1) throw new ChatError(503, "Не удалось сохранить реплику диалога");
    const linked = this.db.prepare("UPDATE chat_inbox SET turn_id = ?, receipt_sha256 = ? WHERE event_hash = ?")
      .run(turn.id, recipient ? null : receiptHash(session, eventKey, payloadHash, turn.id, turn.run), eventKey);
    if (Number(linked.changes) !== 1) throw new ChatError(409, "Не удалось привязать событие к запуску диалога");
    this.enqueue(session, "accepted", "Запрос принят. /status — состояние, /cancel — отмена.\n" + this.link(turn), turn);
    return { duplicate: false, turnId: turn.id, runId: run.id };
  }

  verifyWebhook(secret: string | string[] | undefined): void {
    this.enabled();
    if (!this.config.telegram || typeof secret !== "string" || !tokensEqual(secret, this.config.telegram.secret)) {
      throw new AuthenticationError(401, "Недействительный webhook");
    }
    if (!telegramState(this.db, this.config.telegram).enabled) throw new ChatError(503, "Telegram отключён");
  }

  receiveTelegram(secret: string | string[] | undefined, body: unknown) {
    this.verifyWebhook(secret);
    const input = telegramInput(body);
    if (!input) return;
    this.store.atomic(() => {
      this.verifyWebhook(secret);
      const bot = this.config.telegram!;
      const session = this.db.prepare(`
        SELECT s.* FROM chat_sessions s JOIN local_channel_bindings b ON b.id = s.binding
        WHERE b.provider = 'telegram' AND b.installation_id = ? AND b.external_user_id = ?
          AND b.subject = s.subject AND b.project_id = s.project AND s.project = ? AND s.closed = 0 AND s.deadline > ?`)
        .get(bot.installation, input.userId, bot.project, this.clock()) as Session | undefined;
      if (!session || input.date < session.opened) return;
      let actor: AuthContext;
      try { actor = this.auth.chatActor(session.subject, session.credential, session.project, session.binding); }
      catch (error) {
        // Valid provider event but a revoked user. Never hold the entire bot's
        // webhook queue hostage by asking Telegram to retry a permanent denial.
        if (error instanceof AuthenticationError) return;
        throw error;
      }
      this.append(session, actor, input);
    });
  }

  private subscriptionMayApprove(session: Pick<Session, "subject" | "credential" | "project">) {
    try {
      return mayApprove(this.auth.chatActor(session.subject, session.credential, session.project, null));
    } catch (error) {
      if (error instanceof AuthenticationError) return false;
      throw error;
    }
  }

  private deliveryPage(session: Session, limit: number, before?: unknown, filter?: unknown, canApprove = false) {
    if (filter !== undefined && filter !== "all" && filter !== "attention") {
      throw new ChatError(400, "Некорректный фильтр уведомлений");
    }
    // An event ID is scoped to its conversation. Never expose the global SQLite sequence.
    let upper = Number.MAX_SAFE_INTEGER;
    if (before !== undefined) {
      if (typeof before !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(before)) {
        throw new ChatError(400, "Некорректная граница страницы");
      }
      const anchor = this.db.prepare("SELECT seq FROM chat_outbox WHERE session = ? AND id = ?").get(session.id, before);
      if (!anchor) throw new ChatError(409, "Обновите список уведомлений.");
      upper = Number(anchor.seq) - 1;
    }
    const issues = filter === "attention" ? "AND status IN ('unknown','dead-letter')" : "";
    const events = this.db.prepare(`SELECT ${deliveryFields}, created FROM chat_outbox
      WHERE session = ? AND seq <= ? ${issues} ORDER BY seq DESC LIMIT ?`).all(session.id, upper, limit + 1) as
      (DeliveryState & { created: number })[];
    const nextBefore = events.length > limit ? events[limit - 1]!.eventId : null;
    const now = this.clock();
    const deliveries = events.slice(0, limit).map(event => {
      const { seq, body, text, attemptId: _attemptId, ...row } = event;
      const saved = storedEvent(session, row.eventId, seq, body, text);
      const obsolete = session.watch_run != null && saved && (row.status === "unknown" || row.status === "dead-letter") &&
        !storedEvent(session, row.eventId, seq, body, text, { db: this.db, now });
      return { ...row, deliveryVersion: deliveryVersion(session.id, event), type: saved?.type ?? "invalid",
        ...(obsolete && { obsolete: true }),
        ...(!canApprove && approvalNotice(saved) && { approvalRestricted: true }),
        ...(saved?.telegramPart && { telegramPart: saved.telegramPart }), ...(!saved && { invalidContent: true }),
        ageSeconds: Math.max(0, Math.floor((now - row.created) / 1000)) };
    });
    return { ...deliveryScope(session), deliveries, nextBefore };
  }

  hasRunSubscriptions(actor: Actor): boolean {
    // A removed callback must not hide the owner's existing stop control.
    return actor.principalKind === "user" && Boolean(this.db.prepare(`SELECT 1 FROM chat_sessions
      WHERE project = ? AND subject = ? AND deadline > ? AND watch_run IS NOT NULL LIMIT 1`)
      .get(actor.projectId, actor.subject, this.clock()));
  }

  private deliveryMetrics(actor: Actor) {
    const current = this.auth.assertCurrent(actor, actor.projectId, "admin");
    if (!current.roles.has("admin")) throw new AuthenticationError(403, "Требуется администратор проекта");
    const now = this.clock();
    const groups = this.db.prepare(`SELECT o.status, COUNT(*) AS n, MIN(o.created) AS oldest,
      SUM(CASE WHEN o.attempts > 1 THEN o.attempts - 1 ELSE 0 END) AS retries, SUM(o.replays) AS replays
      FROM chat_sessions s JOIN chat_outbox o ON o.session = s.id
      WHERE s.project = ? AND s.closed = 0 AND s.deadline > ? GROUP BY o.status`).all(actor.projectId, now);
    const counts: Record<string, number> = { pending: 0, sending: 0, retry: 0, unknown: 0, "dead-letter": 0, delivered: 0 };
    let automaticRetries = 0, manualReplays = 0, oldestQueueAgeSeconds = 0, oldestIssueAgeSeconds = 0;
    for (const group of groups) {
      const status = String(group.status);
      if (!Object.hasOwn(counts, status)) throw new ChatError(503, "Неизвестное состояние уведомления");
      counts[status] = Number(group.n);
      automaticRetries += Number(group.retries);
      manualReplays += Number(group.replays);
      const age = Math.floor((now - Number(group.oldest)) / 1000);
      if (status === "unknown" || status === "dead-letter") oldestIssueAgeSeconds = Math.max(oldestIssueAgeSeconds, age);
      else if (status !== "delivered") oldestQueueAgeSeconds = Math.max(oldestQueueAgeSeconds, age);
    }
    return { counts, automaticRetries, manualReplays, oldestQueueAgeSeconds, oldestIssueAgeSeconds };
  }

  private telegramAdmin(actor: Actor, reauthorize?: () => void) {
    this.enabled();
    if (actor.identitySource === "local-session" && !reauthorize) throw new AuthenticationError(401, "Проверьте сеанс");
    reauthorize?.();
    const current = this.auth.assertCurrent(actor, actor.projectId, "admin");
    const bot = this.config.telegram;
    const origin = this.auth.origin;
    if (!bot || !origin || bot.project !== actor.projectId || !hasInstallationAdminAccess(current)) {
      throw new AuthenticationError(403, "Требуется администратор установки Telegram");
    }
    if (!this.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(bot.project)) {
      throw new ChatError(409, "Не найден проект установки Telegram");
    }
    return { current, bot, origin };
  }

  private localTelegram(actor: Actor, action: "telegram/control" | "telegram/disable" | "telegram/enable",
    input: unknown, reauthorize?: () => void) {
    const data = record(input);
    const disable = action === "telegram/disable";
    const preview = action === "telegram/control";
    const readOrChange = () => {
      const { current, bot, origin } = this.telegramAdmin(actor, reauthorize);
      const version = data.controlVersion;
      if ((input !== undefined && data !== input) || Object.keys(data).length !== (preview ? 0 : disable ? 2 : 1) ||
          (!preview && (typeof version !== "string" || version.length > 100)) || (disable && data.confirmClose !== true)) {
        throw new ChatError(400, "Проверьте параметры управления Telegram и подтверждение закрытия диалогов");
      }
      const snapshot = telegramControl(this.db, bot, current.credentialId!, origin, this.clock(),
        typeof version === "string" ? version : undefined);
      if (!snapshot || (!preview && (typeof version !== "string" ||
          !tokensEqual(version, snapshot.preview.controlVersion) || disable !== snapshot.preview.enabled))) {
        throw new ChatError(409, "Обновите состояние Telegram и заново проверьте число диалогов");
      }
      if (preview) return snapshot.preview;
      if (!disable && snapshot.preview.webhookBusy) throw new ChatError(409, "Дождитесь окончания операции с webhook");
      if (!changeTelegramState(this.db, bot, !disable)) throw new ChatError(503, "Не удалось изменить состояние Telegram");
      if (disable) {
        // Close only the delivery side. Runs and owner history remain available.
        for (const id of snapshot.conversations) this.closeQueue({ id });
      }
      withLocalIdentityScope(() => {
        enterLocalIdentity(current);
        this.store.recordPlatformEvent(disable ? "chat.telegram.disabled" : "chat.telegram.enabled",
          disable ? "Отключены личные диалоги Telegram" : "Разрешены новые диалоги Telegram",
          { projectId: bot.project, channel: "telegram", closedConversations: disable ? snapshot.conversations.length : 0 });
      });
      return { installationId: bot.installation, enabled: !disable, closedConversations: disable ? snapshot.conversations.length : 0 };
    };
    try {
      return preview ? this.store.chatRead(readOrChange) : this.store.atomic(readOrChange);
    } catch (error) {
      if (error instanceof ChatError || error instanceof AuthenticationError) throw error;
      throw new ChatError(503, "Операция не подтверждена. Заново проверьте состояние Telegram");
    }
  }

  private async manageWebhook(actor: Actor, action: "telegram/check" | "telegram/register" | "telegram/unregister",
    input: unknown, reauthorize?: () => void) {
    const check = action === "telegram/check";
    const remove = action === "telegram/unregister";
    const assertExclusive = (bot: NonNullable<ChatConfig["telegram"]>) => {
      if (!check && webhookShared(this.db, bot)) {
        throw new ChatError(409, "Этот бот используется другим проектом. Изменение webhook недоступно");
      }
    };
    const data = record(input);
    const prepare = () => {
      const admin = this.telegramAdmin(actor, reauthorize);
      const { current, origin } = admin;
      const bot = { ...admin.bot };
      const now = this.clock();
      const version = data.controlVersion;
      const webhookVersion = data.webhookVersion;
      const reviewed = webhookVersion !== undefined;
      const expectedFields = Number(version !== undefined) + Number(reviewed) + Number(remove);
      if ((input !== undefined && data !== input) || Object.keys(data).length !== expectedFields ||
          (expectedFields > 0 && (typeof version !== "string" || version.length > 100)) ||
          (reviewed && (check || typeof webhookVersion !== "string" || !/^[0-9a-f]{64}$/.test(webhookVersion))) ||
          (remove && data.confirmRemove !== true)) {
        throw new ChatError(400, "Проверьте параметры управления webhook");
      }
      const state = telegramState(this.db, bot);
      const operation = webhookOperation(this.db, bot, now);
      if (operation.busy) throw new ChatError(409, "Дождитесь окончания предыдущей операции с webhook и обновите состояние");
      assertExclusive(bot);
      if (remove && state.enabled) throw new ChatError(409, "Сначала отключите Telegram в Агате");
      let expires: number | undefined;
      if (typeof version === "string") {
        const snapshot = telegramControl(this.db, bot, current.credentialId!, origin, now, version);
        if (!snapshot || !tokensEqual(version, snapshot.preview.controlVersion)) {
          throw new ChatError(409, "Обновите настройки Telegram перед изменением webhook");
        }
        expires = snapshot.expires;
      }
      const id = check ? operation.id : reserveWebhook(this.db, bot, now);
      if (!check && !id) throw new ChatError(503, "Не удалось начать операцию с webhook");
      // A mutation rotates the reservation generation itself. Capture the
      // corresponding local snapshot inside the same transaction.
      const controlVersion = typeof version === "string" ? version : undefined;
      const expected = check ? controlVersion : reviewed
        ? telegramControl(this.db, bot, current.credentialId!, origin, now, controlVersion)?.preview.controlVersion
        : undefined;
      if (reviewed && !expected) throw new ChatError(409, "Повторите проверку Telegram");
      return { id, bot, origin, revision: state.revision, expires, expected, controlVersion,
        webhookVersion: typeof webhookVersion === "string" ? webhookVersion : undefined };
    };
    try {
      const { id, bot, origin, revision, expires, expected, controlVersion, webhookVersion } =
        check ? this.store.chatRead(prepare) : this.store.atomic(prepare);
      const verify = (review = false) => {
        if (this.config.telegram?.project !== bot.project) throw new ChatError(409, "Проект Telegram изменился");
        const { bot: live, current } = this.telegramAdmin(actor, reauthorize);
        const now = this.clock();
        const operation = webhookOperation(this.db, bot, now);
        assertExclusive(bot);
        if (live.installation !== bot.installation || live.token !== bot.token || live.secret !== bot.secret ||
            this.auth.origin !== origin || telegramState(this.db, bot).revision !== revision ||
            operation.id !== id || operation.busy !== !check || (expires !== undefined && now >= expires)) {
          throw new ChatError(409, "Настройки Telegram изменились. Проверьте состояние webhook");
        }
        if (review && expected) {
          const snapshot = telegramControl(this.db, bot, current.credentialId!, origin, now, expected);
          if (!snapshot || !tokensEqual(expected, snapshot.preview.controlVersion)) {
            throw new ChatError(409, "Диалоги или настройки Telegram изменились. Повторите проверку");
          }
        }
      };
      // Only a request that may have changed the webhook needs a cooldown
      // after losing its receipt. Keep DNS and acknowledgements out of SQLite.
      let uncertain = false;
      const exchange = async <T>(mutation: boolean, execute: (dispatch: ChatDispatch) => Promise<T>): Promise<T> => {
        verify();
        let blocked: ChatError | AuthenticationError | undefined;
        let started = false;
        const dispatch: ChatDispatch = start => {
          try {
            // Commit the renewal first. If COMMIT fails there must be no HTTP
            // side effect. Then recheck the grant under a fresh write lock.
            const renewed = mutation ? this.store.atomic(() => {
              verify();
              const now = this.clock();
              if (!id || !renewWebhook(this.db, bot, id, now)) throw new ChatError(503, "Изменение webhook не начато");
              return now;
            }) : undefined;
            this.store.atomic(() => {
              verify(true);
              if (renewed !== undefined && this.clock() - renewed >= 30_000) {
                throw new ChatError(409, "Истекло время начала запроса. Проверьте состояние webhook");
              }
              uncertain = mutation;
              started = true;
              start();
            });
          } catch (error) {
            // The transport deliberately hides all upstream errors. Retain
            // only trusted local failures that happened before handoff.
            if (!started) blocked = error instanceof ChatError || error instanceof AuthenticationError
              ? error : new ChatError(503, "Не удалось подготовить запрос к Telegram");
            throw error;
          }
        };
        try {
          const result = await execute(dispatch);
          uncertain = false;
          verify();
          return result;
        } catch {
          if (blocked) throw blocked;
          verify();
          throw new ChatError(502, !mutation ? "Не удалось проверить webhook Telegram. Проверьте конфигурацию"
            : remove ? "Снятие webhook Telegram не подтверждено. Проверьте состояние перед повтором"
            : "Регистрация webhook Telegram не подтверждена. Проверьте состояние перед повтором");
        }
      };
      try {
        const binding = { installationId: bot.installation, controlVersion };
        const receipt = webhookVersion ? { ...binding, webhookVersion } : {};
        if (check || remove || webhookVersion) {
          const info = await exchange(false, dispatch =>
            checkWebhook(bot, origin, verify, undefined, dispatch, controlVersion));
          if (check) {
            if (controlVersion) this.store.chatRead(() => verify(true));
            return controlVersion ? { ...info, ...binding } : info;
          }
          if (webhookVersion && (!info.webhookVersion || !tokensEqual(webhookVersion, info.webhookVersion))) {
            throw new ChatError(409, "Настройки webhook изменились. Заново проверьте их в Telegram");
          }
          if (info.configuration === "other-address") throw new ChatError(409, "Webhook ведёт на другой адрес. Регистрация сохранена");
          if (remove) {
            if (info.configuration === "absent") return { registered: false, removed: false, ...receipt };
            await exchange(true, dispatch => unregisterWebhook(bot, verify, undefined, dispatch));
            return { registered: false, removed: true, ...receipt };
          }
        }
        await exchange(true, dispatch => registerWebhook(bot, origin, verify, undefined, dispatch));
        return { registered: true, ...receipt };
      } finally {
        if (!check && id && !uncertain) releaseWebhook(this.db, bot, id);
      }
    } catch (error) {
      if (error instanceof ChatError || error instanceof AuthenticationError) throw error;
      throw new ChatError(503, "Операция не подтверждена. Заново проверьте состояние Telegram");
    }
  }

  async request(actor: Actor, method: string, pathname: string, input?: unknown, reauthorize?: () => void): Promise<unknown> {
    if (actor.principalKind !== "user") throw new AuthenticationError(403, "Диалоги доступны только пользователям");
    const action = pathname.slice(route.length);
    const data = record(input);
    if (method === "GET" && action === "config") {
      const bot = this.config.telegram;
      return { enabled: this.config.enabled, callback: this.config.callback?.project === actor.projectId,
        ...(bot?.project === actor.projectId && hasInstallationAdminAccess(actor) && { telegramAdmin: true }),
        ...(bot?.project === actor.projectId && actor.roles.has("admin") && actor.scopes?.has("admin")
          && { telegramBindingAdmin: { installationId: bot.installation, projectId: actor.projectId } }),
        telegram: bot?.project === actor.projectId && telegramState(this.db, bot).enabled ? {
          installationId: bot.installation,
          bindings: this.auth.personalTelegramBindings(actor.projectId, bot.installation, actor.subject),
        } : null };
    }
    if (method === "POST" && (action === "telegram/control" || action === "telegram/disable" || action === "telegram/enable")) {
      return this.localTelegram(actor, action, input, reauthorize);
    }
    if (method === "POST" && (action === "telegram/register" || action === "telegram/check" || action === "telegram/unregister")) {
      return this.manageWebhook(actor, action, input, reauthorize);
    }
    if (method === "GET" && action === "delivery-metrics") {
      return this.store.chatRead(() => this.deliveryMetrics(actor));
    }
    const subscription = /^run-subscriptions\/([0-9a-f-]+)(?:\/(deliveries|disable|replay))?$/.exec(action);
    if (subscription) {
      const serve = () => this.runSubscription(actor, method, subscription[1]!, subscription[2], data);
      return method === "GET" ? this.store.chatRead(serve) : this.store.atomic(serve);
    }
    const deliveriesRoute = /^conversations\/([0-9a-f-]+)\/deliveries$/.exec(action);
    if (method === "GET" && deliveriesRoute) {
      return this.store.chatRead(() => {
        const session = this.owner(actor, deliveriesRoute[1]!);
        this.auth.assertCurrent(actor, session.project, "read");
        return this.deliveryPage(session, 50, data.before, data.filter);
      });
    }
    return this.store.atomic(() => {
      if (method === "GET" && action === "conversations") {
        const conversations = this.db.prepare(`SELECT id, agent AS agentId, binding AS bindingId, closed, deadline FROM chat_sessions
          WHERE project = ? AND subject = ? AND deadline > ? AND watch_run IS NULL ORDER BY deadline DESC LIMIT 100`).all(actor.projectId, actor.subject, this.clock());
        return { conversations };
      }
      if (method === "POST" && action === "conversations") return this.open(actor, data);
      const match = /^conversations\/([0-9a-f-]+)(?:\/(turns|reset|close|cancel|replay))?$/.exec(action);
      if (!match) throw new ChatError(404, "Маршрут диалога не найден");
      const session = this.owner(actor, match[1]!);
      this.settle(session);
      if (method === "GET" && !match[2]) {
        const turns = this.db.prepare(`SELECT t.id, t.run AS runId, t.prompt, t.answer, r.status FROM chat_turns t
          JOIN runs r ON r.id = t.run AND r.project_id = ? WHERE t.session = ? ORDER BY t.seq DESC LIMIT 50`)
          .all(session.project, session.id).reverse();
        const { deliveries } = this.deliveryPage(session, 100);
        const deliveryIssues = this.issueCount(session.id);
        const { historyVersion, consentCode } = this.historyContext(session, this.latest(session));
        return { id: session.id, agentId: session.agent, bindingId: session.binding, closed: Boolean(session.closed),
          external: session.external, historyVersion, consentCode, turns, deliveries, deliveryIssues };
      }
      if (method === "DELETE" && !match[2]) {
        this.confirmedLastTurn(session, data.turnId);
        this.removeSession(session);
        return { deleted: true };
      }
      if (method !== "POST") throw new ChatError(405, "Метод диалога не поддерживается");
      if (session.closed) throw new ChatError(409, "Диалог закрыт");
      switch (match[2]) {
        case "turns": {
          if (session.binding) throw new ChatError(409, "Отправьте сообщение из привязанного чата Telegram");
          if (session.callback && actor.credentialId !== session.credential) {
            throw new ChatError(409, "При смене ключа откройте новый диалог с подпиской.");
          }
          const current = this.auth.chatActor(actor.subject, actor.credentialId!, actor.projectId, null);
          const eventId = required(data.eventId);
          const expected = data.historyVersion;
          if (expected !== undefined && (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected))) {
            throw new ChatError(400, "Некорректная версия истории диалога");
          }
          const receipt = this.append(session, current, {
            eventId, text: required(data.text, 8192), consent: data.publicContextCode, expectedHistory: expected,
          });
          return expected === undefined ? receipt : { ...receipt, conversationId: session.id, eventId };
        }
        case "cancel": {
          const last = this.latest(session);
          if (!last || last.id !== required(data.turnId)) throw new ChatError(409, "Запуск диалога изменился");
          this.cancelActive(session, last);
          this.settle(session);
          return { status: this.latest(session)?.status };
        }
        case "reset":
        case "close": {
          const last = this.confirmedLastTurn(session, data.turnId);
          if (match[2] === "reset") {
            this.eraseHistory(session);
            if (session.binding) {
              // The UI has no Telegram update_id. Reject the ambiguous second,
              // but preserve the real update timestamp for the one-week rule.
              const barrier = this.db.prepare(`UPDATE chat_telegram_positions
                SET accept_after = MAX(accept_after, ?) WHERE session = ?`).run(Math.floor(this.clock() / 1000), session.id);
              if (Number(barrier.changes) !== 1) throw new ChatError(503, "Не удалось обновить границу диалога Telegram");
            }
            return { reset: true };
          }
          this.cancelActive(session, last);
          this.settle(session);
          this.closeQueue(session);
          return { closed: true };
        }
        case "replay": return this.replay(actor, session, data);
        default: throw new ChatError(404, "Неизвестное действие диалога");
      }
    });
  }

  private closeQueue(session: Pick<Session, "id">) {
    this.db.prepare("UPDATE chat_outbox SET status = 'dead-letter' WHERE session = ? AND status IN ('pending','retry')").run(session.id);
    const closed = this.db.prepare(`UPDATE chat_sessions SET closed = 1 WHERE id = ? AND closed = 0
      AND NOT EXISTS (SELECT 1 FROM chat_outbox WHERE session = chat_sessions.id AND status IN ('pending','retry'))`)
      .run(session.id);
    if (Number(closed.changes) !== 1) throw new ChatError(503, "Не удалось закрыть диалог и остановить очередь");
  }

  private replay(actor: Actor, session: Session, data: Record<string, unknown>) {
    this.enabled();
    const eventId = required(data.eventId);
    const actorNow = this.auth.assertCurrent(actor, session.project, "run");
    this.validateTarget(session);
    const prior = this.db.prepare(`SELECT ${deliveryFields} FROM chat_outbox WHERE id = ? AND session = ?`)
      .get(eventId, session.id) as DeliveryState | undefined;
    if (!prior || data.deliveryVersion !== deliveryVersion(session.id, prior)) {
      throw new ChatError(409, "Обновите состояние уведомления перед повторной отправкой.");
    }
    const event = storedEvent(session, eventId, prior.seq, prior.body, prior.text, { db: this.db, now: this.clock() });
    if (!event) {
      throw new ChatError(409, "Содержимое уведомления не подтверждено. Повтор недоступен.");
    }
    if (approvalNotice(event) && (!mayApprove(actorNow) || !this.subscriptionMayApprove(session))) {
      throw new AuthenticationError(403, "Нет прав на согласование");
    }
    if (prior.status !== "dead-letter" && !(prior.status === "unknown" && data.confirmNotDelivered === true)) {
      throw new ChatError(409, "Повтор недоступен. Для unknown подтвердите отсутствие доставки.");
    }
    const replayed = this.db.prepare(`UPDATE chat_outbox SET status = 'pending', attempts = 0,
      replays = replays + 1, attempt_id = NULL, due = ?
      WHERE id = ? AND session = ? AND status = ? AND attempt_id IS ? AND replays = ?`)
      .run(this.clock(), eventId, session.id, prior.status, prior.attemptId, prior.replays);
    if (Number(replayed.changes) !== 1) throw new ChatError(409, "Повтор недоступен. Обновите состояние уведомления.");
    withLocalIdentityScope(() => {
      enterLocalIdentity(actorNow);
      this.store.recordPlatformEvent("chat.delivery.replayed", "Запрошена повторная доставка уведомления", {
        projectId: session.project, channel: session.binding ? "telegram" : "callback",
        eventSha256: digest(eventId), priorStatus: prior.status, attempts: prior.attempts, replays: prior.replays + 1,
      });
    });
    return { ...deliveryScope(session), eventId, replayedVersion: data.deliveryVersion,
      replays: prior.replays + 1, status: "pending" };
  }

  private runSubscription(actor: Actor, method: string, runId: string, operation: string | undefined,
    data: Record<string, unknown>) {
    if (!deliveryId(runId)) throw new ChatError(404, "Запуск недоступен");
    const project = actor.projectId;
    const current = this.auth.assertCurrent(actor, project, "read");
    const now = this.clock();
    const watch = this.db.prepare("SELECT * FROM chat_sessions WHERE watch_run = ? AND subject = ? AND project = ?")
      .get(runId, actor.subject, project) as (Session & Subscription) | undefined;
    const session = watch && watch.deadline > now ? watch : undefined;
    const exact = (...fields: string[]) => {
      if (Object.keys(data).some(key => !fields.includes(key))) throw new ChatError(400, "Лишнее поле подписки");
    };
    const audit = (id: string, enabled: boolean) => withLocalIdentityScope(() => {
      enterLocalIdentity(current);
      this.store.recordPlatformEvent(enabled ? "chat.subscription.created" : "chat.subscription.disabled",
        enabled ? "Создана подписка на запуск" : "Отключена подписка на запуск",
        { projectId: project, channel: "callback", subscriptionSha256: digest(id), runSha256: digest(runId) });
    });
    if (method === "POST") this.auth.assertCurrent(actor, project, "run");
    if (method === "POST" && operation === "disable") {
      exact("subscriptionId");
      // Disabling must remain possible after endpoint removal or key rotation.
      if (!session || data.subscriptionId !== session.id) throw new ChatError(404, "Подписка не найдена");
      if (!session.closed) {
        this.closeQueue(session);
        audit(session.id, false);
      }
      return { subscriptionId: session.id, runId, closed: true };
    }
    const owner = { project, subject: actor.subject, runId };
    const source = readRunDeliverySource(this.db, owner, session?.watch_after ?? 0, now);
    if (!source || (session && source.instanceId !== session.watch_instance)) throw new ChatError(404, "Запуск недоступен");
    const callback = this.config.callback;
    if (method === "GET" && !operation) {
      const available = this.config.enabled && !this.stopped && this.auth.available &&
        callback?.project === project && current.scopes?.has("run");
      let preview: string | null = null;
      if (!session && available && callback) {
        try {
          this.auth.assertRunAllowed(runId, project);
          preview = targetVersion(callback, owner, current.credentialId!, now);
        } catch (error) {
          if (!(error instanceof AuthenticationError)) throw error;
        }
      }
      let canReplay = false;
      if (session && !session.closed && available) {
        try {
          this.validateTarget(session);
          canReplay = true;
        } catch (error) {
          if (!(error instanceof AuthenticationError || error instanceof ChatError)) throw error;
        }
      }
      return { runId, instanceId: source.instanceId, targetVersion: preview, subscription: session ? {
        id: session.id, deadline: session.deadline, closed: Boolean(session.closed), canReplay,
        finalQueued: Boolean(session.watch_done), deliveryIssues: this.issueCount(session.id),
      } : null };
    }
    if (method === "POST" && !operation) {
      exact("targetVersion");
      this.enabled();
      if (!callback || callback.project !== project) throw new ChatError(403, "Callback не настроен для этого проекта");
      const version = required(data.targetVersion);
      const expected = targetVersion(callback, owner, current.credentialId!, now, version);
      if (!expected || !tokensEqual(version, expected)) throw new ChatError(409, "Обновите сведения о подписке");
      this.auth.chatActor(actor.subject, current.credentialId!, project, null);
      this.auth.assertRunAllowed(runId, project);
      if (session) {
        if (session.credential !== current.credentialId || session.callback !== digest(callback.url) || session.closed) {
          throw new ChatError(409, "Подписка закрыта или изменилась");
        }
        return { subscriptionId: session.id, runId, closed: false };
      }
      if (watch) this.removeSession(watch);
      const id = randomUUID();
      const created = this.db.prepare(`INSERT INTO chat_sessions(
        id,project,subject,credential,agent,definition,callback,opened,deadline,watch_run,watch_instance)
        VALUES(?,?,?,?,'','',?,?,?,?,?) RETURNING *`)
        .get(id, project, actor.subject, current.credentialId!, digest(callback.url), Math.floor(now / 1000),
          now + RETENTION, runId, source.instanceId) as Subscription | undefined;
      if (!created) throw new ChatError(503, "Не удалось сохранить подписку");
      observeSubscription(this.db, created, now, this.saveNotice, mayApprove(current));
      audit(id, true);
      return { subscriptionId: id, runId, closed: false };
    }
    if (!session) throw new ChatError(404, "Подписка не найдена");
    if (method === "GET" && operation === "deliveries") {
      return this.deliveryPage(session, 50, data.before, data.filter, mayApprove(current) && this.subscriptionMayApprove(session));
    }
    if (method === "POST" && operation === "replay") {
      exact("subscriptionId", "eventId", "deliveryVersion", "confirmNotDelivered");
      if (data.subscriptionId !== session.id) throw new ChatError(409, "Обновите сведения о подписке");
      return this.replay(actor, session, data);
    }
    throw new ChatError(405, "Метод подписки не поддерживается");
  }

  private issueCount(id: string) {
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM chat_outbox
      WHERE session = ? AND status IN ('unknown','dead-letter')`).get(id)!.n);
  }

  private validateTarget(session: Session, event?: ChatEvent) {
    this.enabled();
    if (session.closed || session.deadline <= this.clock()) throw new ChatError(409, "Диалог закрыт");
    let actor: AuthContext;
    try {
      actor = this.auth.chatActor(session.subject, session.credential, session.project, session.binding);
      if (approvalNotice(event) && !mayApprove(actor)) throw new AuthenticationError(403, "Нет прав на согласование");
      if (session.watch_run != null) this.auth.assertRunAllowed(session.watch_run, session.project);
    } catch (error) {
      // The delegation may be revoked independently of a valid browser login.
      if (error instanceof AuthenticationError) throw new AuthenticationError(403, "Нет доступа к каналу диалога");
      throw error;
    }
    const recipient = this.recipient(session);
    if (!recipient && (!this.config.callback || this.config.callback.project !== session.project ||
        digest(this.config.callback.url) !== session.callback)) throw new AuthenticationError(403, "Подписка изменена");
    return { recipient, actor };
  }

  private expireSessions(now: number) {
    // Recheck each deadline under its own write lock. A single failed
    // deletion must neither exhaust every batch nor block other deliveries.
    const limit = 100;
    const expired = this.db.prepare(`SELECT id FROM chat_sessions WHERE deadline <= ? AND id > ?
      ORDER BY id LIMIT ?`).all(now, this.afterExpiry, limit) as { id: string }[];
    this.afterExpiry = expired.length === limit ? expired.at(-1)!.id : "";
    let failed = false;
    for (const { id } of expired) {
      try {
        this.store.atomic(() => {
          const session = this.db.prepare("SELECT * FROM chat_sessions WHERE id = ? AND deadline <= ?")
            .get(id, now) as Session | undefined;
          if (session) this.removeSession(session);
        });
      } catch { failed = true; }
    }
    try {
      this.store.atomic(() => {
        this.db.prepare("DELETE FROM chat_inbox WHERE deadline <= ?").run(now);
        if (this.db.prepare("SELECT 1 FROM chat_inbox WHERE deadline <= ? LIMIT 1").get(now)) failed = true;
      });
    } catch { failed = true; }
    return !failed;
  }

  private recoverAttempts(now: number) {
    // A late result cannot confirm a replacement attempt. Skip a broken
    // row for this pass without resending it or blocking other sessions.
    const limit = 100;
    const rows = this.db.prepare(`SELECT o.id, o.due, o.seq, o.attempt_id AS attemptId FROM chat_outbox o
      JOIN chat_sessions s ON s.id = o.session
      WHERE o.status = 'sending' AND o.due <= ? AND s.deadline > ? AND (o.due, o.seq) > (?, ?)
      ORDER BY o.due, o.seq LIMIT ?`).all(now, now, this.afterTimeout?.due ?? Number.MIN_SAFE_INTEGER,
        this.afterTimeout?.seq ?? 0, limit) as (QueuePosition & { id: string; attemptId: string | null })[];
    this.afterTimeout = rows.length === limit ? rows.at(-1) : undefined;
    let failed = false;
    for (const row of rows) {
      try {
        this.store.atomic(() => {
          const result = this.db.prepare(`UPDATE chat_outbox SET status = 'unknown'
            WHERE id = ? AND status = 'sending' AND attempt_id IS ? AND due <= ?`).run(row.id, row.attemptId, now);
          if (Number(result.changes) !== 1 && this.db.prepare(`SELECT 1 FROM chat_outbox
            WHERE id = ? AND status = 'sending' AND attempt_id IS ? AND due <= ?`).get(row.id, row.attemptId, now)) {
            failed = true;
          }
        });
      } catch { failed = true; }
    }
    return !failed;
  }

  private recover(now: number) {
    const cleanup = this.lastCleanup === 0 || now - this.lastCleanup >= 60_000;
    let failed = cleanup && !this.expireSessions(now);
    if (!this.recoverAttempts(now)) failed = true;
    if (!this.subscriptions.recover(this.store, this.clock, (session, observedAt) => {
      // Resolving the first of two parallel approvals may emit no new
      // action. Recheck any delayed blocker even when both are queued.
      const canApprove = this.subscriptionMayApprove(session);
      this.retireObsoleteActions(session.id, canApprove);
      observeSubscription(this.db, session, observedAt, this.saveNotice, canApprove);
    })) failed = true;
    if (cleanup) this.lastCleanup = now;

    // Page past a persistent failure, even if it affects a whole batch. Only
    // carry identifiers across transactions. A reset can remove a turn.
    const limit = 100;
    const pending = this.db.prepare(`SELECT t.session, t.id FROM chat_turns t JOIN chat_sessions s ON s.id = t.session
      JOIN runs r ON t.run = r.id AND s.project = r.project_id
      WHERE t.status = 'active' AND r.status IN ('completed','cancelled','failed') AND t.session > ?
        AND s.deadline > ?
      ORDER BY t.session LIMIT ?`).all(this.afterSession, now, limit) as { session: string; id: string }[];
    this.afterSession = pending.length === limit ? pending.at(-1)!.session : "";
    for (const turn of pending) {
      try {
        this.store.atomic(() => {
          const session = this.db.prepare(`SELECT s.* FROM chat_sessions s JOIN chat_turns t ON s.id = t.session
            WHERE t.session = ? AND t.id = ? AND t.status = 'active' AND s.deadline > ?`)
            .get(turn.session, turn.id, this.clock()) as Session | undefined;
          if (session) this.settle(session);
        });
      } catch {
        // Roll back only this turn. Report the failure after sending ready events.
        failed = true;
      }
    }
    return !failed;
  }

  private claim(): Claimed | undefined {
    const now = this.clock();
    // Leave other installations' messages for their own sender. Missing
    // bindings still reach the authorization check and stop permanently.
    const bot = this.config.telegram;
    const next = this.db.prepare(`
      SELECT o.* FROM chat_outbox o WHERE o.status IN ('pending','retry') AND o.due <= ?
        AND EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = o.session AND s.closed = 0 AND s.deadline > ?
          AND NOT EXISTS (SELECT 1 FROM local_channel_bindings b WHERE b.id = s.binding AND b.provider = 'telegram'
            AND (b.installation_id IS NOT ? OR b.project_id IS NOT ?)))
        AND (o.due, o.seq) > (?, ?)
        AND NOT EXISTS (SELECT 1 FROM chat_outbox p WHERE p.session = o.session AND p.seq < o.seq
          AND p.status IN ('pending','retry','sending'))
      ORDER BY o.due, o.seq LIMIT 1`).get(now, now, bot?.installation ?? null, bot?.project ?? null,
        this.afterClaimError?.due ?? Number.MIN_SAFE_INTEGER,
        this.afterClaimError?.seq ?? 0) as (Outgoing & QueuePosition) | undefined;
    if (!next) return;
    // A manual replay keeps the event ID but restarts the retry budget.
    // A late sender must not inherit the next attempt with the same count.
    const attemptId = randomUUID();
    try {
      const started = this.db.prepare(`UPDATE chat_outbox SET status = 'sending', attempts = attempts + 1,
        attempt_id = ?, due = ? WHERE id = ? AND status IN ('pending','retry')`).run(attemptId, now + 60_000, next.id);
      if (Number(started.changes) === 1) return { ...next, attemptId, attempts: next.attempts + 1 };
    } catch (cause) {
      throw new ClaimError(next, cause);
    }
    throw new ClaimError(next);
  }

  private async deliver(row: Claimed) {
    let outcome: Outcome;
    const check = () => {
      this.enabled();
      const session = this.db.prepare(`SELECT s.* FROM chat_sessions s JOIN chat_outbox o ON s.id = o.session
        WHERE o.id = ? AND o.attempt_id = ? AND o.status = 'sending' AND o.due > ?
          AND o.session = ? AND o.seq = ? AND o.body = ? AND o.text IS ?`)
        .get(row.id, row.attemptId, this.clock(), row.session, row.seq, row.body, row.text) as Session | undefined;
      if (!session) throw new ChatError(409, "Событие уже отозвано");
      const saved = this.currentNotice(session, row);
      if (!saved) throw new ChatError(409, "Содержимое уведомления не подтверждено");
      const { statusApproval, ...event } = saved;
      const { recipient, actor } = this.validateTarget(session, event);
      // A queued status can outlive a vote or permission. Never substitute a
      // different action, and keep the internal event cursor out of the message.
      let text = row.text;
      if (recipient && text && statusApproval && event.runId && statusApproval === this.approvalCursor(session, actor, event.runId)) {
        const link = `\nПроверить согласования после входа в проект диалога\n${this.auth.origin}/#approvals/${event.runId}`;
        if (text.length + link.length <= 4096) text += link;
      }
      return { session, recipient, event, text };
    };
    let active = true, started = false;
    try {
      const { session, recipient, event, text } = this.store.chatRead(check);
      const token = recipient ? this.config.telegram?.token : this.config.callback?.secret;
      const verify = () => {
        if (!active || started) throw new ChatError(409, "Попытка отправки завершена");
        const current = check();
        const currentToken = recipient ? this.config.telegram?.token : this.config.callback?.secret;
        if (current.recipient !== recipient || currentToken !== token || current.session.subject !== session.subject ||
            current.session.credential !== session.credential || current.session.binding !== session.binding ||
            current.session.callback !== session.callback) throw new ChatError(409, "Получатель или подключение изменились");
        // The HTTP body is already prepared. Only a withheld suffix, with
        // the same target and no handoff, allows a fresh delivery attempt.
        if (text !== row.text && current.text === row.text) {
          throw new StatusLinkWithdrawn(409, "Согласование уже недоступно");
        }
      };
      // DNS and waiting for the response stay outside the SQLite write lock.
      // A second connection cannot revoke the grant between this check and end().
      const dispatch = (start: () => void) => this.store.atomic(() => {
        verify();
        started = true;
        start();
      });
      outcome = await this.send({ event, telegram: recipient ? { recipient, text: text! } : undefined }, verify, dispatch);
    } catch (error) {
      if (!started && error instanceof StatusLinkWithdrawn) outcome = { status: "retry" };
      else outcome = { status: !started && (error instanceof AuthenticationError || error instanceof ChatError) ? "dead-letter" : "unknown" };
    } finally { active = false; }
    if (this.stopped) return;
    const retry = Math.max(2 ** row.attempts, outcome.delaySeconds ?? 0);
    const status = outcome.status === "retry" && (row.attempts >= MAX_ATTEMPTS || retry > RETENTION / 1000)
      ? "dead-letter" : outcome.status;
    const save = (result: Outcome["status"]) => {
      const now = this.clock();
      const saved = this.db.prepare(`UPDATE chat_outbox SET status = CASE WHEN ? = 'retry' AND NOT EXISTS
          (SELECT 1 FROM chat_sessions WHERE id = chat_outbox.session AND closed = 0 AND deadline > ?)
          THEN 'dead-letter' ELSE ? END, due = ?
        WHERE id = ? AND status = 'sending' AND attempt_id = ?`)
        .run(result, now, result, now + (result === "retry" ? retry * 1000 : 0), row.id, row.attemptId);
      if (Number(saved.changes) !== 1 && this.db.prepare(`SELECT 1 FROM chat_outbox
        WHERE id = ? AND status = 'sending' AND attempt_id = ?`).get(row.id, row.attemptId)) {
        throw new ChatError(503, "Не удалось сохранить результат доставки");
      }
    };
    if (status !== "retry") return save(status);
    this.store.atomic(() => {
      // Another coordinator can enqueue the terminal result while an
      // earlier action is already in flight. Do not reactivate it on 429.
      const watch = this.db.prepare("SELECT * FROM chat_sessions WHERE id = ? AND watch_run IS NOT NULL")
        .get(row.session) as Session | undefined;
      save(watch && (watch.deadline <= this.clock() + retry * 1000 || !this.canRetryNotice(watch, row))
        ? "dead-letter" : "retry");
    });
  }

  async pump() {
    if (this.processing || this.stopped) return;
    this.processing = true;
    try {
      const recovered = this.recover(this.clock());
      if (this.config.enabled) {
        let failure: ChatError | undefined;
        let progressed = false;
        for (let i = 0; i < 10 && !this.stopped; i++) {
          try {
            let row = this.store.atomic(() => this.claim());
            if (!row && i === 0 && this.afterClaimError) {
              // The previous pass stopped at the very end of the queue.
              this.afterClaimError = undefined;
              row = this.store.atomic(() => this.claim());
            }
            if (!row) {
              this.afterClaimError = undefined;
              break;
            }
            progressed = true;
            await this.deliver(row);
          } catch (error) {
            if (!(error instanceof ChatError)) throw error;
            if (error instanceof ClaimError) this.afterClaimError = error.position;
            failure ??= error;
          }
        }
        // Carry the cursor across passes only when the whole batch failed.
        // Once a claim succeeds, give earlier repaired rows priority again.
        if (progressed) this.afterClaimError = undefined;
        if (failure) throw failure;
      }
      if (!recovered) throw new ChatError(503, "Не удалось сверить часть ответов диалогов");
    } finally { this.processing = false; }
  }

  stop() { this.stopped = true; }
}
