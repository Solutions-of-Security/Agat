import {memoryCommand, readHistoryPage, readMemoryReceipt, type MemoryTarget, type MemoryEdit} from "../memory";
import {readCommandReceipt, readIntentView, type IntentCommand, type IntentTarget} from "../processIntent";
import type { ApprovalHistoryPage } from "../../../coordinator/src/approval-history-contract";
import type { ReportFactBasis, ReportFactPreview, ReportFactReceipt } from "../reportFacts";
import type { ReportTaskInput, ReportTaskMetrics, ReportTaskReceipt } from "../reportTasks";
import type { ProcessPackInput, ProcessPackCatalog, ProcessPackHistoryEntry, ProcessPackActivation, ProcessPackInstallation, ProcessPackPreview } from "../processPacks";
import type { SanitizationRequest, SanitizationResult } from "../dataSanitization";
import { readModelCatalog, readProviderCatalog, type CatalogTarget } from "./modelCatalog";
import { connectionContext, type ConnectionFilter, type ConnectionKind, type DirectoryPage } from "./connectionDirectory";
import type { UsagePage, UsageSection } from "./connectionUsage";
import type { LocalStatus } from "./connectionStatus";
import { checkedLaunchReview, type LaunchRequest, type LaunchConfirmation } from "./launchReview";
import { launchReviewLimit } from "../../../coordinator/src/model-review-contract";
import { checkedModelReview } from "./modelReview";
import { confirmAgentCreated, verifyAgentPreview, type AgentDraft, type CheckedAgent } from "./agentModelCheck";
import { checkedDirectReview, type DirectReview } from "./directReview";
import { checkedPermission, readPermissionBody, type PermissionChannel, type TransferPermission } from "./modelTransfer";
import type {
  A2AEndpoint,
  A2AEndpointSecret,
  A2ARemote,
  A2AOutboundInvocationResponse,
  A2AOutboundTaskSummary,
  A2ASnapshot,
  Agent,
  ApprovalDecisionInput,
  StageApproval,
  McpToolCallStatus,
  AuthUser,
  ComputeNode,
  CreateCredentialRequest,
  CreateEvalExperimentRequest,
  CreateGoldenDatasetRequest,
  CreateKnowledgeCollectionRequest,
  CredentialSummary,
  EdgeControlCommand,
  CreateAgentRequest,
  CreateProcessRequest,
  CreateRunRequest,
  LaunchLocalWorkersRequest,
  IngestKnowledgeDocumentRequest,
  KnowledgeCollection,
  KnowledgeDocument,
  KnowledgeDocumentPreview,
  KnowledgeSource,
  UploadKnowledgeDocumentRequest,
  KnowledgeSnapshot,
  EvalSnapshot,
  FleetSnapshot,
  GoldenDataset,
  GoldenEvalExperiment,
  LocalWorkerLauncherSnapshot,
  LocalWorkerPool,
  McpServer,
  McpEmergencyDenyState,
  McpPolicyDocument,
  McpPolicyPreview,
  McpPolicySnapshot,
  McpToolPolicy,
  ModelRouterPolicy,
  Overview,
  ProcessDefinition,
  ProcessTemplateCatalog,
  ProcessGraphNode,
  ProcessInstance,
  ProcessSchedule,
  ProcessVersionDiff,
  ProcessVersionDocument,
  ProcessWebhook,
  ProcessWebhookSecret,
  ProcessWebhookReceipt,
  ProjectSummary,
  ProjectFleetPolicy,
  RegisterWorkerReleaseRequest,
  ReplayRunRequest,
  ReplayRunResponse,
  PromptRegistryEntry,
  Run,
  RunTrace,
  RunMcpPage,
  RunHttpPage,
  ActionReceipt,
  ActionReconciliation,
  SaveMemoryRequest,
  SaveA2AEndpointRequest,
  SaveA2ARemoteRequest,
  UpdateA2ARemoteRequest,
  InvokeA2ARemoteRequest,
  MemoryEntry,
  SchedulerMode,
  SaveMcpServerRequest,
  StartProcessRequest,
  SaveProcessScheduleRequest,
  TestProcessNodeResult,
  UpdateProcessRequest,
  ReportDecisionHistory,
  ReportReworkTask,
  RecordReportDecisionRequest,
  RecordReportDecisionResponse,
  ReportEvalCandidate,
  ReportEvalImportRequest,
  ReportEvalImportReceipt,
} from "../types";
import { acceptLocalSession, accessToken, activeProjectId, csrfToken, expireLocalSession, localAuthEnabled, oidcEnabled } from "./auth";
import type { ScenarioPreflight, ScenarioPreflightInput } from "../scenarioPreflight";
import type { CreateLocalPrincipal, IssueLocalCredential, LocalPrincipal, LocalCredential } from "../../../coordinator/src/local-identity-contract";

import { checkedSettlement, type ModelSettlement } from "../components/model-settlement";

const API_ROOT = "/api/v1";
const TOKEN_KEY = "agat.admin-token.v1";
type AdminTokenListener = (required: boolean, supplied?: boolean) => void;
const adminTokenListeners = new Set<AdminTokenListener>();
let pendingAdminToken: Promise<string | null> | null = null;
let resolvePendingAdminToken: ((token: string | null) => void) | null = null;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly preflight: ScenarioPreflight | null = null,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

export class McpVoteLimited extends ApiError {
  readonly clockOffset: number | null;

  constructor(readonly retryAfterSeconds: number | null, serverDate: string | null, readonly receivedAt: number) {
    super(429, "Голос не сохранён. Достигнут лимит запусков сервера MCP.", null, "MCP_START_LIMIT");
    const server = Date.parse(serverDate ?? "");
    // HTTP Date omits milliseconds. Use the end of that second so
    // rounding will not extend an approval past its deadline.
    this.clockOffset = Number.isFinite(server) && new Date(server).toUTCString() === serverDate
      ? server + 999 - receivedAt : null;
  }
}

function mcpWait(body: unknown, header: string | null): number | null {
  const seconds = typeof body === "number" ? body : NaN;
  const delay = header && /^\d+$/.test(header) ? Number(header) : NaN;
  // Support a missing header behind a proxy. Never let an invalid response
  // create an unbounded timer or trigger a write.
  const valid = [seconds, delay].filter(n => Number.isSafeInteger(n) && n >= 1 && n <= 86_400);
  return valid.length ? Math.max(...valid) : null;
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (response.ok) {
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
  const receivedAt = Date.now();
  const body = (await response.json().catch(() => ({ error: response.statusText }))) as {
    error?: string; preflight?: ScenarioPreflight; code?: unknown; retryAfterSeconds?: unknown;
  };
  if (response.status === 429 && body?.code === "MCP_START_LIMIT") {
    throw new McpVoteLimited(mcpWait(body.retryAfterSeconds, response.headers.get("Retry-After")), response.headers.get("Date"), receivedAt);
  }
  throw new ApiError(response.status, body.error ?? "Ошибка запроса", body.preflight ?? null, typeof body.code === "string" ? body.code : null);
}

function notifyAdminTokenListeners(required: boolean, supplied = false) {
  for (const listener of adminTokenListeners) listener(required, supplied);
}

function requestAdminToken(): Promise<string | null> {
  if (pendingAdminToken) return pendingAdminToken;
  pendingAdminToken = new Promise<string | null>((resolve) => {
    resolvePendingAdminToken = resolve;
  });
  notifyAdminTokenListeners(true);
  return pendingAdminToken;
}

export function subscribeToAdminTokenRequests(listener: AdminTokenListener): () => void {
  adminTokenListeners.add(listener);
  if (pendingAdminToken) listener(true);
  return () => adminTokenListeners.delete(listener);
}

export function provideAdminToken(token: string | null): void {
  const normalized = token?.trim() ?? "";
  if (normalized) window.localStorage.setItem(TOKEN_KEY, normalized);
  else if (token !== null) window.localStorage.removeItem(TOKEN_KEY);
  const resolve = resolvePendingAdminToken;
  resolvePendingAdminToken = null;
  pendingAdminToken = null;
  notifyAdminTokenListeners(false, Boolean(normalized));
  resolve?.(normalized || null);
}

type RequestOptions = RequestInit & {attemptTimeoutMs?: number; checkContext?: () => void; beforeFetch?: () => void};

async function authorizedFetch(path: string, init?: RequestOptions, retryAuth = true, projectId = activeProjectId()): Promise<Response> {
  const token = localAuthEnabled() ? null : window.localStorage.getItem(TOKEN_KEY);
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const bearer = await accessToken();
  if (bearer) headers.set("authorization", `Bearer ${bearer}`);
  else if (token) headers.set("x-agat-admin-token", token);
  if (projectId !== activeProjectId()) throw new DOMException("Активный проект изменился", "AbortError");
  headers.set("x-agat-project-id", projectId);
  if (localAuthEnabled() && csrfToken() && !["GET", "HEAD"].includes(init?.method ?? "GET")) headers.set("x-agat-csrf-token", csrfToken()!);

  // Human authentication may take longer than a network attempt. Recreate
  // its deadline on retry without discarding a caller's cancellation signal.
  const {attemptTimeoutMs, checkContext, beforeFetch, ...options} = init ?? {};
  if (attemptTimeoutMs !== undefined) {
    const deadline = AbortSignal.timeout(attemptTimeoutMs);
    options.signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  }
  checkContext?.();
  beforeFetch?.();
  const response = await fetch(`${API_ROOT}${path}`, { ...options, credentials: "same-origin", headers });
  checkContext?.();
  if (response.status === 401 && localAuthEnabled()) expireLocalSession();
  if (response.status === 401 && retryAuth && !init?.signal?.aborted && !oidcEnabled() && !localAuthEnabled()) {
    window.localStorage.removeItem(TOKEN_KEY);
    const entered = await requestAdminToken();
    if (entered) return authorizedFetch(path, init, false, projectId);
  }
  return response;
}

function packReleaseSession(projectId:string, signal:AbortSignal) {
  const local = localAuthEnabled(), oidc = oidcEnabled();
  const token = () => local ? csrfToken() : oidc ? null : window.localStorage.getItem(TOKEN_KEY);
  let initial = token();
  let opening = true;
  const checkContext = () => {
    if (signal.aborted || projectId!==activeProjectId() || local!==localAuthEnabled() || oidc!==oidcEnabled()
      || initial!==token() || (local && !initial)) throw new DOMException("Обновите данные проекта.","AbortError");
  };
  const send = async (suffix:string, input?:unknown):Promise<unknown> => {
    checkContext();
    try {
      const path = suffix==="user" ? "/auth/me" : "/process-packs/internal-report/release/"+suffix;
      const response = await authorizedFetch(path,{
        signal,checkContext,method:input===undefined?"GET":"POST",cache:"no-store",redirect:"error",attemptTimeoutMs:20000,
        headers:local && initial && suffix==="marker" ? {"x-agat-csrf-token":initial} : undefined,
        body:input===undefined ? undefined : JSON.stringify(input),
      },false,projectId);
      // Loopback can read /auth/me without the configured admin token.
      // Prompt once while opening. Never replay a decision across a login.
      if (opening && !local && !oidc && input===undefined && response.status===401) {
        opening=false;
        void response.body?.cancel().catch(()=>{});
        const entered = await requestAdminToken();
        if (!entered || token()!==entered) throw new ApiError(401,"Нужен токен администратора");
        initial=entered;
        return send(suffix);
      }
      if (suffix!=="user") opening=false;
      if (response.ok && (response.status!==200 || response.redirected || response.headers.has("content-range"))) {
        throw new Error("Неполный ответ координатора");
      }
      return await parseResponse<unknown>(response);
    } finally { checkContext(); }
  };
  return {
    checkContext,
    user:()=>send("user") as Promise<AuthUser>,
    published:()=>send("published"),
    confirmPublication:async (eventId:number)=>{
      const marker = await send("marker") as {projectId?:unknown;eventId?:unknown};
      return Number.isSafeInteger(eventId) && eventId>0 && marker?.projectId===projectId && marker.eventId===eventId;
    },
    decisions:()=>send("decisions"),
    preview:(target:import("../packRelease").Target)=>send("preview",target) as Promise<import("../packRelease").Preview>,
    evaluate:(input:import("../packRelease").Candidate & {experiments:Record<string,string>})=>
      send("evaluate",input) as Promise<import("../packRelease").Evaluation>,
    decide:(action:import("../packRelease").Action, input:unknown)=>send("decisions/"+action,input),
  };
}

async function memoryRequest(target: MemoryTarget, suffix: string, init: RequestOptions, status: 200 | 204 = 200) {
  const checkContext = () => {
    if (target.projectId !== activeProjectId() || init.signal?.aborted) {
      throw new DOMException("Запрос к памяти отменён", "AbortError");
    }
  };
  checkContext();
  try {
    const response = await authorizedFetch("/knowledge/memory/" + encodeURIComponent(target.id) + suffix, {
      ...init, checkContext, redirect: "error", cache: "no-store", attemptTimeoutMs: 15_000,
    }, true, target.projectId);
    if (response.ok && (response.status !== status || response.redirected || response.headers.has("content-range"))) {
      throw new Error("Не удалось подтвердить результат. Обновите список записей.");
    }
    return await parseResponse<unknown>(response);
  } finally {
    checkContext();
  }
}

async function request<T>(path: string, init?: RequestOptions, retryAuth = true): Promise<T> {
  const response = await authorizedFetch(path, init, retryAuth);
  return parseResponse<T>(response);
}

// Only a complete response for the requested action may attest the outcome.
// Keep status and authentication failures on the regular error path.
async function requestAction<T>(path: string, init: RequestOptions, retryAuth = true): Promise<T> {
  const response = await authorizedFetch(path, {...init, redirect: "error", cache: "no-store"}, retryAuth);
  if (response.ok && (response.status !== 200 || response.headers.has("content-range") || response.redirected)) {
    throw new ApiError(response.status, "Не удалось получить полный результат сверки");
  }
  return parseResponse<T>(response);
}

type UpdatedCredential = CreateCredentialRequest & { expectedUpdatedAt: string; expectedInvalidScope: boolean };

function savedCredentialMatches(saved: CredentialSummary, payload: CreateCredentialRequest | UpdatedCredential, id?: string) {
  if (typeof saved?.id !== "string" || !saved.id || saved.invalidScope || !saved.scope
    || typeof saved.updatedAt !== "string" || !Number.isFinite(Date.parse(saved.updatedAt))
    || saved.name !== payload.name.trim() || saved.type !== payload.type) return false;
  if (id && (saved.id !== id || !("expectedUpdatedAt" in payload)
    || !(Date.parse(saved.updatedAt) > Date.parse(payload.expectedUpdatedAt)))) return false;
  const exact = (received: string[], sent: string[]) => {
    const expected = new Set(sent);
    return Array.isArray(received) && received.length === expected.size && received.every(item => expected.delete(item));
  };
  const { scope } = payload;
  return exact(saved.fields, Object.keys(payload.data)) && saved.scope.kind === scope.kind
    && saved.scope.allowCatalog === scope.allowCatalog && saved.scope.expiresAt === scope.expiresAt
    && exact(saved.scope.serverNamespaces, scope.serverNamespaces.map(value => value.toLowerCase()))
    && exact(saved.scope.toolPatterns, scope.toolPatterns) && exact(saved.scope.risks, scope.risks);
}

async function credentialResponse<T>(response: Response) {
  if (response.status === 403 && localAuthEnabled()) expireLocalSession();
  return parseResponse<T>(response);
}

async function saveCredential(path: string, payload: CreateCredentialRequest | UpdatedCredential, signal: AbortSignal, id?: string) {
  const checkContext = connectionContext(signal);
  const response = await authorizedFetch(path, {
    method: id ? "PATCH" : "POST", body: JSON.stringify(payload), signal, checkContext,
    redirect: "error", cache: "no-store", attemptTimeoutMs: 15_000,
  }, false);
  const saved = await credentialResponse<CredentialSummary>(response);
  checkContext();
  if (response.status !== (id ? 200 : 201) || response.headers.has("content-range")
    || !savedCredentialMatches(saved, payload, id)) {
    throw new Error("Не удалось подтвердить сохранение реквизитов.");
  }
  return saved;
}

function sessionReadHeaders(): Record<string,string> {
  const token = localAuthEnabled() && csrfToken();
  return token ? {"x-agat-csrf-token":token} : {};
}

async function transferPermission(channel: PermissionChannel, signal: AbortSignal, project: string,
  previous?: TransferPermission, interactiveRead = false) {
  const checkContext = connectionContext(signal);
  const path = "/connections/" + channel + "-policy";
  const response = await authorizedFetch(path, {
    headers:sessionReadHeaders(),
    ...(previous && {method:"PUT",body:JSON.stringify({enabled:!previous.enabled,revision:previous.revision})}),
    signal, checkContext, attemptTimeoutMs:15_000, redirect:"error", cache:"no-store",
  }, interactiveRead && !previous, project);
  if (response.status !== 200 || response.headers.get("x-agat-project-id") !== project
      || response.headers.get("content-location") !== API_ROOT + path) {
    void response.body?.cancel().catch(() => {});
    throw new ApiError(response.status,"Не удалось проверить разрешение проекта");
  }
  const data = await readPermissionBody(response);
  checkContext();
  return checkedPermission(data,previous,!!previous);
}

async function connectionRead<T>(path: string, signal: AbortSignal, matchLocation = false) {
  const checkContext = connectionContext(signal);
  const response = await authorizedFetch(path, {
    signal, checkContext, attemptTimeoutMs:15_000, redirect:"error", cache:"no-store",
  }, false);
  // Clear restricted data as soon as access is denied. An error body may
  // itself be delayed, incomplete or unreadable.
  if (response.status !== 200 || response.redirected || response.headers.has("content-range")
    || (matchLocation && response.headers.get("content-location") !== API_ROOT + path)) {
    void response.body?.cancel().catch(() => {});
    throw new ApiError(response.status, "Не удалось получить сведения о подключении");
  }
  const page = await response.json() as T;
  checkContext();
  return page;
}

async function processIntentResponse(target: IntentTarget, suffix: string, signal: AbortSignal,
  prompt: boolean, command?: IntentCommand): Promise<{status: number; value: unknown}> {
  const path = "/process-instances/" + encodeURIComponent(target.instanceId) + "/intent" + suffix;
  const checkContext = () => {
    signal.throwIfAborted();
    if (target.projectId !== activeProjectId()) throw new DOMException("Активный проект изменился", "AbortError");
  };
  try {
    const response = await authorizedFetch(path, {
      ...(command && {method: "POST", body: JSON.stringify(command)}),
      attemptTimeoutMs: 12_000, signal, checkContext, cache: "no-store", redirect: "error",
    }, prompt, target.projectId);
    const status = response.status;
    if (!response.ok && !(command && status === 409)) return await parseResponse(response);
    if (response.redirected || response.headers.has("content-range") ||
        !(status === 200 || (command && (status === 202 || status === 409)))) {
      throw new ApiError(status, "Нет полного подтверждения команды");
    }
    const value = await response.json();
    if (status === 409 && value?.code === "INTENT_CONFLICT") {
      throw new ApiError(409, "Состояние команды не совпало с журналом", null, "INTENT_CONFLICT");
    }
    return {status, value};
  } finally {
    // Reading an error body and waiting for a token can both outlive the selected project.
    checkContext();
  }
}

async function requestBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const response = await authorizedFetch(path, { signal });
  if (!response.ok) return parseResponse<never>(response);
  return response.blob();
}

export function hasDraftRevision(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function unsupportedDraft(): never {
  throw new ApiError(409, "Не удалось проверить ревизию черновика.", null, "PROCESS_DRAFT_UNSUPPORTED");
}

function readableDraft(process: ProcessDefinition, id: string): boolean {
  const graph = process?.draftGraph;
  return process?.id === id && hasDraftRevision(process.draftRevision)
    && typeof process.name === "string" && typeof process.description === "string" && typeof process.isTemplate === "boolean"
    && Number.isInteger(process.publishedVersion) && typeof process.hasUnpublishedChanges === "boolean"
    && typeof process.updatedAt === "string"
    && Array.isArray(graph?.nodes) && graph.nodes.every(node => typeof node?.id === "string" && typeof node.type === "string"
      && typeof node.name === "string" && Number.isFinite(node.position?.x) && Number.isFinite(node.position?.y)
      && node.config !== null && typeof node.config === "object" && !Array.isArray(node.config))
    && Array.isArray(graph.edges) && graph.edges.every(edge => typeof edge?.id === "string"
      && typeof edge.source === "string" && typeof edge.target === "string" && typeof edge.branch === "string")
    && [graph.requiredTools, graph.requiredKnowledgeCollectionIds, graph.mcpToolAllowlist].every(values =>
      values === undefined || (Array.isArray(values) && values.every(item => typeof item === "string")));
}

async function requestProcessDraft(id: string, method: "GET" | "PATCH" | "POST", body?: { expectedDraftRevision: string }) {
  // Never let JSON.stringify silently remove an undefined precondition.
  if (method !== "GET" && !hasDraftRevision(body?.expectedDraftRevision)) unsupportedDraft();
  const suffix = method === "POST" ? "/publish" : "";
  const process = await request<ProcessDefinition>(`/processes/${encodeURIComponent(id)}${suffix}`,
    { method, body: JSON.stringify(body) });
  if (!readableDraft(process, id)) unsupportedDraft();
  return process;
}

function checkedActionReceipt(value: unknown, expected?: ActionReconciliation): ActionReceipt {
  const receipt = value as Partial<ActionReceipt> | null;
  if (!receipt || (receipt.outcome !== "applied" && receipt.outcome !== "not_applied")
      || (receipt.evidence !== "target_log" && receipt.evidence !== "system_owner")
      || (expected && (receipt.outcome !== expected.outcome || receipt.evidence !== expected.evidence))
      || typeof receipt.actor !== "string" || !receipt.actor.trim() || Array.from(receipt.actor).length > 200
      || /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(receipt.actor)
      || typeof receipt.recordedAt !== "string" || !Number.isFinite(Date.parse(receipt.recordedAt))
      || new Date(receipt.recordedAt).toISOString() !== receipt.recordedAt) {
    throw new Error("Не удалось проверить квитанцию сверки");
  }
  return {outcome: receipt.outcome, evidence: receipt.evidence, actor: receipt.actor, recordedAt: receipt.recordedAt};
}

const launchPath = (processId: string | null) =>
  processId === null ? "/runs" : `/processes/${encodeURIComponent(processId)}/start`;

async function reviewLaunch(projectId: string, processId: string | null, input: LaunchRequest, signal: AbortSignal) {
  const path = launchPath(processId) + "/model-review";
  const checkContext = connectionContext(signal);
  if (projectId !== activeProjectId() || !input.publicModelContext?.length) throw new Error("Условия запуска изменились");
  const body = JSON.stringify(input);
  const response = await authorizedFetch(path, {
    method: "POST", body, signal, checkContext, attemptTimeoutMs: 30_000, redirect: "error", cache: "no-store",
  }, true, projectId);
  if (!response.ok) return parseResponse<never>(response);
  if (response.status !== 200 || response.redirected || response.headers.has("content-range")
      || response.headers.get("x-agat-project-id") !== projectId
      || response.headers.get("content-location") !== API_ROOT + path) {
    void response.body?.cancel().catch(() => {});
    throw new ApiError(response.status, "Не удалось проверить передачу");
  }
  return checkedLaunchReview(await readPermissionBody(response, launchReviewLimit), projectId, processId, body, checkContext);
}

async function submitLaunch<T>(processId: string | null, input: LaunchRequest, confirmation?: LaunchConfirmation) {
  const path = launchPath(processId);
  const body = JSON.stringify(input);
  if (!confirmation && input.publicModelContext === undefined) return request<T>(path, {method: "POST", body});
  if (!confirmation || confirmation.projectId !== activeProjectId() || confirmation.processId !== processId
      || confirmation.request !== body) throw new Error("Данные изменились. Проверьте передачу заново.");
  const {checkContext, reviewSha256, projectId} = confirmation;
  checkContext();
  const response = await authorizedFetch(path, {
    method: "POST", beforeFetch: checkContext, checkContext: connectionContext(),
    attemptTimeoutMs: 30_000, redirect: "error", cache: "no-store",
    body: JSON.stringify({request: JSON.parse(body), modelReviewSha256: reviewSha256}),
  }, false, projectId);
  return parseResponse<T>(response);
}

type DeliveryTarget = { conversationId: string } | { runId: string };

function deliveryPath(target: DeliveryTarget) {
  return "runId" in target ? `/chat/run-subscriptions/${encodeURIComponent(target.runId)}`
    : `/chat/conversations/${encodeURIComponent(target.conversationId)}`;
}

export const api = {
  reviewLaunch,
  packReleaseSession,
  chat: <T>(path: string, init: RequestOptions = {}) => requestAction<T>(`/chat/${path}`,
    (init.method ?? "GET") === "GET"
      ? { ...init, headers: sessionReadHeaders() }
      : init, false),
  telegramBindings: async (installationId: string, action:
    { method: "GET"; after?: string } | { method: "POST"; body: string } | { method: "DELETE"; id: string }, init: RequestOptions) => {
    const query = new URLSearchParams({ telegram: installationId });
    if (action.method === "GET" && action.after) query.set("after", action.after);
    const part = action.method === "DELETE" ? "/" + encodeURIComponent(action.id) : "";
    const response = await authorizedFetch("/auth/channel-bindings" + part + "?" + query, {
      ...init, method: action.method, headers: sessionReadHeaders(), body: action.method === "POST" ? action.body : undefined,
      redirect: "error", cache: "no-store", attemptTimeoutMs: 15_000,
    }, false);
    if (!response.ok) return parseResponse<never>(response);
    return response;
  },
  telegramControl: async (action: "control" | "disable" | "enable" | "check" | "register" | "unregister", init: RequestOptions) => {
    const response = await authorizedFetch(`/chat/telegram/${action}`, {
      ...init, method: "POST", redirect: "error", cache: "no-store", attemptTimeoutMs: 30_000,
    }, false);
    if (!response.ok) return parseResponse<never>(response);
    return response;
  },
  runSubscription: async (runId: string, action: "read" | "subscribe" | "disable", init: RequestOptions) => {
    const path = `/chat/run-subscriptions/${encodeURIComponent(runId)}` + (action === "disable" ? "/disable" : "");
    const response = await authorizedFetch(path, { ...init, headers: sessionReadHeaders(), method: action === "read" ? "GET" : "POST",
      redirect: "error", cache: "no-store", attemptTimeoutMs: 30_000 }, false);
    if (!response.ok) return parseResponse<never>(response);
    return response;
  },
  chatDeliveries: async (target: DeliveryTarget, filter: "all" | "attention", before: string | undefined, init: RequestOptions) => {
    const query = new URLSearchParams({ filter });
    if (before) query.set("before", before);
    const response = await authorizedFetch(`${deliveryPath(target)}/deliveries?${query}`,
      { ...init, headers: sessionReadHeaders(), method: "GET", redirect: "error", cache: "no-store", attemptTimeoutMs: 30_000 }, false);
    if (!response.ok) return parseResponse<never>(response);
    return response;
  },
  chatReplay: async (target: DeliveryTarget, init: RequestOptions) => {
    const response = await authorizedFetch(`${deliveryPath(target)}/replay`,
      { ...init, method: "POST", redirect: "error", cache: "no-store", attemptTimeoutMs: 30_000 }, false);
    if (!response.ok) return parseResponse<never>(response);
    return response;
  },
  chatTurn: async (id: string, init: RequestOptions) => {
    const response = await authorizedFetch(`/chat/conversations/${encodeURIComponent(id)}/turns`,
      { ...init, method: "POST", redirect: "error", cache: "no-store", attemptTimeoutMs: 30_000 }, false);
    if (!response.ok) return parseResponse<never>(response);
    return response;
  },
  localPrincipals: () => request<{ principals: LocalPrincipal[] }>("/auth/principals"),
  createLocalPrincipal: (input: CreateLocalPrincipal) => request<LocalPrincipal>("/auth/principals", { method: "POST", body: JSON.stringify(input) }),
  updateLocalPrincipal: (subject: string, input: Partial<CreateLocalPrincipal> & { disabled?: boolean }) => request<LocalPrincipal>(`/auth/principals/${encodeURIComponent(subject)}`, { method: "PATCH", body: JSON.stringify(input) }),
  localCredentials: (subject: string) => request<{ credentials: LocalCredential[] }>(`/auth/principals/${encodeURIComponent(subject)}/credentials`),
  issueLocalCredential: (subject: string, input: IssueLocalCredential) => request<{ credential: LocalCredential; token: string }>(`/auth/principals/${encodeURIComponent(subject)}/credentials`, { method: "POST", body: JSON.stringify(input) }),
  revokeLocalCredential: (id: string) => request<void>(`/auth/credentials/${encodeURIComponent(id)}/revoke`, { method: "POST" }),
  rotateLocalCredential: async (id: string) => {
    const result = await request<{ credential: LocalCredential; token: string; csrfToken?: string }>(`/auth/credentials/${encodeURIComponent(id)}/rotate`, { method: "POST" });
    if (result.csrfToken) acceptLocalSession({ csrfToken: result.csrfToken });
    return result;
  },
  scenarioPreflight: (kind: "processes" | "process-templates", id: string, payload: ScenarioPreflightInput & { catalogTemplateVersion?: number; templateBindings?: Record<string, string> }, signal?: AbortSignal) =>
    request<ScenarioPreflight>(`/${kind}/${encodeURIComponent(id)}/preflight`, { method: "POST", body: JSON.stringify(payload), signal }),
  me: (signal?: AbortSignal) => request<AuthUser>("/auth/me", signal
    ? { signal, cache: "no-store", redirect: "error", attemptTimeoutMs: 10_000 } : undefined, false),
  projects: () => request<{ projects: ProjectSummary[]; activeProjectId: string }>("/projects"),
  createProject: (name: string, id?: string) => request<ProjectSummary>("/projects", {
    method: "POST",
    body: JSON.stringify({ name, id }),
  }),
  fleet: (signal?: AbortSignal) => request<FleetSnapshot>("/fleet", { signal }),
  updateFleetPolicy: (payload: Omit<ProjectFleetPolicy, "revision"> & { expectedRevision: number }) =>
    request<ProjectFleetPolicy>("/fleet/project-policy", {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  registerWorkerRelease: (payload: RegisterWorkerReleaseRequest) =>
    request<FleetSnapshot["releases"][number]>("/fleet/releases", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  revokeWorkerRelease: (releaseId: string, reason: string) =>
    request<void>(`/fleet/releases/${encodeURIComponent(releaseId)}/revoke`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  updateWorkerRollout: (payload: {
    releaseId: string;
    region: string;
    ring: string;
    percentage: number;
    expectedRevision: number;
  }) => request<FleetSnapshot["rollouts"][number]>("/fleet/rollouts", {
    method: "PUT",
    body: JSON.stringify(payload),
  }),
  setNodeRolloutRing: (nodeId: string, ring: string) =>
    request<ComputeNode>(`/fleet/nodes/${encodeURIComponent(nodeId)}/ring`, {
      method: "PATCH",
      body: JSON.stringify({ ring }),
    }),
  overview: (signal?: AbortSignal, instanceId?: string) =>
    request<Overview>(instanceId ? "/overview?instanceId=" + encodeURIComponent(instanceId) : "/overview", { signal }, false),
  a2a: (signal: AbortSignal) => requestAction<A2ASnapshot>("/a2a", {
    signal, checkContext:connectionContext(signal), attemptTimeoutMs:15_000,
    headers:sessionReadHeaders(), redirect:"error", cache:"no-store",
  }),
  localOutboundTask: async (id: string, signal: AbortSignal): Promise<A2AOutboundTaskSummary> => {
    const response = await authorizedFetch("/a2a/outbound-tasks/" + encodeURIComponent(id),
      { signal, redirect: "error", cache: "no-store" });
    if (response.status !== 200 || response.headers.has("content-range")) {
      throw new ApiError(response.status, "Не удалось получить запись вызова A2A");
    }
    return response.json();
  },
  createA2AEndpoint: (payload: SaveA2AEndpointRequest) =>
    request<A2AEndpointSecret>("/a2a/endpoints", { method: "POST", body: JSON.stringify(payload) }),
  updateA2AEndpoint: (endpointId: string, payload: SaveA2AEndpointRequest) =>
    request<A2AEndpoint>(`/a2a/endpoints/${encodeURIComponent(endpointId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteA2AEndpoint: (endpointId: string) =>
    request<void>(`/a2a/endpoints/${encodeURIComponent(endpointId)}`, { method: "DELETE" }),
  rotateA2AEndpointToken: (endpointId: string) =>
    request<A2AEndpointSecret>(`/a2a/endpoints/${encodeURIComponent(endpointId)}/token/rotate`, { method: "POST" }),
  createA2ARemote: async (payload: SaveA2ARemoteRequest,project: string,signal: AbortSignal) => {
    const checkContext = connectionContext(signal);
    const response = await authorizedFetch("/a2a/remotes", {
      method:"POST", body:JSON.stringify(payload), signal, checkContext,
      redirect:"error", cache:"no-store", attemptTimeoutMs:65_000,
    },false,project);
    if (!response.ok) return parseResponse<A2ARemote>(response);
    if (response.status !== 201 || response.redirected || response.headers.has("content-range")) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Не удалось подтвердить регистрацию");
    }
    const created = await parseResponse<A2ARemote>(response);
    checkContext();
    if (created?.projectId !== project || typeof created.id !== "string" || !created.id ||
        new URL(created.agentCardUrl).href !== new URL(payload.agentCardUrl).href ||
        (payload.skillId !== undefined && created.skillId !== payload.skillId)) {
      throw new Error("Не удалось подтвердить регистрацию");
    }
    return created;
  },
  updateA2ARemote: (remoteId: string, payload: UpdateA2ARemoteRequest) =>
    request<A2ARemote>(`/a2a/remotes/${encodeURIComponent(remoteId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteA2ARemote: (remoteId: string, updatedAt?: string) => {
    const query = updatedAt === undefined ? "" : "?expectedUpdatedAt=" + encodeURIComponent(updatedAt);
    return request<void>(`/a2a/remotes/${encodeURIComponent(remoteId)}${query}`, { method: "DELETE" });
  },
  directA2AReceipt: (remoteId: string, messageId: string, signal: AbortSignal) =>
    requestAction<A2AOutboundTaskSummary>(`/a2a/remotes/${encodeURIComponent(remoteId)}/outbound-messages/${encodeURIComponent(messageId)}`,
      { signal, attemptTimeoutMs: 15_000 }),
  reviewA2ARemote: async (remote: A2ARemote, payload: InvokeA2ARemoteRequest, signal: AbortSignal) => {
    const checkContext = connectionContext(signal);
    const path = `/a2a/remotes/${encodeURIComponent(remote.id)}/message:review`;
    if (remote.projectId !== activeProjectId()) throw new Error("Сменился проект");
    const response = await authorizedFetch(path, {
      method: "POST", signal, checkContext, attemptTimeoutMs: 15_000,
      body: JSON.stringify(payload), redirect: "error", cache: "no-store",
    }, true, remote.projectId);
    if (!response.ok) return parseResponse<never>(response);
    if (response.status !== 200 || response.headers.get("x-agat-project-id") !== remote.projectId
        || response.headers.get("content-location") !== API_ROOT + path) {
      void response.body?.cancel().catch(() => {});
      throw new ApiError(response.status, "Не удалось проверить поручение");
    }
    return checkedDirectReview(remote, payload, await readPermissionBody(response, 32_768), checkContext);
  },
  invokeA2ARemote: ({ remoteId, request, reviewSha256, checkContext }: DirectReview, signal: AbortSignal) =>
    requestAction<A2AOutboundInvocationResponse>(`/a2a/remotes/${encodeURIComponent(remoteId)}/message:send`, {
      method: "POST", signal, checkContext, attemptTimeoutMs: 130_000,
      body: JSON.stringify({ request, reviewSha256 }),
    }, false),
  evals: (signal?: AbortSignal) => request<EvalSnapshot>("/evals", { signal }),
  evalExperiment: (experimentId: string, signal?: AbortSignal) =>
    request<GoldenEvalExperiment>(`/evals/experiments/${encodeURIComponent(experimentId)}`, { signal }),
  createPrompt: (payload: { name: string; description?: string; agentId?: string | null; content: string }) =>
    request<PromptRegistryEntry>("/evals/prompts", { method: "POST", body: JSON.stringify(payload) }),
  createPromptVersion: (promptId: string, payload: { content: string; changeNote?: string }) =>
    request<PromptRegistryEntry>(`/evals/prompts/${encodeURIComponent(promptId)}/versions`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  promotePrompt: (promptId: string, payload: { version: number; model: string | null; experimentId: string }) =>
    request<PromptRegistryEntry>(`/evals/prompts/${encodeURIComponent(promptId)}/promote`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  createEvalDataset: (payload: CreateGoldenDatasetRequest) =>
    request<GoldenDataset>("/evals/datasets", { method: "POST", body: JSON.stringify(payload) }),
  createEvalDatasetVersion: (datasetId: string, payload: CreateGoldenDatasetRequest) =>
    request<GoldenDataset>(`/evals/datasets/${encodeURIComponent(datasetId)}/versions`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  createEvalExperiment: (payload: CreateEvalExperimentRequest) =>
    request<GoldenEvalExperiment>("/evals/experiments", { method: "POST", body: JSON.stringify(payload) }),
  reviewEvalItem: (
    itemId: string,
    payload: { scores?: Record<string, number>; overallScore?: number; rationale: string },
  ) => request<GoldenEvalExperiment>(`/evals/items/${encodeURIComponent(itemId)}/reviews`, {
    method: "POST",
    body: JSON.stringify(payload),
  }),
  judgeEvalExperiment: (experimentId: string, model: string) =>
    request<GoldenEvalExperiment>(`/evals/experiments/${encodeURIComponent(experimentId)}/judge`, {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  knowledge: (signal?: AbortSignal) => request<KnowledgeSnapshot>("/knowledge", { signal, cache: "no-store" }),
  collectionDocuments: (id: string, view: "all" | "attention", cursor: string | undefined, signal: AbortSignal) => {
    const query = new URLSearchParams({view});
    if (cursor) query.set("cursor", cursor);
    return request<{ documents: KnowledgeDocument[]; nextCursor: string | null }>(
      `/knowledge/collections/${encodeURIComponent(id)}/documents?${query}`, {signal, cache: "no-store"});
  },
  sanitizeData: (payload: SanitizationRequest, signal?: AbortSignal) => request<SanitizationResult>("/data/sanitize", {
    method: "POST", body: JSON.stringify(payload), signal,
  }),
  createKnowledgeCollection: (payload: CreateKnowledgeCollectionRequest) =>
    request<KnowledgeCollection>("/knowledge/collections", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  ingestKnowledgeDocument: (collectionId: string, payload: IngestKnowledgeDocumentRequest) =>
    request<KnowledgeDocument>(`/knowledge/collections/${encodeURIComponent(collectionId)}/documents`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  uploadKnowledgeDocument: (collectionId: string, payload: UploadKnowledgeDocumentRequest) =>
    request<KnowledgeDocument & { upload: { disposition: "created" | "existing"; requestedName: string } }>(`/knowledge/collections/${encodeURIComponent(collectionId)}/documents/upload`, {
      method: "POST", body: JSON.stringify(payload),
    }),
  knowledgeDocument: (documentId: string, signal?: AbortSignal) =>
    request<KnowledgeDocumentPreview>(`/knowledge/documents/${encodeURIComponent(documentId)}`, { signal }),
  knowledgeDocumentFile: (documentId: string) => requestBlob(`/knowledge/documents/${encodeURIComponent(documentId)}/file`),
  reviewKnowledgeExtraction: (documentId: string, payload: { originalSha256: string; contentSha256: string; reportSha256: string;
    extractionRevision: string; decision: "use_extracted_text_only"; reason: string }) =>
    request<KnowledgeDocument>(`/knowledge/documents/${encodeURIComponent(documentId)}/review-extraction`, { method: "POST", body: JSON.stringify(payload) }),
  reindexKnowledgeDocument: (documentId: string) =>
    request<KnowledgeDocument>(`/knowledge/documents/${encodeURIComponent(documentId)}/reindex`, { method: "POST" }),
  runKnowledgeSources: (runId: string, signal?: AbortSignal) =>
    request<{ sources: KnowledgeSource[] }>(`/runs/${encodeURIComponent(runId)}/knowledge`, { signal }),
  deleteKnowledgeCollection: (collectionId: string) =>
    request<void>(`/knowledge/collections/${encodeURIComponent(collectionId)}`, { method: "DELETE" }),
  deleteKnowledgeDocument: (documentId: string) =>
    request<void>(`/knowledge/documents/${encodeURIComponent(documentId)}`, { method: "DELETE" }),
  previewReportFacts: (basis: ReportFactBasis, signal?: AbortSignal) =>
    request<ReportFactPreview>("/knowledge/memory/report-facts/preview", { method: "POST", body: JSON.stringify(basis), signal }),
  saveReportFact: (payload: ReportFactBasis & { claimId: string; ttlSeconds: number }) =>
    request<ReportFactReceipt>("/knowledge/memory/report-facts", { method: "POST", body: JSON.stringify(payload) }),
  saveMemory: (payload: SaveMemoryRequest) =>
    request<MemoryEntry>("/knowledge/memory", { method: "POST", body: JSON.stringify(payload) }),
  changeMemory: async (target: MemoryTarget, edit: MemoryEdit) => {
    const body = JSON.stringify(memoryCommand(target, edit));
    return readMemoryReceipt(await memoryRequest(target, "/changes", {method: "POST", body}), target, edit);
  },
  memoryHistory: async (target: MemoryTarget, signal: AbortSignal, before?: number) => {
    const path = "/history" + (before === undefined ? "" : "?before=" + before);
    return readHistoryPage(await memoryRequest(target, path, {signal}), target, before);
  },
  deleteMemory: async (target: MemoryTarget) => {
    await memoryRequest(target, "", {method: "DELETE"}, 204);
  },
  exportKnowledge: () => requestBlob("/knowledge/export"),
  createRun: (payload: CreateRunRequest, confirmation?: LaunchConfirmation) =>
    submitLaunch<{ id: string; status: string }>(null, payload, confirmation),
  getRun: (runId: string, signal?: AbortSignal) =>
    request<Run>(`/runs/${encodeURIComponent(runId)}`, { signal }),
  reconcileHttpAction: (runId: string, stageId: string, observation: ActionReconciliation, signal: AbortSignal) =>
    requestAction<{runId: string; stageId: string; receipt: unknown}>(`/http-actions/${encodeURIComponent(stageId)}/reconcile`, {
      method: "POST", body: JSON.stringify({...observation, runId}), signal, attemptTimeoutMs: 15_000,
    }).then(value => {
      if (value?.runId !== runId || value.stageId !== stageId) throw new Error("Не удалось проверить этап сверки");
      return checkedActionReceipt(value.receipt, observation);
    }),
  reconcileMcpCall: (runId: string, callId: string, observation: ActionReconciliation, signal: AbortSignal) =>
    requestAction<unknown>(`/mcp/tool-calls/${encodeURIComponent(callId)}/reconcile`, {
      method: "POST", body: JSON.stringify({...observation, runId}), signal, attemptTimeoutMs: 15_000,
    }).then(value => checkedActionReceipt(value, observation)),
  runHttpActions: (runId: string, before: string | null, signal: AbortSignal, promptForToken: boolean) =>
    requestAction<RunHttpPage>(`/runs/${encodeURIComponent(runId)}/http-actions${before ? "?before=" + encodeURIComponent(before) : ""}`, { signal, attemptTimeoutMs: 10_000 }, promptForToken)
      .then(page => {
        const invalid = new Error("Не удалось проверить список HTTP-запросов");
        if (!Array.isArray(page?.actions) || page.actions.length > 20) throw invalid;
        const seen = new Set<string>();
        for (const item of page.actions) {
          if (!item || typeof item.stageId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item.stageId)
              || seen.has(item.stageId) || item.stageId === before || !["http", "compensation"].includes(item.kind)
              || !Number.isSafeInteger(item.attempts) || item.attempts <= 0
              || (item.startedAt !== null && (typeof item.startedAt !== "string" || !Number.isFinite(Date.parse(item.startedAt))
                || new Date(item.startedAt).toISOString() !== item.startedAt))
              || !["executing", "retry_pending", "unknown", "response_received"].includes(item.outcome)) throw invalid;
          const undo = item.kind === "compensation";
          const validKey = undo ? /^agat-[a-f0-9]{64}-compensate$/ : /^agat-[a-f0-9]{64}$/;
          if ((item.method !== null && !(undo && item.method === "GET") && !["POST", "PUT", "PATCH", "DELETE"].includes(item.method))
              || (item.key !== null && (!item.method || typeof item.key !== "string" || !validKey.test(item.key)))) throw invalid;
          if (item.receipt !== null) item.receipt = checkedActionReceipt(item.receipt);
          seen.add(item.stageId);
        }
        if (page.nextBefore !== null && (page.actions.length !== 20 || page.nextBefore !== page.actions.at(-1)?.stageId)) throw invalid;
        return page;
      }),
  workspaceEvidence: (callId: string, signal: AbortSignal, checkContext: () => void) =>
    requestAction<unknown>("/mcp/tool-calls/" + encodeURIComponent(callId) + "/workspace-evidence",
      { headers: sessionReadHeaders(), signal, checkContext, attemptTimeoutMs: 15_000 }, false),
  runMcpActions: (runId: string, before: string | null, signal: AbortSignal, promptForToken: boolean) =>
    requestAction<RunMcpPage>(`/runs/${encodeURIComponent(runId)}/mcp-actions${before ? "?before=" + encodeURIComponent(before) : ""}`, { signal, attemptTimeoutMs: 10_000 }, promptForToken)
      .then(page => {
        const invalid = new Error("Не удалось проверить список внешних действий");
        if (!Array.isArray(page?.actions) || page.actions.length > 20) throw invalid;
        const seen = new Set<string>();
        for (const item of page.actions) {
          if (!item || typeof item.callId !== "string" || !item.callId || seen.has(item.callId)
              || typeof item.stageId !== "string" || !item.stageId || typeof item.publicName !== "string"
              || !item.publicName || typeof item.startedAt !== "string" || !Number.isFinite(Date.parse(item.startedAt))
              || !["executing", "unknown", "response_received"].includes(item.outcome)) throw invalid;
          seen.add(item.callId);
          if (item.receipt != null) checkedActionReceipt(item.receipt);
        }
        if (page.nextBefore !== null && (!page.nextBefore || page.nextBefore !== page.actions.at(-1)?.callId)) throw invalid;
        return page;
      }),
  runTrace: (runId: string, signal?: AbortSignal, promptForToken = true) =>
    request<RunTrace>(`/runs/${encodeURIComponent(runId)}/trace`, { signal }, promptForToken),
  replayRun: (runId: string, payload: ReplayRunRequest) =>
    request<ReplayRunResponse>(`/runs/${encodeURIComponent(runId)}/replay`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  cancelRun: (runId: string) =>
    request<void>(`/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),
  downloadArtifact: (artifactId: string, signal?: AbortSignal) =>
    requestBlob(`/artifacts/${encodeURIComponent(artifactId)}/download`, signal),
  runArtifacts: (runId: string, signal?: AbortSignal, promptForToken = true) => request<{ artifacts: import("../types").Artifact[] }>(`/runs/${encodeURIComponent(runId)}/artifacts`, { signal }, promptForToken),
  reportDecisions: (artifactId: string, beforeRevision: number | null = null, signal?: AbortSignal) =>
    request<ReportDecisionHistory>(`/artifacts/${encodeURIComponent(artifactId)}/decisions${beforeRevision === null ? "" : `?beforeRevision=${beforeRevision}`}`, { signal }),
  recordReportDecision: (artifactId: string, payload: RecordReportDecisionRequest) =>
    request<RecordReportDecisionResponse>(`/artifacts/${encodeURIComponent(artifactId)}/decisions`, { method: "POST", body: JSON.stringify(payload) }),
  reportReworkTask: (taskId: string, signal?: AbortSignal) => request<ReportReworkTask>(`/report-rework-tasks/${encodeURIComponent(taskId)}`, { signal }),
  prepareReportEvalCandidate: (artifactId: string, expectedSha256: string, expectedRevision: number, signal?: AbortSignal) =>
    request<ReportEvalCandidate>(`/artifacts/${encodeURIComponent(artifactId)}/eval-candidate`, { method: "POST", body: JSON.stringify({ expectedSha256, expectedRevision }), signal }),
  importReportEvalDataset: (artifactId: string, payload: ReportEvalImportRequest) =>
    request<ReportEvalImportReceipt>(`/artifacts/${encodeURIComponent(artifactId)}/eval-dataset`, { method: "POST", body: JSON.stringify(payload) }),
  exportArtifact: (artifactId: string, payload: { format: "docx" | "pdf"; expectedSha256: string; origin: string }, signal?: AbortSignal) =>
    request<{ artifact: import("../types").Artifact; created: boolean }>(`/artifacts/${encodeURIComponent(artifactId)}/export`, { method: "POST", body: JSON.stringify(payload), signal }),
  localWorkers: (signal?: AbortSignal) =>
    request<LocalWorkerLauncherSnapshot>("/local-workers", { signal }),
  launchLocalWorkers: (payload: LaunchLocalWorkersRequest) =>
    request<LocalWorkerPool>("/local-workers", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  startLocalWorkerPool: (poolId: string) =>
    request<LocalWorkerPool>(`/local-workers/${encodeURIComponent(poolId)}/start`, { method: "POST" }),
  stopLocalWorkerPool: (poolId: string) =>
    request<LocalWorkerPool>(`/local-workers/${encodeURIComponent(poolId)}/stop`, { method: "POST" }),
  deleteLocalWorkerPool: (poolId: string) =>
    request<LocalWorkerPool>(`/local-workers/${encodeURIComponent(poolId)}`, { method: "DELETE" }),
  transferPermission,
  connectionStatus: (kind: ConnectionKind, id:string, signal:AbortSignal) =>
    connectionRead<LocalStatus>(`/connections/${kind}/${encodeURIComponent(id)}/status`,signal,true),
  connectionUsage: (kind: ConnectionKind, id: string, section: UsageSection, after: string | undefined, signal: AbortSignal) => {
    const params = new URLSearchParams({section});
    if (after) params.set("after", after);
    return connectionRead<UsagePage>(`/connections/${kind}/${encodeURIComponent(id)}/usage?${params}`, signal, true);
  },
  connectionDirectory: (filter: ConnectionFilter, after: string | undefined, signal: AbortSignal) => {
    const params = new URLSearchParams();
    if (filter !== "all") params.set("kind", filter);
    if (after) params.set("after", after);
    return connectionRead<DirectoryPage>("/connections" + (params.size ? "?" + params : ""), signal);
  },
  modelRegistry: (signal?: AbortSignal, held = false, before?: string, checkContext?:()=>void) => {
    const params = new URLSearchParams();
    if (held) params.set("calls", "held");
    if (before) params.set("before", before);
    return requestAction<import("../types").ModelRegistry>("/model-connections" + (params.size ? "?" + params.toString() : ""),
      {headers:sessionReadHeaders(),signal,checkContext,attemptTimeoutMs:15_000}, !checkContext);
  },
  changeModelArchive: async (id: string, revision: number, change: import("../types").ModelArchiveChange, checkContext: () => void) => {
    checkContext();
    const path = "/model-connections/" + encodeURIComponent(id);
    const data = await requestAction<Record<string,unknown>>(change.restore ? path : path+"?revision="+revision, {
      method: change.restore ? "PATCH" : "DELETE", checkContext, attemptTimeoutMs:15_000,
      ...(change.restore && {body:JSON.stringify({revision,...change})}),
    }, false);
    checkContext();
    if (!data || data.id!==id || data.revision!==revision+1 || (change.restore
      ? data.reference!=="connection:"+id || data.enabled!==true || data.archive!==undefined || data.hasKey!==!!change.apiKey
      : data.archived!==true)) {
      throw new Error("Не удалось подтвердить состояние подключения");
    }
  },
  createOpenRouterConnection: async (payload:Record<string,unknown>,checkContext:()=>void) => {
    checkContext();
    try {
      const response=await authorizedFetch("/model-connections",{
        method:"POST",body:JSON.stringify(payload),redirect:"error",cache:"no-store",checkContext,attemptTimeoutMs:15_000,
      },false);
      checkContext();
      if (response.ok && (response.status!==201 || response.redirected || response.headers.has("content-range"))) return null;
      return await parseResponse<unknown>(response);
    } catch (error) {
      if (error instanceof ApiError && error.status>=400 && error.status<500) throw error;
      // A lost response can follow a commit. Reload without replaying the POST.
      return null;
    } finally { checkContext(); }
  },
  saveModelConnection: (payload: Record<string,unknown>, id?: string) =>
    request("/model-connections" + (id ? "/" + encodeURIComponent(id) : ""), {method:id ? "PATCH" : "POST", body:JSON.stringify(payload)}),
  settleModelCall: async (expected:ModelSettlement,checkContext:()=>void) => {
    checkContext();
    const data=await requestAction<unknown>("/model-calls/"+encodeURIComponent(expected.callId)+"/settlement",{
      method:"PUT",body:JSON.stringify(expected.body),checkContext,attemptTimeoutMs:15_000,
    },false);
    checkContext();
    return checkedSettlement(data,expected);
  },
  reviseModelTariff: async (id: string, patch: {revision:number} & Record<string,number>, checkContext:()=>void) => {
    checkContext();
    const current = await requestAction<Record<string,unknown>>("/model-connections/" + encodeURIComponent(id), {
      method:"PATCH", body:JSON.stringify(patch), checkContext, attemptTimeoutMs:15_000,
    }, false);
    checkContext();
    if (!current || current.id!==id || current.revision!==patch.revision+1
        || Object.entries(patch).some(([key,value])=>key!=="revision" && current[key]!==value)) {
      throw new Error("Изменение тарифа не подтверждено. Обновите журнал и сверьте версию.");
    }
  },
  catalogContext(signal:AbortSignal) {
    const check=connectionContext(signal);
    const local=localAuthEnabled(), oidc=oidcEnabled();
    const identity=()=>local ? csrfToken() : oidc ? null : window.localStorage.getItem(TOKEN_KEY);
    const initial=identity();
    return ()=>{
      check();
      if (local!==localAuthEnabled() || oidc!==oidcEnabled() || initial!==identity() || (local && !initial)) {
        throw new DOMException("Сменился сеанс","AbortError");
      }
    };
  },
  async catalogModels(target:CatalogTarget, signal:AbortSignal, checkContext:()=>void, routes=false) {
    checkContext();
    const project=activeProjectId();
    const path="/model-connections/"+encodeURIComponent(target.id)+"/catalog"+(routes ? "/endpoints" : "");
    if (routes && (target.provider!=="openrouter" || !target.upstream)) throw new Error("Проверьте код поставщика OpenRouter.");
    if (!Number.isSafeInteger(target.revision) || target.revision<1) throw new Error("Проверьте версию подключения.");
    const response=await authorizedFetch(path+"?revision="+target.revision, {
      method:"POST", signal, checkContext, attemptTimeoutMs:20_000, redirect:"error", cache:"no-store",
    },false,project);
    if (!response.ok) {
      if (response.status===403) {
        const failure=await readPermissionBody(response,4096).catch(()=>null);
        checkContext();
        if (failure && typeof failure==="object" && "code" in failure && failure.code==="MODEL_TRANSFER_POLICY") {
          throw new ApiError(403,"Передача данных внешним моделям запрещена в этом проекте.",null,"MODEL_TRANSFER_POLICY");
        }
        throw new ApiError(403,"Нет доступа к проверке подключения.");
      }
      if (response.status===401) {
        void response.body?.cancel().catch(()=>{});
        throw new ApiError(401,"Нет доступа к проверке подключения.");
      }
      return parseResponse<never>(response);
    }
    const read=routes ? readProviderCatalog : readModelCatalog;
    const result=await read(response,API_ROOT+path,project,target);
    checkContext();
    return result;
  },
  modelLimits: async ({budgetRevision:revision,budgetMicros,runMicros}:import("../types").ModelBudget,checkContext:()=>void) => {
    const saved=await requestAction<import("../types").ModelBudget>("/model-budgets", {
      method:"PUT",body:JSON.stringify({revision,budgetMicros,runMicros}),checkContext,attemptTimeoutMs:15_000,
    },false);
    checkContext();
    if (!saved || saved.budgetMicros!==budgetMicros || saved.runMicros!==runMicros || saved.budgetRevision!==revision+1) {
      throw new Error("Не удалось подтвердить лимиты проекта");
    }
  },
  checkAgentModel: async (project: string, draft: AgentDraft, connection: import("../types").ModelConnection,
    signal: AbortSignal, checkContext: () => void) => {
    const response = await authorizedFetch("/agents/model-check",{
      method:"POST",body:JSON.stringify(draft),signal,checkContext,attemptTimeoutMs:15_000,redirect:"error",cache:"no-store",
    },true,project);
    if (!response.ok) return parseResponse<never>(response);
    if (response.status !== 200) throw new Error("Не удалось получить результат проверки.");
    const preview = await verifyAgentPreview(await readPermissionBody(response,16_384),project,draft,connection);
    checkContext();
    return preview;
  },
  createCheckedAgent: async (project: string, checked: CheckedAgent, checkContext: () => void) => {
    const response = await authorizedFetch("/agents/checked",{
      method:"POST",body:JSON.stringify(checked),checkContext,attemptTimeoutMs:15_000,redirect:"error",cache:"no-store",
    },false,project);
    if (!response.ok) return parseResponse<never>(response);
    if (response.status !== 201 ||
        !confirmAgentCreated(await readPermissionBody(response,131_072).catch(()=>null),checked.draft)) {
      throw new Error("Не удалось подтвердить сохранение. Проверьте список агентов перед повтором.");
    }
    checkContext();
  },
  createAgent: (payload: CreateAgentRequest) =>
    request<Agent>("/agents", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateAgent: (agentId: string, payload: CreateAgentRequest) =>
    request<Agent>(`/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  credentials: async (signal?: AbortSignal, interactive = false) => {
    const checkContext = connectionContext(signal);
    if (localAuthEnabled() && !csrfToken()) throw new ApiError(401, "Нет активного сеанса.");
    const response = await authorizedFetch("/credentials", {
      signal, headers: sessionReadHeaders(), checkContext, cache: "no-store", redirect: "error", attemptTimeoutMs: 15_000,
    }, interactive);
    const result = await credentialResponse<{ credentials: CredentialSummary[] }>(response);
    checkContext();
    if (response.status !== 200 || response.headers.has("content-range") || !Array.isArray(result?.credentials)) {
      throw new Error("Не удалось подтвердить список реквизитов.");
    }
    return result;
  },
  createCredential: (payload: CreateCredentialRequest, signal: AbortSignal) =>
    saveCredential("/credentials", payload, signal),
  updateCredential: (credentialId: string, payload: UpdatedCredential, signal: AbortSignal) =>
    saveCredential(`/credentials/${encodeURIComponent(credentialId)}`, payload, signal, credentialId),
  deleteCredential: async (credential: CredentialSummary, signal: AbortSignal) => {
    const checkContext = connectionContext(signal);
    const query = new URLSearchParams({
      expectedUpdatedAt: credential.updatedAt, expectedInvalidScope: String(!!credential.invalidScope),
    });
    const response = await authorizedFetch(`/credentials/${encodeURIComponent(credential.id)}?${query}`, {
      method: "DELETE", signal, checkContext, redirect: "error", attemptTimeoutMs: 15_000,
    }, false);
    await credentialResponse<void>(response);
    checkContext();
    if (response.status !== 204) throw new Error("Не удалось подтвердить удаление реквизитов.");
  },
  remoteWipeNode: (nodeId: string, reason: string) =>
    request<EdgeControlCommand>(`/nodes/${encodeURIComponent(nodeId)}/remote-wipe`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  createMcpServer: (payload: SaveMcpServerRequest) =>
    request<McpServer>("/mcp/servers", { method: "POST", body: JSON.stringify(payload) }),
  updateMcpServer: (serverId: string, payload: Partial<SaveMcpServerRequest>) =>
    request<McpServer>(`/mcp/servers/${encodeURIComponent(serverId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteMcpServer: (serverId: string, revision?: string) => {
    const query = revision === undefined ? "" : "?expectedRemovalRevision=" + encodeURIComponent(revision);
    return request<void>(`/mcp/servers/${encodeURIComponent(serverId)}${query}`, { method: "DELETE" });
  },
  syncMcpServer: (serverId: string, expected: {expectedSettingsRevision:string} &
    ({expectedPolicyRevision:number} | {expectedTransport:"stdio"})) =>
    request<McpServer>(`/mcp/servers/${encodeURIComponent(serverId)}/sync`, {
      method:"POST", body:JSON.stringify(expected),
    }),
  setMcpToolPolicy: (serverId: string, toolName: string, policy: McpToolPolicy) =>
    request<McpServer>(`/mcp/servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}`, {
      method: "PATCH",
      body: JSON.stringify({ policy }),
    }),
  decideMcpToolCall: (callId: string, decision: ApprovalDecisionInput) =>
    request<{status: McpToolCallStatus}>(`/mcp/tool-calls/${encodeURIComponent(callId)}/decision`, {
      method: "POST",
      body: JSON.stringify(decision),
    }),
  previewMcpPolicy: (document: McpPolicyDocument) =>
    request<McpPolicyPreview>("/mcp/policy/preview", {
      method: "POST",
      body: JSON.stringify({ document }),
    }),
  activateMcpPolicy: (document: McpPolicyDocument, baseSha256: string) =>
    request<McpPolicySnapshot>("/mcp/policy", {
      method: "PUT",
      body: JSON.stringify({ document, baseSha256 }),
    }),
  setMcpEmergencyDeny: async (enabled: boolean, reason: string, expectedRevision?: string) => {
    try {
      // Older replicas ignore expectedRevision on the original endpoint.
      return await requestAction<McpEmergencyDenyState>(enabled ? "/mcp/emergency-deny" : "/mcp/emergency-deny/release", {
        method: "PUT",
        body: JSON.stringify({ enabled, reason, expectedRevision }),
      }, false);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && !oidcEnabled() && !localAuthEnabled()) {
        window.localStorage.removeItem(TOKEN_KEY);
        // A different administrator must see the current state and confirm independently.
        if (await requestAdminToken()) throw new ApiError(401, "Проверьте состояние запрета и подтвердите команду заново.");
      }
      throw error;
    }
  },
  processTemplates: () => request<ProcessTemplateCatalog>("/process-templates"),
  startReportTask: (processId: string, input: ReportTaskInput) =>
    request<ReportTaskReceipt>(`/processes/${encodeURIComponent(processId)}/report-tasks`, { method: "POST", body: JSON.stringify(input) }),
  reportTaskReceipt: (processId: string, requestId: string, signal?: AbortSignal) =>
    request<{ receipt: ReportTaskReceipt | null }>(`/processes/${encodeURIComponent(processId)}/report-tasks/requests/${encodeURIComponent(requestId)}`, { signal, cache: "no-store" }),
  reportTaskMetrics: (processId: string, signal?: AbortSignal) =>
    request<ReportTaskMetrics>(`/processes/${encodeURIComponent(processId)}/report-tasks`, { signal, cache: "no-store" }),
  reportUsageStart: (requestId: string, manifestSha256: string, entryPoint: "pack" | "process", signal: AbortSignal) =>
    request<{ recorded: boolean }>("/process-packs/internal-report/usage/start",
      { method: "POST", signal, body: JSON.stringify({ requestId, manifestSha256, entryPoint }) }, false),
  reportUsageOpen: (artifactId: string, signal: AbortSignal) =>
    request<{ recorded: boolean }>("/process-packs/internal-report/usage/open",
      { method: "POST", signal, body: JSON.stringify({ artifactId }) }, false),
  reportUsage: async (filters: URLSearchParams, signal: AbortSignal) => {
    const response = await authorizedFetch("/process-packs/internal-report/usage?" + filters,
      { signal, cache: "no-store", redirect: "error" });
    if (response.ok && (response.status !== 200 || response.redirected || response.headers.has("content-range"))) {
      throw new Error("Неполный ответ с показателями. Повторите расчёт.");
    }
    return parseResponse<import("../reportUsage").UsageSummary>(response);
  },
  processPacks: (signal?: AbortSignal) => request<ProcessPackCatalog>("/process-packs", { signal }),
  processPackHistory: (id: string, signal?: AbortSignal) => request<{ history: ProcessPackHistoryEntry[]; activeInstallation: ProcessPackInstallation | null }>(`/process-packs/${encodeURIComponent(id)}/history`, { signal }),
  previewProcessPack: (id: string, input: ProcessPackInput, signal?: AbortSignal) => request<ProcessPackPreview>(`/process-packs/${encodeURIComponent(id)}/preflight`, { method: "POST", body: JSON.stringify(input), signal }),
  installProcessPack: (id: string, input: ProcessPackInput) => request<ProcessPackPreview>(`/process-packs/${encodeURIComponent(id)}/install`, { method: "POST", body: JSON.stringify(input) }),
  activateProcessPack: (id: string, input: ProcessPackActivation) => request<ProcessPackPreview>(`/process-packs/${encodeURIComponent(id)}/activate`, { method: "POST", body: JSON.stringify(input) }),
  createProcess: (payload: CreateProcessRequest) =>
    request<ProcessDefinition>("/processes", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getProcess: (processId: string) => requestProcessDraft(processId, "GET"),
  updateProcess: (processId: string, payload: UpdateProcessRequest) => requestProcessDraft(processId, "PATCH", payload),
  publishProcess: (processId: string, expectedDraftRevision: string) => requestProcessDraft(processId, "POST", { expectedDraftRevision }),
  processVersion: (processId: string, version: number | "draft") =>
    request<ProcessVersionDocument>(`/processes/${encodeURIComponent(processId)}/versions/${encodeURIComponent(String(version))}`),
  diffProcessVersions: (processId: string, from: number | "draft", to: number | "draft") =>
    request<ProcessVersionDiff>(`/processes/${encodeURIComponent(processId)}/diff?from=${encodeURIComponent(String(from))}&to=${encodeURIComponent(String(to))}`),
  exportProcessBpmn: (processId: string, version: number | "draft") =>
    requestBlob(`/processes/${encodeURIComponent(processId)}/export/bpmn?version=${encodeURIComponent(String(version))}`),
  importProcessBpmn: async (content: string, options: { name?: string; description?: string; isTemplate?: boolean } = {}) => {
    const query = new URLSearchParams();
    if (options.name) query.set("name", options.name);
    if (options.description) query.set("description", options.description);
    if (options.isTemplate) query.set("template", "true");
    const response = await authorizedFetch(`/processes/import/bpmn${query.size ? `?${query}` : ""}`, {
      method: "POST",
      headers: { "content-type": "application/bpmn+xml" },
      body: content,
    });
    return parseResponse<ProcessDefinition>(response);
  },
  processSchedule: (processId: string) =>
    request<ProcessSchedule>(`/processes/${encodeURIComponent(processId)}/schedule`, { attemptTimeoutMs: 10_000 }),
  saveProcessSchedule: (processId: string, payload: SaveProcessScheduleRequest & {expectedEditVersion: string | null}) =>
    request<ProcessSchedule>(`/processes/${encodeURIComponent(processId)}/schedule`, {
      method: "PUT", attemptTimeoutMs: 20_000,
      body: JSON.stringify(payload),
    }),
  deleteProcessSchedule: (processId: string) =>
    request<void>(`/processes/${encodeURIComponent(processId)}/schedule`, { method: "DELETE" }),
  triggerProcessSchedule: (processId: string) =>
    request<ProcessSchedule>(`/processes/${encodeURIComponent(processId)}/schedule/trigger`, { method: "POST" }),
  processWebhooks: (processId: string) =>
    request<{ webhooks: ProcessWebhook[] }>(`/processes/${encodeURIComponent(processId)}/webhooks`, { attemptTimeoutMs: 10_000 }),
  webhookTargets: () =>
    request<{webhooks: Array<Pick<ProcessWebhook, "id" | "name">>}>("/process-webhooks", {attemptTimeoutMs: 10_000}),
  processWebhookReceipt: (id: string, key: string) =>
    request<ProcessWebhookReceipt>(`/process-webhooks/${encodeURIComponent(id)}/receipt`, {
      headers: {"Idempotency-Key": key}, attemptTimeoutMs: 10_000, cache: "no-store",
    }),
  createProcessWebhook: (
    processId: string,
    payload: { name: string; kind: "start" | "signal"; signalName?: string; defaultInput?: string },
  ) => request<ProcessWebhookSecret>(`/processes/${encodeURIComponent(processId)}/webhooks`, {
    method: "POST",
    body: JSON.stringify(payload),
  }),
  rotateProcessWebhook: (webhookId: string) =>
    request<ProcessWebhookSecret>(`/process-webhooks/${encodeURIComponent(webhookId)}/rotate`, { method: "POST" }),
  deleteProcessWebhook: (webhookId: string) =>
    request<void>(`/process-webhooks/${encodeURIComponent(webhookId)}`, { method: "DELETE" }),
  deliverProcessSignal: (
    processId: string,
    signalName: string,
    payload: { instanceId?: string; correlationKey?: string; payload?: unknown },
  ) => request<{ delivered: boolean; instanceIds: string[] }>(
    `/processes/${encodeURIComponent(processId)}/signals/${encodeURIComponent(signalName)}`,
    { method: "POST", body: JSON.stringify(payload) },
  ),
  startProcess: (processId: string, payload: StartProcessRequest, confirmation?: LaunchConfirmation) =>
    submitLaunch<ProcessInstance>(processId, payload, confirmation),
  testProcessNode: (processId: string, node: ProcessGraphNode, input: string) =>
    request<TestProcessNodeResult>(`/processes/${encodeURIComponent(processId)}/test-node`, {
      method: "POST",
      body: JSON.stringify({ node, input }),
    }),
  processIntent: async (target: IntentTarget, signal: AbortSignal, prompt = false) => {
    const response = await processIntentResponse(target, "", signal, prompt);
    return readIntentView(response.value, target);
  },
  sendProcessIntent: async (target: IntentTarget, command: IntentCommand, signal: AbortSignal) => {
    const response = await processIntentResponse(target, "/commands", signal, true, command);
    return readCommandReceipt(response.value, command, response.status);
  },
  processIntentReceipt: async (target: IntentTarget, command: IntentCommand, signal: AbortSignal) => {
    const response = await processIntentResponse(target, "/commands/" + encodeURIComponent(command.commandId), signal, false);
    return readCommandReceipt(response.value, command);
  },
  cancelProcessInstance: (instanceId: string) =>
    request<void>(`/process-instances/${encodeURIComponent(instanceId)}/cancel`, {
      method: "POST",
    }),
  replayProcessInstance: (instanceId: string, mode: "safe" | "live") =>
    request<ProcessInstance>(`/process-instances/${encodeURIComponent(instanceId)}/replay`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  setScheduler: (mode: SchedulerMode) =>
    request<{ mode: SchedulerMode }>("/settings/scheduler", {
      method: "PATCH",
      body: JSON.stringify({ mode }),
    }),
  dataPolicySettings: () => request<{ enabled: boolean }>("/settings/data-policy"),
  setDataPolicySettings: (enabled: boolean) => request<{ enabled: boolean }>("/settings/data-policy", { method: "PUT", body: JSON.stringify({ enabled }) }),
  setModelDataPolicy: (nodeId: string, input: { model: string; endpoint: string; zone: string; allowedCategories: string[] }) =>
    request(`/nodes/${encodeURIComponent(nodeId)}/model-data-policy`, { method: "PUT", body: JSON.stringify(input) }),
  protectKnowledgeCollection: (id: string) => request(`/knowledge/collections/${encodeURIComponent(id)}/data-protection`, { method: "PUT" }),
  setDocumentPublication: (id: string, isPublic: boolean, revisionSha256?: string) =>
    request(`/knowledge/documents/${encodeURIComponent(id)}/publication`, {
      method: "PUT", body: JSON.stringify({ isPublic, revisionSha256: isPublic ? revisionSha256 : undefined }),
    }),
  setModelRouter: (policy: Partial<ModelRouterPolicy>) =>
    request<ModelRouterPolicy>("/settings/model-router", {
      method: "PATCH",
      body: JSON.stringify(policy),
    }),
  approvalHistory: async (projectId: string, query: URLSearchParams, signal: AbortSignal) => {
    const response = await authorizedFetch(`/approvals/history?${query}`, { signal }, true, projectId);
    return parseResponse<ApprovalHistoryPage>(response);
  },
  reviewModelStage: async (project: string, stage: StageApproval, formData: ApprovalDecisionInput["formData"], signal: AbortSignal) => {
    const path = `/approvals/${encodeURIComponent(stage.stageId)}/model-review`;
    const checkContext = connectionContext(signal);
    if (activeProjectId() !== project || !stage.modelReviewRequired) throw new Error("Условия решения изменились");
    const response = await authorizedFetch(path, {
      method:"POST", signal, checkContext, attemptTimeoutMs:15_000,
      body:JSON.stringify({formData}), redirect:"error", cache:"no-store",
    }, true, project);
    if (!response.ok) return parseResponse<never>(response);
    if (response.status !== 200 || response.headers.get("x-agat-project-id") !== project
        || response.headers.get("content-location") !== API_ROOT + path) {
      void response.body?.cancel().catch(() => {});
      throw new ApiError(response.status,"Не удалось проверить передачу");
    }
    return checkedModelReview(await readPermissionBody(response,8_388_608),project,stage,checkContext);
  },
  decideApproval: async (stageId: string, decision: ApprovalDecisionInput) => {
    const path = `/approvals/${encodeURIComponent(stageId)}`;
    const { modelConfirmation, ...input } = decision;
    if (!modelConfirmation) return request<void>(path, {method:"POST",body:JSON.stringify(input)});
    const {projectId,checkContext,reviewSha256} = modelConfirmation;
    checkContext();
    if (activeProjectId() !== projectId || modelConfirmation.stageId !== stageId || decision.decision !== "approve")
      throw new Error("Условия решения изменились");
    const response = await authorizedFetch(path, {
      // SSE can close the preview before the server replies. Check the preview
      // through dispatch, then wait for the receipt in the same project/session.
      method:"POST",beforeFetch:checkContext,checkContext:connectionContext(),
      attemptTimeoutMs:30_000,redirect:"error",cache:"no-store",
      body:JSON.stringify({request:input,modelReviewSha256:reviewSha256}),
    }, false, projectId);
    if (!response.ok) return parseResponse<never>(response);
    if (response.status !== 204 || response.redirected || response.headers.has("content-range"))
      throw new ApiError(response.status,"Сверьте состояние согласования");
  },
};

export function subscribeToEvents(onEvent: () => void): () => void {
  const controller = new AbortController();
  let reconnectTimer: number | null = null;

  async function connect() {
    try {
      const response = await authorizedFetch("/events", { signal: controller.signal }, false);
      if (!response.ok || !response.body) throw new Error(`Events HTTP ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const message = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (message.split("\n").some((line) => line.startsWith("data:"))) onEvent();
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      console.warn("Поток событий АГАТ временно недоступен", error);
    }
    if (!controller.signal.aborted) reconnectTimer = window.setTimeout(() => void connect(), 2_000);
  }

  void connect();
  return () => {
    controller.abort();
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  };
}
