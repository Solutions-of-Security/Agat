/** Shared response for the project-level usage dashboard and offline calculation. */
export interface UsageWindow {
  projectId: string;
  sample: "real" | "demo" | "test" | "unclassified";
  cohortId: string | null;
  from: string;
  to: string;
  asOf: string;
  timeZone: string;
}

type Counts<K extends string> = Record<K, number>;
type Rate = number | null;
type Duration = { count: number; p50: number | null; p95: number | null };

export interface ReportOperations {
  attempts: number;
  checks: {
    validated: number;
    reviewRequired: number;
    fieldError: number;
    calculationError: number;
    evidenceError: number;
    unknown: number;
  };
  approvals: { approved: number; rejected: number; unknown: number };
}

export type ReportFactCounts = Counts<"noErrorFound" | "errorFound" | "inconclusive" | "unassessed" | "unknown">;

export interface ReportVersionOutcomes {
  factChecks?: ReportFactCounts;
  operations?: ReportOperations;
  version: number;
  started: number;
  submitted: number;
  completed: number;
  reviewed: number;
  accepted: number;
  rejected: number;
  reworkRequested: number;
  incomplete: number;
  completionRate: Rate;
  acceptedPerStart: Rate;
  cycleMs: Duration;
}

export interface ReportProjectChanges {
  switches: { fromVersion: number; toVersion: number; count: number }[] | null;
  withdrawals: { version: number; count: number }[] | null;
}

export interface UsageMetrics {
  projectChanges?: ReportProjectChanges;
  packOutcomes: { unattributed: number; versions: ReportVersionOutcomes[] };
  window: UsageWindow;
  attempts: number;
  funnel: Counts<"started" | "installed" | "blocked" | "submitted" | "completed" | "opened" | "reviewed" | "accepted">;
  tasks: Counts<"notSubmitted" | "inProgress" | "failed" | "cancelled" | "unreviewed" | "reworkRequested" | "rejected" | "everReworked" | "incomplete">;
  execution: Counts<"local" | "cloud" | "mixed" | "unknown">;
  participants: Counts<"started" | "firstAccepted" | "unfinished" | "eligible7d" | "returned7d">
    & { firstAcceptanceRate: Rate; returnRate7d: Rate };
  acceptanceRate: Rate;
  coverage: Counts<"missingStart" | "missingParent" | "missingSubmission" | "missingCompletion" | "incompleteDecisions"
    | "inconsistentTimeline" | "unknownParticipant" | "missingOpening" | "incompleteObservation" | "incomplete7d">
    & { incomplete7dRate: Rate; missingStartRate: Rate; unknownParticipantRate: Rate; missingOpeningRate: Rate };
  timing: { firstAcceptedMs: Duration; submittedToCompletedMs: Duration; openedToDecisionMs: Duration;
    preparationMs: null; queueMs: null; inferenceMs: null };
  cost: null;
  humanMinutes: null;
}
