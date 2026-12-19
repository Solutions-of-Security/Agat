import React, { useContext, useState, type MouseEvent } from "react";
import type { ScenarioBlocker, ScenarioPreflight } from "../scenarioPreflight";
import type { AgatRole } from "../types";
import { canRecoverReport, ReportRecoveryAccess } from "../reportRecovery";
import { canAccessView, parseAppRoute } from "../navigation";
import { readOnlyReportNote, reportReadinessNote } from "../reportSetup";
import { ReportHandoff } from "./ReportHandoff";
import { DeploymentStatus } from "./DeploymentStatus";

export function ScenarioPreflightPanel({ result, error, onRefresh, onRecover, roles, report = false, staleSources, rejected, sourcesMissing, refreshDisabled }: {
  result: ScenarioPreflight | null;
  error: string | null;
  onRefresh: () => void;
  refreshDisabled?: boolean;
  onRecover?: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
  roles?: AgatRole[];
  report?: boolean;
  sourcesMissing?: boolean;
  staleSources?: boolean;
  rejected?: boolean;
}) {
  const [copyMessage, setCopyMessage] = useState<string | null>(null);
  const access = useContext(ReportRecoveryAccess);
  const pastRefusal = Boolean(report && staleSources && rejected && result && !sourcesMissing);
  const readiness = report ? reportReadinessNote(result, Boolean(error), sourcesMissing, pastRefusal) : null;
  const note = report && access?.canCreateRuns === false && (error || result)
    ? readiness ? readiness + "\nДля запуска отчёта нужен оператор с правом запуска задач." : readOnlyReportNote
    : readiness;
  function recoveryAction(blocker: ScenarioBlocker) {
    const {href, label} = blocker.recovery;
    if (report && !canRecoverReport(access, blocker)) return <span>Передайте описание администратору.</span>;
    if (report || !roles || canAccessView(parseAppRoute(href).view, roles)) return <a href={href} onClick={event => onRecover?.(event, href)}>{label}</a>;
    return <div><span>{label}. Нужен администратор.</span><button type="button" className="button button--secondary" data-recovery-href={href} onClick={async () => {
      const url = new URL(href, window.location.href).href;
      try { await navigator.clipboard.writeText(url); setCopyMessage("Ссылка для администратора скопирована. Укажите ему текущий проект."); }
      catch { setCopyMessage(`Скопируйте ссылку для администратора: ${url}`); }
    }}>Скопировать ссылку администратору</button></div>;
  }
  const states = result ? [
    ["Сохранено", result.saved], ["Можно в очередь", result.queueable],
    ["Можно выполнить сейчас", result.runnableNow], ["Проверено на сценарии", result.scenarioVerified],
  ] as const : [];
  return <section className="scenario-preflight" aria-label="Готовность сценария" aria-busy={!result && !error}>
    <header><h3>Готовность сценария</h3><button type="button" className="button button--secondary" onClick={onRefresh} disabled={refreshDisabled}>Проверить снова</button></header>
    {staleSources ? <><p role="status">Сведения об источниках изменились. Нажмите «Проверить снова», чтобы обновить готовность сценария. При отправке Агат также проверит документы и разрешения.</p>
      {pastRefusal && result ? <>
        <strong>Почему не удалось запустить отчёт в прошлый раз</strong>
        <ul className="scenario-preflight__blockers">{result.blockers.map(blocker =>
          <li key={blocker.code}><p>{blocker.message}</p></li>)}</ul>
      </> : null}
    </> : error ? <p role="alert" className="form-error">{error.trim().replace(/([^.!?…])$/, "$1.")} Нажмите «Проверить снова».</p> : !result ? <p role="status">Проверяем сценарий…</p> : <>
      <ul className="scenario-preflight__states" aria-label="Состояния сценария">{states.map(([label, ready]) => <li key={label} data-ready={ready}><strong>{label}</strong><span>{ready ? "Да" : "Нет"}</span></li>)}</ul>
      {result.version ? <p>Для процесса проверена закреплённая версия v{result.version}.</p> : null}
      {result.blockers.length ? <ul className="scenario-preflight__blockers">{result.blockers.map((blocker) => <li key={blocker.code}>
        <p>{blocker.message}</p><small>{blocker.blocks === "queue" ? "Блокирует постановку в очередь" : result.queueable ? "Блокирует выполнение сейчас. Можно ожидать в очереди" : "Блокирует выполнение сейчас"}</small>
        {recoveryAction(blocker)}
      </li>)}</ul> : <p>Блокирующих причин сейчас нет.</p>}
      {result.verification ? <p>Сценарий завершён на этой версии и конфигурации.{" "}
        {result.verification.runtime === "temporal" ? "Выполнено в Temporal. " : result.verification.runtime === "database" ? "Выполнено встроенным движком. " : null}
        <a href={result.verification.href} onClick={(event) => onRecover?.(event, result.verification!.href)}>Открыть подтверждающий запуск</a></p>
        : <p>Сценарий ещё не проверен: нужен полный успешный запуск с текущими агентами, знаниями и инструментами, включая предусмотренные согласования.</p>}
      {result.notices.map((notice) => <p key={notice}>{notice}</p>)}
      <DeploymentStatus deployment={result.deployment} />
      {copyMessage ? <p role="status">{copyMessage}</p> : null}
      <p className="muted">При запуске система повторно проверит доступность ресурсов и правила проекта.</p>
    </>}
    {note && (!staleSources || pastRefusal) ? <ReportHandoff note={note} /> : null}
  </section>;
}
