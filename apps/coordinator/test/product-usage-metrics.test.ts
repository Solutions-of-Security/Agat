import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { reportPilot } from "../../../scripts/report-pilot.js";
import { PRODUCT_USAGE_SCHEMA, type ProductUsageEvent } from "../src/product-usage.js";
import { productUsageMetrics, usageWindow, type UsageWindow } from "../src/product-usage-metrics.js";

const t0 = Date.parse("2026-10-02T20:45:00.000Z");
const date = (minutes: number) => new Date(t0 + minutes * 60_000).toISOString();
const day = 1440, week = 7 * day;
const personA = "a".repeat(64), personB = "b".repeat(64);
const window: UsageWindow = {
  projectId: "red", sample: "real", cohortId: randomUUID(), timeZone: "Europe/Minsk",
  from: date(0), to: date(2 * day), asOf: date(12 * day),
};
const definition = { packId: "internal-report", packVersion: 4, processId: randomUUID(), processVersion: 2,
  graphSha256: "c".repeat(64) };
function task(participantKey: string | null = personA, start = 0, parent?: ProductUsageEvent[]) {
  const taskId = parent?.[0]?.taskId ?? randomUUID(), runId = randomUUID(), artifactId = randomUUID();
  const prior = parent?.find(e => e.name === "run_submitted");
  function checkpoint(name: ProductUsageEvent["name"], offset: number, data: unknown) {
    const client = name === "scenario_started" || name === "result_opened";
    return {
      schemaVersion: PRODUCT_USAGE_SCHEMA, name, eventId: randomUUID(), taskId, participantKey, projectId: "red",
      sample: "real", cohortId: window.cohortId, scenario: "internal_report", source: client ? "client" : "server",
      recordedAt: date(start + offset), occurredAt: date(client ? -10_000 : start + offset), definition,
      execution: { kind: "local", requestedModelSetSha256: "f".repeat(64) }, data,
    } as ProductUsageEvent;
  }
  const outcome = (decision: string, revision = 1, offset = 10) => checkpoint("outcome_recorded", offset,
    { decision, revision, decisionId: randomUUID(), runId, artifactId });
  const begin = checkpoint("scenario_started", 0, { entryPoint: "pack" });
  const blocked = checkpoint("readiness_blocked", 1, { categories: ["model"] });
  const installed = checkpoint("template_installed", 2, { manifestSha256: "1".repeat(64) });
  const submit = checkpoint("run_submitted", 3, { runId, replayOfRunId: prior?.data.runId ?? null });
  const end = (status: string) => checkpoint("run_completed", 7, { runId, status });
  const open = checkpoint("result_opened", 8, { runId, artifactId });
  const complete = [submit, end("completed"), open, outcome("accepted")];
  return { begin, blocked, installed, submit, end, open, outcome, complete, full: [begin, ...complete] };
}

test("a task-level funnel keeps blocked starters, unknown people, missing openings and rework distinct", () => {
  const a = task(), b = task(personB), unknown = task(null), pending = task(), revision = task(), failed = task(), cancelled = task();
  const retry = task(personA, 30, revision.full);
  const events = [
    ...a.full, a.open, { ...a.open, eventId: randomUUID(), recordedAt: date(18) }, a.installed,
    // Rechecking the same blocker records a distinct server event on one task.
    b.begin, b.blocked, { ...b.blocked, eventId: randomUUID(), occurredAt: date(2), recordedAt: date(2) },
    ...unknown.full.filter(e => e.name !== "result_opened"),
    pending.begin, pending.submit, pending.end("completed"),
    revision.begin, revision.submit, revision.end("completed"), revision.outcome("rework_requested"),
    ...retry.complete, retry.outcome("rejected", 2, 11),
    failed.begin, failed.submit, failed.end("failed"), cancelled.begin, cancelled.submit, cancelled.end("cancelled"),
  ];
  const result = productUsageMetrics(events, window);
  assert.deepEqual(result, productUsageMetrics([...events].reverse(), window));
  assert.deepEqual(result.funnel, { started: 7, installed: 1, blocked: 1, submitted: 6, completed: 4, opened: 2, reviewed: 3, accepted: 2 });
  assert.equal(result.attempts, 7);
  assert.deepEqual(result.tasks, { notSubmitted: 1, inProgress: 0, failed: 1, cancelled: 1, unreviewed: 1,
    rejected: 1, reworkRequested: 0, everReworked: 1, incomplete: 0 });
  assert.equal(result.coverage.unknownParticipant, 1);
  assert.equal(result.coverage.missingOpeningRate, .5);
  assert.equal(result.participants.firstAcceptanceRate, .5);
  assert.equal(result.participants.unfinished, 1);
  assert.equal(result.participants.returned7d, 0);
  assert.equal(result.acceptanceRate, 2 / 3);
  assert.equal(result.timing.firstAcceptedMs.p50, 600_000);
  assert.equal(result.timing.openedToDecisionMs.count, 2);
  assert.equal(result.timing.inferenceMs, null);
  assert.equal(result.cost, null);
  assert.equal(result.humanMinutes, null);
  for (const value of [personA, personB, a.begin.taskId, a.open.eventId]) assert.ok(!JSON.stringify(result).includes(value));
});

test("seven days require a new accepted task on a different local date, with a fully observed window", () => {
  const events = [...task().full, ...task(personA, 20).full];
  // 23:55 and 00:15 in Minsk, both on the same date in UTC.
  assert.equal(productUsageMetrics(events, window).participants.returnRate7d, 1);
  assert.equal(productUsageMetrics(events, { ...window, timeZone: "UTC" }).participants.returnRate7d, 0);
  assert.equal(productUsageMetrics(events, { ...window, asOf: date(week + 9) }).participants.returnRate7d, null);
  const outside = productUsageMetrics([...task().full, ...task(personA, week).full], { ...window, asOf: date(week + 10) });
  assert.equal(outside.funnel.started, 1);
  assert.equal(outside.participants.returned7d, 1);
  assert.equal(productUsageMetrics([...task().full, ...task(personA, week + 1).full], window).participants.returned7d, 0);
  const original = task();
  assert.equal(productUsageMetrics([...original.full, ...task(personA, day, original.full).complete], window).participants.returned7d, 0);
});

test("a repeated acceptance keeps the original date until acceptance is revoked", () => {
  const a = task(), b = task(personA, 10 * day);
  const later = { ...window, asOf: date(20 * day) };
  const events = [...a.full, ...b.full, a.outcome("accepted", 2, 6 * day)];
  const confirmed = productUsageMetrics(events, later);
  assert.equal(confirmed.participants.returned7d, 0);
  assert.equal(confirmed.timing.firstAcceptedMs.p50, 600_000);
  const replay = task(personA, 6 * day, a.full);
  const repeated = productUsageMetrics([...a.full, ...replay.complete, ...b.full], later);
  assert.equal(repeated.participants.returned7d, 0);
  assert.equal(repeated.timing.firstAcceptedMs.p50, 600_000);
  const stale = task(personA, day, a.full);
  const staleReview = productUsageMetrics([...a.full, ...stale.complete, ...b.full,
    a.outcome("rework_requested", 2, 5 * day), stale.outcome("accepted", 2, 5 * day)], later);
  assert.equal(staleReview.participants.returned7d, 0);
  assert.equal(staleReview.timing.firstAcceptedMs.p50, 600_000);
  const restored = productUsageMetrics([...events, a.outcome("rework_requested", 3, 7 * day),
    a.outcome("accepted", 4, 8 * day)], later);
  assert.equal(restored.participants.returned7d, 1);
  assert.equal(restored.timing.firstAcceptedMs.p50, 8 * day * 60_000);
});

test("include subsequent success for a blocked participant and flag incomplete follow-up without adding tasks", () => {
  const a = task(), b = task(personA, 3 * day), c = task(personA, 5 * day);
  const success = productUsageMetrics([a.begin, a.blocked, ...b.full, ...c.full, ...task(personB, 4 * day).full], window);
  assert.equal(success.funnel.started, 1);
  assert.equal(success.funnel.accepted, 0);
  assert.equal(success.participants.started, 1);
  assert.equal(success.participants.firstAccepted, 1);
  assert.equal(success.participants.returned7d, 1);
  for (const gap of [[b.begin, b.submit, b.outcome("accepted")], b.complete]) {
    const result = productUsageMetrics([...a.full, ...gap], window);
    assert.equal(result.coverage.incomplete7dRate, 1);
    assert.equal(result.coverage.incompleteObservation, 1);
    assert.equal(result.funnel.started, 1);
    assert.equal(result.participants.eligible7d, 1);
    assert.equal(result.participants.returned7d, 0);
  }
  assert.equal(productUsageMetrics([...a.full, ...task(personA, 8 * day).complete], window).coverage.incomplete7d, 0);
});

test("a replay requires a terminal parent by the time of its submission", () => {
  const a = task(), b = task(personA, 1, a.full);
  const events = [a.begin, a.submit, ...b.complete];
  const missing = productUsageMetrics(events, window);
  assert.equal(missing.coverage.missingCompletion, 1);
  assert.equal(missing.funnel.accepted, 0);
  const early = productUsageMetrics([...events, a.end("completed")], window);
  assert.equal(early.coverage.inconsistentTimeline, 1);
  assert.equal(early.funnel.accepted, 0);
});

test("exclude unconfirmed attempts from acceptance and expose the different gaps", () => {
  const a = task(), b = task(), c = task(), d = task(), e = task(), f = task(), g = task();
  const orphan = task(personA, 30, e.full);
  const result = productUsageMetrics([
    ...a.complete, b.begin, b.end("completed"), b.outcome("accepted"),
    c.begin, c.submit, c.outcome("accepted"), d.begin, d.submit, d.end("completed"), d.outcome("accepted", 2),
    e.begin, ...orphan.complete, f.begin, f.submit, f.end("failed"), f.outcome("accepted"),
    g.begin, g.submit, g.end("completed"), g.outcome("accepted", 1, 6),
  ], window);
  assert.equal(result.coverage.missingStart, 1);
  assert.equal(result.coverage.missingSubmission, 1);
  assert.equal(result.coverage.missingCompletion, 1);
  assert.equal(result.coverage.incompleteDecisions, 1);
  assert.equal(result.coverage.missingParent, 1);
  assert.equal(result.coverage.inconsistentTimeline, 2);
  assert.equal(result.tasks.incomplete, 6);
  assert.equal(result.funnel.accepted, 0);
  assert.equal(result.acceptanceRate, null);
  assert.equal(result.participants.firstAcceptanceRate, 0);
});

test("respect as-of, admission interval, exact cohort, sample and project, including an empty denominator", () => {
  const template = task();
  const input = [...task(personB, -1).full, ...task(personA, 2 * day).full, ...template.full,
    template.outcome("rework_requested", 2, 15 * day)];
  assert.equal(productUsageMetrics(input, window).funnel.accepted, 1);
  assert.equal(productUsageMetrics(input, { ...window, asOf: date(16 * day) }).tasks.reworkRequested, 1);
  for (const change of [{ cohortId: randomUUID() }, { projectId: "blue" },
    { sample: "test" as const, cohortId: null }, { sample: "unclassified" as const, cohortId: null }]) {
    const result = productUsageMetrics(input, { ...window, ...change });
    assert.equal(result.funnel.started, 0);
    assert.equal(result.participants.firstAcceptanceRate, null);
    assert.equal(result.timing.firstAcceptedMs.p95, null);
  }
  for (const change of [{ from: window.to }, { to: date(16 * day) }, { asOf: "not-a-date" },
    { sample: "test" }, { timeZone: "invalid-private-zone" }, { prompt: "secret" }]) {
    assert.throws(() => usageWindow({ ...window, ...change }), error => !String(error).includes("private") && !String(error).includes("secret"));
  }
  assert.throws(() => productUsageMetrics([template.submit, { ...template.open, execution: { kind: "unknown", requestedModelSetSha256: null } }], window), /run_binding_conflict/);
});

test("the offline report command labels a provided snapshot and returns only an aggregate", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agat-usage-"));
  try {
    const filename = path.join(dir, "sample.json");
    writeFileSync(filename, JSON.stringify({ window, events: task().full }), { mode: 0o600 });
    const report = await reportPilot(["usage-snapshot", filename]) as ReturnType<typeof productUsageMetrics> & { source: string };
    assert.equal(report.source, "provided_snapshot");
    assert.equal(report.funnel.accepted, 1);
    assert.equal(report.packOutcomes.versions[0]!.cycleMs.p95, 600_000);
    assert.ok(!JSON.stringify(report).includes(personA));
    writeFileSync(filename, JSON.stringify({ window, events: [], prompt: "private content" }));
    await assert.rejects(reportPilot(["usage-snapshot", filename]), /Ожидаются только/);
    const safe = /^Error: Не удалось прочитать JSON со снимком событий$/;
    await assert.rejects(reportPilot(["usage-snapshot", filename + ".private"]), safe);
    writeFileSync(filename, '["private-hint"');
    await assert.rejects(reportPilot(["usage-snapshot", filename]), safe);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("release results distinguish attempts, participant acceptance and each task's full cycle", () => {
  const first = task(), another = task(personA, 50), anonymous = task(null, 70);
  const retried = task(personA, 22, first.full);
  const changed = task(personB, 1), blocked = task(personB), pending = task(personB), declined = task(personB);
  const earlier = task(null).full.map(event => ({...event, definition: {...event.definition, packVersion: 3}}));
  const input = [
    first.begin, first.submit, first.end("completed"), first.outcome("rework_requested"),
    ...retried.complete, retried.outcome("accepted", 2, 14), ...another.full, ...anonymous.full,
    ...changed.full, changed.outcome("rejected", 2, 15), changed.outcome("accepted", 3, 31),
    blocked.begin, blocked.blocked, pending.begin, pending.submit,
    declined.begin, declined.submit, declined.end("completed"), declined.outcome("rejected"),
    ...earlier, ...earlier,
  ];
  const result = productUsageMetrics(input, window);
  assert.deepEqual(result.packOutcomes, productUsageMetrics([...input].reverse(), window).packOutcomes);
  assert.deepEqual(result.packOutcomes, { unattributed: 0, versions: [
    { version: 4, started: 7, submitted: 6, completed: 5, reviewed: 5, accepted: 4, rejected: 1,
      reworkRequested: 0, incomplete: 0, completionRate: 5/6, acceptedPerStart: 4/7,
      cycleMs: {count: 4, p50: 10*60000, p95: 32*60000} },
    { version: 3, started: 1, submitted: 1, completed: 1, reviewed: 1, accepted: 1, rejected: 0,
      reworkRequested: 0, incomplete: 0, completionRate: 1, acceptedPerStart: 1,
      cycleMs: {count: 1, p50: 10*60000, p95: 10*60000} },
  ] });
  assert.equal(result.participants.firstAccepted, 2);
  assert.equal(result.cost, null);
  for (const value of [first.begin.taskId, personA, definition.processId, definition.graphSha256]) {
    assert.ok(!JSON.stringify(result.packOutcomes).includes(value));
  }
});

test("release rows include enrolled tasks only and expose missing or conflicting version evidence", () => {
  const unknown = task().full.map(event => ({...event, definition: {...event.definition, packId: null, packVersion: null}}));
  const original = task(), replay = task(personA, 30, original.full);
  const mixed = replay.complete.map(event => ({...event, definition: {...event.definition, packVersion: 3}}));
  const missing = task(), blocked = task(), late = task(personA, 2*day), restored = task();
  const input = [...unknown, ...original.full, ...mixed, ...late.full, missing.begin, missing.submit,
    missing.outcome("accepted"), ...restored.full, restored.outcome("rework_requested", 2, 15*day)];
  const result = productUsageMetrics(input, window);
  assert.equal(result.packOutcomes.unattributed, 2);
  assert.equal(result.packOutcomes.versions.length, 1);
  const row = result.packOutcomes.versions[0]!;
  assert.equal(row.version, 4);
  assert.equal(row.started, 2);
  assert.equal(row.incomplete, 1);
  assert.equal(row.accepted, 1);
  assert.equal(row.completionRate, null);
  assert.equal(row.acceptedPerStart, null);
  const after = productUsageMetrics(input, {...window, asOf: date(16*day)}).packOutcomes.versions[0]!;
  assert.equal(after.accepted, 0);
  assert.equal(after.reworkRequested, 1);
  assert.deepEqual(after.cycleMs, {count: 0, p50: null, p95: null});
  const unsent = productUsageMetrics([blocked.begin, blocked.blocked], window).packOutcomes.versions[0]!;
  assert.equal(unsent.completionRate, null);
  assert.equal(unsent.acceptedPerStart, 0);
  assert.deepEqual(productUsageMetrics(input, {...window, cohortId: randomUUID()}).packOutcomes, {unattributed: 0, versions: []});
});

test("a later retry cannot order simultaneous siblings by their event IDs", () => {
  const root = task(), left = task(personA, 20, root.full), right = task(personA, 20, root.full);
  const last = task(personA, 40, left.full);
  const rejected = [right.submit, right.end("completed"), right.outcome("rejected")];
  for (const id of ["00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-bfff-ffffffffffff"]) {
    const result = productUsageMetrics([...root.full, ...left.complete.map(e => e === left.submit ? {...e,eventId:id} : e),
      ...rejected, ...last.complete], window);
    assert.equal(result.coverage.inconsistentTimeline, 1);
    assert.equal(result.packOutcomes.versions[0]!.incomplete, 1);
    assert.equal(result.packOutcomes.versions[0]!.cycleMs.count, 0);
    assert.equal(result.participants.firstAccepted, 0);
  }
});

test("a causal handoff in the same tick keeps the child as the effective attempt", () => {
  const root = task(), child = task(personA, 0, root.full), later = task(personA, 25, child.full);
  const completion = {...root.end("completed"), occurredAt: date(3), recordedAt: date(3)};
  const input = [root.begin, root.submit, completion, ...child.complete, ...later.complete];
  const result = productUsageMetrics(input, window);
  assert.equal(result.coverage.inconsistentTimeline, 0);
  assert.equal(result.packOutcomes.versions[0]!.cycleMs.p95, 600000);
  assert.equal(result.timing.firstAcceptedMs.p95, 600000);
});

test("a request for correction at the exact handoff ends the previous acceptance", () => {
  const a = task(), b = task(personA, 20, a.full), c = task(personA, 27, b.full);
  const request = b.outcome("rework_requested", 1, 10);
  for (const immediate of [false, true]) {
    const shifted = (event: ProductUsageEvent) => immediate
      ? {...event, occurredAt: date(30), recordedAt: date(30)} : event;
    const events = [...a.full, shifted(b.submit), shifted(b.end("completed")), request, ...c.complete];
    const result = productUsageMetrics(events, window);
    assert.equal(result.tasks.everReworked, 1);
    assert.equal(result.packOutcomes.versions[0]!.cycleMs.p95, 37*60000);
    assert.equal(result.timing.firstAcceptedMs.p50, 37*60000);
    assert.deepEqual(productUsageMetrics([...events].reverse(), window), result);
  }
});
