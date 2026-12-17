import React, { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import { isDocumentReportVersion, reportPackRequest, type ProcessPackInstallation } from "../processPacks";
import { tableFields, tableOperations, type ReportTable } from "../reportTable";
import { reportTaskInput, requestUuid, verifiedReportReceipt } from "../reportTasks";
import { forgetReportRequest, type ReportObservation } from "../reportUsage";
import { scenarioStartAllowed, type ScenarioPreflight } from "../scenarioPreflight";
import type { ReportDecisionRecord } from "../types";

type Mode = "now" | "queue";
type Props = {
  installation: ProcessPackInstallation;
  preflight: ScenarioPreflight | null;
  onRun: (runId: string) => void | Promise<void>;
  previous?: ReportDecisionRecord;
  disabled?: boolean;
  tracked?: boolean;
  observation?: ReportObservation;
};

type PendingDelivery = { requestId: string; submissionId?: string };
function readPending(key: string): PendingDelivery | null {
  try {
    // Older versions allocated a unique request UUID at submit time.
    const parts = sessionStorage.getItem(key)?.split(":");
    if (!parts || parts.length > 2 || !parts.every(value => requestUuid.test(value))) return null;
    return { requestId: parts[0]!, submissionId: parts[1] };
  } catch { return null; }
}
function storePending(key: string, delivery: PendingDelivery) {
  try { sessionStorage.setItem(key, delivery.requestId + ":" + delivery.submissionId); }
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
export function ReportTaskForm({ installation, preflight, previous, disabled, tracked = true, onRun, observation }: Props) {
  const { processId } = installation;
  const [project] = useState(activeProjectId);
  const key = `agat.pending-report.v1:${project}:${processId}:${previous?.id ?? "new"}`;
  const [question, setQuestion] = useState("");
  const [period, setPeriod] = useState("");
  const [requirements, setRequirements] = useState("");
  const [sourceTerms, setSourceTerms] = useState("");
  const [table, setTable] = useState<ReportTable>({ sheet: "CSV", groupColumn: "", group: "", periodColumn: "",
    firstPeriod: "", secondPeriod: "", valueColumn: "", operation: "percent_change" });
  const [mode, setMode] = useState<Mode>("now");
  const [pending, setPending] = useState(() => tracked ? readPending(key) : null);
  const requestId = pending?.requestId ?? null;
  const [checking, setChecking] = useState(Boolean(requestId));
  const [uncertain, setUncertain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const live = useRef(true);
  const request = reportPackRequest(question, installation.version === 4 ? table : period, requirements, installation.version === 3 ? sourceTerms : "");
  const rework = previous?.decision === "rework_requested";
  const usage = tracked && !rework ? observation : undefined;
  const [resetDraft, setResetDraft] = useState(false);
  const frozen = disabled || busy || checking || uncertain || !!runId;
  const ready = !frozen && request.input && scenarioStartAllowed(preflight, mode);

  function beginTask() {
    if (!usage || usage.started() || frozen || requestId || project !== activeProjectId()) return;
    void usage.ensure().then(id => {
      if (!id || !live.current || !preflight?.blockers.length || project !== activeProjectId()) return;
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
      if (receipt !== null && receipt.submissionId !== pending?.submissionId) {
        setUncertain(false);
        setError("Квитанция относится к другой отправке. Проверьте задание и отправьте его повторно для сверки.");
        return;
      }
      if (receipt !== null) setRunId(verifiedReportReceipt(receipt, previous).runId);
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
    locked.current = true; setBusy(true); setError(null);
    let uuid: string | null = null;
    try {
      if (!tracked) {
        const instance = await api.startProcess(processId, { input: request.input, version: installation.processVersion,
          knowledgeCollectionIds: installation.knowledgeCollectionIds, startMode: mode, resultDestination: "history", priority: 50, artifactPath: "" });
        await open(instance.runId, null);
        return;
      }
      uuid = requestId ?? await usage?.ensure() ?? crypto.randomUUID();
      if (!live.current || project !== activeProjectId()) return;
      const payload = reportTaskInput(installation, request.input, mode, uuid, previous);
      const delivery = { requestId: uuid, submissionId: crypto.randomUUID() };
      storePending(key, delivery); setPending(delivery);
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
        if (uuid) { clearPending(key, uuid); setPending(null); }
        setError(cause instanceof Error ? cause.message : "Не удалось запустить отчёт");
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
    aria-label="Задание для отчёта" aria-busy={checking || busy} onChangeCapture={beginTask}>
    <h4>{rework ? "Исправление отчёта" : previous ? "Новый отчёт по этим документам" : "Задача по своим документам"}</h4>
    {usage ? <small className="muted">В проекте учитываются начало задачи, запуск, открытие отчёта и решение. Текст задания и документа в эти события не входит.</small> : null}
    {usage?.hasDraft() && !resetDraft && !requestId && !runId ? <div>
      <p>В этой вкладке уже начали задачу. Продолжите её или используйте введённые данные для новой.</p>
      <button type="button" className="button button--secondary" disabled={frozen}
        onClick={() => { usage.discard(); setResetDraft(true); beginTask(); }}>Начать как новую задачу</button>
    </div> : null}
    {!tracked ? <p>Выбрана неактивная версия. Запуск будет сохранён в истории, но не попадёт в показатели пилота.</p> : null}
    {previous ? <p>{rework ? "Новая попытка по той же задаче." : "В пилоте появится новая задача."} Впишите задание. Предыдущий отчёт и комментарий останутся в истории.</p> : null}
    {checking ? <p role="status">Проверяем отправку…</p> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    {runId ? <div><p role="status">Задание уже отправлено.</p>
      <button type="button" className="button" disabled={busy} onClick={() => void open(runId, requestId)}>Открыть запуск</button></div> : <>
      {requestId && !checking && !busy && !uncertain && !error ? <p role="status">Сервер пока не подтвердил запуск. Проверьте задание и отправьте его повторно с тем же номером запроса.</p> : null}
      <label className="field"><span>Вопрос для отчёта</span><textarea aria-label="Вопрос для отчёта" value={question} maxLength={8000} rows={3} disabled={frozen} onChange={event => setQuestion(event.target.value)} /></label>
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
        {uncertain ? <button type="button" className="button" disabled={checking} onClick={() => { setChecking(true); setError(null); }}>Проверить отправку</button>
          : <button type="button" className="button button--primary" disabled={!ready} onClick={() => void start()}>
            {busy ? "Отправляем…" : mode === "queue" ? "Поставить отчёт в очередь" : rework ? "Запустить исправление" : tracked ? "Запустить отчёт" : "Запустить вне пилота"}</button>}
      </div>
    </>}
  </section>;
}
