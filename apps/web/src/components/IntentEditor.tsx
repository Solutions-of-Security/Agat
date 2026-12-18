import {useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {actionName} from "../intentCopy";
import {intentActions, prepareIntent, type IntentChange, type IntentCommand, type IntentView} from "../processIntent";

export type Draft = {kind: IntentChange["kind"]; base: IntentView};

export function IntentEditor({draft, view, disabled, close, send}: {
  draft: Draft; view: IntentView; disabled: boolean; close: () => void; send: (command: IntentCommand) => void;
}) {
  const {kind, base} = draft;
  const [text, setText] = useState(kind === "steer" ? base.guidance.goal ?? "" : "");
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState("30");
  const [invalid, setInvalid] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const changed = base.revision !== view.revision || base.stageId !== view.stageId
    || !intentActions(view).includes(kind) || (kind === "answer" && base.question?.id !== view.question?.id);
  const withdraw = kind === "pause" && base.mode === "waiting";
  const label = withdraw ? "Снять вопрос" : actionName[kind];
  useLayoutEffect(() => {
    form.current?.querySelector<HTMLElement>("textarea, button")?.focus();
  }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (changed || disabled) return;
    const change: IntentChange = kind === "ask" ? {kind, question: text, reason, ttlSeconds: Number(minutes) * 60}
      : kind === "steer" ? {kind, goal: text}
      : kind === "answer" ? {kind, questionId: base.question!.id, answer: text}
      : {kind};
    try {
      send(prepareIntent(base, change));
    } catch {
      setInvalid(true);
    }
  }

  const field = kind === "steer" ? "Новая цель этапа" : kind === "ask" ? "Вопрос" : kind === "answer" ? "Ваш ответ" : null;
  const limit = kind === "ask" ? 1000 : 2000;
  const unchanged = kind === "steer" && text === base.guidance.goal;
  return (
    <form className="intent-edit" ref={form} aria-label={label} onSubmit={submit}
      onKeyDown={event => { if (!disabled && event.key === "Escape") { event.preventDefault(); close(); } }}>
      {field ? <label>{field}
        <textarea required dir="auto" rows={3} value={text} disabled={disabled} readOnly={changed}
          onChange={event => { setText(event.target.value); setInvalid(false); }} />
        <small aria-hidden="true">{[...text].length} из {limit}</small>
      </label> : null}
      {kind === "ask" && <>
        <label>Зачем нужен ответ
          <textarea rows={2} required dir="auto" value={reason} disabled={disabled} readOnly={changed}
            onChange={event => { setReason(event.target.value); setInvalid(false); }} />
          <small aria-hidden="true">{[...reason].length} из 400</small>
        </label>
        <label>Срок ответа в минутах
          <input type="number" required inputMode="numeric" min={1} max={1440} step={1} value={minutes}
            onChange={event => setMinutes(event.target.value)} disabled={disabled} readOnly={changed} />
        </label>
        <p>Этап остановится до ответа или снятия вопроса. После ответа его нужно будет продолжить вручную.</p>
      </>}
      {kind === "steer" && <p>
        {base.mode === "paused" ? "Этап останется на паузе." : "Новая цель заменит задание для оставшейся работы. Потребуется новая попытка."}
        {base.guidance.clarifications?.length ? " Ответы к прежней цели больше не будут использоваться." : ""}
      </p>}
      {kind === "answer" && <p>Ответ останется частью задания. Он не заменяет согласование действий.</p>}
      {kind === "cancel" && <p><strong>Остановить весь процесс?</strong> Уже принятые внешним сервисом операции могут завершиться. Сверьте их с получателем.</p>}
      {kind === "resume" && <p>{view.sealed ? "Исполнитель передаст сохранённый итог." :
        "Исполнитель начнёт с сохранённого места. Будет использована ещё одна попытка."}</p>}
      {kind === "pause" && <p>{withdraw ? "Вопрос закроется. Этап останется на паузе." :
        "Новые действия будут приостановлены. Уже начатое вычисление может завершиться."}</p>}
      {changed ? <p role="alert">Состояние изменилось. Закройте форму и проверьте задание перед новой командой.</p>
        : invalid && <p role="alert">{unchanged ? "Укажите другую цель." : "Проверьте содержимое, длину полей и срок ответа."}</p>}
      <div className="intent-actions">
        <button type="button" className="button button--secondary" disabled={disabled} onClick={close}>Закрыть</button>
        <button type="submit" className={kind === "cancel" ? "button button--danger" : "button button--primary"}
          disabled={disabled || changed}>{kind === "answer" ? "Сохранить ответ" : kind === "steer" ? "Сохранить цель"
            : kind === "cancel" ? "Остановить процесс" : label}</button>
      </div>
    </form>
  );
}
