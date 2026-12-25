import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";

import type { Agent, AgatRole, ComputeNode, CreateProcessRequest, KnowledgeCollection, ProcessDefinition, ProcessInputFile, ProcessTemplateCatalog, ProcessVersionDocument, ResultDestination, StartProcessRequest } from "../types";
import { DATA_CATEGORY_LABELS, DATA_CATEGORIES } from "../dataPolicy";
import { api } from "../lib/api";
import { CopyProjectLink } from "./CopyProjectLink";
import { publishedFormRoute } from "../navigation";
import {
  catalogProcessRequest,
  matchingTemplateAgents,
  suggestedProcessName,
  type CatalogProcessTemplate,
  type ProcessSource,
} from "../processTemplates";
import { Icon } from "./Icon";
import { KnowledgeCollectionPicker } from "./KnowledgeCollectionPicker";
import { ResultStorageFields } from "./ResultStorageFields";
import { ProcessTemplatePicker } from "./ProcessTemplatePicker";
import { ProcessInputField } from "./ProcessInputField";
import { ProcessPackInstaller } from "./ProcessPackInstaller";
import { ScenarioPreflightPanel } from "./ScenarioPreflightPanel";
import { useScenarioPreflight } from "../hooks/useScenarioPreflight";
import { recoveryTarget, scenarioStartAllowed } from "../scenarioPreflight";

import { LaunchReviewPanel, useLaunchReview } from "./LaunchReviewPanel";
import type { LaunchConfirmation } from "../lib/launchReview";

interface DialogStateProps {
  roles: AgatRole[];
  open: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
}

interface NewProcessDialogProps extends DialogStateProps {
  initialSource: ProcessSource;
  canRun: boolean;
  nodes: ComputeNode[];
  processes: ProcessDefinition[];
  agents: Agent[];
  onSubmit: (payload: CreateProcessRequest) => void;
  onPackInstalled: () => void;
  onPackRun: (runId: string) => void | Promise<void>;
}

export function NewProcessDialog({
  initialSource,
  open,
  busy: saving,
  error,
  processes,
  agents,
  nodes,
  canRun,
  onClose,
  onSubmit,
  roles,
  onPackInstalled,
  onPackRun,
}: NewProcessDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [source, setSource] = useState<ProcessSource>(initialSource);
  const [installing, setInstalling] = useState(false);
  const busy = saving || installing;
  const [projectTemplateId, setProjectTemplateId] = useState("");
  const projectTemplates = processes.filter((process) => process.isTemplate);
  const drafts = useRef<Partial<Record<ProcessSource, { name: string; description: string }>>>({});
  const processNames = processes.map((process) => process.name);
  const sources: { id: ProcessSource; label: string }[] = [
    { id: "pack", label: "Готовый отчёт" },
    { id: "catalog", label: "Каталог" },
    { id: "basic", label: "Базовая схема" },
    ...(projectTemplates.length ? [{ id: "project" as const, label: "Шаблон проекта" }] : []),
  ];
  const [catalog, setCatalog] = useState<ProcessTemplateCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selected, setSelected] = useState<CatalogProcessTemplate | null>(null);
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const preflight = useScenarioPreflight(
    "process-templates",
    selected?.id ?? null,
    {
      catalogTemplateVersion: selected?.version,
      templateBindings: bindings,
    },
    open && source === "catalog",
  );

  function switchSource(next: ProcessSource) {
    if (source === next) return;
    drafts.current[source] = { name, description };
    const draft = drafts.current[next];
    setName(draft?.name ?? (next === "basic" ? suggestedProcessName("Новый процесс", processNames) : ""));
    setDescription(draft?.description ?? "");
    setSource(next);
  }

  function selectProjectTemplate(id: string) {
    const template = projectTemplates.find((item) => item.id === id);
    if (!template) return;
    setProjectTemplateId(id);
    setName(suggestedProcessName(template.name, processNames));
    setDescription(template.description ?? "");
  }

  function recoverTemplate(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (href.startsWith("#processes")) {
      event.preventDefault();
      if (recoveryTarget(href).has("templateId")) {
        setSelected(null);
        setLoadAttempt((value) => value + 1);
        return;
      }
      const nodeId = recoveryTarget(href).get("nodeId");
      const roleId = selected?.stages.find((stage) => stage.id === nodeId)?.roleId;
      const control = roleId
        ? document.getElementById(`template-role-${roleId}`)
        : formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]');
      control?.focus();
      control?.scrollIntoView({ block: "center" });
    } else onClose();
  }

  useEffect(() => {
    if (!open || source !== "catalog") return;
    let cancelled = false;
    setCatalog(null);
    setCatalogError(null);
    void api
      .processTemplates()
      .then((result) => {
        if (!cancelled) setCatalog(result);
      })
      .catch((requestError: unknown) => {
        if (!cancelled)
          setCatalogError(requestError instanceof Error ? requestError.message : "Не удалось загрузить каталог");
      });
    return () => {
      cancelled = true;
    };
  }, [open, loadAttempt, source]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      formRef.current?.reset();
      drafts.current = {};
      setSource(initialSource);
      setProjectTemplateId("");
      setSelected(null);
      setBindings({});
      setName(initialSource === "basic" ? suggestedProcessName("Новый процесс", processNames) : "");
      setDescription("");
      dialog.showModal();
      dialog.scrollTop = 0;
    }
    if (!open && dialog.open) dialog.close();
  }, [open, initialSource]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || source === "pack" || !name.trim() || (source === "project" && !projectTemplateId)) return;
    const data = new FormData(event.currentTarget);
    if (source === "catalog") {
      if (selected)
        onSubmit(catalogProcessRequest(selected, name, description, bindings, data.get("isTemplate") === "on"));
      return;
    }
    onSubmit({
      name,
      description,
      templateId: String(data.get("templateId") ?? "") || undefined,
      isTemplate: data.get("isTemplate") === "on",
    });
  }

  function selectTemplate(template: CatalogProcessTemplate) {
    if (template.id === selected?.id) return;
    setSelected(template);
    setBindings(matchingTemplateAgents(template, agents));
    setName(suggestedProcessName(template.name, processNames));
    setDescription(template.description);
  }

  return (
    <dialog
      className="run-dialog process-dialog process-catalog-dialog"
      ref={dialogRef}
      aria-labelledby="new-process-dialog-title"
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
    >
      <form ref={formRef} onSubmit={submit}>
        <div className="dialog-head">
          <div>
            <h2 id="new-process-dialog-title">Новый процесс</h2>
          </div>
          <button className="icon-button" type="button" disabled={busy} onClick={onClose} aria-label="Закрыть">
            <Icon name="close" />
          </button>
        </div>
        <div className="process-source" role="group" aria-label="Источник процесса">
          {sources.map(({ id, label }) => (
            <button
              type="button"
              key={id}
              disabled={busy}
              aria-pressed={source === id}
              onClick={() => switchSource(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {source === "pack" && open ? (
          <ProcessPackInstaller
            roles={roles}
            nodes={nodes}
            canExecute={canRun}
            onBusy={setInstalling}
            onClose={onClose}
            onInstalled={onPackInstalled}
            onRun={onPackRun}
          />
        ) : null}
        {source === "catalog" ? (
          catalog ? (
            <ProcessTemplatePicker
              catalog={catalog}
              selected={selected}
              agents={agents}
              bindings={bindings}
              disabled={busy}
              onSelect={selectTemplate}
              onBindingChange={(roleId, agentId) => setBindings((current) => ({ ...current, [roleId]: agentId }))}
            />
          ) : catalogError ? (
            <div>
              <p className="form-error" role="alert">
                {catalogError}
              </p>
              <button
                type="button"
                className="button button--secondary"
                onClick={() => setLoadAttempt((value) => value + 1)}
              >
                Повторить загрузку каталога
              </button>
            </div>
          ) : (
            <p role="status">Загружаем каталог процессов…</p>
          )
        ) : null}
        {source === "catalog" && selected ? (
          <ScenarioPreflightPanel
            {...preflight}
            roles={roles}
            onRefresh={preflight.refresh}
            onRecover={recoverTemplate}
          />
        ) : null}
        {source === "project" && (
          <label className="field">
            <span>Шаблон проекта</span>
            <select
              name="templateId"
              value={projectTemplateId}
              required
              disabled={busy}
              onChange={(event) => selectProjectTemplate(event.target.value)}
            >
              <option value="" disabled>
                Выберите шаблон проекта
              </option>
              {projectTemplates.map((process) => (
                <option value={process.id} key={process.id}>
                  {process.name} · {process.publishedVersion ? `v${process.publishedVersion}` : "черновик"}
                </option>
              ))}
            </select>
          </label>
        )}
        {source !== "pack" && (source !== "catalog" || selected) && (source !== "project" || projectTemplateId) ? (
          <div className="process-create-fields" key={source}>
            <label className="field">
              <span>Название</span>
              <input
                name="name"
                required
                maxLength={100}
                placeholder="Например, еженедельный отчёт"
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={busy}
              />
            </label>
            <label className="field">
              <span>Описание</span>
              <textarea
                name="description"
                rows={2}
                maxLength={1_000}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Что автоматизирует процесс и какой результат считается готовым"
                disabled={busy}
              />
            </label>
            <label className="approval-toggle process-approval-toggle">
              <input type="checkbox" name="isTemplate" disabled={busy} />
              <span>
                <strong>Сохранить как шаблон</strong>
                <small>По этой схеме можно будет создавать другие процессы в проекте.</small>
              </span>
            </label>
            {source === "basic" ? (
              <div className="process-dialog__hint">
                <Icon name="shield" size={20} />
                <span>
                  <strong>Схема откроется в редакторе</strong>
                  <small>Этапы уже связаны. Публикация и запуск выполняются отдельно.</small>
                </span>
              </div>
            ) : null}
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button className="button button--secondary" type="button" onClick={onClose}>
                Отмена
              </button>
              <button
                className="button button--primary"
                type="submit"
                disabled={busy || !name.trim() || (source === "catalog" && (!catalog || !selected))}
              >
                <Icon name="plus" size={17} />
                {busy ? "Создаём…" : "Создать процесс"}
              </button>
            </div>
          </div>
        ) : null}
      </form>
    </dialog>
  );
}

interface StartProcessDialogProps extends DialogStateProps {
  projectId: string;
  shareProjectId?: string;
  onInputChange: () => void;
  showProcessId?: boolean;
  process: Pick<ProcessDefinition, "id" | "publishedVersion"> | null;
  collections: KnowledgeCollection[];
  onSubmit: (payload: StartProcessRequest, confirmation?: LaunchConfirmation) => Promise<void>;
}

export function StartProcessDialog({ projectId, process, showProcessId, shareProjectId, onInputChange, collections, open, busy, error, onClose, onSubmit, roles }: StartProcessDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [priority, setPriority] = useState(50);
  const [resultDestination, setResultDestination] = useState<ResultDestination>("artifacts");
  const [artifactPath, setArtifactPath] = useState("");
  const [selectedCollections, setSelectedCollections] = useState<string[]>([]);
  const [startMode, setStartMode] = useState<"queue" | "now">("now");
  const [versionInfo, setVersionInfo] = useState<Pick<ProcessVersionDocument, "name" | "version">>();
  const pinnedVersion = process?.publishedVersion || undefined;
  const versionReady = versionInfo?.version === (pinnedVersion ?? "draft");
  const versionLoaded = useCallback(({name, version, graph}: ProcessVersionDocument) => {
    setVersionInfo({name, version});
    setSelectedCollections(graph.requiredKnowledgeCollectionIds ?? []);
  }, []);
  const [inputReady, setInputReady] = useState(false);
  const [inputFiles, setInputFiles] = useState<ProcessInputFile[]>([]);
  const [publicConfirmed, setPublicConfirmed] = useState(false);

  const draftOnly = !process?.publishedVersion;
  const check = useScenarioPreflight("processes", process?.id ?? null, { version: pinnedVersion, knowledgeCollectionIds: selectedCollections }, open && versionReady && !draftOnly);
  const preflight = check.result && (check.result.version !== pinnedVersion || check.result.processId !== process?.id)
    ? {...check, result: null, error: "Проверка готовности относится к другому процессу или версии"}
    : check;
  const external = preflight.result?.externalModels ?? [];
  const recipients = [...new Set(external.map(c => c.reference))].sort();
  const protectedStart = preflight.result?.dataPolicy === "sensitive-v1" && preflight.result.version === pinnedVersion;
  const needsReview = external.length > 0 && !protectedStart;
  const review = useLaunchReview(projectId, process?.id ?? null, open && needsReview ? JSON.stringify([
    pinnedVersion, recipients, selectedCollections, startMode, priority, resultDestination, artifactPath,
  ]) : null);
  const valid = !busy && !!process && !draftOnly && versionReady && inputReady && scenarioStartAllowed(preflight.result, startMode);
  const resetReview = review.reset;
  const changeFiles = useCallback((files: ProcessInputFile[]) => {
    setInputFiles(files);
    resetReview();
    setPublicConfirmed(false);
    onInputChange();
  }, [onInputChange, resetReview]);
  useEffect(() => { if (error) preflight.refresh(); }, [error]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      formRef.current?.reset();
      setPriority(50);
      setResultDestination("artifacts");
      setArtifactPath("");
      setVersionInfo(undefined);
      setSelectedCollections([]);
      setStartMode("now");
      changeFiles([]);
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (valid && review.ready) void review.submit(request(event.currentTarget), onSubmit);
  }

  function preview() {
    const form = formRef.current;
    if (valid && form?.reportValidity()) void review.preview(request(form));
  }

  function request(form: HTMLFormElement): StartProcessRequest {
    const data = new FormData(form);
    return {
      input: String(data.get("input") ?? ""),
      ...(inputFiles.length ? { files: inputFiles } : {}),
      priority,
      resultDestination,
      artifactPath: resultDestination === "artifacts" ? artifactPath : "",
      knowledgeCollectionIds: selectedCollections,
      version: pinnedVersion,
      ...(needsReview ? {publicModelContext: recipients} : {}),
      ...(protectedStart ? {
        inputIsPublic: data.get("inputIsPublic") === "on",
        dataCategories: DATA_CATEGORIES.filter(category => data.getAll("dataCategories").includes(category)),
      } : {}),
      startMode,
    };
  }

  return (
    <dialog className="run-dialog process-dialog" ref={dialogRef} aria-labelledby="start-process-dialog-title" onCancel={onClose} onClose={onClose}>
      <form ref={formRef} onChangeCapture={review.edited} onSubmit={submit}>
        <div className="dialog-head">
          <div>
            <h2 id="start-process-dialog-title">{draftOnly ? "Входные данные процесса" : "Запустить процесс"}</h2>
            <p>{versionReady && versionInfo ? `${versionInfo.name} · ${draftOnly ? "черновик" : `версия ${pinnedVersion}`}` : "Входные данные процесса"}</p>
            {versionReady && showProcessId && <small className="process-field-help">ID {process?.id}</small>}
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Закрыть">
            <Icon name="close" />
          </button>
        </div>
        {open && versionReady && shareProjectId && process && pinnedVersion &&
          <CopyProjectLink kind="form" path={publishedFormRoute({projectId: shareProjectId, processId: process.id, version: pinnedVersion})} />}
        <ProcessInputField processId={process?.id ?? null} version={pinnedVersion ?? "draft"} onVersionLoaded={versionLoaded}
          open={open} busy={busy} onReadyChange={setInputReady} onFilesChange={changeFiles}
          onTextChange={() => { setPublicConfirmed(false); resetReview(); onInputChange(); }} />
        <fieldset className="data-policy-fields" hidden={!protectedStart} disabled={!protectedStart}>
          <legend>Публичность и чувствительность</legend>
          <label><input name="inputIsPublic" type="checkbox" checked={publicConfirmed} disabled={busy || !inputReady}
            onChange={event => setPublicConfirmed(event.target.checked)} /> Подтверждаю, что запрос и содержимое файлов общедоступны</label>
          <p>Облако доступно только после проверки всего контекста и публичности используемых документов. Отметки ниже усиливают ограничения.</p>
          <div className="data-policy-categories">{DATA_CATEGORIES.map(category => <label key={category}><input type="checkbox" name="dataCategories" value={category} />{DATA_CATEGORY_LABELS[category]}</label>)}</div>
        </fieldset>
        {draftOnly ? <p className="process-field-help">Шаблон сохранён в стартовом шаге. Запуск станет доступен после подготовки и публикации процесса.</p> : null}
        <label className="field">
          <span>Приоритет · {priority}</span>
          <input type="range" min="0" max="100" value={priority} onChange={(event) => setPriority(Number(event.target.value))} />
        </label>
        {versionReady && <KnowledgeCollectionPicker
          collections={collections}
          selectedIds={selectedCollections}
          onToggle={collectionId => {
            resetReview();
            setPublicConfirmed(false);
            setSelectedCollections(current => current.includes(collectionId)
              ? current.filter(id => id !== collectionId)
              : [...current, collectionId]);
          }}
        />}
        <ResultStorageFields
          destination={resultDestination}
          artifactPath={artifactPath}
          onDestinationChange={setResultDestination}
          onArtifactPathChange={setArtifactPath}
        />
        {!draftOnly && versionReady ? <ScenarioPreflightPanel {...preflight} roles={roles} onRefresh={preflight.refresh} onRecover={() => onClose()} /> : null}
        <label className="field"><span>Способ запуска</span><select value={startMode} onChange={(event) => setStartMode(event.target.value as "queue" | "now")} disabled={busy}>
          <option value="now">Выполнить сейчас</option><option value="queue">Поставить в очередь и ждать готовности</option>
        </select></label>
        {needsReview && <LaunchReviewPanel review={review} disabled={!valid} onPreview={preview}
          destinations={external.map(c => c.name + " (" + c.recipient + ")")} />}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" onClick={onClose}>Отмена</button>
          <button className="button button--primary" type="submit" disabled={!valid || !review.ready}>
            <Icon name="play" size={17} />{busy ? "Запускаем…" : startMode === "queue" ? "Поставить в очередь" : "Выполнить сейчас"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
