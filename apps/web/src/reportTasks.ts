import { isDocumentReportVersion, type ProcessPackInstallation } from "./processPacks";
import type { ReportDecisionRecord } from "./types";

export interface ReportTaskInput {
  expectedExample?: "requests-csv.v1";
  submissionId?: string;
  requestId: string;
  manifestSha256: string;
  input: string;
  startMode: "now" | "queue";
  previous?: { artifactId: string; expectedSha256: string; expectedRevision: number; decisionId: string };
}
export interface ReportTaskReceipt {
  submissionId?: string;
  taskId: string; runId: string; instanceId: string; intent: "initial" | "repeat" | "rework"; created: boolean;
}
export interface ReportTaskMetrics {
  asOf: string; scope: "report_tasks_only"; attempts: number; tasks: number; newTasks: number; tasksWithRework: number;
  inProgress: number; awaitingApproval: number; awaitingReview: number; reviewed: number; accepted: number;
  failedAttempts: number; cancelledAttempts: number; missingAttempts: number; acceptanceRate: number | null;
  knownParticipants: number; participantsWithAcceptance: number; eligible7d: number; returned7d: number; returnRate7d: number | null;
  p95CompletedMs: number | null;
}
export function sameInstallation(a?: ProcessPackInstallation | null, b?: ProcessPackInstallation | null) {
  return Boolean(a && b && a.packId === b.packId && a.version === b.version && a.manifestSha256 === b.manifestSha256
    && a.processId === b.processId && a.processVersion === b.processVersion);
}

export function matchesDecision(active: ProcessPackInstallation | null, decision: ReportDecisionRecord): active is ProcessPackInstallation {
  return !!active && active.packId === "internal-report" && isDocumentReportVersion(active.version)
    && active.processId === decision.binding.processId && active.processVersion === decision.binding.processVersion;
}

export function reportTaskInput(installation: ProcessPackInstallation, input: string, startMode: "now" | "queue",
  requestId: string, decision?: ReportDecisionRecord): ReportTaskInput {
  if (installation.packId !== "internal-report" || !isDocumentReportVersion(installation.version)
    || (decision && !matchesDecision(installation, decision))) throw new Error("Проверьте активный пакет и версию процесса");
  return { requestId, manifestSha256: installation.manifestSha256, input, startMode,
    ...(decision ? { previous: { artifactId: decision.artifactId, expectedSha256: decision.sourceSha256,
      expectedRevision: decision.revision, decisionId: decision.id } } : {}) };
}

export const requestUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function verifiedReportReceipt(receipt: ReportTaskReceipt, decision?: ReportDecisionRecord) {
  const intent = !decision ? "initial" : decision.decision === "accepted" ? "repeat" : "rework";
  if (!receipt || ![receipt.runId, receipt.instanceId, receipt.taskId].every(id => typeof id === "string" && requestUuid.test(id))
    || receipt.intent !== intent || typeof receipt.created !== "boolean") throw new Error("Не удалось подтвердить запуск отчёта");
  return receipt;
}

export function pilotRate(value: number | null) {
  if (value === null) return "Нет данных";
  // Small nonzero shares and near-complete coverage must stay distinct
  // from the two exact endpoints at the displayed precision.
  if (value > 0 && value < 0.001) return "менее 0,1\u00a0%";
  if (value > 0.999 && value < 1) return "более 99,9\u00a0%";
  return value.toLocaleString("ru-RU", { style: "percent", maximumFractionDigits: 1 });
}
