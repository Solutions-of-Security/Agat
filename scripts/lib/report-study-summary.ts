import assert from "node:assert/strict";
import {study,studyCases,type Arm} from "./report-profile-study.js";
import {operations,type Task} from "./report-comparison-cases.js";
import {outcomes as countOutcomes,totalCalls} from "./report-comparison-summary.js";
import {verifyStudyLog} from "./report-study-log.js";
import type {StudyTrial} from "./report-study-trial.js";

const {tasks} = studyCases();
const required = tasks.filter(t=>t.expected), missing = tasks.filter(t=>!t.expected);

function groupCounts(labels:readonly string[]) {
  const counts = new Map<string,number>();
  for (const label of labels) counts.set(label,(counts.get(label) ?? 0)+1);
  return Object.fromEntries([...counts].sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0));
}

// This is a mutually exclusive explanation for the score. Separate counts
// below retain every recorded limit, independent check code and retry.
function failure(r:StudyTrial) {
  if (r.stop==="wait_timeout" || r.meter.problem==="timeout") return "timeout";
  if (r.stop) return r.stop;
  if (r.meter.problem) return r.meter.problem;
  if (r.limits.length) return "context_limit";
  if (!r.verified) return "unverified_sources";
  if (r.retries) return "retry";
  if (!r.trajectory) return "trajectory";
  if (r.noReceipt) return "missing_receipt";
  if (!r.matched) return "receipt_mismatch";
  if (r.code==="insufficient_evidence") return "incorrect_refusal";
  return r.code ?? "inexact_or_unverified_number";
}

function outcomes(group:Task[],rows:StudyTrial[]) {
  const counts = countOutcomes(group,rows,study.repetitions);
  return {...counts,allRate:counts.tasks ? counts.all/counts.tasks : null,
    anyRate:counts.tasks ? counts.any/counts.tasks : null,
    correctRate:counts.attempts ? counts.correct/counts.attempts : null};
}

function describe(rows:StudyTrial[],supported:Task[]) {
  assert.equal(rows.length,tasks.length*study.repetitions);
  const elapsed = rows.map(r=>r.elapsedMs).sort((a,b)=>a-b);
  const q = (p:number) => elapsed[Math.ceil(p*elapsed.length)-1]!;
  const failures = rows.filter(r=>!r.passed);
  const calculations = rows.filter(r=>required.some(t=>r.id===t.id));
  const count = (predicate:(r:StudyTrial)=>boolean)=>rows.filter(predicate).length;
  const allCells = calculations.filter(r=>Array.isArray(r.coverage));
  return {
    total:outcomes(tasks,rows),calculation:outcomes(required,rows),refusal:outcomes(missing,rows),
    commonSupport:outcomes(supported,rows),
    batches:[tasks.slice(0,20),tasks.slice(20)].map(batch=>outcomes(batch,rows)),
    operations:Object.fromEntries(operations.map(op=>[op,outcomes(tasks.filter(t=>t.table.operation===op),rows)])),
    failures:groupCounts(failures.map(failure)),
    evidence:{calculations:calculations.length,withBothCells:allCells.length,
      combinedOnly:allCells.filter(r=>r.stagesWithBothCells.some(v=>!v)).length,
      verified:count(r=>r.verified),unverified:count(r=>!r.verified),
      checkCodes:groupCounts(rows.flatMap(r=>r.code ? [r.code] : [])),
      missingReceipt:count(r=>r.noReceipt),receiptMismatch:count(r=>!r.noReceipt && !r.matched),
      waitingForApproval:count(r=>r.status==="waiting_approval")},
    execution:{completeTrajectory:count(r=>r.trajectory),retried:count(r=>r.retries>0),
      retries:totalCalls(rows.map(r=>r.retries)),assigned:totalCalls(rows.map(r=>r.assigned)),
      returned:totalCalls(rows.map(r=>r.returned)),handoffPhases:groupCounts(rows.flatMap(r=>r.transfers.map(t=>t.phase))),
      contextLimits:groupCounts(rows.flatMap(r=>r.limits)),meterProblems:groupCounts(rows.flatMap(r=>r.meter.problem ? [r.meter.problem] : [])),
      stops:groupCounts(rows.flatMap(r=>r.stop ? [r.stop] : []))},
    elapsedMs:{p50:q(0.5),p95:q(0.95)},
    usage:{generations:totalCalls(rows.map(r=>r.meter.generations)),searches:totalCalls(rows.map(r=>r.meter.searches)),
      ruleCalls:totalCalls(rows.map(r=>r.meter.ruleCalls)),unknownTokens:count(r=>r.meter.inputTokens===null),
      inputTokens:totalCalls(rows.map(r=>r.meter.inputTokens)),outputTokens:totalCalls(rows.map(r=>r.meter.outputTokens))},
  };
}

function paired(candidate:StudyTrial[],rules:StudyTrial[]) {
  let wins=0,losses=0,both=0,neither=0;
  for (const t of tasks) {
    const a = outcomes([t],candidate).all===1, b = outcomes([t],rules).all===1;
    if (a && b) both++;
    else if (a) wins++;
    else if (b) losses++;
    else neither++;
  }
  // One difference per question, not per retry or per model invocation.
  const comparisons = study.arms.length-1;
  const penalty = Math.sqrt(2*Math.log(comparisons/study.familyAlpha)/tasks.length);
  const difference = (wins-losses)/tasks.length, lower = difference-penalty;
  return {groups:tasks.length,both,neither,wins,losses,difference,penalty,lower,
    minimumNetWins:Math.floor(tasks.length*(study.margin+penalty))+1,exceedsMargin:lower>study.margin};
}

export function summarizeStudy(raw:string,expectedCode?:string) {
  const {records,...series} = verifyStudyLog(raw,expectedCode);
  const armRows = (arm:Arm)=>records.filter(r=>r.arm===arm);
  const rules = armRows(study.reference);
  // Support is an input condition, not a success filter. Late output can
  // still show that the deterministic method applies to this retrieval.
  const common = tasks.filter(t=>rules.filter(r=>r.id===t.id && r.verified && r.meter.ruleCalls===1
    && r.meter.problem!=="unsupported").length===study.repetitions);
  const arms = Object.fromEntries(study.arms.map(arm=>[arm,describe(armRows(arm),common)])) as
    Record<Arm,ReturnType<typeof describe>>;
  const comparisons = Object.fromEntries(study.arms.filter(arm=>arm!==study.reference)
    .map(arm=>[arm,paired(armRows(arm),rules)])) as Record<Exclude<Arm,"rules">,ReturnType<typeof paired>>;
  return {...series,scope:study.scope,primary:study.primary,commonSupport:common.length,
    reference:study.reference,margin:study.margin,familyAlpha:study.familyAlpha,
    intervalScope:study.intervalScope,selection:study.selection,quantiles:"nearest-rank",
    configuredLimits:{timeMs:study.timeMs,generations:study.calls,searches:study.embeddingRequests,
      contextWindow:study.contextWindow,maxOutputTokens:study.maxOutputTokens,externalCalls:study.externalCalls,
      toolCalls:study.toolCalls,paidRequests:study.paidRequests,handoffs:study.handoffs},
    arms,comparisons,humanReview:false,accepted:null,claimsReviewed:null,manualEffort:null,costPerAccepted:null};
}
