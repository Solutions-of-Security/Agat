import { MODEL_CALL_TIMEOUT_MS } from "./model-context.js";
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

// A dead coordinator may leave a durable hold. Waiting longer than the
// executor timeout avoids treating an ordinary cancellation as a lost reply.
// The stage, not the age of the charge, proves the lease has ended.
export function interruptedModelCalls(db: AgatStore["db"], project: string, ids: string[], lock = false) {
  const found = new Set<string>();
  if (!ids.length) return found;
  const rows = db.prepare(`SELECT m.id, m.created_at AS reserved_at, s.updated_at AS stopped_at
    FROM model_calls m JOIN stages s ON s.id=m.stage_id AND s.run_id=m.run_id
    JOIN runs r ON r.id=s.run_id AND r.project_id=m.project_id
    WHERE m.project_id=? AND m.id IN (${ids.map(()=>"?").join(",")})
      AND m.status='reserved' AND m.charged_micros>0 AND s.stage_kind='agent'
      AND s.status IN ('failed','cancelled')
      AND s.node_id IS NULL AND s.lease_id IS NULL AND s.lease_expires_at IS NULL
    ${lock && db.dialect==="postgresql" ? "FOR UPDATE OF s" : ""}`).all(project,...ids);
  const cutoff = Date.now() - MODEL_CALL_TIMEOUT_MS - 30_000;
  const passed = (stamp:unknown) => {
    if (typeof stamp !== "string") return false;
    const time = Date.parse(stamp);
    return time<=cutoff && new Date(time).toISOString()===stamp;
  };
  for (const row of rows) {
    if (passed(row.reserved_at) && passed(row.stopped_at)) found.add(String(row.id));
  }
  return found;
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
  const interrupted = interruptedModelCalls(db, project,
    shown.filter(row=>row.status==="reserved" && Number(row.charged_micros)>0).map(row=>String(row.id)));
  const calls = shown.map(({details_json,...row}) => {
    const runSpend = runs.get(String(row.run_id));
    if (!runSpend) throw new Error("Не удалось проверить сумму по запуску");
    return Object.assign(row, {charged_micros:Number(row.charged_micros), runSpend, details:JSON.parse(String(details_json)),
      ...(interrupted.has(String(row.id)) && {interrupted:true})});
  });
  return {calls, callFilter:query.calls, nextBefore:rows.length>pageSize ? String(shown.at(-1)!.id) : null};
}
