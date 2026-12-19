import type { AgatStore } from "./database.js";
import type { ModelJournalQuery } from "./model-journal-query.js";

type Row = Record<string,unknown>;
const pageSize = 30;
// Only a confirmed amount releases a hold. Local calls and pre-send
// rejections already contribute zero to the budget.
const confirmed = "status IN ('settled','failed_settled')";
// Both databases divide integer operands as integers. Splitting a charge
// before adding avoids a signed 64-bit SUM overflow on SQLite. The driver
// must not convert either sum to a floating-point number before addition.
const radix = 1_000_000_000n;
function columns(name: string, when?:string) {
  const value = (op:string) => when ? `CASE WHEN ${when} THEN charged_micros ${op} ${radix} ELSE 0 END`
    : `charged_micros ${op} ${radix}`;
  return `CAST(SUM(${value("/")}) AS TEXT) AS ${name}_high, CAST(SUM(${value("%")}) AS TEXT) AS ${name}_low`;
}
function amount(row: Row, name: string) {
  const n = BigInt(String(row[name+"_high"] ?? 0))*radix + BigInt(String(row[name+"_low"] ?? 0));
  if (n < 0n) throw new Error("Недопустимая сумма в журнале вызовов");
  return n;
}
function wire(n: bigint) {
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString();
}

export const costColumns = columns("spent") + ", " + columns("confirmed",confirmed);
export function modelSpend(row: Row) {
  const spent = amount(row,"spent"), settled = amount(row,"confirmed");
  if (spent < settled) throw new Error("Недопустимая сумма в журнале вызовов");
  return {spentMicros:wire(spent), confirmedMicros:wire(settled), heldMicros:wire(spent-settled)};
}

const capacityColumns = [columns("spent"), columns("connection","connection_id=?"), columns("run","run_id=?")].join(", ");
export function fitsModelBudget(db: AgatStore["db"], project: string, connectionId: string, runId: string,
  reserve: number, projectLimit: number, connectionLimit: number, runLimit: number) {
  const totals = db.prepare(`SELECT ${capacityColumns} FROM model_calls WHERE project_id=?`)
    .get(connectionId,connectionId,runId,runId,project)!;
  const extra = BigInt(reserve);
  return amount(totals,"spent")+extra <= projectLimit
    && amount(totals,"connection")+extra <= connectionLimit && amount(totals,"run")+extra <= runLimit;
}

export class ModelJournalCursorError extends Error {}

export function modelCallPage(db: AgatStore["db"], project: string, query: ModelJournalQuery) {
  const args = [project];
  let filter = query.calls === "held" ? ` AND charged_micros>0 AND NOT (${confirmed})` : "";
  if (query.before) {
    // A settlement can change status between pages, but never the sort key.
    const cursor = db.prepare("SELECT created_at FROM model_calls WHERE project_id=? AND id=?").get(project,query.before);
    if (!cursor) throw new ModelJournalCursorError("Обновите страницу журнала вызовов");
    filter += " AND (created_at < ? OR (created_at = ? AND id < ?))";
    args.push(String(cursor.created_at),String(cursor.created_at),query.before);
  }
  const rows = db.prepare(`SELECT id, connection_id, revision, run_id, status, charged_micros, details_json, created_at
    FROM model_calls WHERE project_id=?${filter}
    ORDER BY created_at DESC, id DESC LIMIT ${pageSize + 1}`).all(...args);
  const shown = rows.slice(0,pageSize);
  const ids = [...new Set(shown.map(row=>String(row.run_id)))];
  // Include the other stages of each run even if this page hides them.
  const runs = new Map(ids.length ? db.prepare(`SELECT run_id, ${costColumns}
    FROM model_calls WHERE project_id=? AND run_id IN (${ids.map(()=>"?").join(",")})
    GROUP BY run_id`).all(project,...ids).map(row=>[String(row.run_id),modelSpend(row)] as const) : []);
  const calls = shown.map(({details_json,...row}) => {
    const runSpend = runs.get(String(row.run_id));
    if (!runSpend) throw new Error("Не удалось проверить сумму по запуску");
    return Object.assign(row, {charged_micros:Number(row.charged_micros), runSpend, details:JSON.parse(String(details_json))});
  });
  return {calls, callFilter:query.calls, nextBefore:rows.length>pageSize ? String(shown.at(-1)!.id) : null};
}
