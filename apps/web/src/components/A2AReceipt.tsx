import { useEffect, useState } from "react";

import { useRecoveryFocus } from "../hooks/useRecoveryTarget";
import { api, ApiError } from "../lib/api";
import type { A2AOutboundTaskSummary as Receipt } from "../types";
import { Icon } from "./Icon";
import "./a2a-receipt.css";

export const stateCopy: Record<Receipt["state"], string> = {
  AGAT_OUTCOME_UNKNOWN: "Исход неизвестен",
  TASK_STATE_UNSPECIFIED: "Неизвестно",
  TASK_STATE_SUBMITTED: "В очереди",
  TASK_STATE_WORKING: "Выполняется",
  TASK_STATE_COMPLETED: "Завершён",
  TASK_STATE_FAILED: "Ошибка",
  TASK_STATE_CANCELED: "Отменён",
  TASK_STATE_INPUT_REQUIRED: "Нужен ввод",
  TASK_STATE_REJECTED: "Отклонён",
  TASK_STATE_AUTH_REQUIRED: "Нужно решение",
};

type Result = { task: Receipt } | { error: string } | null;

function matches(task: Receipt, id: string) {
  return task?.id === id && typeof task.state === "string" && Object.hasOwn(stateCopy, task.state) &&
    [task.remoteName, task.remoteId, task.clientMessageId, task.traceId, task.createdAt, task.updatedAt]
      .every(value => typeof value === "string" && value.trim().length > 0) &&
    (task.remoteTaskId === null || (typeof task.remoteTaskId === "string" && task.remoteTaskId.trim().length > 0)) &&
    Number.isFinite(Date.parse(task.createdAt)) && Number.isFinite(Date.parse(task.updatedAt));
}

function Identifiers({ task }: { task: Receipt }) {
  const [notice, setNotice] = useState("");
  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(task.clientMessageId);
      setNotice("Идентификатор сообщения скопирован");
    } catch {
      setNotice("Выделите и скопируйте идентификатор сообщения вручную");
    }
  }
  return <>
    <dl>
      <div><dt>Сообщение поставщику</dt><dd><code dir="ltr">{task.clientMessageId}</code></dd></div>
      <div><dt>Задача у поставщика</dt><dd><code dir="ltr">{task.remoteTaskId || "Нет идентификатора"}</code></dd></div>
      <div><dt>Вызов в Агате</dt><dd><code dir="ltr">{task.id}</code></dd></div>
      <div><dt>Подключение A2A</dt><dd><code dir="ltr">{task.remoteId}</code></dd></div>
      <div><dt>Трассировка</dt><dd><code dir="ltr">{task.traceId}</code></dd></div>
    </dl>
    <div className="a2a-receipt__copy">
      <button className="button button--secondary" type="button" onClick={copyMessage}>Скопировать ID сообщения</button>
      <span role="status">{notice}</span>
    </div>
  </>;
}

// A dedicated page keeps local inspection independent from polling the
// registry and from any operation that can contact a remote agent.
export function A2AReceipt({ id, canViewModels }: { id: string | null; canViewModels: boolean }) {
  const [result, setResult] = useState<Result>(null);
  const [revision, setRevision] = useState(0);
  useRecoveryFocus("a2a-receipt-title");

  useEffect(() => {
    if (id === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.localOutboundTask(id, signal).then(task => {
      if (!signal.aborted) setResult(matches(task, id) ? { task } : { error: "Не удалось подтвердить запись вызова." });
    }).catch(error => {
      if (signal.aborted) return;
      const missing = error instanceof ApiError && [401, 403, 404].includes(error.status);
      setResult({ error: missing ? "Вызов недоступен в этом проекте." : "Не удалось прочитать запись. Попробуйте ещё раз." });
    });
    return () => controller.abort();
  }, [id, revision]);

  const task = result && "task" in result ? result.task : null;
  const problem = id === null ? "В ссылке нет корректного идентификатора вызова." :
    result && "error" in result ? result.error : null;
  const pending = !problem && !task;
  return <main className="main-column section-page a2a-receipt">
    <div className="page-title page-title--section">
      <div>
        <h1 tabIndex={-1} id="a2a-receipt-title">Исходящий вызов A2A</h1>
        <p>Агат показывает сохранённую запись проекта. Обновление не обращается к поставщику.</p>
      </div>
    </div>
    <section aria-label="Сверка вызова" aria-busy={pending}>
      <div role="status" className={pending ? undefined : "sr-only"}>
        {pending ? "Читаем запись вызова…" : task ? "Запись получена. " + stateCopy[task.state] : ""}
      </div>
      {problem && <p role="alert">{problem}</p>}
      {task && <>
        <header>
          <div>
            <small>Текущее имя подключения</small>
            <h2><bdi>{task.remoteName}</bdi></h2>
            <time dateTime={task.createdAt}>Создано {new Date(task.createdAt).toLocaleString("ru-RU")}</time>
            <time dateTime={task.updatedAt}>Обновлено {new Date(task.updatedAt).toLocaleString("ru-RU")}</time>
          </div>
          <strong>{stateCopy[task.state]}</strong>
        </header>
        {task.state !== "TASK_STATE_COMPLETED" && <p className="a2a-receipt__warning">
          <Icon name="warning" size={19} />
          <span>До повторной отправки сверьте сообщение и стоимость с поставщиком. Он мог получить запрос и списать оплату.</span>
        </p>}
        <Identifiers task={task} />
      </>}
      {id && <button type="button" className="button button--secondary" aria-disabled={pending}
        onClick={() => { if (!pending) { setResult(null); setRevision(current => current + 1); } }}>Обновить запись</button>}
    </section>
    <nav aria-label="Связанные разделы">
      <a href="#a2a">Все вызовы A2A</a>
      {canViewModels && <a href="#models">К моделям</a>}
    </nav>
  </main>;
}
