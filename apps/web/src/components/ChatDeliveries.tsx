import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { deliveryStates, needsReview, readDeliveryPage, type ChatDelivery, type DeliveryFilter, type DeliveryPage } from "../lib/chatDeliveries";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";

const kinds: Record<string, string> = {
  "mcp-approval-requested": "Согласование вызова MCP",
  "approval-requested": "Запрос согласования", "signal-waiting": "Ожидание сигнала",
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
  latest?: string;
  runId?: string;
  revision: string;
  checkContext: () => void;
  onRefresh: () => void;
  onAccessDenied?: () => void;
  onReplay?: (item: ChatDelivery) => void;
  refreshing: boolean;
}

function partTitle(item: ChatDelivery) {
  const part = item.telegramPart;
  return part ? `Часть ${part.index} из ${part.total}` : "";
}

function ReplayButton({ item, channel, updating, onReplay, onInterrupted }: {
  item: ChatDelivery; channel: string; updating: boolean; onReplay: (item: ChatDelivery) => void;
  onInterrupted: (eventId?: string) => void;
}) {
  const requestAction = useActionDialog();
  const prompt = useRef<AbortController | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  // The parent keys this control by deliveryVersion. A replaced row, a
  // different conversation or a disabled operation invalidates its prompt.
  useLayoutEffect(() => () => {
    if (prompt.current) {
      prompt.current.abort();
      onInterrupted(item.eventId);
    }
  }, [item.eventId, onInterrupted]);
  // A concurrent refresh of a neighbouring event must not dismiss the
  // modal. Wait for this exact row to survive the refresh before submission.
  useEffect(() => {
    if (!confirmed || updating || !prompt.current || prompt.current.signal.aborted) return;
    prompt.current = null;
    setConfirmed(false);
    onReplay(item);
  }, [confirmed, updating, item, onReplay]);

  async function review() {
    if (updating || prompt.current) return;
    onInterrupted();
    const controller = new AbortController();
    prompt.current = controller;
    const uncertain = item.status === "unknown";
    const result = await requestAction({
      signal: controller.signal, tone: "warning", title: "Повторить доставку?",
      description: uncertain
        ? "Уведомление могло дойти. Уточните это у получателя и проверьте, нет ли отправки в пути."
        : "Доставка остановлена. Проверьте, что причина ошибки устранена и получатель ждёт уведомление.",
      subject: item.eventId, subjectLabel: [channel, partTitle(item), timestamp.format(item.created)].filter(Boolean).join(" · "),
      impact: item.telegramPart
        ? "Агат повторно отправит только эту часть с тем же ID. Запуск не повторится."
        : "Агат поставит то же уведомление в очередь с прежним ID. Запуск не повторится.",
      recovery: item.telegramPart
        ? "Сверьте номер и ID в первой строке сообщения у получателя. Если есть сомнения, отмените повтор."
        : channel === "Telegram"
          ? "Получатель не видит ID. Сверьте текст и все части ответа. Если неясно, чего не хватает, отмените повтор."
          : "Отозвать отправленное уведомление нельзя. Если есть сомнения, отмените повтор.",
      acknowledgement: uncertain ? "Я проверил, что уведомление не получено и не находится в пути." : undefined,
      confirmLabel: "Поставить в очередь",
    });
    if (result.confirmed && !controller.signal.aborted) setConfirmed(true);
    else prompt.current = null;
  }

  return <button type="button" className="chat-deliveries__review" aria-disabled={updating || confirmed} onClick={() => void review()}>
    <Icon name="repeat" size={16} />{confirmed ? "Проверяем состояние…" : "Сверить и повторить"}
  </button>;
}

export function ChatDeliveries({ id, runId, channel, issues, latest, revision, checkContext, onRefresh, onAccessDenied, onReplay, refreshing }: Props) {
  const [navigation, navigate] = useState<Navigation>();
  const [loaded, setLoaded] = useState<Selection>();
  const pageIssues = useRef<{ navigation: Navigation; count: number } | null>(null);
  const results = useRef<HTMLDivElement>(null);
  const [interrupted, setInterrupted] = useState<string>();
  useEffect(() => {
    if (!interrupted) return;
    const frame = window.requestAnimationFrame(() => results.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [interrupted]);
  const before = navigation?.cursors.at(-1);
  // Keep focus and scroll during background refreshes of the same page.
  const current = loaded && loaded.navigation === navigation ? loaded : undefined;
  const [reading, setReading] = useState(false);
  const updating = refreshing || reading || current?.revision !== revision;
  const page = current?.page;
  const filter = navigation?.filter;
  function go(value: Navigation, focus = false) {
    if (results.current) {
      results.current.scrollTop = 0;
      if (focus) results.current.focus();
    }
    setInterrupted(undefined);
    navigate(value);
  }
  const start = (value: DeliveryFilter) => go({ filter: value, cursors: [] });

  useEffect(() => {
    if (!navigation) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const load = async () => {
      setReading(true);
      try {
        const target = runId ? { runId } : { conversationId: id };
        const response = await api.chatDeliveries(target, navigation.filter, before, { signal, checkContext });
        const result = await readDeliveryPage(response, id, navigation.filter, before, channel === "Telegram",
          runId ? "subscription" : "conversation");
        checkContext();
        if (signal.aborted) return;
        setLoaded({ navigation, revision, page: result });
        // The conversation summary polls only the latest hundred rows.
        const count = result.deliveries.filter(item => needsReview(item.status)).length;
        const previous = pageIssues.current;
        pageIssues.current = { navigation, count };
        if (previous?.navigation === navigation && previous.count !== count) onRefresh();
        const active = result.deliveries.some(item => ["pending", "sending", "retry"].includes(item.status));
        // A run can enqueue a new action while its first page is still empty.
        if (active || runId) timer = window.setTimeout(() => void load(), active ? 2000 : 5000);
      } catch (reason) {
        if (!signal.aborted && onAccessDenied && reason instanceof ApiError && [403, 404].includes(reason.status)) {
          onAccessDenied();
          return;
        }
        if (!signal.aborted) setLoaded({ navigation, revision, error: reason instanceof ApiError && reason.status === 409
          ? "Список изменился. Начните просмотр сначала." : "Не удалось проверить уведомления. Обновите список." });
      } finally { if (!signal.aborted) setReading(false); }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, runId, channel, revision, navigation, before, checkContext, onRefresh, onAccessDenied]);

  return <section className="chat-deliveries" aria-label="Доставка уведомлений">
    <button type="button" className="chat-deliveries__toggle" aria-expanded={!!navigation} onClick={() => {
      if (navigation) navigate(undefined);
      else {
        if (runId) onRefresh();
        start(issues > 0 ? "attention" : "all");
      }
    }}>
      <Icon name="bell" size={18} />
      <span>Доставка · {channel}</span>
      <span className="chat-deliveries__summary">
        {latest && <span>Последнее · {latest}</span>}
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
      {interrupted && <p role="alert" className="chat-dialog__receipt">
        Состояние изменилось. Повтор не отправлен. Сверьте уведомление заново. <code>{interrupted}</code>
      </p>}
      <div ref={results} className="chat-deliveries__results" role="group" aria-label="Страница уведомлений" tabIndex={0} aria-busy={updating}>
        {!current && <p role="status">Загрузка уведомлений…</p>}
        {current?.error && <p role="alert" className="form-error">{current.error}</p>}
        {page && (page.deliveries.length === 0 ? <p role="status">{before
        ? "На этой странице больше нет уведомлений. Нажмите «Новее»."
        : filter === "attention" ? "Нет уведомлений для проверки." : "Уведомлений нет."}</p> :
        <ul className="chat-deliveries__list" aria-label="Уведомления">
          {page.deliveries.map(item => <li key={item.eventId}>
            <div className="chat-deliveries__row">
              <strong>{runId && item.type === "completed" ? "Завершение запуска" : kinds[item.type] ?? "Уведомление"}{item.telegramPart && " · " + partTitle(item)}</strong>
              <span className={needsReview(item.status) ? "chat-deliveries__issue" : ""}>{deliveryStates[item.status]}</span>
            </div>
            <div className="chat-deliveries__row">
              <time dateTime={new Date(item.created).toISOString()}>{timestamp.format(item.created)}</time>
              <span>Попыток {item.attempts} · повторов вручную {item.replays}</span>
            </div>
            {item.status === "retry" && <span>Следующая попытка с {timestamp.format(item.due)}</span>}
            <code>{item.eventId}</code>
            {item.invalidContent && <span className="chat-deliveries__issue">Запись повреждена. Повтор недоступен.</span>}
            {item.obsolete && <span>Событие потеряло актуальность. Повтор недоступен.</span>}
            {item.approvalRestricted && !item.obsolete && needsReview(item.status) &&
              <span>Для повтора нужны действующие права на согласование.</span>}
            {onReplay && !item.invalidContent && !item.obsolete && !item.approvalRestricted && needsReview(item.status) &&
              <ReplayButton key={item.deliveryVersion} updating={updating} item={item} channel={channel}
                onReplay={onReplay} onInterrupted={setInterrupted} />}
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
