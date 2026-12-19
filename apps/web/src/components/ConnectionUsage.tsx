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

const changes = {
  create:"Подключение создано", update:"Настройки изменены", disable:"Подключение отключено",
  rotate:"Настройки ключа изменены", tariff:"Тариф изменён", retire:"Перенесено в архив", restore:"Восстановлено из архива",
  delete:"Подключение удалено", policy:"Правило инструмента изменено",
};

function ChangeLine({item}: {item: Extract<UsageItem,{action:string}>}) {
  const version = item.kind==="model" ? "Версия " + item.revision
    : item.revision===null ? "Версия неизвестна" : item.kind==="mcp" ? "Версия сервера" : "Версия агента";
  return <li className="usage-change">
    <strong>{changes[item.action]}</strong>
    <span><time dateTime={item.createdAt} title={item.createdAt}>{date.format(new Date(item.createdAt))}</time></span>
    <span>{item.actor===null ? "Исполнитель неизвестен" : <>Исполнитель · <bdi>{item.actor}</bdi></>}</span>
    {item.kind!=="model" && item.enabled!==null && item.action!=="delete" &&
      <span>{item.enabled ? "Включено" : "Отключено"}</span>}
    <details>
      <summary aria-label={version + " · Запись журнала " + item.id + " · " + changes[item.action]}>
        {version} · Запись журнала
      </summary>
      {item.kind!=="model" && item.revision!==null && <div>{version} <code dir="ltr">{item.revision}</code></div>}
      {item.action==="policy" && <div>Правило инструмента может измениться при той же версии сервера.</div>}
      <div>Идентификатор записи <code dir="ltr">{item.id}</code></div>
    </details>
  </li>;
}

function journalNotice(entry: DirectoryEntry, latest: UsageItem | undefined) {
  if (!latest || !("action" in latest)) return null;
  if (latest.action==="delete") return "Подключение удалено. Журнал сохранён. Нажмите «Обновить список», чтобы вернуться к актуальным данным.";
  const version = entry.kind==="model" ? entry.revision : entry.kind==="mcp" ? entry.settingsRevision : entry.updatedAt;
  if (latest.revision!==null && latest.revision!==version)
    return "В журнале другая версия подключения. Нажмите «Обновить список», чтобы заново открыть карточку.";
  return null;
}

function UsageLine({item}: {item: UsageItem}) {
  if ("action" in item) return <ChangeLine item={item}/>;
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
  const notice = !after && section==="changes" ? journalNotice(entry,page?.items[0]) : null;
  const title = section==="changes" ? "Изменения настроек" : history ? "История вызовов" : kind === "model" ? "Назначенные агенты" :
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
    {notice && <p role="status">{notice}</p>}
    {error ? <div className="usage-error">
      <p role="alert">{error}</p>
      <button className="button button--secondary" type="button" onClick={() => change(after ? [] : [...cursors])}>
        {after ? "К первой странице" : "Повторить"}
      </button>
    </div> : !page ? <p role="status">Загружаем данные…</p>
      : !page.items.length ? <p role="status">{after ? "Здесь больше нет записей. Вернитесь на предыдущую страницу."
        : section==="changes" ? "В журнале пока нет изменений." : history ? "Вызовов пока нет." : emptyAssignments[kind]}</p>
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
