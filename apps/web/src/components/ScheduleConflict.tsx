import type {ProcessSchedule} from "../types";

type Props = {
  current: ProcessSchedule | null;
  busy: boolean;
  onTransfer: () => void;
  onDiscard: () => void;
};

export function ScheduleConflict({current, busy, onTransfer, onDiscard}: Props) {
  const rule = current?.kind === "calendar" ? JSON.stringify(current.calendar)
    : current?.kind === "cron" ? current.cronExpression : `каждые ${current?.everySeconds} с`;
  return (
    <section className="schedule-conflict" aria-label="Сверка расписания">
      <strong role="alert">{current ? "Расписание изменилось" : "Расписание удалено"}</strong>
      {current ? <>
        <p>В форме остались ваши правки. Сверьте их с текущими параметрами перед переносом.</p>
        <dl>
          <dt>Задание на сервере</dt><dd>{current.input}</dd>
          <dt>Правило и часовой пояс</dt><dd>{rule} · {current.timezone}</dd>
          <dt>Состояние</dt><dd>{current.paused ? "На паузе" : "Включено"}</dd>
        </dl>
        <p>При переносе будут применены только изменённые вами поля. Если поле меняли оба, в форме останется ваше значение.</p>
      </> : <p>Задание осталось в форме. Можно подготовить новое расписание по этим параметрам.</p>}
      <p>После проверки формы сохраните расписание отдельно.</p>
      <button type="button" className="button button--secondary" disabled={busy} onClick={onTransfer}>
        {current ? "Перенести мои правки" : "Подготовить новое расписание"}
      </button>
      <button type="button" className="button button--secondary" disabled={busy} onClick={onDiscard}>Отменить мои правки</button>
    </section>
  );
}
