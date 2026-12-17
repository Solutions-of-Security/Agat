import { lazy, Suspense, useState } from "react";
import type { ProcessPackInstallation } from "../processPacks";
import type { AgatEvent, AgatRole, Approval, ApprovalDecisionInput, Overview, ReplayRunRequest, Run, SchedulerMode } from "../types";
import { getRoleCapabilities } from "../navigation";
import { Icon } from "./Icon";
import { RunDetail } from "./RunDetail";
import { RunQueue } from "./RunQueue";

const ReportLaunchDialog = lazy(() => import("./ReportLaunchDialog").then(module => ({ default: module.ReportLaunchDialog })));
const ChatDialog = lazy(() => import("./ChatDialog").then(module => ({ default: module.ChatDialog })));

interface RunsPageProps {
  projectId?: string;
  mode: "runs" | "approvals";
  roles: AgatRole[];
  overview: Overview;
  selectedRun: Run | null;
  selectedRunId: string | null;
  approval: Approval | null;
  busy: boolean;
  detailOpen: boolean;
  onCreate: () => void;
  canSaveReportFacts?: boolean;
  canStartReports?: boolean;
  onReportRun?: (runId: string) => Promise<void>;
  onSelect: (runId: string) => void;
  onBack: () => void;
  onCancel: (runId: string) => Promise<void>;
  onSchedulerChange: (mode: SchedulerMode) => void;
  onApproval: (approval: Approval, decision: ApprovalDecisionInput) => Promise<void>;
  onReplay: (runId: string, payload: ReplayRunRequest) => Promise<void>;
}

export function RunsPage({
  projectId = "default",
  mode,
  roles,
  overview,
  selectedRun,
  selectedRunId,
  approval,
  busy,
  detailOpen,
  onCreate,
  canSaveReportFacts,
  canStartReports = true,
  onReportRun,
  onSelect,
  onBack,
  onCancel,
  onSchedulerChange,
  onApproval,
  onReplay,
}: RunsPageProps) {
  const { canCreateRuns, canCancelRuns, canDecideApprovals, canManageScheduler, canReplayRuns } = getRoleCapabilities(roles);
  const approvalRunIds = overview.approvals.map((item) => item.runId);
  const [report, setReport] = useState<{ projectId: string; pack: ProcessPackInstallation } | null>(null);
  const canStart = canCreateRuns && canStartReports && onReportRun;
  const canViewMetrics = roles.some(role => ["admin", "designer", "auditor"].includes(role));
  const pack = mode === "runs" && (canStart || canViewMetrics) ? overview.reportPack : null;
  const [chatOpen, setChatOpen] = useState(false);
  const chatEnabled = canCreateRuns && mode === "runs" && overview.deployment?.capabilities.some(item => item.operation === "chat" && item.available);

  return (
    <main className={`main-column section-page runs-page${detailOpen ? " is-detail-open" : ""}`} id={mode}>
      <div className="page-title page-title--section">
        <div>
          <h1>{mode === "approvals" ? "Согласования" : "Запуски"}</h1>
          <p>{mode === "approvals" ? "Действия, для которых требуется решение оператора" : "Очередь, цепочки, события и результаты выполнения"}</p>
        </div>
        <div className="runs-page__tools">
          {pack ? <button type="button" className="button button--secondary report-launch__open"
            onClick={() => setReport({ projectId, pack })}>Отчёты</button> : null}
          {chatEnabled && <button type="button" className="button button--secondary chat-dialog__open" onClick={() => setChatOpen(true)}>Диалоги</button>}
          {canCreateRuns && mode === "runs" ? (
            <button className="button button--primary page-title__action" type="button" onClick={onCreate}>
              <Icon name="play" size={17} />Новый запуск
            </button>
          ) : null}
        </div>
      </div>
      {report?.projectId === projectId && (canStart || canViewMetrics) && <Suspense fallback={<span role="status">Загружаем отчёты…</span>}>
        <ReportLaunchDialog key={projectId} projectId={projectId} roles={roles} installation={report.pack} collections={overview.knowledge.collections} canViewMetrics={canViewMetrics}
          onClose={() => setReport(null)} onRun={canStart || undefined} usageEnabled={overview.reportUsageEnabled} />
      </Suspense>}
      {chatEnabled && chatOpen && <Suspense fallback={<span role="status">Загрузка…</span>}>
        <ChatDialog key={projectId} agents={overview.agents} onClose={() => setChatOpen(false)} onRun={onSelect} />
      </Suspense>}
      <div className={`runs-master-detail${detailOpen ? " is-detail-open" : ""}`}>
        <RunQueue
          runs={overview.runs}
          selectedRunId={selectedRunId}
          mode={mode === "approvals" ? "approvals" : "all"}
          approvalRunIds={approvalRunIds}
          onSelect={onSelect}
        />
        <RunDetail
          projectId={projectId}
          usageEnabled={overview.reportOpeningEnabled}
          onReportRun={canStart || undefined}
          canSaveReportFacts={canStartReports && canSaveReportFacts}
          canPrepareEval={roles.some(role => role === "admin" || role === "designer")}
          run={selectedRun}
          events={overview.events as AgatEvent[]}
          schedulerMode={overview.scheduler.mode}
          approval={approval}
          busy={busy}
          canManageScheduler={canManageScheduler}
          canDecideApproval={canDecideApprovals}
          canReplayRuns={canReplayRuns}
          canCancelRuns={canCancelRuns}
          onBack={onBack}
          onCancel={onCancel}
          onSchedulerChange={onSchedulerChange}
          onApproval={onApproval}
          models={overview.models}
          onReplay={onReplay}
        />
      </div>
    </main>
  );
}
