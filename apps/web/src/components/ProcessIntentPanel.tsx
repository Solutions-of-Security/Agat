import { processExecutionLink } from "../processExecutionLink";
import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {api, ApiError} from "../lib/api";
import {actionName, intentUnavailable, receiptNote, remainingWork} from "../intentCopy";
import {intentActions, type IntentChange, type IntentCommand, type IntentReceipt, type IntentView} from "../processIntent";
import {IntentEditor, type Draft} from "./IntentEditor";
import "../processIntent.css";

function Goal({value}: {value: string}) {
  return value.length > 280 || value.split("\n").length > 4
    ? <details><summary>{[...value].slice(0, 100).join("")}… Показать полностью</summary><p dir="auto">{value}</p></details>
    : <p dir="auto">{value}</p>;
}

function Confirmation({receipt, view}: {receipt: IntentReceipt; view: IntentView}) {
  const latest = view.receipt?.commandId === receipt.commandId ? view.receipt : null;
  const current = receipt.status === "accepted" ? latest ?? receipt : receipt;
  return <p className="intent-notice" role="status">{receiptNote(current, view)}</p>;
}

export function ProcessIntentPanel({view, input, problem, busy, refresh, onChange, canOpenProcesses, processId}: {
  canOpenProcesses: boolean; processId?: string; view?: IntentView; input: string; problem?: string; busy: boolean; refresh: (prompt?: boolean) => void; onChange?: () => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [receipt, setReceipt] = useState<IntentReceipt | null>(null);
  const [uncertain, setUncertain] = useState<IntentCommand | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const opener = useRef<IntentChange["kind"] | null>(null);
  const focusAfter = useRef<"button" | "title" | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (!focusAfter.current || sending) return;
    const previous = title.current?.closest("section")?.querySelector<HTMLButtonElement>(
      `button[data-intent-action="${opener.current}"]`);
    if (focusAfter.current === "button" && previous?.isConnected && !previous.disabled) previous.focus();
    else title.current?.focus();
    focusAfter.current = null;
  }, [draft, sending, uncertain]);

  // A newer head can hide either an applied or a superseded resume. Only
  // the original receipt distinguishes these outcomes.
  const pending = receipt?.status === "accepted" ? receipt : null;
  const waitingForDecision = pending && view && view.revision > pending.revision!;
  const instanceId = view?.instanceId, projectId = view?.projectId;
  useEffect(() => {
    if (!pending || !waitingForDecision || !instanceId || !projectId) return;
    const controller = new AbortController();
    const command = {version: 1, kind: "resume", stageId: pending.stageId,
      expectedRevision: pending.expectedRevision, commandId: pending.commandId} as const;
    let timer: number | undefined;
    async function verify() {
      try {
        const decision = await api.processIntentReceipt({instanceId: instanceId!, projectId: projectId!}, command, controller.signal);
        if (controller.signal.aborted) return;
        if (decision.status !== "accepted") {
          setReceipt(current => current?.commandId === command.commandId ? decision : current);
          return;
        }
      } catch {
        // A failed lookup cannot attest that a worker received this revision.
      }
      if (!controller.signal.aborted) timer = window.setTimeout(verify, 7000);
    }
    void verify();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [pending, waitingForDecision, instanceId, projectId]);
  useEffect(() => { if (view) setChecking(false); }, [view]);

  async function execute(target: IntentView, command: IntentCommand, lookup = false) {
    if (request.current || busy || problem || target.stageId !== command.stageId) return;
    const controller = new AbortController();
    request.current = controller;
    setSending(true);
    setError("");
    try {
      const result = await (lookup ? api.processIntentReceipt : api.sendProcessIntent)(target, command, controller.signal);
      if (controller.signal.aborted) return;
      setReceipt(result);
      setUncertain(null);
      if (result.status === "accepted" || result.status === "applied") {
        focusAfter.current = "title";
        setDraft(null);
        onChange?.();
      }
      refresh();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (lookup || !(cause instanceof ApiError) || ![400, 401, 403, 404, 409, 413].includes(cause.status)) {
        setUncertain(command);
        setDraft(null);
        setError(lookup && cause instanceof ApiError && cause.status === 404
          ? "Квитанции пока нет. Можно повторить ту же команду."
          : "Нет подтверждения. Проверьте команду перед повторной отправкой.");
      } else {
        setError(cause.status === 409 ? "Команда не совпала с журналом. Обновите состояние и проверьте задание."
          : cause.status === 400 || cause.status === 413 ? "Проверьте поля команды."
          : "Нет доступа к изменению этапа. Проверьте права и выбранный проект.");
      }
      refresh();
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setSending(false);
    }
  }
  const retry = problem && <div className="intent-problem">
    <p role="alert">{problem}</p>
    <button className="button button--secondary" type="button" onClick={() => refresh(true)}>Проверить ещё раз</button>
  </div>;
  if (!view) return retry ? <div className="intent-panel">{retry}</div> : null;
  const {progress, guidance, question, obstacle} = view;
  const warning = obstacle && (intentUnavailable[obstacle] ?? "Изменения сейчас недоступны.");
  if (!progress && !uncertain) {
    if (obstacle === "unsupported" || obstacle === "terminal" || !warning) return null;
    return <section className="intent-panel" aria-label="Доступность управления">
      {retry}
      <p>{warning}</p>
      {obstacle === "restart_required" && <>
        <p>Сверьте выполненные действия с получателем. После завершения запуска {canOpenProcesses && processId
          ? <>откройте <a href={processExecutionLink(processId, view.instanceId)}>«Процессы»</a> и выберите «Повторить» у этого экземпляра.</>
          : <>передайте номер экземпляра проектировщику или администратору для безопасного повтора.</>}
          {" "}Будет создан отдельный запуск с проверкой сохранённых действий.</p>
        <p>Номер экземпляра <code>{view.instanceId}</code></p>
      </>}
    </section>;
  }
  const actions = intentActions(view).filter(kind => !problem || kind !== "cancel");
  const disabled = busy || sending || checking || Boolean(problem) || (receipt?.revision ?? 0) > view.revision;
  const open = (kind: IntentChange["kind"]) => {
    opener.current = kind;
    setReceipt(null);
    setError("");
    setDraft({kind, base: view});
  };
  const close = () => {
    focusAfter.current = "button";
    setDraft(null);
    setError("");
  };
  return (
    <section className="intent-panel" aria-labelledby="intent-title">
      {retry}
      <header>
        <h3 ref={title} tabIndex={-1} id="intent-title">Задание этапа</h3>
        <span>Применена версия {view.appliedRevision}{view.resuming ? " · ожидает выдачи " + view.revision : ""}</span>
      </header>
      <div className="intent-goal">
        <strong>{guidance.goal ? "Текущая цель" : "Исходное задание"}</strong>
        <Goal value={guidance.goal ?? (input.trim() || "Используется инструкция агента.")} />
      </div>
      {!!guidance.clarifications?.length && <details>
        <summary>Уточнения к цели ({guidance.clarifications.length})</summary>
        <dl>{guidance.clarifications.map((pair, index) => <div key={index}>
          <dt dir="auto">{pair.question}</dt><dd dir="auto">{pair.answer}</dd>
        </div>)}</dl>
      </details>}
      {progress && <>
        <div className="intent-progress">
          <span>{progress.kind === "reads" ? "Подтверждено чтений" : "Получено ответов специалистов"} <b>{progress.confirmed}</b></span>
          <span>Лимит <b>{progress.limit}</b></span>
          <span>Попытка <b>{view.attempt} из {view.maxAttempts}</b></span>
          {progress.leased && <span>{progress.issuedRevision === null ? "У исполнителя исходное задание"
            : "У исполнителя версия " + progress.issuedRevision}</span>}
        </div>
        {!warning && <p>{remainingWork(view)}</p>}
      </>}
      {warning && <p className="intent-warning">{warning}</p>}
      {question && <div className="intent-question">
        <strong dir="auto">{question.question}</strong>
        <p dir="auto">{question.reason}</p>
        <p>{view.questionExpired ? "Срок ответа истёк" : "Ответ нужен до"}{" "}
          <time dateTime={new Date(question.expiresAtMs).toISOString()}>{new Date(question.expiresAtMs).toLocaleString("ru-RU")}</time>
        </p>
      </div>}
      {waitingForDecision ? <p role="status">Задание изменилось. Проверяем, успел ли исполнитель получить вашу версию.</p>
        : receipt && <Confirmation receipt={receipt} view={view} />}
      {error && <p role="alert">{error}</p>}
      {sending && <p role="status">Проверяем команду…</p>}
      {uncertain ? <div className="intent-actions">
        <button type="button" disabled={disabled} className="button button--primary"
          onClick={() => void execute(view, uncertain, true)}>Проверить команду</button>
        <button type="button" disabled={disabled} className="button button--secondary"
          onClick={() => void execute(view, uncertain)}>Повторить ту же команду</button>
        <button type="button" disabled={sending} className="button button--secondary" onClick={() => {
          setChecking(true);
          setUncertain(null);
          setError("Исход команды неизвестен. Сверьте состояние и журнал. Команда повторно не отправлена.");
          focusAfter.current = "title";
          refresh();
        }}>Вернуться без повтора</button>
      </div> : draft ? <IntentEditor draft={draft} view={view} disabled={disabled}
        close={close} send={command => void execute(view, command)} />
        : <div className="intent-actions">
          {(["answer", "resume", "pause", "steer", "ask", "cancel"] as const).filter(kind => actions.includes(kind)).map(kind =>
            <button type="button" key={kind} data-intent-action={kind} disabled={disabled} onClick={() => open(kind)}
              className={"button button--" + (kind === "cancel" ? "danger" : ["answer", "resume"].includes(kind) ? "primary" : "secondary")}>
              {kind === "pause" && view.mode === "waiting" ? "Снять вопрос" : actionName[kind]}
            </button>)}
        </div>}
    </section>
  );
}
