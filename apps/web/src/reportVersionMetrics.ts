import type { UsageSummary } from "./reportUsage";

type Row = UsageSummary["packOutcomes"]["versions"][number];
const integer = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
const rate = (n: number, d: number) => d ? n / d : null;
const iso = (s: string) => typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
function duration(value: Row["cycleMs"], limit: number) {
  return value && integer(value.count) && (value.count === 0
    ? value.p50 === null && value.p95 === null
    : integer(value.p50) && integer(value.p95) && value.p50 <= value.p95 && value.p95 <= limit
      && (value.count !== 1 || value.p50 === value.p95));
}

type Totals = Pick<Row, "started"|"submitted"|"completed"|"reviewed"|"accepted"|"rejected"|"reworkRequested"|"incomplete">;
function consistent(r: Totals) {
  return [r.started, r.submitted, r.completed, r.reviewed, r.accepted, r.rejected, r.reworkRequested, r.incomplete].every(integer)
    && r.submitted <= r.started && r.completed <= r.submitted
    && r.completed + r.incomplete <= r.started && r.reviewed <= r.completed
    && r.accepted + r.rejected + r.reworkRequested === r.reviewed;
}

function operationsMatch(row: Row) {
  const data = row.operations;
  if (data === undefined) return true;
  if (!data || !data.checks || !data.approvals || !integer(data.attempts)
    || !row.submitted || data.attempts < row.submitted) return false;
  const {checks: c, approvals: a} = data;
  return [[c.validated, c.reviewRequired, c.fieldError, c.calculationError, c.evidenceError, c.unknown],
    [a.approved, a.rejected, a.unknown]].every(counts =>
      counts.every(integer) && counts.reduce((sum, n) => sum+n, 0) === data.attempts);
}

function factsMatch({factChecks: facts, reviewed}: Row) {
  if (facts === undefined) return true;
  if (!facts || Array.isArray(facts) || Object.keys(facts).length !== 5) return false;
  const counts = [facts.noErrorFound, facts.errorFound, facts.inconclusive, facts.unassessed, facts.unknown];
  return counts.every(integer) && counts.reduce((sum, value) => sum + value, 0) === reviewed;
}

function validRow(r: Row, limit: number) {
  return r && integer(r.version) && r.version > 0 && consistent(r) && r.started > 0 && operationsMatch(r) && factsMatch(r)
    && r.completionRate === (r.incomplete ? null : rate(r.completed, r.submitted))
    && r.acceptedPerStart === (r.incomplete ? null : rate(r.accepted, r.started))
    && duration(r.cycleMs, limit) && r.cycleMs.count === r.accepted;
}

function validOutcomes(data: UsageSummary, limit: number) {
  const totals: Totals = { started: data.funnel.started, submitted: data.funnel.submitted, completed: data.funnel.completed,
    accepted: data.funnel.accepted, reviewed: data.funnel.reviewed, incomplete: data.tasks.incomplete,
    rejected: data.tasks.rejected, reworkRequested: data.tasks.reworkRequested };
  if (!consistent(totals)) return false;
  const report = data.packOutcomes;
  // A previous coordinator can still show its existing aggregate funnel.
  if (report === undefined) return true;
  if (!report || !integer(report.unattributed) || !Array.isArray(report.versions)) return false;
  const seen = new Set<number>();
  let attempts = 0, unconfirmed = 0, possibleInProgress = 0, possibleMissing = 0;
  function reserve(row: Totals, ops?: Row["operations"]) {
    // Both a pending task and a broken completion history require a
    // submission with no confirmation at either stage. Never reuse it.
    const open = row.submitted - row.completed;
    const available = ops ? Math.min(open, ops.checks.unknown, ops.approvals.unknown) : open;
    unconfirmed += available;
    possibleInProgress += Math.min(available, row.started - row.incomplete - row.completed);
    possibleMissing += Math.min(available, row.incomplete);
  }
  let partial = false;
  for (const row of report.versions) {
    if (!validRow(row, limit) || seen.has(row.version)) return false;
    seen.add(row.version);
    const ops = row.operations;
    if (!ops && row.submitted) partial = true;
    attempts += ops?.attempts ?? row.submitted;
    reserve(row, ops);
    for (const key of Object.keys(totals) as (keyof Totals)[]) totals[key] -= row[key];
  }
  // Tasks without a unique version still have to form a possible funnel.
  if (totals.started !== report.unattributed || !consistent(totals)) return false;
  reserve(totals);
  const missing = data.coverage.missingCompletion;
  if (!integer(missing) || possibleInProgress < data.tasks.inProgress || possibleMissing < missing
    || unconfirmed < data.tasks.inProgress + missing) return false;
  // An older server or an unattributed submission may have more than one
  // attempt per task. With full coverage the sum must include every retry.
  return (partial || totals.submitted > 0) ? attempts + totals.submitted <= data.attempts : attempts === data.attempts;
}

function changesMatch(changes: UsageSummary["projectChanges"]) {
  if (changes === undefined) return true;
  if (!changes) return false;
  const {switches, withdrawals} = changes;
  const version = (n:number) => integer(n) && n >= 1 && n <= 4;
  const seen = new Set<string>();
  if (switches !== null) {
    if (!Array.isArray(switches)) return false;
    for (const item of switches) {
      if (!item || !version(item.fromVersion) || !version(item.toVersion) || item.fromVersion === item.toVersion
        || !integer(item.count) || !item.count) return false;
      const key = item.fromVersion + "/" + item.toVersion;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    if (switches.reduce((sum, item) => sum+item.count, 0) > 10_000) return false;
  }
  if (withdrawals === null) return true;
  if (!Array.isArray(withdrawals)) return false;
  for (const item of withdrawals) {
    if (!item || !version(item.version) || !integer(item.count) || !item.count || seen.has(String(item.version))) return false;
    seen.add(String(item.version));
  }
  return withdrawals.reduce((sum, item) => sum+item.count, 0) <= 10_000;
}

export function matchesUsage(data: UsageSummary, project: string, filters: URLSearchParams) {
  const w = data?.window;
  if (data?.source !== "coordinator" || w?.projectId !== project || w.sample !== filters.get("sample")
    || w.cohortId !== (filters.get("cohortId") || null) || w.from !== filters.get("from")
    || !iso(w.asOf) || !iso(w.to) || w.from >= w.to || w.to > w.asOf
    || w.to !== (filters.get("to") === "now" ? w.asOf : filters.get("to"))) return false;
  try {
    const zone = (name: string) => new Intl.DateTimeFormat("en", {timeZone:name}).resolvedOptions().timeZone;
    if (!w.timeZone || zone(w.timeZone) !== zone(filters.get("timeZone")!)) return false;
  } catch { return false; }
  const { funnel: f, tasks: t, participants: p, coverage: c, timing } = data;
  const limit = Date.parse(w.asOf) - Date.parse(w.from);
  return !!(f && t && p && c && timing)
    && [data.attempts, f.started, f.installed, f.blocked, f.submitted, f.completed, f.opened, f.reviewed, f.accepted,
      t.notSubmitted, t.inProgress, t.cancelled, t.failed, t.unreviewed, t.reworkRequested, t.rejected, t.everReworked, t.incomplete,
      p.started, p.firstAccepted, p.unfinished, p.returned7d, p.eligible7d, c.missingStart, c.unknownParticipant, c.missingOpening,
      c.incompleteObservation, c.incomplete7d].every(integer)
    && data.attempts >= f.submitted && f.opened + c.missingOpening === f.completed
    && f.completed === t.unreviewed + f.reviewed
    && f.started === t.notSubmitted + t.inProgress + t.cancelled + t.failed + f.completed + t.incomplete
    && f.submitted >= t.inProgress + t.cancelled + t.failed + f.completed && f.submitted + t.notSubmitted <= f.started
    && [f.installed, f.blocked, t.everReworked].every(n => n <= f.started)
    && p.started + c.unknownParticipant <= f.started && p.firstAccepted + p.unfinished === p.started
    && p.returned7d <= p.eligible7d && p.eligible7d <= p.firstAccepted
    && c.incompleteObservation <= p.started && c.incomplete7d <= p.eligible7d && c.incomplete7d <= c.incompleteObservation
    && data.acceptanceRate === rate(f.accepted, f.reviewed)
    && p.firstAcceptanceRate === rate(p.firstAccepted, p.started) && p.returnRate7d === rate(p.returned7d, p.eligible7d)
    && c.incomplete7dRate === rate(c.incomplete7d, p.eligible7d)
    && c.missingStartRate === rate(c.missingStart, f.started + c.missingStart)
    && c.unknownParticipantRate === rate(c.unknownParticipant, f.started)
    && c.missingOpeningRate === rate(c.missingOpening, f.completed)
    && [timing.firstAcceptedMs, timing.submittedToCompletedMs, timing.openedToDecisionMs].every(d => duration(d, limit))
    && timing.firstAcceptedMs.count === p.firstAccepted && timing.submittedToCompletedMs.count === f.completed
    && timing.openedToDecisionMs.count <= Math.min(f.opened, f.reviewed)
    && validOutcomes(data, limit) && changesMatch(data.projectChanges);
}

// Kept only in the current view. A comparison is descriptive, never a release gate.
export function cycleTarget(text: string) {
  const value = text.trim();
  if (!value) return null;
  const milliseconds = Number(value) * 60_000;
  return /^\d+$/.test(value) && milliseconds > 0 && Number.isSafeInteger(milliseconds) ? milliseconds : "invalid";
}
