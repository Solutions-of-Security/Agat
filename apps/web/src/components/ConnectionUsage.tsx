import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import type { DirectoryEntry } from "../lib/connectionDirectory";
import { callStatus, stateCopy, mcpStatus } from "../lib/connectionLabels";
import { checkedUsage, nextUsageCursor, type UsageCursor, type UsageItem, type UsagePage, type UsageSection } from "../lib/connectionUsage";
import { formatAppRoute, outboundTaskRoute } from "../navigation";
import { Icon } from "./Icon";
import "./connection-usage.css";

const date = new Intl.DateTimeFormat("ru-RU", { dateStyle:"short", timeStyle:"medium" });
const labels = {model: callStatus, mcp: mcpStatus, a2a: stateCopy};

function UsageLine({item}: {item: UsageItem}) {
  if ("name" in item) {
    return <li>
      <strong><bdi>{item.name}</bdi></strong>
      <span>{item.kind === "agent" ? "Агент" :
        (item.enabled ? "Включено" : "Отключено") + " · Версия " + item.revision}</span>
      <code dir="ltr">{item.id}</code>
    </li>;
  }
  const states: Record<string,string> = labels[item.kind];
  return <li>
    <strong>{Object.hasOwn(states,item.status) ? states[item.status] : "Неизвестное состояние"}</strong>
    <span><time dateTime={item.createdAt}>{date.format(new Date(item.createdAt))}</time>
      {item.kind === "model" && " · Версия " + item.revision}</span>
    <code dir="ltr">{item.id}</code>
    {item.kind === "a2a" ? <a href={outboundTaskRoute(item.id)} aria-label={"Сверить вызов " + item.id}>Сверить вызов</a>
      : item.runId ? <a href={formatAppRoute("runs",item.runId)} aria-label={"К запуску " + item.runId}>К запуску</a>
        : <span>Запуск недоступен</span>}
  </li>;
}

const emptyAssignments = {
  a2a: "Для этого агента нет подключений моделей.",
  model: "Сейчас эта модель не назначена ни одному агенту.",
  mcp: "У сервера MCP нет прямых назначений. Доступ к инструментам регулирует политика проекта.",
};

export function ConnectionUsage({entry, section, unavailable}: {
  entry: DirectoryEntry; section: UsageSection; unavailable: (status: number) => void;
}) {
  const {id,kind} = entry;
  const [cursors, setCursors] = useState<UsageCursor[]>([]);
  const [page, setPage] = useState<UsagePage>();
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const restore = useRef(false);
  const after = cursors.at(-1)?.id;
  const history = section === "history";
  const title = history ? "История вызовов" : kind === "model" ? "Назначенные агенты" :
    kind === "a2a" ? "Подключения моделей" : "Доступ к инструментам";
  useEffect(() => {
    const controller = new AbortController();
    api.connectionUsage(kind,id,section,after,controller.signal).then(data => {
      if (!controller.signal.aborted) setPage(checkedUsage(data,kind,section,cursors));
    }).catch(reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && [401,403,404].includes(reason.status)) {
        unavailable(reason.status);
        return;
      }
      setError(reason instanceof ApiError && reason.status === 400 && after
        ? "Изменились данные для продолжения. Вернитесь к первой странице."
        : "Не удалось проверить данные. Попробуйте ещё раз.");
    });
    return () => controller.abort();
  }, [id, kind, section, after, cursors, unavailable]);
  useLayoutEffect(() => {
    if (!restore.current) return;
    restore.current = false;
    heading.current?.focus();
    heading.current?.scrollIntoView({block:"nearest"});
  }, [cursors]);

  function change(next: UsageCursor[]) {
    restore.current = true;
    setPage(undefined);
    setError("");
    setCursors(next);
  }

  return <section className="connection-usage" aria-labelledby="usage-heading">
    <header>
      <h4 ref={heading} id="usage-heading" tabIndex={-1}>{title}</h4>
      <button className="icon-button" type="button" title="Обновить раздел" aria-label="Обновить раздел"
        onClick={() => change([])}><Icon name="repeat" size={17}/></button>
    </header>
    {error ? <div className="usage-error">
      <p role="alert">{error}</p>
      <button className="button button--secondary" type="button" onClick={() => change(after ? [] : [...cursors])}>
        {after ? "К первой странице" : "Повторить"}
      </button>
    </div> : !page ? <p role="status">Загружаем данные…</p>
      : !page.items.length ? <p role="status">{after ? "Здесь больше нет записей. Вернитесь на предыдущую страницу."
        : history ? "Вызовов пока нет." : emptyAssignments[kind]}</p>
        : <ul>{page.items.map(item => <UsageLine item={item} key={item.id}/>)}</ul>}
    {page && (after || page.next) && <div className="usage-pages">
      <span role="status">Страница {cursors.length + 1}</span>
      <button className="button button--secondary" type="button" disabled={!after}
        onClick={() => change(cursors.slice(0,-1))}>Назад</button>
      <button className="button button--secondary" type="button" disabled={!page.next}
        onClick={() => { const next = nextUsageCursor(page); if (next) change([...cursors,next]); }}>Далее</button>
    </div>}
  </section>;
}
