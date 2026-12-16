import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import type { Agent } from "../types";
import { Icon } from "./Icon";
import "./chat-dialog.css";

interface Conversation { id: string; agentId: string; bindingId: string | null; closed: boolean }
interface History extends Conversation {
  external: string | null; consentCode: string | null;
  turns: { id: string; runId: string; prompt: string; answer: string | null; status: string }[];
  deliveries: { eventId: string; status: string; type: string; attempts: number }[];
}
interface Settings { callback: boolean; telegram: { bindings: { id: string; externalUserId: string }[] } | null }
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
  const [id, setId] = useState("");
  const [agentId, setAgentId] = useState(agents[0]?.id ?? "");
  const [bindingId, setBindingId] = useState("");
  const [callback, setCallback] = useState(false);
  const [consent, setConsent] = useState<string | null>(null);
  const [history, setHistory] = useState<History>();
  const [text, setText] = useState("");
  const eventId = useRef<string | null>(null);
  const [resetTurn, setResetTurn] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const path = "conversations/" + encodeURIComponent(id);
  const current = history?.id === id ? history : undefined;
  const last = current?.turns.at(-1);
  const busy = !!last && ["queued", "running", "waiting_approval"].includes(last.status);
  const agentName = (agent: string) => agents.find(item => item.id === agent)?.name ?? agent;

  useEffect(() => {
    const modal = dialog.current!;
    if (!modal.open) modal.showModal();
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([api.chat<Settings>("config", { signal }), api.chat<{ conversations: Conversation[] }>("conversations", { signal })])
      .then(([options, result]) => {
        if (signal.aborted) return;
        setSettings(options);
        setSessions(result.conversations);
        setId(result.conversations.find(session => !session.closed)?.id ?? "");
      }).catch(reason => { if (!signal.aborted) setError(failure(reason)); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      try {
        const result = await api.chat<History>(path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setHistory(result);
        if (!result.closed && (result.bindingId || ["queued", "running", "waiting_approval"].includes(result.turns.at(-1)?.status ?? "")
          || result.deliveries.some(item => ["pending", "sending", "retry"].includes(item.status)))) {
          timer = window.setTimeout(() => void load(), 2000);
        }
      } catch (reason) { if (!controller.signal.aborted) setError(failure(reason)); }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, path, reload]);

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [id, last?.id, last?.status]);

  function select(value: string) {
    setResetTurn(null);
    setId(value);
    setHistory(undefined);
    setConsent(null);
    setText("");
    setError("");
    eventId.current = null;
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !settings || resetTurn === last?.id) return;
    setPending(true); setError("");
    try {
      if (!id) {
        const created = await api.chat<Conversation>("conversations", { method: "POST",
          body: JSON.stringify({ agentId, bindingId: bindingId || undefined, callback: !bindingId && callback }) });
        setSessions(previous => [created, ...previous]);
        select(created.id);
        setBindingId(""); setCallback(false);
      } else if (!busy && text.trim() && current && !current.closed && !current.bindingId) {
        eventId.current ??= crypto.randomUUID();
        await api.chat(path + "/turns", { method: "POST", body: JSON.stringify({ eventId: eventId.current, text, publicContextCode: consent }) });
        eventId.current = null;
        setText(""); setConsent(null); setReload(value => value + 1);
      }
    } catch (reason) { setError(failure(reason)); }
    finally { setPending(false); }
  }
  async function update(operation: "cancel" | "close" | "reset") {
    if (operation === "reset" && (!last || resetTurn !== last.id)) return;
    setResetTurn(null);
    setPending(true); setError("");
    try {
      await api.chat(path + "/" + operation, { method: "POST", body: JSON.stringify({ turnId: last?.id }) });
      if (operation === "reset") { setConsent(null); eventId.current = null; }
      if (operation === "close") setSessions(old => old.map(item => item.id === id ? { ...item, closed: true } : item));
      setReload(value => value + 1);
    } catch (reason) { setError(failure(reason)); }
    finally { setPending(false); }
  }

  return <dialog className="run-dialog chat-dialog" aria-labelledby="chat-title" ref={dialog} onCancel={onClose}>
    <form onSubmit={submit}>
      <div className="dialog-head">
        <div><h2 id="chat-title">Диалоги</h2><p>Сообщения и ответы сохраняются в запусках проекта.</p></div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть окно диалогов"><Icon name="close" /></button>
      </div>
      {sessions.length > 0 && <label className="field"><span>Диалог</span>
        <select value={id} disabled={pending} onChange={event => select(event.target.value)}>
          <option value="">Новый диалог</option>
          {sessions.map(session => <option key={session.id} value={session.id}>
            {agentName(session.agentId)} · {session.bindingId ? "Telegram" : "Агат"} · {session.id.slice(0, 6)}{session.closed ? " · закрыт" : ""}
          </option>)}
        </select>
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
        {current.bindingId && !current.closed && <p>Пишите боту в личном чате Telegram. Команды — /status, /cancel и /new.</p>}
        {current.turns.length > 0 && <div className="chat-dialog__history" ref={log} role="log" aria-label="История диалога">
          {current.turns.map(turn => <article key={turn.id}>
            <p className="chat-dialog__prompt">{turn.prompt}</p>
            {turn.answer && <p>{turn.answer}</p>}
            <button type="button" onClick={() => { onClose(); onRun(turn.runId); }}>Открыть запуск · {states[turn.status] ?? turn.status}</button>
          </article>)}
        </div>}
        {current.deliveries.length > 0 && <details>
          <summary>Доставка · {states[current.deliveries[0]!.status]}</summary>
          {current.deliveries.slice(0, 8).map(item => <p key={item.eventId}>{item.eventId.slice(0, 8)} · {states[item.status]} · попыток {item.attempts}</p>)}
        </details>}
        {!current.closed && !current.bindingId && <label className="field"><span>Сообщение</span>
          <textarea required maxLength={8192} rows={3} placeholder="Задайте вопрос агенту" value={text}
            disabled={pending} onChange={event => { eventId.current = null; setConsent(null); setText(event.target.value); }} />
        </label>}
        {current.external && !current.bindingId && !current.closed && <label>
          <input type="checkbox" checked={Boolean(consent && consent === current.consentCode)}
            onChange={event => setConsent(event.target.checked ? current.consentCode : null)} />
          {" "}Разрешаю передать публичное сообщение и историю внешней модели {current.external}.
        </label>}
        {!current.closed && last && resetTurn === last.id && !busy ? <div role="group" aria-label="Подтверждение очистки">
          <p>Очистить историю этого диалога? Запуски сохранятся в проекте.</p>
          <div className="chat-dialog__actions">
            <button type="button" className="button button--secondary" onClick={()=>setResetTurn(null)}>Сохранить историю</button>
            <button type="button" className="button button--primary" onClick={()=>void update("reset")}>Подтвердить очистку</button>
          </div>
        </div> : !current.closed && <div className="chat-dialog__actions">
          {busy ? <button type="button" className="button button--secondary" disabled={pending}
            onClick={() => void update("cancel")}>Отменить запуск</button> : <>
            <button type="button" className="button button--secondary" disabled={pending} onClick={() => void update("close")}>Завершить диалог</button>
            {last && <button type="button" className="button button--secondary" disabled={pending} onClick={() => setResetTurn(last.id)}>Очистить историю</button>}
          </>}
          {!current.bindingId && <button className="button button--primary" disabled={pending || !text.trim() || busy || Boolean(current.external && (!consent || consent !== current.consentCode))}>Отправить</button>}
        </div>}
      </>}
      {!error && (!settings || id && !current) && <p role="status">Загружаем диалог…</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
    </form>
  </dialog>;
}
