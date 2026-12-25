import { useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";

import {
  RUN_PRIORITY_VALUES,
  buildCreateRunRequest,
  initialRunAgentIds,
  moveRunAgent,
  normalizeRunPriority,
  priorityPresetForValue,
  suggestedRunName,
  type RunPreset,
  type RunPriorityPreset,
} from "../newRunFlow";
import { agentAvailability, defaultAgent } from "../agentAvailability";
import type {
  Agent,
  ComputeNode,
  CreateRunRequest,
  KnowledgeCollection,
  ResultDestination,
  SchedulerMode,
} from "../types";
import { Icon } from "./Icon";
import { KnowledgeCollectionPicker } from "./KnowledgeCollectionPicker";
import { LaunchReviewPanel, useLaunchReview } from "./LaunchReviewPanel";
import type { LaunchConfirmation } from "../lib/launchReview";

interface NewRunDialogProps {
  projectId: string;
  connections?: import("../types").ModelConnection[];
  open: boolean;
  agents: Agent[];
  collections: KnowledgeCollection[];
  preset: RunPreset;
  nodes: ComputeNode[];
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: CreateRunRequest, confirmation?: LaunchConfirmation) => Promise<void>;
}

type WizardStep = 1 | 2 | 3;

interface FieldErrors {
  input?: string;
  agents?: string;
}

const wizardSteps: Array<{ id: WizardStep; label: string }> = [
  { id: 1, label: "Задача" },
  { id: 2, label: "Цепочка" },
  { id: 3, label: "Проверка" },
];

const modeOptions: Array<{ id: SchedulerMode; label: string }> = [
  { id: "sequential", label: "По порядку" },
  { id: "auto", label: "Авто" },
  { id: "parallel", label: "Параллельно" },
];

const priorityOptions: Array<{ id: RunPriorityPreset; label: string }> = [
  { id: "normal", label: "Обычный" },
  { id: "high", label: "Высокий" },
  { id: "urgent", label: "Срочный" },
];

function collectionCountLabel(count: number) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} коллекция`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} коллекции`;
  return `${count} коллекций`;
}

export function NewRunDialog({
  projectId,
  connections = [],
  open,
  agents,
  collections,
  nodes,
  preset,
  busy,
  error,
  onClose,
  onSubmit,
}: NewRunDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const taskInputRef = useRef<HTMLTextAreaElement>(null);
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const [step, setStep] = useState<WizardStep>(1);
  const [name, setName] = useState("");
  const [input, setInput] = useState("");
  const [mode, setMode] = useState<SchedulerMode>("sequential");
  const [priority, setPriority] = useState(RUN_PRIORITY_VALUES.normal);
  const [approvalRequired, setApprovalRequired] = useState(true);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [selectedCollections, setSelectedCollections] = useState<string[]>([]);
  const [resultDestination, setResultDestination] = useState<ResultDestination>("history");
  const [artifactPath, setArtifactPath] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const availability = useMemo(() => agentAvailability(agents, nodes, connections), [agents, nodes, connections]);
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const collectionsById = useMemo(
    () => new Map(collections.map((collection) => [collection.id, collection])),
    [collections],
  );
  const selectedAgentRecords = selectedAgents.flatMap((id) => {
    const agent = agentsById.get(id);
    return agent ? [agent] : [];
  });
  const availableAgents = agents.filter((agent) => !selectedAgents.includes(agent.id));
  const selectedCollectionRecords = selectedCollections.flatMap((id) => {
    const collection = collectionsById.get(id);
    return collection ? [collection] : [];
  });
  const agentDefinitionsReady = selectedAgentRecords.length === selectedAgents.length && selectedAgents.length > 0;
  const knowledgeFailed = selectedCollectionRecords.some(collection => (collection.failedDocuments ?? 0) > 0);
  const knowledgeReady = !knowledgeFailed && selectedCollectionRecords.length === selectedCollections.length
    && selectedCollectionRecords.every((collection) => collection.chunkCount > 0 && collection.embeddedChunks === collection.chunkCount);
  const agentModel = (agent:Agent) => connections.find(c=>c.reference===agent.model)?.name ?? agent.model ?? "Автовыбор модели";
  const selectedConnections = connections.filter(c=>selectedAgentRecords.some(agent=>agent.model===c.reference));
  const external = selectedConnections.filter(c=>!c.local);
  const recipients = external.map(c => c.consentReference ?? c.reference + ":" + c.revision);
  const review = useLaunchReview(projectId, null, open && step === 3 && external.length ? JSON.stringify([
    recipients, selectedAgentRecords.map(a => [a.id, a.model, a.updatedAt, a.name, a.systemPrompt]),
    selectedConnections.map(c => [c.reference, c.enabled, c.revision]), selectedCollections,
    priority, approvalRequired, resultDestination, artifactPath,
  ]) : null);
  const inputLength = input.trim().length;
  const inputError = inputLength > 100_000 ? "Сократите задачу до 100 000 символов." : fieldErrors.input;
  const valid = !selectedConnections.some((connection) => !connection.enabled)
    && !(selectedConnections.length && selectedCollections.length)
    && Boolean(inputLength && !inputError && agentDefinitionsReady && knowledgeReady);
  const canLaunch = valid && (step !== 3 || review.ready);
  const hasWaitingAgents = selectedAgentRecords.some((agent) => !availability.get(agent.id));
  const launchName = name.trim() || suggestedRunName(selectedAgentRecords[0]?.name ?? "Запуск", openedAt);
  const priorityPreset = priorityPresetForValue(priority);
  const finalAgentName = selectedAgentRecords.at(-1)?.name ?? "Финальный агент";
  const chainSummary = selectedAgentRecords.map((agent) => agent.name).join(" → ") || "Цепочка не собрана";
  const knowledgeSummary =
    selectedCollectionRecords.length > 0
      ? selectedCollectionRecords.map((collection) => collection.name).join(", ")
      : "Не подключены";

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      const fromOverview = Boolean(preset.input?.trim() && preset.input.trim().length <= 100_000);
      setOpenedAt(new Date());
      setStep(fromOverview ? 2 : 1);
      setName("");
      setInput(preset.input ?? "");
      setMode("sequential");
      setPriority(RUN_PRIORITY_VALUES.normal);
      setApprovalRequired(true);
      const preferred = defaultAgent(agents, availability);
      setSelectedAgents(preset.agentIds ?? initialRunAgentIds(agents, preferred ? [preferred.id] : []));
      setSelectedCollections(preset.knowledgeCollectionIds ?? []);
      setResultDestination("history");
      setArtifactPath("");
      setFieldErrors({});
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [agents, availability, preset, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const target = step === 1 ? taskInputRef.current : stepHeadingRef.current;
    target?.focus({ preventScroll: true });
    dialogRef.current?.querySelector(".run-wizard__content")?.scrollTo(0, 0);
  }, [open, step]);

  function goToStep(nextStep: WizardStep) {
    setFieldErrors({});
    setStep(nextStep);
  }

  function continueFromTask() {
    const nextErrors: FieldErrors = {};
    if (inputError) nextErrors.input = inputError;
    if (!inputLength) nextErrors.input = "Опишите задачу и ожидаемый результат.";
    setFieldErrors(nextErrors);

    if (nextErrors.input) {
      taskInputRef.current?.focus();
      return;
    }
    setStep(2);
  }

  function continueFromChain() {
    if (selectedAgents.length === 0) {
      setFieldErrors({ agents: "Добавьте хотя бы одного агента в цепочку." });
      return;
    }
    setFieldErrors({});
    setStep(3);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step === 1) {
      continueFromTask();
      return;
    }
    if (step === 2) {
      continueFromChain();
      return;
    }
    launch();
  }

  function launch() {
    if (busy || !canLaunch) return;
    if (external.length > 0 && step !== 3) {
      goToStep(3);
      return;
    }
    void review.submit(request(), onSubmit);
  }

  function request(): CreateRunRequest {
    return { ...buildCreateRunRequest({
      name: launchName,
      input,
      executionMode: mode,
      priority,
      approvalRequired,
      agentIds: selectedAgents,
      resultDestination,
      artifactPath,
      knowledgeCollectionIds: selectedCollections,
    }), ...(external.length ? {publicModelContext: recipients} : {}) };
  }

  function addAgent(agentId: string) {
    setSelectedAgents((current) => (current.includes(agentId) ? current : [...current, agentId]));
    setFieldErrors((current) => ({ ...current, agents: undefined }));
  }

  function removeAgent(agentId: string) {
    setSelectedAgents((current) => current.filter((id) => id !== agentId));
  }

  function toggleCollection(collectionId: string) {
    setSelectedCollections((current) =>
      current.includes(collectionId) ? current.filter((id) => id !== collectionId) : [...current, collectionId],
    );
  }

  function closeDialog() {
    if (!busy) onClose();
  }

  const knowledgePicker = (
    <details className="run-wizard__knowledge" key={openedAt.getTime()}>
      <summary>
        <Icon name="knowledge" size={19} />
        <span>
          <strong>{selectedCollections.length ? "Знания для задачи" : "Подключить знания"}</strong>
          <small>
            {selectedCollections.length === 0 ? "Необязательно" :
              knowledgeReady ? knowledgeSummary : `${collectionCountLabel(selectedCollections.length)} · Проверьте выбор`}
          </small>
        </span>
        <Icon name="down" size={17} />
      </summary>
      <KnowledgeCollectionPicker
        collections={collections}
        selectedIds={selectedCollections}
        onToggle={toggleCollection}
      />
    </details>
  );

  return (
    <dialog
      className="run-dialog run-wizard-dialog"
      ref={dialogRef}
      aria-labelledby="new-run-dialog-title"
      aria-describedby="new-run-dialog-description"
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
      onClose={onClose}
    >
      <form className="run-wizard" data-step={step} onChangeCapture={review.edited} onSubmit={submit} noValidate>
        <div className="dialog-head run-wizard__head">
          <div>
            <h2 id="new-run-dialog-title">Новый запуск</h2>
            <p id="new-run-dialog-description">
              <span className="run-wizard__desktop-copy">
                {step === 1 ? "Запустите задачу сразу или настройте цепочку агентов." : "Настройка цепочки агентов"}
              </span>
              <span className="run-wizard__mobile-copy">
                {step === 1 ? "Можно запустить сразу" : `Шаг ${step} из 3`}
              </span>
            </p>
          </div>
          <button className="icon-button" type="button" onClick={closeDialog} disabled={busy} aria-label="Закрыть">
            <Icon name="close" />
          </button>
        </div>

        {step > 1 && (
          <ol className="run-wizard__steps" aria-label="Шаги создания запуска">
            {wizardSteps.map((item) => {
              const completed = step > item.id;
              const current = step === item.id;
              return (
                <li
                  className={completed ? "is-completed" : current ? "is-current" : ""}
                  aria-current={current ? "step" : undefined}
                  key={item.id}
                >
                  <span>{completed ? <Icon name="check" size={16} /> : item.id}</span>
                  <strong>{item.label}</strong>
                </li>
              );
            })}
          </ol>
        )}

        <div className="run-wizard__content">
          {step === 1 ? (
            <section className="run-wizard__step run-wizard__step--task" aria-labelledby="new-run-input-label">
              <label className="field">
                <span id="new-run-input-label">Задача и входные данные</span>
                <textarea
                  ref={taskInputRef}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      if (event.repeat || busy) return;
                      if (canLaunch) launch();
                      else if (!inputLength || inputError) continueFromTask();
                    }
                  }}
                  aria-labelledby="new-run-input-label"
                  value={input}
                  required
                  rows={4}
                  placeholder="Опишите ожидаемый результат, источники данных и ограничения"
                  aria-invalid={Boolean(inputError)}
                  aria-describedby={inputError ? "run-input-error" : "run-input-hint"}
                  onChange={(event) => {
                    setInput(event.target.value);
                    if (fieldErrors.input) setFieldErrors((current) => ({ ...current, input: undefined }));
                  }}
                />
                {inputError ? (
                  <small className="field-error" id="run-input-error" role="alert">
                    {inputError}
                  </small>
                ) : (
                  <small className="field-hint" id="run-input-hint">
                    До 100 000 символов. Ввод не попадёт в автоматическое название.
                  </small>
                )}
              </label>
              <div className="run-wizard__quick-options">
                {selectedAgents.length <= 1 ? (
                  <label className="field">
                    <span>Агент</span>
                    <select
                      aria-label="Агент"
                      value={selectedAgentRecords[0]?.id ?? ""}
                      onChange={(event) => setSelectedAgents([event.target.value])}
                    >
                      {!selectedAgentRecords.length && (
                        <option value="" disabled>
                          Выберите агента
                        </option>
                      )}
                      {agents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <button className="button button--secondary" type="button" onClick={() => goToStep(2)}>
                    {chainSummary}
                  </button>
                )}
                <label className="field">
                  <span id="new-run-name-label">Название запуска</span>
                  <input
                    value={name}
                    maxLength={120}
                    placeholder={launchName}
                    aria-labelledby="new-run-name-label"
                    aria-describedby="auto-name-hint"
                    onChange={(event) => setName(event.target.value)}
                  />
                  <small id="auto-name-hint" className="field-hint">
                    Можно оставить пустым
                  </small>
                </label>
              </div>
              {collections.length > 0 || selectedCollections.length > 0 ? knowledgePicker : null}
              <p className="run-wizard__quick-summary">
                <Icon name="shield" size={17} />
                {approvalRequired ? "С согласованием" : "Без согласования"} ·{" "}
                {resultDestination === "artifacts" ? "Журнал и файлы" : "Журнал"}
              </p>
              {hasWaitingAgents && (
                <p className="run-wizard__warning">Нет подходящего узла. Задача останется в очереди.</p>
              )}
              {!agentDefinitionsReady && <p className="run-wizard__warning">Выберите доступного агента для запуска.</p>}
              {!knowledgeReady && (
                <p className="run-wizard__warning">
                  Коллекция недоступна или ещё не готова. Измените выбор или дождитесь индексации.
                </p>
              )}
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
            </section>
          ) : null}

          {step === 2 ? (
            <section className="run-wizard__step run-wizard__step--chain" aria-labelledby="run-wizard-step-title">
              <header>
                <h3 id="run-wizard-step-title" ref={stepHeadingRef} tabIndex={-1}>
                  Кто выполнит задачу?
                </h3>
                <p>Порядок выполнения задаётся сверху вниз.</p>
              </header>

              <ol className="run-wizard__chain" aria-label="Выбранная цепочка агентов">
                {selectedAgentRecords.map((agent, index) => (
                  <li key={agent.id}>
                    <span className="run-wizard__chain-number">{index + 1}</span>
                    <span
                      className={`run-wizard__agent-status${availability.get(agent.id) ? "" : " is-waiting"}`}
                      aria-hidden="true"
                    />
                    <span className="run-wizard__agent-copy">
                      <strong>{agent.name}</strong>
                      <small>
                        {agent.role} · {agentModel(agent)}
                        {availability.get(agent.id) ? "" : " · Ожидает узла"}
                      </small>
                    </span>
                    <span className="run-wizard__reorder">
                      <button
                        type="button"
                        disabled={index === 0}
                        aria-label={`Переместить ${agent.name} выше`}
                        onClick={() => setSelectedAgents((current) => moveRunAgent(current, agent.id, -1))}
                      >
                        <Icon name="up" size={17} />
                      </button>
                      <button
                        type="button"
                        disabled={index === selectedAgentRecords.length - 1}
                        aria-label={`Переместить ${agent.name} ниже`}
                        onClick={() => setSelectedAgents((current) => moveRunAgent(current, agent.id, 1))}
                      >
                        <Icon name="down" size={17} />
                      </button>
                      <button
                        type="button"
                        aria-label={`Убрать ${agent.name} из цепочки`}
                        onClick={() => removeAgent(agent.id)}
                      >
                        <Icon name="trash" size={17} />
                      </button>
                    </span>
                  </li>
                ))}
              </ol>

              {selectedAgents.length === 0 ? <p className="run-wizard__empty">Цепочка пока пуста.</p> : null}
              {fieldErrors.agents ? (
                <p className="field-error" role="alert">
                  {fieldErrors.agents}
                </p>
              ) : null}

              <section className="run-wizard__available" aria-labelledby="run-wizard-available-title">
                <h4 id="run-wizard-available-title">Добавить агента</h4>
                {availableAgents.length > 0 ? (
                  <ul>
                    {availableAgents.map((agent) => (
                      <li key={agent.id}>
                        <span
                          className={`run-wizard__agent-status${availability.get(agent.id) ? "" : " is-waiting"}`}
                          aria-hidden="true"
                        />
                        <span className="run-wizard__agent-copy">
                          <strong>{agent.name}</strong>
                          <small>
                            {agent.role} · {agentModel(agent)}
                            {availability.get(agent.id) ? "" : " · Ожидает узла"}
                          </small>
                        </span>
                        <button type="button" onClick={() => addAgent(agent.id)}>
                          Добавить
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="run-wizard__empty">Все доступные агенты уже в цепочке.</p>
                )}
              </section>

              {knowledgePicker}
            </section>
          ) : null}

          {step === 3 ? (
            <section className="run-wizard__step run-wizard__step--review" aria-labelledby="run-wizard-step-title">
              <header>
                <h3 id="run-wizard-step-title" ref={stepHeadingRef} tabIndex={-1}>
                  Проверьте перед запуском
                </h3>
              </header>

              <div className="run-wizard__summary" aria-label="Сводка запуска">
                <button type="button" onClick={() => goToStep(1)}>
                  <Icon name="list" size={19} />
                  <span>
                    <small>Задача</small>
                    <strong>{launchName}</strong>
                  </span>
                  <Icon name="chevron" size={17} />
                </button>
                <button type="button" onClick={() => goToStep(2)}>
                  <Icon name="workflow" size={19} />
                  <span>
                    <small>Цепочка</small>
                    <strong>{chainSummary}</strong>
                  </span>
                  <Icon name="chevron" size={17} />
                </button>
                <button type="button" onClick={() => goToStep(2)}>
                  <Icon name="knowledge" size={19} />
                  <span>
                    <small>Знания</small>
                    <strong>{knowledgeSummary}</strong>
                  </span>
                  <Icon name="chevron" size={17} />
                </button>
              </div>

              <fieldset className="run-wizard__choice">
                <legend>Как выполнить</legend>
                <div className="run-wizard__choice-grid run-wizard__choice-grid--three run-wizard__choice-grid--mode">
                  {modeOptions.map((option) => (
                    <label className={mode === option.id ? "is-selected" : ""} key={option.id}>
                      <input
                        type="radio"
                        name="executionMode"
                        value={option.id}
                        checked={mode === option.id}
                        onChange={() => setMode(option.id)}
                      />
                      <span>{option.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="run-wizard__choice">
                <legend>Приоритет</legend>
                <div className="run-wizard__choice-grid run-wizard__choice-grid--three">
                  {priorityOptions.map((option) => (
                    <label className={priorityPreset === option.id ? "is-selected" : ""} key={option.id}>
                      <input
                        type="radio"
                        name="priorityPreset"
                        value={option.id}
                        checked={priorityPreset === option.id}
                        onChange={() => setPriority(RUN_PRIORITY_VALUES[option.id])}
                      />
                      <span>{option.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="run-wizard__choice">
                <legend>Результат</legend>
                <div className="run-wizard__choice-grid run-wizard__choice-grid--two">
                  <label className={resultDestination === "history" ? "is-selected" : ""}>
                    <input
                      type="radio"
                      name="resultDestination"
                      value="history"
                      checked={resultDestination === "history"}
                      onChange={() => setResultDestination("history")}
                    />
                    <Icon name="list" size={18} />
                    <span>Только в журнале</span>
                  </label>
                  <label className={resultDestination === "artifacts" ? "is-selected" : ""}>
                    <input
                      type="radio"
                      name="resultDestination"
                      value="artifacts"
                      checked={resultDestination === "artifacts"}
                      onChange={() => setResultDestination("artifacts")}
                    />
                    <Icon name="save" size={18} />
                    <span>Журнал + Artifact Store</span>
                  </label>
                </div>
                <p>
                  {resultDestination === "history"
                    ? "Результат останется доступен в запуске."
                    : "Каждый этап и финальный результат будут сохранены файлами."}
                </p>
              </fieldset>

              {selectedConnections.some(c=>!c.enabled) && <p className="form-error">Подключение отключено. Выберите другого агента.</p>}
              {selectedConnections.length > 0 && selectedCollections.length > 0 && <p className="form-error">Для поиска по знаниям нужен воркер с моделью эмбеддингов. Уберите коллекции или смените агента.</p>}
              {external.length > 0 && <LaunchReviewPanel review={review}
                destinations={external.map(c => c.name + " (" + c.recipient + ")")}
                disabled={busy || !valid} onPreview={() => void review.preview(request())} />}
              <details className="run-wizard__advanced">
                <summary>
                  <Icon name="layers" size={19} />
                  <span>
                    <strong>Расширенные настройки</strong>
                    <small>
                      Приоритет {priority} · подтверждение {approvalRequired ? "включено" : "выключено"}
                    </small>
                  </span>
                  <Icon name="down" size={17} />
                </summary>
                <div className="run-wizard__advanced-content">
                  <label className="field">
                    <span>Точный приоритет · 0–100</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={priority}
                      onChange={(event) => setPriority(normalizeRunPriority(Number(event.target.value)))}
                    />
                    <small className="field-hint">Обычный — 50, высокий — 75, срочный — 100.</small>
                  </label>
                  <label className="approval-toggle">
                    <input
                      type="checkbox"
                      checked={approvalRequired}
                      onChange={(event) => setApprovalRequired(event.target.checked)}
                    />
                    <span>
                      <strong>Подтверждать финальный этап</strong>
                      <small>{finalAgentName} не начнёт работу без решения оператора.</small>
                    </span>
                  </label>
                  {resultDestination === "artifacts" ? (
                    <label className="field">
                      <span>Каталог внутри Artifact Store · необязательно</span>
                      <input
                        value={artifactPath}
                        maxLength={180}
                        placeholder="Например, reports/releases"
                        onChange={(event) => setArtifactPath(event.target.value)}
                      />
                      <small className="field-hint">К относительному пути автоматически добавится ID запуска.</small>
                    </label>
                  ) : null}
                </div>
              </details>

              <div className={`run-wizard__readiness${canLaunch ? " is-ready" : ""}`} role="status">
                <Icon name={canLaunch ? "check" : "warning"} size={20} />
                <span>
                  <strong>{canLaunch ? "Готово к запуску" : valid ? "Проверьте передачу внешней модели" : "Нужно исправить настройки"}</strong>
                  <small>
                    {!agentDefinitionsReady
                      ? "Выбранный агент больше недоступен — вернитесь к цепочке."
                      : knowledgeFailed
                        ? "В коллекции есть документы с ошибками. Исправьте их или отключите коллекцию."
                      : !knowledgeReady
                        ? "Выбранная коллекция ещё не готова — дождитесь индексации или отключите её."
                        : hasWaitingAgents
                          ? "Часть агентов ожидает подходящего узла. Запуск попадёт в очередь."
                          : "Проверьте настройки и запустите цепочку."}
                  </small>
                </span>
              </div>
              {error ? (
                <p className="form-error" role="alert">
                  {error}
                </p>
              ) : null}
            </section>
          ) : null}
        </div>

        <div className="dialog-actions run-wizard__actions">
          {step === 1 ? (
            <button className="button button--secondary" type="button" onClick={continueFromTask} disabled={busy}>
              Далее: цепочка
            </button>
          ) : (
            <button
              className="button button--secondary"
              type="button"
              onClick={() => goToStep((step - 1) as WizardStep)}
              disabled={busy}
            >
              <Icon name="back" size={17} />
              Назад
            </button>
          )}
          {step === 1 ? (
            <button className="button button--primary" type="button" disabled={busy || !canLaunch} onClick={launch}>
              <Icon name="play" size={17} />
              {busy ? "Создаём…" : "Запустить"}
            </button>
          ) : (
            <button className="button button--primary" type="submit" disabled={busy || (step === 3 && !canLaunch)}>
              {step === 3 ? <Icon name="play" size={17} /> : null}
              {busy ? "Создаём…" : step === 2 ? "Далее: проверка" : "Запустить"}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
