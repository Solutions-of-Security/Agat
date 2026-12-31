import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, McpVoteLimited } from "../lib/api";
import type { CheckedModelReview } from "../lib/modelReview";
import { ModelReviewPanel } from "./ModelReviewPanel";

import { formatApprovalDeadline, formatApprovalWait, previousAgentAnswers, type ApprovalInboxItem } from "../approvalInbox";
import { approvalRequestRoute } from "../navigation";
import { CopyProjectLink, useActiveRequest } from "./CopyProjectLink";
import { ReportDraft } from "./ReportDraft";
import type { AgatEvent, ApprovalDecisionInput, ApprovalDecisionResult, KnowledgeSource, ProcessFormData, Run } from "../types";
import { prepareProcessFormData } from "../processForms";
import { Icon } from "./Icon";
import { ProcessFormFields } from "./ProcessFormFields";

interface ApprovalPanelProps {
  item: ApprovalInboxItem | null;
  projectId: string;
  missingTarget?: boolean;
  projectPicker?: React.ReactNode;
  run?: Run;
  sources?: KnowledgeSource[];
  events?: AgatEvent[];
  busy: boolean;
  canDecide: boolean;
  variant?: "full" | "compact";
  onBack?: () => void;
  onNext?: () => void;
  onOpenRun?: () => void;
  onDecision: (item: ApprovalInboxItem, decision: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

const statusCopy = {
  pending: "Ожидает решения",
  approved: "Согласовано",
  rejected: "Отклонено",
} as const;

export function ApprovalPanel({ item, projectId, missingTarget, projectPicker, run, sources, events, busy, canDecide, variant = "full", onBack, onNext, onOpenRun, onDecision }: ApprovalPanelProps) {
  const commentId = useId();
  const reasonId = useId();
  const pauseId = useId();
  const pauseRef = useRef<HTMLParagraphElement>(null);
  const resolutionRef = useRef<HTMLDivElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const decisionRef = useRef<HTMLFormElement>(null);
  const submitting = useRef(false);
  const [submittedDecision, setSubmittedDecision] = useState<{id: string; status: "approved" | "rejected" | "waiting_approval" | "blocked"} | null>(null);
  // A successful POST and the render of its resolution can occur in either order.
  // Only the operator who submitted this decision should receive focus on commit.
  useLayoutEffect(() => {
    if (!submittedDecision) return;
    if (item?.id === submittedDecision.id && item.status === "pending") return;
    setSubmittedDecision(null);
    const resolution = resolutionRef.current;
    if (!resolution || item?.id !== submittedDecision.id || item.status !== submittedDecision.status) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    resolution.focus({ preventScroll: true });
    resolution.scrollIntoView({ block: "center", behavior: "instant" });
  }, [submittedDecision, item?.id, item?.status]);
  const [formValues, setFormValues] = useState<ProcessFormData>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [comment, setComment] = useState("");
  const [reason, setReason] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<CheckedModelReview | null>(null);
  const [pause, setPause] = useState<{
    projectId: string;
    callId: string;
    message: string;
    retryAt: string | null;
    clockOffset: number | null;
  } | null>(null);
  const voteLimit = item?.status === "pending" && item.approval.kind === "mcp_tool"
    && pause?.projectId === projectId && pause.callId === item.approval.callId ? pause : null;
  const offset = voteLimit?.clockOffset ?? 0;
  const now = Date.now() + offset;
  const expiresAt = item?.expiresAt;
  const localDeadline = expiresAt && offset && Number.isFinite(Date.parse(expiresAt))
    ? new Date(Date.parse(expiresAt) - offset).toISOString() : expiresAt;
  // Clock changes and tab resumption can affect both deadlines. Neither
  // timer submits a decision.
  const expired = !useActiveRequest(voteLimit ? localDeadline : null);
  const beforeRetry = useActiveRequest(voteLimit?.retryAt);
  const deadline = Date.parse(localDeadline ?? "");
  const tooLate = !!voteLimit?.retryAt && Date.parse(voteLimit.retryAt) >= deadline;
  const waitForSlot = !!voteLimit?.retryAt && (beforeRetry || tooLate);
  useLayoutEffect(() => {
    if (!voteLimit || !pauseRef.current || (document.activeElement && document.activeElement !== document.body)) return;
    pauseRef.current.focus({preventScroll: true});
    pauseRef.current.scrollIntoView({block: "center", behavior: "instant"});
  }, [voteLimit]);
  const [checking, setChecking] = useState(false);
  const reviewRequest = useRef<AbortController | null>(null);
  const needsReview = item?.approval.kind === "stage" && item.approval.modelReviewRequired === true;

  // A parallel stage can finish while the decision is open. Keep a preview
  // through routine polling only while its visible sources are unchanged.
  const stage = needsReview && item.status === "pending" ? item.approval : null;
  const reviewSources = useMemo(() => {
    if (!stage || stage.kind !== "stage") return null;
    const target = run?.stages.find(s => s.id === stage.stageId);
    const history = target && run?.stages.filter(s => s.position < target.position && s.status === "completed")
      .map(s => [s.id, s.position, s.agent.name, s.output]);
    return JSON.stringify([stage.input, stage.form, run?.input, target?.input, target?.agent, history]);
  }, [stage, run]);

  function clearReview() {
    reviewRequest.current?.abort();
    reviewRequest.current = null;
    setReview(null);
    setChecking(false);
  }

  useLayoutEffect(() => {
    clearReview();
    return () => { reviewRequest.current?.abort(); reviewRequest.current = null; };
  }, [projectId, item?.id, item?.status, needsReview, canDecide, reviewSources]);

  useEffect(() => {
    setComment("");
    setReason("");
    setRejecting(false);
    setError(null);
    setPause(null);
    setFormValues({});
    setFieldErrors({});
  }, [projectId, item?.id, item?.status]);

  useEffect(() => {
    if (rejecting) {
      reasonRef.current?.focus({ preventScroll: true });
      reasonRef.current?.scrollIntoView({ block: "center", behavior: "instant" });
    }
  }, [rejecting]);

  if (!item) {
    return (
      <section className={`approval-detail approval-detail--empty approval-detail--${variant}`} aria-label="Согласование">
        {missingTarget ? (
          <div>
            <h2>Запрос недоступен</h2>
            <p>В текущем проекте нет этого запроса в списке последних согласований. Проверьте журнал решений.</p>
            {projectPicker}
            <button className="button button--secondary" type="button" onClick={onBack}>Все согласования</button>
          </div>
        ) : (
          <>
            <Icon name="check" size={26} />
            <div><h2>Очередь разобрана</h2><p>Для выбранных фильтров нет запросов, требующих внимания.</p></div>
          </>
        )}
      </section>
    );
  }

  const { approval } = item;
  const resolved = item.status !== "pending";
  const shareable = !resolved && (submittedDecision?.id !== item.id || submittedDecision.status === "waiting_approval");
  const answers = resolved ? [] : previousAgentAnswers(approval, run);

  async function submit(decision: "approve" | "reject", confirm = false) {
    if (!item || busy || checking || submitting.current || submittedDecision?.id === item.id || !canDecide || resolved) return;
    if (voteLimit && (expired || Date.now() >= deadline)) return;
    if (decision === "approve" && waitForSlot) return;
    if (confirm && (!review || !needsReview || rejecting)) return;
    if (decision === "reject" && !reason.trim()) {
      setError("Укажите причину отклонения");
      reasonRef.current?.focus();
      return;
    }
    const form = item.approval.kind === "stage" ? item.approval.form : undefined;
    const prepared = decision === "approve" && form ? prepareProcessFormData(form, formValues) : undefined;
    if (prepared && Object.keys(prepared.errors).length) {
      setFieldErrors(prepared.errors);
      setError("Проверьте поля формы");
      window.requestAnimationFrame(() => decisionRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    if (prepared && JSON.stringify(prepared.data).length > 100_000) {
      setError("Сократите ответы. Общий размер формы с учётом разметки превышает 100 000 символов.");
      return;
    }
    setError(null);
    if (decision === "approve" && needsReview && item.approval.kind === "stage" && !confirm) {
      if (reviewRequest.current || review) return;
      const controller = new AbortController();
      reviewRequest.current = controller;
      setChecking(true);
      try {
        const checked = await api.reviewModelStage(projectId, item.approval, prepared?.data, controller.signal);
        if (reviewRequest.current === controller) setReview(checked);
      } catch (error) {
        if (reviewRequest.current !== controller) return;
        clearReview();
        setError(error instanceof ApiError && error.status === 409
          ? error.message : "Не удалось сверить получателя и данные. Передача не разрешена. Проверьте права и повторите просмотр.");
      } finally {
        if (reviewRequest.current === controller) setChecking(false);
      }
      return;
    }
    if (decision === "approve") setPause(null);
    submitting.current = true;
    try {
      const result = await onDecision(item, {
        decision,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...(decision === "reject" ? { reason: reason.trim() } : {}),
        ...(prepared ? { formData: prepared.data } : {}),
        ...(confirm && review ? {modelConfirmation:review.confirmation} : {}),
      });
      setSubmittedDecision({id: item.id, status: result !== "recorded" ? result : decision === "reject" ? "rejected" : "approved"});
    } catch (requestError) {
      if (decision === "approve" && item.approval.kind === "mcp_tool" && requestError instanceof McpVoteLimited) {
        const seconds = requestError.retryAfterSeconds;
        setPause({
          projectId, callId: item.approval.callId, message: requestError.message,
          retryAt: seconds ? new Date(requestError.receivedAt + seconds * 1000).toISOString() : null,
          clockOffset: requestError.clockOffset,
        });
      } else if (confirm) {
        clearReview();
        setError(requestError instanceof ApiError && requestError.status === 409 ? requestError.message
          : "Подтверждение не получено. Сверьте состояние этапа в очереди решений.");
      } else setError(requestError instanceof Error ? requestError.message : "Не удалось сохранить решение");
    } finally {
      submitting.current = false;
    }
  }

  return (
    <section className={`approval-detail approval-detail--${variant}`} aria-labelledby="approval-detail-title">
      {onBack ? (
        <button className="approval-detail__back" type="button" onClick={onBack}>
          <Icon name="back" size={18} />Все согласования
        </button>
      ) : null}

      <header className="approval-detail__header">
        <div className="approval-detail__heading">
          <span className={`approval-risk approval-risk--${item.riskTier}`}>
            <i aria-hidden="true" />{item.riskLabel} риск
          </span>
          <span className={`approval-state approval-state--${item.status}`}>{statusCopy[item.status]}</span>
        </div>
        <h2 id="approval-detail-title" tabIndex={-1}>{approval.kind === "mcp_tool" || approval.mode === "input" ? item.action
          : resolved ? item.runName : variant === "compact" ? "Продолжить выполнение?" : `Продолжить «${item.runName}»?`}</h2>
        <p>{item.kindLabel} · {item.requester}{approval.kind === "mcp_tool" && ` · ${item.runName}`}</p>
      </header>

      {variant === "full" ? (
        <dl className="approval-context" aria-label="Контекст согласования">
          {approval.kind === "mcp_tool" && <div><dt>Затронет</dt><dd>{item.target}</dd></div>}
          {resolved ? <div><dt>Запрос от</dt><dd>{formatDate(item.requestedAt)}</dd></div> : <div><dt>Ожидает</dt><dd>{formatApprovalWait(item.requestedAt, now)}</dd></div>}
          <div><dt>Срок</dt><dd>{formatApprovalDeadline(item.expiresAt, now)}</dd></div>
        </dl>
      ) : null}

      {!resolved && <ReportDraft run={run} approval={approval} sources={sources} events={events} />}
      <div className="approval-explanation">
        <section>
          <h3>Что произойдёт</h3>
          <p>{item.effect}</p>
        </section>
        <section>
          <h3>Что важно учесть</h3>
          <p>{item.riskReason}</p>
        </section>
        {approval.kind === "stage" && approval.input ? (
          <details className="approval-form-input">
            <summary>{run?.process === null ? "Исходная задача" : "Входные данные шага"}</summary>
            <pre>{approval.input}</pre>
          </details>
        ) : null}
        {answers.map(answer => (
          <details key={answer.id} className="approval-form-input">
            <summary>Ответ агента «{answer.name}»</summary>
            <pre>{answer.output}</pre>
          </details>
        ))}
      </div>

      {approval.kind === "mcp_tool" ? (
        <details className="approval-technical">
          <summary>
            <span><Icon name="terminal" size={18} /><strong>Технические детали (MCP)</strong></span>
            <span>{approval.approvalCount} из {approval.requiredApprovals}<Icon name="chevron" size={16} /></span>
          </summary>
          <div className="approval-technical__body">
            <section>
              <h3>Параметры со скрытыми данными</h3>
              <pre>{JSON.stringify(approval.arguments, null, 2)}</pre>
            </section>
            <section>
              <h3>Ожидаемые изменения</h3>
              <pre>{approval.previewDiff.length ? JSON.stringify(approval.previewDiff, null, 2) : "Изменения не заявлены"}</pre>
            </section>
            <dl>
              <div><dt>Основание</dt><dd>{approval.policyReason}</dd></div>
              <div><dt>Политика</dt><dd>v{approval.policyVersion} · {approval.policyRuleId ?? "правило по умолчанию"}</dd></div>
              <div><dt>SHA-256</dt><dd className="mono">{approval.policySha256}</dd></div>
              <div><dt>Подтверждения</dt><dd>{approval.approvalCount}/{approval.requiredApprovals}{approval.approvers.length ? ` · ${approval.approvers.join(", ")}` : ""}</dd></div>
            </dl>
          </div>
        </details>
      ) : null}

      {resolved ? (
        <div className={`approval-resolution approval-resolution--${item.status}`} role="status" data-resolution={item.id} ref={resolutionRef} tabIndex={-1}>
          <Icon name={item.status === "approved" ? "check" : "close"} size={19} />
          <div>
            <strong>{statusCopy[item.status]}{item.decisionActor ? ` · ${item.decisionActor}` : ""}</strong>
            {item.rejectionReason ? <p>Причина: {item.rejectionReason}</p> : null}
            {item.decisionComment ? <p>Комментарий: {item.decisionComment}</p> : null}
            {item.decidedAt ? <time dateTime={item.decidedAt}>{formatDate(item.decidedAt)}</time> : null}
            {approval.kind === "stage" && approval.form ? <ProcessFormFields form={approval.form} values={item.formData ?? {}} disabled onChange={() => {}} /> : null}
            <div className="approval-resolution__actions">
              {onOpenRun && <button className="button button--secondary" type="button" onClick={onOpenRun}>Открыть запуск</button>}
              {onNext && <button className="button button--primary" type="button" onClick={onNext}>Следующий запрос <Icon name="chevron" size={16} /></button>}
            </div>
          </div>
        </div>
      ) : submittedDecision?.id === item.id ? (
        <div className="approval-decision" role="status">
          {submittedDecision.status === "blocked"
            ? "Вызов отклонён при проверке. Сверьте историю инструмента."
            : submittedDecision.status === "waiting_approval"
              ? "Ваш голос учтён. Ожидается решение другого оператора."
              : "Решение сохранено. Обновляем карточку…"}
        </div>
      ) : expired ? (
        <p className="approval-decision" role="status">Срок согласования истёк. Голос не сохранён.</p>
      ) : canDecide ? (
        <form ref={decisionRef} className={`approval-decision${rejecting ? " is-rejecting" : ""}`} noValidate onSubmit={(event) => { event.preventDefault(); if (!review) void submit(rejecting ? "reject" : "approve"); }}>
          {approval.kind === "stage" && approval.form ? <ProcessFormFields form={approval.form} values={formValues} errors={fieldErrors} disabled={busy || rejecting || checking || !!review} onChange={(values) => { setFormValues(values); setFieldErrors({}); setError(null); }} /> : null}
          {needsReview && !rejecting && (review ? <>
            <ModelReviewPanel data={review.data} />
            <button type="button" className="button button--secondary model-review__edit" disabled={busy}
              onClick={() => { clearReview(); setError(null); }}>{approval.kind === "stage" && approval.form ? "Изменить ответы" : "Вернуться к проверке"}</button>
          </> : <p className="model-review__notice">Внешнему получателю нужны данные этапа. Сначала проверьте адрес и текст. Просмотр не запускает вызов.</p>)}
          <label htmlFor={commentId}>Комментарий к решению <span>необязательно</span></label>
          <textarea
            id={commentId}
            maxLength={1_000}
            placeholder={needsReview ? "Для журнала решений. Получатель его не увидит." : "Добавьте контекст для журнала решений"}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
          {rejecting ? (
            <div className="approval-decision__reason">
              <label htmlFor={reasonId}>Причина отклонения <span>обязательно</span></label>
              <textarea
                ref={reasonRef}
                id={reasonId}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${reasonId}-error` : undefined}
                maxLength={1_000}
                placeholder="Что нужно исправить перед повторным запросом"
                value={reason}
                onChange={(event) => { setReason(event.target.value); if (error) setError(null); }}
              />
            </div>
          ) : null}
          {voteLimit && !rejecting ? (
            <p className="approval-decision__limit" role="status" ref={pauseRef} tabIndex={-1} id={pauseId}>
              <strong>{voteLimit.message}</strong>{" "}
              {tooLate ? "К моменту повтора срок согласования истечёт."
                : !voteLimit.retryAt ? "Проверьте срок и повторите попытку позже."
                : !beforeRetry ? "Проверьте запрос и подтвердите решение ещё раз."
                : `Можно повторить вручную после ${new Date(voteLimit.retryAt).toLocaleTimeString("ru-RU")}.`}
            </p>
          ) : null}
          {error ? <p className="approval-decision__error" id={`${reasonId}-error`} role="alert">{error}</p> : null}
          <div className="approval-decision__actions">
            {rejecting ? (
              <>
                <button className="button button--secondary" type="button" disabled={busy} onClick={() => { setRejecting(false); setError(null); }}>Отмена</button>
                <button className="button button--danger" type="submit" disabled={busy}>
                  {busy ? "Сохраняем…" : "Подтвердить отклонение"}
                </button>
              </>
            ) : (
              <>
                <button className="button button--secondary" type="button" disabled={busy || checking}
                  onClick={() => { clearReview(); setError(null); setRejecting(true); }}>Отклонить</button>
                {needsReview ? review
                  ? <button key="confirm" className="button button--primary" type="button" disabled={busy || !!submittedDecision}
                      onClick={event => { if (event.detail<=1) void submit("approve",true); }}>
                      {busy ? "Сохраняем…" : "Разрешить передачу"}
                    </button>
                  : <button key="preview" className="button button--primary" type="submit" disabled={busy || checking}>
                      {checking ? "Проверяем…" : "Проверить передачу"}
                    </button>
                  : <button className="button button--primary" type="submit" disabled={busy || waitForSlot}
                      aria-describedby={voteLimit ? pauseId : undefined}>
                  {busy ? "Сохраняем…" : approval.kind === "mcp_tool" ? "Разрешить вызов" : approval.mode === "input" ? "Передать данные и продолжить" : "Разрешить продолжение"}
                </button>}
              </>
            )}
          </div>
        </form>
      ) : (
        <div className="approval-decision">
        {approval.kind === "stage" && approval.form ? <ProcessFormFields form={approval.form} values={{}} disabled onChange={() => {}} /> : null}
        <p className="approval__readonly"><Icon name="shield" size={16} />Режим просмотра: решение может принять оператор или администратор.</p>
        </div>
      )}

      {shareable && (
        <CopyProjectLink kind="approval" expiresAt={localDeadline} path={approvalRequestRoute({projectId, runId: approval.runId, requestId: item.id})} />
      )}
      {variant === "full" ? (
        <section className="approval-audit-section" aria-labelledby="approval-audit-title">
          <h3 id="approval-audit-title">История решения</h3>
          <ol className="approval-audit">
            {item.audit.map((entry) => (
              <li className={`approval-audit__entry approval-audit__entry--${entry.tone}`} key={entry.id}>
                <span className="approval-audit__marker" aria-hidden="true"><Icon name={entry.tone === "positive" ? "check" : entry.tone === "negative" ? "close" : "clock"} size={14} /></span>
                <div>
                  <strong>{entry.title}</strong>
                  <span>{entry.actor}</span>
                  {entry.note ? <p>{entry.note}</p> : null}
                  <time dateTime={entry.createdAt}>{formatDate(entry.createdAt)}</time>
                </div>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </section>
  );
}
