import assert from "node:assert/strict";
import test from "node:test";

import { buildNotifications, createRuntimeObserver, notificationStorageKey, unreadNotificationIds } from "../src/notifications.ts";
import type { Overview } from "../src/types.ts";

const run = {
  id: "run-1",
  name: "Проверка релиза",
  updatedAt: "2026-08-31T12:00:00.000Z",
} as Overview["runs"][number];

test("notification feed объединяет согласования и важные события в обратном порядке", () => {
  const notifications = buildNotifications({
    generatedAt: "2026-08-31T14:00:00.000Z",
    runs: [run],
    approvals: [{
      kind: "stage",
      stageId: "stage-1",
      runId: run.id,
      runName: run.name,
      agentName: "Редактор",
      summary: "Разрешить публикацию отчёта",
    }],
    events: [
      { id: 10, runId: run.id, stageId: null, nodeId: null, level: "warn", type: "approval.waiting", message: "Ожидается решение", data: null, createdAt: "2026-08-31T12:30:00.000Z" },
      { id: 11, runId: run.id, stageId: null, nodeId: null, level: "error", type: "run.failed", message: "Модель недоступна", data: null, createdAt: "2026-08-31T13:00:00.000Z" },
      { id: 12, runId: null, stageId: null, nodeId: null, level: "info", type: "worker.online", message: "Узел подключён", data: null, createdAt: "2026-08-31T13:30:00.000Z" },
    ],
  });

  assert.deepEqual(notifications.map((notification) => notification.id), ["event:11", "approval:stage-1"]);
  assert.equal(notifications[0]?.targetView, "runs");
  assert.equal(notifications[1]?.targetView, "approvals");
  assert.equal(notifications[0]?.approvalId, undefined);
  assert.equal(notifications[1]?.approvalId, "stage:stage-1");
  assert.match(notifications[1]?.message ?? "", /Редактор/u);
});

test("unread state хранит только идентификаторы и изолируется по проекту", () => {
  const notifications = [
    { id: "one" },
    { id: "two" },
  ] as ReturnType<typeof buildNotifications>;

  assert.deepEqual(unreadNotificationIds(notifications, new Set(["one"])), ["two"]);
  assert.equal(notificationStorageKey("main"), "agat:notifications:v1:main");
  assert.notEqual(notificationStorageKey("main"), notificationStorageKey("audit"));
});

function overviewAt(second: number, connected: boolean, mode: "temporal" | "database" = "temporal") {
  const generatedAt = new Date(Date.UTC(2026, 8, 1, 10, 0, second)).toISOString();
  return {
    generatedAt,
    processRuntime: { mode, connected, namespace: "private namespace", taskQueue: "private queue" },
    approvals: [], runs: [],
    events: ["process.schedule.triggered", "process.scenario.temporal_observed"].map((type, id) => ({
      id, type, createdAt: generatedAt, message: "Успех", level: "info" as const,
      runId: null, nodeId: null, stageId: null, data: null,
    })),
  };
}

test("Temporal shows one current state per incident and only recovers from an observed outage", () => {
  const data = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  let observe = createRuntimeObserver(storage);
  function tick(second: number, connected: boolean, project = "a") {
    const sample = overviewAt(second, connected);
    return buildNotifications(sample, observe(project, sample));
  }
  assert.deepEqual(tick(1, true), []);
  const first = tick(2, false);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.tone, "warning");
  assert.deepEqual(tick(3, false), first);
  assert.deepEqual(tick(4, true, "b"), []);
  assert.doesNotMatch(JSON.stringify([...data.values()]), /private/);
  observe = createRuntimeObserver(storage);
  assert.deepEqual(tick(5, false), first);
  const restored = tick(6, true);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.tone, "recovery");
  assert.deepEqual(tick(7, true), restored);
  assert.notEqual(tick(8, false)[0]?.id, first[0]?.id);
  assert.equal(observe("a", overviewAt(9, true, "database")), null);
  assert.equal(data.size, 0);
  assert.deepEqual(tick(10, true), []);
});

test("an outage on first load survives storage failure and a full feed", () => {
  const observe = createRuntimeObserver(() => { throw new Error("disabled"); });
  const first = observe("a", overviewAt(1, false));
  assert.ok(first && !first.connected);
  const sample = overviewAt(5, false);
  const again = observe("a", sample);
  assert.deepEqual(again, first);
  const backlog = {
    ...sample,
    runs: [],
    approvals: Array.from({length: 30}, (_, i) => ({
      kind: "stage" as const, stageId: String(i), runId: run.id, runName: run.name, agentName: "Редактор", summary: "Проверка",
    })),
  };
  const feed = buildNotifications(backlog, again);
  assert.equal(feed.length, 25);
  assert.equal(feed[0]?.tone, "warning");
  assert.equal(feed[1]?.tone, "action");
  for (const second of [10, 15]) {
    const online = overviewAt(second, true);
    const recovered = buildNotifications({...backlog, generatedAt: online.generatedAt}, observe("a", online));
    assert.equal(recovered[0]?.tone, "recovery");
    assert.equal(recovered.filter(item => item.tone === "action").length, 24);
    assert.ok(recovered.every(item => item.tone !== "warning"));
  }
});

test("invalid storage cannot invent a recovery or break the drawer", () => {
  for (const json of ["{", '{"connected":false,"createdAt":"yesterday"}', '{"connected":"false"}']) {
    const observe = createRuntimeObserver(() => ({getItem: () => json, removeItem() {}, setItem() {}}));
    assert.equal(observe("a", overviewAt(1, true)), null);
  }
});

test("история запроса не создаёт новое согласование после решения и не скрывает отказы", () => {
  const events = ["approval.requested", "mcp.approval.requested", "approval.rejected"].map((type, index) => ({
    id: index + 1, type, runId: run.id, stageId: "stage-1", nodeId: null, level: "warn" as const,
    message: type, data: null, createdAt: "2026-08-31T12:00:00.000Z",
  }));
  const items = buildNotifications({ generatedAt: run.updatedAt, runs: [run], approvals: [], events });
  assert.deepEqual(items.map((item) => item.id), ["event:3"]);
  assert.equal(items[0]?.title, "Запрос отклонён");
  assert.equal(items[0]?.targetView, "runs");
});
