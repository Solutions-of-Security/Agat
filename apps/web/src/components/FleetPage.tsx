import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { api } from "../lib/api";
import type {
  ComputeNode,
  FleetSnapshot,
  Overview,
  ProjectFleetPolicy,
  RegisterWorkerReleaseRequest,
} from "../types";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { useRecoveryFocus, useRecoveryTarget } from "../hooks/useRecoveryTarget";

interface FleetPageProps {
  projectId: string;
  nodes: ComputeNode[];
  canManage: boolean;
  canManageGlobal: boolean;
  processRuntime: Overview["processRuntime"];
}

const sectionLinks = [
  ["fleet-process-runtime", "Процессы"],
  ["fleet-project-policy", "Очередь и лимиты"],
  ["fleet-releases", "Версии и обновления"],
  ["fleet-nodes", "Узлы"],
] as const;

const initialManifest = JSON.stringify(
  {
    schemaVersion: 1,
    releaseId: "worker-1.7.0",
    version: "1.7.0",
    artifactDigest: `sha256:${"0".repeat(64)}`,
    platforms: ["linux"],
    issuedAt: new Date().toISOString(),
    metadata: { channel: "stable" },
  },
  null,
  2,
);

function dateTime(value: string | null): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function shortId(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

export function FleetPage({ projectId, nodes, canManage, canManageGlobal, processRuntime }: FleetPageProps) {
  const requestAction = useActionDialog();
  const [snapshot, setSnapshot] = useState<FleetSnapshot | null>(null);
  const recovery = useRecoveryTarget();
  useRecoveryFocus(
    recovery.get("section") === "runtime"
      ? "fleet-process-runtime"
      : recovery.get("section") === "policy"
        ? "fleet-project-policy"
        : null,
    snapshot,
  );
  const [draft, setDraft] = useState<ProjectFleetPolicy | null>(null);
  const policy = draft ?? snapshot?.policy;
  const stale = !!draft && draft.revision !== snapshot?.policy.revision;
  const [loadError, setLoadError] = useState<string | null>(null);
  const requestId = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manifestText, setManifestText] = useState(initialManifest);
  const [releaseKeyId, setReleaseKeyId] = useState("");
  const [releaseSignature, setReleaseSignature] = useState("");
  const [provenanceText, setProvenanceText] = useState("");
  const [provenanceKeyId, setProvenanceKeyId] = useState("");
  const [provenanceSignature, setProvenanceSignature] = useState("");
  const [selectedRelease, setSelectedRelease] = useState<string | null>(null);
  const [rolloutRing, setRolloutRing] = useState("stable");
  const [percentage, setPercentage] = useState<number | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const id = ++requestId.current;
    try {
      const next = await api.fleet(signal);
      if (id !== requestId.current || signal?.aborted) return;
      setSnapshot(next);
      setLoadError(null);
    } catch (requestError) {
      if (signal?.aborted || id !== requestId.current) return;
      setLoadError(requestError instanceof Error ? requestError.message : "Не удалось загрузить состояние системы");
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(controller.signal);
    }, 10_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [load, projectId]);

  const readyReplicas = snapshot?.replicas.filter((replica) => replica.status === "ready").length ?? 0;
  const queued =
    snapshot?.queues.filter((queue) => queue.status === "queued").reduce((total, queue) => total + queue.count, 0) ?? 0;
  const activeReleases = snapshot?.releases.filter((release) => release.status === "active") ?? [];
  const currentRollout = useMemo(
    () =>
      snapshot?.rollouts.find((rollout) => rollout.region === snapshot.cell.region && rollout.ring === rolloutRing) ??
      null,
    [rolloutRing, snapshot],
  );
  const targetRelease = selectedRelease ?? currentRollout?.releaseId ?? "";
  const rolloutReleaseId = activeReleases.some((release) => release.id === targetRelease) ? targetRelease : "";
  const rolloutPercentage = currentRollout ? (percentage ?? currentRollout.percentage) : 100;

  function editPolicy(values: Partial<ProjectFleetPolicy>) {
    if (policy) setDraft({ ...policy, ...values });
  }

  async function savePolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policy || !draft || !canManage || stale) return;
    setBusy(true);
    setError(null);
    try {
      await api.updateFleetPolicy({
        homeRegion: policy.homeRegion.trim(),
        allowedRegions: policy.allowedRegions.map((region) => region.trim()).filter(Boolean),
        residencyDomain: policy.residencyDomain.trim(),
        queueName: policy.queueName.trim(),
        maxQueuedTasks: policy.maxQueuedTasks,
        maxRunningTasks: policy.maxRunningTasks,
        expectedRevision: policy.revision,
      });
      setDraft(null);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось обновить настройки проекта");
    } finally {
      setBusy(false);
    }
  }

  async function registerRelease(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManageGlobal) return;
    setBusy(true);
    setError(null);
    try {
      const manifest = JSON.parse(manifestText) as RegisterWorkerReleaseRequest["manifest"];
      const provenanceConfigured = Boolean(
        provenanceText.trim() || provenanceKeyId.trim() || provenanceSignature.trim(),
      );
      if (provenanceConfigured && !(provenanceText.trim() && provenanceKeyId.trim() && provenanceSignature.trim())) {
        throw new Error("Укажите подтверждение происхождения, идентификатор ключа и подпись вместе");
      }
      await api.registerWorkerRelease({
        manifest,
        keyId: releaseKeyId.trim(),
        signature: releaseSignature.trim(),
        ...(provenanceConfigured
          ? {
              provenance: {
                statement: JSON.parse(provenanceText) as NonNullable<
                  RegisterWorkerReleaseRequest["provenance"]
                >["statement"],
                keyId: provenanceKeyId.trim(),
                signature: provenanceSignature.trim(),
              },
            }
          : {}),
      });
      setReleaseSignature("");
      setProvenanceSignature("");
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось зарегистрировать подписанную версию");
    } finally {
      setBusy(false);
    }
  }

  async function revokeRelease(releaseId: string) {
    if (!canManageGlobal) return;
    const decision = await requestAction({
      title: "Немедленно отозвать версию?",
      description: "Узлы больше не смогут использовать эту подписанную версию.",
      subject: releaseId,
      subjectLabel: "Версия",
      impact: "Версия будет исключена из обновлений. Узлы на этой версии не пройдут дальнейшую проверку допуска.",
      recovery:
        "Отзыв необратим. Для возврата кода зарегистрируйте другую подписанную версию с новым идентификатором и контрольной суммой.",
      confirmLabel: "Отозвать версию",
      tone: "danger",
      input: {
        label: "Причина отзыва",
        placeholder: "Опишите уязвимость, инцидент или ошибку сборки",
        hint: "Причина появится в журнале аудита.",
        required: true,
        requiredMessage: "Укажите причину отзыва версии",
        maxLength: 1_000,
      },
    });
    if (!decision.confirmed || !decision.value) return;
    setBusy(true);
    setError(null);
    try {
      await api.revokeWorkerRelease(releaseId, decision.value);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось отозвать версию");
    } finally {
      setBusy(false);
    }
  }

  async function saveRollout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!snapshot || !canManage || !rolloutReleaseId) return;
    setBusy(true);
    setError(null);
    try {
      await api.updateWorkerRollout({
        releaseId: rolloutReleaseId,
        region: snapshot.cell.region,
        ring: rolloutRing.trim(),
        percentage: rolloutPercentage,
        expectedRevision: currentRollout?.revision ?? 0,
      });
      setPercentage(null);
      setSelectedRelease(null);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось изменить параметры развёртывания");
    } finally {
      setBusy(false);
    }
  }

  async function setRing(nodeId: string, ring: string) {
    if (!canManageGlobal) return;
    setBusy(true);
    setError(null);
    try {
      await api.setNodeRolloutRing(nodeId, ring);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось изменить группу обновлений узла");
    } finally {
      setBusy(false);
    }
  }

  if (!snapshot || !policy) {
    return (
      <main className="main-column section-page ha-page">
        <div className="process-page-loading">
          {loadError ? (
            <>
              <p role="alert">{loadError}</p>
              <button className="button button--secondary" onClick={() => void load()}>
                Повторить
              </button>
            </>
          ) : (
            <>
              <span className="boot-mark" />
              <strong>Загружаем состояние системы</strong>
            </>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="main-column section-page ha-page admin-page" id="fleet">
      <div className="page-title page-title--section">
        <div>
          <h1>Состояние системы</h1>
          <p>Отказоустойчивость, очереди проекта и обновления узлов</p>
        </div>
        <button
          className="button button--secondary page-title__action page-title__action--always"
          type="button"
          onClick={() => void load()}
          disabled={busy}
        >
          <Icon name="repeat" size={17} />
          Обновить
        </button>
      </div>

      <nav className="admin-jumps" aria-label="Перейти к настройкам системы">
        {sectionLinks.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              const section = document.getElementById(id);
              section?.scrollIntoView({ block: "start" });
              section?.focus({ preventScroll: true });
            }}
          >
            {label}
          </button>
        ))}
      </nav>

      {loadError && (
        <div className="ha-alert" role="alert">
          <Icon name="warning" size={17} />
          {loadError}
        </div>
      )}
      {error && (
        <div className="ha-alert" role="alert">
          <Icon name="warning" size={17} />
          {error}
        </div>
      )}
      {!snapshot.cell.haReady ? (
        <div className="ha-alert ha-alert--warning">
          <Icon name="warning" size={17} />
          Резервирование недоступно. Требуются PostgreSQL и хотя бы две действующие реплики координатора.
        </div>
      ) : null}

      <section className="ha-summary" aria-label="Состояние инфраструктуры">
        <div>
          <strong className={snapshot.cell.haReady ? "is-ok" : "is-warning"}>
            {snapshot.cell.haReady ? "Есть резерв" : "Без резерва"}
          </strong>
          <span>{snapshot.cell.stateStoreDriver}</span>
        </div>
        <div>
          <strong>
            {readyReplicas}/{snapshot.replicas.length}
          </strong>
          <span>реплики на связи</span>
        </div>
        <div>
          <strong>{queued}</strong>
          <span>в очереди проекта</span>
        </div>
        <div>
          <strong>{snapshot.auditExport.pending + snapshot.auditExport.delivering}</strong>
          <span>ожидают отправки в SIEM</span>
        </div>
      </section>

      <section className="ha-grid ha-grid--two">
        <article className="ha-card">
          <header>
            <div>
              <span className="eyebrow">РЕГИОН И ДОМЕН</span>
              <h2>
                {snapshot.cell.region} / {snapshot.cell.residencyDomain}
              </h2>
            </div>
            <code>{shortId(snapshot.cell.instanceId)}</code>
          </header>
          <div className="ha-replica-list">
            {snapshot.replicas.map((replica) => (
              <div key={replica.instanceId}>
                <span className={`status-dot status-dot--${replica.status === "ready" ? "online" : "offline"}`} />
                <code title={replica.instanceId}>{shortId(replica.instanceId)}</code>
                <span>{replica.stateStoreDriver}</span>
                <time>{dateTime(replica.lastSeen)}</time>
              </div>
            ))}
          </div>
        </article>

        <article className="ha-card">
          <header>
            <div>
              <span className="eyebrow">АУДИТ</span>
              <h2>Отправка в SIEM</h2>
            </div>
            <code>at-least-once</code>
          </header>
          <dl className="ha-metrics">
            <div>
              <dt>Ожидают</dt>
              <dd>{snapshot.auditExport.pending}</dd>
            </div>
            <div>
              <dt>Отправляются</dt>
              <dd>{snapshot.auditExport.delivering}</dd>
            </div>
            <div>
              <dt>Доставлены</dt>
              <dd>{snapshot.auditExport.delivered}</dd>
            </div>
            <div>
              <dt>С ошибкой / DLQ</dt>
              <dd>
                {snapshot.auditExport.dead} / {snapshot.auditExport.deadLetters}
              </dd>
            </div>
            <div>
              <dt>Первое в очереди</dt>
              <dd>{dateTime(snapshot.auditExport.oldestPendingAt)}</dd>
            </div>
            <div>
              <dt>Срок хранения</dt>
              <dd>
                {snapshot.auditExport.retention
                  ? `${snapshot.auditExport.retention.deliveredDays} дн. / ${snapshot.auditExport.retention.dlqDays} дн.`
                  : "—"}
              </dd>
            </div>
          </dl>
        </article>
      </section>

      <section className="ha-card" id="fleet-process-runtime" tabIndex={-1}>
        <header>
          <h2>Выполнение процессов</h2>
          <strong>
            {processRuntime.mode} · {processRuntime.connected ? "подключён" : "недоступен"}
          </strong>
        </header>
        {processRuntime.mode === "temporal" ? (
          <p>
            Пространство имён · {processRuntime.namespace}. Очередь · {processRuntime.taskQueue}.
          </p>
        ) : (
          <p>Ручные запуски используют базу данных. Для работы по расписанию нужен Temporal.</p>
        )}
        {!processRuntime.connected || processRuntime.mode !== "temporal" ? (
          <details className="ha-details">
            <summary>Как подключить расписания</summary>
            <p>
              Проверьте доступность Temporal, настройки координатора <code>AGAT_TEMPORAL_ENABLED</code>,{" "}
              <code>AGAT_TEMPORAL_ADDRESS</code>, <code>AGAT_TEMPORAL_NAMESPACE</code> и подключение исполнителя
              Temporal к <code>AGAT_TEMPORAL_TASK_QUEUE</code>.
            </p>
          </details>
        ) : null}
      </section>

      <section className="ha-card ha-policy-card" id="fleet-project-policy" tabIndex={-1}>
        <header>
          <div>
            <span className="eyebrow">НАСТРОЙКИ ПРОЕКТА · ВЕРСИЯ {policy.revision}</span>
            <h2>Очередь, лимиты и размещение данных</h2>
          </div>
          <code>{projectId}</code>
        </header>
        {stale && (
          <p className="admin-hint" role="alert">
            Другой администратор изменил настройки. Ваши значения остались в форме. Скопируйте нужные изменения и
            загрузите новую версию.
          </p>
        )}
        <form className="ha-form" onSubmit={savePolicy}>
          <label className="field">
            <span>Основной регион</span>
            <input
              value={policy.homeRegion}
              disabled={!canManage || busy}
              onChange={(event) => editPolicy({ homeRegion: event.target.value })}
            />
          </label>
          <label className="field">
            <span>Домен размещения</span>
            <input
              value={policy.residencyDomain}
              disabled={!canManage || busy}
              onChange={(event) => editPolicy({ residencyDomain: event.target.value })}
            />
          </label>
          <label className="field">
            <span>Разрешённые регионы через запятую</span>
            <input
              value={policy.allowedRegions.join(",")}
              disabled={!canManage || busy}
              onChange={(event) => editPolicy({ allowedRegions: event.target.value.split(",") })}
            />
          </label>
          <label className="field">
            <span>Имя очереди</span>
            <input
              value={policy.queueName}
              disabled={!canManage || busy}
              onChange={(event) => editPolicy({ queueName: event.target.value })}
            />
          </label>
          <label className="field">
            <span>Лимит незавершённых задач</span>
            <input
              type="number"
              min={1}
              max={100000}
              value={policy.maxQueuedTasks}
              disabled={!canManage || busy}
              onChange={(event) => editPolicy({ maxQueuedTasks: Number(event.target.value) })}
            />
          </label>
          <label className="field">
            <span>Лимит одновременных задач</span>
            <input
              type="number"
              min={1}
              max={10000}
              value={policy.maxRunningTasks}
              disabled={!canManage || busy}
              onChange={(event) => editPolicy({ maxRunningTasks: Number(event.target.value) })}
            />
          </label>
          {canManage && (
            <div className="admin-actions">
              {draft && (
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setDraft(null);
                    setError(null);
                  }}
                >
                  {stale ? "Загрузить новую версию" : "Отменить"}
                </button>
              )}
              <button className="button button--primary" type="submit" disabled={busy || !draft || stale}>
                <Icon name="save" size={16} />
                Сохранить настройки
              </button>
            </div>
          )}
        </form>
        <div className="ha-queue-list">
          {snapshot.queues.length ? (
            snapshot.queues.map((queue) => (
              <div key={`${queue.region}:${queue.queueName}:${queue.status}`}>
                <code>{queue.queueName}</code>
                <span>{queue.region}</span>
                <span>{queue.status}</span>
                <strong>{queue.count}</strong>
              </div>
            ))
          ) : (
            <p>Очередь проекта пуста.</p>
          )}
        </div>
      </section>

      <section className="ha-grid ha-grid--release" id="fleet-releases" tabIndex={-1}>
        <article className="ha-card">
          <header>
            <div>
              <span className="eyebrow">ПРОВЕРКА ПОДПИСИ</span>
              <h2>Версии ПО узлов</h2>
            </div>
            <strong>Активных · {activeReleases.length}</strong>
          </header>
          <div className="ha-release-list">
            {snapshot.releases.length ? (
              snapshot.releases.map((release) => (
                <div key={release.id} className={release.status === "revoked" ? "is-revoked" : ""}>
                  <div>
                    <strong>{release.version}</strong>
                    <code>{release.id}</code>
                  </div>
                  <span>{release.keyId}</span>
                  <code title={release.artifactDigest}>{shortId(release.artifactDigest)}</code>
                  <span className={release.provenanceVerified ? "is-ok" : "is-warning"}>
                    {release.provenanceVerified ? "SLSA проверено" : "Источник не подтверждён"}
                  </span>
                  <time>{dateTime(release.issuedAt)}</time>
                  {canManageGlobal && release.status === "active" ? (
                    <button
                      className="button button--danger"
                      type="button"
                      disabled={busy}
                      onClick={() => void revokeRelease(release.id)}
                    >
                      Отозвать
                    </button>
                  ) : (
                    <em>{release.status}</em>
                  )}
                </div>
              ))
            ) : (
              <p>Нет зарегистрированных версий.</p>
            )}
          </div>
          {canManageGlobal ? (
            <details className="ha-details">
              <summary>Зарегистрировать версию с подписью Ed25519</summary>
              <form className="ha-register-form" onSubmit={registerRelease}>
                <label className="field">
                  <span>Манифест · JSON</span>
                  <textarea value={manifestText} onChange={(event) => setManifestText(event.target.value)} />
                </label>
                <div>
                  <label className="field">
                    <span>Идентификатор ключа</span>
                    <input required value={releaseKeyId} onChange={(event) => setReleaseKeyId(event.target.value)} />
                  </label>
                  <label className="field">
                    <span>Подпись · base64</span>
                    <input
                      required
                      value={releaseSignature}
                      onChange={(event) => setReleaseSignature(event.target.value)}
                    />
                  </label>
                </div>
                <label className="field">
                  <span>Подтверждение происхождения OCI/SLSA · JSON</span>
                  <textarea
                    placeholder="Подтверждённые данные о происхождении сборки"
                    value={provenanceText}
                    onChange={(event) => setProvenanceText(event.target.value)}
                  />
                </label>
                <div>
                  <label className="field">
                    <span>Ключ подтверждения</span>
                    <input value={provenanceKeyId} onChange={(event) => setProvenanceKeyId(event.target.value)} />
                  </label>
                  <label className="field">
                    <span>Подпись подтверждения · base64</span>
                    <input
                      value={provenanceSignature}
                      onChange={(event) => setProvenanceSignature(event.target.value)}
                    />
                  </label>
                </div>
                <button className="button button--primary" type="submit" disabled={busy}>
                  Проверить и зарегистрировать
                </button>
              </form>
            </details>
          ) : null}
        </article>

        <article className="ha-card">
          <header>
            <div>
              <span className="eyebrow">ГРУППЫ УЗЛОВ</span>
              <h2>Поэтапное обновление</h2>
            </div>
            <code>{snapshot.cell.region}</code>
          </header>
          {!activeReleases.length ? (
            <p>После регистрации подписанной версии здесь можно выбрать группу узлов для обновления.</p>
          ) : (
            <form className="ha-rollout-form" onSubmit={saveRollout}>
              <label className="field">
                <span>Целевая версия</span>
                <select
                  value={rolloutReleaseId}
                  disabled={!canManage || busy}
                  onChange={(event) => setSelectedRelease(event.target.value)}
                >
                  <option value="">Выберите версию</option>
                  {activeReleases.map((release) => (
                    <option value={release.id} key={release.id}>
                      {release.version} · {release.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Группа обновлений</span>
                <input
                  value={rolloutRing}
                  disabled={!canManage || busy}
                  onChange={(event) => {
                    setRolloutRing(event.target.value);
                    setPercentage(null);
                    setSelectedRelease(null);
                  }}
                />
              </label>
              <label className="field">
                <span>Доля узлов · {rolloutPercentage}%</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={rolloutPercentage}
                  disabled={!canManage || busy || !currentRollout}
                  onChange={(event) => setPercentage(Number(event.target.value))}
                />
              </label>
              <p>
                {currentRollout
                  ? `Резервная версия · ${currentRollout.fallbackVersion ?? "не задана"} · Редакция ${currentRollout.revision}`
                  : "Первая версия применяется ко всем узлам выбранной группы."}
              </p>
              {canManage ? (
                <button
                  className="button button--primary"
                  type="submit"
                  disabled={
                    busy ||
                    !rolloutReleaseId ||
                    !rolloutRing.trim() ||
                    (currentRollout?.releaseId === rolloutReleaseId && currentRollout.percentage === rolloutPercentage)
                  }
                >
                  Применить обновление
                </button>
              ) : null}
            </form>
          )}
          <div className="ha-rollout-list">
            {snapshot.rollouts.map((rollout) => (
              <div key={rollout.id}>
                <code>{rollout.ring}</code>
                <strong>{rollout.percentage}%</strong>
                <span>{rollout.version}</span>
                <span>Резерв · {rollout.fallbackVersion ?? "—"}</span>
                <em>Ред. {rollout.revision}</em>
              </div>
            ))}
          </div>
        </article>
      </section>

      <section className="ha-card ha-workers" id="fleet-nodes" tabIndex={-1}>
        <header>
          <div>
            <span className="eyebrow">УЗЛЫ</span>
            <h2>Регионы, домены и версии</h2>
          </div>
          <strong>Всего · {nodes.length}</strong>
        </header>
        <div className="ha-worker-list">
          {nodes.map((node) => (
            <div key={node.id}>
              <span className={`status-dot status-dot--${node.status}`} />
              <strong>{node.name}</strong>
              <span>
                {node.region}/{node.residencyDomain}
              </span>
              <code>{node.release.id ?? "Без подписи"}</code>
              <span className={node.release.verified ? "is-ok" : "is-warning"}>
                {node.release.verified ? "Проверена" : "Без проверки"}
              </span>
              <span
                className={
                  node.trustKind === "shared_token" ||
                  (node.trustKind === "runtime_attested" && !node.runtimeAttestation?.verified)
                    ? "is-warning"
                    : "is-ok"
                }
              >
                {node.trustKind === "hardware_attested"
                  ? "Аттестация устройства"
                  : node.runtimeAttestation?.verified
                    ? "Аттестация среды"
                    : node.trustKind === "runtime_attested"
                      ? "Среда не проверена"
                      : "Общий токен"}
              </span>
              {canManageGlobal ? (
                <select
                  aria-label={`Группа обновлений узла ${node.name}`}
                  value={node.release.rolloutRing}
                  disabled={busy}
                  onChange={(event) => void setRing(node.id, event.target.value)}
                >
                  {[...new Set([node.release.rolloutRing, "canary", "stable"])].map((ring) => (
                    <option value={ring} key={ring}>
                      {ring}
                    </option>
                  ))}
                </select>
              ) : (
                <code>{node.release.rolloutRing}</code>
              )}
            </div>
          ))}
          {!nodes.length ? <p>Нет подключённых узлов.</p> : null}
        </div>
      </section>
    </main>
  );
}
