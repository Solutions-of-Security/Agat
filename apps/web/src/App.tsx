import { linkedInstanceId } from "./processExecutionLink";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createAgentRequestFromTemplate, type AgentMarketplaceTemplate } from "./agentMarketplace";
import { LinkedApproval, linkedApproval } from "./components/LinkedApproval";
import { approvalIdentity } from "./approvalInbox";
import { ReportRecoveryAccess } from "./reportRecovery";
import type { LaunchConfirmation } from "./lib/launchReview";
import { AgentDialog } from "./components/AgentDialog";
import type { CheckedAgent } from "./lib/agentModelCheck";
import { AdminTokenDialog } from "./components/AdminTokenDialog";
import { AgentsDirectory } from "./components/AgentsDirectory";
import { BottomNav } from "./components/BottomNav";
import { CredentialsDialog } from "./components/CredentialsDialog";
import { DeploymentStatus } from "./components/DeploymentStatus";
const LocalAccessDialog = lazy(() => import("./components/LocalAccessDialog").then(module => ({ default: module.LocalAccessDialog })));
import { NewRunDialog } from "./components/NewRunDialog";
import { NodesPage } from "./components/NodesPage";
import { OverviewPage } from "./components/OverviewPage";
import { ApprovalsPage } from "./components/ApprovalsPage";
import { ProjectDialog } from "./components/ProjectDialog";
import { NewProcessDialog, StartProcessDialog } from "./components/ProcessDialogs";
import { retainResultMarkers } from "./runProgress";
import { RunsPage } from "./components/RunsPage";
import { RunProjectPicker } from "./components/RunProjectPicker";
import { Sidebar } from "./components/Sidebar";
import { Topbar } from "./components/Topbar";
import { allRuns, runFilterFromHash, type RunQueueFilter } from "./runQueueFilters";
import type { ProcessSource } from "./processTemplates";
import type { RunPreset } from "./newRunFlow";
import type { Command } from "./workspaceSearch";
import { connectionIsCurrent } from "./lib/connectionDirectory";
import { api, ApiError, McpVoteLimited, provideAdminToken, subscribeToAdminTokenRequests, subscribeToEvents } from "./lib/api";
import { activeProjectId, activeProjectRevision, expireLocalSession, localSessionAuthenticated, localSessionRevision, logout, setActiveProjectId } from "./lib/auth";
import { canAccessView, formatAppRoute, getViewLabel, workspaceCapabilities, parseAppRoute } from "./navigation";
import { buildNotifications, createRuntimeObserver, type AppNotification } from "./notifications";
import type {
  Agent,
  Approval,
  ApprovalDecisionInput,
  ApprovalDecisionResult,
  AuthUser,
  CreateAgentRequest,
  CreateProcessRequest,
  CreateRunRequest,
  ModelRouterPolicy,
  Overview,
  ProjectSummary,
  ReplayRunRequest,
  ProcessDefinition,
  SchedulerMode,
  StartProcessRequest,
  UpdateProcessRequest,
  ViewId,
} from "./types";

const ProcessesPage = lazy(() => import("./components/ProcessesPage").then((module) => ({ default: module.ProcessesPage })));
const McpPage = lazy(() => import("./components/McpPage").then((module) => ({ default: module.McpPage })));
const ModelsPage = lazy(() => import("./components/ModelsPage").then((module) => ({ default: module.ModelsPage })));
const KnowledgePage = lazy(() => import("./components/KnowledgePage").then((module) => ({ default: module.KnowledgePage })));
const EvalsPage = lazy(() => import("./components/EvalsPage").then((module) => ({ default: module.EvalsPage })));
const A2APage = lazy(() => import("./components/A2APage").then((module) => ({ default: module.A2APage })));
const FleetPage = lazy(() => import("./components/FleetPage").then((module) => ({ default: module.FleetPage })));
function leaveLocalProject() {
  // A deep link from the previous project must not be opened under the next login.
  window.history.replaceState(null, "", "#overview");
  expireLocalSession();
}

function executionFromLocation() {
  const [view, query] = window.location.hash.split("?", 2);
  return view === "#processes" ? linkedInstanceId(new URLSearchParams(query)) ?? undefined : undefined;
}

function routeFromLocation() {
  return parseAppRoute(window.location.hash);
}

export default function App() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [checkedInstance, setCheckedInstance] = useState<{id: string; stale: boolean}>();
  const [processRoute, setProcessRoute] = useState(() => window.location.hash);
  const [observeRuntime] = useState(createRuntimeObserver);
  const [runtimeChange, setRuntimeChange] = useState<ReturnType<typeof observeRuntime>>(null);
  const [activeView, setActiveView] = useState<ViewId>(() => routeFromLocation().view);
  const [checkingLink, setCheckingLink] = useState(false);
  const [formTarget, setFormTarget] = useState(() => routeFromLocation().formTarget);
  const [approvalTarget, setApprovalTarget] = useState(() => routeFromLocation().approvalTarget);
  const [outboundTaskId, setOutboundTaskId] = useState(() => routeFromLocation().outboundTaskId);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(() => routeFromLocation().runId);
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(() => routeFromLocation().approvalId);
  const [approvalHistory, setApprovalHistory] = useState(() => routeFromLocation().approvalHistory === true);
  const [runDetailOpen, setRunDetailOpen] = useState(() => routeFromLocation().runId !== null);
  const [runDialogOpen, setRunDialogOpen] = useState(false);
  const [runFilter, setRunFilter] = useState(() => runFilterFromHash(window.location.hash));
  const [quickDraft, setQuickDraft] = useState<RunPreset>({});
  const [runPreset, setRunPreset] = useState<RunPreset>({});
  const [processSource, setProcessSource] = useState<ProcessSource>("pack");
  useEffect(() => {
    document.title = `${getViewLabel(activeView)} · АГАТ`;
  }, [activeView]);
  const agentVisit = useRef(0);
  const [agentDialog, setAgentDialog] = useState<{
    agent: Agent | null; initialValue: CreateAgentRequest | null;
    projectId: string; revision: number; session: number; visit: number;
  } | null>(null);
  const [processDialogOpen, setProcessDialogOpen] = useState(() => new URLSearchParams(window.location.hash.split("?")[1]).get("packId") === "internal-report");
  const processBeforeLeaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const [createdProcessId, setCreatedProcessId] = useState<string | null>(null);
  const processVisit = useRef(0);
  const [startingProcess, setStartingProcess] = useState<{
    id: string; publishedVersion: number; projectId: string; openResult: boolean;
  } | null>(null);
  const [working, setBusy] = useState(false);
  const [pendingDecision, setPendingDecision] = useState<{current: () => boolean} | null>(null);
  const busy = working || pendingDecision?.current() === true;
  const [error, setError] = useState<string | null>(null);
  const [runFormError, setRunFormError] = useState<string | null>(null);
  const [agentFormError, setAgentFormError] = useState<string | null>(null);
  const [processError, setProcessError] = useState<string | null>(null);
  const [startInputError, setStartInputError] = useState<string | null>(null);
  const clearStartInputError = useCallback(() => setStartInputError(null), []);
  const [adminTokenDialogOpen, setAdminTokenDialogOpen] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [currentProjectId, setCurrentProjectId] = useState(activeProjectId);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [credentialTarget, setCredentialTarget] = useState<{ project: string; revision: number; session: number } | null>(null);
  const [mcpCreateRequest, setMcpCreateRequest] = useState<string | null>(null);
  const consumeMcpRequest = useCallback(() => setMcpCreateRequest(null),[]);
  const [a2aCreateRequest, setA2ACreateRequest] = useState(0);
  const [localAccessOpen, setLocalAccessOpen] = useState(false);
  const refreshSequence = useRef(0);
  const localSubject = useRef<string | null>(null);
  const oidcSubject = useRef<string | null>(null);
  const pendingLink = useRef<((next: Overview) => void) | null>(null);
  const discardedDrafts = useRef(new Set<string>());

  useEffect(() => () => {
    processVisit.current++;
    refreshSequence.current++;
    pendingLink.current = null;
    if (localSubject.current && !localSessionAuthenticated()) window.history.replaceState(null, "", "#overview");
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++refreshSequence.current;
    const projectId = activeProjectId();
    const stale = () => signal?.aborted || sequence !== refreshSequence.current || projectId !== activeProjectId();
    try {
      const requestedInstance = executionFromLocation();
      const next = await api.overview(signal, requestedInstance);
      if (stale()) return;
      const access = next.localAccess ?? next.oidcAccess;
      if (access) {
        if (next.oidcAccess && access.subject !== oidcSubject.current) {
          closeStartProcessDialog();
          setUser(null);
          setOverview(null);
          setError("Пользователь изменился. Загрузите рабочую область заново.");
          return;
        }
        if (next.localAccess && access.subject !== localSubject.current) {
          // A second tab may have signed in as a different user.
          leaveLocalProject();
          return;
        }
        setUser(previous => {
          if (!previous || previous.subject !== access.subject) return previous;
          // Keep the SSE subscription when the effective permissions have not changed.
          const same = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((v, i) => v === b[i]);
          if (same(previous.roles, access.roles) && same(previous.scopes, next.localAccess?.scopes)
            && same(previous.projectIds, access.projectIds) && previous.globalProjectAccess === access.globalProjectAccess) return previous;
          return { ...previous, ...access };
        });
      }
      setRuntimeChange(observeRuntime(projectId, next));
      setCheckedInstance(requestedInstance ? {id: requestedInstance, stale: false} : undefined);
      setOverview(previous => retainResultMarkers(previous, next));
      setCheckingLink(false);
      setError(null);
      const route = routeFromLocation();
      setSelectedRunId((current) => {
        // A link may point to a new run or one older than this overview window.
        if (route.runId) return route.runId;
        if (current && next.runs.some((run) => run.id === current)) return current;
        return next.runs.find((run) => run.status === "running")?.id ?? next.runs[0]?.id ?? null;
      });
      // SSE and the polling timer may have overtaken a link verification.
      // Consume a pending click once, on the first non-stale response.
      const verified = pendingLink.current;
      pendingLink.current = null;
      verified?.(next);
    } catch (requestError) {
      if (stale() || (requestError instanceof DOMException && requestError.name === "AbortError")) return;
      pendingLink.current = null;
      if (oidcSubject.current && requestError instanceof ApiError && [401, 403].includes(requestError.status)) {
        closeStartProcessDialog();
        setUser(null);
        setOverview(null);
        setError("Нет доступа к проекту. Проверьте права и повторите вход.");
        return;
      }
      if (localSubject.current && requestError instanceof ApiError && requestError.status === 403) {
        // No overview for this project: do not retain its old content or controls.
        leaveLocalProject();
        return;
      }
      const transient = requestError instanceof TypeError || (requestError instanceof ApiError && requestError.status >= 500);
      setCheckedInstance(previous => transient && previous ? {...previous, stale: true} : undefined);
      setError(requestError instanceof Error ? requestError.message : "Координатор недоступен");
    }
  }, [observeRuntime]);

  useEffect(() => {
    const controller = new AbortController();

    void (async () => {
      try {
        const nextProjects = await api.projects();
        if (controller.signal.aborted) return;
        setActiveProjectId(nextProjects.activeProjectId);
        setProjects(nextProjects.projects);
        setCurrentProjectId(nextProjects.activeProjectId);
        const nextUser = await api.me();
        if (controller.signal.aborted) return;
        localSubject.current = nextUser.authenticationMode === "local" ? nextUser.subject : null;
        oidcSubject.current = nextUser.authenticationMode === "oidc" ? nextUser.subject : null;
        setUser(nextUser);
        await refresh(controller.signal);
      } catch (requestError) {
        if (requestError instanceof DOMException && requestError.name === "AbortError") return;
        setError(requestError instanceof Error ? requestError.message : "Не удалось загрузить профиль и проекты");
      }
    })();

    return () => controller.abort();
  }, [refresh, bootAttempt]);

  useEffect(() => {
    if (!user) return;
    let refreshTimer: number | undefined;
    const unsubscribe = subscribeToEvents(() => {
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => void refresh(), 120);
    });
    const interval = window.setInterval(() => void refresh(), 15_000);
    return () => {
      unsubscribe();
      window.clearInterval(interval);
      window.clearTimeout(refreshTimer);
    };
  }, [currentProjectId, user, refresh]);

  async function leaveSession() {
    if (processBeforeLeaveRef.current && !await processBeforeLeaveRef.current()) return;
    await logout();
  }

  async function changeProject(projectId: string, linkedRun?: string) {
    const current = connectionIsCurrent();
    if (processBeforeLeaveRef.current && !await processBeforeLeaveRef.current()) return;
    if (linkedRun && (!current() || currentProjectId !== activeProjectId() || projectId === currentProjectId
      || !accessibleProjects.some(project => project.id === projectId) || (activeView !== "runs" && activeView !== "approvals")
      || selectedApprovalId !== null || !runDetailOpen || linkedRun !== selectedRunId
      || window.location.hash !== formatAppRoute(activeView, linkedRun))) return;
    closeAgentDialog();
    setCredentialTarget(null);
    setActiveProjectId(projectId);
    setQuickDraft({});
    setRunPreset({});
    setRunFilter(allRuns);
    setProcessDialogOpen(false);
    setProjectDialogOpen(false);
    setProjectError(null);
    setRunDialogOpen(false);
    setRunFormError(null);
    closeStartProcessDialog();
    setCurrentProjectId(projectId);
    setOutboundTaskId(undefined);
    setA2ACreateRequest(0);
    setError(null);
    setSelectedRunId(linkedRun ?? null);
    setCreatedProcessId(null);
    setSelectedApprovalId(null);
    setApprovalHistory(false);
    setRunDetailOpen(!!linkedRun);
    const sourceTarget = new URLSearchParams(window.location.hash.split("?")[1]);
    const keepForm = activeView === "runs" && formTarget?.projectId === projectId;
    if (!keepForm) setFormTarget(undefined);
    const keepRequest = activeView === "approvals" && approvalTarget !== undefined;
    if (!keepRequest) setApprovalTarget(undefined);
    if (!linkedRun && !keepForm && !keepRequest && !(activeView === "knowledge" && sourceTarget.get("projectId") === projectId && sourceTarget.has("documentId"))) {
      window.history.replaceState(null, "", formatAppRoute(activeView));
      setProcessRoute(window.location.hash);
    }
    setOverview(null);
    await refresh();
  }

  async function createProject(name: string, id: string) {
    setBusy(true);
    setProjectError(null);
    try {
      const project = await api.createProject(name, id);
      const next = await api.projects();
      setProjects(next.projects);
      setProjectDialogOpen(false);
      await changeProject(project.id);
    } catch (requestError) {
      setProjectError(requestError instanceof Error ? requestError.message : "Не удалось создать проект");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => subscribeToAdminTokenRequests(setAdminTokenDialogOpen), []);

  // A click during lazy loading belongs to this visit to the registry.
  useEffect(() => {
    if (activeView !== "processes") setCreatedProcessId(null);
    if (activeView !== "a2a" || outboundTaskId !== undefined) setA2ACreateRequest(0);
  }, [activeView, outboundTaskId]);

  useEffect(() => {
    let sequence = 0;
    let pendingHash: string | null = null;
    const onHistoryChange = async () => {
      // Browser history traversal may emit both popstate and hashchange.
      const hash = window.location.hash;
      if (hash === pendingHash) return;
      pendingHash = hash;
      const current = ++sequence;
      const route = routeFromLocation();
      const allowed = !processBeforeLeaveRef.current || await processBeforeLeaveRef.current();
      if (sequence !== current) return;
      pendingHash = null;
      if (window.location.hash !== hash) return;
      if (!allowed) {
        window.history.replaceState(null, "", "#processes");
        setProcessRoute("#processes");
        return;
      }
      closeStartProcessDialog();
      // A navigation, including one within the editor, supersedes the
      // request to open a just-created process.
      setCreatedProcessId(null);
      setFormTarget(route.formTarget);
      setApprovalTarget(route.approvalTarget);
      // A same-document visit must not reuse a publication or grant from
      // before this navigation. Boot or a newer refresh may supersede this one.
      const verify = !!(route.formTarget || route.approvalTarget);
      setCheckingLink(verify);
      if ((verify || executionFromLocation()) && refreshSequence.current) void refresh();
      setProcessRoute(hash);
      setActiveView(route.view);
      setRunFilter(runFilterFromHash(hash));
      if (route.view === "processes") setProcessSource("pack");
      setOutboundTaskId(route.outboundTaskId);
      setApprovalHistory(route.approvalHistory === true);
      setProcessDialogOpen(route.view === "processes" && new URLSearchParams(window.location.hash.split("?")[1]).get("packId") === "internal-report");
      setRunDetailOpen(route.runId !== null);
      if (route.runId) setSelectedRunId(route.runId);
      setSelectedApprovalId(route.approvalId);
    };
    window.addEventListener("hashchange", onHistoryChange);
    window.addEventListener("popstate", onHistoryChange);
    return () => {
      window.removeEventListener("hashchange", onHistoryChange);
      window.removeEventListener("popstate", onHistoryChange);
    };
  }, [refresh]);

  useEffect(() => {
    if (!user || canAccessView(activeView, user.roles)) return;
    setActiveView("overview");
    setProcessDialogOpen(false);
    window.history.replaceState(null, "", "#overview");
  }, [activeView, user]);

  const navigate = useCallback(async (view: ViewId) => {
    if (processBeforeLeaveRef.current && !await processBeforeLeaveRef.current()) return;
    if (view === "approvals") {
      const currentApproval = overview?.approvals.find((approval) => approvalIdentity(approval) === selectedApprovalId);
      const firstApproval = currentApproval ?? overview?.approvals[0] ?? null;
      setSelectedRunId((current) => {
        if (current && overview?.approvals.some((approval) => approval.runId === current)) return current;
        return firstApproval?.runId
          ?? overview?.runs.find((run) => run.status === "waiting_approval")?.id
          ?? null;
      });
      setSelectedApprovalId(firstApproval ? approvalIdentity(firstApproval) : null);
    } else {
      setSelectedApprovalId(null);
    }
    setRunDetailOpen(false);
    setApprovalHistory(false);
    pendingLink.current = null;
    setFormTarget(undefined);
    setApprovalTarget(undefined);
    setActiveView(view);
    setOutboundTaskId(undefined);
    setRunFilter(allRuns);
    window.history.pushState(null, "", formatAppRoute(view));
    setProcessRoute(window.location.hash);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, [overview?.approvals, overview?.runs, selectedApprovalId]);

  const openRun = useCallback(async (runId: string, approvalId: string | null = null, keepFilter = false) => {
    if (processBeforeLeaveRef.current && !await processBeforeLeaveRef.current()) return;
    if (!keepFilter) setRunFilter(allRuns);
    const view = approvalId ? "approvals" : "runs";
    setSelectedRunId(runId);
    setSelectedApprovalId(approvalId);
    setRunDetailOpen(true);
    setApprovalHistory(false);
    pendingLink.current = null;
    setFormTarget(undefined);
    setApprovalTarget(undefined);
    setActiveView(view);
    window.history.pushState(null, "", formatAppRoute(view, runId, approvalId));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  async function openReportRun(runId: string) {
    if (currentProjectId !== activeProjectId()) return;
    await refresh();
    if (currentProjectId !== activeProjectId()) return;
    closeProcessDialog();
    await openRun(runId);
  }

  const notifications = useMemo(() => overview ? buildNotifications(overview, runtimeChange) : [], [overview, runtimeChange]);
  const health = useMemo(() => {
    if (!overview || overview.counts.nodes === 0) return { label: "без узлов", status: "waiting" as const };
    if (overview.counts.onlineNodes === 0) return { label: "офлайн", status: "offline" as const };
    if (overview.counts.onlineNodes < overview.counts.nodes) return { label: "частично доступен", status: "waiting" as const };
    return { label: "в норме", status: "online" as const };
  }, [overview]);

  function filterQueue(filter: RunQueueFilter) {
    setSelectedRunId(null);
    setSelectedApprovalId(null);
    setRunFilter(filter);
    setRunDetailOpen(false);
    setFormTarget(undefined);
    window.history.replaceState(null, "", filter.status ? `#runs?status=${filter.status}` : "#runs");
  }

  function openRunDialog(preset: RunPreset = {}) {
    if (!canCreateRuns) return;
    setRunPreset(preset);
    setRunFormError(null);
    setRunDialogOpen(true);
  }

  function openAgentDialog(agent: Agent | null = null, template: AgentMarketplaceTemplate | null = null) {
    if (!overview || activeProjectId() !== currentProjectId) return;
    setAgentDialog({agent, initialValue: template ? createAgentRequestFromTemplate(template) : null,
      projectId: currentProjectId, revision: activeProjectRevision(), session: localSessionRevision(), visit: ++agentVisit.current});
    setAgentFormError(null);
  }

  function closeAgentDialog() {
    agentVisit.current++;
    setAgentDialog(null);
    setAgentFormError(null);
  }

  function closeProcessDialog() {
    processVisit.current++;
    setProcessDialogOpen(false);
    setProcessError(null);
    const [path, query] = window.location.hash.split("?", 2);
    const params = new URLSearchParams(query);
    if (path && parseAppRoute(path).view === "processes" && params.get("packId") === "internal-report") {
      params.delete("packId");
      window.history.replaceState(window.history.state, "", params.size ? path + "?" + params : path);
    }
  }

  async function openProcessDialog(source: ProcessSource = "pack") {
    if (!canDesign || (processBeforeLeaveRef.current && !await processBeforeLeaveRef.current())) return;
    setProcessSource(source);
    setProcessError(null);
    setProcessDialogOpen(true);
  }

  function closeStartProcessDialog() {
    pendingLink.current = null;
    processVisit.current++;
    setStartingProcess(null);
    clearStartInputError();
    setProcessError(null);
  }

  function openStartProcessDialog(process: ProcessDefinition, openResult = false) {
    if (currentProjectId !== activeProjectId()) return;
    processVisit.current++;
    setProcessError(null);
    clearStartInputError();
    setStartingProcess({id: process.id, publishedVersion: process.publishedVersion, projectId: currentProjectId, openResult});
  }

  function openLinkedForm() {
    if (!formTarget || !user || checkingLink || formTarget.projectId !== currentProjectId) return;
    const hash = window.location.hash;
    const visit = ++processVisit.current;
    setCheckingLink(true);
    pendingLink.current = next => {
      if (processVisit.current !== visit || window.location.hash !== hash || next.project?.id !== currentProjectId) return;
      if (user.authenticationMode === "local" && (!localSessionAuthenticated() || !next.localAccess ||
        !workspaceCapabilities({...user, ...next.localAccess}).canCreateRuns)) return;
      if (user.authenticationMode === "oidc" && (!next.oidcAccess ||
        !workspaceCapabilities({...user, ...next.oidcAccess}).canCreateRuns)) return;
      const match = next.processes.find(item => item.id === formTarget.processId && item.publishedForm
        && item.publishedVersion === formTarget.version);
      if (match) openStartProcessDialog(match, true);
    };
    void refresh();
  }

  function retryOverview() {
    if (approvalTarget || formTarget) setCheckingLink(true);
    setError(null);
    void refresh();
  }

  function openLinkedApproval() {
    if (!approvalTarget || !user || checkingLink || approvalTarget.projectId !== currentProjectId) return;
    const hash = window.location.hash;
    const visit = ++processVisit.current;
    setCheckingLink(true);
    pendingLink.current = next => {
      if (processVisit.current !== visit || window.location.hash !== hash || currentProjectId !== activeProjectId()) return;
      if (user.authenticationMode === "local" && !localSessionAuthenticated()) return;
      if (linkedApproval(approvalTarget, currentProjectId, next, user)) {
        void openRun(approvalTarget.runId, approvalTarget.requestId);
      }
    };
    void refresh();
  }

  async function createRun(payload: CreateRunRequest, confirmation?: LaunchConfirmation) {
    if (busy || !canCreateRuns || currentProjectId !== activeProjectId() || !payload.agentIds.length) return;
    const current = connectionIsCurrent();
    if (processBeforeLeaveRef.current && !await processBeforeLeaveRef.current()) return;
    if (!current()) return;
    const route = window.location.hash;
    setBusy(true);
    setRunFormError(null);
    try {
      const created = await api.createRun(payload, confirmation);
      if (!current()) return;
      setRunDialogOpen(false);
      if (!runDialogOpen || runPreset.input !== undefined) setQuickDraft({});
      setRunPreset({});
      await refresh();
      if (current() && currentProjectId === activeProjectId() && window.location.hash === route) await openRun(created.id);
    } catch (requestError) {
      if (!current()) return;
      setRunFormError(requestError instanceof Error ? requestError.message : "Не удалось создать запуск");
    } finally {
      setBusy(false);
    }
  }

  async function replayRun(runId: string, payload: ReplayRunRequest) {
    const route = window.location.hash;
    setBusy(true);
    try {
      const replay = await api.replayRun(runId, payload);
      await refresh();
      const firstRun = replay.runs[0];
      if (firstRun && currentProjectId === activeProjectId() && window.location.hash === route) await openRun(firstRun.id);
    } finally {
      setBusy(false);
    }
  }

  async function saveAgent(payload: CreateAgentRequest, checked?: CheckedAgent, launch = false) {
    if (!agentDialog || busy || !canDesign) return;
    const {agent, visit, projectId, revision, session} = agentDialog;
    const current = () => visit === agentVisit.current && projectId === activeProjectId()
      && revision === activeProjectRevision() && session === localSessionRevision();
    if (!current()) return;
    setBusy(true);
    setAgentFormError(null);
    try {
      let saved: Agent | undefined;
      if (agent) saved = await api.updateAgent(agent.id, payload);
      else if (checked) await api.createCheckedAgent(projectId,checked,()=>{
        if (!current()) throw new DOMException("Настройка агента закрыта","AbortError");
      });
      else saved = await api.createAgent(payload);
      if (!current()) return;
      closeAgentDialog();
      await refresh();
      if (projectId !== activeProjectId() || revision !== activeProjectRevision() || session !== localSessionRevision()) return;
      if (launch && saved && canCreateRuns) openRunDialog({agentIds: [saved.id]});
      else if (activeView !== "agents") void navigate("agents");
    } catch (requestError) {
      if (current()) setAgentFormError(requestError instanceof Error ? requestError.message : "Не удалось сохранить агента");
    } finally {
      setBusy(false);
    }
  }

  function openCredentials() {
    if (currentProjectId !== activeProjectId()) return;
    setCredentialTarget({ project: currentProjectId, revision: activeProjectRevision(), session: localSessionRevision() });
  }

  async function createProcess(payload: CreateProcessRequest) {
    const visit = ++processVisit.current;
    const route = window.location.hash;
    const left = () => visit !== processVisit.current || route !== window.location.hash
      || currentProjectId !== activeProjectId() || (localSubject.current && !localSessionAuthenticated());
    setBusy(true);
    setProcessError(null);
    try {
      const created = await api.createProcess(payload);
      if (left()) return;
      await refresh();
      if (left()) return;
      closeProcessDialog();
      const location = "#processes?processId=" + encodeURIComponent(created.id);
      window.history.pushState(null, "", location);
      setProcessRoute(location);
      setCreatedProcessId(created.id);
    } catch (requestError) {
      if (!left()) setProcessError(requestError instanceof Error ? requestError.message : "Не удалось создать процесс");
    } finally {
      setBusy(false);
    }
  }

  async function saveProcess(processId: string, payload: UpdateProcessRequest): Promise<ProcessDefinition> {
    setBusy(true);
    setProcessError(null);
    try {
      const updated = await api.updateProcess(processId, payload);
      await refresh();
      return updated;
    } catch (requestError) {
      setProcessError(requestError instanceof Error ? requestError.message : "Не удалось сохранить процесс");
      throw requestError;
    } finally {
      setBusy(false);
    }
  }

  async function publishProcess(
    processId: string,
    expectedDraftRevision: string,
  ): Promise<ProcessDefinition> {
    setBusy(true);
    setProcessError(null);
    try {
      const published = await api.publishProcess(processId, expectedDraftRevision);
      await refresh();
      return published;
    } catch (requestError) {
      setProcessError(requestError instanceof Error ? requestError.message : "Не удалось опубликовать процесс");
      throw requestError;
    } finally {
      setBusy(false);
    }
  }

  async function startProcess(payload: StartProcessRequest, confirmation?: LaunchConfirmation) {
    if (!startingProcess || !canCreateRuns || startingProcess.projectId !== activeProjectId()
      || currentProjectId !== startingProcess.projectId || payload.version !== startingProcess.publishedVersion) return;
    const route = window.location.hash;
    const visit = processVisit.current;
    const current = connectionIsCurrent();
    const left = () => !current() || visit !== processVisit.current || currentProjectId !== activeProjectId()
      || (localSubject.current && !localSessionAuthenticated());
    setBusy(true);
    setProcessError(null);
    clearStartInputError();
    try {
      const instance = await api.startProcess(startingProcess.id, payload, confirmation);
      if (left()) return;
      setStartingProcess(null);
      if (startingProcess.openResult) {
        // The details can fetch a run by id even when the overview is slow.
        if (window.location.hash === route) await openRun(instance.runId);
        if (!left()) void refresh();
        return;
      }
      await refresh();
      if (!left() && window.location.hash === route && !routeFromLocation().runId) setSelectedRunId(instance.runId);
    } catch (requestError) {
      if (left()) return;
      // Editing can fix invalid input. A lost response may still correspond to an accepted run.
      const status = requestError instanceof ApiError ? requestError.status : null;
      const message = requestError instanceof Error ? requestError.message.trim() : "";
      if (status && [400, 413, 422].includes(status)) {
        setStartInputError(message || (status === 413 ? "Слишком большой запрос (HTTP 413). Уменьшите размер вложений."
          : `Проверьте данные формы (HTTP ${status}).`));
      } else {
        const reason = message || (status ? `Ошибка HTTP ${status}.` : "Ответ сервера не получен.");
        setProcessError(!status || status >= 500 || status === 408
          ? `${reason} Перед повторной отправкой проверьте очередь запусков.` : reason);
      }
    } finally {
      setBusy(false);
    }
  }

  async function cancelProcessInstance(instanceId: string) {
    setBusy(true);
    setProcessError(null);
    try {
      await api.cancelProcessInstance(instanceId);
      await refresh();
    } catch (requestError) {
      setProcessError(requestError instanceof Error ? requestError.message : "Не удалось остановить процесс");
    } finally {
      setBusy(false);
    }
  }

  async function cancelRun(runId: string) {
    setBusy(true);
    try {
      await api.cancelRun(runId);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function replayProcessInstance(instanceId: string, mode: "safe" | "live") {
    setBusy(true);
    try {
      const instance = await api.replayProcessInstance(instanceId, mode);
      await refresh();
      if (!routeFromLocation().runId && currentProjectId === activeProjectId()) setSelectedRunId(instance.runId);
      return instance;
    } finally {
      setBusy(false);
    }
  }

  async function changeScheduler(mode: SchedulerMode) {
    setBusy(true);
    try {
      await api.setScheduler(mode);
      await refresh();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось изменить режим");
    } finally {
      setBusy(false);
    }
  }

  async function saveModelRouter(policy: ModelRouterPolicy) {
    setBusy(true);
    try {
      await api.setModelRouter(policy);
      await refresh();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось сохранить политику Model Router");
      throw requestError;
    } finally {
      setBusy(false);
    }
  }

  async function decideApproval(approval: Approval, decision: ApprovalDecisionInput): Promise<ApprovalDecisionResult> {
    const current = connectionIsCurrent();
    setPendingDecision({current});
    try {
      let result: ApprovalDecisionResult = "recorded";
      if (approval.kind === "mcp_tool") {
        const response = await api.decideMcpToolCall(approval.callId, decision);
        if (response.status === "waiting_approval") result = "waiting_approval";
        if (decision.decision === "approve" && response.status === "rejected") result = "blocked";
      } else await api.decideApproval(approval.stageId, decision);
      if (current()) await refresh(AbortSignal.timeout(15_000));
      return result;
    } catch (requestError) {
      // The decision panel keeps a local, time-bound retry notice.
      if (approval.kind === "mcp_tool" && decision.decision === "approve" && requestError instanceof McpVoteLimited) throw requestError;
      if (current() && decision.modelConfirmation) await refresh(AbortSignal.timeout(15_000));
      else if (current()) setError(requestError instanceof Error ? requestError.message : "Не удалось сохранить решение");
      throw requestError;
    } finally {
      setPendingDecision(pending => pending?.current === current ? null : pending);
    }
  }

  if (!user || !overview) {
    return (
      <div className="boot-screen">
        <div className="boot-mark" />
        <AdminTokenDialog open={adminTokenDialogOpen} onCancel={() => provideAdminToken(null)} onSubmit={provideAdminToken} />
        <strong>{error ? "Координатор недоступен" : "Запускаем АГАТ"}</strong>
        <p>{error ?? "Подключаем очередь и вычислительные узлы…"}</p>
        {error ? <button className="button button--secondary" type="button" onClick={() => {
          setError(null);
          if (user) void refresh();
          else setBootAttempt(attempt => attempt + 1);
        }}>Повторить</button> : null}
      </div>
    );
  }

  const roles = user.roles;
  const access = workspaceCapabilities(user);
  const { canCreateRuns, canDesign, canManageGlobal, canManageProject } = access;
  const canManageAccess = user.authenticationMode === "local" && user.globalProjectAccess && user.scopes?.includes("admin");
  const accessibleProjects = (user.authenticationMode === "local" || user.authenticationMode === "oidc") && !user.globalProjectAccess
    ? projects.filter(project => user.projectIds.includes(project.id)) : projects;
  // A run-only link carries a UUID. Never discover its project by probing the API.
  const otherProjects = runDetailOpen && selectedRunId && !selectedApprovalId
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(selectedRunId)
    && window.location.hash === formatAppRoute(activeView, selectedRunId)
    ? accessibleProjects.filter(project => project.id !== currentProjectId) : [];
  const projectPicker = (activeView === "runs" || activeView === "approvals") && selectedRunId && otherProjects.length > 0 ? (
    <RunProjectPicker
      key={JSON.stringify([activeView, selectedRunId, user.subject, activeProjectRevision(), localSessionRevision(), otherProjects.map(project => project.id)])}
      view={activeView}
      subject={user.subject}
      projects={otherProjects}
      busy={busy}
      onOpen={id => void changeProject(id, selectedRunId)}
    />
  ) : null;
  // Do not mount a forbidden page or start its requests while the route is being replaced.
  if (!canAccessView(activeView, roles)) return null;
  const pendingCount = overview.approvals.length;

  function chooseCommand(command: Command) {
    switch (command.type) {
      case "view": return void navigate(command.view);
      case "run": return void openRun(command.id);
      case "approval": return void openRun(command.runId, command.id);
      case "launch":
        if (canCreateRuns) openRunDialog({ agentIds: command.agentId ? [command.agentId] : undefined });
        break;
      case "switchProject":
        if (!busy && accessibleProjects.some(project => project.id === command.id)) void changeProject(command.id);
        break;
      case "newProject":
        if (canManageGlobal) { setProjectError(null); setProjectDialogOpen(true); }
        break;
      case "newAgent": if (canDesign) openAgentDialog(); break;
      case "newMcp":
        if (canDesign && overview?.mcp.enabled) {
          setMcpCreateRequest(currentProjectId);
          if (activeView !== "tools") void navigate("tools");
        }
        break;
      case "newProcess": if (canDesign) { if (activeView !== "processes") void navigate("processes"); void openProcessDialog(); } break;
      case "process":
        if (canDesign) window.location.hash = `#processes?processId=${encodeURIComponent(command.id)}`;
        break;
      case "collection": window.location.hash = `#knowledge?collectionId=${encodeURIComponent(command.id)}`; break;
    }
  }

  function openNotification(notification: AppNotification) {
    if (notification.runId && notification.targetView === "approvals" && notification.approvalId) {
      void openRun(notification.runId, notification.approvalId);
      return;
    }
    if (notification.runId && notification.targetView === "runs") {
      void openRun(notification.runId);
      return;
    }
    navigate(notification.targetView);
  }

  function focusMainContent() {
    const mainContent = document.getElementById("main-content");
    mainContent?.focus({ preventScroll: true });
    mainContent?.scrollIntoView();
  }

  return (
    <ReportRecoveryAccess.Provider value={access}>
    <div className={`app-shell${activeView === "processes" ? " app-shell--processes" : ""}`}>
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          focusMainContent();
        }}
      >
        Перейти к основному содержимому
      </a>
      <Sidebar pendingCount={pendingCount} activeView={activeView} health={health} roles={roles} onNavigate={navigate} />
      <div className="workspace">
        <Topbar
          notifications={notifications}
          overview={overview}
          onCommand={chooseCommand}
          busy={busy}
          onNotification={openNotification}
          onApprovals={() => navigate("approvals")}
          user={user}
          projects={accessibleProjects}
          activeProjectId={currentProjectId}
          onProjectChange={(projectId) => void changeProject(projectId)}
          onCreateProject={() => { setProjectError(null); setProjectDialogOpen(true); }}
          onLogout={() => void leaveSession().catch(failure => setError(failure instanceof Error ? failure.message : "Ошибка выхода"))}
          onManageAccess={canManageAccess ? () => setLocalAccessOpen(true) : undefined}
        />
        <DeploymentStatus deployment={overview?.deployment} />
        {activeView === "processes" && error && (
          <button className="connection-toast" type="button" onClick={retryOverview}>{error} · Обновить</button>
        )}
        <div className="workspace__body workspace__body--full" id="main-content" tabIndex={-1}>
          {activeView === "overview" ? (
            <OverviewPage
              overview={overview}
              roles={roles}
              access={access}
              busy={busy}
              draft={quickDraft}
              onDraft={(draft) => { setQuickDraft(draft); setRunFormError(null); }}
              error={runDialogOpen ? null : runFormError}
              onCreateRun={request => {
                const agent = overview.agents.find(item => item.id === request.agentIds[0]);
                if (overview.modelConnections?.some(c => c.reference === agent?.model && (!c.local || !c.enabled))) {
                  openRunDialog({ input: request.input, agentIds: request.agentIds });
                } else void createRun(request);
              }}
              onConfigure={openRunDialog}
              onOpenApproval={(runId, id) => void openRun(runId, id)}
              onNavigate={navigate}
              onOpenRun={(runId) => openRun(runId)}
            />
          ) : null}
          {activeView === "runs" ? (
            <RunsPage
              key={currentProjectId}
              onReportRun={openReportRun}
              formTarget={checkingLink && formTarget ? null : formTarget}
              checkingForm={checkingLink && !error}
              onOpenLinkedForm={user.authenticationMode !== "oidc" || overview.oidcAccess ? openLinkedForm : undefined}
              onStartProcess={process => openStartProcessDialog(process, true)}
              access={access}
              canSaveReportFacts={access.canDecideApprovals && (!user.local || user.principalKind === "user")}
              mode="runs"
              filter={runFilter}
              onFilter={filterQueue}
              projectId={currentProjectId}
              projectPicker={projectPicker}
              roles={roles}
              overview={overview}
              selectedRunId={selectedRunId}
              busy={busy}
              detailOpen={runDetailOpen}
              onCreate={() => openRunDialog()}
              onSelect={(runId) => openRun(runId, null, true)}
              onBack={() => { filterQueue(runFilter); window.scrollTo({top: 0}); }}
              onCancel={(runId) => cancelRun(runId)}
              onSchedulerChange={(mode) => void changeScheduler(mode)}
              onApproval={decideApproval}
              onReplay={(runId, payload) => replayRun(runId, payload)}
            />
          ) : null}
          {activeView === "approvals" && approvalTarget !== undefined ? (
            <LinkedApproval
              approval={checkingLink || error ? null : linkedApproval(approvalTarget, currentProjectId, overview, user)}
              checking={checkingLink && !error}
              failed={Boolean(error)}
              busy={busy}
              onOpen={openLinkedApproval}
              onRetry={retryOverview}
              onBack={() => void navigate("approvals")}
            />
          ) : activeView === "approvals" ? (
            <ApprovalsPage
              key={currentProjectId}
              projectId={currentProjectId}
              historyOpen={approvalHistory}
              projectPicker={projectPicker}
              canDecideApprovals={access.canDecideApprovals}
              overview={overview}
              selectedApprovalId={selectedApprovalId}
              selectedRunId={selectedRunId}
              detailOpen={runDetailOpen}
              busy={busy}
              onSelect={item => void openRun(item.approval.runId, item.id)}
              onBack={() => navigate("approvals")}
              onOpenRun={id => void openRun(id)}
              onDecision={decideApproval}
            />
          ) : null}
          {activeView === "agents" ? (
            <AgentsDirectory
              canDesign={canDesign}
              canRun={canCreateRuns}
              connections={overview.modelConnections}
              agents={overview.agents}
              nodes={overview.nodes}
              onCreate={() => openAgentDialog()}
              onEdit={(agent) => openAgentDialog(agent)}
              onRun={(agentId) => openRunDialog({agentIds: [agentId]})}
              onInstallTemplate={(template) => openAgentDialog(null, template)}
            />
          ) : null}
          {activeView === "processes" ? (
            <Suspense fallback={<div className="process-page-loading"><span className="boot-mark" /><strong>Загружаем редактор процессов</strong></div>}>
              <ProcessesPage
                mcp={overview.mcp}
                scheduleSupported={overview.processRuntime.mode === "temporal"}
                canDesign={canDesign}
                canRun={canCreateRuns}
                beforeLeaveRef={processBeforeLeaveRef}
                discardedDrafts={discardedDrafts.current}
                roles={user?.roles ?? []}
                requestedProcessId={createdProcessId}
                processRoute={processRoute}
                linkedInstance={checkedInstance && checkedInstance.id === executionFromLocation()
                  ? overview.linkedInstance ?? null : error ? null : undefined}
                linkStale={!!checkedInstance?.stale}
                processes={overview.processes}
                instances={overview.processInstances}
                agents={overview.agents}
                credentials={overview.credentials}
                collections={overview.knowledge.collections}
                busy={busy}
                error={processError}
                onCreate={openProcessDialog}
                onClearError={() => setProcessError(null)}
                onSave={saveProcess}
                onPublish={publishProcess}
                onStart={openStartProcessDialog}
                onCancel={(instanceId) => void cancelProcessInstance(instanceId)}
                onReplay={replayProcessInstance}
                onOpenRun={(runId) => void openRun(runId)}
                onManageCredentials={access.canManageCredentials ? openCredentials : undefined}
                onChanged={refresh}
              />
            </Suspense>
          ) : null}
          {activeView === "tools" ? (
            <Suspense fallback={<div className="process-page-loading"><span className="boot-mark" /><strong>Загружаем MCP gateway</strong></div>}>
              <McpPage
                key={JSON.stringify([currentProjectId,user.subject,user.authenticationMode,canManageProject,
                  access.canReadConnections,canDesign,canManageGlobal,access.canPreviewPolicy])}
                projectId={currentProjectId}
                canReadConnections={access.canReadConnections}
                canManageConnections={canManageProject}
                mcp={overview.mcp}
                canEmergencyDeny={canManageGlobal}
                canManageSandbox={canManageGlobal && canDesign}
                canPreviewPolicy={access.canPreviewPolicy}
                canManageMcp={canDesign}
                credentials={overview.credentials}
                createRequest={mcpCreateRequest===currentProjectId}
                onCreateHandled={consumeMcpRequest}
                onChanged={refresh}
                onManageCredentials={access.canManageCredentials ? openCredentials : undefined}
              />
            </Suspense>
          ) : null}
          {activeView === "knowledge" ? (
            <Suspense fallback={<div className="process-page-loading"><span className="boot-mark" /><strong>Загружаем локальные знания</strong></div>}>
              <KnowledgePage
                key={currentProjectId}
                overview={overview.knowledge}
                onRun={id => openRunDialog({ knowledgeCollectionIds: [id] })}
                projectId={currentProjectId}
                agents={overview.agents}
                nodes={overview.nodes}
                access={access}
                onChanged={refresh}
              />
            </Suspense>
          ) : null}
          {activeView === "evals" ? (
            <Suspense fallback={<div className="process-page-loading"><span className="boot-mark" /><strong>Загружаем оценку качества</strong></div>}>
              <EvalsPage
                events={overview.events}
                canDesign={canDesign}
                runAccess={canCreateRuns}
                key={JSON.stringify([currentProjectId,user?.subject,user?.authenticationMode,user?.roles,user?.scopes])}
                projectId={currentProjectId}
                agents={overview.agents}
                models={overview.models}
                collections={overview.knowledge.collections}
                connections={overview.modelConnections}
                roles={user?.roles ?? []}
                onChanged={refresh}
              />
            </Suspense>
          ) : null}
          {activeView === "a2a" ? (
            <Suspense fallback={<div className="process-page-loading"><span className="boot-mark" /><strong>Загружаем обмен A2A</strong>
              {canDesign && outboundTaskId === undefined && <button type="button" className="button button--primary"
                onClick={() => setA2ACreateRequest(n => n + 1)}>Настроить своего</button>}</div>}>
              <A2APage
                key={JSON.stringify([currentProjectId,user.subject,user.authenticationMode,canManageProject,
                  access.canReadConnections,canDesign,canCreateRuns,roles.includes("admin")])}
                canReadConnections={access.canReadConnections}
                canManageConnections={canManageProject}
                outboundTaskId={outboundTaskId}
                canViewModels={canAccessView("models", roles)}
                projectId={currentProjectId}
                agents={overview.agents}
                collections={overview.knowledge.collections}
                canAdmin={roles.includes("admin") && canDesign}
                canDelegate={user.authenticationMode === "oidc"}
                canDesign={canDesign}
                canInvoke={canCreateRuns}
                createRequest={a2aCreateRequest}
                onChanged={refresh}
                onOpenRun={(runId) => void openRun(runId)}
              />
            </Suspense>
          ) : null}
          {activeView === "nodes" ? (
            <NodesPage
              nodes={overview.nodes}
              models={overview.models}
              canReadWorkerPools={access.canReadWorkerPools}
              canManageGlobal={canManageGlobal}
              onChanged={refresh}
            />
          ) : null}
          {activeView === "models" ? (
            <Suspense fallback={<div className="process-page-loading"><span className="boot-mark" /><strong>Загружаем Model Router</strong></div>}>
              <ModelsPage
                key={JSON.stringify([currentProjectId,user?.subject,user?.authenticationMode])}
                canManageConnections={canManageProject}
                canReadConnections={access.canReadConnections}
                models={overview.models}
                nodes={overview.nodes}
                agents={overview.agents}
                modelRouter={overview.modelRouter}
                busy={busy}
                onSavePolicy={saveModelRouter}
                canManageDataPolicy={canManageGlobal}
                onChanged={refresh}
              />
            </Suspense>
          ) : null}
          {activeView === "fleet" ? (
            <Suspense fallback={<div className="process-page-loading"><span className="boot-mark" /><strong>Загружаем Fleet HA-cell</strong></div>}>
              <FleetPage
                projectId={currentProjectId}
                processRuntime={overview.processRuntime}
                nodes={overview.nodes}
                canManage={canManageProject}
                canManageGlobal={canManageGlobal}
              />
            </Suspense>
          ) : null}
        </div>
      </div>
      <BottomNav pendingCount={pendingCount} activeView={activeView} roles={roles} onNavigate={navigate} />
      <NewRunDialog
        projectId={currentProjectId}
        connections={overview.modelConnections}
        open={canCreateRuns && runDialogOpen}
        agents={overview.agents}
        collections={overview.knowledge.collections}
        preset={runPreset}
        nodes={overview.nodes}
        busy={busy}
        error={runFormError}
        onClose={() => { setRunDialogOpen(false); setRunFormError(null); }}
        onSubmit={createRun}
      />
      <AdminTokenDialog
        open={adminTokenDialogOpen}
        onCancel={() => provideAdminToken(null)}
        onSubmit={provideAdminToken}
      />
      <AgentDialog
        key={agentDialog?.visit}
        connections={overview.modelConnections}
        open={canDesign && agentDialog !== null && agentDialog.projectId === currentProjectId
          && agentDialog.session === localSessionRevision() && agentDialog.revision === activeProjectRevision()}
        agent={agentDialog?.agent ?? null}
        initialValue={agentDialog?.initialValue ?? null}
        agents={overview.agents}
        models={overview.models}
        busy={busy}
        error={agentFormError}
        onClose={closeAgentDialog}
        projectId={currentProjectId}
        clearError={()=>setAgentFormError(null)}
        canRun={canCreateRuns}
        onSubmit={(payload,checked,launch) => void saveAgent(payload,checked,launch)}
      />
      {access.canManageCredentials && credentialTarget?.project === currentProjectId
        && credentialTarget.revision === activeProjectRevision() && credentialTarget.session === localSessionRevision() && (
        <CredentialsDialog
          credentials={overview.credentials}
          projectId={currentProjectId}
          onClose={() => setCredentialTarget(null)}
          onChanged={items => {
            if (items) setOverview(previous => previous && { ...previous, credentials: items });
            void refresh();
          }}
        />
      )}
      {canManageAccess && localAccessOpen ? <Suspense fallback={null}><LocalAccessDialog projects={projects} onClose={() => setLocalAccessOpen(false)} /></Suspense> : null}
      <ProjectDialog
        projects={accessibleProjects}
        onOpenExisting={id => { setProjectDialogOpen(false); if (id !== currentProjectId) void changeProject(id); }}
        open={canManageGlobal && projectDialogOpen}
        busy={busy}
        error={projectError}
        onClose={() => { setProjectDialogOpen(false); setProjectError(null); }}
        onSubmit={(name, id) => void createProject(name, id)}
      />
      <NewProcessDialog
        key={currentProjectId}
        onPackInstalled={() => { void refresh(); }}
        onPackRun={openReportRun}
        initialSource={processSource}
        canRun={canCreateRuns}
        roles={user?.roles ?? []}
        open={canDesign && activeView === "processes" && processDialogOpen}
        processes={overview.processes}
        nodes={overview.nodes}
        agents={overview.agents}
        busy={busy}
        error={processError}
        onClose={closeProcessDialog}
        onSubmit={(payload) => void createProcess(payload)}
      />
      <StartProcessDialog
        projectId={currentProjectId}
        roles={user?.roles ?? []}
        key={startingProcess?.id ?? "closed"}
        open={startingProcess?.projectId === currentProjectId && (canCreateRuns || startingProcess.publishedVersion === 0)}
        process={startingProcess}
        showProcessId={startingProcess?.openResult}
        shareProjectId={startingProcess?.openResult && overview.project?.id === currentProjectId &&
          overview.processes.some(process => process.id === startingProcess.id && process.publishedForm
            && process.publishedVersion === startingProcess.publishedVersion)
          ? currentProjectId : undefined}
        collections={overview.knowledge.collections}
        busy={busy}
        error={startInputError ?? processError}
        onInputChange={clearStartInputError}
        onClose={closeStartProcessDialog}
        onSubmit={startProcess}
      />
      {activeView !== "processes" && error ? <button className="connection-toast" type="button" onClick={retryOverview}>{error}</button> : null}
    </div>
    </ReportRecoveryAccess.Provider>
  );
}
