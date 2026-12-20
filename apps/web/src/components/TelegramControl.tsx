import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import { activeProjectId, activeProjectRevision, localSessionRevision, subscribeActiveProject, subscribeLocalSession } from "../lib/auth";
import { readTelegramChange, readTelegramControl, type TelegramControlState } from "../lib/telegramControl";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import "./telegram-control.css";

interface Props {
  onClose: () => void;
  onInvalid: () => void;
  checkContext: () => void;
}

interface Message { text: string; failed?: boolean; expected?: { installationId: string; enabled: boolean } }

export function chatContext() {
  const project = activeProjectId(), revision = activeProjectRevision(), session = localSessionRevision();
  return () => {
    if (project !== activeProjectId() || revision !== activeProjectRevision() || session !== localSessionRevision()) {
      throw new DOMException("Проект или сеанс изменился. Откройте диалог заново.", "AbortError");
    }
  };
}

// Installation administrators may have a personal key without the run scope.
export function TelegramAdminEntry() {
  const session = useSyncExternalStore(subscribeLocalSession, localSessionRevision);
  return <SessionAdminEntry key={session} />;
}

function SessionAdminEntry() {
  const [checkContext] = useState(chatContext);
  const [open, setOpen] = useState(false);
  const [available, setAvailable] = useState<"loading" | "yes" | "no" | "retry">("loading");
  const [revision, refresh] = useState(0);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api.chat<{ enabled: boolean; telegramAdmin?: true }>("config", { signal, checkContext, attemptTimeoutMs: 10_000 })
      .then(result => {
        if (signal.aborted) return;
        checkContext();
        setAvailable(result?.enabled && result.telegramAdmin === true ? "yes" : "no");
      }).catch(() => { if (!signal.aborted) setAvailable("retry"); });
    return () => controller.abort();
  }, [revision, checkContext]);

  if (available === "retry") return <button type="button" className="button button--secondary"
    onClick={() => { setAvailable("loading"); refresh(value => value + 1); }}>Повторить проверку настроек Telegram</button>;
  if (available !== "yes") return null;
  return <>
    <button type="button" className="button button--secondary" ref={button}
      onClick={() => setOpen(true)}>Управление Telegram</button>
    {open && <TelegramControl checkContext={checkContext} onClose={() => { setOpen(false); button.current?.focus(); }}
      onInvalid={() => { setOpen(false); setAvailable("no"); }} />}
  </>;
}

export function TelegramControl({ onClose, onInvalid, checkContext }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const action = useRef<AbortController | null>(null);
  const ask = useActionDialog();
  const [project] = useState(activeProjectId);
  const [revision, refresh] = useState(0);
  const [state, setState] = useState<TelegramControlState>();
  const [message, setMessage] = useState<Message>();
  const [loadError, setLoadError] = useState(false);
  const [pending, setPending] = useState(false);

  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => {
      action.current?.abort();
      dialog.close();
    };
  }, []);

  useLayoutEffect(() => {
    const stopProject = subscribeActiveProject(onInvalid);
    const stopSession = subscribeLocalSession(onInvalid);
    return () => { stopProject(); stopSession(); };
  }, [onInvalid]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        checkContext();
        const response = await api.telegramControl("control", { signal, checkContext, body: "{}" });
        const value = await readTelegramControl(response);
        checkContext();
        if (signal.aborted) return;
        setState(value);
        setMessage(previous => previous?.expected &&
          (previous.expected.installationId !== value.installationId || previous.expected.enabled !== value.enabled)
          ? { failed: true, text: "После операции состояние бота изменилось. Проверьте текущие настройки." }
          : previous);
      } catch {
        if (!signal.aborted) setLoadError(true);
      }
    })();
    return () => controller.abort();
  }, [checkContext, revision]);

  function reload() {
    setState(undefined);
    setLoadError(false);
    refresh(value => value + 1);
  }

  async function toggle(view: TelegramControlState) {
    if (action.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    action.current = controller;
    const closing = view.enabled;
    setPending(true);
    setMessage(undefined);
    let submitted = false;
    try {
      checkContext();
      const answer = await ask({
        subject: view.installationId + " · " + project, subjectLabel: "Бот и проект", signal,
        title: closing ? "Отключить Telegram?" : "Включить Telegram?",
        description: closing
          ? "Агат закроет все личные диалоги этого бота в проекте. Открыто диалогов — " + view.openConversations + "."
          : "Агат разрешит новые личные диалоги для пользователей с действующей привязкой.",
        impact: closing
          ? "Запуски и история сохранятся. Очередь остановится, начатая отправка может завершиться."
          : "Старые очереди останутся закрытыми. Регистрация у Telegram не изменится.",
        recovery: closing ? "После включения пользователи откроют новые диалоги." : "В любой момент можно снова отключить бота.",
        tone: closing ? "warning" : "accent",
        confirmLabel: closing ? "Отключить и закрыть диалоги" : "Разрешить новые диалоги",
      });
      if (!answer.confirmed || signal.aborted) return;
      checkContext();
      submitted = true;
      const response = await api.telegramControl(closing ? "disable" : "enable", { signal, checkContext,
        body: JSON.stringify({ controlVersion: view.controlVersion, ...(closing && { confirmClose: true }) }),
      });
      await readTelegramChange(response, view);
      checkContext();
      if (!signal.aborted) setMessage({ expected: { installationId: view.installationId, enabled: !closing }, text: closing
        ? "Отключение подтверждено. Закрыто диалогов — " + view.openConversations + "."
        : "Включение подтверждено. Можно открыть новый диалог." });
    } catch (error) {
      if (!signal.aborted) setMessage({ failed: true, text: error instanceof ApiError && error.status === 409
        ? "Настройки или диалоги изменились. Проверьте состояние ещё раз."
        : "Нет подтверждения операции. Перед повтором проверьте состояние бота." });
    } finally {
      if (!signal.aborted) {
        action.current = null;
        setPending(false);
        if (submitted) reload();
      }
    }
  }

  return createPortal(<dialog ref={modal} className="run-dialog telegram-control" aria-labelledby="telegram-title"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!pending) onClose(); }}>
    <div className="telegram-control__body">
      <div className="dialog-head">
        <div><h2 id="telegram-title">Управление Telegram</h2><p>Проект {project}</p></div>
        <button className="icon-button" type="button" disabled={pending} onClick={onClose} aria-label="Закрыть управление Telegram">
          <Icon name="close" />
        </button>
      </div>
      {pending && <p role="status">Ожидаем подтверждения операции…</p>}
      {message && (message.failed || state) && <p role={message.failed ? "alert" : "status"} className={message.failed ? "form-error" : ""}>{message.text}</p>}
      {loadError ? <p role="alert">Не удалось получить состояние бота. Проверьте права администратора установки.</p> :
        !state ? <p role="status">Проверяем настройки Агата…</p> :
        <>
          <section className="telegram-control__state" aria-label="Диалоги в Агате">
            <div className="telegram-control__identity"><Icon name="plug" />
              <div><h3>Бот {state.installationId}</h3><p>Открыто диалогов — {state.openConversations}</p></div>
            </div>
            <span className="telegram-control__flag" data-active={state.enabled}>{state.enabled ? "Включён" : "Отключён"}</span>
          </section>
          <p>{state.enabled
            ? "При отключении Агат закроет личные диалоги этого бота. Запуски и история сохранятся."
            : "Агат не принимает и не отправляет сообщения этого бота. После включения откройте новые диалоги."}</p>
          {state.webhookBusy && <p role="status">Дождитесь завершения операции с webhook и обновите состояние.</p>}
          {state.webhookShared && <p>Бот используется и в другом проекте. Изменение регистрации недоступно.</p>}
          <p>Эта настройка действует только в Агате. Регистрация у Telegram остаётся прежней.</p>
        </>}
      <div className="telegram-control__actions">
        <button type="button" className="button button--secondary" disabled={pending || (!state && !loadError)}
          onClick={() => { setMessage(undefined); reload(); }}>Обновить состояние</button>
        {state && <button type="button" className={state.enabled ? "button button--secondary" : "button button--primary"}
          disabled={pending || (!state.enabled && state.webhookBusy)} onClick={() => void toggle(state)}>
          {state.enabled ? "Отключить в Агате" : "Включить в Агате"}
        </button>}
      </div>
    </div>
  </dialog>, document.body);
}
