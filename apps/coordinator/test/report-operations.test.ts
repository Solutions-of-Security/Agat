import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { PRODUCT_USAGE_SCHEMA } from "../src/product-usage.js";
import { reportOperations, type Submission } from "../src/report-operations.js";

function isolated(t: TestContext) {
  const artifactsDir = mkdtempSync(join(tmpdir(), "agat-report-operations-"));
  t.after(() => rmSync(artifactsDir, {recursive:true, force:true}));
  return new AgatStore(":memory:", {seedDemo:false, artifactsDir});
}

function scenario(store: AgatStore) {
  const pack=getInternalReportPack(3);
  store.updateModelRouterPolicy({enabled:false});
  const model=pack.defaults.model, embeddingModel=pack.defaults.embeddingModel;
  const id=String(store.createKnowledgeCollection({name:"Counts",embeddingModel}).id);
  store.ingestKnowledgeDocument(id,{name:"July.csv",content:"Synthetic source for the reviewer. July 100 requests. August 120."});
  const installed=store.installProcessPack(pack.id,{model,version:3,manifestSha256:pack.manifestSha256,knowledgeCollectionIds:[id]}).installation!;
  const node=store.registerNode({enrollmentToken:"test",name:"Synthetic",platform:"test",models:[model],embeddingModels:[embeddingModel]}).id;
  for (let job=store.leaseKnowledgeEmbedding(node); job; job=store.leaseKnowledgeEmbedding(node)) {
    store.completeKnowledgeEmbedding(node,job.leaseId,job.chunks.map(chunk=>({chunkId:chunk.id,embedding:[1,0]})));
  }
  return (kind:"reject"|"approve"|"manual"|"source"|"number"|"field"):Submission=>{
    const instance=store.startProcess(installed.processId,{input:pack.sample.input,version:installed.processVersion,
      startMode:"now",resultDestination:"history"})!;
    const runId=String(instance.runId), lease=store.leaseNext(node)!;
    assert.equal(lease.run.id,runId);
    const [hit]=store.searchKnowledge(node,lease.leaseId,{queries:[{embeddingModel,collectionIds:[id],vector:[1,0]}]}).hits;
    const sourceRefs=[kind==="source" ? "K999" : hit!.marker];
    const result=kind==="field" ? "{}" : JSON.stringify({schemaVersion:"business-report.v1",status:kind==="manual"?"insufficient":"ready",
      summary:"Synthetic report",claims:kind==="manual"?[]:[{id:"july",text:"100",sourceRefs}],artifactRefs:[],
      calculations:kind==="number"?[{id:"diff",operation:"difference",operands:[120,100],result:25,sourceRefs}]:[],
      limitations:["Synthetic sample"]});
    store.completeLease(node,lease.leaseId,result);
    if (kind==="reject" || kind==="approve") {
      const stage=store.db.prepare("SELECT id FROM stages WHERE run_id=? AND process_node_id='approval'").get(runId);
      assert.ok(stage);
      store.decideApproval(String(stage.id),kind==="approve");
    }
    const createdAt=String(store.db.prepare("SELECT created_at FROM runs WHERE id=?").get(runId)!.created_at);
    const graph=String(store.db.prepare("SELECT graph_json FROM process_instances WHERE run_id=?").get(runId)!.graph_json);
    return {schemaVersion:PRODUCT_USAGE_SCHEMA,name:"run_submitted",scenario:"internal_report",sample:"test",source:"server",
      confirmedAt:new Date().toISOString(),recordedAt:createdAt,occurredAt:createdAt,projectId:"default",cohortId:null,taskId:randomUUID(),eventId:randomUUID(),participantKey:null,
      definition:{packId:"internal-report",packVersion:3,processId:installed.processId,processVersion:installed.processVersion,
        graphSha256:createHash("sha256").update(graph).digest("hex")},
      execution:{kind:"unknown",requestedModelSetSha256:null},data:{runId,replayOfRunId:null}};
  };
}

test("separate the automatic check, request for help and approval from the final business decision",t=>{
  const store=isolated(t);
  try {
    const run=scenario(store);
    const attempts=(["approve","reject","manual","field","source","number"] as const).map(run);
    const results=reportOperations(store.db,"default",new Date().toISOString(),[...attempts,...attempts]);
    assert.deepEqual([...results],[[3,{
      attempts:6,
      checks:{validated:2,reviewRequired:1,fieldError:1,calculationError:1,evidenceError:1,unknown:0},
      approvals:{approved:1,rejected:1,unknown:4},
    }]]);
    assert.equal(reportOperations(store.db,"other",new Date().toISOString(),attempts).size,0);
    assert.equal(reportOperations(store.db,"default","2000-01-01T00:00:00.000Z",attempts).size,0);
  } finally {store.close();}
});

test("an unavailable, mismatched or ambiguous receipt never supplies a positive operation",t=>{
  const store=isolated(t);
  try {
    const entry=scenario(store)("approve"), id=entry.data.runId;
    const read = (input:Submission=entry) => reportOperations(store.db,"default",new Date().toISOString(),[input]).get(3)!;
    assert.equal(read({...entry,confirmedAt:undefined}).checks.unknown,1);
    assert.equal(read({...entry,confirmedAt:undefined}).approvals.unknown,1);
    const other=read({...entry,definition:{...entry.definition,processId:randomUUID()}});
    assert.equal(other.checks.unknown,1);
    assert.equal(other.approvals.unknown,1);
    const change=store.db.prepare("UPDATE events SET data_json=? WHERE run_id=? AND type='business.output.validated'");
    const raw=String(store.db.prepare("SELECT data_json FROM events WHERE run_id=? AND type='business.output.validated'").get(id)!.data_json);
    for (const invalid of ["malformed", "x".repeat(5000), '{"codes":[],'+raw.slice(1),JSON.stringify({...JSON.parse(raw),schemaSha256:"abc"}),
      JSON.stringify({...JSON.parse(raw),status:"invalid",codes:["unknown"]})]) {
      change.run(invalid,id);
      assert.equal(read().checks.unknown,1);
    }
    change.run(raw,id);
    assert.equal(read().checks.validated,1);
    store.db.prepare(`INSERT INTO events(run_id,stage_id,node_id,level,type,message,data_json,project_id,created_at)
      SELECT run_id,stage_id,node_id,level,type,message,data_json,project_id,created_at FROM events
      WHERE run_id=? AND type IN ('business.output.validated','approval.approved')`).run(id);
    assert.equal(read().checks.unknown,1);
    assert.equal(read().approvals.unknown,1);
    const many=Array.from({length:202},()=>({...entry,data:{runId:randomUUID(),replayOfRunId:null}}));
    const batch=reportOperations(store.db,"default",new Date().toISOString(),many).get(3)!;
    assert.equal(batch.attempts,202);
    assert.equal(batch.checks.unknown,202);
    assert.equal(batch.approvals.unknown,202);
  } finally {store.close();}
});

test("filter each attempt's clock window before checking for duplicate receipts or conflicting approvals",t=>{
  const store=isolated(t);
  try {
    const run=scenario(store);
    const entries=[run("approve"),run("reject")];
    const shift=(when:string,delta:number)=>new Date(Date.parse(when)+delta).toISOString();
    for (const [n,entry] of entries.entries()) {
      const id=entry.data.runId;
      entry.confirmedAt=shift(entry.occurredAt,100*(n+1));
      store.db.prepare(`UPDATE events SET created_at=CASE WHEN type='business.output.validated' THEN ? ELSE ? END
        WHERE run_id=? AND type IN ('business.output.validated','approval.approved','approval.rejected')`)
        .run(entry.occurredAt,entry.confirmedAt,id);
      store.db.prepare(`INSERT INTO events(run_id,stage_id,node_id,level,type,message,data_json,project_id,created_at)
        SELECT run_id,stage_id,node_id,level,
          CASE type WHEN 'approval.approved' THEN 'approval.rejected' WHEN 'approval.rejected' THEN 'approval.approved' ELSE type END,
          message,data_json,project_id,? FROM events
        WHERE run_id=? AND type IN ('business.output.validated','approval.approved','approval.rejected')`)
        .run(n===0 ? shift(entry.confirmedAt,1) : shift(entry.occurredAt,-1),id);
    }
    const result=reportOperations(store.db,"default",shift(entries[1]!.confirmedAt!,100),entries).get(3)!;
    assert.equal(result.checks.validated,2);
    assert.deepEqual(result.approvals,{approved:1,rejected:1,unknown:0});
  } finally {store.close();}
});
