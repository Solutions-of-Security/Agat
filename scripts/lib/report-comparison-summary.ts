import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {parseStrictJsonText} from "../../apps/coordinator/src/strict-json.js";
import {checkedArithmetic, checkTrialReceipt, digest, duration, fields, uuid} from "./report-trial-checks.js";
import {getInternalReportPack} from "../../apps/coordinator/src/process-packs.js";
import {collectionSettings, generationSettings} from "../../apps/coordinator/test/report-comparison-pilot.js";
import {comparisonCases, protocol, requestFor, sha, type Task} from "./report-comparison-cases.js";
import {exactAnswer, preservesNumbers} from "./report-comparison-answer.js";
import {driver, readObservation, version, workflowHash} from "./report-comparison-n8n.js";
import {image} from "./report-comparison-workflow.js";

const {tasks, planSha256, casesSha256, sourceSha256} = comparisonCases();
type Side = "agat" | "n8n";
type Row = Record<string, unknown>;
function record(line: string) {
  const value = parseStrictJsonText(line);
  assert.ok(value && typeof value === "object" && !Array.isArray(value) && preservesNumbers(line));
  return value as Row;
}

function start(row: Row, side: Side) {
  fields(row, ["suite", "profile", "sourceSha256", "planSha256", "casesSha256", "humanReview", "setupMs", "attemptsPerCase",
    ...(side === "agat" ? ["inventoryBefore", "generationSettings", "collectionSettings"] : ["version", "image", "driver"])]);
  assert.equal(row.suite, side === "agat" ? "comparison" : "comparison-n8n");
  assert.equal(row.humanReview, false);
  assert.equal(row.planSha256, planSha256);
  assert.equal(row.casesSha256, casesSha256);
  assert.equal(row.sourceSha256, sourceSha256);
  assert.equal(row.attemptsPerCase, protocol.repetitions);
  if (side === "agat") {
    assert.equal(row.profile, getInternalReportPack(4).manifestSha256);
    assert.deepEqual(row.collectionSettings, collectionSettings);
    assert.deepEqual(row.generationSettings, generationSettings);
    const models = row.inventoryBefore;
    assert.ok(Array.isArray(models) && models.length === 2);
    for (const [i, name] of ["qwen3:8b", "embeddinggemma:latest"].entries()) {
      assert.ok(models[i]?.name === name && digest(models[i]?.digest));
      fields(models[i],["name","digest"]);
    }
  } else {
    assert.equal(row.version, version);
    assert.equal(row.image, image);
    assert.equal(row.profile, workflowHash);
    assert.equal(row.driver, sha(driver));
  }
  return duration(row.setupMs);
}

const shared = ["id", "trial", "requestId", "inputSha256", "status", "elapsedMs", "answer", "passed"];
const waitErrors = ["wait_timeout", "worker_exited", "status_unavailable"];
function agatAnswer(row: Row, profile: string, seen: Set<string>, task: Task) {
  const {requestId, runId, answer, status} = row;
  assert.ok(uuid(requestId) && !seen.has(requestId));
  seen.add(requestId);
  if (status === "unavailable") {
    assert.equal(answer, null);
    assert.equal(runId, undefined);
    fields(row, [...shared,"stop"], ["traceUnavailable"]);
    assert.ok(typeof row.stop === "string" && (row.stop === "start_unavailable"
      ? row.traceUnavailable === undefined : row.traceUnavailable === true && ["trace_unavailable",...waitErrors].includes(row.stop)));
    return false;
  }
  fields(row, [...shared, "runId", "profile", "trajectory", "matched", "verifiedSources", "activeContext",
    "usage", "waiting", "finalStatus", "codes"], ["noReceipt","stop","contextLimit","schemaIssue","tableCells","outputSha256"]);
  assert.ok(uuid(runId) && !seen.has(runId));
  seen.add(runId);
  assert.equal(row.profile, profile);
  assert.ok(row.activeContext === null || row.activeContext === generationSettings.contextWindow);
  assert.ok(status === "waiting_approval" || status === "failed" || status === "cancelled");
  const usage = row.usage as Row;
  fields(usage, ["modelCalls","toolCalls","modelDurationMs","inputTokens","outputTokens"]);
  for (const count of Object.values(usage)) if (count !== null) duration(count);
  assert.ok(usage.toolCalls === 0 || usage.toolCalls === null);
  assert.ok([row.trajectory, row.matched, row.verifiedSources, row.waiting].every(b => typeof b === "boolean"));
  assert.ok(row.finalStatus === null || (typeof row.finalStatus === "string" &&
    ["pending", "queued", "running", "waiting_approval", "waiting_external", "completed", "failed", "cancelled"].includes(row.finalStatus)));
  assert.ok(row.stop === undefined || (typeof row.stop === "string" && waitErrors.includes(row.stop)));
  checkTrialReceipt(row,task);
  // A mismatched receipt describes our independent check, not the
  // coordinator decision. Only a matching one binds the two statuses.
  if (row.matched) {
    assert.equal(row.waiting, status === "waiting_approval");
    if (row.codes.length) {
      assert.equal(status, "failed");
      assert.equal(row.finalStatus, "failed");
    } else {
      assert.equal(row.finalStatus, "completed");
      assert.ok(row.tableCells);
    }
  }
  const observable = !row.stop && row.trajectory && row.matched && row.verifiedSources
    && row.activeContext === generationSettings.contextWindow && usage.modelCalls !== null
    && duration(usage.modelCalls) > 0 && usage.toolCalls === 0 && duration(row.elapsedMs) <= protocol.timeoutMs;
  if (answer === null) {
    // A fully verified refusal has no numeric literals to lose on parsing.
    // A ready result can still fail the independent numeric precision check.
    assert.ok(!observable || row.codes[0] !== "insufficient_evidence");
    return false;
  }
  assert.ok(observable && digest(row.outputSha256));
  if (isDeepStrictEqual(answer, {status:"insufficient"})) {
    assert.ok(status === "failed" && row.finalStatus === "failed" && row.waiting === false);
    assert.deepEqual(row.codes, ["insufficient_evidence"]);
    assert.equal(row.tableCells, undefined);
  } else {
    assert.ok(status === "waiting_approval" && row.finalStatus === "completed" && row.waiting === true);
    const {status:kind,cells,...arithmetic} = answer as Row;
    assert.equal(kind,"ready");
    assert.deepEqual(row.codes, []);
    assert.deepEqual(row.tableCells,cells);
    checkedArithmetic(task,arithmetic);
  }
  return true;
}

interface Observation {
  id: string;
  passed: boolean;
  elapsed: number;
  reason: string | null;
  modelCalls: number | null;
}

function reasonFor(row: Row, observed: boolean) {
  if (row.stop === "wait_timeout" || duration(row.elapsedMs) > protocol.timeoutMs) return "timeout";
  if (typeof row.stop === "string") return row.stop;
  if (row.status === "timeout" || row.status === "unavailable") return row.status;
  if (row.noReceipt) return row.contextLimit ? "context_limit" : "missing_receipt";
  if (row.matched === false) return "receipt_mismatch";
  if (row.trajectory === false) return "trajectory";
  if (row.verifiedSources === false) return "sources_unverified";
  if (row.activeContext === null) return "context_unverified";
  if (row.usage && ((row.usage as Row).toolCalls !== 0 || !(row.usage as Row).modelCalls)) return "usage_unverified";
  if (observed) return "wrong_answer";
  return (Array.isArray(row.codes) && row.codes[0]) || "unverified";
}

type RulePair = {task:Task; model:Row; audit:Row};
type RuleSeries = {profile:string; rows:RulePair[]; failures?:number};

function validate(side: Side, raw: string, audit?: RuleSeries) {
  // npm and node:test add their own text. Only JSON object lines belong
  // to these runners. A second header or an aborted series cannot pass.
  const log = raw.split(/\r?\n/).filter(line => !/^[ \t]*$/.test(line));
  const lines = side === "n8n" ? log : log.map(line => line.replace(/^# /, ""));
  if (side === "agat") {
    const first = lines.findIndex(line => /^[ \t]*\{/.test(line));
    assert.ok(first >= 0);
    lines.splice(0, first);
    while (lines.length && !/^[ \t]*\{/.test(lines.at(-1)!)) lines.pop();
  }
  assert.equal(lines.length, tasks.length * protocol.repetitions + 2, "Expected a single complete series");
  const header = record(lines[0]!);
  const end = record(lines.at(-1)!);
  if (audit) {
    assert.equal(side,"agat");
    assert.equal(header.auditProfile,audit.profile);
    assert.equal(end.auditProfile,audit.profile);
    audit.failures = duration(end.ruleFailures);
    delete header.auditProfile;
    delete end.auditProfile;
    delete end.ruleFailures;
  }
  const setupMs = start(header, side);
  fields(end, ["completedSeries","profiles","failures"]);
  assert.equal(end.completedSeries, planSha256);
  assert.ok(Array.isArray(end.profiles) && end.profiles.length === 1 && digest(end.profiles[0]));
  const profile = end.profiles[0];
  if (side === "n8n") assert.equal(profile, workflowHash);
  const seen = new Set<string>();
  let hasTrace = false;
  const attempts = lines.slice(1, -1).map((line, i): Observation => {
    const row = record(line);
    const task = tasks[i % tasks.length]!;
    const input = requestFor(task);
    assert.equal(row.id, task.id);
    assert.equal(row.trial, Math.floor(i / tasks.length) + 1);
    assert.equal(row.inputSha256, sha(input));
    assert.ok(uuid(row.requestId));
    let observed: boolean;
    let modelCalls: number | null = null;
    if (side === "agat") {
      if (audit) {
        const rules = row.audit;
        assert.ok(rules && typeof rules === "object" && !Array.isArray(rules));
        delete row.audit;
        audit.rows.push({task,model:row,audit:rules as Row});
      }
      observed = agatAnswer(row, profile, seen, task);
      if (row.runId) hasTrace = true;
      const count = (row.usage as Row | undefined)?.modelCalls;
      if (count != null) modelCalls = duration(count);
    } else {
      assert.equal(row.profile, profile);
      fields(row, [...shared,"profile"], ["runId"]);
      observed = readObservation(line, input, row.requestId, seen).status === "success";
    }
    const passed = observed && exactAnswer(task, row.answer);
    assert.equal(row.passed, passed);
    return {id:task.id, passed, elapsed:duration(row.elapsedMs), modelCalls,
      reason:passed ? null : reasonFor(row, observed)};
  });
  if (side === "agat") assert.ok(hasTrace, "No trace to establish an Agat profile");
  assert.equal(end.failures, attempts.filter(t => !t.passed).length);
  return {setupMs, attempts, profile, seriesSha256:sha(lines.join("\n"))};
}

export function validatedTableSeries(raw:string,profile:string) {
  assert.ok(digest(profile));
  const paired:RuleSeries = {profile,rows:[]};
  const model = validate("agat",raw,paired);
  return {model:describe(model),rows:paired.rows,failures:paired.failures};
}

export function outcomes(tasks: Task[], records: Pick<Observation,"id"|"passed">[], repetitions:number=protocol.repetitions) {
  const counts = tasks.map(task => records.filter(r => r.id === task.id && r.passed).length);
  return {tasks:tasks.length, all:counts.filter(n => n === repetitions).length,
    any:counts.filter(n => n > 0).length, correct:counts.reduce((sum, n) => sum + n, 0), attempts:tasks.length * repetitions};
}

function describe(series: ReturnType<typeof validate>) {
  const {attempts, ...metadata} = series;
  const times = attempts.map(t => t.elapsed).sort((a,b) => a-b);
  const q = (p: number) => times[Math.ceil(p * times.length) - 1]!;
  const failures = new Map<string, number>();
  for (const row of attempts) if (row.reason) failures.set(row.reason, (failures.get(row.reason) ?? 0) + 1);
  return {...metadata, total:outcomes(tasks, attempts),
    calculation:outcomes(tasks.filter(t => t.expected), attempts), missing:outcomes(tasks.filter(t => !t.expected), attempts),
    failures:Object.fromEntries(failures), medianMs:q(0.5), p95Ms:q(0.95)};
}

// Missing measurements stay unknown. Check every available term even
// after a missing value, so rejection does not depend on row order.
export function totalCalls(values:readonly unknown[]) {
  let total = 0, complete = true;
  for (const count of values) {
    if (count==null) {complete=false; continue;}
    total += duration(count);
    assert.ok(Number.isSafeInteger(total),"Unsafe call total");
  }
  return complete ? total : null;
}

export function compareReports(agatLog: string, n8nLog: string) {
  const agat = validate("agat", agatLog), n8n = validate("n8n", n8nLog);
  const both: string[] = [], onlyAgat: string[] = [], onlyN8n: string[] = [], neither: string[] = [];
  for (const task of tasks) {
    const a = outcomes([task], agat.attempts).all;
    const b = outcomes([task], n8n.attempts).all;
    (a ? b ? both : onlyAgat : b ? onlyN8n : neither).push(task.id);
  }
  return {planSha256, humanReview:false, accepted:null, costPerAccepted:null, manualEffort:null,
    agat:{...describe(agat), reportedGenerationCalls:totalCalls(agat.attempts.map(r=>r.modelCalls))},
    n8n:describe(n8n), paired:{both, onlyAgat, onlyN8n, neither}};
}
