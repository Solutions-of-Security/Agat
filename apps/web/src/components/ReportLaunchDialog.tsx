import { useEffect, useRef } from "react";
import { isDocumentReportVersion, type ProcessPackInstallation } from "../processPacks";
import type { KnowledgeCollection } from "../types";
import { ActiveReportTask } from "./ActiveReportTask";
import { Icon } from "./Icon";
import { readOnlyReportNote, unsupportedReportNote } from "../reportSetup";
import { ReportHandoff } from "./ReportHandoff";
import { ReportMetrics } from "./ReportMetrics";

export function ReportLaunchDialog({ installation, collections, projectId, canViewMetrics, onRun, onClose, usageEnabled }: {
  installation: ProcessPackInstallation; collections: KnowledgeCollection[]; projectId: string; canViewMetrics: boolean;
  onRun?: (runId: string) => Promise<void>; onClose: () => void; usageEnabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const names = new Map(collections.map(c => [c.id, c.name]));
  const sources = installation.knowledgeCollectionIds.map(id => names.get(id));
  const missing = sources.some(name => !name);
  const supported = installation.packId === "internal-report" && isDocumentReportVersion(installation.version);
  useEffect(() => {
    const element = dialog.current!;
    if (!element.open) element.showModal();
    return () => element.close();
  }, []);
  return <dialog className="run-dialog report-launch" aria-labelledby="report-launch-title" ref={dialog} onCancel={onClose}>
    <form className="process-pack" onSubmit={event => event.preventDefault()}>
      <div className="dialog-head">
        <div><h2 id="report-launch-title">Отчёты по документам</h2>
          <p>Пакет v{installation.version} · {supported && (installation.version === 2 ? "три роли · " : "один автор · ")}{installation.model}</p></div>
        <button className="icon-button" type="button" aria-label="Закрыть" onClick={onClose}><Icon name="close" /></button>
      </div>
      {canViewMetrics ? <ReportMetrics processId={installation.processId} /> : null}
      {!supported ? <><p role="alert">Для этой версии отчёта обновите приложение.</p><ReportHandoff note={unsupportedReportNote} /></> : onRun ? <>
        {missing ? <p role="alert">Часть коллекций недоступна. Обратитесь к проектировщику.</p>
          : <p className="report-launch__sources">Источники · {sources.join(", ")}</p>}
        <ActiveReportTask projectId={projectId} installation={installation} open sourcesMissing={missing} onRecover={onClose} usageEnabled={usageEnabled}
          onRun={async id => { await onRun(id); onClose(); }} />
      </> : <>
        <p>В этом режиме можно посмотреть показатели. Для запуска отчёта нужен оператор с правом запуска задач.</p>
        <ReportHandoff note={readOnlyReportNote} />
      </>}
    </form>
  </dialog>;
}
