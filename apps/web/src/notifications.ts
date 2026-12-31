import { approvalIdentity } from "./approvalInbox";
import type { Overview, ViewId } from "./types";

export type NotificationTone = "action" | "warning" | "error" | "recovery";

export interface AppNotification {
  id: string;
  tone: NotificationTone;
  title: string;
  message: string;
  source: string;
  createdAt: string;
  targetView: Extract<ViewId, "overview" | "runs" | "approvals">;
  runId: string | null;
  approvalId?: string;
}

type NotificationSource = Pick<Overview, "approvals" | "events" | "generatedAt" | "runs">;

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface RuntimeChange {
  connected: boolean;
  createdAt: string;
}

type RuntimeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function previousChange(json: string | null): RuntimeChange | null {
  if (!json) return null;
  const value = JSON.parse(json);
  if (typeof value?.connected !== "boolean" || typeof value.createdAt !== "string"
    || !timestamp(value.createdAt) || new Date(value.createdAt).toISOString() !== value.createdAt) return null;
  return { connected: value.connected, createdAt: value.createdAt };
}

// Observe accepted overviews only. Losing the HTTP connection does not tell us
// whether Temporal is down. The tab remembers a transition across page reloads.
export function createRuntimeObserver(storage: () => RuntimeStorage = () => window.sessionStorage) {
  const changes = new Map<string, RuntimeChange | null>();
  return (projectId: string, {processRuntime, generatedAt}: Pick<Overview, "processRuntime" | "generatedAt">) => {
    const key = `agat:runtime-change:v1:${projectId}`;
    if (!changes.has(key)) {
      try { changes.set(key, previousChange(storage().getItem(key))); }
      catch { changes.set(key, null); }
    }
    const previous = changes.get(key) ?? null;
    let change = previous;
    if (processRuntime.mode !== "temporal") change = null;
    else if ((previous?.connected ?? true) !== processRuntime.connected) {
      change = {connected: processRuntime.connected, createdAt: generatedAt};
    }
    if (change !== previous) {
      changes.set(key, change);
      try {
        if (change) storage().setItem(key, JSON.stringify(change));
        else storage().removeItem(key);
      } catch {
        // Storage can be disabled. The in-memory observation still works.
      }
    }
    return change;
  };
}

function runtimeNotification({connected, createdAt}: RuntimeChange): AppNotification {
  return {
    id: `temporal:${connected ? "restored" : "unavailable"}:${createdAt}`,
    tone: connected ? "recovery" : "warning",
    title: connected ? "Связь с Temporal восстановлена" : "Не удалось проверить связь с Temporal",
    message: connected
      ? "Проверка связи прошла. Сверьте ожидаемые запуски с историей и проверьте результаты."
      : "Автоматические запуски могут задержаться. Проверьте историю и обратитесь к администратору.",
    source: "Автоматизация",
    createdAt,
    targetView: "runs",
    runId: null,
  };
}

export function buildNotifications(source: NotificationSource, change: RuntimeChange | null = null): AppNotification[] {
  const runById = new Map(source.runs.map((run) => [run.id, run]));

  const approvals: AppNotification[] = source.approvals.map((approval) => {
    const run = runById.get(approval.runId);
    const mcp = approval.kind === "mcp_tool";
    return {
      id: `approval:${mcp ? approval.callId : approval.stageId}`,
      tone: "action",
      title: mcp ? "Согласование инструмента" : approval.mode === "input" ? "Нужно заполнить форму" : "Требуется согласование",
      message: mcp
        ? `${approval.runName} · Получено решений ${approval.approvalCount} из ${approval.requiredApprovals}`
        : `${approval.runName} · ${approval.agentName}. ${approval.summary}`,
      source: mcp ? approval.toolName : "Запуск",
      createdAt: mcp ? approval.createdAt : run?.updatedAt ?? source.generatedAt,
      targetView: "approvals",
      runId: approval.runId,
      approvalId: approvalIdentity(approval),
    };
  });

  const events: AppNotification[] = source.events
    .filter((event) => event.level === "warn" || event.level === "error")
    // The queue is authoritative. Request events outlive their decision in the audit log.
    .filter((event) => !["approval.waiting", "approval.requested", "mcp.approval.requested"].includes(event.type))
    .slice(-20)
    .map((event) => {
      const run = event.runId ? runById.get(event.runId) : null;
      return {
        id: `event:${event.id}`,
        tone: event.level === "error" ? "error" : "warning",
        title: event.type.endsWith("approval.rejected") ? "Запрос отклонён" : event.level === "error" ? "Ошибка выполнения" : "Требует внимания",
        message: event.message,
        source: run?.name ?? "Системное событие",
        createdAt: event.createdAt,
        targetView: event.runId ? "runs" : "overview",
        runId: event.runId,
      };
    });

  const feed = [...approvals, ...events];
  const recent = feed.sort((left, right) => timestamp(right.createdAt) - timestamp(left.createdAt)).slice(0, 24);
  // Reserve one independent slot so neither a transition nor an approval is displaced.
  return change ? [runtimeNotification(change), ...recent] : recent;
}

export function unreadNotificationIds(
  notifications: readonly AppNotification[],
  seenIds: ReadonlySet<string>,
): string[] {
  return notifications.filter((notification) => !seenIds.has(notification.id)).map((notification) => notification.id);
}

export function notificationStorageKey(projectId: string): string {
  return `agat:notifications:v1:${projectId}`;
}
