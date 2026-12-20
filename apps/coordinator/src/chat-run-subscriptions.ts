import { createHash, createHmac, randomUUID } from "node:crypto";
import type { AgatStore } from "./database.js";
import type { ChatConfig, ChatEvent } from "./chat-transport.js";
import {
  activeRunStatusList, deliveryId, readRunDeliverySource, runActionTypes, runDeliveryFilter,
  type RunDeliveryOwner, type RunDeliverySource, type RunNotification,
} from "./chat-run-events.js";
import type { SyncDatabase } from "./sync-database.js";

export interface Subscription {
  id: string;
  project: string;
  subject: string;
  credential: string;
  watch_run: string;
  watch_instance: string | null;
  watch_after: number;
  watch_done: number;
}

export function migrateSubscriptions(db: SyncDatabase) {
  const columns = db.prepare("PRAGMA table_info(chat_sessions)").all();
  for (const [name, type] of [
    ["watch_run", "TEXT"], ["watch_instance", "TEXT"],
    ["watch_after", "INTEGER NOT NULL DEFAULT 0"], ["watch_done", "INTEGER NOT NULL DEFAULT 0"],
  ] as const) {
    if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE chat_sessions ADD COLUMN ${name} ${type}`);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_watch_run ON chat_sessions(watch_run) WHERE watch_run IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_chat_watch_events ON events(run_id, id) WHERE type IN ${runActionTypes};
    CREATE INDEX IF NOT EXISTS idx_chat_watch_active ON chat_sessions(id)
      WHERE watch_run IS NOT NULL AND closed = 0 AND watch_done = 0;
  `);
}

// Bind the preview to this user, their credential, run and exact configured destination.
// The preview never includes the URL or a reusable callback signature.
export function targetVersion(callback: NonNullable<ChatConfig["callback"]>, owner: RunDeliveryOwner,
  credential: string, now: number, previous?: string) {
  const expiry = previous === undefined ? now + 900_000 : Number(previous.split(".", 1)[0]);
  if (!Number.isSafeInteger(expiry) || expiry <= now || expiry > now + 900_000) return null;
  const signature = createHmac("sha256", callback.secret).update(JSON.stringify([
    "agat.run-subscription.v1", owner.project, owner.subject, credential, owner.runId, callback.url, expiry,
  ])).digest("hex");
  return expiry + "." + signature;
}

function owner(session: Subscription): RunDeliveryOwner {
  return { project: session.project, subject: session.subject, runId: session.watch_run };
}

function eventFor(session: Subscription, eventId: string, sequence: number, notification: RunNotification) {
  return {
    version: 1 as const, eventId, sequence, projectId: session.project, subscriptionId: session.id,
    conversationId: null, turnId: null, type: notification.type, runId: notification.runId,
    instanceId: notification.instanceId, stageId: notification.stageId, artifactIds: notification.artifactIds,
  };
}

// Two live calls can belong to one lease and share the same public fields.
// Keep an internal binding so a changed event cannot retarget an existing send.
function callBinding(eventId: string, sequence: number, source: NonNullable<RunDeliverySource["next"]>) {
  if (!source.callId) return;
  return createHash("sha256").update(JSON.stringify([eventId, sequence, source.cursor, source.callId])).digest("hex");
}

// Rebuild a strict allowlist for the transport. The internal event cursor only
// travels between the coordinator and SQLite. It never goes into the callback.
export function subscriptionEvent(session: Subscription, eventId: string, sequence: number,
  raw: Record<string, unknown>, current?: { db: SyncDatabase; now: number }): ChatEvent | undefined {
  const { type, runId, instanceId, stageId, artifactIds, sourceCursor } = raw;
  if (!deliveryId(eventId) || !deliveryId(session.id) || raw.subscriptionId !== session.id ||
      raw.conversationId !== null || raw.turnId !== null || raw.telegramPart !== undefined ||
      !deliveryId(runId) || runId !== session.watch_run || instanceId !== session.watch_instance ||
      (instanceId !== null && !deliveryId(instanceId)) || !Array.isArray(artifactIds) ||
      artifactIds.length > 8 || !artifactIds.every(deliveryId)) return;
  if (type === "completed" || type === "failed" || type === "cancelled") {
    if (stageId !== null || sourceCursor !== null || session.watch_done !== 1 ||
        (type !== "completed" && artifactIds.length)) return;
  } else if (type === "approval-requested" || type === "mcp-approval-requested" || type === "signal-waiting") {
    if (!deliveryId(stageId) || artifactIds.length || typeof sourceCursor !== "number" ||
        !Number.isSafeInteger(sourceCursor) || sourceCursor < 1 || sourceCursor > session.watch_after) return;
  } else return;
  if (type === "mcp-approval-requested"
    ? typeof raw.callBinding !== "string" || !/^[0-9a-f]{64}$/.test(raw.callBinding)
    : raw.callBinding !== undefined) return;
  const event = eventFor(session, eventId, sequence, { type, runId, instanceId, stageId, artifactIds });
  if (current) {
    const after = typeof sourceCursor === "number" ? sourceCursor - 1 : session.watch_after;
    // Check liveness separately from current authorization. A revoked grant
    // still has a historical record but cannot authorize a send or replay.
    const next = readRunDeliverySource(current.db, owner(session), after, current.now, true)?.next;
    if (!next || next.cursor !== sourceCursor || raw.callBinding !== callBinding(eventId, sequence, next) ||
        JSON.stringify(eventFor(session, eventId, sequence, next.notification)) !== JSON.stringify(event)) return;
  }
  return event;
}

type Save = (session: string, id: string, build: (sequence: number) => object) => void;

// A subscription persists the cursor, not a copy of the run. Read the
// authoritative state and advance with the outbox row in one transaction.
export function observeSubscription(db: SyncDatabase, session: Subscription, now: number, save: Save, canApprove: boolean) {
  if (session.watch_done !== 0) return;
  const source = readRunDeliverySource(db, owner(session), session.watch_after, now, canApprove);
  if (!source || source.instanceId !== session.watch_instance) return;
  const next = source.next;
  const cursor = next ? next.cursor : source.skippedThrough;
  if (cursor === undefined) return;
  if (next) {
    const id = randomUUID();
    save(session.id, id, sequence => ({
      ...eventFor(session, id, sequence, next.notification), sourceCursor: cursor, callBinding: callBinding(id, sequence, next),
    }));
  }
  const advanced = db.prepare(`UPDATE chat_sessions SET watch_after = ?, watch_done = ?
    WHERE id = ? AND watch_run = ? AND watch_after = ? AND watch_done = 0 AND closed = 0 AND deadline > ?`)
    .run(cursor ?? session.watch_after, cursor === null ? 1 : 0, session.id, session.watch_run, session.watch_after, now);
  if (Number(advanced.changes) !== 1) throw new Error("Не удалось обновить подписку на запуск");
}

export class SubscriptionRecovery {
  private after = "";

  recover(store: AgatStore, clock: () => number, reconcile: (session: Subscription, now: number) => void) {
    const db = store.db;
    const batch = db.prepare(`SELECT s.id FROM chat_sessions s JOIN runs r ON r.id = s.watch_run AND r.project_id = s.project
      LEFT JOIN process_instances i ON i.run_id = s.watch_run
      WHERE s.watch_run IS NOT NULL AND s.closed = 0 AND s.watch_done = 0 AND s.deadline > ? AND s.id > ?
        AND ((
          ((r.status IN ('completed','failed','cancelled') AND (i.id IS NULL OR i.status = r.status))
            OR (r.status IN ${activeRunStatusList} AND (i.id IS NULL OR i.status IN ${activeRunStatusList})
              AND EXISTS (SELECT 1 FROM events e WHERE e.run_id = s.watch_run AND e.project_id = s.project
                AND e.id > s.watch_after AND e.type IN ${runActionTypes})))
          AND i.id IS s.watch_instance AND ${runDeliveryFilter}
          AND EXISTS (SELECT 1 FROM local_run_identities a WHERE a.run_id = r.id
            AND a.project_id = s.project AND a.subject = s.subject))
          OR EXISTS (SELECT 1 FROM chat_outbox o WHERE o.session = s.id AND o.status = 'retry'
            AND EXISTS (SELECT 1 FROM chat_outbox next WHERE next.session = s.id AND next.seq > o.seq
              AND next.status IN ('pending','retry'))))
      ORDER BY s.id LIMIT 100`).all(clock(), this.after);
    this.after = batch.length === 100 ? String(batch.at(-1)!.id) : "";
    let ok = true;
    for (const { id } of batch) {
      try {
        store.atomic(() => {
          const now = clock();
          const session = db.prepare(`SELECT * FROM chat_sessions WHERE id = ? AND watch_run IS NOT NULL
            AND closed = 0 AND watch_done = 0 AND deadline > ?`).get(String(id), now) as Subscription | undefined;
          if (session) reconcile(session, now);
        });
      } catch { ok = false; }
    }
    return ok;
  }
}
