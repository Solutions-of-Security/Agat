import {useEffect, useState, type MouseEventHandler} from "react";
import type {ProcessSchedule, ScheduleDelivery} from "../types";

export function scheduleTime(value: string, timezone: string) {
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return null;
  const format = (timeZone: string) => new Intl.DateTimeFormat("ru-RU", {
    timeZone, day: "2-digit", month: "2-digit", year: "numeric", hourCycle: "h23",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "shortOffset",
  }).format(instant);
  try {
    return {text: format(timezone), zone: timezone};
  } catch {
    // A browser can lack the zone present on the server.
    return {text: format("UTC"), zone: "UTC"};
  }
}

const deliveryStatus: Record<NonNullable<ScheduleDelivery["latest"]>["status"], string> = {
  running: "Выполняется", completed: "Завершена", failed: "Ошибка", cancelled: "Отменена",
  terminated: "Прервана", continued: "Продолжена", timed_out: "Время истекло", paused: "На паузе",
  unknown: "Статус неизвестен",
};

function HistoryTime({value, zone}: {value: string; zone: string}) {
  const formatted = scheduleTime(value, zone);
  return formatted ? <time dateTime={value}>{formatted.text}{formatted.zone === zone ? "" : " (UTC)"}</time> : <>дата неизвестна</>;
}

type ResultProps = {
  publishedVersion: number;
  onOpenResult: MouseEventHandler<HTMLAnchorElement>;
};

function ScheduleHistory({schedule, publishedVersion, onOpenResult}: ResultProps & {schedule: ProcessSchedule}) {
  const {timezone, delivery, lastVerified} = schedule;
  if (!delivery) return null;
  const {started, latest, skippedOverlap, missedWindow} = delivery;
  return (
    <section className="process-schedule-history" aria-label="История расписания">
      <div>
        <strong>Последняя доставка в Temporal</strong>
        {latest ? <>
          <p>{deliveryStatus[latest.status] ?? deliveryStatus.unknown}</p>
          <p>Назначена на <HistoryTime value={latest.scheduledAt} zone={timezone}/></p>
          <p>Началась <HistoryTime value={latest.startedAt} zone={timezone}/></p>
        </> : <p>В недавней истории нет доставок.</p>}
      </div>
      <div>
        <strong>Последний подтверждённый результат</strong>
        {lastVerified === undefined ? <p>Не удалось проверить результат. Обновите статус.</p>
          : lastVerified === null ? <p>Среди недавних запусков нет подтверждения для текущих настроек.</p>
          : lastVerified.version !== publishedVersion ? <p>Версия процесса изменилась. Обновите статус.</p>
          : <>
            <p>Версия {lastVerified.version} · <HistoryTime value={lastVerified.completedAt} zone={timezone}/></p>
            <a href={"#runs/" + encodeURIComponent(lastVerified.runId)} onClick={onOpenResult}>Открыть результат</a>
          </>}
      </div>
      <div>
        <strong>За всё время</strong>
        <p>Запусков · {started}</p>
        <p>Пропущено из-за пересечения · {skippedOverlap}</p>
        <p>Истёк срок запуска · {missedWindow}</p>
      </div>
      <p>История включает ручные запуски расписания и предыдущие редакции.
        Источник отдельной доставки неизвестен. Ручной запрос не проверяет срабатывание по времени.
        Завершение доставки само по себе не подтверждает результат процесса.
        Счётчики не показывают время отдельных пропусков.</p>
    </section>
  );
}

type Props = ResultProps & {
  schedule: ProcessSchedule | null;
  unavailable: string | null;
  modified: boolean;
  busy: boolean;
  submitted: boolean;
  restricted: boolean;
  onRefresh: () => void;
};

export function ProcessScheduleStatus({schedule, restricted, unavailable, modified, busy, submitted, onRefresh, publishedVersion, onOpenResult}: Props) {
  const next = restricted ? undefined : schedule?.nextActionTimes[0];
  const formatted = schedule && next ? scheduleTime(next, schedule.timezone) : null;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!next || schedule?.paused || !formatted) return;
    const delay = Date.parse(next) - Date.now();
    if (delay <= 0) {
      if (Date.parse(next) > now) setNow(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(delay + 1, 2_000_000_000));
    return () => window.clearTimeout(timer);
  }, [next, schedule?.paused, formatted?.text, now]);
  return (
    <section className="process-schedule-status" aria-label="Сохранённое расписание">
      <div aria-live="polite">
        {unavailable ? <strong>{unavailable}</strong> : schedule ? (
          <>
            <strong>{schedule.paused ? "На паузе" : restricted ? "Правило сохранено" : "Следующий запуск"}</strong>
            {schedule.paused ? <p>Автоматические запуски приостановлены.</p>
              : restricted ? null
              : !next ? <p>Следующая дата не назначена.</p>
              : !formatted ? <p>Служба вернула некорректную дату. Обновите статус.</p>
              : Date.parse(next) <= now ? <p>Время наступило. Обновите статус.</p>
              : <time dateTime={next}>{formatted.text}</time>}
            <p>Часовой пояс расписания · {schedule.timezone}</p>
            {!schedule.paused && next && Date.parse(next) > now && formatted && formatted.zone !== schedule.timezone
              ? <p>Браузер не распознал часовой пояс. Время показано в UTC.</p> : null}
          </>
        ) : <p>Сохранённого расписания нет.</p>}
        {modified ? <p>В форме есть изменения. Сохраните их перед запуском.</p> : null}
        {submitted ? <p>Запрос на запуск принят. Проверьте результат на вкладке «Выполнения».</p> : null}
      </div>
      <button className="button button--secondary" type="button" onClick={onRefresh} disabled={busy}>
        Обновить статус
      </button>
      {schedule && !unavailable ? <ScheduleHistory schedule={schedule} publishedVersion={publishedVersion} onOpenResult={onOpenResult}/> : null}
    </section>
  );
}
