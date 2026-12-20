import assert from "node:assert/strict";
import { test } from "node:test";
import { AgatStore } from "../src/database.js";
import { ModelRevisionConflict } from "../src/model-connections.js";
import { programmaticFixture } from "./helpers/programmatic-access.js";

const first={budgetMicros:10_000,runMicros:1_000};
const lower={budgetMicros:2_000,runMicros:100};

test("only a current project budget can replace both limits, even after returning to old values",async t=>{
  const f=await programmaticFixture();
  t.after(()=>f.cleanup());
  const path="/model-budgets";
  const token=f.token("admin");
  const put=(data:unknown)=>f.api(token,path,"PUT",data);
  const get=async()=>{
    const response=await f.api(token,"/model-connections");
    assert.equal(response.status,200);
    const {budgetMicros,runMicros,budgetRevision}=await response.json() as Record<string,unknown>;
    return {budgetMicros,runMicros,budgetRevision};
  };
  assert.deepEqual(await get(),{budgetMicros:0,runMicros:0,budgetRevision:0});
  for (const role of ["operator","designer","auditor","viewer"] as const) {
    assert.equal((await f.api(f.token(role),path,"PUT",{...first,revision:0})).status,403);
  }
  assert.equal((await f.api(token,path+"?project=beta","PUT",first)).status,400);
  for (const bad of [null,[],{...first,project:"beta"},{...first,actor:"other"},{...first,runMicros:10_001},
    ...[null,-1,0.1,2_000_000_000,false,"0"].map(revision=>({...first,revision}))]) {
    assert.equal((await put(bad)).status,400,JSON.stringify(bad));
  }
  assert.equal((await put({...lower,revision:1})).status,409);
  assert.deepEqual(await (await put(first)).json(),{...first,budgetRevision:1});
  assert.deepEqual(await get(),{...first,budgetRevision:1});
  assert.deepEqual(await (await put({...lower,revision:1})).json(),{...lower,budgetRevision:2});
  for (const stale of [first,{...first,revision:0},{...first,revision:1},{...first,revision:3}]) {
    const response=await put(stale);
    assert.equal(response.status,409);
    assert.equal((await response.json() as {code:string}).code,"MODEL_REVISION_CONFLICT");
    assert.deepEqual(await get(),{...lower,budgetRevision:2});
  }
  assert.deepEqual(await (await put({...first,revision:2})).json(),{...first,budgetRevision:3});
  assert.equal((await put({...lower,revision:1})).status,409);
  assert.deepEqual(await get(),{...first,budgetRevision:3});
  assert.equal(f.store.modelConnections.summary("beta").budgetRevision,0);
  const beta=await f.api(token,path,"PUT",{...lower,revision:0},"beta");
  assert.equal(beta.status,200);
  assert.deepEqual(await beta.json(),{...lower,budgetRevision:1});
  assert.equal(f.store.modelConnections.summary("beta").budgetRevision,1);
  assert.deepEqual(await get(),{...first,budgetRevision:3});
  const log=f.store.db.prepare("SELECT revision FROM model_audit WHERE action='limits' AND project_id=? ORDER BY revision").all("alpha");
  assert.deepEqual(log.map(row=>row.revision),[1,2,3]);
});

test("an existing budget starts at revision one and a missing audit rolls back the limits",t=>{
  const store=new AgatStore(":memory:",{seedDemo:false});
  t.after(()=>store.close());
  const registry=store.modelConnections;
  const read=()=>registry.summary("default");
  store.db.prepare("INSERT INTO model_budgets(project_id,budget_micros,run_micros) VALUES (?,?,?)")
    .run("default",first.budgetMicros,first.runMicros);
  assert.equal(read().budgetRevision,1);
  store.db.prepare("INSERT INTO model_audit(id,project_id,target,actor,action,revision,created_at) VALUES (?,?,?,?,?,?,?)")
    .run("old","default","default","owner","limits",0,"2025-01-01T00:00:00Z");
  assert.equal(read().budgetRevision,1);
  assert.throws(()=>registry.limits("default",lower,"admin"),ModelRevisionConflict);
  const before=read();
  store.db.exec("CREATE TRIGGER skip_entry BEFORE INSERT ON model_audit BEGIN SELECT RAISE(IGNORE); END");
  const write=()=>registry.limits("default",{...lower,revision:1},"admin");
  assert.throws(write,/запись об изменении/);
  assert.deepEqual(read(),before);
  store.db.exec("DROP TRIGGER skip_entry");
  assert.deepEqual(write(),{...lower,budgetRevision:2});
  assert.equal(read().budgetRevision,2);
  assert.throws(write,ModelRevisionConflict);
});
