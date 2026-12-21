import type { AgatEvent, Run } from "../types";
import { verifyReportBytes } from "../reportDownloads";

type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export function workspaceTarget(projectId: string, run: Run, event: AgatEvent) {
  const data = event.data;
  if (run.dataPolicy || event.type !== "mcp.call.completed" || event.runId !== run.id
    || !event.stageId || !run.stages.some(stage => stage.id === event.stageId)
    || typeof data?.callId !== "string" || !/^[a-f0-9-]{36}$/.test(data.callId) || typeof data.tool !== "string"
    || !digest(data.workspaceEvidenceSha256) || !digest(data.workspaceProfileSha256) || !digest(data.resultSha256)) return null;
  return { projectId, runId: run.id, stageId: event.stageId, traceId: run.traceId, callId: data.callId,
    tool: data.tool, evidenceSha256: data.workspaceEvidenceSha256, profileSha256: data.workspaceProfileSha256, resultSha256: data.resultSha256 };
}

export type WorkspaceTarget = NonNullable<ReturnType<typeof workspaceTarget>>;

// The event identifies an immutable receipt. Do not display a response from
// another project, run, approval or trace, even on a successful HTTP status.
export async function readWorkspaceReview(target: WorkspaceTarget, value: unknown) {
  if (!globalThis.crypto?.subtle) throw new Error("Нет поддержки SHA-256");
  const invalid = new Error("Результат не совпал с выбранной проверкой Git.");
  if (!object(value) || value.callId !== target.callId || value.projectId !== target.projectId
    || value.runId !== target.runId || value.stageId !== target.stageId || value.tool !== target.tool
    || value.resultSha256 !== target.resultSha256 || value.profileSha256 !== target.profileSha256
    || !object(value.trace) || value.trace.id !== target.traceId || value.trace.binding !== "sealed"
    || value.trace.href !== "/api/v1/runs/" + encodeURIComponent(target.runId) + "/trace") throw invalid;

  const data = value.evidence;
  const record = {
    callId: target.callId, projectId: target.projectId, runId: target.runId, stageId: target.stageId,
    tool: target.tool, profileSha256: target.profileSha256, resultSha256: target.resultSha256,
    trace: { id: target.traceId, href: value.trace.href, binding: value.trace.binding }, evidence: data,
  };
  if (!object(data) || data.contract !== "agat.git-workspace.v1" || data.operation !== "verify"
    || typeof data.repository !== "string" || !/^[a-z][a-z0-9_]{0,13}$/.test(data.repository)
    || typeof data.baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.baseCommit)
    || !Array.isArray(data.command) || !data.command.length || !data.command.every(arg => typeof arg === "string" && arg)
    || typeof data.exitCode !== "number" || !Number.isSafeInteger(data.exitCode) || typeof data.timedOut !== "boolean"
    || typeof data.truncated !== "boolean" || (data.invalidUtf8 !== undefined && typeof data.invalidUtf8 !== "boolean")
    || data.passed !== (data.exitCode === 0 && !data.timedOut && !data.truncated && !data.invalidUtf8)
    || typeof data.stdout !== "string" || typeof data.stderr !== "string" || !object(data.changes)
    || typeof data.patch !== "string" || !data.patch.startsWith("--- a/") || !data.patch.endsWith("\n")
    || /[\0\r\uD800-\uDFFF]/u.test(data.patch) || !digest(data.patchSha256)) throw invalid;
  const paths = Object.keys(data.changes).sort();
  if (!paths.length || paths.length > 8 || !Object.values(data.changes).every(change =>
    object(change) && digest(change.beforeSha256) && digest(change.afterSha256))) throw invalid;

  const snapshot = data.snapshot;
  let limits: { timeout: number; output: number } | null = null;
  if (snapshot !== undefined || data.snapshotSha256 !== undefined) {
    if (!object(snapshot) || !digest(data.snapshotSha256) || snapshot.baseCommit !== data.baseCommit
      || snapshot.repository !== data.repository || !object(snapshot.runner)
      || (snapshot.contract !== "agat.git-snapshot.v1" && snapshot.contract !== "agat.git-snapshot.v2")
      || snapshot.runner.timeoutSeconds !== 10 || snapshot.runner.maxOutputBytes !== 8192
      || JSON.stringify(snapshot.runner.command) !== JSON.stringify(data.command)
      || (snapshot.contract === "agat.git-snapshot.v2" && typeof data.invalidUtf8 !== "boolean")) throw invalid;
    limits = { timeout: snapshot.runner.timeoutSeconds, output: snapshot.runner.maxOutputBytes };
  }
  const patch = new Blob([data.patch], { type: "text/x-diff;charset=utf-8" });
  if (patch.size > 131072) throw invalid;
  // Hash the same compact JSON as the coordinator, including the test outcome.
  const receipt = new Blob([JSON.stringify(data)]);
  await verifyReportBytes({ sha256: target.evidenceSha256, sizeBytes: receipt.size }, receipt);
  await verifyReportBytes({ sha256: data.patchSha256, sizeBytes: patch.size }, patch);
  return {
    repository: data.repository, commit: data.baseCommit, command: data.command.join(" "), limits,
    version: typeof data.python === "string" ? data.python : null, paths, patch, text: data.patch, hash: data.patchSha256,
    snapshot: digest(data.snapshotSha256) ? data.snapshotSha256 : null, passed: data.passed, code: data.exitCode,
    timedOut: data.timedOut, truncated: data.truncated, invalidUtf8: data.invalidUtf8 === true,
    stdout: data.stdout, stderr: data.stderr, json: new Blob([JSON.stringify(record, null, 2) + "\n"], { type: "application/json" }),
  };
}

export type WorkspaceReviewData = Awaited<ReturnType<typeof readWorkspaceReview>>;
