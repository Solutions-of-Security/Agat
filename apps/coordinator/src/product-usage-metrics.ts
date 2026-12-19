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
  const sameTimeParents = new Set<string>();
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
      if (at(parent.submitted) === at(submitted)) sameTimeParents.add(parentId);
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
  // A parent can hand off to its child in the same millisecond. In that
  // case only the child can represent that instant. Independent branches
  // tied at any point cannot be ordered by event UUID, even after a retry.
  const tips = [...attempts.entries()].filter(([id]) => !sameTimeParents.has(id)).map(([, attempt]) => attempt)
    .sort((a, b) => at(b.submitted!).localeCompare(at(a.submitted!)));
  const history: Attempt[] = [];
  for (const tip of tips) {
    const instant = at(tip.submitted!);
    if (history.length && at(history.at(-1)!.submitted!) === instant) return "inconsistentTimeline";
    // Walk a same-tick chain newest first. Earlier decisions can still
    // interrupt acceptance even when the next submission is instantaneous.
    let current: Attempt | undefined = tip;
    while (current && at(current.submitted!) === instant) {
      history.push(current);
      const parent: string | null = current.submitted!.data.replayOfRunId;
      current = parent ? attempts.get(parent) : undefined;
    }
  }
  return history;
}

/** For a single task after contract validation and deduplication. */
export function usageAttempts(events: ProductUsageEvent[], start: string) {
  const runs = attemptsFor(events);
  const result = validateAttempts(runs, start);
  if (typeof result === "string") return { runs, final: result, history: [] as Attempt[] } as const;
  return { runs, final: result[0], history: result } as const;
}

// A reconfirmation, even on a replay, cannot move an uninterrupted
// acceptance. A later change on an obsolete attempt cannot revoke it.
function acceptanceTime(history: Attempt[]): string | undefined {
  const final = history[0];
  const decision = final?.decisions.at(-1);
  if (!final || decision?.data.decision !== "accepted") return;
  let end = at(decision);
  let newer: Attempt | undefined;
  for (const run of history) {
    for (let i = run.decisions.length - 1; i >= 0; i--) {
      const item = run.decisions[i]!;
      if (newer) {
        const next = newer.submitted!;
        // At an equal timestamp only a direct parent has a known order.
        if (at(item) > at(next) || (at(item) === at(next) && next.data.replayOfRunId !== run.submitted!.data.runId)) continue;
      }
      if (item.data.decision !== "accepted") return end;
      end = at(item);
    }
    newer = run;
  }
  return end;
}

function versionBucket(version: number) {
  return { version, started: 0, submitted: 0, completed: 0, reviewed: 0, accepted: 0,
    rejected: 0, reworkRequested: 0, incomplete: 0, cycles: [] as number[] };
}

// Use the same cohort, time window and latest attempt as the funnel.
// A missing binding or cross-version retry cannot identify one release.
type ObserveAttempt = (submission: Checkpoint<"run_submitted">, confirmedAt?: string) => void;

type ObserveDecision = (decision: Checkpoint<"outcome_recorded">) => void;

function reportOutcomes(observe?: ObserveAttempt, observeDecision?: ObserveDecision) {
  const versions = new Map<number, ReturnType<typeof versionBucket>>();
  let unattributed = 0;
  return {
    record(events: ProductUsageEvent[], start: Checkpoint<"scenario_started">, submissions: Checkpoint<"run_submitted">[],
      final: ReturnType<typeof usageAttempts>["final"], acceptedAt: string | undefined) {
      const version = start.definition.packVersion;
      if (version === null || events.some(e => e.definition.packVersion !== version)) {
        unattributed++;
        return;
      }
      const row = versions.get(version) ?? versionBucket(version);
      versions.set(version, row);
      row.started++;
      if (submissions.length) row.submitted++;
      if (observe) {
        // A later completion in a different sample (or after opt-out) is
        // absent here. Never reconstruct it from the operational journal.
        const completed = new Map(events.filter(e => e.name === "run_completed").map(e => [e.data.runId, e]));
        for (const submission of submissions) {
          const end = completed.get(submission.data.runId);
          observe(submission, end && end.occurredAt >= submission.occurredAt && end.recordedAt >= submission.recordedAt
            ? end.recordedAt : undefined);
        }
      }
      if (typeof final === "string") { row.incomplete++; return; }
      if (final?.completed?.data.status !== "completed") return;
      row.completed++;
      const decision = final.decisions.at(-1);
      if (!decision) return;
      row.reviewed++;
      observeDecision?.(decision);
      if (decision.data.decision === "rework_requested") row.reworkRequested++;
      else if (decision.data.decision === "rejected") row.rejected++;
      else if (acceptedAt) {
        row.accepted++;
        row.cycles.push(elapsed(at(start), acceptedAt));
      }
    },
    summary() {
      const rows = [...versions.values()].sort((a, b) => b.version - a.version);
      return { unattributed, versions: rows.map(({ cycles, ...counts }) => ({
        ...counts,
        completionRate: counts.incomplete ? null : rate(counts.completed, counts.submitted),
        acceptedPerStart: counts.incomplete ? null : rate(counts.accepted, counts.started),
        cycleMs: distribution(cycles),
      })) };
    },
  };
}

/** One project and one explicit sample. No subject, task ID or document is returned. */
export function productUsageMetrics(raw: unknown, input: UsageWindow,
  observe?: ObserveAttempt, observeDecision?: ObserveDecision): UsageMetrics {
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
  const outcomes = reportOutcomes(observe, observeDecision);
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
    const {history, final} = usageAttempts(events, started);
    const valid = typeof final === "object" ? final : undefined;
    const decision = valid?.decisions.at(-1);
    if (typeof final === "string") gap(key, started);
    const acceptedAt = acceptanceTime(history);
    if (key && acceptedAt) followUps.push({ participant: key, start: started, end: acceptedAt });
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
    outcomes.record(events, start, submissions, final, acceptedAt);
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
    window, funnel, tasks, attempts, execution, packOutcomes: outcomes.summary(),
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
