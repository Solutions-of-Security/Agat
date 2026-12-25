import { linkedInstanceId, processExecutionLink } from "../processExecutionLink";
import type { ProcessSource } from "../processTemplates";
import {
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { useMobileLayout } from "../hooks/useMobileLayout";
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  useNodesInitialized,
  useStore,
  useReactFlow,
  type Connection,
  type EdgeChange,
  type NodeChange,
  type ReactFlowInstance,
  type XYPosition,
} from "@xyflow/react";

import type {
  AgatEvent,
  AgatRole,
  Agent,
  CredentialSummary,
  KnowledgeCollection,
  ProcessBranch,
  ProcessDefinition,
  McpOverview,
  ProcessGraph,
  ProcessGraphEdge,
  ProcessGraphNode,
  ProcessInstance,
  ProcessNodeType,
  RunTrace,
  TestProcessNodeResult,
  UpdateProcessRequest,
} from "../types";
import { api, ApiError, hasDraftRevision } from "../lib/api";
import { useActionDialog } from "./ActionDialog";
import { processReadiness } from "../processReadiness";
import { autoLayout, hasOverlappingSteps, insertionPosition, splitConnection, insertionPoints, planProcessSteps } from "../processLayout";
import { matchesSearch, searchTerms } from "../searchText";
import { ProcessRequirements } from "./ProcessRequirements";
import { ProcessStepList } from "./ProcessStepList";
import "./process-editor.css";
import { AccessibleTabList, TabPanel, type TabDefinition } from "./AccessibleTabs";
import { Icon } from "./Icon";
import { ProcessOutline } from "./ProcessOutline";
import { ProcessChecks } from "./ProcessChecks";
import { ProcessScenarioReadiness } from "./ProcessScenarioReadiness";
import { useRecoveryFocus } from "../hooks/useRecoveryTarget";
import { recoveryTarget } from "../scenarioPreflight";
import {
  processEdgeTypes,
  type ProcessEdgeData,
  type ProcessFlowEdge,
} from "./ProcessEdges";
import {
  ProcessInspector,
  type ProcessNodeExecutionDetails,
} from "./ProcessInspector";
import { ProcessInstances } from "./ProcessInstances";
import { missingReplayResult } from "../../../coordinator/src/replay-result";
import { ProcessReleasePanel } from "./ProcessReleasePanel";
import {
  InsertionPointField,
  type InsertionPointProps,
  ProcessNodePicker,
  processNodeTools,
} from "./ProcessNodePicker";
import { processNodeTypes, type ProcessFlowNode } from "./ProcessNodes";

type LeftPanel = "processes" | "nodes" | null;
type WorkspaceTab = "schema" | "triggers" | "executions" | "versions" | "readiness";
const workspaceTabs: readonly TabDefinition<WorkspaceTab>[] = [
  { id: "schema", label: "Схема" },
  { id: "readiness", label: "Готовность" },
  { id: "triggers", label: "Триггеры" },
  { id: "executions", label: "Выполнения" },
  { id: "versions", label: "Версии" },
];

interface PickerState {
  screenPosition: XYPosition;
  flowPosition: XYPosition;
  edgeId: string | null;
  outlineEdge?: ProcessGraphEdge;
  choosePosition?: boolean;
}

interface GraphHistory {
  entries: ProcessGraph[];
  index: number;
}

interface ClipboardGraph {
  nodes: ProcessGraphNode[];
  edges: ProcessGraphEdge[];
}

const PROCESS_NODE_TYPES = new Set<ProcessNodeType>([
  "start", "agent", "http", "transform", "data_sanitization", "wait", "approval", "artifact", "condition", "loop",
  "parallel_fork", "parallel_join", "signal", "subprocess", "end",
]);
const MAX_HISTORY = 60;

const branchLabels: Record<ProcessBranch, string> = {
  default: "",
  true: "да",
  false: "нет",
  repeat: "повтор",
  exit: "выход",
};

const executionStatusLabels: Record<ProcessNodeExecutionDetails["status"], string> = {
  pending: "Ожидает",
  queued: "В очереди",
  running: "Выполняется",
  waiting_approval: "Ждёт решения",
  waiting_external: "Ждёт события",
  completed: "Готово",
  failed: "Ошибка",
  cancelled: "Остановлено",
  visited: "Пройдено",
};

function useEditorQuery(media: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(media).matches);
  useEffect(() => {
    const query = window.matchMedia(media);
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [media]);
  return matches;
}

function cloneGraph(graph: ProcessGraph): ProcessGraph {
  return structuredClone(graph);
}

// Reserve room for the toolbar and zoom controls when fitting the whole diagram.
function diagramFit(mobile: boolean) {
  return { padding: { x: mobile ? "18px" : "32px", top: "18px", bottom: "76px" } as const, maxZoom: mobile ? 0.8 : 1.1 };
}

function ProcessViewportFit({ processId, mobile, manual }: {
  processId: string | null;
  mobile: boolean;
  manual: { current: boolean };
}) {
  const initialized = useNodesInitialized();
  const width = useStore(state => state.width);
  const height = useStore(state => state.height);
  const { fitView, setViewport, viewportInitialized } = useReactFlow();
  const fitted = useRef("");
  useEffect(() => {
    const key = `${processId}:${mobile}:${width}:${height}`;
    if (!initialized || !viewportInitialized || !width || !height || fitted.current === key) return;
    const frame = window.requestAnimationFrame(() => {
      fitted.current = key;
      if (manual.current) return;
      if (mobile) {
        // At phone widths a full-process fit can shrink a node to a few pixels.
        const zoom = Math.min(1, Math.max(0.7, (width - 64) / 356));
        void setViewport({ x: width / 2 - 188 * zoom, y: 0, zoom });
      } else {
        void fitView({ padding: 0.13, maxZoom: 1.1 });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [initialized, viewportInitialized, processId, mobile, width, height, manual, fitView, setViewport]);
  return null;
}

function graphSignature(graph: ProcessGraph): string {
  return JSON.stringify(graph);
}

function nodeSubtitle(node: ProcessGraphNode, agentsById: Map<string, Agent>): string {
  if (node.type === "agent" || node.type === "data_classification") {
    const agent = agentsById.get(node.config.agentId ?? "");
    return agent ? (agent.name === node.name ? agent.model ?? agent.role : [agent.name, agent.model].filter(Boolean).join(" · ")) : "Выберите агента";
  }
  if (node.type === "condition") {
    const condition = node.config.condition;
    if (!condition) return "Настройте условие";
    if (condition.operator === "always") return "всегда";
    return condition.value ? `результат: «${condition.value}»` : "Настройте значение";
  }
  if (node.type === "loop") return `${node.config.condition?.operator === "always" ? "" : "не более "}${node.config.maxIterations ?? 3} повторов`;
  if (node.type === "http") return `${node.config.method ?? "GET"} · ${node.config.url || "Настройте URL"}`;
  if (node.type === "transform") return node.config.template ? "шаблон выражений" : "Настройте шаблон";
  if (node.type === "data_sanitization") return node.config.sanitization?.source === "last_output" ? "Очистка результата шага" : "Очистка входа процесса";
  if (node.type === "wait") return `${node.config.waitSeconds ?? 60} сек.`;
  if (node.type === "approval") return node.config.approvalForm ? `форма · ${node.config.approvalForm.fields.length} полей` : "решение оператора";
  if (node.type === "artifact") return node.config.artifactName || "Настройте файл";
  if (node.type === "parallel_fork") return "запустить все ветки";
  if (node.type === "parallel_join") return node.config.forkId ? "дождаться всех веток" : "выберите начало веток";
  if (node.type === "signal") return node.config.signalName || "Настройте событие";
  if (node.type === "subprocess") return node.config.subprocessVersion
    ? `закреплена v${node.config.subprocessVersion}`
    : "выберите процесс";
  return "";
}

function mobileNodeHeight(type: ProcessNodeType): number {
  return type === "condition" || type === "loop" ? 126 : 112;
}

function mobileNodePositions(nodes: ProcessGraphNode[]): Map<string, XYPosition> {
  let y = 24;
  return new Map(nodes.map((node) => {
    const position = { x: 96, y };
    y += mobileNodeHeight(node.type) + 60;
    return [node.id, position];
  }));
}

function graphToFlowNodes(
  graph: ProcessGraph,
  agentsById: Map<string, Agent>,
  onSelect: (nodeId: string) => void,
  mobile: boolean,
): ProcessFlowNode[] {
  const compactPositions = mobile ? mobileNodePositions(planProcessSteps(graph).ordered) : null;
  return graph.nodes.map((node) => ({
    id: node.id,
    type: node.type,
    position: compactPositions?.get(node.id) ?? node.position,
    data: {
      kind: node.type,
      mobile,
      name: node.name,
      subtitle: nodeSubtitle(node, agentsById),
      config: structuredClone(node.config),
      storedPosition: node.position,
      onSelect,
    },
  }));
}

function graphToFlowEdges(
  graph: ProcessGraph,
  onInsert: ProcessEdgeData["onInsert"],
): ProcessFlowEdge[] {
  return graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.branch === "default" ? "default" : edge.branch,
    type: "process",
    animated: edge.branch === "repeat",
    data: { branch: edge.branch, onInsert },
    markerEnd: { type: MarkerType.ArrowClosed },
  }));
}

function flowNodeToGraph(node: ProcessFlowNode, mobile: boolean): ProcessGraphNode {
  return {
    id: node.id,
    type: node.data.kind,
    name: node.data.name,
    position: mobile
      ? { ...node.data.storedPosition }
      : { x: node.position.x, y: node.position.y },
    config: structuredClone(node.data.config),
  };
}

function flowEdgeToGraph(edge: ProcessFlowEdge): ProcessGraphEdge {
  const branch = edge.data?.branch ?? (edge.sourceHandle || "default") as ProcessBranch;
  return { id: edge.id, source: edge.source, target: edge.target, branch };
}

function graphFromFlow(nodes: ProcessFlowNode[], edges: ProcessFlowEdge[], mobile: boolean): ProcessGraph {
  return {
    nodes: nodes.map((node) => flowNodeToGraph(node, mobile)),
    edges: edges.map(flowEdgeToGraph),
  };
}

function defaultNode(
  type: ProcessNodeType,
  position: XYPosition,
  agents: Agent[],
): ProcessGraphNode {
  const id = crypto.randomUUID();
  const defaults: Record<ProcessNodeType, Pick<ProcessGraphNode, "name" | "config">> = {
    start: { name: "Старт", config: {} },
    data_classification: { name: "Классификация данных", config: { agentId: agents[0]?.id } },
    data_sanitization: { name: "Санитизация данных", config: { sanitization: { source: "input", format: "text",
      personal: true, commercial: true, personalDictionary: "", commercialDictionary: "" } } },
    agent: {
      name: agents[0]?.name ?? "Агент",
      config: { agentId: agents[0]?.id, approvalRequired: false },
    },
    http: {
      name: "HTTP-запрос",
      config: { method: "GET", url: "", headers: {}, body: "", timeoutSeconds: 30, idempotencyHeader: "Idempotency-Key" },
    },
    transform: {
      name: "Преобразование",
      config: { template: "{{ lastOutput }}" },
    },
    wait: {
      name: "Ожидание",
      config: { waitSeconds: 60 },
    },
    approval: {
      name: "Подтверждение",
      config: { approvalMessage: "Проверьте результат предыдущего шага" },
    },
    artifact: {
      name: "Сохранить артефакт",
      config: {
        artifactName: "result.md",
        artifactMediaType: "text/markdown; charset=utf-8",
        artifactContent: "{{ lastOutput }}",
      },
    },
    condition: {
      name: "Условие",
      config: {
        condition: { source: "last_output", operator: "contains", value: "готово", caseSensitive: false },
      },
    },
    loop: {
      name: "Цикл проверки",
      config: {
        condition: { source: "last_output", operator: "contains", value: "доработать", caseSensitive: false },
        maxIterations: 3,
      },
    },
    parallel_fork: { name: "Параллельные ветки", config: {} },
    parallel_join: { name: "Объединение веток", config: {} },
    signal: {
      name: "Ожидание события",
      config: { signalName: "external.signal", signalCorrelationKey: "", signalTimeoutSeconds: 0 },
    },
    subprocess: {
      name: "Вложенный процесс",
      config: { subprocessInputTemplate: "{{ lastOutput }}" },
    },
    end: { name: "Завершение", config: {} },
  };
  return {
    id,
    type,
    name: defaults[type].name,
    config: defaults[type].config,
    position: {
      x: Math.round((position.x - 92) / 16) * 16,
      y: Math.round((position.y - 50) / 16) * 16,
    },
  };
}


function isFormTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable;
}

function eventReferencesNode(event: AgatEvent, nodeId: string, stageIds: Set<string>): boolean {
  if (event.stageId && stageIds.has(event.stageId)) return true;
  const data = event.data;
  return data?.processNodeId === nodeId
    || data?.sourceProcessNodeId === nodeId
    || data?.targetProcessNodeId === nodeId;
}

function executionForNode(trace: RunTrace | null, nodeId: string): ProcessNodeExecutionDetails | null {
  if (!trace) return null;
  const stages = trace.run.stages.filter((stage) => stage.processNodeId === nodeId);
  const latestStage = stages.at(-1) ?? null;
  const stageIds = new Set(stages.map((stage) => stage.id));
  const events = trace.events.filter((event) => eventReferencesNode(event, nodeId, stageIds));
  const entered = events.some((event) => event.type === "process.node.entered");
  if (!latestStage && !entered) return null;
  const inputEvent = latestStage
    ? [...trace.events]
      .reverse()
      .find((event) => event.stageId === latestStage.id && (event.type === "trace.input" || event.data?.kind === "input"))
    : null;
  return {
    status: latestStage?.status ?? "visited",
    input: inputEvent?.data ?? trace.run.input,
    output: latestStage?.output ?? null,
    events,
    attempt: latestStage?.attempt ?? null,
    startedAt: latestStage?.startedAt ?? null,
    completedAt: latestStage?.completedAt ?? null,
  };
}

function transitionKey(source: unknown, target: unknown): string | null {
  return typeof source === "string" && typeof target === "string" ? `${source}\u0000${target}` : null;
}

interface ProcessCatalogPanelProps {
  panel: Exclude<LeftPanel, null>;
  insertion: InsertionPointProps;
  excluded: ProcessNodeType[];
  processes: ProcessDefinition[];
  selectedProcessId: string | null;
  processDescription: string;
  onClose: () => void;
  onCreate?: () => void;
  onChooseProcess: (processId: string) => void;
  onDescriptionChange: (value: string) => void;
  onAddNode: (type: ProcessNodeType) => void;
}

function ProcessCatalogPanel({
  panel,
  insertion,
  excluded,
  processes,
  selectedProcessId,
  processDescription,
  onClose,
  onCreate,
  onChooseProcess,
  onDescriptionChange,
  onAddNode,
}: ProcessCatalogPanelProps) {
  const [query, setQuery] = useState("");
  const terms = searchTerms(query);
  const tools = processNodeTools.filter((tool) => !excluded.includes(tool.type)
    && matchesSearch([tool.label, tool.description, ...tool.keywords].join(" "), terms));
  const filteredProcesses = processes.filter((process) => matchesSearch([process.name, process.description].join(" "), terms));

  return (
    <aside className="process-side-panel" role="region" aria-label={panel === "processes" ? "Библиотека процессов" : "Доступные шаги"}>
      <header>
        <div>
          <small>{panel === "processes" ? "Библиотека" : "Каталог"}</small>
          <h2>{panel === "processes" ? "Процессы" : "Шаги"}</h2>
        </div>
        <button className="icon-button" type="button" aria-label="Закрыть панель" onClick={onClose}>
          <Icon name="close" size={17} />
        </button>
      </header>
      {panel === "processes" ? (
        <>
          <button className="process-side-panel__create" type="button" disabled={!onCreate} onClick={onCreate}>
            <Icon name="plus" size={16} />Новый процесс
          </button>
          <label className="process-side-panel__search"><Icon name="search" size={15} /><input aria-label="Найти процесс" placeholder="Найти процесс" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          <div className="process-side-panel__list">
            {filteredProcesses.map((process) => (
              <button
                className={process.id === selectedProcessId ? "is-active" : ""}
                type="button"
                key={process.id}
                onClick={() => onChooseProcess(process.id)}
              >
                <span><strong>{process.name}</strong><small>{process.isTemplate ? "Шаблон" : process.activeInstances ? `${process.activeInstances} в работе` : process.publishedVersion ? `Опубликован · v${process.publishedVersion}` : "Черновик"}</small></span>
                {process.hasUnpublishedChanges ? <i aria-label="Есть черновик" /> : null}
              </button>
            ))}
            {!filteredProcesses.length ? <p className="process-side-panel__hint">Процессы не найдены. Измените запрос.</p> : null}
          </div>
          <label className="process-side-panel__description">
            <span>Описание процесса</span>
            <textarea
              rows={5}
              maxLength={1_000}
              readOnly={!onCreate}
              value={processDescription}
              placeholder="Что делает этот процесс"
              onChange={(event) => onDescriptionChange(event.target.value)}
            />
          </label>
        </>
      ) : (
        <>
          <label className="process-side-panel__search">
            <Icon name="search" size={15} />
            <input value={query} aria-label="Поиск шагов" placeholder="Поиск шагов" onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && terms.length && tools[0]) onAddNode(tools[0].type);
              }} />
          </label>
          <InsertionPointField {...insertion} />
          <p className="process-side-panel__hint">Клик вставит шаг в выбранное место. Перетаскивание добавит его без связей.</p>
          <div className="process-side-panel__tools">
            {!tools.length && <p>Шаги не найдены. Измените запрос.</p>}
            {tools.map((tool) => (
              <button
                draggable
                type="button"
                key={tool.type}
                onClick={() => onAddNode(tool.type)}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "copy";
                  event.dataTransfer.setData("application/agat-process-node", tool.type);
                }}
              >
                <span className={`process-node-picker__icon process-node-picker__icon--${tool.type}`}><Icon name={tool.icon} size={18} /></span>
                <span><strong>{tool.label}</strong><small>{tool.description}</small></span>
              </button>
            ))}
          </div>
        </>
      )}
    </aside>
  );
}

interface ProcessesPageProps {
  discardedDrafts: Set<string>;
  beforeLeaveRef: { current: (() => Promise<boolean>) | null };
  requestedProcessId?: string | null;
  linkedInstance?: ProcessInstance | null;
  processRoute: string;
  linkStale: boolean;
  processes: ProcessDefinition[];
  instances: ProcessInstance[];
  scheduleSupported: boolean;
  mcp: McpOverview;
  agents: Agent[];
  credentials: CredentialSummary[];
  collections: KnowledgeCollection[];
  roles: AgatRole[];
  canDesign: boolean;
  canRun: boolean;
  busy: boolean;
  error: string | null;
  onCreate: (source?: ProcessSource) => void;
  onClearError: () => void;
  onSave: (processId: string, payload: UpdateProcessRequest) => Promise<ProcessDefinition>;
  onPublish: (processId: string, expectedDraftRevision: string) => Promise<ProcessDefinition>;
  onStart: (process: ProcessDefinition) => void;
  onCancel: (instanceId: string) => void;
  onReplay: (instanceId: string, mode: "safe" | "live") => Promise<ProcessInstance>;
  onOpenRun: (runId: string) => void;
  onManageCredentials?: () => void;
  onChanged: () => void | Promise<void>;
}

export function ProcessesPage({
  discardedDrafts,
  beforeLeaveRef,
  requestedProcessId,
  linkedInstance,
  processRoute,
  linkStale,
  processes,
  instances,
  scheduleSupported,
  mcp,
  agents,
  credentials,
  collections,
  roles,
  canDesign: designAccess,
  canRun,
  busy,
  error,
  onCreate,
  onClearError,
  onSave,
  onPublish,
  onStart,
  onCancel,
  onReplay,
  onOpenRun,
  onManageCredentials,
  onChanged,
}: ProcessesPageProps) {
  const recovery = recoveryTarget(processRoute);
  const linkId = linkedInstanceId(recovery);
  const missingProcess = linkId !== undefined && !processes.some(process =>
    process.id === recovery.get("processId") && process.publishedVersion > 0);
  const mobile = useMobileLayout();
  const preferList = useEditorQuery("(max-width: 1199px)");
  const [presentation, setPresentation] = useState<"list" | "graph" | null>(null);
  const listMode = presentation ? presentation === "list" : preferList;
  const pendingSaveRef = useRef<Promise<boolean> | null>(null);
  const pendingLeaveRef = useRef<Promise<boolean> | null>(null);
  const requestAction = useActionDialog();
  const agentSignature = agents.map((agent) => `${agent.id}:${agent.name}:${agent.model ?? ""}:${agent.updatedAt}`).join("|");
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agentSignature]);
  const requestedId = recovery.get("processId");
  const unavailable = Boolean(requestedId && !processes.some((process) => process.id === requestedId));
  const [selectedProcessId, setSelectedProcessId] = useState<string | null>(recovery.get("processId") ?? processes[0]?.id ?? null);
  const selectedProcess = useMemo(
    () => missingProcess || unavailable ? null : processes.find((process) => process.id === selectedProcessId) ?? null,
    [missingProcess, unavailable, processes, selectedProcessId],
  );
  const [nodes, setNodes] = useState<ProcessFlowNode[]>([]);
  const [edges, setEdges] = useState<ProcessFlowEdge[]>([]);
  const nodesRef = useRef<ProcessFlowNode[]>([]);
  const edgesRef = useRef<ProcessFlowEdge[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [processName, setProcessName] = useState("");
  const [processDescription, setProcessDescription] = useState("");
  const [requiredToolsText, setRequiredToolsText] = useState("");
  const [requiredKnowledgeIds, setRequiredKnowledgeIds] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [leftPanel, setLeftPanel] = useState<LeftPanel>(null);
  const [executionsOpen, setExecutionsOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("schema");
  useRecoveryFocus(recovery.get("field") === "requiredKnowledge" ? "process-required-knowledge" : null, workspaceTab);
  const [checksOpen, setChecksOpen] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(null);
  const [executionTrace, setExecutionTrace] = useState<RunTrace | null>(null);
  const [executionLoading, setExecutionLoading] = useState(false);
  const [executionError, setExecutionError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestProcessNodeResult | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [paletteEdgeId, setPaletteEdgeId] = useState<string | null>(null);
  const [flowInstance, setFlowInstance] = useState<ReactFlowInstance<ProcessFlowNode, ProcessFlowEdge> | null>(null);
  const canvasRef = useRef<HTMLElement>(null);
  const outlineButton = useRef<HTMLButtonElement>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const fromOutline = useRef(false);
  // Only an explicit load or our own successful write can advance this snapshot.
  // Overview polling can replace the process in the list while the editor is dirty.
  const editorRef = useRef<{ base: ProcessDefinition; savedRevision: number; blocked: boolean; loading: boolean } | null>(null);
  const latestDraftRef = useRef<{ editor: typeof editorRef.current; id: string; payload: UpdateProcessRequest; revision: number } | null>(null);
  const [blocked, setBlocked] = useState<"conflict" | "unsupported" | "reopen" | null>(null);
  const conflict = blocked === "conflict";
  const unsupported = blocked === "unsupported" || (designAccess && !!selectedProcess && !hasDraftRevision(selectedProcess.draftRevision));
  const canDesign = designAccess && !unsupported && blocked !== "reopen";
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const previousMobileRef = useRef(mobile);
  const manualView = useRef(false);
  useEffect(() => {
    // Other tabs unmount the canvas, including its transform.
    if (workspaceTab !== "schema") manualView.current = false;
  }, [workspaceTab]);
  const revisionRef = useRef(0);
  const historyRef = useRef<GraphHistory>({ entries: [], index: -1 });
  const clipboardRef = useRef<ClipboardGraph | null>(null);
  const [, setHistoryRevision] = useState(0);

  useEffect(() => { nodesRef.current = nodes; }, [nodes]);
  useEffect(() => { edgesRef.current = edges; }, [edges]);

  const markDirty = useCallback(() => {
    if (!canDesign) return;
    revisionRef.current += 1;
    setDirty(true);
    setSaveFailed(false);
  }, [canDesign]);

  const selectNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId);
    setNodes((current) => current.map((node) => ({ ...node, selected: node.id === nodeId })));
  }, []);

  const clearNodeSelection = useCallback(() => {
    setSelectedNodeId(null);
    setNodes((current) => current.map((node) => node.selected ? { ...node, selected: false } : node));
  }, []);

  const openInsertPicker = useCallback<ProcessEdgeData["onInsert"]>((edgeId, flowPosition, screenPosition) => {
    setPicker({ edgeId, flowPosition, screenPosition });
  }, []);

  const setGraphState = useCallback((graph: ProcessGraph, selection: string | null = null) => {
    const nextNodes = graphToFlowNodes(graph, agentsById, selectNode, mobile)
      .map((node) => ({ ...node, selected: node.id === selection }));
    const nextEdges = graphToFlowEdges(graph, openInsertPicker);
    nodesRef.current = nextNodes;
    edgesRef.current = nextEdges;
    setNodes(nextNodes);
    setEdges(nextEdges);
    setSelectedNodeId(selection);
  }, [agentsById, mobile, openInsertPicker, selectNode]);

  const updateHistoryAvailability = useCallback(() => setHistoryRevision((value) => value + 1), []);

  const resetHistory = useCallback((graph: ProcessGraph) => {
    historyRef.current = { entries: [cloneGraph(graph)], index: 0 };
    updateHistoryAvailability();
  }, [updateHistoryAvailability]);

  const recordHistory = useCallback((graph: ProcessGraph) => {
    const history = historyRef.current;
    const current = history.entries[history.index];
    if (current && graphSignature(current) === graphSignature(graph)) return;
    const entries = history.entries.slice(0, history.index + 1);
    entries.push(cloneGraph(graph));
    if (entries.length > MAX_HISTORY) entries.shift();
    historyRef.current = { entries, index: entries.length - 1 };
    updateHistoryAvailability();
  }, [updateHistoryAvailability]);

  const commitGraph = useCallback((graph: ProcessGraph, selection: string | null = selectedNodeId) => {
    if (!canDesign) return;
    recordHistory(graph);
    setGraphState(graph, selection);
    markDirty();
  }, [canDesign, markDirty, recordHistory, selectedNodeId, setGraphState]);

  useEffect(() => {
    const previousMobile = previousMobileRef.current;
    if (previousMobile === mobile) return;
    previousMobileRef.current = mobile;
    manualView.current = false;
    if (!editorRef.current || nodesRef.current.length === 0) return;
    const graph = graphFromFlow(nodesRef.current, edgesRef.current, previousMobile);
    setGraphState(graph, selectedNodeId);
  }, [mobile, selectedNodeId, setGraphState]);

  useEffect(() => {
    // Opening an execution must never auto-arrange and save an unrelated draft.
    if (missingProcess || unavailable || (selectedProcessId && processes.some(process => process.id === selectedProcessId))) return;
    setSelectedProcessId(processes[0]?.id ?? null);
  }, [missingProcess, unavailable, processes, selectedProcessId]);

  const loadDraft = useCallback((process: ProcessDefinition, arrange = true) => {
    manualView.current = false;
    setOutlineOpen(false);
    fromOutline.current = false;
    revisionRef.current = 0;
    const arrangeDraft = arrange && canDesign && process.publishedVersion === 0 && hasOverlappingSteps(process.draftGraph);
    const invalid = designAccess && !hasDraftRevision(process.draftRevision);
    const graph = arrangeDraft ? autoLayout(process.draftGraph) : process.draftGraph;
    setGraphState(graph);
    resetHistory(graph);
    editorRef.current = { base: process, savedRevision: 0, blocked: invalid, loading: false };
    setBlocked(invalid ? "unsupported" : null);
    setReloading(false);
    setReloadError(null);
    setProcessName(process.name);
    setProcessDescription(process.description);
    setRequiredToolsText((process.draftGraph.requiredTools ?? []).join(", "));
    setRequiredKnowledgeIds(process.draftGraph.requiredKnowledgeCollectionIds ?? []);
    // A view-only relayout must not save a draft until the operator edits it.
    setDirty(false);
    setLastSavedAt(process.updatedAt);
    setEditorNotice(null);
    setSaveFailed(false);
    setChecksOpen(false);
    setPicker(null);
    setExecutionsOpen(false);
    setSelectedInstanceId(null);
    setExecutionTrace(null);
    setExecutionError(null);
    setTestResult(null);
  }, [canDesign, designAccess, resetHistory, setGraphState]);

  useEffect(() => {
    if (!selectedProcess) {
      editorRef.current = null;
      setNodes([]);
      setEdges([]);
      setProcessName("");
      setProcessDescription("");
      setDirty(false);
      setBlocked(null);
      return;
    }
    const editor = editorRef.current;
    if (editor?.base.id === selectedProcess.id && (designAccess || editor.base.draftRevision === selectedProcess.draftRevision)) {
      if (designAccess && !hasDraftRevision(selectedProcess.draftRevision)) {
        editor.blocked = true;
        setBlocked("unsupported");
      }
      return;
    }
    const reopen = designAccess && discardedDrafts.has(selectedProcess.id);
    loadDraft(selectedProcess, !reopen && linkId === undefined);
    if (reopen) {
      setBlocked("reopen");
      void reloadDraft(true);
    }
  }, [designAccess, discardedDrafts, loadDraft, selectedProcess, linkId]);

  useEffect(() => {
    setNodes((current) => current.map((node) => {
      const graphNode = flowNodeToGraph(node, mobile);
      return {
        ...node,
        data: { ...node.data, subtitle: nodeSubtitle(graphNode, agentsById) },
      };
    }));
  }, [agentsById, mobile]);

  const selectedFlowNode = useMemo(
    () => nodes.find((node) => node.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  );
  const selectedGraphNode = selectedFlowNode ? flowNodeToGraph(selectedFlowNode, mobile) : null;
  const target = recovery.get("processId") === selectedProcess?.id ? linkId : undefined;
  const pinned = target && linkedInstance?.id === target && linkedInstance.processId === selectedProcess?.id
    ? linkedInstance : null;
  const [receipt, setReceipt] = useState<{source: string; id: string; runId: string; warning?: string} | null>(null);
  const replayRequest = useRef<symbol | null>(null);
  const receiptScope = pinned && canRun ? JSON.stringify([processRoute, pinned.processId, pinned.id, roles, designAccess]) : null;
  useLayoutEffect(() => {
    replayRequest.current = null;
    setReceipt(null);
  }, [receiptScope]);

  async function replayFromList(id: string, mode: "safe" | "live") {
    if (!pinned || id !== pinned.id) return onReplay(id, mode);
    const token = Symbol();
    replayRequest.current = token;
    setReceipt(null);
    const replay = await onReplay(id, mode);
    if (replayRequest.current !== token) return replay;
    // A large queue may keep the reply outside both recent lists.
    if (replay.replayOfInstanceId !== id || replay.processId !== pinned.processId || replay.replayMode !== "safe"
      || !replay.id || replay.id === id || !replay.runId || replay.runId === pinned.runId) {
      throw new Error("Не удалось подтвердить результат повтора. Перед новой попыткой проверьте историю запусков.");
    }
    const warning = replay.status === "failed" ? Object.values(missingReplayResult).find(message => message === replay.error)
      ?? "Повтор завершился ошибкой." : undefined;
    setReceipt({source: id, id: replay.id, runId: replay.runId, warning});
    return replay;
  }

  const executionsAvailable = target === undefined || !!pinned;
  const selectedInstances = useMemo(() => {
    if (!selectedProcess || !executionsAvailable) return [];
    const recent = instances.filter(instance => instance.processId === selectedProcess.id && instance.id !== pinned?.id);
    return pinned ? [pinned, ...recent.slice(0, 19)] : recent.slice(0, 20);
  }, [instances, selectedProcess?.id, pinned, executionsAvailable]);
  const executionProps = {
    instances: selectedInstances,
    busy: busy || !canRun || linkStale,
    receipt: receiptScope ? receipt : null,
    onOpenRun, onCancel, onReplay: replayFromList,
  };
  const selectedInstance = useMemo(
    () => selectedInstances.find((instance) => instance.id === selectedInstanceId) ?? null,
    [selectedInstanceId, selectedInstances],
  );
  const selectedNodeExecution = useMemo(
    () => selectedNodeId ? executionForNode(executionTrace, selectedNodeId) : null,
    [executionTrace, selectedNodeId],
  );
  const activeInstanceCount = selectedInstances.filter((instance) => ["queued", "running", "waiting_approval", "waiting_external", "compensating"].includes(instance.status)).length;
  const history = historyRef.current;
  const canUndo = history.index > 0;
  const canRedo = history.index >= 0 && history.index < history.entries.length - 1;

  useEffect(() => {
    if (!selectedInstance) {
      setExecutionTrace(null);
      setExecutionError(null);
      setExecutionLoading(false);
      return;
    }
    const controller = new AbortController();
    setExecutionLoading(true);
    setExecutionError(null);
    void api.runTrace(selectedInstance.runId, controller.signal)
      .then((trace) => setExecutionTrace(trace))
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setExecutionError(requestError instanceof Error ? requestError.message : "Не удалось загрузить выполнение");
      })
      .finally(() => {
        if (!controller.signal.aborted) setExecutionLoading(false);
      });
    return () => controller.abort();
  }, [selectedInstance?.runId, selectedInstance?.updatedAt]);

  useEffect(() => {
    const nodeExecutions = new Map<string, ProcessNodeExecutionDetails>();
    for (const node of nodesRef.current) {
      const details = executionForNode(executionTrace, node.id);
      if (details) nodeExecutions.set(node.id, details);
    }
    const nextNodes = nodesRef.current.map((node) => {
      const details = nodeExecutions.get(node.id);
      return {
        ...node,
        data: {
          ...node.data,
          execution: details ? {
            status: details.status,
            label: executionStatusLabels[details.status],
            attempt: details.attempt,
          } : undefined,
        },
      };
    });
    const transitions = new Set((executionTrace?.events ?? []).flatMap((event) => {
      if (event.type !== "process.transition") return [];
      const key = transitionKey(event.data?.sourceProcessNodeId, event.data?.targetProcessNodeId);
      return key ? [key] : [];
    }));
    const activeNodeIds = new Set(selectedInstance?.activeNodes?.map((node) => node.id) ?? (selectedInstance?.currentNode ? [selectedInstance.currentNode.id] : []));
    const nextEdges = edgesRef.current.map((edge) => ({
      ...edge,
      data: edge.data ? {
        ...edge.data,
        executed: transitions.has(`${edge.source}\u0000${edge.target}`),
        active: activeNodeIds.has(edge.target) && ["queued", "running", "waiting_approval", "waiting_external", "compensating"].includes(selectedInstance?.status ?? ""),
      } : edge.data,
    }));
    nodesRef.current = nextNodes;
    edgesRef.current = nextEdges;
    setNodes(nextNodes);
    setEdges(nextEdges);
  }, [executionTrace, selectedInstance?.activeNodes, selectedInstance?.currentNode?.id, selectedInstance?.status]);

  useEffect(() => setTestResult(null), [selectedNodeId]);

  function currentGraph(): ProcessGraph {
    const graph = { ...editorRef.current?.base.draftGraph, ...graphFromFlow(nodesRef.current, edgesRef.current, mobile) };
    delete graph.requiredTools;
    if (requiredKnowledgeIds.length || graph.requiredKnowledgeCollectionIds !== undefined) graph.requiredKnowledgeCollectionIds = requiredKnowledgeIds;
    const requiredTools = [...new Set(requiredToolsText.split(/[\s,]+/).filter(Boolean))];
    return requiredTools.length ? { ...graph, requiredTools } : graph;
  }

  function currentPayload(): UpdateProcessRequest | null {
    const base = editorRef.current?.base;
    if (!base || base.id !== selectedProcess?.id) return null;
    return { name: processName, description: processDescription, graph: currentGraph(),
      isTemplate: base.isTemplate, expectedDraftRevision: base.draftRevision };
  }

  function pickerAtCanvasCenter(edgeId: string | null = null): PickerState | null {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const bounds = canvas.getBoundingClientRect();
    if (listMode) {
      const graph = currentGraph();
      const lastX = Math.max(0, ...graph.nodes.map((node) => node.position.x));
      return {
        edgeId,
        flowPosition: { x: lastX + 340, y: 144 },
        screenPosition: { x: bounds.left + (bounds.width - 336) / 2, y: bounds.top + 48 },
      };
    }
    if (!flowInstance) return null;
    const screenPosition = {
      x: Math.min(bounds.right - 340, bounds.left + Math.max(72, bounds.width * 0.46)),
      y: Math.min(bounds.bottom - 460, bounds.top + Math.max(68, bounds.height * 0.24)),
    };
    return {
      edgeId,
      screenPosition,
      flowPosition: flowInstance.screenToFlowPosition({
        x: bounds.left + bounds.width / 2,
        y: bounds.top + bounds.height / 2,
      }),
    };
  }

  function focusInspector() {
    window.requestAnimationFrame(() => canvasRef.current?.querySelector<HTMLButtonElement>(".process-inspector__close")?.focus());
  }

  function openOutline() {
    setLeftPanel(null);
    setOutlineOpen(true);
  }

  function insertFromOutline(edge: ProcessGraphEdge) {
    const picker = pickerAtCanvasCenter(edge.id);
    if (!canDesign || !picker) return;
    fromOutline.current = true;
    setOutlineOpen(false);
    setPicker({ ...picker, outlineEdge: edge });
  }

  function openNodePicker(edgeId?: string) {
    const next = pickerAtCanvasCenter(edgeId ?? insertionPoints(currentGraph(), selectedNodeId).suggested);
    if (canDesign && next) setPicker({ ...next, choosePosition: !edgeId });
  }

  function chooseProcess(processId: string) {
    setLeftPanel(null);
    window.location.hash = "#processes?processId=" + encodeURIComponent(processId);
  }

  async function loadProcess(processId: string) {
    const route = window.location.hash;
    if (!await mayLeave() || route !== window.location.hash) return;
    editorRef.current = null;
    onClearError();
    setSelectedProcessId(processId);
    setWorkspaceTab("schema");
    setLeftPanel(null);
  }

  // The create response can arrive before the next accepted overview.
  const createdId = processes.some(process => process.id === requestedProcessId) ? requestedProcessId : null;
  useEffect(() => {
    if (createdId) void loadProcess(createdId);
  }, [createdId]);

  const recoveryKey = recovery.toString();
  const handledRecovery = useRef<string | null>(null);
  useEffect(() => {
    if (handledRecovery.current === recoveryKey) return;
    const id = recovery.get("processId");
    if (id && !processes.some((process) => process.id === id)) return;
    handledRecovery.current = recoveryKey;
    if (id && id !== selectedProcessId) void loadProcess(id);
  }, [recoveryKey, processes]);
  useEffect(() => {
    if (recovery.get("processId") !== selectedProcessId) return;
    const tab = recovery.get("tab") as WorkspaceTab;
    if (workspaceTabs.some((item) => item.id === tab)) setWorkspaceTab(tab);
    const nodeId = recovery.get("nodeId");
    if (nodeId && selectedProcess) {
      if (nodesRef.current.some((node) => node.id === nodeId)) {
        setWorkspaceTab("schema");
        selectNode(nodeId);
      } else {
        clearNodeSelection();
        setEditorNotice("Шаг из ссылки не найден. Открыта текущая схема процесса.");
      }
    }
  }, [recoveryKey, selectedProcess?.id, selectNode, clearNodeSelection]);

  function insertNode(type: ProcessNodeType, state: PickerState) {
    if (!canDesign) return;
    setEditorNotice(null);
    const graph = currentGraph();
    if (state.edgeId && !graph.edges.some((edge) => edge.id === state.edgeId)) {
      setPicker(null);
      setLeftPanel(null);
      setEditorNotice("Схема изменилась. Выберите место вставки ещё раз.");
      return;
    }
    if (type === "start" && graph.nodes.some((node) => node.type === "start")) {
      setEditorNotice("В процессе может быть только один старт");
      return;
    }
    if (type === "agent" && agents.length === 0) {
      setEditorNotice("Сначала создайте хотя бы одного агента");
      return;
    }
    const node = defaultNode(type, state.flowPosition, agents);
    let nextEdges = [...graph.edges];
    if (state.edgeId) {
      const replaced = nextEdges.find((edge) => edge.id === state.edgeId);
      const original = state.outlineEdge;
      const position = replaced ? insertionPosition(graph, replaced) : null;
      if (!replaced || !position || (original && (replaced.source !== original.source
        || replaced.target !== original.target || replaced.branch !== original.branch))) {
        setEditorNotice("Связь больше недоступна. Выберите другую связь.");
        setPicker(null);
        return;
      }
      // This is the top-left position in the saved graph, even in the mobile layout.
      node.position = position;
      nextEdges = splitConnection(nextEdges, replaced, node, crypto.randomUUID());
    }
    const next = { ...graph, nodes: [...graph.nodes, node], edges: nextEdges };
    const needsSpace = !state.outlineEdge && state.edgeId && (listMode || state.choosePosition || hasOverlappingSteps(next));
    commitGraph(needsSpace ? autoLayout(next) : next, node.id);
    if (needsSpace && !listMode) window.requestAnimationFrame(() => void flowInstance?.fitView({ padding: 0.18, maxZoom: 1.1 }));
    if (fromOutline.current) focusInspector();
    setLeftPanel(null);
    setPicker(null);
  }

  function addNodeAtCenter(type: ProcessNodeType) {
    const state = pickerAtCanvasCenter(paletteEdgeId);
    if (state) insertNode(type, { ...state, choosePosition: true });
  }

  function changeSelectedNode(next: ProcessGraphNode) {
    const graph = currentGraph();
    commitGraph({
      ...graph,
      nodes: graph.nodes.map((node) => node.id === next.id ? next : node),
    }, next.id);
  }

  function deleteNodes(nodeIds: string[]) {
    if (nodeIds.length === 0) return;
    const ids = new Set(nodeIds);
    const graph = currentGraph();
    commitGraph({
      nodes: graph.nodes.filter((node) => !ids.has(node.id)),
      edges: graph.edges.filter((edge) => !ids.has(edge.source) && !ids.has(edge.target)),
    }, null);
  }

  function undo() {
    const current = historyRef.current;
    if (current.index <= 0) return;
    current.index -= 1;
    setGraphState(cloneGraph(current.entries[current.index]!));
    markDirty();
    updateHistoryAvailability();
  }

  function redo() {
    const current = historyRef.current;
    if (current.index >= current.entries.length - 1) return;
    current.index += 1;
    setGraphState(cloneGraph(current.entries[current.index]!));
    markDirty();
    updateHistoryAvailability();
  }

  function copySelection(): boolean {
    const selectedIds = new Set(nodesRef.current.filter((node) => node.selected).map((node) => node.id));
    if (selectedIds.size === 0 && selectedNodeId) selectedIds.add(selectedNodeId);
    if (selectedIds.size === 0) return false;
    const graph = currentGraph();
    clipboardRef.current = {
      nodes: graph.nodes.filter((node) => selectedIds.has(node.id)).map((node) => structuredClone(node)),
      edges: graph.edges.filter((edge) => selectedIds.has(edge.source) && selectedIds.has(edge.target)).map((edge) => structuredClone(edge)),
    };
    setEditorNotice(`Скопировано шагов: ${selectedIds.size}`);
    return true;
  }

  function pasteSelection() {
    const copied = clipboardRef.current;
    if (!copied || copied.nodes.length === 0) return;
    const graph = currentGraph();
    const ids = new Map(copied.nodes.map((node) => [node.id, crypto.randomUUID()]));
    const pastedNodes = copied.nodes
      .filter((node) => node.type !== "start" || !graph.nodes.some((item) => item.type === "start"))
      .map((node) => ({
        ...structuredClone(node),
        id: ids.get(node.id)!,
        name: `${node.name} — копия`,
        config: {
          ...structuredClone(node.config),
          ...(node.config.forkId && ids.has(node.config.forkId) ? { forkId: ids.get(node.config.forkId) } : {}),
        },
        position: { x: node.position.x + 48, y: node.position.y + 48 },
      }));
    const pastedIds = new Set(pastedNodes.map((node) => node.id));
    const pastedEdges = copied.edges.flatMap((edge) => {
      const source = ids.get(edge.source);
      const target = ids.get(edge.target);
      if (!source || !target || !pastedIds.has(source) || !pastedIds.has(target)) return [];
      return [{ ...structuredClone(edge), id: crypto.randomUUID(), source, target }];
    });
    commitGraph({ nodes: [...graph.nodes, ...pastedNodes], edges: [...graph.edges, ...pastedEdges] }, pastedNodes[0]?.id ?? null);
  }

  function duplicateSelection() {
    if (copySelection()) pasteSelection();
  }

  function applyAutomaticLayout() {
    manualView.current = false;
    const graph = autoLayout(currentGraph());
    commitGraph(graph, selectedNodeId);
    window.requestAnimationFrame(() => void flowInstance?.fitView({ ...diagramFit(mobile), duration: 260 }));
  }

  async function testNode(node: ProcessGraphNode, input: string) {
    if (!canRun || !selectedProcess) return;
    setTestBusy(true);
    setTestResult(null);
    setEditorNotice(null);
    try {
      const result = await api.testProcessNode(selectedProcess.id, node, input);
      setTestResult(result);
      setEditorNotice(result.runId
        ? "Тест шага добавлен в очередь"
        : `Тест завершён${result.branch && result.branch !== "default" ? ` · ветка ${branchLabels[result.branch]}` : ""}`);
    } catch (requestError) {
      setEditorNotice(requestError instanceof Error ? requestError.message : "Не удалось протестировать шаг");
    } finally {
      setTestBusy(false);
    }
  }

  async function runFromNode(node: ProcessGraphNode, input: string) {
    if (!canRun || !selectedProcess) return;
    setTestBusy(true);
    setEditorNotice(null);
    try {
      const instance = await api.startProcess(selectedProcess.id, {
        input,
        priority: 50,
        resultDestination: "history",
        artifactPath: "",
        startNodeId: node.id,
      });
      setSelectedInstanceId(instance.id);
      setExecutionsOpen(true);
      setEditorNotice(`Запуск продолжен с шага «${node.name}»`);
    } catch (requestError) {
      setEditorNotice(requestError instanceof Error ? requestError.message : "Не удалось запустить процесс с выбранного шага");
    } finally {
      setTestBusy(false);
    }
  }

  const base = editorRef.current?.base;
  const changed = canDesign && base?.id === selectedProcess?.id && base?.draftRevision !== selectedProcess?.draftRevision;
  const stale = blocked === "reopen" || conflict || changed || unsupported;
  const protectCopy = dirty || conflict || (stale && (editorRef.current?.savedRevision ?? 0) > 0);
  useLayoutEffect(() => {
    const payload = currentPayload();
    latestDraftRef.current = selectedProcess && payload
      ? { editor: editorRef.current, id: selectedProcess.id, payload, revision: revisionRef.current } : null;
  });

  async function save(quiet = false, publishAfter = false): Promise<boolean> {
    if (!canDesign) return !dirty;
    const editor = editorRef.current;
    if (!editor || editor.loading || editor.blocked) return false;
    const requestedRevision = revisionRef.current;
    const previous = pendingSaveRef.current;
    const pending = (async () => {
      if (previous) await previous;
      const snapshot = latestDraftRef.current;
      if (!snapshot || snapshot.editor !== editor || editorRef.current !== editor || editor.loading || editor.blocked
        || editor.base.id !== snapshot.id || revisionRef.current !== snapshot.revision) return false;
      if (publishAfter && requestedRevision !== snapshot.revision) return false;
      setSaveFailed(false);
      try {
        if (editor.savedRevision !== snapshot.revision) {
          const updated = await onSave(snapshot.id, { ...snapshot.payload, expectedDraftRevision: editor.base.draftRevision });
          if (editorRef.current !== editor) return false;
          editor.base = updated;
          editor.savedRevision = snapshot.revision;
          setLastSavedAt(updated.updatedAt);
          if (revisionRef.current !== snapshot.revision) return false;
          setDirty(false);
          if (!quiet && !publishAfter) setEditorNotice("Черновик сохранён");
        }
        if (editor.blocked) return false;
        if (publishAfter) {
          // Never publish the current server head implicitly, even after our own PATCH.
          const published = await onPublish(snapshot.id, editor.base.draftRevision);
          if (editorRef.current !== editor) return false;
          editor.base = published;
          setLastSavedAt(published.updatedAt);
          setEditorNotice(`Опубликована версия ${published.publishedVersion}`);
        }
        return revisionRef.current === snapshot.revision;
      } catch (failure) {
        if (editorRef.current !== editor) return false;
        if (failure instanceof ApiError && failure.status === 409
          && (failure.code === "PROCESS_DRAFT_CONFLICT" || failure.code === "PROCESS_DRAFT_UNSUPPORTED")) {
          editor.blocked = true;
          setBlocked(failure.code === "PROCESS_DRAFT_CONFLICT" ? "conflict" : "unsupported");
        }
        setSaveFailed(editor.savedRevision !== snapshot.revision);
        return false;
      }
    })();
    pendingSaveRef.current = pending;
    const saved = await pending;
    if (pendingSaveRef.current === pending) pendingSaveRef.current = null;
    return saved;
  }

  function downloadDraft() {
    const local = currentPayload();
    if (!local) return;
    const { name, description, isTemplate, graph } = local;
    const blob = new Blob([JSON.stringify({ name, description, isTemplate, graph }, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.download = "agat-process-draft.json";
    link.href = URL.createObjectURL(blob);
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
  }

  async function confirmDiscard(reload: boolean) {
    const result = await requestAction({
      title: reload ? "Загрузить свежий черновик?" : "Закрыть мою копию?",
      subject: processName,
      description: "У вас есть изменения, которых может не быть на сервере.",
      confirmLabel: reload ? "Заменить мою копию" : "Закрыть без сохранения",
      impact: reload ? "Текущая схема и история отмены будут заменены версией с сервера."
        : "При выходе вы потеряете локальные изменения и историю отмены.",
      recovery: "Чтобы сохранить свои изменения, нажмите «Отмена» и скачайте копию в JSON.",
      tone: "warning",
    });
    return result.confirmed;
  }

  function mayLeave() {
    if (pendingLeaveRef.current) return pendingLeaveRef.current;
    const pending = checkLeave().finally(() => {
      if (pendingLeaveRef.current === pending) pendingLeaveRef.current = null;
    });
    pendingLeaveRef.current = pending;
    return pending;
  }

  async function checkLeave() {
    const editor = editorRef.current;
    if (editor?.loading) return false;
    if (pendingSaveRef.current) return save(true);
    if ((stale || saveFailed) && protectCopy) {
      const revision = revisionRef.current;
      if (!await confirmDiscard(false)) return false;
      if (editorRef.current !== editor || editor?.loading || revision !== revisionRef.current || pendingSaveRef.current) return false;
      // History can return before an overlapping overview refresh reaches the browser.
      if (editor && stale) discardedDrafts.add(editor.base.id);
      onClearError();
      return true;
    }
    if (!dirty && stale && editor) discardedDrafts.add(editor.base.id);
    return !dirty || save(true);
  }

  async function reloadDraft(reopening = false) {
    const editor = editorRef.current;
    if (!editor || editor.loading || pendingSaveRef.current) return;
    const revision = revisionRef.current;
    if (!reopening && protectCopy && !await confirmDiscard(true)) return;
    if (editorRef.current !== editor || revision !== revisionRef.current || pendingSaveRef.current) return;
    editor.loading = true;
    if (reopening) editor.blocked = true;
    setReloading(true);
    setReloadError(null);
    try {
      const fresh = await api.getProcess(editor.base.id);
      if (editorRef.current !== editor) return;
      if (revision !== revisionRef.current) {
        setReloadError("Во время загрузки вы изменили черновик. Ваша копия сохранена в редакторе.");
        return;
      }
      onClearError();
      loadDraft(fresh, false);
      discardedDrafts.delete(fresh.id);
      setEditorNotice("Загружен свежий черновик.");
      void onChanged();
    } catch (failure) {
      if (editorRef.current !== editor) return;
      if (failure instanceof ApiError && failure.code === "PROCESS_DRAFT_UNSUPPORTED") {
        editor.blocked = true;
        setBlocked("unsupported");
      }
      setReloadError(failure instanceof Error ? failure.message : "Не удалось загрузить черновик.");
    } finally {
      editor.loading = false;
      if (editorRef.current === editor) setReloading(false);
    }
  }

  useEffect(() => {
    beforeLeaveRef.current = mayLeave;
    return () => { beforeLeaveRef.current = null; };
  });

  useEffect(() => {
    if (!protectCopy) return;
    const protectDraft = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", protectDraft);
    return () => window.removeEventListener("beforeunload", protectDraft);
  }, [protectCopy]);

  async function publish() {
    if (!canDesign) return;
    const payload = currentPayload();
    if (!selectedProcess || !payload) return;
    if (!processName.trim()) { setEditorNotice("Укажите название процесса перед публикацией."); return; }
    if (processReadiness(payload.graph!, agents).length) {
      setWorkspaceTab("schema");
      setChecksOpen(true);
      return;
    }
    await save(false, true);
  }

  useEffect(() => {
    if (!dirty || busy || saveFailed || conflict || reloading || unsupported || !selectedProcess) return;
    const timer = window.setTimeout(() => void save(true), 1_300);
    return () => window.clearTimeout(timer);
  }, [busy, dirty, edges, nodes, processDescription, processName, requiredToolsText, requiredKnowledgeIds, saveFailed, conflict, reloading, unsupported, selectedProcess?.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (unavailable || workspaceTab !== "schema" || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      if (event.key === "Escape") {
        if (picker) return;
        if (checksOpen) setChecksOpen(false);
        else if (leftPanel) setLeftPanel(null);
        else if (executionsOpen) setExecutionsOpen(false);
        else clearNodeSelection();
        return;
      }
      if (!canDesign || picker) return;
      const modifier = event.metaKey || event.ctrlKey;
      const key = event.key.toLocaleLowerCase("en");
      if (modifier && key === "s") {
        event.preventDefault();
        void save();
        return;
      }
      if (isFormTarget(event.target)) return;
      if (modifier && key === "z") {
        event.preventDefault();
        if (event.shiftKey) redo(); else undo();
      } else if (modifier && key === "c") {
        event.preventDefault();
        copySelection();
      } else if (modifier && key === "v") {
        event.preventDefault();
        pasteSelection();
      } else if (modifier && key === "d") {
        event.preventDefault();
        duplicateSelection();
      } else if (event.key === "Delete" || event.key === "Backspace") {
        const ids = nodesRef.current.filter((node) => node.selected).map((node) => node.id);
        if (ids.length > 0) {
          event.preventDefault();
          deleteNodes(ids);
        }
      } else if (event.shiftKey && key === "a" && !modifier && !picker) {
        event.preventDefault();
        openNodePicker();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (missingProcess) {
    return (
      <main className="process-empty-page">
        <div>
          <h1>Выполнение процесса</h1>
          {linkId && linkedInstance === undefined ? <p role="status">Проверяем экземпляр…</p>
            : <p role="alert">Процесс из ссылки недоступен в этом проекте. Проверьте ссылку и выбранный проект.</p>}
          <a className="button button--secondary" href="#processes">К списку процессов</a>
        </div>
      </main>
    );
  }

  if (unavailable) {
    return (
      <main className="main-column process-start" id="processes">
        <div className="page-title page-title--section">
          <div role="alert">
            <h1>Процесс недоступен</h1>
            <p>В этом проекте нет процесса из ссылки. Проверьте выбранный проект.</p>
          </div>
          <button type="button" className="button button--primary" onClick={() => {
            if (processes.length) setLeftPanel("processes");
            window.location.hash = "#processes";
          }}>
            <Icon name="back" size={17} />К процессам
          </button>
        </div>
      </main>
    );
  }

  if (processes.length === 0) {
    return (
      <main className="main-column process-start" id="processes">
        <div className="page-title page-title--section">
          <div>
            <h1>Процессы</h1>
            <p>Свяжите агентов, проверки и согласования в повторяемую задачу.</p>
          </div>
          <button className="button button--primary page-title__action" type="button" disabled={!canDesign} onClick={() => onCreate()}>
            <Icon name="plus" size={18} />Новый процесс
          </button>
        </div>
        <section className="process-start__list" aria-label="Варианты создания процесса">
          <h2>С чего начать</h2>
          <button type="button" disabled={!canDesign} onClick={() => onCreate("catalog")}>
            <Icon name="layers" size={24} />
            <span><strong>Выбрать из каталога</strong><small>Найдите готовую схему по задаче и назначьте агентов.</small></span>
            <Icon name="chevron" size={18} />
          </button>
          <button type="button" disabled={!canDesign} onClick={() => onCreate("basic")}>
            <Icon name="workflow" size={24} />
            <span><strong>Начать с базовой схемы</strong><small>Откройте в редакторе связанные этапы, условие и цикл.</small></span>
            <Icon name="chevron" size={18} />
          </button>
          <button type="button" disabled={!canDesign} onClick={() => onCreate("pack")}>
            <Icon name="document" size={24} />
            <span><strong>Подготовить внутренний отчёт</strong><small>Посмотрите пример с готовыми ролями, документами и проверкой результата.</small></span>
            <Icon name="chevron" size={18} />
          </button>
        </section>
      </main>
    );
  }

  const runDisabled = stale || !selectedProcess
    || selectedProcess.publishedVersion === 0
    || selectedProcess.hasUnpublishedChanges
    || dirty;
  const publishLabel = selectedProcess?.publishedVersion ? "Новая версия" : "Опубликовать";
  const canPreviewInput = !stale && selectedProcess?.publishedVersion === 0 && !dirty
    && Boolean(selectedProcess.draftGraph.nodes.find((node) => node.type === "start")?.config.inputTemplate);
  const graph = currentGraph();
  const issues = processReadiness(graph, agents);
  const insertionEdge = picker?.edgeId ? graph.edges.find((edge) => edge.id === picker.edgeId) : null;
  const positions = picker?.choosePosition || leftPanel === "nodes" ? insertionPoints(graph, selectedNodeId).choices : [];
  function excludedSteps(connected: boolean) {
    const types: ProcessNodeType[] = [];
    if (connected || graph.nodes.some((node) => node.type === "start")) types.push("start");
    if (connected) types.push("end");
    if (!agents.length) types.push("agent");
    return types;
  }
  const savedLabel = !canDesign ? "Только чтение" : stale && !busy ? (dirty ? "Не сохранено" : "Открыта копия") : dirty
    ? saveFailed ? "Не сохранено" : busy ? "Сохраняем…" : "Есть изменения"
    : lastSavedAt
      ? `Сохранено ${new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" }).format(new Date(lastSavedAt))}`
      : "Сохранено";

  return (
    <main data-read-only={!canDesign || undefined} className={`process-page${selectedNodeId ? " has-selected-node" : ""}${executionsOpen ? " has-open-executions" : ""}`}>
      <h1 className="sr-only">Редактор процессов</h1>
      <header className="process-commandbar">
        <div className="process-commandbar__identity">
          <button
            className="process-commandbar__library"
            type="button"
            aria-label="Открыть библиотеку процессов"
            aria-expanded={leftPanel === "processes"}
            onClick={() => { setWorkspaceTab("schema"); clearNodeSelection(); setLeftPanel((current) => current === "processes" ? null : "processes"); }}
          >
            <Icon name="workflow" size={18} /><span>Процессы</span><Icon name="down" size={14} />
          </button>
          <select
            className="process-mobile-select"
            aria-label="Выбранный процесс"
            value={selectedProcessId ?? ""}
            onChange={(event) => chooseProcess(event.target.value)}
          >
            {processes.map((process) => <option value={process.id} key={process.id}>{process.name}</option>)}
          </select>
          <input
            className="process-title-input"
            readOnly={!canDesign}
            value={processName}
            maxLength={100}
            aria-label="Название процесса"
            title={processName}
            onChange={(event) => { setProcessName(event.target.value); markDirty(); }}
          />
          <span className={`process-draft-state${dirty ? " is-dirty" : ""}`}>{savedLabel}</span>
          <span className="mono process-version">{selectedProcess?.publishedVersion ? `v${selectedProcess.publishedVersion}` : "Черновик"}</span>
        </div>
        <div className="process-commandbar__actions">
          <button className="button button--secondary process-save-action" type="button" disabled={!canDesign || busy || !dirty || conflict || reloading || unsupported} onClick={() => void save()}>
            <Icon name="save" size={16} /><span>Сохранить</span>
          </button>
          <button
            className="button button--secondary"
            type="button"
            disabled={busy || (!canPreviewInput && (!canRun || runDisabled))}
            aria-label={canPreviewInput ? "Входные данные процесса" : "Запустить процесс"}
            title={canPreviewInput ? "Посмотреть и заполнить шаблон входных данных" : runDisabled ? "Сохраните и опубликуйте текущий граф" : "Запустить процесс"}
            onClick={() => selectedProcess && onStart(selectedProcess)}
          >
            <Icon name="play" size={16} /><span>{canPreviewInput ? "Входные данные" : "Запустить"}</span>
          </button>
          <button className="button button--primary" type="button" aria-label={publishLabel} disabled={!canDesign || busy || !selectedProcess || conflict || reloading || unsupported} onClick={() => void publish()}>
            <Icon name="publish" size={16} /><span>{publishLabel}</span>
          </button>
        </div>
      </header>

      <div className="process-workspace-nav">
        <AccessibleTabList activeTab={workspaceTab} ariaLabel="Рабочее пространство процесса" className="process-workspace-tabs" idPrefix="process-workspace" tabs={workspaceTabs} onChange={(tab) => { setWorkspaceTab(tab); setLeftPanel(null); setPicker(null); }} />
        <button className={`process-readiness${issues.length ? " has-issues" : ""}`} type="button" onClick={() => { setWorkspaceTab("schema"); setChecksOpen((current) => !current); }} aria-label={issues.length ? `Проверить схему: ${issues.length} замечаний` : "Схема проверена"} aria-expanded={checksOpen}>
          <Icon name={issues.length ? "warning" : "check"} size={16} /><span>{issues.length ? `Проверить схему · ${issues.length}` : "Схема проверена"}</span>
        </button>
      </div>

      {stale && (!busy || conflict) ? (
        <div className="process-editor-notice is-error process-draft-conflict">
          <div role="alert">
            {blocked === "reopen" ? (reloading ? "Проверяем копию перед повторным открытием." : "Для редактирования загрузите свежую копию.") : unsupported ? "Координатор не поддерживает проверку черновиков. Обновите все реплики перед сохранением."
              : conflict ? "Черновик изменён в другой сессии. Автосохранение остановлено."
                : "В списке процессов другая версия черновика. В редакторе открыта ваша копия."}
            {reloadError && <div>{reloadError}</div>}
          </div>
          <div className="process-draft-actions">
            <button type="button" onClick={downloadDraft}>Скачать мою копию</button>
            <button type="button" disabled={busy || reloading} onClick={() => void reloadDraft()}>
              {reloading ? "Загрузка…" : "Загрузить свежую"}
            </button>
          </div>
        </div>
      ) : saveFailed ? (
        <div className="process-editor-notice is-error process-draft-conflict">
          <div role="alert">{error ?? "Не удалось сохранить черновик."}</div>
          <div className="process-draft-actions">
            <button type="button" onClick={downloadDraft}>Скачать мою копию</button>
            <button type="button" disabled={busy} onClick={() => void save()}>Повторить сохранение</button>
          </div>
        </div>
      ) : (error || editorNotice) ? (
        <div className={`process-editor-notice${error ? " is-error" : ""}`} role={error ? "alert" : "status"}>
          <span>{error ?? editorNotice}</span>
          {!error && <button type="button" aria-label="Закрыть сообщение" onClick={() => setEditorNotice(null)}><Icon name="close" size={16} /></button>}
        </div>
      ) : null}

      <TabPanel active={workspaceTab === "schema"} idPrefix="process-workspace" tabId="schema">
      {checksOpen ? <ProcessChecks issues={issues} onClose={() => setChecksOpen(false)} onSelect={(id) => { selectNode(id); setChecksOpen(false); }} /> : null}
      <div className="process-editor-layout">
        <section ref={canvasRef} className="process-canvas" aria-label="Визуальный редактор процесса">
          <div className="process-flow-viewport" inert={mobile && Boolean(selectedNodeId || leftPanel || executionsOpen)}>
            <div className="process-editor-bar">
              <div role="group" aria-label="Вид схемы">
                <button type="button" aria-pressed={listMode} onClick={() => { setPresentation("list"); setLeftPanel(null); }}>
                  <Icon name="list" size={16} />Список
                </button>
                <button type="button" aria-pressed={!listMode} onClick={() => { setPresentation("graph"); setLeftPanel(null); }}>
                  <Icon name="workflow" size={16} />Граф
                </button>
              </div>
              <button type="button" ref={outlineButton} onClick={openOutline} title="Шаги и связи" aria-label="Шаги и связи" aria-haspopup="dialog">
                <Icon name="list" size={18} />{!mobile && <span>Шаги и связи</span>}
              </button>
              {canDesign && <>
              <button type="button" className="process-editor-bar__add" aria-label="Добавить шаг" onClick={() => {
                if (listMode || mobile) openNodePicker();
                else {
                  setPaletteEdgeId(insertionPoints(graph, selectedNodeId).suggested);
                  setLeftPanel((panel) => panel === "nodes" ? null : "nodes");
                }
              }}><Icon name="plus" size={17} /><span>Добавить шаг</span></button>
              <button type="button" disabled={!canUndo} title="Отменить изменение" aria-label="Отменить изменение" onClick={undo}><Icon name="undo" size={17} /></button>
              <button type="button" disabled={!canRedo} title="Повторить изменение" aria-label="Повторить изменение" onClick={redo}><Icon name="redo" size={17} /></button>
              {!listMode && !mobile && <button type="button" title="Автоматически расположить" aria-label="Автоматически расположить" onClick={applyAutomaticLayout}><Icon name="layout" size={18} /></button>}
              </>}
            </div>
          {listMode ? (
            <ProcessStepList key={selectedProcessId} graph={graph} nodes={nodes} selectedId={selectedNodeId}
              onSelect={selectNode} onInsert={canDesign ? openNodePicker : undefined} />
          ) : <ReactFlow<ProcessFlowNode, ProcessFlowEdge>
            nodes={nodes}
            edges={edges}
            nodeTypes={processNodeTypes}
            edgeTypes={processEdgeTypes}
            onInit={setFlowInstance}
            onWheelCapture={event => {
              if (event.target instanceof Element && event.target.closest(".react-flow__minimap")) manualView.current = true;
            }}
            onPointerMoveCapture={event => {
              if (event.buttons && event.target instanceof Element && event.target.closest(".react-flow__minimap")) manualView.current = true;
            }}
            onMoveStart={event => { if (event?.type === "wheel") manualView.current = true; }}
            onMove={event => { if (event) manualView.current = true; }}
            onNodesChange={(changes: NodeChange<ProcessFlowNode>[]) => {
              const nextNodes = applyNodeChanges(changes, nodesRef.current);
              const removedIds = new Set(changes.filter((change) => change.type === "remove").map((change) => change.id));
              const nextEdges = removedIds.size
                ? edgesRef.current.filter((edge) => !removedIds.has(edge.source) && !removedIds.has(edge.target))
                : edgesRef.current;
              nodesRef.current = nextNodes;
              edgesRef.current = nextEdges;
              setNodes(nextNodes);
              if (removedIds.size) {
                setEdges(nextEdges);
                recordHistory(graphFromFlow(nextNodes, nextEdges, mobile));
                markDirty();
                setSelectedNodeId(null);
              }
            }}
            onEdgesChange={(changes: EdgeChange<ProcessFlowEdge>[]) => {
              const nextEdges = applyEdgeChanges(changes, edgesRef.current);
              edgesRef.current = nextEdges;
              setEdges(nextEdges);
              if (changes.some((change) => change.type === "remove")) {
                recordHistory(graphFromFlow(nodesRef.current, nextEdges, mobile));
                markDirty();
              }
            }}
            onConnect={(connection: Connection) => {
              if (!connection.source || !connection.target || connection.source === connection.target) return;
              const sourceNode = nodesRef.current.find((node) => node.id === connection.source);
              const targetNode = nodesRef.current.find((node) => node.id === connection.target);
              if (!sourceNode || !targetNode || sourceNode.data.kind === "end" || targetNode.data.kind === "start") return;
              const branch = (connection.sourceHandle || "default") as ProcessBranch;
              const nextEdge: ProcessFlowEdge = {
                id: crypto.randomUUID(),
                source: connection.source,
                target: connection.target,
                sourceHandle: connection.sourceHandle || "default",
                targetHandle: connection.targetHandle,
                type: "process",
                animated: branch === "repeat",
                data: { branch, onInsert: openInsertPicker },
                markerEnd: { type: MarkerType.ArrowClosed },
              };
              const parallelFork = sourceNode.data.kind === "parallel_fork";
              const retainedEdges = parallelFork
                ? edgesRef.current.filter((edge) => !(edge.source === nextEdge.source && edge.target === nextEdge.target))
                : edgesRef.current.filter((edge) => !(edge.source === nextEdge.source && edge.data?.branch === branch));
              const nextEdges = addEdge(nextEdge, retainedEdges);
              edgesRef.current = nextEdges;
              setEdges(nextEdges);
              recordHistory(graphFromFlow(nodesRef.current, nextEdges, mobile));
              markDirty();
            }}
            isValidConnection={(connection) => {
              if (!connection.source || !connection.target || connection.source === connection.target) return false;
              const source = nodesRef.current.find((node) => node.id === connection.source);
              const target = nodesRef.current.find((node) => node.id === connection.target);
              return Boolean(source && target && source.data.kind !== "end" && target.data.kind !== "start");
            }}
            onNodeClick={(_, node) => selectNode(node.id)}
            onPaneClick={(event) => {
              if (canDesign && event.detail === 2 && flowInstance) {
                setPicker({
                  edgeId: null,
                  screenPosition: { x: event.clientX + 8, y: event.clientY + 8 },
                  flowPosition: flowInstance.screenToFlowPosition({ x: event.clientX, y: event.clientY }),
                });
              } else {
                clearNodeSelection();
              }
            }}
            onNodeDragStop={(_, node) => {
              if (mobile) return;
              const nextNodes = nodesRef.current.map((item) => item.id === node.id
                ? { ...item, position: node.position, data: { ...item.data, storedPosition: node.position } }
                : item);
              nodesRef.current = nextNodes;
              setNodes(nextNodes);
              recordHistory(graphFromFlow(nextNodes, edgesRef.current, false));
              markDirty();
            }}
            onDragOver={(event: DragEvent) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }}
            onDrop={(event: DragEvent) => {
              event.preventDefault();
              const rawType = event.dataTransfer.getData("application/agat-process-node") as ProcessNodeType;
              if (!canDesign || !PROCESS_NODE_TYPES.has(rawType) || !flowInstance) return;
              insertNode(rawType, {
                edgeId: null,
                screenPosition: { x: event.clientX, y: event.clientY },
                flowPosition: flowInstance.screenToFlowPosition({ x: event.clientX, y: event.clientY }),
              });
            }}
            ariaLabelConfig={{
              "controls.zoomIn.ariaLabel": "Увеличить схему",
              "controls.zoomOut.ariaLabel": "Уменьшить схему",
              "controls.fitView.ariaLabel": "Показать схему целиком",
            }}
            fitView={!mobile}
            fitViewOptions={{ padding: 0.13, maxZoom: 1.1 }}
            minZoom={0.16}
            maxZoom={2}
            nodesDraggable={canDesign && !mobile}
            nodesConnectable={canDesign}
            nodesFocusable={false}
            snapToGrid
            snapGrid={[16, 16]}
            selectionOnDrag
            panOnScroll
            deleteKeyCode={null}
            defaultEdgeOptions={{ type: "process", markerEnd: { type: MarkerType.ArrowClosed } }}
            colorMode="light"
            proOptions={{ hideAttribution: true }}
          >
            <ProcessViewportFit processId={selectedProcessId} mobile={mobile} manual={manualView} />
            <Background color="#d3ded9" gap={22} size={1} />
            <Controls showInteractive={false} fitViewOptions={diagramFit(mobile)}
              onZoomIn={() => { manualView.current = true; }}
              onZoomOut={() => { manualView.current = true; }}
              onFitView={() => { manualView.current = false; }} />
            {mobile ? null : <MiniMap pannable zoomable maskColor="rgb(245 247 248 / 72%)" />}
          </ReactFlow>}
          </div>

          {leftPanel ? (
            <ProcessCatalogPanel
              key={leftPanel}
              panel={leftPanel}
              insertion={{ value: paletteEdgeId, onChange: setPaletteEdgeId, choices: positions }}
              excluded={excludedSteps(Boolean(paletteEdgeId))}
              processes={processes}
              selectedProcessId={selectedProcessId}
              processDescription={processDescription}
              onClose={() => setLeftPanel(null)}
              onCreate={canDesign ? () => onCreate() : undefined}
              onChooseProcess={chooseProcess}
              onDescriptionChange={(value) => { setProcessDescription(value); markDirty(); }}
              onAddNode={addNodeAtCenter}
            />
          ) : null}

          {selectedInstance ? (
            <div className={`process-execution-banner process-execution-banner--${selectedInstance.status}`}>
              <span><i /><strong>Выполнение v{selectedInstance.processVersion}</strong><small>{selectedInstance.status === "compensating" ? "Откат" : executionStatusLabels[selectedInstance.status]}{executionLoading ? " · загрузка трассы" : ""}</small></span>
              {executionError ? <em>{executionError}</em> : null}
              <button type="button" onClick={() => onOpenRun(selectedInstance.runId)}>Полный журнал <Icon name="chevron" size={13} /></button>
              <button className="icon-button" type="button" aria-label="Закрыть просмотр выполнения" onClick={() => setSelectedInstanceId(null)}><Icon name="close" size={15} /></button>
            </div>
          ) : null}

          <ProcessInspector
            node={selectedGraphNode}
            agents={agents}
            credentials={credentials}
            processes={processes}
            currentProcessId={selectedProcess?.id ?? null}
            processNodes={graph.nodes}
            processEdges={graph.edges}
            onConnectBranch={(nodeId, branch, targetId, connected) => {
              const draft = currentGraph();
              const retained = draft.edges.filter((edge) => edge.source !== nodeId || (
                connected === undefined ? edge.branch !== branch : edge.target !== targetId
              ));
              const nextEdges = targetId && connected !== false
                ? [...retained, { id: crypto.randomUUID(), source: nodeId, target: targetId, branch }]
                : retained;
              commitGraph({ ...draft, edges: nextEdges }, nodeId);
            }}
            execution={selectedNodeExecution}
            executionLoading={executionLoading}
            defaultInput={selectedInstance?.input ?? ""}
            testResult={testResult}
            testBusy={testBusy}
            canDesign={canDesign}
            canRun={canRun && !stale}
            canRunFrom={!runDisabled}
            onChange={changeSelectedNode}
            onDelete={(nodeId) => deleteNodes([nodeId])}
            onClose={() => {
              clearNodeSelection();
              if (fromOutline.current) {
                fromOutline.current = false;
                outlineButton.current?.focus();
              }
            }}
            onTest={(node, input) => void testNode(node, input)}
            onRunFrom={(node, input) => void runFromNode(node, input)}
            onOpenRun={onOpenRun}
            onManageCredentials={onManageCredentials}
          />

          <button
            className={`process-executions-toggle${executionsOpen ? " is-active" : ""}`}
            type="button"
            disabled={!executionsAvailable}
            onClick={() => setExecutionsOpen((value) => {
              const next = !value;
              if (next && !selectedInstanceId && selectedInstances[0]) setSelectedInstanceId(selectedInstances[0].id);
              return next;
            })}
          >
            <Icon name="runs" size={15} />
            Выполнения
            <span>{selectedInstances.length}</span>
            {activeInstanceCount ? <i>{activeInstanceCount} активн.</i> : null}
            <Icon name={executionsOpen ? "down" : "up"} size={14} />
          </button>
          {executionsOpen && executionsAvailable ? (
            <div className="process-executions-drawer">
              <ProcessInstances {...executionProps} key={pinned?.id ?? "recent"}
                selectedInstanceId={selectedInstanceId} onSelect={(instance) => setSelectedInstanceId(instance.id)} />
            </div>
          ) : null}
        </section>
      </div>
      </TabPanel>

      <TabPanel active={workspaceTab === "executions"} idPrefix="process-workspace" tabId="executions">
        <section className="process-executions-page">
          <header>
            <div>
              <h2>Выполнения процесса</h2>
              {target !== undefined && !pinned ? <>
                {target && linkedInstance === undefined
                  ? <p role="status">Проверяем экземпляр…</p>
                  : <p role="alert">Не удалось открыть этот экземпляр. Проверьте ссылку и выбранный проект.</p>}
                <a href={processExecutionLink(selectedProcessId!)}>К последним выполнениям процесса</a>
              </> : pinned
                ? <p>В первой строке показан экземпляр <code>{pinned.id}</code>. Перед повтором сверьте номер.</p>
                : <p>Выберите выполнение, чтобы увидеть пройденные шаги, вход и результат на схеме.</p>}
            </div>
            {linkStale && <p role="alert">Список не обновлён. Остановка и повтор временно недоступны.</p>}
            {executionsAvailable && <span>Показано {selectedInstances.length} · {activeInstanceCount} активных</span>}
          </header>
          {executionsAvailable && (
            <ProcessInstances {...executionProps} key={pinned?.id ?? "recent"}
              selectedInstanceId={pinned?.id ?? selectedInstanceId}
              onSelect={(instance) => { setSelectedInstanceId(instance.id); setWorkspaceTab("schema"); }} />
          )}
        </section>
      </TabPanel>
      <TabPanel active={workspaceTab === "triggers"} idPrefix="process-workspace" tabId="triggers">
        <ProcessReleasePanel key={selectedProcess?.id} scheduleSupported={scheduleSupported} canDesign={canDesign} canRun={canRun} embedded initialTab="triggers" open={workspaceTab === "triggers"} process={selectedProcess} onClose={() => setWorkspaceTab("schema")} onChanged={onChanged} />
      </TabPanel>
      <TabPanel active={workspaceTab === "readiness"} idPrefix="process-workspace" tabId="readiness">
        {selectedProcess && workspaceTab === "readiness" && (
          <div className="process-preparation">
            <fieldset className="process-access" disabled={!canDesign}>
              <ProcessRequirements mcp={mcp} collections={collections} toolNames={requiredToolsText}
              collectionIds={requiredKnowledgeIds}
              onTools={(value) => { setRequiredToolsText(value); markDirty(); }}
              onCollections={(ids) => { setRequiredKnowledgeIds(ids); markDirty(); }} />
            </fieldset>
            <ProcessScenarioReadiness scheduleSupported={scheduleSupported} key={selectedProcess.id}
              process={{ ...selectedProcess, hasUnpublishedChanges: selectedProcess.hasUnpublishedChanges || dirty }}
              collections={collections} roles={roles} />
          </div>
        )}
      </TabPanel>
      <TabPanel active={workspaceTab === "versions"} idPrefix="process-workspace" tabId="versions">
        <ProcessReleasePanel canDesign={canDesign} canRun={canRun} embedded initialTab="versions" open={workspaceTab === "versions"} process={selectedProcess} onClose={() => setWorkspaceTab("schema")} onChanged={onChanged} />
      </TabPanel>

      {outlineOpen && workspaceTab === "schema" && (
        <ProcessOutline
          graph={currentGraph()}
          onClose={() => setOutlineOpen(false)}
          onSelect={id => {
            fromOutline.current = true;
            setOutlineOpen(false);
            selectNode(id);
            focusInspector();
          }}
          onInsert={canDesign && (listMode || flowInstance) ? insertFromOutline : undefined}
        />
      )}
      <ProcessNodePicker
        open={picker !== null}
        position={picker?.screenPosition ?? null}
        excludedTypes={excludedSteps(Boolean(insertionEdge))}
        insertion={picker?.choosePosition ? {
          choices: positions,
          value: picker.edgeId,
          onChange: (edgeId) => setPicker({ ...picker, edgeId }),
        } : undefined}
        insertAfter={insertionEdge ? graph.nodes.find((node) => node.id === insertionEdge.source)?.name : undefined}
        onClose={() => {
          setPicker(null);
          if (fromOutline.current) {
            fromOutline.current = false;
            outlineButton.current?.focus();
          }
        }}
        onSelect={(type) => picker && insertNode(type, picker)}
      />
    </main>
  );
}
