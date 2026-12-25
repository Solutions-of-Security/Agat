import { useMemo, useRef } from "react";

import { ReportPublication } from "./ReportPublication";
import { agentAvailability, defaultAgent } from "../agentAvailability";
import { approvalIdentity } from "../approvalInbox";
import { canAccessView, type workspaceCapabilities } from "../navigation";
import { quickRunRequest, type RunPreset } from "../newRunFlow";
import type { Agent, AgatRole, CreateRunRequest, Overview, Run, RunStatus, ViewId } from "../types";
import { Icon, type IconName } from "./Icon";

const statusCopy: Record<RunStatus, string> = {
  queued: "В очереди",
  running: "В работе",
  waiting_approval: "Ждёт решения",
  waiting_external: "Ждёт события",
  compensating: "Компенсация",
  completed: "Завершён",
  failed: "Ошибка",
  cancelled: "Отменён",
};

const clock = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" });

function shortTime(value: string) {
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString() ? clock.format(date) : day.format(date);
}

function agentIcon(id: string): IconName {
  if (id === "analyst") return "analytics";
  if (id === "editor") return "pencil";
  return "bot";
}

interface OverviewPageProps {
  overview: Overview;
  roles: AgatRole[];
  access: ReturnType<typeof workspaceCapabilities>;
  busy: boolean;
  error: string | null;
  draft: RunPreset;
  onDraft: (draft: RunPreset) => void;
  onCreateRun: (request: CreateRunRequest) => void;
  onConfigure: (preset: RunPreset) => void;
  onNavigate: (view: ViewId) => void;
  onOpenRun: (runId: string) => void;
  onOpenApproval: (runId: string, approvalId: string) => void;
}

function RecentRun({ run, onOpen }: { run: Run; onOpen: () => void }) {
  const agents = run.stages.map((stage) => stage.agent.name).join(" → ");
  const icon = run.process
    ? "workflow"
    : run.stages.length > 1
      ? "layers"
      : run.stages[0]?.agent.id === "analyst"
        ? "analytics"
        : "document";
  return (
    <button className={`recent-run recent-run--${run.status}`} type="button" onClick={onOpen}>
      <span className="task-symbol">
        <Icon name={icon} size={21} />
      </span>
      <span className="task-copy">
        <strong title={run.name}>{run.name}</strong>
        <small>{run.process?.name ?? (agents || "Нет этапов")}</small>
      </span>
      <span className="recent-run__state">{statusCopy[run.status]}</span>
      <time dateTime={run.createdAt} title={new Date(run.createdAt).toLocaleString("ru-RU")}>
        {shortTime(run.createdAt)}
      </time>
    </button>
  );
}

function Metric({
  label,
  value,
  icon,
  onClick,
  warning = false,
}: {
  label: string;
  value: number | string;
  icon: IconName;
  onClick?: () => void;
  warning?: boolean;
}) {
  const className = `overview-stat${warning ? " is-waiting" : ""}`;
  const content = (
    <>
      <Icon name={icon} size={25} />
      <span>
        {label}
        <strong>{value}</strong>
      </span>
    </>
  );
  return onClick ? (
    <button type="button" className={className} onClick={onClick}>
      {content}
    </button>
  ) : (
    <div className={className}>{content}</div>
  );
}

export function OverviewPage({
  overview,
  roles,
  access,
  busy,
  error,
  draft,
  onDraft,
  onCreateRun,
  onConfigure,
  onNavigate,
  onOpenRun,
  onOpenApproval,
}: OverviewPageProps) {
  const { agents, runs, nodes, counts } = overview;
  const { canCreateRuns, canDesign } = access;
  const canSeeNodes = canAccessView("nodes", roles);
  const availability = useMemo(() => agentAvailability(agents, nodes, overview.modelConnections), [agents, nodes, overview.modelConnections]);
  const agentId = draft.agentIds?.[0] ?? defaultAgent(agents, availability)?.id ?? "";
  const input = draft.input ?? "";
  const task = useRef<HTMLTextAreaElement>(null);
  const agent = agents.find((item) => item.id === agentId);
  const ready = agent && availability.get(agent.id);
  const canSubmit = !busy && agent && input.trim().length > 0 && input.trim().length <= 100_000;

  function selectAgent(next: Agent) {
    onDraft({ input, agentIds: [next.id] });
    task.current?.focus({ preventScroll: true });
    task.current?.scrollIntoView({ block: "nearest" });
  }

  function launch() {
    if (canSubmit && agent) onCreateRun(quickRunRequest(agent, input));
    else task.current?.focus();
  }

  function openRun(run: Run) {
    const approval = overview.approvals.find((entry) => entry.runId === run.id);
    if (approval) onOpenApproval(run.id, approvalIdentity(approval));
    else onOpenRun(run.id);
  }

  return (
    <main className="main-column overview-page" id="overview">
      <div className="overview-heading">
        <h1>Обзор</h1>
        <span>
          <i className="status-dot status-dot--online" />
          Обновлено в {clock.format(new Date(overview.generatedAt))}
        </span>
      </div>

      {overview.project && overview.reportExampleEventId!==undefined && <ReportPublication
        key={JSON.stringify([overview.project.id,overview.reportExampleEventId,overview.localAccess?.subject,overview.oidcAccess?.subject])}
        projectId={overview.project.id} eventId={overview.reportExampleEventId} />}

      {canCreateRuns && (
        <form
          className="quick-task"
          onSubmit={(event) => {
            event.preventDefault();
            launch();
          }}
        >
          <textarea
            ref={task}
            rows={3}
            value={input}
            aria-label="Задача и входные данные"
            placeholder="Что нужно сделать?"
            required
            disabled={busy}
            onChange={(event) => onDraft({ input: event.target.value, agentIds: agent ? [agent.id] : undefined })}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!event.repeat) launch();
              }
            }}
          />
          <div className="quick-task__toolbar">
            <div className="quick-task__options">
              <label className="quick-task__agent">
                <Icon name={agentIcon(agentId)} size={21} />
                <select
                  aria-label="Агент для задачи"
                  value={agent ? agentId : ""}
                  disabled={busy || !agents.length}
                  onChange={(event) => onDraft({ input, agentIds: [event.target.value] })}
                >
                  {!agent && (
                    <option value="" disabled>
                      Выберите агента
                    </option>
                  )}
                  {agents.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <Icon name="down" size={16} />
              </label>
              <button
                type="button"
                className="quick-task__settings"
                disabled={busy}
                onClick={() => onConfigure({ input, agentIds: agent ? [agent.id] : undefined })}
              >
                <Icon name="sliders" />
                Настройки
              </button>
            </div>
            <div className="quick-task__submit">
              <span title="Перед выполнением задачи потребуется решение оператора">
                <Icon name="shield" />С согласованием
              </span>
              <button
                className="button button--primary"
                type="submit"
                aria-keyshortcuts="Meta+Enter Control+Enter"
                title="Запустить задачу (Ctrl или ⌘ + Enter)"
                disabled={!canSubmit}
              >
                <Icon name="play" size={18} />
                {busy ? "Создаём…" : "Запустить"}
              </button>
            </div>
          </div>
          {!ready && (
            <p className="quick-task__notice" role="status">
              <Icon name="warning" size={18} />
              {agent
                ? "Нет подходящего узла. После согласования задача останется в очереди."
                : "Выберите доступного агента."}
              {agent && canSeeNodes && (
                <button type="button" onClick={() => onNavigate("nodes")}>
                  К узлам
                </button>
              )}
              {!agent && canDesign && (
                <button type="button" onClick={() => onNavigate("agents")}>
                  К агентам
                </button>
              )}
            </p>
          )}
          {input.trim().length > 100_000 && (
            <p className="quick-task__notice" role="alert">
              Сократите задачу до 100 000 символов.
            </p>
          )}
          {error && (
            <p className="quick-task__notice" role="alert">
              {error}
            </p>
          )}
        </form>
      )}

      <section className="overview-stats" aria-label="Состояние проекта">
        <Metric
          label="В работе"
          value={counts.activeRuns}
          icon="runs"
          onClick={() => {
            window.location.hash = "#runs?status=running";
          }}
        />
        <Metric
          label="В очереди"
          value={counts.queued}
          icon="layers"
          onClick={() => {
            window.location.hash = "#runs?status=queued";
          }}
        />
        <Metric
          label="На согласовании"
          value={overview.approvals.length}
          icon="shield"
          warning={overview.approvals.length > 0}
          onClick={() => onNavigate("approvals")}
        />
        <Metric
          label="Узлы онлайн"
          value={`${counts.onlineNodes}/${counts.nodes}`}
          icon="workflow"
          onClick={canSeeNodes ? () => onNavigate("nodes") : undefined}
        />
      </section>

      <div className="overview-lists">
        <section className="overview-list" aria-labelledby="recent-title">
          <header>
            <h2 id="recent-title">Последние запуски</h2>
            <button type="button" onClick={() => onNavigate("runs")}>
              Все запуски <Icon name="chevron" size={15} />
            </button>
          </header>
          {runs.length ? (
            runs.slice(0, 5).map((run) => <RecentRun key={run.id} run={run} onOpen={() => openRun(run)} />)
          ) : (
            <div className="overview-empty">
              <Icon name="list" size={28} />
              <strong>Запусков пока нет</strong>
              <p>Здесь появятся задачи проекта и их результаты.</p>
            </div>
          )}
        </section>

        <section className="overview-list" aria-labelledby="team-title">
          <header>
            <h2 id="team-title">Агенты</h2>
            {canDesign && (
              <button type="button" onClick={() => onNavigate("agents")}>
                Все агенты <Icon name="chevron" size={15} />
              </button>
            )}
          </header>
          {agents.slice(0, 4).map((item) => {
            const online = Boolean(availability.get(item.id));
            return (
              <div className="overview-agent" key={item.id}>
                <span className="task-symbol">
                  <Icon name={agentIcon(item.id)} size={22} />
                </span>
                <span className="task-copy">
                  <strong>{item.name}</strong>
                  <small title={item.role}>{item.role}</small>
                  {!online && <small className="overview-agent__waiting">Ожидает узла</small>}
                </span>
                {canCreateRuns && (
                  <button
                    type="button"
                    className="icon-button"
                    disabled={busy}
                    title={`Поставить задачу · ${item.name}`}
                    aria-label={`Поставить задачу агенту ${item.name}`}
                    onClick={() => selectAgent(item)}
                  >
                    <Icon name="runs" />
                  </button>
                )}
              </div>
            );
          })}
          {!agents.length && (
            <div className="overview-empty">
              <strong>В проекте пока нет агентов</strong>
            </div>
          )}
        </section>
      </div>

      <details className="overview-log">
        <summary>
          Последние события
          <Icon name="down" size={17} />
        </summary>
        {overview.events.length === 0 && <p>Событий пока нет.</p>}
        {overview.events
          .slice(-10)
          .reverse()
          .map((event) => (
            <div key={event.id} className={`overview-event overview-event--${event.level}`}>
              <time dateTime={event.createdAt}>{shortTime(event.createdAt)}</time>
              {event.runId && runs.some((run) => run.id === event.runId) ? (
                <button type="button" onClick={() => onOpenRun(event.runId!)}>
                  {event.message} <Icon name="chevron" size={14} />
                </button>
              ) : (
                <span>{event.message}</span>
              )}
            </div>
          ))}
      </details>
    </main>
  );
}
