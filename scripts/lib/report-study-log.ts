import assert from "node:assert/strict";
import {parseStrictJsonText} from "../../apps/coordinator/src/strict-json.js";
import {studyPlan} from "../../apps/coordinator/test/report-study-profiles.js";
import {studyCode} from "../../apps/coordinator/test/report-study-runtime.js";
import {sha} from "./report-comparison-cases.js";
import {assertFrozenStudy,study,studyCases} from "./report-profile-study.js";
import {replayStudyTrial} from "./report-study-trial.js";
import {digest,duration,fields} from "./report-trial-checks.js";

type Row = Record<string,unknown>;
export const studyLogMaxBytes = 8*1024*1024;

function read(line:string) {
  assert.ok(line.length<=65536);
  const row = parseStrictJsonText(line);
  assert.ok(row && typeof row==="object" && !Array.isArray(row));
  // The collector emits one JSON.stringify call per line. This also rejects
  // a decimal changed just enough for JSON.parse to round it onto the key.
  assert.equal(JSON.stringify(row),line);
  return row as Row;
}

function label(value:unknown,pattern:RegExp) {
  assert.ok(typeof value==="string" && value.length<=40 && pattern.test(value));
  return value;
}

function environment(row:Row,codeSha256:string,planSha256:string,attempts:number) {
  fields(row,["suite","planSha256","codeSha256","ollama","node","python","langgraph","platform","arch",
    "setup","humanReview","attempts"]);
  assert.equal(row.suite,study.version);
  assert.equal(row.planSha256,planSha256);
  assert.equal(row.codeSha256,codeSha256);
  assert.equal(row.humanReview,false);
  assert.equal(row.attempts,attempts);
  const setup = row.setup as Row;
  fields(setup,["elapsedMs","indexRequests"]);
  const indexRequests = duration(setup.indexRequests);
  assert.ok(indexRequests>0);
  const version = /^\d+\.\d+\.\d+$/;
  return {suite:study.version,planSha256,codeSha256,ollama:label(row.ollama,version),node:label(row.node,/^v\d+\.\d+\.\d+$/),
    python:label(row.python,version),langgraph:label(row.langgraph,version),
    platform:label(row.platform,/^[a-z0-9_]+$/),arch:label(row.arch,/^[a-z0-9_]+$/),
    setup:{elapsedMs:duration(setup.elapsedMs),indexRequests}};
}

// Accept the collector's JSON lines or its console output with the spec
// reporter. Never assemble pieces by filtering arbitrary lines from the body.
function linesOf(raw:string,length:number) {
  assert.ok(Buffer.byteLength(raw)>0 && Buffer.byteLength(raw)<=studyLogMaxBytes);
  assert.ok(raw.split("\n",length+20).length<length+20);
  const lines = raw.split(/\r?\n/);
  if (lines.at(-1)==="") lines.pop();
  const first = lines.findIndex(line=>line.startsWith("{"));
  assert.ok(first>=0 && lines.length>=first+length);
  if (first!==0) {
    assert.equal(first,2);
    assert.match(lines[0]!,/^Fixture port [1-9]\d{3,4}$/);
    assert.ok(Number(lines[0]!.slice(13))<=65535 && Number(lines[0]!.slice(13))>=1024);
    const inventory = study.models.map(m=>"('"+m.name+"', '"+m.digest+"')");
    assert.ok(lines[1]==="["+inventory.join(", ")+"]" || lines[1]==="["+inventory.reverse().join(", ")+"]");
  }
  const end = lines.slice(first+length);
  // The wrapper prints its own preamble before node:test. Its trailer is
  // mandatory: cleanup (and therefore the test) may fail after completedStudy.
  if (first || end.length) {
    assert.equal(end.length,9);
    assert.ok(end.every(line=>line.length<=512));
    assert.match(end[0]!,/^✔ four local report profiles on the frozen synthetic CSV \(\d+(?:\.\d+)?ms\)$/);
    assert.match(end.at(-1)!,/^ℹ duration_ms \d+(?:\.\d+)?$/);
    assert.deepEqual(end.slice(1,-1),["ℹ tests 1","ℹ suites 0","ℹ pass 1","ℹ fail 0",
      "ℹ cancelled 0","ℹ skipped 0","ℹ todo 0"]);
  }
  return lines.slice(first,first+length);
}

// An old recording must be compared with an independently trusted hash
// from that checkout. Never use the recording to choose its own reference.
export function verifyStudyLog(raw:string,expectedCode=studyCode()) {
  assert.ok(digest(expectedCode));
  const plan = studyPlan();
  assertFrozenStudy(plan);
  const {sequence,planSha256} = plan, {tasks} = studyCases();
  const lines = linesOf(raw,sequence.length+2);
  const header = environment(read(lines[0]!),expectedCode,planSha256,sequence.length);
  let rolling = sha(lines[0]!);
  const seen = new Set<string>(), manifests = new Set<string>();
  const definitions = new Map<string,string>();
  function bind(role:string,hash:string) {
    if (definitions.has(role)) assert.equal(definitions.get(role),hash);
    else assert.ok(![...definitions.values()].includes(hash));
    definitions.set(role,hash);
  }
  const records = sequence.map((entry,index)=>{
    const line = lines[index+1]!;
    const row = read(line);
    for (const [key,value] of Object.entries(entry)) assert.equal(row[key],value);
    const task = tasks.find(t=>t.id===entry.id)!;
    const trial = replayStudyTrial(row,task,entry.arm);
    // The same child must return to idle after every cancelled trial.
    // Once it exits, this collector cannot close a complete series.
    assert.notEqual(trial.stop,"worker_exited");
    assert.ok(!seen.has(trial.runId) && !manifests.has(trial.manifestSha256));
    seen.add(trial.runId);
    manifests.add(trial.manifestSha256);
    for (const p of trial.profiles) {
      // The single agent and the chain share the same reviewer. Specialist
      // snapshots have a separate definition format from ordinary agents.
      const arm = entry.arm==="chain" && p.role==="reviewer" ? "single" : entry.arm;
      bind(arm+"/"+p.role,p.definition);
    }
    for (const t of trial.transfers) bind("specialist/"+t.role,t.definition);
    rolling = sha(rolling+"\n"+line);
    // Keep the checked locations, never the original report text, for paired replay.
    return {...trial,hits:row.hits};
  });
  const failures = records.filter(r=>!r.passed).length;
  assert.deepEqual(read(lines.at(-1)!),{completedStudy:planSha256,codeSha256:expectedCode,attempts:records.length,
    failures,rolling});
  return {header,definitions:Object.fromEntries(definitions),rolling,failures,records};
}
export type VerifiedStudy = ReturnType<typeof verifyStudyLog>;
