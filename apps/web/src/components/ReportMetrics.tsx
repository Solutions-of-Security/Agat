import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { pilotRate, type ReportTaskMetrics } from "../reportTasks";
import { ReportUsage } from "./ReportUsage";

function Metrics({ data }: { data: ReportTaskMetrics }) {
  const duration = data.p95CompletedMs === null ? "Нет данных"
    : (data.p95CompletedMs / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + " с";
  const returnNote = !data.newTasks ? "Для оценки возврата нужны первые принятые задачи."
    : !data.knownParticipants ? "Для оценки возврата нужны личные учётные записи и ключ пилота."
    : !data.participantsWithAcceptance ? "Оценка возврата начнётся после первого принятия отчёта участником."
    : "Возврат за 7 дней пока нельзя оценить. Нужна полная неделя наблюдения за участниками.";
  const summary = [
    ["Задачи", data.tasks], ["Попытки", data.attempts], ["С исправлениями", data.tasksWithRework],
    ["В работе и очереди", data.inProgress], ["Ждут согласования", data.awaitingApproval], ["Ждут решения", data.awaitingReview],
    ["Принято из проверенных", `${data.accepted} из ${data.reviewed}`], ["Доля принятых", pilotRate(data.acceptanceRate)],
    ["Время до завершения, p95", duration],
  ] as const;
  return <>
    <dl className="report-metrics__summary">{summary.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <p>Попыток с ошибкой — {data.failedAttempts}, отменено — {data.cancelledAttempts}, без истории — {data.missingAttempts}.</p>
    <p>{data.returnRate7d === null ? returnNote
      : `За 7 дней вернулись ${data.returned7d} из ${data.eligible7d} участников (${pilotRate(data.returnRate7d)}).`}</p>
    <small>По состоянию на {new Date(data.asOf).toLocaleString("ru-RU")}. Статус задачи определяется по последней попытке. Учтены только запуски пилота в этом процессе.</small>
  </>;
}

export function ReportMetrics({ processId }: { processId: string }) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<ReportTaskMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setData(null); setError(null);
    void api.reportTaskMetrics(processId, controller.signal).then(value => {
      if (value.scope !== "report_tasks_only") throw new Error("Не удалось проверить область расчёта показателей");
      if (!controller.signal.aborted) setData(value);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось загрузить показатели");
    });
    return () => controller.abort();
  }, [open, attempt, processId]);
  return <><details className="report-metrics" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Показатели пилота</summary>
    {error ? <p role="alert">{error}</p> : data ? <Metrics data={data} /> : <p role="status">Загружаем показатели…</p>}
    <button className="button button--secondary" type="button" disabled={!error && !data} onClick={() => setAttempt(n => n + 1)}>Обновить показатели</button>
  </details><ReportUsage /></>;
}
