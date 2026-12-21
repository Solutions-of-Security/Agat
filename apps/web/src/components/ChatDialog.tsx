import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";
import { readChatReceipt, validHistoryVersion, type ChatMessage } from "../lib/chatTurns";
import { needsReview, readReplayReceipt, type ChatDelivery } from "../lib/chatDeliveries";
import type { Agent } from "../types";
import { Icon } from "./Icon";
import { chatContext, TelegramControl } from "./TelegramControl";
import { TelegramBindings } from "./TelegramBindings";
import { botTarget } from "../lib/telegramBindings";
import { activeProjectId } from "../lib/auth";
import { ChatDeliveries } from "./ChatDeliveries";
import "./chat-dialog.css";

interface Conversation { id: string; agentId: string; bindingId: string | null; closed: boolean }
interface History extends Conversation {
  external: string | null; consentCode: string | null; historyVersion: string;
  turns: { id: string; runId: string; prompt: string; answer: string | null; status: string }[];
  deliveryIssues?: number;
  deliveries: { eventId: string; status: string; type: string; attempts: number; deliveryVersion?: string }[];
}
interface Settings { enabled: boolean; callback: boolean; telegramAdmin?: true; telegramBindingAdmin?: unknown; telegram: { bindings: { id: string; externalUserId: string }[] } | null }
const states: Record<string, string> = {
  queued: "В очереди", running: "В работе", waiting_approval: "Нужно согласование", completed: "Завершён",
  cancelled: "Отменён", failed: "Ошибка", pending: "Ожидает отправки", sending: "Отправка", retry: "Повтор",
  unknown: "Доставка не подтверждена", "dead-letter": "Не доставлено", delivered: "Доставлено",
};
const failure = (error: unknown) => error instanceof Error ? error.message : "Ошибка диалога";

export function ChatDialog({ agents, onClose, onRun }: { agents: Agent[]; onClose: () => void; onRun: (id: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const [sessions, setSessions] = useState<Conversation[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [manageBot, setManageBot] = useState<"control" | "bindings">();
  const bot = settings?.enabled ? botTarget(settings.telegramBindingAdmin, activeProjectId()) : undefined;
  const bindingButton = useRef<HTMLButtonElement>(null);
  const fromBindings = useRef(false);
  const [settingsRevision, reloadSettings] = useState(0);
  const [settingsPhase, setSettingsPhase] = useState<"loading" | "ready" | "failed">("loading");
  const initialSelection = useRef(true);
  const restoreFocus = useRef(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const selectDialog = useRef<HTMLSelectElement>(null);
  const [id, setId] = useState("");
  const [agentId, setAgentId] = useState(agents[0]?.id ?? "");
  const [bindingId, setBindingId] = useState("");
  const [callback, setCallback] = useState(false);
  const [consent, setConsent] = useState<string | null>(null);
  const [history, setHistory] = useState<History & { request: number }>();
  const [text, setText] = useState("");
  const [checkContext] = useState(chatContext);
  const [draftVersion, setDraftVersion] = useState<string | null>(null);
  const [retry, setRetry] = useState<ChatMessage | null>(null);
  const writing = useRef<AbortController | null>(null);
  const [readError, setReadError] = useState("");
  const [resetTurn, setResetTurn] = useState<string | null>(null);
  const [replayRevision, setReplayRevision] = useState(0);
  const [receipt, setReceipt] = useState<{ eventId: string; text: string; error?: boolean }>();
  const receiptLabel = useRef<HTMLParagraphElement>(null);
  const [saving, setPending] = useState(false);
  const pending = saving || settingsPhase !== "ready";
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const path = "conversations/" + encodeURIComponent(id);
  const current = history?.id === id ? history : undefined;
  const last = current?.turns.at(-1);
  const busy = !!last && ["queued", "running", "waiting_approval"].includes(last.status);
  const ready = !!current && current.request === reload && !readError;
  const versioned = validHistoryVersion(current?.historyVersion);
  const changed = !!text.trim() && draftVersion !== current?.historyVersion;
  const canReplay = current && !readError && !pending && !retry && resetTurn !== last?.id && !current.closed && !!settings?.enabled &&
    (current.bindingId ? settings.telegram?.bindings.some(item => item.id === current.bindingId) : settings.callback);
  const canSend = ready && versioned && !busy && !current.closed && !current.bindingId &&
    !!text.trim() && !changed && !pending && !retry && (!current.external || (!!consent && consent === current.consentCode));
  const agentName = (agent: string) => agents.find(item => item.id === agent)?.name ?? agent;

  useEffect(() => {
    const modal = dialog.current!;
    if (!modal.open) modal.showModal();
    const controller = new AbortController();
    const { signal } = controller;
    const options = { signal, checkContext, attemptTimeoutMs: 10_000 };
    void Promise.all([api.chat<Settings>("config", options), api.chat<{ conversations: Conversation[] }>("conversations", options)])
      .then(([options, result]) => {
        if (signal.aborted) return;
        checkContext();
        if (!options?.enabled || !Array.isArray(result?.conversations)) throw new Error();
        if (initialSelection.current) {
          setId(result.conversations.find(session => !session.closed)?.id ?? "");
          initialSelection.current = false;
        } else setBindingId(previous => options.telegram?.bindings.some(item => item.id === previous) ? previous : "");
        setSettings(options);
        setSessions(result.conversations);
        setSettingsPhase("ready");
      }).catch(() => { if (!signal.aborted) setSettingsPhase("failed"); });
    return () => { controller.abort(); writing.current?.abort(); };
  }, [checkContext, settingsRevision]);

  useEffect(() => {
    if (settingsPhase === "loading" || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body || document.activeElement === dialog.current) {
      const entry = fromBindings.current ? bindingButton.current : null;
      (entry ?? settingsButton.current ?? selectDialog.current ?? dialog.current)?.focus();
    }
  }, [settingsPhase]);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      try {
        const result = await api.chat<History>(path, { signal: controller.signal, checkContext, attemptTimeoutMs: 30_000 });
        if (controller.signal.aborted) return;
        checkContext();
        if (!result || result.id !== id || !Array.isArray(result.turns) || !Array.isArray(result.deliveries)) {
          throw new Error("Не удалось проверить историю диалога.");
        }
        setHistory({ ...result, request: reload });
        setReadError("");
        if ((!result.closed && result.bindingId) || ["queued", "running", "waiting_approval"].includes(result.turns.at(-1)?.status ?? "")
          || result.deliveries.some(item => ["pending", "sending", "retry"].includes(item.status))) {
          timer = window.setTimeout(() => void load(), 2000);
        }
      } catch (reason) { if (!controller.signal.aborted) setReadError(failure(reason)); }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, path, reload, checkContext]);

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [id, last?.id, last?.status]);

  useEffect(() => {
    if (receipt) receiptLabel.current?.focus();
  }, [receipt]);

  function clearDraft() {
    setReceipt(undefined);
    setConsent(null);
    setText("");
    setDraftVersion(null);
    setRetry(null);
    setError("");
  }
  function select(value: string) {
    setResetTurn(null);
    setId(value);
    setHistory(undefined);
    setReadError("");
    clearDraft();
  }
  const refresh = useCallback(() => {
    setReadError("");
    setReload(value => value + 1);
  }, []);
  function updateSettings() {
    restoreFocus.current = true;
    setSettingsPhase("loading");
    setSettings(null);
    reloadSettings(value => value + 1);
    refresh();
  }
  function beginWrite() {
    if (writing.current || pending) return;
    const operation = new AbortController();
    writing.current = operation;
    setPending(true);
    setReceipt(undefined);
    setError("");
    return { signal: operation.signal, checkContext };
  }
  function endWrite() {
    writing.current = null;
    setPending(false);
  }
  async function replay(item: ChatDelivery) {
    if (!canReplay || !ready || !needsReview(item.status)) return;
    const request = beginWrite();
    if (!request) return;
    const { eventId, deliveryVersion } = item;
    setReceipt({ eventId, text: "Запрашиваем повтор доставки…" });
    try {
      const response = await api.chatReplay({ conversationId: id }, { ...request, body: JSON.stringify({
        eventId, deliveryVersion, ...(item.status === "unknown" && { confirmNotDelivered: true }),
      }) });
      await readReplayReceipt(response, id, item);
      checkContext();
      setReceipt({ eventId, text: "Повтор поставлен в очередь. Результат доставки проверьте в списке уведомлений." });
    } catch (reason) {
      if (request.signal.aborted) return;
      const message = reason instanceof ApiError && reason.status === 409
        ? "Повтор отклонён. Проверьте текущее состояние уведомления и канала."
        : reason instanceof ApiError && [401, 403, 404].includes(reason.status)
          ? "Нет доступа к повтору. Проверьте диалог и права в проекте."
          : "Постановка в очередь не подтверждена. Перед новым повтором проверьте уведомление в списке и у получателя.";
      setReceipt({ eventId, text: message, error: true });
    } finally {
      if (!request.signal.aborted) {
        // Refresh an older page even when the latest hundred rows have not changed.
        setReplayRevision(value => value + 1);
        refresh();
      }
      endWrite();
    }
  }
  async function send(message: ChatMessage) {
    const request = beginWrite();
    if (!request) return;
    try {
      const response = await api.chatTurn(id, { ...request, body: JSON.stringify(message) });
      await readChatReceipt(response, id, message.eventId);
      checkContext();
      clearDraft();
      refresh();
    } catch (reason) {
      if (request.signal.aborted) return;
      // Refusal of a retry says nothing about the original request.
      if (!retry && reason instanceof ApiError && [400, 401, 403, 404, 409, 413, 422, 429].includes(reason.status)) {
        setConsent(null);
        setError(failure(reason));
      } else {
        setRetry(message);
        if (reason instanceof ApiError && reason.status === 409) setError(failure(reason));
      }
      refresh();
    } finally { endWrite(); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!settings || pending || retry || resetTurn === last?.id) return;
    if (id) {
      if (canSend && current) await send({
        eventId: crypto.randomUUID(), text, historyVersion: current.historyVersion, publicContextCode: consent,
      });
      return;
    }
    const request = beginWrite();
    if (!request) return;
    try {
      const created = await api.chat<Conversation>("conversations", { ...request, method: "POST",
        body: JSON.stringify({ agentId, bindingId: bindingId || undefined, callback: !bindingId && callback }) });
      checkContext();
      setSessions(previous => [created, ...previous]);
      select(created.id);
      setBindingId(""); setCallback(false);
    } catch (reason) { if (!request.signal.aborted) setError(failure(reason)); }
    finally { endWrite(); }
  }
  async function update(operation: "cancel" | "close" | "reset") {
    if (retry || !ready || (operation === "reset" && (!last || resetTurn !== last.id))) return;
    const request = beginWrite();
    if (!request) return;
    setResetTurn(null);
    try {
      await api.chat(path + "/" + operation, { ...request, method: "POST", body: JSON.stringify({ turnId: last?.id }) });
      checkContext();
      if (operation === "reset" || operation === "close") setConsent(null);
      if (operation === "close") setSessions(old => old.map(item => item.id === id ? { ...item, closed: true } : item));
      refresh();
    } catch (reason) {
      if (!request.signal.aborted) { setError(failure(reason)); refresh(); }
    } finally { endWrite(); }
  }

  return <dialog className="run-dialog chat-dialog" aria-labelledby="chat-title" ref={dialog} onCancel={onClose}>
    <form onSubmit={submit}>
      <div className="dialog-head">
        <div><h2 id="chat-title">Диалоги</h2><p>Сообщения и ответы сохраняются в запусках проекта.</p></div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть окно диалогов"><Icon name="close" /></button>
      </div>
      {settingsPhase === "failed" && <div className="chat-dialog__retry">
        <p role="alert">Не удалось загрузить настройки и список диалогов. Проверьте сеанс и повторите чтение.</p>
        <button className="button button--secondary" type="button" ref={settingsButton} onClick={updateSettings}>
          Обновить настройки диалогов
        </button>
      </div>}
      {settings?.enabled && settings.telegramAdmin === true && <button type="button" ref={settingsButton}
        className="button button--secondary chat-dialog__manage" disabled={pending || Boolean(retry)}
        onClick={() => { fromBindings.current = false; setManageBot("control"); }}><Icon name="plug" />Управление Telegram</button>}
      {bot && <button type="button" ref={bindingButton} className="button button--secondary chat-dialog__manage"
        disabled={pending || Boolean(retry)} onClick={() => { fromBindings.current = true; setManageBot("bindings"); }}>
        Пользователи Telegram
      </button>}
      {(sessions.length > 0 || !!id) && <label className="field"><span id="chat-conversation-title">Диалог</span>
        <select value={id} ref={selectDialog} aria-labelledby="chat-conversation-title"
          aria-describedby={text ? "chat-conversation-hint" : undefined} disabled={pending || Boolean(retry)} onChange={event => select(event.target.value)}>
          <option value="">Новый диалог</option>
          {id && !sessions.some(session => session.id === id) && <option value={id}>
            Текущий диалог · {id.slice(0, 6)} · вне списка
          </option>}
          {sessions.map(session => <option key={session.id} value={session.id}>
            {agentName(session.agentId)} · {session.bindingId ? "Telegram" : "Агат"} · {session.id.slice(0, 6)}{session.closed ? " · закрыт" : ""}
          </option>)}
        </select>
        {!!text && <small id="chat-conversation-hint">Скопируйте черновик перед сменой диалога.</small>}
      </label>}
      {!id && settings && <>
        <label className="field"><span>Агент диалога</span>
          <select value={agentId} required onChange={event => setAgentId(event.target.value)}>
            {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}{agent.model ? " · " + agent.model : ""}</option>)}
          </select>
        </label>
        {settings.telegram && <label className="field"><span>Где вести диалог</span>
          <select value={bindingId} onChange={event => setBindingId(event.target.value)}>
            <option value="">В Агате</option>
            {settings.telegram.bindings.map(item => <option key={item.id} value={item.id}>Telegram · {item.externalUserId}</option>)}
          </select>
          {!settings.telegram.bindings.length && <small>Для Telegram администратор должен привязать ваш аккаунт к боту проекта.</small>}
        </label>}
        {settings.callback && !bindingId && <label><input type="checkbox" checked={callback} onChange={e => setCallback(e.target.checked)} /> Передавать статусы на HTTPS-адрес проекта</label>}
        <button className="button button--primary" disabled={pending || !agentId}>{bindingId ? "Подключить Telegram" : "Начать диалог"}</button>
      </>}
      {current && <>
        {current.bindingId && !current.closed && settingsPhase === "ready" && (settings?.telegram?.bindings.some(item => item.id === current.bindingId)
          ? <p>Пишите боту в личном чате Telegram. Команды — /status, /cancel и /new.</p>
          : <p>Привязка Telegram недоступна. Проверьте доступ и откройте новый диалог.</p>)}
        {current.turns.length > 0 && <div className="chat-dialog__history" ref={log} role="log" aria-label="История диалога">
          {current.turns.map(turn => <article key={turn.id}>
            <p className="chat-dialog__prompt">{turn.prompt}</p>
            {turn.answer && <p>{turn.answer}</p>}
            <button type="button" onClick={() => { onClose(); onRun(turn.runId); }}>Открыть запуск · {states[turn.status] ?? turn.status}</button>
          </article>)}
        </div>}
        {current.deliveries[0] && (typeof current.deliveryIssues === "number" && current.deliveries[0].deliveryVersion ?
          <ChatDeliveries key={id} id={id} channel={current.bindingId ? "Telegram" : "HTTPS"} issues={current.deliveryIssues}
            latest={states[current.deliveries[0].status] ?? "Последнее событие"}
            refreshing={!ready} onReplay={canReplay ? replay : undefined}
            revision={replayRevision + ":" + current.deliveries.map(item => item.deliveryVersion).join(":") + ":" + current.deliveryIssues}
            checkContext={checkContext} onRefresh={refresh} /> : <details>
          <summary>Доставка · {states[current.deliveries[0]!.status]}</summary>
          {current.deliveries.slice(0, 8).map(item => <p key={item.eventId}>{item.eventId.slice(0, 8)} · {states[item.status]} · попыток {item.attempts}</p>)}
        </details>)}
        {receipt && <p className={"chat-dialog__receipt" + (receipt.error ? " form-error" : "")} tabIndex={-1}
          ref={receiptLabel} role={receipt.error ? "alert" : "status"}>{receipt.text} <code>{receipt.eventId}</code></p>}
        {!current.closed && !current.bindingId && !versioned &&
          <p role="alert" className="form-error">Обновите координатор, чтобы отправлять сообщения с проверкой истории.</p>}
        {current.closed && !!text && <p role="status">Диалог закрыт. Скопируйте черновик перед выходом.</p>}
        {!current.bindingId && (!current.closed || !!text) && <label className="field"><span>Сообщение</span>
          <textarea required maxLength={8192} rows={3} placeholder="Задайте вопрос агенту" value={text}
            disabled={saving} readOnly={pending || Boolean(retry) || current.closed || !versioned} onChange={event => {
              if (retry || writing.current || current.closed || !versioned) return;
              if (!text.trim()) setDraftVersion(current.historyVersion);
              setConsent(null);
              setText(event.target.value);
            }} />
        </label>}
        {retry ? <div className="chat-dialog__retry" role="group" aria-label="Проверка отправки">
          <p role="status">Приём сообщения не подтверждён.</p>
          <p>Проверьте историю. Повтор вернёт прежний запуск или отправит сообщение, если оно не дошло.
            При закрытии окна черновик будет удалён.</p>
          {retry.publicContextCode && <p>Повтор сохранит ваше согласие на передачу сообщения и истории внешней модели {current.external}.</p>}
          <div className="chat-dialog__actions">
            <button type="button" className="button button--secondary" disabled={pending} onClick={() => {
              clearDraft(); refresh();
            }}>Убрать черновик</button>
            <button type="button" className="button button--primary" disabled={pending || !ready || current.closed || !versioned}
              onClick={() => void send(retry)}>Повторить отправку</button>
          </div>
        </div> : <>
        {!current.closed && !current.bindingId && changed && versioned &&
          <div className="chat-dialog__retry">
            <p role="status">Черновик сохранён. Проверьте обновлённую историю перед отправкой.</p>
            <button type="button" className="button button--secondary" disabled={pending || !ready || busy} onClick={() => {
              setConsent(null); setDraftVersion(current.historyVersion); setError("");
            }}>Использовать текущую историю</button>
          </div>}
        {current.external && !current.bindingId && !current.closed && <label>
          <input type="checkbox" disabled={pending || !ready || changed || !versioned || !text.trim()}
            checked={Boolean(!changed && consent && consent === current.consentCode)}
            onChange={event => setConsent(event.target.checked ? current.consentCode : null)} />
          {" "}Разрешаю передать публичное сообщение и историю внешней модели {current.external}.
        </label>}
        {!current.closed && last && resetTurn === last.id && !busy ? <div role="group" aria-label="Подтверждение очистки">
          <p>Очистить историю этого диалога? Запуски сохранятся в проекте.</p>
          <div className="chat-dialog__actions">
            <button type="button" className="button button--secondary" onClick={()=>setResetTurn(null)}>Сохранить историю</button>
            <button type="button" className="button button--primary" disabled={pending || !ready} onClick={()=>void update("reset")}>Подтвердить очистку</button>
          </div>
        </div> : !current.closed && <div className="chat-dialog__actions">
          {busy ? <button type="button" className="button button--secondary" disabled={pending || !ready}
            onClick={() => void update("cancel")}>Отменить запуск</button> : <>
            <button type="button" className="button button--secondary" disabled={pending || !ready} onClick={() => void update("close")}>Завершить диалог</button>
            {last && <button type="button" className="button button--secondary" disabled={pending || !ready} onClick={() => setResetTurn(last.id)}>Очистить историю</button>}
          </>}
          {!current.bindingId && <button className="button button--primary" disabled={!canSend}>Отправить</button>}
        </div>}
        </>}
      </>}
      {readError && <div className="chat-dialog__retry">
        <p role="alert">{readError}</p>
        <button type="button" className="button button--secondary" disabled={pending} onClick={refresh}>Обновить историю</button>
      </div>}
      {!error && !readError && (settingsPhase === "loading" || (settingsPhase === "ready" && id && !current)) && <p role="status">Загружаем диалог…</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
    </form>
    {manageBot === "bindings" && bot && <TelegramBindings target={bot} checkContext={checkContext} onInvalid={onClose} onClose={() => {
      setManageBot(undefined);
      updateSettings();
    }} />}
    {manageBot === "control" && <TelegramControl checkContext={checkContext} onInvalid={onClose} onClose={() => {
      setManageBot(undefined);
      updateSettings();
    }} />}
  </dialog>;
}
