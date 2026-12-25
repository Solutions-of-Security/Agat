import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";

import { useRecoveryTarget } from "../hooks/useRecoveryTarget";
import { canActivateResult, passingVersions, qualityDraft } from "../qualityFlow";
import { emptyDataset, emptyExample, EvalDatasetForm, type DatasetDraft } from "./EvalDatasetForm";
import { ExperimentForm } from "./ExperimentForm";
import { api, ApiError } from "../lib/api";
import type {
  Agent,
  AgatEvent,
  ModelConnection,
  AgatRole,
  CreateEvalExperimentRequest,
  CreateGoldenDatasetRequest,
  EvalRubricCriterion,
  EvalSnapshot,
  GoldenDataset,
  GoldenEvalExperiment,
  GoldenEvalItem,
  KnowledgeCollection,
  PromptRegistryEntry,
} from "../types";
import { EvalModelNotice, EvalModelScore } from "./EvalModelStatus";
import { EvalModelField } from "./EvalModelField";
import { candidateChoice, evalModelChoice, initialEvalModel, localEvalModels } from "../lib/evalModels";
import { missingJudgeResult, withLatestEval } from "../lib/evalSnapshot";
import { AccessibleTabList, TabPanel, type TabDefinition } from "./AccessibleTabs";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { ModalLayer } from "./ModalLayer";
import { PackReleasePanel } from "./PackReleasePanel";
import { ReportDatasetOrigin } from "./ReportDatasetOrigin";

type EvalTab = "experiments" | "datasets" | "prompts";

interface EvalsPageProps {
  projectId: string;
  agents: Agent[];
  models: string[];
  connections?: ModelConnection[];
  runAccess: boolean;
  canDesign: boolean;
  collections: KnowledgeCollection[];
  roles: AgatRole[];
  onChanged: () => Promise<void>;
  events: AgatEvent[];
}

const qualitySource = { deterministic: "По фразам", model_judge: "Модель", human: "Вручную" };

const statusCopy: Record<string, string> = {
  queued: "В очереди",
  running: "Выполняется",
  scoring: "Нужна оценка",
  completed: "Завершён",
  failed: "Ошибка",
  cancelled: "Отменён",
  pending: "Ожидает",
};

const gateCopy = { pass: "Пройдено", fail: "Не пройдено", pending: "Ожидание" } as const;

function formatDate(value: string | null): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function splitTerms(value: string): string[] {
  return value
    .split(/[,\n]/u)
    .map((term) => term.trim())
    .filter(Boolean);
}

function can(roles: AgatRole[], allowed: AgatRole[]): boolean {
  return roles.some((role) => allowed.includes(role));
}

function Modal({
  title,
  subtitle,
  onClose,
  children,
  error,
  busy,
}: {
  error: string | null;
  busy: boolean;
  title: string;
  subtitle: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <ModalLayer
      className="eval-modal"
      label={title}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="eval-modal__surface">
        <header>
          <div>
            <h2>{title}</h2>
            <p>{subtitle}</p>
          </div>
          <button className="icon-button" type="button" onClick={onClose} disabled={busy} aria-label="Закрыть">
            <Icon name="close" />
          </button>
        </header>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {children}
      </div>
    </ModalLayer>
  );
}

function Gate({ name, value }: { name: string; value: "pass" | "fail" | "pending" }) {
  return (
    <span className={`eval-gate eval-gate--${value}`}>
      <small>{name}</small>
      {gateCopy[value]}
    </span>
  );
}

export function EvalsPage({ projectId, events, agents, models, connections, collections, roles, canDesign, runAccess, onChanged }: EvalsPageProps) {
  const requestAction = useActionDialog();
  const linkedAgent = useRecoveryTarget().get("agentId");
  const handledAgent = useRef<string | null>(null);
  const [candidate, setCandidate] = useState<{ prompt: PromptRegistryEntry; version: number } | null>(null);
  const requestedDataset = new URLSearchParams(window.location.hash.split("?")[1]).get("datasetId");
  const datasetTarget = requestedDataset && /^[a-zA-Z0-9_-]{1,100}$/.test(requestedDataset) ? requestedDataset : null;
  const requestedVersion = new URLSearchParams(window.location.hash.split("?")[1]).get("datasetVersion");
  const datasetVersionTarget = requestedVersion && /^[1-9][0-9]{0,6}$/.test(requestedVersion) ? Number(requestedVersion) : null;
  const datasetVersionRef = useRef<HTMLElement>(null);
  const [tab, setTab] = useState<EvalTab>(() => datasetTarget ? "datasets" : "experiments");
  const [snapshot, setSnapshot] = useState<EvalSnapshot | null>(null);
  const [detail, setDetail] = useState<GoldenEvalExperiment | null>(null);
  const [selectedExperimentId, setSelectedExperimentId] = useState<string | null>(null);
  const [selectedPromptId, setSelectedPromptId] = useState<string | null>(null);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string | null>(datasetTarget);
  const [loading, setLoading] = useState(true);
  const [writing, setBusy] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const busy = writing || selecting;
  const [error, setError] = useState<string | null>(null);
  const [promptEditor, setPromptEditor] = useState<{ promptId: string | null; content: string; note: string; name: string } | null>(null);
  const [datasetEditor, setDatasetEditor] = useState<DatasetDraft | null>(null);
  const [experimentEditor, setExperimentEditor] = useState<CreateEvalExperimentRequest | null>(null);
  const [reviewItem, setReviewItem] = useState<(GoldenEvalItem & {rubric: EvalRubricCriterion[]}) | null>(null);
  const [reviewScores, setReviewScores] = useState<Record<string, number>>({});
  const [reviewRationale, setReviewRationale] = useState("");
  const [judgeModel, setJudgeModel] = useState("");
  const localModels = localEvalModels(connections);
  const judgeChoice = evalModelChoice(judgeModel, localModels);
  const modelChoice = experimentEditor && candidateChoice(experimentEditor, localModels, agents, snapshot?.datasets ?? []);

  const canRun = runAccess && can(roles, ["admin", "designer", "operator"]);
  const canReview = can(roles, ["admin", "designer", "operator", "auditor"]);
  const needsDataset = !snapshot?.datasets.length;
  const needsPrompt = !snapshot?.prompts.length;
  const editOpen = Boolean(promptEditor || datasetEditor || experimentEditor || reviewItem);
  const evalTabs: readonly TabDefinition<EvalTab>[] = [
    {
      id: "experiments",
      label: (
        <>
          Проверки <span>{snapshot?.counts.experiments ?? 0}</span>
        </>
      ),
    },
    {
      id: "datasets",
      label: (
        <>
          Наборы <span>{snapshot?.counts.datasets ?? 0}</span>
        </>
      ),
    },
    {
      id: "prompts",
      label: (
        <>
          Инструкции <span>{snapshot?.counts.prompts ?? 0}</span>
        </>
      ),
    },
  ];

  const currentLoad = useRef<AbortController | null>(null);
  const target = useRef<string | null>(null);
  const load = useCallback(async (requestedExperimentId: string | null = target.current) => {
    currentLoad.current?.abort();
    const controller = new AbortController();
    currentLoad.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    try {
      const next = await api.evals(signal);
      if (controller.signal.aborted) return;
      const targetId = requestedExperimentId && next.experiments.some((item) => item.id === requestedExperimentId)
        ? requestedExperimentId
        : next.experiments[0]?.id ?? null;
      const selected = targetId ? await api.evalExperiment(targetId, signal) : null;
      if (controller.signal.aborted) return;
      if (targetId && selected?.id !== targetId) throw new Error("Не удалось сверить результаты эксперимента.");
      target.current = targetId;
      setSnapshot(withLatestEval(next, selected));
      setDetail(selected);
      setSelectedExperimentId(targetId);
      setSelectedPromptId((current) => next.prompts.some((prompt) => prompt.id === current)
        ? current
        : next.prompts[0]?.id ?? null);
      setSelectedDatasetId((current) => next.datasets.some((dataset) => dataset.id === current)
        ? current
        : next.datasets[0]?.id ?? null);
      setError(null);
    } catch (requestError) {
      if (controller.signal.aborted) return;
      if (requestError instanceof ApiError && [401, 403].includes(requestError.status)) {
        setReviewItem(null);
        setCandidate(null);
        setExperimentEditor(null);
        setPromptEditor(null);
        setDatasetEditor(null);
      }
      setSnapshot(null);
      setDetail(null);
      setError(requestError instanceof Error ? requestError.message : "Не удалось загрузить проверки");
    } finally {
      if (currentLoad.current === controller) {
        setSelecting(false);
        currentLoad.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    target.current = null;
    setLoading(true);
    setSnapshot(null);
    setDetail(null);
    setSelectedExperimentId(null);
    void load(null);
    return () => currentLoad.current?.abort();
  }, [projectId, load]);

  const finishedItem = useMemo(() => {
    const pending = new Set(detail?.items.filter((item) =>
      item.runStatus === "queued" || item.runStatus === "running",
    ).map((item) => item.runId));
    return events.find((event) => event.runId && pending.has(event.runId) &&
      ["run.completed", "run.failed", "run.cancelled"].includes(event.type))?.id;
  }, [detail, events]);

  useEffect(() => {
    if (finishedItem && !busy && !editOpen && !currentLoad.current) void load();
  }, [finishedItem, busy, editOpen, load]);

  useEffect(() => {
    const active = snapshot?.experiments.some((experiment) =>
      ["queued", "running", "scoring"].includes(experiment.status),
    );
    if (!active || busy) return;
    const timer = window.setInterval(() => {
      if (!currentLoad.current) void load();
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [load, snapshot?.experiments, busy]);

  const linkedPrompt = linkedAgent ? snapshot?.prompts.find((item) => item.agentId === linkedAgent) : null;
  useEffect(() => {
    if (!linkedAgent) {
      handledAgent.current = null;
      return;
    }
    if (!linkedPrompt || handledAgent.current === linkedAgent) return;
    handledAgent.current = linkedAgent;
    setSelectedPromptId(linkedPrompt.id);
    setTab("prompts");
  }, [linkedAgent, linkedPrompt]);

  async function mutate<T>(action: () => Promise<T>, close?: (saved: T) => void, openCreated = false) {
    if (busy) return;
    currentLoad.current?.abort();
    setBusy(true);
    setError(null);
    try {
      const saved = await action();
      close?.(saved);
      const nextId =
        openCreated && saved && typeof saved === "object" && "id" in saved ? String(saved.id) : selectedExperimentId;
      await Promise.all([load(nextId), onChanged()]);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Изменения не сохранены");
    } finally {
      setBusy(false);
    }
  }

  async function selectExperiment(id: string) {
    target.current = id;
    setSelectedExperimentId(id);
    setDetail(null);
    setJudgeModel("");
    setSelecting(true);
    await load(id);
  }

  const selectedPrompt = snapshot?.prompts.find((prompt) => prompt.id === selectedPromptId) ?? null;
  const selectedDataset = snapshot?.datasets.find((dataset) => dataset.id === selectedDatasetId) ?? null;
  useEffect(() => {
    if (!loading && tab === "datasets" && selectedDataset?.id === datasetTarget && datasetVersionTarget && datasetVersionRef.current) {
      datasetVersionRef.current.scrollIntoView({ block: "start" }); datasetVersionRef.current.focus({ preventScroll: true });
    }
  }, [loading, tab, selectedDataset?.id, datasetTarget, datasetVersionTarget]);
  const detailPrompt = snapshot?.prompts.find((prompt) => prompt.id === detail?.promptId);
  const detailDataset = snapshot?.datasets.find((dataset) => dataset.id === detail?.datasetId) ?? null;
  const detailDatasetVersion =
    detailDataset?.versions.find((version) => version.version === detail?.datasetVersion) ?? null;

  function editCheck(draft: CreateEvalExperimentRequest) {
    setExperimentEditor({ ...draft, model: initialEvalModel(draft.model, localModels) });
  }

  function openPromptVersion(prompt: PromptRegistryEntry) {
    const source = prompt.versions.find((version) => version.version === prompt.activeVersion) ?? prompt.versions[0];
    setError(null);
    setPromptEditor({ promptId: prompt.id, content: source?.content ?? "", note: "", name: prompt.name });
  }

  function savePrompt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!promptEditor) return;
    const verify = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "verify";
    if (promptEditor.promptId) {
      void mutate(
        () =>
          api.createPromptVersion(promptEditor.promptId!, {
            content: promptEditor.content,
            changeNote: promptEditor.note,
          }),
        (saved) => {
          setPromptEditor(null);
          setSelectedPromptId(saved.id);
          const version = Math.max(...saved.versions.map((v) => v.version));
          if (verify) prepareCheck(saved, version);
        },
      );
    } else {
      void mutate(
        () =>
          api.createPrompt({
            name: promptEditor.name,
            description: promptEditor.note,
            content: promptEditor.content,
          }),
        (saved) => {
          setSelectedPromptId(saved.id);
          setPromptEditor(null);
          setTab("prompts");
        },
      );
    }
  }

  function openDatasetVersion(dataset: GoldenDataset) {
    const version =
      dataset.versions.find((candidate) => candidate.version === dataset.currentVersion) ?? dataset.versions[0];
    setDatasetEditor({
      datasetId: dataset.id,
      name: dataset.name,
      description: dataset.description,
      changeNote: "",
      rubric: version?.rubric.map((criterion) => ({ ...criterion })) ?? [],
      examples: version?.examples.map((example) => ({
        name: example.name,
        input: example.input,
        referenceOutput: example.referenceOutput,
        requiredTerms: example.requiredTerms.join(", "),
        forbiddenTerms: example.forbiddenTerms.join(", "),
        knowledgeCollectionIds: [...example.knowledgeCollectionIds],
      })) ?? [emptyExample()],
    });
  }

  function saveDataset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!datasetEditor) return;
    const payload: CreateGoldenDatasetRequest = {
      name: datasetEditor.name,
      description: datasetEditor.description,
      changeNote: datasetEditor.changeNote,
      rubric: datasetEditor.rubric,
      examples: datasetEditor.examples.map((example) => ({
        name: example.name,
        input: example.input,
        referenceOutput: example.referenceOutput,
        requiredTerms: splitTerms(example.requiredTerms),
        forbiddenTerms: splitTerms(example.forbiddenTerms),
        knowledgeCollectionIds: example.knowledgeCollectionIds,
      })),
    };
    void mutate(
      () =>
        datasetEditor.datasetId
          ? api.createEvalDatasetVersion(datasetEditor.datasetId, payload)
          : api.createEvalDataset(payload),
      (saved) => {
        setSelectedDatasetId(saved.id);
        setDatasetEditor(null);
        if (candidate) {
          editCheck(qualityDraft(saved, candidate.prompt, candidate.version, agents[0]?.id ?? ""));
          setCandidate(null);
        } else setTab("datasets");
      },
    );
  }

  function closeDataset() {
    setDatasetEditor(null);
    setCandidate(null);
  }

  function newDataset() {
    setError(null);
    const names = new Set(snapshot?.datasets.map((d) => d.name));
    let sequence = (snapshot?.datasets.length ?? 0) + 1;
    while (names.has("Набор примеров " + sequence)) sequence++;
    setDatasetEditor({ ...emptyDataset(), name: "Набор примеров " + sequence });
  }

  function newPrompt() {
    setError(null);
    setPromptEditor({ promptId: null, content: "", note: "", name: "" });
  }

  function prepareCheck(prompt: PromptRegistryEntry, version: number) {
    if (!canRun) return;
    setError(null);
    const dataset = selectedDataset ?? snapshot?.datasets[0];
    if (!dataset) {
      if (!canDesign) return;
      setCandidate({ prompt, version });
      setDatasetEditor({ ...emptyDataset(), name: ("Примеры для «" + prompt.name + "»").slice(0, 120) });
      return;
    }
    editCheck(qualityDraft(dataset, prompt, version, agents[0]?.id ?? ""));
  }

  function openExperiment() {
    if (selectedPrompt) prepareCheck(selectedPrompt, selectedPrompt.activeVersion);
  }

  function saveExperiment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!experimentEditor?.name.trim() || !canRun || !modelChoice || modelChoice.error) return;
    void mutate(
      () => api.createEvalExperiment(experimentEditor),
      (created) => {
        target.current = created.id;
        setSelectedExperimentId(created.id);
        setDetail(created);
        setTab("experiments");
        setExperimentEditor(null);
      },
      true,
    );
  }

  function openReview(item: GoldenEvalItem) {
    const scores = Object.fromEntries((detailDatasetVersion?.rubric ?? []).map((criterion) => [criterion.id, 80]));
    setReviewScores(scores);
    setReviewRationale("");
    setReviewItem({...item, rubric: detailDatasetVersion?.rubric ?? []});
  }

  function saveReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reviewItem) return;
    const rubric = reviewItem.rubric;
    void mutate(() => api.reviewEvalItem(reviewItem.id, {
      ...(rubric.length > 0 ? { scores: reviewScores } : { overallScore: reviewScores.overall ?? 80 }),
      rationale: reviewRationale,
    }), () => setReviewItem(null));
  }

  function startJudge() {
    if (busy || !canRun || !detail || detail.id!==selectedExperimentId || detail.gates.completion!=="pass" ||
        judgeChoice.error || !judgeModel.trim()) return;
    void mutate(() => api.judgeEvalExperiment(detail.id, judgeModel.trim()));
  }

  async function promote(prompt: PromptRegistryEntry, version: number, experiment: GoldenEvalExperiment) {
    if (!canDesign || !canActivateResult(prompt, experiment) || experiment.promptVersion !== version) return;
    const model = experiment.model ?? "автовыбор";
    const decision = await requestAction({
      title: "Активировать версию инструкции?",
      description: "Проверка пройдена. Проверьте версию и модель перед активацией.",
      subject: `${prompt.name} · v${version} · ${model}`,
      subjectLabel: "Новая версия",
      impact: `В новых задачах агент применит версию v${version}. Уже запущенные задачи сохранят прежнюю инструкцию и модель.`,
      recovery: "Можно активировать другую проверенную версию. История изменений сохранится.",
      confirmLabel: "Активировать версию",
      tone: "accent",
    });
    if (!decision.confirmed) return;
    void mutate(
      () =>
        api.promotePrompt(prompt.id, {
          version,
          model: experiment.model,
          experimentId: experiment.id,
        }),
      () => {
        setSelectedPromptId(prompt.id);
        setTab("prompts");
      },
    );
  }

  const passingByPromptVersion = useMemo(
    () => passingVersions(snapshot?.prompts ?? [], snapshot?.experiments ?? []),
    [snapshot],
  );

  const firstAction =
    !snapshot || !canRun
      ? null
      : needsDataset
        ? canDesign
          ? { label: "Создать набор примеров", run: newDataset, icon: "plus" as const }
          : null
        : needsPrompt
          ? canDesign
            ? { label: "Создать инструкцию", run: newPrompt, icon: "plus" as const }
            : null
          : { label: "Новая проверка", run: openExperiment, icon: "play" as const };
  const summary = (
    <section className="evals-summary" aria-label="Сводка проверок">
      <div>
        <span>Версии инструкций</span>
        <strong>{snapshot?.counts.promptVersions ?? 0}</strong>
        <small>Инструкций · {snapshot?.counts.prompts ?? 0}</small>
      </div>
      <div>
        <span>Примеры</span>
        <strong>
          {snapshot?.datasets.reduce((sum, dataset) => sum + (dataset.versions[0]?.examples.length ?? 0), 0) ?? 0}
        </strong>
        <small>Версий наборов · {snapshot?.counts.datasetVersions ?? 0}</small>
      </div>
      <div>
        <span>Проверки</span>
        <strong>{snapshot?.counts.experiments ?? 0}</strong>
        <small>Успешных · {snapshot?.counts.passingExperiments ?? 0}</small>
      </div>
      <div>
        <span>{detail?.staleCandidate || detail?.staleJudge ? "Прежний балл" : "Текущая оценка"}</span>
        <strong>
          {detail?.qualityScore === null || detail?.qualityScore === undefined ? "—" : `${detail.qualityScore}`}
        </strong>
        <small>Порог · {detail?.minQualityScore ?? 80}/100</small>
      </div>
    </section>
  );
  if (loading && !snapshot) {
    return (
      <main className="main-column section-page evals-page">
        <div className="process-page-loading">
          <span className="boot-mark" />
          <strong>Загружаем оценку качества</strong>
        </div>
      </main>
    );
  }

  if (snapshot && linkedAgent && !linkedPrompt) {
    return (
      <main className="main-column section-page evals-page" id="evals">
        <div className="page-title page-title--section">
          <div role="alert">
            <h1>Инструкция недоступна</h1>
            <p>В выбранном проекте нет инструкции этого агента.</p>
          </div>
          <a className="button button--secondary" href="#evals">
            Все проверки
          </a>
        </div>
      </main>
    );
  }

  return (
    <main className="main-column section-page evals-page" id="evals">
      <div className="page-title page-title--section evals-page__title">
        <div>
          <h1>Качество</h1>
          {!canRun && <p role="status">В этом сеансе нет права на запуск проверок.</p>}
          {tab === "experiments" && !detail && (
            <p>Проверяйте ответы агентов на примерах перед сменой инструкции или модели.</p>
          )}
        </div>
        {firstAction && tab !== "prompts" ? (
          <button
            className="button button--primary page-title__action"
            type="button"
            disabled={busy}
            onClick={firstAction.run}
          >
            <Icon name={firstAction.icon} size={17} />
            {firstAction.label}
          </button>
        ) : null}
      </div>

      {error && !editOpen ? (
        <button
          className="evals-error"
          type="button"
          onClick={() => {
            setError(null);
            void load();
          }}
        >
          <Icon name="warning" size={16} />
          {error} · Повторить
        </button>
      ) : null}

      <PackReleasePanel key={projectId} projectId={projectId} />
      {tab === "experiments" && !snapshot?.experiments.length && summary}

      <AccessibleTabList
        activeTab={tab}
        ariaLabel="Разделы оценки качества"
        className="evals-tabs"
        idPrefix="quality"
        tabs={evalTabs}
        onChange={setTab}
      />

      <TabPanel active={tab === "experiments"} className="evals-workspace" idPrefix="quality" tabId="experiments">
        {!!snapshot?.experiments.length && (
          <aside className="evals-list" aria-label="Список проверок">
            <label className="quality-switch">
              Проверка
              <select
                value={selectedExperimentId ?? ""}
                onChange={(event) => void selectExperiment(event.target.value)}
              >
                {snapshot.experiments.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="quality-switch">
              <button className="button button--secondary" type="button"
                disabled={!selectedExperimentId || writing}
                onClick={() => selectedExperimentId && void selectExperiment(selectedExperimentId)}>
                Обновить проверку
              </button>
            </div>
            <header>
              <div>
                <strong>Проверки</strong>
                <small>Набор, инструкция и модель</small>
              </div>
            </header>
            {(snapshot?.experiments ?? []).map((experiment) => (
              <button
                className={selectedExperimentId === experiment.id ? "is-active" : ""}
                type="button"
                onClick={() => void selectExperiment(experiment.id)}
                key={experiment.id}
              >
                <span>
                  <strong>{experiment.name}</strong>
                  <small>
                    {experiment.datasetName} v{experiment.datasetVersion} · {experiment.model ?? "Автовыбор"}
                  </small>
                </span>
                <i className={`eval-status eval-status--${experiment.gates.overall}`}>
                  {experiment.qualityScore ?? "—"}
                </i>
              </button>
            ))}
          </aside>
        )}

        <div className="eval-detail">
          {detail ? (
            <>
              <header className="eval-detail__head">
                <div>
                  <span>
                    {detail.status === "completed"
                      ? "Проверка завершена"
                      : (statusCopy[detail.status] ?? detail.status)}
                  </span>
                  <h2>{detail.name}</h2>
                  <p>
                    {detail.datasetName} v{detail.datasetVersion} · {detail.promptName} v{detail.promptVersion} ·{" "}
                    {detail.model ?? "автовыбор модели"}
                  </p>
                </div>
                  <EvalModelScore score={detail.qualityScore} historical={!!(detail.staleCandidate || detail.staleJudge)} />
              </header>
              <div className="eval-gates">
                <Gate name="Выполнение" value={detail.gates.completion} />
                <Gate name="Качество" value={detail.gates.quality} />
                <Gate name="Знания" value={detail.gates.knowledge} />
                <Gate name="Выпуск" value={detail.gates.overall} />
              </div>
              {canDesign && detailPrompt && canActivateResult(detailPrompt, detail) && (
                <div className="eval-release">
                  <span>
                    Проверка пройдена. Можно активировать v{detail.promptVersion} · {detail.model ?? "автовыбор модели"}
                    .
                  </span>
                  <button
                    className="button button--secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => void promote(detailPrompt, detail.promptVersion, detail)}
                  >
                    Активировать версию
                  </button>
                </div>
              )}
              <div className="eval-detail__meta">
                <span>
                  <small>Порог</small>
                  {detail.minQualityScore}/100
                </span>
                <span>
                  <small>Примеры</small>
                  {detail.counts.completed}/{detail.counts.total}
                </span>
                <span>
                  <small>Проверено вручную</small>
                  {detail.counts.humanReviewed}
                </span>
                <span>
                  <small>Оценено моделью</small>
                  {detail.counts.judgeReviewed}
                </span>
                <span>
                  <small>Создан</small>
                  {formatDate(detail.createdAt)}
                </span>
              </div>
                <EvalModelNotice candidate={detail.staleCandidate} judge={detail.staleJudge} manual
                  unverified={detail.items.some(item=>!!item.candidateError)} missingJudge={missingJudgeResult(detail)} />
              {canRun && (
                <div className="eval-judge-bar">
                  <div>
                    <strong>Оценка другой моделью</strong>
                    <small>
                      Запускается отдельно на локальном узле. Контрольная сумма ответа сохраняется в журнале.
                    </small>
                  </div>
                  <EvalModelField judge value={judgeModel} choice={judgeChoice} onChange={setJudgeModel}
                    disabled={busy || !canRun || detail.gates.completion !== "pass"} />
                  <button
                    className="button button--secondary"
                    type="button"
                    disabled={busy || !canRun || !!judgeChoice.error || !judgeModel.trim() || detail.gates.completion !== "pass"}
                    onClick={startJudge}
                  >
                    Оценить моделью
                  </button>
                </div>
              )}
              <div className="eval-items">
                {detail.items.map((item) => (
                  <article className="eval-item" key={item.id}>
                    <header>
                      <span className={`status-pill status-pill--${item.runStatus}`}>
                        {statusCopy[item.runStatus] ?? item.runStatus}
                      </span>
                      <div>
                        <strong>
                          {item.position + 1}. {item.name}
                        </strong>
                        <small>
                          Запуск {item.runId.slice(0, 8)} · {item.outputCharacters} знаков
                        </small>
                      </div>
                      <div className="eval-item__score">
                        <strong>{item.qualityScore ?? "—"}</strong>
                        <small>{item.qualitySource ? qualitySource[item.qualitySource] : "Нужна оценка"}</small>
                      </div>
                      <button
                        className="button button--secondary"
                        type="button"
                        onClick={() => openReview(item)}
                        disabled={!canReview || item.runStatus !== "completed"}
                      >
                        Оценить
                      </button>
                    </header>
                    <div className="eval-item__body">
                      <div>
                        <span>Запрос</span>
                        <p>{item.input}</p>
                      </div>
                      <div>
                        <span>Эталон</span>
                        <p>{item.referenceOutput || "Нет эталона. Используйте критерии оценки."}</p>
                      </div>
                      <div>
                        <span>Ответ</span>
                        <p>{item.output || "Ожидаем ответ"}</p>
                      </div>
                    </div>
                    {item.deterministicDetails.length ? (
                      <div className="eval-checks">
                        {item.deterministicDetails.map((check, index) => (
                          <span
                            className={check.pass ? "is-pass" : "is-fail"}
                            key={`${check.kind}-${check.term}-${index}`}
                          >
                            {check.pass ? "✓" : "×"} {check.kind === "required_term" ? "содержит" : "исключает"}:{" "}
                            {check.term}
                          </span>
                        ))}
                      </div>
                    ) : null}
                      {item.candidateError && <p className="eval-item__error">{item.candidateError}</p>}
                    {item.judgeError ? <p className="eval-item__error">Ошибка оценки · {item.judgeError}</p> : null}
                    {item.reviews?.length ? (
                      <details className="eval-audit">
                        <summary>История оценок · {item.reviews.length}</summary>
                        {item.reviews.map((review) => (
                          <div key={review.id}>
                            <strong>
                              {qualitySource[review.kind]} · {review.overallScore}
                            </strong>
                            <span>
                              {review.reviewer} · {formatDate(review.createdAt)}
                            </span>
                            <p>{review.rationale}</p>
                          </div>
                        ))}
                      </details>
                    ) : null}
                  </article>
                ))}
              </div>
            </>
          ) : (
            <div className="eval-empty">
              <Icon name="shield" size={32} />
              <strong>Проверок пока нет</strong>
              <p>
                {!firstAction
                  ? "Для первой проверки нужны набор примеров и инструкция. Их может подготовить проектировщик или администратор."
                  : needsDataset
                    ? "Соберите в наборе запросы для агента. Укажите, какие слова вы хотите увидеть в ответе и каких быть не должно."
                    : needsPrompt
                      ? "Добавьте инструкцию для агента. Её можно будет проверить на сохранённых примерах."
                      : "Выберите набор примеров, инструкцию и модель. Здесь появятся результаты проверки."}
              </p>
            </div>
          )}
        </div>
      </TabPanel>

      <TabPanel active={tab === "datasets"} className="registry-layout" idPrefix="quality" tabId="datasets">
        <aside className="registry-list" aria-label="Список наборов">
          {!!snapshot?.datasets.length && (
            <label className="quality-switch">
              Набор примеров
              <select value={selectedDatasetId ?? ""} onChange={(event) => setSelectedDatasetId(event.target.value)}>
                {snapshot.datasets.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <header>
            <div>
              <strong>Наборы примеров</strong>
              <small>Каждая версия неизменяема</small>
            </div>
            {canDesign && (
              <button
                type="button"
                onClick={newDataset}
                disabled={busy}
                title="Новый набор примеров"
                aria-label="Новый набор примеров"
              >
                <Icon name="plus" size={15} />
              </button>
            )}
          </header>
          {(snapshot?.datasets ?? []).map((dataset) => (
            <button
              className={selectedDatasetId === dataset.id ? "is-active" : ""}
              type="button"
              onClick={() => setSelectedDatasetId(dataset.id)}
              key={dataset.id}
            >
              <span>
                <strong>{dataset.name}</strong>
                <small>
                  v{dataset.currentVersion} · {dataset.versions[0]?.examples.length ?? 0} примеров
                </small>
              </span>
              <code>{dataset.versions[0]?.contentSha256.slice(0, 7)}</code>
            </button>
          ))}
        </aside>
        <div className="registry-detail">
          {selectedDataset ? (
            <>
              <header>
                <div>
                  <span>Набор примеров</span>
                  <h2>{selectedDataset.name}</h2>
                  <p>{selectedDataset.description || "Без описания"}</p>
                </div>
                {canDesign && (
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={() => openDatasetVersion(selectedDataset)}
                    disabled={busy}
                  >
                    <Icon name="plus" size={15} />
                    Новая версия
                  </button>
                )}
              </header>
              <div className="registry-versions">
                {selectedDataset.versions.map((version) => (
                  <article key={version.version}
                    data-dataset-version={version.version}
                    ref={selectedDataset.id === datasetTarget && version.version === datasetVersionTarget ? datasetVersionRef : undefined}
                    data-requested-version={selectedDataset.id === datasetTarget && version.version === datasetVersionTarget ? "true" : undefined}
                    tabIndex={selectedDataset.id === datasetTarget && version.version === datasetVersionTarget ? -1 : undefined}>
                    <div className="registry-version__head">
                      <strong>
                        v{version.version}
                        {version.active ? " · текущая" : ""}
                      </strong>
                      <code>{version.contentSha256.slice(0, 12)}</code>
                      <time>{formatDate(version.createdAt)}</time>
                    </div>
                    <p>{version.changeNote || "Без комментария"}</p>
                    <ReportDatasetOrigin value={version.knowledgeSnapshot.reportImport} />
                    <div className="dataset-version__stats">
                      <span>{version.examples.length} примеров</span>
                      <span>{version.rubric.length} критериев</span>
                      <span>{version.knowledgeSnapshot.collectionIds?.length ?? 0} коллекций</span>
                    </div>
                    <details>
                      <summary>Примеры и критерии</summary>
                      {version.rubric.map((criterion) => (
                        <p key={criterion.id}>
                          <strong>{criterion.label}</strong> · вес {criterion.weight} · {criterion.description}
                        </p>
                      ))}
                      {version.examples.map((example) => (
                        <p key={example.id}>
                          <strong>
                            {example.position + 1}. {example.name}
                          </strong>{" "}
                          · {example.input}
                        </p>
                      ))}
                    </details>
                  </article>
                ))}
              </div>
            </>
          ) : (
            <div className="eval-empty">
              <strong>Выберите набор примеров</strong>
            </div>
          )}
        </div>
      </TabPanel>

      <TabPanel active={tab === "prompts"} className="registry-layout" idPrefix="quality" tabId="prompts">
        <aside className="registry-list" aria-label="Список инструкций">
          {!!snapshot?.prompts.length && (
            <label className="quality-switch">
              Инструкция
              <select value={selectedPromptId ?? ""} onChange={(event) => setSelectedPromptId(event.target.value)}>
                {snapshot.prompts.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <header>
            <div>
              <strong>Инструкции</strong>
              <small>Версии и активная инструкция</small>
            </div>
            {canDesign && (
              <button
                type="button"
                onClick={newPrompt}
                disabled={busy}
                title="Новая инструкция"
                aria-label="Новая инструкция"
              >
                <Icon name="plus" size={15} />
              </button>
            )}
          </header>
          {(snapshot?.prompts ?? []).map((prompt) => (
            <button
              className={selectedPromptId === prompt.id ? "is-active" : ""}
              type="button"
              onClick={() => setSelectedPromptId(prompt.id)}
              key={prompt.id}
            >
              <span>
                <strong>{prompt.name}</strong>
                <small>
                  {prompt.agentName ?? "без агента"} · активна v{prompt.activeVersion}
                </small>
              </span>
              <code>{prompt.versions.length}v</code>
            </button>
          ))}
        </aside>
        <div className="registry-detail">
          {selectedPrompt ? (
            <>
              <header>
                <div>
                  <span>Инструкция</span>
                  <h2 id="quality-instruction" tabIndex={-1}>
                    {selectedPrompt.name}
                  </h2>
                  <p>
                    {selectedPrompt.agentName ? `Агент: ${selectedPrompt.agentName}` : "Без привязки к агенту"} · модель{" "}
                    {selectedPrompt.activeModel ?? "Автовыбор"}
                  </p>
                </div>
                {canDesign && (
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={() => openPromptVersion(selectedPrompt)}
                    disabled={busy}
                  >
                    <Icon name="plus" size={15} />
                    Новая версия
                  </button>
                )}
              </header>
              <div className="registry-versions">
                {selectedPrompt.versions.map((version) => {
                  const passing = passingByPromptVersion.get(`${selectedPrompt.id}:${version.version}`);
                  return (
                    <article className={version.active ? "is-active" : ""} key={version.version}>
                      <div className="registry-version__head">
                        <strong>
                          v{version.version}
                          {version.active ? " · активная" : ""}
                        </strong>
                        <time>{formatDate(version.createdAt)}</time>
                      </div>
                      <pre>{version.content}</pre>
                      <details>
                        <summary>Об изменении</summary>
                        <p>
                          {version.changeNote || "Без комментария"} · {version.createdBy}
                        </p>
                        <p>
                          Контрольная сумма <code>{version.contentSha256}</code>
                        </p>
                      </details>
                      {(canDesign || (canRun && !needsDataset)) && (
                        <footer className="quality-version-actions">
                          <button
                            className="button button--secondary"
                            type="button"
                            disabled={busy || !canRun}
                            onClick={() => prepareCheck(selectedPrompt, version.version)}
                          >
                            <Icon name="play" size={16} />
                            Проверить v{version.version}
                          </button>
                          {canDesign && passing && (
                            <button
                              className="button button--primary"
                              type="button"
                              disabled={busy}
                              onClick={() => void promote(selectedPrompt, version.version, passing)}
                            >
                              Активировать · {passing.model ?? "автовыбор"} · {passing.qualityScore}/100
                            </button>
                          )}
                        </footer>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="eval-empty">
              <strong>Выберите инструкцию</strong>
            </div>
          )}
        </div>
      </TabPanel>

      {(tab !== "experiments" || !!snapshot?.experiments.length) && (
        <details className="quality-summary">
          <summary>Сводка по проекту</summary>
          {summary}
        </details>
      )}
      <datalist id="eval-model-options">
        {models.filter((model) => !model.trim().startsWith("connection:")).map((model) => (
          <option value={model} key={model} />
        ))}
      </datalist>

      {promptEditor ? (
        <Modal
          error={error}
          busy={busy}
          title={promptEditor.promptId ? `Новая версия · ${promptEditor.name}` : "Новая инструкция"}
          subtitle="Сохранение не меняет рабочую инструкцию. Проверку вы запустите отдельно."
          onClose={() => setPromptEditor(null)}
        >
          <form className="eval-form" onSubmit={savePrompt}>
            {!promptEditor.promptId ? (
              <label className="field">
                <span>Название</span>
                <input
                  required
                  data-autofocus
                  maxLength={120}
                  value={promptEditor.name}
                  onChange={(event) =>
                    setPromptEditor((current) => (current ? { ...current, name: event.target.value } : current))
                  }
                />
              </label>
            ) : null}
            <label className="field">
              <span>Инструкция</span>
              <textarea
                required
                data-autofocus={promptEditor.promptId ? "" : undefined}
                rows={10}
                maxLength={20_000}
                value={promptEditor.content}
                onChange={(event) =>
                  setPromptEditor((current) => (current ? { ...current, content: event.target.value } : current))
                }
              />
            </label>
            <label className="field">
              <span>Комментарий версии</span>
              <input
                maxLength={1_000}
                value={promptEditor.note}
                onChange={(event) =>
                  setPromptEditor((current) => (current ? { ...current, note: event.target.value } : current))
                }
              />
            </label>
            <div className="dialog-actions eval-prompt-actions">
              <button
                className="button button--secondary"
                type="button"
                onClick={() => setPromptEditor(null)}
                disabled={busy}
              >
                Отмена
              </button>
              <button
                className={promptEditor.promptId ? "button button--secondary" : "button button--primary"}
                type="submit"
                disabled={busy}
              >
                Сохранить версию
              </button>
              {promptEditor.promptId && (
                <button className="button button--primary" type="submit" value="verify" disabled={busy}>
                  Сохранить и проверить
                </button>
              )}
            </div>
          </form>
        </Modal>
      ) : null}

      {datasetEditor && (
        <Modal
          error={error}
          busy={busy}
          title={datasetEditor.datasetId ? `Новая версия · ${datasetEditor.name}` : "Новый набор примеров"}
          subtitle="Укажите фразы для автоматической проверки. Без них ответ можно оценить вручную."
          onClose={closeDataset}
        >
          <EvalDatasetForm
            draft={datasetEditor}
            collections={collections}
            busy={busy}
            continueAfterSave={Boolean(candidate)}
            onChange={setDatasetEditor}
            onSubmit={saveDataset}
            onClose={closeDataset}
          />
        </Modal>
      )}

      {experimentEditor && snapshot && modelChoice ? (
        <Modal
          error={error}
          busy={busy}
          title="Новая проверка"
          subtitle="Набор, инструкция и модель будут одинаковыми для всех примеров."
          onClose={() => setExperimentEditor(null)}
        >
          <ExperimentForm
            value={experimentEditor}
            choice={modelChoice}
            localModels={localModels}
            targets={snapshot}
            agents={agents}
            busy={busy}
            onSubmit={saveExperiment}
            onClose={() => setExperimentEditor(null)}
            onChange={(next) => { setError(null); setExperimentEditor(next); }}
          />
        </Modal>
      ) : null}

      {reviewItem ? (
        <Modal
          error={error}
          busy={busy}
          title={`Критерии ручной оценки · ${reviewItem.name}`}
          subtitle="Оценка сохранится в журнале. Предыдущие оценки останутся в истории."
          onClose={() => setReviewItem(null)}
        >
          <form className="eval-form" onSubmit={saveReview}>
            {reviewItem.rubric.length ? (
              reviewItem.rubric.map((criterion) => (
                <label className="field eval-score-field" key={criterion.id}>
                  <span>
                    {criterion.label} · вес {criterion.weight}
                    <b>{reviewScores[criterion.id] ?? 80}</b>
                  </span>
                  <small>{criterion.description}</small>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={reviewScores[criterion.id] ?? 80}
                    onChange={(event) =>
                      setReviewScores((current) => ({ ...current, [criterion.id]: Number(event.target.value) }))
                    }
                  />
                </label>
              ))
            ) : (
              <label className="field eval-score-field">
                <span>
                  Итоговая оценка<b>{reviewScores.overall ?? 80}</b>
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={reviewScores.overall ?? 80}
                  onChange={(event) => setReviewScores({ overall: Number(event.target.value) })}
                />
              </label>
            )}
            <label className="field">
              <span>Обоснование</span>
              <textarea
                required
                rows={5}
                maxLength={4_000}
                value={reviewRationale}
                onChange={(event) => setReviewRationale(event.target.value)}
              />
            </label>
            <div className="dialog-actions">
              <button
                className="button button--secondary"
                type="button"
                onClick={() => setReviewItem(null)}
                disabled={busy}
              >
                Отмена
              </button>
              <button className="button button--primary" type="submit" disabled={busy}>
                Сохранить оценку
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
    </main>
  );
}
