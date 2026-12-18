import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";

import type { Agent, AgatRole, CreateProcessRequest, KnowledgeCollection, ProcessDefinition, ProcessInputFile, ProcessTemplateCatalog, ProcessVersionDocument, ResultDestination, StartProcessRequest } from "../types";
import { DATA_CATEGORY_LABELS, DATA_CATEGORIES } from "../dataPolicy";
import { api } from "../lib/api";
import { publishedFormRoute } from "../navigation";
import { catalogProcessRequest, suggestedProcessName, type CatalogProcessTemplate } from "../processTemplates";
import { Icon } from "./Icon";
import { KnowledgeCollectionPicker } from "./KnowledgeCollectionPicker";
import { ResultStorageFields } from "./ResultStorageFields";
import { ProcessTemplatePicker } from "./ProcessTemplatePicker";
import { ProcessInputField } from "./ProcessInputField";
import { ProcessPackInstaller } from "./ProcessPackInstaller";
import { ScenarioPreflightPanel } from "./ScenarioPreflightPanel";
import { useScenarioPreflight } from "../hooks/useScenarioPreflight";
import { recoveryTarget, scenarioStartAllowed } from "../scenarioPreflight";

interface DialogStateProps {
  roles: AgatRole[];
  open: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
}

interface NewProcessDialogProps extends DialogStateProps {
  canRun: boolean;
  processes: ProcessDefinition[];
  agents: Agent[];
  onSubmit: (payload: CreateProcessRequest) => void;
  onPackInstalled: () => void;
  onPackRun: (runId: string) => void | Promise<void>;
}

export function NewProcessDialog({ open, busy, error, processes, agents, onClose, onSubmit, roles, canRun, onPackInstalled, onPackRun }: NewProcessDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [source, setSource] = useState("pack");
  const [catalog, setCatalog] = useState<ProcessTemplateCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selected, setSelected] = useState<CatalogProcessTemplate | null>(null);
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const preflight = useScenarioPreflight("process-templates", selected?.id ?? null, {
    catalogTemplateVersion: selected?.version, templateBindings: bindings,
  }, open && source === "catalog");

  function recoverTemplate(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (href.startsWith("#processes")) {
      event.preventDefault();
      if (recoveryTarget(href).has("templateId")) { setSelected(null); setLoadAttempt((value) => value + 1); return; }
      const nodeId = recoveryTarget(href).get("nodeId");
      const roleId = selected?.stages.find((stage) => stage.id === nodeId)?.roleId;
      const control = roleId ? document.getElementById(`template-role-${roleId}`) : formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]');
      control?.focus();
      control?.scrollIntoView({ block: "center" });
    } else onClose();
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCatalog(null);
    setCatalogError(null);
    void api.processTemplates().then((result) => {
      if (!cancelled) setCatalog(result);
    }).catch((requestError: unknown) => {
      if (!cancelled) setCatalogError(requestError instanceof Error ? requestError.message : "Не удалось загрузить каталог");
    });
    return () => { cancelled = true; };
  }, [open, loadAttempt]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      formRef.current?.reset();
      setSource("pack");
      setSelected(null);
      setBindings({});
      setName("");
      setDescription("");
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (source === "pack") return;
    const data = new FormData(event.currentTarget);
    if (source === "catalog") {
      if (selected) onSubmit(catalogProcessRequest(selected, name, description, bindings, data.get("isTemplate") === "on"));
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
    setBindings({});
    setName(suggestedProcessName(template.name, processes.map((process) => process.name)));
    setDescription(template.description);
  }

  return (
    <dialog className="run-dialog process-dialog process-catalog-dialog" ref={dialogRef} aria-labelledby="new-process-dialog-title" onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <form ref={formRef} onSubmit={submit}>
        <div className="dialog-head">
          <div><h2 id="new-process-dialog-title">Новый процесс</h2><p>Установите готовый пакет или выберите схему для настройки</p></div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Закрыть">
            <Icon name="close" />
          </button>
        </div>
        <label className="field">
          <span>Источник процесса</span>
          <select value={source} onChange={(event) => setSource(event.target.value)} disabled={busy}>
            <option value="pack">Готовый пакет: внутренний отчёт</option>
            <option value="catalog">Каталог типовых процессов</option>
            <option value="project">Шаблон проекта</option>
            <option value="basic">Базовый граф</option>
          </select>
        </label>
        {source === "pack" && open ? <ProcessPackInstaller canExecute={canRun} roles={roles} onClose={onClose} onInstalled={onPackInstalled} onRun={onPackRun} /> : null}
        {source === "catalog" ? (
          catalog ? <ProcessTemplatePicker catalog={catalog} selected={selected} agents={agents} bindings={bindings} disabled={busy}
            onSelect={selectTemplate} onBindingChange={(roleId, agentId) => setBindings((current) => ({ ...current, [roleId]: agentId }))} />
            : catalogError ? <div><p className="form-error" role="alert">{catalogError}</p><button type="button" className="button button--secondary" onClick={() => setLoadAttempt((value) => value + 1)}>Повторить загрузку каталога</button></div>
              : <p role="status">Загружаем каталог процессов…</p>
        ) : null}
        {source === "catalog" && selected ? <ScenarioPreflightPanel {...preflight} roles={roles} onRefresh={preflight.refresh} onRecover={recoverTemplate} /> : null}
        {source !== "pack" ? <>
        <label className="field">
          <span>Название</span>
          <input name="name" required maxLength={100} placeholder="Например, еженедельный отчёт" value={name} onChange={(event) => setName(event.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span>Описание</span>
          <textarea name="description" rows={2} maxLength={1_000} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Что автоматизирует процесс и какой результат считается готовым" disabled={busy} />
        </label>
        {source === "project" ? <label className="field">
          <span>Начать из шаблона</span>
          <select name="templateId" defaultValue="" required disabled={busy}>
            <option value="" disabled>Выберите шаблон проекта</option>
            {processes.filter((process) => process.isTemplate).map((process) => (
              <option value={process.id} key={process.id}>{process.name} · {process.publishedVersion ? `v${process.publishedVersion}` : "черновик"}</option>
            ))}
          </select>
          {processes.every((process) => !process.isTemplate) ? <small>В проекте пока нет шаблонов. Создайте процесс из каталога и отметьте «Сохранить как шаблон».</small> : null}
        </label> : null}
        <label className="approval-toggle process-approval-toggle">
          <input type="checkbox" name="isTemplate" disabled={busy} />
          <span><strong>Сохранить как шаблон</strong><small>Процесс появится в каталоге переиспользуемых заготовок.</small></span>
        </label>
        {source === "basic" ? <div className="process-dialog__hint">
          <Icon name="shield" size={20} />
          <span><strong>Безопасный стартовый шаблон</strong><small>Старт, агенты, условие, цикл с лимитом и завершение уже связаны.</small></span>
        </div> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" onClick={onClose}>Отмена</button>
          <button className="button button--primary" type="submit" disabled={busy || (source === "catalog" && (!catalog || !selected))}>
            <Icon name="plus" size={17} />{busy ? "Создаём…" : "Создать процесс"}
          </button>
        </div>
        </> : null}
      </form>
    </dialog>
  );
}

function SharePublishedForm({path}: {path: string}) {
  // Neither the current query nor the submitted answers belong in a shared link.
  const link = window.location.origin + "/" + path;
  const [copied, setCopied] = useState<boolean>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return <div className="share-form">
    <button className="button button--secondary" type="button" onClick={() => void copy()}>Скопировать ссылку на форму</button>
    {copied === true && <small role="status">Ссылка скопирована. Для запуска нужны права в этом проекте.</small>}
    {copied === false && <label className="field"><span>Скопируйте ссылку вручную</span>
      <textarea rows={3} readOnly value={link} onFocus={e => e.target.select()} />
    </label>}
  </div>;
}

interface StartProcessDialogProps extends DialogStateProps {
  shareProjectId?: string;
  onInputChange: () => void;
  showProcessId?: boolean;
  process: Pick<ProcessDefinition, "id" | "publishedVersion"> | null;
  collections: KnowledgeCollection[];
  onSubmit: (payload: StartProcessRequest) => void;
}

export function StartProcessDialog({ process, showProcessId, shareProjectId, onInputChange, collections, open, busy, error, onClose, onSubmit, roles }: StartProcessDialogProps) {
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
  const [consent, setConsent] = useState("");
  const changeFiles = useCallback((files: ProcessInputFile[]) => {
    setInputFiles(files);
    setConsent("");
    setPublicConfirmed(false);
    onInputChange();
  }, [onInputChange]);
  const draftOnly = !process?.publishedVersion;
  const check = useScenarioPreflight("processes", process?.id ?? null, { version: pinnedVersion, knowledgeCollectionIds: selectedCollections }, open && versionReady && !draftOnly);
  const preflight = check.result && (check.result.version !== pinnedVersion || check.result.processId !== process?.id)
    ? {...check, result: null, error: "Проверка готовности относится к другому процессу или версии"}
    : check;
  const external = preflight.result?.externalModels ?? [];
  const recipients = [...new Set(external.map(c => c.reference))].sort();
  const consentKey = JSON.stringify([pinnedVersion, recipients]);
  const protectedStart = preflight.result?.dataPolicy === "sensitive-v1" && preflight.result.version === pinnedVersion;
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
    if (busy || draftOnly || !versionReady || !inputReady || !scenarioStartAllowed(preflight.result, startMode)) return;
    const data = new FormData(event.currentTarget);
    onSubmit({
      input: String(data.get("input") ?? ""),
      ...(inputFiles.length ? { files: inputFiles } : {}),
      priority,
      resultDestination,
      artifactPath: resultDestination === "artifacts" ? artifactPath : "",
      knowledgeCollectionIds: selectedCollections,
      version: pinnedVersion,
      ...(external.length && !protectedStart && consent === consentKey ? {publicModelContext: recipients} : {}),
      ...(protectedStart ? {
        inputIsPublic: data.get("inputIsPublic") === "on",
        dataCategories: DATA_CATEGORIES.filter(category => data.getAll("dataCategories").includes(category)),
      } : {}),
      startMode,
    });
  }

  return (
    <dialog className="run-dialog process-dialog" ref={dialogRef} aria-labelledby="start-process-dialog-title" onCancel={onClose} onClose={onClose}>
      <form ref={formRef} onSubmit={submit}>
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
          <SharePublishedForm path={publishedFormRoute({projectId: shareProjectId, processId: process.id, version: pinnedVersion})} />}
        <ProcessInputField processId={process?.id ?? null} version={pinnedVersion ?? "draft"} onVersionLoaded={versionLoaded}
          open={open} busy={busy} onReadyChange={setInputReady} onFilesChange={changeFiles}
          onTextChange={() => { setPublicConfirmed(false); setConsent(""); onInputChange(); }} />
        {!protectedStart && external.length>0 && <label className="approval-toggle">
          <input type="checkbox" required name="publicModelContext" checked={consent === consentKey} disabled={busy || !inputReady}
            onChange={event => setConsent(event.target.checked ? consentKey : "")}/>
          <span><strong>Разрешаю передачу публичного контекста</strong>
          <small>Инструкции, данные и результаты шагов получат {external.map(c=>c.name+" ("+c.recipient+")").join(", ")}. Вызов может быть платным.</small></span>
        </label>}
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
            setConsent("");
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
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" onClick={onClose}>Отмена</button>
          <button className="button button--primary" type="submit" disabled={busy || !process || draftOnly || !versionReady || !inputReady || !scenarioStartAllowed(preflight.result, startMode)}>
            <Icon name="play" size={17} />{busy ? "Запускаем…" : startMode === "queue" ? "Поставить в очередь" : "Выполнить сейчас"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
