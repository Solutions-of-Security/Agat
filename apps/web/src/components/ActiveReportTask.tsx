import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import type { ProcessPackInstallation, ProcessPackPreview } from "../processPacks";
import { matchesDecision, sameInstallation } from "../reportTasks";
import type { AgatRole, ReportDecisionRecord } from "../types";
import { ReportTaskForm } from "./ReportTaskForm";
import { ScenarioPreflightPanel } from "./ScenarioPreflightPanel";

export function ActiveReportTask({ projectId, decision, installation, roles, disabled, open, onRun, onRecover }: {
  projectId: string; decision?: ReportDecisionRecord; installation?: ProcessPackInstallation; roles?: AgatRole[];
  disabled?: boolean; open: boolean; onRun: (runId: string) => Promise<void>; onRecover?: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<ProcessPackPreview | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || activeProjectId() !== projectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError(null); setChecking(true);
    const changed = "Активная версия отчёта изменилась. Обновите список запусков или обратитесь к проектировщику";
    void (async () => {
      const active = installation ?? (await api.processPacks(signal)).activeInstallation;
      if (signal.aborted || activeProjectId() !== projectId) return;
      if (!active || (decision && !matchesDecision(active, decision))) throw new Error(changed);
      const value = await api.previewProcessPack(active.packId, { version: active.version, manifestSha256: active.manifestSha256,
        model: active.model, knowledgeCollectionIds: active.knowledgeCollectionIds }, signal);
      if (signal.aborted || activeProjectId() !== projectId) return;
      if (!sameInstallation(active, value.activeInstallation) || !sameInstallation(active, value.installation)) throw new Error(changed);
      setPreview(value); setChecking(false);
    })().catch((cause: unknown) => {
      if (signal.aborted) return;
      setChecking(false);
      setError(cause instanceof Error ? cause.message : "Не удалось проверить версию пакета");
    });
    return () => controller.abort();
  }, [attempt, open, projectId, decision, installation]);
  return <>
      {open ? <ScenarioPreflightPanel roles={roles} onRecover={onRecover} result={checking || error ? null : preview?.preflight ?? null} error={error} onRefresh={() => { setChecking(true); setAttempt(n => n + 1); }} /> : null}
      {preview?.installation ? <ReportTaskForm installation={preview.installation} preflight={preview.preflight} disabled={disabled || !open || checking || Boolean(error)}
        previous={decision} onRun={onRun} /> : null}
  </>;
}
