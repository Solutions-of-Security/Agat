import { useCallback, useEffect, useRef, useState } from "react";
import { ActionReconciliationForm } from "./ActionReconciliation";
import { api, ApiError } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import type { Run, RunMcpAction, RunHttpAction } from "../types";

const outcomes: Record<RunMcpAction["outcome"] | RunHttpAction["outcome"], string> = {
  retry_pending: "Ожидает повтора",
  executing: "Ожидается ответ",
  response_received: "Ответ получен",
  unknown: "Исход неизвестен",
};

function CleanupStatus({ action }: { action: RunMcpAction }) {
  const status = action.sandboxCleanup;
  // Older coordinators and HTTP calls have no cleanup field. Never infer
  // successful cleanup from an operation outcome or a manual receipt.
  if (status === undefined) return null;
  if (status === "pending" && action.outcome === "executing") {
    return <div className="run-mcp__cleanup">Ожидается отчёт об очистке среды.</div>;
  }
  if (status === "requested" && action.outcome !== "executing") {
    return <div className="run-mcp__cleanup">Удаление ресурсов запрошено. Завершение очистки ещё не подтверждено.</div>;
  }
  if (status === "not_started" && action.outcome === "unknown") {
    return <div className="run-mcp__cleanup">По отчёту среды создание ресурсов не начиналось.</div>;
  }
  return <div className="run-mcp__cleanup run-mcp__cleanup--check">
    {status === "missing"
      ? <><strong>Нет отчёта об очистке.</strong> Обновите статусы. Если отчёт не появился, проверьте ресурсы по идентификатору вызова.</>
      : <><strong>Проверьте очистку среды.</strong> Сверьте задание и связанные ресурсы по идентификатору вызова.</>}
  </div>;
}

function RequestKey({value, stage}: {value: string; stage: number}) {
  const [message, setMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("Ключ скопирован");
    } catch {
      setMessage("Не удалось скопировать. Выделите ключ вручную.");
    }
  }
  return <span className="run-mcp__key">
    Сохранённый ключ <code>{value}</code>
    <button className="button button--secondary" type="button" aria-label={"Копировать ключ этапа " + stage}
      onClick={() => void copy()}>Копировать ключ</button>
    <span role="status">{message}</span>
  </span>;
}

type ActionPage = {actions: (RunMcpAction | RunHttpAction)[]; nextBefore: string | null};

function matchesHttpStages(run: Run, page: ActionPage, before: string | null) {
  const stages = new Map(run.stages.map(stage => [stage.id, stage]));
  const cursor = before ? stages.get(before) : null;
  if (before && (!cursor || !page.actions.length)) return false;
  const upper = cursor?.position ?? Infinity;
  let position = upper;
  const issued = new Set<string>();
  for (const item of page.actions) {
    const stage = stages.get(item.stageId);
    if (!("method" in item) || stage?.kind !== item.kind || stage.attempt !== item.attempts
        || stage.startedAt !== item.startedAt || position <= stage.position
        || item.outcome !== (stage.status === "completed" ? "response_received" : "unknown")) return false;
    position = stage.position;
    issued.add(stage.id);
  }
  // Main GET stages are intentionally omitted. Every attempted compensation
  // between this cursor and the next belongs to this page, regardless of method.
  const lower = page.nextBefore ? position : -Infinity;
  return run.stages.every(stage => stage.kind !== "compensation" || stage.attempt === 0
    || stage.position < lower || stage.position >= upper || issued.has(stage.id));
}

export function RunExternalActions({run, projectId, accessRevision, canReconcile, kind}: {
  run: Run;
  projectId: string;
  accessRevision: number;
  canReconcile: boolean;
  kind: "http" | "mcp";
}) {
  const title = kind === "http" ? "HTTP-запросы" : "Внешние действия MCP";
  const [pages, setPages] = useState<string[]>([]);
  const [page, setPage] = useState<ActionPage | null>(null);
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
    const load = kind === "http" ? api.runHttpActions : api.runMcpActions;
    load(runId, before, request.signal, promptForToken).then(value => {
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
  }, [runId, projectId, before, retry, accessRevision, kind]);

  const inconsistent = kind === "http" && page && !matchesHttpStages(run, page, before);
  if (page && !page.actions.length && !before && !inconsistent) return null;
  const problem = error || (page && inconsistent ? "Состав этапов изменился. Обновите запуск и проверьте список ещё раз." : "");
  const next = page?.nextBefore;
  return (
    <section className="run-mcp" aria-label={title}>
      <header>
        <h3>{title}</h3>
        {page || error ? <button type="button" className="button button--secondary" disabled={pending > 0} onClick={() => { manual.current = true; setRetry(n => n + 1); }}>
          {problem ? "Повторить проверку" : "Обновить статусы"}
        </button> : null}
      </header>
      {problem ? <p role="alert">{problem}</p>
        : !page ? <p role="status">Проверяем внешние действия…</p>
        : <>
          {kind === "http" ? <p>Оператору нужно сверить запросы и обратные операции с владельцем целевой системы.
            Выдача задания и получение ответа не подтверждают запись. В прежних версиях ключ у получателя мог отличаться.</p>
            : <p>Ответ инструмента сам по себе не подтверждает запись. Перед новой отправкой оператору нужно проверить результат в целевой системе.</p>}
          <ul>
            {page.actions.map(item => {
              const stage = run.stages.find(stage => stage.id === item.stageId);
              const target = kind === "http" && "method" in item && stage
                ? {kind: item.kind, id: item.stageId, label: "этапа " + (stage.position + 1), receipt: item.receipt}
                : kind === "mcp" && "callId" in item
                ? {kind: "mcp" as const, id: item.callId, label: "вызова " + item.callId, receipt: item.receipt}
                : null;
              const form = target && item.outcome !== "executing" && item.outcome !== "retry_pending" && (canReconcile || item.receipt) ? (
                <ActionReconciliationForm item={target} projectId={projectId} runId={runId}
                  refreshDisabled={pending > 0} savingChanged={savingChanged}
                  refresh={() => { manual.current = true; setRetry(value => value + 1); }}
                  saved={receipt => setPage(current => current && ({
                    ...current, actions: current.actions.map(action => action === item ? {...action, receipt} : action),
                  }))} />
              ) : null;
              if (kind === "http" && "method" in item && stage) return (
                <li key={item.stageId}>
                  <strong>{item.kind === "compensation" ? "Обратная операция" : "Запрос"}{item.method && " " + item.method}</strong>
                  <span className={item.outcome === "unknown" ? "run-mcp__unknown" : undefined}>{item.receipt && item.outcome === "unknown" ? "Ответ не сохранён" : outcomes[item.outcome]}</span>
                  <span>Этап {stage.position + 1}{stage.processNodeId && " · " + stage.processNodeId} · Попыток {item.attempts}
                    {item.startedAt && <> · <time dateTime={item.startedAt}>{new Date(item.startedAt).toLocaleString("ru-RU", {timeZone: "UTC"})} UTC</time></>}</span>
                  {item.key ? <RequestKey value={item.key} stage={stage.position + 1} />
                    : <span>Ключ недоступен. Сверьте время и реквизиты операции с владельцем системы.</span>}
                  {form}
                </li>
              );
              if (kind !== "mcp" || !("callId" in item)) return null;
              return (
                <li key={item.callId}>
                  <strong>{item.publicName}</strong>
                  <span className={item.outcome === "unknown" ? "run-mcp__unknown" : undefined}>{item.receipt && item.outcome === "unknown" ? "Нет подтверждения инструмента" : outcomes[item.outcome]}</span>
                  <span>{stage ? "Этап " + (stage.position + 1) + " · " + stage.agent.name : item.stageId} · <time dateTime={item.startedAt}>{new Date(item.startedAt).toLocaleString("ru-RU", {timeZone: "UTC"})} UTC</time></span>
                  <span>Вызов <code>{item.callId}</code></span>
                  <CleanupStatus action={item} />
                  {form}
                </li>
              );
            })}
          </ul>
        </>}
      {before || (next && !problem) ? <footer>
        {before ? <button type="button" className="button button--secondary" disabled={pending > 0} onClick={() => { manual.current = true; setPages(values => values.slice(0, -1)); }}>Предыдущие действия</button> : null}
        <span role="status">Страница {pages.length + 1}</span>
        {next && !problem ? <button type="button" className="button button--secondary" disabled={pending > 0} onClick={() => { manual.current = true; setPages(values => [...values, next]); }}>Более ранние действия</button> : null}
      </footer> : null}
    </section>
  );
}
