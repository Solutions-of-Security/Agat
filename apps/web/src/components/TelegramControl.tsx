import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import { activeProjectId, activeProjectRevision, localSessionRevision, subscribeActiveProject, subscribeLocalSession } from "../lib/auth";
import { mayChangeWebhook, readTelegramChange, readTelegramControl, readWebhook, readWebhookChange,
  type TelegramControlState, type TelegramWebhook } from "../lib/telegramControl";
import { useActionDialog } from "./ActionDialog";
import { botTarget, type BotTarget } from "../lib/telegramBindings";
import { TelegramBindings } from "./TelegramBindings";
import { Icon } from "./Icon";
import "./telegram-control.css";

const registrationLabel: Record<TelegramWebhook["configuration"], string> = {
  "absent": "Бот не зарегистрирован",
  "matches": "Адрес и параметры совпадают",
  "other-settings": "Адрес совпадает, параметры отличаются",
  "other-address": "Бот зарегистрирован на другой адрес",
};

function telegramDate(seconds: number | null) {
  return seconds === null ? "Нет сведений" : new Date(seconds * 1000).toLocaleString("ru-RU");
}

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

// A project administrator may have a personal key without the run scope.
export function TelegramAdminEntry() {
  const session = useSyncExternalStore(subscribeLocalSession, localSessionRevision);
  return <SessionAdminEntry key={session} />;
}

function SessionAdminEntry() {
  const [checkContext] = useState(chatContext);
  const [open, setOpen] = useState<"control" | "bindings">();
  const [control, setControl] = useState(false);
  const [target, setTarget] = useState<BotTarget>();
  const bindingButton = useRef<HTMLButtonElement>(null);
  const restoreBindingFocus = useRef(false);
  const [available, setAvailable] = useState<"loading" | "yes" | "no" | "retry">("loading");
  const [revision, refresh] = useState(0);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api.chat<{ enabled: boolean; telegramAdmin?: true; telegramBindingAdmin?: unknown }>("config", { signal, checkContext, attemptTimeoutMs: 10_000 })
      .then(result => {
        if (signal.aborted) return;
        checkContext();
        const bot = botTarget(result?.telegramBindingAdmin, activeProjectId());
        setTarget(bot);
        setControl(result?.telegramAdmin === true);
        setAvailable(result?.enabled && (result.telegramAdmin === true || bot) ? "yes" : "no");
      }).catch(() => { if (!signal.aborted) setAvailable("retry"); });
    return () => controller.abort();
  }, [revision, checkContext]);

  useEffect(() => {
    if (!restoreBindingFocus.current || available === "loading") return;
    restoreBindingFocus.current = false;
    if (document.activeElement === document.body) (bindingButton.current ?? button.current)?.focus();
  }, [available]);

  if (available === "retry") return <button type="button" className="button button--secondary"
    onClick={() => { setAvailable("loading"); refresh(value => value + 1); }}>Повторить проверку настроек Telegram</button>;
  if (available !== "yes") return null;
  function invalidate() {
    setOpen(undefined);
    setAvailable("no");
  }
  return <>
    {control && <button type="button" className="button button--secondary" ref={button}
      onClick={() => setOpen("control")}>Управление Telegram</button>}
    {target && <button type="button" className="button button--secondary" ref={bindingButton}
      onClick={() => setOpen("bindings")}>Пользователи Telegram</button>}
    {open === "control" && <TelegramControl checkContext={checkContext} onClose={() => { setOpen(undefined); button.current?.focus(); }}
      onInvalid={invalidate} />}
    {open === "bindings" && target && <TelegramBindings target={target} checkContext={checkContext}
      onClose={() => {
        restoreBindingFocus.current = true;
        setOpen(undefined);
        setAvailable("loading");
        refresh(value => value + 1);
      }} onInvalid={invalidate} />}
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
  const [progress, setProgress] = useState("");
  const pending = !!progress;
  const [review, setReview] = useState<TelegramWebhook>();
  const registration = useRef<HTMLElement>(null);
  const reviewLabel = useRef<HTMLParagraphElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!review) return;
    reviewLabel.current?.focus({ preventScroll: true });
    registration.current?.scrollIntoView({ block: "nearest" });
  }, [review]);
  useEffect(() => {
    if (message && !pending) feedback.current?.focus();
  }, [message, state, pending, loadError]);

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
    setReview(undefined);
    setLoadError(false);
    refresh(value => value + 1);
  }

  function begin(label: string) {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    setProgress(label);
    setMessage(undefined);
    return controller.signal;
  }

  function finish(signal: AbortSignal, refreshLocal: boolean) {
    if (signal.aborted) return;
    action.current = null;
    setProgress("");
    if (refreshLocal) reload();
  }

  async function inspect(view: TelegramControlState) {
    if (view.webhookBusy) return;
    const signal = begin("Запрашиваем настройки у Telegram…");
    if (!signal) return;
    setReview(undefined);
    let refreshLocal = false;
    try {
      checkContext();
      const response = await api.telegramControl("check", { signal, checkContext,
        body: JSON.stringify({ controlVersion: view.controlVersion }),
      });
      const result = await readWebhook(response, view);
      checkContext();
      if (!signal.aborted) setReview(result);
    } catch (error) {
      if (signal.aborted) return;
      refreshLocal = error instanceof ApiError && [401, 403, 409].includes(error.status);
      setMessage({ failed: true, text: refreshLocal
        ? "Доступ или настройки изменились. Проверьте состояние ещё раз."
        : "Состояние регистрации не подтверждено. Проверьте подключение и версию координатора." });
    } finally {
      finish(signal, refreshLocal);
    }
  }

  async function changeRegistration(view: TelegramControlState, snapshot: TelegramWebhook,
    operation: "register" | "unregister") {
    if (!mayChangeWebhook(view, snapshot, operation)) return;
    const signal = begin("Ожидаем подтверждения регистрации…");
    if (!signal) return;
    const remove = operation === "unregister";
    let submitted = false;
    try {
      checkContext();
      const answer = await ask({
        signal, subject: view.installationId + " · " + project, subjectLabel: "Бот и проект",
        title: remove ? "Снять регистрацию в Telegram?" : "Настроить приём из Telegram?",
        description: registrationLabel[snapshot.configuration] + ". Обновлений в очереди — " + snapshot.pendingUpdateCount + ".",
        impact: remove
          ? "Telegram перестанет передавать сообщения на адрес Агата. Очередь обновлений у Telegram сохранится."
          : "Агат задаст в Telegram адрес этой установки и секрет из её настроек. Это заменит прежнюю регистрацию. " +
            "Будут приниматься только сообщения через одно соединение. Очередь обновлений сохранится." +
            (view.enabled ? "" : " Бот в Агате останется отключённым."),
        recovery: "Убедитесь, что другие приложения не перенастраивают бота. Затем проверьте регистрацию и доставку.",
        tone: "warning", confirmLabel: remove ? "Снять регистрацию" : "Применить настройки",
      });
      if (!answer.confirmed || signal.aborted) return;
      checkContext();
      submitted = true;
      setProgress(remove ? "Снимаем регистрацию в Telegram…" : "Применяем настройки в Telegram…");
      const response = await api.telegramControl(operation, { signal, checkContext, body: JSON.stringify({
        controlVersion: snapshot.controlVersion, webhookVersion: snapshot.webhookVersion,
        ...(remove && { confirmRemove: true }),
      }) });
      await readWebhookChange(response, snapshot, operation);
      checkContext();
      if (!signal.aborted) setMessage({ expected: { installationId: view.installationId, enabled: view.enabled },
        text: remove ? "Telegram подтвердил снятие регистрации. Проверьте текущее состояние."
          : view.enabled ? "Telegram подтвердил регистрацию. Проверьте настройки и доставку тестового сообщения."
            : "Telegram подтвердил регистрацию. Для проверки доставки сначала включите бота в Агате." });
    } catch (error) {
      if (!signal.aborted) setMessage({ failed: true, text: error instanceof ApiError && error.status === 409
        ? "Регистрация не подтверждена. Настройки могли измениться. Заново проверьте их в Telegram."
        : "Нет подтверждения от Telegram. Перед повтором обязательно проверьте регистрацию." });
    } finally {
      finish(signal, submitted);
    }
  }

  async function toggle(view: TelegramControlState) {
    const signal = begin("Ожидаем подтверждения операции…");
    if (!signal) return;
    const closing = view.enabled;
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
      finish(signal, submitted);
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
      {pending && <p role="status">{progress}</p>}
      {message && (message.failed || state || loadError) && <p ref={feedback} tabIndex={-1}
        role={message.failed ? "alert" : "status"} className={message.failed ? "form-error" : ""}>{message.text}</p>}
      {loadError ? <p role="alert">Не удалось получить состояние бота в Агате. Проверьте соединение и права администратора установки.</p> :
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
          <p>Включение и отключение в Агате не меняют регистрацию у Telegram.</p>
        </>}
      <div className="telegram-control__actions">
        <button type="button" className="button button--secondary" disabled={pending || (!state && !loadError)}
          onClick={() => { if (!loadError) setMessage(undefined); reload(); }}>Обновить состояние</button>
        {state && <button type="button" className={state.enabled ? "button button--secondary" : "button button--primary"}
          disabled={pending || (!state.enabled && state.webhookBusy)} onClick={() => void toggle(state)}>
          {state.enabled ? "Отключить в Агате" : "Включить в Агате"}
        </button>}
      </div>
      {state && <section ref={registration} className="telegram-control__webhook" aria-labelledby="telegram-webhook-title">
        <div className="telegram-control__inspect">
          <h3 id="telegram-webhook-title">Регистрация в Telegram</h3>
          <button type="button" className="button button--secondary" disabled={pending || state.webhookBusy}
            onClick={() => void inspect(state)}>Проверить в Telegram</button>
        </div>
        {!review ? <p>Проверка запросит настройки у Telegram. Сообщения и история не передаются.</p> :
          <>
            <p ref={reviewLabel} className="telegram-control__configuration" role="status" tabIndex={-1}>
              {registrationLabel[review.configuration]}
            </p>
            <dl>
              <div><dt>Обновлений в очереди</dt><dd>{review.pendingUpdateCount}</dd></div>
              <div><dt>Последняя ошибка доставки</dt><dd>{telegramDate(review.lastErrorAt)}</dd></div>
              <div><dt>Ошибка синхронизации</dt><dd>{telegramDate(review.lastSynchronizationErrorAt)}</dd></div>
            </dl>
            {review.configuration === "other-address"
              ? <p>Для смены адреса обратитесь к владельцу текущей регистрации.</p>
              : <p>Проверка не подтверждает секрет и доставку. Для проверки отправьте тестовое сообщение после включения бота.</p>}
            {!state.webhookShared && state.enabled && ["matches", "other-settings"].includes(review.configuration) &&
              <p>Чтобы снять регистрацию, сначала отключите бота в Агате.</p>}
            {mayChangeWebhook(state, review, "register") &&
              <div className="telegram-control__inspect">
                <button type="button" className="button button--secondary" disabled={pending}
                  onClick={() => void changeRegistration(state, review, "register")}>
                  {review.configuration === "absent" ? "Зарегистрировать" : "Обновить регистрацию"}
                </button>
                {mayChangeWebhook(state, review, "unregister") && <button type="button" className="button button--secondary"
                  disabled={pending} onClick={() => void changeRegistration(state, review, "unregister")}>
                  Снять регистрацию
                </button>}
              </div>}
          </>}
      </section>}
    </div>
  </dialog>, document.body);
}
