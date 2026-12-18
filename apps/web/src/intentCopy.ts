import type {IntentChange, IntentObstacle, IntentReceipt, IntentView} from "./processIntent";

export const intentUnavailable: Record<IntentObstacle, string> = {
  unsupported: "Для этого этапа управление ходом работы недоступно.",
  terminal: "Процесс уже завершён.",
  restart_required: "У исполнителя нет контрольной точки. Продолжение с прежнего места недоступно.",
  attempt_limit: "Лимит попыток исчерпан. Перед повтором проверьте журнал действий.",
  concurrent: "Сейчас выполняются несколько ветвей. Дождитесь их объединения.",
  effect_pending: "Проверьте действие инструмента. Возможно, оно ждёт согласования или его исход ещё неизвестен.",
  effect_committed: "Внешняя запись уже выполнена. Перед новым запуском сверьте её с получателем.",
  assignment_pending: "Ждём ответ специалиста. До его получения менять задание нельзя.",
  lease_expired: "Исполнитель перестал отвечать. Координатор проверит возможность новой выдачи.",
  checkpoint_conflict: "Не удалось подтвердить сохранённый прогресс. Нужна проверка журнала и настроек этапа.",
};

export function intentStatus(view?: IntentView) {
  if (!view || !view.progress) return null;
  if (view.mode === "waiting") return view.questionExpired
    ? {title: "Срок ответа истёк", description: "Снимите вопрос, чтобы задать новый или продолжить без ответа."}
    : {title: "Ждём уточнения", description: "Работа приостановлена. Ответьте на вопрос или снимите его."};
  if (view.mode === "paused") return {
    title: "На паузе", description: view.sealed ? "Итог сохранён и готов к передаче."
      : view.obstacle ? "Проверьте условия продолжения." : "Можно изменить задание перед продолжением.",
  };
  if (!view.obstacle && (view.resuming || (view.mode === "active" && view.receipt?.stageId === view.stageId && !view.progress.leased))) {
    return {title: "Ждём исполнителя", description: "Изменение принято. Для продолжения нужен совместимый исполнитель."};
  }
  return null;
}

export const actionName: Record<IntentChange["kind"], string> = {
  pause: "Приостановить", resume: "Продолжить", cancel: "Остановить", steer: "Изменить цель",
  ask: "Задать вопрос", answer: "Ответить",
};

export function receiptNote(receipt: IntentReceipt, view: IntentView): string {
  if (receipt.status === "stale") {
    if (receipt.reason === "question_expired") return "Срок ответа истёк. Ответ не сохранён.";
    if (receipt.reason === "question_changed") return "Этот вопрос уже снят. Ответ не сохранён.";
    return "Этап или версия изменились. Проверьте новое состояние и повторите действие при необходимости.";
  }
  if (receipt.status === "rejected") {
    if (receipt.reason === "superseded") return "Продолжение отменено более поздней командой.";
    if (receipt.reason === "process_ended") return "Процесс завершён до выдачи задания.";
    return "Команда отклонена. Сверьте текущее состояние этапа.";
  }
  if (receipt.kind === "resume" && receipt.status === "applied" && view.revision > receipt.revision!) {
    return `Исполнитель получил версию ${receipt.revision}. Затем задание изменилось.`;
  }
  if (view.revision > receipt.revision!) return "После вашей команды задание изменилось. Проверьте текущую версию.";
  if (receipt.status === "accepted") return "Запрос принят. Исполнитель ещё не получил задание.";
  return {
    pause: "Этап на паузе.", resume: "Исполнитель получил задание.", cancel: "Координатор подтвердил остановку.",
    steer: "Новая цель сохранена.", ask: "Вопрос сохранён. Этап приостановлен.",
    answer: "Ответ сохранён. Нажмите «Продолжить», когда будете готовы.",
  }[receipt.kind];
}

export function remainingWork(view: IntentView) {
  if (!view.progress) return null;
  if (view.sealed) return "Итог сохранён. Осталось передать его координатору.";
  const {kind, confirmed, limit, pendingAssignment} = view.progress;
  if (pendingAssignment) return "Осталось получить ответ специалиста и подготовить итог.";
  if (confirmed >= limit) return "Лимит обращений исчерпан. Осталось подготовить итог.";
  return kind === "reads"
    ? "Дальше агент может обратиться к инструментам и подготовить итог."
    : "Дальше агент может привлечь специалистов и подготовить итог.";
}
