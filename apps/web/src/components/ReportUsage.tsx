import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import { localDate, usageFilters, type UsageSummary } from "../reportUsage";
import { matchesUsage } from "../reportVersionMetrics";
import { ReportProjectChanges, ReportVersionMetrics } from "./ReportVersionMetrics";
import { pilotRate } from "../reportTasks";

const samples = { test: "Тестовые задачи", demo: "Демонстрация", unclassified: "Без категории", real: "Участники пилота" };
const counts = (n: number, total: number, rate: number | null) => total ? `${n} из ${total} · ${pilotRate(rate)}` : "Нет данных";
const duration = (ms: number | null) => {
  if (ms === null) return "Нет данных";
  const [scale, unit]: [number, string] = ms < 1000 ? [1, "мс"] : ms < 60_000 ? [1000, "с"] : ms < 3_600_000 ? [60_000, "мин"] : [3_600_000, "ч"];
  return (ms / scale).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + " " + unit;
};

function Totals({ data }: { data: UsageSummary }) {
  const { funnel, participants, tasks, timing, coverage, window } = data;
  const cards = [
    ["Начато задач", funnel.started], ["Отправлено", funnel.submitted], ["Завершено", funnel.completed],
    ["Открыто", funnel.opened], ["Проверено", funnel.reviewed], ["Принято", funnel.accepted],
  ] as const;
  const times = [["До первого принятия", timing.firstAcceptedMs], ["От отправки до завершения", timing.submittedToCompletedMs],
    ["От открытия до решения", timing.openedToDecisionMs]] as const;
  return <section className="report-usage__totals" aria-label="Результаты наблюдения">
    <p><strong>{samples[window.sample]}</strong> · {new Date(window.asOf).toLocaleString("ru-RU")} · {window.timeZone}</p>
    {!funnel.started ? <p role="status">В этой выборке за выбранные дни нет начатых задач. Проверьте период и настройки сбора событий.</p> : <>
      <dl className="report-metrics__summary">{cards.map(([label, n]) => <div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}</dl>
      <p>Попыток запуска — {data.attempts}. Задач с установкой пакета — {funnel.installed}, с блокировкой при проверке — {funnel.blocked},
        без отправки — {tasks.notSubmitted}.</p>
      <p>В работе — {tasks.inProgress}, отменено — {tasks.cancelled}, с ошибкой — {tasks.failed}. Ждут проверки — {tasks.unreviewed},
        требуют правок — {tasks.reworkRequested}, отклонено — {tasks.rejected}. Прошли через доработку — {tasks.everReworked}.</p>
      <ReportVersionMetrics report={data.packOutcomes} duration={duration} />
      <h4>Принятие и возврат</h4>
      <dl className="report-usage__rows">
        <div><dt>Принято из проверенных</dt><dd>{pilotRate(data.acceptanceRate)}</dd></div>
        <div><dt>Первый результат принят</dt><dd>{counts(participants.firstAccepted, participants.started, participants.firstAcceptanceRate)}</dd></div>
        <div><dt>Ещё без принятого результата</dt><dd>{participants.started ? participants.unfinished : "Нет данных"}</dd></div>
        <div><dt>Вернулись за 7 дней</dt><dd>{counts(participants.returned7d, participants.eligible7d, participants.returnRate7d)}</dd></div>
      </dl>
      <small>Участникам с первым принятием нужна полная неделя наблюдения. Для возврата учитывается новая принятая задача в другой день.</small>
      <h4>Время до результата</h4>
      <dl className="report-usage__rows">{times.map(([label, d]) => <div key={label}><dt>{label} · замеров {d.count}</dt>
        <dd>{d.count ? `Медиана ${duration(d.p50)} · p95 ${duration(d.p95)}` : "Нет данных"}</dd></div>)}</dl>
      <small>Ожидание входит во время выполнения. Данные о подготовке, времени модели, затратах и труде пока недоступны.</small>
    </>}
    <h4>Полнота данных</h4>
    <dl className="report-usage__rows">
      <div><dt>Без события начала</dt><dd>{coverage.missingStart} · {pilotRate(coverage.missingStartRate)}</dd></div>
      <div><dt>Без личной записи</dt><dd>{coverage.unknownParticipant} · {pilotRate(coverage.unknownParticipantRate)}</dd></div>
      <div><dt>Без подтверждённого открытия</dt><dd>{coverage.missingOpening} · {pilotRate(coverage.missingOpeningRate)}</dd></div>
      <div><dt>Задачи с неполной историей</dt><dd>{tasks.incomplete}</dd></div>
      <div><dt>Участники с пропусками за всё время наблюдения</dt><dd>{coverage.incompleteObservation}</dd></div>
      <div><dt>Пропуски за 7 дней</dt><dd>{coverage.incomplete7d} · {pilotRate(coverage.incomplete7dRate)}</dd></div>
    </dl>
    <small>Люди без личной записи учитываются только в числе задач. Открытие не подтверждает прочтение. Сверяйте пропуски с квитанциями отправки.</small>
    <ReportProjectChanges changes={data.projectChanges} />
  </section>;
}

export function ReportUsage() {
  const [project] = useState(activeProjectId);
  const [sample, setSample] = useState<keyof typeof samples>("test");
  const [cohort, setCohort] = useState("");
  const [from, setFrom] = useState(() => {
    const date = new Date();
    date.setDate(date.getDate() - 13);
    return localDate(date);
  });
  const [through, setThrough] = useState(() => localDate(new Date()));
  const [data, setData] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const last = useRef<AbortController | null>(null);
  useEffect(() => () => last.current?.abort(), []);
  function reset() {
    last.current?.abort();
    setLoading(false); setData(null); setError(null);
  }
  async function calculate() {
    reset();
    if (activeProjectId() !== project) return;
    const controller = new AbortController();
    last.current = controller;
    try {
      const filters = usageFilters(sample, cohort.trim(), from, through, new Date());
      setLoading(true);
      const result = await api.reportUsage(filters, controller.signal);
      if (controller.signal.aborted || activeProjectId() !== project) return;
      if (!matchesUsage(result, project, filters)) {
        throw new Error("Не удалось подтвердить показатели и границы отчёта. Повторите расчёт.");
      }
      setData(result);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось рассчитать показатели.");
    } finally { if (!controller.signal.aborted) setLoading(false); }
  }
  return <details className="report-usage" onToggle={e => { if (!e.currentTarget.open) reset(); }}>
    <summary>От начала до принятия</summary>
    <p>Все версии отчёта в этом проекте. Выберите дни начала задач. Их результаты и повторные обращения учитываются по текущий момент.</p>
    <div className="report-usage__filters">
      <label className="field"><span>Выборка</span><select aria-label="Выборка" value={sample} onChange={e => { reset(); setSample(e.target.value as keyof typeof samples); }}>
        {Object.entries(samples).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
      </select></label>
      {sample === "real" ? <label className="field"><span>UUID когорты</span>
        <input value={cohort} autoComplete="off" maxLength={36} onChange={e => { reset(); setCohort(e.target.value); }} /></label> : null}
      <label className="field"><span>С даты</span><input type="date" max={localDate(new Date())} value={from} onChange={e => { reset(); setFrom(e.target.value); }} /></label>
      <label className="field"><span>По дату включительно</span><input type="date" min={from} max={localDate(new Date())} value={through} onChange={e => { reset(); setThrough(e.target.value); }} /></label>
    </div>
    <button className="button button--secondary" type="button" disabled={loading} onClick={() => void calculate()}>Рассчитать показатели</button>
    {error ? <p role="alert" className="form-error">{error}</p> : null}
    {loading ? <p role="status">Рассчитываем показатели…</p> : null}
    {data ? <Totals data={data} /> : null}
  </details>;
}
