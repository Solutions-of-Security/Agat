import {useEffect, useRef, useState, type FormEvent, type MouseEvent} from "react";
import {api, ApiError} from "../lib/api";
import {Icon} from "./Icon";
import type {ProcessWebhook, ProcessWebhookReceipt, RunStatus} from "../types";

const labels: Record<RunStatus, string> = {
  queued: "В очереди", running: "Выполняется", waiting_approval: "Ждёт подтверждения",
  waiting_external: "Ждёт внешнего события", compensating: "Компенсация",
  completed: "Завершён", failed: "Ошибка", cancelled: "Остановлен",
};
type Target = Pick<ProcessWebhook, "id" | "name">;
type LinkHandler = (event: MouseEvent<HTMLAnchorElement>, runId: string) => void;

function Receipt({receipt, onOpenResult}: {receipt: ProcessWebhookReceipt; onOpenResult: LinkHandler}) {
  const received = new Date(receipt.acceptedAt);
  return <>
    <p>Событие принято <time dateTime={receipt.acceptedAt}>{received.toLocaleString("ru-RU", {
      dateStyle: "short", timeStyle: "medium",
    })}</time> по времени браузера.</p>
    {receipt.outcome === "unmatched" ? <p>Не было подходящего ожидания. Сигнал не доставлен.
      Повтор с тем же ключом вернёт эту квитанцию.</p>
      : receipt.outcome === "matched" ? <>
        <p>{receipt.kind === "signal" ? "Сигнал доставлен" : "Создан запуск"} · версия {receipt.version}</p>
        {receipt.status === "completed" && receipt.runtime === "temporal" && !receipt.temporalObserved
          ? <p>Процесс завершён в Агате. Подтверждения от воркера Temporal пока нет.</p>
          : <strong>{labels[receipt.status] ?? "Статус неизвестен"}</strong>}
        <a href={"#runs/" + encodeURIComponent(receipt.runId)} onClick={event => onOpenResult(event, receipt.runId)}>Открыть запуск</a>
      </> : <p>Связанный запуск недоступен. Возможно, его удалили из истории.</p>}
  </>;
}

function ReceiptForm({hook, onOpenResult}: {hook: Target; onOpenResult: LinkHandler}) {
  const [key, setKey] = useState("");
  const [receipt, setReceipt] = useState<ProcessWebhookReceipt | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);

  function change(value: string) {
    sequence.current++;
    setKey(value);
    setPending(false);
    setError("");
    setReceipt(null);
  }

  async function lookup(event: FormEvent) {
    event.preventDefault();
    if (!key.trim() || pending) return;
    const current = ++sequence.current;
    setReceipt(null);
    setError("");
    if (key.trim().length > 200 || /[^\x20-\x7e\xa0-\xff]/u.test(key.trim())) {
      setError("Проверьте ключ из заголовка отправителя. Допустимо до 200 символов.");
      return;
    }
    setPending(true);
    try {
      const found = await api.processWebhookReceipt(hook.id, key.trim());
      if (current === sequence.current) setReceipt(found);
    } catch (error) {
      if (current === sequence.current) setError(error instanceof ApiError && error.status === 404
        ? "Квитанция не найдена. Проверьте вебхук и ключ события. Убедитесь, что отправитель использовал этот ключ."
        : "Не удалось проверить событие. Повторите поиск позже.");
    } finally {
      if (current === sequence.current) setPending(false);
    }
  }

  return <form onSubmit={lookup}>
    <label className="field"><span>Ключ события (Idempotency-Key)</span>
      <input value={key} onChange={event => change(event.target.value)} autoComplete="off" autoCapitalize="none"
        spellCheck={false} required />
      <small>Укажите ключ запроса из внешней системы. Не вводите токен доступа.
        Поиск не запускает процесс и не доставляет сигнал повторно.</small>
    </label>
    <button type="submit" className="button button--secondary" disabled={pending || !key.trim()}>
      {pending ? "Ищем событие…" : "Проверить событие"}
    </button>
    <div role="status">
      {error && <p>{error}</p>}
      {receipt && <Receipt receipt={receipt} onOpenResult={onOpenResult}/>}
    </div>
  </form>;
}

type ChoiceProps = {webhooks: Target[]; onOpenResult: LinkHandler};

function Choice({webhooks, onOpenResult}: ChoiceProps) {
  const [selected, setSelected] = useState(webhooks[0]?.id);
  const hook = webhooks.find(item => item.id === selected) ?? webhooks[0];
  if (!hook) return <p>У проекта нет вебхуков.</p>;
  return <>
    <label className="field"><span>Вебхук для поиска</span>
      <select value={hook.id} onChange={event => setSelected(event.target.value)}>
        {webhooks.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    <ReceiptForm key={hook.id} hook={hook} onOpenResult={onOpenResult}/>
  </>;
}

export function WebhookReceiptLookup(props: ChoiceProps) {
  const [open, setOpen] = useState(false);
  if (!props.webhooks.length) return null;
  return <details className="process-webhook-lookup" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Найти запуск по событию</summary>
    {open && <Choice {...props}/>}
  </details>;
}

export function WebhookReceiptDialog({onSelect, onClose}: {
  onSelect: (runId: string) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [targets, setTargets] = useState<Target[] | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    let active = true;
    setTargets(undefined);
    void api.webhookTargets().then(data => { if (active) setTargets(data.webhooks); })
      .catch(() => { if (active) setTargets(null); });
    return () => { active = false; };
  }, [attempt]);

  const open: LinkHandler = (event, runId) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onClose();
    onSelect(runId);
  };
  return <dialog ref={dialog} className="run-dialog webhook-receipt-dialog" aria-labelledby="receipt-title" onCancel={onClose}>
    <div className="dialog-head">
      <div><h2 id="receipt-title">Найти запуск по событию</h2></div>
      <button type="button" className="icon-button" aria-label="Закрыть" onClick={onClose}><Icon name="close"/></button>
    </div>
    <div className="process-webhook-lookup">
      {targets === undefined ? <p role="status">Загрузка вебхуков…</p>
        : targets === null ? <>
          <p role="alert">Не удалось загрузить вебхуки проекта.</p>
          <button type="button" className="button button--secondary" onClick={() => setAttempt(a => a + 1)}>Повторить</button>
        </> : <Choice webhooks={targets} onOpenResult={open}/>}
    </div>
  </dialog>;
}
