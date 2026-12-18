import { useId, useLayoutEffect, useRef, useState } from "react";
import { missingReplayResult } from "../../../coordinator/src/replay-result";
import type { ProcessInstance, RunStatus } from "../types";
import { Icon } from "./Icon";

const statusLabels: Record<RunStatus, string> = {
  queued: "В очереди",
  running: "Выполняется",
  waiting_approval: "Ждёт подтверждения",
  waiting_external: "Ждёт signal",
  compensating: "Компенсация",
  completed: "Завершён",
  failed: "Ошибка",
  cancelled: "Остановлен",
};

function shortInstanceId(instance: ProcessInstance): string {
  const date = new Date(instance.createdAt);
  if (Number.isNaN(date.getTime())) return instance.id.slice(0, 8);
  const timestamp = date.toLocaleString("ru-RU", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  return instance.id.slice(0, 6) + " · " + timestamp;
}

function duration(instance: ProcessInstance): string {
  const start = new Date(instance.startedAt ?? instance.createdAt).getTime();
  const end = new Date(instance.completedAt ?? instance.updatedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "—";
  const seconds = Math.max(0, Math.floor((end - start) / 1_000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function temporalWorkflowUrl(instance: ProcessInstance): string | null {
  if (instance.runtime !== "temporal" || !instance.workflowId || typeof window === "undefined") return null;
  const hostname = window.location.hostname || "127.0.0.1";
  return `http://${hostname}:8233/namespaces/agat/workflows/${encodeURIComponent(instance.workflowId)}`;
}

interface ProcessInstancesProps {
  instances: ProcessInstance[];
  busy: boolean;
  selectedInstanceId?: string | null;
  receipt?: {source: string; id: string; runId: string; warning?: string} | null;
  onSelect?: (instance: ProcessInstance) => void;
  onOpenRun: (runId: string) => void;
  onCancel: (instanceId: string) => void;
  onReplay: (instanceId: string, mode: "safe" | "live") => Promise<ProcessInstance>;
}

export function ProcessInstances({
  instances,
  busy,
  selectedInstanceId = null,
  receipt,
  onSelect,
  onOpenRun,
  onCancel,
  onReplay,
}: ProcessInstancesProps) {
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const failureId = useId();
  const stoppedNote = useRef<HTMLDivElement>(null);
  const [justStopped, setJustStopped] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!justStopped || !stoppedNote.current) return;
    if (document.activeElement === document.body) {
      stoppedNote.current.focus({preventScroll: true});
      stoppedNote.current.scrollIntoView({behavior: "instant", block: "center"});
    }
    setJustStopped(null);
  }, [justStopped, instances]);

  async function repeat(id: string) {
    setFailure(null);
    setJustStopped(null);
    try {
      const replay = await onReplay(id, "safe");
      if (replay.status === "failed" && Object.values(missingReplayResult).some(message => message === replay.error)) {
        setJustStopped(replay.id);
      }
    } catch (error) {
      setFailure({id, message: error instanceof Error ? error.message : "Не удалось повторить экземпляр процесса"});
    }
  }

  return (
    <section className="process-instances">
      <header>
        <div><h2>Последние экземпляры процессов</h2><span>{instances.length}</span></div>
        <small>Версия закрепляется при запуске</small>
      </header>
      {instances.length === 0 ? (
        <div className="process-instances__empty">
          <Icon name="play" size={22} />
          <span><strong>Запусков процессов пока нет</strong><small>Опубликуйте граф и запустите первый экземпляр.</small></span>
        </div>
      ) : (
        <div className="process-instances__table-wrap">
          <table className="process-instances__table">
            <thead>
              <tr><th>Экземпляр</th><th>Версия</th><th>Среда</th><th>Статус</th><th>Текущий шаг</th><th>Итерация</th><th>Длительность</th><th /></tr>
            </thead>
            {instances.map((instance) => {
              const cancellable = ["queued", "running", "waiting_approval", "waiting_external"].includes(instance.status);
              const terminal = ["completed", "failed", "cancelled"].includes(instance.status);
              const workflowUrl = temporalWorkflowUrl(instance);
              const stopped = instance.status === "failed" && instance.replayMode === "safe"
                ? Object.values(missingReplayResult).find(message => message === instance.error)
                : undefined;
              const original = stopped && instances.find(source => source.id === instance.replayOfInstanceId);
              const stopId = stopped ? failureId + "-" + instance.id : undefined;
              return (
                <tbody key={instance.id}>
                  <tr className={instance.id === selectedInstanceId ? "is-selected" : ""}>
                    <td>
                      <button type="button" title={instance.id} onClick={() => onSelect ? onSelect(instance) : onOpenRun(instance.runId)}>{shortInstanceId(instance)}</button>
                    </td>
                    <td data-label="Версия" className="mono">v{instance.processVersion}</td>
                    <td data-label="Среда">
                      {workflowUrl ? (
                        <a
                          className="process-runtime process-runtime--temporal"
                          href={workflowUrl}
                          target="_blank"
                          rel="noreferrer"
                          title={`Открыть ${instance.workflowId} в Temporal UI`}
                        >
                          Temporal
                        </a>
                      ) : (
                        <span className="process-runtime">БД</span>
                      )}
                    </td>
                    <td><span className={`run-status run-status--${instance.status}`}><i className="run-status__dot" />{statusLabels[instance.status]}</span></td>
                    <td data-label="Текущий шаг">
                      {instance.activeNodes?.length > 1
                        ? `${instance.activeNodes.length} параллельных шага`
                        : instance.pendingSignals?.[0]
                          ? `Signal: ${instance.pendingSignals[0].name}`
                          : instance.currentNode?.name ?? "—"}
                    </td>
                    <td data-label="Итерация" className="mono">{instance.maxIterations ? `${instance.currentIteration} / ${instance.maxIterations}` : "—"}</td>
                    <td data-label="Длительность" className="mono">{duration(instance)}</td>
                    <td>
                      <span className="process-instance-actions">
                        {cancellable && (
                          <button className="row-open" type="button" disabled={busy} onClick={() => onCancel(instance.id)}
                            aria-label={`Остановить ${shortInstanceId(instance)}`} title="Остановить">
                            <Icon name="close" size={16} /><span>Остановить</span>
                          </button>
                        )}
                        {terminal && (
                          <button className="row-open" type="button" disabled={busy} onClick={() => void repeat(instance.id)}
                            aria-label="Безопасно повторить экземпляр" title="Безопасно повторить экземпляр"
                            aria-describedby={failure?.id === instance.id ? failureId : stopId}>
                            <Icon name="repeat" size={15} /><span>Повторить</span>
                          </button>
                        )}
                        <button className="row-open" type="button" onClick={() => onOpenRun(instance.runId)}
                          aria-label="Открыть запуск" title="Открыть запуск" aria-describedby={stopId}>
                          <Icon name="chevron" size={16} /><span>Открыть</span>
                        </button>
                      </span>
                    </td>
                  </tr>
                  {receipt?.source === instance.id && (
                    <tr className="process-replay-receipt">
                      <td colSpan={8}>
                        <div role="status">
                          <span>Создан повтор <code>{receipt.id}</code>. {receipt.warning}</span>
                          <button type="button" className="button button--secondary" onClick={() => onOpenRun(receipt.runId)}>
                            Открыть повтор
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                  {stopped && (
                    <tr className="process-replay-error">
                      <td colSpan={8}>
                        <div role="note" tabIndex={-1} ref={justStopped === instance.id ? stoppedNote : undefined}>
                          <span id={stopId}>{stopped}</span>
                          {original && <button className="button button--secondary" type="button"
                            onClick={() => onOpenRun(original.runId)}>Открыть исходный запуск</button>}
                        </div>
                      </td>
                    </tr>
                  )}
                  {failure?.id === instance.id && (
                    <tr className="process-replay-error">
                      <td colSpan={8}><div id={failureId} role="alert">{failure.message}</div></td>
                    </tr>
                  )}
                </tbody>
              );
            })}
          </table>
        </div>
      )}
    </section>
  );
}
