import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import { subscribeActiveProject, subscribeLocalSession } from "../lib/auth";
import {
  checkBindingRemoval, checkNewBinding, readBotPage, validBotSubject, validBotUserId,
  type BotPage, type BotTarget, type BotUser, type UserBinding,
} from "../lib/telegramBindings";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import "./telegram-control.css";
import "./telegram-bindings.css";

interface Props {
  target: BotTarget;
  checkContext: () => void;
  onClose: () => void;
  onInvalid: () => void;
}

type Feedback = { text: string; failed?: boolean };

function identityLabel(user: BotUser | UserBinding) {
  // Older installations may have stored arbitrary text in place of a numeric ID.
  return "id" in user && !validBotUserId(user.externalUserId)
    ? "Устаревшая запись " + user.id : "Telegram ID " + user.externalUserId;
}

export function TelegramBindings({ target, checkContext, onClose, onInvalid }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const submit = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const ask = useActionDialog();
  const { installationId, projectId } = target;
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<BotPage>();
  const [readError, setReadError] = useState(false);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState<Feedback>();
  const [adding, setAdding] = useState(false);
  const [subject, setSubject] = useState("");
  const [externalUserId, setExternalUserId] = useState("");
  const [verified, setVerified] = useState(false);
  const pending = !!progress;
  const ready = validBotUserId(externalUserId) && validBotSubject(subject) && verified;

  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => {
      submit.current?.abort();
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
    const after = cursors.at(-1);
    void (async () => {
      try {
        checkContext();
        const response = await api.telegramBindings(installationId, { method: "GET", after }, { checkContext, signal });
        const value = await readBotPage(response, { projectId, installationId }, after);
        checkContext();
        if (!signal.aborted) setPage(value);
      } catch {
        if (!signal.aborted) setReadError(true);
      }
    })();
    return () => controller.abort();
  }, [cursors, checkContext, projectId, installationId]);

  useEffect(() => {
    if (message && !pending) feedback.current?.focus();
  }, [message, pending]);

  useEffect(() => {
    if (adding) input.current?.focus();
  }, [adding]);

  function load(next: string[] = []) {
    setReadError(false);
    setPage(undefined);
    setCursors(next);
    modal.current?.scrollTo(0, 0);
  }

  function rejectMultiline(event: ClipboardEvent<HTMLInputElement>) {
    if (!/[\r\n]/.test(event.clipboardData.getData("text/plain"))) return;
    // A single-line input would silently join pasted lines into a different ID.
    event.preventDefault();
    if (event.currentTarget === input.current) setExternalUserId("");
    else setSubject("");
    setVerified(false);
    setMessage({ failed: true, text: "Вставьте один идентификатор без переноса строки." });
  }

  function clearForm() {
    setAdding(false);
    setExternalUserId("");
    setSubject("");
    setVerified(false);
  }

  async function change(remove?: UserBinding) {
    if (!page || submit.current || (!remove && !ready)) return;
    const user = remove ?? { externalUserId, subject };
    const controller = new AbortController();
    submit.current = controller;
    const { signal } = controller;
    setMessage(undefined);
    setProgress("Ждём подтверждения…");
    let sent = false;
    try {
      checkContext();
      const answer = await ask({
        signal, title: remove ? "Отозвать привязку?" : "Привязать пользователя?",
        subjectLabel: identityLabel(user), subject: user.subject,
        description: "Бот " + installationId + " · Проект " + projectId,
        impact: remove
          ? "Агат отменит активные задания этой привязки и прекратит дальнейшую доставку. Уже отправленные сообщения останутся у получателя."
          : "Владелец сможет подключить этот аккаунт к диалогу в Агате. Убедитесь, что оба идентификатора принадлежат одному человеку.",
        recovery: remove ? "Для возврата доступа потребуется новая привязка и новый диалог."
          : "Чтобы остановить доступ, отзовите привязку в списке пользователей.",
        tone: "warning", confirmLabel: remove ? "Отозвать привязку" : "Подтвердить привязку",
      });
      if (!answer.confirmed || signal.aborted) return;
      checkContext();
      setProgress(remove ? "Отзываем привязку…" : "Сохраняем привязку…");
      const response = await api.telegramBindings(installationId,
        remove ? { method: "DELETE", id: remove.id }
          : { method: "POST", body: JSON.stringify({ ...target, ...user, provider: "telegram" }) },
        { checkContext, signal, beforeFetch: () => { sent = true; } });
      if (remove) checkBindingRemoval(response);
      else await checkNewBinding(response, target, user);
      checkContext();
      if (!signal.aborted) setMessage({ text: remove
        ? "Привязка отозвана. " + identityLabel(user) : "Привязка создана. " + identityLabel(user) });
    } catch (error) {
      if (signal.aborted) return;
      const denied = error instanceof ApiError && [401, 403, 404, 409].includes(error.status);
      setMessage({ failed: true, text: denied
        ? "Изменение отклонено. Проверьте доступ, проект, бота и текущие привязки."
        : sent ? "Результат не подтверждён. Сверьте список и состояние заданий перед новой попыткой. Запрос не повторялся."
          : "Не удалось проверить сеанс. Обновите страницу." });
    } finally {
      if (!signal.aborted) {
        submit.current = null;
        setProgress("");
        if (sent) {
          clearForm();
          load();
        }
      }
    }
  }

  return createPortal(<dialog ref={modal} className="run-dialog telegram-control bot-bindings" aria-labelledby="bot-users-title"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!pending) onClose(); }}>
    <div className="telegram-control__body">
      <div className="dialog-head">
        <div><h2 id="bot-users-title">Пользователи Telegram</h2><p>Бот {installationId} · Проект {projectId}</p></div>
        <button className="icon-button" type="button" disabled={pending} onClick={onClose} aria-label="Закрыть список пользователей">
          <Icon name="close" />
        </button>
      </div>
      {progress && <p role="status">{progress}</p>}
      {message && <p ref={feedback} tabIndex={-1} role={message.failed ? "alert" : "status"}
        className={message.failed ? "form-error" : "bot-bindings__success"}>{message.text}</p>}
      {readError ? <>
        <p role="alert">Не удалось проверить список. Обновите его или закройте окно и проверьте настройки заново.</p>
        <button type="button" className="button button--secondary" onClick={() => load()}>Обновить список</button>
      </> : !page ? <p role="status">Загружаем привязки…</p> : <>
        {adding ? <form className="bot-bindings__add" onSubmit={event => { event.preventDefault(); void change(); }}>
          <h3>Новая привязка</h3>
          <label className="field"><span>ID пользователя Telegram</span>
            <input ref={input} inputMode="numeric" autoComplete="off" placeholder="Например, 23456" required onPaste={rejectMultiline}
              disabled={pending} value={externalUserId} onChange={event => { setExternalUserId(event.target.value); setVerified(false); setMessage(undefined); }} />
          </label>
          {externalUserId && !validBotUserId(externalUserId) && <p className="form-error">Укажите целый ID от 1 до 9007199254740991 без пробелов и ведущих нулей.</p>}
          <label className="field"><span>Идентификатор пользователя Агата</span>
            <input autoComplete="off" spellCheck={false} placeholder="local-user:…" required onPaste={rejectMultiline} disabled={pending} value={subject}
              onChange={event => { setSubject(event.target.value); setVerified(false); setMessage(undefined); }} />
          </label>
          {subject && !validBotSubject(subject)
            ? <p className="form-error">Вставьте полный идентификатор пользователя с префиксом local-user.</p>
            : <p>Идентификатор можно получить у администратора индивидуального доступа.</p>}
          <label className="bot-bindings__check">
            <input type="checkbox" required checked={verified} onChange={event => setVerified(event.target.checked)} disabled={pending} />
            Владелец обоих аккаунтов проверен отдельно
          </label>
          <div className="bot-bindings__actions">
            <button type="button" className="button button--secondary" disabled={pending}
              onClick={() => { clearForm(); requestAnimationFrame(() => newButton.current?.focus()); }}>Отмена</button>
            <button type="submit" className="button button--primary" disabled={pending || !ready}>Проверить привязку</button>
          </div>
        </form> : <div className="bot-bindings__actions">
          <button type="button" className="button button--secondary" disabled={pending} onClick={() => load()}>Обновить список</button>
          <button type="button" className="button button--primary" ref={newButton} disabled={pending}
            onClick={() => { setMessage(undefined); setAdding(true); }}>Привязать пользователя</button>
        </div>}
        <div className="bot-bindings__summary">
          <h3>Разрешённые аккаунты</h3>
          <span>Страница {cursors.length + 1}</span>
        </div>
        {page.bindings.length ? <ul className="bot-bindings__list">
          {page.bindings.map(row => <li key={row.id}>
            <div><strong>{identityLabel(row)}</strong><code>{row.subject}</code></div>
            <button type="button" className="button button--secondary" disabled={pending || adding}
              aria-label={"Отозвать привязку · " + identityLabel(row)} onClick={() => void change(row)}>Отозвать</button>
          </li>)}
        </ul> : <p>{cursors.length ? "Больше привязок нет." : "У этого бота пока нет привязанных пользователей."}</p>}
        {(!!cursors.length || page.next) && <div className="bot-bindings__actions">
          <button type="button" className="button button--secondary" disabled={pending || adding || !cursors.length}
            onClick={() => load(cursors.slice(0, -1))}>Предыдущая страница</button>
          <button type="button" className="button button--secondary" disabled={pending || adding || !page.next}
            onClick={() => page.next && load([...cursors, page.next])}>Следующая страница</button>
        </div>}
      </>}
    </div>
  </dialog>, document.body);
}
