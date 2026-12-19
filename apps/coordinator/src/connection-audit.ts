import type { AgatStore } from "./database.js";

const events = {
  "mcp.server.created":"create",
  "mcp.server.updated":"update",
  "mcp.server.disabled":"disable",
  "mcp.server.deleted":"delete",
  "mcp.policy.updated":"policy",
  "a2a.remote.created":"create",
  "a2a.remote.updated":"update",
  "a2a.remote.disabled":"disable",
  "a2a.remote.deleted":"delete",
} as const;
type EventName = keyof typeof events;
type Kind = "mcp" | "a2a" | "model";
const modelActions = ["create","update","disable","rotate","tariff","retire","restore"] as const;
// Reuse the exact predicate for the partial index and both event reads.
export const connectionChangeTypes = Object.keys(events).map(type=>"'"+type+"'").join(",");
const configuration = "action IN (" + modelActions.map(action=>"'"+action+"'").join(",") + ")";

// Keep the PG 17 catalog form as the single source for DDL, admission
// and reads on older schemas. Only extract the coordinator's UUID field.
// Never cast damaged legacy data to json. Validate the parsed event below.
export function connectionEventTarget(postgres: boolean) {
  if (!postgres) {
    const key = (name: string) => `CASE WHEN json_valid(data_json) THEN json_extract(data_json, '$.${name}') END`;
    return `(CASE WHEN substr(type,1,3)='mcp' THEN ${key("serverId")} ELSE ${key("remoteId")} END)`;
  }
  const types = Object.keys(events).map(type=>`'${type}'::text`).join(", ");
  const key = (name: string) => `"substring"(data_json, '"${name}"[[:space:]]*:[[:space:]]*"([0-9a-f-]{36})"'::text)`;
  return `CASE
    WHEN (type = ANY (ARRAY[${types}])) THEN
    CASE
        WHEN (substr(type, 1, 3) = 'mcp'::text) THEN ${key("serverId")}
        ELSE ${key("remoteId")}
    END
    ELSE NULL::text
END`;
}

export function connectionEventSql(postgres: boolean, continuation: boolean, projected = postgres) {
  const target = projected ? "connection_target" : connectionEventTarget(postgres);
  return `SELECT CAST(id AS TEXT) AS event_id,type,created_at,data_json FROM events
    WHERE project_id=? AND type IN (${connectionChangeTypes}) AND ${target}=?
    ${continuation ? "AND id<?" : ""} ORDER BY id DESC LIMIT ?`;
}

export function eventCursor(id: string) {
  return /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id)<=9223372036854775807n;
}

function actor(input: unknown) {
  return typeof input==="string" && input.trim() ? input.trim().slice(0,200) : null;
}

function modelChanges(store: AgatStore, project: string, id: string, limit: number, after?: string) {
  // Budget edits and receipt settlements use other kinds of target id.
  const scope = "project_id=? AND target=? AND " + configuration;
  const args: (number|string)[] = [project,id];
  if (after) {
    const cursor = store.db.prepare(`SELECT revision,created_at FROM model_audit WHERE ${scope} AND id=?`)
      .get(project,id,after);
    if (!cursor) return "invalid-cursor";
    args.push(Number(cursor.revision),String(cursor.created_at),after);
  }
  const seek = after ? " AND (revision,created_at,id)<(?,?,?)" : "";
  return store.db.prepare(`SELECT id,actor,action,revision,created_at FROM model_audit WHERE ${scope}${seek}
    ORDER BY revision DESC,created_at DESC,id DESC LIMIT ?`).all(...args,limit).map(row=>({
      id:String(row.id), kind:"model" as const, createdAt:String(row.created_at),
      action:row.action as typeof modelActions[number], actor:actor(row.actor), revision:Number(row.revision),
    }));
}

function projectEvent(row: Record<string,unknown>, project:string, kind:Exclude<Kind,"model">, id:string) {
  const type=String(row.type);
  if (!Object.hasOwn(events,type) || !type.startsWith(kind+".")) return null;
  let data: Record<string,unknown>;
  try { data = JSON.parse(String(row.data_json)); } catch { return null; }
  if (!data || data.projectId!==project || data[kind==="mcp" ? "serverId" : "remoteId"]!==id) return null;
  // Older records can omit the actor or version. Never substitute a current
  // value or forward the original message, address, credential or tool data.
  const changed = typeof data.updatedAt==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(data.updatedAt)
    && Number.isFinite(Date.parse(data.updatedAt)) ? data.updatedAt : null;
  const hash = typeof data.settingsRevision==="string" && /^[a-f0-9]{64}$/.test(data.settingsRevision)
    ? data.settingsRevision : null;
  return {
    id:String(row.event_id), kind, createdAt:String(row.created_at), action:events[type as EventName],
    actor:actor(data.actor), enabled:typeof data.enabled==="boolean" ? data.enabled : null,
    revision:kind==="mcp" ? hash : changed,
  };
}

export function connectionChanges(store: AgatStore, project: string, kind: Kind, id: string, limit: number, after?: string) {
  if (kind==="model") return modelChanges(store,project,id,limit,after);
  // Preserve the full event sequence on both backends, including 64-bit ids.
  const select = `SELECT CAST(id AS TEXT) AS event_id,type,created_at,data_json FROM events
    WHERE project_id=? AND type IN (${connectionChangeTypes})`;
  if (after) {
    const cursor=store.db.prepare(select+" AND id=?").get(project,after);
    if (!cursor || !projectEvent(cursor,project,kind,id)) return "invalid-cursor";
  }
  const result: NonNullable<ReturnType<typeof projectEvent>>[] = [];
  let before=after;
  const chunk = Math.max(limit,32);
  // A rolling deployment can read an admitted pre-projection database.
  const postgres = store.db.dialect==="postgresql";
  const projected = postgres && store.db.prepare("PRAGMA table_info(events)").all().some(c=>c.name==="connection_target");
  while (result.length<limit) {
    const args=before ? [project,id,before] : [project,id];
    const rows=store.db.prepare(connectionEventSql(postgres,!!before,projected)).all(...args,chunk);
    for (const row of rows) {
      const event = projectEvent(row,project,kind,id);
      if (event) result.push(event);
      if (result.length===limit) break;
    }
    if (rows.length<chunk) break;
    before=String(rows.at(-1)!.event_id);
  }
  return result;
}
