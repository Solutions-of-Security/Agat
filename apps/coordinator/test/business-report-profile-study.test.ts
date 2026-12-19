import assert from "node:assert/strict";
import {test} from "node:test";
import {operations,requestFor,sha} from "../../../scripts/lib/report-comparison-cases.js";
import {arms,assertFrozenStudy,frozenStudySha256,study,studyCases,studyManifest} from "../../../scripts/lib/report-profile-study.js";
import {AgatStore} from "../src/database.js";
import {getInternalReportPack} from "../src/process-packs.js";
import type {ProcessGraph} from "../src/types.js";
import {prepareStudy,rulesAdapter,studyPlan} from "./report-study-profiles.js";

test("a fresh CSV has forty independent group selectors and a separately checkable exact answer key",() => {
  const {csv,tasks} = studyCases();
  const [header,...lines] = csv.trimEnd().split("\n");
  assert.equal(header,"Период,Район,Принято,Возвращено");
  assert.equal(new Set(tasks.map(t=>t.id)).size,40);
  assert.equal(new Set(tasks.map(t=>t.table.group)).size,40);
  assert.equal(lines.length,74);
  for (const batch of [tasks.slice(0,20),tasks.slice(20)]) {
    for (const operation of operations) {
      const subset = batch.filter(t=>t.table.operation === operation);
      assert.equal(subset.length,5);
      assert.equal(subset.filter(t=>!t.expected).length,1);
    }
    for (const task of batch) {
      const {table} = task;
      assert.deepEqual(JSON.parse(requestFor(task)).table,table);
      assert.ok(Buffer.byteLength(requestFor(task)) <= study.embeddingRequestBytes);
      const rows = lines.map((s,i)=>({cells:s.split(","),address:"C"+(i+2)})).filter(r=>r.cells[1] === table.group);
      const may = rows.find(r=>r.cells[0] === table.firstPeriod);
      const june = rows.find(r=>r.cells[0] === table.secondPeriod);
      if (!may || !june) {
        assert.equal(rows.length,1);
        assert.equal(task.expected,null);
        assert.equal(task.cells,null);
        continue;
      }
      assert.equal(rows.length,2);
      const x = Number(may.cells[2]), y = Number(june.cells[2]);
      const op = table.operation;
      const result = {sum:x+y,difference:x-y,ratio:x/y,percent_change:(y-x)/Math.abs(x)*100}[op];
      assert.deepEqual(task.expected,[op,x,y,result]);
      assert.deepEqual(task.cells,[may.address,june.address]);
    }
  }
});

test("four arms have equal order and carry-over counts, frozen inputs, profiles and a shared task budget",() => {
  const {tasks} = studyCases();
  const plan = studyPlan();
  assert.equal(plan.planSha256,frozenStudySha256);
  assertFrozenStudy(plan);
  const altered = structuredClone(plan);
  altered.sequence[1] = altered.sequence[0]!;
  assert.throws(()=>assertFrozenStudy(altered),/predeclared/);
  altered.sequence.pop();
  assert.throws(()=>assertFrozenStudy(altered),/predeclared/);
  assert.throws(()=>assertFrozenStudy(studyManifest(sha("changed"))),/predeclared/);
  assert.notEqual(studyManifest(sha("changed")).planSha256,plan.planSha256);
  assert.equal(plan.sequence.length,480);
  assert.equal(study.calls*study.contextWindow,98_304);
  assert.equal(study.calls*study.maxOutputTokens,12_288);
  assert.equal(study.toolCalls + study.externalCalls + study.paidRequests,0);
  for (const trial of [1,2,3]) {
    const seq = plan.sequence.filter(r=>r.trial === trial);
    for (const task of tasks) {
      const group = seq.filter(r=>r.id === task.id);
      assert.deepEqual(group.map(r=>r.position),[1,2,3,4]);
      assert.deepEqual(new Set(group.map(r=>r.arm)),new Set(arms));
      assert.ok(group.every(r=>r.inputSha256 === sha(requestFor(task))));
    }
    for (const arm of arms) {
      for (const pos of [1,2,3,4]) assert.equal(seq.filter(r=>r.position === pos && r.arm === arm).length,10);
      for (const other of arms.filter(a=>a!==arm)) {
        assert.equal(seq.filter((r,i)=>r.position<4 && r.arm===arm && seq[i+1]!.arm===other).length,10);
      }
    }
  }
});

test("isolated profiles share the reporting contract, approval and sources without changing the release catalog",() => {
  const s = new AgatStore(":memory:",{seedDemo:false});
  try {
    const collection = String(s.createKnowledgeCollection({name:"Districts",embeddingModel:"embeddinggemma",...study.collection}).id);
    const before = [1,2,3,4].map(getInternalReportPack);
    const profiles = prepareStudy(s,collection);
    assert.equal(profiles.size,4);
    const agents = s.listAgents();
    for (const arm of arms) {
      const {id,version,ids} = profiles.get(arm)!;
      const graph = s.getProcessVersion(id,version)!.graph as ProcessGraph;
      assert.deepEqual(graph.requiredKnowledgeCollectionIds,[collection]);
      assert.deepEqual(graph.mcpToolAllowlist,[]);
      assert.equal(graph.nodes[0]!.config.inputContract,"report-request.v3");
      assert.deepEqual(graph.nodes.slice(-4).map(n=>n.type),["agent","approval","artifact","end"]);
      const stages = graph.nodes.filter(n=>n.type === "agent");
      assert.deepEqual(stages.map(n=>n.config.agentId),arm==="chain" ? [ids.researcher,ids.analyst,ids.reviewer] : [ids.reviewer]);
      assert.equal(stages.at(-1)!.config.outputContract,"business-report.v1");
      const reviewer = agents.find(a=>a.id===ids.reviewer)!;
      assert.equal(reviewer.systemPrompt,getInternalReportPack(4).roles[0]!.systemPrompt);
      assert.equal(reviewer.model,arm==="rules" ? rulesAdapter : "qwen3:8b");
      if (arm==="team") {
        assert.equal(reviewer.runtime,"langgraph");
        assert.deepEqual(reviewer.runtimeConfig,{profile:"specialist_team_v1",maxIterations:3,maxHandoffs:1,
          stateSchema:"specialist_team_state_v1",specialistAgentIds:[ids.researcher,ids.analyst]});
      } else assert.equal(reviewer.runtime,"single");
    }
    assert.deepEqual(s.getProcessPackHistory("internal-report"),[]);
    assert.equal(s.getProcessPackInstallation("internal-report"),null);
    assert.deepEqual([1,2,3,4].map(getInternalReportPack),before);
  } finally {s.close();}
});
