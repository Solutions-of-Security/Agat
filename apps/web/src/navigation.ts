import type { IconName } from "./components/Icon";
import type { AgatRole, AuthUser, ViewId } from "./types";

export interface NavigationItem {
  id: ViewId;
  label: string;
  icon: IconName;
  roles: readonly AgatRole[];
}

export interface NavigationSection {
  id: "infrastructure" | "integrations";
  label: string;
  items: NavigationItem[];
}

export interface NavigationGroup {
  id: "creation" | "administration";
  label: string;
  icon: IconName;
  items: NavigationItem[];
  sections?: NavigationSection[];
}

export interface RoleCapabilities {
  canCreateRuns: boolean;
  canCancelRuns: boolean;
  canDecideApprovals: boolean;
  canDesign: boolean;
  canManageScheduler: boolean;
  canReplayRuns: boolean;
}

export interface PublishedFormTarget {
  projectId: string;
  processId: string;
  version: number;
}

export function publishedFormRoute(target: PublishedFormTarget): string {
  return "#runs?" + new URLSearchParams({
    formId: target.processId, projectId: target.projectId, version: String(target.version),
  }).toString();
}

function parseFormTarget(params: URLSearchParams): PublishedFormTarget | null {
  const processId = params.get("formId") ?? "";
  const projectId = params.get("projectId") ?? "";
  const version = params.get("version") ?? "";
  if (params.size !== 3 || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(projectId)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(processId)
    || !/^[1-9][0-9]*$/.test(version) || !Number.isSafeInteger(Number(version))) return null;
  return {projectId, processId, version: Number(version)};
}

export interface ApprovalTarget {
  projectId: string;
  runId: string;
  requestId: string;
}

export function approvalRequestRoute(target: ApprovalTarget): string {
  return "#approvals?" + new URLSearchParams({
    requestId: target.requestId, runId: target.runId, projectId: target.projectId,
  }).toString();
}

function parseApprovalTarget(params: URLSearchParams): ApprovalTarget | null {
  const projectId = params.get("projectId") ?? "";
  const runId = params.get("runId") ?? "";
  const requestId = params.get("requestId") ?? "";
  const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const [kind, id, ...rest] = requestId.split(":");
  if (params.size !== 3 || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(projectId) || !idPattern.test(runId)
    || (kind !== "stage" && kind !== "mcp") || !idPattern.test(id ?? "") || rest.length) return null;
  return {projectId, runId, requestId};
}

export interface AppRoute {
  view: ViewId;
  runId: string | null;
  approvalId: string | null;
  approvalHistory?: true;
  // Undefined opens the registry. Null keeps an invalid link separate from it.
  outboundTaskId?: string | null;
  formTarget?: PublishedFormTarget | null;
  approvalTarget?: ApprovalTarget | null;
}

export const approvalHistoryRoute = "#approvals?history=1";

const ALL_ROLES: readonly AgatRole[] = ["admin", "designer", "operator", "viewer", "auditor"];
const CREATOR_ROLES: readonly AgatRole[] = ["admin", "designer"];
const WORK_ROLES: readonly AgatRole[] = ["admin", "designer", "operator", "auditor"];
const ADMIN_AUDIT_ROLES: readonly AgatRole[] = ["admin", "auditor"];

export function getRoleCapabilities(roles: readonly AgatRole[]): RoleCapabilities {
  const canDesign = roles.some((role) => role === "admin" || role === "designer");
  const canCreateRuns = canDesign || roles.includes("operator");

  return {
    canCreateRuns,
    canCancelRuns: canCreateRuns,
    canDecideApprovals: roles.some((role) => role === "admin" || role === "operator"),
    canDesign,
    canManageScheduler: roles.includes("admin"),
    canReplayRuns: canCreateRuns,
  };
}

// Local credentials can narrow a role to one project or a subset of operations.
// Keep the coordinator as the authority for each request.
export function workspaceCapabilities(user: AuthUser | null) {
  const roles = user?.roles ?? [];
  const base = getRoleCapabilities(roles);
  const scoped = user?.authenticationMode === "local";
  const allowed = (scope: string) => !scoped || !!user?.scopes?.includes(scope);
  const canManageProject = roles.includes("admin") && allowed("admin");
  const canManageGlobal = canManageProject && (!scoped || !!user?.globalProjectAccess);
  return {
    canManageProject,
    canReadConnections: roles.includes("admin") && allowed("read"),
    canManageCredentials: base.canDesign && allowed("credentials"),
    canPreviewPolicy: base.canDesign && allowed("read"),
    canManageGlobal,
    canReadWorkerPools: !!user && (scoped ? roles.includes("admin") && !!user.globalProjectAccess && allowed("read")
      : canAccessView("nodes", roles)),
    canManageScheduler: canManageGlobal,
    canCreateRuns: base.canCreateRuns && allowed("run"),
    canCancelRuns: base.canCancelRuns && allowed("run"),
    canReplayRuns: base.canReplayRuns && allowed("run"),
    canDesign: base.canDesign && allowed("design"),
    canChangeMemory: base.canDesign && allowed("design") && (!scoped || user?.principalKind === "user"),
    canReadMemoryHistory: base.canDesign && allowed("read") && (!scoped || user?.principalKind === "user"),
    canReviewExtraction: base.canDesign && allowed("review") && (!scoped || user?.principalKind === "user"),
    canExportKnowledge: (base.canDesign || roles.includes("auditor")) && allowed("read"),
    canReviewWorkspace: (base.canDesign || roles.includes("auditor")) && allowed("read"),
    canDecideApprovals: base.canDecideApprovals && allowed("approve") && (!scoped || user?.principalKind === "user"),
  };
}

export function isOutboundTaskId(id:unknown):id is string {
  return typeof id==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

export function outboundTaskRoute(id: string): string {
  return "#a2a?outbound=" + encodeURIComponent(id);
}

export function parseAppRoute(hash: string): AppRoute {
  const [rawView = "", rawRunId, rawApprovalId, ...rest] = hash.split("?", 1)[0]!.replace(/^#\/?/, "").split("/");
  const view = rawView as ViewId;
  const knownView = Object.prototype.hasOwnProperty.call(viewMeta, view) ? view : "overview";
  if (knownView === "runs" && hash.includes("?")) {
    const params = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
    if (params.has("formId")) {
      return {view: "runs", runId: null, approvalId: null, formTarget: rawRunId === undefined ? parseFormTarget(params) : null};
    }
  }
  if (knownView === "approvals" && hash.includes("?")) {
    const params = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
    const history = params.size === 1 && params.get("history") === "1";
    if (history && !rawRunId) return {view: "approvals", runId: null, approvalId: null, approvalHistory: true};
    // A truncated or case-folded link must not select the first inbox item.
    if (!history) return {view: "approvals", runId: null, approvalId: null,
      approvalTarget: rawRunId === undefined ? parseApprovalTarget(params) : null};
  }
  if (knownView === "a2a" && hash.includes("?")) {
    const ids = new URLSearchParams(hash.slice(hash.indexOf("?") + 1)).getAll("outbound");
    if (ids.length) {
      const id = ids[0]!;
      const valid = ids.length === 1 && rawRunId === undefined && isOutboundTaskId(id);
      return { view: "a2a", runId: null, approvalId: null, outboundTaskId: valid ? id : null };
    }
  }
  if ((knownView !== "runs" && knownView !== "approvals") || !rawRunId) {
    return { view: knownView, runId: null, approvalId: null };
  }
  if (rest.length > 0 || (knownView === "runs" && rawApprovalId)) {
    return { view: knownView, runId: null, approvalId: null };
  }

  try {
    return {
      view: knownView,
      runId: decodeURIComponent(rawRunId) || null,
      approvalId: knownView === "approvals" && rawApprovalId ? decodeURIComponent(rawApprovalId) || null : null,
    };
  } catch {
    return { view: knownView, runId: null, approvalId: null };
  }
}

export function formatAppRoute(view: ViewId, runId: string | null = null, approvalId: string | null = null): string {
  if ((view === "runs" || view === "approvals") && runId) {
    const approvalSegment = view === "approvals" && approvalId ? `/${encodeURIComponent(approvalId)}` : "";
    return `#${view}/${encodeURIComponent(runId)}${approvalSegment}`;
  }
  return `#${view}`;
}

export const primaryNavigation: readonly NavigationItem[] = [
  { id: "overview", label: "Обзор", icon: "home", roles: ALL_ROLES },
  { id: "runs", label: "Запуски", icon: "runs", roles: ALL_ROLES },
  { id: "approvals", label: "Согласования", icon: "approved", roles: ALL_ROLES },
];

const creationItems: readonly NavigationItem[] = [
  { id: "agents", label: "Агенты", icon: "bot", roles: CREATOR_ROLES },
  { id: "processes", label: "Процессы", icon: "workflow", roles: CREATOR_ROLES },
  { id: "knowledge", label: "Знания", icon: "layers", roles: ALL_ROLES },
  { id: "evals", label: "Качество", icon: "shield", roles: WORK_ROLES },
];

const infrastructureItems: readonly NavigationItem[] = [
  { id: "nodes", label: "Узлы", icon: "nodes", roles: ADMIN_AUDIT_ROLES },
  { id: "models", label: "Модели", icon: "models", roles: ["admin"] },
  { id: "fleet", label: "Система и HA", icon: "shield", roles: ADMIN_AUDIT_ROLES },
];

const integrationItems: readonly NavigationItem[] = [
  { id: "tools", label: "Инструменты MCP", icon: "plug", roles: WORK_ROLES },
  { id: "a2a", label: "Обмен A2A", icon: "network", roles: WORK_ROLES },
];

const viewMeta: Record<ViewId, { label: string; parents: string[] }> = {
  overview: { label: "Обзор", parents: [] },
  runs: { label: "Запуски", parents: [] },
  approvals: { label: "Согласования", parents: [] },
  agents: { label: "Агенты", parents: ["Создание"] },
  processes: { label: "Процессы", parents: ["Создание"] },
  knowledge: { label: "Знания", parents: ["Создание"] },
  evals: { label: "Качество", parents: ["Создание"] },
  nodes: { label: "Узлы", parents: ["Администрирование", "Инфраструктура"] },
  models: { label: "Модели", parents: ["Администрирование", "Инфраструктура"] },
  fleet: { label: "Fleet / HA", parents: ["Администрирование", "Инфраструктура"] },
  tools: { label: "MCP", parents: ["Администрирование", "Интеграции"] },
  a2a: { label: "A2A", parents: ["Администрирование", "Интеграции"] },
};

function allowed(item: NavigationItem, roles: readonly AgatRole[]): boolean {
  return roles.some((role) => item.roles.includes(role));
}

function visibleItems(items: readonly NavigationItem[], roles: readonly AgatRole[]): NavigationItem[] {
  return items.filter((item) => allowed(item, roles));
}

export function getPrimaryNavigation(roles: readonly AgatRole[]): NavigationItem[] {
  return visibleItems(primaryNavigation, roles);
}

export function getNavigationGroups(roles: readonly AgatRole[]): NavigationGroup[] {
  const visibleCreation = visibleItems(creationItems, roles);
  const infrastructure = visibleItems(infrastructureItems, roles);
  const integrations = visibleItems(integrationItems, roles);
  const groups: NavigationGroup[] = [];

  if (visibleCreation.length > 0) {
    groups.push({ id: "creation", label: "Создание", icon: "plus", items: visibleCreation });
  }

  if (infrastructure.length > 0 || integrations.length > 0) {
    const sections: NavigationSection[] = [];
    if (infrastructure.length > 0) sections.push({ id: "infrastructure", label: "Инфраструктура", items: infrastructure });
    if (integrations.length > 0) sections.push({ id: "integrations", label: "Интеграции", items: integrations });
    groups.push({
      id: "administration",
      label: "Администрирование",
      icon: "settings",
      items: sections.flatMap((section) => section.items),
      sections,
    });
  }

  return groups;
}

export function canAccessView(view: ViewId, roles: readonly AgatRole[]): boolean {
  return [
    ...getPrimaryNavigation(roles),
    ...getNavigationGroups(roles).flatMap((group) => group.items),
  ].some((item) => item.id === view);
}

export function getBreadcrumbs(view: ViewId): string[] {
  const meta = viewMeta[view];
  return view === "overview" ? [meta.label] : ["Обзор", ...meta.parents, meta.label];
}

export function getViewLabel(view: ViewId): string {
  return viewMeta[view].label;
}

export function getMobilePinnedView(roles: readonly AgatRole[]): ViewId | null {
  if (roles.includes("admin") || roles.includes("designer")) return "processes";
  if (roles.includes("operator")) return "knowledge";
  if (roles.includes("auditor")) return "evals";
  return null;
}

export function getRoleLabel(roles: readonly AgatRole[]): string {
  if (roles.includes("admin")) return "Администратор";
  if (roles.includes("designer")) return "Проектировщик";
  if (roles.includes("operator")) return "Оператор";
  if (roles.includes("auditor")) return "Аудитор";
  return "Наблюдатель";
}
