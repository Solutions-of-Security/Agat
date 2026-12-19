import assert from "node:assert/strict";
import {test} from "node:test";
import {sha} from "../../../scripts/lib/report-comparison-cases.js";
import {study} from "../../../scripts/lib/report-profile-study.js";
import {studyLogMaxBytes,verifyStudyLog} from "../../../scripts/lib/report-study-log.js";
import {studySeries} from "./report-study-log-fixture.js";

const {log,records,header} = studySeries();
const raw = log();
const footer = ["✔ four local report profiles on the frozen synthetic CSV (10ms)",
  ...["tests 1","suites 0","pass 1","fail 0","cancelled 0","skipped 0","todo 0","duration_ms 10.02"].map(x=>"ℹ "+x)].join("\n");
const inventory = "["+study.models.map(m=>"('"+m.name+"', '"+m.digest+"')").reverse().join(", ")+"]";
const prefix = "Fixture port 11434\n"+inventory+"\n";

test("one complete predeclared series is bound to its entire record chain and an independent code version",()=>{
  const a = verifyStudyLog(raw);
  assert.equal(a.records.length,480);
  assert.equal(a.failures,0);
  assert.equal(Object.keys(a.definitions).length,7);
  assert.equal(verifyStudyLog((prefix+raw+"\n"+footer+"\n").replaceAll("\n","\r\n")).rolling,a.rolling);
  assert.throws(()=>verifyStudyLog(prefix.replace(study.models[1].digest,sha("other"))+raw+"\n"+footer));
  assert.throws(()=>verifyStudyLog(raw,sha("another revision")));
  const codeSha256 = sha("external trusted version");
  const old = log(records,{...header,codeSha256},{codeSha256});
  assert.throws(()=>verifyStudyLog(old));
  assert.equal(verifyStudyLog(old,codeSha256).failures,0);
  assert.notEqual(verifyStudyLog(old,codeSha256).rolling,a.rolling);
});

test("a new checksum cannot excuse a replacement, reordered trial, foreign version, extra field or mixed definitions",()=>{
  const changed = (i:number,fields:Record<string,unknown>)=>log(records.map((r,j)=>i===j ? {...r,...fields} : r));
  const first = records[0]!;
  for (const patch of [{humanReview:true},{setup:{...header.setup,indexRequests:0}},{ollama:"unknown"},
    {arch:"untrusted string"},{attempts:479},{planSha256:sha("other")},{secret:"extra"}]) {
    assert.throws(()=>verifyStudyLog(log(records,{...header,...patch})));
  }
  for (const patch of [{runId:first.runId},{manifestSha256:first.manifestSha256},{id:"district-302"},
    {trial:2},{position:4},{inputSha256:sha("changed")},{arm:"chain"},{extra:0},{window:16384}]) {
    assert.throws(()=>verifyStudyLog(changed(1,patch)));
  }
  const i = records.findIndex(r=>r.arm==="chain");
  const changedRoles = records[i]!.profiles.map(p=>p.role==="reviewer" ? {...p,definition:sha("other")} : p);
  assert.throws(()=>verifyStudyLog(changed(i,{profiles:changedRoles})));
  const j = records.findIndex((r,k)=>k>0 && r.arm==="rules");
  assert.throws(()=>verifyStudyLog(changed(j,{profiles:[{...records[j]!.profiles[0],definition:sha("swapped")}]})));
  assert.throws(()=>verifyStudyLog(log([records[1],records[0],...records.slice(2)])));
  assert.throws(()=>verifyStudyLog(log([records[0],records[0],...records.slice(2)])));
});

test("failed measurements remain in the denominator when the failure count and attempt evidence agree",()=>{
  const failed = records.map((r,i)=>i!==1 ? r : {...r,elapsedMs:study.timeMs+1,stop:"wait_timeout",
    meter:{...r.meter,problem:"timeout"},answer:null,passed:false});
  const result = verifyStudyLog(log(failed));
  assert.equal(result.failures,1);
  assert.equal(result.records.length,480);
  assert.equal(result.records[1]!.meter.problem,"timeout");
  const exited = records.map((r,i)=>i!==1 ? r : {...r,stop:"worker_exited",status:"cancelled",
    profiles:[{...r.profiles[0],status:"cancelled"}],matched:false,noReceipt:true,
    waiting:false,answer:null,passed:false,codes:[],outputSha256:undefined});
  assert.throws(()=>verifyStudyLog(log(exited)),/worker_exited/);
  assert.throws(()=>verifyStudyLog(log(failed,header,{failures:0})));
  assert.throws(()=>verifyStudyLog(log(failed,header,{rolling:sha("other")})));
  assert.throws(()=>verifyStudyLog(log(failed,header,{raw:"unexpected"})));
  assert.throws(()=>verifyStudyLog(raw.replace('"elapsedMs":200','"elapsedMs":201')));
});

test("reject partial, ambiguous or concatenated input and a failed runner footer",()=>{
  const lines = raw.split("\n");
  const [header,...body] = lines;
  const withLine = (s:string)=>[header,s,...body].join("\n");
  const swapped = footer.split("\n");
  [swapped[1],swapped[2]]=[swapped[2]!,swapped[1]!];
  for (const invalid of [raw+"\n"+raw,log(records.slice(1)),lines.slice(0,-1).join("\n"),
    lines.slice(1).join("\n"),withLine("unexpected"),raw+"\n# {}",
    raw.replace('"trial":1','"trial":1,"tr\\u0069al":1'),raw.replace('"trial":1','"trial":1.00000000000000001'),
    raw+"\n"+footer.replace("fail 0","fail 1"),raw+"\n"+footer.replace("skipped 0","pass 1"),
    raw+"\n"+footer+"\n{}",withLine(""),prefix+raw+"\n",
    raw+"\n"+footer.replace("10ms","test failed"),raw+"\n"+footer.replace("10.02","..."),
    raw+"\n"+swapped.join("\n"),"a".repeat(studyLogMaxBytes+1)]) {
    assert.throws(()=>verifyStudyLog(invalid));
  }
});
