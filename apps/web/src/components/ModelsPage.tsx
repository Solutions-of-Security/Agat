import { matchesSearch, searchTerms } from "../searchText";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import type {
  Agent,
  ComputeNode,
  ModelRouterPolicy,
  NodeModelProfile,
} from "../types";
import { ConnectionDirectoryButton } from "./ConnectionDirectory";
import { ModelPermissionButton } from "./ModelTransferPermission";
import { ModelConnectionsPanel } from "./ModelConnectionsPanel";
import { ModelDataPolicies } from "./ModelDataPolicies";
import { Icon } from "./Icon";
import { InventoryFilters } from "./InventoryFilters";
import { useRecoveryTarget, useRecoveryFocus } from "../hooks/useRecoveryTarget";

interface ModelProfileLocation {
  node: ComputeNode;
  profile: NodeModelProfile;
}

interface ModelInventory {
  name: string;
  nodes: ComputeNode[];
  onlineNodes: ComputeNode[];
  agents: Agent[];
  profiles: ModelProfileLocation[];
  capacity: number;
  maxContext: number | null;
  maxQuality: number | null;
  maxTokensPerSecond: number | null;
  minJoulesPer1kTokens: number | null;
  capabilities: string[];
}

interface ModelsPageProps {
  canManageConnections?: boolean;
  canReadConnections?: boolean;
  canManageDataPolicy: boolean;
  onChanged: () => Promise<void>;
  models: string[];
  nodes: ComputeNode[];
  agents: Agent[];
  modelRouter: {
    policy: ModelRouterPolicy;
    profiledModels: number;
    benchmarkedModels: number;
    lastBenchmarkAt: string | null;
  };
  busy: boolean;
  onSavePolicy: (policy: ModelRouterPolicy) => Promise<void>;
}

const strategyNames = {
  balanced: "Баланс",
  performance: "Скорость",
  efficiency: "Экономия ресурсов",
} as const;

type ModelStatus = "all" | "online" | "offline";

const strategyCopy = {
  balanced: "Самая компактная модель, которая проходит фильтры",
  performance: "Максимальная измеренная скорость",
  efficiency: "Минимальное потребление энергии и памяти",
} as const;

function maxKnown(values: Array<number | undefined>): number | null {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length ? Math.max(...known) : null;
}

function minKnown(values: Array<number | null | undefined>): number | null {
  const known = values.filter((value): value is number => value !== null && value !== undefined);
  return known.length ? Math.min(...known) : null;
}

function compactNumber(value: number | null, suffix = ""): string {
  if (value === null) return "—";
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1, notation: "compact" }).format(value)}${suffix}`;
}

function ModelRouterPolicyCard({
  value,
  stats,
  busy,
  canEdit,
  onSave,
}: {
  value: ModelRouterPolicy;
  stats: Omit<ModelsPageProps["modelRouter"], "policy">;
  busy: boolean;
  canEdit: boolean;
  onSave: (policy: ModelRouterPolicy) => Promise<void>;
}) {
  const [draft, setDraft] = useState(value);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!dirty) setDraft(value);
  }, [dirty, value]);

  const update = <Key extends keyof ModelRouterPolicy>(key: Key, next: ModelRouterPolicy[Key]) => {
    setDraft((current) => ({ ...current, [key]: next }));
    setDirty(true);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canEdit || busy || !dirty) return;
    setError(null);
    try {
      await onSave(draft);
      setDirty(false);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось сохранить правила");
    }
  }

  return (
    <form className="model-router-card" onSubmit={(event) => void submit(event)}>
      <div className="model-router-card__head">
        <span className="model-router-card__icon"><Icon name="layers" size={20} /></span>
        <div>
          <h2>Правила выбора модели</h2>
          <p>{strategyCopy[draft.strategy]}. Причины выбора доступны в деталях каждого этапа.</p>
        </div>
        <label className="router-switch">
          <input disabled={!canEdit || busy}
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => update("enabled", event.target.checked)}
          />
          <span>{draft.enabled ? "Включены" : "Выключены"}</span>
        </label>
      </div>

      <div className="model-router-fields">
        <label>
          <span>Стратегия</span>
          <select disabled={!canEdit || busy} value={draft.strategy} onChange={(event) => update("strategy", event.target.value as ModelRouterPolicy["strategy"])}>
            {Object.entries(strategyNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <label>
          <span>Мин. контекст, токенов</span>
          <input disabled={!canEdit || busy} type="number" min="0" max="2000000" step="1" value={draft.minContextTokens} onChange={(event) => update("minContextTokens", Number(event.target.value))} />
        </label>
        <label>
          <span>Мин. качество, 0–100</span>
          <input disabled={!canEdit || busy} type="number" min="0" max="100" value={draft.minQualityScore} onChange={(event) => update("minQualityScore", Number(event.target.value))} />
        </label>
        <label>
          <span>Батарея не ниже, %</span>
          <input disabled={!canEdit || busy} type="number" min="0" max="100" value={draft.minBatteryPercent} onChange={(event) => update("minBatteryPercent", Number(event.target.value))} />
        </label>
        <label>
          <span>Температура не выше, °C</span>
          <input disabled={!canEdit || busy} type="number" min="0" max="150" value={draft.maxTemperatureC} onChange={(event) => update("maxTemperatureC", Number(event.target.value))} />
        </label>
        <label className="router-unknown-policy">
          <input disabled={!canEdit || busy} type="checkbox" checked={draft.allowUnknownProfiles} onChange={(event) => update("allowUnknownProfiles", event.target.checked)} />
          <span>Разрешать узлы с неполным профилем</span>
        </label>
      </div>

      <footer>
        <div>
          <span>{stats.profiledModels} профилей</span>
          <span>С замерами · {stats.benchmarkedModels}</span>
          <span>{stats.lastBenchmarkAt ? `последний ${new Date(stats.lastBenchmarkAt).toLocaleString("ru-RU")}` : "наблюдений пока нет"}</span>
        </div>
        {error ? <p role="alert">{error}</p> : null}
        {canEdit && dirty && <button className="button button--secondary" type="button" disabled={busy} onClick={() => {
          setDraft(value);
          setDirty(false);
          setError(null);
        }}>Отменить</button>}
        {canEdit && <button className="button button--primary" type="submit" disabled={busy || !dirty}>
          {busy ? "Сохраняем…" : "Сохранить правила"}
        </button>}
      </footer>
    </form>
  );
}

export function ModelsPage({ canReadConnections, canManageConnections, models, nodes, agents, modelRouter, busy, onSavePolicy, canManageDataPolicy, onChanged }: ModelsPageProps) {
  const recovery = useRecoveryTarget();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<ModelStatus>("all");
  const [showPolicy, setShowPolicy] = useState(recovery.get("section") === "policy");
  useEffect(() => {
    if (recovery.get("section") === "policy") setShowPolicy(true);
    if (recovery.has("model")) { setQuery(""); setStatus("all"); }
  }, [recovery]);
  useRecoveryFocus(recovery.get("model") ? `model-${recovery.get("model")}` : recovery.get("section") === "policy" && showPolicy ? "model-router-policy" : null, nodes);
  const recoveryNode = nodes.find((node) => node.id === recovery.get("nodeId"));
  const inventory = useMemo<ModelInventory[]>(() => {
    const names = new Set([...models, ...nodes.flatMap((node) => node.models)]);
    agents.forEach((agent) => {
      if (agent.model) names.add(agent.model);
    });
    return [...names]
      .filter(name => !name.startsWith("connection:"))
      .sort((left, right) => left.localeCompare(right))
      .map((name) => {
        const modelNodes = nodes.filter((node) => node.models.includes(name));
        const onlineNodes = modelNodes.filter((node) => node.status === "online");
        const profiles = onlineNodes.flatMap((node) => node.modelProfiles
          .filter((profile) => profile.name === name)
          .map((profile) => ({ node, profile })));
        return {
          name,
          nodes: modelNodes,
          onlineNodes,
          agents: agents.filter((agent) => agent.model === name),
          profiles,
          capacity: onlineNodes.reduce((sum, node) => sum + Math.max(0, node.maxConcurrency - node.usedConcurrency), 0),
          maxContext: maxKnown(profiles.map(({ profile }) => profile.contextWindow)),
          maxQuality: maxKnown(profiles.map(({ profile }) => profile.qualityScore)),
          maxTokensPerSecond: maxKnown(profiles.map(({ profile }) => profile.benchmark?.tokensPerSecond)),
          minJoulesPer1kTokens: minKnown(profiles.map(({ profile }) => profile.benchmark?.joulesPer1kTokens)),
          capabilities: [...new Set(profiles.flatMap(({ profile }) => profile.capabilities ?? []))].sort(),
        };
      });
  }, [agents, models, nodes]);
  const autoAgents = agents.filter((agent) => agent.model === null);
  const search = searchTerms(query);
  const online = inventory.filter((model) => model.onlineNodes.length > 0).length;
  const visible = inventory.filter((model) =>
    (status === "all" || (model.onlineNodes.length > 0) === (status === "online")) &&
    matchesSearch([model.name, ...model.nodes.map((node) => node.name), ...model.agents.map((agent) => agent.name),
      ...model.capabilities].join(" "), search),
  );

  return (
    <main className="main-column section-page admin-page" id="models">
      <div className="page-title page-title--section">
        <div>
          <h1>Модели</h1>
          <p>{modelRouter.policy.enabled ? `Автовыбор · ${strategyNames[modelRouter.policy.strategy]}` : "Автовыбор отключён"}</p>
        </div>
        <div className="admin-actions">
          <button type="button" className="button button--secondary" onClick={() => {
            const title = document.getElementById("data-policy-title");
            title?.focus({ preventScroll: true });
            title?.scrollIntoView({ block: "start" });
          }}><Icon name="shield" size={16} />Допуски к данным</button>
          <button type="button" className="button button--secondary" aria-controls="model-router-policy"
            aria-expanded={showPolicy} onClick={() => setShowPolicy(!showPolicy)}>
            <Icon name={showPolicy ? "close" : "sliders"} size={16} />{showPolicy ? "Скрыть правила" : "Правила выбора"}
          </button>
        </div>
      </div>
      {canManageConnections
        ? <ModelConnectionsPanel onChanged={onChanged} canReadConnections={!!canReadConnections} />
        : canReadConnections && <section className="data-model-policies" aria-labelledby="connection-read-title">
          <div className="connection-bar"><h2 id="connection-read-title">Подключения проекта</h2>
            <div className="directory-actions"><ConnectionDirectoryButton/><ModelPermissionButton/></div>
          </div>
        </section>}
      {recoveryNode && recovery.get("model") ? <p className="admin-hint">Добавьте модель <strong>{recovery.get("model")}</strong> на узел <strong>{recoveryNode.name}</strong>. Сохраните остальные модели команды.</p> : null}
      <section id="model-router-policy" hidden={!showPolicy} tabIndex={-1}>
        <ModelRouterPolicyCard value={modelRouter.policy} stats={modelRouter} busy={busy} canEdit={canManageDataPolicy} onSave={onSavePolicy} />
      </section>
      {inventory.length > 0 && (
        <InventoryFilters<ModelStatus> label="Фильтры моделей" placeholder="Модель, узел или агент" query={query}
          onQuery={setQuery} active={status} onFilter={setStatus} visible={visible.length} total={inventory.length}
          filters={[
            { id: "all", label: "Все", count: inventory.length },
            { id: "online", label: "На связи", count: online },
            { id: "offline", label: "Недоступны", count: inventory.length - online },
          ]} />
      )}
      {inventory.length === 0 ? (
        <section className="large-empty-state">
          <Icon name="models" size={31} />
          <h2>Модели пока не обнаружены</h2>
          <p>Подключите узел с моделью. После первых запусков появятся замеры скорости.</p>
          <a className="button button--secondary" href="#nodes">Перейти к узлам</a>
        </section>
      ) : (
        <section className="model-grid" aria-label="Инвентарь моделей">
          {visible.map((model) => {
            const available = model.onlineNodes.length > 0;
            return (
              <article id={`model-${model.name}`} tabIndex={-1} className={`model-card${available ? "" : " model-card--unavailable"}`} key={model.name}>
                <header>
                  <div className="model-icon"><Icon name="models" size={21} /></div>
                  <div><h2 className="mono">{model.name}</h2><p>{available ? "Есть узлы с этой моделью" : "Нет подключённых узлов с этой моделью"}</p></div>
                  <span className={`readiness readiness--${available ? "ready" : "blocked"}`}><i />{available ? "На связи" : "Недоступна"}</span>
                </header>
                <dl className="model-card__metrics">
                  <div><dt>Скорость</dt><dd>{compactNumber(model.maxTokensPerSecond, " ток/с")}</dd></div>
                  <div><dt>Контекст</dt><dd>{compactNumber(model.maxContext)}</dd></div>
                  <div><dt>Качество</dt><dd>{model.maxQuality ?? "—"}</dd></div>
                  <div><dt>Энергия</dt><dd>{compactNumber(model.minJoulesPer1kTokens, " Дж/тыс.")}</dd></div>
                </dl>
                <div className="model-capabilities">
                  {model.capabilities.length
                    ? model.capabilities.map((capability) => <code key={capability}>{capability}</code>)
                    : <em>Возможности не указаны</em>}
                </div>
                <div className="model-card__links">
                  <span>Узлы</span>
                  <div className="model-locations">
                    {model.profiles.length ? model.profiles.map(({ node, profile }) => (
                      <p key={node.id}>
                        <strong>{node.name}</strong>
                        <small>
                          RAM {compactNumber(node.memoryMb, " MiB")} · VRAM {node.vramMb ? compactNumber(node.vramMb, " MiB") : "—"}
                          {profile.parameterSize ? ` · ${profile.parameterSize}` : ""}
                          {profile.quantization ? ` · ${profile.quantization}` : ""}
                          {profile.benchmark ? ` · замеров · ${profile.benchmark.samples}` : " · без замеров"}
                        </small>
                      </p>
                    )) : <p>{model.nodes.length ? model.nodes.map((node) => node.name).join(", ") : "Модель не заявлена узлом"}</p>}
                  </div>
                </div>
                <div className="model-card__links">
                  <span>Агенты</span>
                  <p>{model.agents.length ? model.agents.map((agent) => agent.name).join(", ") : "Нет закреплённых агентов"}</p>
                </div>
                <footer className="model-card__footer">
                  <span>Узлы на связи · {model.onlineNodes.length} из {model.nodes.length}</span>
                  <span>Свободно мест · {model.capacity}</span>
                </footer>
              </article>
            );
          })}
        </section>
      )}

      <section className="auto-model-band">
        <Icon name="layers" size={22} />
        <div><h2>Автовыбор модели</h2><p>Агенты без закреплённой модели · {autoAgents.length}. {modelRouter.policy.enabled ? strategyCopy[modelRouter.policy.strategy] : "Правила выбора выключены"}.</p></div>
        <div>{autoAgents.slice(0, 8).map((agent) => <span key={agent.id}>{agent.name}</span>)}</div>
      </section>
      <ModelDataPolicies nodes={nodes} canManage={canManageDataPolicy} onChanged={onChanged} />
    </main>
  );
}
