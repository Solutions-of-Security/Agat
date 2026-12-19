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
