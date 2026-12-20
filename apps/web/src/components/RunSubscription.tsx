import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import { activeProjectId, activeProjectRevision, localSessionRevision, subscribeActiveProject, subscribeLocalSession } from "../lib/auth";
import { readSubscription, readSubscriptionReceipt, type SubscriptionState } from "../lib/runSubscription";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { ChatDeliveries } from "./ChatDeliveries";
import { needsReview, readReplayReceipt, type ChatDelivery } from "../lib/chatDeliveries";
import "./chat-dialog.css";
import "./run-subscription.css";

interface Props {
  project: string;
  runId: string;
  instanceId: string | null;
  name: string;
  onClose: () => void;
}

const date = new Intl.DateTimeFormat("ru-RU", { dateStyle: "long", timeStyle: "short" });

export default function RunSubscription({ project, runId, instanceId, name, onClose }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const writing = useRef<AbortController | null>(null);
  const [checkContext] = useState(() => {
    const revision = activeProjectRevision(), session = localSessionRevision();
    return () => {
      if (activeProjectId() !== project || activeProjectRevision() !== revision || localSessionRevision() !== session) {
        throw new DOMException("Проект или пользователь изменился.", "AbortError");
      }
    };
  });
  const ask = useActionDialog();
  const [receipt, setReceipt] = useState<{ subscriptionId: string; eventId: string; text: string; error?: boolean }>();
  const receiptElement = useRef<HTMLParagraphElement>(null);
  const [state, setState] = useState<SubscriptionState>();
  const [revision, refresh] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const watch = state?.subscription;

  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => {
      writing.current?.abort();
      dialog.close();
    };
  }, []);

  useLayoutEffect(() => {
    const stopProject = subscribeActiveProject(onClose);
    const stopSession = subscribeLocalSession(onClose);
    return () => { stopProject(); stopSession(); };
  }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const load = async () => {
      try {
        const response = await api.runSubscription(runId, "read", { signal, checkContext });
        const next = await readSubscription(response, runId, instanceId);
        if (signal.aborted || writing.current) return;
        checkContext();
        setReceipt(previous => previous?.subscriptionId === next.subscription?.id ? previous : undefined);
        setState(next);
        // An in-flight request can still become unknown after disable.
        if (next.subscription) timer = window.setTimeout(() => void load(), 5000);
      } catch (reason) {
        if (signal.aborted || writing.current) return;
        setState(undefined);
        setReceipt(undefined);
        setError(reason instanceof ApiError && reason.status === 403
          ? "Изменились права или сеанс. Откройте запуск заново."
          : reason instanceof ApiError && reason.status === 404
            ? "Подписка доступна только инициатору запуска. Для защищённых данных передача отключена."
            : "Не удалось проверить подписку. Обновите сведения или откройте запуск заново.");
      }
    };
    if (!pending && !error) void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [checkContext, runId, instanceId, revision, pending, error]);

  function reload() {
    setError("");
    setState(undefined);
    refresh(value => value + 1);
  }

  const denyJournal = useCallback(() => {
    setState(undefined);
    setReceipt(undefined);
    setError("Изменились права или сеанс. Откройте запуск заново.");
  }, []);
  const refreshWatch = useCallback(() => refresh(value => value + 1), []);
  useLayoutEffect(() => {
    if (receipt) receiptElement.current?.focus();
  }, [receipt]);

  async function replay(item: ChatDelivery) {
    if (!watch?.canReplay || watch.closed || item.obsolete || item.approvalRestricted || item.invalidContent || !needsReview(item.status) ||
        writing.current || error) return;
    const controller = new AbortController();
    const { signal } = controller;
    writing.current = controller;
    const { eventId, deliveryVersion } = item;
    setPending(true);
    setResult("");
    setReceipt({ subscriptionId: watch.id, eventId, text: "Запрашиваем повтор доставки…" });
    try {
      checkContext();
      const response = await api.chatReplay({ runId }, { signal, checkContext, body: JSON.stringify({
        eventId, deliveryVersion, subscriptionId: watch.id,
        ...(item.status === "unknown" && { confirmNotDelivered: true }),
      }) });
      await readReplayReceipt(response, watch.id, item, "subscription");
      if (signal.aborted) return;
      checkContext();
      setReceipt({ subscriptionId: watch.id, eventId, text: "Повтор поставлен в очередь. Проверьте доставку в журнале." });
    } catch (reason) {
      if (signal.aborted) return;
      const text = reason instanceof ApiError && reason.status === 409
        ? "Повтор отклонён. Сверьте состояние события заново."
        : "Постановка в очередь не подтверждена. Проверьте журнал перед новой попыткой.";
      setReceipt({ subscriptionId: watch.id, eventId, text, error: true });
    } finally {
      if (!signal.aborted) {
        writing.current = null;
        setPending(false);
        refreshWatch();
      }
    }
  }

  async function change() {
    if (writing.current || error || !state || watch?.closed || (!watch && !state.targetVersion)) return;
    const controller = new AbortController();
    const { signal } = controller;
    writing.current = controller;
    setResult("");
    setReceipt(undefined);
    setPending(true);
    let requested = false;
    try {
      if (watch) {
        const answer = await ask({
          title: "Отключить уведомления?", subject: name, subjectLabel: "Запуск", signal, tone: "warning",
          description: "Остановим отправку по этой подписке. Настройки уведомлений диалога сохранятся.",
          impact: "Запуск продолжится. Результаты останутся в Агате. Уже отправленные уведомления отозвать нельзя.",
          recovery: "До окончания срока этой подписки включить её заново нельзя.",
          confirmLabel: "Отключить подписку",
        });
        if (!answer.confirmed || signal.aborted) return;
      }
      checkContext();
      requested = true;
      const response = await api.runSubscription(runId, watch ? "disable" : "subscribe", {
        signal, checkContext,
        body: JSON.stringify(watch ? { subscriptionId: watch.id } : { targetVersion: state.targetVersion }),
      });
      await readSubscriptionReceipt(response, runId, watch?.id);
      if (signal.aborted) return;
      checkContext();
      // Re-read current state before offering either action again.
    } catch (reason) {
      if (signal.aborted) return;
      setResult(reason instanceof ApiError && reason.status === 409
        ? "Настройки изменились. Проверьте текущее состояние подписки."
        : "Изменение не подтверждено. Проверьте состояние подписки перед новой попыткой.");
    } finally {
      if (!signal.aborted) {
        writing.current = null;
        setPending(false);
        if (requested) reload();
      }
    }
  }

  return createPortal(<dialog className="run-dialog run-subscription" aria-labelledby="subscription-title" ref={modal}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="run-subscription__body">
      <div className="dialog-head">
        <div><h2 id="subscription-title">Уведомления о запуске</h2><p>{name}</p></div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть уведомления"><Icon name="close" /></button>
      </div>
      {result && <p role="status">{result}</p>}
      {error ? <p role="alert">{error}</p> : !state ? <p role="status">Проверяем подписку…</p> :
        watch ? <>
          <div className="run-subscription__summary">
            <Icon name={watch.closed ? "close" : "bell"} size={20} />
            <div><h3>{watch.closed ? "Подписка отключена" : "Подписка оформлена"}</h3>
              <p>{watch.closed ? "История доступна до" : "Срок подписки до"} {date.format(watch.deadline)}</p>
            </div>
          </div>
          {!watch.closed && !watch.canReplay && <p role="status">Передача недоступна. Проверьте права и настройки получателя с администратором проекта.</p>}
          {!watch.closed && watch.finalQueued && <p>Итоговое уведомление добавлено в очередь. Получение проверяется отдельно.</p>}
          <ChatDeliveries key={watch.id} id={watch.id} runId={runId} channel="HTTPS" issues={watch.deliveryIssues}
            refreshing={pending} onReplay={watch.canReplay && !watch.closed && !pending ? replay : undefined}
            revision={[revision, watch.closed, watch.canReplay, watch.finalQueued, watch.deliveryIssues].join(":")}
            checkContext={checkContext} onRefresh={refreshWatch} onAccessDenied={denyJournal} />
        </> : state.targetVersion ? <>
          <div className="run-subscription__summary">
            <Icon name="bell" size={20} />
            <div><h3>HTTPS-приёмник проекта</h3><p>Адрес задал администратор проекта «{project}».</p></div>
          </div>
          <dl className="run-subscription__terms">
            <dt>События</dt><dd>Доступные вам согласования этапов и вызовов MCP, ожидание сигнала, результат, ошибка или отмена.</dd>
            <dt>Данные</dt><dd>Статус и идентификаторы запуска, этапа и итоговых файлов. Текст запроса и файлы останутся в Агате.</dd>
            <dt>Срок</dt><dd>30 дней. Отключить можно в этой карточке.</dd>
          </dl>
        </> : <p>Включить подписку сейчас нельзя. Проверьте доступ к запуску и настройки HTTPS-приёмника проекта.</p>}
      {!error && receipt && receipt.subscriptionId === watch?.id && <p ref={receiptElement} tabIndex={-1} className={"chat-dialog__receipt" + (receipt.error ? " form-error" : "")}
        role={receipt.error ? "alert" : "status"}>{receipt.text} <code>{receipt.eventId}</code></p>}
      <div className="run-subscription__actions">
        <button type="button" className="button button--secondary" disabled={pending || (!state && !error)}
          onClick={() => { setResult(""); reload(); }}>Обновить</button>
        {(state?.targetVersion || (watch && !watch.closed)) &&
          <button type="button" className={"button " + (watch ? "button--secondary" : "button--primary")}
            disabled={pending} onClick={() => void change()}>
            {pending ? "Проверяем…" : watch ? "Отключить" : "Включить уведомления"}
          </button>}
      </div>
    </div>
  </dialog>, document.body);
}
