import { useCallback, useEffect, useRef, useState } from "react";
import { McpReconciliationForm } from "./McpReconciliation";
import { api, ApiError } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import type { Run, RunMcpAction, RunMcpPage } from "../types";

const outcomes: Record<RunMcpAction["outcome"], string> = {
  executing: "Ожидается ответ",
  response_received: "Ответ получен",
  unknown: "Исход неизвестен",
};

export function RunMcpActions({run, projectId, accessRevision, canReconcile}: {run: Run; projectId: string; accessRevision: number; canReconcile: boolean}) {
  const [pages, setPages] = useState<string[]>([]);
  const [page, setPage] = useState<RunMcpPage | null>(null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  // Refreshing replaces the full page, including any other row's in-flight form.
  const [pending, setPending] = useState(0);
  const savingChanged = useCallback((started: boolean) => {
    setPending(count => count + (started ? 1 : -1));
  }, []);
  const manual = useRef(false);
  const loaded = useRef<{before: string | null; retry: number} | null>(null);
  const before = pages.at(-1) ?? null;
  const runId = run.id;
  useEffect(() => {
    // A legacy sign-in retries failed reads. Keep a loaded page mounted so that
    // a pending reconciliation can finish its own authenticated request.
    if (loaded.current?.before === before && loaded.current.retry === retry) return;
    loaded.current = null;
    const request = new AbortController();
    const current = () => !request.signal.aborted && projectId === activeProjectId();
    setError("");
    setPage(null);
    if (!current()) return;
    const promptForToken = manual.current;
    manual.current = false;
    api.runMcpActions(runId, before, request.signal, promptForToken).then(value => {
      if (current()) {
        loaded.current = {before, retry};
        setPage(value);
      }
    }).catch(reason => {
      if (current()) setError(reason instanceof ApiError && reason.status === 401
        ? "Для просмотра внешних действий подтвердите доступ."
        : "Не удалось проверить внешние действия. Перед новой отправкой сверьте записи в целевой системе.");
    });
    return () => request.abort();
  }, [runId, projectId, before, retry, accessRevision]);

  if (page && !page.actions.length && !before) return null;
  const next = page?.nextBefore;
  return (
    <section className="run-mcp" aria-label="Внешние действия MCP">
      <header>
        <h3>Внешние действия MCP</h3>
        {page || error ? <button type="button" className="button button--secondary" disabled={pending > 0} onClick={() => { manual.current = true; setRetry(n => n + 1); }}>
          {error ? "Повторить проверку" : "Обновить статусы"}
        </button> : null}
      </header>
      {error ? <p role="alert">{error}</p>
        : !page ? <p role="status">Проверяем внешние действия…</p>
        : <>
          <p>Ответ инструмента сам по себе не подтверждает запись. Перед новой отправкой оператору нужно проверить результат в целевой системе.</p>
          <ul>
            {page.actions.map(item => {
              const stage = run.stages.find(stage => stage.id === item.stageId);
              return (
                <li key={item.callId}>
                  <strong>{item.publicName}</strong>
                  <span className={item.outcome === "unknown" ? "run-mcp__unknown" : undefined}>{item.receipt && item.outcome === "unknown" ? "Нет подтверждения инструмента" : outcomes[item.outcome]}</span>
                  <span>{stage ? "Этап " + (stage.position + 1) + " · " + stage.agent.name : item.stageId} · <time dateTime={item.startedAt}>{new Date(item.startedAt).toLocaleString("ru-RU", {timeZone: "UTC"})} UTC</time></span>
                  <span>Вызов <code>{item.callId}</code></span>
                  {item.outcome !== "executing" && (canReconcile || item.receipt) ? (
                    <McpReconciliationForm item={item} projectId={projectId} runId={runId}
                      refreshDisabled={pending > 0} savingChanged={savingChanged}
                      refresh={() => { manual.current = true; setRetry(value => value + 1); }}
                      saved={receipt => setPage(current => current && ({
                        ...current, actions: current.actions.map(action => action.callId === item.callId ? {...action, receipt} : action),
                      }))} />
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>}
      {before || next ? <footer>
        {before ? <button type="button" className="button button--secondary" disabled={pending > 0} onClick={() => { manual.current = true; setPages(values => values.slice(0, -1)); }}>Предыдущие действия</button> : null}
        <span role="status">Страница {pages.length + 1}</span>
        {next ? <button type="button" className="button button--secondary" disabled={pending > 0} onClick={() => { manual.current = true; setPages(values => [...values, next]); }}>Более ранние действия</button> : null}
      </footer> : null}
    </section>
  );
}
