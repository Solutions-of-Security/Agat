import { useEffect, useEffectEvent, useRef, useState } from "react";
import { reportObservation, type ReportObservation } from "../reportUsage";
import { api } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import type { ProcessPackInstallation, ProcessPackPreview } from "../processPacks";
import { matchesDecision, sameInstallation } from "../reportTasks";
import type { KnowledgeCollection, ReportDecisionRecord } from "../types";
import { useReportRecovery } from "./ReportHandoff";
import { collectionRevision } from "./CollectionDocuments";
import { ReportSources } from "./ReportSources";
import { ReportTaskForm } from "./ReportTaskForm";
import { ScenarioPreflightPanel } from "./ScenarioPreflightPanel";

export function ActiveReportTask({ projectId, decision, installation, disabled, sources, sourcesMissing, open, onRun, onRecover, usageEnabled }: {
  projectId: string; decision?: ReportDecisionRecord; installation?: ProcessPackInstallation;
  disabled?: boolean; sources?: KnowledgeCollection[]; sourcesMissing?: boolean; open: boolean; onRun: (runId: string) => Promise<void>; onRecover?: () => void; usageEnabled?: boolean;
}) {
  const [hasDraft, setHasDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const recover = useReportRecovery(hasDraft, onRecover);
  const [attempt, setAttempt] = useState(0);
  const sourceRevision = sources?.map(collectionRevision).join(",");
  // Capture the displayed sources when each check starts. Changes during
  // the request should mark its result stale, without restarting the check.
  const readSourceRevision = useEffectEvent(() => sourceRevision);
  const [preview, setPreview] = useState<(ProcessPackPreview & { checkedSources?: string; rejected?: boolean }) | null>(null);
  const [checking, setChecking] = useState(true);
  const observation = useRef<{ key: string; value: ReportObservation } | null>(null);
  const [usage, setUsage] = useState<ReportObservation>();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || activeProjectId() !== projectId) {
      setChecking(true);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setError(null); setChecking(true);
    const changed = "Активная версия отчёта изменилась. Обновите список запусков или обратитесь к проектировщику";
    void (async () => {
      const catalog = installation ? null : await api.processPacks(signal);
      const active = installation ?? catalog?.activeInstallation;
      if (signal.aborted || activeProjectId() !== projectId) return;
      if (!active || (decision && !matchesDecision(active, decision))) throw new Error(changed);
      const key = JSON.stringify([projectId, active.manifestSha256, decision?.id]);
      if (!(installation ? usageEnabled : catalog?.usageEnabled) || decision?.decision === "rework_requested") observation.current = null;
      else if (observation.current?.key !== key) observation.current = {
        key, value: reportObservation(projectId, active.manifestSha256, decision?.id, "process", api.reportUsageStart, activeProjectId),
      };
      const next = observation.current?.value;
      const usageRequestId = next?.started() ? await next.ensure() : undefined;
      if (signal.aborted || activeProjectId() !== projectId) return;
      const checkedSources = readSourceRevision();
      const value = await api.previewProcessPack(active.packId, { version: active.version, manifestSha256: active.manifestSha256,
        model: active.model, knowledgeCollectionIds: active.knowledgeCollectionIds, usageRequestId }, signal);
      if (signal.aborted || activeProjectId() !== projectId) return;
      if (!sameInstallation(active, value.activeInstallation) || !sameInstallation(active, value.installation)) throw new Error(changed);
      setUsage(next); setPreview({ ...value, checkedSources }); setChecking(false);
    })().catch((cause: unknown) => {
      if (signal.aborted) return;
      setChecking(false);
      setError(cause instanceof Error ? cause.message : "Не удалось проверить версию пакета");
    });
    return () => controller.abort();
  }, [attempt, open, projectId, decision, installation, usageEnabled]);
  function refresh() { setChecking(true); setAttempt(n => n + 1); }
  const staleSources = Boolean(sources && preview && !checking && !error && sourceRevision !== preview.checkedSources);
  return <>
      {open && sources && !sourcesMissing && !error && preview ? <ReportSources projectId={projectId} busy={submitting} sources={sources} onOpen={recover} /> : null}
      {open ? <ScenarioPreflightPanel report staleSources={staleSources} rejected={preview?.rejected} refreshDisabled={submitting} sourcesMissing={sourcesMissing} onRecover={recover} result={checking || error ? null : preview?.preflight ?? null} error={error} onRefresh={refresh} /> : null}
      {preview?.installation ? <ReportTaskForm key={JSON.stringify([projectId, preview.installation.processId, preview.installation.manifestSha256, decision?.id])}
        onSubmitting={setSubmitting} onPackChanged={refresh} onDraftChange={setHasDraft} installation={preview.installation} example={preview.example} onExamplePreview={value => setPreview({ ...value, checkedSources: sourceRevision })} preflight={preview.preflight} disabled={disabled || sourcesMissing || !open || checking || Boolean(error)}
        onRejected={result => setPreview(current => current && current === preview ? { ...current, preflight: result, checkedSources: sourceRevision, rejected: true } : current)}
        previous={decision} onRun={onRun} observation={usage} /> : null}
  </>;
}
