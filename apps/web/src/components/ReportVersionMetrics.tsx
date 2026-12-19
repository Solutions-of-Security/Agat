import { useId, useState } from "react";
import { pilotRate } from "../reportTasks";
import type { UsageSummary } from "../reportUsage";
import { cycleTarget } from "../reportVersionMetrics";
import "./ReportVersionMetrics.css";

type Outcomes = UsageSummary["packOutcomes"];

type Operations = NonNullable<Outcomes["versions"][number]["operations"]>;

type FactChecks = NonNullable<Outcomes["versions"][number]["factChecks"]>;

function FactBreakdown({data, reviewed}: {data: FactChecks; reviewed: number}) {
  const checked = data.noErrorFound + data.errorFound;
  function fraction(n: number, total: number) {
    return total ? <><strong>{pilotRate(n / total)}</strong> · {n} из {total}</> : "Нет данных";
  }
  return <details className="report-operations report-fact-counts">
    <summary>Проверка фактов человеком</summary>
    <p>Учитываем последнее полученное решение по каждой задаче. Принятие отчёта само по себе не подтверждает его точность.</p>
    <div className="report-fact-counts__groups">
      <div>
        <h5>Охват проверки</h5>
        <p>{fraction(checked, reviewed)}</p>
        <small>В скольких отчётах с решением проверяющий смог сказать, есть ли ошибки.</small>
      </div>
      <div>
        <h5>Доля отчётов с отмеченной ошибкой</h5>
        <p>{fraction(data.errorFound, checked)}</p>
        <small>Среди отчётов, где проверяющий дал определённый ответ.</small>
      </div>
    </div>
    <ul>
      <li>Ошибок не обнаружено <strong>{data.noErrorFound}</strong></li>
      <li>Есть фактическая ошибка <strong>{data.errorFound}</strong></li>
      <li>Проверить не удалось <strong>{data.inconclusive}</strong></li>
      <li>Без оценки <strong>{data.unassessed}</strong></li>
      <li>Не удалось подтвердить запись <strong>{data.unknown}</strong></li>
    </ul>
  </details>;
}

function OperationsBreakdown({data}: {data: Operations}) {
  const {checks, approvals} = data;
  const decided = approvals.approved + approvals.rejected;
  return <details className="report-operations">
    <summary>Проверки и согласование · попыток {data.attempts}</summary>
    <p>Здесь учтены и повторные запуски после исправлений. Проверка учитывает первую выявленную причину остановки.</p>
    <div className="report-operations__groups">
      <div>
        <h5>Автоматическая проверка</h5>
        <ul>
          <li>Проверка пройдена <strong>{checks.validated}</strong></li>
          <li>Нужны дополнительные данные <strong>{checks.reviewRequired}</strong></li>
          <li>Ошибки полей и формата <strong>{checks.fieldError}</strong></li>
          <li>Ошибки вычислений <strong>{checks.calculationError}</strong></li>
          <li>Проблемы с источниками <strong>{checks.evidenceError}</strong></li>
          <li>Нет подтверждения <strong>{checks.unknown}</strong></li>
        </ul>
        <small>Достоверность утверждений проверяет человек.</small>
      </div>
      <div>
        <h5>Разрешение сохранить отчёт</h5>
        <ul>
          <li>Согласовано <strong>{approvals.approved}</strong></li>
          <li>Отказано <strong>{approvals.rejected}</strong></li>
          <li>Нет подтверждения <strong>{approvals.unknown}</strong></li>
        </ul>
        <p>Доля отказов среди решений — {decided ? pilotRate(approvals.rejected/decided) : "нет данных"}.</p>
        <small>После сохранения пользователь отдельно решает, принять ли готовый отчёт.</small>
      </div>
    </div>
    {(approvals.unknown > 0 || checks.unknown > 0) && <small>В строку «Нет подтверждения» входят попытки без решения, без записи или с противоречивыми данными.</small>}
  </details>;
}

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
          {row.incomplete > 0 && <p>Неполная история у {row.incomplete} из {row.started} задач. Доли завершения и принятия задач, а также сравнение с целью скрыты. Время указано по подтверждённым решениям.</p>}
          {row.factChecks && <FactBreakdown data={row.factChecks} reviewed={row.reviewed} />}
          {row.operations && <OperationsBreakdown data={row.operations} />}
        </article>;
      })}
      <small>Каждая задача учитывается один раз. Время включает ожидание и исправления. В срок p95 уложились не менее 95 % принятых задач.</small>
    </>}
  </section>;
}

type Changes = NonNullable<UsageSummary["projectChanges"]>;

export function ReportProjectChanges({changes}: {changes?: Changes}) {
  if (!changes) return null;
  const {switches, withdrawals} = changes;
  function group(label: string, entries: {name:string; count:number}[] | undefined) {
    const count = entries?.reduce((total, entry) => total + entry.count, 0);
    return <div>
      <dt>{label}</dt>
      <dd>{count ?? "Нет данных"}</dd>
      {!!entries?.length && <dd className="report-changes__versions">
        {entries.map(item => <span key={item.name}>{item.name} · {item.count}</span>)}
      </dd>}
    </div>;
  }
  function moves(back: boolean) {
    return switches?.filter(item => (item.fromVersion > item.toVersion) === back)
      .map(item => ({name:"С v" + item.fromVersion + " на v" + item.toVersion, count:item.count}));
  }
  return <section className="report-changes" aria-label="Изменения пакета в проекте">
    <h4>Изменения пакета в проекте</h4>
    <small>За выбранные дни по всему проекту. Выборка и когорта на эти числа не влияют.</small>
    <dl className="report-usage__rows">
      {group("Возвраты на более раннюю версию", moves(true))}
      {group("Обновления до новой версии", moves(false))}
      {group("Отзывы публикаций", withdrawals?.map(item => ({name:"Версия " + item.version, count:item.count})))}
    </dl>
    <small>Отзыв снимает публикацию. Активная версия при этом сохраняется.</small>
    {(switches === null || withdrawals === null) && <p role="status">Часть истории не удалось подтвердить. Проверьте журнал проекта.</p>}
  </section>;
}
