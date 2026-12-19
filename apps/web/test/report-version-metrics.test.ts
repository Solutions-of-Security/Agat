import assert from "node:assert/strict";
import { test } from "node:test";
import { cycleTarget, matchesUsage } from "../src/reportVersionMetrics.js";
import type { UsageSummary } from "../src/reportUsage.js";

const window = { projectId:"default", sample:"test", cohortId:null, from:"2026-01-01T00:00:00.000Z",
  to:"2026-01-02T00:00:00.000Z", asOf:"2026-01-02T00:00:00.000Z", timeZone:"UTC" } as const;
const filters = new URLSearchParams({...window, cohortId:"", to:"now", asOf:"now"});
const duration = { count: 0, p50: null, p95: null };
const row = {version: 4, started: 2, submitted: 2, completed: 2, reviewed: 1, accepted: 1,
  rejected: 0, reworkRequested: 0, incomplete: 0, completionRate: 1, acceptedPerStart: .5,
  cycleMs: {count: 1, p50: 0, p95: 0}};
const data: UsageSummary = {
  source: "coordinator", window, attempts: 2, acceptanceRate: 1,
  funnel: { started: 2, submitted: 2, completed: 2, reviewed: 1, accepted: 1, installed: 0, blocked: 0, opened: 0 },
  tasks: { notSubmitted: 0, inProgress: 0, failed: 0, cancelled: 0, unreviewed: 1, reworkRequested: 0,
    rejected: 0, everReworked: 0, incomplete: 0 },
  participants: {started: 0, firstAccepted: 0, unfinished: 0, eligible7d: 0, returned7d: 0,
    firstAcceptanceRate: null, returnRate7d: null},
  coverage: {missingStart: 0, missingParent: 0, missingSubmission: 0, missingCompletion: 0, incompleteDecisions: 0,
    inconsistentTimeline: 0, unknownParticipant: 2, missingOpening: 2, incompleteObservation: 0, incomplete7d: 0,
    incomplete7dRate: null, missingStartRate: 0, unknownParticipantRate: 1, missingOpeningRate: 1},
  timing: { firstAcceptedMs: duration, submittedToCompletedMs: {count: 2, p50: 0, p95: 0}, openedToDecisionMs: duration,
    preparationMs: null, queueMs: null, inferenceMs: null },
  execution: {local: 2, cloud: 0, mixed: 0, unknown: 0}, cost: null, humanMinutes: null,
  packOutcomes: {unattributed: 0, versions: [row]},
};

test("confirm the requested project, window, time zone and version denominators", () => {
  const accepts = (changes: unknown) => matchesUsage({...data, ...changes as object}, "default", filters);
  assert.ok(accepts({}));
  assert.ok(accepts({packOutcomes: undefined}));
  assert.ok(accepts({packOutcomes: {unattributed: 2, versions: []}}));
  assert.equal(matchesUsage(data, "elsewhere", filters), false);
  for (const change of [{timeZone:"Europe/Moscow"},{sample:"real"},{cohortId:"different"},
    {from:window.to},{to:window.from},{asOf:"bad"},{asOf:"2026-01-04T00:00:00.000Z"}]) {
    assert.equal(accepts({window:{...window,...change}}), false);
  }
  for (const invalid of [undefined, null, {...row, version:0}, {...row, completed:3}, {...row, reviewed:.5},
    {...row, completionRate:0}, {...row, acceptedPerStart:1}, {...row, started:3}, {...row, rejected:1},
    {...row, cycleMs:duration}, {...row, cycleMs:{count:1,p50:100,p95:20}}, {...row, cycleMs:{count:1,p50:null,p95:20}}]) {
    assert.equal(accepts({packOutcomes:{unattributed:0, versions:[invalid]}}),false);
  }
  assert.equal(accepts({packOutcomes:{unattributed:0, versions:[row,row]}}),false);
  assert.equal(accepts({packOutcomes:{unattributed:1, versions:[row]}}),false);
  assert.equal(accepts({packOutcomes:null}),false);
  assert.equal(accepts({funnel:null}),false);
  assert.equal(accepts({coverage:{...data.coverage, incomplete7dRate:undefined}}),false);
  assert.equal(accepts({acceptanceRate:0}),false);
  for (const cycleMs of [{count:1,p50:0,p95:1}, {count:1,p50:86400001,p95:86400001}]) {
    assert.equal(accepts({packOutcomes:{unattributed:0, versions:[{...row,cycleMs}]}}),false);
  }
  const partial = {funnel:{...data.funnel,completed:1}, tasks:{...data.tasks,inProgress:1,unreviewed:0},
    coverage:{...data.coverage,missingOpening:1}, timing:{...data.timing,submittedToCompletedMs:{count:1,p50:0,p95:0}}};
  assert.ok(accepts({...partial,packOutcomes:{unattributed:2,versions:[]}}));
  const one = {...row,started:1,submitted:1,completed:1,reviewed:0,accepted:0,acceptedPerStart:0,cycleMs:duration};
  assert.equal(accepts({...partial,packOutcomes:{unattributed:1,versions:[one]}}),false);
});

test("the target is optional and exact to the minute", () => {
  assert.equal(cycleTarget(""), null);
  assert.equal(cycleTarget(" 15 "), 900_000);
  for (const value of ["0","-1","2.7","1e2","NaN","Infinity","9999999999999999999"]) {
    assert.equal(cycleTarget(value), "invalid");
  }
});

test("separate check and approval counts must each cover all attempts",()=>{
  const checks = { validated:1, reviewRequired:0, fieldError:1, calculationError:0, evidenceError:0, unknown:0 };
  const approvals = {approved:1, rejected:0, unknown:1};
  const accepts = (operations:unknown) => matchesUsage({...data,
    packOutcomes:{unattributed:0,versions:[{...row,operations}]}} as UsageSummary,"default",filters);
  assert.ok(accepts({attempts:2,checks,approvals}));
  assert.ok(accepts(undefined));
  for (const bad of [null,{attempts:0}, {attempts:1,checks,approvals},
    {attempts:2,checks:{...checks,unknown:-1,reviewRequired:1},approvals},
    {attempts:2,checks:{...checks,validated:undefined},approvals},
    {attempts:2,checks,approvals:{...approvals,unknown:2}},
    {attempts:3,checks:{...checks,unknown:1},approvals:{...approvals,rejected:1}}]) {
    assert.equal(accepts(bad),false);
  }
});

test("complete operations include retries and reserve unconfirmed outcomes for unfinished tasks",()=>{
  const checks={validated:2,reviewRequired:0,fieldError:0,calculationError:0,evidenceError:0,unknown:0};
  const approvals={approved:2,rejected:0,unknown:0};
  const operations={attempts:2,checks,approvals};
  const accepts=(base:UsageSummary, version:typeof row & {operations?: typeof operations})=>
    matchesUsage({...base,packOutcomes:{unattributed:0,versions:[version]}},"default",filters);
  const replay={...data,attempts:3};
  assert.ok(accepts(replay,row));
  assert.equal(accepts(replay,{...row,operations}),false);
  assert.ok(accepts(replay,{...row,operations:{attempts:3,checks:{...checks,fieldError:1},approvals:{...approvals,unknown:1}}}));
  assert.ok(matchesUsage({...replay,packOutcomes:{unattributed:2,versions:[]}},"default",filters));
  const pending={...data,funnel:{...data.funnel,completed:1},tasks:{...data.tasks,inProgress:1,unreviewed:0},
    coverage:{...data.coverage,missingOpening:1},timing:{...data.timing,submittedToCompletedMs:{count:1,p50:0,p95:0}}};
  const current={...row,completed:1,completionRate:.5};
  const missingCheck={...checks,validated:1,unknown:1}, missingApproval={...approvals,approved:1,unknown:1};
  assert.ok(accepts(pending,current));
  assert.ok(accepts(pending,{...current,operations:{attempts:2,checks:missingCheck,approvals:missingApproval}}));
  for (const result of [operations,{...operations,checks:missingCheck},{...operations,approvals:missingApproval}]) {
    assert.equal(accepts(pending,{...current,operations:result}),false);
  }
});

test("missing completion and work in progress require distinct unconfirmed submissions",()=>{
  const accepts=(unknown:number)=>matchesUsage({...data,
    funnel:{...data.funnel,completed:0,reviewed:0,accepted:0},acceptanceRate:null,
    tasks:{...data.tasks,inProgress:1,incomplete:1,unreviewed:0},
    coverage:{...data.coverage,missingCompletion:1,missingOpening:0,missingOpeningRate:null},
    timing:{...data.timing,submittedToCompletedMs:duration},
    packOutcomes:{unattributed:0,versions:[{...row,completed:0,reviewed:0,accepted:0,incomplete:1,
      completionRate:null,acceptedPerStart:null,cycleMs:duration,
      operations:{attempts:2,checks:{validated:2-unknown,reviewRequired:0,fieldError:0,calculationError:0,evidenceError:0,unknown},
        approvals:{approved:2-unknown,rejected:0,unknown}}}]},
  },"default",filters);
  assert.ok(accepts(2));
  assert.equal(accepts(1),false);
  assert.equal(accepts(0),false);
});

test("project histories have separate availability, bounded counts and unique versions",()=>{
  const accepts=(projectChanges:unknown)=>matchesUsage({...data,projectChanges} as UsageSummary,"default",filters);
  const move={fromVersion:3,toVersion:1,count:2};
  const withdrawal={version:3,count:1};
  assert.ok(accepts(undefined));
  for (const switches of [null,[],[move,{...move,fromVersion:1,toVersion:3}]]) {
    for (const withdrawals of [null,[],[withdrawal]]) assert.ok(accepts({switches,withdrawals}));
  }
  for (const switches of [undefined,{},[null],[move,move],[{...move,toVersion:3}],[{...move,toVersion:5}],
    [{...move,count:-1}],[{...move,fromVersion:0}],[{...move,count:9999},{...move,toVersion:4}]]) {
    assert.equal(accepts({switches,withdrawals:null}),false);
  }
  for (const withdrawals of [undefined,{},[null],[withdrawal,withdrawal],[{...withdrawal,count:0}],
    [{...withdrawal,version:0}],[{...withdrawal,count:1.5}],[{...withdrawal,count:10001}]]) {
    assert.equal(accepts({switches:[],withdrawals}),false);
  }
});

test("the five mutually exclusive fact counts cover reviewed tasks exactly", () => {
  const accepts = (factChecks:unknown) => matchesUsage({...data,
    packOutcomes:{unattributed:0,versions:[{...row,factChecks}]}} as UsageSummary,"default",filters);
  const counts = {noErrorFound:0,errorFound:0,inconclusive:0,unassessed:0,unknown:0};
  assert.equal(accepts(undefined),true);
  for (const key of Object.keys(counts)) assert.equal(accepts({...counts,[key]:1}),true);
  for (const bad of [null,[],{},counts,{...counts,errorFound:2},{...counts,errorFound:1,unknown:1},
    {...counts,unknown:undefined,errorFound:1},{...counts,unassessed:-1,inconclusive:2},
    {...counts,unknown:0.5,noErrorFound:0.5},{...counts,noErrorFound:"1"},{...counts,errorFound:1,extra:0}]) {
    assert.equal(accepts(bad),false);
  }
});
