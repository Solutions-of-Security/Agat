import { useDeferredValue, useMemo, useState } from "react";
import {
  AGENT_MARKETPLACE_TEMPLATES,
  normalizeAgentTemplateName,
  type AgentMarketplaceTemplate,
  type AgentTemplatePriority,
} from "../agentMarketplace";
import { matchesSearch, searchTerms } from "../searchText";
import type { Agent } from "../types";
import { Icon } from "./Icon";

type Filter = "all" | "installed" | "available" | AgentTemplatePriority;

interface AgentMarketplaceProps {
  agents: Agent[];
  readOnly?: boolean;
  onInstall: (template: AgentMarketplaceTemplate) => void;
  onOpenAgent: (agent: Agent) => void;
  onRun?: (id: string) => void;
}

function runtimeLabel(template: AgentMarketplaceTemplate): string {
  if (template.request.runtimeConfig.profile === "specialist_team_v1") return "Команда специалистов";
  return template.request.runtime === "langgraph" ? "LangGraph" : "Один агент";
}

export function AgentMarketplace({ agents, readOnly, onInstall, onOpenAgent, onRun }: AgentMarketplaceProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const terms = searchTerms(useDeferredValue(query));
  const agentsByName = useMemo(
    () => new Map(agents.map((agent) => [normalizeAgentTemplateName(agent.name), agent])),
    [agents],
  );
  const templates = AGENT_MARKETPLACE_TEMPLATES.map((template) => ({
    template,
    agent: agentsByName.get(normalizeAgentTemplateName(template.name)),
  }));
  const installedCount = templates.filter(({ agent }) => agent).length;
  const visible = templates.filter(({ template, agent }) => {
    if ((filter === "installed" && !agent) || (filter === "available" && agent)) return false;
    if (filter.startsWith("P") && filter !== template.priority) return false;
    return matchesSearch(
      [
        template.name,
        template.summary,
        template.category,
        template.outcome,
        template.recommendedProcess,
        runtimeLabel(template),
        template.id,
        template.priority,
        ...template.capabilities,
        ...template.requirements,
      ].join(" "),
      terms,
    );
  });
  return (
    <div className="agent-marketplace">
      <section className="agent-directory-toolbar template-toolbar" aria-label="Фильтры шаблонов">
        <label className="search-field">
          <Icon name="search" size={17} />
          <span className="sr-only">Найти шаблон агента</span>
          <input
            type="search"
            value={query}
            placeholder="Поиск по роли или задаче"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <select
          value={filter}
          aria-label="Шаблоны по состоянию или приоритету"
          onChange={(event) => setFilter(event.target.value as Filter)}
        >
          <option value="all">Все шаблоны</option>
          <option value="available">Ещё не установлены</option>
          <option value="installed">Уже в проекте</option>
          <optgroup label="Приоритет внедрения">
            <option value="P0">P0 · 0–3 месяца</option>
            <option value="P1">P1 · 3–6 месяцев</option>
            <option value="P2">P2 · 6–12 месяцев</option>
          </optgroup>
        </select>
      </section>
      <p className="agent-results-count" role="status">
        Показано {visible.length} из {templates.length} · В проекте {installedCount}
      </p>
      {visible.length === 0 ? (
        <section className="large-empty-state large-empty-state--compact">
          <Icon name="search" size={30} />
          <h2>Шаблоны не найдены</h2>
          <p>Измените запрос или сбросьте фильтры.</p>
          <button
            className="button button--secondary"
            type="button"
            onClick={() => {
              setQuery("");
              setFilter("all");
            }}
          >
            Сбросить фильтры
          </button>
        </section>
      ) : (
        <section className="template-list" aria-label="Шаблоны агентов">
          {visible.map(({ template, agent }) => {
            const team = template.request.runtimeConfig.profile === "specialist_team_v1";
            return (
              <article className="template-row" key={template.id} aria-labelledby={"template-" + template.id}>
                <div className="template-row__header">
                  <div className="agent-avatar">
                    <Icon name={team ? "network" : "agents"} size={20} />
                  </div>
                  <div>
                    <small>
                      {template.category}
                      {agent ? " · В проекте" : ""}
                    </small>
                    <h2 id={"template-" + template.id}>{template.name}</h2>
                  </div>
                </div>
                <p>{template.summary}</p>
                <div className="template-row__actions">
                  {agent ? (
                    <>
                      <button className="button button--secondary" type="button" disabled={readOnly} onClick={() => onOpenAgent(agent)}>
                        Открыть агента
                      </button>
                      {onRun && (
                        <button className="button button--secondary" type="button" onClick={() => onRun(agent.id)}>
                          <Icon name="play" size={16} />
                          Запустить
                        </button>
                      )}
                    </>
                  ) : (
                    <button className="button button--secondary" type="button" disabled={readOnly} onClick={() => onInstall(template)}>
                      <Icon name="plus" size={16} />
                      {team ? "Настроить команду" : "Настроить и установить"}
                    </button>
                  )}
                </div>
                <details>
                  <summary>Возможности и требования</summary>
                  <dl>
                    <div>
                      <dt>Результат</dt>
                      <dd>{template.outcome}</dd>
                    </div>
                    <div>
                      <dt>Что понадобится</dt>
                      <dd>{template.requirements.join(" · ")}</dd>
                    </div>
                    <div>
                      <dt>Возможности</dt>
                      <dd>{template.capabilities.join(" · ")}</dd>
                    </div>
                    <div>
                      <dt>Пример процесса</dt>
                      <dd>{template.recommendedProcess}</dd>
                    </div>
                    <div>
                      <dt>Способ выполнения</dt>
                      <dd>{runtimeLabel(template)}</dd>
                    </div>
                    <div>
                      <dt>Приоритет внедрения</dt>
                      <dd>
                        {template.priority} · {template.horizon}
                      </dd>
                    </div>
                  </dl>
                  <small>
                    {template.id} · v{template.version}
                  </small>
                </details>
              </article>
            );
          })}
        </section>
      )}
    </div>
  );
}
