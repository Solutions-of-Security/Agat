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
    "Нужна помощь с отчётом по документам в Агате.",
    "В проекте нет активного пакета для своих документов.",
    sourceNotes[state],
    !canDesign ? "У меня нет прав на настройку пакета." : "",
    !canStart ? "Для запуска отчёта нужен оператор с правом запуска задач." : "",
    onlineNodes === 0 ? "Нет подключённых вычислительных узлов." : "",
    "Проверьте локальные модели, источники и активную версию пакета в «Процессах».",
  ].filter(Boolean).join("\n");
  return {state, indexed, description: next[state], note};
}
