import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
