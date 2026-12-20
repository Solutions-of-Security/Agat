// Run and stage references on historical events are separate foreign keys.
// Filter before ordering, limiting or advancing the event cursor.
export const EVENT_STAGE_SCOPE = `(e.stage_id IS NULL OR EXISTS (
  SELECT 1 FROM stages event_stage WHERE event_stage.id = e.stage_id AND event_stage.run_id = e.run_id
))`;

// "global" is both the historic shared scope and a valid project ID.
// Keep project routing keys in sync with AgatStore.addEvent. Look at top-level
// keys only: a shared notice may include the operator's credential in
// identityActor. Malformed legacy metadata cannot establish a shared scope.
const PROJECT_EVENT_KEYS = "'projectId', 'processId', 'agentId', 'credentialId'";

function sharedEventScope(postgres: boolean): string {
  const unowned = postgres
    ? `CASE WHEN pg_input_is_valid(e.data_json, 'jsonb') THEN
        jsonb_typeof(e.data_json::jsonb) = 'object'
        AND NOT jsonb_exists_any(e.data_json::jsonb, ARRAY[${PROJECT_EVENT_KEYS}])
      ELSE FALSE END`
    : `CASE WHEN json_valid(e.data_json) THEN
        json_type(e.data_json) = 'object'
        AND NOT EXISTS (SELECT 1 FROM json_each(e.data_json) field WHERE field.key IN (${PROJECT_EVENT_KEYS}))
      ELSE FALSE END`;
  return `e.project_id = 'global' AND e.run_id IS NULL AND e.stage_id IS NULL
    AND (e.type NOT LIKE 'mcp.%' OR e.type IN ('mcp.emergency_deny.enabled', 'mcp.emergency_deny.disabled'))
    AND e.type NOT IN (${SIEM_ACTIONS})
    AND (e.data_json IS NULL OR ${unowned})`;
}

const SIEM_ACTIONS = "'siem.dead_letter.replayed', 'siem.dead_letter.resolved'";

// A dead letter copies the source's scope, including the ambiguous marker.
// Confirm the original owner instead of treating that copy as independent
// evidence. If the source has gone, retain the action for audit only.
function namedGlobalAction(postgres: boolean): string {
  const sourceId = postgres
    ? `CASE WHEN jsonb_typeof(e.data_json::jsonb -> 'eventId') = 'number'
          AND e.data_json::jsonb ->> 'eventId' ~ '^[1-9][0-9]{0,15}$'
        THEN (e.data_json::jsonb ->> 'eventId')::bigint END`
    : `CASE WHEN json_type(e.data_json, '$.eventId') = 'integer' THEN json_extract(e.data_json, '$.eventId') END`;
  return `EXISTS (
    SELECT 1 FROM events src LEFT JOIN runs sr ON sr.id = src.run_id
    WHERE src.id = ${sourceId} AND src.id < e.id AND src.project_id = 'global'
      AND src.type NOT IN (${SIEM_ACTIONS})
      AND (src.stage_id IS NULL OR EXISTS (
        SELECT 1 FROM stages ss WHERE ss.id = src.stage_id AND ss.run_id = src.run_id))
      AND (sr.project_id = 'global' OR (src.run_id IS NULL AND ${namedGlobalEvent(postgres, "src")}))
  )`;
}

// Early databases backfilled every event without a run as 'global'.
// A project using that name may only claim an explicit match or a
// historical reference that still resolves to an object it owns.
function namedGlobalEvent(postgres: boolean, alias: "e" | "src" = "e"): string {
  const data = `${alias}.data_json`;
  const valid = postgres
    ? `pg_input_is_valid(${data}, 'jsonb') AND ${data} IS JSON OBJECT WITH UNIQUE KEYS`
    : `CASE WHEN json_valid(${data}) THEN json_type(${data}) = 'object'
        AND NOT EXISTS (SELECT 1 FROM json_tree(${data}) field
          WHERE typeof(field.key) = 'text' GROUP BY field.parent, field.key HAVING COUNT(*) > 1)
       ELSE FALSE END`;
  const has = (key: string) => postgres
    ? `jsonb_exists(${data}::jsonb, '${key}')`
    : `EXISTS (SELECT 1 FROM json_each(${data}) field WHERE field.key = '${key}')`;
  const value = (key: string) => postgres
    ? `CASE WHEN jsonb_typeof(${data}::jsonb -> '${key}') = 'string' THEN ${data}::jsonb ->> '${key}' END`
    : `(SELECT field.value FROM json_each(${data}) field WHERE field.key = '${key}' AND field.type = 'text')`;
  const belongs = (key: string, table: string) => `EXISTS (
    SELECT 1 FROM ${table} owner_row WHERE owner_row.id = ${value(key)} AND owner_row.project_id = 'global'
  )`;
  const action = alias === "e"
    ? `WHEN e.type IN (${SIEM_ACTIONS}) THEN ${value("projectId")} = 'global' AND ${namedGlobalAction(postgres)}` : "";
  return `CASE WHEN ${valid} THEN CASE ${action}
    WHEN ${has("projectId")} THEN ${value("projectId")} = 'global'
    WHEN ${has("processId")} THEN ${belongs("processId", "processes")}
    WHEN ${has("agentId")} THEN ${belongs("agentId", "agents")}
    WHEN ${has("credentialId")} THEN ${belongs("credentialId", "credentials")}
    ELSE FALSE END ELSE FALSE END`;
}

// Read a single snapshot, preserving the id order across both sources. A row
// cannot belong to both branches: they have different project_id values.
// For the project named "global", use a single seek with both predicates.
export function projectEventQuery(
  postgres: boolean, project: string, page?: { afterId: number; limit: number },
): { sql: string; params: (string | number)[] } {
  const params: (string | number)[] = [];
  const cursor = () => {
    if (!page) return "";
    params.push(page.afterId);
    return "e.id > ? AND ";
  };
  const order = (id: string) => {
    if (!page) return `ORDER BY ${id} DESC LIMIT 80`;
    params.push(page.limit);
    return `ORDER BY ${id} ASC LIMIT ?`;
  };
  const shared = sharedEventScope(postgres);
  const owner = `SELECT e.* FROM events e ${postgres ? "" : "INDEXED BY idx_events_project_stream"}
    LEFT JOIN runs r ON r.id = e.run_id
    WHERE ${cursor()}e.project_id = ? AND (e.run_id IS NULL OR r.project_id = e.project_id)
      AND ${EVENT_STAGE_SCOPE}`;
  params.push(project);
  if (project === "global") {
    return {
      sql: `${owner} AND (e.run_id IS NOT NULL OR ${namedGlobalEvent(postgres)} OR (${shared})) ${order("e.id")}`,
      params,
    };
  }
  // SQLite merges ordered index scans directly. Bound each PostgreSQL input
  // too, even if the planner chooses a final sort instead of a merge append.
  const branch = (sql: string) => postgres ? `(${sql} ${order("e.id")})` : sql;
  const local = branch(owner);
  const notices = branch(`SELECT e.* FROM events e ${postgres ? "" : "INDEXED BY idx_events_shared_stream"}
    WHERE ${cursor()}${shared}`);
  return { sql: `${local} UNION ALL ${notices} ${order("id")}`, params };
}
