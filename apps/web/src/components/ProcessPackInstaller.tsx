import { useEffect, useMemo, useState } from "react";
import { activeProjectId } from "../lib/auth";
import { reportObservation } from "../reportUsage";
import { api } from "../lib/api";
import type { AgatRole, KnowledgeCollection, ComputeNode } from "../types";
import { isDocumentReportVersion, type ProcessPackCatalog, type ProcessPackHistoryEntry, type ProcessPackPreview } from "../processPacks";
import { scenarioStartAllowed } from "../scenarioPreflight";
import { sameInstallation } from "../reportTasks";
import { missingReportSettings, unavailableReportNote } from "../reportSetup";
import { ReportHandoff, useReportRecovery } from "./ReportHandoff";
import { useActionDialog } from "./ActionDialog";
import { ReportMetrics } from "./ReportMetrics";
import { ReportUsage } from "./ReportUsage";
import { ReportTaskForm } from "./ReportTaskForm";
import { ScenarioPreflightPanel } from "./ScenarioPreflightPanel";

const changeNames: Record<string, string> = { roles: "Роли и инструкции", knowledge: "Требования к источникам", tools: "Инструменты",
  schemas: "Правила входа и результата", process: "Шаги процесса", policies: "Ограничения и согласование", profile: "Профиль выполнения",
  evaluation: "Проверка качества", model: "Модель", knowledgeCollectionIds: "Выбранные коллекции" };

export function ProcessPackInstaller({ roles, nodes, canExecute, onBusy, onClose, onInstalled, onRun }: {
  nodes: ComputeNode[];
  onBusy: (busy: boolean) => void;
  canExecute: boolean;
  roles: AgatRole[]; onClose: () => void; onInstalled: () => void; onRun: (runId: string) => void | Promise<void>;
}) {
  const [catalog, setCatalog] = useState<ProcessPackCatalog | null>(null);
  const [history, setHistory] = useState<ProcessPackHistoryEntry[]>([]);
  const [collections, setCollections] = useState<KnowledgeCollection[]>([]);
  const [version, setVersion] = useState<number | null>(null);
  const [model, setModel] = useState("");
  const [collectionIds, setCollectionIds] = useState<string[]>([]);
  const [hasDraft, setHasDraft] = useState(false);
  const recover = useReportRecovery(hasDraft, onClose);
  const requestAction = useActionDialog();
  const [submitting, setSubmitting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [response, setResponse] = useState<{ key: string; value: ProcessPackPreview } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setBusy] = useState(false);
  const [catalogState, setCatalogState] = useState<"loading" | "ready" | "failed">("loading");
  const busy = working || catalogState === "loading";
  const [startMode, setStartMode] = useState<"now" | "queue">("now");
  const releases = catalog?.releases ?? [];
  const pack = releases.find(release => release.version === version) ?? null;
  const ownDocuments = pack?.knowledge.mode === "project_collections";
  const canPreview = Boolean(pack && model.trim() && (!ownDocuments || (collectionIds.length > 0 && collectionIds.length <= 20)));
  const available = nodes.filter((node) => node.status === "online" && node.agentRuntimes.includes("single"));
  const choices = [...new Set(available.flatMap((node) => node.models))];
  const resources = available.map((node) => [node.id, node.models, node.embeddingModels]);
  useEffect(() => {
    onBusy(working || submitting);
    return () => onBusy(false);
  }, [working, submitting, onBusy]);

  const key = JSON.stringify([pack?.id, pack?.version, pack?.manifestSha256, model, collectionIds, attempt, resources]);
  const preview = catalogState === "ready" && response?.key === key ? response.value : null;
  const installation = preview?.installation ?? pack?.installation;
  const active = preview ? preview.activeInstallation : catalog?.activeInstallation;
  const selectedIsActive = sameInstallation(installation, active);
  const definition = preview?.installedDefinition;
  const proof = definition?.definitionSha256;
  const revision = preview?.activeRevision;
  const verified = typeof proof === "string" && /^[0-9a-f]{64}$/.test(proof) && Array.isArray(definition?.issues)
    && definition.issues.length === 0 && typeof revision === "string" && /^[0-9a-f]{64}$/.test(revision)
    && typeof preview?.activeInstallation?.manifestSha256 === "string" && /^[0-9a-f]{64}$/.test(preview.activeInstallation.manifestSha256);
  const single = pack?.roles.length === 1;
  const modelLabel = single ? "Локальная модель автора отчёта" : "Локальная модель для трёх ролей";
  const canManage = roles.some(role => role === "admin" || role === "designer");
  const [project] = useState(activeProjectId);
  const usage = useMemo(() => catalog?.usageEnabled && ownDocuments && canExecute && pack
    ? reportObservation(project, pack.manifestSha256, undefined, "pack", api.reportUsageStart, activeProjectId)
    : undefined, [catalog?.usageEnabled, ownDocuments, canExecute, project, pack?.manifestSha256]);

  function refreshCatalog() {
    if (busy || submitting) return;
    setCatalogState("loading");
    setResponse(null);
    setCatalogAttempt(value => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void Promise.all([api.processPacks(controller.signal), api.knowledge(controller.signal), api.processPackHistory("internal-report", controller.signal)]).then(([value, knowledge, records]) => {
      if (controller.signal.aborted || project !== activeProjectId()) return;
      const supported = value.releases.filter(release => release.id === "internal-report"
        && (release.version === 1 || isDocumentReportVersion(release.version)));
      const selected = supported.find(release => release.version === (version ?? value.activeInstallation?.version ?? 2)) ?? supported[0];
      if (!selected) throw new Error("В каталоге нет поддерживаемых версий пакета");
      if (installation && !sameInstallation(selected.installation, installation)) {
        throw new Error("Не удалось подтвердить выбранную установку. Проверьте версию и источники ещё раз.");
      }
      setCatalogState("ready");
      setCatalog({ ...value, releases: supported }); setCollections(knowledge.collections); setHistory(records.history); setVersion(selected.version);
      setAttempt(current => current + 1);
      if (!catalog || selected.installation) {
        const ready = [...new Set(available
          .filter((node) => node.embeddingModels.includes(selected.defaults.embeddingModel))
          .flatMap((node) => node.models))];
        const detected = ready.length === 1 && !choices.includes(selected.defaults.model) ? ready[0] : undefined;
        setModel(selected.installation?.model ?? detected ?? selected.defaults.model);
        setCollectionIds(selected.knowledge.mode === "project_collections" ? selected.installation?.knowledgeCollectionIds ?? [] : []);
      }
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setCatalogState("failed");
      setError(cause instanceof Error ? cause.message : "Не удалось загрузить пакет и источники");
    });
    return () => controller.abort();
  }, [catalogAttempt]);

  useEffect(() => {
    const controller = new AbortController();
    if (catalogState !== "ready") return;
    setResponse(null); setError(null);
    if (!pack || !canPreview) return () => controller.abort();
    void (async () => {
      const usageRequestId = (!installation || selectedIsActive) && usage?.started() ? await usage.ensure() : undefined;
      if (controller.signal.aborted || project !== activeProjectId()) return;
      const value = await api.previewProcessPack(pack.id, { version: pack.version, manifestSha256: pack.manifestSha256, model,
        ...(ownDocuments ? { knowledgeCollectionIds: collectionIds, usageRequestId } : {}) }, controller.signal);
      if (!controller.signal.aborted) {
        rememberPreview(value);
      }
    })().catch((cause: unknown) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Проверка пакета недоступна"); });
    return () => controller.abort();
  }, [key, usage, project, catalogState]);

  async function selectVersion(nextVersion: number, selector: HTMLSelectElement) {
    const next = releases.find(release => release.version === nextVersion);
    if (!next || next.version === version || busy || submitting) return;
    if (hasDraft) {
      const {confirmed} = await requestAction({
        title: "Сменить версию и очистить поля?",
        description: `Откроется форма v${next.version}.`,
        impact: "Введённые поля не сохранятся.",
        recovery: "Чтобы продолжить с этим заданием, останьтесь в форме.",
        confirmLabel: "Сменить версию", cancelLabel: "Остаться в форме", tone: "warning",
      });
      if (!confirmed || !selector.isConnected || project !== activeProjectId()) return;
    }
    if (catalogState === "failed") setCatalogState("ready");
    setVersion(next.version); setModel(next.installation?.model ?? next.defaults.model);
    setCollectionIds(next.knowledge.mode === "project_collections" ? next.installation?.knowledgeCollectionIds ?? [] : []);
    setResponse(null); setError(null);
  }

  // A peer can install this exact configuration after the catalog was loaded.
  // Keep it mounted during a new check, with submission disabled until it returns.
  function rememberPreview(value: ProcessPackPreview) {
    setCatalog(current => current ? { ...current, activeInstallation: value.activeInstallation,
      releases: current.releases.map(release => release.version === value.manifest.version ? { ...release, installation: value.installation } : release) } : current);
    setResponse({ key, value });
  }

  function applyPreview(value: ProcessPackPreview) {
    rememberPreview(value);
    if (value.installation) setHistory(current => current.some(entry => entry.installation.version === value.installation!.version) ? current
      : [...current, { manifest: value.manifest, installation: value.installation! }].sort((a, b) => b.installation.version - a.installation.version));
    onInstalled();
  }

  async function install() {
    if (!pack || !preview || busy) return;
    setBusy(true); setError(null);
    try {
      const usageRequestId = await usage?.ensure();
      if (project !== activeProjectId()) return;
      applyPreview(await api.installProcessPack(pack.id, { version: pack.version, manifestSha256: pack.manifestSha256, model,
        ...(ownDocuments ? { knowledgeCollectionIds: collectionIds, usageRequestId } : {}) }));
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Установка не завершена. Обновите список и повторите."); }
    finally { setBusy(false); }
  }

  async function activate() {
    if (!pack || !installation || !preview?.activeInstallation || !verified || !preview.preflight.queueable
      || !canManage || busy || submitting || project !== activeProjectId()) return;
    setBusy(true); setError(null);
    try {
      const result = await api.activateProcessPack(pack.id, { version: pack.version, manifestSha256: pack.manifestSha256,
        expectedActiveManifestSha256: preview.activeInstallation.manifestSha256,
        expectedActiveRevision: revision, expectedDefinitionSha256: proof });
      if (project === activeProjectId()) applyPreview(result);
    } catch (cause) {
      if (project !== activeProjectId()) return;
      setError(cause instanceof Error ? cause.message : "Версия не переключена. Повторите проверку различий.");
      setResponse(null);
    }
    finally { setBusy(false); }
  }

  async function startExample() {
    if (!pack || !installation || !scenarioStartAllowed(preview?.preflight ?? null, startMode) || busy || ownDocuments) return;
    setBusy(true); setError(null);
    try {
      const instance = await api.startProcess(installation.processId, { input: pack.sample.input, version: installation.processVersion,
        knowledgeCollectionIds: installation.knowledgeCollectionIds, startMode, resultDestination: "history", priority: 50, artifactPath: "" });
      await onRun(instance.runId);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось запустить отчёт"); setResponse(null); }
    finally { setBusy(false); }
  }

  if (!pack) return <section aria-label="Установка пакета">{error ? <><p role="alert" className="form-error">{error}</p><button type="button" className="button" onClick={refreshCatalog}>Повторить загрузку пакета</button><ReportHandoff note={unavailableReportNote} /></> : <p role="status">Загружаем пакет и источники…</p>}</section>;
  return <section className="process-pack" aria-label="Установка пакета">
    <header><h3>{pack.name} <small>v{pack.version}</small></h3><p>{ownDocuments && pack.version !== 4 ? "Ваши документы → отчёт с источниками → проверка человеком → файл отчёта." : pack.description}</p><p className="muted">{ownDocuments ? single ? "Локальное выполнение · один автор" : "Локальное выполнение · три роли" : pack.execution}</p></header>
    <label className="field"><span>Версия пакета</span><select aria-label="Версия пакета" value={pack.version} disabled={busy || submitting} onChange={event => void selectVersion(Number(event.target.value), event.currentTarget)}>
      {releases.map(release => <option key={release.version} value={release.version}>v{release.version} — {release.name}{release.installation ? " · установлена" : ""}</option>)}
    </select></label>
    {active ? <p role="status">Активная версия пакета: v{active.version}.{selectedIsActive ? " Выбрана для новых задач." : ` Сейчас просматривается v${pack.version}.`}</p> : null}
    {ownDocuments ? <p className="muted">Качество этого профиля ещё требует проверки на ваших задачах. Готовность инфраструктуры и проверка чисел не заменяют решение владельца отчёта.</p> : null}
    <div className="process-pack__columns">
      <section><h4>Роли в пакете</h4><ul>{pack.roles.map(role => <li key={role.id}><strong>{role.name}</strong><p>{role.responsibility}</p></li>)}</ul></section>
      <section><h4>Знания и инструменты</h4><p>{pack.knowledge.description}</p><ul>{pack.knowledge.documents.map(document => <li key={document.sourceUri}>{document.name}</li>)}</ul><ul>{pack.tools.map(tool => <li key={tool.id}><strong>{tool.name}.</strong> {tool.requirement}</li>)}</ul></section>
    </div>
    {ownDocuments ? <fieldset className="process-pack__sources" disabled={busy || Boolean(installation)}
      onChangeCapture={() => { if (!usage?.started()) void usage?.ensure(); }}><legend>Документы для отчёта</legend>
      {!installation && <p>Выберите от 1 до 20 коллекций текущего проекта. После установки v{pack.version} модель и набор коллекций этой версии изменить нельзя. Для примера используйте отдельный учебный проект.</p>}
      {collections.length ? collections.map(collection => <label key={collection.id} className="process-pack__collection">
        <input type="checkbox" checked={collectionIds.includes(collection.id)} onChange={event => setCollectionIds(current => event.target.checked ? [...current, collection.id].sort() : current.filter(id => id !== collection.id))} />
        <span><strong>{collection.name}</strong><small>{collection.documentCount} документов · готово {collection.readyDocuments} · поисковый индекс {collection.embeddedChunks}/{collection.chunkCount}</small></span>
      </label>) : <p>Коллекций пока нет. Добавьте документы в разделе «Знания», затем вернитесь к установке.</p>}
      {installation?.knowledgeCollectionIds.filter(id => !collections.some(collection => collection.id === id)).map(id => <p className="form-error" key={id}>Коллекция {id} недоступна. Восстановите источник или опубликуйте исправленный процесс.</p>)}
    </fieldset> : null}
    {ownDocuments ? <div className="process-pack__source-actions"><a className="button button--secondary" href="#knowledge" onClick={recover}>Добавить документы</a><button type="button" className="button button--secondary" disabled={busy || submitting} onClick={refreshCatalog}>Обновить список источников</button></div> : null}
    <details><summary>Правила и границы пакета</summary><ul>{pack.policies.map(policy => <li key={policy}>{policy}</li>)}</ul><p>{pack.id === "internal-report" && pack.version === 4
      ? "Экспериментальный профиль. Заголовки нужны в первой строке. Для каждого периода нужна одна строка по группе. Модель должна сослаться на найденные фрагменты. Координатор дополнительно проверит выбранные таблицы на дубликаты."
      : pack.limitations}</p></details>
    {!ownDocuments ? <details><summary>Учебные данные и ожидаемые расчёты</summary><p>{pack.sample.input}</p>{pack.knowledge.documents.map(document => <div key={document.sourceUri}><strong>{document.name}</strong><pre>{document.content}</pre></div>)}<p>{pack.sample.expected}</p></details> : null}
    <label className="field"><span>{modelLabel}</span><input list="pack-models" aria-label={modelLabel} value={model} maxLength={100} disabled={busy || Boolean(installation)} onChange={event => setModel(event.target.value)} />
      <datalist id="pack-models">{choices.map((choice) => <option key={choice} value={choice} />)}</datalist>
      <small>Выберите модель из списка или укажите её точное имя на узле.{!ownDocuments ? ` Embeddings: ${pack.defaults.embeddingModel}.` : " Модели embeddings зависят от выбранных коллекций."}</small></label>
    {installation ? <p role="status">Пакет установлен в текущем проекте. Версия процесса: v{installation.processVersion}.</p> : <p>{ownDocuments ? single ? "Установка создаст одного агента и опубликованный процесс с выбранными источниками." : "Установка создаст 3 агента и опубликованный процесс с выбранными источниками." : "Установка создаст 3 агента, коллекцию с 2 документами и опубликованный процесс."} Запуск выполняется отдельно.</p>}
    {preview?.changes.length ? <section className="process-pack__changes" aria-label="Различия версий"><h4>Изменения относительно активной v{active?.version}</h4>
      <ul>{preview.changes.map(change => <li key={change.section}>{changeNames[change.section] ?? change.section}</li>)}</ul>
      <p>Обновление создаёт отдельный процесс. Работающие задачи и ваши черновики сохраняются.</p>
      <details><summary>Точные значения до и после</summary>{preview.changes.map(change => <section key={change.section}><h5>{changeNames[change.section] ?? change.section}</h5><p>Было</p><pre>{JSON.stringify(change.before, null, 2)}</pre><p>Будет</p><pre>{change.after === null && change.section === "knowledgeCollectionIds" ? "Учебная коллекция будет создана при установке" : JSON.stringify(change.after, null, 2)}</pre></section>)}</details>
    </section> : null}
    {canPreview ? <ScenarioPreflightPanel report={ownDocuments} refreshDisabled={busy || submitting} result={preview?.preflight ?? null} error={error} roles={roles} onRefresh={() => catalogState === "failed" ? refreshCatalog() : setAttempt(value => value + 1)} onRecover={(event, href) => {
      if (href.includes("packId=")) { event.preventDefault(); document.getElementById("install-report-pack")?.focus(); }
      else void recover(event, href);
    }} /> : <p role={error ? "alert" : "status"} className={error ? "form-error" : "muted"}>{error ?? (!model.trim() ? "Укажите модель для проверки готовности." : "Выберите от 1 до 20 коллекций для проверки готовности.")}</p>}
    {ownDocuments && !canPreview ? <ReportHandoff note={error ? unavailableReportNote
      : missingReportSettings(!model.trim(), !collectionIds.length || collectionIds.length > 20)} /> : null}
    {canManage && installation && !selectedIsActive && preview?.preflight.queueable && (!verified || !preview.activeInstallation)
      ? <p role="alert" className="form-error">Не удалось подтвердить состав и текущую версию пакета. Нажмите «Проверить снова». Если сообщение останется, проверьте версию координатора.</p>
      : null}
    <div className="dialog-actions">
      {!installation ? <button id="install-report-pack" className="button button--primary" type="button" disabled={busy || !preview || !canManage} onClick={() => void install()}>{busy ? "Устанавливаем…" : "Установить пакет"}</button> : <>
        <a className="button button--secondary" href={`#processes?processId=${encodeURIComponent(installation.processId)}&tab=readiness`} onClick={recover}>Открыть процесс</a>
        {!selectedIsActive ? <button type="button" className="button button--secondary" disabled={busy || submitting || !canManage || !verified || !preview?.activeInstallation || !preview.preflight.queueable} onClick={() => void activate()}>{active && pack.version < active.version ? `Вернуться к v${pack.version}` : `Переключить на v${pack.version}`}</button> : null}
      </>}
    </div>
    {installation && ownDocuments && !canExecute ? <p>Для запуска отчёта нужен оператор с правом запуска задач.</p> : null}
    {installation && (canManage || roles.includes("auditor")) && (ownDocuments
      ? <ReportMetrics key={installation.processId} processId={installation.processId} />
      : <ReportUsage key={installation.processId} />)}
    {installation && canExecute ? ownDocuments
      ? <ReportTaskForm onDraftChange={setHasDraft} key={JSON.stringify([project, installation.processId, installation.manifestSha256])} installation={installation} tracked={selectedIsActive}
          onSubmitting={setSubmitting} onPackChanged={() => setAttempt(value => value + 1)}
          example={preview?.example} onExamplePreview={rememberPreview}
          onRejected={result => setResponse(current => current && current.value === preview
            ? { key, value: { ...current.value, preflight: result } } : current)}
          preflight={preview?.preflight ?? null} disabled={busy} onRun={onRun} observation={usage} />
      : <section className="process-pack__request" aria-label="Задание для отчёта">
        <h4>Учебный пример</h4>
        <div className="dialog-actions"><label className="field"><span>Режим запуска примера</span><select value={startMode} disabled={busy} onChange={event => setStartMode(event.target.value as "now" | "queue")}><option value="now">Выполнить сейчас</option><option value="queue">Ожидать готовности в очереди</option></select></label>
          <button type="button" className="button button--primary" disabled={busy || !scenarioStartAllowed(preview?.preflight ?? null, startMode)} onClick={() => void startExample()}>{startMode === "queue" ? "Поставить пример в очередь" : "Запустить пример"}</button>
        </div>
      </section> : null}
    {installation && pack.version === 1 ? <p><a href="#evals?release=internal-report" onClick={recover}>Согласование и публикация учебного пакета</a></p> : null}
    {history.length ? <details className="process-pack__history"><summary>История установок ({history.length})</summary><ul>{history.map(entry => <li key={entry.installation.version}>
      <strong>v{entry.installation.version} · {entry.manifest.name}</strong><p>{entry.installation.model} · {new Date(entry.installation.installedAt).toLocaleString("ru-RU")}</p>
      <small>Manifest SHA-256: <code>{entry.installation.manifestSha256}</code></small><p><a href={`#processes?processId=${encodeURIComponent(entry.installation.processId)}&tab=versions`} onClick={recover}>Версия процесса v{entry.installation.processVersion}</a></p>
    </li>)}</ul></details> : null}
  </section>;
}
