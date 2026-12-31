import { allRuns, type RunQueueFilter, type RunQueueTab } from "../runQueueFilters";

import type { Run, RunStatus } from "../types";
import { AccessibleTabList, TabPanel, type TabDefinition } from "./AccessibleTabs";
import { Icon } from "./Icon";

const statusCopy: Record<RunStatus, string> = {
  queued: "В очереди",
  running: "Выполняется",
  waiting_approval: "Требует решения",
  waiting_external: "Ждёт сигнала",
  compensating: "Компенсация",
  completed: "Завершён",
  failed: "Ошибка",
  cancelled: "Отменён",
};

function shortTime(value: string | null) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    ...(new Date(value).toDateString() === new Date().toDateString() ? {} : { day: "2-digit", month: "short" }),
  }).format(new Date(value));
}

function Status({ status }: { status: RunStatus }) {
  return (
    <span className={`run-status run-status--${status}`}>
      <span className="run-status__dot" />
      {statusCopy[status]}
    </span>
  );
}

interface RunQueueProps {
  runs: Run[];
  selectedRunId: string | null;
  filter: RunQueueFilter;
  onFilter: (filter: RunQueueFilter) => void;
  total: number;
  onSelect: (runId: string) => void;
}

const queueTabs: readonly TabDefinition<RunQueueTab>[] = [
  {
    id: "queue",
    label: (
      <>
        <Icon name="list" size={18} />
        Все
      </>
    ),
  },
  {
    id: "active",
    label: (
      <>
        <Icon name="play" size={18} />
        Активные
      </>
    ),
  },
  {
    id: "history",
    label: (
      <>
        <Icon name="clock" size={18} />
        История
      </>
    ),
  },
];

export function RunQueue({ runs, total, filter, onFilter, selectedRunId, onSelect }: RunQueueProps) {
  const { status, tab, query } = filter;
  const hasFilter = !!query || tab !== "queue" || !!status;
  const emptyLabel = !total
    ? "Здесь появятся запуски проекта."
    : query.trim()
      ? "Запусков по этому запросу нет."
      : status === "queued"
        ? "В очереди пока нет задач."
        : status === "running"
          ? "Сейчас ничего не выполняется."
          : tab === "history"
            ? "Завершённых запусков пока нет."
            : "Все задачи завершены.";

  return (
    <section className="queue-panel" id="queue" aria-label="Список запусков">
      <label className="queue-search">
        <Icon name="search" size={18} />
        <input
          type="search"
          placeholder="Запуск, агент или ID"
          value={query}
          aria-label="Поиск запусков"
          onChange={(event) => onFilter({ ...filter, query: event.target.value })}
        />
        <span role="status" aria-label="Найдено запусков">
          {runs.length}
        </span>
      </label>
      <AccessibleTabList
        activeTab={tab}
        ariaLabel="Фильтр запусков"
        className="queue-tabs"
        idPrefix="run-queue"
        tabs={queueTabs}
        onChange={(next) => onFilter({ tab: next, query, status: null })}
      />
      {status && (
        <button type="button" className="queue-status-filter" onClick={() => onFilter({ ...filter, status: null })}>
          {status === "running" ? "В работе" : "В очереди"} <Icon name="close" size={16} />
        </button>
      )}
      {queueTabs.map((queueTab) => (
        <TabPanel
          active={tab === queueTab.id}
          idPrefix="run-queue"
          tabId={queueTab.id}
          className="queue-tab-panel"
          key={queueTab.id}
        >
          {!runs.length ? (
            <div className="empty-state">
              {emptyLabel}
              {hasFilter && (
                <button className="button button--secondary" type="button" onClick={() => onFilter(allRuns)}>
                  Все запуски
                </button>
              )}
            </div>
          ) : (
            <RunList runs={runs} selectedRunId={selectedRunId} onSelect={onSelect} />
          )}
        </TabPanel>
      ))}
    </section>
  );
}

function RunList({ runs, selectedRunId, onSelect }: Pick<RunQueueProps, "runs" | "selectedRunId" | "onSelect">) {
  return (
    <ul className="run-list">
      {runs.map((run) => {
        const completedStages = run.stages.filter((stage) => stage.status === "completed").length;
        const activeStage = run.stages.find((stage) =>
          ["running", "waiting_approval", "waiting_external"].includes(stage.status),
        );
        return (
          <li key={run.id}>
            <button
              className={`run-list__item${selectedRunId === run.id ? " is-selected" : ""}`}
              type="button"
              onClick={() => onSelect(run.id)}
              aria-current={selectedRunId === run.id ? "true" : undefined}
            >
              <span className="run-list__topline">
                <strong>{run.name}</strong>
                <Icon name="chevron" size={17} />
              </span>
              <span className="run-list__statusline">
                <Status status={run.status} />
                <time dateTime={run.createdAt}>{shortTime(run.createdAt)}</time>
              </span>
              <span className="run-list__progress">
                {(activeStage ?? run.stages.at(-1))?.agent.name} · Этапов завершено {completedStages} из{" "}
                {run.stages.length}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
