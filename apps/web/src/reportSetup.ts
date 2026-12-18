import type { ScenarioBlocker, ScenarioPreflight } from "./scenarioPreflight";
import type { ReportTable } from "./reportTable";
import type { KnowledgeCollection } from "./types";

// Fixed plain text with no formulas or user data. The control run in
// docs/report-kit-acceptance.md uses these exact UTF-8 bytes.
export const reportSample = "Отдел,Месяц,Заявки\nБухгалтерия,Январь,8\nПродажи,Январь,72\nИтого,Январь,80\n"
  + "Бухгалтерия,Февраль,10\nПродажи,Февраль,50\nИтого,Февраль,60\n";

export const emptyReportTable: ReportTable = {
  sheet: "CSV", groupColumn: "", group: "", periodColumn: "",
  firstPeriod: "", secondPeriod: "", valueColumn: "", operation: "percent_change",
};

export const trialReport = {
  question: "Как изменилось число заявок в бухгалтерии с января по февраль?",
  requirements: "Рассчитай изменение в процентах только для бухгалтерии.\nУкажи источники и пределы выводов",
  table: {sheet: "CSV", groupColumn: "Отдел", group: "Бухгалтерия", periodColumn: "Месяц",
    firstPeriod: "Январь", secondPeriod: "Февраль", valueColumn: "Заявки", operation: "percent_change"} satisfies ReportTable,
};

export function unchangedReportFields(question: string, requirements: string, table: ReportTable): boolean {
  return !question && !requirements && (Object.keys(emptyReportTable) as Array<keyof ReportTable>)
    .every(key => table[key] === emptyReportTable[key]);
}

type CollectionProgress = Pick<KnowledgeCollection, "documentCount" | "readyDocuments" | "chunkCount" | "embeddedChunks" | "pendingJobs">;

export function reportSourceState(collections: readonly CollectionProgress[]) {
  if (collections.length === 0) return "empty";
  if (!collections.some(c => c.documentCount > 0)) return "upload";
  if (collections.some(c => c.documentCount > 0 && c.readyDocuments === c.documentCount && c.chunkCount > 0
      && c.embeddedChunks === c.chunkCount && c.pendingJobs === 0)) return "indexed";
  if (collections.some(c => c.pendingJobs > 0)) return "indexing";
  return "check";
}

const next = {
  empty: "Создайте коллекцию и добавьте документ в «Знаниях». Проверьте извлечённый текст.",
  upload: "Откройте созданную коллекцию в «Знаниях», добавьте документ и проверьте извлечённый текст.",
  indexing: "Идёт подготовка индекса. В «Знаниях» проверьте прогресс и доступность модели векторизации.",
  check: "Проверьте в «Знаниях» статус документов, качество извлечения и индексацию.",
  indexed: "Хотя бы одна коллекция проиндексирована. Проверьте, что в ней есть нужные данные.",
} as const;

const sourceNotes = {
  empty: "Коллекций ещё нет.",
  upload: "Документы ещё не загружены.",
  indexing: "Индексация не завершена.",
  check: "Нужно проверить извлечение и индексацию документов.",
  indexed: "Есть проиндексированная коллекция. Выбор источника нужно проверить.",
} as const;

export function reportSetupProgress(collections: readonly CollectionProgress[], canDesign: boolean, canStart: boolean, onlineNodes: number) {
  const state = reportSourceState(collections);
  const indexed = state === "indexed";
  // Only allowlisted sentences leave the dialog. No project, document,
  // model or account names, route parameters or server errors.
  const note = [
    help,
    "В проекте нет активного пакета для своих документов.",
    sourceNotes[state],
    !canDesign ? "У меня нет прав на настройку пакета." : "",
    !canStart ? "Для запуска отчёта нужен оператор с правом запуска задач." : "",
    onlineNodes === 0 ? "Нет подключённых вычислительных узлов." : "",
    "Проверьте локальные модели, источники и активную версию пакета в «Процессах».",
  ].filter(Boolean).join("\n");
  return {state, indexed, description: next[state], note};
}

// Copied notes contain only fixed phrases. Category order and repetitions
// cannot encode the graph, filenames, model names or server diagnostics.
const advice: Record<ScenarioBlocker["category"], string> = {
  version: "Попросите проектировщика проверить установку и активную версию пакета.",
  graph: "Попросите проектировщика проверить схему процесса.",
  team: "Попросите проектировщика проверить состав команды и назначение агентов.",
  knowledge: "Проверьте доступность выбранных коллекций и документов.",
  embeddings: "Проверьте индексацию документов и модель поиска на вычислительном узле.",
  model: "Проверьте доступность выбранной модели отчёта на подходящем узле.",
  runtime: "Проверьте состояние служб Агата и подключение вычислительных узлов.",
  capacity: "Проверьте свободные ресурсы и лимиты проекта.",
  tools: "Проверьте готовность инструментов процесса.",
  scopes: "Проверьте разрешения на операции процесса.",
  trigger: "Проверьте настройки запуска процесса.",
};
const help = "Нужна помощь с отчётом по документам в Агате.";
export const unavailableReportNote = help + "\nНе удалось подтвердить готовность пакета. Проверьте доступ к проекту, состояние служб и активную версию пакета.";
export function missingReportSettings(modelMissing: boolean, sourcesInvalid: boolean) {
  return [help, modelMissing && "Подскажите точное имя локальной модели для отчёта.",
    sourcesInvalid && "Помогите выбрать от 1 до 20 доступных коллекций с документами."].filter(Boolean).join("\n");
}

export const readOnlyReportNote = help + "\nВ этом режиме доступен просмотр. Подскажите, кто сможет запустить отчёт в проекте.";
export const unsupportedReportNote = help + "\nПроверьте совместимость активного пакета с версией приложения.";
export function reportReadinessNote(result: ScenarioPreflight | null, failed: boolean, sourcesMissing = false, pastRefusal = false) {
  if (sourcesMissing) return help + "\nВ списке источников нет части выбранных коллекций. " + advice.knowledge;
  if (failed) return unavailableReportNote;
  if (!result || result.runnableNow && result.queueable && !result.blockers.length) return null;
  const categories = new Set(result.blockers.map(blocker => blocker.category));
  const keys = Object.keys(advice) as ScenarioBlocker["category"][];
  const actions = keys.filter(key => categories.has(key)).map(key => advice[key]);
  if (actions.length !== categories.size || !actions.length) actions.push("Проверьте готовность сценария в разделе «Процессы».");
  if (result.blockers.some(blocker => blocker.category === "embeddings" && typeof blocker.code === "string" && blocker.code.startsWith("knowledge_index_failed:"))) {
    actions.push("Индексация завершилась ошибкой. Перед повтором проверьте, какие запуски используют коллекцию.");
  }
  if (pastRefusal) return [help, result.queueable
    ? "При последней попытке не удалось сразу запустить отчёт."
    : "При последней попытке постановка отчёта в очередь была недоступна.",
    "Сведения об источниках изменились. Прошу проверить готовность заново.", ...actions].join("\n");
  return [help, result.queueable ? "Запуск сейчас недоступен. Можно поставить отчёт в очередь."
    : "Постановка отчёта в очередь недоступна.", ...actions].join("\n");
}
