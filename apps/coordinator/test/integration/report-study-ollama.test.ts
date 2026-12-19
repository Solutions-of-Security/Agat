import assert from "node:assert/strict";
import test from "node:test";
import {arch,platform} from "node:os";
import {sha} from "../../../../scripts/lib/report-comparison-cases.js";
import {assertFrozenStudy,study,studyCases} from "../../../../scripts/lib/report-profile-study.js";
import {openStudy} from "../report-study-lab.js";
import {studyObservation} from "../report-study-observation.js";
import {studyPlan} from "../report-study-profiles.js";
import {studyCode,studyRuntime,studyWorkerVersions} from "../report-study-runtime.js";

// Opt in with a port for a local, offline server. Never continue a partial
// series or mix unscored checks into it. Failed attempts remain in the log.
test("four local report profiles on the frozen synthetic CSV",{
  timeout:(study.repetitions*40*study.arms.length+4)*study.timeMs,
},async t=>{
  const port = Number(process.env.AGAT_TEST_REPORT_OLLAMA_PORT);
  const runtime = studyRuntime(port);
  const plan = studyPlan();
  assertFrozenStudy(plan);
  const {planSha256,sequence} = plan, codeSha256 = studyCode(), versions = studyWorkerVersions();
  const {tasks} = studyCases();
  let ollama = "";
  const lab = await openStudy(t,port,async()=>{ollama=await runtime.prepare();});
  const header = {suite:study.version,planSha256,codeSha256,ollama,node:process.version,...versions,platform:platform(),arch:arch(),
    setup:lab.setup,humanReview:false,attempts:sequence.length};
  let rolling = sha(JSON.stringify(header)), failures=0;
  console.log(JSON.stringify(header));
  const seen = new Set<string>(),definitions = new Map<string,string>();
  for (const entry of sequence) {
    const task = tasks.find(t=>t.id===entry.id)!;
    await runtime.verifyWindow();
    const trial = await lab.run(entry.arm,task);
    const window = await runtime.verifyWindow();
    assert.equal(entry.inputSha256,trial.inputSha256);
    assert.ok(!seen.has(trial.runId));
    seen.add(trial.runId);
    const observation = studyObservation(lab,task,trial);
    for (const p of observation.profiles) {
      const name = entry.arm+"/"+p.role;
      if (definitions.has(name)) assert.equal(definitions.get(name),p.definition);
      definitions.set(name,p.definition);
    }
    const line = JSON.stringify({...entry,window,...observation});
    rolling = sha(rolling+"\n"+line);
    console.log(line);
    if (!observation.passed) failures++;
  }
  assert.equal(await runtime.inventory(),ollama);
  assert.equal(studyCode(),codeSha256);
  assertFrozenStudy(plan);
  assertFrozenStudy(studyPlan());
  assert.deepEqual(studyWorkerVersions(),versions);
  assert.equal(seen.size,480);
  console.log(JSON.stringify({completedStudy:planSha256,codeSha256,attempts:seen.size,failures,rolling}));
  // The purpose is to measure failures. Individual scores do not certify
  // the profile and do not invalidate an otherwise complete study.
});
