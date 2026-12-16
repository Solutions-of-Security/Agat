import { useEffect, useState, type FormEvent } from "react";
import type { ApprovalHistoryPage, HistoryEntry, HistoryStatus } from "../../../coordinator/src/approval-history-contract";
import { api } from "../lib/api";
import { Icon } from "./Icon";

const statuses: Record<HistoryStatus, string> = {
  approved: "Согласовано",
  rejected: "Отклонено",
  partial: "Промежуточный голос",
};
const date = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", year: "numeric" });
const time = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const emptyPage: ApprovalHistoryPage = { items: [], nextCursor: null };

function historyQuery(form: HTMLFormElement): string {
  const fields = new FormData(form);
  const params = new URLSearchParams();
  for (const key of ["q", "kind", "status"]) {
    const value = String(fields.get(key) ?? "").trim();
    if (value) params.set(key, value);
  }
  // Use local midnights, including the whole end day across DST boundaries.
  for (const key of ["from", "to"]) {
    const value = fields.get(key);
    if (!value) continue;
    const day = new Date(`${value}T00:00:00`);
    if (!Number.isFinite(day.getTime())) throw new Error("Проверьте дату");
    if (key === "to") day.setHours(24, 0, 0, 0);
    params.set(key, day.toISOString());
  }
  if (params.has("from") && params.has("to") && params.get("from")! >= params.get("to")!) {
    throw new Error("Дата начала не может быть позже даты окончания");
  }
  return params.toString();
}

function DecisionRow({ item }: { item: HistoryEntry }) {
  const when = new Date(item.decidedAt);
  const mcp = item.kind === "mcp_tool";
  return (
    <li>
      <details>
        <summary>
          <time dateTime={item.decidedAt}>{date.format(when)}<small>{time.format(when)}</small></time>
          <span className="approval-history__object">
            <strong>{(mcp ? item.toolName : item.runName) || item.approvalId}</strong>
            <small>{mcp ? item.runName ?? "MCP-вызов" : item.agentName ?? "Этап процесса"}</small>
          </span>
          <span className={`approval-history__status is-${item.status}`}>{statuses[item.status]}
            {item.requiredApprovals && item.approvalCount !== null && item.status !== "rejected"
              ? ` · ${item.approvalCount}/${item.requiredApprovals}` : null}
          </span>
          <span className="approval-history__actor">{item.actor || "Оператор не указан"}</span>
          <Icon name="down" size={16} />
        </summary>
        <dl>
          {item.reason ? <><dt>Причина отказа</dt><dd>{item.reason}</dd></> : null}
          {item.comment ? <><dt>Комментарий</dt><dd>{item.comment}</dd></> : null}
          <dt>Согласование</dt><dd><code>{item.approvalId}</code></dd>
          <dt>Запуск</dt><dd><code>{item.runId}</code></dd>
          {mcp ? <><dt>Этап</dt><dd><code>{item.stageId}</code></dd></> : null}
        </dl>
      </details>
    </li>
  );
}

interface HistoryProps {
  projectId: string;
  projectName: string;
  onClose: () => void;
}

export function ApprovalHistory({ projectId, projectName, onClose }: HistoryProps) {
  const [request, setRequest] = useState<{ query: string; cursor: string | null }>({ query: "", cursor: null });
  const [page, setPage] = useState(emptyPage);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const [validation, setValidation] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      const params = new URLSearchParams(request.query);
      let cursor = request.cursor;
      // Sparse searches can have an empty page with a continuation.
      for (let step = 0; step < 4; step++) {
        if (cursor) params.set("cursor", cursor);
        const result = await api.approvalHistory(projectId, params, signal);
        if (signal.aborted) return;
        cursor = result.nextCursor;
        if (result.items.length || !cursor || step === 3) {
          setPage(previous => request.cursor
            ? { items: [...previous.items, ...result.items], nextCursor: result.nextCursor }
            : result);
          return;
        }
      }
    }
    void read().catch((cause: unknown) => {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось загрузить журнал");
    }).finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [projectId, request]);

  function load(query: string, cursor: string | null = null) {
    if (!cursor) setPage(emptyPage);
    setValidation("");
    setDirty(false);
    setError("");
    setBusy(true);
    setRequest({ query, cursor });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try { load(historyQuery(event.currentTarget)); }
    catch (cause) { setValidation(cause instanceof Error ? cause.message : "Проверьте период"); }
  }

  return (
    <main className="main-column section-page approvals-page" id="approvals">
      <div className="page-title page-title--section approvals-page__title">
        <div>
          <h1>Журнал решений</h1>
          <p>Проект «{projectName}» · время на вашем устройстве</p>
        </div>
        <button className="button button--secondary" type="button" onClick={onClose}><Icon name="back" size={16} />К очереди</button>
      </div>
      <section className="approval-history" aria-label="История согласований">
        <form onSubmit={submit} onChange={() => { setDirty(true); setValidation(""); }} onReset={() => load("")}>
          <label>Объект<input type="search" name="q" placeholder="Запуск, агент, инструмент или ID" maxLength={200} /></label>
          <label>Тип<select name="kind">
            <option value="">Все типы</option>
            <option value="stage">Этап процесса</option>
            <option value="mcp_tool">MCP-вызов</option>
          </select></label>
          <label>Статус<select name="status">
            <option value="">Все решения</option>
            {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>С даты<input name="from" type="date" max="9999-12-30" /></label>
          <label>По (включительно)<input name="to" type="date" max="9999-12-30" /></label>
          <div>
            <button className="button button--primary" type="submit"><Icon name="search" size={16} />Найти</button>
            <button className="button button--secondary" type="reset">Сбросить</button>
          </div>
        </form>
        {validation ? <p role="alert">{validation}</p> : null}
        <header>
          <h2>Решения операторов</h2>
          <span role="status">{busy ? "Загружаем…" : dirty ? "Нажмите «Найти», чтобы применить фильтры" : `Показано записей · ${page.items.length}`}</span>
        </header>
        {page.items.length ? (
          <ol aria-busy={busy}>{page.items.map(item => <DecisionRow item={item} key={item.id} />)}</ol>
        ) : null}
        {error ? <div className="approval-history__notice" role="alert">
          <p>{error}</p>
          <button className="button button--secondary" type="button" disabled={dirty}
            onClick={() => load(request.query, request.cursor)}>Повторить</button>
        </div> : null}
        {!busy && !error && !page.items.length ? <div className="approval-history__notice">
          <Icon name="search" size={22} />
          <strong>{page.nextCursor ? "В просмотренных записях совпадений нет" : request.query ? "По этим условиям решений нет" : "В проекте пока нет решений"}</strong>
          {request.query && !page.nextCursor ? <p>Измените объект, статус или даты поиска.</p> : null}
        </div> : null}
        {page.nextCursor && !error ? <footer>
          <button className="button button--secondary" type="button" disabled={busy || dirty}
            onClick={() => load(request.query, page.nextCursor)}>{page.items.length ? "Показать более ранние" : "Продолжить поиск"}</button>
        </footer> : null}
      </section>
    </main>
  );
}
