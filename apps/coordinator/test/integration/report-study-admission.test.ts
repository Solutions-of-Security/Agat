import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {requestFor} from "../../../../scripts/lib/report-comparison-cases.js";
import {arms,models,study,studyCases} from "../../../../scripts/lib/report-profile-study.js";
import {AgatStore} from "../../src/database.js";
import {KNOWLEDGE_CSV_MEDIA_TYPE} from "../../src/knowledge-tables.js";
import {prepareStudy,rulesAdapter} from "../report-study-profiles.js";

// No inference or network. Exercise the actual admission policy with short
// intermediate outputs; this does not establish that arbitrary replies fit.
test("all four profiles reach local inference with the fixed question and a short complete history",async t=>{
  const root = mkdtempSync(join(tmpdir(),"agat-study-fit-"));
  const s = new AgatStore(":memory:",{seedDemo:false,artifactsDir:root});
  t.after(()=>{s.close();rmSync(root,{recursive:true,force:true});});
  const {tasks,csv} = studyCases();
  const embeddingModel = "embeddinggemma";
  s.updateModelRouterPolicy({enabled:false});
  const id = String(s.createKnowledgeCollection({name:"Districts",embeddingModel,...study.collection}).id);
  const row = s.db.prepare("SELECT chunk_size,chunk_overlap,top_k FROM knowledge_collections WHERE id=?").get(id)!;
  assert.deepEqual([row.chunk_size,row.chunk_overlap,row.top_k],[400,80,3]);
  await s.uploadKnowledgeDocument(id,{name:"study.csv",mediaType:KNOWLEDGE_CSV_MEDIA_TYPE,
    contentBase64:Buffer.from(csv).toString("base64")});
  const node = s.registerNode({name:"study",platform:"test",enrollmentToken:"test",
    models:[models[0].name,rulesAdapter],embeddingModels:[embeddingModel],agentRuntimes:["single","langgraph"],
    agentRuntimeProfiles:["tool_loop_v1","specialist_team_v1"]}).id;
  for (let job=s.leaseKnowledgeEmbedding(node);job;job=s.leaseKnowledgeEmbedding(node)) {
    s.completeKnowledgeEmbedding(node,job.leaseId,job.chunks.map(chunk=>({chunkId:chunk.id,embedding:[1,0]})));
  }
  const profiles = prepareStudy(s,id);
  const probes = [];
  for (const task of tasks) for (const arm of arms) {
    const p = profiles.get(arm)!,input = requestFor(task);
    const instance = s.startProcess(p.id,{input,version:p.version,startMode:"now",resultDestination:"history"})!;
    for (const role of arm==="chain" ? ["researcher","analyst","reviewer"] : ["reviewer"]) {
      const lease = s.leaseNext(node)!;
      assert.equal(lease.run.id,instance.runId);
      assert.equal(lease.stage.processNodeId,role);
      const retrieval = s.searchKnowledge(node,lease.leaseId,
        {queries:[{embeddingModel,collectionIds:[id],vector:[1,0],topK:study.collection.topK}]});
      assert.equal(retrieval.hits.length,3);
      // Upstream agents share the same table request and ranking but do
      // not produce a structured business report.
      if (role!=="reviewer" || !task.expected) assert.ok(!("tableCitations" in retrieval));
      else {
        assert.ok(retrieval.tableCitations);
        assert.ok(retrieval.tableCitations.values.every(ref=>retrieval.tableCitations!.calculation.includes(ref)));
        assert.ok(retrieval.tableCitations.calculation.every(ref=>retrieval.hits.some(hit=>hit.marker===ref)));
      }
      probes.push({input,arm,lease,retrieval});
      s.completeLease(node,lease.leaseId,"x");
    }
  }
  assert.equal(probes.length,240);
  const check = fileURLToPath(new URL("./report_study_admission.py",import.meta.url));
  const result = spawnSync("python3",["-I","-B",check],{encoding:"utf8",timeout:120_000,
    input:JSON.stringify({study,probes,requests:tasks.map(requestFor)})});
  assert.equal(result.status,0,result.error?.message ?? result.stderr);
  assert.equal(result.stdout.trim(),"240 searches, 320 budget checks");
});
