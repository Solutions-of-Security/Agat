import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import { isDocumentReportVersion, reportPackRequest, type ProcessPackInstallation, type ProcessPackPreview } from "../processPacks";
import { emptyReportTable, trialReport, unchangedReportFields } from "../reportSetup";
import { tableFields, tableOperations, type ReportTable } from "../reportTable";
import { reportTaskInput, requestUuid, sameInstallation, verifiedReportReceipt } from "../reportTasks";
import { forgetReportRequest, type ReportObservation } from "../reportUsage";
import { scenarioStartAllowed, type ScenarioPreflight } from "../scenarioPreflight";
import type { ReportDecisionRecord } from "../types";

type Mode = "now" | "queue";
type Props = {
  installation: ProcessPackInstallation;
  example?: ProcessPackPreview["example"];
  onExamplePreview?: (preview: ProcessPackPreview) => void;
  onRejected: (result: ScenarioPreflight) => void;
  onPackChanged: () => void;
  onSubmitting?: (submitting: boolean) => void;
  preflight: ScenarioPreflight | null;
  onRun: (runId: string) => void | Promise<void>;
  previous?: ReportDecisionRecord;
  disabled?: boolean;
  tracked?: boolean;
  observation?: ReportObservation;
  onDraftChange?: (hasDraft: boolean) => void;
};

type PendingDelivery = { requestId: string; submissionId?: string; prior?: string[]; expectedExample?: "requests-csv.v1" };
function readPending(key: string): PendingDelivery | null {
  try {
    // Older versions allocated a unique request UUID at submit time.
    const parts = sessionStorage.getItem(key)?.split(":");
    if (!parts?.[0] || parts.length > 3 || !requestUuid.test(parts[0])) return null;
    const ids = parts[1]?.split(",") ?? [];
    if (ids.some(value => !requestUuid.test(value))) return null;
    if (parts.length === 3 && parts[2] !== "requests-csv.v1") return null;
    return { requestId: parts[0], submissionId: ids[0], prior: ids.slice(1),
      expectedExample: parts[2] === "requests-csv.v1" ? parts[2] : undefined };
  } catch { return null; }
}
function storePending(key: string, delivery: PendingDelivery) {
  const ids = delivery.submissionId ? ":" + [delivery.submissionId, ...delivery.prior ?? []].join(",") : "";
  try { sessionStorage.setItem(key, delivery.requestId + ids + (delivery.expectedExample ? ":" + delivery.expectedExample : "")); }
  catch { /* The mounted form also retains both IDs in memory. */ }
}
function clearPending(key: string, requestId: string) {
  try { if (readPending(key)?.requestId === requestId) sessionStorage.removeItem(key); }
  catch { /* Storage is optional. */ }
}

const operationHints = {
  percent_change: "Насколько изменился показатель во втором периоде относительно первого. Первое значение должно отличаться от нуля.",
  percentage_points: "Из второй доли вычитается первая, разница умножается на 100. В таблице нужны доли от 0 до 1.",
  sum: "Значения двух периодов складываются.",
  difference: "Из значения за первый период вычитается значение за второй.",
  ratio: "Значение за первый период делится на значение за второй. Второе значение должно отличаться от нуля.",
};

function ReportTableFields({ table, onChange, disabled }: { table: ReportTable; onChange: (value: ReportTable) => void; disabled: boolean }) {
  return <fieldset className="report-table-fields" disabled={disabled}>
    <legend>Сравнение по таблице</legend>
    <p>Для CSV оставьте «CSV», для XLSX укажите имя листа. Скопируйте заголовки из первой строки, а группу и периоды из ячеек.</p>
    <div>
      {(Object.keys(tableFields) as (keyof typeof tableFields)[]).map(field => {
        const [name, example] = tableFields[field];
        return <label className="field" key={field}><span>{name}</span>
          <input value={table[field]} placeholder={example} required onChange={event => onChange({ ...table, [field]: event.target.value })} />
        </label>;
      })}
      <label className="field"><span>Операция</span>
        <select aria-label="Операция" value={table.operation} onChange={event => onChange({ ...table, operation: event.target.value as ReportTable["operation"] })}>
          {Object.entries(tableOperations).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
        </select>
      </label>
    </div>
    <p>{operationHints[table.operation]}</p>
    <p>Для каждого периода нужна одна строка по группе во всех выбранных таблицах. Координатор проверит до 64 файлов и до 4 млн символов извлечённого текста. При превышении лимита отчёт будет остановлен.</p>
  </fieldset>;
}

// Mount a distinct form for each installation and decision. Never persist the request text.
export function ReportTaskForm({ installation, example, onExamplePreview, onRejected, onPackChanged, onSubmitting, preflight, previous, disabled, tracked = true, onRun, observation, onDraftChange }: Props) {
  const { processId } = installation;
  const [project] = useState(activeProjectId);
  const key = `agat.pending-report.v1:${project}:${processId}:${previous?.id ?? "new"}`;
  const [question, setQuestion] = useState("");
  const [period, setPeriod] = useState("");
  const [requirements, setRequirements] = useState("");
  const [sourceTerms, setSourceTerms] = useState("");
  const [table, setTable] = useState<ReportTable>(emptyReportTable);
  // The receipt belongs to the installation even while another version is active.
  const [pending, setPending] = useState(() => readPending(key));
  const [draftTracked, setDraftTracked] = useState<boolean | null>(null);
  const [usedExample, setUsedExample] = useState(() => pending?.expectedExample === "requests-csv.v1" && installation.version === 4 && !previous);
  const focusExample = useRef(false);
  const questionField = useRef<HTMLTextAreaElement>(null);
  const exampleCheck = useRef<AbortController | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [rejectedPreview, setRejectedPreview] = useState<ScenarioPreflight | null>(null);
  const [blockedAttempt, setBlockedAttempt] = useState<ScenarioPreflight | null>(null);
  useEffect(() => () => exampleCheck.current?.abort(), [preflight, example, disabled, project]);
  useEffect(() => {
    if (focusExample.current && !verifying) {
      focusExample.current = false;
      questionField.current?.focus();
    }
  }, [verifying]);
  const [mode, setMode] = useState<Mode>("now");
  const requestId = pending?.requestId ?? null;
  const [checking, setChecking] = useState(Boolean(requestId));
  const [uncertain, setUncertain] = useState(false);
  const [earlierReceipt, setEarlierReceipt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const live = useRef(true);
  const request = reportPackRequest(question, installation.version === 4 ? table : period, requirements, installation.version === 3 ? sourceTerms : "");
  const rework = previous?.decision === "rework_requested";
  const usage = tracked && !rework ? observation : undefined;
  const [resetDraft, setResetDraft] = useState(false);
  const frozen = disabled || busy || checking || uncertain || !!runId || verifying;
  const refreshRequired = Boolean(preflight && rejectedPreview === preflight);
  const matchesExample = installation.version === 4 && example === "requests-csv.v1";
  const sourceChanged = usedExample && !matchesExample;
  const restoringExample = usedExample && pending?.expectedExample === "requests-csv.v1" && !checking && !uncertain;
  const untouched = unchangedReportFields(question, requirements, table);
  const hasDraft = !runId && (!untouched || Boolean(period || sourceTerms));
  const needsActive = !tracked && (Boolean(requestId) || usedExample);
  const changedScope = !needsActive && hasDraft && draftTracked !== null && draftTracked !== tracked;
  const ready = !frozen && !sourceChanged && !refreshRequired && !needsActive && !changedScope
    && request.input && scenarioStartAllowed(preflight, mode);
  const submitting = busy || verifying || checking;
  useLayoutEffect(() => {
    onSubmitting?.(submitting);
    return () => onSubmitting?.(false);
  }, [submitting, onSubmitting]);
  useLayoutEffect(() => {
    onDraftChange?.(hasDraft || (!runId && mode !== "now"));
    return () => onDraftChange?.(false);
  }, [hasDraft, mode, runId, onDraftChange]);
  const offerExample = matchesExample && !refreshRequired && tracked && !previous && !runId
    && ((!usedExample && !requestId) || restoringExample)
    && untouched;

  async function fillExample() {
    if (!offerExample || frozen || !preflight || project !== activeProjectId() || exampleCheck.current) return;
    const controller = new AbortController();
    exampleCheck.current = controller;
    setVerifying(true);
    try {
      const usageRequestId = usage?.started() ? await usage.ensure() : undefined;
      if (controller.signal.aborted || project !== activeProjectId()) return;
      const current = await api.previewProcessPack(installation.packId, {version: 4, manifestSha256: installation.manifestSha256,
        model: installation.model, knowledgeCollectionIds: installation.knowledgeCollectionIds, usageRequestId}, controller.signal);
      if (controller.signal.aborted || project !== activeProjectId()) return;
      if (current.example !== "requests-csv.v1" || !sameInstallation(installation, current.installation)
        || !sameInstallation(installation, current.activeInstallation)) {
        setRejectedPreview(preflight);
        return;
      }
      onExamplePreview?.(current);
      beginTask(current.preflight);
      focusExample.current = true;
      setQuestion(trialReport.question);
      setRequirements(trialReport.requirements);
      setTable(trialReport.table);
      setUsedExample(true);
      setDraftTracked(true);
    } catch {
      if (!controller.signal.aborted) setRejectedPreview(preflight);
    } finally {
      exampleCheck.current = null;
      if (live.current) setVerifying(false);
    }
  }

  function beginTask(snapshot = preflight, acceptedScope = false) {
    if (!usage || usage.started() || frozen || requestId || (changedScope && !acceptedScope) || project !== activeProjectId()) return;
    void usage.ensure().then(id => {
      if (!id || !live.current || !snapshot?.blockers.length || project !== activeProjectId()) return;
      // Ask the coordinator to confirm blockers. Never send client diagnoses.
      return api.previewProcessPack(installation.packId, { version: installation.version, manifestSha256: installation.manifestSha256,
        model: installation.model, knowledgeCollectionIds: installation.knowledgeCollectionIds, usageRequestId: id });
    }).catch(() => {});
  }

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  useEffect(() => {
    if (!checking || !requestId || project !== activeProjectId()) return;
    const controller = new AbortController();
    void api.reportTaskReceipt(processId, requestId, controller.signal).then(({ receipt }) => {
      if (controller.signal.aborted || project !== activeProjectId()) return;
      // A duplicated tab can have the same draft UUID but a different question.
      // A fresh POST with that UUID will compare the entire request server-side.
      const earlier = Boolean(receipt?.submissionId && pending?.prior?.includes(receipt.submissionId));
      if (receipt !== null && receipt.submissionId !== pending?.submissionId && !earlier) {
        setUncertain(false);
        setError("Квитанция относится к другой отправке. Проверьте задание и отправьте его повторно для сверки.");
        return;
      }
      if (receipt !== null) {
        setRunId(verifiedReportReceipt(receipt, previous).runId);
        setEarlierReceipt(earlier);
      }
      setUncertain(false); setError(null);
    }).catch(() => {
      if (!controller.signal.aborted) { setUncertain(true); setError("Не удалось проверить отправку. Повторите проверку."); }
    }).finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [checking, requestId, pending, processId, previous, project]);

  function finishRequest(uuid: string) {
    clearPending(key, uuid);
    if (usage) usage.finish(uuid);
    else forgetReportRequest(project, installation.manifestSha256, previous?.id, uuid);
  }

  async function open(id: string, uuid: string | null) {
    if (!live.current || project !== activeProjectId()) return;
    setRunId(id); setError(null);
    try {
      await onRun(id);
      if (uuid) finishRequest(uuid);
    } catch {
      if (live.current) setError("Задание отправлено. Не удалось открыть запуск.");
    }
  }

  async function start() {
    if (!ready || !request.input || locked.current || project !== activeProjectId()) return;
    locked.current = true; setBusy(true); setError(null); setBlockedAttempt(null);
    let uuid: string | null = null;
    try {
      if (!tracked) {
        const instance = await api.startProcess(processId, { input: request.input, version: installation.processVersion,
          knowledgeCollectionIds: installation.knowledgeCollectionIds, startMode: mode, resultDestination: "history", priority: 50, artifactPath: "" });
        // Detach this measured draft only after the history run has been created.
        // A draft read from another form and never started here is left intact.
        if (observation?.started()) observation.discard();
        await open(instance.runId, null);
        return;
      }
      uuid = requestId ?? await usage?.ensure() ?? crypto.randomUUID();
      if (!live.current || project !== activeProjectId()) return;
      const payload = reportTaskInput(installation, request.input, mode, uuid, previous);
      const delivery: PendingDelivery = { requestId: uuid, submissionId: crypto.randomUUID() };
      if (usedExample) delivery.expectedExample = "requests-csv.v1";
      // Keep earlier delivery IDs local. Any one of the requests with a lost
      // response could commit first, including after a page reload.
      const local = pending?.submissionId
        ? {...delivery, prior: [pending.submissionId, ...pending.prior ?? []]} : delivery;
      storePending(key, local); setPending(local);
      const receipt = verifiedReportReceipt(await api.startReportTask(processId, { ...payload, ...delivery }), previous);
      await open(receipt.runId, uuid);
    } catch (cause) {
      if (!live.current) return;
      if (uuid && cause instanceof ApiError && cause.code === "idempotency_conflict") {
        finishRequest(uuid); setPending(null); setUncertain(false);
        setError("Этот номер уже использован для другого задания. Проверьте введённые данные и отправьте задание ещё раз с новым номером.");
        return;
      }
      const rejected = cause instanceof ApiError && cause.status >= 400 && cause.status < 500 && cause.status !== 408;
      if (uuid && !rejected) {
        setUncertain(true);
        setError("Нет подтверждения отправки. Проверьте, создан ли запуск.");
      } else {
        // A rejected retry says nothing about a previous POST which may still
        // commit after a receipt check returned null. Restore its delivery ID.
        if (pending && uuid) { storePending(key, pending); setPending(pending); }
        else if (uuid) { clearPending(key, uuid); setPending(null); }
        if (cause instanceof ApiError && cause.status === 409 && cause.code === "pack_changed") {
          onPackChanged();
        } else if (cause instanceof ApiError && cause.status === 409 && cause.preflight) {
          onRejected(cause.preflight);
          setBlockedAttempt(cause.preflight);
        } else if (usedExample && cause instanceof ApiError && cause.code === "report_example_changed") setRejectedPreview(preflight);
        else setError(cause instanceof Error ? cause.message : "Не удалось запустить отчёт");
      }
    } finally {
      locked.current = false;
      if (live.current) setBusy(false);
    }
  }

  if (installation.packId !== "internal-report" || !isDocumentReportVersion(installation.version)) {
    return <p role="alert">Для этой версии отчёта обновите приложение.</p>;
  }
  return <section className={installation.version === 4 ? "process-pack__request process-pack__request--table" : "process-pack__request"}
    aria-label="Задание для отчёта" aria-busy={submitting} onChangeCapture={() => {
      if (!hasDraft) setDraftTracked(tracked);
      beginTask();
    }}>
    <h4>{rework ? "Исправление отчёта" : previous ? "Новый отчёт по этим документам" : "Задача по своим документам"}</h4>
    {usage ? <small className="muted">В проекте учитываются начало задачи, запуск, открытие отчёта и решение. Текст задания и документа в эти события не входит.</small> : null}
    {usage?.hasDraft() && !resetDraft && !requestId && !runId ? <div>
      <p>В этой вкладке уже начали задачу. Продолжите её или используйте введённые данные для новой.</p>
      <button type="button" className="button button--secondary" disabled={frozen}
        onClick={() => { usage.discard(); setResetDraft(true); beginTask(); }}>Начать как новую задачу</button>
    </div> : null}
    {!tracked && !needsActive && !runId ? <p>Выбрана неактивная версия. Запуск будет сохранён в истории, но не попадёт в показатели пилота.</p> : null}
    {previous ? <p>{rework ? "Новая попытка по той же задаче." : "В пилоте появится новая задача."} Впишите задание. Предыдущий отчёт и комментарий останутся в истории.</p> : null}
    {checking ? <p role="status">Проверяем отправку…</p> : null}
    {!disabled && preflight && blockedAttempt === preflight ? <p className="form-error" role="alert">Готовность изменилась. Проверьте причины выше. Поля останутся заполненными до закрытия формы.</p> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    {runId ? <div><p role="status">{earlierReceipt
      ? "Сервер подтвердил более раннюю отправку. Проверьте исходное задание в запуске."
      : "Задание уже отправлено."}</p>
      <button type="button" className="button" disabled={busy} onClick={() => void open(runId, requestId)}>Открыть запуск</button></div> : <>
      {needsActive && !checking && !uncertain ? <p role="alert">
        Верните v{installation.version} в качестве активной версии. {requestId
          ? "Нужно проверить прежнюю отправку. Повтор вне пилота может создать дубликат."
          : "Для учебного задания нужна проверка исходной таблицы при запуске."}
      </p> : null}
      {changedScope && !checking && !uncertain ? <div className="report-example">
        <p role="alert">Активная версия изменилась. Задание осталось в форме v{installation.version}. {tracked
          ? "При запуске оно попадёт в показатели пилота." : "При запуске оно останется только в истории."}</p>
        <button type="button" className="button button--secondary" disabled={frozen || !preflight}
          onClick={() => { setDraftTracked(tracked); if (tracked) beginTask(preflight, true); }}>{tracked ? "Продолжить в пилоте" : "Продолжить вне пилота"}</button>
      </div> : null}
      {requestId && !needsActive && !checking && !busy && !uncertain && !error ? <p role="status">Сервер пока не подтвердил запуск. Проверьте задание и отправьте его повторно с тем же номером запроса.</p> : null}
      {refreshRequired && <p role="alert" className="form-error">Учебная таблица изменилась или недоступна. Нажмите «Проверить снова» в блоке готовности.</p>}
      {offerExample && <div className="report-example">
        <p>На последней проверке в коллекции была только учебная таблица. Заполните вопрос и параметры сравнения за январь и февраль. Проверьте их перед запуском.</p>
        <button type="button" className="button button--secondary" disabled={frozen || !preflight} onClick={() => void fillExample()}>{verifying ? "Проверяем таблицу…" : restoringExample ? "Восстановить пример" : "Заполнить пример"}</button>
      </div>}
      {usedExample && !needsActive && !offerExample && preflight && !disabled && !refreshRequired && !checking && !uncertain && (sourceChanged ? <div className="report-example">
        <p role="alert">Состав или готовность источников изменились. Проверьте документы и задание перед запуском.</p>
        <button type="button" className="button button--secondary" disabled={frozen} onClick={() => setUsedExample(false)}>Продолжить со своими данными</button>
      </div> : <p role="status">Поля заполнены по учебной таблице. Можно изменить их перед запуском.</p>)}
      <label className="field"><span>Вопрос для отчёта</span><textarea ref={questionField} aria-label="Вопрос для отчёта" value={question} maxLength={8000} rows={3} disabled={frozen} onChange={event => setQuestion(event.target.value)} /></label>
      {installation.version === 4 ? <ReportTableFields table={table} onChange={setTable} disabled={frozen} />
        : <label className="field"><span>Период документов</span><input value={period} maxLength={160} disabled={frozen} onChange={event => setPeriod(event.target.value)} /></label>}
      {installation.version === 3 ? <label className="field"><span>Метки в источнике</span>
        <textarea aria-label="Метки в источнике" value={sourceTerms} rows={2} disabled={frozen}
          placeholder="Например, Бухгалтерия" onChange={event => setSourceTerms(event.target.value)} />
        <small>Необязательно. Для отчёта по отделу или региону укажите точные названия из документа, каждое с новой строки.
          Все метки должны встречаться в каждом цитируемом фрагменте.</small>
      </label> : null}
      <label className="field"><span>Требования к отчёту</span><textarea aria-label="Требования к отчёту" value={requirements} rows={3} disabled={frozen} onChange={event => setRequirements(event.target.value)} /><small>Необязательно. До 20 требований, каждое с новой строки.</small></label>
      {request.error && !checking && !uncertain ? <p className="muted" role="status">{request.error}</p> : null}
      <div className="dialog-actions"><label className="field"><span>Режим запуска отчёта</span><select value={mode} disabled={frozen} onChange={event => setMode(event.target.value as Mode)}>
        <option value="now">Выполнить сейчас</option><option value="queue">Ожидать готовности в очереди</option></select></label>
        {requestId && !busy ? <button type="button" className="button" disabled={checking || verifying}
          onClick={() => { setChecking(true); setError(null); }}>Проверить отправку</button> : null}
        {!uncertain && <button type="button" className="button button--primary" disabled={!ready} onClick={() => void start()}>
            {busy ? "Отправляем…" : mode === "queue" ? (tracked || needsActive ? "Поставить отчёт в очередь" : "Поставить отчёт в очередь вне пилота") : rework ? "Запустить исправление" : tracked ? "Запустить отчёт" : "Запустить вне пилота"}</button>}
      </div>
    </>}
  </section>;
}
