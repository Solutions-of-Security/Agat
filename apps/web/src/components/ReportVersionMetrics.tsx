import { useId, useState } from "react";
import { pilotRate } from "../reportTasks";
import type { UsageSummary } from "../reportUsage";
import { cycleTarget } from "../reportVersionMetrics";
import "./ReportVersionMetrics.css";

type Outcomes = UsageSummary["packOutcomes"];

function Share({ n, total, rate }: { n:number; total:number; rate:number|null }) {
  return <>
    <span>{rate === null ? "Нет данных" : pilotRate(rate)}</span>
    {rate !== null && <span aria-hidden className="report-versions__track">
      <span style={{width: (rate*100)+"%"}} />
    </span>}
    <small>{n} из {total}</small>
  </>;
}

export function ReportVersionMetrics({report, duration}: {report?: Outcomes; duration:(ms:number|null)=>string}) {
  const [input, setInput] = useState("");
  const note = useId();
  const target = cycleTarget(input);
  if (!report) return <p>Сравнение версий недоступно в этой версии координатора.</p>;
  return <section className="report-versions" aria-label="Версии отчёта">
    <h4>Версии отчёта</h4>
    {report.unattributed > 0 && <p>В общих итогах есть задачи без однозначной версии — {report.unattributed}. Они исключены из сравнения.</p>}
    {report.versions.length > 0 && <>
      <div className="report-versions__goal">
        <label>Цель по p95, мин
          <input inputMode="numeric" placeholder="В минутах" value={input} autoComplete="off"
            aria-describedby={note} aria-invalid={target === "invalid"} onChange={event=>setInput(event.target.value)} />
        </label>
        <small id={note}>{target === "invalid" ? "Укажите целое число минут больше нуля."
          : "Сравните время от начала задачи до принятия с вашей целью. Значение действует только в этом расчёте."}</small>
      </div>
      {report.versions.map(row=>{
        const {p50,p95,count} = row.cycleMs;
        const compare = typeof target === "number";
        const state = !compare || row.incomplete || p95 === null ? "unknown" : p95 <= target ? "met" : "late";
        return <article className="report-versions__row" key={row.version} aria-label={"Версия "+row.version}>
          <div className="report-versions__heading">
            <strong>v{row.version}</strong>
            <span>Начато задач — {row.started}</span>
            {compare && <span role="status" className="report-versions__result" data-result={state}>
              {state === "unknown" ? "Цель не оценена" : state === "met" ? "В пределах цели" : "Выше цели на "+duration(p95! - target)}
            </span>}
          </div>
          <dl>
            <div><dt>Завершено из отправленных</dt><dd>
              <Share n={row.completed} total={row.submitted} rate={row.completionRate} />
            </dd></div>
            <div><dt>Принято из начатых</dt><dd>
              <Share n={row.accepted} total={row.started} rate={row.acceptedPerStart} />
            </dd></div>
            <div><dt>До принятия · p95</dt><dd>
              <span>{duration(p95)}</span>
              <small>{count ? "Медиана "+duration(p50)+" · замеров "+count : "Нет принятых задач"}</small>
            </dd></div>
          </dl>
          <small>Проверено — {row.reviewed}, на доработке — {row.reworkRequested}, отклонено — {row.rejected}.</small>
          {row.incomplete > 0 && <p>Неполная история у {row.incomplete} из {row.started} задач. Доли и сравнение с целью скрыты. Время указано по подтверждённым решениям.</p>}
        </article>;
      })}
      <small>Каждая задача учитывается один раз. Время включает ожидание и исправления. В срок p95 уложились не менее 95 % принятых задач.</small>
    </>}
  </section>;
}
