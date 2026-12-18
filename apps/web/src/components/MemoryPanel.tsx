import {useEffect, useId, useLayoutEffect, useRef, useState} from "react";
import {api, ApiError} from "../lib/api";
import {memoryTarget, type MemoryEdit, type MemoryTarget} from "../memory";
import type {MemoryEntry} from "../types";
import {useActionDialog} from "./ActionDialog";
import {Icon} from "./Icon";

type Action = MemoryEdit | {action: "delete"};
type Notice = {target: MemoryTarget; message: string; alert?: boolean};
interface Props {
  entries: MemoryEntry[];
  projectId: string;
  total: number;
  busy: boolean;
  unavailable: boolean;
  refreshing: boolean;
  canChange: boolean;
  canReadHistory: boolean;
  canDelete: boolean;
  onMutate: (target: MemoryTarget, apply: () => Promise<void>) => void;
  onRefresh: () => void;
}

const date = new Intl.DateTimeFormat("ru-RU", {day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"});
const status = {superseded: "Исправлена", revoked: "Отозвана", deleted: "Удалена", expired: "Срок истёк"};

function author(writer: string) {
  if (writer === "legacy") return "Автор неизвестен";
  if (writer === "internal") return "Координатор";
  if (writer.startsWith("local-admin:")) return "Администратор";
  return writer.startsWith("service:") ? "Сервис" : "Пользователь";
}

function History({target}: {target: MemoryTarget}) {
  const [before, setBefore] = useState<number[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<Awaited<ReturnType<typeof api.memoryHistory>> | null>(null);
  const [failed, setFailed] = useState(false);
  const cursor = before.at(-1);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setPage(null);
    setFailed(false);
    void api.memoryHistory(target, signal, cursor).then(result => {
      if (!signal.aborted) setPage(result);
    }, () => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [target, cursor, attempt]);

  if (failed) return <div role="alert">Не удалось получить историю. <button type="button" className="button button--secondary"
    onClick={() => setAttempt(n => n + 1)}>Повторить</button></div>;
  if (!page) return <small role="status">Загружаем историю…</small>;
  const next = page.nextBefore;
  return <section className="memory-history" aria-label="История записи">
    <strong>Закрытые версии</strong>
    {page.history.length === 0 ? <div>Закрытых версий пока нет.</div> : <ol>
      {page.history.map(item => <li key={item.id}>
        <b>Версия {item.version}</b><span>{status[item.status]}</span>
        <time dateTime={item.closedAt}>{date.format(new Date(item.closedAt))}</time>
        <span>{author(item.writer)}</span>
      </li>)}
    </ol>}
    <div className="memory-actions">
      {before.length > 0 && <button className="button button--secondary" type="button"
        onClick={() => setBefore(values => values.slice(0, -1))}>Новее</button>}
      {next !== null && <button className="button button--secondary" type="button"
        onClick={() => setBefore(values => [...values, next])}>Раньше</button>}
    </div>
  </section>;
}

function HistoryToggle({target}: {target: MemoryTarget}) {
  const [open, setOpen] = useState(false);
  const section = useId();
  // Keep the original immutable target stable across overview refreshes.
  const [address] = useState(target);
  return <>
    <button className="button button--secondary" type="button" aria-expanded={open} aria-controls={section}
      onClick={() => setOpen(value => !value)}>{open ? "Скрыть историю" : "История"}</button>
    {open && <div className="memory-history-slot" id={section}><History target={address} /></div>}
  </>;
}

type CardProps = Pick<Props, "projectId" | "canChange" | "canReadHistory" | "canDelete" | "busy" | "unavailable"> & {
  entry: MemoryEntry;
  draft: string | null;
  setDraft: (value: string | null) => void;
  submit: (target: MemoryTarget, edit: Action) => void;
};

function Card({projectId, entry, canChange, canReadHistory, canDelete, busy, unavailable, submit, draft, setDraft}: CardProps) {
  const requestAction = useActionDialog();
  const pending = useRef<AbortController | null>(null);
  const descriptionId = useId();
  useLayoutEffect(() => () => pending.current?.abort(), [entry.id, projectId, canChange, canDelete, unavailable]);
  if (unavailable) return null;
  const meta = entry.lifecycle;
  let target: MemoryTarget;
  try {
    target = memoryTarget(projectId, entry);
    const evidence = entry.provenance;
    if (typeof entry.content !== "string" || typeof meta.writer !== "string"
      || (entry.agentName !== null && typeof entry.agentName !== "string")
      || (meta.scope.kind === "report-claim") !== !!evidence
      || (evidence && (evidence.profile !== "report-claim.v1"
        || typeof evidence.runId !== "string" || !evidence.runId || !Number.isSafeInteger(evidence.revision)
        || !Array.isArray(evidence.citations) || !evidence.citations.length
        || evidence.citations.some(c => typeof c?.marker !== "string")))) {
      throw new Error("Некорректная запись");
    }
  } catch {
    return <div className="memory-notice" role="alert">Не удалось проверить версию записи. Обновите список.</div>;
  }
  const fact = meta.scope.kind === "report-claim";
  const kind = fact ? "Факт отчёта" : entry.kind === "episodic" ? "Заметка" : "Временная";
  const editable = canChange && !fact;
  const editing = editable && draft !== null;
  async function close(action: "revoke" | "delete") {
    const removing = action === "delete";
    const controller = new AbortController();
    pending.current = controller;
    const decision = await requestAction({
      signal: controller.signal,
      title: removing ? "Удалить запись?" : "Отозвать запись?",
      description: "Агенты перестанут получать этот текст в новых заданиях.",
      subjectLabel: "Версия " + target.version,
      subject: entry.content.slice(0, 120),
      impact: "Уже выданные задания и прежние результаты сохранятся.",
      recovery: "В истории останутся только сведения о закрытой версии. Восстановить текст из неё нельзя.",
      confirmLabel: removing ? "Удалить запись" : "Отозвать запись", tone: "danger",
    });
    if (pending.current === controller) pending.current = null;
    if (decision.confirmed && !controller.signal.aborted) submit(target, {action});
  }
  return <article aria-describedby={descriptionId}>
    <header className="memory-meta">
      <span className={`memory-kind memory-kind--${entry.kind}`}>{kind}</span>
      <b>Версия {meta.version}</b>
      <span>{entry.agentName ?? (entry.agentId ? "Назначенный агент" : "Все агенты проекта")}</span>
      <span>{entry.expiresAt ? "До " + date.format(new Date(entry.expiresAt)) : "Без срока"}</span>
      <span>{author(meta.writer)}</span>
    </header>
    <p id={descriptionId}>{entry.content}</p>
    {entry.provenance && <a href={"#runs/" + encodeURIComponent(entry.provenance.runId)}>
      Исходный отчёт · решение №{entry.provenance.revision} · {entry.provenance.citations.map(c => c.marker).join(", ")}
    </a>}
    {fact && <small>Для исправления нужен новый принятый отчёт.</small>}
    {editing && <form className="memory-editor" onSubmit={event => {
      event.preventDefault();
      if (!busy && draft.trim() && draft.trim() !== entry.content) submit(target, {action: "correct", content: draft});
    }}>
      <label className="field"><span>Новый текст</span>
        <textarea autoFocus rows={4} maxLength={20_000} required disabled={busy} value={draft} onChange={event => setDraft(event.target.value)} />
      </label>
      <small>Сохранится новая версия. Агент и срок останутся прежними.</small>
      <div className="memory-actions">
        <button className="button button--primary" disabled={busy || !draft.trim() || draft.trim() === entry.content}>Сохранить исправление</button>
        <button className="button button--secondary" type="button" disabled={busy} onClick={() => setDraft(null)}>Отмена</button>
      </div>
    </form>}
    {!editing && <div className="memory-actions">
      {editable && <button className="button button--secondary" type="button" disabled={busy}
        onClick={() => setDraft(entry.content)}>Исправить</button>}
      {canChange && <button className="button button--secondary" type="button" disabled={busy}
        onClick={() => void close("revoke")}>Отозвать</button>}
      {canDelete && <button className="icon-button icon-button--danger" type="button" disabled={busy}
        onClick={() => void close("delete")} aria-label="Удалить запись"><Icon name="trash" size={15} /></button>}
      {canReadHistory && <HistoryToggle target={target} />}
    </div>}
  </article>;
}

export function MemoryPanel({entries, projectId, total, busy, unavailable, refreshing, onMutate, onRefresh, canChange, canReadHistory, canDelete}: Props) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  function setDraft(id: string, text: string | null) {
    setDrafts(current => {
      const next = new Map(current);
      if (text === null) next.delete(id);
      else next.set(id, text);
      return next;
    });
  }
  // A stale page can even predate the creation of an unrelated draft.
  // Prune only against a verified page, or immediately on permission loss.
  useLayoutEffect(() => {
    if (canChange && unavailable) return;
    setDrafts(current => {
      if (!current.size) return current;
      const visible = new Set(canChange ? entries.map(e => e.id) : []);
      const kept = new Map([...current].filter(([id]) => visible.has(id)));
      return kept.size === current.size ? current : kept;
    });
  }, [canChange, entries, unavailable]);
  function submit(target: MemoryTarget, edit: Action) {
    setNotice(null);
    onMutate(target, async () => {
      try {
        if (edit.action === "delete") {
          await api.deleteMemory(target);
          setDraft(target.id, null);
          setNotice({target, message: "Запись удалена. Текст исключён из новых заданий."});
        } else {
          const result = await api.changeMemory(target, edit);
          setDraft(target.id, null);
          setNotice({target, message: result.status === "revoked"
            ? "Запись отозвана. Текст исключён из новых заданий."
            : "Сохранена версия " + result.target.version + ". Агент и срок остались прежними."});
        }
      } catch (error) {
        const stale = error instanceof ApiError && error.status === 409 && error.code === "MEMORY_VERSION_CONFLICT";
        const rejected = error instanceof ApiError && [400, 401, 403].includes(error.status);
        const message = stale ? "Запись уже изменилась или недоступна. Сверьте текущую версию перед повтором."
          : rejected ? error.message : "Нет подтверждения изменения. Проверьте историю перед повтором.";
        if (!rejected) setDraft(target.id, null);
        setNotice({target, message, alert: true});
        throw error;
      }
    });
  }
  return <section className="knowledge-memory" aria-label="Управляемая память">
    <header><div><span>ПАМЯТЬ</span><h2>Управляемая память</h2></div>
      <button className="button button--secondary" type="button" disabled={refreshing} onClick={onRefresh}>Обновить записи</button>
    </header>
    {notice && <div className="memory-notice" role={notice.alert ? "alert" : "status"}>
      <strong>{notice.message}</strong>
      {canReadHistory && (unavailable || !entries.some(entry => entry.lifecycle?.lineageId === notice.target.lineageId)) &&
        <HistoryToggle key={notice.target.id} target={notice.target} />}
    </div>}
    {total > entries.length && !unavailable && !busy && <small className="memory-limit">Показано {entries.length} из {total} активных записей.</small>}
    {unavailable ? <p className="knowledge-memory__empty" role="status">
      {refreshing ? "Обновляем список записей…" : "Записи скрыты до проверки текущих версий. Обновите записи."}
    </p> : entries.length === 0 && <p className="knowledge-memory__empty">Активных записей пока нет.</p>}
    {entries.map(entry =>
      <Card key={entry.id} draft={drafts.get(entry.id) ?? null} setDraft={text => setDraft(entry.id, text)}
        {...{projectId, entry, busy, unavailable, canChange, canReadHistory, canDelete, submit}} />)}
  </section>;
}
