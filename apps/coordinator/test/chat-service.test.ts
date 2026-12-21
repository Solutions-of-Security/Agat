import assert from "node:assert/strict";
import { setModelPolicy } from "../src/model-transfer-policy.js";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import http from "node:http";
import dns from "node:dns/promises";
import https from "node:https";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { EXECUTOR } from "../src/model-connections.js";
import { McpGateway, normalizeCatalogTools } from "../src/mcp.js";
import { runServerModel } from "../src/model-executor.js";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { a2aHttpRequest } from "../src/a2a-transport.js";
import { ChatService, ChatError } from "../src/chat-service.js";
import { chatConfig, checkWebhook, createChatSender, registerWebhook, splitTelegram, telegramHeading, telegramParts, type ChatSender, type Delivery, type Outcome } from "../src/chat-transport.js";
import { CoordinatorTelemetry } from "../src/telemetry.js";
import { AgatStore } from "../src/database.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { AuthenticationError } from "../src/auth.js";

const base = "/api/v1/chat/";
const origin = "https://agat.example";
const token = "123456:" + "A".repeat(32);
const secret = "s".repeat(40);
const callbackKey = "k".repeat(48);
const config = chatConfig({ AGAT_CHAT_ENABLED: "true", AGAT_TELEGRAM_PROJECT_ID: "alpha", AGAT_TELEGRAM_WEBHOOK_SECRET: secret,
  AGAT_TELEGRAM_BOT_TOKEN: token, AGAT_CHAT_CALLBACK_URL: "https://example.org/agat", AGAT_CHAT_CALLBACK_PROJECT_ID: "alpha",
  AGAT_CHAT_CALLBACK_SECRET: callbackKey });
const update = (id: number, text: string, user = 23456) => ({ update_id: id, message: {
  message_id: id + 2000, date: Math.floor(Date.now() / 1000), text, from: { id: user, is_bot: false }, chat: { id: user, type: "private" },
} });

function fixture(t: TestContext, dispatch?: ChatSender, endpoints: string[] = [], telemetry?: CoordinatorTelemetry) {
  const root = mkdtempSync(path.join(os.tmpdir(), "agat-chat-"));
  const newStore = () => new AgatStore(path.join(root, "fixture.db"), { seedDemo: false, ...(telemetry && {telemetry}), artifactsDir: path.join(root, "artifacts"),
    credentialsKey: "synthetic-chat-credentials-key", modelEndpoints: ["https://openrouter.ai/api/v1", ...endpoints] });
  let store = newStore();
  store.createProject({ id: "alpha", name: "Alpha" });
  const agent = store.createAgent({ name: "Listener", role: "Analyst", model: "synthetic", systemPrompt: "Reply to the user." }, "alpha");
  const bind = () => {
    const ids = new LocalIdentityProvider(store.db, origin);
    store.setRunIdentityGuard(ids);
    return ids;
  };
  let ids = bind();
  const principal = ids.bootstrap("operator");
  const actor = { ...ids.verify(principal.token), projectId: "alpha" };
  const binding = ids.createBinding({ subject: actor.subject, projectId: "alpha", installationId: "123456", externalUserId: "23456", provider: "telegram" });
  const sent: Delivery[] = [];
  const send: ChatSender = async (entry, verify) => {
    verify();
    sent.push(entry);
    return dispatch ? dispatch(entry, verify) : { status: "delivered" };
  };
  let now = Date.now();
  const start = () => new ChatService(store, ids, config, send, () => now);
  let chat = start();
  const worker = store.registerNode({ name: "test-chat", enrollmentToken: "test", platform: "test", models: ["synthetic"] });
  const create = async (options = {}) => {
    const response = await chat.request(actor, "POST", base + "conversations", { agentId: agent.id, ...options }) as { id: string };
    // Ordinary messages arrive after the binding has become unambiguous.
    if ("bindingId" in options) now += 1000;
    return base + "conversations/" + response.id;
  };
  t.after(() => { chat.stop(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    create, start, newStore, actor, agent, principal, binding, sent, worker, get store() { return store; }, get ids() { return ids; }, get chat() { return chat; },
    receive: (id: number, text: string) => {
      const body = update(id, text);
      body.message.date = Math.floor(now / 1000);
      chat.receiveTelegram(secret, body);
    },
    count: () => store.db.prepare("SELECT COUNT(*) AS n FROM chat_turns").get()!.n,
    finish: (text: string) => {
      const lease = store.leaseNext(worker.id); assert.ok(lease);
      store.completeLease(worker.id, lease.leaseId, text);
      return lease;
    },
    restart() { chat.stop(); store.close(); store = newStore(); ids = bind(); chat = start(); },
    advance(ms: number) { now += ms; },
    read: (url: string) => chat.request(actor, "GET", url) as Promise<{
      historyVersion: string;
      turns: { id: string; runId: string; prompt: string; status: string; answer: string | null }[];
      deliveryIssues: number;
      deliveries: { eventId: string; type: string; status: string; attempts: number; deliveryVersion: string; replays: number; telegramPart?: { index: number; total: number } }[];
    }>,
  };
}

test("Telegram recovers a completed run after restart, ignores duplicate update and message IDs, bounds history and resets", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  assert.throws(() => f.chat.receiveTelegram("wrong", update(1, "hello")), AuthenticationError);
  const group = update(1, "group"); group.message.chat.type = "group";
  f.chat.receiveTelegram(secret, group);
  const wrong = update(2, "wrong"); wrong.message.chat.id++;
  f.chat.receiveTelegram(secret, wrong);
  f.chat.receiveTelegram(secret, update(3, "other", 8765));
  const stale = update(99, "before user consent");
  stale.message.date -= 60;
  f.chat.receiveTelegram(secret, stale);
  assert.equal(f.count(), 0);
  f.receive(4, "Первая реплика");
  f.receive(5, "Вторая до завершения первой");
  f.receive(4, "Повтор");
  f.chat.receiveTelegram(secret, { ...update(4, "Ещё один повтор"), update_id: 6 });
  assert.equal(f.count(), 1);
  f.finish("Первый ответ");
  f.restart();
  f.receive(4, "Первая реплика");
  await f.chat.pump();
  assert.deepEqual(f.sent.map(entry => entry.event.type), ["accepted", "busy", "completed"]);
  assert.match(f.sent[2]!.telegram!.text, /Первый ответ/);
  f.receive(7, "Уточнение");
  const turns = (await f.read(url)).turns;
  assert.equal(turns.length, 2);
  const stored = f.store.getRun(turns[1]!.runId, "alpha")!;
  assert.match(String(stored.input), /Первая реплика.*Первый ответ\S*\nТекущий запрос\nУточнение/s);
  f.receive(8, "/cancel");
  assert.equal((await f.read(url)).turns[1]?.status, "cancelled");
  f.receive(9, "/new");
  f.receive(10, "С чистого листа");
  f.receive(8, "/cancel");
  const fresh = (await f.read(url)).turns;
  assert.equal(fresh.length, 1); assert.equal(fresh[0]?.status, "queued");
  assert.equal(f.store.getRun(fresh[0]!.runId, "alpha")!.input, "С чистого листа");
  f.receive(11, "/status");
  await f.chat.pump();
  assert.match(f.sent.at(-1)!.telegram!.text, /в очереди/);
});

test("a Telegram update from the binding switch second cannot start a run for a new owner", async t => {
  const f = fixture(t);
  const prior = await f.create({ bindingId: f.binding.id });
  const sendAt = (id: number, at: number, text: string) => {
    const body = update(id, text);
    body.message.date = at;
    f.chat.receiveTelegram(secret, body);
  };
  const opened = () => Number(f.store.db.prepare("SELECT MAX(opened) AS value FROM chat_sessions").get()!.value);
  sendAt(10, opened() + 1, "Первая история");
  f.finish("Ответ прежнему владельцу");
  f.advance(2000);
  assert.equal(f.ids.deleteBinding(f.binding.id, "alpha"), true);
  const next = f.ids.createPrincipal({ username: "new-owner", kind: "user", roles: ["operator"], projectIds: ["alpha"] });
  const credential = f.ids.issueCredential(next.subject, { label: "Personal test", purpose: "personal",
    application: "chat-test", roles: next.roles, projectIds: next.projectIds, scopes: ["read", "run"],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const actor = { ...f.ids.verify(credential.token), projectId: "alpha" };
  const binding = f.ids.createBinding({ provider: "telegram", installationId: "123456", externalUserId: "23456",
    projectId: "alpha", subject: next.subject });
  const created = await f.chat.request(actor, "POST", base + "conversations",
    { agentId: f.agent.id, bindingId: binding.id }) as { id: string };
  const url = base + "conversations/" + created.id;
  await assert.rejects(f.chat.request(actor, "GET", prior), /не найден/);
  await assert.rejects(f.read(url), /не найден/);
  const switched = opened();
  f.restart();
  sendAt(11, switched - 1, "Сообщение до смены");
  sendAt(12, switched, "Сообщение прежнему агенту");
  assert.equal(f.count(), 1);
  sendAt(13, switched + 1, "Новое сообщение");
  sendAt(14, switched, "/new");
  sendAt(15, switched, "/cancel");
  const history = await f.chat.request(actor, "GET", url) as { turns: { runId: string; prompt: string; status: string }[] };
  assert.equal(history.turns.length, 1);
  const turn = history.turns[0]!;
  assert.equal(turn.status, "queued");
  assert.equal(turn.prompt, "Новое сообщение");
  assert.equal(f.store.getRun(turn.runId, "alpha")?.input, "Новое сообщение");
  assert.equal(f.store.db.prepare("SELECT subject FROM local_run_identities WHERE run_id=?").get(turn.runId)?.subject, next.subject);
  await f.chat.pump();
  assert.ok(f.sent.length > 0);
  assert.ok(f.sent.every(item => item.event.conversationId === created.id));
  assert.doesNotMatch(JSON.stringify(f.sent), /прежнему|до смены|Первая история/);
});

test("a command from the opening second cannot reset a fresh Telegram conversation", async t => {
  const f = fixture(t), url = await f.create({ bindingId: f.binding.id });
  const at = Number(f.store.db.prepare("SELECT opened FROM chat_sessions").get()!.opened);
  const position = () => f.store.db.prepare("SELECT sent_at, update_id, accept_after FROM chat_telegram_positions").get();
  const before = await f.read(url), initial = position();
  const reset = update(1, "/new");
  reset.message.date = at;
  f.chat.receiveTelegram(secret, reset);
  f.restart();
  f.chat.receiveTelegram(secret, reset);
  const rejected = await f.read(url);
  assert.deepEqual(rejected.turns, []);
  assert.equal(rejected.historyVersion, before.historyVersion);
  assert.deepEqual(position(), initial);
  assert.deepEqual(rejected.deliveries.map(row => row.type), ["late"]);
  f.receive(2, "/new");
  const current = await f.read(url);
  assert.notEqual(current.historyVersion, before.historyVersion);
  assert.equal(position()?.update_id, 2);
  assert.deepEqual(current.deliveries.map(row => row.type), ["reset"]);
});

test("switching agents rejects ambiguous messages once and admits a resend in the next second", async t => {
  const f = fixture(t);
  const old = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Старый контекст");
  const first = (await f.read(old)).turns[0]!;
  await f.chat.request(f.actor, "POST", old + "/close", {turnId: first.id});
  const agent = f.store.createAgent({name:"Новый агент", role:"Другой", systemPrompt:"Другие правила", model:"synthetic"}, "alpha");
  const url = await f.create({ bindingId: f.binding.id, agentId: agent.id });
  const opened = Number(f.store.db.prepare("SELECT opened FROM chat_sessions WHERE closed=0").get()!.opened);
  const ambiguous = update(2, "Подготовить отчёт");
  ambiguous.message.date = opened;
  f.chat.receiveTelegram(secret, ambiguous);
  f.restart();
  f.chat.receiveTelegram(secret, ambiguous);
  const before = await f.read(url);
  assert.equal(before.turns.length, 0);
  assert.deepEqual(before.deliveries.map(item => item.type), ["late"]);
  await f.chat.pump();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.telegram!.text, /Повторите отправку/);
  assert.doesNotMatch(f.sent[0]!.telegram!.text, /Старый контекст|Подготовить отчёт/);
  f.receive(3, ambiguous.message.text);
  const active = (await f.read(url)).turns;
  assert.equal(active.length, 1);
  assert.equal(f.store.getRun(active[0]!.runId,"alpha")?.input, ambiguous.message.text);
  assert.equal(f.store.db.prepare("SELECT agent_id FROM stages WHERE run_id=?").get(active[0]!.runId)?.agent_id, agent.id);
  assert.equal(f.store.getRun(first.runId, "alpha")?.status, "cancelled");
});

test("late Telegram cancel, reset and text cannot overtake a newer turn or cross a reset", async t => {
  const f = fixture(t), url = await f.create({ bindingId: f.binding.id });
  const sent = Number(f.store.db.prepare("SELECT opened FROM chat_sessions").get()!.opened) + 1;
  const deliver = (id: number, text: string, date = sent, messageId = id + 2000) => {
    const body = update(id, text);
    body.message.date = date;
    body.message.message_id = messageId;
    f.chat.receiveTelegram(secret, body);
  };
  deliver(10, "Первая");
  f.finish("Ответ");
  deliver(20, "Вторая");
  const before = await f.read(url);
  const second = before.turns.at(-1)!;
  assert.equal(second.status, "queued");
  f.restart();
  deliver(19, "/cancel");
  assert.equal(f.store.getRun(second.runId, "alpha")?.status, "queued");
  deliver(18, "/new");
  deliver(17, "Запоздалое сообщение");
  deliver(19, "/cancel");
  deliver(21, "/new", sent, 2018);
  const after = await f.read(url);
  assert.deepEqual(after.turns, before.turns);
  assert.equal(after.historyVersion, before.historyVersion);
  assert.equal(after.deliveries.filter(item => item.type === "late").length, 3);
  await f.chat.pump();
  const late = f.sent.filter(item => item.event.type === "late");
  assert.equal(late.length, 3);
  for (const notice of late) {
    assert.equal(notice.event.turnId, null);
    assert.equal(notice.event.runId, null);
    assert.doesNotMatch(notice.telegram!.text, /Вторая|Запоздалое сообщение|\/new|\/cancel/);
  }
  deliver(22, "/new", sent + 1);
  f.restart();
  deliver(23, "Старая реплика с большим номером", sent);
  assert.equal(f.count(), 0);
  deliver(24, "Третья", sent + 1);
  deliver(21, "/cancel", sent + 2);
  const current = (await f.read(url)).turns;
  assert.equal(current.length, 1);
  assert.equal(current[0]?.status, "queued");
  assert.equal(f.store.getRun(current[0]!.runId, "alpha")?.input, "Третья");
  deliver(25, "/cancel", sent + 2);
  assert.equal((await f.read(url)).turns[0]?.status, "cancelled");
});

test("Telegram ordering survives upgrade, rolls back with the inbox and resets the counter after a week", async t => {
  const f = fixture(t), url = await f.create({ bindingId: f.binding.id });
  const opened = Number(f.store.db.prepare("SELECT opened FROM chat_sessions").get()!.opened) + 1;
  const deliver = (id: number, text: string, seconds: number) => {
    const body = update(id, text);
    body.message.date = opened + seconds;
    f.chat.receiveTelegram(secret, body);
  };
  const position = () => f.store.db.prepare("SELECT sent_at, update_id FROM chat_telegram_positions").get();
  const inbox = () => f.store.db.prepare("SELECT COUNT(*) AS n FROM chat_inbox").get()?.n;
  deliver(50, "На старой версии", 0);
  const initial = (await f.read(url)).turns[0]!;
  f.store.db.exec("DROP TABLE chat_telegram_positions");
  f.restart();
  deliver(49, "/cancel", 0);
  assert.equal(f.store.getRun(initial.runId, "alpha")?.status, "queued");
  f.advance(1000);
  deliver(51, "/cancel", 1);
  assert.equal(f.store.getRun(initial.runId, "alpha")?.status, "cancelled");
  const before = position();
  assert.equal(before?.update_id, 51);
  f.store.db.exec("CREATE TRIGGER interrupt_turn BEFORE INSERT ON chat_turns BEGIN SELECT RAISE(ABORT,'abort turn'); END;");
  assert.throws(() => deliver(52, "Новая", 1), /abort turn/);
  f.store.db.exec("DROP TRIGGER interrupt_turn");
  assert.deepEqual(position(), before);
  assert.equal(inbox(), 3);
  f.store.db.exec("CREATE TRIGGER block_position BEFORE UPDATE ON chat_telegram_positions BEGIN SELECT RAISE(IGNORE); END;");
  assert.throws(() => deliver(52, "Новая", 1), (e: unknown) => e instanceof ChatError && e.status === 503);
  f.store.db.exec("DROP TRIGGER block_position");
  assert.equal(inbox(), 3);
  assert.equal(f.count(), 1);
  assert.throws(() => deliver(53, "/new", 62), (e: unknown) => e instanceof ChatError && e.status === 503);
  assert.deepEqual(position(), before);
  assert.equal(inbox(), 3);
  f.restart();
  deliver(52, "Новая", 1);
  f.finish("Готово");
  const week = 7 * 86_400;
  f.advance(week * 1000);
  deliver(1, "До недели", week);
  assert.equal(f.count(), 2);
  deliver(2, "Через неделю", week + 1);
  const current = (await f.read(url)).turns.at(-1)!;
  assert.equal(current.prompt, "Через неделю");
  assert.equal(position()?.update_id, 2);
  deliver(90, "/new", 2);
  assert.equal((await f.read(url)).turns.length, 3);
  assert.equal(f.store.getRun(current.runId, "alpha")?.status, "queued");
  await f.chat.request(f.actor, "DELETE", url, {turnId:current.id});
  assert.equal(position(), undefined);
});

test("a later busy refusal prevents an older Telegram command from cancelling the active run", async t => {
  const f = fixture(t), url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Один");
  f.receive(3, "Два");
  f.receive(2, "/cancel");
  const state = await f.read(url);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0]?.status, "queued");
  assert.deepEqual(state.deliveries.map(item => item.type), ["late", "busy", "accepted"]);
  f.receive(4, "/cancel");
  assert.equal((await f.read(url)).turns[0]?.status, "cancelled");
});

test("a failed transaction rolls back inbox, run and turn; session owner, cross-project and cancel guards", async t => {
  const f = fixture(t);
  const url = await f.create();
  const send = (text: string) => f.chat.request(f.actor, "POST", url + "/turns", { eventId: "same-id", text });
  f.store.db.exec("CREATE TRIGGER block_turn BEFORE INSERT ON chat_turns BEGIN SELECT RAISE(ABORT, 'injected'); END;");
  await assert.rejects(send("one"), /injected/);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 0);
  f.store.db.exec("DROP TRIGGER block_turn");
  const first = await send("one") as { turnId: string; runId: string };
  assert.ok(first.turnId);
  assert.deepEqual(await send("one"), { duplicate: true, turnId: first.turnId, runId: first.runId });
  await assert.rejects(send("different"), /другим сообщением/);
  await assert.rejects(f.chat.request(f.actor, "POST", url + "/turns", { eventId: "two", text: "busy" }), /Дождитесь/);
  await assert.rejects(f.chat.request({ ...f.actor, subject: "other" }, "GET", url), /не найден/);
  await assert.rejects(f.chat.request({ ...f.actor, projectId: "default" }, "DELETE", url), /не найден/);
  await assert.rejects(f.chat.request(f.actor, "POST", url + "/cancel", { turnId: "other" }), /изменился/);
  f.finish("answer");
  assert.equal((await f.read(url)).turns[0]?.answer, "answer");
  await f.chat.request(f.actor, "POST", url + "/close", { turnId: first.turnId });
  await assert.rejects(send("one"), /закрыт/);
  await assert.rejects(f.chat.request(f.actor, "DELETE", url), /изменился/);
  await f.chat.request(f.actor, "DELETE", url, {turnId:first.turnId});
  await assert.rejects(f.read(url), /не найден/);
});

test("stale history cannot admit a new chat turn even when both views look empty", async t => {
  const f = fixture(t), url = await f.create();
  const stale = (error: unknown) => error instanceof ChatError && error.status === 409;
  const invalid = (error: unknown) => error instanceof ChatError && error.status === 400;
  const version = async (path = url) => (await f.read(path)).historyVersion;
  const send = (eventId: string, historyVersion: unknown) => f.chat.request(f.actor, "POST", url + "/turns",
    { eventId, historyVersion, text: "Вопрос" }) as Promise<{
      duplicate: boolean; turnId: string; runId: string; eventId: string; conversationId: string;
    }>;
  await assert.rejects(send("stale", "0".repeat(64)), stale);
  const empty = await version();
  assert.match(empty, /^[a-f0-9]{64}$/);
  for (const bad of [null, "", false, {}, [empty], empty + " ", "broken"]) await assert.rejects(send("bad", bad), invalid);
  const other = await f.create();
  await assert.rejects(send("stale", await version(other)), stale);
  assert.equal(f.count(), 0);
  const first = await send("first", empty);
  assert.equal(first.conversationId, url.split("/").at(-1));
  assert.equal(first.eventId, "first");
  assert.equal(first.duplicate, false);
  const active = await version();
  assert.notEqual(active, empty);
  f.finish("Ответ");
  const completed = await version();
  assert.notEqual(completed, active);
  f.restart();
  assert.equal(await version(), completed);
  assert.deepEqual(await send("first", empty), { ...first, duplicate: true });
  await assert.rejects(send("next", active), stale);
  await assert.rejects(send("next", empty), stale);
  const second = await send("next", completed);
  assert.deepEqual(await send("first", empty), { ...first, duplicate: true });
  await f.chat.request(f.actor, "POST", url + "/reset", { turnId: second.turnId });
  f.restart();
  const reset = await version();
  assert.notEqual(reset, empty);
  await assert.rejects(send("first", empty), stale);
  await assert.rejects(send("not-received", empty), stale);
  await assert.rejects(send("not-received", completed), stale);
  assert.equal(f.count(), 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM chat_inbox").get()?.n, 2);
  const next = await send("not-received", reset);
  assert.equal(f.store.getRun(next.runId, "alpha")?.input, "Вопрос");
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 3);
});

test("history versions survive upgrade, cover earlier context and rotate atomically on reset", async t => {
  const f = fixture(t), url = await f.create();
  const send = (eventId: string, historyVersion?: string) =>
    f.chat.request(f.actor, "POST", url + "/turns", { eventId, historyVersion, text: "Вопрос" }) as
      Promise<{turnId: string; runId: string; duplicate: boolean}>;
  const first = await send("one");
  f.finish("Первый ответ");
  const last = await send("two");
  f.finish("Второй ответ");
  const before = await f.read(url);
  f.store.db.exec("ALTER TABLE chat_sessions DROP COLUMN history_epoch");
  f.restart();
  assert.deepEqual(await f.read(url), before);
  const reset = () => f.chat.request(f.actor, "POST", url + "/reset", { turnId: last.turnId });
  f.store.db.exec("CREATE TRIGGER no_epoch BEFORE UPDATE OF history_epoch ON chat_sessions BEGIN SELECT RAISE(IGNORE); END;");
  await assert.rejects(reset(), (error: unknown) => error instanceof ChatError && error.status === 409);
  assert.deepEqual(await f.read(url), before);
  f.store.db.exec("DROP TRIGGER no_epoch");
  f.store.db.prepare("UPDATE chat_turns SET answer = ? WHERE id = ?").run("Восстановленный ответ", first.turnId);
  await assert.rejects(send("three", before.historyVersion), /История диалога изменилась/);
  assert.equal(f.count(), 2);
  await reset();
  const fresh = await f.read(url);
  await f.chat.request(f.actor, "POST", url + "/reset", {});
  assert.notEqual((await f.read(url)).historyVersion, fresh.historyVersion);
});

test("a lost API reply after reset never acknowledges a removed turn or attaches to the next run", async t => {
  const f = fixture(t);
  const url = await f.create();
  const send = (eventId: string) => f.chat.request(f.actor, "POST", url + "/turns", { eventId, text: "Повтор" }) as
    Promise<{ turnId: string; runId: string; duplicate: boolean }>;
  const first = await send("old");
  await f.chat.request(f.actor, "POST", url + "/reset", {turnId:first.turnId});
  f.restart();
  const second = await send("new");
  const before = await f.read(url);
  const conflict = (e: unknown) => e instanceof ChatError && e.status === 409 &&
    !e.message.includes(first.turnId) && !e.message.includes(second.turnId);
  await assert.rejects(send("old"), conflict);
  assert.deepEqual(await f.read(url), before);
  assert.equal(f.store.getRun(first.runId, "alpha")?.status, "cancelled");
  assert.equal(f.store.getRun(second.runId, "alpha")?.status, "queued");
  assert.equal(f.count(), 1);
  f.restart();
  assert.deepEqual(await send("new"), {...second,duplicate:true});
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 2);
});

test("a retry inside retention resolves the original turn beyond the last page after a restart", async t => {
  const f = fixture(t), url = await f.create();
  const send = (i: number) => f.chat.request(f.actor,"POST",url + "/turns",
    {eventId:"note-" + i,text:"Вопрос " + i}) as Promise<{turnId:string;runId:string}>;
  const first = await send(0);
  f.finish("Готово");
  const day = 86_400_000;
  f.advance(day);
  for (let i = 1; i <= 50; i++) {
    await send(i);
    f.finish("Ответ " + i);
  }
  const history = await f.read(url);
  assert.equal(history.turns.length, 50);
  assert.ok(history.turns.every(t => t.id !== first.turnId));
  f.advance(29 * day - 1);
  f.restart();
  await f.chat.pump();
  const expiry = () => f.store.db.prepare("SELECT deadline FROM chat_sessions").get()?.deadline;
  const before = expiry();
  assert.deepEqual(await send(0), {duplicate:true, turnId:first.turnId, runId:first.runId});
  assert.equal(expiry(), before);
  assert.equal(f.count(), 51);
  assert.deepEqual(await f.read(url), history);
});

test("the API receipt stays bound to its session, project and original content", async t => {
  const f = fixture(t);
  const a = await f.create(), b = await f.create();
  const send = (url: string, text = "пример 🌱", eventId = "событие 🌱") =>
    f.chat.request(f.actor, "POST", url + "/turns", { text, eventId }) as Promise<{turnId:string;runId:string}>;
  for (const bad of ["\0","\ud800","\udfff"]) {
    const invalid = (e: unknown) => e instanceof ChatError && e.status === 400;
    await assert.rejects(send(a, "x"+bad), invalid);
    await assert.rejects(send(a, "x", "key"+bad), invalid);
  }
  assert.equal(f.count(), 0);
  const first = await send(a);
  f.finish("Готово");
  const second = await send(b);
  assert.notEqual(first.runId, second.runId);
  f.restart();
  for (const [url, receipt] of [[a,first], [b,second]] as const) {
    assert.deepEqual(await send(url), {duplicate:true, turnId:receipt.turnId, runId:receipt.runId});
  }
  // Simulate a damaged link after restore. Never reveal another session's identifiers.
  f.store.db.prepare("UPDATE chat_inbox SET turn_id=? WHERE turn_id=?").run(second.turnId, first.turnId);
  const conflict = (e: unknown) => e instanceof ChatError && e.status === 409 &&
    !e.message.includes(second.runId) && !e.message.includes(second.turnId);
  await assert.rejects(send(a), conflict);
  f.store.db.prepare("UPDATE chat_inbox SET turn_id=NULL WHERE turn_id=?").run(second.turnId);
  await assert.rejects(send(a), conflict);
  assert.equal(f.count(), 2);
});

test("an API event cannot be redirected to identical text or to an unrelated run after restore", async t => {
  const f = fixture(t), url = await f.create();
  const send = (eventId: string) => f.chat.request(f.actor, "POST", url + "/turns", { eventId, text: "Одинаково" }) as
    Promise<{ turnId: string; runId: string }>;
  f.store.db.exec("CREATE TRIGGER skip_receipt BEFORE UPDATE ON chat_inbox BEGIN SELECT RAISE(IGNORE); END;");
  await assert.rejects(send("first"), /привязать событие/);
  assert.equal(f.count(), 0);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 0);
  f.store.db.exec("DROP TRIGGER skip_receipt");
  const first = await send("first");
  f.finish("Один");
  const next = await send("next");
  f.finish("Два");
  await f.read(url);
  const another = await f.create();
  const other = await f.chat.request(f.actor,"POST",another+"/turns",{eventId:"other",text:"Одинаково"}) as
    {turnId:string;runId:string};
  await f.chat.request(f.actor,"POST",another+"/reset",{turnId:other.turnId});
  const event = f.store.db.prepare("SELECT event_hash FROM chat_inbox WHERE turn_id=?").get(first.turnId)!;
  const change = (id:string) => f.store.db.prepare("UPDATE chat_inbox SET turn_id=? WHERE event_hash=?")
    .run(id, String(event.event_hash));
  const conflict = (e: unknown) => e instanceof ChatError && e.status === 409 &&
    [first.turnId,next.turnId,next.runId,other.runId].every(id => !e.message.includes(id));
  change(next.turnId);
  f.restart();
  await assert.rejects(send("first"), conflict);
  change(first.turnId);
  f.store.db.prepare("UPDATE chat_turns SET run=? WHERE id=?").run(other.runId, first.turnId);
  f.restart();
  await assert.rejects(send("first"), conflict);
  f.store.db.prepare("UPDATE chat_turns SET run=? WHERE id=?").run(first.runId, first.turnId);
  assert.deepEqual(await send("first"), {...first,duplicate:true});
  assert.equal(f.count(), 2);
});

test("a pre-receipt SQLite inbox keeps its original replay guarantee through upgrade and reset", async t => {
  const f = fixture(t), url = await f.create();
  const send = (eventId: string) => f.chat.request(f.actor, "POST", url + "/turns", {eventId, text:"test"}) as
    Promise<{turnId:string;runId:string}>;
  const old = await send("old");
  f.finish("Ответ");
  f.store.db.exec("ALTER TABLE chat_inbox DROP COLUMN receipt_sha256");
  f.restart();
  assert.deepEqual(await send("old"), {...old, duplicate:true});
  assert.equal(f.store.db.prepare("SELECT receipt_sha256 FROM chat_inbox").get()?.receipt_sha256,null);
  const current = await send("current");
  const digest = f.store.db.prepare("SELECT receipt_sha256 FROM chat_inbox WHERE turn_id=?").get(current.turnId);
  assert.match(String(digest?.receipt_sha256),/^[0-9a-f]{64}$/);
  await f.chat.request(f.actor,"POST",url+"/reset",{turnId:current.turnId});
  f.restart();
  for (const id of ["old","current"]) {
    await assert.rejects(send(id), (e:unknown) => e instanceof ChatError && e.status === 409);
  }
  assert.equal(f.count(),0);
});

test("chat cancellation closes spans only after commit and survives a broken telemetry sink", async t => {
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
  const f = fixture(t, undefined, [], telemetry);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Сообщение");
  const turn = (await f.read(url)).turns[0]!;
  const lease = f.store.leaseNext(f.worker.id);
  assert.ok(lease);
  const calls: unknown[] = [];
  const committedStatus = () => f.store.packDecisionWrite(() => f.store.getRun(turn.runId, "alpha")?.status);
  const stages = t.mock.method(telemetry, "endStage", (id: string, result: { status: string }) => {
    calls.push(["stage", id, result.status, committedStatus()]);
    throw new Error("injected telemetry failure");
  });
  const runs = t.mock.method(telemetry, "endRun", (id: string, result: { status: string }) => {
    calls.push(["run", id, result.status, committedStatus()]);
    throw new Error("injected telemetry failure");
  });
  const erase = () => f.chat.request(f.actor, "DELETE", url, { turnId: turn.id });
  f.store.db.exec("CREATE TRIGGER abort_erase BEFORE DELETE ON chat_sessions BEGIN SELECT RAISE(ABORT,'injected deletion failure'); END;");
  await assert.rejects(erase(), /injected deletion failure/);
  assert.equal(committedStatus(), "running");
  assert.equal(stages.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
  f.store.db.exec("DROP TRIGGER abort_erase");
  assert.deepEqual(await erase(), {deleted: true});
  assert.equal(committedStatus(), "cancelled");
  assert.equal(f.count(), 0);
  assert.equal(stages.mock.callCount(), 1);
  assert.equal(runs.mock.callCount(), 1);
  assert.deepEqual(calls, [
    ["stage", lease.leaseId, "cancelled", "cancelled"],
    ["run", turn.runId, "cancelled", "cancelled"],
  ]);
});

test("a lost commit acknowledgement never publishes a cancellation on a later transaction", async t => {
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
  const f = fixture(t, undefined, [], telemetry);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Сообщение");
  const turn = (await f.read(url)).turns[0]!;
  assert.ok(f.store.leaseNext(f.worker.id));
  const stages = t.mock.method(telemetry, "endStage");
  const runs = t.mock.method(telemetry, "endRun");
  const db = f.store.db, original = db.exec.bind(db);
  const lost = Object.assign(new Error("lost commit"), { code: "AGAT_COMMIT_UNKNOWN" });
  db.exec = (sql: string) => {
    const result = original(sql);
    if (sql === "COMMIT") throw lost;
    return result;
  };
  try {
    assert.throws(() => f.store.cancelRun(turn.runId, "alpha"), error => error === lost);
  } finally { db.exec = original; }
  assert.equal(f.store.getRun(turn.runId, "alpha")?.status, "cancelled");
  f.store.atomic(() => {});
  assert.equal(stages.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
});

test("a stale deletion cannot erase a newer turn or its deliveries, even after restart", async t => {
  const f = fixture(t);
  const url = await f.create({bindingId:f.binding.id});
  const del = (turnId?: string) => f.chat.request(f.actor,"DELETE",url,{turnId});
  const stale = (error: unknown) => error instanceof ChatError && error.status === 409;
  f.receive(1,"Первая");
  const first = (await f.read(url)).turns[0]!;
  f.finish("Ответ");
  f.receive(2,"Вторая");
  const before = await f.read(url);
  const second = before.turns[1]!;
  assert.equal(second.status,"queued");
  assert.ok(before.deliveries.length >= 2);
  f.restart();
  await assert.rejects(del(first.id), stale);
  await assert.rejects(del(), stale);
  assert.deepEqual(await f.read(url), before);
  assert.equal(f.store.getRun(second.runId,"alpha")?.status,"queued");
  f.store.db.exec("CREATE TRIGGER block_erase BEFORE DELETE ON chat_sessions BEGIN SELECT RAISE(ABORT,'injected'); END;");
  await assert.rejects(del(second.id), /injected/);
  assert.deepEqual(await f.read(url), before);
  assert.equal(f.store.getRun(second.runId,"alpha")?.status,"queued");
  f.store.db.exec("DROP TRIGGER block_erase");
  assert.deepEqual(await del(second.id), {deleted:true});
  assert.equal(f.store.getRun(first.runId,"alpha")?.status,"completed");
  assert.equal(f.store.getRun(second.runId,"alpha")?.status,"cancelled");
  await assert.rejects(del(second.id), (error:unknown) => error instanceof ChatError && error.status === 404);
  await f.chat.pump();
  assert.equal(f.sent.length,0);
  assert.equal(f.count(),0);
});

test("Telegram reset invalidates earlier delete requests and does not block lifecycle cleanup", async t => {
  const f = fixture(t), url = await f.create({bindingId:f.binding.id});
  f.receive(1,"Сообщение");
  const first = (await f.read(url)).turns[0]!;
  f.receive(2,"/new");
  const empty = await f.read(url);
  assert.equal(empty.turns.length,0);
  assert.equal(empty.deliveries[0]?.type,"reset");
  const remove = () => f.chat.request(f.actor,"DELETE",url,{turnId:first.id});
  const stale = (e:unknown) => e instanceof ChatError && e.status === 409;
  await assert.rejects(remove(), stale);
  assert.deepEqual(await f.read(url),empty);
  f.receive(3,"Начать заново");
  const second = (await f.read(url)).turns[0]!;
  await assert.rejects(remove(),stale);
  assert.equal(f.store.getRun(second.runId,"alpha")?.status,"queued");
  f.advance(30 * 86_400_000);
  await f.chat.pump();
  assert.equal(f.store.getRun(second.runId,"alpha")?.status,"cancelled");
  assert.equal(f.count(),0);
  assert.equal(f.sent.length,0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM chat_sessions").get()?.n,0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM chat_telegram_positions").get()?.n,0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM chat_outbox").get()?.n,0);
});

test("a skipped write during a chat lifecycle command rolls back cancellation, turns and the entire queue", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Сообщение");
  f.receive(2, "/help");
  const { db } = f.store;
  const before = await f.read(url);
  const first = before.turns[0]!;
  const lease = f.store.leaseNext(f.worker.id);
  assert.ok(lease);
  const prior = await f.read(url);
  const invoke = (action: string) => f.chat.request(f.actor, action ? "POST" : "DELETE", url + action, { turnId: first.id });
  for (const [operation, action] of [
    ["UPDATE OF status ON stages WHEN NEW.status = 'cancelled'", "/cancel"],
    ["UPDATE OF status ON runs WHEN NEW.status = 'cancelled'", "/reset"],
    ["DELETE ON chat_turns", "/reset"],
    ["DELETE ON chat_outbox WHEN OLD.seq = (SELECT MAX(seq) FROM chat_outbox)", "/reset"],
    ["UPDATE OF closed ON chat_sessions", "/close"],
    ["UPDATE OF status ON chat_outbox WHEN NEW.status = 'dead-letter'", "/close"],
    ["DELETE ON chat_sessions", ""],
  ] as const) {
    db.exec(`CREATE TRIGGER skip_cleanup BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    try {
      await assert.rejects(invoke(action), (error: unknown) => error instanceof ChatError && error.status === 503, operation);
    } finally { db.exec("DROP TRIGGER skip_cleanup"); }
    assert.deepEqual(await f.read(url), prior);
    assert.equal(f.store.getRun(first.runId, "alpha")?.status, "running");
    assert.equal(db.prepare("SELECT lease_id FROM stages WHERE run_id = ?").get(first.runId)!.lease_id, lease.leaseId);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'run.cancelled'").get()!.n, 0);
  }
  assert.deepEqual(await invoke("/close"), { closed: true });
  const closed = await f.read(url);
  assert.equal(closed.turns[0]!.status, "cancelled");
  assert.equal(closed.deliveries.length, 3);
  assert.ok(closed.deliveries.every(row => row.status === "dead-letter"));
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  assert.deepEqual(await invoke(""), { deleted: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM chat_outbox").get()!.n, 0);
  assert.equal(f.count(), 0);
});

test("a rejected Telegram reset does not consume the command or release a partial queue", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Сообщение");
  const { db } = f.store;
  f.advance(29 * 86_400_000);
  const old = await f.read(url);
  for (const operation of ["DELETE ON chat_outbox", "UPDATE OF deadline ON chat_sessions"]) {
    db.exec(`CREATE TRIGGER skip_reset BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(() => f.receive(2, "/new"), ChatError);
    assert.deepEqual(await f.read(url), old);
    assert.equal(db.prepare("SELECT update_id FROM chat_telegram_positions").get()!.update_id, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM chat_inbox").get()!.n, 1);
    db.exec("DROP TRIGGER skip_reset");
  }
  f.receive(2, "/new");
  f.receive(2, "/new");
  f.advance(2 * 86_400_000);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(entry => entry.event.type), ["reset"]);
  assert.equal(f.count(), 0);
  assert.equal(f.store.getRun(old.turns[0]!.runId, "alpha")?.status, "cancelled");
});

test("one failed conversation expiry does not hold the rest of cleanup or live deliveries", async t => {
  const f = fixture(t);
  const old = await f.create();
  const other = await f.create();
  await f.chat.request(f.actor, "POST", old + "/turns", { eventId: "first", text: "old" });
  await f.chat.request(f.actor, "POST", other + "/turns", { eventId: "second", text: "other" });
  const first = (await f.read(old)).turns[0]!;
  const second = (await f.read(other)).turns[0]!;
  const { db } = f.store;
  db.exec("UPDATE chat_sessions SET deadline = 0");
  await f.create({ bindingId: f.binding.id });
  f.receive(1, "/help");
  db.prepare("UPDATE chat_sessions SET deadline = 1 WHERE id = ?").run(old.split("/").at(-1)!);
  db.exec(`CREATE TRIGGER blocked BEFORE DELETE ON chat_sessions
    WHEN OLD.deadline = 1 BEGIN SELECT RAISE(IGNORE); END`);
  await assert.rejects(f.chat.pump(), ChatError);
  assert.deepEqual(f.sent.map(row => row.event.type), ["help"]);
  assert.equal(f.store.getRun(first.runId, "alpha")?.status, "queued");
  assert.equal(f.store.getRun(second.runId, "alpha")?.status, "cancelled");
  assert.equal(f.count(), 1);
  db.exec("DROP TRIGGER blocked");
  f.advance(60_000);
  await f.chat.pump();
  assert.equal(f.count(), 0);
  assert.equal(f.store.getRun(first.runId, "alpha")?.status, "cancelled");
  assert.equal(f.sent.length, 1);
});

for (const result of ["retry", "delivered", "unknown"] as const) {
  test(`late ${result} after closing a chat cannot restore a scheduled delivery`, async t => {
    let url = "";
    const f = fixture(t, async () => {
      await f.chat.request(f.actor, "POST", url + "/close", {});
      return { status: result, delaySeconds: 90 };
    });
    url = await f.create({ bindingId: f.binding.id });
    f.receive(1, "/help");
    await f.chat.pump();
    assert.equal((await f.read(url)).deliveries[0]!.status, result === "retry" ? "dead-letter" : result);
    f.advance(100_000);
    await f.chat.pump();
    assert.equal(f.sent.length, 1);
  });
}

test("an expired Telegram backlog with blocked cleanup uses no claim slots or settlement work", async t => {
  const f = fixture(t);
  const old = await f.create({ bindingId: f.binding.id });
  for (let i = 1; i <= 12; i++) f.receive(i, "/help");
  f.receive(13, "old");
  f.finish("expired answer");
  const db = f.store.db;
  db.exec(`UPDATE chat_sessions SET deadline = 0;
    CREATE TRIGGER blocked_delete BEFORE DELETE ON chat_sessions WHEN OLD.deadline = 0 BEGIN SELECT RAISE(ABORT, 'busy'); END;
    CREATE TRIGGER blocked_update BEFORE UPDATE OF status ON chat_outbox
      WHEN OLD.session IN (SELECT id FROM chat_sessions WHERE deadline = 0) BEGIN SELECT RAISE(ABORT, 'busy'); END`);
  const live = await f.create({ callback: true });
  await f.chat.request(f.actor, "POST", live + "/turns", { eventId: "live", text: "live" });
  f.finish("current answer");
  await assert.rejects(f.chat.pump(), ChatError);
  assert.deepEqual(f.sent.map(item => item.event.conversationId), [live.split("/").at(-1)]);
  assert.equal(db.prepare("SELECT status FROM chat_turns WHERE session = ?").get(old.split("/").at(-1)!)!.status, "active");
  assert.equal(db.prepare("SELECT count(*) AS n FROM chat_outbox WHERE status = 'pending'").get()!.n, 13);
  db.exec("DROP TRIGGER blocked_update; DROP TRIGGER blocked_delete");
  f.advance(60_000);
  await f.chat.pump();
  assert.equal(f.sent.length, 1);
  assert.equal(f.count(), 1);
});

for (const fault of ["IGNORE", "ABORT, 'deferred'"] as const) {
  test(`recovery reports a skipped transition to unknown and continues other conversations on ${fault}`, async t => {
    const f = fixture(t);
    const stalled = await f.create({ bindingId: f.binding.id });
    f.receive(1, "/help");
    f.receive(2, "/status");
    const db = f.store.db;
    db.exec(`UPDATE chat_outbox SET status = 'sending', due = 0 WHERE seq = (SELECT MIN(seq) FROM chat_outbox);
      CREATE TRIGGER block_timeout BEFORE UPDATE OF status ON chat_outbox
      WHEN NEW.status = 'unknown' BEGIN SELECT RAISE(${fault}); END`);
    const live = await f.create({ callback: true });
    await f.chat.request(f.actor, "POST", live + "/turns", { eventId: "live", text: "live" });
    f.finish("live answer");
    await assert.rejects(f.chat.pump(), (error: unknown) => error instanceof ChatError && error.status === 503);
    assert.deepEqual(f.sent.map(row => row.event.type), ["completed"]);
    assert.deepEqual((await f.read(stalled)).deliveries.map(row => row.status), ["pending", "sending"]);
    db.exec("DROP TRIGGER block_timeout");
    await f.chat.pump();
    assert.deepEqual(f.sent.map(row => row.event.type), ["completed", "status"]);
    assert.deepEqual((await f.read(stalled)).deliveries.map(row => row.status), ["delivered", "unknown"]);
  });
}

test("expiry proceeds past one hundred failed deletes and wraps around after repair", async t => {
  const f = fixture(t);
  for (let i = 0; i < 101; i++) await f.create();
  const { db } = f.store;
  db.exec(`UPDATE chat_sessions SET deadline = CASE WHEN id = (SELECT MAX(id) FROM chat_sessions) THEN 1 ELSE 0 END;
    CREATE TRIGGER blocked BEFORE DELETE ON chat_sessions WHEN OLD.deadline = 0 BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
  const count = () => db.prepare("SELECT count(*) AS n FROM chat_sessions").get()!.n;
  await assert.rejects(f.chat.pump(), ChatError);
  assert.equal(count(), 101);
  f.advance(60_000);
  await f.chat.pump();
  assert.equal(count(), 100);
  assert.equal(db.prepare("SELECT MAX(deadline) AS d FROM chat_sessions").get()!.d, 0);
  db.exec("DROP TRIGGER blocked");
  f.advance(60_000);
  await f.chat.pump();
  assert.equal(count(), 0);
});

test("a web reset rejects delayed Telegram messages through the reset second and keeps the last update ID", async t => {
  const f = fixture(t), url = await f.create({ bindingId: f.binding.id });
  const opened = Number(f.store.db.prepare("SELECT opened FROM chat_sessions").get()!.opened) + 1;
  const deliver = (id: number, seconds: number) => {
    const body = update(id, "Сообщение " + id);
    body.message.date = opened + seconds;
    f.chat.receiveTelegram(secret, body);
  };
  deliver(10, 0);
  const first = (await f.read(url)).turns[0]!;
  f.advance(10000);
  const reset = () => f.chat.request(f.actor, "POST", url + "/reset", { turnId: first.id });
  f.store.db.exec("CREATE TRIGGER interrupt_reset BEFORE UPDATE OF accept_after ON chat_telegram_positions BEGIN SELECT RAISE(IGNORE); END;");
  await assert.rejects(reset(), (e: unknown) => e instanceof ChatError && e.status === 503);
  assert.equal(f.store.getRun(first.runId, "alpha")?.status, "queued");
  assert.equal(f.count(), 1);
  f.store.db.exec("DROP TRIGGER interrupt_reset");
  await reset();
  f.restart();
  deliver(11, 5);
  deliver(12, 10);
  deliver(9, 11);
  assert.equal(f.count(), 0);
  assert.deepEqual((await f.read(url)).deliveries.map(d => d.type), ["late", "late", "late"]);
  deliver(13, 11);
  const current = (await f.read(url)).turns;
  assert.equal(current.length, 1);
  assert.equal(f.store.getRun(current[0]!.runId, "alpha")?.input, "Сообщение 13");
});

test("a retried reset or stale close cannot cancel a newer turn or erase its pending delivery", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  const post = (action: string, turnId?: string) => f.chat.request(f.actor, "POST", url + "/" + action, { turnId });
  f.receive(1, "First");
  const first = (await f.read(url)).turns[0]!;
  await post("reset", first.id);
  assert.equal(f.store.getRun(first.runId, "alpha")?.status, "cancelled");
  f.advance(1000);
  const next = update(2, "Second");
  next.message.date = Number(f.store.db.prepare("SELECT opened FROM chat_sessions").get()!.opened) + 2;
  f.chat.receiveTelegram(secret, next);
  const before = await f.read(url);
  assert.equal(before.turns.length, 1);
  assert.equal(before.turns[0]?.status, "queued");
  assert.equal(before.deliveries[0]?.status, "pending");
  for (const action of ["reset", "close"]) {
    for (const stale of [first.id, undefined]) {
      await assert.rejects(post(action, stale), error => error instanceof ChatError && error.status === 409);
    }
  }
  assert.deepEqual(await f.read(url), before);
  await f.chat.pump();
  assert.equal(f.sent[0]?.event.turnId, before.turns[0]!.id);
  await post("reset", before.turns[0]!.id);
  assert.deepEqual(await post("close"), { closed: true });
});

test("a skipped turn or acceptance event rolls back the entire Telegram admission", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  const { db } = f.store;
  for (const operation of ["INSERT ON chat_turns", "INSERT ON chat_outbox", "UPDATE OF body ON chat_outbox"]) {
    db.exec(`CREATE TRIGGER skip_write BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(() => f.receive(1, "once"), /сохранить/);
    db.exec("DROP TRIGGER skip_write");
    for (const table of ["runs", "chat_turns", "chat_inbox", "chat_outbox"]) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0, table);
    }
  }
  f.receive(1, "once");
  f.receive(1, "once");
  await f.chat.pump();
  const { turns, deliveries } = await f.read(url);
  assert.equal(turns.length, 1);
  assert.equal(deliveries.length, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.event.turnId, turns[0]!.id);
  assert.equal(f.sent[0]!.event.runId, turns[0]!.runId);
  assert.equal(f.sent[0]!.event.type, "accepted");
});

test("terminal update and all Telegram parts commit together even when SQLite skips a write", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "long answer");
  await f.chat.pump();
  const accepted = f.sent[0]!.event;
  const answer = "а".repeat(5000);
  f.finish(answer);
  const { db } = f.store;
  for (const operation of [
    "UPDATE OF status ON chat_turns",
    "INSERT ON chat_outbox WHEN NEW.text LIKE 'Часть 2 из %'",
    "UPDATE OF body ON chat_outbox WHEN NEW.text LIKE 'Часть 2 из %'",
  ]) {
    db.exec(`CREATE TRIGGER skip_write BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    await assert.rejects(f.read(url), /сохранить/);
    db.exec("DROP TRIGGER skip_write");
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = ?").get(accepted.runId)!.status, "completed");
    assert.equal(db.prepare("SELECT status FROM chat_turns").get()!.status, "active");
    assert.equal(db.prepare("SELECT answer FROM chat_turns").get()!.answer, null);
    assert.deepEqual(db.prepare("SELECT id FROM chat_outbox").all().map(row => row.id), [accepted.eventId]);
  }
  f.restart();
  await f.chat.pump();
  await f.chat.pump();
  assert.equal((await f.read(url)).turns[0]!.answer, answer);
  assert.deepEqual(f.sent.map(item => item.event.type), ["accepted", "completed", "completed"]);
  assert.equal(new Set(f.sent.map(item => item.event.eventId)).size, 3);
  assert.equal(f.sent.slice(1).map((item, i) => {
    const heading = `Часть ${i + 1} из 2 · ${item.event.eventId}\n\n`;
    assert.ok(item.telegram!.text.startsWith(heading));
    return item.telegram!.text.slice(heading.length);
  }).join(""), answer + "\n" + origin + "/#runs/" + accepted.runId);
});

test("a multipart Telegram reply keeps a complete run link and visible, stable IDs through a single-part replay", async t => {
  const f = fixture(t, async item => ({ status: item.event.type === "completed" ? "unknown" : "delivered" }));
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "long answer");
  await f.chat.pump();
  const runId = f.sent[0]!.event.runId;
  const answer = "x".repeat(4031) + "😊" + "y".repeat(4029);
  f.finish(answer);
  await f.chat.pump();
  const parts = f.sent.slice(1);
  assert.equal(parts.length, 3);
  assert.equal(parts.at(-1)!.telegram!.text.endsWith(origin + "/#runs/" + runId), true);
  const source = parts.map(({ event, telegram }, i) => {
    const heading = `Часть ${i + 1} из 3 · ${event.eventId}\n\n`;
    assert.deepEqual(event.telegramPart, { index: i + 1, total: 3 });
    assert.ok(telegram && telegram.text.startsWith(heading) && telegram.text.length <= 4096);
    const content = telegram.text.slice(heading.length);
    assert.equal(Buffer.from(content, "utf8").toString(), content);
    return content;
  }).join("");
  assert.equal(source, answer + "\n" + origin + "/#runs/" + runId);
  f.restart();
  const record = (await f.read(url)).deliveries[1]!;
  const { eventId, deliveryVersion } = record;
  assert.equal(eventId, parts[1]!.event.eventId);
  assert.deepEqual(record.telegramPart, { index: 2, total: 3 });
  const listing = await f.chat.request(f.actor, "GET", url + "/deliveries", { filter: "attention" });
  assert.doesNotMatch(JSON.stringify(listing), /xxxx|yyyy|#runs|attempt_id|attemptId|text|body|partHash/);
  const replay = () => f.chat.request(f.actor, "POST", url + "/replay", { eventId, deliveryVersion, confirmNotDelivered: true });
  const replace = f.store.db.prepare("UPDATE chat_outbox SET text = ? WHERE id = ?");
  replace.run(Buffer.from(parts[1]!.telegram!.text), eventId);
  const wrongStorage = (await f.read(url)).deliveries;
  assert.equal("invalidContent" in wrongStorage[1]!, true);
  assert.equal(wrongStorage[0]!.telegramPart?.index, 3);
  replace.run(parts[0]!.telegram!.text, eventId);
  await assert.rejects(replay(), /Обновите/);
  const damaged = (await f.read(url)).deliveries[1]!;
  assert.equal("invalidContent" in damaged && damaged.invalidContent, true);
  assert.equal(damaged.telegramPart, undefined);
  await assert.rejects(f.chat.request(f.actor, "POST", url + "/replay", {
    eventId, deliveryVersion: damaged.deliveryVersion, confirmNotDelivered: true,
  }), /Содержимое/);
  replace.run(parts[1]!.telegram!.text, eventId);
  await replay();
  await f.chat.pump();
  assert.equal(f.sent.length, 5);
  assert.deepEqual(f.sent.at(-1), parts[1]);
  const next = (await f.read(url)).deliveries[1]!;
  await f.chat.request(f.actor, "POST", url + "/replay", {
    eventId, deliveryVersion: next.deliveryVersion, confirmNotDelivered: true,
  });
  replace.run(parts[1]!.telegram!.text + "changed", eventId);
  await f.chat.pump();
  assert.equal(f.sent.length, 5);
  assert.equal((await f.read(url)).deliveries[1]!.status, "dead-letter");
  assert.equal(f.count(), 1);
});

test("single notifications are unchanged and every labelled fragment fits Telegram at the answer limit", () => {
  const single = "😀".repeat(2048);
  assert.deepEqual(telegramParts(single), [single]);
  const link = origin + "/#runs/" + "f".repeat(36);
  for (const length of [4097, 8050, 64000]) {
    const source = "🍏".repeat(Math.floor(length / 2)) + "a".repeat(length % 2) + "\n" + link;
    const parts = telegramParts(source, link);
    assert.equal(parts.join(""), source);
    assert.ok(parts.at(-1)?.endsWith(link));
    for (const [i, part] of parts.entries()) {
      const heading = telegramHeading("a".repeat(36), { index: i + 1, total: parts.length });
      assert.ok(heading.length + part.length <= 4096);
      assert.equal(Buffer.from(part).toString(), part);
    }
  }
  for (const sample of ["👩‍💻", "e\u0301", "\r\n", "https://example.org/path"]) {
    const source = "x".repeat(4031) + sample + "z".padStart(120, " ");
    const [a, b] = telegramParts(source);
    assert.ok(b?.startsWith(sample));
    assert.equal(a! + b, source);
  }
  const longCluster = "e" + "\u0301".repeat(8200);
  assert.equal(telegramParts(longCluster).join(""), longCluster);
  for (const invalid of [0, 1, 4097, NaN, 1.5]) assert.throws(() => splitTelegram("a", invalid), RangeError);
});

test("one failed reconciliation cannot block a ready Telegram notification or a second conversation", async t => {
  const f = fixture(t);
  const bot = await f.create({ bindingId: f.binding.id });
  f.receive(1, "bot");
  f.finish("telegram reply");
  const url = await f.create({ callback: true });
  await f.chat.request(f.actor, "POST", url + "/turns", { eventId: "api", text: "api" });
  f.finish("api reply");
  f.store.db.exec(`CREATE TRIGGER block_reply BEFORE INSERT ON chat_outbox
    WHEN NEW.text IS NOT NULL BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.chat.pump(), /сверить часть ответов/);
    assert.deepEqual(f.sent.map(item => item.event.type), ["accepted", "completed"]);
    assert.equal(f.sent[1]!.event.conversationId, url.split("/").at(-1));
    assert.equal((await f.read(url)).deliveries[0]!.status, "delivered");
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM chat_turns WHERE status = 'active'").get()!.n, 1);
  }
  f.store.db.exec("DROP TRIGGER block_reply");
  f.restart();
  await f.chat.pump();
  assert.deepEqual(f.sent.map(item => item.event.type), ["accepted", "completed", "completed"]);
  assert.equal(f.sent[2]!.event.conversationId, bot.split("/").at(-1));
  assert.match(f.sent[2]!.telegram!.text, /telegram reply/);
});

test("a whole batch of failed reconciliations cannot starve later conversations", async t => {
  const f = fixture(t);
  const ids: string[] = [];
  for (let i = 0; i < 101; i++) {
    const url = await f.create({ callback: true });
    ids.push(url.split("/").at(-1)!);
    const { runId } = await f.chat.request(f.actor, "POST", url + "/turns",
      { eventId: "once", text: "request" }) as { runId: string };
    f.store.cancelRun(runId, "alpha");
  }
  const last = ids.sort().at(-1)!;
  const bot = await f.create({ bindingId: f.binding.id });
  f.receive(1, "/help");
  f.store.db.exec(`CREATE TRIGGER block_batch BEFORE UPDATE ON chat_turns
    WHEN NEW.session < (SELECT MAX(session) FROM chat_turns) BEGIN SELECT RAISE(IGNORE); END`);
  await assert.rejects(f.chat.pump(), /сверить часть ответов/);
  assert.deepEqual(f.sent.map(item => item.event.type), ["help"]);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(item => item.event.conversationId), [bot.split("/").at(-1), last]);
  assert.equal(f.sent[1]!.event.type, "cancelled");
  f.store.db.exec("DROP TRIGGER block_batch");
  await f.chat.pump();
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM chat_turns WHERE status = 'active'").get()!.n, 0);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM chat_outbox").get()!.n, 102);
});

test("older chat failures can be inspected and replayed past the latest hundred deliveries", async t => {
  let calls = 0;
  const f = fixture(t, async () => ({ status: ++calls === 1 ? "unknown" : "delivered" }));
  const url = await f.create({ bindingId: f.binding.id });
  for (let i = 1; i <= 105; i++) f.receive(i, "/help");
  for (let i = 0; i < 11; i++) await f.chat.pump();
  const first = f.sent[0]!.event.eventId;
  const detail = await f.read(url);
  assert.equal(detail.deliveries.length, 100);
  assert.equal(detail.deliveries.some(d => d.eventId === first), false);
  assert.equal(detail.deliveryIssues, 1);
  const page = (before?: string, filter?: string) => f.chat.request(f.actor, "GET", url + "/deliveries", { before, filter }) as
    Promise<{ conversationId: string; nextBefore: string | null; deliveries: typeof detail.deliveries }>;
  const recent = await page();
  assert.equal(recent.conversationId, url.split("/").at(-1));
  assert.equal(recent.deliveries.length, 50);
  assert.equal(recent.nextBefore, recent.deliveries.at(-1)!.eventId);
  assert.equal(recent.deliveries[0]!.deliveryVersion, detail.deliveries[0]!.deliveryVersion);
  const expected = f.sent.map(item => item.event.eventId).reverse();
  f.receive(106, "/help");
  const middle = await page(recent.nextBefore!);
  const last = await page(middle.nextBefore!);
  assert.equal(last.nextBefore, null);
  assert.deepEqual([recent, middle, last].flatMap(p => p.deliveries.map(d => d.eventId)), expected);
  const attention = await page(undefined, "attention");
  assert.deepEqual(attention.deliveries, [last.deliveries.at(-1)!]);
  const selected = attention.deliveries[0]!;
  assert.equal(selected.eventId, first);
  for (const key of ["text", "body", "attemptId", "attempt_id", "session", "seq"]) assert.equal(key in selected, false);
  await assert.rejects(page("bad"), /некорректн/i);
  await assert.rejects(page(undefined, "unsupported"), /фильтр/i);
  const other = await f.create({ callback: true });
  await assert.rejects(f.chat.request(f.actor, "GET", other + "/deliveries", { before: first }), /обновите/i);
  await assert.rejects(f.chat.request({ ...f.actor, subject: "other" }, "GET", url + "/deliveries"), /не найден/);
  await f.chat.request(f.actor, "POST", url + "/replay", { eventId: first, deliveryVersion: selected.deliveryVersion, confirmNotDelivered: true });
  assert.equal((await f.read(url)).deliveryIssues, 0);
  assert.deepEqual((await page(undefined, "attention")).deliveries, []);
  await f.chat.pump();
  assert.equal(f.sent.filter(item => item.event.eventId === first).length, 2);
  await f.chat.request(f.actor, "POST", url + "/reset", {});
  await assert.rejects(page(recent.nextBefore!), /обновите/i);
});

test("an attention page survives replay of its boundary and reads committed data during a write", async t => {
  const f = fixture(t, async () => ({ status: "unknown" }));
  const url = await f.create({ bindingId: f.binding.id });
  for (let id = 1; id <= 51; id++) f.receive(id, "/help");
  for (let i = 0; i < 6; i++) await f.chat.pump();
  const page = (before?: string) => f.chat.request(f.actor, "GET", url + "/deliveries", { before, filter: "attention" }) as
    Promise<{ nextBefore: string | null; deliveries: { eventId: string; deliveryVersion: string }[] }>;
  const metrics = () => f.chat.request(f.actor, "GET", base + "delivery-metrics") as Promise<{ counts: { unknown: number } }>;
  const writer = f.newStore();
  try {
    f.store.db.exec("PRAGMA busy_timeout = 25");
    writer.db.exec("BEGIN IMMEDIATE");
    writer.db.exec("UPDATE chat_outbox SET status = 'delivered'");
    assert.equal((await metrics()).counts.unknown, 51);
    assert.equal((await page()).deliveries.length, 50);
  } finally {
    writer.db.exec("ROLLBACK");
    writer.close();
  }
  const first = await page();
  const boundary = first.deliveries.at(-1)!;
  assert.equal(first.nextBefore, boundary.eventId);
  await f.chat.request(f.actor, "POST", url + "/replay", {
    eventId: boundary.eventId, deliveryVersion: boundary.deliveryVersion, confirmNotDelivered: true,
  });
  const last = await page(first.nextBefore!);
  assert.deepEqual(last.deliveries.map(row => row.eventId), [f.sent[0]!.event.eventId]);
  assert.equal(last.nextBefore, null);
  assert.equal((await metrics()).counts.unknown, 50);
  f.advance(30 * 86_400_000);
  assert.equal((await metrics()).counts.unknown, 0);
  await assert.rejects(page(), /не найден/);
});

test("chat delivery metrics include active project queues only and contain no message or recipient data", async t => {
  const f = fixture(t, async () => ({ status: "retry" }));
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "/help");
  await f.chat.pump();
  f.advance(2_000);
  await f.chat.pump();
  const metrics = (actor = f.actor) => f.chat.request(actor, "GET", base + "delivery-metrics");
  const zero = { pending: 0, sending: 0, retry: 0, unknown: 0, "dead-letter": 0, delivered: 0 };
  const empty = { counts: zero, automaticRetries: 0, manualReplays: 0, oldestQueueAgeSeconds: 0, oldestIssueAgeSeconds: 0 };
  assert.deepEqual(await metrics(), { ...empty, counts: { ...zero, retry: 1 }, automaticRetries: 1, oldestQueueAgeSeconds: 2 });
  assert.deepEqual(await metrics({ ...f.actor, projectId: "default" }), empty);
  const key = f.ids.issueCredential(f.actor.subject, { roles: ["admin"], projectIds: ["alpha"], purpose: "api", application: "test",
    label: "read", scopes: ["read"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  await assert.rejects(metrics({ ...f.ids.verify(key.token), projectId: "alpha" }), AuthenticationError);
  f.store.db.exec("UPDATE chat_outbox SET status = 'unknown'");
  f.advance(3_900);
  f.receive(2, "/help");
  assert.deepEqual(await metrics(), { ...empty, counts: { ...zero, pending: 1, unknown: 1 }, automaticRetries: 1, oldestIssueAgeSeconds: 5 });
  const failed = (await f.read(url)).deliveries[1]!;
  await f.chat.request(f.actor, "POST", url + "/replay", { eventId: failed.eventId, deliveryVersion: failed.deliveryVersion, confirmNotDelivered: true });
  assert.deepEqual(await metrics(), { ...empty, counts: { ...zero, pending: 2 }, manualReplays: 1, oldestQueueAgeSeconds: 5 });
  f.store.db.exec("UPDATE chat_outbox SET status = 'dead-letter'");
  assert.deepEqual(await metrics(), { ...empty, counts: { ...zero, 'dead-letter': 2 }, manualReplays: 1, oldestIssueAgeSeconds: 5 });
  await f.chat.request(f.actor, "POST", url + "/close", {});
  assert.deepEqual(await metrics(), empty);
});

test("a manual replay is bound to one observed failure, authorized again and audited exactly once", async t => {
  const f = fixture(t, async () => ({ status: "unknown" }));
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "secret prompt");
  await f.chat.pump();
  const current = async () => (await f.read(url)).deliveries[0]!;
  const audit = () => f.store.db.prepare("SELECT project_id, data_json FROM events WHERE type = 'chat.delivery.replayed'").all();
  const submit = (payload: object, actor = f.actor) => f.chat.request(actor, "POST", url + "/replay", payload);
  const first = await current();
  const { eventId, deliveryVersion } = first;
  const approval = { eventId, deliveryVersion, confirmNotDelivered: true };
  await assert.rejects(submit({ eventId, confirmNotDelivered: true }), /обновите/i);
  assert.match(deliveryVersion, /^[0-9a-f]{64}$/);
  assert.equal(first.replays, 0);
  assert.equal("attemptId" in first, false);
  for (const value of [false, 1, "true", null, undefined]) {
    await assert.rejects(submit({ ...approval, confirmNotDelivered: value }), /unknown/);
  }
  const key = f.ids.issueCredential(f.actor.subject, { roles: ["admin"], projectIds: ["alpha"], purpose: "api", application: "test",
    label: "for chat", scopes: ["read", "run"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  const revoked = { ...f.ids.verify(key.token), projectId: "alpha" };
  f.ids.revokeCredential(key.credential.id);
  await assert.rejects(submit(approval, revoked), AuthenticationError);
  await assert.rejects(submit(approval, { ...f.actor, projectId: "default" }), /не найден/);
  assert.equal(audit().length, 0);
  f.store.db.exec(`CREATE TRIGGER no_audit BEFORE INSERT ON events WHEN NEW.type = 'chat.delivery.replayed'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  await assert.rejects(submit(approval), /audit unavailable/);
  assert.equal((await current()).deliveryVersion, deliveryVersion);
  f.store.db.exec("DROP TRIGGER no_audit");
  f.restart();
  const results = await Promise.allSettled([submit(approval), submit(approval)]);
  assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await current()).status, "pending");
  await f.chat.pump();
  const second = await current();
  assert.equal(second.eventId, eventId);
  assert.equal(second.status, first.status);
  assert.equal(second.attempts, first.attempts);
  assert.notEqual(second.deliveryVersion, deliveryVersion);
  assert.equal(second.replays, 1);
  await assert.rejects(submit(approval), /обновите/i);
  assert.equal(audit().length, 1);
  const entry = audit()[0]!;
  assert.equal(entry.project_id, "alpha");
  const data = JSON.parse(String(entry.data_json));
  assert.equal(data.identityActor.subject, f.actor.subject);
  assert.equal(data.priorStatus, "unknown");
  assert.equal(data.replays, 1);
  assert.equal(data.channel, "telegram");
  assert.match(data.eventSha256, /^[0-9a-f]{64}$/);
  for (const value of [eventId, deliveryVersion, "secret prompt", token, f.principal.token]) {
    assert.equal(String(entry.data_json).includes(value), false);
  }
  await submit({ ...approval, deliveryVersion: second.deliveryVersion });
  assert.equal((await current()).replays, 2);
  assert.equal(audit().length, 2);
});

test("two HTTP coordinators on independent SQLite connections admit just one replay of the same delivery", async t => {
  const f = fixture(t, async () => ({ status: "unknown" }));
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "/help");
  await f.chat.pump();
  // Inspect admission only. Neither server should start a real background send.
  t.mock.method(ChatService.prototype, "pump", async () => {});
  const other = f.newStore();
  const servers: http.Server[] = [];
  try {
    const addresses: string[] = [];
    for (const db of [f.store, other]) {
      const server = createCoordinatorServer({ ...loadConfig(), localAuthOrigin: origin, authMode: "local", chat: config,
        deploymentProfile: "lite", oidcEnabled: false, temporalEnabled: false, serveWeb: false, allowedOrigins: [origin] }, db);
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address(); assert.ok(address && typeof address !== "string");
      addresses.push(`http://127.0.0.1:${address.port}${url}`);
    }
    const headers = { authorization: "Bearer " + f.principal.token, "x-agat-project-id": "alpha", "content-type": "application/json" };
    const response = await fetch(addresses[0]!, { headers });
    assert.equal(response.status, 200);
    const { eventId, deliveryVersion, status } = (await response.json()).deliveries[0];
    assert.equal(status, "unknown");
    const page = await fetch(addresses[1] + "/deliveries?filter=attention", { headers });
    assert.equal(page.status, 200);
    const recent = await page.json();
    assert.equal(recent.nextBefore, null);
    assert.equal(recent.deliveries[0].deliveryVersion, deliveryVersion);
    const older = await fetch(addresses[0] + "/deliveries?before=" + eventId, { headers });
    assert.deepEqual((await older.json()).deliveries, []);
    for (const query of ["before=bad", "filter=all&filter=attention", "extra=x", "before=" + eventId + "&before=" + eventId]) {
      assert.equal((await fetch(addresses[1] + "/deliveries?" + query, { headers })).status, 400);
    }
    const statsUrl = new URL(base + "delivery-metrics", addresses[0]);
    const summary = await fetch(statsUrl, { headers });
    assert.equal(summary.status, 200);
    assert.equal((await summary.json()).counts.unknown, 1);
    const key = f.ids.issueCredential(f.actor.subject, { roles: ["admin"], projectIds: ["alpha"], purpose: "api", application: "test",
      label: "read", scopes: ["read"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const reader = { ...headers, authorization: "Bearer " + key.token };
    const admin = f.ids.createPrincipal({ username: "delivery-admin", kind: "user", roles: ["admin"], projectIds: ["alpha"] });
    const scoped = f.ids.issueCredential(admin.subject, { roles: ["admin"], projectIds: ["alpha"], purpose: "api", application: "test",
      label: "metrics", scopes: ["read", "admin"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const project = { ...headers, authorization: "Bearer " + scoped.token };
    assert.equal((await fetch(statsUrl, { headers: project })).status, 200);
    assert.equal((await fetch(statsUrl, { headers: { ...project, "x-agat-project-id": "default" } })).status, 403);
    assert.equal((await fetch(addresses[0] + "/deliveries", { headers: project })).status, 404);
    assert.equal((await fetch(statsUrl, { headers: reader })).status, 403);
    assert.equal((await fetch(addresses[1] + "/deliveries", { headers: reader })).status, 200);
    const submit = (address: string) => fetch(address + "/replay", {
      method: "POST", headers, body: JSON.stringify({ eventId, deliveryVersion, confirmNotDelivered: true }),
    });
    const replies = await Promise.all(addresses.map(submit));
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
    assert.deepEqual(await replies.find(reply => reply.status === 200)!.json(), {
      conversationId: url.split("/").at(-1), eventId, replayedVersion: deliveryVersion, replays: 1, status: "pending",
    });
    assert.match((await replies.find(reply => reply.status === 409)!.json()).error, /обновите/i);
    assert.equal((await submit(addresses[1]!)).status, 409);
    const refreshed = await fetch(addresses[0] + "/deliveries?filter=attention", { headers });
    assert.deepEqual((await refreshed.json()).deliveries, []);
    for (const db of [f.store, other]) {
      assert.equal(db.db.prepare("SELECT replays FROM chat_outbox WHERE id = ?").get(eventId)!.replays, 1);
      assert.equal(db.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'chat.delivery.replayed'").get()!.n, 1);
    }
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    other.close();
  }
});

test("a dead letter replay checks the callback and version even when no unknown confirmation is needed", async t => {
  const f = fixture(t, async () => ({ status: "dead-letter" }));
  const url = await f.create({ callback: true });
  await f.chat.request(f.actor, "POST", url + "/turns", { eventId: "turn", text: "question" });
  f.finish("private result");
  await f.chat.pump();
  const { eventId, deliveryVersion } = (await f.read(url)).deliveries[0]!;
  const request = { eventId, deliveryVersion };
  const changed = new ChatService(f.store, f.ids, { ...config, callback: { ...config.callback!, url: "https://example.org/other" } });
  await assert.rejects(changed.request(f.actor, "POST", url + "/replay", request), /Подписка изменена/);
  changed.stop();
  const submit = () => f.chat.request(f.actor, "POST", url + "/replay", request);
  await submit();
  await f.chat.pump();
  await assert.rejects(submit(), /обновите/i);
  const result = await f.read(url);
  assert.equal(result.turns[0]!.status, "completed");
  assert.equal(result.deliveries[0]!.status, "dead-letter");
  assert.equal(result.deliveries[0]!.replays, 1);
  assert.deepEqual(f.sent.map(item => item.event.eventId), [eventId, eventId]);
});

test("Telegram retries explicit throttling only. A lost confirmation stays unknown until reconciliation", async t => {
  let n = 0;
  const f = fixture(t, async () => {
    ++n;
    if (n === 1) return { status: "retry", delaySeconds: 12 };
    if (n === 2) throw new Error("timeout");
    return { status: "delivered" };
  });
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "test");
  await f.chat.pump();
  const eventId = f.sent[0]!.event.eventId;
  f.advance(11_999); await f.chat.pump(); assert.equal(n, 1);
  f.advance(1); await f.chat.pump(); assert.equal(n, 2);
  f.advance(600_000); await f.chat.pump(); assert.equal(n, 2);
  assert.equal((await f.read(url)).deliveries[0]?.status, "unknown");
  const { deliveryVersion } = (await f.read(url)).deliveries[0]!;
  await assert.rejects(f.chat.request(f.actor, "POST", url + "/replay", { eventId, deliveryVersion }), /unknown/);
  await f.chat.request(f.actor, "POST", url + "/replay", { eventId, deliveryVersion, confirmNotDelivered: true });
  await f.chat.pump();
  assert.equal(n, 3);
  assert.equal(f.sent[2]!.event.eventId, eventId);
  assert.equal((await f.read(url)).deliveries[0]?.status, "delivered");
});

test("revoking a binding cancels active runs, invalidates the previous owner and prevents delivery after re-binding", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "test");
  f.ids.deleteBinding(f.binding.id, "alpha");
  f.ids.createBinding(f.binding);
  f.store.enforceRunIdentities();
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  const result = await f.read(url);
  assert.equal(result.turns[0]?.status, "cancelled");
  assert.deepEqual(result.deliveries.map(row => [row.type, row.status]), [
    ["cancelled", "dead-letter"], ["accepted", "dead-letter"],
  ]);
  f.receive(2, "test");
  assert.equal(f.count(), 1);
});

test("callback events are metadata only, have a finite retry budget, and cannot change a successful run", async t => {
  const f = fixture(t, async () => ({ status: "retry" }));
  const url = await f.create({ callback: true });
  await f.chat.request(f.actor, "POST", url + "/turns", { eventId: "hey", text: "not for webhook" });
  f.finish("private result");
  for (let i = 0; i < 10; i++) { await f.chat.pump(); f.advance(600_000); }
  const result = await f.read(url);
  assert.equal(result.turns[0]?.status, "completed");
  assert.equal(result.deliveries[0]?.status, "dead-letter");
  assert.equal(f.sent.length, 5);
  assert.doesNotMatch(JSON.stringify(f.sent), /not for webhook|private result/);
  f.advance(31 * 86400_000);
  await f.chat.pump();
  await assert.rejects(f.read(url), ChatError);
  assert.equal(f.count(), 0);
});

test("Telegram confirms plain text only for the expected bot and private chat", async () => {
  const event = { version: 1 as const, eventId: "event", sequence: 1, type: "completed", projectId: "alpha",
    conversationId: "id", turnId: "turn", runId: "run" };
  const telegram = { recipient: "23456", text: "Answer\n**plain**" };
  const result = { message_id: 6789, date: 1700000000, text: telegram.text, from: { is_bot: true, id: 123456 },
    chat: { type: "private", id: 23456 } };
  const json = { "content-type": "application/json; charset=utf-8" };
  const send = (payload: unknown, status = 200, headers: Record<string, string> = json) => createChatSender(config,
    async () => ({ status, headers, body: Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload)) })
  )({ event, telegram }, () => {});
  assert.deepEqual(await send({ ok: true, result }), { status: "delivered" });
  assert.deepEqual(await send({ ok: true, result: { ...result, text: "Answer\r\n**plain** " } }),
    { status: "delivered" });
  for (const changes of [
    { message_id: 0 }, { message_id: "6789" }, { message_id: Number.MAX_SAFE_INTEGER + 1 }, { date: 0 },
    { text: undefined }, { text: "different answer" }, { chat: undefined }, { chat: { type: "private", id: 23457 } },
    { chat: { type: "group", id: 23456 } }, { chat: { type: "private", id: "23456" } },
    { from: undefined }, { from: { is_bot: true, id: 654321 } }, { from: { is_bot: false, id: 123456 } },
    { business_connection_id: "other" }, { sender_business_bot: result.from }, { sender_chat: result.chat },
    { message_thread_id: 1 }, { is_topic_message: true }, { direct_messages_topic: { topic_id: 1 } },
  ]) {
    assert.deepEqual(await send({ ok: true, result: { ...result, ...changes } }), { status: "unknown" });
  }
  const valid = { ok: true, result };
  const invalidHeaders: Record<string, string>[] = [{}, { "content-type": "text/html" }, { ...json, "content-range": "bytes 0-10/12" }];
  for (const headers of invalidHeaders) {
    assert.deepEqual(await send(valid, 200, headers), { status: "unknown" });
  }
  for (const status of [202, 206, 302, 400, 408, 429, 500]) {
    assert.deepEqual(await send(valid, status), { status: "unknown" });
  }
  const fields = JSON.stringify(result);
  for (const body of [
    Buffer.from(`{"ok":false,"ok":true,"result":${fields}}`),
    Buffer.from(`{"ok":true,"result":null,"resu\\u006ct":${fields}}`),
    Buffer.from(`{"ok":true,"result":{${fields.slice(1, -1)},"chat":{"id":23456,"type":"private"}}}`),
    Buffer.from(`{"ok":true,"result":{${fields.slice(1, -1)},"unused":1.00000000000000001}}`),
    Buffer.concat([Buffer.from('{"extra":"'), Buffer.of(0xff), Buffer.from(`","ok":true,"result":${fields}}`)]),
    { ok: true, result, error_code: 429 }, { ok: false, result, error_code: 429 },
  ]) assert.deepEqual(await send(body), { status: "unknown" });
  assert.deepEqual(await send({ ok: false }), { status: "unknown" });
  assert.deepEqual(await send({ ok: false, error_code: "429" }), { status: "unknown" });
  assert.deepEqual(await send({ ok: false, error_code: 429 }), { status: "retry", delaySeconds: undefined });
  assert.deepEqual(await send({ ok: false, error_code: 500 }), { status: "unknown" });
  assert.deepEqual(await send({ ok: false, error_code: 403 }, 403), { status: "dead-letter" });
  assert.deepEqual(await send({ ok: false, error_code: 429, parameters: { retry_after: 9 } }, 429),
    { status: "retry", delaySeconds: 9 });
  assert.deepEqual(await send({ ok: false, error_code: 429 }, 429, { ...json, "content-range": "bytes 1-5/16" }),
    { status: "unknown" });
  assert.deepEqual(await send(Buffer.from('{"ok":true,"ok":false,"error_code":429}'), 429), { status: "unknown" });
  for (const parameters of ["12", null, [{ retry_after: 4 }]]) {
    assert.deepEqual(await send({ ok: false, error_code: 429, parameters }, 429), { status: "dead-letter" });
  }
  assert.deepEqual(await send({ ok: false, error_code: 429 }, 502), { status: "unknown" });
  assert.deepEqual(await send({ ok: false, error_code: 403 }, 429), { status: "unknown" });
});

test("a contradictory Telegram success and throttle stays unknown across a restart", async t => {
  let calls = 0;
  const f = fixture(t, createChatSender(config, async (_, raw, __, check) => {
    check();
    calls++;
    const { chat_id, text } = JSON.parse(raw);
    return { status: 429, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({
      ok: true, result: { message_id: 1, date: 1700000000, from: { id: 123456, is_bot: true },
        chat: { id: Number(chat_id), type: "private" }, text },
    })) };
  }));
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "test");
  await f.chat.pump();
  assert.equal((await f.read(url)).deliveries[0]!.status, "unknown");
  f.restart();
  f.advance(600_000);
  await f.chat.pump();
  assert.equal(calls, 1);
  assert.equal(f.sent.length, 1);
  assert.equal((await f.read(url)).deliveries[0]!.status, "unknown");
});

test("a partial, ambiguous or contradictory webhook receipt cannot confirm registration", async () => {
  for (const response of [
    { body: '{"ok":true,"result":false,"result":true}' },
    { body: '{"ok":true,"result":true,"error_code":429}' },
    { body: '{"ok":true,"result":true}', part: true },
  ]) {
    await assert.rejects(registerWebhook(config.telegram!, origin, () => {}, async () => ({
      status: 200, headers: { "content-type": "application/json", ...(response.part && { "content-range": "bytes 0-1/20" }) },
      body: Buffer.from(response.body),
    })), /не подтвердил регистрацию/);
  }
});

test("delivery honors the longest Telegram and HTTP retry instruction and stops on malformed delays", async t => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0, 250);
  t.mock.method(Date, "now", () => now);
  const event = { version: 1 as const, eventId: "event", sequence: 1, type: "completed", projectId: "alpha",
    conversationId: "id", turnId: "turn", runId: "run" };
  const retry = (header?: string, seconds?: unknown, date?: string, callback = false) =>
    createChatSender(config, async () => ({
      status: 429,
      headers: { "content-type": "application/json", ...(header !== undefined && { "retry-after": header }),
        ...(date !== undefined && { date }) },
      body: Buffer.from(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: seconds } })),
    }))({ event, ...(!callback && { telegram: { recipient: "23456", text: "test" } }) }, () => {});
  assert.deepEqual(await retry("18", 4), { status: "retry", delaySeconds: 18 });
  assert.deepEqual(await retry("7", 23), { status: "retry", delaySeconds: 23 });
  assert.deepEqual(await retry("18", 0), { status: "retry", delaySeconds: 18 });
  assert.deepEqual(await retry("0"), { status: "retry", delaySeconds: 0 });
  const date = "Sun, 06 Nov 1994 08:49:37 GMT";
  for (const callback of [true, false]) {
    assert.deepEqual(await retry(new Date(now + 12_000).toUTCString(), undefined, undefined, callback),
      { status: "retry", delaySeconds: 12 });
    for (const after of ["Sun, 06 Nov 1994 08:50:02 GMT", "Sunday, 06-Nov-94 08:50:02 GMT", "Sun Nov  6 08:50:02 1994", "Sun Nov 06 08:50:02 1994"]) {
      assert.deepEqual(await retry(after, 3, date, callback), { status: "retry", delaySeconds: 25 });
    }
    assert.deepEqual(await retry("Sun, 06 Nov 1994 08:49:01 GMT", undefined, date, callback),
      { status: "retry", delaySeconds: 0 });
    assert.deepEqual(await retry(" 0018 ", undefined, undefined, callback), { status: "retry", delaySeconds: 18 });
    for (const invalid of ["", "-1", "1.5", "0x20", "1e2", "12, 40", "0".repeat(3) + "9".repeat(400),
      "Mon, 06 Nov 1994 08:50:02 GMT", "Sun, 31 Feb 1994 08:50:02 GMT", "1994-11-06T08:50:02Z"]) {
      assert.deepEqual(await retry(invalid, undefined, date, callback), { status: "dead-letter" });
    }
    assert.deepEqual(await retry(date, undefined, "bad date", callback), { status: "dead-letter" });
  }
  for (const invalid of [-1, 1.2, true, "7", null, [12], Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(await retry("3", invalid), { status: "dead-letter" });
  }
});

test("separate HTTP fields cannot silently shorten a retry or confirm a Telegram receipt", async () => {
  const event = { version: 1 as const, eventId: "evt", sequence: 1, type: "completed", projectId: "alpha",
    conversationId: "id", turnId: "turn", runId: "run" };
  const telegram = { recipient: "23456", text: "hello" };
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/message") {
      res.writeHead(200, ["Content-Type", "application/json", "content-type", "text/plain"]);
      res.end(JSON.stringify({ ok: true, result: { date: 1700000000, message_id: 1, text: telegram.text,
        from: { id: 123456, is_bot: true }, chat: { type: "private", id: 23456 } } }));
    } else {
      res.writeHead(429, ["Content-Type", "application/json", "Retry-After", "2", "retry-after", "120"]);
      res.end('{"ok":false,"error_code":429}');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const send = (path: string) => createChatSender(config, async (_, body, headers, beforeSend) =>
      a2aHttpRequest(`http://127.0.0.1:${address.port}/${path}`, { method: "POST", body, headers, beforeSend },
        { allowLoopback: true, maxResponseBytes: 4096, timeoutMs: 2000 }));
    assert.deepEqual(await send("limit")({ event }, () => {}), { status: "dead-letter" });
    assert.deepEqual(await send("limit")({ event, telegram }, () => {}), { status: "dead-letter" });
    assert.deepEqual(await send("message")({ event, telegram }, () => {}), { status: "unknown" });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a Telegram rate limit survives restart and a partial callback cannot acknowledge delivery", async t => {
  let calls = 0;
  const f = fixture(t, createChatSender(config, async (url, _, __, check) => {
    check();
    calls++;
    if (!url.includes("sendMessage")) {
      return { status: 200, headers: { "content-range": "bytes 0-1/50" }, body: Buffer.alloc(0) };
    }
    return { status: 429, headers: { "content-type": "application/json", "retry-after": calls === 1 ? "13" : "2592001" },
      body: Buffer.from('{"ok":false,"error_code":429,"parameters":{"retry_after":4}}') };
  }));
  const bot = await f.create({ bindingId: f.binding.id });
  f.receive(1, "/help");
  await f.chat.pump();
  const pending = (await f.read(bot)).deliveries[0]!;
  assert.equal(pending.status, "retry");
  f.restart();
  f.advance(12_999);
  await f.chat.pump();
  assert.equal(calls, 1);
  f.advance(1);
  await f.chat.pump();
  assert.equal(calls, 2);
  assert.deepEqual(f.sent.map(entry => entry.event.eventId), [pending.eventId, pending.eventId]);
  assert.equal((await f.read(bot)).deliveries[0]!.status, "dead-letter");
  const url = await f.create({ callback: true });
  await f.chat.request(f.actor, "POST", url + "/turns", { eventId: "once", text: "test" });
  f.finish("completed");
  await f.chat.pump();
  const result = await f.read(url);
  assert.equal(result.deliveries[0]!.status, "unknown");
  assert.equal(result.turns[0]!.status, "completed");
  f.advance(60_000);
  await f.chat.pump();
  assert.equal(calls, 3);
});

test("Telegram transport and HTTPS subscription use separate credentials, exact HMAC, no formatting or unsafe URLs", async () => {
  const parts = splitTelegram("a".repeat(4095) + "😊" + "z".repeat(4095));
  assert.deepEqual(parts.map(p => p.length), [4095, 4096, 1]);
  assert.throws(() => chatConfig({ AGAT_CHAT_ENABLED: "true", AGAT_CHAT_CALLBACK_URL: "https://user:pass@host/" }));
  const event = { version: 1 as const, eventId: "event", sequence: 1, type: "completed", projectId: "alpha", conversationId: "id", turnId: "turn", runId: "run" };
  let probes = 0;
  const verify = () => { probes++; };
  const send = createChatSender(config, async (url, body, headers, beforeSend) => {
    beforeSend();
    if (url.includes("sendMessage")) {
      assert.equal(JSON.parse(body).parse_mode, undefined);
      assert.equal(JSON.parse(body).text, "**fmt**");
      return { status: 429, headers: { "content-type": "application/json" },
        body: Buffer.from('{"ok":false,"parameters":{"retry_after":77}}') };
    }
    assert.equal(url, "https://example.org/agat");
    assert.equal(headers["x-agat-signature"], "sha256=" + createHmac("sha256", callbackKey).update(headers["x-agat-timestamp"] + "." + body).digest("hex"));
    assert.equal(headers["idempotency-key"], event.eventId);
    return { status: 204, headers: {}, body: Buffer.alloc(0) };
  });
  for (const status of [206, 408, 429, 503]) {
    const sendCallback = createChatSender(config, async () => ({ status, headers: {}, body: Buffer.alloc(0) }));
    assert.deepEqual(await sendCallback({ event }, verify), status === 206 ? { status: "unknown" } : { status: "retry", delaySeconds: undefined });
  }
  assert.deepEqual(await send({ event }, verify), { status: "delivered" });
  assert.deepEqual(await send({ event, telegram: { recipient: "1234", text: "**fmt**" } }, verify), { status: "retry", delaySeconds: 77 });
  await registerWebhook(config.telegram!, origin, verify, async (url, body, _, beforeSend) => {
    beforeSend();
    assert.equal(url, "https://api.telegram.org/bot" + token + "/setWebhook");
    assert.equal(JSON.parse(body).secret_token, secret);
    return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"ok":true,"result":true}') };
  });
  assert.equal(probes, 3);
  const blocked = createChatSender({ ...config, callback: { ...config.callback!, url: "https://127.0.0.1/" } });
  await assert.rejects(blocked({ event }, verify), /запрещённый/);
});

test("HTTP requires user scopes, a private webhook secret and Telegram owner opt-in", async t => {
  const f = fixture(t);
  const server = createCoordinatorServer({ ...loadConfig(), localAuthOrigin: origin, authMode: "local", chat: config, deploymentProfile: "lite",
    oidcEnabled: false, temporalEnabled: false, serveWeb: false, allowedOrigins: [origin] }, f.store);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const api = (endpoint: string, body?: unknown, headers?: Record<string, string>) =>
      fetch(`http://127.0.0.1:${address.port}${base}${endpoint}`, { method: body ? "POST" : "GET",
        headers: { ...headers, "x-agat-project-id": "alpha", "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined });
    const bearer = { authorization: "Bearer " + f.principal.token };
    assert.equal((await api("config")).status, 401);
    const response = await api("config", undefined, bearer);
    assert.equal(response.status, 200);
    const payload = await response.text();
    assert.equal(payload.includes(secret) || payload.includes(token) || payload.includes(callbackKey), false);
    assert.equal((await api("telegram/webhook", update(1, "hello"))).status, 401);
    assert.equal((await api("telegram/webhook", update(1, "hello"), { "x-telegram-bot-api-secret-token": secret })).status, 200);
    assert.equal(f.count(), 0);
    const user = f.ids.issueCredential(f.actor.subject, { roles: ["admin"], projectIds: ["alpha"], purpose: "api", application: "test",
      label: "test", scopes: ["read"], expiresAt: new Date(Date.now() + 86400_000).toISOString() });
    assert.equal((await api("conversations", { agentId: f.agent.id }, { authorization: "Bearer " + user.token })).status, 403);
    const opened = await api("conversations", { agentId: f.agent.id }, bearer);
    assert.equal(opened.status, 200);
    const id = (await opened.json()).id;
    const endpoint = "conversations/" + id;
    const ambiguous = await fetch(`http://127.0.0.1:${address.port}${base}${endpoint}/replay`, {
      method: "POST", headers: { ...bearer, "content-type": "application/json", "x-agat-project-id": "alpha" },
      body: '{"eventId":"receipt","confirmNotDelivered":false,"confirmNotDelivered":true}',
    });
    assert.equal(ambiguous.status, 400);
    const { historyVersion } = await (await api(endpoint, undefined, bearer)).json();
    assert.match(historyVersion, /^[a-f0-9]{64}$/);
    const submit = () => api(endpoint + "/turns", {eventId:"web", text:"test", historyVersion}, bearer);
    const replies = await Promise.all([submit(), submit()]);
    for (const response of replies) assert.equal(response.status, 200);
    const receipts = await Promise.all(replies.map(response => response.json()));
    assert.deepEqual(receipts.map(r => r.duplicate).sort(), [false,true]);
    assert.ok(receipts[0].turnId && receipts[0].runId);
    for (const receipt of receipts) {
      assert.equal(receipt.eventId, "web");
      assert.equal(receipt.conversationId, id);
    }
    assert.equal(receipts[0].turnId, receipts[1].turnId);
    assert.equal(receipts[0].runId, receipts[1].runId);
    assert.equal(f.count(), 1);
    assert.equal((await api(endpoint + "/reset", {turnId:receipts[0].turnId}, bearer)).status, 200);
    const outOfDate = await api(endpoint + "/turns", {eventId: "new", text: "test", historyVersion}, bearer);
    assert.equal(outOfDate.status, 409);
    assert.equal(f.count(), 0);
    const stale = await submit();
    assert.equal(stale.status, 409);
    const body = await stale.json();
    assert.equal(body.runId, undefined);
    assert.equal(body.turnId, undefined);
    assert.equal(f.count(), 0);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 1);
    const remove = (query = "", data?: object) => fetch(`http://127.0.0.1:${address.port}${base}${endpoint}${query}`, {
      method:"DELETE", headers:{...bearer,"x-agat-project-id":"alpha","content-type":"application/json"},
      body: data && JSON.stringify(data),
    });
    const saved = await api(endpoint + "/turns",{eventId:"another",text:"Владелец"},bearer);
    const current = await saved.json();
    assert.equal(saved.status, 200);
    const target = "?turnId=" + encodeURIComponent(current.turnId);
    assert.equal((await remove()).status, 409);
    assert.equal((await remove("?turnId=" + receipts[0].turnId)).status, 409);
    assert.equal((await remove(target+"&turnId="+receipts[0].turnId)).status, 400);
    assert.equal((await remove(target+"&unexpected=1")).status, 400);
    assert.equal((await remove("?turnId=")).status, 400);
    assert.equal((await remove(target,{turnId:receipts[0].turnId})).status, 400);
    assert.equal(f.store.getRun(current.runId,"alpha")?.status,"queued");
    assert.equal((await remove(target)).status,200);
    assert.equal((await remove(target)).status,404);
    assert.equal(f.store.getRun(current.runId,"alpha")?.status,"cancelled");
    const empty = await f.create();
    const removeEmpty = (query: string) => fetch(`http://127.0.0.1:${address.port}${empty}${query}`,
      {method:"DELETE",headers:{...bearer,"x-agat-project-id":"alpha"}});
    assert.equal((await removeEmpty(target)).status,409);
    assert.equal((await removeEmpty("?turnId=")).status,400);
    assert.equal((await removeEmpty("")).status,200);
    assert.equal((await removeEmpty("")).status,404);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("external chat requires per-turn consent to the frozen provider and refuses rotated connections without network access", async t => {
  const f = fixture(t);
  const registry = f.store.modelConnections;
  const model = registry.create("alpha", { provider: "openrouter", name: "Synthetic", model: "vendor/model", upstream: "vendor",
    inputMicros: 1, outputMicros: 3, maxTokens: 100, budgetMicros: 10_000, apiKey: "synthetic-token" }, "admin");
  const agent = f.store.createAgent({ name: "Remote", role: "Answers", systemPrompt: "Answer.", model: model.reference }, "alpha");
  const url = await f.create({ bindingId: f.binding.id, agentId: agent.id });
  f.receive(1, "No opt in");
  await f.chat.pump();
  assert.equal(f.count(), 0);
  const reply = f.sent.at(-1)!.telegram!.text;
  assert.match(reply, /openrouter/);
  const code = /\/public ([a-f0-9]{12})/.exec(reply)?.[1];
  assert.ok(code);
  f.receive(2, `/public ${code} /approve secret`);
  await f.chat.pump();
  assert.equal(f.sent.at(-1)!.event.type, "blocked");
  assert.equal(f.count(), 0);
  f.receive(3, `/public ${code} Synthetic public message`);
  const history = await f.read(url);
  assert.equal(history.turns.length, 1);
  const run = history.turns[0]!.runId;
  assert.equal(f.store.getRun(run, "alpha")?.input, "Synthetic public message");
  const approval = f.store.db.prepare("SELECT targets_json FROM model_approvals WHERE run_id = ?").get(run);
  const grant = JSON.parse(String(approval?.targets_json));
  assert.deepEqual(grant.targets, [model.reference + ":1"]);
  assert.equal(grant.sources.length,1);
  assert.match(grant.sources[0],/^[0-9a-f]{64}$/);
  f.receive(4, "/cancel");
  f.receive(5, `/public ${code} No recycled approval`);
  assert.equal(f.count(), 1);
  const direct = await f.create({ agentId: agent.id });
  const payload = { text: "test", eventId: "test" };
  await assert.rejects(f.chat.request(f.actor, "POST", direct + "/turns", payload), /публичность/);
  const oldConsent = await f.chat.request(f.actor, "GET", direct) as { consentCode: string };
  await f.chat.request(f.actor, "POST", direct + "/reset", {});
  const snapshot = await f.chat.request(f.actor, "GET", direct) as { consentCode: string; historyVersion: string };
  assert.notEqual(oldConsent.consentCode, snapshot.consentCode);
  await assert.rejects(f.chat.request(f.actor, "POST", direct + "/turns", {
    ...payload, publicContextCode: oldConsent.consentCode,
  }), /публичность/);
  const approved = { text: "Synthetic public message", eventId: "approved",
    historyVersion: snapshot.historyVersion, publicContextCode: snapshot.consentCode };
  const sendApproved = () => f.chat.request(f.actor, "POST", direct + "/turns", approved) as
    Promise<{turnId: string; runId: string; eventId: string; duplicate: boolean}>;
  const original = await sendApproved();
  assert.equal(original.eventId, "approved");
  assert.equal(original.duplicate, false);
  assert.equal(f.store.getRun(original.runId, "alpha")?.input, approved.text);
  await f.chat.request(f.actor, "POST", direct + "/cancel", { turnId: original.turnId });
  const after = await f.read(direct);
  assert.notEqual(after.historyVersion, snapshot.historyVersion);
  assert.deepEqual(await sendApproved(), { ...original, duplicate: true });
  await assert.rejects(f.chat.request(f.actor, "POST", direct + "/turns",
    { ...approved, eventId: "other", historyVersion: after.historyVersion }), /публичность/);
  assert.equal((await f.read(direct)).turns.length, 1);
  registry.update("alpha", model.id, { apiKey: "synthetic-rotated", revision: 1 }, "admin");
  await assert.rejects(f.chat.request(f.actor, "POST", direct + "/turns", { ...payload, publicContextCode: snapshot.consentCode }), /изменились/);
  const later = await f.create({agentId:agent.id});
  const latest = await f.chat.request(f.actor,"GET",later) as {consentCode:string};
  setModelPolicy(f.store,"alpha","admin",{enabled:false,revision:0});
  setModelPolicy(f.store,"alpha","admin",{enabled:true,revision:1});
  await assert.rejects(f.chat.request(f.actor,"POST",later+"/turns",{...payload,publicContextCode:latest.consentCode}),/изменились/);
  assert.equal(registry.summary("alpha").calls.length, 0);
});

test("a late sender cannot use or acknowledge the next manual attempt at the same event", async t => {
  const pending: { check: () => void; resolve: (value: Outcome) => void }[] = [];
  const f = fixture(t, (_, check) => new Promise(resolve => pending.push({ check, resolve })));
  const peer = f.start();
  t.after(() => peer.stop());
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "question");
  const first = f.chat.pump();
  assert.equal(pending.length, 1);
  const eventId = f.sent[0]!.event.eventId;
  f.advance(60_000);
  await peer.pump();
  const state = async () => (await f.read(url)).deliveries[0]!;
  assert.equal((await state()).status, "unknown");
  await peer.request(f.actor, "POST", url + "/replay", { eventId, deliveryVersion: (await state()).deliveryVersion, confirmNotDelivered: true });
  const second = peer.pump();
  assert.equal(pending.length, 2);
  assert.deepEqual(f.sent[1], f.sent[0]);
  assert.equal((await state()).attempts, 1);
  assert.doesNotThrow(pending[1]!.check);
  assert.throws(pending[0]!.check, ChatError);
  pending[0]!.resolve({ status: "delivered" });
  await first;
  assert.equal((await state()).status, "sending");
  assert.doesNotThrow(pending[1]!.check);
  pending[1]!.resolve({ status: "unknown" });
  await second;
  assert.equal((await state()).status, "unknown");
  f.advance(600_000);
  await peer.pump();
  assert.equal(f.sent.length, 2);
});

test("a persistently blocked claim skips that conversation without reordering its events", async t => {
  const f = fixture(t);
  const bot = await f.create({ bindingId: f.binding.id });
  f.receive(1, "first");
  f.receive(2, "/help");
  const { db } = f.store;
  db.exec(`CREATE TRIGGER blocked BEFORE UPDATE ON chat_outbox
    WHEN NEW.status = 'sending' AND NEW.seq = (SELECT MIN(seq) FROM chat_outbox WHERE text IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'claim blocked'); END`);
  for (let i = 0; i < 2; i++) {
    const url = await f.create({ callback: true });
    const { runId } = await f.chat.request(f.actor, "POST", url + "/turns",
      { eventId: "once", text: "request" }) as { runId: string };
    f.store.cancelRun(runId, "alpha");
    await assert.rejects(f.chat.pump(), /начать доставку/);
    assert.equal(f.sent.length, i + 1);
    assert.equal(f.sent[i]!.event.runId, runId);
    assert.equal(f.sent[i]!.event.type, "cancelled");
  }
  assert.deepEqual((await f.read(bot)).deliveries.map(x => [x.status, x.attempts]), [["pending", 0], ["pending", 0]]);
  db.exec("DROP TRIGGER blocked");
  await f.chat.pump();
  assert.deepEqual(f.sent.map(item => item.event.type), ["cancelled", "cancelled", "accepted", "help"]);
});

test("the queue resumes past ten skipped claims and returns to skipped events after repair", async t => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) {
    const url = await f.create({ callback: true });
    const { runId } = await f.chat.request(f.actor, "POST", url + "/turns",
      { eventId: "once", text: "request" }) as { runId: string };
    f.store.cancelRun(runId, "alpha");
    await f.read(url);
  }
  const { db } = f.store;
  db.exec(`CREATE TRIGGER skipped BEFORE UPDATE ON chat_outbox
    WHEN NEW.status = 'sending' AND NEW.text IS NULL BEGIN SELECT RAISE(IGNORE); END`);
  await f.create({ bindingId: f.binding.id });
  f.receive(1, "/help");
  await assert.rejects(f.chat.pump(), /начать доставку/);
  assert.equal(f.sent.length, 0);
  await f.chat.pump();
  assert.deepEqual(f.sent.map(item => item.event.type), ["help"]);
  // A full failed page with no eligible row after it should wrap as soon as repaired.
  await assert.rejects(f.chat.pump(), /начать доставку/);
  assert.equal(f.sent.length, 1);
  db.exec("DROP TRIGGER skipped");
  await f.chat.pump();
  assert.equal(f.sent.length, 11);
  assert.equal(new Set(f.sent.map(item => item.event.eventId)).size, 11);
  assert.equal(db.prepare("SELECT count(*) AS n FROM chat_outbox WHERE attempts = 1 AND status = 'delivered'").get()!.n, 11);
});

test("a missed claim never sends and a missed acknowledgement never retries automatically", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "question");
  const { db } = f.store;
  db.exec(`CREATE TRIGGER no_claim BEFORE UPDATE ON chat_outbox
    WHEN NEW.status = 'sending' BEGIN SELECT RAISE(IGNORE); END`);
  await assert.rejects(f.chat.pump(), /начать доставку/);
  assert.equal(f.sent.length, 0);
  const ready = (await f.read(url)).deliveries[0]!;
  assert.equal(ready.attempts, 0);
  assert.equal(ready.status, "pending");
  db.exec(`DROP TRIGGER no_claim;
    CREATE TRIGGER no_ack BEFORE UPDATE ON chat_outbox
    WHEN NEW.status = 'delivered' BEGIN SELECT RAISE(IGNORE); END`);
  await assert.rejects(f.chat.pump(), /сохранить результат доставки/);
  assert.equal((await f.read(url)).deliveries[0]!.status, "sending");
  db.exec("DROP TRIGGER no_ack");
  f.restart();
  f.advance(60_000);
  await f.chat.pump();
  const current = (await f.read(url)).deliveries[0]!;
  assert.equal(current.eventId, ready.eventId);
  assert.equal(current.status, "unknown");
  assert.equal(current.attempts, 1);
  assert.deepEqual(f.sent.map(entry => entry.event.eventId), [ready.eventId]);
});

test("an interrupted delivery is visible as unknown on reopen and is never sent automatically", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Delivery");
  f.store.db.exec("ALTER TABLE chat_outbox DROP COLUMN attempt_id; ALTER TABLE chat_outbox DROP COLUMN replays");
  f.store.db.prepare("UPDATE chat_outbox SET status = 'sending', attempts = 1, due = created + 60000").run();
  f.restart();
  f.advance(59_999);
  await f.chat.pump();
  assert.equal((await f.read(url)).deliveries[0]?.status, "sending");
  f.advance(1);
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  const delivery = (await f.read(url)).deliveries[0]!;
  assert.equal(delivery.status, "unknown");
  assert.equal(delivery.replays, 0);
  await f.chat.request(f.actor, "POST", url + "/replay", {
    eventId: delivery.eventId, deliveryVersion: delivery.deliveryVersion, confirmNotDelivered: true,
  });
  await f.chat.pump();
  assert.deepEqual(f.sent.map(item => item.event.eventId), [delivery.eventId]);
  assert.equal((await f.read(url)).deliveries[0]?.status, "delivered");
  const disabled = new ChatService(f.store, f.ids, { enabled: false });
  assert.throws(() => disabled.receiveTelegram(secret, update(2, "/status")), ChatError);
  assert.equal((await disabled.request(f.actor, "GET", url) as { id: string }).id, url.split("/").at(-1));
});

for (const channel of ["telegram", "callback"] as const) {
  test(`chat ${channel} holds SQLite admission through HTTP handoff, never through the response`, async t => {
    const f = fixture(t);
    const peer = f.newStore();
    peer.db.exec("PRAGMA busy_timeout = 0");
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); peer.close(); });
    const writable = () => {
      try { peer.db.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if (error instanceof Error && /locked|busy/i.test(error.message)) return false;
        throw error;
      }
      peer.db.exec("ROLLBACK");
      return true;
    };
    const trace: [string, boolean][] = [];
    const url = await f.create(channel === "telegram" ? { bindingId: f.binding.id } : { callback: true });
    if (channel === "telegram") f.receive(1, "/help");
    else {
      await f.chat.request(f.actor, "POST", url + "/turns", { eventId: "test", text: "question" });
      f.finish("private result");
    }
    const service = new ChatService(f.store, f.ids, config, undefined, () => Date.now() + 5000);
    t.after(() => service.stop());
    let signalSent!: () => void;
    const sent = new Promise<void>(resolve => { signalSent = resolve; });
    let reply: (() => void) | undefined;
    t.mock.method(dns, "lookup", async () => {
      trace.push(["dns", writable()]);
      return [{ address: "2001:4860:abcd::1", family: 6 }];
    });
    t.mock.method(https, "request", (_options: https.RequestOptions, receive: (message: EventEmitter) => void) => {
      trace.push(["open", writable()]);
      let body = "";
      return Object.assign(new EventEmitter(), {
        setTimeout() {},
        write(bytes: Buffer) { trace.push(["write", writable()]); body += bytes.toString(); },
        end() {
          trace.push(["end", writable()]);
          reply = () => {
            const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "application/json" } });
            receive(response);
            response.emit("data", Buffer.from(JSON.stringify({ ok: true, result: {
              message_id: 8, date: 1, chat: { id: 23456, type: "private" }, from: { id: 123456, is_bot: true }, text: JSON.parse(body).text,
            } })));
            response.emit("end");
          };
          signalSent();
        },
      });
    });
    syncBuiltinESMExports();
    const work = service.pump();
    await Promise.race([work, sent]);
    assert.ok(reply);
    trace.push(["awaiting", writable()]);
    reply();
    await work;
    assert.deepEqual(trace, [["dns", true], ["open", false], ["write", false], ["end", false], ["awaiting", true]]);
    assert.equal((await f.read(url)).deliveries[0]?.status, "delivered");
  });

  test(`chat ${channel} discards the prepared request if the destination or key changes during DNS`, async t => {
    const f = fixture(t);
    const peer = f.newStore();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); peer.close(); });
    const url = await f.create(channel === "telegram" ? { bindingId: f.binding.id } : { callback: true });
    if (channel === "telegram") f.receive(1, "/help");
    else {
      await f.chat.request(f.actor, "POST", url + "/turns", { eventId: "test", text: "question" });
      f.finish("private result");
    }
    const current = structuredClone(config);
    const service = new ChatService(f.store, f.ids, current, undefined, () => Date.now() + 5000);
    t.after(() => service.stop());
    let changed = false, opened = false;
    t.mock.method(dns, "lookup", async () => {
      if (channel === "telegram") {
        changed = peer.db.prepare("UPDATE local_channel_bindings SET external_user_id = '67890' WHERE id = ?").run(f.binding.id).changes === 1;
      } else {
        current.callback!.secret = "rotated".repeat(8);
        changed = true;
      }
      return [{ address: "2001:4860:abcd::1", family: 6 }];
    });
    t.mock.method(https, "request", () => { opened = true; throw new Error("Unexpected HTTP handoff"); });
    syncBuiltinESMExports();
    await service.pump();
    assert.equal(changed, true);
    assert.equal(opened, false);
    assert.equal((await f.read(url)).deliveries[0]?.status, "dead-letter");
  });
}

for (const channel of ["telegram", "callback"] as const) {
  test(`a manually replayed ${channel} notification uses the rotated key and the original event`, async t => {
    const f = fixture(t);
    const url = await f.create(channel === "telegram" ? { bindingId: f.binding.id } : { callback: true });
    if (channel === "telegram") f.receive(1, "/help");
    else {
      await f.chat.request(f.actor, "POST", url + "/turns", { eventId: "test", text: "question" });
      f.finish("private result");
    }
    const current = structuredClone(config);
    const newToken = "123456:" + "B".repeat(32);
    const newKey = "t".repeat(48);
    const prepared: { url: string; body: string; headers: Record<string, string> }[] = [];
    const starts: number[] = [];
    const send = createChatSender(current, async (url, body, headers, before, dispatch) => {
      const index = prepared.push({ url, body, headers });
      before();
      if (index === 1) {
        if (channel === "telegram") current.telegram!.token = newToken;
        else current.callback!.secret = newKey;
      }
      dispatch!(() => starts.push(index));
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({
        ok: true, result: { message_id: 10, date: 1, chat: { id: 23456, type: "private" },
          from: { id: 123456, is_bot: true }, text: JSON.parse(body).text },
      })) };
    });
    const service = new ChatService(f.store, f.ids, current, send, () => Date.now() + 5000);
    t.after(() => service.stop());
    await service.pump();
    const first = (await f.read(url)).deliveries[0]!;
    assert.equal(first.status, "dead-letter");
    assert.deepEqual([...starts], []);
    await service.request(f.actor, "POST", url + "/replay", { eventId: first.eventId, deliveryVersion: first.deliveryVersion });
    await service.pump();
    const last = (await f.read(url)).deliveries[0]!;
    assert.equal(last.status, "delivered");
    assert.equal(last.eventId, first.eventId);
    assert.equal(last.replays, 1);
    assert.equal(prepared.length, 2);
    assert.deepEqual(starts, [2]);
    const [old, sent] = prepared;
    assert.equal(old!.body, sent!.body);
    if (channel === "telegram") {
      assert.equal(old!.url, "https://api.telegram.org/bot" + token + "/sendMessage");
      assert.equal(sent!.url, "https://api.telegram.org/bot" + newToken + "/sendMessage");
    } else {
      assert.equal(sent!.headers["idempotency-key"], first.eventId);
      const signed = sent!.headers["x-agat-timestamp"] + "." + sent!.body;
      const signature = (key: string) => "sha256=" + createHmac("sha256", key).update(signed).digest("hex");
      assert.equal(sent!.headers["x-agat-signature"], signature(newKey));
      assert.notEqual(sent!.headers["x-agat-signature"], signature(callbackKey));
    }
  });
}

for (const change of ["revoke", "expire", "credential", "conversation", "stop", "replace", "double", "after-start", "finish"] as const) {
  test(`a chat send revalidates at dispatch and cannot reuse its handoff after ${change}`, async t => {
    const f = fixture(t);
    const url = await f.create({ bindingId: f.binding.id });
    f.receive(1, "/help");
    const peer = f.newStore();
    t.after(() => peer.close());
    let now = Date.now() + 5000, starts = 0;
    let later: (() => void) | undefined;
    const sender: ChatSender = async (_, beforeSend, dispatch) => {
      beforeSend();
      if (!dispatch) throw new Error("Missing dispatch guard");
      const start = () => dispatch(() => { starts++; });
      later = start;
      if (change === "revoke") peer.db.prepare("DELETE FROM local_channel_bindings WHERE id = ?").run(f.binding.id);
      if (change === "expire") now += 60_000;
      if (change === "credential") peer.db.prepare("UPDATE local_identity_credentials SET expires_at = 0 WHERE id = ?")
        .run(f.principal.credential.id);
      if (change === "conversation") peer.db.prepare("UPDATE chat_sessions SET deadline = ?").run(now);
      if (change === "stop") service.stop();
      if (change === "replace") peer.db.exec("UPDATE chat_outbox SET attempt_id = 'other-attempt'");
      if (change === "finish") return { status: "unknown" };
      start();
      if (change === "double") start();
      if (change === "after-start") throw new ChatError(409, "Lost confirmation");
      return { status: "delivered" };
    };
    const service = new ChatService(f.store, f.ids, config, sender, () => now);
    t.after(() => service.stop());
    await service.pump();
    assert.ok(later);
    assert.throws(later, ChatError);
    const started = change === "double" || change === "after-start";
    assert.equal(starts, started ? 1 : 0);
    const status = change === "stop" || change === "replace" ? "sending"
      : started || change === "finish" ? "unknown" : "dead-letter";
    assert.equal((await f.read(url)).deliveries[0]!.status, status);
    await service.pump();
    assert.equal(starts, started ? 1 : 0);
  });
}

test("outbound admission rechecks authorization even when credentials change during DNS", async t => {
  let effect = false;
  const f = fixture(t, async (_, verify) => {
    f.ids.revokeCredential(f.principal.credential.id);
    verify();
    effect = true;
    return { status: "delivered" };
  });
  await f.create({ bindingId: f.binding.id });
  f.receive(1, "Test");
  await f.chat.pump();
  assert.equal(effect, false);
  assert.equal(f.store.db.prepare("SELECT status FROM chat_outbox").get()?.status, "dead-letter");
});

test("two Telegram turns pass through a local OpenAI-compatible HTTP server with history and durable delivery", async t => {
  const inputs: string[] = [];
  const provider = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    inputs.push(body.messages[1].content);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "Fixture answer " + inputs.length } }] }));
  });
  await new Promise<void>((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });
  t.after(() => provider.close());
  const address = provider.address(); assert.ok(address && typeof address !== "string");
  const endpoint = "http://127.0.0.1:" + address.port + "/v1";
  const f = fixture(t, undefined, [endpoint]);
  const model = f.store.modelConnections.create("alpha", { name: "Local", model: "synthetic", provider: "openai-compatible", endpoint }, "admin");
  const agent = f.store.createAgent({ name: "Local HTTP", role: "Answers", systemPrompt: "Answer.", model: model.reference }, "alpha");
  await f.create({ agentId: agent.id, bindingId: f.binding.id });
  for (const id of [1, 2]) {
    f.receive(id, "Question " + id);
    assert.equal((await runServerModel(f.store))?.reason, "lease.completed");
    await f.chat.pump();
  }
  assert.equal(inputs.length, 2);
  assert.match(inputs[1]!, /Question 1.*Fixture answer 1.*Question 2/s);
  assert.match(f.sent.at(-1)?.telegram?.text ?? "", /Fixture answer 2/);
  assert.deepEqual(f.sent.map(delivery => delivery.event.type), ["accepted", "completed", "accepted", "completed"]);
});

function chatProvider(t:TestContext) {
  const sent:string[]=[];
  // Hold the provider response across a second lease. No DNS or HTTPS
  // leaves the process, including on the simulated lost response.
  let release!:()=>void,started!:()=>void;
  const submitted=new Promise<void>(resolve=>{started=resolve;});
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  t.mock.method(dns,"lookup",async (host:string)=>{
    assert.equal(host,"openrouter.ai");
    return [{address:"2001:4860:abcd::1",family:6}];
  });
  t.mock.method(https,"request",(options:https.RequestOptions,receive:(message:EventEmitter)=>void)=>{
    assert.equal(options.method,"POST");
    assert.equal(options.path,"/api/v1/chat/completions");
    const events=new EventEmitter();
    let content="";
    return Object.assign(events,{
      setTimeout(){},
      destroy(error:Error){events.emit("error",error);},
      write(data:Buffer){content+=data.toString();},
      end(){
        sent.push(content);
        if (sent.length>2) return events.emit("error",new Error("Transport closed"));
        const answer=sent.length===1 ? "Other answer" : "First answer";
        release=()=>{
          const response=Object.assign(new EventEmitter(),{statusCode:200,headers:{}});
          receive(response);
          response.emit("data",Buffer.from(JSON.stringify({model:"org/writer",provider:"vendor",
            usage:{prompt_tokens:100,completion_tokens:1,total_tokens:101,cost:0.000101},
            choices:[{message:{role:"assistant",content:answer},finish_reason:"stop"}]})));
          response.emit("end");
        };
        if (sent.length===1) queueMicrotask(release);
        else started();
      },
    });
  });
  syncBuiltinESMExports();
  return {sent,submitted,release:()=>release()};
}

for (const budget of ["project","connection"] as const) test(
  "two conversations compete for one "+budget+" allowance and cannot replay an ambiguous turn",async t=>{
    const f=fixture(t);
    const reserve=4096+256, initialCost=101;
    const shared=reserve+2*initialCost;
    const registry=f.store.modelConnections;
    const connection=registry.create("alpha",{provider:"openrouter",name:"Editor",model:"org/writer",upstream:"vendor",
      contextWindow:4096,maxTokens:256,inputMicros:1,outputMicros:1,apiKey:"synthetic-chat-model-token",
      budgetMicros:budget==="connection"?shared:3*reserve},"admin");
    const budgetMicros=budget==="project"?shared:3*reserve;
    registry.limits("alpha",{revision:0,budgetMicros,runMicros:reserve-1},"admin");
    const agent=f.store.createAgent({name:"Editor",role:"Writer",systemPrompt:"Answer briefly.",model:connection.reference},"alpha");
    f.store.updateScheduler("parallel",2);
    const a=await f.create({agentId:agent.id}),b=await f.create({agentId:agent.id});
    const code=async (path:string)=>(await f.chat.request(f.actor,"GET",path) as {consentCode:string}).consentCode;
    const send=(path:string,eventId:string,text:string,publicContextCode:string)=>
      f.chat.request(f.actor,"POST",path+"/turns",{eventId,text,publicContextCode}) as
        Promise<{duplicate:boolean;turnId:string;runId?:string}>;
    const summary=()=>f.store.modelConnections.summary("alpha");
    const {sent,release,submitted}=chatProvider(t);
    const checkDenied=(run:string|undefined)=>{
      assert.ok(run);
      const error=f.store.db.prepare("SELECT message,data_json FROM events WHERE run_id=? AND type='stage.failed'").get(run);
      assert.match(String(error?.message),/Недостаточный бюджет/);
      assert.equal(JSON.parse(String(error?.data_json)).modelFailure,"budget");
    };
    const denied=await send(b,"small","Below the per-run limit",await code(b));
    assert.equal((await runServerModel(f.store))?.reason,"lease.failed");
    checkDenied(denied.runId);
    assert.equal(summary().calls.length,0);
    assert.equal(sent.length,0);
    registry.limits("alpha",{revision:1,budgetMicros,runMicros:reserve},"admin");
    await send(b,"intro","Other question",await code(b));
    assert.equal((await runServerModel(f.store))?.reason,"lease.completed");
    assert.equal((await f.read(b)).turns.at(-1)?.answer,"Other answer");
    assert.equal(summary().confirmedMicros,initialCost);
    const firstCode=await code(a);
    const first=await send(a,"one","First message",firstCode);
    const active=runServerModel(f.store);
    await Promise.race([submitted,active.then(()=>{throw new Error("The first turn must reach the provider");})]);
    try {
      assert.equal(summary().heldMicros,reserve);
      assert.equal(summary().calls.find(row=>row.run_id===first.runId)?.status,"reserved");
      assert.doesNotMatch(sent[1]!,/Other question|Other answer/);
      const retry=await send(a,"one","First message",firstCode);
      assert.equal(retry.duplicate,true);
      assert.equal(retry.turnId,first.turnId);
      // Match two active executors without relaxing the project allowance.
      f.store.db.prepare("UPDATE nodes SET max_concurrency=2 WHERE id=?").run(EXECUTOR);
      const second=await send(b,"one","Other conversation",await code(b));
      assert.notEqual(second.turnId,first.turnId);
      assert.equal((await runServerModel(f.store))?.reason,"lease.failed");
      checkDenied(second.runId);
      assert.equal((await f.read(b)).turns.at(-1)?.status,"failed");
      assert.equal(summary().calls.length,2);
      assert.equal(sent.length,2);
    } finally {release();await active;}
    assert.equal((await f.read(a)).turns[0]?.answer,"First answer");
    const manifest=f.store.getRunTrace(first.runId!,"alpha")!.manifest as {
      stages:Array<{serverModel?:Record<string,unknown>}>;
    };
    assert.deepEqual(manifest.stages[0]?.serverModel,{
      version:1,connectionId:connection.id,revision:1,adapter:"openrouter",local:false,requestedModel:"org/writer",
      reportedModel:"org/writer",reportedProvider:"vendor",answerFormat:"text",
      routing:{upstream:"vendor",allowFallbacks:false,requireParameters:true,dataCollection:"deny"},
    });
    assert.equal(f.store.getRunTrace(first.runId!,"default"),null);
    assert.equal(summary().confirmedMicros,2*initialCost);
    assert.equal(summary().heldMicros,0);
    const nextCode=await code(a);
    assert.notEqual(nextCode,firstCode);
    const next=await send(a,"two","Follow up",nextCode);
    assert.equal((await runServerModel(f.store))?.reason,"lease.failed");
    assert.equal(sent.length,3);
    assert.match(sent[2]!,/First message.*First answer.*Follow up/s);
    assert.doesNotMatch(sent[2]!,/Other question|Other answer|Other conversation/);
    assert.equal(summary().spentMicros,shared);
    assert.equal(summary().heldMicros,reserve);
    assert.equal(summary().calls.find(row=>row.run_id===next.runId)?.status,"failed_unknown");
    f.restart();
    assert.equal(summary().calls.find(row=>row.run_id===next.runId)?.status,"failed_unknown");
    assert.equal((await f.read(a)).turns.at(-1)?.status,"failed");
    const again=await send(a,"two","Follow up",nextCode);
    assert.equal(again.duplicate,true);
    assert.equal(again.turnId,next.turnId);
    assert.equal(await runServerModel(f.store),null);
    const blocked=await send(b,"two","Another attempt",await code(b));
    assert.equal((await runServerModel(f.store))?.reason,"lease.failed");
    checkDenied(blocked.runId);
    const input=f.store.getRun(blocked.runId!,"alpha")?.input;
    assert.match(String(input),/Other question.*Other answer.*Another attempt/s);
    assert.doesNotMatch(String(input),/First message|First answer|Follow up|Other conversation/);
    assert.equal(f.count(),6);
    assert.deepEqual(summary().calls.find(call=>call.run_id===first.runId)?.runSpend,
      {confirmedMicros:initialCost,heldMicros:0,spentMicros:initialCost});
    assert.deepEqual(summary().calls.find(call=>call.run_id===next.runId)?.runSpend,
      {confirmedMicros:0,heldMicros:reserve,spentMicros:reserve});
    assert.equal(sent.length,3);
    assert.equal(summary().calls.length,3);
    assert.equal(summary().spentMicros,shared);
    assert.equal(summary().heldMicros,reserve);
  });

const hookInfo = {
  url: origin + base + "telegram/webhook", has_custom_certificate: false, pending_update_count: 3,
  last_error_date: 1700000000, last_error_message: secret, last_synchronization_error_date: 1700000001,
  ip_address: "192.0.2.42", max_connections: 1, allowed_updates: ["message"],
};
const expectedInfo = { configuration: "matches", pendingUpdateCount: 3, lastErrorAt: 1700000000,
  lastSynchronizationErrorAt: 1700000001 };

test("the Telegram webhook check projects only configuration, queue length and timestamps", async () => {
  for (const [patch, configuration] of [
    [{}, "matches"], [{ url: "" }, "absent"], [{ url: "https://elsewhere.invalid/" + token }, "other-address"],
    [{ url: hookInfo.url + "?secret=" + secret }, "other-address"],
    [{ max_connections: 2 }, "other-settings"], [{ has_custom_certificate: true }, "other-settings"],
    [{ allowed_updates: ["message", "poll"] }, "other-settings"], [{ allowed_updates: undefined }, "other-settings"],
  ] as const) {
    const result = await checkWebhook(config.telegram!, origin, () => {}, async (url, body) => {
      assert.equal(url, "https://api.telegram.org/bot" + token + "/getWebhookInfo");
      assert.equal(body, "{}");
      return { status: 200, headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ ok: true, result: { ...hookInfo, ...patch }, description: token })) };
    });
    assert.deepEqual(result, { ...expectedInfo, configuration });
  }
});

test("the Telegram webhook check rejects incomplete or contradictory responses without exposing details", async () => {
  for (const raw of [
    '{"ok":true,"ok":false}', '{"ok":true,"result":true}', token,
    JSON.stringify({ ok: true, result: hookInfo, error_code: 409 }),
    JSON.stringify({ ok: true, result: hookInfo, parameters: {} }),
    ...[null, -1, 1.2, "3", Number.MAX_SAFE_INTEGER + 1].map(pending_update_count =>
      JSON.stringify({ ok: true, result: { ...hookInfo, pending_update_count } })),
    ...[{ url: null }, { url: "invalid" }, { has_custom_certificate: "yes" }, { last_error_date: null },
      { max_connections: "1" }, { max_connections: 101 }, { allowed_updates: [null] }, { allowed_updates: {} },
      { ip_address: false }, { last_error_message: {} },
      { last_synchronization_error_date: -1 }].map(patch => JSON.stringify({ ok: true, result: { ...hookInfo, ...patch } })),
  ]) {
    await assert.rejects(checkWebhook(config.telegram!, origin, () => {}, async () => ({
      status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(raw),
    })), { message: "Telegram не подтвердил состояние webhook" });
  }
  for (const status of [200, 206, 302, 503]) {
    await assert.rejects(checkWebhook(config.telegram!, origin, () => {}, async () => ({
      status, headers: { "content-type": "application/json" }, duplicateHeaders: status === 200 ? ["content-type"] : [],
      body: Buffer.from(JSON.stringify({ ok: true, result: hookInfo })),
    })), { message: "Telegram не подтвердил состояние webhook" });
  }
  for (const manage of [registerWebhook, checkWebhook]) {
    for (const invalid of ["http://127.0.0.1", "https://agat.example:3000"]) {
      let posted = false;
      await assert.rejects(manage(config.telegram!, invalid, () => {}, async () => {
        posted = true;
        throw new Error(token + secret);
      }), /HTTPS origin/);
      assert.equal(posted, false);
    }
  }
});

function telegramStub(t: TestContext, response: (route: string, body: string) => unknown, lookup: (name: string) => void = () => {},
  trace: (phase: string) => void = () => {}, opened?: (options: https.RequestOptions) => void) {
  const calls: string[] = [];
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(dns, "lookup", async (name: string) => {
    trace("dns");
    lookup(name);
    return [{ address: "2001:4860:abcd::1", family: 6 }];
  });
  t.mock.method(https, "request", (options: https.RequestOptions, receive: (message: EventEmitter) => void) => {
    trace("open");
    opened?.(options);
    const path = String(options.path);
    calls.push(path);
    let body = "";
    const request = new EventEmitter();
    return Object.assign(request, {
      setTimeout() {},
      write(bytes: Buffer) { trace("write"); body += bytes.toString(); },
      end() {
        trace("end");
        queueMicrotask(async () => {
          trace("ack");
          let payload: unknown;
          try {
            const pending = response(path, body);
            payload = pending instanceof Promise ? await pending : pending;
          } catch (error) {
            request.emit("error", error);
            return;
          }
          if (payload instanceof Error) {
            request.emit("error", payload);
            return;
          }
          const reply = Object.assign(new EventEmitter(), { statusCode: 200, headers: { "content-type": "application/json" } });
          receive(reply);
          reply.emit("data", Buffer.from(JSON.stringify(payload)));
          reply.emit("end");
        });
      },
    });
  });
  syncBuiltinESMExports();
  return calls;
}

for (const operation of ["register", "check"] as const) {
  const path = base + "telegram/" + operation;
  const route = "/bot" + token + (operation === "register" ? "/setWebhook" : "/getWebhookInfo");

  test("Telegram " + operation + " locks only through request.end and rechecks the configuration", async t => {
    const f = fixture(t);
    const peer = f.newStore();
    peer.db.exec("PRAGMA busy_timeout = 0");
    t.after(() => peer.close());
    const trace: [string, boolean][] = [];
    let payload: unknown;
    const calls = telegramStub(t, (_path, body) => {
      payload = JSON.parse(body);
      return { ok: true, result: operation === "register" ? true : hookInfo };
    }, undefined, phase => {
      try { peer.db.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if (!(error instanceof Error) || !/locked|busy/i.test(error.message)) throw error;
        trace.push([phase, false]);
        return;
      }
      peer.db.exec("ROLLBACK");
      trace.push([phase, true]);
    });
    const result = await f.chat.request(f.actor, "POST", path, {});
    assert.deepEqual(calls, [route]);
    assert.deepEqual(result, operation === "register" ? { registered: true } : expectedInfo);
    assert.deepEqual(payload, operation === "register"
      ? { url: hookInfo.url, secret_token: secret, allowed_updates: ["message"], max_connections: 1 } : {});
    assert.deepEqual(trace, [["dns", true], ["open", false], ["write", false], ["end", false], ["ack", true]]);
  });

  for (const change of ["revoke", "scope", "project", "rotate", "stop", "late", "uncertain"] as const) {
    test("Telegram " + operation + " handles " + change + " without retry or upstream details", async t => {
      const f = fixture(t);
      const peer = f.newStore();
      const current = structuredClone(config);
      const service = new ChatService(f.store, f.ids, current);
      t.after(() => { service.stop(); peer.close(); });
      const revoke = () => peer.db.prepare("UPDATE local_identity_credentials SET expires_at = 0 WHERE id = ?")
        .run(f.principal.credential.id);
      const calls = telegramStub(t, () => {
        if (change === "late") revoke();
        return change === "uncertain" ? { ok: false, description: secret + token }
          : { ok: true, result: operation === "register" ? true : hookInfo };
      }, () => {
        if (change === "revoke") revoke();
        if (change === "scope") peer.db.prepare("UPDATE local_identity_credentials SET scopes_json = ? WHERE id = ?")
          .run('["read","run"]', f.principal.credential.id);
        if (change === "project") current.telegram!.project = "other";
        if (change === "rotate") current.telegram!.secret += "_";
        if (change === "stop") service.stop();
      });
      const status = { revoke: 401, scope: 403, project: 409, rotate: 409, stop: 503, late: 401, uncertain: 502 }[change];
      await assert.rejects(service.request(f.actor, "POST", path, {}), (error: Error & { status?: number }) => {
        assert.equal(error.status, status);
        assert.ok(!error.message.includes(secret) && !error.message.includes(token));
        return true;
      });
      assert.deepEqual(calls, change === "late" || change === "uncertain" ? [route] : []);
    });
  }
}

test("webhook administration accepts only the installation administrator and fixed settings over HTTP", async t => {
  const f = fixture(t);
  const calls = telegramStub(t, path => ({ ok: true, result: path.endsWith("getWebhookInfo") ? hookInfo : true }));
  const server = createCoordinatorServer({ ...loadConfig(), localAuthOrigin: origin, authMode: "local", chat: config,
    deploymentProfile: "lite", oidcEnabled: false, temporalEnabled: false, serveWeb: false, allowedOrigins: [origin] }, f.store);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const key = (projects: string[], scopes: ("admin" | "read" | "run")[]) => f.ids.issueCredential(f.actor.subject, {
      roles: ["admin"], projectIds: projects, purpose: "personal", label: "test", application: "test", scopes,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }).token;
    const projectKey = key(["alpha"], ["admin", "read", "run"]);
    const limited = key(["*"], ["read", "run"]);
    const post = (action: string, token: string | null = f.principal.token, input: unknown = {}, project = "alpha") =>
      fetch(`http://127.0.0.1:${address.port}${base}telegram/${action}`, { method: "POST",
        headers: { "x-agat-project-id": project, "content-type": "application/json",
          ...(token && { authorization: "Bearer " + token }) }, body: JSON.stringify(input) });
    for (const action of ["register", "check", "control", "disable", "enable", "unregister"]) {
      assert.equal((await post(action, null)).status, 401);
      assert.equal((await post(action, projectKey)).status, 403);
      assert.equal((await post(action, limited)).status, 403);
      assert.equal((await post(action, undefined, {}, "default")).status, 403);
      assert.equal((await post(action + "?url=redirect")).status, 400);
      for (const input of [[], null, "url", { url: "https://elsewhere.invalid" }, { secret_token: "other" }]) {
        assert.equal((await post(action, undefined, input)).status, 400);
      }
    }
    assert.equal(calls.length, 0);
    for (const action of ["register", "check"]) {
      const result = await post(action);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.deepEqual(await result.json(), action === "register" ? { registered: true } : expectedInfo);
    }
    const preview = await (await post("control")).json();
    assert.equal(preview.enabled, true);
    f.store.db.exec(`CREATE TRIGGER fail_outbound_audit BEFORE INSERT ON events WHEN NEW.type = 'chat.telegram.disabled'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    const failed = await post("disable", undefined, { controlVersion: preview.controlVersion, confirmClose: true });
    assert.equal(failed.status, 503);
    assert.doesNotMatch(await failed.text(), /audit unavailable/);
    f.store.db.exec("DROP TRIGGER fail_outbound_audit");
    const disabled = await post("disable", undefined, { controlVersion: preview.controlVersion, confirmClose: true });
    assert.equal(disabled.status, 200);
    const send = () => fetch(`http://127.0.0.1:${address.port}${base}telegram/webhook`, {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": secret, "content-type": "application/json" },
      body: JSON.stringify(update(3, "hello")),
    });
    assert.equal((await send()).status, 503);
    const paused = await (await post("control")).json();
    assert.equal(paused.enabled, false);
    assert.equal((await post("enable", undefined, { controlVersion: paused.controlVersion })).status, 200);
    assert.equal((await send()).status, 200);
    assert.deepEqual(calls, ["/bot" + token + "/setWebhook", "/bot" + token + "/getWebhookInfo"]);
    calls.length = 0;
    const { controlVersion } = await (await post("control")).json();
    const other = key(["*"], ["admin", "read"]);
    assert.equal((await post("check", other, { controlVersion })).status, 409);
    const reviewed = await post("check", undefined, { controlVersion });
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.headers.get("cache-control"), "no-store");
    const info = await reviewed.json();
    const { webhookVersion } = info;
    assert.match(webhookVersion, /^[0-9a-f]{64}$/);
    const binding = { installationId: "123456", controlVersion, webhookVersion };
    assert.deepEqual(info, { ...expectedInfo, ...binding });
    const request = { controlVersion, webhookVersion };
    assert.equal((await post("register", other, request)).status, 409);
    const registered = await post("register", undefined, request);
    assert.equal(registered.status, 200);
    assert.deepEqual(await registered.json(), { registered: true, ...binding });
    assert.equal((await post("register", undefined, request)).status, 409);
    assert.deepEqual(calls.map(call => call.split("/").at(-1)), ["getWebhookInfo", "getWebhookInfo", "setWebhook"]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

for (const operation of ["register", "check"]) {
  for (const phase of ["dns", "ack"]) {
    test("webhook administration rechecks the UI session at " + phase + " for " + operation, async t => {
      const f = fixture(t);
      const peer = f.newStore();
      t.after(() => peer.close());
      let changed = 0;
      const calls = telegramStub(t, () => ({ ok: true, result: operation === "register" ? true : hookInfo }),
        undefined, current => {
          if (current === phase) changed += Number(peer.db.prepare("DELETE FROM local_identity_sessions WHERE credential_id = ?")
            .run(f.principal.credential.id).changes);
        });
      const server = createCoordinatorServer({ ...loadConfig(), localAuthOrigin: origin, authMode: "local", chat: config,
        deploymentProfile: "lite", oidcEnabled: false, temporalEnabled: false, serveWeb: false, allowedOrigins: [origin] }, f.store);
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
      try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const host = "http://127.0.0.1:" + address.port;
        const headers = { origin, "content-type": "application/json", "x-agat-project-id": "alpha" };
        const login = await fetch(host + "/api/v1/auth/local/login", { method: "POST", headers,
          body: JSON.stringify({ token: f.principal.token }) });
        assert.equal(login.status, 200);
        const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
        const { csrfToken } = await login.json();
        const result = await fetch(host + base + "telegram/" + operation, { method: "POST", body: "{}",
          headers: { ...headers, cookie, "x-agat-csrf-token": csrfToken } });
        assert.equal(changed, 1);
        assert.equal(f.ids.verify(f.principal.token).subject, f.actor.subject);
        assert.equal(result.status, 401);
        assert.doesNotMatch(await result.text(), /pendingUpdateCount|configuration|registered/);
        assert.equal(calls.length, phase === "dns" ? 0 : 1);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  }
}

test("webhook administration requires an existing project even with a global administrator", async t => {
  const f = fixture(t);
  const calls = telegramStub(t, () => ({ ok: true, result: true }));
  const current = structuredClone(config);
  current.telegram!.project = "absent";
  const chat = new ChatService(f.store, f.ids, current);
  t.after(() => chat.stop());
  for (const operation of ["register", "check"]) {
    const actor = { ...f.actor, projectId: "absent" };
    await assert.rejects(chat.request(actor, "POST", base + "telegram/" + operation, {}), { status: 409 });
  }
  assert.deepEqual(calls, []);
});

function localBot(f: ReturnType<typeof fixture>) {
  const post = (op: string, data: unknown = {}) => f.chat.request(f.actor, "POST", base + "telegram/" + op, data);
  const read = () => post("control") as Promise<{
    controlVersion: string; installationId: string; enabled: boolean; openConversations: number;
  }>;
  const disable = async () => post("disable", { controlVersion: (await read()).controlVersion, confirmClose: true });
  const enable = async () => post("enable", { controlVersion: (await read()).controlVersion });
  return { post, read, disable, enable };
}

test("local bot control survives restarts, keeps an accepted run and never resumes the closed queue", async t => {
  const f = fixture(t);
  const control = localBot(f);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "private prompt");
  const first = await f.read(url);
  const run = first.turns[0]!.runId;
  const preview = await control.read();
  assert.equal(preview.openConversations, 1);
  assert.equal(preview.enabled, true);
  assert.equal(preview.installationId, "123456");
  assert.deepEqual(Object.keys(preview).sort(), ["controlVersion", "enabled", "installationId", "openConversations"]);
  const disabled = { installationId: "123456", enabled: false, closedConversations: 1 };
  assert.deepEqual(await control.disable(), disabled);
  assert.equal(f.store.getRun(run, "alpha")!.status, "queued");
  f.restart();
  assert.equal((await control.read()).enabled, false);
  const settings = await f.chat.request(f.actor, "GET", base + "config") as { telegram: unknown; telegramAdmin: boolean };
  assert.equal(settings.telegram, null);
  assert.equal(settings.telegramAdmin, true);
  assert.throws(() => f.receive(2, "/new"), { status: 503 });
  await assert.rejects(f.create({ bindingId: f.binding.id }), { status: 409 });
  assert.equal(f.finish("kept").run.id, run);
  await f.chat.pump();
  const saved = f.store.db.prepare("SELECT status, answer FROM chat_turns WHERE run = ?").get(run);
  assert.equal(saved?.status, "completed");
  assert.equal(saved?.answer, "kept");
  const after = await f.read(url);
  assert.equal(after.turns[0]!.answer, "kept");
  assert.deepEqual(after.deliveries.map(d => d.status), ["dead-letter"]);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(await control.enable(), { installationId: "123456", enabled: true, closedConversations: 0 });
  f.restart();
  f.receive(3, "orphan");
  const next = await f.create({ bindingId: f.binding.id });
  await f.chat.pump();
  assert.equal(f.sent.length, 0);
  const prior = after.deliveries[0]!;
  await assert.rejects(f.chat.request(f.actor, "POST", url + "/replay",
    { eventId: prior.eventId, deliveryVersion: prior.deliveryVersion }), { status: 409 });
  f.receive(4, "new prompt");
  await f.chat.pump();
  assert.equal((await f.read(next)).turns.length, 1);
  assert.equal(f.sent.length, 1);
  assert.notEqual(f.sent[0]!.event.eventId, prior.eventId);
  const audit = f.store.db.prepare("SELECT type, data_json FROM events WHERE type LIKE 'chat.telegram.%' ORDER BY id").all();
  assert.deepEqual(audit.map(row => row.type), ["chat.telegram.disabled", "chat.telegram.enabled"]);
  for (const value of [token, secret, preview.controlVersion, "private prompt", f.binding.id]) {
    assert.ok(!JSON.stringify(audit).includes(value));
  }
});

test("local bot control is explicit and bound to the exact conversations, credential, configuration and time", async t => {
  const f = fixture(t);
  const control = localBot(f);
  const first = await f.create({ bindingId: f.binding.id });
  const initial = (await control.read()).controlVersion;
  const disable = (controlVersion: string) => ({ controlVersion, confirmClose: true });
  for (const input of [{}, { controlVersion: initial }, { ...disable(initial), confirmClose: false },
    { ...disable(initial), installationId: "123456" }]) {
    await assert.rejects(control.post("disable", input), { status: 400 });
  }
  const nextKey = f.ids.issueCredential(f.actor.subject, { label: "other key", purpose: "personal", roles: ["admin"],
    projectIds: ["*"], application: "test", scopes: ["admin", "read"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const other = { ...f.ids.verify(nextKey.token), projectId: "alpha" };
  await assert.rejects(f.chat.request(other, "POST", base + "telegram/disable", disable(initial)), { status: 409 });
  const rotated = structuredClone(config);
  rotated.telegram!.token += "_";
  const changed = new ChatService(f.store, f.ids, rotated);
  t.after(() => changed.stop());
  await assert.rejects(changed.request(f.actor, "POST", base + "telegram/disable", disable(initial)), { status: 409 });
  await f.chat.request(f.actor, "POST", first + "/close", {});
  await f.create({ bindingId: f.binding.id });
  assert.equal((await control.read()).openConversations, 1);
  await assert.rejects(control.post("disable", disable(initial)), { status: 409 });
  const past = (await control.read()).controlVersion;
  f.advance(900_000);
  await assert.rejects(control.post("disable", disable(past)), { status: 409 });
  await control.disable();
  const saved = (await control.read()).controlVersion;
  await control.enable();
  await control.disable();
  await assert.rejects(control.post("enable", { controlVersion: saved }), { status: 409 });
  assert.equal((await control.read()).enabled, false);
});

test("local bot control is scoped to one bot and leaves the web dialog and callback active", async t => {
  const f = fixture(t);
  const other = structuredClone(config);
  other.telegram!.installation = "777";
  other.telegram!.token = "777:" + "y".repeat(40);
  other.telegram!.secret = "Y".repeat(40);
  const peer = new ChatService(f.store, f.ids, other);
  t.after(() => peer.stop());
  const binding = f.ids.createBinding({ subject: f.actor.subject, projectId: "alpha", installationId: "777",
    externalUserId: "23456", provider: "telegram" });
  const otherSession = await peer.request(f.actor, "POST", base + "conversations",
    { bindingId: binding.id, agentId: f.agent.id }) as { id: string };
  const url = await f.create({ bindingId: f.binding.id });
  const web = await f.create({ callback: true });
  f.receive(10, "/help");
  const state = localBot(f);
  const prior = await state.read();
  assert.equal(prior.openConversations, 1);
  await assert.rejects(peer.request(f.actor, "POST", base + "telegram/disable",
    { controlVersion: prior.controlVersion, confirmClose: true }), { status: 409 });
  await state.disable();
  assert.equal(f.store.db.prepare("SELECT closed FROM chat_sessions WHERE id = ?").get(otherSession.id)!.closed, 0);
  assert.equal((await f.read(url)).deliveries[0]!.status, "dead-letter");
  await f.chat.request(f.actor, "POST", web + "/turns", { eventId: "next", text: "web message" });
  f.finish("web result");
  await f.chat.pump();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.telegram, undefined);
  assert.equal(f.sent[0]!.event.type, "completed");
});

test("local bot control rolls back on failed queue, session, state or audit writes", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "/help");
  const state = localBot(f);
  const preview = await state.read();
  for (const fragment of [
    "INSERT ON chat_telegram_controls BEGIN SELECT RAISE(IGNORE)",
    "UPDATE OF status ON chat_outbox BEGIN SELECT RAISE(IGNORE)",
    "UPDATE OF closed ON chat_sessions BEGIN SELECT RAISE(IGNORE)",
    "INSERT ON events WHEN NEW.type = 'chat.telegram.disabled' BEGIN SELECT RAISE(ABORT, 'audit unavailable')",
  ]) {
    f.store.db.exec("CREATE TRIGGER no_change BEFORE " + fragment + "; END");
    await assert.rejects(state.disable(), (error: ChatError) => {
      assert.equal(error.status, 503);
      assert.doesNotMatch(error.message, /audit unavailable/);
      return true;
    });
    f.store.db.exec("DROP TRIGGER no_change");
    assert.deepEqual(await state.read(), preview);
    assert.equal((await f.read(url)).deliveries[0]!.status, "pending");
  }
  await state.disable();
  assert.equal((await state.read()).enabled, false);
  f.store.db.exec("CREATE TRIGGER no_enable BEFORE UPDATE ON chat_telegram_controls BEGIN SELECT RAISE(IGNORE); END");
  await assert.rejects(state.enable(), { status: 503 });
  assert.equal((await state.read()).enabled, false);
});

for (const phase of ["before", "after"] as const) {
  test("local bot control from another connection during delivery " + phase + " handoff", async t => {
    const f = fixture(t);
    const peer = f.newStore();
    const service = new ChatService(peer, new LocalIdentityProvider(peer.db, origin), config);
    t.after(() => { service.stop(); peer.close(); });
    const url = await f.create({ bindingId: f.binding.id });
    f.receive(1, "/help");
    let starts = 0, disabled = false;
    const worker = new ChatService(f.store, f.ids, config, async (_item, check, dispatch) => {
      check();
      const start = () => dispatch!(() => { starts++; });
      if (phase === "after") start();
      const preview = await service.request(f.actor, "POST", base + "telegram/control", {}) as { controlVersion: string };
      await service.request(f.actor, "POST", base + "telegram/disable",
        { controlVersion: preview.controlVersion, confirmClose: true });
      disabled = true;
      if (phase === "before") start();
      return { status: "retry", delaySeconds: 2 };
    }, () => Date.now() + 5000);
    t.after(() => worker.stop());
    await worker.pump();
    assert.equal(disabled, true);
    assert.equal(starts, phase === "after" ? 1 : 0);
    assert.equal((await f.read(url)).deliveries[0]!.status, "dead-letter");
    await localBot(f).enable();
    f.advance(60000);
    await f.chat.pump();
    assert.equal(f.sent.length, 0);
  });
}

for (const variant of ["installation", "project"] as const) {
  test("local bot control leaves queued messages for another " + variant + " on shared SQLite", async t => {
    const f = fixture(t);
    const current = structuredClone(config);
    const bot = current.telegram!;
    if (variant === "installation") {
      bot.installation = "777";
      bot.token = "777:" + "K".repeat(40);
    } else bot.project = "default";
    const actor = { ...f.actor, projectId: bot.project };
    const agent = f.store.createAgent({ name: "Other", role: "Analyst", systemPrompt: "Test", model: "synthetic" }, bot.project);
    const binding = f.ids.createBinding({ subject: actor.subject, projectId: bot.project, installationId: bot.installation,
      externalUserId: "23456", provider: "telegram" });
    const peer = f.newStore();
    const sent: Delivery[] = [];
    let now = Date.now();
    const service = new ChatService(peer, new LocalIdentityProvider(peer.db, origin), current, async (entry, check, dispatch) => {
      check();
      dispatch!(() => sent.push(entry));
      return { status: "delivered" };
    }, () => now);
    t.after(() => { service.stop(); peer.close(); });
    const opened = await service.request(actor, "POST", base + "conversations",
      { bindingId: binding.id, agentId: agent.id }) as { id: string };
    const incoming = update(10, "/help");
    now += 1000;
    incoming.message.date = Math.floor(now / 1000);
    service.receiveTelegram(bot.secret, incoming);
    const status = () => f.store.db.prepare("SELECT status FROM chat_outbox WHERE session = ?").get(opened.id)!.status;
    assert.equal(status(), "pending");
    f.advance(5000);
    await localBot(f).disable();
    await f.chat.pump();
    assert.equal(status(), "pending");
    assert.equal(f.sent.length, 0);
    await service.pump();
    assert.equal(sent.length, 1);
    assert.equal(status(), "delivered");
  });
}

for (const cleanup of ["delete", "expire"] as const) {
  test("local bot control preserves an accepted run after closed history cleanup by " + cleanup, async t => {
    const f = fixture(t);
    const url = await f.create({ bindingId: f.binding.id });
    f.receive(1, "keep this run");
    const turn = (await f.read(url)).turns[0]!;
    await localBot(f).disable();
    if (cleanup === "delete") await f.chat.request(f.actor, "DELETE", url, { turnId: turn.id });
    else {
      f.advance(31 * 86_400_000);
      await f.chat.pump();
    }
    assert.equal(f.store.db.prepare("SELECT 1 FROM chat_turns WHERE run = ?").get(turn.runId), undefined);
    assert.equal(f.store.getRun(turn.runId, "alpha")!.status, "queued");
    assert.equal(f.finish("standalone").run.id, turn.runId);
    assert.equal(f.store.getRun(turn.runId, "alpha")!.status, "completed");
  });
}

async function webhookRemoval(f: ReturnType<typeof fixture>) {
  const control = localBot(f);
  await control.disable();
  const preview = await control.read();
  const data = { controlVersion: preview.controlVersion, confirmRemove: true };
  return { control, data, remove: () => control.post("unregister", data) };
}

for (const state of ["matches", "settings", "absent", "other", "ambiguous", "failed"] as const) {
  test("webhook removal checks the configured destination and keeps pending updates for " + state, async t => {
    const f = fixture(t);
    const { control, remove, data } = await webhookRemoval(f);
    const info = "/bot" + token + "/getWebhookInfo";
    const drop = "/bot" + token + "/deleteWebhook";
    const bodies: unknown[] = [];
    const calls = telegramStub(t, (route, body) => {
      bodies.push(JSON.parse(body));
      if (route === info) {
        if (state === "failed") return { ok: false, description: secret };
        const address = state === "absent" ? "" : state === "other" ? "https://other.invalid/" + token : hookInfo.url;
        return { ok: true, result: { ...hookInfo, url: address, max_connections: state === "settings" ? 5 : 1 } };
      }
      return state === "ambiguous" ? { ok: true, result: true, error_code: 500, description: token } : { ok: true, result: true };
    });
    if (state === "other" || state === "failed" || state === "ambiguous") {
      await assert.rejects(remove(), (error: ChatError) => {
        assert.equal(error.status, state === "other" ? 409 : 502);
        assert.ok(!error.message.includes(secret) && !error.message.includes(token));
        return true;
      });
    } else assert.deepEqual(await remove(), { registered: false, removed: state !== "absent" });
    const changed = ["matches", "settings", "ambiguous"].includes(state);
    assert.deepEqual(calls, changed ? [info, drop] : [info]);
    assert.deepEqual(bodies, changed ? [{}, { drop_pending_updates: false }] : [{}]);
    const after = await control.read();
    assert.equal(after.enabled, false);
    assert.notEqual(after.controlVersion, data.controlVersion);
    assert.equal("webhookBusy" in after, state === "ambiguous");
    await assert.rejects(remove(), { status: 409 });
    assert.equal(calls.length, changed ? 2 : 1);
  });
}

test("webhook removal requires a stopped channel, a live preview and explicit acknowledgement", async t => {
  const f = fixture(t);
  const control = localBot(f);
  const calls = telegramStub(t, () => ({ ok: true, result: true }));
  const old = (await control.read()).controlVersion;
  await assert.rejects(control.post("unregister", { controlVersion: old, confirmRemove: true }), { status: 409 });
  const { data, remove } = await webhookRemoval(f);
  for (const bad of [{}, { confirmRemove: true }, { ...data, confirmRemove: false }, { ...data, drop_pending_updates: true }]) {
    await assert.rejects(control.post("unregister", bad), { status: 400 });
  }
  await assert.rejects(control.post("unregister", { ...data, controlVersion: old }), { status: 409 });
  f.advance(900_000);
  await assert.rejects(remove(), { status: 409 });
  await assert.rejects(control.post("register", { controlVersion: old }), { status: 409 });
  assert.deepEqual(calls, []);
});

test("webhook removal blocks overlapping mutations and local enable, including on a second connection", async t => {
  const f = fixture(t);
  const { remove, control, data } = await webhookRemoval(f);
  const peer = f.newStore();
  const service = new ChatService(peer, new LocalIdentityProvider(peer.db, origin), config);
  t.after(() => { service.stop(); peer.close(); });
  const post = (action: string, body: object) => service.request(f.actor, "POST", base + "telegram/" + action, body);
  const calls = telegramStub(t, path => ({ ok: true, result: path.endsWith("getWebhookInfo") ? hookInfo : true }));
  const working = remove();
  const attempts = [
    post("register", {}), post("unregister", data), post("check", {}),
    post("enable", { controlVersion: data.controlVersion }),
  ];
  await Promise.all(attempts.map(work => assert.rejects(work, { status: 409 })));
  assert.deepEqual(await working, { registered: false, removed: true });
  assert.equal(calls.length, 2);
  assert.equal((await control.read()).enabled, false);
  await control.enable();
  assert.equal((await control.read()).enabled, true);
});

for (const change of ["token", "revoke", "expire", "replace", "version"] as const) {
  test("webhook removal rechecks " + change + " between the query and delete handoff", async t => {
    const f = fixture(t);
    const { control, data } = await webhookRemoval(f);
    if (change === "version") f.advance(899_000);
    const current = structuredClone(config);
    const now = Number(data.controlVersion.split(".")[0]) - (change === "version" ? 1000 : 900_000);
    let time = now, queries = 0;
    const service = new ChatService(f.store, f.ids, current, undefined, () => time);
    t.after(() => service.stop());
    const calls = telegramStub(t, () => ({ ok: true, result: hookInfo }), () => {
      if (++queries !== 2) return;
      if (change === "expire") time += 60_000;
      if (change === "version") time += 1000;
      if (change === "replace") f.store.db.exec("UPDATE chat_telegram_webhooks SET id = 'new-operation'");
      if (change === "token") current.telegram!.token += "_";
      if (change === "revoke") f.store.db.prepare("UPDATE local_identity_credentials SET expires_at = 0 WHERE id = ?")
        .run(f.principal.credential.id);
    });
    await assert.rejects(service.request(f.actor, "POST", base + "telegram/unregister", data),
      { status: change === "revoke" ? 401 : 409 });
    assert.equal(queries, 2);
    assert.deepEqual(calls, ["/bot" + token + "/getWebhookInfo"]);
    if (change !== "revoke") {
      const status = await control.read();
      assert.equal(status.enabled, false);
      assert.equal("webhookBusy" in status, change === "replace");
    }
  });
}

test("webhook removal after a lost receipt never repeats on restart or expires a newer operation", async t => {
  const f = fixture(t);
  const { remove, control } = await webhookRemoval(f);
  const calls = telegramStub(t, path => path.endsWith("getWebhookInfo")
    ? { ok: true, result: hookInfo } : new Error("connection closed " + secret));
  await assert.rejects(remove(), (error: ChatError) => {
    assert.equal(error.status, 502);
    assert.ok(!error.message.includes(secret));
    return true;
  });
  f.restart();
  const pending = await control.read();
  assert.equal("webhookBusy" in pending, true);
  await assert.rejects(control.enable(), { status: 409 });
  await assert.rejects(control.post("register"), { status: 409 });
  f.advance(60_000);
  await f.chat.pump();
  assert.deepEqual(calls, ["/bot" + token + "/getWebhookInfo", "/bot" + token + "/deleteWebhook"]);
  assert.equal("webhookBusy" in await control.read(), false);
  await assert.rejects(control.post("enable", { controlVersion: pending.controlVersion }), { status: 409 });
  assert.deepEqual(await control.post("check"), expectedInfo);
  assert.equal((await control.read()).enabled, false);
  assert.equal(calls.length, 3);
});

test("webhook removal controls allow a local stop while a register request is resolving DNS", async t => {
  const f = fixture(t);
  const control = localBot(f);
  const calls = telegramStub(t, () => ({ ok: true, result: true }));
  const registration = control.post("register", { controlVersion: (await control.read()).controlVersion });
  const stopped = control.disable();
  await assert.rejects(registration, { status: 409 });
  assert.deepEqual(await stopped, { installationId: "123456", enabled: false, closedConversations: 0 });
  assert.equal((await control.read()).enabled, false);
  assert.equal(calls.length, 0);
});

for (const source of ["enabled", "binding", "late"] as const) {
  test("webhook removal respects another project's use of the same bot via " + source, async t => {
    const f = fixture(t);
    const peer = f.newStore();
    t.after(() => peer.close());
    const auth = new LocalIdentityProvider(peer.db, origin);
    const other = () => auth.createBinding({ subject: f.actor.subject, projectId: "default", installationId: "123456",
      externalUserId: "789", provider: "telegram" });
    if (source === "enabled") peer.db.exec(`INSERT INTO chat_telegram_controls(project,installation,enabled,revision)
      VALUES ('default','123456',1,'revision')`);
    if (source === "binding") other();
    const { remove, control } = await webhookRemoval(f);
    let dns = 0;
    const calls = telegramStub(t, path => ({ ok: true, result: path.endsWith("getWebhookInfo") ? hookInfo : true }),
      () => { if (++dns === 2 && source === "late") other(); });
    await assert.rejects(remove(), { status: 409 });
    await assert.rejects(control.post("register"), { status: 409 });
    assert.deepEqual(calls, source === "late" ? ["/bot" + token + "/getWebhookInfo"] : []);
    const status = await control.read();
    assert.equal(status.enabled, false);
    assert.ok("webhookShared" in status);
    assert.ok(!JSON.stringify(status).includes("default"));
    peer.db.exec(`INSERT INTO chat_telegram_controls(project,installation,enabled,revision)
      VALUES ('default','123456',0,'disabled') ON CONFLICT(project,installation)
      DO UPDATE SET enabled = 0, revision = excluded.revision`);
    const fresh = await control.read();
    assert.equal("webhookShared" in fresh, false);
    assert.deepEqual(await control.post("unregister", { controlVersion: fresh.controlVersion, confirmRemove: true }),
      { registered: false, removed: true });
  });
}

test("webhook removal reserves time for the mutation even after a long preflight pause", async t => {
  const f = fixture(t);
  const { remove, control } = await webhookRemoval(f);
  let dns = 0;
  const calls = telegramStub(t, path => path.endsWith("getWebhookInfo") ? { ok: true, result: hookInfo }
    : new Error("lost confirmation"), () => { if (++dns === 2) f.advance(59_999); });
  await assert.rejects(remove(), { status: 502 });
  assert.equal(calls.length, 2);
  f.advance(59_999);
  await assert.rejects(control.enable(), { status: 409 });
  assert.equal("webhookBusy" in await control.read(), true);
  f.advance(1);
  assert.equal("webhookBusy" in await control.read(), false);
});

for (const failure of ["ignored", "commit"] as const) {
  test("webhook removal never starts a mutation when reserving time fails at " + failure, async t => {
    const f = fixture(t);
    const { remove, control } = await webhookRemoval(f);
    const calls = telegramStub(t, path => ({ ok: true, result: path.endsWith("getWebhookInfo") ? hookInfo : true }));
    const db = f.store.db;
    db.exec(`CREATE TABLE delayed_check (project TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_renew BEFORE UPDATE OF deadline ON chat_telegram_webhooks WHEN NEW.deadline > 0
      BEGIN ${failure === "ignored" ? "SELECT RAISE(IGNORE)" : "INSERT INTO delayed_check VALUES ('absent')"}; END;`);
    await assert.rejects(remove(), { status: 503 });
    assert.deepEqual(calls, ["/bot" + token + "/getWebhookInfo"]);
    assert.equal(db.prepare("SELECT 1 FROM delayed_check").get(), undefined);
    const after = await control.read();
    assert.equal(after.enabled, false);
    assert.equal("webhookBusy" in after, false);
  });
}

async function webhookReview(control: ReturnType<typeof localBot>) {
  const { controlVersion } = await control.read();
  const result = await control.post("check", { controlVersion }) as {
    controlVersion: string; installationId: string; configuration: string; webhookVersion: string;
  };
  assert.equal(result.controlVersion, controlVersion);
  assert.equal(result.installationId, "123456");
  assert.match(result.webhookVersion, /^[0-9a-f]{64}$/);
  const receipt = { controlVersion, webhookVersion: result.webhookVersion, installationId: "123456" };
  return { data: { controlVersion, webhookVersion: result.webhookVersion }, receipt, result };
}

for (const op of ["register", "unregister"]) {
  for (const initial of ["matches", "other-settings", "absent"] as const) {
    test("a reviewed webhook " + op + " checks destination and keeps pending updates from " + initial, async t => {
      const f = fixture(t);
      const control = localBot(f);
      if (op === "unregister") await control.disable();
      const info = { ...hookInfo, max_connections: initial === "other-settings" ? 5 : 1,
        url: initial === "absent" ? "" : hookInfo.url };
      const calls = telegramStub(t, route => ({ ok: true, result: route.endsWith("getWebhookInfo") ? { ...info } : true }));
      const { data, receipt, result } = await webhookReview(control);
      assert.equal(result.configuration, initial);
      info.pending_update_count++;
      info.last_error_date++;
      info.ip_address = "192.0.2.49";
      const remove = op === "unregister";
      const request = { ...data, ...(remove && { confirmRemove: true }) };
      const response = await control.post(op, request);
      assert.deepEqual(response, { ...receipt, registered: !remove, ...(remove && { removed: initial !== "absent" }) });
      assert.deepEqual(calls.map(call => call.split("/").at(-1)), ["getWebhookInfo", "getWebhookInfo",
        ...(remove ? initial === "absent" ? [] : ["deleteWebhook"] : ["setWebhook"])]);
      await assert.rejects(control.post(op, request), { status: 409 });
    });
  }

  for (const change of ["destination", "connections", "certificate", "updates", "foreign", "tampered", "disappeared", "error"]) {
    test("a reviewed webhook " + op + " stops before changing registration after " + change, async t => {
      const f = fixture(t);
      const control = localBot(f);
      if (op === "unregister") await control.disable();
      const info = { ...hookInfo, max_connections: 3,
        url: change === "foreign" ? "https://another.invalid/" + secret : hookInfo.url };
      let failed = false;
      const calls = telegramStub(t, () => failed ? { ok: false, description: secret } : { ok: true, result: { ...info } });
      const { data, result } = await webhookReview(control);
      assert.equal(result.configuration, change === "foreign" ? "other-address" : "other-settings");
      assert.ok(!JSON.stringify(result).includes(secret));
      if (change === "destination") info.url = "https://new.invalid";
      if (change === "disappeared") info.url = "";
      if (change === "connections") info.max_connections++;
      if (change === "certificate") info.has_custom_certificate = true;
      if (change === "updates") info.allowed_updates = ["message", "poll"];
      if (change === "tampered") data.webhookVersion = "0".repeat(64);
      if (change === "error") failed = true;
      await assert.rejects(control.post(op, { ...data, ...(op === "unregister" && { confirmRemove: true }) }),
        (error: ChatError) => error.status === (failed ? 502 : 409) && !error.message.includes(secret));
      assert.deepEqual(calls.map(call => call.split("/").at(-1)), ["getWebhookInfo", "getWebhookInfo"]);
      assert.equal((await control.read()).enabled, op === "register");
    });
  }
}

test("a webhook review requires matching local and remote versions, a fixed address and a live snapshot", async t => {
  const f = fixture(t);
  const control = localBot(f);
  const calls = telegramStub(t, () => ({ ok: true, result: hookInfo }));
  const { data } = await webhookReview(control);
  for (const bad of [{ webhookVersion: data.webhookVersion }, { ...data, webhookVersion: "" },
    { ...data, webhookVersion: null }, { ...data, webhookVersion: data.webhookVersion + "0" },
    { ...data, url: "https://other.invalid" }, { ...data, confirmRemove: true }]) {
    await assert.rejects(control.post("register", bad), { status: 400 });
  }
  await assert.rejects(control.post("check", data), { status: 400 });
  await assert.rejects(control.post("unregister", data), { status: 400 });
  await assert.rejects(control.post("unregister", { ...data, confirmRemove: true }), { status: 409 });
  f.advance(900_000);
  await assert.rejects(control.post("check", { controlVersion: data.controlVersion }), { status: 409 });
  await assert.rejects(control.post("register", data), { status: 409 });
  assert.equal(calls.length, 1);
});

test("a reviewed webhook version cannot be paired with another valid local preview", async t => {
  const f = fixture(t);
  const control = localBot(f);
  const calls = telegramStub(t, () => ({ ok: true, result: hookInfo }));
  const { data } = await webhookReview(control);
  f.advance(500);
  const fresh = await control.read();
  assert.notEqual(data.controlVersion, fresh.controlVersion);
  await assert.rejects(control.post("register", { ...data, controlVersion: fresh.controlVersion }), { status: 409 });
  assert.deepEqual(calls.map(call => call.split("/").at(-1)), ["getWebhookInfo", "getWebhookInfo"]);
});

for (const phase of ["check-receipt", "register-preflight", "register-dispatch"]) {
  test("a changed local conversation set stops the reviewed webhook at " + phase, async t => {
    const f = fixture(t);
    await f.create({ bindingId: f.binding.id });
    const control = localBot(f);
    const close = () => f.store.db.prepare("UPDATE chat_sessions SET closed=1 WHERE binding=?").run(f.binding.id);
    let replies = 0;
    let lookups = 0;
    const calls = telegramStub(t, () => {
      replies++;
      if ((phase === "check-receipt" && replies === 1) || (phase === "register-preflight" && replies === 2)) close();
      return { ok: true, result: hookInfo };
    }, () => {
      lookups++;
      if (phase === "register-dispatch" && lookups === 3) close();
    });
    if (phase === "check-receipt") {
      await assert.rejects(webhookReview(control), { status: 409 });
    } else {
      const { data } = await webhookReview(control);
      await assert.rejects(control.post("register", data), { status: 409 });
    }
    assert.equal((await control.read()).openConversations, 0);
    assert.ok(calls.every(call => call.endsWith("/getWebhookInfo")));
  });
}

async function withTelegramIngress(t: TestContext, f: ReturnType<typeof fixture>,
  run: (post: (body: string, suppliedSecret?: string) => Promise<Response>) => Promise<void>,
  delivery: "local" | "mock-https" = "local") {
  // Only the in-process HTTPS fixture exercises the background delivery timer.
  const paused = delivery === "local" ? t.mock.method(ChatService.prototype, "pump", async () => {}) : undefined;
  const server = createCoordinatorServer({ ...loadConfig(), localAuthOrigin: origin, authMode: "local", chat: config,
    deploymentProfile: "lite", oidcEnabled: false, temporalEnabled: false, serveWeb: false, allowedOrigins: [origin] }, f.store);
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address !== "string");
    await run((body, suppliedSecret = secret) =>
      fetch("http://127.0.0.1:" + address.port + base + "telegram/webhook", {
        signal: AbortSignal.any([t.signal, AbortSignal.timeout(12_000)]),
        method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": suppliedSecret }, body,
      }));
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    paused?.mock.restore();
  }
}

test("Telegram ingress rejects duplicate fields and rounded identifiers before recording a message", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  const item = update(11, "first");
  item.message.date += 2;
  const body = JSON.stringify(item);
  await withTelegramIngress(t, f, async post => {
    const ambiguous = [
      body.replace('"update_id":11', '"update_id":9,"update_id":11'),
      body.replace('"message":', '"message":{},"message":'),
      body.replace('"text":"first"', '"te\\u0078t":"/new","text":"first"'),
      body.replace('"from":', '"from":{"id":1},"from":'),
      body.replace('"chat":', '"chat":{"id":1},"chat":'),
      body.replace('"id":23456', '"id":11,"i\\u0064":23456'),
      body.replace('"update_id":11', '"update_id":11.00000000000000001'),
      body.replace('"message_id":2011', '"message_id":2011.00000000000001'),
      body.replace('"id":23456', '"id":23456.00000000000001'),
      body.replace('"chat":{"id":23456', '"chat":{"id":23456.00000000000001'),
      body.replace('"id":23456', '"id":2.3456e4'),
      body.replace('"date":' + item.message.date, '"date":' + item.message.date + '.00000001'),
      body.replace('"first"', '"\\ud800"'),
    ];
    assert.equal((await post(ambiguous[0]!, "wrong")).status, 401);
    for (const raw of ambiguous) {
      assert.notEqual(raw, body);
      const result = await post(raw);
      assert.equal(result.status, 400);
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(await result.text(), /23456|first|\/new/);
    }
    assert.equal(f.count(), 0);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM chat_inbox").get()!.n, 0);
    // Decimals and quoted text outside the selected fields are not commands or caller identity.
    const reply = { ...item, message: { ...item.message, reply_to_message: {
      text: "/new", from: { id: 91 }, location: { longitude: 23.451, latitude: 34.789 },
    }, quote: { text: "/cancel", position: 0 }, link_preview_options: { is_disabled: true },
      effect_id: "effect", entities: [{ type: "bold", offset: 0, length: 3 }] } };
    assert.equal((await post(JSON.stringify(reply))).status, 200);
    const history = await f.read(url);
    assert.deepEqual(history.turns.map(turn => turn.prompt), ["first"]);
    assert.equal(history.deliveries.length, 1);
    assert.equal((await post(body)).status, 200);
    assert.deepEqual(await f.read(url), history);
  });
});

test("only a single live private Telegram message from the bound user can change the active conversation", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "preserve this");
  const before = await f.read(url);
  const item = update(20, "/cancel");
  item.message.date += 3;
  await withTelegramIngress(t, f, async post => {
    const ignore = async (input: unknown) => {
      const result = await post(JSON.stringify(input));
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { ok: true });
    };
    for (const update_id of [0, -1]) await ignore({ ...item, update_id });
    await ignore({ ...item, edited_message: item.message });
    await ignore({ ...item, callback_query: { data: "/new" } });
    await ignore({ ...item, guest_message: item.message });
    await ignore({ update_id: 17, edited_message: item.message });
    await ignore({ ...item, message: { ...item.message, from: { id: 34891, is_bot: false },
      chat: { id: 34891, type: "private" } } });
    for (const patch of [
      { message_thread_id: 1 }, { is_topic_message: true }, { direct_messages_topic: { topic_id: 1 } },
      { sender_chat: item.message.chat }, { sender_business_bot: item.message.from }, { business_connection_id: "other" },
      { guest_query_id: "other" }, { guest_bot_caller_user: {} }, { guest_bot_caller_chat: {} },
      { receiver_user: {} }, { ephemeral_message_id: 1 }, { via_bot: {} }, { is_from_offline: true },
      { is_automatic_forward: true }, { edit_date: item.message.date }, { forward_origin: { type: "user" } },
      { forward_from: item.message.from }, { forward_from_chat: {} }, { forward_sender_name: "other" }, { forward_date: 1 },
      { forward_from_message_id: 13 }, { forward_signature: "other" },
      { photo: [{}] }, { caption: "text" }, { document: {} }, { poll: {} }, { web_app_data: {} }, { rich_message: {} },
      { has_protected_content: true }, { future_payload: {} }, { chat: { ...item.message.chat, is_direct_messages: true } },
      { chat: { id: 23457, type: "private" } }, { chat: { id: -34, type: "supergroup" } },
      { from: { id: 23456, is_bot: true } }, { from: { id: 23455, is_bot: false } },
    ]) await ignore({ ...item, message: { ...item.message, ...patch } });
    assert.deepEqual(await f.read(url), before);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM chat_inbox").get()!.n, 1);
    const accepted = await post(JSON.stringify(item));
    assert.equal(accepted.status, 200);
    assert.equal((await f.read(url)).turns[0]!.status, "cancelled");
  });
});

async function localChatModel(t: TestContext, marker: string, clipped = false) {
  const port = clipped ? undefined : process.env.AGAT_TEST_CHAT_OLLAMA_PORT;
  if (port !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Invalid local Ollama port");
  }
  const model = port ? "qwen3:8b" : "local-fixture";
  const inputs: unknown[] = [];
  const limits: unknown[] = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    let body;
    try {
      request.setEncoding("utf8");
      for await (const chunk of request) raw += chunk;
      body = JSON.parse(raw);
    } catch { response.writeHead(400).end(); return; }
    if (request.method !== "POST" || request.url !== "/api/chat" || body?.model !== model ||
        body.stream !== false || !Array.isArray(body.messages)) {
      response.writeHead(400).end();
      return;
    }
    inputs.push(body.messages);
    limits.push(body.options?.num_predict);
    if (port) {
      try {
        // Keep the real model on loopback too and record the same message
        // boundary as in CI. No headers or connection credentials are copied.
        const result = await fetch("http://127.0.0.1:" + port + "/api/chat", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(55_000),
          headers: { "content-type": "application/json" }, body: raw,
        });
        const answer = await result.text();
        // Record bounded stop diagnostics only, never the response or reasoning.
        let stats;
        try { stats = JSON.parse(answer); } catch { /* Forward malformed replies unchanged. */ }
        t.diagnostic(JSON.stringify({ status: result.status, turn: inputs.length,
          reason: stats?.done_reason === "stop" ? "stop" : stats?.done_reason === "length" ? "length" : "other",
          tokens: Number.isSafeInteger(stats?.eval_count) ? stats.eval_count : null }));
        response.writeHead(result.status, { "content-type": "application/json" }).end(answer);
      } catch { response.writeHead(502).end(); }
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ model, done: true, done_reason: clipped ? "length" : "stop",
      message: { role: "assistant", content: marker + " reply " + inputs.length }, prompt_eval_count: 45, eval_count: clipped ? 512 : 4 }));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { endpoint: "http://127.0.0.1:" + address.port, model, inputs, limits };
}

// Hold the coordinator's background lease timer until the test explicitly
// starts the executor. In particular no model response is needed for HTTP 200.
function controlChatModel(t: TestContext, f: ReturnType<typeof fixture>) {
  const take = f.store.leaseServerModel.bind(f.store);
  let permitted = false;
  t.mock.method(f.store, "leaseServerModel", () => {
    if (!permitted) return null;
    permitted = false;
    return take();
  });
  return () => {
    permitted = true;
    return runServerModel(f.store);
  };
}

test("Telegram HTTP acknowledges two local Ollama turns before inference and keeps commands out of prompts",
  { timeout: 180_000 }, async t => {
    const marker = "AGAT-" + randomUUID().slice(0, 8);
    const { endpoint, model, inputs, limits } = await localChatModel(t, marker);
    const f = fixture(t, undefined, [endpoint]);
    const execute = controlChatModel(t, f);
    const witness = f.newStore();
    t.after(() => witness.close());
    const connection = f.store.modelConnections.create("alpha", { name: "Local", provider: "ollama",
      endpoint, model, maxTokens: 1536 }, "admin");
    const systemPrompt = "Remember the code from the user. Reply with the code only. /no_think";
    const agent = f.store.createAgent({ name: "Memory", role: "Answers", model: connection.reference,
      systemPrompt }, "alpha");
    const url = await f.create({ agentId: agent.id, bindingId: f.binding.id });
    const prompts = ["Remember this code and repeat it exactly: " + marker + " /no_think",
      "What was the code in my previous message? Repeat that exact code. /no_think"];
    const pump = ChatService.prototype.pump;
    const started = Date.now();
    await withTelegramIngress(t, f, async post => {
      const send = async (id: number, text: string) => {
        const input = update(id, text);
        input.message.date += 2;
        const result = await post(JSON.stringify(input));
        assert.equal(result.status, 200);
        assert.deepEqual(await result.json(), { ok: true });
      };
      const flush = async () => {
        f.advance(90_000);
        await pump.call(f.chat);
      };
      await send(1, "/help");
      await flush();
      assert.match(f.sent[0]!.telegram!.text, /\/status.*\/cancel.*\/new/);
      assert.equal(await execute(), null);
      for (const [index, prompt] of prompts.entries()) {
        const event = 10 + index * 10;
        await send(event, prompt);
        // An independent connection must see a committed turn and its
        // admission notice immediately, before any retry or model execution.
        const admitted = witness.db.prepare(`SELECT t.run, r.status FROM chat_inbox i
          JOIN chat_turns t ON t.id = i.turn_id JOIN runs r ON r.id = t.run
          JOIN chat_outbox o ON o.session = t.session AND json_extract(o.body, '$.turnId') = t.id
          WHERE t.prompt = ? AND o.status = 'pending' AND json_extract(o.body, '$.type') = 'accepted'`).all(prompt);
        assert.equal(admitted.length, 1);
        assert.equal(admitted[0]!.status, "queued");
        const history = await f.read(url);
        assert.equal(history.turns.length, index + 1);
        const turn = history.turns[index]!;
        assert.equal(turn.status, "queued");
        assert.equal(turn.answer, null);
        assert.equal(turn.prompt, prompt);
        assert.equal(turn.runId, admitted[0]!.run);
        await send(event, prompt);
        assert.deepEqual(await f.read(url), history);
        const run = f.store.getRun(turn.runId, "alpha")!;
        assert.equal(f.store.getRun(turn.runId, "default"), null);
        if (!index) assert.equal(run.input, prompt);
        else {
          assert.ok(!prompt.includes(marker));
          const prior = [{ prompt: prompts[0], answer: history.turns[0]!.answer }];
          assert.equal(run.input, "История диалога (JSON)\n" + JSON.stringify(prior) + "\nТекущий запрос\n" + prompt);
        }
        await send(event + 1, "/status");
        await flush();
        assert.deepEqual(f.sent.slice(-2).map(x => x.event.type), ["accepted", "status"]);
        for (const delivery of f.sent.slice(-2)) {
          assert.equal(delivery.telegram!.recipient, f.binding.externalUserId);
          assert.equal(delivery.event.runId, turn.runId);
          assert.ok(delivery.telegram!.text.includes(origin + "/#runs/" + turn.runId));
        }
        assert.match(f.sent.at(-1)!.telegram!.text, /в очереди/);
        assert.equal((await execute())?.reason, "lease.completed");
        await flush();
        const completed = (await f.read(url)).turns[index]!;
        assert.equal(completed.status, "completed");
        assert.ok(completed.answer && completed.answer.includes(marker), "The local answer must recover the original code");
        if (model === "local-fixture") assert.equal(completed.answer, marker + " reply " + (index + 1));
        assert.deepEqual(inputs[index], [{ role: "system", content: systemPrompt }, { role: "user", content: run.input }]);
        const delivery = f.sent.at(-1)!;
        assert.equal(delivery.event.type, "completed");
        assert.equal(delivery.event.runId, turn.runId);
        assert.ok(delivery.telegram!.text.includes(completed.answer));
        assert.ok(delivery.telegram!.text.includes(origin + "/#runs/" + turn.runId));
      }
      const cancelTurn = async (id: number, prompt: string, fresh: boolean) => {
        await send(id, prompt);
        const queued = await f.read(url);
        assert.equal(queued.turns.length, fresh ? 1 : 3);
        const turn = queued.turns.at(-1)!;
        assert.equal(turn.prompt, prompt);
        assert.equal(turn.status, "queued");
        if (fresh) assert.equal(f.store.getRun(turn.runId, "alpha")?.input, prompt);
        await send(id + 1, "/cancel");
        await flush();
        const stopped = (await f.read(url)).turns.at(-1)!;
        assert.equal(stopped.runId, turn.runId);
        assert.equal(stopped.status, "cancelled");
        assert.equal(f.sent.at(-1)!.event.type, "cancelled");
        assert.equal(f.sent.at(-1)!.event.runId, turn.runId);
        assert.equal(await execute(), null);
      };
      await cancelTurn(30, "Cancel this turn", false);
      const before = await f.read(url);
      await send(32, "/new");
      await flush();
      const after = await f.read(url);
      assert.deepEqual(after.turns, []);
      assert.notEqual(after.historyVersion, before.historyVersion);
      assert.equal(f.sent.at(-1)!.event.type, "reset");
      assert.equal(f.store.getRun(before.turns[0]!.runId, "alpha")?.status, "completed");
      await cancelTurn(33, "A new conversation without context", true);
      assert.equal(inputs.length, 2);
      assert.deepEqual(limits, [1536, 1536]);
      const calls = f.store.db.prepare("SELECT run_id, details_json FROM model_calls WHERE project_id = 'alpha'").all();
      assert.equal(calls.length, 2);
      for (const turn of before.turns.slice(0, 2)) {
        const recorded = calls.find(call => call.run_id === turn.runId);
        assert.ok(recorded);
        const details = JSON.parse(String(recorded.details_json));
        assert.equal(details.provider, "ollama");
        assert.equal(details.actualModel, model);
      }
      assert.deepEqual(f.sent.map(x => x.event.type), [
        "help", "accepted", "status", "completed", "accepted", "status", "completed",
        "accepted", "cancelled", "reset", "accepted", "cancelled",
      ]);
      assert.ok(f.sent.every(x => x.telegram?.recipient === f.binding.externalUserId && x.event.projectId === "alpha" &&
        x.event.conversationId === url.split("/").at(-1)));
      assert.equal(new Set(f.sent.map(entry => entry.event.eventId)).size, f.sent.length);
      t.diagnostic(JSON.stringify({ model, elapsedMs: Date.now() - started, retained: true,
        delivery: f.sent.map(x => x.event.type) }));
    });
  });

test("background Telegram delivery and OpenRouter inference respect per-turn consent across HTTP",
  { timeout: 60_000 }, async t => {
    const f = fixture(t);
    const connection = f.store.modelConnections.create("alpha", { provider: "openrouter", name: "Chat writer",
      model: "org/writer", upstream: "vendor", inputMicros: 1, outputMicros: 1, contextWindow: 4096, maxTokens: 256,
      budgetMicros: 20_000, apiKey: "synthetic-chat-key" }, "admin");
    f.store.modelConnections.limits("alpha", { revision: 0, budgetMicros: 20_000, runMicros: 5_000 }, "admin");
    const systemPrompt = "Short answers only.";
    const agent = f.store.createAgent({ name: "Assistant", role: "Answers", systemPrompt, model: connection.reference }, "alpha");
    const url = await f.create({ agentId: agent.id, bindingId: f.binding.id });
    const deliveries: { chat_id: string; text: string; protect_content: boolean; link_preview_options: unknown }[] = [];
    const requests: { model: string; messages: unknown[]; provider: { only: string[]; allow_fallbacks: boolean } }[] = [];
    const answers = ["Первый ответ", "Уточнённый ответ"];
    const prompts = ["Открытый вопрос", "Уточните первый ответ"];
    const release: (() => void)[] = [];
    const gates = answers.map(() => new Promise<void>(ready => release.push(ready)));
    const resolved: string[] = [];
    const connections: boolean[] = [];
    const charges = [71, 83];
    const routes = telegramStub(t, (route, raw) => {
      const body = JSON.parse(raw);
      if (route === "/bot" + token + "/sendMessage") {
        deliveries.push(body);
        return { ok: true, result: { message_id: 3000 + deliveries.length, date: Math.floor(Date.now() / 1000),
          chat: { id: Number(body.chat_id), type: "private" }, from: { id: 123456, is_bot: true }, text: body.text } };
      }
      if (route === "/api/v1/chat/completions") {
        const index = requests.length;
        requests.push(body);
        return gates[index]?.then(() => ({ model: "org/writer", provider: "vendor",
          usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101, cost: charges[index]! / 1_000_000 },
          choices: [{ message: { role: "assistant", content: answers[index] }, finish_reason: "stop" }],
        })) ?? new Error("Extra model request");
      }
      return new Error("Unexpected request");
    }, host => resolved.push(host), undefined, options => {
      const model = options.path === "/api/v1/chat/completions";
      const expected = model ? "openrouter.ai" : "api.telegram.org";
      const headers = options.headers as Record<string, string>;
      connections.push(options.method === "POST" && options.hostname === "2001:4860:abcd::1" &&
        options.servername === expected && options.rejectUnauthorized === true &&
        headers.host === expected && headers.authorization === (model ? "Bearer synthetic-chat-key" : undefined));
    });
    const waitFor = async (reason: string, check: () => boolean) => {
      const deadline = Date.now() + 12_000;
      while (!check()) {
        t.signal.throwIfAborted();
        assert.ok(Date.now() < deadline, reason);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    const events = () => f.store.db.prepare("SELECT id, status, body FROM chat_outbox ORDER BY seq").all();
    const delivered = (count: number) => waitFor("Expected " + count + " confirmed notifications", () => {
      const rows = events();
      return rows.length >= count && rows.every(row => row.status === "delivered");
    });
    const runIds: string[] = [];
    await withTelegramIngress(t, f, async post => {
      const send = async (id: number, text: string) => {
        const input = update(id, text);
        input.message.date += 2;
        const body = JSON.stringify(input);
        const submit = async () => {
          const response = await post(body);
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { ok: true });
        };
        await submit();
        return submit;
      };
      try {
        let previous = "";
        for (const [index, prompt] of prompts.entries()) {
          const n = 1 + index * 4;
          await send(n, index ? "/public " + previous + " Stale consent" : "Unapproved input");
          await delivered(n);
          assert.equal(requests.length, index);
          assert.equal(f.count(), index);
          const challenge = deliveries[n - 1]!.text;
          assert.match(challenge, /openrouter/);
          const code = /\/public ([0-9a-f]{12})/.exec(challenge)?.[1];
          assert.ok(code && code !== previous);
          previous = code;
          const message = "/public " + code + " " + prompt;
          const repeat = await send(n + 1, message);
          assert.equal(f.count(), index + 1);
          await waitFor("Expected model start without a manual lease", () => {
            const failed = f.store.db.prepare("SELECT id FROM runs WHERE project_id = 'alpha' AND status = 'failed'").get();
            assert.ok(!failed, "A model run failed before dispatch");
            return requests.length > index;
          });
          await repeat();
          await send(n + 2, "/status");
          await delivered(n + 2);
          assert.equal(requests.length, index + 1);
          const active = f.store.db.prepare("SELECT run FROM chat_turns WHERE status='active'").all();
          assert.equal(active.length, 1);
          const runId = String(active[0]!.run);
          runIds.push(runId);
          const link = origin + "/#runs/" + runId;
          assert.ok(deliveries[n]!.text.includes(link));
          assert.ok(deliveries[n + 1]!.text.includes(link));
          assert.match(deliveries[n + 1]!.text, /выполняется/);
          const sent = requests[index]!;
          assert.equal(sent.model, "org/writer");
          assert.deepEqual(sent.provider.only, ["vendor"]);
          assert.equal(sent.provider.allow_fallbacks, false);
          const prior = [{ prompt: prompts[0], answer: answers[0] }];
          const input = index === 0 ? prompt :
            "История диалога (JSON)\n" + JSON.stringify(prior) + "\nТекущий запрос\n" + prompt;
          assert.deepEqual(sent.messages, [{ role: "system", content: systemPrompt }, { role: "user", content: input }]);
          assert.ok(!JSON.stringify(sent).includes(code));
          release[index]!();
          // No owner GET or manual pump should be needed to join the final answer.
          await delivered(n + 3);
          assert.ok(deliveries[n + 2]!.text.includes(answers[index]!));
          assert.ok(deliveries[n + 2]!.text.includes(link));
        }
      } finally { for (const ready of release) ready(); }
    }, "mock-https");
    const history = await f.read(url);
    assert.deepEqual(history.turns.map(turn => turn.runId), runIds);
    assert.deepEqual(history.turns.map(turn => turn.prompt), prompts);
    assert.deepEqual(history.turns.map(turn => turn.answer), answers);
    const durable = events();
    assert.deepEqual(durable.map(row => {
      const event = JSON.parse(String(row.body));
      assert.equal(event.eventId, row.id);
      assert.equal(event.projectId, "alpha");
      assert.equal(event.conversationId, url.split("/").at(-1));
      return [event.type, event.runId, event.turnId];
    }), history.turns.flatMap(turn => [
      ["blocked", null, null],
      ...["accepted", "status", "completed"].map(type => [type, turn.runId, turn.id]),
    ]));
    assert.equal(deliveries.length, 8);
    assert.equal(requests.length, 2);
    assert.equal(routes.length, 10);
    assert.deepEqual(connections, Array(10).fill(true));
    assert.deepEqual(resolved.sort(), [...Array(8).fill("api.telegram.org"), "openrouter.ai", "openrouter.ai"]);
    for (const delivery of deliveries) {
      assert.equal(delivery.chat_id, f.binding.externalUserId);
      assert.equal(delivery.protect_content, true);
      assert.deepEqual(delivery.link_preview_options, { is_disabled: true });
      assert.doesNotMatch(delivery.text, /synthetic-chat-key|Stale consent|Unapproved input/);
    }
    const calls = f.store.db.prepare("SELECT run_id, status, charged_micros, details_json FROM model_calls WHERE project_id='alpha'").all();
    assert.equal(calls.length, 2);
    for (const [index, id] of runIds.entries()) {
      const call = calls.find(item => item.run_id === id);
      assert.equal(call?.status, "settled");
      assert.equal(call.charged_micros, charges[index]);
      const details = JSON.parse(String(call.details_json));
      assert.equal(details.actualProvider, "vendor");
      assert.equal(details.actualModel, "org/writer");
    }
  });

for (const reason of ["project", "run", "connection", "damaged", "legacy"] as const) {
  test("Telegram reports a server-side budget refusal without publishing model or error details for " + reason, async t => {
    const f = fixture(t);
    const requests = telegramStub(t, () => new Error("Unexpected model request"));
    const registry = f.store.modelConnections;
    const model = registry.create("alpha", { provider: "openrouter", name: "Private configuration", model: "org/writer",
      upstream: "vendor", inputMicros: 1, outputMicros: 1, maxTokens: 256, contextWindow: 4096,
      budgetMicros: reason === "connection" ? 711 : 20_000, apiKey: "synthetic-only-key" }, "admin");
    if (reason === "run" || reason === "connection") registry.limits("alpha", { revision: 0,
      budgetMicros: 20_000, runMicros: reason === "run" ? 812 : 10_000 }, "admin");
    const agent = f.store.createAgent({ name: "Assistant", role: "Help", systemPrompt: "Answer.", model: model.reference }, "alpha");
    const url = await f.create({ bindingId: f.binding.id, agentId: agent.id });
    const info = await f.chat.request(f.actor, "GET", url) as { consentCode: string };
    f.receive(1, "/public " + info.consentCode + " Synthetic request");
    const turn = (await f.read(url)).turns[0]!;
    assert.equal((await runServerModel(f.store))?.reason, "lease.failed");
    const event = f.store.db.prepare("SELECT data_json FROM events WHERE run_id=? AND type='stage.failed'").get(turn.runId);
    assert.equal(JSON.parse(String(event?.data_json)).modelFailure, "budget");
    const metadata = reason === "damaged" ? '{"modelFailure":"other","modelFailure":"budget"}'
      : reason === "legacy" ? "{}" : String(event!.data_json);
    f.store.db.prepare("UPDATE events SET data_json=?, message='private error detail' WHERE run_id=? AND type='stage.failed'")
      .run(metadata, turn.runId);
    f.restart();
    await f.chat.pump();
    assert.deepEqual(requests, []);
    assert.equal(f.store.modelConnections.summary("alpha").calls.length, 0);
    assert.deepEqual(f.sent.map(item => item.event.type), ["accepted", "failed"]);
    const failure = f.sent[1]!;
    assert.equal(failure.event.runId, turn.runId);
    assert.equal(failure.telegram?.recipient, f.binding.externalUserId);
    const line = failure.telegram!.text;
    const expected = reason === "damaged" || reason === "legacy" ? "Ошибка выполнения. Проверьте журнал запуска."
      : "Недостаточно бюджета для вызова модели. Попросите администратора проверить лимиты проекта, запуска и подключения.";
    assert.equal(line, expected + "\n" + origin + "/#runs/" + turn.runId);
    const saved = (await f.read(url)).turns[0]!;
    assert.equal(saved.status, "failed");
    assert.equal(saved.answer, null);
    await f.chat.pump();
    assert.equal(f.sent.length, 2);
  });
}

test("a worker's own failure message cannot select a Telegram budget diagnosis", async t => {
  const f = fixture(t);
  const url = await f.create({ bindingId: f.binding.id });
  f.receive(1, "Test worker error");
  const turn = (await f.read(url)).turns[0]!;
  for (const retrying of [true, true, false]) {
    const lease = f.store.leaseNext(f.worker.id);
    assert.ok(lease);
    const failure = f.store.failLease(f.worker.id, lease.leaseId,
      "Недостаточный бюджет проекта, запуска или подключения", undefined, "budget");
    assert.equal(failure.retrying, retrying);
  }
  const event = f.store.db.prepare("SELECT data_json FROM events WHERE run_id=? AND type='stage.failed'").get(turn.runId);
  assert.equal(JSON.parse(String(event?.data_json)).modelFailure, undefined);
  f.store.db.prepare("UPDATE events SET data_json=? WHERE run_id=? AND type='stage.failed'")
    .run('{"modelFailure":"budget"}', turn.runId);
  await f.chat.pump();
  assert.equal(f.sent.at(-1)?.telegram?.text, "Ошибка выполнения. Проверьте журнал запуска.\n" + origin + "/#runs/" + turn.runId);
});

test("Telegram never interprets an unknown command, an attempted vote or misplaced consent as a new turn", async t => {
  const f = fixture(t);
  const path = await f.create({ bindingId: f.binding.id });
  const commands = ["/approve secret", "/reject@some_bot", "/cancel later", "/start test", "  /STATUS  ",
    "/public abcdefabcdef Private message", "/unknown", "/new now", "/"];
  for (const [index, command] of commands.entries()) {
    f.receive(index + 1, command);
    f.receive(index + 1, command);
  }
  f.restart();
  await f.chat.pump();
  assert.equal(f.sent.length, commands.length);
  for (const item of f.sent) {
    assert.equal(item.event.type, "blocked");
    assert.equal(item.event.runId, null);
    assert.match(item.telegram!.text, /Команда не выполнена.*Агат.*\/status.*\/help/);
    assert.doesNotMatch(item.telegram!.text, /secret|public|abcdef|Private message|some_bot/);
  }
  assert.equal(f.count(), 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 0);
  f.receive(10, "Разберите путь /var/log");
  f.finish("Проверено");
  f.receive(11, "/approve");
  f.receive(12, "/status");
  await f.chat.pump();
  assert.deepEqual(f.sent.slice(-4).map(item => item.event.type), ["accepted", "completed", "blocked", "status"]);
  assert.deepEqual((await f.read(path)).turns.map(item => item.prompt), ["Разберите путь /var/log"]);
  assert.match(f.sent.at(-1)!.telegram!.text, /завершён\.\nhttps:.*#runs\//);
  assert.doesNotMatch(f.sent.at(-1)!.telegram!.text, /#approvals/);

  // The browser API accepts free text, even when the first character is a slash.
  const web = await f.create();
  await f.chat.request(f.actor, "POST", web + "/turns", { eventId: "file", text: "/var/log" });
  assert.equal((await f.read(web)).turns[0]!.prompt, "/var/log");
});

for (const state of ["pending", "no-scope", "lost-role", "voted", "expired", "replaced", "before-send", "at-dispatch"] as const) {
  test("Telegram only links a live authorized tool vote without acting or exposing inputs: " + state, async t => {
    const f = fixture(t);
    const tools = normalizeCatalogTools("fixture", [{ name: "write_note", inputSchema: { type: "object" },
      annotations: { destructiveHint: true } }]);
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "chat", exporterEndpoint: "" });
    let effects = 0;
    const gateway = new McpGateway(f.store, telemetry, { enabled: true, requestTimeoutSeconds: 10,
      maxResponseBytes: 1_000_000, approvalTtlSeconds: 300 }, {
      async listTools() { return { tools, ttlMs: 60_000, cacheScope: "private" }; },
      async callTool() { effects++; return assert.fail("A Telegram message must not execute a tool"); },
    });
    const server = await gateway.createServer({ name: "Synthetic", namespace: "fixture", endpoint: "https://fixture.invalid/mcp",
      defaultPolicy: "approval", trustAnnotations: true }, "alpha");
    f.store.saveMcpCatalog(String(server.id), tools, 600_000, "private");
    f.ids.deleteBinding(f.binding.id, "alpha");
    const user = f.ids.createPrincipal({ username: "author", kind: "user", roles: ["designer", "operator"], projectIds: ["alpha"] });
    const grant = f.ids.issueCredential(user.subject, { label: "Chat", application: "browser", purpose: "personal",
      roles: user.roles, projectIds: user.projectIds, scopes: state === "no-scope" ? ["read", "run"] : ["read", "run", "approve"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const actor = { ...f.ids.verify(grant.token), projectId: "alpha" };
    const binding = f.ids.createBinding({ provider: "telegram", installationId: "123456", externalUserId: "23456",
      projectId: "alpha", subject: user.subject });
    await f.chat.request(actor, "POST", base + "conversations", { agentId: f.agent.id, bindingId: binding.id });
    f.advance(2000);
    f.receive(1, "Составить заметку");
    const runId = String(f.store.db.prepare("SELECT run FROM chat_turns").get()!.run);
    const lease = f.store.leaseNext(f.worker.id, "test", true)!;
    const call = await gateway.callLeaseTool({ nodeId: f.worker.id, leaseId: lease.leaseId,
      clientCallId: "private", publicName: "fixture__write_note", arguments: { note: "Private input" } });
    assert.equal(call.status, "waiting_approval");
    if (state === "replaced") {
      const other = await gateway.callLeaseTool({ nodeId: f.worker.id, leaseId: lease.leaseId,
        clientCallId: "another", publicName: "fixture__write_note", arguments: { note: "Second input" } });
      assert.equal(other.status, "waiting_approval");
    }
    f.receive(2, "/status");
    f.receive(3, "/approve " + call.callId);
    f.receive(4, "/reject");
    f.receive(5, "/cancel now");
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_call_approvals").get()!.n, 0);
    assert.equal(f.store.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(call.callId)!.status, "waiting_approval");
    if (state === "before-send" || state === "at-dispatch") {
      const sent: Delivery[] = [];
      let now = Date.now() + 3000;
      let revoked = false;
      const channel = new ChatService(f.store, f.ids, config, async (entry, verify, dispatch) => {
        assert.ok(dispatch);
        if (!revoked && entry.event.type === "status") {
          assert.match(entry.telegram!.text, /#approvals/);
          if (state === "at-dispatch") verify();
          f.ids.updatePrincipal(user.subject, { roles: ["designer"] });
          revoked = true;
          if (state === "before-send") verify();
        }
        dispatch(() => { sent.push(entry); });
        return { status: "delivered" };
      }, () => now);
      try {
        await channel.pump();
        assert.equal(revoked, true);
        assert.deepEqual(sent.map(item => item.event.type), ["accepted"]);
        assert.equal(f.store.db.prepare("SELECT status FROM chat_outbox WHERE seq=2").get()!.status, "retry");
        now += 3000;
        await channel.pump();
        await channel.pump();
        assert.deepEqual(sent.map(item => item.event.type), ["accepted", "status", "blocked", "blocked", "blocked"]);
        assert.ok(sent[1]!.telegram!.text.endsWith(origin + "/#runs/" + runId));
        assert.doesNotMatch(sent[1]!.telegram!.text, /#approvals/);
        assert.equal(effects, 0);
      } finally { channel.stop(); }
      return;
    }
    if (state === "lost-role") f.ids.updatePrincipal(user.subject, { roles: ["designer"] });
    if (state === "voted" || state === "replaced") {
      assert.equal((await gateway.decideCall(call.callId, "approve", "alpha", user.subject)).approvalCount, 1);
    }
    if (state === "expired") f.advance(301_000);
    f.restart();
    await f.chat.pump();
    assert.deepEqual(f.sent.map(entry => entry.event.type), ["accepted", "status", "blocked", "blocked", "blocked"]);
    const report = f.sent[1]!.telegram!.text;
    assert.ok(report.includes(origin + "/#runs/" + runId));
    if (state === "pending") {
      assert.ok(report.endsWith(origin + "/#approvals/" + runId));
      assert.match(report, /после входа в проект диалога/);
    } else assert.doesNotMatch(report, /#approvals/);
    assert.doesNotMatch(JSON.stringify(f.sent), /Private input|Second input|write_note|Составить заметку|statusApproval/);
    assert.ok(!JSON.stringify(f.sent).includes(call.callId));
    assert.equal(effects, 0);
    assert.equal(f.count(), 1);
  });
}

test("a running Telegram turn without a pending action only links to the run", async t => {
  const f = fixture(t);
  await f.create({ bindingId: f.binding.id });
  f.receive(1, "Status");
  assert.ok(f.store.leaseNext(f.worker.id));
  f.receive(2, "/status");
  await f.chat.pump();
  assert.deepEqual(f.sent.map(entry => entry.event.type), ["accepted", "status"]);
  assert.match(f.sent[1]!.telegram!.text, /выполняется\.\nhttps:.*#runs\//);
  assert.doesNotMatch(f.sent[1]!.telegram!.text, /#approvals/);
});

test("Telegram never publishes a partial Ollama answer even if the expected code is already present", async t => {
  const { endpoint, model, inputs, limits } = await localChatModel(t, "sensitive-marker", true);
  const f = fixture(t, undefined, [endpoint]);
  const connection = f.store.modelConnections.create("alpha", { name: "Local", provider: "ollama",
    endpoint, model, maxTokens: 512 }, "admin");
  const agent = f.store.createAgent({ name: "Short", role: "Answers", model: connection.reference, systemPrompt: "Answer." }, "alpha");
  const url = await f.create({ agentId: agent.id, bindingId: f.binding.id });
  f.receive(1, "Repeat sensitive-marker");
  assert.equal((await runServerModel(f.store))?.reason, "lease.failed");
  await f.chat.pump();
  const turn = (await f.read(url)).turns[0]!;
  assert.equal(turn.status, "failed");
  assert.equal(turn.answer, null);
  assert.equal(inputs.length, 1);
  assert.deepEqual(limits, [512]);
  const call = f.store.modelConnections.summary("alpha").calls.find(entry => entry.run_id === turn.runId);
  assert.equal(call?.details.contextLimit, "model_output");
  assert.deepEqual(f.sent.map(item => item.event.type), ["accepted", "failed"]);
  assert.doesNotMatch(JSON.stringify(f.sent), /sensitive-marker|reply 1/);
  assert.ok(f.sent[1]!.telegram!.text.endsWith(origin + "/#runs/" + turn.runId));
});
