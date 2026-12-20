import type { A2AOutboundTaskSummary as Receipt } from "../types";

export function receiptIdentifier(value:unknown) {
  return typeof value==="string" && value.trim() && /^[a-z0-9./_:@+ -]{1,200}$/i.test(value) ? value : null;
}

export function receiptLabel(value:unknown) {
  return receiptIdentifier(value) ?? "Нет данных";
}

export function answerFormatLabel(format:unknown) {
  if (format===undefined) return "Обычный текст";
  if (format==="json_schema") return "JSON-схема";
  if (format==="answer_tool") return "Функция return_answer";
  return "Неизвестный формат";
}

export const callStatus = {
  settled: "Расход учтён", unknown: "Стоимость неизвестна", reserved: "Средства зарезервированы",
  failed_settled: "Ошибка, расход учтён", failed_unknown: "Ошибка, стоимость неизвестна", blocked: "Отправка отменена",
};

export const stateCopy: Record<Receipt["state"], string> = {
  AGAT_NOT_SENT: "Не отправлено",
  AGAT_OUTCOME_UNKNOWN: "Исход неизвестен",
  TASK_STATE_UNSPECIFIED: "Неизвестно",
  TASK_STATE_SUBMITTED: "В очереди",
  TASK_STATE_WORKING: "Выполняется",
  TASK_STATE_COMPLETED: "Завершён",
  TASK_STATE_FAILED: "Ошибка",
  TASK_STATE_CANCELED: "Отменён",
  TASK_STATE_INPUT_REQUIRED: "Нужен ввод",
  TASK_STATE_REJECTED: "Отклонён",
  TASK_STATE_AUTH_REQUIRED: "Нужно решение",
};

export const mcpStatus = {
  waiting_approval: "Ждёт решения",
  executing: "Выполняется",
  completed: "Завершён",
  failed: "Ошибка",
  rejected: "Отклонён",
  expired: "Истёк",
};
