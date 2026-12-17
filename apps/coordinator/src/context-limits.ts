// Shared static text. A worker can report a reason, never supply an operator instruction.
export const contextLimitHints = {
  retrieval_groups: "Для поиска нужно больше восьми моделей векторизации. Выберите меньше коллекций или объедините их по модели.",
  retrieval_candidates: "В выбранных коллекциях слишком много фрагментов для полного поиска. Сократите набор коллекций или обсудите лимит поиска с администратором.",
  retrieval_query: "Запрос поиска с результатами предыдущих этапов превысил 50 000 символов. Сократите задание или разбейте процесс на части.",
  retrieval_hits: "Найденные фрагменты не помещаются в запрос целиком. Выберите меньше коллекций или создайте коллекцию с меньшим числом фрагментов в выдаче либо меньшим размером фрагмента.",
  model_input: "Задание, инструкции и контекст не помещаются вместе с резервом для ответа. Разделите задачу или выберите модель с большим окном контекста.",
  tool_context: "Запрос с инструментами не помещается вместе с резервом для ответа. Оставьте только нужные инструменты или сократите передаваемые данные.",
  model_output: "Ответ исчерпал лимит генерации. Попросите более короткий ответ или увеличьте резерв для него в профиле модели.",
  incomplete_output: "Модель не подтвердила завершение ответа. Проверьте причину остановки и совместимость формата ответа с администратором.",
  a2a_input: "Контекст черновика A2A должен быть корректным текстом до 100 000 единиц UTF-16 вместе со структурой запроса. Сократите данные или разделите задачу.",
  a2a_output: "Не удалось подтвердить полный текст черновика A2A. Перед новым запуском сверьте исходящую задачу и расход с поставщиком.",
  memory: "Выбранная память превышает лимит в 40 записей или 20 000 единиц UTF-16. Сократите записи памяти и запустите задачу заново.",
} as const;

export type ContextLimit = keyof typeof contextLimitHints;

export function isContextLimit(value: unknown): value is ContextLimit {
  return typeof value === "string" && Object.hasOwn(contextLimitHints, value);
}

// Only the coordinator executes A2A drafts.
export function isWorkerContextLimit(value: unknown): value is Exclude<ContextLimit, "a2a_input" | "a2a_output"> {
  return isContextLimit(value) && value !== "a2a_input" && value !== "a2a_output";
}
