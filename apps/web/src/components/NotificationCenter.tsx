import { useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { notificationStorageKey, unreadNotificationIds, type AppNotification } from "../notifications";
import { Icon } from "./Icon";
import { ModalLayer } from "./ModalLayer";

interface NotificationCenterProps {
  notifications: AppNotification[];
  projectId: string;
  onOpen: (notification: AppNotification) => void;
  onOpenApprovals: () => void;
}

// A project switch remounts the drawer even if session storage is unavailable.
const readInTab = new Map<string, string>();

function readSeenIds(storageKey: string, runtimeKey: string): Set<string> {
  const seen = new Set<string>();
  let runtimeId = readInTab.get(runtimeKey);
  try { runtimeId ??= window.sessionStorage.getItem(runtimeKey) ?? undefined; }
  catch { /* Tab storage is optional. */ }
  if (runtimeId?.startsWith("temporal:")) seen.add(runtimeId);
  try {
    const value = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(value)) {
      for (const id of value) if (typeof id === "string" && !id.startsWith("temporal:")) seen.add(id);
    }
  } catch {
    // Older browsers can disable shared storage independently.
  }
  return seen;
}

function shortDate(value: string): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

export function NotificationCenter({ notifications, projectId, onOpen, onOpenApprovals }: NotificationCenterProps) {
  const storageKey = notificationStorageKey(projectId);
  const runtimeKey = `agat:runtime-read:v1:${projectId}`;
  const [open, setOpen] = useState(false);
  const [seenIds, setSeenIds] = useState<Set<string>>(() => readSeenIds(storageKey, runtimeKey));
  const unreadIds = useMemo(() => unreadNotificationIds(notifications, seenIds), [notifications, seenIds]);
  const unreadSet = useMemo(() => new Set(unreadIds), [unreadIds]);
  const unreadCount = unreadIds.length;

  function markRead(ids: string[]) {
    const next = new Set([...seenIds, ...readSeenIds(storageKey, runtimeKey), ...ids]);
    setSeenIds(next);
    const runtimeId = ids.find(id => id.startsWith("temporal:"));
    if (runtimeId) {
      readInTab.set(runtimeKey, runtimeId);
      try { window.sessionStorage.setItem(runtimeKey, runtimeId); }
      catch { /* The in-memory copy survives project switches. */ }
    }
    if (ids.some(id => !id.startsWith("temporal:"))) {
      try {
        const shared = [...next].filter(id => !id.startsWith("temporal:"));
        window.localStorage.setItem(storageKey, JSON.stringify(shared.slice(-200)));
      } catch {
        // Private browsing or storage policy may reject persistence.
      }
    }
  }

  function markAllRead() {
    markRead(notifications.map(item => item.id));
  }

  function openNotification(notification: AppNotification) {
    markRead([notification.id]);
    setOpen(false);
    onOpen(notification);
  }

  return (
    <>
      <button
        className="icon-button topbar__notifications"
        type="button"
        aria-label={unreadCount > 0 ? `Уведомления, непрочитанных — ${unreadCount}` : "Открыть уведомления"}
        aria-expanded={open}
        aria-controls={open ? "notification-drawer" : undefined}
        aria-haspopup="dialog"
        title="Уведомления"
        onClick={() => setOpen(true)}
      >
        <Icon name="bell" size={20} />
        {unreadCount > 0 ? <span className="notification-count">{unreadCount}</span> : null}
      </button>
      <span className="sr-only" role="status" aria-live="polite">{unreadCount > 0 ? `Непрочитанных уведомлений — ${unreadCount}` : "Новых уведомлений нет"}</span>

      {open ? createPortal((
        <div className="notification-layer">
          <button className="notification-backdrop" type="button" tabIndex={-1} aria-label="Закрыть уведомления" onClick={() => setOpen(false)} />
          <ModalLayer className="notification-drawer" id="notification-drawer" labelledBy="notification-title" onClose={() => setOpen(false)}>
            <header role="presentation">
              <div><h2 id="notification-title">Уведомления</h2><p>{unreadCount > 0 ? `Непрочитанных — ${unreadCount}` : "Новых уведомлений нет"}</p></div>
              <button className="icon-button" type="button" data-autofocus aria-label="Закрыть уведомления" onClick={() => setOpen(false)}><Icon name="close" size={20} /></button>
            </header>
            <div className="notification-drawer__toolbar">
              <span>Всего событий — {notifications.length}</span>
              <button type="button" disabled={unreadCount === 0} onClick={markAllRead}>Прочитать всё</button>
            </div>
            <div className="notification-list">
              {notifications.length === 0 ? (
                <div className="notification-empty"><Icon name="check" size={24} /><strong>Всё спокойно</strong><p>Новых решений и предупреждений нет.</p></div>
              ) : notifications.map((notification) => (
                <button
                  className={`notification-item notification-item--${notification.tone}${unreadSet.has(notification.id) ? " is-unread" : ""}`}
                  type="button"
                  onClick={() => openNotification(notification)}
                  key={notification.id}
                >
                  <span className="notification-item__icon"><Icon name={notification.tone === "action" || notification.tone === "recovery" ? "check" : "warning"} size={18} /></span>
                  <span className="notification-item__body">
                    <span className="notification-item__meta"><strong>{notification.source}</strong><time dateTime={notification.createdAt}>{shortDate(notification.createdAt)}</time></span>
                    <b>{notification.title}</b>
                    <span>{notification.message}</span>
                  </span>
                  {unreadSet.has(notification.id) ? <i aria-label="Не прочитано" /> : <Icon name="chevron" size={16} />}
                </button>
              ))}
            </div>
            <footer role="presentation">
              <button type="button" onClick={() => { setOpen(false); onOpenApprovals(); }}>Все согласования<Icon name="chevron" size={16} /></button>
            </footer>
          </ModalLayer>
        </div>
      ), document.body) : null}
    </>
  );
}
