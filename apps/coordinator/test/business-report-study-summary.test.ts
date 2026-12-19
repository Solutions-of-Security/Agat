import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {protocol,sha} from "../../../scripts/lib/report-comparison-cases.js";
import {study,studyCases} from "../../../scripts/lib/report-profile-study.js";
import {summarizeStudy} from "../../../scripts/lib/report-study-summary.js";
import {studySeries} from "./report-study-log-fixture.js";

const {log,records,header} = studySeries();
const {tasks} = studyCases();
type Sample = typeof records[number];

function late(r:Sample) {
  return {...r,elapsedMs:study.timeMs+1,stop:"wait_timeout",meter:{...r.meter,problem:"timeout"},passed:false,answer:null};
}
function failed(r:Sample) {
  return {...r,status:"failed",profiles:r.profiles.map(p=>({...p,status:"failed"})),waiting:false,
    noReceipt:true,matched:false,codes:[],outputSha256:undefined,tableCells:undefined,answer:null,passed:false};
}

test("all denominators, handoffs and nearest-rank times come from the complete observed series",()=>{
  let milliseconds = 0;
  const summary = summarizeStudy(log(records.map(r=>r.arm==="team" ? {...r,elapsedMs:++milliseconds} : r)));
  assert.equal(summary.failures,0);
  for (const arm of study.arms) {
    const s = summary.arms[arm];
    assert.deepEqual(s.total,{tasks:40,all:40,any:40,correct:120,attempts:120,allRate:1,anyRate:1,correctRate:1});
    assert.equal(s.refusal.correct,24);
    assert.equal(s.calculation.correct,96);
    assert.equal(s.evidence.withBothCells,96);
    assert.equal(s.evidence.checkCodes.insufficient_evidence,24);
    assert.equal(s.batches[1]!.correct,60);
    assert.equal(s.operations.ratio!.correct,30);
    assert.deepEqual(s.failures,{});
  }
  const {rules,single,chain,team} = summary.arms;
  assert.deepEqual(team.elapsedMs,{p50:60,p95:114});
  assert.equal(team.execution.assigned,80);
  assert.equal(team.execution.returned,80);
  assert.equal(team.usage.generations,280);
  assert.equal(chain.usage.generations,360);
  assert.equal(single.usage.generations,120);
  assert.equal(rules.usage.generations,0);
  assert.equal(rules.usage.ruleCalls,120);
  assert.equal(summary.humanReview,false);
  assert.equal(summary.accepted,null);
  assert.equal(summary.manualEffort,null);
  assert.equal(summary.costPerAccepted,null);
  assert.ok(!JSON.stringify(summary).includes(records[0]!.runId));
});

test("support excludes unsupported rule trials for every arm without dropping any primary outcome",()=>{
  const missingUsage = records.map((r,i)=>{
    if (i===0) return {...failed(r),hits:[],verified:false,coverage:"table_evidence_missing",
      meter:{...r.meter,problem:"unsupported"}};
    if (i===1) return {...failed(r),meter:{...r.meter,problem:"usage",inputTokens:null,outputTokens:null}};
    if (r.arm==="rules" && r.id===tasks[1]!.id && r.trial===2) return late(r);
    return r;
  });
  const result = summarizeStudy(log(missingUsage));
  assert.equal(result.failures,3);
  assert.equal(result.commonSupport,39);
  for (const arm of study.arms) {
    assert.equal(result.arms[arm].total.attempts,120);
    assert.equal(result.arms[arm].commonSupport.attempts,117);
  }
  const {single,rules} = result.arms;
  assert.equal(single.usage.inputTokens,null);
  assert.equal(single.usage.outputTokens,null);
  assert.equal(single.usage.unknownTokens,1);
  assert.equal(single.usage.generations,120);
  assert.deepEqual(single.failures,{usage:1});
  assert.equal(single.commonSupport.all,39);
  assert.equal(rules.commonSupport.all,38);
  assert.equal(rules.total.all,38);
  assert.equal(rules.total.allRate,38/40);
  assert.equal(rules.total.correctRate,118/120);
  assert.equal(rules.commonSupport.anyRate,1);
  assert.equal(rules.total.any,40);
  assert.deepEqual(rules.failures,{unsupported:1,timeout:1});
  assert.equal(result.comparisons.single.wins,1);
  assert.equal(result.comparisons.single.neither,1);
  assert.equal(result.comparisons.team.wins,2);
});

test("the study owns its repetitions and keeps undefined rates for an empty support set",()=>{
  const samples = records.map(r=>r.arm==="rules" ?
    {...failed(r),hits:[],verified:false,coverage:"table_evidence_missing",meter:{...r.meter,problem:"unsupported"}} : r);
  const original = protocol.repetitions;
  try {
    Object.assign(protocol,{repetitions:2});
    const result = summarizeStudy(log(samples));
    assert.equal(result.arms.team.total.attempts,120);
    assert.equal(result.arms.team.total.all,40);
    assert.equal(result.comparisons.team.difference,1);
    assert.deepEqual(result.arms.team.commonSupport,{tasks:0,all:0,any:0,correct:0,attempts:0,
      allRate:null,anyRate:null,correctRate:null});
  } finally { Object.assign(protocol,{repetitions:original}); }
});

test("the descriptive margin uses forty paired groups and all three repetitions, without promoting a variant",()=>{
  const score = (wins:number)=>summarizeStudy(log(records.map(r=>r.arm==="rules" && r.trial===3 &&
    tasks.slice(0,wins).some(t=>t.id===r.id) ? late(r) : r)));
  const lower = score(20), upper = score(21);
  assert.equal(lower.comparisons.single.minimumNetWins,21);
  assert.equal(lower.comparisons.single.exceedsMargin,false);
  assert.equal(upper.comparisons.chain.exceedsMargin,true);
  assert.equal(upper.comparisons.team.lower,21/40-Math.sqrt(2*Math.log(60)/40));
  assert.equal(upper.comparisons.team.both,19);
  assert.equal(upper.arms.rules.total.any,40);
  assert.equal(upper.comparisons.team.wins,21);
  assert.equal(upper.selection,"retain-existing-no-automatic-promotion");
  const reverse = summarizeStudy(log(records.map(r=>r.arm==="team" ? late(r) : r)));
  assert.equal(reverse.comparisons.team.losses,40);
  assert.equal(reverse.comparisons.team.difference,-1);
  assert.equal(reverse.comparisons.team.exceedsMargin,false);
});

test("the CLI never emits a partial result, accepting older measurements only with a separate reference",()=>{
  const dir = mkdtempSync(join(tmpdir(),"study-summary-"));
  const file = join(dir,"study.log");
  const script = fileURLToPath(new URL("../../../scripts/summarize-report-study.ts",import.meta.url));
  const run = (...args:string[])=>spawnSync(process.execPath,["--import","tsx",script,...args],
    {encoding:"utf8",timeout:30000});
  try {
    const old = sha("another checkout");
    writeFileSync(file,log(records,{...header,codeSha256:old},{codeSha256:old}));
    assert.equal(run(file).status,1);
    const ok = run(file,"--code-sha256",old);
    assert.equal(ok.status,0);
    assert.equal(JSON.parse(ok.stdout).arms.single.total.correct,120);
    assert.equal(run(file,"--code-sha256").status,2);
    assert.equal(run(dir).status,1);
    if (process.platform!=="win32") {
      const pipe = join(dir,"reader");
      assert.equal(spawnSync("mkfifo",[pipe]).status,0);
      assert.equal(run(pipe).status,1);
    }
    for (const bytes of [Buffer.from("sensitive diagnostic"),Buffer.from([0xff,0xfe]),Buffer.from(log().slice(0,-2))]) {
      writeFileSync(file,bytes);
      const result = run(file);
      assert.equal(result.status,1);
      assert.equal(result.stdout,"");
      assert.ok(!result.stderr.includes("sensitive diagnostic") && !result.stderr.includes(file));
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
