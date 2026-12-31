import { matchesSearch, searchTerms } from "../searchText";
import { useEffect, useState } from "react";

import type { ComputeNode } from "../types";
import { api } from "../lib/api";
import { Icon } from "./Icon";
import { InventoryFilters } from "./InventoryFilters";
import { LocalWorkerLauncherPanel } from "./LocalWorkerLauncherPanel";
import { useRecoveryTarget, useRecoveryFocus } from "../hooks/useRecoveryTarget";

const connectCommand = `AGAT_COORDINATOR_URL=http://127.0.0.1:8787 \\
AGAT_ENROLLMENT_TOKEN=PASTE_ENROLLMENT_TOKEN_HERE \\
AGAT_WORKER_MODELS=llama3.2:latest \\
AGAT_EMBEDDING_MODELS=embeddinggemma \\
python3 workers/agat_worker.py`;

const statusCopy = {
  online: "Онлайн",
  sleeping: "Нет сигнала",
  offline: "Офлайн",
};

function relativeTime(value: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1_000));
  if (seconds < 60) return `${seconds} сек назад`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин назад`;
  return `${Math.floor(minutes / 60)} ч назад`;
}

function memory(value: number): string {
  if (!value) return "не указана";
  return value >= 1024 ? `${Math.round(value / 1024)} ГБ` : `${value} МБ`;
}

function Meter({ label, value }: { label: string; value: number }) {
  const normalized = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  return (
    <div className="fleet-meter">
      <span><b>{label}</b><em>{Math.round(normalized)}%</em></span>
      <div><i style={{ width: `${normalized}%` }} /></div>
    </div>
  );
}

interface NodesPageProps {
  nodes: ComputeNode[];
  models: string[];
  canReadWorkerPools: boolean;
  canManageGlobal: boolean;
  onChanged: () => Promise<void>;
}

export function NodesPage({ nodes, models, canManageGlobal, canReadWorkerPools, onChanged }: NodesPageProps) {
  const recovery = useRecoveryTarget();
  const requirements = [recovery.get("runtime"), recovery.get("profile"), recovery.get("embeddingModel")].filter(Boolean);
  const canManage = canManageGlobal;
  const [setup, setSetup] = useState(nodes.length === 0 || requirements.length > 0);
  const [status, setStatus] = useState<"all" | ComputeNode["status"]>("all");
  const [query, setQuery] = useState("");
  const [copyFailed, setCopyFailed] = useState(false);
  const setupOpen = setup || !nodes.length;
  const search = searchTerms(query);
  const visible = nodes.filter((node) =>
    (status === "all" || node.status === status) &&
    matchesSearch([node.name, node.platform, node.id, ...node.models, ...node.embeddingModels, ...node.agentRuntimes,
      ...node.agentRuntimeProfiles, node.labels.tools].join(" "), search),
  );
  const online = nodes.filter((node) => node.status === "online");
  const total = online.reduce((sum, node) => sum + node.maxConcurrency, 0);
  const free = online.reduce((sum, node) => sum + Math.max(0, node.maxConcurrency - node.usedConcurrency), 0);
  useEffect(() => {
    if (recovery.get("runtime") || recovery.get("profile") || recovery.get("embeddingModel")) setSetup(true);
  }, [recovery]);
  useRecoveryFocus(requirements.length && setupOpen ? "worker-setup" : null);

  const [copied, setCopied] = useState(false);
  const [wipeNodeId, setWipeNodeId] = useState<string | null>(null);
  const [wipeReason, setWipeReason] = useState("");
  const [wipeConfirmation, setWipeConfirmation] = useState("");
  const [wipeBusy, setWipeBusy] = useState(false);
  const [wipeError, setWipeError] = useState<string | null>(null);

  async function copyCommand() {
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(connectCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  }

  function armWipe(nodeId: string) {
    setWipeNodeId(nodeId);
    setWipeReason("");
    setWipeConfirmation("");
    setWipeError(null);
  }

  async function requestWipe(event: React.FormEvent, node: ComputeNode) {
    event.preventDefault();
    if (!canManage || wipeConfirmation !== node.name || wipeReason.trim().length < 3) return;
    setWipeBusy(true);
    setWipeError(null);
    try {
      await api.remoteWipeNode(node.id, wipeReason.trim());
      setWipeNodeId(null);
      setWipeReason("");
      setWipeConfirmation("");
      await onChanged();
    } catch (error) {
      setWipeError(error instanceof Error ? error.message : "Не удалось отправить запрос на удаление данных");
    } finally {
      setWipeBusy(false);
    }
  }

  return (
    <main className="main-column section-page admin-page" id="nodes">
      <div className="page-title page-title--section">
        <div>
          <h1>Вычислительные узлы</h1>
          <p>{nodes.length ? `Свободно мест для этапов на узлах онлайн · ${free} из ${total}` : "Нет подключённых узлов"}</p>
        </div>
        {nodes.length > 0 && (
          <button className="button button--secondary page-title__action page-title__action--always" type="button"
            aria-expanded={setupOpen} aria-controls="worker-setup" onClick={() => setSetup(!setupOpen)}>
            <Icon name={setupOpen ? "close" : canManage ? "plus" : "nodes"} size={18} />
            {setupOpen ? "Скрыть настройки" : canManage ? "Подключить узел" : "Локальные пулы"}
          </button>
        )}
      </div>

      <section id="worker-setup" hidden={!setupOpen} tabIndex={-1}>
        {requirements.length ? <p className="admin-hint">Для сценария нужна поддержка <strong>{requirements.join(", ")}</strong>.</p> : null}
        {canReadWorkerPools
          ? <LocalWorkerLauncherPanel nodes={nodes} knownModels={models} active={setupOpen} canManage={canManage} />
          : <p className="muted">Локальные пулы доступны администратору всех проектов.</p>}
        {canManage && (
          <section className="connect-node" id="connect-node">
            <div>
              <h2>Подключить через терминал</h2>
              <p>Запустите команду на машине с моделью. Укажите адрес координатора и установленные модели. Входящий порт открывать не нужно.</p>
              <p>Замените <code>PASTE_ENROLLMENT_TOKEN_HERE</code> токеном регистрации. В Kubernetes его выдаёт команда <code>npm run --silent k8s:enrollment-token</code> на машине координатора. Не используйте токен администратора.</p>
            </div>
            <div>
              <pre tabIndex={0}><code>{connectCommand}</code></pre>
              <button className="button button--secondary" type="button" onClick={() => void copyCommand()}>
                <Icon name={copied ? "check" : "copy"} size={16} />{copied ? "Скопировано" : "Скопировать команду"}
              </button>
              {copyFailed && <p role="alert">Нет доступа к буферу обмена. Выделите команду выше и скопируйте её вручную.</p>}
            </div>
          </section>
        )}
      </section>

      {nodes.length === 0 ? (
        <section className="large-empty-state large-empty-state--compact">
          <Icon name="nodes" size={31} />
          <h2>Здесь появятся подключённые узлы</h2>
          <p>{canManage ? "После регистрации список обновится автоматически." : "Попросите администратора подключить узел с локальной моделью."}</p>
        </section>
      ) : (
        <>
          <InventoryFilters<"all" | ComputeNode["status"]> label="Фильтры узлов" placeholder="Имя, модель или инструмент"
            query={query} onQuery={setQuery} active={status} onFilter={setStatus} visible={visible.length} total={nodes.length}
            filters={[
              { id: "all", label: "Все", count: nodes.length },
              { id: "online", label: statusCopy.online, count: online.length },
              { id: "sleeping", label: statusCopy.sleeping, count: nodes.filter((node) => node.status === "sleeping").length },
              { id: "offline", label: statusCopy.offline, count: nodes.filter((node) => node.status === "offline").length },
            ]} />
          <section className="fleet-grid" aria-label="Список вычислительных узлов">
          {visible.map((node) => (
            <article className={`fleet-card fleet-card--${node.status}`} key={node.id}>
              <div className="fleet-card__head">
                <div>
                  <span className={`status-dot status-dot--${node.status}`} />
                  <h2>{node.name}</h2>
                  <em>{statusCopy[node.status]}</em>
                </div>
                <span className="mono">Занято {node.usedConcurrency} / {node.maxConcurrency}</span>
              </div>
              <div className="fleet-card__identity">
                <p>{node.platform}</p>
                <span>{node.architecture || "архитектура не указана"}</span>
                <span>{node.cpuCores} CPU · {memory(node.memoryMb)}</span>
                <span>{node.gpu || "GPU не указан"}</span>
                <span>{node.trustKind === "hardware_attested" ? "Аппаратная аттестация" : node.trustKind === "runtime_attested" ? "Аттестация среды" : "Регистрация по токену"}</span>
                <span>Ключ · {{ active: "активен", wipe_pending: "ожидает удаления", wiped: "удалён", revoked: "отозван" }[node.credentialState]}</span>
              </div>
              {node.attestation ? (
                <div className="fleet-card__attestation">
                  <span>Аттестация устройства</span>
                  <strong>{node.attestation.provider} · {node.attestation.environment}</strong>
                  <small>{node.attestation.applicationId}</small>
                  <small>{node.attestation.hardwareBacked ? "Аппаратное подтверждение получено" : "Нет аппаратного подтверждения"}</small>
                </div>
              ) : null}
              <div className="fleet-card__meters">
                <Meter label="CPU" value={node.metrics.cpuPercent ?? 0} />
                <Meter label="RAM" value={node.metrics.memoryPercent ?? 0} />
                <Meter label="GPU" value={node.metrics.gpuPercent ?? 0} />
              </div>
              <div className="fleet-card__models">
                <span>Модели</span>
                <div>{node.models.length ? node.models.map((model) => <code key={model}>{model}</code>) : <em>любая / не указана</em>}</div>
              </div>
              <div className="fleet-card__models">
                <span>Модели для индексации</span>
                <div>{node.embeddingModels.length ? node.embeddingModels.map((model) => <code key={model}>{model}</code>) : <em>индексация отключена</em>}</div>
              </div>
              <div className="fleet-card__tools">
                <span>Инструменты</span>
                <div>
                  {node.labels.tools
                    ? node.labels.tools.split("+").filter(Boolean).map((tool) => <code key={tool}>{tool}</code>)
                    : <em>не подключены</em>}
                </div>
              </div>
              <div className="fleet-card__tools">
                <span>Среды выполнения</span>
                <div>
                  {node.agentRuntimes.map((runtime) => <code key={runtime}>{runtime}</code>)}
                </div>
              </div>
              <div className="fleet-card__tools">
                <span>Профили LangGraph</span>
                <div>
                  {node.agentRuntimeProfiles.length
                    ? node.agentRuntimeProfiles.map((profile) => <code key={profile}>{profile}</code>)
                    : <em>не поддерживаются</em>}
                </div>
              </div>
              {node.trustKind === "hardware_attested" ? (
                <div className="fleet-card__wipe">
                  {node.credentialState === "active" ? canManage && (
                    <button
                      className="button button--danger"
                      type="button"
                      disabled={wipeBusy}
                      title="Отозвать ключ узла и удалить управляемую модель"
                      onClick={() => armWipe(node.id)}
                    >
                      <Icon name="trash" size={14} />Удалить данные узла
                    </button>
                  ) : (
                    <p>Удаление данных · <strong>{node.credentialState}</strong>{node.wipe.requestedAt ? ` · ${relativeTime(node.wipe.requestedAt)}` : ""}</p>
                  )}
                  {wipeNodeId === node.id ? (
                    <form onSubmit={(event) => void requestWipe(event, node)}>
                      <p>Планировщик и API заданий сразу закроют доступ. При следующем подключении устройство удалит ключ, ссылку App Attest/Keystore и управляемую модель.</p>
                      <label className="field"><span>Причина</span><input required minLength={3} maxLength={500} value={wipeReason} onChange={(event) => setWipeReason(event.target.value)} /></label>
                      <label className="field"><span>Введите имя узла: {node.name}</span><input required autoComplete="off" value={wipeConfirmation} onChange={(event) => setWipeConfirmation(event.target.value)} /></label>
                      {wipeError ? <div className="fleet-card__wipe-error" role="alert">{wipeError}</div> : null}
                      <div>
                        <button className="button button--secondary" type="button" disabled={wipeBusy} onClick={() => setWipeNodeId(null)}>Отмена</button>
                        <button className="button button--danger" type="submit" disabled={wipeBusy || wipeConfirmation !== node.name || wipeReason.trim().length < 3}>{wipeBusy ? "Отзываем…" : "Подтвердить удаление"}</button>
                      </div>
                    </form>
                  ) : null}
                </div>
              ) : null}
              <footer><span>Последний сигнал</span><time className="mono">{relativeTime(node.lastSeen)}</time></footer>
            </article>
          ))}
          </section>
        </>
      )}
    </main>
  );
}
