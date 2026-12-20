import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";
import { directRequest, type DirectReview } from "../lib/directReview";
import { outboundTaskRoute } from "../navigation";
import type { A2AOutboundTaskSummary as Receipt, A2ARemote } from "../types";
import { stateCopy } from "../lib/connectionLabels";
import { Icon } from "./Icon";
import { ModalLayer } from "./ModalLayer";
import "./a2a-send.css";

type Props = {
  remote: A2ARemote;
  canSend: boolean;
  policyRevision: number | null;
  previous?: string;
  remember: (id: string | null) => void;
  onClose: () => void;
  onRecorded: () => void;
};

function matches(task: Receipt, remote: A2ARemote, messageId: string) {
  return task?.remoteId === remote.id && task.clientMessageId === messageId &&
    typeof task.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(task.id) &&
    typeof task.state === "string" && Object.hasOwn(stateCopy, task.state);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function matchesAnswer(response: unknown, receipt: Receipt) {
  if (!record(response) || Object.hasOwn(response, "task") === Object.hasOwn(response, "message")
    || receipt.state === "AGAT_OUTCOME_UNKNOWN" || receipt.state === "AGAT_NOT_SENT" || typeof receipt.contextId !== "string" || !receipt.contextId) return false;
  const { task, message } = response;
  if (record(task)) {
    return typeof task.id === "string" && !!task.id && task.id === receipt.remoteTaskId &&
      record(task.status) && task.status.state === receipt.state &&
      (task.contextId === undefined || task.contextId === receipt.contextId);
  }
  return record(message) && receipt.remoteTaskId === null && receipt.state === "TASK_STATE_COMPLETED" &&
    message.role === "ROLE_AGENT" && typeof message.messageId === "string" && !!message.messageId &&
    message.contextId === receipt.contextId && Array.isArray(message.parts) && message.parts.length > 0 &&
    message.parts.every((part: unknown) => {
      if (!record(part)) return false;
      const kinds = ["text", "data", "raw", "url"].filter(key => Object.hasOwn(part, key));
      return kinds.length === 1 && (kinds[0] === "data" || typeof part[kinds[0]!] === "string");
    });
}

export function A2ASendDialog({ remote, canSend, policyRevision, previous, remember, onClose, onRecorded }: Props) {
  const [input, setInput] = useState("");
  const [messageId, setMessageId] = useState<string | null>(previous ?? null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [rejection, setRejection] = useState("");
  const [busy, setBusy] = useState<"send" | "review" | "check" | null>(null);
  const [review, setReview] = useState<DirectReview | null>(null);
  const [reviewError, setReviewError] = useState("");
  const active = useRef<AbortController | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const uncertain = receipt?.state === "AGAT_OUTCOME_UNKNOWN" || receipt?.state === "TASK_STATE_UNSPECIFIED";

  async function lookup(id: string, signal: AbortSignal) {
    setBusy("check");
    try {
      const task = await api.directA2AReceipt(remote.id, id, signal);
      if (signal.aborted) return;
      if (!matches(task, remote, id)) throw new Error();
      setReceipt(task);
      setNotice("");
    } catch {
      if (signal.aborted) return;
      setNotice("Не удалось сверить отправку. Агент мог получить задачу. Проверьте запись позднее.");
    }
  }

  async function check(id: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    try { await lookup(id, controller.signal); }
    finally {
      if (active.current === controller) { active.current = null; setBusy(null); }
    }
  }

  // Reopening only recovers the local receipt. A new review and explicit
  // confirmation are required for each outbound POST.
  useEffect(() => {
    if (previous) void check(previous);
    return () => { active.current?.abort(); active.current = null; };
  }, []);

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current || review || messageId || !canSend || policyRevision === null || rejection || !input.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy("review");
    setReviewError("");
    try {
      const request = directRequest(remote, policyRevision, input);
      const checked = await api.reviewA2ARemote(remote, request, controller.signal);
      if (!controller.signal.aborted) setReview(checked);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.code === "A2A_DATA_POLICY") {
        setReviewError("В тексте могут быть защищённые данные. Удалите их и повторите проверку.");
      } else if (failure instanceof ApiError && [401, 403, 404, 409].includes(failure.status)) {
        setRejection("Проверка недоступна. Сверьте права и настройки агента, затем откройте форму заново.");
      } else {
        setReviewError("Не удалось проверить передачу. Поручение не отправлено. Повторите проверку.");
      }
    } finally {
      if (active.current === controller) { active.current = null; setBusy(null); }
    }
  }

  async function send() {
    if (active.current || !review || messageId || !canSend || rejection
        || review.remoteId !== remote.id || review.request.expectedUpdatedAt !== remote.updatedAt
        || review.request.expectedPolicyRevision !== policyRevision || input.trim() !== review.request.message.parts[0]?.text) return;
    try { review.checkContext(); }
    catch {
      setReview(null);
      setRejection("Проект или сеанс изменился. Откройте форму заново.");
      return;
    }
    const id = review.request.message.messageId;
    setInput(input.trim());
    setReview(null);
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy("send");
    setMessageId(id);
    remember(id);
    try {
      const result = await api.invokeA2ARemote(review, signal);
      if (signal.aborted) return;
      if (!matches(result.outboundTask, remote, id) || !matchesAnswer(result.response, result.outboundTask)) throw new Error();
      setReceipt(result.outboundTask);
      setAnswer(JSON.stringify(result.response, null, 2));
    } catch (failure) {
      if (signal.aborted) return;
      if (failure instanceof ApiError && ([400, 401, 403, 404, 413].includes(failure.status)
        || (failure.status === 409 && ["A2A_REGISTRATION_CHANGED", "AGENT_TRANSFER_POLICY", "A2A_REVIEW_CHANGED"].includes(failure.code ?? "")))) {
        remember(null);
        setMessageId(null);
        setRejection(failure.code === "AGENT_TRANSFER_POLICY"
          ? "Поручение не отправлено. Проверьте разрешение проекта на прямые обращения к агентам A2A."
          : failure.code === "A2A_REVIEW_CHANGED"
          ? "Поручение не отправлено. Данные проверки изменились. Откройте форму заново."
          : failure.status === 409
          ? "Поручение не отправлено. Настройки агента изменились. Откройте форму заново."
          : "Координатор отклонил запрос. Проверьте права, настройки агента и текст поручения. Откройте форму заново.");
      } else {
        await lookup(id, signal);
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
        onRecorded();
      }
    }
  }

  function startNew() {
    if (active.current || !canSend) return;
    remember(null);
    setMessageId(null);
    setNotice("");
    setReceipt(null);
    setAnswer(null);
    setInput("");
    setReviewError("");
    field.current?.focus();
  }

  return <ModalLayer className="eval-modal" labelledBy="a2a-invoke-title" onClose={onClose}>
    <div className="eval-modal__surface a2a-editor a2a-invoke a2a-send">
      <header>
        <div><h2 id="a2a-invoke-title">{remote.name}</h2><p>Внешний агент · {remote.skillName}</p></div>
        <button className="icon-button" type="button" aria-label="Закрыть окно" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form className="eval-form" onSubmit={preview}>
        {(!messageId || input) && <label className="field">
          <span>Поручение</span>
          <textarea ref={field} required autoFocus={!messageId} readOnly={!!messageId || !!review || !!busy || !!rejection || !canSend} maxLength={100_000}
            rows={messageId || review ? 3 : 6} placeholder="Задача для внешнего агента" value={review?.request.message.parts[0]?.text ?? input}
            onChange={event => { setInput(event.target.value); setReviewError(""); }} />
        </label>}
        {rejection ? <p role="alert">{rejection}</p> : !canSend &&
          <p className="a2a-form-note">Отправка недоступна. Проверьте настройки агента и откройте форму заново.</p>}
        {reviewError && <p role="alert">{reviewError}</p>}
        {!messageId ? canSend && !rejection && (review ? <section className="a2a-send__review" aria-label="Состав передачи">
          <div><strong>Получатель</strong><code dir="ltr">{review.destination}</code></div>
          <p>Навык <bdi>{remote.skillId}</bdi> · {remote.authMode === "none" ? "Без авторизации"
            : remote.authMode === "bearer" ? "Токен подключения" : "Делегирование OAuth"}</p>
          {remote.authMode === "oauth2_token_exchange" && <p>Обмен токена через <bdi>{remote.tokenEndpointOrigin}</bdi></p>}
          <p>Агент получит текст выше, номера сообщения и контекста, настройки ответа{remote.tenant ? " и идентификатор арендатора" : ""}.
            {" "}Без вложений. Размер запроса — {review.byteLength} байт.</p>
        </section> : <p className="a2a-form-note"><Icon name="shield" size={16} />
          Сначала Агат проверит текст и адрес. Агент получит поручение только после подтверждения.
        </p>) : <section className="a2a-send__status" aria-live="polite" aria-label="Состояние отправки">
          <strong>{busy === "send" ? "Отправляем поручение…" : busy === "check" ? "Ищем запись…"
            : receipt ? stateCopy[receipt.state] : "Нет подтверждения"}</strong>
          {uncertain && <p>Поручение могло дойти до агента. Сверьте результат до новой отправки.</p>}
          {notice && <p role="alert">{notice}</p>}
          <span>Номер сообщения</span>
          <code dir="ltr">{messageId}</code>
          {receipt && <a href={outboundTaskRoute(receipt.id)}>Сверить вызов</a>}
        </section>}
        {answer && <label className="field a2a-invoke-result">
          <span>Ответ агента</span><textarea readOnly rows={8} value={answer} />
        </label>}
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" onClick={onClose}>Закрыть</button>
          {messageId ? <>
            {canSend && <button className="button button--secondary" type="button" disabled={!!busy}
              onClick={startNew}>Новое поручение</button>}
            {(!receipt || uncertain) && <button className="button button--primary" type="button" disabled={!!busy}
              onClick={() => void check(messageId)}>Проверить запись</button>}
          </> : canSend && !rejection && (review ? <>
            <button type="button" className="button button--secondary" autoFocus
              onClick={() => { setReview(null); field.current?.focus(); }}>Изменить текст</button>
            <button type="button" className="button button--primary" disabled={!!busy}
              onClick={event => { if (event.detail <= 1) void send(); }}>Отправить</button>
          </> : <button key="review" className="button button--primary" type="submit" disabled={!!busy || !input.trim()}>
            {busy === "review" ? "Проверяем…" : "Проверить передачу"}
          </button>)}
        </div>
      </form>
    </div>
  </ModalLayer>;
}
