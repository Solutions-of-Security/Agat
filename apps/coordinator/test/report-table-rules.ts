import { createHash } from "node:crypto";
import { TABLE_REPORT_INPUT_CONTRACT, tableSearchInput, type BusinessReport } from "../src/business-contracts.js";
import { tableReportEvidence } from "../src/business-report-table.js";
import { chooseTableChunks } from "../src/knowledge-table-ranking.js";
import type { KnowledgeSource } from "../src/types.js";

function refuse(reason: string): BusinessReport {
  return { schemaVersion: "business-report.v1", status: "insufficient", summary: "Сравнение невозможно.",
    claims: [], calculations: [], artifactRefs: [], limitations: [reason] };
}

// Evaluation only. Neither the expected answer nor the full inventory is available to the candidate.
// The caller must select current-attempt hits and independently verify any proposed result.
export function tableRulesDraft(input: string, sources: readonly KnowledgeSource[]): BusinessReport | undefined {
  let table;
  try { table = tableSearchInput(TABLE_REPORT_INPUT_CONTRACT, input); } catch { return; }
  if (!table || !sources.length || sources.length > 20) return;
  const scores = new Map<string, number>();
  for (const source of sources) {
    if (!/^K[1-9][0-9]{0,7}$/.test(source.marker) || scores.has(source.marker) || !source.content
      || createHash("sha256").update(source.content).digest("hex") !== source.provenance.chunkSha256) return;
    scores.set(source.marker, 1);
  }
  const evidence = tableReportEvidence(table, sources);
  if ("error" in evidence) return refuse(evidence.error === "table_evidence_ambiguous"
    ? "В полученных фрагментах есть неоднозначные строки или заголовки."
    : "В полученных фрагментах нет однозначной пары чисел с заголовками и обоими периодами.");
  const sourceRefs = chooseTableChunks(evidence.required.map(cell => cell.markers), scores, 20);
  if (!sourceRefs) return;
  const metricRefs = sourceRefs.filter(ref => evidence.values.some(cell => cell.markers.has(ref)));
  const [a, b] = evidence.operands;
  const { operation } = table;
  if ((operation === "percent_change" && a === 0) || (operation === "ratio" && b === 0)) {
    return refuse("Знаменатель равен нулю.");
  }
  let result: number;
  switch (operation) {
    case "sum": result = a + b; break;
    case "difference": result = a - b; break;
    case "ratio": result = a / b; break;
    case "percent_change": result = (b - a) / Math.abs(a) * 100; break;
    case "percentage_points": result = (b - a) * 100; break;
  }
  if (!Number.isFinite(result) || Math.abs(result) > 1e15) return;
  const [first, second] = evidence.values;
  return {
    schemaVersion: "business-report.v1", status: "ready", summary: "Сравнение показателя «" + table.valueColumn + "» для группы «" + table.group + "».",
    claims: [{ id: "fact", text: `На листе «${table.sheet}» за «${table.firstPeriod}» указано ${a} (${first.address}), `
      + `за «${table.secondPeriod}» указано ${b} (${second.address}).`, sourceRefs: metricRefs }],
    calculations: [{ id: "calc", operation, operands: [a, b], result, sourceRefs }],
    limitations: ["Расчёт учитывает только структурированные параметры сравнения."], artifactRefs: [],
  };
}
