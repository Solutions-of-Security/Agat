import { processExecutionLink } from "../processExecutionLink";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useProcessResult } from "./useProcessResult";
import { RunExternalActions } from "./RunExternalActions";
import { RunModelHistory } from "./RunModelHistory";
import { workspaceTarget, type WorkspaceTarget } from "../lib/workspaceReview";
import { RequestDataSummary } from "./ModelDataPolicies";
import { buildApprovalInboxItems } from "../approvalInbox";
import { api, subscribeToAdminTokenRequests } from "../lib/api";
import { useProcessIntent } from "../useProcessIntent";
import { intentStatus } from "../intentCopy";
import { ProcessIntentPanel } from "./ProcessIntentPanel";
import { activeProjectId } from "../lib/auth";
import { sourcesForAttempts } from "../../../coordinator/src/knowledge-attempts";
import { knowledgeReport } from "../knowledge";
import { sanitizedFileDownload, sanitizationWarnings, type SanitizedFileDownload } from "../sanitizedFileDownloads";
import { KnowledgeLinkedOutput, KnowledgeSources } from "./KnowledgeSources";
import type {
  AgatEvent,
  KnowledgeCollection,
  Approval,
  ApprovalDecisionInput,
  ApprovalDecisionResult,
  Artifact,
  EvaluationGate,
  ReplayRunRequest,
  Run,
  RunStatus,
  RunTrace,
  SchedulerMode,
  StageStatus,
  KnowledgeSource,
} from "../types";
import { AccessibleTabList, TabPanel, type TabDefinition } from "./AccessibleTabs";
import { ApprovalPanel } from "./ApprovalPanel";
import { reportRejection, unsavedReport } from "../reportPreview";
import { activeRunStage, approvalGuidance, pendingRunApproval, stageTitleWithAgent, lastCompletedStage, runDetailsKey } from "../runProgress";
import { explainFailure, explainQueue, failureEvent } from "../runFailure";
import { Icon } from "./Icon";
import { PolicyControl } from "./PolicyControl";
import { DecisionObservations } from "./DecisionObservations";
import { ReportFormatBoundary } from "./ReportFormatBoundary";
import { ReportExports } from "./ReportExports";
import { isArtifactAvailable, isReportSource, verifyReportBytes } from "../reportDownloads";
import { ReportDecisionBoundary } from "./ReportDecisionBoundary";

const ReportMarkdown = lazy(() => import("./ReportMarkdown").then((module) => ({ default: module.ReportMarkdown })));
const ReportDecisionPanel = lazy(() => import("./ReportDecisionPanel").then(module => ({ default: module.ReportDecisionPanel })));

const stageStatusCopy: Record<StageStatus, string> = {
  pending: "Ожидает",
  queued: "В очереди",
  running: "Выполняется",
  waiting_approval: "Ждёт решения",
  waiting_external: "Ждёт signal",
  completed: "Завершено",
  failed: "Ошибка",
  cancelled: "Отклонено",
};

const runStatusCopy: Record<RunStatus, string> = {
  queued: "В очереди",
  running: "Выполняется",
  waiting_approval: "Требует решения",
  waiting_external: "Ожидает события",
  compensating: "Исправляет изменения",
  completed: "Завершён",
  failed: "Ошибка",
  cancelled: "Отменён",
};

type DetailTab = "trace" | "io" | "artifacts" | "evaluation";
type TraceFilter = "all" | "progress" | "model" | "knowledge" | "tool" | "errors";
type TraceKind = "input" | "progress" | "model" | "knowledge" | "tool" | "output" | "artifact" | "error" | "lifecycle";

const traceKindCopy: Record<TraceKind, string> = {
  input: "INPUT",
  progress: "ХОД",
  model: "MODEL",
  knowledge: "RAG",
  tool: "TOOL",
  output: "OUTPUT",
  artifact: "FILE",
  error: "ERROR",
  lifecycle: "EVENT",
};

function eventTime(value: string) {
  return new Intl.DateTimeFormat("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(value));
}

function formatBytes(bytes: number) {
  if (bytes < 1_024) return `${bytes} Б`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(1)} КБ`;
  return `${(bytes / 1_048_576).toFixed(1)} МБ`;
}

function formatDuration(milliseconds: number | null) {
  if (milliseconds === null) return "—";
  if (milliseconds < 1_000) return `${milliseconds} мс`;
  return `${(milliseconds / 1_000).toFixed(milliseconds < 10_000 ? 1 : 0)} с`;
}

function formatRunDuration(milliseconds: number) {
  if (milliseconds < 10_000) return `${(milliseconds / 1000).toFixed(1).replace(".", ",")} сек`;
  const totalSeconds = Math.floor(milliseconds / 1_000);
  if (totalSeconds < 60) return `${totalSeconds} сек`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes} мин${seconds ? ` ${seconds} сек` : ""}`;
  const hours = Math.floor(minutes / 60);
  return `${hours} ч ${minutes % 60} мин`;
}

function RunDuration({ run }: { run: Run }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (run.completedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [run.completedAt]);
  const elapsed = (run.completedAt ? Date.parse(run.completedAt) : now) - Date.parse(run.createdAt);
  return <dd title="С момента создания, включая очередь и согласование">
    {Number.isFinite(elapsed) ? formatRunDuration(Math.max(0, elapsed)) : "—"}
  </dd>;
}

function formatRunDate(value: string | null) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

const gateCopy: Record<EvaluationGate, string> = {
  pass: "PASS",
  fail: "FAIL",
  pending: "WAIT",
  not_evaluated: "N/A",
};

function eventKind(event: AgatEvent): TraceKind {
  const structuredKind = typeof event.data?.kind === "string" ? event.data.kind : "";
  if (event.level === "error" || event.type.includes("failed") || event.type.includes("expired")) return "error";
  if (structuredKind === "input" || event.type === "trace.input") return "input";
  if (structuredKind === "model_call" || event.type === "routing.selected") return "model";
  if (structuredKind === "knowledge" || event.type === "knowledge.retrieved") return "knowledge";
  if (structuredKind === "tool_call" || event.type.startsWith("mcp.call.")) return "tool";
  if (structuredKind === "progress") return "progress";
  if (structuredKind === "output" || event.type === "stage.completed") return "output";
  if (structuredKind === "artifact" || event.type === "artifact.created") return "artifact";
  return "lifecycle";
}

function eventMatchesFilter(event: AgatEvent, filter: TraceFilter) {
  if (filter === "all") return true;
  const kind = eventKind(event);
  if (filter === "progress") return ["input", "progress", "output", "lifecycle", "artifact"].includes(kind);
  if (filter === "model") return kind === "model";
  if (filter === "knowledge") return kind === "knowledge";
  if (filter === "tool") return kind === "tool" || event.type.startsWith("mcp.call.");
  return kind === "error";
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function attemptedStage(run: Run) {
  if (run.status === "failed") return run.stages.find(stage => stage.status === "failed" && stage.kind !== "compensation");
  if (run.status === "compensating") return run.stages.find(stage => stage.kind === "compensation" && stage.status === "queued" && stage.attempt > 0);
  if (run.status === "queued" || run.status === "running") {
    return run.stages.find(stage => stage.status === "queued" && stage.attempt > 0 && stage.kind === "http")
      ?? (run.status === "queued" ? run.stages.find(stage => stage.status === "queued" && stage.attempt > 0) : undefined);
  }
}

function failedCompensation(run: Run) {
  if (run.status === "failed" || run.status === "cancelled" || run.status === "compensating") {
    return [...run.stages].reverse().find(stage => stage.kind === "compensation" && stage.status === "failed");
  }
}

function stageLabel(status: StageStatus, stopped: boolean) {
  return stopped && status === "pending" ? "Не запускался" : stageStatusCopy[status];
}

function sourcesThrough(run: Run, position: number, sources: KnowledgeSource[]) {
  return sourcesForAttempts(sources, run.stages.filter(stage => stage.status === "completed" && stage.position <= position));
}

const WorkspaceReview = lazy(() => import("./WorkspaceReview"));

function ReviewButton({ target }: { target: WorkspaceTarget }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="button button--secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="terminal" size={16} />Патч и тесты
    </button>
    {open && <Suspense fallback={<span role="status">Открываем проверку…</span>}>
      <WorkspaceReview target={target} download={triggerDownload} onClose={() => setOpen(false)} />
    </Suspense>}
  </>;
}

interface TraceTimelineProps {
  reviewProject: string | null;
  accessRevision: number;
  run: Run;
  events: AgatEvent[];
  loading: boolean;
  error: string | null;
  truncated: boolean;
  onExport: () => void;
}

function TraceTimeline({ run, events, loading, error, truncated, onExport, reviewProject, accessRevision }: TraceTimelineProps) {
  const [filter, setFilter] = useState<TraceFilter>("all");
  const stageNames = useMemo(
    () => new Map(run.stages.map((stage) => [stage.id, stage.agent.name])),
    [run.stages],
  );
  const filteredEvents = useMemo(
    () => events.filter((event) => eventMatchesFilter(event, filter)),
    [events, filter],
  );

  return (
    <div className="trace-panel">
      <div className="trace-policy-note">
        <Icon name="shield" size={18} />
        <span>
          <strong>Показывается наблюдаемый ход выполнения</strong>
          <small>Входы, контекст, model/tool calls, безопасные аргументы, ошибки и output. Скрытая chain-of-thought модели не сохраняется.</small>
        </span>
      </div>
      <div className="trace-toolbar">
        <div className="trace-filters" aria-label="Фильтр журнала">
          {([
            ["all", "Все"],
            ["progress", "Ход"],
            ["model", "Модели"],
            ["knowledge", "Knowledge"],
            ["tool", "Tools"],
            ["errors", "Ошибки"],
          ] as Array<[TraceFilter, string]>).map(([value, label]) => (
            <button
              className={filter === value ? "is-active" : ""}
              type="button"
              key={value}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <button className="trace-export" type="button" onClick={onExport} disabled={events.length === 0}>
          <Icon name="save" size={15} />trace.json
        </button>
      </div>
      {error ? <p className="trace-state trace-state--error">{error}</p> : null}
      {truncated ? <p className="trace-state trace-state--warn">Показаны первые 10 000 событий этого запуска.</p> : null}
      <div className="trace-list" role="log" aria-live="polite" aria-busy={loading}>
        {filteredEvents.length === 0 ? (
          <p className="trace-state">{loading ? "Загружаем полный журнал…" : "Событий для выбранного фильтра пока нет."}</p>
        ) : filteredEvents.map((event) => {
          const kind = eventKind(event);
          const stageName = event.stageId ? stageNames.get(event.stageId) : null;
          const target = reviewProject ? workspaceTarget(reviewProject, run, event) : null;
          return (
            <details className={`trace-entry trace-entry--${kind}`} key={event.id}>
              <summary>
                <time>{eventTime(event.createdAt)}</time>
                <span className="trace-entry__kind">{traceKindCopy[kind]}</span>
                <span className="trace-entry__message">{event.message}{target ? " · Патч и тесты" : ""}</span>
                {stageName ? <small>{stageName}</small> : null}
                <Icon name="chevron" size={14} />
              </summary>
              <div className="trace-entry__details">
                <dl>
                  <div><dt>Тип</dt><dd className="mono">{event.type}</dd></div>
                  <div><dt>Event ID</dt><dd className="mono">{event.id}</dd></div>
                  {event.nodeId ? <div><dt>Node ID</dt><dd className="mono">{event.nodeId}</dd></div> : null}
                </dl>
                {target && <ReviewButton key={JSON.stringify([target, accessRevision])} target={target} />}
                {event.data ? <pre>{JSON.stringify(event.data, null, 2)}</pre> : <p>Дополнительных данных нет.</p>}
              </div>
            </details>
          );
        })}
      </div>
    </div>
  );
}

interface InputOutputPanelProps {
  run: Run;
  sources: KnowledgeSource[];
  download: React.ReactNode;
  reportCopy: string | null;
  interim: boolean;
  fileOutput: SanitizedFileDownload | null;
}

function InputOutputPanel({ run, sources, download, reportCopy, interim, fileOutput }: InputOutputPanelProps) {
  const stopped = run.status === "failed" || run.status === "cancelled";
  return (
    <div className="io-panel">
      <section className="io-card">
        <div className="io-card__head"><span>Вход запуска</span><small>{run.input.length} символов</small></div>
        <pre>{run.input}</pre>
      </section>
      {run.stages.map((stage) => (
        <section className="io-card" key={stage.id}>
          <div className="io-card__head">
            <span>{stage.position + 1}. {stage.agent.name} · output</span>
            <small>{stage.output ? `${stage.output.length} символов` : stageLabel(stage.status, stopped)}</small>
          </div>
          {stage.output ? <KnowledgeLinkedOutput runId={run.id} text={stage.output} sources={sourcesThrough(run, stage.position, sources)} />
            : <p>{stopped || stage.status === "completed" ? "Ответа нет." : "Результат этапа ещё не сформирован."}</p>}
          <KnowledgeSources runId={run.id} sources={sources.filter(source => source.stageId === stage.id)} stages={run.stages}
            history={stage.status !== "completed" || stage.attempt > 1} />
        </section>
      ))}
      {download && <div className="io-download">
        <div>
          <strong>{fileOutput ? "Очищенные файлы" : interim ? "Промежуточный ответ" : reportCopy ? "Копия ответа" : "Финальный результат"}</strong>
          <small>{fileOutput ? (fileOutput.artifact ? `Очищенные файлы в исходных форматах: ${fileOutput.fileCount}.`
            : stopped ? "Итог не создан." : "Очищенные файлы появятся после согласования.")
            : interim ? "Сохранён ответ завершённого этапа." : reportCopy
              ? reportCopy
              : "Доступен как Markdown-файл независимо от выбранного хранилища."}</small>
        </div>
        {download}
      </div>}
    </div>
  );
}

interface ArtifactsPanelProps {
  unavailableId: string | null;
  run: Run;
  artifacts: Artifact[];
  downloadingId: string | null;
  error: string | null;
  onDownload: (artifact: Artifact) => void;
}

function ArtifactsPanel({ run, artifacts, unavailableId, downloadingId, error, onDownload }: ArtifactsPanelProps) {
  return (
    <div className="artifacts-panel">
      <div className="artifact-destination">
        <Icon name={run.resultDestination === "artifacts" ? "save" : "list"} size={21} />
        <span>
          <strong>{run.resultDestination === "artifacts" ? "Artifact Store включён" : "Результат хранится в журнале АГАТ"}</strong>
          <small className="mono">
            {run.artifactBasePath ?? "SQLite · output каждого этапа"}
          </small>
        </span>
      </div>
      {error ? <p className="trace-state trace-state--error">{error}</p> : null}
      {artifacts.length === 0 ? (
        <div className="artifact-empty">
          <Icon name="box" size={30} />
          <strong>Файловых артефактов пока нет</strong>
          <p>{run.resultDestination === "artifacts"
            ? "Файл этапа появится сразу после его завершения."
            : "Для будущего запуска выберите «Журнал + Artifact Store»; текущий output можно скачать на вкладке «Вход и результат»."}</p>
        </div>
      ) : (
        <div className="artifact-list">
          {artifacts.map((artifact) => (
            <article key={artifact.id}>
              <span className={`artifact-kind artifact-kind--${artifact.kind}`}><Icon name="box" size={18} /></span>
              <div>
                <strong>{artifact.name}</strong>
                <small>{artifact.kind} · {formatBytes(artifact.sizeBytes)} · <span className="mono">sha256:{artifact.sha256.slice(0, 12)}</span></small>
                <code>{artifact.relativePath}</code>
              </div>
              <button
                className="button button--secondary"
                type="button"
                disabled={downloadingId !== null || artifact.id === unavailableId || !isArtifactAvailable(artifact)}
                onClick={() => onDownload(artifact)}
              >
                <Icon name="save" size={15} />{artifact.id === unavailableId || !isArtifactAvailable(artifact) ? "Недоступен" : downloadingId === artifact.id ? "Скачиваем…" : "Скачать"}
              </button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}

interface EvaluationPanelProps {
  run: Run;
  trace: RunTrace | null;
  models: string[];
  busy: boolean;
  canReplayRuns: boolean;
  onReplay: (runId: string, payload: ReplayRunRequest) => Promise<void>;
}

function replayBlockReason(run: Run, canReplayRuns: boolean): string | null {
  if (run.process !== null) return "Повтор процесса из карточки запуска недоступен.";
  if (!run.stages.length || run.stages.some(stage => stage.kind !== "agent")) {
    return "Из карточки можно повторить только цепочку агентов без внешних шагов.";
  }
  if (!["completed", "failed", "cancelled"].includes(run.status)) return "Повтор доступен после завершения запуска.";
  return canReplayRuns ? null : "Для повтора нужно право запуска задач в этом проекте.";
}

function EvaluationPanel({ run, trace, models, busy, canReplayRuns, onReplay }: EvaluationPanelProps) {
  const [primaryModel, setPrimaryModel] = useState("");
  const [secondaryModel, setSecondaryModel] = useState("");
  const [compare, setCompare] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modelOptions = useMemo(() => [...new Set(models)].sort(), [models]);
  const replayBlock = replayBlockReason(run, canReplayRuns);

  useEffect(() => {
    setPrimaryModel("");
    setSecondaryModel("");
    setCompare(false);
    setError(null);
  }, [run.id]);

  async function submitReplay() {
    const agentIds = [...new Set(run.stages.map((stage) => stage.agent.id))];
    if (compare && primaryModel === secondaryModel) {
      setError("Для A/B сравнения выберите разные модели или разные режимы manifest.");
      return;
    }
    const variant = (name: string, model: string) => ({
      name,
      ...(model ? { modelOverrides: Object.fromEntries(agentIds.map((agentId) => [agentId, model])) } : {}),
    });
    const variants = [variant(primaryModel || "Manifest replay", primaryModel)];
    if (compare) variants.push(variant(secondaryModel || "Manifest replay B", secondaryModel));
    setError(null);
    try {
      await onReplay(run.id, { variants });
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось создать replay");
    }
  }

  const manifest = trace?.manifest;
  const comparison = trace?.comparison;
  const golden = trace?.goldenEvaluation;
  const migratedSnapshot = manifest?.stages.some((stage) => stage.agent.source === "migration_backfill") ?? false;
  const specialistSnapshots = manifest?.stages.flatMap((stage) => stage.agent.specialists ?? []) ?? [];

  return (
    <div className="evaluation-panel">
      <RunModelHistory run={run} manifest={manifest} />
      <div className="manifest-card">
        <div className="manifest-card__title">
          <span><Icon name="shield" size={17} /></span>
          <div><strong>Execution manifest v{manifest?.schemaVersion ?? 1}</strong><small>Prompt, runtime, model pin и решение router зафиксированы на уровне stage</small></div>
        </div>
        <dl>
          <div><dt>Trace ID</dt><dd className="mono">{run.traceId || "загружается"}</dd></div>
          <div><dt>Manifest SHA-256</dt><dd className="mono">{manifest?.manifestSha256 ?? "загружается"}</dd></div>
          <div><dt>Input SHA-256</dt><dd className="mono">{manifest?.inputSha256 ?? "загружается"}</dd></div>
        </dl>
        {specialistSnapshots.length > 0 ? (
          <p className="evaluation-note">
            Specialist snapshots · {specialistSnapshots.map((specialist) => `${specialist.name}@${specialist.definitionVersion.slice(0, 8)}`).join(" · ")}
          </p>
        ) : null}
        {migratedSnapshot ? <p className="evaluation-note evaluation-note--warn">Legacy stage был зафиксирован при миграции; snapshot мог быть создан позже исходного выполнения.</p> : null}
        <p className="evaluation-note">При повторе цепочки агентам доступны только инструменты MCP для чтения. Ответы модели и внешних источников могут измениться.</p>
      </div>

      {golden ? (
        <div className="comparison-card comparison-card--golden">
          <div className="comparison-card__header"><strong>Golden experiment · {golden.experimentName}</strong><code>{golden.experimentId.slice(0, 8)}</code></div>
          <div className="evaluation-gates">
            <span className={`evaluation-gate evaluation-gate--${golden.gates.completion}`}>Завершение · {gateCopy[golden.gates.completion]}</span>
            <span className={`evaluation-gate evaluation-gate--${golden.gates.quality}`}>Качество · {gateCopy[golden.gates.quality]}</span>
            <span className={`evaluation-gate evaluation-gate--${golden.gates.knowledge}`}>Knowledge · {gateCopy[golden.gates.knowledge]}</span>
            <span className={`evaluation-gate evaluation-gate--${golden.gates.overall}`}>Release · {gateCopy[golden.gates.overall]}</span>
          </div>
          <p className="evaluation-note">{golden.runKind === "model_judge" ? "Model judge run" : "Golden candidate"} · prompt v{golden.promptVersion} · score {golden.qualityScore ?? "N/A"}/{golden.minQualityScore} · источник {golden.qualitySource ?? "ожидает review"}.</p>
        </div>
      ) : null}

      {comparison ? (
        <div className="comparison-card">
          <div className="comparison-card__header"><strong>Группа сравнения</strong><code>{comparison.evaluationGroupId.slice(0, 8)}</code></div>
          <div className="comparison-table" role="table" aria-label="Сравнение replay">
            {comparison.runs.map((candidate) => (
              <article className={candidate.runId === run.id ? "is-current" : ""} key={candidate.runId}>
                <div><strong>{candidate.variantName}</strong><small>{candidate.status}</small></div>
                <dl>
                  <div><dt>Latency</dt><dd>{formatDuration(candidate.wallDurationMs)}</dd></div>
                  <div><dt>Tokens in/out</dt><dd>{candidate.inputTokens ?? "—"} / {candidate.outputTokens ?? "—"}</dd></div>
                  <div><dt>Model / tools</dt><dd>{candidate.modelCalls} / {candidate.toolCalls}</dd></div>
                  <div><dt>Output</dt><dd>{candidate.outputCharacters} симв.</dd></div>
                </dl>
                {candidate.gates ? (
                  <div className="evaluation-gates">
                    {([
                      ["completion", "Завершение"],
                      ["latency", "Latency ≤ 1.25×"],
                      ["tokenBudget", "Tokens ≤ 1.25×"],
                      ["quality", "Качество"],
                    ] as const).map(([key, label]) => (
                      <span className={`evaluation-gate evaluation-gate--${candidate.gates![key]}`} key={key}>
                        {label} · {gateCopy[candidate.gates![key]]}
                      </span>
                    ))}
                  </div>
                ) : <span className="evaluation-baseline">BASELINE</span>}
              </article>
            ))}
          </div>
          <p className="evaluation-note">Ad-hoc replay сравнивает latency/tokens. Для quality gate создайте versioned golden experiment — длина ответа не подменяет качество.</p>
        </div>
      ) : null}

      <div className="replay-card">
        <div><strong>Replay / A/B</strong><small>Новый запуск получит точный input и immutable agent snapshots.</small></div>
        {!replayBlock ? (
          <div className="replay-form">
            <label><span>Версия A</span><select value={primaryModel} onChange={(event) => setPrimaryModel(event.target.value)}>
              <option value="">Модели из manifest</option>
              {modelOptions.map((model: string) => <option value={model} key={model}>{model}</option>)}
            </select></label>
            <label className="replay-compare"><input type="checkbox" checked={compare} onChange={(event) => setCompare(event.target.checked)} /><span>A/B: добавить версию B</span></label>
            {compare ? <label><span>Версия B</span><select value={secondaryModel} onChange={(event) => setSecondaryModel(event.target.value)}>
              <option value="">Модели из manifest</option>
              {modelOptions.map((model: string) => <option value={model} key={model}>{model}</option>)}
            </select></label> : null}
            {error ? <p className="trace-state trace-state--error">{error}</p> : null}
            <button className="button button--primary" type="button" disabled={busy} onClick={() => void submitReplay()}>
              <Icon name="play" size={15} />{busy ? "Создаём…" : compare ? "Запустить A/B" : "Запустить replay"}
            </button>
          </div>
        ) : (
          <p className="evaluation-note evaluation-note--warn">
            {replayBlock}
          </p>
        )}
      </div>
    </div>
  );
}

const RunSubscription = lazy(() => import("./RunSubscription"));

function SubscriptionButton({ project, run }: { project: string; run: Run }) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="button button--secondary" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="bell" size={17} />Уведомления о запуске
    </button>
    {open && <Suspense fallback={<span role="status">Загрузка…</span>}>
      <RunSubscription project={project} runId={run.id} instanceId={run.process?.instanceId ?? null}
        name={run.name} onClose={() => setOpen(false)} />
    </Suspense>}
  </>;
}

interface RunDetailProps {
  visible: boolean;
  subscriptionsEnabled?: boolean;
  collections: KnowledgeCollection[];
  canManageSources: boolean;
  canOpenProcesses: boolean;
  mcpEnabled: boolean;
  projectId?: string;
  staleMessage?: string | undefined;
  onRefresh?: () => void;
  usageEnabled?: boolean;
  canPrepareEval?: boolean;
  canReviewWorkspace?: boolean;
  canSaveReportFacts?: boolean;
  onReportRun?: (runId: string) => Promise<void>;
  run: Run | null;
  events: AgatEvent[];
  schedulerMode: SchedulerMode;
  approval: Approval | null;
  busy: boolean;
  canManageScheduler: boolean;
  canDecideApproval: boolean;
  canReplayRuns: boolean;
  canCancelRuns: boolean;
  onBack: () => void;
  onCancel: (runId: string) => Promise<void>;
  onSchedulerChange: (mode: SchedulerMode) => void;
  onApproval: (approval: Approval, decision: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
  models: string[];
  onReplay: (runId: string, payload: ReplayRunRequest) => Promise<void>;
}

// Mounted inside the same suspense boundary as the selected report. A
// background refresh or a failed formatted view is not an opening.
function ReportOpening({ artifactId, project }: { artifactId: string; project: string }) {
  useEffect(() => {
    if (activeProjectId() !== project) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    void api.reportUsageOpen(artifactId, controller.signal).catch(() => {}).finally(() => clearTimeout(timer));
  }, [artifactId, project]);
  return null;
}

export function RunDetail({
  visible,
  subscriptionsEnabled,
  canReviewWorkspace,
  collections,
  canManageSources,
  canOpenProcesses,
  mcpEnabled,
  projectId = "default",
  staleMessage,
  onRefresh,
  usageEnabled,
  canPrepareEval = false,
  canSaveReportFacts,
  onReportRun,
  run,
  events,
  schedulerMode,
  approval,
  busy,
  canManageScheduler,
  canDecideApproval,
  canReplayRuns,
  canCancelRuns,
  onBack,
  onCancel,
  onSchedulerChange,
  onApproval,
  models,
  onReplay,
}: RunDetailProps) {
  const [activeTab, setActiveTab] = useState<DetailTab>("trace");
  const [technicalOpen, setTechnicalOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadedTrace, setTrace] = useState<{ key: string; value: RunTrace } | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), copyState === "done" ? 2500 : 7000);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const [outputView, setOutputView] = useState<"source" | "formatted">("source");
  const [opened, setOpened] = useState<{ project: string; run: string; stage: string; attempt: number } | null>(null);
  const [officeFiles, setOfficeFiles] = useState<{ runId: string; artifacts: Artifact[]; error: string | null } | null>(null);
  const approvalRegion = useRef<HTMLDivElement>(null);
  const downloadRequest = useRef<AbortController | null>(null);
  const [unavailableId, setUnavailableId] = useState<string | null>(null);
  const [officeRetry, setOfficeRetry] = useState(0);
  const runId = run?.id ?? null;
  const runUpdatedAt = run?.updatedAt ?? null;
  const eventRevision = events.filter(event => event.runId === runId).at(-1)?.id ?? 0;
  const officeEligible = run?.status === "completed";
  const [accessRevision, setAccessRevision] = useState(0);
  const control = useProcessIntent(run, projectId, visible && canCancelRuns, accessRevision, events);
  const useIntentCancel = Boolean(control.view?.progress && !control.problem);
  const interactive = control.problem || staleMessage ? null : intentStatus(control.view);
  useEffect(() => subscribeToAdminTokenRequests((_, supplied) => {
    if (supplied) setAccessRevision(value => value + 1);
  }), []);
  // A background fetch may require legacy credentials. Consume the user's request
  // to open a prompt only once, on the intended resource in the current run.
  const detailsKey = runDetailsKey(projectId, run);
  const selectedTraceId = run?.traceId;
  const requestedFiles = useRef<string | null>(null);
  const requestedTrace = useRef<string | null>(null);
  useLayoutEffect(() => {
    setDownloadingId(null);
    setDownloadError(null);
    return () => {
      downloadRequest.current?.abort();
      downloadRequest.current = null;
    };
  }, [projectId, runId, visible]);
  useEffect(() => {
    if (!runId || !officeEligible) return;
    const controller = new AbortController();
    const promptForToken = requestedFiles.current === detailsKey;
    requestedFiles.current = null;
    void api.runArtifacts(runId, controller.signal, promptForToken).then(value => {
      if (!controller.signal.aborted) setOfficeFiles({ runId, artifacts: value.artifacts, error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setOfficeFiles({ runId, artifacts: [], error: error instanceof Error ? error.message : "Не удалось загрузить файлы отчёта" });
    });
    return () => controller.abort();
  }, [runId, runUpdatedAt, officeEligible, officeRetry, detailsKey, accessRevision]);
  // A linked run can outlive every sanitization event in the recent overview.
  const requiresFileArtifact = run?.stages.some(stage => stage.kind === "data_sanitization")
    || Boolean(runId && sanitizedFileDownload([], events.filter(event => event.runId === runId)));
  // A failure or requeue may be older than the overview's last 80 events.
  const stoppedStage = run && attemptedStage(run);
  const stoppedUndo = run && failedCompensation(run);
  const missingFailure = Boolean(run && ((stoppedStage && !failureEvent(run, stoppedStage, events))
    || (stoppedUndo && !failureEvent(run, stoppedUndo, events))));
  const [sourceState, setSourceState] = useState<{ runId: string; sources: KnowledgeSource[]; error: string | null } | null>(null);
  const [sourceLoading, setSourceLoading] = useState(true);
  const [sourceRetry, setSourceRetry] = useState(0);
  useEffect(() => {
    if (!runId) return;
    const controller = new AbortController();
    setSourceLoading(true);
    void api.runKnowledgeSources(runId, controller.signal).then(({ sources }) => {
      if (!controller.signal.aborted) setSourceState({ runId, sources, error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setSourceState({ runId, sources: [], error: error instanceof Error ? error.message : "Не удалось загрузить источники" });
    }).finally(() => { if (!controller.signal.aborted) setSourceLoading(false); });
    return () => controller.abort();
  }, [runId, runUpdatedAt, sourceRetry]);

  useEffect(() => {
    setCopyState("idle");
    setActiveTab("trace");
    setTechnicalOpen(false);
    setConfirmCancel(false);
    setActionError(null);
    setTrace(null);
    setTraceError(null);
    setDownloadError(null);
    setOutputView("source");
    setOpened(null);
  }, [runId, projectId]);

  useEffect(() => {
    if (!runId || (!technicalOpen && !requiresFileArtifact && !missingFailure)) {
      setTraceLoading(false);
      return;
    }
    const controller = new AbortController();
    setTraceLoading(true);
    const promptForToken = requestedTrace.current === detailsKey;
    requestedTrace.current = null;
    api.runTrace(runId, controller.signal, promptForToken)
      .then((next) => {
        if (controller.signal.aborted || activeProjectId() !== projectId) return;
        if (runDetailsKey(projectId, next.run) !== detailsKey || (selectedTraceId && next.run.traceId !== selectedTraceId)) {
          throw new Error("Журнал относится к другому запуску или версии процесса. Обновите данные.");
        }
        setTrace({ key: detailsKey, value: next });
        setTraceError(null);
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted || (requestError instanceof DOMException && requestError.name === "AbortError")) return;
        setTraceError(requestError instanceof Error ? requestError.message : "Не удалось загрузить полный журнал");
      })
      .finally(() => {
        if (!controller.signal.aborted) setTraceLoading(false);
      });
    return () => controller.abort();
  }, [eventRevision, runId, projectId, runUpdatedAt, technicalOpen, officeRetry, requiresFileArtifact, missingFailure, detailsKey, selectedTraceId, accessRevision]);

  const sameRun = loadedTrace?.key === detailsKey &&
    (!selectedTraceId || loadedTrace.value.run.traceId === selectedTraceId) ? loadedTrace.value : null;
  const trace = run && sameRun && (sameRun.run.updatedAt > run.updatedAt
    || (sameRun.run.updatedAt === run.updatedAt && sameRun.run.status === run.status)) ? sameRun : null;
  // An older replica may omit the result in the trace during a rolling update.
  const resultRun = run?.status === "completed" && run.process?.result ? run : trace?.run ?? run;
  const processResult = useProcessResult(resultRun, projectId, visible);
  if (!run) {
    return <section className="run-detail empty-state" id="active-run">Выберите запуск, чтобы увидеть цепочку агентов.</section>;
  }
  const detailedRun = trace?.run ?? run;
  const reportFiles = officeFiles?.runId === run.id ? officeFiles.artifacts.filter(artifact => isReportSource(artifact, run.id)) : [];
  const reportArtifact = [...reportFiles].sort((a, b) => (detailedRun.stages.find(stage => stage.id === a.stageId)?.position ?? 0)
    - (detailedRun.stages.find(stage => stage.id === b.stageId)?.position ?? 0)).at(-1);
  const reportAvailable = reportArtifact && reportArtifact.id !== unavailableId && isArtifactAvailable(reportArtifact);
  const sources = sourceState?.runId === run.id ? sourceState.sources : [];
  const sourcesReady = sourceState?.runId === run.id && !sourceState.error && !sourceLoading && (!requiresFileArtifact || !!trace);
  const fallbackEvents = events.filter((event) => event.runId === run.id);
  const traceEvents = trace?.run.id === run.id ? trace.events : fallbackEvents;
  const fileOutput = sanitizedFileDownload(trace?.artifacts ?? (officeFiles?.runId === run.id ? officeFiles.artifacts : []), traceEvents);
  const sanitationNotices = sanitizationWarnings(traceEvents);
  const detailTabs: readonly TabDefinition<DetailTab>[] = [
    { id: "trace", label: <><Icon name="terminal" size={15} />Ход и логи <span>{traceEvents.length}</span></> },
    { id: "io", label: <><Icon name="list" size={15} />Вход и результат</> },
    { id: "artifacts", label: <><Icon name="box" size={15} />Артефакты <span>{trace?.artifacts.length ?? 0}</span></> },
    { id: "evaluation", label: <><Icon name="repeat" size={15} />Повторы и оценка <span>{trace?.comparison?.runs.length ?? 0}</span></> },
  ];
  const relevantApproval = detailedRun.process ? pendingRunApproval(detailedRun, approval)
    : approval?.runId === run.id ? approval : null;
  const current = activeRunStage(detailedRun, relevantApproval);
  const relevantApprovalItem = relevantApproval
    ? buildApprovalInboxItems({
      approvals: [relevantApproval],
      runs: [detailedRun],
      events,
      generatedAt: detailedRun.updatedAt,
    })[0] ?? null
    : null;
  const draft = unsavedReport(detailedRun);
  const completedChain = detailedRun.status === "completed" && !detailedRun.process;
  const saved = draft || processResult ? undefined : completedChain ? detailedRun.stages.at(-1)
    : [...detailedRun.stages].reverse().find(stage => stage.status === "completed" && stage.output);
  const answer = draft ? null : processResult ? processResult.text : saved?.status === "completed" ? saved.output : null;
  const result = answer?.trim() ? answer : null;
  const awaitingResult = !!processResult && processResult.text === undefined && !draft;
  const emptyFinal = (completedChain || !!processResult) && !awaitingResult && !result && !fileOutput && !draft;
  const interim = Boolean(result && !fileOutput && detailedRun.status !== "completed");
  const resultStage = usageEnabled && result && detailedRun.status === "completed" ? saved?.id : undefined;
  // Match the coordinator's result.md boundary. Original excerpts stay in
  // the technical history and must not undo a successful sanitization.
  const sanitized = [run, detailedRun].some(item => item.stages.some(
    stage => stage.kind === "data_sanitization" && stage.status === "completed",
  ));
  const outputSources = sanitized ? [] : processResult ? sourcesThrough(detailedRun, Infinity, sources)
    : saved ? sourcesThrough(detailedRun, saved.position, sources) : [];
  const reportCopy = !fileOutput && !interim && Boolean(result && reportArtifact && saved?.id === reportArtifact.stageId);
  const storedOutput = !fileOutput && !interim && saved?.kind === "artifact";
  const checkingArtifact = storedOutput && officeFiles?.runId !== run.id;
  const useCopyLabel = reportCopy || checkingArtifact || (storedOutput && Boolean(officeFiles?.error));
  const copyInfo = useCopyLabel
    ? (outputSources.length ? "К тексту добавлен список найденных фрагментов. " : "Текст ответа из запуска. ")
      + (reportAvailable ? "Файл для решения скачайте в разделе «Результат»." : "Подлинность файла по этой копии проверить нельзя.")
    : null;
  const download = !draft && (fileOutput || result) ? (
    <button className="button button--secondary" type="button"
      disabled={fileOutput ? !fileOutput.artifact || downloadingId !== null || !isArtifactAvailable(fileOutput.artifact) : !sourcesReady || traceLoading}
      onClick={() => {
        if (fileOutput?.artifact) void downloadArtifact(fileOutput.artifact);
        else if (!fileOutput && result) triggerDownload(new Blob([knowledgeReport(result, outputSources, window.location.href, useCopyLabel)],
          { type: "text/markdown;charset=utf-8" }), interim ? "stage-output.md" : "result.md");
      }}>
      <Icon name="save" size={16} />{fileOutput ? (fileOutput.fileCount > 1 ? "Скачать ZIP" : "Скачать очищенный файл")
        : interim ? "Скачать ответ этапа" : useCopyLabel ? (outputSources.length ? "Скачать копию с источниками" : "Скачать копию ответа") : "Скачать"}
    </button>
  ) : null;
  const markOpening = resultStage && reportArtifact?.stageId === resultStage && opened?.project === projectId
    && opened.run === runId && opened.stage === resultStage
    ? <ReportOpening key={opened.attempt} artifactId={reportArtifact.id} project={projectId} /> : null;
  function selectOutput(view: "source" | "formatted") {
    setOpened(last => resultStage && runId ? { project: projectId, run: runId, stage: resultStage, attempt: (last?.attempt ?? 0) + 1 } : null);
    setOutputView(view);
  }
  const reportNotice = draft && (detailedRun.status === "waiting_approval" ? "Отчёт ожидает согласования."
    : detailedRun.status === "failed" || detailedRun.status === "cancelled" ? "Итоговый отчёт не создан."
    : "Отчёт готовится.");
  const completedStages = detailedRun.stages.filter((stage) => stage.status === "completed").length;
  const terminal = ["completed", "failed", "cancelled"].includes(detailedRun.status);
  const cancellable = ["queued", "running", "waiting_approval", "waiting_external"].includes(detailedRun.status);
  // Old coordinators could mark interrupted siblings as failed. Prefer the
  // stage with a matching failure, even when a sibling comes first.
  const confirmed = detailedRun.status === "failed" ? detailedRun.stages.find(stage =>
    stage.status === "failed" && stage.kind !== "compensation"
    && (failureEvent(detailedRun, stage, traceEvents) || failureEvent(detailedRun, stage, fallbackEvents))) : undefined;
  const issueStage = confirmed ?? attemptedStage(detailedRun);
  const terminalStage = detailedRun.status === "failed"
    ? issueStage ?? detailedRun.stages.find((stage) => stage.status === "failed")
    : detailedRun.status === "cancelled"
      ? detailedRun.stages.find((stage) => stage.status === "cancelled")
      : lastCompletedStage(detailedRun.stages);
  const replayBlock = replayBlockReason(detailedRun, canReplayRuns);
  const issue = failureEvent(detailedRun, issueStage, traceEvents) ?? failureEvent(detailedRun, issueStage, fallbackEvents);
  const issueDescription = explainFailure(issueStage, issue);
  const guidance = issueDescription && detailedRun.process && issueStage && !terminal && current?.id !== issueStage.id
    ? `Этап «${stageTitleWithAgent(issueStage)}». ${issueDescription}` : issueDescription;
  const undoStage = failedCompensation(detailedRun);
  const undoGuidance = explainFailure(undoStage, failureEvent(detailedRun, undoStage, traceEvents)
    ?? failureEvent(detailedRun, undoStage, fallbackEvents));
  const latestError = (draft && reportRejection(traceEvents, draft.reviewer.id))
    ?? guidance
    ?? issue?.message
    ?? [...traceEvents].reverse().find(event => event.level === "error" && event.type !== "stage.retrying"
      && (!terminalStage || event.stageId === terminalStage.id || event.stageId === null))?.message
    ?? (draft ? "Откройте ход запуска для проверки причины остановки." : detailedRun.stages.find((stage) => stage.status === "failed")?.output)
    ?? null;
  // A document can exhaust its retries after the process joined the queue.
  // Use the current project snapshot rather than the start-time preflight.
  const failedSource = detailedRun.process
    && (detailedRun.status === "queued" || detailedRun.status === "running")
    && detailedRun.stages.some(stage => stage.status === "queued" && stage.kind === "agent")
    && !detailedRun.stages.some(stage => stage.status === "running")
    ? collections.find(collection => (collection.failedDocuments ?? 0) > 0 && detailedRun.knowledgeCollectionIds.includes(collection.id))
    : undefined;
  const wait = !staleMessage && run.status === detailedRun.status
    ? explainQueue(run, current) : null;
  const authorizationLost = detailedRun.status === "cancelled" && detailedRun.stopReason === "authorization_lost";
  const stateDescription = authorizationLost
    ? "Полномочия на выполнение этого запуска больше не действуют. Обратитесь к администратору проекта."
      + (!replayBlock ? " При повторе будет создан новый запуск от вашего имени." : "")
    : failedSource
    ? "Подготовка документов завершилась ошибкой. Проверьте выбранные коллекции."
    : wait ? [guidance, wait].filter(Boolean).join(" ")
    : detailedRun.status === "queued" || (detailedRun.status === "running" && current?.status === "queued"
      && !detailedRun.stages.some(stage => stage.status === "running"))
      ? guidance ?? "Запуск в очереди. Статус обновится автоматически."
    : detailedRun.status === "running"
      ? guidance ?? (current?.kind === "http" ? "Выполняется HTTP-запрос. Статус обновится автоматически." : "Агент выполняет задачу. Статус обновится автоматически.")
      : detailedRun.status === "waiting_approval"
        ? "Для продолжения требуется решение оператора."
        : detailedRun.status === "waiting_external"
          ? "Процесс продолжится после получения ожидаемого события."
          : detailedRun.status === "compensating"
            ? guidance ?? "Выполняются обратные операции. Проверьте их результат после завершения."
            : detailedRun.status === "completed"
              ? awaitingResult ? (processResult.failed ? "Не удалось получить итог процесса." : "Загружаем итог процесса…")
                : emptyFinal ? "Последний этап завершён без ответа." : "Этапы завершены. Проверьте результат и источники перед использованием."
              : detailedRun.status === "failed"
                ? guidance ?? "Проверьте ошибку и технические детали перед повтором."
                : undoGuidance ?? "Выполнение остановлено; завершённые данные сохранены.";
  const stageTitle = detailedRun.status === "failed" ? "Сбой на этапе" : terminal ? "Последний этап" : "Текущий этап";
  const displayedStage = terminal ? terminalStage : current;
  const stageName = displayedStage ? stageTitleWithAgent(displayedStage) : terminal ? "—" : "Планировщик";
  const request = detailedRun.process && relevantApprovalItem && !staleMessage ? relevantApproval : null;
  const requestStage = request && detailedRun.stages.find(stage => stage.id === request.stageId);
  const requestBranch = requestStage && requestStage.id !== current?.id ? `Этап «${stageTitleWithAgent(requestStage)}». ` : "";
  const requestText = request ? requestBranch + approvalGuidance(request, canDecideApproval) : null;
  const statusIcon = detailedRun.status === "completed"
    ? "check"
    : detailedRun.status === "failed" || detailedRun.status === "waiting_approval"
      ? "warning"
      : detailedRun.status === "cancelled"
        ? "close"
        : "play";

  function exportTrace() {
    const payload = trace ?? {
      run: detailedRun,
      events: traceEvents,
      artifacts: [],
      truncated: false,
      tracePolicy: { rawReasoningStored: false },
    };
    triggerDownload(
      new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" }),
      `trace-${detailedRun.id}.json`,
    );
  }

  async function downloadArtifact(artifact: Artifact) {
    if (!visible || downloadRequest.current || !isArtifactAvailable(artifact) || activeProjectId() !== projectId) return;
    const request = new AbortController();
    downloadRequest.current = request;
    const stale = () => request.signal.aborted || activeProjectId() !== projectId;
    setDownloadingId(artifact.id);
    setDownloadError(null);
    try {
      const blob = await api.downloadArtifact(artifact.id, request.signal);
      const file = isReportSource(artifact, detailedRun.id) || artifact.kind === "business_report_export"
        ? await verifyReportBytes(artifact, blob) : blob;
      if (!stale()) triggerDownload(file, artifact.name);
    } catch (requestError) {
      if (!stale()) setDownloadError(requestError instanceof Error ? requestError.message : "Не удалось скачать артефакт");
    } finally {
      if (!request.signal.aborted) {
        downloadRequest.current = null;
        setDownloadingId(null);
      }
    }
  }

  async function repeatRun() {
    setActionError(null);
    try {
      await onReplay(detailedRun.id, { variants: [{ name: "Manifest replay" }] });
    } catch (requestError) {
      setActionError(requestError instanceof Error ? requestError.message : "Не удалось повторить запуск");
    }
  }

  async function cancelSelectedRun() {
    setActionError(null);
    try {
      await onCancel(detailedRun.id);
      setConfirmCancel(false);
    } catch (requestError) {
      setActionError(requestError instanceof Error ? requestError.message : "Не удалось остановить запуск");
    }
  }

  async function copyResult(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("done");
    } catch {
      setCopyState("failed");
    }
  }

  function openResult() {
    const resultPanel = document.getElementById("run-result");
    if (resultPanel) selectOutput(outputView);
    resultPanel?.scrollIntoView({ behavior: "smooth", block: "center" });
    resultPanel?.focus({ preventScroll: true });
  }

  return (
    <section className="run-detail" id="active-run" aria-labelledby="active-run-title">
      <button className="run-detail__back" type="button" onClick={onBack}>
        <Icon name="back" size={18} />Все запуски
      </button>
      {staleMessage && <div role="alert">{staleMessage} <button type="button" className="button button--secondary" onClick={onRefresh}>Повторить</button></div>}
      <div className="run-detail__header">
        <div>
          <h2 id="active-run-title">{detailedRun.name}</h2>
          {detailedRun.process && <p>Версия процесса {detailedRun.process.version}</p>}
          <p><span className="mono">{detailedRun.id}</span> · {detailedRun.completedAt ? "Завершён" : "Создан"} {formatRunDate(detailedRun.completedAt ?? detailedRun.createdAt)}</p>
        </div>
      </div>

      {detailedRun.dataPolicy ? <RequestDataSummary policy={detailedRun.dataPolicy}
        routing={[...detailedRun.stages].reverse().find(stage => stage.routing?.dataPolicy)?.routing} /> : null}

      {relevantApproval ? (
        <div className="run-primary-approval" ref={approvalRegion} role="region" tabIndex={-1} aria-label="Запрос на решение">
          <ApprovalPanel projectId={projectId}
            key={relevantApprovalItem?.id}
            item={relevantApprovalItem}
            run={detailedRun}
            sources={sources}
            events={traceEvents}
            busy={busy}
            canDecide={canDecideApproval}
            variant="compact"
            onDecision={(item, decision) => onApproval(item.approval, decision)}
          />
        </div>
      ) : null}

      <section className={`run-summary run-summary--${detailedRun.status}`} aria-label="Текущее состояние запуска">
        <div className="run-summary__state">
          <span className="run-summary__icon"><Icon name={statusIcon} size={25} /></span>
          <span role={visible && detailedRun.process && !staleMessage ? "status" : undefined} aria-atomic="true">
            <strong>{interactive?.title ?? runStatusCopy[detailedRun.status]}</strong>
            {detailedRun.process && <span className="sr-only">
              {stageTitle} — {stageName}. Завершено {completedStages} из {detailedRun.stages.length} созданных этапов.
            </span>}
            {(!requestText || detailedRun.status !== "waiting_approval") && <small>{interactive?.description ?? stateDescription}</small>}
            {requestText && <small>{requestText}</small>}
          </span>
        </div>
        <dl className="run-summary__metrics">
          <div>
            <dt>{stageTitle}</dt>
            <dd>{stageName}</dd>
          </div>
          <div>
            <dt>С момента создания</dt>
            <RunDuration key={detailedRun.id} run={detailedRun} />
          </div>
          <div>
            <dt>{detailedRun.process ? "Завершено из созданных" : "Прогресс"}</dt>
            <dd>{completedStages} из {detailedRun.stages.length}</dd>
          </div>
        </dl>
        <div className="run-summary__actions">
          {request && <button type="button" className="button button--primary" onClick={() => {
            approvalRegion.current?.focus({preventScroll: true});
            approvalRegion.current?.scrollIntoView({block: "start"});
          }}>К запросу</button>}
          {result && detailedRun.status === "completed" ? (
            <button className="button button--primary" type="button" onClick={openResult}>
              <Icon name="save" size={17} />Открыть результат
            </button>
          ) : null}
          {!replayBlock ? (
            <button className={`button ${result && detailedRun.status === "completed" ? "button--secondary" : "button--primary"}`} type="button" disabled={busy} aria-describedby={mcpEnabled ? "run-replay-policy" : undefined} onClick={() => void repeatRun()}>
              <Icon name="repeat" size={17} />{busy ? "Создаём…" : "Повторить"}
            </button>
          ) : terminal && detailedRun.process ? (
            canOpenProcesses && canReplayRuns && (
              <a className="button button--secondary" href={processExecutionLink(detailedRun.process.processId, detailedRun.process.instanceId)}>
                Открыть выполнение для повтора
              </a>
            )
          ) : terminal ? (
            <button className="button button--secondary" type="button" disabled aria-describedby="run-replay-reason">
              <Icon name="repeat" size={17} />Повторить
            </button>
          ) : null}
          {visible && subscriptionsEnabled && !detailedRun.dataPolicy && !staleMessage &&
            <SubscriptionButton key={JSON.stringify([projectId, detailedRun.id, detailedRun.process?.instanceId])}
              project={projectId} run={detailedRun} />}
          {cancellable && canCancelRuns && !useIntentCancel ? (
            <button className="button button--danger" type="button" disabled={busy} onClick={() => setConfirmCancel(true)}>
              <Icon name="close" size={17} />Остановить
            </button>
          ) : null}
        </div>
        {failedSource ? <p className="run-summary__reason" role="status">
          {canManageSources && !detailedRun.dataPolicy ? <a href={"#knowledge?collectionId=" + encodeURIComponent(failedSource.id)}>Проверить документы с ошибкой</a>
            : "Обратитесь к проектировщику или администратору."} Для переиндексации нужно освободить коллекцию.
          Сначала проверьте уже выполненные действия. {canCancelRuns
            ? "Если прервать процесс безопасно, остановите ожидающий запуск."
            : "Отмену ожидающего запуска согласуйте с оператором."}
        </p> : null}
        {!replayBlock && mcpEnabled ? (
          <p className="run-summary__reason" id="run-replay-policy">При повторе агенту доступны только инструменты MCP для чтения.</p>
        ) : null}
        {terminal && replayBlock ? (
          <p className="run-summary__reason" id="run-replay-reason">
            {detailedRun.process ? <>
              Экземпляр <code>{detailedRun.process.instanceId}</code>. {canOpenProcesses && canReplayRuns
                ? "Перед безопасным повтором сверьте выполненные действия с получателем."
                : "Для проверки и безопасного повтора передайте номер проектировщику или администратору с правом запуска."}
            </> : replayBlock}
          </p>
        ) : null}
        {confirmCancel && canCancelRuns && cancellable && !useIntentCancel ? (
          <div className="run-cancel-confirm" role="group" aria-label="Подтверждение остановки запуска">
            <p><strong>Остановить запуск?</strong><span>Уже сохранённые данные останутся доступны. Внешний сервис может завершить принятые действия.</span></p>
            <div>
              <button className="button button--secondary" type="button" disabled={busy} onClick={() => setConfirmCancel(false)}>Продолжить выполнение</button>
              <button className="button button--danger" type="button" disabled={busy} onClick={() => void cancelSelectedRun()}>{busy ? "Останавливаем…" : "Остановить"}</button>
            </div>
          </div>
        ) : null}
        {actionError ? <p className="run-action-error" role="alert">{actionError}</p> : null}
      </section>

      {control.key && (control.view || control.problem) && !terminal ? (
        <ProcessIntentPanel key={control.key} processId={run.process?.processId} view={control.view} problem={control.problem} canOpenProcesses={canOpenProcesses}
          input={control.stage?.input ?? detailedRun.input} busy={busy} refresh={control.refresh} onChange={onRefresh} />
      ) : null}

      {terminal && visible && !detailedRun.dataPolicy ? (
        <>
          {detailedRun.stages.some(stage => stage.attempt > 0 && (stage.kind === "http" || stage.kind === "compensation")) ? (
            <RunExternalActions key={"http:" + detailsKey} kind="http" projectId={projectId} run={detailedRun}
              accessRevision={accessRevision} canReconcile={canDecideApproval} />
          ) : null}
          <RunExternalActions key={"mcp:" + detailsKey} kind="mcp" projectId={projectId} run={detailedRun}
            accessRevision={accessRevision} canReconcile={canDecideApproval} />
        </>
      ) : null}

      <section className={`run-result${latestError && detailedRun.status === "failed" ? " run-result--error" : ""}`} id="run-result" tabIndex={-1} aria-labelledby="run-result-title">
        <header>
          <div>
            <h3 id="run-result-title">{detailedRun.status === "failed" ? "Ошибка" : interim ? "Промежуточный ответ" : "Результат"}</h3>
            <p>{reportNotice ?? (processResult ? (emptyFinal ? "Итог процесса пуст." : "Итог процесса после объединения ветвей.")
              : emptyFinal ? "Последний этап завершён без ответа." : terminal && detailedRun.status !== "completed"
              ? (result ? "Сохранён ответ предыдущего этапа. Итог не создан." : "Итог не создан.")
              : result ? "Последний сохранённый ответ" : "Появится после завершения первого этапа")}</p>
          </div>
            <div className="run-result__actions">
              {result && !fileOutput && <button className="button button--secondary" type="button" onClick={() => void copyResult(result)}>
                <Icon name={copyState === "done" ? "check" : "copy"} size={16} />
                <span aria-live="polite">{copyState === "done" ? "Скопировано" : "Скопировать"}</span>
              </button>}
              {!reportCopy && !checkingArtifact ? download : null}
            </div>
        </header>
        {copyState === "failed" && <p className="run-result__error" role="alert">Браузер запретил копирование. Выделите текст вручную или скачайте результат.</p>}
        {awaitingResult && processResult.failed && <p role="alert">
          Не удалось загрузить итог процесса. Ответы отдельных этапов доступны в журнале.{" "}
          <button className="button button--secondary" type="button" onClick={processResult.retry}>Повторить загрузку результата</button>
        </p>}
        {latestError && detailedRun.status === "failed" ? <p className="run-result__error" role="alert">{latestError}</p> : null}
        {undoGuidance ? <p className="run-result__error" role="alert">{undoGuidance}</p> : null}
        {downloadError ? <p className="run-result__error" role="alert">{downloadError}</p> : null}
        {requiresFileArtifact && traceError && !trace && <p role="alert">Не удалось проверить выходные файлы. <button type="button" onClick={() => { requestedTrace.current = detailsKey; setOfficeRetry(n => n + 1); }}>Повторить проверку</button></p>}
        {sanitationNotices.length ? <div className="run-result__notice" role="note">{sanitationNotices.map(notice => <p key={notice}>{notice}</p>)}</div> : null}
        {visible && reportAvailable ? <ReportExports key={JSON.stringify([projectId, reportArtifact.id, reportArtifact.sha256])}
          source={reportArtifact} projectId={projectId} onExport={() => setOfficeRetry(value => value + 1)} save={triggerDownload} /> : officeEligible && officeFiles?.runId === run.id && officeFiles.error ? <p role="alert">Не удалось загрузить форматы отчёта. <button className="button button--secondary" type="button" onClick={() => { requestedFiles.current = detailsKey; setOfficeRetry(value => value + 1); }}>Повторить загрузку файлов</button></p> : null}
        {reportArtifact && !reportAvailable ? <p role="status">Файл отчёта недоступен. Скачивание и экспорт отключены.</p> : null}
        {reportArtifact ? <ReportDecisionBoundary key={`${projectId}:${reportArtifact.id}:${reportArtifact.sha256}`}><Suspense fallback={<p role="status">Загружаем действия с отчётом…</p>}>
          <ReportDecisionPanel visible={visible} onSourceState={setUnavailableId} canSaveReportFacts={canSaveReportFacts} onReportRun={onReportRun} artifact={reportArtifact} projectId={projectId} canPrepareEval={canPrepareEval} canReview={canDecideApproval} onDownloadSource={async signal => {
            if (activeProjectId() !== projectId) return;
            const file = await verifyReportBytes(reportArtifact, await api.downloadArtifact(reportArtifact.id, signal));
            if (!signal.aborted && activeProjectId() === projectId) triggerDownload(file, reportArtifact.name);
          }} />
        </Suspense></ReportDecisionBoundary> : null}
        {result ? <>
          <div className="run-result__view" role="group" aria-label="Представление результата">
            <button className="button button--secondary" type="button" aria-pressed={outputView === "source"} onClick={() => selectOutput("source")}>Исходный текст</button>
            <button className="button button--secondary" type="button" aria-pressed={outputView === "formatted"} onClick={() => selectOutput("formatted")}>Форматированный</button>
          </div>
          {outputView === "formatted" ? <ReportFormatBoundary key={run.id} text={result} sources={outputSources}>
            <Suspense fallback={<p role="status">Готовим форматированный результат…</p>}>
              <ReportMarkdown runId={run.id} text={result} sources={outputSources} />
              {markOpening}
            </Suspense>
          </ReportFormatBoundary> : <><KnowledgeLinkedOutput runId={run.id} text={result} sources={outputSources} />{markOpening}</>}
        </> : draft || awaitingResult || emptyFinal || (terminal && detailedRun.status !== "completed") ? null : <div className="run-result__empty"><Icon name="box" size={25} /><span>Результат пока не сформирован.</span></div>}
        {sourceLoading ? <p role="status">Загружаем источники…</p> : null}
        {sourceState?.runId === run.id && sourceState.error ? <p role="alert">Источники недоступны: {sourceState.error} <button type="button" onClick={() => setSourceRetry((value) => value + 1)}>Повторить загрузку источников</button></p> : null}
        {sanitized && sources.length > 0
          ? <p>После очистки исходные фрагменты доступны отдельно в технических деталях на вкладке «Вход и результат».</p>
          : <KnowledgeSources runId={run.id} sources={sources} stages={detailedRun.stages}
              history={detailedRun.status !== "completed" || detailedRun.stages.some(stage => stage.attempt > 1)} />}
      </section>

      <ol className="stage-rail" aria-label="Этапы запуска">
        {detailedRun.stages.map((stage) => (
          <li className={`stage stage--${stage.status}`} key={stage.id}>
            <span className="stage__marker">
              {stage.status === "completed" ? <Icon name="check" size={17} /> : <span />}
            </span>
            <div className="stage__copy">
              <strong>{stageTitleWithAgent(stage)}</strong>
              <span>{stageLabel(stage.status, terminal)}</span>
            </div>
          </li>
        ))}
      </ol>

      <details
        className="run-technical"
        open={technicalOpen}
        onToggle={(event) => {
          requestedTrace.current = event.currentTarget.open ? detailsKey : null;
          setTechnicalOpen(event.currentTarget.open);
        }}
      >
        <summary>
          <span className="run-technical__icon"><Icon name="terminal" size={18} /></span>
          <span><strong>Технические детали</strong><small>Трассировка, входы, артефакты и политика</small></span>
          <Icon name="chevron" size={17} />
        </summary>
        <p className="run-technical__id">ID запуска <code>{detailedRun.id}</code></p>
        <div className={`detail-grid detail-grid--trace${canManageScheduler ? "" : " detail-grid--single"}`}>
          <div className="run-workspace">
            <AccessibleTabList
              activeTab={activeTab}
              ariaLabel="Технические детали запуска"
              className="run-tabs"
              idPrefix="run-detail"
              tabs={detailTabs}
              onChange={setActiveTab}
            />
            <TabPanel active={activeTab === "trace"} idPrefix="run-detail" tabId="trace">
              <DecisionObservations observations={trace?.run.id === run.id ? trace.decisionObservations ?? [] : []} stages={detailedRun.stages} />
              <TraceTimeline
                reviewProject={visible && technicalOpen && activeTab === "trace" && canReviewWorkspace && !staleMessage && !traceError
                  ? projectId : null}
                accessRevision={accessRevision}
                run={detailedRun}
                events={traceEvents}
                loading={traceLoading}
                error={traceError}
                truncated={trace?.truncated ?? false}
                onExport={exportTrace}
              />
            </TabPanel>
            <TabPanel active={activeTab === "io"} idPrefix="run-detail" tabId="io"><InputOutputPanel run={detailedRun} sources={sources} fileOutput={fileOutput} download={download} reportCopy={copyInfo} interim={interim} /></TabPanel>
            <TabPanel active={activeTab === "artifacts"} idPrefix="run-detail" tabId="artifacts">
              <ArtifactsPanel
                run={detailedRun}
                artifacts={trace?.artifacts ?? []}
                unavailableId={reportArtifact && !reportAvailable ? reportArtifact.id : null}
                downloadingId={downloadingId}
                error={downloadError}
                onDownload={(artifact) => void downloadArtifact(artifact)}
              />
            </TabPanel>
            <TabPanel active={activeTab === "evaluation"} idPrefix="run-detail" tabId="evaluation">
              <EvaluationPanel
                run={detailedRun}
                trace={trace}
                models={models}
                busy={busy}
                canReplayRuns={canReplayRuns}
                onReplay={onReplay}
              />
            </TabPanel>
          </div>
          {canManageScheduler ? (
            <div className="detail-side">
              <PolicyControl value={schedulerMode} disabled={busy} onChange={onSchedulerChange} />
            </div>
          ) : null}
        </div>
      </details>
    </section>
  );
}
