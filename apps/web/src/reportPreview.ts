import type { AgatEvent, Approval, Run } from "./types";
import { readReportTable, tableOperations, type ReportTable } from "./reportTable";

export interface DraftCalculation {
  operation: ReportTable["operation"];
  operands: [number, number];
  result: number;
  sourceRefs: string[];
}
interface DraftBody {
  summary: string;
  claims: { text: string; sourceRefs: string[] }[];
  calculations: DraftCalculation[];
  limitations: string[];
}

function object(text?: string | null) {
  if (!text || text.length > 200_000) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

export function unsavedReport(run?: Run) {
  if (!run?.process || run.status === "completed") return null;
  const reviewer = run.stages.find(s => s.processNodeId === "reviewer" && s.kind === "agent");
  if (!reviewer) return null;
  const request = object(run.input);
  if (!request || typeof request.question !== "string"
    || !Array.isArray(request.requirements) || request.requirements.length > 20 || !request.requirements.every(r => typeof r === "string")) return null;
  const shared = { reviewer, question: request.question, requirements: request.requirements as string[] };
  if (request.schemaVersion === "report-request.v3") {
    const { table } = readReportTable(request.table);
    if (!table || "period" in request || "requiredSourceTerms" in request) return null;
    return { ...shared, table, period: table.firstPeriod + " → " + table.secondPeriod, labels: [] };
  }
  if ((request.schemaVersion !== "report-request.v1" && request.schemaVersion !== "report-request.v2")
    || "table" in request || typeof request.period !== "string") return null;
  const terms = request.requiredSourceTerms;
  return { ...shared, table: null, period: request.period,
    labels: Array.isArray(terms) && terms.length <= 10 && terms.every(t => typeof t === "string") ? terms as string[] : [] };
}

function validatedCells(events: AgatEvent[], runId: string, reviewerId: string) {
  const receipts = events.filter(e => e.type === "business.output.validated" && e.runId === runId && e.stageId === reviewerId);
  const data = receipts.length === 1 ? receipts[0].data : null;
  const cells = data?.tableCells;
  return data?.status === "validated" && Array.isArray(cells) && cells.length === 2 && cells[0] !== cells[1]
    && cells.every(c => typeof c === "string" && /^[A-Z]{1,3}[1-9][0-9]{0,4}$/.test(c)) ? cells as [string, string] : null;
}

// Display only the report belonging to this exact pending stage. An unavailable
// preview never substitutes a different run or overwrites the original JSON.
export function reportForApproval(run: Run | undefined, approval: Approval, events: AgatEvent[] = []) {
  if (approval.kind !== "stage" || run?.id !== approval.runId || run.status !== "waiting_approval"
    || !run.stages.some(s => s.kind === "approval" && s.id === approval.stageId && s.status === "waiting_approval")) return null;
  const draft = unsavedReport(run);
  if (!draft || draft.reviewer.status !== "completed" || !draft.reviewer.output || approval.input !== draft.reviewer.output) return null;
  const value = object(approval.input);
  const refs = (r: unknown) => Array.isArray(r) && r.length > 0 && r.length <= 20
    && r.every(s => typeof s === "string" && /^K[1-9][0-9]{0,7}$/.test(s));
  if (!value || value.schemaVersion !== "business-report.v1" || value.status !== "ready"
    || typeof value.summary !== "string"
    || !Array.isArray(value.claims) || !value.claims.length || value.claims.length > 100
    || !value.claims.every(c => typeof c?.text === "string" && refs(c.sourceRefs))
    || !Array.isArray(value.calculations) || value.calculations.length > 100
    || !value.calculations.every(c => typeof c?.operation === "string" && Object.hasOwn(tableOperations, c.operation)
      && refs(c.sourceRefs) && Array.isArray(c.operands) && c.operands.length === 2 && c.operands.every(Number.isFinite)
      && Number.isFinite(c.result))
    || !Array.isArray(value.limitations) || !value.limitations.every(item => typeof item === "string")) return null;
  if (draft.table && (value.calculations.length !== 1 || value.calculations[0].operation !== draft.table.operation)) return null;
  const cells = draft.table ? validatedCells(events, run.id, draft.reviewer.id) : null;
  return { ...draft, cells, body: { summary: value.summary, claims: value.claims, calculations: value.calculations,
    limitations: value.limitations } as DraftBody };
}

export function draftFormula(calculation: DraftCalculation) {
  const format = (v: number) => String(v).replace(".", ",");
  const operand = (v: number) => v < 0 ? "(" + format(v) + ")" : format(v);
  const [a, b] = calculation.operands.map(operand);
  const result = format(calculation.result);
  switch (calculation.operation) {
    case "sum": return a + " + " + b + " = " + result;
    case "difference": return a + " − " + b + " = " + result;
    case "ratio": return a + " / " + b + " = " + result;
    case "percentage_points": return "(" + b + " − " + a + ") × 100 = " + result + " п. п.";
    case "percent_change": return "(" + b + " − " + a + ") / |" + a + "| × 100 = " + result + " %";
  }
}

const structureError = "Модель вернула ответ с ошибкой в структуре отчёта.";

// Events may be older than the current contract. Only show fixed messages,
// never interpolate an untrusted field name, rule or model value.
function schemaWarning(issue: unknown) {
  if (!issue || typeof issue !== "object") return structureError;
  const { path, rule } = issue as Record<string, unknown>;
  if (typeof path !== "string" || path.length > 64) return structureError;
  if (rule === "additionalProperties") return "Модель добавила лишнее поле в отчёт. Проверьте формат ответа в настройках агента.";
  if (rule === "required") return "В отчёте модели не хватает обязательного поля. Проверьте формат ответа в настройках агента.";
  if (rule === "uniqueItems" && /^\/(claims|calculations)\/\d{1,2}\/sourceRefs$/.test(path)) {
    return "Модель повторила одну ссылку на источник в одном " + (path.startsWith("/claims/") ? "выводе." : "расчёте.") +
      " Повторите запуск. Каждую ссылку в списке можно указать только один раз.";
  }
  if (rule === "type" && /^\/calculations\/\d{1,2}\/(result|operands\/[01])$/.test(path)) {
    return "Модель вернула неверный тип данных в расчёте. Исходные значения и результат должны быть числами.";
  }
  return structureError;
}

export function reportRejection(events: AgatEvent[], reviewerId: string) {
  const receipt = events.find(e => e.type === "business.output.validated" && e.stageId === reviewerId);
  const codes = receipt?.data?.codes;
  if (!Array.isArray(codes)) return null;
  switch (codes[0]) {
    case "table_coverage_incomplete": return "Не удалось проверить все таблицы. Проверьте готовность и целостность файлов. В подборке может быть до 64 файлов и до 4 млн символов извлечённого текста.";
    case "table_evidence_missing": return "Не удалось найти оба значения в таблице. Сверьте лист, заголовки столбцов, группу и периоды с документом.";
    case "table_evidence_ambiguous": return "В таблице найдено несколько совпадений. Проверьте, что для каждой группы и периода есть только одна строка, а заголовки различаются.";
    case "table_calculation_mismatch": return "Расчёт модели не совпадает с заданной операцией или значениями ячеек. Проверьте порядок периодов и выбранный показатель.";
    case "table_citation_mismatch": return "Ссылки модели не подтверждают выбранные строки таблицы. Сверьте источники и повторите запрос.";
    case "table_refusal_mismatch": return "Модель сообщила о нехватке данных, но включила утверждения, расчёты или файлы. Проверьте исходную таблицу.";
    case "source_scope_unconfirmed": return "В цитируемых фрагментах нет всех обязательных меток. Проверьте названия и наличие данных по нужной группе.";
    case "insufficient_evidence": return "Для ответа не хватило данных. Проверьте период, показатели и документы в выбранных коллекциях.";
    case "undefined_calculation": return "Для расчёта требуется деление на ноль. Проверьте исходные значения.";
    case "calculation_mismatch": return "Результат модели не совпал с пересчётом по формуле. Проверьте числа, порядок операндов и единицы измерения.";
    case "source_out_of_scope": return "Ссылку на источник подтвердить не удалось. Проверьте документы этого запуска.";
    case "invalid_json": return structureError;
    case "schema_invalid": return schemaWarning(receipt?.data?.schemaIssue);
    default: return null;
  }
}
