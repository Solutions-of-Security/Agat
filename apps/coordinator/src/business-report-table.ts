import { createHash } from "node:crypto";
import type { BusinessReport } from "./business-contracts.js";
import type { KnowledgeSource } from "./types.js";

export interface TableComparison {
  sheet: string;
  groupColumn: string;
  group: string;
  periodColumn: string;
  firstPeriod: string;
  secondPeriod: string;
  valueColumn: string;
  operation: BusinessReport["calculations"][number]["operation"];
}

export const normalizeLabel = (s: string) => s.normalize("NFC").trim().toLowerCase().replace(/\s+/gu, " ");

export function distinctTableSelectors(table: TableComparison): boolean {
  return new Set([table.groupColumn, table.periodColumn, table.valueColumn].map(normalizeLabel)).size === 3
    && normalizeLabel(table.firstPeriod) !== normalizeLabel(table.secondPeriod);
}

interface Cell {
  address: string;
  value: string;
  type: string;
  markers: Set<string>;
}
type Row = Map<string, Cell>;
type Sheet = Map<number, Row>;

interface ComparisonMatch {
  table: TableComparison;
  operands: [number, number];
  values: [Cell, Cell];
  required: Cell[];
}
const ambiguous = { error: "table_evidence_ambiguous" } as const;
const missing = { error: "table_evidence_missing" } as const;
export type TableEvidence = ComparisonMatch | typeof missing | typeof ambiguous;

// knowledge-tables.ts serializes one JSON string per complete cell. The sheet
// prefix is also a JSON literal. Neither explanatory lines nor segmented values
// nor embedded newlines in a quoted string can supply a second cell.
const cellLine = /^([A-Z]{1,3})([1-9][0-9]{0,4}) \[(text|n|s|str|inlineStr|d|b)(?:; style=\d{1,6})?\] = ("(?:[^"\\]|\\.)*")$/u;
function readCells(sheet: Sheet, source: KnowledgeSource, name: string): boolean {
  const prefix = JSON.stringify(name) + "!";
  for (const line of source.content!.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const match = cellLine.exec(line.slice(prefix.length));
    if (!match) continue;
    const [, column, rowText, type, literal] = match;
    let value: string;
    try { value = JSON.parse(literal!); } catch { continue; }
    const number = Number(rowText);
    const row = sheet.get(number) ?? new Map<string, Cell>();
    sheet.set(number, row);
    const cell = row.get(column!);
    if (cell) {
      // Overlapping chunks and repeated retrievals refer to the same cell.
      if (cell.value !== value || cell.type !== type) return false;
      cell.markers.add(source.marker);
    } else {
      row.set(column!, { address: column! + rowText, value, type: type!, markers: new Set([source.marker]) });
    }
  }
  return true;
}

// Compare decimal digits after removing insignificant zeroes. Avoid accepting
// a different value rounded to the same JS number, or an underflow as zero.
function decimalKey(text: string): string | undefined {
  const match = /^([+-]?)(\d*\.?\d+|\d+\.)(?:[eE]([+-]?\d{1,3}))?$/.exec(text);
  if (!match) return undefined;
  const digits = match[2]!.replace(".", "").replace(/^0+/, "");
  if (!digits) return "0";
  const significant = digits.replace(/0+$/, "");
  const scale = (match[2]!.split(".")[1]?.length ?? 0) - Number(match[3] ?? 0);
  return (match[1] === "-" ? "-" : "") + significant + "e" + (digits.length - significant.length - scale);
}

function metric(cell: Cell): number | undefined {
  if (cell.type !== "n" && cell.type !== "text") return undefined;
  const text = cell.value.trim();
  const n = Number(text);
  if (!Number.isFinite(n) || Math.abs(n) > 1e12 || decimalKey(text) !== decimalKey(String(n))) return undefined;
  return n;
}

function matchSheet(table: TableComparison, sheet: Sheet): TableEvidence | undefined {
  const header = sheet.get(1);
  if (!header) return undefined;
  const columns = [table.groupColumn, table.periodColumn, table.valueColumn].map(normalizeLabel)
    .map(label => [...header].filter(([, cell]) => normalizeLabel(cell.value) === label).map(([column]) => column));
  if (columns.some(c => c.length === 0)) return undefined;
  if (columns.some(c => c.length !== 1)) return ambiguous;
  const [group, period, value] = columns.map(c => c[0]!) as [string, string, string];
  const groupLabel = normalizeLabel(table.group);
  const periods = [table.firstPeriod, table.secondPeriod].map(normalizeLabel);
  const selected = new Map<string, Row>();
  for (const [n, row] of sheet) {
    if (n === 1 || normalizeLabel(row.get(group)?.value ?? "") !== groupLabel) continue;
    const label = normalizeLabel(row.get(period)?.value ?? "");
    if (!periods.includes(label)) continue;
    if (selected.has(label)) return ambiguous;
    selected.set(label, row);
  }
  // One requested row still makes this a competing source if another
  // document also contains data for this group and period.
  if (selected.size === 0) return undefined;
  const first = selected.get(periods[0]!), second = selected.get(periods[1]!);
  const a = first?.get(value), b = second?.get(value);
  if (!first || !second || !a || !b) return missing;
  const x = metric(a), y = metric(b);
  if (x === undefined || y === undefined) return missing;
  if (table.operation === "percentage_points" && (x < 0 || x > 1 || y < 0 || y > 1)) return missing;
  const required = [header, first, second].flatMap(row => [row.get(group)!, row.get(period)!, row.get(value)!]);
  return { table, operands: [x, y], values: [a, b], required };
}

/** Resolve the requested cells across current, retrieved chunks only.
 * Never join two documents, revisions or sheets. Do not let an agent hide
 * conflicting rows by omitting a retrieved marker from the final answer. */
export function tableReportEvidence(table: TableComparison, sources: readonly KnowledgeSource[]): TableEvidence {
  const sheets = new Map<string, Sheet>();
  for (const source of sources) {
    const p = source.provenance;
    const profile = p.extraction?.profile;
    if (profile !== "xlsx-values.v1" && !(profile === "csv-values.v1" && table.sheet === "CSV")) continue;
    if (!p.originalSha256 || !source.content || createHash("sha256").update(source.content).digest("hex") !== p.chunkSha256) return missing;
    const key = JSON.stringify([p.projectId, p.collectionId, p.documentId, p.originalSha256, p.documentSha256, p.extraction!.extractionRevision]);
    const sheet = sheets.get(key) ?? new Map<number, Row>();
    sheets.set(key, sheet);
    if (!readCells(sheet, source, table.sheet)) return ambiguous;
  }
  let result: TableEvidence | undefined;
  for (const sheet of sheets.values()) {
    const match = matchSheet(table, sheet);
    if (!match) continue;
    if (result) return ambiguous;
    result = match;
  }
  return result ?? missing;
}

export function tableReportError(report: BusinessReport, evidence: TableEvidence): string | undefined {
  if ("error" in evidence) return evidence.error;
  const [calculation] = report.calculations;
  if (report.calculations.length !== 1 || !calculation || calculation.operation !== evidence.table.operation
    || calculation.operands.some((n, i) => n !== evidence.operands[i])) return "table_calculation_mismatch";
  const cited = (cell: Cell) => calculation.sourceRefs.some(ref => cell.markers.has(ref));
  if (!evidence.required.every(cited)
    || calculation.sourceRefs.some(ref => !evidence.required.some(cell => cell.markers.has(ref)))
    || report.claims.some(claim => claim.sourceRefs.some(ref => !evidence.values.some(cell => cell.markers.has(ref))))) {
    return "table_citation_mismatch";
  }
  return undefined;
}
