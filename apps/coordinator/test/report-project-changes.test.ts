import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { readUsageMetrics } from "../src/product-usage-store.js";
import { reportProjectChanges, REPORT_SWITCH_QUERY } from "../src/report-project-changes.js";
import { decisionFixture } from "./pack-decision-fixture.js";
import { pack, target } from "./pack-golden-fixture.js";

const from="2000-01-01T00:00:00.000Z";
const forward={fromVersion:1,toVersion:2,count:1};
const backward={fromVersion:2,toVersion:1,count:1};
const retired=[{version:1,count:1}];

function setup(t:TestContext) {
  const artifactsDir=mkdtempSync(join(tmpdir(),"agat-changes-"));
  const store=new AgatStore(":memory:",{seedDemo:false,artifactsDir});
  t.after(()=>{store.close();rmSync(artifactsDir,{recursive:true,force:true});});
  const fixture=decisionFixture(store);
  const next={version:2,manifestSha256:getInternalReportPack(2).manifestSha256};
  store.installProcessPack(pack.id,{...next,model:pack.defaults.model,
    knowledgeCollectionIds:fixture.golden.installation.knowledgeCollectionIds});
  const up=()=>store.activateProcessPack(pack.id,{...next,expectedActiveManifestSha256:target.manifestSha256});
  const back=()=>store.activateProcessPack(pack.id,{...target,expectedActiveManifestSha256:next.manifestSha256});
  const period=(from:string,to:string)=>reportProjectChanges(store,{projectId:"default",from,to});
  const read=(projectId="default",sample="test")=>readUsageMetrics(store,projectId,new URLSearchParams({
    from,to:"now",asOf:"now",sample,cohortId:"",timeZone:"UTC"}));
  return {...fixture,store,up,back,period,read};
}

test("a switch and a withdrawal describe the project, not the observed participants",t=>{
  const {store,up,back,read,decide,action,advance}=setup(t);
  store.createProject({id:"other",name:"Other"});
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const empty={switches:[],withdrawals:[]};
  assert.deepEqual(read().projectChanges,empty);
  advance("draft","verify","review","approve","publish");
  up(); up();
  const withdrawal=action("rollback");
  decide(withdrawal);
  assert.equal(decide(withdrawal).replayed,true);
  // The public read excludes the upper endpoint, even on a millisecond tie.
  t.mock.timers.tick(1);
  assert.deepEqual(read().projectChanges,{switches:[forward],withdrawals:retired});
  back(); back(); up();
  t.mock.timers.tick(1);
  const expected={switches:[{...forward,count:2},backward],withdrawals:retired};
  for (const sample of ["real","demo","test","unclassified"]) {
    const result=read("default",sample);
    assert.equal(result.funnel.started,0);
    assert.deepEqual(result.projectChanges,expected);
  }
  assert.deepEqual(read("other").projectChanges,empty);
});

test("use independent half-open intervals for the switch and the dated decision",t=>{
  const {store,up,back,period,advance,decide,action}=setup(t);
  advance("draft","verify","review","approve","publish");
  up(); back();
  const {receipt}=decide(action("rollback"));
  const at=receipt.createdAt, to=new Date(Date.parse(at)+1).toISOString();
  const rows=store.db.prepare("SELECT id FROM events WHERE type='process.pack.activated' ORDER BY id").all();
  const edit=store.db.prepare("UPDATE events SET created_at=? WHERE id=?");
  edit.run(from,Number(rows[0]!.id));
  edit.run(at,Number(rows[1]!.id));
  assert.deepEqual(period(from,at),{switches:[forward],withdrawals:[]});
  assert.deepEqual(period(at,to),{switches:[backward],withdrawals:retired});
  assert.deepEqual(period(to,"2100-01-01T00:00:00.000Z"),{switches:[],withdrawals:[]});
});

test("a broken audit stream yields no count, without concealing the other stream",t=>{
  const {store,up,back,period,advance}=setup(t);
  advance("draft","verify","review","approve","publish","rollback");
  up(); back();
  const read=()=>period(from,"2100-01-01T00:00:00.000Z");
  const last=store.db.prepare("SELECT id,data_json FROM events WHERE type='process.pack.activated' ORDER BY id DESC LIMIT 1").get()!;
  const edit=store.db.prepare("UPDATE events SET data_json=? WHERE id=?");
  const raw=String(last.data_json);
  for (const bad of ["{", '{"toVersion":1,'+raw.slice(1), ...[{fromVersion:1},{projectId:"other"},{packId:"other"},
    {fromManifestSha256:"a".repeat(64)},{processId:"wrong"}].map(change=>JSON.stringify({...JSON.parse(raw),...change}))]) {
    edit.run(bad,Number(last.id));
    assert.deepEqual(read(),{switches:null,withdrawals:retired});
  }
  edit.run(raw,Number(last.id));
  store.db.prepare("UPDATE events SET data_json='{}' WHERE type='process.pack.decision'").run();
  assert.deepEqual(read(),{switches:[forward,backward],withdrawals:null});
  store.db.prepare("DELETE FROM events WHERE id=?").run(Number(last.id));
  assert.deepEqual(read(),{switches:null,withdrawals:null});
});

test("the project switch query uses the retained status index before and after opening an installation",t=>{
  const {store,up,period}=setup(t);
  const plan=()=>store.db.prepare("EXPLAIN QUERY PLAN "+REPORT_SWITCH_QUERY).all("default",10001);
  assert.match(JSON.stringify(plan()),/SEARCH events USING INDEX idx_pack_status_project/);
  up();
  assert.match(JSON.stringify(plan()),/SEARCH events USING INDEX idx_pack_status_project/);
  store.db.exec("DROP INDEX idx_pack_status_project");
  assert.deepEqual(period(from,"2100-01-01T00:00:00.000Z"),{switches:[forward],withdrawals:[]});
});
