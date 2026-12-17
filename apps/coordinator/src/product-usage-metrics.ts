import { dedupeProductUsageEvents, productUsageProject, productUsageTimestamp, type ProductUsageEvent } from "./product-usage.js";

import type { UsageMetrics, UsageWindow } from "./product-usage-contract.js";
export type { UsageWindow } from "./product-usage-contract.js";

type Checkpoint<N extends ProductUsageEvent["name"]> = Extract<ProductUsageEvent, { name: N }>;
interface Attempt {
  submitted?: Checkpoint<"run_submitted">;
  completed?: Checkpoint<"run_completed">;
  openings: Map<string, string>;
  decisions: Checkpoint<"outcome_recorded">[];
}

const week = 7 * 86_400_000;
const rate = (n: number, total: number) => total ? n / total : null;
const at = (event: ProductUsageEvent) => event.source === "server" ? event.occurredAt : event.recordedAt;
const elapsed = (start: string, end: string) => Date.parse(end) - Date.parse(start);
const invalidWindow = () => new Error("Проверьте проект, выборку, когорту, часовой пояс и границы наблюдения");

export function usageWindow(raw: unknown): UsageWindow {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidWindow();
  const fields = ["projectId", "sample", "cohortId", "from", "to", "asOf", "timeZone"];
  const value = raw as UsageWindow;
  if (Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))
    || !productUsageProject(value.projectId) || !["real", "demo", "test", "unclassified"].includes(value.sample)
    || (value.cohortId !== null && (value.sample !== "real" || typeof value.cohortId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.cohortId)))
    || !productUsageTimestamp(value.from) || !productUsageTimestamp(value.to) || !productUsageTimestamp(value.asOf)
    || value.from >= value.to || value.to > value.asOf || typeof value.timeZone !== "string"
    || !/^[A-Za-z_+-][A-Za-z0-9_/+-]{0,79}$/.test(value.timeZone)) throw invalidWindow();
  let timeZone: string;
  try { timeZone = new Intl.DateTimeFormat("en", { timeZone: value.timeZone }).resolvedOptions().timeZone; }
  catch { throw invalidWindow(); }
  return { projectId: value.projectId, sample: value.sample, cohortId: value.cohortId,
    from: value.from, to: value.to, asOf: value.asOf, timeZone };
}

function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  return { count: values.length, p50: values[Math.ceil(values.length * .5) - 1] ?? null,
    p95: values[Math.ceil(values.length * .95) - 1] ?? null };
}

function attemptsFor(events: ProductUsageEvent[]) {
  const attempts = new Map<string, Attempt>();
  for (const event of events) {
    if (!("runId" in event.data)) continue;
    const attempt: Attempt = attempts.get(event.data.runId) ?? { openings: new Map(), decisions: [] };
    if (event.name === "run_submitted") attempt.submitted = event;
    if (event.name === "run_completed") attempt.completed = event;
    if (event.name === "result_opened") attempt.openings.set(event.data.artifactId, at(event));
    if (event.name === "outcome_recorded") attempt.decisions.push(event);
    attempts.set(event.data.runId, attempt);
  }
  return attempts;
}

// A missing or contradictory attempt cannot silently restore an older
// acceptance. Only a unique latest submission can represent the task.
function validateAttempts(attempts: Map<string, Attempt>, start: string) {
  const parents = new Set<string>();
  for (const attempt of attempts.values()) {
    const { submitted, completed, decisions } = attempt;
    if (!submitted) return "missingSubmission";
    if (at(submitted) < start) return "inconsistentTimeline";
    const parentId = submitted.data.replayOfRunId;
    if (parentId) {
      const parent = attempts.get(parentId);
      if (!parent?.submitted) return "missingParent";
      if (!parent.completed) return "missingCompletion";
      if (at(parent.completed) > at(submitted)) return "inconsistentTimeline";
      parents.add(parentId);
    }
    if (!completed && (decisions.length || attempt.openings.size)) return "missingCompletion";
    if (!completed) continue;
    if (at(completed) < at(submitted) || (completed.data.status !== "completed" && decisions.length)) return "inconsistentTimeline";
    decisions.sort((a, b) => a.data.revision - b.data.revision);
    let previous = at(completed);
    for (const [index, event] of decisions.entries()) {
      if (event.data.artifactId !== decisions[0]!.data.artifactId || event.data.revision !== index + 1) return "incompleteDecisions";
      if (at(event) < previous) return "inconsistentTimeline";
      previous = at(event);
    }
  }
  const seen = new Set<string>();
  for (const id of attempts.keys()) {
    const path = new Set<string>();
    let current: string | null = id;
    while (current && !seen.has(current)) {
      if (path.has(current)) return "inconsistentTimeline";
      path.add(current);
      current = attempts.get(current)!.submitted!.data.replayOfRunId;
    }
    for (const visited of path) seen.add(visited);
  }
  const latest = [...attempts.entries()].filter(([id]) => !parents.has(id)).map(([, attempt]) => attempt)
    .sort((a, b) => at(b.submitted!).localeCompare(at(a.submitted!)));
  if (latest.length > 1 && at(latest[0]!.submitted!) === at(latest[1]!.submitted!)) return "inconsistentTimeline";
  return latest[0];
}

/** One project and one explicit sample. No subject, task ID or document is returned. */
export function productUsageMetrics(raw: unknown, input: UsageWindow): UsageMetrics {
  const window = usageWindow(input);
  const { events } = dedupeProductUsageEvents(raw);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: window.timeZone, dateStyle: "short" });
  const grouped = new Map<string, ProductUsageEvent[]>();
  for (const event of events) {
    if (event.projectId !== window.projectId || event.sample !== window.sample || event.cohortId !== window.cohortId
      || event.recordedAt > window.asOf) continue;
    const task = grouped.get(event.taskId) ?? [];
    task.push(event);
    grouped.set(event.taskId, task);
  }
  const funnel = { started: 0, installed: 0, blocked: 0, submitted: 0, completed: 0, opened: 0, reviewed: 0, accepted: 0 };
  const tasks = { notSubmitted: 0, inProgress: 0, failed: 0, cancelled: 0, unreviewed: 0,
    reworkRequested: 0, rejected: 0, everReworked: 0, incomplete: 0 };
  const coverage = { missingStart: 0, unknownParticipant: 0, missingParent: 0, missingSubmission: 0,
    missingCompletion: 0, incompleteDecisions: 0, inconsistentTimeline: 0, missingOpening: 0 };
  const people = new Map<string, { start: string; accepted: { start: string; end: string }[] }>();
  const gaps = new Map<string, string[]>();
  function gap(participant: string | null, time: string) {
    if (!participant || time < window.from) return;
    const times = gaps.get(participant) ?? [];
    times.push(time);
    gaps.set(participant, times);
  }
  const followUps: { participant: string; start: string; end: string }[] = [];
  const runMs: number[] = [], reviewMs: number[] = [], firstAcceptedMs: number[] = [];
  const execution = { local: 0, cloud: 0, mixed: 0, unknown: 0 };
  let attempts = 0;
  for (const events of grouped.values()) {
    const start = events.find(event => event.name === "scenario_started");
    if (!start) {
      if (events.some(event => at(event) >= window.from && at(event) < window.to)) coverage.missingStart++;
      for (const event of events) gap(event.participantKey, at(event));
      continue;
    }
    const started = at(start);
    if (started < window.from) continue;
    const key = start.participantKey;
    const runs = attemptsFor(events);
    const final = validateAttempts(runs, started);
    const valid = typeof final === "object" ? final : undefined;
    const decision = valid?.decisions.at(-1);
    if (typeof final === "string") gap(key, started);
    if (key && decision?.data.decision === "accepted") {
      // A reconfirmation, even on a replay, cannot move an uninterrupted
      // acceptance. A later change on an obsolete attempt cannot revoke it.
      const ordered = [...runs.values()].sort((a, b) => at(b.submitted!).localeCompare(at(a.submitted!)));
      let end = at(decision);
      let until = at(valid!.submitted!);
      history: for (const run of [valid!, ...ordered.filter(item => item !== valid)]) {
        for (let i = run.decisions.length - 1; i >= 0; i--) {
          const item = run.decisions[i]!;
          if (run !== valid && at(item) >= until) continue;
          if (item.data.decision !== "accepted") break history;
          end = at(item);
        }
        until = at(run.submitted!);
      }
      followUps.push({ participant: key, start: started, end });
    }
    if (started >= window.to) continue;
    funnel.started++;
    if (key) {
      const person = people.get(key) ?? { start: started, accepted: [] };
      if (started < person.start) person.start = started;
      people.set(key, person);
    } else coverage.unknownParticipant++;
    if (events.some(event => event.name === "template_installed")) funnel.installed++;
    if (events.some(event => event.name === "readiness_blocked")) funnel.blocked++;
    if (events.some(event => event.name === "outcome_recorded" && event.data.decision === "rework_requested")) tasks.everReworked++;
    const submissions = events.filter(event => event.name === "run_submitted");
    attempts += submissions.length;
    if (submissions.length) funnel.submitted++;
    if (typeof final === "string") { coverage[final]++; tasks.incomplete++; continue; }
    if (!final) { tasks.notSubmitted++; continue; }
    execution[final.submitted!.execution.kind]++;
    const completion = final.completed;
    if (!completion) { tasks.inProgress++; continue; }
    if (completion.data.status !== "completed") { tasks[completion.data.status]++; continue; }
    funnel.completed++;
    runMs.push(elapsed(at(final.submitted!), at(completion)));
    const opened = decision ? final.openings.get(decision.data.artifactId) : [...final.openings.values()].sort()[0];
    if (!opened || opened < at(completion)) coverage.missingOpening++;
    else {
      funnel.opened++;
      if (decision && opened <= at(decision)) reviewMs.push(elapsed(opened, at(decision)));
    }
    if (!decision) { tasks.unreviewed++; continue; }
    funnel.reviewed++;
    if (decision.data.decision === "accepted") funnel.accepted++;
    else if (decision.data.decision === "rework_requested") tasks.reworkRequested++;
    else tasks.rejected++;
  }
  // Follow-up tasks can start after enrollment closes. They cannot create
  // a new participant in this cohort or change its primary task counts.
  for (const task of followUps) people.get(task.participant)?.accepted.push(task);
  let firstAccepted = 0, eligible7d = 0, returned7d = 0, incompleteObservation = 0, incomplete7d = 0;
  for (const [key, person] of people) {
    const missing = gaps.get(key) ?? [];
    if (missing.length) incompleteObservation++;
    const ordered = person.accepted.sort((a, b) => a.end.localeCompare(b.end));
    const first = ordered[0];
    if (!first) continue;
    firstAccepted++;
    firstAcceptedMs.push(elapsed(person.start, first.end));
    if (elapsed(first.end, window.asOf) < week) continue;
    eligible7d++;
    if (missing.some(time => time >= first.end && elapsed(first.end, time) <= week)) incomplete7d++;
    if (ordered.some(task => task !== first && task.start >= first.end && elapsed(first.end, task.end) <= week
      && day.format(Date.parse(task.end)) !== day.format(Date.parse(first.end)))) returned7d++;
  }
  return {
    window, funnel, tasks, attempts, execution,
    participants: { started: people.size, firstAccepted, unfinished: people.size - firstAccepted, eligible7d, returned7d,
      firstAcceptanceRate: rate(firstAccepted, people.size), returnRate7d: rate(returned7d, eligible7d) },
    acceptanceRate: rate(funnel.accepted, funnel.reviewed),
    coverage: { ...coverage, incompleteObservation, incomplete7d, incomplete7dRate: rate(incomplete7d, eligible7d),
      missingStartRate: rate(coverage.missingStart, coverage.missingStart + funnel.started),
      unknownParticipantRate: rate(coverage.unknownParticipant, funnel.started), missingOpeningRate: rate(coverage.missingOpening, funnel.completed) },
    timing: { firstAcceptedMs: distribution(firstAcceptedMs), submittedToCompletedMs: distribution(runMs),
      openedToDecisionMs: distribution(reviewMs), preparationMs: null, queueMs: null, inferenceMs: null },
    cost: null, humanMinutes: null,
  };
}
