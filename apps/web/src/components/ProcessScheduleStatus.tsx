import {useEffect, useState} from "react";
import type {ProcessSchedule} from "../types";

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

type Props = {
  schedule: ProcessSchedule | null;
  unavailable: string | null;
  modified: boolean;
  busy: boolean;
  submitted: boolean;
  onRefresh: () => void;
};

export function ProcessScheduleStatus({schedule, unavailable, modified, busy, submitted, onRefresh}: Props) {
  const next = schedule?.nextActionTimes[0];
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
            <strong>{schedule.paused ? "На паузе" : "Следующий запуск"}</strong>
            {schedule.paused ? <p>Автоматические запуски приостановлены.</p>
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
    </section>
  );
}
