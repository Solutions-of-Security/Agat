import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { subscribeLocalSession } from "../lib/auth";
import { api, ApiError } from "../lib/api";
import {
  checkedDirectory, connectionKinds, entryKey, type ConnectionFilter, type DirectoryEntry, type DirectoryPage,
} from "../lib/connectionDirectory";
import type { UsageSection } from "../lib/connectionUsage";
import { ConnectionUsage } from "./ConnectionUsage";
import { ConnectionStatus } from "./ConnectionStatus";
import { Icon, type IconName } from "./Icon";
import { ModalLayer } from "./ModalLayer";
import "./connection-directory.css";

const filters = { all: "Все", model: "Модели", a2a: "Агенты A2A", mcp: "Серверы MCP" };
const icons: Record<DirectoryEntry["kind"], IconName> = { model: "models", a2a: "network", mcp: "plug" };
function countLabel(count: number) {
  const form = new Intl.PluralRules("ru").select(count);
  return count + " " + (form === "one" ? "запись" : form === "few" ? "записи" : "записей");
}

const dateFormat = new Intl.DateTimeFormat("ru-RU", {dateStyle:"medium", timeStyle:"medium"});

function label(entry: DirectoryEntry) {
  if (entry.kind === "mcp") return "MCP · " + entry.namespace + " · " + entry.transport.toUpperCase();
  if (entry.kind === "a2a") return "A2A · " + entry.skillId;
  return entry.provider ? entry.provider + " · " + entry.model : "Не удалось прочитать настройки модели";
}

function Settings({entry}: {entry: DirectoryEntry}) {
  const status = entry.kind==="model" && entry.archived ? "В архиве" : !entry.enabled ? "Отключено" : !entry.channelEnabled ? "Канал закрыт" : "Включено";
  return <span className="directory-status" data-on={entry.enabled && entry.channelEnabled}>{status}</span>;
}

function ConnectionDetails({entry,unavailable}: {entry: DirectoryEntry; unavailable: (status:number) => void}) {
  const [section,setSection] = useState<"settings" | UsageSection>("settings");
  return <section className="directory-scroll directory-details" aria-labelledby="directory-name" tabIndex={0}>
    <div>
      <div className="directory-snapshot"><Settings entry={entry}/> при загрузке списка</div>
      <h3 id="directory-name"><bdi>{entry.name}</bdi></h3><p>{label(entry)}</p></div>
    <div role="group" className="directory-filter detail-sections" aria-label="Раздел подключения">
      {(["settings","assignments","history","changes"] as const).map(value =>
        <button type="button" key={value} aria-pressed={section === value} onClick={() => setSection(value)}>
          {value === "settings" ? "Сведения" : value === "assignments" ? "Назначения" : value === "history" ? "История" : "Изменения"}
        </button>)}
    </div>
    {section === "settings" ? <><dl>
      <dt>Идентификатор</dt><dd><code dir="ltr">{entry.id}</code></dd>
      <dt>Настройки</dt><dd>{entry.kind==="model" && entry.archived ? "В архиве" : entry.enabled ? "Включены" : "Отключены"}</dd>
      <dt>Канал</dt><dd>{entry.channelEnabled ? "Разрешён" : "Недоступен по настройкам"}</dd>
      <dt>Изменено</dt><dd><time dateTime={entry.updatedAt} title={entry.updatedAt}>{dateFormat.format(new Date(entry.updatedAt))}</time></dd>
      <dt>Версия</dt><dd><code dir="ltr">{entry.kind === "model" ? entry.revision :
        entry.kind === "a2a" ? entry.updatedAt : entry.settingsRevision}</code></dd>
    </dl>
      <ConnectionStatus key={entryKey(entry)} entry={entry} unavailable={unavailable}/>
    </> : <ConnectionUsage key={section} entry={entry} section={section} unavailable={unavailable}/>}
  </section>;
}

type Query = { filter: ConnectionFilter; cursors: string[]; generation: number };

function Records({query, change}: {query: Query; change: (filter: ConnectionFilter, cursors: string[]) => void}) {
  const { filter, cursors } = query;
  const after = cursors.at(-1);
  const [data, setData] = useState<DirectoryPage>();
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<DirectoryEntry>();
  const activeFilter = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const unavailable = useCallback((status:number) => {
    opener.current = null;
    setData(undefined);
    setSelected(undefined);
    setError(status === 404 ? "Подключение больше недоступно. Обновите список."
      : "Для просмотра подключений нужны права администратора проекта.");
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    api.connectionDirectory(filter, after, ctrl.signal).then(page => {
      if (!ctrl.signal.aborted) setData(checkedDirectory(page, filter, after));
    }).catch(reason => {
      if (ctrl.signal.aborted) return;
      setError(reason instanceof ApiError && [401,403].includes(reason.status)
        ? "Для просмотра подключений нужны права администратора проекта."
        : "Не удалось проверить список подключений. Обновите данные.");
    });
    return () => ctrl.abort();
  }, [filter, after]);
  useLayoutEffect(() => {
    if (query.generation || error) activeFilter.current?.focus({preventScroll:true});
  }, [query.generation, error]);
  useLayoutEffect(() => {
    if (selected) back.current?.focus();
    else if (opener.current) {
      opener.current.focus();
      opener.current = null;
    }
  }, [selected]);

  return <>
    <div className="directory-tools">
      {selected
        ? <button className="button button--secondary" type="button" ref={back} onClick={() => setSelected(undefined)}>
          <Icon name="back" size={16}/>К списку</button>
        : <div role="group" aria-label="Вид подключения" className="directory-filter">
          {(["all", ...connectionKinds] as const).map(kind =>
            <button type="button" key={kind} ref={kind === filter ? activeFilter : undefined} data-autofocus={kind === "all" ? "" : undefined}
              aria-pressed={kind === filter} onClick={() => { if (kind !== filter) change(kind, []); }}>
              {filters[kind]}
            </button>)}
        </div>}
      <button className="icon-button" type="button" aria-label="Обновить список" title="Обновить список"
        onClick={() => change(filter, [])}><Icon name="repeat" size={18}/></button>
    </div>
    <div className="directory-scroll" hidden={!!selected}>
      {error ? <div className="directory-empty" role="alert"><p>{error}</p>
        <button className="button button--secondary" type="button" onClick={() => change(filter, cursors)}>Повторить</button>
      </div> : !data ? <p className="directory-empty" role="status">Загружаем подключения…</p>
        : !data.items.length ? <p className="directory-empty" role="status">{after
          ? "На этой странице больше нет записей. Вернитесь назад или обновите список."
          : filter === "all" ? "В проекте ещё нет подключений." : "В проекте пока нет подключений этого вида."}</p>
        : <ul className="directory-list" aria-label="Подключения">
          {data.items.map(entry => <li key={entryKey(entry)}>
            <button type="button" onClick={event => { opener.current = event.currentTarget; setSelected(entry); }}>
              <span className="directory-icon"><Icon name={icons[entry.kind]} size={19}/></span>
              <span className="directory-label"><strong><bdi>{entry.name}</bdi></strong><small>{label(entry)}</small></span>
              <Settings entry={entry}/><Icon name="chevron" size={16}/>
            </button>
          </li>)}
        </ul>}
    </div>
    {selected ? <ConnectionDetails entry={selected} unavailable={unavailable}/>
      : <footer className="directory-pager">
        <span role="status">Страница {cursors.length + 1}{data && " · " + countLabel(data.items.length)}</span>
        <button className="button button--secondary" type="button" disabled={!after}
          onClick={() => change(filter, cursors.slice(0,-1))}>Назад</button>
        <button className="button button--secondary" type="button" disabled={!data?.next}
          onClick={() => { if (data?.next) change(filter,[...cursors,data.next]); }}>Далее</button>
      </footer>}
  </>;
}

export function ConnectionDirectoryButton() {
  const [open,setOpen] = useState(false);
  useEffect(() => subscribeLocalSession(() => setOpen(false)), []);
  return <>
    <button type="button" className="button button--secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="list" size={17}/>Все подключения
    </button>
    {open && <ConnectionDirectory onClose={() => setOpen(false)}/>}
  </>;
}

function ConnectionDirectory({onClose}: {onClose: () => void}) {
  const [query,setQuery] = useState<Query>({filter:"all", cursors:[], generation:0});
  return createPortal(<ModalLayer className="eval-modal connection-directory" labelledBy="directory-title" onClose={onClose}>
    <div className="eval-modal__surface">
      <header>
        <div><h2 id="directory-title">Все подключения</h2>
          <p>Настройки проекта. Доступность внешних сервисов не проверялась.</p></div>
        <button type="button" aria-label="Закрыть окно" className="icon-button" onClick={onClose}><Icon name="close"/></button>
      </header>
      <Records key={query.generation} query={query} change={(filter,cursors) =>
        setQuery(current=>({filter,cursors,generation:current.generation+1}))}/>
    </div>
  </ModalLayer>, document.body);
}
