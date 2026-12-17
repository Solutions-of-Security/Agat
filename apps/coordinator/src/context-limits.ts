// Shared static text. A worker can report a reason, never supply an operator instruction.
export const contextLimitHints = {
  retrieval_groups: "Для поиска нужно больше восьми моделей векторизации. Выберите меньше коллекций или объедините их по модели.",
  retrieval_candidates: "В выбранных коллекциях слишком много фрагментов для полного поиска. Сократите набор коллекций или обсудите лимит поиска с администратором.",
  retrieval_query: "Запрос поиска с результатами предыдущих этапов превысил 50 000 символов. Сократите задание или разбейте процесс на части.",
  retrieval_hits: "Найденные фрагменты не помещаются в запрос целиком. Выберите меньше коллекций или создайте коллекцию с меньшим числом фрагментов в выдаче либо меньшим размером фрагмента.",
  memory: "Выбранная память превышает лимит в 40 записей или 20 000 единиц UTF-16. Сократите записи памяти и запустите задачу заново.",
} as const;

export type ContextLimit = keyof typeof contextLimitHints;

export function isContextLimit(value: unknown): value is ContextLimit {
  return typeof value === "string" && Object.hasOwn(contextLimitHints, value);
}
