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
const incomplete = { error: "table_coverage_incomplete" } as const;
export type TableEvidence = ComparisonMatch | typeof missing | typeof ambiguous | typeof incomplete;

type FileIdentity = Pick<KnowledgeSource["provenance"], "projectId" | "collectionId" | "documentId" | "documentSha256" | "originalSha256" | "extraction">;
export type TableDocument = FileIdentity & { content: string };
export type TableInventory = (sheet: string) => Iterable<TableDocument | null>;
export const TABLE_MAX_FILES = 64;
export const TABLE_MAX_CHARACTERS = 4_000_000;
const identity = (p: FileIdentity) => JSON.stringify([p.projectId, p.collectionId, p.documentId, p.originalSha256,
  p.documentSha256, p.extraction?.extractionRevision, p.extraction?.profile]);

// A fragment can attest only to complete cell lines. The collection check
// also reassembles consecutive segments to detect competing labels with
// whitespace or long values. It never supplies a marker to the model.
const cellLine = /^([A-Z]{1,3})([1-9][0-9]{0,4}) \[(text|n|s|str|inlineStr|d|b)(?:; style=\d{1,6})?\](?: \(часть (\d+)\/(\d+)\))? = ("(?:[^"\\]|\\.)*")$/u;
function readCells(sheet: Sheet, content: string, name: string, marker?: string): boolean {
  const prefix = JSON.stringify(name) + "!";
  let segment: { address: string; type: string; count: number; next: number; text: string } | undefined;
  for (const line of content.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const match = cellLine.exec(line.slice(prefix.length));
    if (!match) {
      if (marker === undefined) return false;
      continue;
    }
    const [, column, rowText, type, index, count, literal] = match;
    const address = column! + rowText;
    let value: string;
    try { value = JSON.parse(literal!); } catch { return false; }
    if (index) {
      if (marker !== undefined) continue;
      segment ??= { address, type: type!, count: Number(count), next: 1, text: "" };
      if (segment.address !== address || segment.type !== type || segment.count !== Number(count)
        || segment.next !== Number(index) || segment.next > segment.count) return false;
      segment.text += value;
      if (segment.next++ < segment.count) continue;
      value = segment.text;
      segment = undefined;
    } else if (segment) return false;
    const number = Number(rowText);
    const row = sheet.get(number) ?? new Map<string, Cell>();
    sheet.set(number, row);
    const cell = row.get(column!);
    if (cell) {
      // Overlapping chunks and repeated retrievals refer to the same cell.
      if (marker === undefined || cell.value !== value || cell.type !== type) return false;
      cell.markers.add(marker);
    } else {
      row.set(column!, { address, value, type: type!, markers: new Set(marker === undefined ? [] : [marker]) });
    }
  }
  return segment === undefined;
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
  const groupLabel = normalizeLabel(table.group);
  const periods = [table.firstPeriod, table.secondPeriod].map(normalizeLabel);
  if (columns.some(c => c.length !== 1)) {
    // An unrelated department cannot compete, even in a poorly labelled file.
    const groups = new Set(columns[0]), dates = new Set(columns[1]);
    for (const [n, row] of sheet) {
      if (n === 1) continue;
      let matchingGroup = false, matchingPeriod = false;
      for (const [column, cell] of row) {
        if (groups.has(column) && normalizeLabel(cell.value) === groupLabel) matchingGroup = true;
        if (dates.has(column) && periods.includes(normalizeLabel(cell.value))) matchingPeriod = true;
        if (matchingGroup && matchingPeriod) return ambiguous;
      }
    }
    return undefined;
  }
  const [group, period, value] = columns.map(c => c[0]!) as [string, string, string];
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

/** Return only the chunk IDs covering each required cell, never an answer.
 * This is a selection hint over eligible search candidates. The complete
 * inventory check and the proof from the actual returned hits remain mandatory. */
export function tableCellCandidates(table: TableComparison,
  documents: Iterable<ReadonlyArray<{ id: string; content: string }>>): ReadonlySet<string>[] | undefined {
  let cells: ReadonlySet<string>[] | undefined;
  for (const chunks of documents) {
    const sheet: Sheet = new Map();
    for (const chunk of chunks) {
      if (!readCells(sheet, chunk.content, table.sheet, chunk.id)) return undefined;
    }
    const match = matchSheet(table, sheet);
    if (!match) continue;
    if (cells || "error" in match) return undefined;
    cells = match.required.map(cell => cell.markers);
  }
  return cells;
}

/** Resolve citations first. The coordinator also supplies the complete
 * in-scope inventory. Offline trace checks can replay fragment checks only. */
export function tableReportEvidence(table: TableComparison, sources: readonly KnowledgeSource[], inventory?: TableInventory): TableEvidence {
  const sheets = new Map<string, Sheet>();
  for (const source of sources) {
    const p = source.provenance;
    const profile = p.extraction?.profile;
    if (profile !== "xlsx-values.v1" && !(profile === "csv-values.v1" && table.sheet === "CSV")) continue;
    if (!p.originalSha256 || !source.content || createHash("sha256").update(source.content).digest("hex") !== p.chunkSha256) return missing;
    const key = identity(p);
    const sheet = sheets.get(key) ?? new Map<number, Row>();
    sheets.set(key, sheet);
    if (!readCells(sheet, source.content, table.sheet, source.marker)) return ambiguous;
  }
  let result: TableEvidence | undefined, key: string | undefined;
  for (const [id, sheet] of sheets) {
    const match = matchSheet(table, sheet);
    if (!match) continue;
    if (result) return ambiguous;
    result = match;
    key = id;
  }
  if (!result) return missing;
  if ("error" in result || !inventory) return result;

  let verified = false;
  for (const file of inventory(table.sheet)) {
    if (!file || createHash("sha256").update(file.content).digest("hex") !== file.documentSha256) return incomplete;
    const sheet: Sheet = new Map();
    if (!readCells(sheet, file.content, table.sheet)) return incomplete;
    const match = matchSheet(table, sheet);
    if (identity(file) !== key) {
      if (match) return ambiguous;
      continue;
    }
    if (!match || verified) return incomplete;
    if ("error" in match) return match;
    // The cited chunks must be exact slices of the same current revision.
    for (const source of sources) {
      if (identity(source.provenance) !== key) continue;
      const { charStart, charEnd } = source.provenance;
      if (!Number.isSafeInteger(charStart) || !Number.isSafeInteger(charEnd) || charStart < 0
        || charStart >= charEnd || charEnd > file.content.length || file.content.slice(charStart, charEnd) !== source.content) {
        return incomplete;
      }
    }
    verified = true;
  }
  return verified ? result : incomplete;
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
