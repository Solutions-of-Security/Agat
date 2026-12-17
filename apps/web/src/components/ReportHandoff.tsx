import React, { useRef, useState, type MouseEvent } from "react";
import { useActionDialog } from "./ActionDialog";
import { activeProjectId } from "../lib/auth";

export function useReportRecovery(hasDraft: boolean, onLeave?: () => void) {
  const requestAction = useActionDialog();
  return async (event: MouseEvent<HTMLAnchorElement>, href = event.currentTarget.getAttribute("href")) => {
    // Modified clicks leave this tab and its form intact.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
    if (!href) return;
    if (!hasDraft) { onLeave?.(); return; }
    event.preventDefault();
    const anchor = event.currentTarget;
    const project = activeProjectId();
    const {confirmed} = await requestAction({
      title: "Перейти без сохранения задания?",
      description: "При переходе форма отчёта закроется.",
      impact: "Введённые поля не сохранятся.",
      recovery: "Чтобы сохранить данные в открытой форме, останьтесь здесь и передайте описание администратору.",
      confirmLabel: "Перейти без сохранения", cancelLabel: "Остаться в форме", tone: "warning",
    });
    if (!confirmed || !anchor.isConnected || project !== activeProjectId() || anchor.getAttribute("href") !== href) return;
    onLeave?.();
    window.location.hash = href;
  };
}

export function ReportHandoff({note}: {note: string}) {
  const [feedback, setFeedback] = useState<{note: string; message: string} | null>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(note);
      if (text.current?.value === note) setFeedback({note, message: "Текст скопирован."});
    } catch {
      if (text.current?.value !== note) return;
      text.current.focus();
      text.current.select();
      setFeedback({note, message: "Скопируйте выделенный текст вручную."});
    }
  }
  return <details className="report-handoff">
    <summary>Передать вопрос администратору</summary>
    <p>Скопируйте описание и отправьте его по рабочему каналу. Агат ничего не отправит автоматически.</p>
    <textarea ref={text} aria-label="Описание для администратора" rows={6} readOnly value={note} />
    <button className="button button--secondary" type="button" onClick={() => void copy()}>Скопировать описание</button>
    <span role="status">{feedback?.note === note ? feedback.message : ""}</span>
  </details>;
}
