import { useId, useState } from "react";
import type { ReportDecisionRecord } from "../types";
import { ActiveReportTask } from "./ActiveReportTask";

export function ReportFollowup({ projectId, decision, disabled, onRun }: {
  projectId: string; decision: ReportDecisionRecord; disabled: boolean; onRun: (runId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const region = useId();
  return <div className="report-followup">
    <button type="button" className="button button--secondary" aria-expanded={open} aria-controls={region} disabled={!open && disabled}
      onClick={() => setOpen(!open)}>{open ? "Скрыть задание" : decision.decision === "accepted" ? "Следующий отчёт" : "Подготовить исправление"}</button>
    <div id={region} hidden={!open}>
      <ActiveReportTask projectId={projectId} decision={decision} disabled={disabled} open={open} onRun={onRun} />
    </div>
  </div>;
}
