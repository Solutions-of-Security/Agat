import { useEffect, useMemo, useRef, useState } from "react";
import { McpVoteLimited } from "../lib/api";

import {
  buildApprovalInboxItems,
  filterApprovalInboxItems,
  formatApprovalDeadline,
  formatApprovalWait,
  type ApprovalInboxFilters,
  type ApprovalInboxItem,
} from "../approvalInbox";
import { approvalHistoryRoute } from "../navigation";
import type { Approval, ApprovalDecisionInput, ApprovalDecisionResult, Overview } from "../types";
import { ApprovalHistory } from "./ApprovalHistory";
import { ApprovalPanel } from "./ApprovalPanel";
import { Icon } from "./Icon";

interface ApprovalsPageProps {
  projectId: string;
  historyOpen: boolean;
  projectPicker?: React.ReactNode;
  canDecideApprovals: boolean;
  overview: Overview;
  selectedApprovalId: string | null;
  selectedRunId: string | null;
  detailOpen: boolean;
  busy: boolean;
  onSelect: (item: ApprovalInboxItem) => void;
  onBack: () => void;
  onOpenRun: (runId: string) => void;
  onDecision: (approval: Approval, decision: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
}

const defaultFilters: ApprovalInboxFilters = {
  search: "",
  state: "pending",
  risk: "all",
  kind: "all",
  deadline: "all",
};

function initialTarget(runId: string | null, items: ApprovalInboxItem[]) {
  const matches = runId ? items.filter(item => item.approval.runId === runId) : [];
  return { runId, id: matches.length === 1 ? matches[0]!.id : null };
}

function statusLabel(item: ApprovalInboxItem) {
  if (item.status === "approved") return "Согласовано";
  if (item.status === "rejected") return "Отклонено";
  return formatApprovalDeadline(item.expiresAt);
}

export function ApprovalsPage({
  projectId,
  historyOpen,
  projectPicker,
  canDecideApprovals,
  overview,
  selectedApprovalId,
  selectedRunId,
  detailOpen,
  busy,
  onSelect,
  onBack,
  onOpenRun,
  onDecision,
}: ApprovalsPageProps) {
  const main = useRef<HTMLElement>(null);
  const openedFrom = useRef<string | null>(null);
  useEffect(() => {
    // The single-column layout hides the queue, including its focused button.
    // Move focus on navigation only. Background refreshes must not interrupt typing.
    const root = main.current;
    if (!root || historyOpen) return;
    const back = root.querySelector<HTMLElement>(".approval-detail__back, .approval-detail--empty select:enabled, .approval-detail--empty > div > button, .approval-choose button");
    if (detailOpen) {
      openedFrom.current = selectedApprovalId ?? "";
      const target = back?.getClientRects().length ? back : root.querySelector<HTMLElement>("#approval-detail-title");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "center", behavior: "instant" });
    } else if (openedFrom.current !== null) {
      const row = root.querySelector<HTMLButtonElement>(`[data-approval-id="${CSS.escape(openedFrom.current)}"]`)
        ?? root.querySelector<HTMLButtonElement>('.approval-queue__item[aria-current="true"]')
        ?? root.querySelector<HTMLAnchorElement>(".approvals-page__title a");
      openedFrom.current = null;
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "center", behavior: "instant" });
    }
  }, [detailOpen, historyOpen, selectedApprovalId, selectedRunId]);

  const [filters, setFilters] = useState<ApprovalInboxFilters>(defaultFilters);
  // The wide layout can submit from the automatically selected card. Keep that
  // exact item mounted when a server event arrives before the POST response.
  const [decisionTarget, setDecisionTarget] = useState<string | null>(null);
  const activeDecision = useRef<string | null>(null);
  function clearTarget() {
    activeDecision.current = null;
    setDecisionTarget(null);
  }
  useEffect(clearTarget, [detailOpen, historyOpen, projectId, selectedApprovalId]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const queueTitleRef = useRef<HTMLHeadingElement>(null);
  const items = useMemo(
    () =>
      buildApprovalInboxItems({
        approvals: overview.approvals,
        runs: overview.runs,
        events: overview.events,
        generatedAt: overview.generatedAt,
      }),
    [overview.approvals, overview.events, overview.generatedAt, overview.runs],
  );
  const filtered = useMemo(() => filterApprovalInboxItems(items, filters), [filters, items]);
  // A link identifies a request, even if the queue filter excludes it after a decision.
  // Never silently substitute an actionable neighbour for a missing or stale request.
  const legacyRunId = detailOpen && !selectedApprovalId ? selectedRunId : null;
  const [legacy, setLegacy] = useState(() => initialTarget(legacyRunId, items));
  // Capture once per visit to a run-only URL. If a chooser loses a candidate,
  // the remaining item still requires an explicit choice.
  if (legacy.runId !== legacyRunId) setLegacy(initialTarget(legacyRunId, items));
  const targetId = selectedApprovalId ?? legacy.id;
  const choices = legacyRunId && !targetId ? items.filter(item => item.approval.runId === legacyRunId) : [];
  const selected = detailOpen
    ? items.find(item => item.approval.runId === selectedRunId && item.id === targetId) ?? null
    : decisionTarget ? items.find(item => item.id === decisionTarget) ?? null
    : filtered.find(item => item.id === selectedApprovalId)
      ?? filtered.find(item => item.approval.runId === selectedRunId)
      ?? filtered[0]
      ?? null;
  const pending = items.filter((item) => item.status === "pending");
  const nextPending = items.find((item) => item.status === "pending" && item.id !== selected?.id);
  const highRisk = pending.filter((item) => item.riskTier === "high" || item.riskTier === "critical").length;
  const withoutDeadline = pending.filter((item) => !item.expiresAt).length;
  const filtersChanged = JSON.stringify(filters) !== JSON.stringify(defaultFilters);

  function changeQueue(next: ApprovalInboxFilters) {
    // Explicit changes return to the filtered queue. A refresh alone must never change the target.
    if (detailOpen) {
      openedFrom.current = null;
      onBack();
    }
    clearTarget();
    setFilters(next);
  }

  function clearFilters() {
    changeQueue(defaultFilters);
    setFiltersOpen(false);
    queueTitleRef.current?.focus();
  }

  function updateFilter<Key extends keyof ApprovalInboxFilters>(key: Key, value: ApprovalInboxFilters[Key]) {
    changeQueue({ ...filters, [key]: value });
  }

  async function decide(item: ApprovalInboxItem, decision: ApprovalDecisionInput) {
    activeDecision.current = item.id;
    if (!detailOpen) setDecisionTarget(item.id);
    try {
      const result = await onDecision(item.approval, decision);
      if (activeDecision.current === item.id) setFilters((current) => ({ ...current, state: "all" }));
      return result;
    } catch (error) {
      if (activeDecision.current === item.id) {
        // A lost receipt does not undo a decision already visible via SSE.
        if (decision.modelConfirmation) setFilters(current => ({...current, state: "all"}));
        // Keep the request and draft selected across an overview refresh
        // when another item moves to the front of the queue.
        else if (!(error instanceof McpVoteLimited && item.approval.kind === "mcp_tool" && decision.decision === "approve")) clearTarget();
      }
      throw error;
    }
  }

  if (historyOpen) {
    return <ApprovalHistory projectId={projectId} projectName={overview.project?.name ?? projectId} onClose={onBack} />;
  }

  return (
    <main ref={main} className={`main-column section-page approvals-page${detailOpen ? " is-detail-open" : ""}`} id="approvals">
      <div className="page-title page-title--section approvals-page__title">
        <div>
          <h1>Согласования</h1>
        </div>
        <button
          type="button"
          className="button button--secondary"
          aria-pressed={filters.state === "resolved"}
          onClick={() =>
            changeQueue({ ...defaultFilters, state: filters.state === "resolved" ? "pending" : "resolved" })
          }
        >
          <Icon name="clock" size={18} />
          Решённые · {items.length - pending.length}
        </button>
        <a className="button button--secondary" href={approvalHistoryRoute}>
          <Icon name="clock" size={16} />Журнал решений
        </a>
      </div>

      <section className="approval-summary" aria-label="Сводка согласований">
        <button
          type="button"
          aria-pressed={filters.state === "pending" && filters.risk === "all" && filters.deadline === "all"}
          onClick={() => changeQueue(defaultFilters)}
        >
          <span>Ждут решения</span>
          <strong>{pending.length}</strong>
        </button>
        <button
          type="button"
          aria-pressed={filters.risk === "high"}
          onClick={() =>
            changeQueue({
              ...defaultFilters,
              risk: filters.risk === "high" ? "all" : "high",
            })
          }
        >
          <span>Высокий риск</span>
          <strong className={highRisk ? "is-danger" : ""}>{highRisk}</strong>
        </button>
        <button
          type="button"
          aria-pressed={filters.deadline === "none"}
          onClick={() =>
            changeQueue({
              ...defaultFilters,
              deadline: filters.deadline === "none" ? "all" : "none",
            })
          }
        >
          <span>Без срока</span>
          <strong>{withoutDeadline}</strong>
        </button>
        <button
          className="approval-filters__mobile-toggle"
          type="button"
          aria-expanded={filtersOpen}
          aria-controls="approval-filters"
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <Icon name="search" size={16} />
          {filtersOpen ? "Скрыть фильтры" : filtersChanged ? "Изменить фильтры" : "Фильтры"}
        </button>
      </section>

      <section id="approval-filters" className={`approval-filters${filtersOpen ? " is-open" : ""}`} aria-label="Фильтры согласований">
        <label className="approval-filter approval-filter--search">
          <span>Поиск</span>
          <span className="approval-filter__control">
            <Icon name="search" size={16} />
            <input
              type="search"
              placeholder="Действие, агент или запуск"
              value={filters.search}
              onChange={(event) => updateFilter("search", event.target.value)}
            />
          </span>
        </label>
        <label className="approval-filter">
          <span>Риск</span>
          <select
            value={filters.risk}
            onChange={(event) => updateFilter("risk", event.target.value as ApprovalInboxFilters["risk"])}
          >
            <option value="all">Любой риск</option>
            <option value="high">Высокий и выше</option>
            <option value="standard">Ниже высокого</option>
          </select>
        </label>
        <label className="approval-filter">
          <span>Тип</span>
          <select
            value={filters.kind}
            onChange={(event) => updateFilter("kind", event.target.value as ApprovalInboxFilters["kind"])}
          >
            <option value="all">Любой тип</option>
            <option value="mcp_tool">MCP-вызов</option>
            <option value="stage">Этап процесса</option>
          </select>
        </label>
        <label className="approval-filter">
          <span>Срок</span>
          <select
            value={filters.deadline}
            onChange={(event) => updateFilter("deadline", event.target.value as ApprovalInboxFilters["deadline"])}
          >
            <option value="all">Любой срок</option>
            <option value="soon">До 15 минут</option>
            <option value="later">Более 15 минут</option>
            <option value="none">Без срока</option>
          </select>
        </label>
        <label className="approval-filter">
          <span>Состояние</span>
          <select
            value={filters.state}
            onChange={(event) => updateFilter("state", event.target.value as ApprovalInboxFilters["state"])}
          >
            <option value="pending">Ожидают</option>
            <option value="resolved">Решены</option>
            <option value="all">Все статусы</option>
          </select>
        </label>
        {filtersChanged ? (
          <button className="approval-filters__reset" type="button" onClick={clearFilters}>
            Сбросить
          </button>
        ) : null}
      </section>

      <div className={`approvals-master-detail${detailOpen ? " is-detail-open" : ""}`}>
        <section className="approval-queue" aria-labelledby="approval-queue-title">
          <header>
            <div>
              <h2 id="approval-queue-title" ref={queueTitleRef} tabIndex={-1}>
                {filters.state === "resolved" ? "История решений" : "Очередь согласований"}
              </h2>
              <p role="status">
                {filtered.length} из {items.length}
              </p>
            </div>
            {filters.state === "pending" && <span>Риск → срок</span>}
          </header>
          {filtered.length ? (
            <ol>
              {filtered.map((item) => (
                <li key={item.id}>
                  <button
                    className={`approval-queue__item approval-queue__item--${item.status}${selected?.id === item.id ? " is-selected" : ""}`}
                    type="button"
                    aria-current={selected?.id === item.id ? "true" : undefined}
                    data-approval-id={item.id}
                    onClick={() => onSelect(item)}
                  >
                    <span className="approval-queue__topline">
                      <strong>{item.approval.kind === "stage" ? item.runName : item.action}</strong>
                      <span className={`approval-risk approval-risk--${item.riskTier}`}>
                        <i aria-hidden="true" />
                        {item.riskLabel}
                      </span>
                    </span>
                    <span className="approval-queue__source">
                      {item.requester}
                      {item.approval.kind === "mcp_tool" && ` · ${item.runName}`}
                    </span>
                    <span className="approval-queue__meta">
                      <span>{item.kindLabel}</span>
                      <span>
                        {item.status === "pending" ? `Ждёт ${formatApprovalWait(item.requestedAt)}`
                          : statusLabel(item)}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <div className="approval-queue__empty">
              <Icon name={filtersChanged ? "search" : "check"} size={25} />
              <strong>{!filtersChanged ? "Все запросы разобраны" : "Нет подходящих запросов"}</strong>
              <p>{filtersChanged ? "Попробуйте изменить фильтры." : "Здесь появятся новые запросы на согласование."}</p>
              {filtersChanged ? (
                <button className="button button--secondary" type="button" onClick={clearFilters}>
                  Сбросить фильтры
                </button>
              ) : null}
            </div>
          )}
        </section>
        {choices.length > 0 ? (
          <section className="approval-detail approval-choose" aria-labelledby="approval-choose-title">
            <button type="button" className="button button--secondary" onClick={onBack}>Все согласования</button>
            <h2 id="approval-choose-title">Выберите согласование запуска</h2>
            {choices.map(item => (
              <button type="button" key={item.id} onClick={() => onSelect(item)}>
                <strong>Открыть запрос «{item.action}»</strong>
                <span>{item.status === "pending" ? "Ожидает решения" : statusLabel(item)} · {item.id}</span>
              </button>
            ))}
          </section>
        ) : <ApprovalPanel projectId={projectId}
          key={selected?.id}
          item={selected}
          missingTarget={(detailOpen || !!decisionTarget) && !selected}
          projectPicker={legacyRunId && !targetId && !overview.runs.some(run => run.id === legacyRunId) ? projectPicker : null}
          run={overview.runs.find(run => run.id === selected?.approval.runId)}
          events={overview.events}
          busy={busy}
          canDecide={canDecideApprovals}
          onOpenRun={selected ? () => onOpenRun(selected.approval.runId) : undefined}
          onNext={nextPending ? () => onSelect(nextPending) : undefined}
          onBack={() => { clearTarget(); onBack(); }}
          onDecision={decide}
        />}
      </div>
    </main>
  );
}
