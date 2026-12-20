import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { deliveryStates, needsReview, readDeliveryPage, type DeliveryFilter, type DeliveryPage } from "../lib/chatDeliveries";
import { Icon } from "./Icon";

const kinds: Record<string, string> = {
  accepted: "Начало запуска", completed: "Ответ", cancelled: "Отмена", failed: "Ошибка запуска",
  status: "Состояние запуска", reset: "Новый диалог", help: "Справка", busy: "Запуск занят",
  blocked: "Запрос отклонён", late: "Опоздавшее сообщение", overflow: "История заполнена",
};
const timestamp = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit" });

interface Navigation { filter: DeliveryFilter; cursors: string[] }
interface Selection { navigation: Navigation; revision: string; page?: DeliveryPage; error?: string }
interface Props {
  id: string;
  channel: string;
  issues: number;
  latest: string;
  revision: string;
  checkContext: () => void;
  onRefresh: () => void;
}

export function ChatDeliveries({ id, channel, issues, latest, revision, checkContext, onRefresh }: Props) {
  const [navigation, navigate] = useState<Navigation>();
  const [loaded, setLoaded] = useState<Selection>();
  const pageIssues = useRef<{ navigation: Navigation; count: number } | null>(null);
  const results = useRef<HTMLDivElement>(null);
  const before = navigation?.cursors.at(-1);
  // Keep focus and scroll during background refreshes of the same page.
  const current = loaded && loaded.navigation === navigation ? loaded : undefined;
  const updating = current?.revision !== revision;
  const page = current?.page;
  const filter = navigation?.filter;
  function go(value: Navigation, focus = false) {
    if (results.current) {
      results.current.scrollTop = 0;
      if (focus) results.current.focus();
    }
    navigate(value);
  }
  const start = (value: DeliveryFilter) => go({ filter: value, cursors: [] });

  useEffect(() => {
    if (!navigation) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const load = async () => {
      try {
        const response = await api.chatDeliveries(id, navigation.filter, before, { signal, checkContext });
        const result = await readDeliveryPage(response, id, navigation.filter, before);
        checkContext();
        if (signal.aborted) return;
        setLoaded({ navigation, revision, page: result });
        // The conversation summary polls only the latest hundred rows.
        const count = result.deliveries.filter(item => needsReview(item.status)).length;
        const previous = pageIssues.current;
        pageIssues.current = { navigation, count };
        if (previous?.navigation === navigation && previous.count !== count) onRefresh();
        if (result.deliveries.some(item => ["pending", "sending", "retry"].includes(item.status))) {
          timer = window.setTimeout(() => void load(), 2000);
        }
      } catch (reason) {
        if (!signal.aborted) setLoaded({ navigation, revision, error: reason instanceof ApiError && reason.status === 409
          ? "Список изменился. Начните просмотр сначала." : "Не удалось проверить уведомления. Обновите список." });
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, revision, navigation, before, checkContext, onRefresh]);

  return <section className="chat-deliveries" aria-label="Доставка уведомлений">
    <button type="button" className="chat-deliveries__toggle" aria-expanded={!!navigation} onClick={() =>
      navigation ? navigate(undefined) : start(issues > 0 ? "attention" : "all")}>
      <Icon name="bell" size={18} />
      <span>Доставка · {channel}</span>
      <span className="chat-deliveries__summary">
        <span>Последнее · {latest}</span>
        {issues > 0 && <span className="chat-deliveries__issue">К проверке · {issues}</span>}
      </span>
      <Icon name={navigation ? "up" : "down"} size={16} />
    </button>
    {navigation && <div className="chat-deliveries__panel">
      <div className="chat-deliveries__toolbar">
        <button type="button" aria-pressed={filter === "all"} onClick={() => start("all")}>Все</button>
        <button type="button" aria-pressed={filter === "attention"} onClick={() => start("attention")}>К проверке</button>
        <button type="button" aria-label="Обновить уведомления" title="К началу и обновить" onClick={() => {
          onRefresh();
          start(navigation.filter);
        }}>
          <Icon name="repeat" size={16} />
        </button>
      </div>
      <div ref={results} className="chat-deliveries__results" role="group" aria-label="Страница уведомлений" tabIndex={0} aria-busy={updating}>
        {!current && <p role="status">Загрузка уведомлений…</p>}
        {current?.error && <p role="alert" className="form-error">{current.error}</p>}
        {page && (page.deliveries.length === 0 ? <p role="status">{filter === "attention"
        ? "Нет уведомлений для проверки." : "Уведомлений нет."}</p> :
        <ul className="chat-deliveries__list" aria-label="Уведомления">
          {page.deliveries.map(item => <li key={item.eventId}>
            <div className="chat-deliveries__row">
              <strong>{kinds[item.type] ?? "Уведомление"}</strong>
              <span className={needsReview(item.status) ? "chat-deliveries__issue" : ""}>{deliveryStates[item.status]}</span>
            </div>
            <div className="chat-deliveries__row">
              <time dateTime={new Date(item.created).toISOString()}>{timestamp.format(item.created)}</time>
              <span>Попыток {item.attempts} · повторов вручную {item.replays}</span>
            </div>
            {item.status === "retry" && <span>Следующая попытка с {timestamp.format(item.due)}</span>}
            <code>{item.eventId}</code>
          </li>)}
        </ul>)}
      </div>
      {page && (before || page.nextBefore) && <div className="chat-deliveries__pager">
        <button type="button" disabled={!before} onClick={() =>
          go({ ...navigation, cursors: navigation.cursors.slice(0, -1) }, true)}>Новее</button>
        <span role="status">Страница {navigation.cursors.length + 1}</span>
        <button type="button" disabled={!page.nextBefore} onClick={() => page.nextBefore &&
          go({ ...navigation, cursors: [...navigation.cursors, page.nextBefore] }, true)}>Старее</button>
      </div>}
    </div>}
  </section>;
}
