import { useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import type { ActionReceipt, ActionReconciliation } from "../types";

interface Props {
  item: {id: string; label: string; kind: "http" | "mcp" | "compensation"; receipt: ActionReceipt | null};
  projectId: string;
  runId: string;
  saved: (receipt: ActionReceipt) => void;
  refresh: () => void;
  refreshDisabled: boolean;
  savingChanged: (started: boolean) => void;
}

const evidenceNames = {target_log: "Журнал целевой системы", system_owner: "Подтверждение владельца системы"};

export function ActionReconciliationForm({item, projectId, runId, saved, refresh, refreshDisabled, savingChanged}: Props) {
  const http = item.kind !== "mcp";
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<ActionReconciliation["outcome"] | "">("");
  const [evidence, setEvidence] = useState<ActionReconciliation["evidence"] | "">("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const result = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const form = useRef<HTMLFormElement | null>(null);
  const focusResult = useRef(false);
  const focusTrigger = useRef(false);
  useLayoutEffect(() => {
    if (open) form.current?.scrollIntoView({block: "center", behavior: "instant"});
    if (!open && focusTrigger.current) {
      focusTrigger.current = false;
      trigger.current?.focus();
    }
  }, [open]);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (item.receipt && focusResult.current) {
      focusResult.current = false;
      if (document.activeElement === document.body) result.current?.focus();
    }
  }, [item.receipt]);

  async function record() {
    if (!outcome || !evidence || error || request.current || projectId !== activeProjectId()) return;
    const controller = new AbortController();
    request.current = controller;
    const current = () => !controller.signal.aborted && activeProjectId() === projectId;
    setBusy(true);
    savingChanged(true);
    try {
      const reconcile = http ? api.reconcileHttpAction : api.reconcileMcpCall;
      const receipt = await reconcile(runId, item.id, {outcome, evidence}, controller.signal);
      if (!current()) return;
      focusResult.current = true;
      saved(receipt);
    } catch (reason) {
      if (!current()) return;
      setError(reason instanceof ApiError && reason.status === 409
        ? "Статус изменился или сверка уже сохранена. Обновите запись."
        : reason instanceof ApiError && [401, 403].includes(reason.status)
          ? "Нет доступа к сверке. Проверьте полномочия оператора."
          : "Сохранение не подтверждено. Проверьте запись перед следующей попыткой.");
    } finally {
      savingChanged(false);
      request.current = null;
      if (current()) setBusy(false);
    }
  }

  if (item.receipt) {
    const {outcome, evidence, actor, recordedAt} = item.receipt;
    return <div className="run-mcp__receipt" tabIndex={-1} role="status" ref={result}>
      <strong>{http
        ? (outcome === "applied" ? "Оператор подтвердил выполнение операции" : "Оператор подтвердил, что операция не выполнена")
        : (outcome === "applied" ? "Запись подтверждена" : "Подтверждено отсутствие записи")}</strong>
      <span>{evidenceNames[evidence]} · {actor} · <time dateTime={recordedAt}>{new Date(recordedAt).toLocaleString("ru-RU", {timeZone: "UTC"})} UTC</time></span>
    </div>;
  }

  if (!open) return <button type="button" className="button button--secondary run-mcp__check" ref={trigger}
    aria-label={"Сверить результат " + item.label} onClick={() => setOpen(true)}>Сверить результат</button>;

  return <form ref={form} className="run-mcp__check" aria-label={"Сверка " + item.label} onSubmit={event => { event.preventDefault(); void record(); }}>
    {http ? <p>{item.kind === "compensation" ? "Сверяете обратную операцию" : "Сверяете исходную операцию"}. Проверьте все попытки в целевой системе.</p> : null}
    <p>Сохраните только подтверждённый результат. Если операция ещё может завершиться, отложите сверку.</p>
    <label>Результат в целевой системе
      <select autoFocus required disabled={busy || !!error} value={outcome} onChange={event => setOutcome(event.target.value as typeof outcome)}>
        <option value="">Выберите результат</option>
        <option value="applied">{http ? "Операция выполнена" : "Запись выполнена"}</option>
        <option value="not_applied">{http ? "Операция не выполнена" : "Запись не выполнена"}</option>
      </select>
    </label>
    <label>Основание
      <select required disabled={busy || !!error} value={evidence} onChange={event => setEvidence(event.target.value as typeof evidence)}>
        <option value="">Выберите источник</option>
        <option value="target_log">{evidenceNames.target_log}</option>
        <option value="system_owner">{evidenceNames.system_owner}</option>
      </select>
    </label>
    <p>Сверку нельзя изменить. Агат сохранит решение в журнале без повторной отправки команды.</p>
    {error ? <p role="alert">{error}</p> : null}
    <div>
      {error ? <button type="button" className="button button--secondary" disabled={refreshDisabled} onClick={refresh}>Проверить запись</button>
        : <button type="submit" disabled={busy || !outcome || !evidence} className="button button--primary">{busy ? "Сохраняем…" : "Сохранить сверку"}</button>}
      {!error ? <button type="button" disabled={busy} className="button button--secondary" onClick={() => {
        focusTrigger.current = true;
        setOutcome(""); setEvidence(""); setOpen(false);
      }}>Отложить</button> : null}
    </div>
  </form>;
}
