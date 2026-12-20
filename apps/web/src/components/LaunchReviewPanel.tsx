import { useCallback, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { activeProjectRevision, localSessionRevision } from "../lib/auth";
import type { CheckedLaunch, LaunchRequest, LaunchConfirmation } from "../lib/launchReview";
import "./model-review.css";

type ReviewState = {
  pending?: boolean;
  error?: string;
  checked?: CheckedLaunch;
  confirmed?: boolean;
};

export function useLaunchReview(projectId: string, processId: string | null, scope: string | null) {
  const [state, setState] = useState<ReviewState>({});
  const current = useRef<AbortController | null>(null);
  const sending = useRef(false);
  const project = activeProjectRevision();
  const session = localSessionRevision();
  const reset = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setState({});
  }, []);
  useLayoutEffect(() => {
    reset();
    return () => current.current?.abort();
  }, [project, session, projectId, processId, scope, reset]);

  function edited(event: FormEvent<HTMLFormElement>) {
    const target = event.target;
    if (scope && !(target instanceof HTMLInputElement && target.name === "publicModelContext")) reset();
  }

  async function preview(request: LaunchRequest) {
    if (!scope || sending.current) return;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setState({pending: true});
    try {
      const checked = await api.reviewLaunch(projectId, processId, request, controller.signal);
      if (!controller.signal.aborted) setState({checked});
    } catch (error) {
      const reason = error instanceof Error ? error.message.trim() : "";
      if (!controller.signal.aborted) setState({error: reason || "Не удалось проверить передачу."});
    }
  }

  const ready = !scope || Boolean(state.checked && state.confirmed);
  async function submit<T extends LaunchRequest>(input: T, send: (request: T, confirmation?: LaunchConfirmation) => Promise<void>) {
    if (!ready || sending.current) return;
    const controller = current.current;
    const confirmation = scope ? state.checked?.confirmation : undefined;
    if (scope && (!controller || controller.signal.aborted || !confirmation)) return;
    sending.current = true;
    try {
      await send(input, confirmation);
    } finally {
      sending.current = false;
      if (controller && current.current === controller) reset();
    }
  }

  function setConsent(value: boolean) {
    setState(previous => previous.checked ? {...previous, confirmed: value} : previous);
  }
  return {state, ready, preview, setConsent, edited, reset, submit};
}

type LaunchReviewProps = {
  review: ReturnType<typeof useLaunchReview>;
  destinations: string[];
  disabled: boolean;
  onPreview: () => void;
};

export function LaunchReviewPanel({review, destinations, disabled, onPreview}: LaunchReviewProps) {
  const {pending, error, checked, confirmed} = review.state;
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (checked) heading.current?.focus();
  }, [checked]);

  return <section className="model-review launch-review" aria-label="Передача внешней модели" aria-busy={pending}>
    <h3 ref={heading} tabIndex={-1}>{checked ? "Данные для передачи" : "Проверьте передачу"}</h3>
    {checked ? <>
      <div className="model-review__part">
        <strong>Исходные данные</strong>
        <pre tabIndex={0} dir="auto">{checked.data.input}</pre>
      </div>
      {checked.data.recipients.map((item, index) =>
        <div className="model-review__recipient" key={index}>
          <strong>{item.agentName}</strong>
          <span>{item.recipient}</span>
          <code>{item.endpoint}</code>
          <div className="model-review__part">
            Инструкция агента
            <pre tabIndex={0} dir="auto">{item.systemPrompt || "Без инструкции"}</pre>
          </div>
        </div>)}
      <label className="approval-toggle">
        <input type="checkbox" required name="publicModelContext" checked={Boolean(confirmed)}
          disabled={disabled} onChange={event => review.setConsent(event.target.checked)} />
        <span><strong>Разрешаю передачу публичного контекста</strong>
          <small>Для новых результатов и ответов из форм Агат запросит отдельное согласие. Вызов может быть платным.</small>
        </span>
      </label>
    </> : <>
      <p>Получатели — {destinations.join(", ")}. Перед запуском сверьте исходные данные и инструкции агентов.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="button" className="button button--secondary" disabled={disabled || pending} onClick={onPreview}>
        {pending ? "Проверяем…" : "Проверить передачу"}
      </button>
    </>}
  </section>;
}
