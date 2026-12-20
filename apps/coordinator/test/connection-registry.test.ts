import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { checkConnectionHistory } from "./helpers/connection-history.js";
import { connectionPage, connectionQuery, connectionUsage } from "../src/connection-registry.js";
import { connectionStatus } from "../src/connection-status.js";
import { setProjectPolicy } from "../src/project-transfer-policy.js";
import { setModelPolicy } from "../src/model-transfer-policy.js";
import { AgatApiClient } from "../src/api-client.js";
import { normalizeCatalogTools } from "../src/mcp.js";
import { reconcileModelCall } from "../src/model-reconciliation.js";
import { loadConfig } from "../src/config.js";
import { AgatStore } from "../src/database.js";
import { createCoordinatorServer } from "../src/server.js";
import { close, listen, programmaticFixture } from "./helpers/programmatic-access.js";

const channels = { mcpEnabled: true, a2aEnabled: true, a2aOutboundEnabled: true };
const endpoint = "https://peer.invalid/a2a";
function fixture(t: TestContext) {
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: randomUUID(),
    modelEndpoints: ["https://openrouter.ai/api/v1", endpoint],
    modelA2APolicy: { allowLoopback: false, timeoutMs: 1000, maxResponseBytes: 200000 } });
  t.after(() => store.close());
  store.createProject({id: "other", name: "Other"});
  const bind = (name: string, project = "default") => store.modelConnections.create(project, {
    provider: "openrouter", name, model: "demo/text", upstream: "fixture", apiKey: "test-private-value",
    inputMicros: 1, outputMicros: 2, budgetMicros: 1000,
  }, "admin");
  const card = {name: "Remote", description: "private-description", agentCardUrl: "https://peer.invalid/card",
    interfaceUrl: endpoint, protocolVersion: "1.0", tenant: null, skillId: "review", skillName: "Review",
    inputModes: ["text/plain"], outputModes: ["text/plain"], capabilities: {streaming:false,pushNotifications:false},
    cardSha256: "e".repeat(64)};
  function add(project: string) {
    const model = bind("Review", project);
    const remote = store.createA2ARemote({agentCardUrl: card.agentCardUrl,
      auth: {mode: "bearer", bearerToken: "synthetic-private-token"}}, card, project);
    const mcp = store.createMcpServer({name:"Reports",namespace:"reports",endpoint:"https://tool.invalid/data"}, project);
    return { model, remote, mcp };
  }
  return { store, bind, add, card };
}

test("the project directory reflects existing settings without returning endpoint, auth or catalog data", t => {
  const {store,add,card} = fixture(t);
  const {model,remote,mcp} = add("default");
  const other = add("other");
  const ref = store.modelConnections.create("default", {provider:"a2a",name:"External review",model:remote.id,
    endpoint,upstream:card.cardSha256,priceMicros:10,budgetMicros:500}, "admin");
  const page = () => connectionPage(store,"default",channels,{});
  const {items,next} = page();
  assert.equal(next,null);
  assert.deepEqual(items.map(c=>c.kind),["model","model","a2a","mcp"]);
  assert.deepEqual(new Set(items.map(c=>c.id)),new Set([model.id,ref.id,remote.id,mcp.id]));
  assert.equal(items.find(c=>c.id===ref.id && c.kind==="model")?.name,"External review");
  const direct=items.find(c=>c.id===model.id)!;
  assert.deepEqual(direct,{kind:"model",id:model.id,name:model.name,model:model.model,provider:model.provider,
    reference:model.reference,revision:1,updatedAt:model.updatedAt,enabled:true,channelEnabled:true});
  assert.deepEqual(items[2],{kind:"a2a",id:remote.id,name:remote.name,skillId:"review",
    updatedAt:remote.updatedAt,enabled:true,channelEnabled:true});
  assert.deepEqual(items[3],{kind:"mcp",id:mcp.id,name:mcp.name,namespace:"reports",transport:"http",
    updatedAt:mcp.updatedAt,settingsRevision:mcp.settingsRevision,enabled:true,channelEnabled:true});
  const json = JSON.stringify(items);
  assert.doesNotMatch(json,/private|https:|tool\.invalid|peer\.invalid|auth|token|credential|secret|catalog|key/i);
  for (const entry of Object.values(other)) assert.ok(!json.includes(String(entry.id)));
  store.modelConnections.update("default",model.id,{revision:1,enabled:false},"admin");
  store.updateMcpServer(String(mcp.id),{enabled:false});
  store.updateA2ARemote(String(remote.id),{enabled:false});
  const changed=page().items;
  const edited=changed.find(c=>c.id===model.id)!;
  assert.ok(edited.kind==="model" && edited.revision===2 && !edited.enabled);
  assert.ok(changed[3]?.kind==="mcp" && !changed[3].enabled && changed[3].settingsRevision!==mcp.settingsRevision);
  assert.equal(changed[2]?.enabled,false);
  assert.ok(connectionPage(store,"other",channels,{}).items.every(c=>c.enabled));
  const directOnly=connectionPage(store,"default",{...channels,a2aEnabled:false},{}).items;
  assert.equal(directOnly.find(row=>row.id===ref.id)?.channelEnabled,false);
  assert.equal(directOnly.find(row=>row.id===remote.id)?.channelEnabled,true);
  assert.equal(directOnly.find(row=>row.id===model.id)?.channelEnabled,true);
  const closed=connectionPage(store,"default",{...channels,mcpEnabled:false,a2aOutboundEnabled:false},{}).items;
  assert.deepEqual(closed.filter(c=>c.channelEnabled).map(c=>c.id),[model.id]);
  // The directory does not require decrypting a credential, even for an OAuth registration.
  store.db.prepare("UPDATE a2a_remotes SET auth_mode='oauth2_token_exchange',auth_blob='unreadable' WHERE id=?").run(String(remote.id));
  assert.deepEqual(page().items,changed);
  store.modelConnections.allowlist.splice(0);
  assert.ok(page().items.filter(row=>row.kind==="model").every(row=>!row.channelEnabled));
});

test("stable pagination keeps kind boundaries and never treats a cursor as a project selection", t=>{
  const {store,bind,add}=fixture(t);
  const {remote,mcp}=add("default");
  const other=add("other");
  for (let i=1;i<30;i++) bind("Binding "+i);
  const first=connectionPage(store,"default",channels,{});
  assert.equal(first.items.length,30);
  assert.ok(first.next && first.items.every(c=>c.kind==="model"));
  assert.deepEqual(first.items.map(c=>c.id),first.items.map(c=>c.id).sort());
  const after=connectionQuery(new URLSearchParams({after:first.next}))!;
  const last=connectionPage(store,"default",channels,after);
  assert.deepEqual(last.items.map(c=>c.id),[remote.id,mcp.id]);
  assert.equal(last.next,null);
  const allowed=new Set(Object.values(other).map(c=>c.id));
  assert.ok(connectionPage(store,"other",channels,after).items.every(c=>allowed.has(c.id)));
  assert.equal(connectionPage(store,"default",channels,{kind:"model"}).next,null);
  assert.equal(connectionQuery(new URLSearchParams({kind:"mcp",after:first.next})),null);
  assert.deepEqual(connectionPage(store,"default",channels,{...after,kind:"model"}).items,[]);
});

test("every returned cursor works inside its kind and in the combined directory", t=>{
  const {store,bind,card}=fixture(t);
  const count=31;
  for (let i=0;i<count;i++) {
    bind("Binding "+i);
    const peer={...card,agentCardUrl:card.agentCardUrl+"/"+i,name:"Agent "+i};
    store.createA2ARemote({agentCardUrl:peer.agentCardUrl,auth:{mode:"none"}},peer);
    store.createMcpServer({name:"Server "+i,namespace:"tools"+i,endpoint:"https://tools.invalid/"+i});
  }
  const read=(kind?:string)=>{
    const params=new URLSearchParams(kind ? {kind} : {});
    const ids:string[]=[], cursors:string[]=[];
    for (;;) {
      const parsed=connectionQuery(params);
      assert.ok(parsed,params.toString());
      const page=connectionPage(store,"default",channels,parsed);
      ids.push(...page.items.map(item=>item.kind+"."+item.id));
      if (page.next===null) break;
      assert.equal(page.items.length,30);
      assert.equal(page.next,ids.at(-1));
      assert.ok(!cursors.includes(page.next) && cursors.length<4);
      cursors.push(page.next);
      params.set("after",page.next);
    }
    assert.equal(new Set(ids).size,ids.length);
    return {ids,cursors};
  };
  const groups=["model","a2a","mcp"];
  const pages=groups.map(kind=>{
    const page=read(kind);
    assert.equal(page.ids.length,count);
    assert.equal(page.cursors.length,1);
    assert.ok(page.ids.every(key=>key.startsWith(kind+".")));
    return page;
  });
  const all=read();
  assert.deepEqual(all.cursors.map(c=>c.split(".")[0]),groups);
  assert.deepEqual(all.ids,pages.flatMap(p=>p.ids));
});

test("the directory accepts only authenticated project-scoped reads and strict filters", async t=>{
  const {store,add}=fixture(t);
  const {remote}=add("other");
  const adminToken=randomUUID();
  const server=createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port:0,authMode:"legacy",adminToken,
    modelEndpoints:[],serveWeb:false,oidcEnabled:false,temporalEnabled:false,mcpEnabled:false,a2aEnabled:false,
    a2aOutboundEnabled:false,sandboxEnabled:false,localWorkerLauncherEnabled:false},store);
  const base=await listen(server);
  try {
    const get=async (query:string,token:string=adminToken,project="other")=>{
      const r=await fetch(base+"/api/v1/connections"+query,{headers:{"x-agat-admin-token":token,"x-agat-project-id":project}});
      return {status:r.status,text:await r.text(),location:r.headers.get("content-location")};
    };
    const rejected=await get("?kind=unknown","");
    assert.ok([401,403].includes(rejected.status));
    for (const bad of ["?kind=", "?kind=webhook", "?kind=model&kind=mcp", "?project=default",
      "?after=", "?after=mcp.invalid", "?after=bad&after=also-bad", "?after=other."+remote.id]) {
      assert.equal((await get(bad)).status,400,bad);
    }
    const statusPath="/a2a/"+remote.id+"/status";
    const status=await get(statusPath);
    assert.equal(status.status,200);
    assert.equal(status.location,"/api/v1/connections"+statusPath);
    assert.equal(JSON.parse(status.text).code,"channel-disabled");
    assert.doesNotMatch(status.text,/endpoint|peer.invalid|token|oauth|authMode|skillId|private/);
    assert.equal((await get(statusPath,adminToken,"default")).status,404);
    assert.ok([401,403].includes((await get(statusPath,"")).status));
    for (const invalid of [statusPath+"?project=default",statusPath+"?force",statusPath.replace("a2a","unknown"),"/a2a/anything/status"]) {
      assert.equal((await get(invalid)).status,400);
    }
    const path="/a2a/"+remote.id+"/usage";
    const changes=await get(path+"?section=changes");
    assert.equal(changes.status,200);
    assert.equal(changes.location,"/api/v1/connections"+path+"?section=changes");
    const created=JSON.parse(changes.text).items[0];
    assert.equal(created.revision,remote.updatedAt);
    assert.equal(created.actor,"system");
    assert.doesNotMatch(changes.text,/endpoint|peer.invalid|token|oauth|authMode|skillId|private/);
    for (const cursor of ["0","01","1.2","-1","9223372036854775808",randomUUID(),"",created.id+"&after=2"]) {
      assert.equal((await get(path+"?section=changes&after="+cursor)).status,400);
    }
    assert.equal((await get(path+"?section=changes",adminToken,"default")).status,404);
    assert.equal((await get(path+"?section=changes&project=other")).status,400);
    assert.deepEqual(JSON.parse((await get(path+"?section=changes&after="+created.id)).text),{items:[],next:null});
    for (const bad of ["", "?section=", "?section=other", "?section=history&section=history",
      "?section=history&after=", "?section=history&project=other", "?section=history&after="+randomUUID(),
      "?section=assignments&after=invalid", "?section=history&after="+remote.id+"&after="+remote.id]) {
      assert.equal((await get(path+bad)).status,400,bad);
    }
    assert.equal((await get(path+"?section=history",adminToken,"default")).status,404);
    assert.equal((await get("/model/"+remote.id+"/usage?section=history")).status,404);
    assert.equal((await get("/api/"+remote.id+"/usage?section=history")).status,400);
    const history=await get(path+"?section=history");
    assert.equal(history.location,"/api/v1/connections"+path+"?section=history");
    assert.deepEqual(JSON.parse(history.text),{items:[],next:null});
    const after = path+"?section=assignments&after="+randomUUID();
    assert.equal((await get(after)).location,"/api/v1/connections"+after);
    const result=await get("?kind=a2a");
    assert.equal(result.status,200);
    assert.deepEqual(JSON.parse(result.text),connectionPage(store,"other",{...channels,a2aOutboundEnabled:false},{kind:"a2a"}));
    assert.equal(JSON.parse(result.text).items[0].id,remote.id);
    assert.deepEqual(JSON.parse((await get("",adminToken,"default")).text),{items:[],next:null});
  } finally { await close(server); }
});

test("the directory uses the same admin boundary as model settings", async t => {
  const fixture=await programmaticFixture();
  t.after(()=>fixture.cleanup());
  const input={name:"Alpha tools",namespace:"tools",endpoint:"https://tools.invalid"};
  const local = fixture.store.createMcpServer(input,"alpha");
  fixture.store.createMcpServer({...input,name:"Second project"},"beta");
  for (const role of ["viewer","designer","operator","auditor"] as const) {
    const r=await fixture.api(fixture.token(role),"/connections");
    assert.equal(r.status,403,role);
    assert.doesNotMatch(await r.text(),/Alpha tools|Second project/);
    const status = await fixture.api(fixture.token(role),"/connections/mcp/"+local.id+"/status");
    assert.equal(status.status,403,role);
    assert.doesNotMatch(await status.text(),/Alpha tools|catalog-|checkedAt|revision/);
    const usage = await fixture.api(fixture.token(role),"/connections/mcp/"+local.id+"/usage?section=history");
    assert.equal(usage.status,403,role);
    const audit = await fixture.api(fixture.token(role),"/connections/mcp/"+local.id+"/usage?section=changes");
    assert.equal(audit.status,403,role);
    assert.doesNotMatch(await audit.text(),/system|private|settingsRevision/);
  }
  const r=await fixture.api(fixture.token("admin"),"/connections");
  assert.equal(r.status,200);
  const body=await r.text();
  assert.match(body,/Alpha tools/);
  assert.doesNotMatch(body,/Second project|tools\.invalid/);
});

test("a broken binding cannot leak configuration or hide other records", t=>{
  const {store, add}=fixture(t);
  const {model}=add("default");
  for (const raw of ["private-not-json", JSON.stringify({provider:"other",model:"private-name"}),
    JSON.stringify({provider:"openrouter",model:"x".repeat(161)}),
    JSON.stringify({provider:"openrouter",model:"https://hidden.invalid"})]) {
    store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(raw,model.id);
    const {items}=connectionPage(store,"default",channels,{});
    assert.equal(items.length,3);
    const row=items[0]!;
    assert.ok(row.kind==="model" && row.id===model.id && row.provider===null && row.model===null && !row.channelEnabled);
    assert.doesNotMatch(JSON.stringify(items),/private|hidden\.invalid/);
  }
});

test("assignments reflect effective prompts and exact remote references, even after deactivation", t => {
  const { store, add, bind, card } = fixture(t);
  const { model, remote, mcp } = add("default");
  const other = add("other");
  const second = bind("Other model");
  const usage = (kind: "model" | "mcp" | "a2a", id: unknown, after?: string) =>
    connectionUsage(store, "default", { kind, id: String(id), section: "assignments", after });
  const input = { name: "Writer", role: "Review", systemPrompt: "private-instructions" };
  const agent = store.createAgent({ ...input, model: model.reference });
  store.createAgent({ ...input, model: other.model.reference }, "other");
  const assignment = { items: [{ kind: "agent", id: agent.id, name: agent.name }], next: null };
  assert.deepEqual(usage("model", model.id), assignment);
  store.db.prepare("UPDATE prompt_registry SET active_model=? WHERE project_id='default' AND agent_id=?")
    .run(second.reference, String(agent.id));
  assert.deepEqual(usage("model", model.id), { items: [], next: null });
  assert.deepEqual(usage("model", second.id), assignment);
  store.db.prepare("UPDATE prompt_registry SET active_model=NULL WHERE project_id='default' AND agent_id=?")
    .run(String(agent.id));
  assert.deepEqual(usage("model", model.id), { items: [], next: null });
  store.db.prepare("UPDATE prompt_registry SET active_model=? WHERE project_id=? AND agent_id='collector'")
    .run(model.reference, "default");
  store.db.prepare("UPDATE prompt_registry SET active_model=? WHERE project_id=? AND agent_id='collector'")
    .run(other.model.reference, "other");
  const collector = store.listAgents().find(row => row.id === "collector")!;
  const builtin = { items: [{ kind: "agent", id: "collector", name: collector.name }], next: null };
  assert.deepEqual(usage("model", model.id), builtin);
  assert.deepEqual(connectionUsage(store,"other",{kind:"model",id:other.model.id,section:"assignments"}),
    { items: [...builtin.items, ...store.listAgents("other").filter(a=>a.name===input.name)
      .map(a=>({kind:"agent",id:a.id,name:input.name}))].sort((a,b)=>String(a.id)<String(b.id)?-1:1), next:null });
  assert.equal(usage("model", other.model.id), null);
  assert.deepEqual(usage("mcp", mcp.id), { items: [], next: null });
  // The id can occur in unrelated fields and in damaged configuration.
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?")
    .run(JSON.stringify({ provider: "openrouter", model: remote.id }), second.id);
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run("private-" + remote.id, model.id);
  const refs = Array.from({ length: 31 }, (_, i) => store.modelConnections.create("default", {
    provider: "a2a", name: "Review " + i, model: remote.id, endpoint, upstream: card.cardSha256,
    priceMicros: 10, budgetMicros: 500 }, "admin")).sort((a,b) => a.id < b.id ? -1 : 1);
  store.modelConnections.update("default", refs[0]!.id, { revision: 1, enabled: false }, "admin");
  store.updateA2ARemote(String(remote.id), { enabled: false });
  store.db.prepare("UPDATE a2a_remotes SET auth_blob='unreadable' WHERE id=?").run(String(remote.id));
  const expected = refs.map((c,i) => ({ kind: "model", id: c.id, name: c.name, revision: i ? 1 : 2, enabled: i !== 0 }));
  assert.deepEqual(usage("a2a", remote.id), { items: expected.slice(0,30), next: refs[29]!.id });
  assert.deepEqual(usage("a2a", remote.id, refs[29]!.id), { items: expected.slice(30), next: null });
  assert.equal(usage("a2a", other.remote.id), null);
});

test("history uses creation time and a stable tie break, omits foreign runs and reads no message bodies", t => {
  const { store, add, bind } = fixture(t);
  const { model, remote, mcp } = add("default");
  const other = add("other");
  const second = bind("Sibling");
  const run = (project: string) => store.createRun({ name: "Fixture", input: "private", agentIds: ["collector"] }, project).id;
  const local = run("default"), foreign = run("other");
  const history = (kind: "model" | "mcp" | "a2a", id: unknown, after?: string) =>
    connectionUsage(store, "default", { kind, id: String(id), section: "history", after });
  const call = (target: string, project: string, runId: string, createdAt: string) => {
    const id = randomUUID();
    store.db.prepare(`INSERT INTO model_calls(id, project_id, connection_id, revision, run_id, stage_id,
      context_sha256, status, charged_micros, details_json, created_at)
      VALUES (?, ?, ?, 1, ?, ?, 'private', 'settled', 1, 'private-invalid-json', ?)`)
      .run(id,project,target,runId,randomUUID(),createdAt);
    return { id, kind: "model", createdAt, status: "settled", revision: 1, runId: runId === local ? local : null };
  };
  const now = "2026-05-06T00:00:00.000Z";
  const rows = Array.from({ length: 32 }, (_, i) => call(model.id, "default", i ? local : foreign, now))
    .sort((a,b) => a.id < b.id ? 1 : -1);
  rows.push(call(model.id, "default", randomUUID(), "2026-05-05T23:59:59.999Z"));
  const sibling = call(second.id, "default", local, now);
  const unrelated = call(other.model.id, "other", foreign, now);
  store.modelConnections.update("default", model.id, { revision: 1, enabled: false }, "admin");
  assert.deepEqual(history("model", model.id), { items: rows.slice(0,30), next: rows[29]!.id });
  call(model.id, "default", local, "2026-05-06T00:00:01.000Z");
  assert.deepEqual(history("model", model.id, rows[29]!.id), { items: rows.slice(30), next: null });
  for (const id of [unrelated.id, sibling.id, randomUUID()]) assert.equal(history("model", model.id, id), "invalid-cursor");
  const tool = randomUUID();
  store.db.prepare(`INSERT INTO mcp_tool_calls(id, project_id, run_id, stage_id, lease_id, node_id, client_call_id,
    server_id, server_name, tool_name, public_name, risk, policy, status, arguments_blob, expires_at, created_at, updated_at)
    VALUES (?, 'default', ?, 'stage', 'lease', 'node', 'client', ?, 'tools', 'private', 'private', 'low',
      'approval', 'completed', 'private-unreadable', ?, ?, ?)`).run(tool,local,String(mcp.id),now,now,now);
  assert.deepEqual(history("mcp",mcp.id),{
    items: [{ kind: "mcp", id: tool, status: "completed", createdAt: now, runId: local }], next: null });
  const task = store.recordA2AOutboundTask(store.getA2ARemoteConnection(String(remote.id))!,
    { message: { messageId: "private-client" } }, { task: { id: "private-remote", status: { state: "TASK_STATE_WORKING" } } },
    { subject: "private-actor", display: "private-name" }, false);
  store.db.prepare("UPDATE a2a_outbound_tasks SET request_blob='bad', response_blob='bad' WHERE id=?").run(String(task.id));
  const expectTask = (status:string) => assert.deepEqual(history("a2a",remote.id),{
    items: [{ kind: "a2a", id: task.id, createdAt: task.createdAt, status }], next: null });
  expectTask("TASK_STATE_WORKING");
  store.db.prepare("UPDATE a2a_outbound_tasks SET state='AGAT_OUTCOME_UNKNOWN' WHERE id=?").run(String(task.id));
  expectTask("AGAT_OUTCOME_UNKNOWN");
  store.db.prepare("UPDATE a2a_outbound_tasks SET state='private-upstream-text' WHERE id=?").run(String(task.id));
  expectTask("TASK_STATE_UNSPECIFIED");
  assert.equal(history("a2a",other.remote.id), null);
  assert.equal(history("mcp",other.mcp.id), null);
});

test("history seeks into a shared timestamp in every call log without sorting earlier rows", t => {
  const {store,add} = fixture(t);
  const {model,remote,mcp} = add("default");
  return checkConnectionHistory(store,store,"default",String(model.id),String(remote.id),String(mcp.id));
});

test("removal preserves even an unused disabled binding and rolls back with the audit event", t => {
  const { store, add, card } = fixture(t);
  const { remote } = add("default");
  const other = add("other");
  const id = String(remote.id);
  const input = { provider: "a2a", model:id, name:"Draft", endpoint, upstream:card.cardSha256,
    priceMicros:10,budgetMicros:500 };
  const binding = store.modelConnections.create("default",input,"owner");
  store.modelConnections.update("default",binding.id,{revision:1,enabled:false},"owner");
  const read = () => store.getA2ARemoteConnection(id,"default")!;
  const original = read();
  assert.equal(store.deleteA2ARemote(id,"other"),false);
  store.db.exec(`CREATE TRIGGER failed_audit BEFORE INSERT ON events WHEN NEW.type = 'a2a.remote.disabled'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  assert.throws(() => store.deleteA2ARemote(id), /audit unavailable/);
  assert.deepEqual(read(),original);
  store.db.exec("DROP TRIGGER failed_audit");
  assert.equal(store.deleteA2ARemote(id,"default","owner",original.updatedAt),true);
  const disabled = read();
  assert.equal(disabled.enabled,false);
  assert.ok(disabled.updatedAt > original.updatedAt);
  assert.throws(() => store.modelConnections.create("default",{...input,name:"Second"},"owner"));
  assert.throws(() => store.updateA2ARemote(id,{enabled:true,expectedUpdatedAt:original.updatedAt}), /изменились/);
  assert.equal(store.deleteA2ARemote(id),true);
  assert.deepEqual(read(),disabled);
  const events = store.db.prepare("SELECT data_json FROM events WHERE type='a2a.remote.disabled' AND project_id='default'").all();
  assert.deepEqual(events.map(r=>JSON.parse(String(r.data_json))),[{
    projectId:"default",remoteId:id,actor:"owner",enabled:false,updatedAt:disabled.updatedAt,
  }]);
  assert.deepEqual(connectionUsage(store,"default",{kind:"a2a",id,section:"assignments"}),{
    items:[{kind:"model",id:binding.id,name:binding.name,enabled:false,revision:2}],next:null});
  store.updateA2ARemote(id,{enabled:true,expectedUpdatedAt:disabled.updatedAt});
  assert.equal(read().enabled,true);
  assert.equal(store.deleteA2ARemote(String(other.remote.id),"other"),true);
  assert.equal(store.getA2ARemoteConnection(String(other.remote.id),"other"),null);
});

test("archiving keeps the original consent, manifest, assignments and the final cost of an old call", async t => {
  const {store,bind} = fixture(t);
  const registry = store.modelConnections;
  const model = bind("Review");
  const pin = model.reference + ":1";
  registry.limits("default",{budgetMicros:1000,runMicros:500},"owner");
  const agent = store.createAgent({name:"Test",role:"Reviewer",systemPrompt:"Check",model:model.reference});
  const request = {name:"Fixture",input:"Public",agentIds:[String(agent.id)],publicModelContext:[pin],approvalRequired:false};
  const runId = String(store.createRun(request).id);
  const manifest = store.getRunTrace(runId)!.manifest;
  assert.ok(JSON.stringify(manifest).includes(pin));
  const consent = () => store.db.prepare("SELECT targets_json FROM model_approvals WHERE run_id=?").get(runId)?.targets_json;
  assert.deepEqual(JSON.parse(String(consent())).targets,[pin]);
  const id = randomUUID(), createdAt = new Date().toISOString();
  store.db.prepare(`INSERT INTO model_calls(id,project_id,connection_id,revision,run_id,stage_id,
    context_sha256,status,charged_micros,details_json,created_at)
    VALUES (?,'default',?,1,?,?,'private','unknown',42,'{}',?)`).run(id,model.id,runId,randomUUID(),createdAt);
  const raw = () => store.db.prepare("SELECT secret_blob FROM model_connections WHERE id=?").get(model.id)!.secret_blob;
  const old = raw();
  assert.ok(old);
  assert.equal(registry.retire("other",model.id,1,"admin"),null);
  assert.throws(()=>registry.retire("default",model.id,2,"admin"),/версию/);
  assert.equal(raw(),old);
  assert.deepEqual(registry.retire("default",model.id,1,"owner"),{id:model.id,revision:2,archived:true});
  const state = registry.summary("default");
  const c = state.connections[0]!;
  assert.equal(raw(),"");
  assert.equal(c.hasKey,false);
  assert.equal(c.enabled,false);
  assert.equal(c.archive?.requiresKey,true);
  assert.equal(c.archive.at,c.updatedAt);
  assert.equal(c.spentMicros,42);
  assert.equal(state.spentMicros,42);
  assert.doesNotMatch(JSON.stringify(state),/test-private-value|secret_blob/);
  const page = connectionPage(store,"default",channels,{});
  assert.ok(page.items.some(item=>"archived" in item && item.archived && item.id===model.id && !item.enabled));
  assert.doesNotMatch(JSON.stringify(page),/requiresKey|test-private-value/);
  assert.deepEqual(connectionUsage(store,"default",{kind:"model",id:model.id,section:"assignments"}),
    {items:[{kind:"agent",id:agent.id,name:agent.name}],next:null});
  assert.deepEqual(connectionUsage(store,"default",{kind:"model",id:model.id,section:"history"}),
    {items:[{kind:"model",id,createdAt,status:"unknown",revision:1,runId}],next:null});
  assert.throws(()=>registry.resolve("default",model.reference),/отключено/);
  assert.throws(()=>store.createRun(request));
  await assert.rejects(registry.catalog("default",model.id),/отключено/);
  assert.deepEqual(store.getRunTrace(runId)!.manifest,manifest);
  const receipt = {connectionId:model.id,runId,revision:1,reservedMicros:42,receiptSha256:"c".repeat(64),costMicros:19};
  assert.equal(reconcileModelCall(store,"default",id,receipt,"finance").chargedMicros,19);
  assert.equal(registry.summary("default").spentMicros,19);
  const update = (body: object) => registry.update("default",model.id,{revision:2,...body},"restorer");
  const restore = {restore:true,apiKey:"new-synthetic-key"};
  for (const body of [{enabled:true},{restore:true},{restore:true,apiKey:"short"},{...restore,maxTokens:5},
    {...restore,revision:1},{apiKey:"new-synthetic-key"}]) assert.throws(()=>update(body));
  assert.equal(raw(),"");
  assert.deepEqual(registry.retire("default",model.id,2,"second"),{id:model.id,revision:2,archived:true});
  const restored = update(restore);
  assert.ok(restored.enabled && restored.hasKey && !restored.archive && restored.revision===3);
  assert.ok(raw() && raw()!==old);
  assert.equal(restored.spentMicros,19);
  assert.throws(()=>registry.retire("default",model.id,2,"second"),/версию/);
  assert.throws(()=>registry.resolve("default",pin),/версия/);
  assert.throws(()=>store.createRun(request));
  assert.equal(registry.resolve("default",model.reference).revision,3);
  assert.deepEqual(store.getRunTrace(runId)!.manifest,manifest);
  assert.deepEqual(JSON.parse(String(consent())).targets,[pin]);
  assert.ok(store.createRun({...request,publicModelContext:[model.reference+":3"]}).id);
  const events = registry.summary("default").audit.filter(row=>["retire","restore"].includes(String(row.action)));
  assert.deepEqual(events.map(row=>[row.action,row.actor,row.revision]).sort(),[["restore","restorer",3],["retire","owner",2]]);
});

test("a failed audit or invalid restoration leaves the model and shared agent credentials intact", t => {
  const {store,add,card} = fixture(t);
  const {model,remote} = add("default");
  const registry = store.modelConnections;
  const read = () => store.db.prepare("SELECT * FROM model_connections WHERE id=?").get(model.id);
  const active = read();
  store.db.exec(`CREATE TRIGGER stop_retire BEFORE INSERT ON model_audit WHEN NEW.action = 'retire'
    BEGIN SELECT RAISE(ABORT,'test audit unavailable'); END;`);
  assert.throws(()=>registry.retire("default",model.id,1,"owner"),/test audit/);
  assert.deepEqual(read(),active);
  store.db.exec("DROP TRIGGER stop_retire");
  registry.update("default",model.id,{revision:1,enabled:false},"owner");
  assert.ok(read()?.secret_blob);
  registry.retire("default",model.id,2,"owner");
  const archived = read();
  registry.allowlist.splice(0,1);
  assert.throws(()=>registry.update("default",model.id,{revision:3,restore:true,apiKey:"another-secret"},"owner"));
  assert.deepEqual(read(),archived);

  const id = String(remote.id);
  const auth = () => store.getA2ARemoteAuth(id,"default");
  const before = auth();
  assert.ok(before);
  const linked = registry.create("default",{provider:"a2a",name:"Review agent",model:id,
    endpoint,upstream:card.cardSha256,priceMicros:10,budgetMicros:500},"owner");
  registry.retire("default",linked.id,1,"owner");
  assert.deepEqual(auth(),before);
  const restore = (body: object) => registry.update("default",linked.id,{revision:2,restore:true,...body},"owner");
  assert.throws(()=>restore({apiKey:"unrelated-secret"}),/A2A/);
  store.updateA2ARemote(id,{enabled:false,expectedUpdatedAt:String(remote.updatedAt)});
  assert.throws(()=>restore({}),/A2A/);
  const disabled = store.getA2ARemoteConnection(id,"default")!;
  store.updateA2ARemote(id,{enabled:true,expectedUpdatedAt:disabled.updatedAt});
  const restored = restore({});
  assert.ok(restored.enabled && restored.revision===3 && !restored.hasKey);
  assert.deepEqual(auth(),before);
});

test("only a project admin can archive an exact revision or restore a local model", async t => {
  const {store,api,token,cleanup,url} = await programmaticFixture();
  t.after(()=>cleanup());
  const registry = store.modelConnections;
  const endpoint = "http://127.0.0.1:11434";
  registry.allowlist.push(endpoint);
  const input = {provider:"ollama",name:"Same name",model:"fixture",endpoint};
  const model = registry.create("alpha",input,"owner");
  const other = registry.create("beta",input,"owner");
  const path = "/model-connections/"+model.id;
  const admin = token("admin");
  for (const role of ["viewer","designer","operator","auditor"] as const) {
    assert.equal((await api(token(role),path+"?revision=1","DELETE")).status,403,role);
  }
  const remove = (query: string) => api(admin,path+query,"DELETE");
  for (const query of ["","?revision=1&revision=1","?revision=1&x=2","?revision=1.0","?revision=0",
    "?revision=-1","?revision=01","?revision=1e0","?revision=9007199254740992"]) {
    assert.equal((await remove(query)).status,400,query);
  }
  const missing = await api(admin,"/model-connections/"+other.id+"?revision=1","DELETE");
  assert.equal(missing.status,404);
  assert.doesNotMatch(await missing.text(),/Same name/);
  const ok = await api(token("admin",{preferred_username:"   "}),path+"?revision=1","DELETE");
  assert.equal(ok.status,200);
  assert.deepEqual(await ok.json(),{id:model.id,revision:2,archived:true});
  const stale = await remove("?revision=1");
  assert.equal(stale.status,409);
  assert.equal((await stale.json() as {code:string}).code,"MODEL_REVISION_CONFLICT");
  const client = new AgatApiClient({url,accessToken:admin,projectId:"alpha"});
  for (const query of ["","?revision=0","?revision=2&revision=2","?revision=9007199254740992","/catalog"]) {
    await assert.rejects(client.request("DELETE",path+query),{code:"USAGE"});
  }
  await assert.rejects(client.request("POST",path+"?revision=2"),{code:"USAGE"});
  await assert.rejects(client.request("DELETE",path+"?revision=2",{}),{code:"USAGE"});
  assert.deepEqual(await client.request("DELETE",path+"?revision=2"),{id:model.id,revision:2,archived:true});
  assert.equal((await api(admin,path,"PATCH",{revision:2,enabled:true})).status,400);
  const body = {revision:2,restore:true};
  assert.equal((await api(token("designer"),path,"PATCH",body)).status,403);
  assert.equal((await api(admin,path+"?revision=2","PATCH",body)).status,400);
  assert.equal((await api(admin,path,"PATCH",body)).status,200);
  assert.equal(registry.resolve("alpha",model.reference).revision,3);
  assert.equal(registry.resolve("beta",other.reference).revision,1);
  assert.deepEqual(registry.summary("alpha").audit.filter(row=>row.action==="retire").map(row=>row.actor),["subject-admin"]);
});

test("a local connection with a key cannot fall back to anonymous access on restore", t => {
  const {store} = fixture(t);
  const registry = store.modelConnections, endpoint = "http://127.0.0.1:11434";
  registry.allowlist.push(endpoint);
  const model = registry.create("default",{provider:"ollama",name:"With key",endpoint,model:"local",apiKey:"test-local-key"},"owner");
  registry.retire("default",model.id,1,"owner");
  const restore = (apiKey?: string) => registry.update("default",model.id,{revision:2,restore:true,apiKey},"owner");
  assert.throws(()=>restore());
  assert.throws(()=>restore(""));
  assert.ok(restore("new-test-key").hasKey);
});

test("the directory keeps archive state even when a provider label must be withheld", t => {
  const {store} = fixture(t);
  const id = store.modelConnections.create("default",{provider:"openrouter",name:"Hidden",upstream:"demo",
    model:"models://team/item",apiKey:"test-secret",inputMicros:1,outputMicros:1,budgetMicros:1000},"owner").id;
  store.modelConnections.retire("default",id,1,"owner");
  const page = connectionPage(store,"default",channels,{});
  const row = page.items[0]!;
  assert.ok(row.kind==="model" && row.archived && !row.enabled && !row.channelEnabled);
  assert.equal(row.model,null);
  assert.doesNotMatch(JSON.stringify(page),/models:|team|requiresKey/);
});

test("registration changes roll back with the event, including credentials and settings revisions",t=>{
  const {store,add,card}=fixture(t);
  const {mcp,remote}=add("default");
  const id=String(mcp.id), peer=String(remote.id);
  store.saveMcpCatalog(id,normalizeCatalogTools("reports",[{name:"read",inputSchema:{type:"object"}}]),600_000,"private");
  const before=()=>{
    const select=(table:string)=>store.db.prepare("SELECT * FROM "+table+" WHERE project_id='default' ORDER BY id").all();
    return {servers:select("mcp_servers"),peers:select("a2a_remotes"),events:select("events"),
      policies:store.db.prepare("SELECT * FROM mcp_tool_policies WHERE server_id=?").all(id)};
  };
  const original=before();
  store.db.exec(`CREATE TRIGGER connection_audit_failure BEFORE INSERT ON events
    WHEN NEW.type LIKE 'mcp.server.%' OR NEW.type LIKE 'a2a.remote.%' OR NEW.type='mcp.policy.updated'
    BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;`);
  const attempts=[
    ()=>store.createMcpServer({name:"Changes",namespace:"changes",endpoint:"https://tools.invalid"},"default","operator"),
    ()=>store.updateMcpServer(id,{enabled:false},"default","operator"),
    ()=>store.setMcpToolPolicy(id,"read","deny","default","operator"),
    ()=>store.deleteMcpServer(id,"default",undefined,"operator"),
    ()=>store.createA2ARemote({agentCardUrl:"https://other.invalid/card",auth:{mode:"none"}},
      {...card,agentCardUrl:"https://other.invalid/card",interfaceUrl:"https://other.invalid/agent",name:"Other"},"default","operator"),
    ()=>store.updateA2ARemote(peer,{enabled:false,auth:{mode:"bearer",bearerToken:"rotated-fixture-value"}},"default","operator"),
    ()=>store.deleteA2ARemote(peer,"default","operator"),
  ];
  for(const attempt of attempts) {
    assert.throws(attempt,/audit unavailable/);
    assert.deepEqual(before(),original);
    // Even an enclosing operation that catches the audit error cannot commit.
    assert.throws(()=>store.atomic(()=>assert.throws(attempt,/audit unavailable/)),/audit unavailable/);
    assert.deepEqual(before(),original);
  }
  store.db.exec("DROP TRIGGER connection_audit_failure");
  assert.ok(store.getA2ARemoteConnection(peer,"default",true));
  assert.equal(store.getMcpServerConnection(id,"default")?.enabled,true);
});

test("registration events identify the operator and the exact version, including deletion",t=>{
  const {store,card}=fixture(t);
  const operator="author-"+randomUUID();
  const project="other";
  const tools=store.createMcpServer({name:"Review",namespace:"audit",endpoint:"https://tools.invalid/internal"},project,operator);
  const peer=store.createA2ARemote({agentCardUrl:card.agentCardUrl,auth:{mode:"bearer",bearerToken:"private-key-value"}},card,project,operator);
  const id=String(tools.id), remote=String(peer.id);
  const events=()=>store.db.prepare("SELECT type,data_json FROM events WHERE project_id=? AND (type LIKE 'mcp.server.%' OR type LIKE 'a2a.remote.%') ORDER BY id")
    .all(project).map(row=>({type:row.type,...JSON.parse(String(row.data_json))}));
  const editor="editor-"+randomUUID();
  const changed=store.updateMcpServer(id,{enabled:false},project,editor)!;
  const disabled=store.updateA2ARemote(remote,{enabled:false},project,editor)!;
  assert.equal(store.deleteMcpServer(id,project,undefined,"remover"),true);
  assert.equal(store.deleteA2ARemote(remote,project,"remover"),true);
  const trail=events();
  assert.deepEqual(trail.map(r=>[r.type,r.actor,r.serverId??r.remoteId,r.updatedAt,r.enabled,r.settingsRevision]),[
    ["mcp.server.created",operator,id,tools.updatedAt,true,tools.settingsRevision],
    ["a2a.remote.created",operator,remote,peer.updatedAt,true,undefined],
    ["mcp.server.updated",editor,id,changed.updatedAt,false,changed.settingsRevision],
    ["a2a.remote.updated",editor,remote,disabled.updatedAt,false,undefined],
    ["mcp.server.deleted","remover",id,changed.updatedAt,undefined,changed.settingsRevision],
    ["a2a.remote.deleted","remover",remote,disabled.updatedAt,undefined,undefined],
  ]);
  assert.notEqual(tools.settingsRevision,changed.settingsRevision);
  assert.notEqual(peer.updatedAt,disabled.updatedAt);
  assert.doesNotMatch(JSON.stringify(trail),/private-key|tools\.invalid|secret_blob|auth_blob/);
  assert.equal(store.db.prepare("SELECT id FROM events WHERE project_id='default' AND type LIKE 'mcp.server.%'").get(),undefined);
});

test("MCP registration, settings and tool-policy audit use the authenticated actor",async t=>{
  const {store}=fixture(t);
  const adminToken=randomUUID();
  const server=createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port:0,authMode:"legacy",adminToken,
    modelEndpoints:[],serveWeb:false,oidcEnabled:false,temporalEnabled:false,mcpEnabled:true,a2aEnabled:false,
    a2aOutboundEnabled:false,sandboxEnabled:false,localWorkerLauncherEnabled:false},store);
  const base=await listen(server);
  t.after(()=>close(server));
  const change=async(path:string,input:object)=>{
    const result=await fetch(base+"/api/v1/mcp/servers"+path,{method:path?"PATCH":"POST",headers:{
      "content-type":"application/json","x-agat-admin-token":adminToken,"x-agat-project-id":"default"},
      body:JSON.stringify({...input,actor:"body-actor"})});
    const text=await result.text();
    assert.equal(result.status,path?200:201,text);
    return JSON.parse(text);
  };
  // Keep the server disabled. Only the supplied local catalog is used.
  const created=await change("",{name:"Reports",namespace:"reports",endpoint:"https://tools.invalid",enabled:false});
  assert.equal(created.connector.version,"agat.mcp.v1");
  assert.equal(created.connector.adapter,"http");
  for (const path of ["","/"+created.id]) {
    const response = await fetch(base+"/api/v1/mcp/servers"+path,{method:path?"PATCH":"POST",headers:{
      "content-type":"application/json","x-agat-admin-token":adminToken,"x-agat-project-id":"default"},
      body:JSON.stringify({name:"Invalid",namespace:"invalid",endpoint:"https://invalid.invalid",enabled:false,
        expectedSettingsRevision:created.settingsRevision,connectorVersion:"incompatible"})});
    assert.equal(response.status,400);
    assert.match(await response.text(),/контракт адаптера/);
  }
  // Neither the registration nor an edit may accept two versions of a hint.
  const invalidProfile = '{"sandbox":{"tool":{"annotations":{"readOnlyHint":false,"\\u0072eadOnlyHint":true}}}}';
  for (const path of ["","/"+created.id]) {
    for (const body of [invalidProfile, '{"sandbox":{"tool":{"outputSchema":{"minimum":1e-999}}}}',
      '{"sandbox":{"tool":{"annotations":{"custom":{"id":9007199254740993}}}}}']) {
      const result = await fetch(base+"/api/v1/mcp/servers"+path,{method:path?"PATCH":"POST",headers:{
        "content-type":"application/json","x-agat-admin-token":adminToken,"x-agat-project-id":"default"}, body});
      assert.equal(result.status,400);
      assert.match(await result.text(),/Некорректный JSON/);
    }
  }
  assert.equal(store.listMcpServers().length,1);
  assert.equal(store.listMcpServers()[0]!.settingsRevision,created.settingsRevision);
  const updated=await change("/"+created.id,{name:"Daily",expectedSettingsRevision:created.settingsRevision});
  store.saveMcpCatalog(created.id,normalizeCatalogTools("reports",[{name:"read",inputSchema:{type:"object"}}]),600_000,"private");
  const changed=await change("/"+created.id+"/tools/read",{policy:"deny"});
  const events=store.db.prepare(`SELECT type,data_json FROM events WHERE project_id='default'
    AND type IN ('mcp.server.created','mcp.server.updated','mcp.policy.updated') ORDER BY id`).all();
  assert.deepEqual(events.map(row=>{
    const data=JSON.parse(String(row.data_json));
    assert.equal(data.actor,"local-admin");
    assert.equal(data.serverId,created.id);
    return [row.type,data.settingsRevision,data.updatedAt];
  }),[
    ["mcp.server.created",created.settingsRevision,created.updatedAt],
    ["mcp.server.updated",updated.settingsRevision,updated.updatedAt],
    ["mcp.policy.updated",changed.settingsRevision,changed.updatedAt],
  ]);
});

test("model settings and budgets also roll back on a caught audit error",t=>{
  const {store,bind}=fixture(t);
  const registry=store.modelConnections;
  const c=bind("Kept"), owner="owner";
  registry.limits("default",{budgetMicros:1000,runMicros:500},owner);
  const snapshot=()=>({
    rows:store.db.prepare("SELECT * FROM model_connections WHERE project_id='default'").all(),
    limits:store.db.prepare("SELECT * FROM model_budgets WHERE project_id='default'").all(),
    events:store.db.prepare("SELECT * FROM model_audit WHERE project_id='default'").all(),
  });
  const before=snapshot();
  store.db.exec(`CREATE TRIGGER model_audit_failure BEFORE INSERT ON model_audit
    BEGIN SELECT RAISE(ABORT,'model audit unavailable'); END;`);
  for(const attempt of [
    ()=>bind("Second"),
    ()=>registry.limits("default",{revision:1,budgetMicros:800,runMicros:500},owner),
    ()=>registry.update("default",c.id,{revision:1,apiKey:"rotated-fixture"},owner),
    ()=>registry.retire("default",c.id,1,owner),
  ]) {
    assert.throws(()=>store.atomic(()=>assert.throws(attempt,/model audit unavailable/)),/model audit unavailable/);
    assert.deepEqual(snapshot(),before);
  }
});

test("the audit follows each model revision with a verified cursor and no receipt or budget entries",t=>{
  const {store,bind}=fixture(t);
  const c=bind("Audit"), other=bind("Other");
  const registry=store.modelConnections;
  const history=(after?:string)=>connectionUsage(store,"default",{kind:"model",id:c.id,section:"changes",after});
  for(let revision=1;revision<=34;revision++) {
    registry.update("default",c.id,{revision,maxTokens:128+revision},"operator");
  }
  const last=registry.retire("default",c.id,35,"remover")!;
  const at="2026-04-10T10:00:00.000Z";
  store.db.prepare("UPDATE model_audit SET created_at=? WHERE target=?").run(at,c.id);
  for (const action of ["unknown","limits","reconcile"]) {
    store.db.prepare("INSERT INTO model_audit(id,project_id,target,actor,action,revision,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(randomUUID(),"default",c.id,"private",action,999,at);
  }
  const first=history();
  assert.ok(first && first!=="invalid-cursor" && first.next);
  const rows=first.items;
  assert.equal(rows.length,30);
  assert.deepEqual(rows[0],{kind:"model",id:rows[0]!.id,action:"retire",actor:"remover",revision:last.revision,createdAt:at});
  assert.equal(first.next,rows[29]!.id);
  const second=history(first.next);
  assert.ok(second && second!=="invalid-cursor" && !second.next);
  const all=[...rows,...second.items];
  assert.equal(new Set(all.map(r=>r.id)).size,36);
  assert.deepEqual(all.map(r=>"revision" in r ? r.revision : null),Array.from({length:36},(_,i)=>36-i));
  assert.doesNotMatch(JSON.stringify(all),/private|test-only|token|endpoint/);
  const different=store.db.prepare("SELECT id FROM model_audit WHERE target=?").get(other.id)!;
  assert.equal(history(String(different.id)),"invalid-cursor");
  assert.equal(history(randomUUID()),"invalid-cursor");
  assert.equal(connectionUsage(store,"other",{kind:"model",id:c.id,section:"changes"}),null);
});

test("project event pages ignore unrelated fields, keep old entries and survive physical removal",t=>{
  const {store,add}=fixture(t);
  const {remote,mcp}=add("default");
  const other=add("other");
  const id=String(remote.id), server=String(mcp.id);
  const history=(after?:string)=>connectionUsage(store,"default",{kind:"a2a",id,section:"changes",after});
  const insert=store.db.prepare(`INSERT INTO events(type,project_id,level,message,data_json,created_at)
    VALUES (?,?,'info','unrelated text',?,'2026-03-13T16:00:00.000Z')`);
  const old={remoteId:id,projectId:"default",token:"old-secret",oauthAudience:"private"};
  insert.run("a2a.remote.updated","default",JSON.stringify(old));
  for(let i=0;i<32;i++) {
    store.updateA2ARemote(id,{name:"Saved "+i},"default","admin "+i);
  }
  // Deliberate false matches must not terminate a page or qualify as cursors.
  for(let i=0;i<40;i++) insert.run("a2a.remote.created","default",JSON.stringify({...old,remoteId:randomUUID(),name:id}));
  insert.run("a2a.remote.updated","default","private-invalid-"+id);
  insert.run("a2a.remote.deleted","other",JSON.stringify({...old,actor:"private"}));
  insert.run("other","default",JSON.stringify({...old,actor:"private"}));
  insert.run("a2a.remote.created","default",JSON.stringify({...old,projectId:"other",actor:"private"}));
  const invalid=String(store.db.prepare("SELECT MAX(id) AS id FROM events").get()!.id);
  assert.equal(history(invalid),"invalid-cursor");
  assert.ok(store.deleteA2ARemote(id,"default","removed"));
  const first=history();
  assert.ok(first && first!=="invalid-cursor" && first.next);
  const second=history(first.next);
  assert.ok(second && second!=="invalid-cursor" && !second.next);
  const all=[...first.items,...second.items];
  assert.equal(all.length,35);
  assert.equal(new Set(all.map(r=>r.id)).size,35);
  assert.ok(all.every((r,i)=>i===0 || BigInt(r.id)<BigInt(all[i-1]!.id)));
  const latest=all[0]!, legacy=all.at(-2)!;
  assert.ok("action" in latest && latest.action==="delete" && latest.actor==="removed");
  assert.deepEqual(legacy,{id:legacy.id,kind:"a2a",action:"update",actor:null,revision:null,enabled:null,
    createdAt:"2026-03-13T16:00:00.000Z"});
  assert.doesNotMatch(JSON.stringify(all),/private|unrelated|secret|oauth|peer.invalid|agentCard|Saved/);
  assert.equal(connectionUsage(store,"other",{kind:"a2a",id,section:"changes"}),null);
  assert.equal(connectionUsage(store,"default",{kind:"a2a",id:String(other.remote.id),section:"changes"}),null);
  assert.equal(connectionUsage(store,"default",{kind:"mcp",id:server,section:"changes",after:first.next}),"invalid-cursor");
  const mcpAudit=connectionUsage(store,"default",{kind:"mcp",id:server,section:"changes"});
  assert.ok(mcpAudit && mcpAudit!=="invalid-cursor");
  const row=mcpAudit.items[0]!;
  assert.ok("action" in row && row.action==="create" && row.actor==="system" && row.revision===mcp.settingsRevision);
  assert.equal(history(row.id),"invalid-cursor");
});

test("event cursors preserve the full integer above the JavaScript precision boundary",t=>{
  const {store,add}=fixture(t);
  const {mcp}=add("default");
  const id=String(mcp.id);
  const insert=store.db.prepare(`INSERT INTO events(id,project_id,type,level,message,data_json,created_at)
    VALUES (?,'default','mcp.server.updated','info','event',?,'2026-01-01T00:00:00.000Z')`);
  for (let i=0n;i<31n;i++) insert.run(String(9007199254740992n+i),JSON.stringify({projectId:"default",serverId:id}));
  const query={kind:"mcp" as const,id,section:"changes" as const};
  const first=connectionUsage(store,"default",query);
  assert.ok(first && first!=="invalid-cursor" && first.next);
  assert.equal(first.next,"9007199254740993");
  const page=connectionUsage(store,"default",{...query,after:first.next});
  assert.ok(page && page!=="invalid-cursor");
  assert.equal(page.items.length,2);
  assert.equal(page.items[0]!.id,"9007199254740992");
});

test("two changes with the same model revision and time can straddle a page boundary",t=>{
  const {store,bind}=fixture(t);
  const c=bind("Two actions");
  store.modelConnections.update("default",c.id,{
    revision:1,apiKey:"replacement-fixture",inputMicros:2,outputMicros:3,
  },"operator");
  for(let revision=2;revision<=30;revision++) {
    store.modelConnections.update("default",c.id,{revision,maxTokens:100+revision},"operator");
  }
  store.db.prepare("UPDATE model_audit SET created_at=? WHERE target=?").run("2026-04-10T10:00:00.000Z",c.id);
  const query={kind:"model" as const,id:c.id,section:"changes" as const};
  const first=connectionUsage(store,"default",query);
  assert.ok(first && first!=="invalid-cursor" && first.next);
  const next=connectionUsage(store,"default",{...query,after:first.next});
  assert.ok(next && next!=="invalid-cursor" && !next.next);
  const rows=[...first.items,...next.items];
  assert.equal(rows.length,32);
  assert.equal(new Set(rows.map(r=>r.id)).size,32);
  const pair=rows.slice(29,31);
  assert.ok(pair.every(r=>"revision" in r && r.revision===2));
  assert.deepEqual(pair.map(r=>"action" in r?r.action:null).sort(),["rotate","tariff"]);
  assert.ok(pair[0]!.id>pair[1]!.id);
});

test("a local check scopes each registration to the project and never includes credentials or provider data", t=>{
  const {store,add}=fixture(t);
  const {model,remote,mcp}=add("default");
  const read=(kind:"model"|"a2a"|"mcp",id:string,project="default",flags=channels)=>
    connectionStatus(store,project,flags,{kind,id},null);
  const snapshot=()=>store.db.prepare("SELECT COUNT(*) AS n FROM events").get();
  const before=snapshot();
  for (const [kind,id,revision,code] of [
    ["model",model.id,model.revision,"configured"],
    ["a2a",String(remote.id),remote.updatedAt,"configured"],
    ["mcp",String(mcp.id),mcp.settingsRevision,"catalog-pending"],
  ] as const) {
    const result=read(kind,id);
    assert.ok(result);
    assert.equal(result.id,id);
    assert.equal(result.kind,kind);
    assert.equal(result.scope,"local");
    assert.equal(result.code,code);
    assert.equal(result.revision,revision);
    assert.equal(new Date(result.checkedAt).toISOString(),result.checkedAt);
    assert.doesNotMatch(JSON.stringify(result),/private|https:|invalid|secret|bearer|fixture|openrouter|description|reports/i);
    assert.equal(read(kind,id,"other"),null);
    assert.equal(read(kind,randomUUID()),null);
    assert.equal(read(kind==="a2a"?"mcp":"a2a",id),null);
  }
  assert.deepEqual(snapshot(),before);
  assert.equal(read("a2a",String(remote.id),"default",{...channels,a2aEnabled:false})?.code,"configured");
  assert.equal(read("a2a",String(remote.id),"default",{...channels,a2aOutboundEnabled:false})?.code,"channel-disabled");
  assert.equal(read("mcp",String(mcp.id),"default",{...channels,mcpEnabled:false})?.code,"channel-disabled");
  const target = {kind:"a2a" as const,id:String(remote.id)};
  store.db.prepare("UPDATE a2a_remotes SET interface_url=? WHERE id=?").run("http://localhost:8000/review",target.id);
  assert.equal(read("a2a",target.id)?.code,"endpoint-blocked");
  assert.equal(connectionStatus(store,"default",{...channels,a2aAllowLoopbackOutbound:true},target,null)?.code,"configured");
  store.db.prepare("UPDATE a2a_remotes SET output_modes_json='damaged' WHERE id=?").run(target.id);
  assert.equal(read("a2a",target.id)?.code,"invalid-settings");
  store.modelConnections.allowlist.length=0;
  assert.equal(read("model",model.id)?.code,"endpoint-blocked");
  store.modelConnections.retire("default",model.id,1,"editor");
  assert.equal(read("model",model.id)?.code,"archived");
});

test("local model status respects agent pinning, actual draft support and the stored key requirement", t=>{
  const {store,add}=fixture(t);
  const {model,remote}=add("default");
  const binding=store.modelConnections.create("default",{name:"Bound",provider:"a2a",model:remote.id,endpoint,
    upstream:"e".repeat(64),priceMicros:2,budgetMicros:500},"editor");
  const read=(id:string,flags=channels)=>connectionStatus(store,"default",flags,{kind:"model",id},null)?.code;
  assert.equal(read(binding.id),"configured");
  setModelPolicy(store,"default","admin",{enabled:false,revision:0});
  assert.equal(read(binding.id),"project-denied");
  assert.equal(read(model.id),"project-denied");
  assert.equal(connectionStatus(store,"default",channels,{kind:"a2a",id:String(remote.id)},null)?.code,"configured");
  setModelPolicy(store,"default","admin",{enabled:true,revision:1});
  setProjectPolicy(store,"default","agent","admin",{enabled:false,revision:0});
  assert.equal(connectionStatus(store,"default",channels,{kind:"a2a",id:String(remote.id)},null)?.code,"direct-denied");
  assert.equal(read(binding.id),"configured");
  assert.equal(read(binding.id,{...channels,a2aEnabled:false}),"channel-disabled");
  store.db.prepare("UPDATE a2a_remotes SET card_sha256=? WHERE id=?").run("a".repeat(64),String(remote.id));
  assert.equal(read(binding.id),"binding-unavailable");
  store.db.prepare("UPDATE a2a_remotes SET card_sha256=? WHERE id=?").run("e".repeat(64),String(remote.id));
  store.updateA2ARemote(String(remote.id),{enabled:false});
  assert.equal(read(binding.id),"binding-unavailable");
  assert.equal(connectionStatus(store,"default",channels,{kind:"a2a",id:String(remote.id)},null)?.code,"disabled");
  store.db.prepare("UPDATE model_connections SET secret_blob='' WHERE id=?").run(model.id);
  assert.equal(read(model.id),"key-missing");
  store.db.prepare("UPDATE model_connections SET config_json='invalid' WHERE id=?").run(model.id);
  assert.equal(read(model.id),"invalid-settings");
});

test("MCP status distinguishes pending, stale, failed and unreadable catalogs and checks sandbox policy", t=>{
  const {store,add} = fixture(t);
  const {mcp} = add("default"), id=String(mcp.id);
  const read=(available=false,networkPolicyEnforced=false)=>
    connectionStatus(store,"default",channels,{kind:"mcp",id},{enabled:available,available,networkPolicyEnforced});
  const save=(empty=false)=>store.saveMcpCatalog(id,
    empty ? [] : normalizeCatalogTools("reports",[{name:"restricted_tool",description:"private catalog",inputSchema:{type:"object"}}]),
    60_000,"private");
  const operator = {subject:"admin",display:"Admin"};
  store.setMcpEmergencyDeny(true,"Operator pause",operator);
  assert.equal(read()?.code,"emergency-deny");
  assert.doesNotMatch(JSON.stringify(read()),/Operator pause|Admin/);
  store.setMcpEmergencyDeny(false,"Done",operator);
  const saved = store.getSetting("mcp_emergency_deny")!;
  const set = store.db.prepare("UPDATE settings SET value=? WHERE key='mcp_emergency_deny'");
  for (const bad of ["{}", "null", "broken", '{"enabled":true,"enabled":false}']) {
    set.run(bad);
    assert.equal(read()?.code,"policy-unknown");
  }
  set.run(JSON.stringify({enabled:true,reason:"x".repeat(499)+"\ud83d"}));
  assert.equal(read()?.code,"emergency-deny");
  set.run(saved);
  setProjectPolicy(store,"default","mcp","admin",{enabled:false,revision:0});
  assert.equal(read()?.code,"mcp-http-denied");
  setProjectPolicy(store,"default","mcp","admin",{enabled:true,revision:1});
  save(true);
  assert.equal(read()?.code,"catalog-empty");
  save();
  const current = read();
  assert.ok(current && current.code==="configured" && "lastSyncAt" in current);
  assert.ok(current.lastSyncAt && current.catalogExpiresAt && current.lastSyncAt < current.catalogExpiresAt);
  assert.doesNotMatch(JSON.stringify(current),/restricted_tool|private|http:|https:|endpoint|inputSchema/);
  store.db.prepare("UPDATE mcp_servers SET catalog_expires_at=? WHERE id=?").run("2025-01-01T00:00:00.000Z",id);
  assert.equal(read()?.code,"catalog-expired");
  store.saveMcpCatalogError(id,"private operator diagnostics");
  assert.equal(read()?.code,"catalog-failed");
  assert.doesNotMatch(JSON.stringify(read()),/private|diagnostics/);
  save();
  assert.equal(read()?.code,"configured");
  store.db.prepare("UPDATE mcp_servers SET sandbox_summary_json='{}' WHERE id=?").run(id);
  assert.equal(read()?.code,"catalog-invalid");
  store.db.prepare("UPDATE mcp_servers SET sandbox_summary_json=NULL WHERE id=?").run(id);
  store.db.prepare("UPDATE mcp_servers SET protocol_version='unsupported' WHERE id=?").run(id);
  assert.equal(read()?.code,"catalog-invalid");
  store.db.prepare("UPDATE mcp_servers SET protocol_version='2026-07-28' WHERE id=?").run(id);
  assert.equal(read()?.code,"configured");
  store.db.prepare("UPDATE mcp_servers SET endpoint='http://tools.invalid' WHERE id=?").run(id);
  assert.equal(read()?.code,"invalid-settings");
  assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
  store.db.prepare("UPDATE mcp_servers SET endpoint='bad' WHERE id=?").run(id);
  assert.deepEqual(store.listMcpServers().find(item=>item.id===id)!.tools, []);
  assert.equal(read()?.code,"invalid-settings");
  assert.equal(store.updateMcpServer(id,{enabled:false})!.enabled,false);
  assert.equal(read()?.code,"disabled");
  store.db.prepare("UPDATE mcp_servers SET enabled=1,endpoint='https://tools.invalid',catalog_json='damaged' WHERE id=?").run(id);
  assert.equal(read()?.code,"catalog-invalid");
  store.db.prepare("UPDATE mcp_servers SET transport='container' WHERE id=?").run(id);
  assert.equal(read()?.code,"sandbox-unavailable");
  assert.equal(read(true)?.code,"sandbox-unavailable");
  assert.equal(read(true,true)?.code,"catalog-invalid");
  store.db.prepare("UPDATE mcp_servers SET enabled=0 WHERE id=?").run(id);
  assert.equal(read()?.code,"disabled");
});

test("a model status uses transport restrictions even for explicitly listed endpoints",t=>{
  const {store}=fixture(t);
  const blocked="https://10.0.0.1/v1",local="http://127.0.0.1:11434/v1";
  store.modelConnections.allowlist.push(blocked,local);
  for (const [endpoint,code] of [[blocked,"endpoint-blocked"],[local,"configured"]] as const) {
    const model=store.modelConnections.create("default",{name:code,provider:"openai-compatible",model:"demo",
      endpoint,...(endpoint===blocked ? {apiKey:"fixture-key",inputMicros:1,outputMicros:2} : {}),budgetMicros:1000},"admin");
    assert.equal(connectionStatus(store,"default",channels,{kind:"model",id:model.id},null)?.code,code);
  }
});

test("direct A2A status respects available message formats and the authenticated session without decrypting data", t=>{
  const {store,add}=fixture(t);
  const {model,remote}=add("default"), id=String(remote.id);
  const read=(oidc=false)=>connectionStatus(store,"default",channels,{kind:"a2a",id},null,oidc);
  const formats=store.db.prepare("UPDATE a2a_remotes SET input_modes_json=?,allow_file_artifacts=? WHERE id=?");
  for (const [modes,files,expected] of [
    [["application/pdf"],0,"input-unavailable"],
    [["application/pdf"],1,"configured"],
    [["application/json"],0,"configured"],
    [["application/pdf","text/plain"],0,"configured"],
  ] as const) {
    formats.run(JSON.stringify(modes),files,id);
    assert.equal(read()?.code,expected);
  }
  store.db.prepare("UPDATE a2a_remotes SET auth_mode='oauth2_token_exchange',auth_blob='unreadable' WHERE id=?").run(id);
  assert.equal(read()?.code,"oidc-required");
  assert.equal(read(true)?.code,"configured");
  store.db.prepare("UPDATE model_connections SET secret_blob='unreadable' WHERE id=?").run(model.id);
  const status=connectionStatus(store,"default",channels,{kind:"model",id:model.id},null);
  assert.equal(status?.code,"configured");
  assert.doesNotMatch(JSON.stringify([read(),read(true),status]),/unreadable|oauth2|token|https:|secret_blob/);
});
