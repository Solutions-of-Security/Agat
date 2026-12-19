import {sha} from "../../../scripts/lib/report-comparison-cases.js";
import {frozenStudySha256,study,studyCases,studySchedule} from "../../../scripts/lib/report-profile-study.js";
import {studyCode} from "./report-study-runtime.js";
import {studySample} from "./report-study-replay-fixture.js";

const codeSha256 = studyCode();

export function studySeries() {
  const header = {suite:study.version,planSha256:frozenStudySha256,codeSha256,ollama:"0.40.22",
    node:"v24.1.0",python:"3.12.0",langgraph:"1.2.12",platform:"linux",arch:"x64",
    setup:{elapsedMs:55,indexRequests:1},humanReview:false,attempts:480};
  const records = studySchedule(studyCases().tasks)
    .map(entry=>studySample(entry,entry.arm==="team" ? ([undefined,"researcher","analyst"] as const)[entry.trial-1] : undefined));
  function log(rows:unknown[]=records,start:object=header,extra:object={}) {
    const lines = [start,...rows].map(value=>JSON.stringify(value));
    let rolling = sha(lines[0]!);
    for (const line of lines.slice(1)) rolling = sha(rolling+"\n"+line);
    const failures = rows.filter(r=>!(r as {passed:boolean}).passed).length;
    const tail = {completedStudy:frozenStudySha256,codeSha256,attempts:rows.length,failures,rolling,...extra};
    return [...lines,JSON.stringify(tail)].join("\n");
  }
  return {header,records,log};
}
