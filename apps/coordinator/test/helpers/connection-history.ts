import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mcpStartWindowSql } from "../../src/mcp-start-limit.js";
import { connectionEventSql } from "../../src/connection-audit.js";
import { connectionHistorySql, connectionUsage } from "../../src/connection-registry.js";
import type { AgatStore } from "../../src/database.js";

export async function checkConnectionHistory(store: AgatStore, reader: AgatStore, project: string,
  model: string, remote: string, mcp: string, analyzePostgres?: () => Promise<void>) {
  const postgres = !!analyzePostgres;
  const prefix = randomUUID().slice(0,24);
  const rowNumber = postgres ? "lpad(CAST(n AS text),12,'0')" : "printf('%012d',n)";
  const at = "2026-01-01T00:00:00.000Z";
  const key = (n: number) => prefix + String(n).padStart(12, "0");
  const series = `WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n<10000),
    rows AS (SELECT ? || ${rowNumber} AS k, CAST(? AS text) AS project, CAST(? AS text) AS target, CAST(? AS text) AS at FROM series)`;
  store.db.prepare(`${series} INSERT INTO model_calls(id,project_id,connection_id,revision,run_id,stage_id,
    context_sha256,status,charged_micros,details_json,created_at)
    SELECT k,project,target,1,'missing',k,'digest','settled',0,'{}',at FROM rows`).run(prefix,project,model,at);
  store.db.prepare(`${series} INSERT INTO mcp_tool_calls(id,project_id,run_id,stage_id,lease_id,node_id,client_call_id,
    server_id,server_name,tool_name,public_name,risk,policy,status,arguments_blob,expires_at,created_at,updated_at)
    SELECT k,project,'missing','stage','lease','node',k,target,'tools','tool','label','low',
      'approval','completed','fixture',at,at,at FROM rows`).run(prefix,project,mcp,at);
  // 7,000 older and 500 recent admissions, followed by 2,500 rows that
  // never started. The history cursor and admission order are independent.
  const earlier = "2025-12-31T23:59:59.000Z";
  store.db.prepare(`UPDATE mcp_tool_calls SET started_at = CASE WHEN id < ? THEN ? ELSE ? END
    WHERE project_id = ? AND server_id = ? AND id < ?`).run(key(7001),earlier,at,project,mcp,key(7501));
  const other = randomUUID(), later = "2026-01-02T00:00:00.000Z";
  store.db.prepare(`INSERT INTO mcp_tool_calls(id,project_id,run_id,stage_id,lease_id,node_id,client_call_id,
    server_id,server_name,tool_name,public_name,risk,policy,status,arguments_blob,expires_at,created_at,updated_at,started_at)
    SELECT ?,project_id,run_id,stage_id,lease_id,node_id,?,?,
      server_name,tool_name,public_name,risk,policy,status,arguments_blob,expires_at,created_at,updated_at,?
    FROM mcp_tool_calls WHERE id=?`).run(key(10001),key(10001),other,later,key(1));
  store.db.prepare(`${series} INSERT INTO a2a_outbound_tasks(id,project_id,remote_id,context_id,client_message_id,
    state,request_sha256,request_blob,response_blob,trace_id,actor_subject,actor_display,created_at,updated_at)
    SELECT k,project,target,k,k,'TASK_STATE_COMPLETED','digest','request','response',k,'test','Test',at,at FROM rows`)
    .run(prefix,project,remote,at);

  // The project has many setting changes, but only one for this server.
  store.db.prepare(`${series} INSERT INTO events(type,project_id,level,message,data_json,created_at)
    SELECT 'mcp.server.updated',project,'info','settings',
      '{"projectId":"' || project || '","serverId":"' || k || '"}',at FROM rows`).run(prefix,project,mcp,at);

  const logs = [
    ["model",model,"idx_model_calls_history"],
    ["mcp",mcp,"idx_mcp_calls_history"],
    ["a2a",remote,"idx_a2a_outbound_history"],
  ] as const;
  function verifyPage(kind: typeof logs[number][0], id: string, after?: string) {
    const result = connectionUsage(reader,project,{kind,id,section:"history",after});
    assert.ok(result && result !== "invalid-cursor");
    const expected = Array.from({length:30}, (_,i) => key((after ? 1000 : 10000) - i));
    assert.deepEqual(result.items.map(row=>row.id),expected);
    assert.equal(result.next,expected.at(-1));
  }
  if (analyzePostgres) {
    // Immediately after bulk loading the planner may still prefer a sort.
    for (const [kind,id] of logs) verifyPage(kind,id,key(1001));
    await analyzePostgres();
  }
  const windowSql = mcpStartWindowSql(reader.db.dialect);
  for (const [offset, boundary] of [[0,at], [59,at], [499,at], [500,earlier], [7499,earlier], [7500,null]] as const) {
    assert.equal(reader.db.prepare(windowSql).get(project,mcp,offset)?.boundary,boundary);
  }
  assert.equal(reader.db.prepare(windowSql).get(project,other,0)?.boundary,later);
  assert.equal(reader.db.prepare(windowSql).get(project,other,1)?.boundary,null);
  assert.equal(reader.db.prepare(windowSql).get("absent-"+project,mcp,0)?.boundary,null);
  const explainWindow = postgres ? "EXPLAIN (COSTS OFF) " : "EXPLAIN QUERY PLAN ";
  const windowPlan = reader.db.prepare(explainWindow+windowSql).all(project,mcp,59)
    .map(row => row.detail ?? row["QUERY PLAN"]).join("\n");
  assert.match(windowPlan,/idx_mcp_calls_starts/,windowPlan);
  assert.match(windowPlan, postgres ? /Index Cond:.*project_id.*server_id/ : /SEARCH .*project_id=\? AND server_id=\?/);
  assert.doesNotMatch(windowPlan,/TEMP B-TREE|SCAN mcp_tool_calls\b|\bSort\b/i);
  for (const after of [undefined,"9223372036854775807"]) {
    const args=after ? [project,mcp,after,32] : [project,mcp,32];
    const query=connectionEventSql(postgres,!!after);
    const explain=postgres ? "EXPLAIN (COSTS OFF) " : "EXPLAIN QUERY PLAN ";
    const plan=reader.db.prepare(explain+query).all(...args).map(row=>row.detail ?? row["QUERY PLAN"]).join("\n");
    assert.match(plan,/idx_connection_setting_events/);
    assert.match(plan,postgres ? /Index Cond:.*connection_target/ : /<expr>=\?/);
    assert.doesNotMatch(plan,/TEMP B-TREE|\bSort\b/);
    if (after) assert.match(plan,postgres ? /Index Cond:.*id </ : /id<\?/);
    const selected=reader.db.prepare(query).all(...args);
    assert.ok(selected.some(row=>row.type==="mcp.server.created"));
    assert.ok(selected.every(row=>JSON.parse(String(row.data_json)).serverId===mcp));
  }
  for (const [kind,id,index] of logs) {
    for (const after of [undefined,key(1001)]) {
      const args = after ? [project,id,at,after,31] : [project,id,31];
      const explain = postgres ? "EXPLAIN (COSTS OFF) " : "EXPLAIN QUERY PLAN ";
      const plan = reader.db.prepare(explain+connectionHistorySql(kind,!!after))
        .all(...args).map(row=>row.detail ?? row["QUERY PLAN"]).join("\n");
      assert.ok(plan.includes(index),plan);
      assert.doesNotMatch(plan,/TEMP B-TREE|SCAN c\b|\bSort\b/);
      if (after) assert.match(plan,postgres ? /Index Cond:.*ROW\([^)]*created_at, [^)]*id\) </ : /\(created_at,id\)\s*</);
      verifyPage(kind,id,after);
    }
  }
}
