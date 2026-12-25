import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMobileLayout } from "../hooks/useMobileLayout";
import { api, ApiError } from "../lib/api";
import type { ProcessPackInstallation } from "../processPacks";
import type { AgatEvent, AgatRole, Approval, ApprovalDecisionInput, ApprovalDecisionResult, Overview, ProcessDefinition, ReplayRunRequest, Run, SchedulerMode } from "../types";
import { canAccessView, type PublishedFormTarget, type RoleCapabilities } from "../navigation";
import { Icon } from "./Icon";
import { PublishedFormPicker } from "./PublishedFormPicker";
import { RunDetail } from "./RunDetail";
import { runDetailsKey } from "../runProgress";
import { filterRuns, type RunQueueFilter } from "../runQueueFilters";
import { RunQueue } from "./RunQueue";
import { WebhookReceiptDialog } from "./WebhookReceiptLookup";

const ReportSetupDialog = lazy(() => import("./ReportSetupDialog").then(module => ({ default: module.ReportSetupDialog })));
const ReportLaunchDialog = lazy(() => import("./ReportLaunchDialog").then(module => ({ default: module.ReportLaunchDialog })));
const TelegramAdminEntry = lazy(() => import("./TelegramControl").then(module => ({ default: module.TelegramAdminEntry })));
const ChatDialog = lazy(() => import("./ChatDialog").then(module => ({ default: module.ChatDialog })));

interface RunsPageProps {
  projectId?: string;
  projectPicker?: React.ReactNode;
  filter: RunQueueFilter;
  onFilter: (filter: RunQueueFilter) => void;
  mode: "runs" | "approvals";
  roles: AgatRole[];
  overview: Overview;
  selectedRunId: string | null;
  busy: boolean;
  detailOpen: boolean;
  onCreate: () => void;
  formTarget?: PublishedFormTarget | null;
  checkingForm?: boolean;
  onOpenLinkedForm?: () => void;
  onStartProcess?: (process: ProcessDefinition) => void;
  canSaveReportFacts?: boolean;
  access: RoleCapabilities & { canManageProject?: boolean; canReviewWorkspace?: boolean };
  onReportRun?: (runId: string) => Promise<void>;
  onSelect: (runId: string) => void;
  onBack: () => void;
  onCancel: (runId: string) => Promise<void>;
  onSchedulerChange: (mode: SchedulerMode) => void;
  onApproval: (approval: Approval, decision: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
  onReplay: (runId: string, payload: ReplayRunRequest) => Promise<void>;
}

function useLinkedRun(id: string | null, projectId: string, listed: Run | null) {
  type Lookup = { id: string; projectId: string; run?: Run; error?: string; unavailable?: boolean; pending?: boolean };
  const [loaded, setLoaded] = useState<Lookup | null>(null);
  const [attempt, setAttempt] = useState(0);
  const target = useMemo(() => ({ id, projectId }), [id, projectId]);
  const active = useRef<typeof target | null>(null);
  useLayoutEffect(() => {
    active.current = target;
    return () => { active.current = null; };
  }, [target]);

  useEffect(() => {
    if (!id) {
      // Keep an already mounted form while its run slides out of the overview.
      // The first direct read revalidates this snapshot before actions resume.
      setLoaded(listed ? { id: listed.id, projectId, run: listed, pending: true } : null);
      return;
    }
    if (id === "." || id === ".." || id.length > 200) {
      setLoaded({ id, projectId, error: "Запуск недоступен в этом проекте." });
      return;
    }
    const controller = new AbortController();
    let timer: number | undefined;
    async function load(runId: string) {
      try {
        const run = await api.getRun(runId, controller.signal);
        if (controller.signal.aborted) return;
        if (run.id !== runId) throw new Error("Unexpected run");
        setLoaded(previous => {
          const known = previous?.id === runId && previous.projectId === projectId ? previous.run : undefined;
          if (known?.status === "completed" && known.process?.result?.source === "instance") {
            if (run.status !== "completed" || !run.process || runDetailsKey(projectId, run) !== runDetailsKey(projectId, known)) {
              return { id: runId, projectId, error: "Данные запуска не соответствуют открытой версии процесса." };
            }
            // Crossing the recent-runs boundary can switch to an older replica.
            if (!run.process.result) return { id: runId, projectId,
              run: { ...run, process: { ...run.process, result: { source: "instance" } } } };
          }
          return { id: runId, projectId, run };
        });
        if (["completed", "failed", "cancelled"].includes(run.status)) return;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          setLoaded({ id: runId, projectId, error: "Запуск недоступен в этом проекте.", unavailable: error.status !== 401 });
          return;
        }
        // Keep the same form mounted on a transient refresh error, but suspend its actions.
        setLoaded(previous => previous?.id === runId && previous.projectId === projectId && previous.run
          ? { id: runId, projectId, run: previous.run, error: "Не удалось обновить статус. Показаны последние полученные данные." }
          : { id: runId, projectId, error: "Не удалось загрузить запуск." });
      }
      timer = window.setTimeout(() => void load(runId), 15_000);
    }
    void load(id);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, projectId, attempt, listed]);
  function retry() {
    // Completion of an action on A must not reset an already opened form for B.
    if (!id || active.current !== target) return;
    setLoaded(previous => previous?.id === id && previous.projectId === projectId
      ? { ...previous, pending: true } : previous);
    setAttempt(n => n + 1);
  }
  const current = loaded && loaded.id === id && loaded.projectId === projectId ? loaded : null;
  return { ...current, retry };
}

export function RunsPage({
  projectId = "default",
  projectPicker,
  filter,
  onFilter,
  mode,
  roles,
  overview,
  selectedRunId,
  busy,
  detailOpen,
  onCreate,
  formTarget,
  checkingForm,
  onOpenLinkedForm,
  onStartProcess,
  canSaveReportFacts,
  access,
  onReportRun,
  onSelect,
  onBack,
  onCancel,
  onSchedulerChange,
  onApproval,
  onReplay,
}: RunsPageProps) {
  const { canCreateRuns, canCancelRuns, canDecideApprovals, canManageScheduler, canReplayRuns } = access;
  const runs = useMemo(() => filterRuns(overview.runs, filter), [overview.runs, filter]);
  const selectedRun = runs.find((run) => run.id === selectedRunId)
    ?? (detailOpen ? overview.runs.find((run) => run.id === selectedRunId) : runs[0]) ?? null;
  const [report, setReport] = useState<{ projectId: string; pack: ProcessPackInstallation } | null>(null);
  const [setup, setSetup] = useState<string | null>(null);
  const canStart = canCreateRuns && onReportRun;
  const canViewMetrics = roles.some(role => ["admin", "designer", "auditor"].includes(role));
  const pack = mode === "runs" && (canStart || canViewMetrics) ? overview.reportPack : null;
  const canViewUsage = canViewMetrics && overview.reportExampleEventId !== undefined;
  const canSetup = mode === "runs" && overview.reportPack === null && overview.project?.id === projectId
    && (access.canDesign || Boolean(canStart) || canViewUsage);
  if (setup && (!canSetup || setup !== projectId)) setSetup(null);
  const mobile = useMobileLayout();
  const missingId = mode === "runs" && detailOpen && !selectedRun ? selectedRunId : null;
  // Never look up a form by an untrusted id. Match the active project's
  // published versions that the current operator is already allowed to see.
  const target = canCreateRuns && formTarget && formTarget.projectId === projectId && overview.project?.id === projectId
    ? overview.processes.find(item => item.id === formTarget.processId && item.publishedVersion === formTarget.version
      && item.publishedForm && typeof item.publishedForm.name === "string" && typeof item.publishedForm.title === "string")
    : undefined;
  const linked = useLinkedRun(missingId, projectId, detailOpen && mode === "runs" ? selectedRun : null);
  const currentRun = selectedRun ?? linked.run ?? null;
  const approval = overview.approvals.find((item) => item.runId === currentRun?.id) ?? null;
  const [lookup, setLookup] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const chatAvailable = mode === "runs" && overview.deployment?.capabilities.some(item => item.operation === "chat" && item.available);
  const chatEnabled = canCreateRuns && chatAvailable;

  return (
    <main className={`main-column section-page runs-page${detailOpen ? " is-detail-open" : ""}`} id={mode}>
      <div className="page-title page-title--section">
        <div>
          <h1>{mode === "approvals" ? "Согласования" : "Запуски"}</h1>
          <p>{mode === "approvals" ? "Действия, для которых требуется решение оператора" : "Очередь, цепочки, события и результаты выполнения"}</p>
        </div>
        <div className="runs-page__tools">
          {pack || canSetup ? <button type="button" className="button button--secondary report-launch__open"
            onClick={() => pack ? setReport({ projectId, pack }) : setSetup(projectId)}>Отчёты</button> : null}
          {mode === "runs" && canCreateRuns && onStartProcess &&
            <PublishedFormPicker processes={overview.processes} busy={busy} onChoose={onStartProcess} />}
          {mode === "runs" && overview.counts.publishedProcesses > 0 && <button className="button button--secondary"
            type="button" onClick={() => setLookup(true)}>Найти событие</button>}
          {chatAvailable && !canCreateRuns && access.canManageProject &&
            <Suspense fallback={null}><TelegramAdminEntry key={projectId} /></Suspense>}
          {chatEnabled && <button type="button" className="button button--secondary chat-dialog__open" onClick={() => setChatOpen(true)}>Диалоги</button>}
          {canCreateRuns && mode === "runs" ? (
            <button className="button button--primary page-title__action" type="button" onClick={onCreate}>
              <Icon name="play" size={17} />Новый запуск
            </button>
          ) : null}
        </div>
      </div>
      {mode === "runs" && !detailOpen && formTarget !== undefined &&
        <section className="linked-form" aria-label="Форма по ссылке">
          {checkingForm ? <p role="status">Проверяем доступность формы…</p> : target?.publishedForm && onOpenLinkedForm ? <>
            <div>
              <strong>{target.publishedForm.name}</strong>
              <p>{target.publishedForm.title} · Версия {target.publishedVersion}</p>
              <small>ID {target.id}</small>
            </div>
            <button type="button" className="button button--primary" disabled={busy} onClick={onOpenLinkedForm}>Заполнить форму</button>
          </> : <p role="status">Форма недоступна. Проверьте выбранный проект или запросите новую ссылку.</p>}
        </section>}
      {setup === projectId && canSetup && <Suspense fallback={<span role="status">Загружаем подсказки…</span>}>
        <ReportSetupDialog key={projectId} canViewUsage={canViewUsage} allowExample={overview.reportExampleAllowed !== false} canDesign={access.canDesign} canStart={Boolean(canStart)} collections={overview.knowledge.collections}
          onlineNodes={overview.counts.onlineNodes} onClose={() => setSetup(null)} />
      </Suspense>}
      {report?.projectId === projectId && (canStart || canViewMetrics) && <Suspense fallback={<span role="status">Загружаем отчёты…</span>}>
        <ReportLaunchDialog key={projectId} projectId={projectId} installation={report.pack} current={pack} collections={overview.project?.id === projectId ? overview.knowledge.collections : []} canViewMetrics={canViewMetrics}
          onClose={() => setReport(null)} onRun={canStart || undefined} usageEnabled={overview.reportUsageEnabled} />
      </Suspense>}
      {lookup && mode === "runs" && <WebhookReceiptDialog onSelect={onSelect} onClose={() => setLookup(false)}/>}
      {chatEnabled && chatOpen && <Suspense fallback={<span role="status">Загрузка…</span>}>
        <ChatDialog key={projectId} agents={overview.agents} onClose={() => setChatOpen(false)} onRun={onSelect} />
      </Suspense>}
      <div className={`runs-master-detail${detailOpen ? " is-detail-open" : ""}`}>
        <RunQueue
          runs={runs}
          total={overview.runs.length}
          selectedRunId={currentRun?.id ?? null}
          filter={filter}
          onFilter={onFilter}
          onSelect={onSelect}
        />
        {missingId && !linked.run ? (
          <section id="active-run" className="run-detail run-link-status run-lookup">
            <p role={linked.error ? "alert" : "status"}>{linked.error ?? "Загружаем запуск…"}{linked.error && linked.unavailable && " Проверьте ссылку и выбранный проект."}</p>
            {linked.error && <button className="button button--primary" type="button" disabled={linked.pending} onClick={linked.retry}>Повторить</button>}
            {linked.unavailable && !linked.pending && projectPicker}
            <button className="button button--secondary" type="button" onClick={onBack}>Все запуски</button>
          </section>
        ) : currentRun && <RunDetail
          visible={!mobile || detailOpen}
          subscriptionsEnabled={canCreateRuns && (overview.hasRunSubscriptions === true ||
            !!overview.deployment?.capabilities.some(item => item.operation === "callbacks" && item.available))}
          projectId={projectId}
          collections={overview.project?.id === projectId ? overview.knowledge.collections : []}
          canManageSources={access.canDesign}
          canOpenProcesses={canAccessView("processes", roles)}
          mcpEnabled={overview.mcp?.enabled === true}
          usageEnabled={overview.reportOpeningEnabled}
          onReportRun={canStart || undefined}
          canSaveReportFacts={canCreateRuns && canSaveReportFacts}
          canPrepareEval={access.canDesign}
          canReviewWorkspace={access.canReviewWorkspace === true}
          run={currentRun}
          events={overview.events as AgatEvent[]}
          schedulerMode={overview.scheduler.mode}
          approval={approval}
          busy={busy || !!linked.pending || !!linked.error}
          staleMessage={linked.error}
          onRefresh={linked.retry}
          canManageScheduler={canManageScheduler}
          canDecideApproval={canDecideApprovals}
          canReplayRuns={canReplayRuns}
          canCancelRuns={canCancelRuns}
          onBack={onBack}
          onCancel={async id => { await onCancel(id); linked.retry(); }}
          onSchedulerChange={onSchedulerChange}
          onApproval={async (item, decision) => { const result = await onApproval(item, decision); linked.retry(); return result; }}
          models={overview.models}
          onReplay={onReplay}
        />}
      </div>
    </main>
  );
}
