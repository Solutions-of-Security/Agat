import { useEffect, useRef } from "react";
import { isDocumentReportVersion, type ProcessPackInstallation } from "../processPacks";
import type { KnowledgeCollection } from "../types";
import { sameInstallation } from "../reportTasks";
import { ActiveReportTask } from "./ActiveReportTask";
import { Icon } from "./Icon";
import { readOnlyReportNote, unsupportedReportNote } from "../reportSetup";
import { ReportHandoff } from "./ReportHandoff";
import { ReportMetrics } from "./ReportMetrics";

export function ReportLaunchDialog({ installation, current, collections, projectId, canViewMetrics, onRun, onClose, usageEnabled }: {
  current: ProcessPackInstallation | null | undefined;
  installation: ProcessPackInstallation; collections: KnowledgeCollection[]; projectId: string; canViewMetrics: boolean;
  onRun?: (runId: string) => Promise<void>; onClose: () => void; usageEnabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const byId = new Map(collections.map(c => [c.id, c]));
  const sources = installation.knowledgeCollectionIds.map(id => byId.get(id)).filter(c => c !== undefined);
  const inactive = !sameInstallation(installation, current);
  const missing = !sources.length || sources.length !== installation.knowledgeCollectionIds.length;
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
        {inactive ? <p role="alert">Активный пакет изменился. Поля прежней версии останутся до закрытия формы. Чтобы начать задание в новой версии, снова откройте «Отчёты».</p>
          : missing ? <p role="alert">Часть коллекций недоступна. Обратитесь к проектировщику.</p> : null}
        <ActiveReportTask projectId={projectId} installation={installation} open={!inactive} sources={sources} sourcesMissing={missing} onRecover={onClose} usageEnabled={usageEnabled}
          onRun={async id => { await onRun(id); onClose(); }} />
      </> : <>
        <p>В этом режиме можно посмотреть показатели. Для запуска отчёта нужен оператор с правом запуска задач.</p>
        <ReportHandoff note={readOnlyReportNote} />
      </>}
    </form>
  </dialog>;
}
