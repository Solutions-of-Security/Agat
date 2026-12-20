import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parallelApprovals } from "./chat-parallel-approvals.js";
import { enterLocalIdentity, withLocalIdentityScope } from "../src/local-identity-context.js";
import { ChatService } from "../src/chat-service.js";
import type { ChatSender, Delivery } from "../src/chat-transport.js";
import { AgatStore } from "../src/database.js";
import { LocalIdentityProvider } from "../src/local-identities.js";

const config = { enabled: true, callback: {
  project: "default", url: "https://example.org/receiver", secret: "S".repeat(48),
}, telegram: {
  project: "default", installation: "123456", token: "synthetic", secret: "synthetic",
} };
const rootPath = "/api/v1/chat/conversations";
const exits = { inbox: 70, before: 71, after: 72, settled: 73, sent: 74, noticeBefore: 75, noticeAfter: 76, noticeSent: 77 } as const;
type Stop = keyof typeof exits;
const input = (time: number) => ({
  update_id: 12, message: { message_id: 14, text: "Первый вопрос", date: Math.floor(time / 1000),
    from: { id: 23456, is_bot: false }, chat: { id: 23456, type: "private" } },
});

function open(root: string, clock: () => number, send: ChatSender) {
  const store = new AgatStore(path.join(root, "chat.sqlite"), { seedDemo: false, artifactsDir: path.join(root, "files") });
  const auth = new LocalIdentityProvider(store.db, "https://agat.example");
  store.setRunIdentityGuard(auth);
  const chat = new ChatService(store, auth, config, send, clock);
  return { store, auth, chat, close() { chat.stop(); store.close(); } };
}

// The parent never holds a connection while a child is testing recovery.
// Terminate synchronously without the coordinator's normal stop/close paths.
async function interrupt({ root, time, stop }: { root: string; time: number; stop: Stop }) {
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^agat-chat-recovery-[a-zA-Z0-9]+$/);
  assert.ok(Object.hasOwn(exits, stop));
  const finish = (id: string): never => {
    writeSync(1, id);
    process.exit(exits[stop]);
  };
  const { store, chat } = open(root, () => time, async (entry, verify, dispatch) => {
    // deliver catches sender exceptions. Expose every attempt before any check.
    writeSync(1, "send\n");
    if (stop === "noticeSent") {
      verify();
      assert.ok(entry.event.type === "cancelled" || entry.event.type === "approval-requested");
      assert.ok(entry.event.subscriptionId && entry.event.runId);
      assert.equal(entry.telegram, undefined);
      assert.equal("sourceCursor" in entry.event, false);
      dispatch!(() => finish(entry.event.eventId));
      throw new Error("Missing dispatch");
    }
    assert.equal(stop, "sent");
    verify();
    assert.equal(entry.event.type, "completed");
    assert.equal(entry.telegram?.recipient, "23456");
    assert.match(entry.telegram!.text, /Первый ответ/);
    assert.ok(entry.event.runId && entry.telegram!.text.includes("https://agat.example/#runs/" + entry.event.runId));
    return finish(entry.event.eventId);
  });
  const db = store.db, exec = db.exec.bind(db);
  if (stop === "noticeBefore" || stop === "noticeAfter") {
    // A previous approval may already be pending during cleanup commits.
    const last = Number(db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM chat_outbox").get()!.n);
    db.exec = (sql: string) => {
      if (sql !== "COMMIT") return exec(sql);
      const event = db.prepare(`SELECT o.id, o.body, s.id AS subscriptionId, s.watch_run, s.watch_after, s.watch_done
        FROM chat_outbox o JOIN chat_sessions s ON s.id = o.session
        WHERE s.watch_run IS NOT NULL AND o.status = 'pending' AND o.seq > ?`).get(last);
      if (!event) return exec(sql);
      const body = JSON.parse(String(event.body));
      assert.equal(body.subscriptionId, event.subscriptionId);
      assert.equal(body.eventId, event.id);
      assert.equal(body.runId, event.watch_run);
      if (body.type === "cancelled") {
        assert.equal(event.watch_done, 1);
        assert.equal(body.sourceCursor, null);
      } else {
        assert.equal(body.type, "approval-requested");
        assert.equal(event.watch_done, 0);
        assert.equal(event.watch_after, body.sourceCursor);
        assert.ok(body.sourceCursor > 0);
      }
      if (stop === "noticeAfter") exec(sql);
      return finish(body.eventId);
    };
  } else if (stop === "inbox") {
    store.createRun = () => {
      const event = db.prepare("SELECT event_hash, turn_id FROM chat_inbox").get();
      assert.ok(event);
      assert.equal(event.turn_id, null);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 0);
      assert.equal(db.prepare("SELECT update_id FROM chat_telegram_positions").get()?.update_id, 12);
      return finish(String(event.event_hash));
    };
  } else if (stop !== "sent" && stop !== "noticeSent") {
    db.exec = (sql: string) => {
      if (sql !== "COMMIT") return exec(sql);
      const turn = db.prepare("SELECT run, status FROM chat_turns").get();
      assert.ok(turn);
      const event = db.prepare("SELECT body FROM chat_outbox WHERE status = 'pending'").get();
      if (stop === "settled" && turn.status === "active") {
        // Queue maintenance may commit before the transaction for this turn.
        assert.equal(event, undefined);
        return exec(sql);
      }
      assert.equal(turn.status, stop === "settled" ? "completed" : "active");
      assert.ok(event);
      const payload = JSON.parse(String(event.body));
      assert.equal(payload.runId, turn.run);
      assert.equal(payload.type, stop === "settled" ? "completed" : "accepted");
      if (stop !== "before") exec(sql);
      return finish(stop === "settled" ? payload.eventId : String(turn.run));
    };
  }
  if (stop === "inbox" || stop === "before" || stop === "after") chat.receiveTelegram(config.telegram.secret, input(time));
  else await chat.pump();
  throw new Error("The selected interruption point was not reached");
}

function stopChild(root: string, time: number, stop: Stop) {
  const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--interrupt-chat"], {
    input: JSON.stringify({ root, time, stop }), encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, exits[stop], child.stderr);
  const lines = child.stdout.split("\n");
  const id = lines.pop()!;
  assert.deepEqual(lines, stop === "sent" || stop === "noticeSent" ? ["send"] : []);
  assert.match(id, stop === "inbox" ? /^[a-f0-9]{64}$/ : /^[0-9a-f-]{36}$/);
  return id;
}

if (process.argv[2] === "--interrupt-chat") {
  await interrupt(JSON.parse(readFileSync(0, "utf8")));
} else {

  for (const kind of ["action", "terminal"] as const) {
    test("run subscription survives process exits around " + kind + " cursor commit and after handoff", async t => {
      const root = path.resolve(mkdtempSync(path.join(os.tmpdir(), "agat-chat-recovery-")));
      let time = Date.now();
      const seen: string[] = [];
      const reopen = () => open(root, () => time, async (entry, verify, dispatch) => {
        seen.push(entry.event.eventId);
        verify();
        dispatch!(() => {});
        return { status: "delivered" };
      });
      let current: ReturnType<typeof open> | undefined = reopen();
      t.after(() => { current?.close(); rmSync(root, { recursive: true, force: true }); });
      const { store, auth, chat } = current;
      assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
      const actor = { ...auth.verify(auth.bootstrap("initiator").token), projectId: "default" };
      const asOwner = <T>(work: () => T) => withLocalIdentityScope(() => { enterLocalIdentity(actor); return work(); });
      const runId = asOwner(() => {
        if (kind === "action") {
          const process = String(store.createProcess({ name: "Private", graph: parallelApprovals() }).id);
          store.publishProcess(process);
          return String(store.startProcess(process, { input: "Private request" })!.runId);
        }
        const agent = store.createAgent({ name: "Agent", role: "Reader", model: "synthetic", systemPrompt: "Private" });
        return store.createRun({ name: "Example", input: "Private", agentIds: [String(agent.id)], approvalRequired: false }).id;
      });
      const url = "/api/v1/chat/run-subscriptions/" + runId;
      const { targetVersion } = await chat.request(actor, "GET", url) as { targetVersion: string };
      const { subscriptionId } = await chat.request(actor, "POST", url, { targetVersion }) as { subscriptionId: string };
      if (kind === "terminal") store.cancelRun(runId);
      const snapshot = () => {
        const db = current!.store.db;
        const cursor = db.prepare("SELECT watch_after, watch_done FROM chat_sessions WHERE id = ?").get(subscriptionId)!;
        const events = db.prepare("SELECT id, status, attempts FROM chat_outbox WHERE session = ? ORDER BY seq").all(subscriptionId);
        return { after: Number(cursor.watch_after), done: Number(cursor.watch_done), events };
      };
      if (kind === "action") {
        // The first request was already queued on subscription. Finish this
        // branch before the first scan, leaving only the second actionable.
        const row = store.db.prepare("SELECT body FROM chat_outbox").get()!;
        const first = JSON.parse(String(row.body));
        asOwner(() => store.decideApproval(first.stageId, true));
      }
      const before = snapshot();
      assert.equal(before.done, 0);
      assert.equal(before.events.length, kind === "action" ? 1 : 0);
      current.close();
      current = undefined;
      const discarded = stopChild(root, time, "noticeBefore");
      current = reopen();
      assert.deepEqual(snapshot(), before);
      assert.equal(current.store.getRun(runId)?.status, kind === "terminal" ? "cancelled" : "waiting_approval");
      current.close();
      current = undefined;
      const committed = stopChild(root, time, "noticeAfter");
      assert.notEqual(committed, discarded);
      current = reopen();
      const after = snapshot();
      assert.equal(after.done, kind === "terminal" ? 1 : 0);
      assert.equal(after.after > before.after, kind === "action");
      assert.equal(after.events.length, before.events.length + 1);
      assert.equal(after.events.at(-1)!.id, committed);
      assert.equal(after.events.at(-1)!.status, "pending");
      if (kind === "action") assert.equal(after.events[0]!.status, "dead-letter");
      current.close();
      current = undefined;
      assert.equal(stopChild(root, time, "noticeSent"), committed);
      current = reopen();
      time += 59_999;
      await current.chat.pump();
      assert.equal(snapshot().events.at(-1)!.status, "sending");
      time++;
      await current.chat.pump();
      assert.equal(snapshot().events.at(-1)!.status, "unknown");
      assert.deepEqual(seen, []);
      time += 180_000;
      await current.chat.pump();
      const final = snapshot();
      assert.equal(final.after, after.after);
      assert.equal(final.done, after.done);
      assert.equal(final.events.length, after.events.length);
      assert.equal(final.events.at(-1)!.status, "unknown");
      assert.equal(final.events.at(-1)!.attempts, 1);
      assert.deepEqual(seen, []);
      const { deliveries } = await current.chat.request(actor, "GET", url + "/deliveries") as {
        deliveries: { eventId: string; deliveryVersion: string; status: string }[];
      };
      const row = deliveries[0]!;
      assert.equal(row.status, "unknown");
      assert.equal(row.eventId, committed);
      const repeat = { subscriptionId, eventId: row.eventId, deliveryVersion: row.deliveryVersion };
      await assert.rejects(current.chat.request(actor, "POST", url + "/replay", repeat), { status: 409 });
      await current.chat.request(actor, "POST", url + "/replay", { ...repeat, confirmNotDelivered: true });
      await current.chat.pump();
      assert.deepEqual(seen, [committed]);
      assert.equal(snapshot().events.at(-1)!.status, "delivered");
    });
  }

  for (const boundary of ["inbox", "before", "after"] as const) {
    const when = boundary === "inbox" ? "between inbox and run" : boundary + " commit";
    test("chat recovers exactly one turn across process exit " + when, async t => {
      const root = path.resolve(mkdtempSync(path.join(os.tmpdir(), "agat-chat-recovery-")));
      let time = Date.now();
      const sent: Delivery[] = [];
      const reopen = () => open(root, () => time, async (entry, verify) => {
        sent.push(entry);
        verify();
        return { status: "delivered" };
      });
      let current: ReturnType<typeof open> | undefined = reopen();
      t.after(() => { current?.close(); rmSync(root, { recursive: true, force: true }); });
      const { store, auth, chat } = current;
      const owner = auth.bootstrap("operator");
      const actor = { ...auth.verify(owner.token), projectId: "default" };
      const binding = auth.createBinding({ subject: actor.subject, provider: "telegram", installationId: "123456",
        projectId: "default", externalUserId: "23456" });
      const agent = store.createAgent({ name: "Test", model: "synthetic", systemPrompt: "Answer.", role: "Reader" });
      const created = await chat.request(actor, "POST", rootPath, { agentId: agent.id, bindingId: binding.id }) as { id: string };
      const url = rootPath + "/" + created.id;
      assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
      current.close();
      current = undefined;
      time += 2000;
      const started = stopChild(root, time, boundary);
      current = reopen();
      const db = current.store.db;
      assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      const committed = boundary === "after" ? 1 : 0;
      for (const table of ["chat_turns", "chat_inbox", "chat_outbox", "runs", "stages", "local_run_identities"]) {
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + table).get()?.n, committed, table);
      }
      assert.equal(db.prepare("SELECT update_id FROM chat_telegram_positions").get()?.update_id, committed ? 12 : -1);
      current.chat.receiveTelegram(config.telegram.secret, input(time));
      current.chat.receiveTelegram(config.telegram.secret, input(time));
      const turn = db.prepare("SELECT id, run FROM chat_turns").get()!;
      const runId = String(turn.run);
      if (boundary === "inbox") assert.equal(db.prepare("SELECT event_hash FROM chat_inbox").get()?.event_hash, started);
      else assert.equal(runId === started, Boolean(committed));
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 1);
      assert.equal(db.prepare("SELECT turn_id FROM chat_inbox").get()?.turn_id, turn.id);
      const identity = db.prepare("SELECT project_id, subject FROM local_run_identities WHERE run_id = ?").get(runId);
      assert.equal(identity?.project_id, actor.projectId);
      assert.equal(identity?.subject, actor.subject);
      await current.chat.pump();
      assert.deepEqual(sent.map(x => x.event.type), ["accepted"]);
      assert.equal(sent[0]?.event.runId, runId);
      assert.equal(sent[0]?.event.turnId, turn.id);
      assert.equal(sent[0]?.telegram?.recipient, "23456");
      const worker = current.store.registerNode({ name: "fixture", platform: "test", enrollmentToken: "test", models: ["synthetic"] });
      const lease = current.store.leaseNext(worker.id)!;
      assert.equal(lease.run.id, runId);
      current.store.completeLease(worker.id, lease.leaseId, "Первый ответ");
      assert.equal(db.prepare("SELECT status FROM chat_turns").get()?.status, "active");
      current.close();
      current = undefined;
      const event = stopChild(root, time, "settled");
      assert.equal(stopChild(root, time, "sent"), event);
      current = reopen();
      const body = current.store.db.prepare("SELECT body FROM chat_outbox WHERE id = ?").get(event)!.body;
      const published = JSON.parse(String(body));
      assert.equal(published.turnId, turn.id);
      assert.equal(published.runId, runId);
      assert.equal(published.conversationId, created.id);
      assert.equal(published.projectId, actor.projectId);
      assert.equal(published.eventId, event);
      const state = () => current!.store.db.prepare("SELECT status, attempts FROM chat_outbox WHERE id = ?").get(event)!;
      time += 59_999;
      await current.chat.pump();
      assert.equal(state().status, "sending");
      time++;
      await current.chat.pump();
      assert.equal(state().status, "unknown");
      assert.equal(state().attempts, 1);
      time += 120_000;
      await current.chat.pump();
      assert.deepEqual(sent.map(x => x.event.type), ["accepted"]);
      const history = await current.chat.request(actor, "GET", url) as {
        turns: { id: string; runId: string; answer: string; prompt: string; status: string }[];
        deliveries: { eventId: string; status: string; attempts: number }[];
      };
      assert.deepEqual(history.turns.map(item => ({ ...item })), [{ id: turn.id, runId, prompt: "Первый вопрос", answer: "Первый ответ", status: "completed" }]);
      assert.equal(history.deliveries.length, 2);
      assert.equal(history.deliveries[0]?.eventId, event);
      assert.equal(history.deliveries[0]?.status, "unknown");
      assert.equal(history.deliveries[1]?.eventId, sent[0]?.event.eventId);
      assert.equal(history.deliveries[1]?.status, "delivered");
      assert.equal(history.deliveries[1]?.attempts, 1);
    });
  }
}
