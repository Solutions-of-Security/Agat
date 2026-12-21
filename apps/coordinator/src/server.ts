import { MemoryConflict, memoryWriter } from "./memory-lifecycle.js";
import { historyCursor } from "./memory-history.js";
import { InvalidIntentCommand } from "./process-intent.js";
import { IntentJournalConflict } from "./process-intent-journal.js";
import { CheckpointConflict, checkpointCapability } from "./stage-checkpoints.js";
import { parseStrictJson } from "./strict-json.js";
import { isWorkerContextLimit } from "./context-limits.js";
import { ChatError, ChatService } from "./chat-service.js";
import { telegramNumbers } from "./chat-transport.js";
import type { NumberMode } from "./strict-json.js";
import fs from "node:fs";
import { createHash } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ADMIN_ROLES, APPROVE_ROLES, DESIGN_ROLES, EXECUTE_ROLES, EXPORT_ROLES, READ_ROLES, hasAllowedRole } from "./access-policy.js";
import { availableOperations, invocationOpenApi } from "./operations.js";
import { DataPolicyTargetNotFound, DocumentPublicationConflict } from "./data-policy-store.js";
import { getProcessTemplateCatalog } from "./process-catalog.js";
import { prepareProcessFormFiles, prepareProcessStartInput, validateProcessStartInput, PROCESS_INPUT_JSON_LIMIT_BYTES, type StartProcessFileInput } from "./process-input-files.js";
import { fileSanitizationNode, preparePreservedFileStart, type PreparedSanitizationFiles } from "./preserved-file-output.js";
import { sanitizeDataIsolated, DataSanitizationError } from "./data-sanitization-service.js";
import { scheduleDelivery, scheduleEvidence, scenarioTrigger, ScenarioPreflightError, type ScenarioPreflightContext, type ScenarioPreflightInput } from "./scenario-preflight.js";
import { authenticationMode, deploymentPreflight, deploymentSnapshot } from "./deployment.js";
import { ChannelBindingConflict, LocalIdentityProvider, localIdentitiesExist } from "./local-identities.js";
import { enterLocalIdentity, withLocalIdentityScope } from "./local-identity-context.js";
import type { CreateLocalPrincipal, IssueLocalCredential, ChannelBinding } from "./local-identity-contract.js";
import { getInternalReportPack, getProcessPackReleases, isDocumentReportPack, type ProcessPackInput, type ProcessPackActivation } from "./process-packs.js";
import type { KnowledgeExtractionReviewInput } from "./knowledge-extraction.js";
import { KnowledgeParserBusyError } from "./knowledge-files.js";
import { BusinessReportOfficeError, normalizeOfficeOrigin } from "./business-report-office-document.js";
import { holdReportLocks } from "./report-service-lock.js";
import { readReportMetrics, readReportReceipt, startReportTask } from "./business-report-pilot.js";
import { observeReportOpen, observeReportStart, readUsageMetrics, reportBlocked, reportExampleAllowed, reportOpeningEnabled, reportPackUsage, reportUsageEnabled } from "./product-usage-store.js";
import { decidePackRelease, decisionReaders, decisionRoles, packDecisions, publishedPack } from "./process-pack-decisions.js";
import { lastPackEventId, releaseActions } from "./process-pack-journal.js";
import { BusinessReportDecisionError, normalizeDecisionHistoryCursor } from "./business-report-decisions.js";
import { BusinessReportEvalError } from "./business-report-eval.js";

import {
  loadConfig,
  knowledgeSearchPoolAllocation,
  validateTemporalCoordinatorConfig,
  type CoordinatorConfig,
} from "./config.js";
import {
  ApprovalConflict,
  approvalDecisionAuditData,
  parseApprovalDecision,
  type ParsedApprovalDecision,
} from "./approval-decisions.js";
import {
  AuthenticationError,
  authenticateLegacyRequest,
  tokenEquals,
  hasGlobalProjectAccess,
  hasInstallationAdminAccess,
  OidcVerifier,
  selectProject,
  type AgatRole,
  type AuthContext,
} from "./auth.js";
import { AgatStore, McpCallConflict, McpSettingsConflict, ProcessDraftConflict, ScheduledStartConflictError, ScheduledStartCancelledError, type StoreOptions } from "./database.js";
import { validateProcessFormData } from "./process-forms.js";
import type { ProcessApprovalForm } from "./types.js";
import { enterPostgresTenantScope, runWithPostgresSystemScope } from "./postgres-database.js";
import {
  createLocalWorkerLauncher,
  type LocalWorkerLauncher,
  WorkerLauncherError,
} from "./local-workers.js";
import {
  createDatabaseProcessRuntime,
  createProcessRuntime,
  normalizeProcessScheduleInput,
  ScheduleUpdateConflictError,
  type ProcessRuntime,
  type ProcessRuntimeSnapshot,
  type ProcessScheduleSnapshot,
} from "./process-runtime.js";
import { bearerToken, tokensEqual } from "./security.js";
import { KnowledgeSearchExecutor, KnowledgeSearchExecutorError, type KnowledgeSearchService } from "./knowledge-search-executor.js";
import { CoordinatorTelemetry } from "./telemetry.js";
import { ModelRevisionConflict } from "./model-connections.js";
import { checkTransferRevision, projectPolicy, requireTransfer, setProjectPolicy, TransferPolicyError } from "./project-transfer-policy.js";
import { ModelJournalCursorError } from "./model-journal.js";
import { parseModelJournalQuery } from "./model-journal-query.js";
import { McpStartLimitExceeded } from "./mcp-start-limit.js";
import { A2AOutboundConflict, CredentialRevisionConflict, McpEmergencyConflict } from "./database.js";
import { DirectMessageError, reviewDirectMessage } from "./a2a-message-review.js";
import { connectionPage, connectionQuery, connectionTarget, connectionUsage, connectionUsageQuery } from "./connection-registry.js";
import { connectionStatus } from "./connection-status.js";
import { reconcileModelCall, ModelReconciliationError } from "./model-reconciliation.js";
import { runServerModel } from "./model-executor.js";
import { McpGateway } from "./mcp.js";
import { isManagedStdio, managedTools } from "./managed-stdio.js";
import { providerCredentialsKey } from "./credentials.js";
import { createSandboxExecutor } from "./sandbox.js";
import { evaluateSiemResponse } from "./siem-export.js";
import {
  createEdgeAttestationVerifier,
  EdgeAttestationError,
  type EdgeAttestationVerifier,
} from "./edge-attestation.js";
import { supportsDraft } from "./a2a-agent.js";
import {
  A2A_MEDIA_TYPE,
  A2A_PROTOCOL_VERSION,
  A2AProtocolError,
  a2aErrorBody,
  buildA2AAgentCard,
  isA2ASettledState,
  normalizeA2APublicBaseUrl,
  normalizeA2APushNotificationConfig,
  normalizeA2ASendMessageRequest,
  validateA2AOutboundResponse,
  validateA2AContentType,
  validateA2AProtocolVersion,
} from "./a2a.js";
import {
  A2ATransportError,
  discoverA2ARemote,
  invokeA2ARemote,
  sendA2APush,
  validateA2AOutboundTarget,
  type A2AOutboundPolicy,
} from "./a2a-transport.js";
import type {
  A2AEndpointConnection,
  A2ASendMessageRequest,
  A2ATaskState,
  A2AOutboundInvocationInput,
  CreateA2AEndpointInput,
  CreateA2ARemoteInput,
  CreateAgentInput,
  CreateCredentialInput,
  UpdateCredentialInput,
  CreateEvalDatasetInput,
  CreateEvalDatasetVersionInput,
  CreateEvalExperimentInput,
  EdgeEnrollmentChallengeInput,
  EdgeWipeAcknowledgement,
  EdgeWorkerRegistration,
  CreateKnowledgeCollectionInput,
  CreatePromptInput,
  CreatePromptVersionInput,
  CreateProcessInput,
  CreateProcessWebhookInput,
  CreateProjectInput,
  CreateRunInput,
  CreateMcpServerInput,
  LaunchLocalWorkersInput,
  IngestKnowledgeDocumentInput,
  UploadKnowledgeDocumentInput,
  KnowledgeEmbeddingResult,
  KnowledgeSearchRequest,
  HumanEvalReviewInput,
  JudgeEvalExperimentInput,
  ModelRouterPolicy,
  ProjectFleetPolicyInput,
  RegisterWorkerReleaseInput,
  ReplayRunInput,
  ReplayProcessInstanceInput,
  PromotePromptInput,
  SchedulerMode,
  SaveMemoryInput,
  McpToolPolicy,
  StartProcessInput,
  DeliverProcessWebhookInput,
  TestProcessNodeInput,
  UpdateProcessInput,
  UpdateMcpServerInput,
  UpdateA2AEndpointInput,
  UpdateA2ARemoteInput,
  WorkerCapabilities,
  WorkerArtifactInput,
  WorkerExecutionMetrics,
  WorkerMetrics,
  WorkerRegistration,
  WorkerRuntimeAttestationChallengeInput,
  WorkerRuntimeAttestationEnvelope,
  WorkerRolloutInput,
} from "./types.js";

const JSON_LIMIT_BYTES = 1_048_576;
const A2A_JSON_LIMIT_BYTES = 24_000_000;
const KNOWLEDGE_JSON_LIMIT_BYTES = 8_388_608;
const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const channelBindingId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function bindingQuery(params: URLSearchParams, list: boolean) {
  if (!params.size) return undefined;
  const installationId = params.get("telegram");
  const after = params.get("after");
  if (!installationId || !/^[1-9]\d{0,19}$/.test(installationId)
    || (after !== null && (!list || !channelBindingId.test(after)))
    || params.size !== (after === null ? 1 : 2)) {
    throw new HttpError(400, "Укажите идентификатор бота и при чтении списка необязательный курсор after");
  }
  return { installationId, after: after ?? "" };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function a2aJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": `${A2A_MEDIA_TYPE}; charset=utf-8`,
    "cache-control": "no-store",
    "a2a-version": A2A_PROTOCOL_VERSION,
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function noContent(response: ServerResponse): void {
  response.writeHead(204);
  response.end();
}

function xml(response: ServerResponse, status: number, body: string, filename?: string): void {
  response.writeHead(status, {
    "content-type": "application/xml; charset=utf-8",
    "cache-control": "no-store",
    ...(filename ? { "content-disposition": attachmentDisposition(filename) } : {}),
  });
  response.end(body);
}

function attachmentDisposition(filename: string): string {
  const fallback = filename
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]+/g, "-")
    .replace(/["\\]/g, "-")
    .slice(0, 120) || "artifact";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const requestAuthorizationGuards = new WeakMap<IncomingMessage, () => void>();
async function readJson<T>(request: IncomingMessage, limitBytes = JSON_LIMIT_BYTES, strict: boolean | NumberMode = false): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limitBytes) throw new HttpError(413, "Тело запроса слишком большое");
    chunks.push(buffer);
  }
  requestAuthorizationGuards.get(request)?.();
  if (chunks.length === 0) return {} as T;
  try {
    const body = Buffer.concat(chunks);
    return (strict ? parseStrictJson(body, strict === true ? undefined : strict) : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))) as T;
  } catch {
    throw new HttpError(400, "Некорректный JSON");
  }
}

async function readText(request: IncomingMessage, limitBytes = JSON_LIMIT_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limitBytes) throw new HttpError(413, "Тело запроса слишком большое");
    chunks.push(buffer);
  }
  requestAuthorizationGuards.get(request)?.();
  return Buffer.concat(chunks).toString("utf8");
}

async function readA2AJson(request: IncomingMessage): Promise<unknown> {
  try {
    return await readJson<unknown>(request, A2A_JSON_LIMIT_BYTES);
  } catch (error) {
    if (error instanceof HttpError) {
      throw new A2AProtocolError(
        error.status,
        error.status === 413 ? "RESOURCE_EXHAUSTED" : "INVALID_ARGUMENT",
        error.status === 413 ? "REQUEST_TOO_LARGE" : "INVALID_REQUEST",
        error.message,
      );
    }
    throw error;
  }
}

function setSecurityHeaders(response: ServerResponse, config: CoordinatorConfig): void {
  const connectSources = ["'self'"];
  if (authenticationMode(config) === "oidc" && config.oidcIssuer) {
    try {
      const issuer = new URL(config.oidcIssuer);
      if (issuer.protocol === "http:" || issuer.protocol === "https:") connectSources.push(issuer.origin);
    } catch {
      // Invalid issuer configuration is reported by the OIDC verifier. Keep CSP closed here.
    }
  }
  response.setHeader("content-security-policy", `default-src 'self'; connect-src ${connectSources.join(" ")}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'`);
  response.setHeader("cross-origin-resource-policy", "same-origin");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
}

function setCors(request: IncomingMessage, response: ServerResponse, config: CoordinatorConfig): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  const host = request.headers.host;
  const sameOrigin = Boolean(host) && (origin === `http://${host}` || origin === `https://${host}`);
  const allowed = sameOrigin || config.allowedOrigins.includes(origin) || config.allowedOrigins.includes("*");
  if (!allowed) return false;
  response.setHeader("access-control-allow-origin", origin);
  response.setHeader("vary", "Origin");
  response.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type, authorization, idempotency-key, x-agat-admin-token, x-agat-project-id, x-agat-csrf-token, a2a-version, a2a-extensions, traceparent");
  return true;
}

async function authorize(
  request: IncomingMessage,
  config: CoordinatorConfig,
  verifier: OidcVerifier | LocalIdentityProvider | null,
  allowedRoles: readonly AgatRole[],
  requireLegacyAdmin: boolean,
  allowProjectFallback = false,
): Promise<AuthContext & { projectId: string }> {
  let context: AuthContext;
  const mode = authenticationMode(config);
  if (mode === "local") {
    if (!(verifier instanceof LocalIdentityProvider) || !verifier.available) throw new HttpError(503, "Локальный вход недоступен; fallback запрещён");
    context = verifier.authenticate(request);
    verifier.authorizeOperation(request, context, allowedRoles);
    enterLocalIdentity(context);
  } else if (mode === "oidc") {
    const token = bearerToken(request.headers.authorization);
    if (!token || !verifier) throw new AuthenticationError(401, "Нужен OIDC access token");
    context = await verifier.verify(token);
    if (!hasAllowedRole(context.roles, allowedRoles)) {
      throw new AuthenticationError(403, "Недостаточно прав для операции");
    }
  } else {
    context = authenticateLegacyRequest({ adminToken: config.adminToken, adminHeader: request.headers["x-agat-admin-token"],
      authorizationHeader: request.headers.authorization, remoteAddress: request.socket.remoteAddress, requireAdmin: requireLegacyAdmin });
  }
  const projectHeader = request.headers["x-agat-project-id"];
  let projectId: string;
  try {
    projectId = selectProject(context, typeof projectHeader === "string" ? projectHeader : undefined);
  } catch (error) {
    if (!allowProjectFallback || !(error instanceof AuthenticationError)) throw error;
    projectId = hasGlobalProjectAccess(context) ? "default" : [...context.projectIds].sort()[0] ?? "default";
    selectProject(context, projectId);
  }
  enterPostgresTenantScope(projectId);
  if (mode === "local" && verifier instanceof LocalIdentityProvider) {
    requestAuthorizationGuards.set(request, () => {
      const current = verifier.authenticate(request);
      if (current.subject !== context.subject || current.credentialId !== context.credentialId) throw new AuthenticationError(401, "Идентичность запроса изменилась");
      verifier.authorizeOperation(request, current, allowedRoles);
      selectProject(current, projectId);
      Object.assign(context, current);
    });
  }
  return Object.assign(context, { projectId });
}

// A different tab may have replaced the shared cookie, even for the same
// person. Sensitive reads must also prove they belong to the active tab.
function requireMatchingSession(request: IncomingMessage, auth: AuthContext,
  provider: OidcVerifier | LocalIdentityProvider | null, message: string) {
  if (auth.identitySource !== "local-session") return;
  const supplied = request.headers["x-agat-csrf-token"];
  if (!(provider instanceof LocalIdentityProvider) || typeof supplied !== "string"
    || !tokenEquals(supplied, provider.session(request).csrfToken)) throw new HttpError(403, message);
}

function requireWorker(
  request: IncomingMessage,
  store: AgatStore,
  allowWipeControl = false,
): Record<string, unknown> {
  store.enforceRunIdentities();
  const token = bearerToken(request.headers.authorization);
  if (!token) throw new HttpError(401, "Нужен токен узла");
  const node = store.authenticateNode(token, allowWipeControl);
  if (!node) throw new HttpError(401, "Токен узла недействителен");
  return node;
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Неизвестная ошибка";
}

function launchInput<T>(value: unknown, preview: boolean) {
  const invalid = () => new HttpError(400, "Проверьте состав запроса запуска");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  let body = value as Record<string, unknown>;
  let reviewSha256: string | undefined;
  if (Object.hasOwn(body, "modelReviewSha256") || Object.hasOwn(body, "request")) {
    if (preview || Object.keys(body).length !== 2 || !body.request || typeof body.request !== "object" ||
        Array.isArray(body.request) || typeof body.modelReviewSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(body.modelReviewSha256)) throw invalid();
    reviewSha256 = body.modelReviewSha256;
    body = body.request as Record<string, unknown>;
    if (Object.hasOwn(body, "modelReviewSha256") || Object.hasOwn(body, "request")) throw invalid();
  }
  // Hash before parsing input files. An extracted text alone does not identify
  // an attachment, a process version or the original chain of agents.
  return {body:body as T, reviewSha256, requestSha256:preview || reviewSha256 ? sha256Text(JSON.stringify(body)) : ""};
}

function launchActor(request: IncomingMessage, auth: AuthContext & {projectId:string},
  provider: OidcVerifier | LocalIdentityProvider | null, requestSha256: string) {
  if (provider instanceof LocalIdentityProvider) {
    requireMatchingSession(request, auth, provider, "Сеанс изменился. Повторите проверку.");
    provider.assertCurrent(auth, auth.projectId, "run");
    provider.assertCurrent(auth, auth.projectId, "read");
  }
  const session = auth.identitySource === "local-session" ? request.headers["x-agat-csrf-token"] : null;
  const actor = sha256Text(JSON.stringify([auth.projectId, auth.identitySource, auth.subject, auth.credentialId, session]));
  return {actor, requestSha256};
}

function sendModelReview(response: ServerResponse, pathname: string, projectId: string, review: unknown) {
  response.setHeader("cache-control", "no-store");
  response.setHeader("content-location", pathname);
  response.setHeader("x-agat-project-id", projectId);
  json(response, 200, review);
}

function modelReviewer(request: IncomingMessage, auth: AuthContext & {projectId:string},
  provider: OidcVerifier | LocalIdentityProvider | null) {
  if (provider instanceof LocalIdentityProvider) {
    requireMatchingSession(request,auth,provider,"Сеанс изменился. Повторите проверку.");
    provider.assertCurrent(auth,auth.projectId,"approve");
    provider.assertCurrent(auth,auth.projectId,"read");
    if (auth.principalKind !== "user") throw new HttpError(403,"Нужно решение пользователя");
  }
  return sha256Text(JSON.stringify([auth.projectId,auth.identitySource,auth.subject,auth.credentialId]));
}

function approvalDecision(value: unknown): ParsedApprovalDecision {
  try {
    return parseApprovalDecision(value);
  } catch (error) {
    throw new HttpError(400, safeMessage(error));
  }
}

function overviewApprovalItems(store: AgatStore, projectId: string): unknown[] {
  const approvals = store.getOverview(projectId).approvals;
  return Array.isArray(approvals) ? approvals : [];
}

function approvalMatches(
  value: unknown,
  kind: "mcp_tool" | "stage",
  identityField: "callId" | "stageId",
  identity: string,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const approval = value as Record<string, unknown>;
  return approval.kind === kind && approval[identityField] === identity;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseSchedulerMode(value: unknown): SchedulerMode {
  if (value === "sequential" || value === "parallel" || value === "auto") return value;
  throw new HttpError(400, "Неизвестный режим планировщика");
}

function connectionActor(auth: AuthContext) {
  return auth.username.trim() || auth.subject;
}

function routeParam(pathname: string, pattern: RegExp): string | null {
  const match = pattern.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function processVersion(value: string | null, fallback: number | "draft" = "draft"): number | "draft" {
  if (value === null || value === "") return fallback;
  if (value === "draft") return "draft";
  if (!/^\d+$/.test(value)) throw new HttpError(400, "Версия процесса задана некорректно");
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
    throw new HttpError(400, "Версия процесса задана некорректно");
  }
  return parsed;
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function requireA2AEndpoint(request: IncomingMessage, store: AgatStore, endpointId: string): A2AEndpointConnection {
  const token = bearerToken(request.headers.authorization);
  const endpoint = token ? store.authenticateA2AEndpoint(endpointId, token) : null;
  if (!endpoint) {
    throw new A2AProtocolError(
      401,
      "UNAUTHENTICATED",
      "AUTHENTICATION_REQUIRED",
      "Нужен действующий bearer token A2A endpoint",
    );
  }
  return endpoint;
}

function a2aInteger(value: string | null, field: string, min: number, max: number, fallback: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) {
    throw new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_PARAMETER", `${field} должен быть целым числом`, { field });
  }
  const parsed = Number.parseInt(value, 10);
  if (parsed < min || parsed > max) {
    throw new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_PARAMETER", `${field} должен быть ${min}..${max}`, { field });
  }
  return parsed;
}

function a2aBoolean(value: string | null, field: string, fallback: boolean): boolean {
  if (value === null) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_PARAMETER", `${field} должен быть true или false`, { field });
}

function a2aTraceparent(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i.test(value)) {
    throw new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_PARAMETER", "Некорректный W3C traceparent", { field: "traceparent" });
  }
  return value.toLowerCase();
}

function decodeA2APathSegment(value: string, field: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_PARAMETER", `${field} некорректно URL-encoded`, { field });
  }
}

function a2aTaskState(task: Record<string, unknown>): A2ATaskState {
  const status = task.status && typeof task.status === "object" ? task.status as Record<string, unknown> : {};
  return String(status.state ?? "TASK_STATE_UNSPECIFIED") as A2ATaskState;
}

function a2aShutdownError(taskId?: string): A2AProtocolError {
  return new A2AProtocolError(503, "UNAVAILABLE", "COORDINATOR_SHUTDOWN",
    taskId ? "Coordinator останавливается; сохранённую task можно запросить после восстановления" : "Coordinator останавливается",
    taskId ? { taskId } : {});
}

async function waitForA2ATask(
  store: AgatStore,
  endpointId: string,
  taskId: string,
  historyLength: number,
  response: ServerResponse,
  shutdownSignal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (shutdownSignal?.aborted) throw a2aShutdownError(taskId);
  let task = store.getA2ATask(endpointId, taskId, historyLength, true);
  while (task && !isA2ASettledState(a2aTaskState(task)) && !response.destroyed && !response.writableEnded) {
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    if (shutdownSignal?.aborted) throw a2aShutdownError(taskId);
    if (response.destroyed || response.writableEnded) break;
    task = store.getA2ATask(endpointId, taskId, historyLength, true);
  }
  if (!task) {
    throw new A2AProtocolError(404, "NOT_FOUND", "TASK_NOT_FOUND", "A2A task не найден");
  }
  return task;
}

function a2aSseEvent(response: ServerResponse, payload: Record<string, unknown>): void {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function streamA2ATask(
  request: IncomingMessage,
  response: ServerResponse,
  store: AgatStore,
  endpointId: string,
  taskId: string,
  initialTask: Record<string, unknown>,
): Promise<void> {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "a2a-version": A2A_PROTOCOL_VERSION,
  });
  let closed = false;
  response.once("close", () => { closed = true; });
  a2aSseEvent(response, { task: initialTask });
  let previousState = a2aTaskState(initialTask);
  if (isA2ASettledState(previousState)) {
    response.end();
    return;
  }
  let lastHeartbeat = Date.now();
  while (!closed && !response.destroyed && !response.writableEnded) {
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    // Shutdown can end the stream while this polling delay is pending.
    if (closed || response.destroyed || response.writableEnded) return;
    const task = store.getA2ATask(endpointId, taskId, 0, true);
    if (!task) break;
    const state = a2aTaskState(task);
    if (state !== previousState) {
      if (state === "TASK_STATE_COMPLETED" && Array.isArray(task.artifacts)) {
        for (const artifact of task.artifacts) {
          a2aSseEvent(response, {
            artifactUpdate: {
              taskId,
              contextId: task.contextId,
              artifact,
              append: false,
              lastChunk: true,
            },
          });
        }
      }
      a2aSseEvent(response, {
        statusUpdate: {
          taskId,
          contextId: task.contextId,
          status: task.status,
        },
      });
      previousState = state;
      if (isA2ASettledState(state)) {
        response.end();
        return;
      }
    }
    if (Date.now() - lastHeartbeat >= 15_000) {
      response.write(": heartbeat\n\n");
      lastHeartbeat = Date.now();
    }
  }
  if (!response.destroyed) response.end();
}

function mcpHttpAccess(store: AgatStore, projectId: string) {
  const policy = store.mcpHttpPermission(projectId);
  return policy && {projectId,enabled:policy.enabled,revision:policy.revision};
}

function a2aStoreError(error: unknown): A2AProtocolError {
  if (error instanceof TransferPolicyError && error.channel === "push") {
    return new A2AProtocolError(400,"FAILED_PRECONDITION","PUSH_NOTIFICATION_NOT_SUPPORTED","Уведомления A2A недоступны");
  }
  if (error instanceof A2AProtocolError) return error;
  const message = safeMessage(error);
  if (message.includes("лимит активных A2A tasks")) {
    return new A2AProtocolError(429, "RESOURCE_EXHAUSTED", "TASK_LIMIT_REACHED", message);
  }
  if (message.includes("messageId уже использован")) {
    return new A2AProtocolError(409, "ALREADY_EXISTS", "MESSAGE_ID_CONFLICT", message);
  }
  return new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_REQUEST", message);
}

function serveStatic(config: CoordinatorConfig, pathname: string, response: ServerResponse): boolean {
  if (!config.serveWeb || !fs.existsSync(config.webDistPath)) return false;

  const requested = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = path.resolve(config.webDistPath, requested);
  const distPrefix = `${path.resolve(config.webDistPath)}${path.sep}`;
  let target = candidate.startsWith(distPrefix) ? candidate : path.join(config.webDistPath, "index.html");

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    target = path.join(config.webDistPath, "index.html");
  }
  if (!fs.existsSync(target)) return false;

  const contentType = STATIC_CONTENT_TYPES[path.extname(target)] ?? "application/octet-stream";
  const staticName = path.basename(target);
  const revalidate = staticName === "index.html" || staticName === "sw.js" || staticName === "manifest.webmanifest";
  response.writeHead(200, {
    "content-type": contentType,
    "cache-control": revalidate ? "no-cache" : "public, max-age=31536000, immutable",
  });
  fs.createReadStream(target).pipe(response);
  return true;
}

export function validateRemoteBinding(config: CoordinatorConfig): void {
  validateTemporalCoordinatorConfig(config);
  if (config.edgeEnabled) {
    if (config.edgeAttestationMode !== "broker") {
      throw new Error("Native edge workers требуют AGAT_EDGE_ATTESTATION_MODE=broker");
    }
    if (!config.edgeAttestationBrokerUrl || !config.edgeAttestationBrokerToken) {
      throw new Error("Native edge workers требуют URL и token attestation broker");
    }
    if (!config.edgeAndroidApplicationId || !config.edgeIosApplicationId) {
      throw new Error("Native edge workers требуют Android application ID и iOS App ID");
    }
    const brokerUrl = new URL(config.edgeAttestationBrokerUrl);
    if (brokerUrl.protocol !== "https:") throw new Error("Attestation broker должен использовать HTTPS");
  }
  const a2aPublicBaseUrl = config.a2aEnabled
    ? normalizeA2APublicBaseUrl(config.a2aPublicBaseUrl, `http://127.0.0.1:${config.port}`)
    : "";
  const loopback = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
  const a2aPublicUrl = a2aPublicBaseUrl ? new URL(a2aPublicBaseUrl) : null;
  if (a2aPublicUrl && !loopback.has(a2aPublicUrl.hostname) && a2aPublicUrl.protocol !== "https:") {
    throw new Error("AGAT_A2A_PUBLIC_BASE_URL должен использовать HTTPS при удалённой публикации координатора");
  }
  if (loopback.has(config.host)) return;
  if (!config.adminToken && (authenticationMode(config) === "legacy" || config.temporalEnabled)) {
    throw new Error("AGAT_ADMIN_TOKEN обязателен для удалённого legacy либо внутренних Temporal endpoints");
  }
  if (config.enrollmentToken === "agat-local-enrollment") {
    throw new Error("Замените стандартный AGAT_ENROLLMENT_TOKEN перед удалённым запуском");
  }
  if (authenticationMode(config) === "oidc" && (!config.oidcIssuer || !config.oidcClientId)) {
    throw new Error("AGAT_OIDC_ISSUER и AGAT_OIDC_CLIENT_ID обязательны при включённом OIDC");
  }
  if (config.credentialsKey === "agat-local-credentials-key") {
    throw new Error("AGAT_CREDENTIALS_KEY обязателен при публикации координатора не на loopback-интерфейсе");
  }
}

async function notifyProcessRuntime(runtime: ProcessRuntime, store: AgatStore, instanceId: string | null,
  reason: string, updateId?: string): Promise<void> {
  if (!instanceId) return;
  // The caller has already committed. A wake-up failure must not invalidate its receipt.
  try {
    const ownerInstanceId = store.processRuntimeOwnerInstance(instanceId) ?? instanceId;
    await runtime.notifyProcess(ownerInstanceId, reason, updateId);
  } catch (error) {
    console.warn(`Не удалось отправить уведомление Temporal для ${instanceId}` + (updateId ? "" : ": " + safeMessage(error)));
  }
}

export function createCoordinatorServer(
  config: CoordinatorConfig,
  store: AgatStore,
  localWorkerLauncher: LocalWorkerLauncher = createLocalWorkerLauncher(config),
  processRuntime: ProcessRuntime = createDatabaseProcessRuntime(),
  mcpGateway: McpGateway = new McpGateway(store, new CoordinatorTelemetry({
    enabled: false,
    serviceName: "agat-coordinator",
    exporterEndpoint: "",
  }), {
    enabled: config.mcpEnabled,
    requestTimeoutSeconds: config.mcpRequestTimeoutSeconds,
    maxResponseBytes: config.mcpMaxResponseBytes,
    approvalTtlSeconds: config.mcpApprovalTtlSeconds,
  }, undefined, createSandboxExecutor(config)),
  edgeAttestation: EdgeAttestationVerifier = createEdgeAttestationVerifier(config),
  knowledgeSearch?: KnowledgeSearchService,
  externalShutdown?: AbortSignal,
): http.Server & { closeAndDrain(): Promise<void> } {
  const serverStop = new AbortController();
  const shutdownSignal = externalShutdown ? AbortSignal.any([externalShutdown, serverStop.signal]) : serverStop.signal;
  const localIdentities = authenticationMode(config) === "local" && store.stateStoreDriver === "sqlite"
    ? new LocalIdentityProvider(store.db, config.localAuthOrigin, (type, data) => store.recordPlatformEvent(type, "Изменение индивидуального доступа", data)) : null;
  store.setRunIdentityGuard(localIdentities ?? undefined);
  const chat = localIdentities && (config.chat?.enabled ||
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_sessions'").get())
    ? new ChatService(store, localIdentities, config.chat ?? { enabled: false }) : null;
  const eventStreams = new Set<ServerResponse>();
  const awaitingFirstRequest = new Set<IncomingMessage["socket"]>();
  // A socket can receive just one unfinished message at a time.
  const incoming = new Map<IncomingMessage["socket"], IncomingMessage>();
  const localEventStreams = new Map<ServerResponse, { request: IncomingMessage; projectId: string }>();
  const closeInvalidIdentityStreams = (): void => {
    if (!localIdentities) return;
    for (const [stream, context] of localEventStreams) {
      try { localIdentities.assertCurrent(localIdentities.authenticate(context.request), context.projectId, "read"); }
      catch { stream.end(); }
    }
  };
  const trackEventStream = (response: ServerResponse, a2aTaskId?: string): void => {
    // Authentication/body parsing may have completed after shutdown began.
    if (shutdownSignal.aborted) {
      if (a2aTaskId) throw a2aShutdownError(a2aTaskId);
      throw new HttpError(503, "Coordinator останавливается");
    }
    eventStreams.add(response);
    response.once("close", () => { eventStreams.delete(response); localEventStreams.delete(response); });
  };
  const drainConnections = (): void => {
    void mcpGateway.shutdown();
    // Browser preconnects have no HTTP request or keep-alive timeout yet.
    // Once Node dispatches a request its connection belongs to the HTTP drain.
    for (const socket of awaitingFirstRequest) socket.destroy();
    awaitingFirstRequest.clear();
    for (const response of eventStreams) {
      const socket = response.socket;
      response.shouldKeepAlive = false;
      // SSE headers have already advertised keep-alive. Finish the body before
      // closing its socket so a retrying client cannot prevent HTTP draining.
      response.end(() => socket?.end());
    }
    eventStreams.clear();
  };
  if (shutdownSignal.aborted) drainConnections();
  else shutdownSignal.addEventListener("abort", drainConnections, { once: true });
  const deploymentStatus = (projectId?: string, runtime = processRuntime.snapshot()) => deploymentSnapshot(config, { runtime, sandbox: mcpGateway.sandboxSnapshot(),
    projectId,
    managedTools: projectId && mcpGateway.sandboxSnapshot()?.available ? managedTools(mcpGateway.listServers(projectId)) : undefined,
    localIdentityAvailable: localIdentities?.available, localIdentityInitialized: localIdentitiesExist(store.db) });
  const liveRuntime = async (request: IncomingMessage) => {
    const runtime = await processRuntime.probe();
    if (shutdownSignal.aborted) throw new HttpError(503, "Coordinator останавливается");
    requestAuthorizationGuards.get(request)?.();
    return runtime;
  };
  const scheduleWrite = async <T>(request: IncomingMessage, processId: string, project: string,
    operation: (check: () => number) => Promise<T>): Promise<T> => {
    requestAuthorizationGuards.get(request)?.();
    if (!store.getProcess(processId, project)) throw new HttpError(404, "Процесс не найден");
    const started = performance.now();
    const deadline = Date.now() + 20_000;
    const uncertain = () => new HttpError(503, "Не удалось подтвердить изменение расписания. Обновите статус перед повтором.");
    let claim: ReturnType<AgatStore["claimScheduleWrite"]>;
    try { claim = runWithPostgresSystemScope(() => store.claimScheduleWrite(processId), started + 1_500); }
    catch { throw uncertain(); }
    if (!claim) throw new HttpError(409, "Расписание уже изменяется. Обновите статус перед повтором.");
    let attempted = false;
    let result: T;
    try {
      result = await operation(() => {
        requestAuthorizationGuards.get(request)?.();
        if (!runWithPostgresSystemScope(claim.current, performance.now() + 1_500)) throw new ScheduleUpdateConflictError();
        const left = 20_000 - (performance.now() - started);
        if (left <= 0 || Date.now() >= deadline) throw new ScheduleUpdateConflictError();
        attempted = true;
        return Math.min(deadline, Date.now() + left);
      });
    } catch (error) {
      // A transport timeout does not prove the server dropped the request.
      // Keep the claim until expiry when there is no definitive outcome.
      const conflict = error instanceof ScheduleUpdateConflictError;
      const denied = error instanceof HttpError || error instanceof AuthenticationError;
      if (!attempted || (conflict && !error.uncertainWrite) || denied) {
        try { runWithPostgresSystemScope(claim.release, performance.now() + 1_500); } catch { /* expires on the database clock */ }
      }
      if (denied) throw error;
      if (conflict) throw new HttpError(409, error.message);
      throw uncertain();
    }
    try { runWithPostgresSystemScope(claim.release, performance.now() + 1_500); } catch { throw uncertain(); }
    requestAuthorizationGuards.get(request)?.();
    return result;
  };
  const recordSchedule = (...args: Parameters<AgatStore["recordProcessScheduleEvent"]>) => {
    try { store.recordProcessScheduleEvent(...args); }
    catch { throw new HttpError(503, "Не удалось записать событие расписания. Обновите статус перед повтором."); }
  };
  const readinessSnapshot = (runtime: ProcessRuntimeSnapshot, projectId?: string): ScenarioPreflightContext => {
    return {
      deployment: deploymentStatus(projectId, runtime),
      runtime, mcpEnabled: config.mcpEnabled, sandbox: mcpGateway.sandboxSnapshot(),
      ...(projectId ? { fleet: runWithPostgresSystemScope(() => store.scenarioFleetReadiness(projectId)) } : {}),
    };
  };
  const scenarioContext = async (request: IncomingMessage, projectId?: string) =>
    readinessSnapshot(await liveRuntime(request), projectId);

  const disabledSchedule = {
    code: "schedule_temporal_disabled",
    error: "Расписания процессов требуют включённого Temporal runtime",
  };

  function scheduleResponse(schedule: ProcessScheduleSnapshot, processId: string, projectId: string) {
    if (schedule.processId !== processId || schedule.projectId !== projectId) {
      throw new HttpError(404, "Расписание процесса не найдено");
    }
    if (!schedule[scheduleEvidence]?.recentRunIds.length) return {...schedule, lastVerified: null};
    // Read evidence against the same Schedule description. Temporal success
    // alone does not mean the current process version produced a result.
    try {
      const process = store.getProcess(processId, projectId);
      if (!process) throw new HttpError(404, "Процесс не найден");
      const version = Number(process.publishedVersion);
      const check = store.preflightProcess(processId, {
        version, trigger: {kind: "schedule"},
        knowledgeCollectionIds: schedule.knowledgeCollectionIds,
      }, projectId, {...readinessSnapshot(processRuntime.snapshot(), projectId), schedule});
      if (!check) throw new HttpError(404, "Процесс не найден");
      // A different coordinator may have published another version while
      // we were gathering evidence. Pause and availability are independent.
      const proof = check.version === version && !check.blockers.some(b => b.code === "trigger_version")
        ? check.verification : null;
      return {...schedule, lastVerified: proof ? {runId: proof.runId, completedAt: proof.completedAt, version} : null};
    } catch (error) {
      if (error instanceof HttpError || error instanceof AuthenticationError) throw error;
      // Preserve schedule controls during an evidence read failure. Omission
      // is distinct from a completed lookup with no matching run.
      return schedule;
    }
  }
  const a2aPublicBaseUrl = normalizeA2APublicBaseUrl(
    config.a2aPublicBaseUrl,
    `http://127.0.0.1:${config.port}`,
  );
  const identityProvider = localIdentities ?? (authenticationMode(config) === "oidc"
    ? new OidcVerifier({
      issuer: config.oidcIssuer,
      clientId: config.oidcClientId,
      jwksUrl: config.oidcJwksUrl || undefined,
    })
    : null);
  const a2aOutboundPolicy: A2AOutboundPolicy = {
    allowLoopback: config.a2aAllowLoopbackOutbound,
    timeoutMs: config.a2aOutboundTimeoutSeconds * 1_000,
    maxResponseBytes: config.a2aMaxResponseBytes,
  };
  const server = http.createServer((request, response) => {
    const socket = request.socket;
    awaitingFirstRequest.delete(socket);
    if (!request.complete) {
      incoming.set(socket, request);
      request.once("close", () => {
        if (incoming.get(socket) === request) incoming.delete(socket);
      });
    } else {
      incoming.delete(socket);
    }
    const requestTask = withLocalIdentityScope(() => runWithPostgresSystemScope(async () => {
    setSecurityHeaders(response, config);
    const corsAllowed = setCors(request, response, config);
    if (request.method === "OPTIONS") {
      if (!corsAllowed) {
        json(response, 403, { error: "Origin не разрешён" });
        return;
      }
      noContent(response);
      return;
    }

    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    const { pathname } = url;

    try {
      if (shutdownSignal.aborted) {
        response.shouldKeepAlive = false;
        response.setHeader("connection", "close");
        if (pathname.startsWith("/a2a/")) throw a2aShutdownError();
        throw new HttpError(503, "Coordinator останавливается");
      }
      const observedRuntime = request.method === "GET" && (pathname === "/api/v1/health" || pathname === "/api/v1/auth/config")
        ? await liveRuntime(request) : processRuntime.snapshot();
      const deployment = deploymentStatus(undefined, observedRuntime);
      if (pathname === "/api/v1/health/control-plane" && request.method === "GET") {
        // Keep diagnostics and independent workloads reachable during a
        // transient Temporal outage. Configuration and local checks still apply.
        const configured = config.temporalEnabled && observedRuntime.mode === "temporal";
        const ready = deployment.controlPlaneAvailable && (deployment.ready || configured)
          && knowledgeSearch?.snapshot().accepting !== false;
        runWithPostgresSystemScope(() => store.stateStoreSnapshot());
        json(response, ready ? 200 : 503, { status: ready ? "ok" : "degraded" });
        return;
      }
      if (!deployment.controlPlaneAvailable && (pathname.startsWith("/api/") || pathname.startsWith("/a2a/")) && pathname !== "/api/v1/health" && pathname !== "/api/v1/auth/config") {
        const blocker = deployment.blockers.find((issue) => issue.code !== "temporal_required")!;
        if (pathname.startsWith("/a2a/")) throw new A2AProtocolError(503, "UNAVAILABLE", "DEPLOYMENT_UNAVAILABLE", blocker.message);
        json(response, 503, { error: blocker.message, code: blocker.code, deployment });
        return;
      }
      if (localIdentities && (pathname.startsWith("/a2a/") || request.method === "POST" && /^\/api\/v1\/process-webhooks\/[^/]+$/.test(pathname))) {
        if (pathname.startsWith("/a2a/")) throw new A2AProtocolError(503, "UNAVAILABLE", "IDENTITY_BINDING_REQUIRED", "Endpoint-token ingress требует индивидуальной service binding; в local профиле он не квалифицирован");
        throw new HttpError(503, "Process webhook требует индивидуальной service binding; используйте авторизованный REST запуск");
      }
      if (request.method === "GET" && pathname === "/api/v1/health") {
        const retrieval = knowledgeSearch?.snapshot();
        const ready = retrieval?.accepting !== false && deployment.ready;
        json(response, ready ? 200 : 503, {
          status: ready ? "ok" : "degraded",
          knowledgeSearch: retrieval ? { execution: "isolated", ...retrieval } : { execution: "sync" },
          time: new Date().toISOString(),
          version: "1.7.0",
          deployment,
          stateStore: runWithPostgresSystemScope(() => store.stateStoreSnapshot()),
          processRuntime: observedRuntime,
          sandbox: mcpGateway.sandboxSnapshot(),
          edge: {
            enabled: config.edgeEnabled,
            attestationAvailable: edgeAttestation.available,
            attestationMode: edgeAttestation.mode,
            reason: edgeAttestation.reason,
          },
          workerTrust: {
            signedReleasesRequired: config.requireSignedWorkerReleases,
            provenanceRequired: config.requireWorkerProvenance,
            runtimeAttestationRequired: config.requireWorkerRuntimeAttestation,
            runtimeProviders: config.workerRuntimeAttestationProviders,
          },
          siem: {
            enabled: config.siemEnabled,
            requireAck: config.siemRequireAck,
            maxAttempts: config.siemMaxAttempts,
          },
        });
        return;
      }

      const publicProcessWebhookId = routeParam(pathname, /^\/api\/v1\/process-webhooks\/([^/]+)$/);
      if (request.method === "POST" && publicProcessWebhookId) {
        const token = bearerToken(request.headers.authorization);
        if (!token) {
          response.setHeader("www-authenticate", 'Bearer realm="agat-process-webhook"');
          throw new HttpError(401, "Нужен действующий bearer token process webhook");
        }
        const body = await readJson<DeliverProcessWebhookInput>(request, JSON_LIMIT_BYTES, true);
        const idempotencyKey = singleHeader(request.headers["idempotency-key"]) ?? null;
        const context = await scenarioContext(request);
        let result: Record<string, unknown> | null;
        try {
          result = store.invokeProcessWebhook(publicProcessWebhookId, token, body, idempotencyKey, context);
        } catch (error) {
          const code = error instanceof Error && "code" in error ? error.code : undefined;
          if (["55P03", "57014", "40001", "40P01", "AGAT_COMMIT_UNKNOWN", "AGAT_COMMIT_ROLLED_BACK"].includes(String(code))
              || (error instanceof Error && error.message === "Query read timeout")) {
            throw new HttpError(503, idempotencyKey?.trim()
              ? "Не удалось подтвердить приём вебхука. Повторите с тем же Idempotency-Key."
              : "Не удалось подтвердить приём вебхука. Перед повтором проверьте состояние процесса.");
          }
          throw error;
        }
        if (!result) {
          response.setHeader("www-authenticate", 'Bearer realm="agat-process-webhook"');
          throw new HttpError(401, "Process webhook не найден или token недействителен");
        }
        const instance = result.instance && typeof result.instance === "object"
          ? result.instance as Record<string, unknown>
          : null;
        if (result.kind === "start" && result.runUnavailable !== true && instance && typeof instance.id === "string") {
          if (!context.runtime.connected) throw new HttpError(503, "Повторная доставка ожидает подключения к Temporal");
          try {
            await processRuntime.startProcess({
              instanceId: instance.id,
              processId: String(result.processId),
              projectId: String(result.projectId),
              priority: typeof result.priority === "number" ? result.priority : 50,
            });
          } catch (error) {
            // The idempotency receipt remains retryable: a repeated request starts the same instance.
            throw new HttpError(503, `Temporal не принял webhook process: ${safeMessage(error)}`);
          }
        }
        if (result.kind === "signal" && Array.isArray(result.instanceIds)) {
          for (const instanceId of result.instanceIds) {
            if (typeof instanceId === "string") notifyProcessRuntime(processRuntime, store, instanceId, "process.signal.received");
          }
        }
        json(response, result.duplicate === true ? 200 : result.kind === "start" ? 201 : 202, result);
        return;
      }

      const a2aAgentCardMatch = /^\/a2a\/v1\/endpoints\/([^/]+)\/agent-card\.json$/.exec(pathname);
      const a2aAgentCardEndpointId = a2aAgentCardMatch?.[1]
        ? decodeA2APathSegment(a2aAgentCardMatch[1], "endpointId")
        : null;
      if (request.method === "GET" && a2aAgentCardEndpointId) {
        if (!config.a2aEnabled) {
          throw new A2AProtocolError(404, "NOT_FOUND", "ENDPOINT_NOT_FOUND", "A2A adapter выключен");
        }
        const endpoint = store.getA2AEndpointConnection(a2aAgentCardEndpointId, undefined, true);
        if (!endpoint) {
          throw new A2AProtocolError(404, "NOT_FOUND", "ENDPOINT_NOT_FOUND", "A2A endpoint не найден");
        }
        const pushNotificationsEnabled = endpoint.pushNotificationsEnabled && projectPolicy(store,endpoint.projectId,"push").enabled;
        a2aJson(response,200,buildA2AAgentCard({...endpoint,pushNotificationsEnabled},a2aPublicBaseUrl),{
          "cache-control":endpoint.pushNotificationsEnabled ? "no-store" : "public, max-age=60",
        });
        return;
      }

      const a2aMatch = /^\/a2a\/v1\/endpoints\/([^/]+)(\/.*)?$/.exec(pathname);
      if (a2aMatch?.[1]) {
        if (!config.a2aEnabled) {
          throw new A2AProtocolError(404, "NOT_FOUND", "ENDPOINT_NOT_FOUND", "A2A adapter выключен");
        }
        const endpointId = decodeA2APathSegment(a2aMatch[1], "endpointId");
        const operationPath = a2aMatch[2] ?? "";
        validateA2AProtocolVersion(
          singleHeader(request.headers["a2a-version"])
            ?? url.searchParams.get("A2A-Version")
            ?? undefined,
        );
        const endpoint = requireA2AEndpoint(request, store, endpointId);
        if (request.method === "POST") validateA2AContentType(singleHeader(request.headers["content-type"]));
        if (operationPath.includes("/pushNotificationConfigs") && !endpoint.pushNotificationsEnabled) {
          throw new A2AProtocolError(400, "FAILED_PRECONDITION", "PUSH_NOTIFICATION_NOT_SUPPORTED", "Push notifications выключены policy endpoint");
        }

        if (request.method === "POST" && (operationPath === "/message:send" || operationPath === "/message:stream")) {
          const streaming = operationPath === "/message:stream";
          if (streaming && !endpoint.streamingEnabled) {
            throw new A2AProtocolError(400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION", "Streaming выключен policy endpoint");
          }
          const push = endpoint.pushNotificationsEnabled ? projectPolicy(store,endpoint.projectId,"push") : undefined;
          const body = await readA2AJson(request) as A2ASendMessageRequest;
          const normalized = normalizeA2ASendMessageRequest(body, {
            ...endpoint, pushNotificationsEnabled:push?.enabled === true,
          });
          const traceparent = a2aTraceparent(request.headers.traceparent);
          let task: Record<string, unknown>;
          try {
            if (normalized.pushNotificationConfig) {
              requireTransfer(store,endpoint.projectId,"push",push?.revision);
              await validateA2AOutboundTarget(normalized.pushNotificationConfig.url,a2aOutboundPolicy,true);
            }
            task = store.createA2ATask(endpoint,normalized,traceparent,push?.revision);
          } catch (error) {
            throw a2aStoreError(error);
          }
          if (streaming) {
            trackEventStream(response, String(task.id));
            await streamA2ATask(request,response,store,endpoint.id,String(task.id),task);
            return;
          }
          if (!normalized.returnImmediately) {
            task = await waitForA2ATask(store, endpoint.id, String(task.id), normalized.historyLength, response, shutdownSignal);
          }
          if (!response.destroyed) a2aJson(response, 200, { task });
          return;
        }

        const subscribeTaskMatch = /^\/tasks\/([^/:]+):subscribe$/.exec(operationPath);
        if ((request.method === "GET" || request.method === "POST") && subscribeTaskMatch?.[1]) {
          if (!endpoint.streamingEnabled) {
            throw new A2AProtocolError(400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION", "Streaming выключен policy endpoint");
          }
          if (request.method === "POST") await readA2AJson(request);
          const taskId = decodeA2APathSegment(subscribeTaskMatch[1], "taskId");
          const task = store.getA2ATask(endpoint.id, taskId, 0, true);
          if (!task) throw new A2AProtocolError(404, "NOT_FOUND", "TASK_NOT_FOUND", "A2A task не найден");
          if (isA2ASettledState(a2aTaskState(task))) {
            throw new A2AProtocolError(400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION", "Terminal или interrupted task нельзя подписать повторно");
          }
          trackEventStream(response, taskId);
          await streamA2ATask(request, response, store, endpoint.id, taskId, task);
          return;
        }

        const pushConfigItemMatch = /^\/tasks\/([^/:]+)\/pushNotificationConfigs\/([^/]+)$/.exec(operationPath);
        if (pushConfigItemMatch?.[1] && pushConfigItemMatch[2]) {
          const taskId = decodeA2APathSegment(pushConfigItemMatch[1], "taskId");
          const configId = decodeA2APathSegment(pushConfigItemMatch[2], "configId");
          if (request.method === "GET") {
            const pushConfig = store.getA2APushConfig(endpoint.id, taskId, configId);
            if (!pushConfig) throw new A2AProtocolError(404, "NOT_FOUND", "TASK_NOT_FOUND", "A2A push config не найден");
            a2aJson(response, 200, pushConfig);
            return;
          }
          if (request.method === "DELETE") {
            store.deleteA2APushConfig(endpoint.id, taskId, configId);
            a2aJson(response, 200, {});
            return;
          }
        }

        const pushConfigCollectionMatch = /^\/tasks\/([^/:]+)\/pushNotificationConfigs$/.exec(operationPath);
        if (pushConfigCollectionMatch?.[1]) {
          const taskId = decodeA2APathSegment(pushConfigCollectionMatch[1], "taskId");
          if (request.method === "POST") {
            const push = projectPolicy(store,endpoint.projectId,"push");
            if (!push.enabled) throw new A2AProtocolError(400,"FAILED_PRECONDITION","PUSH_NOTIFICATION_NOT_SUPPORTED",
              "Уведомления A2A недоступны");
            const rawConfig = await readA2AJson(request);
            const config = normalizeA2APushNotificationConfig(rawConfig, undefined, taskId);
            try {
              requireTransfer(store,endpoint.projectId,"push",push.revision);
              await validateA2AOutboundTarget(config.url,a2aOutboundPolicy,true);
              a2aJson(response,200,store.createA2APushConfig(endpoint.id,taskId,config,{
                project:endpoint.projectId,endpoint:endpoint.updatedAt,revision:push.revision,
              }));
            } catch (error) {
              throw a2aStoreError(error);
            }
            return;
          }
          if (request.method === "GET") {
            try {
              a2aJson(response, 200, store.listA2APushConfigs(endpoint.id, taskId));
            } catch (error) {
              throw a2aStoreError(error);
            }
            return;
          }
        }

        const cancelTaskMatch = /^\/tasks\/([^/:]+):cancel$/.exec(operationPath);
        if (request.method === "POST" && cancelTaskMatch?.[1]) {
          await readA2AJson(request);
          const result = store.cancelA2ATask(endpoint.id, decodeA2APathSegment(cancelTaskMatch[1], "taskId"));
          if (result.kind === "not_found") {
            throw new A2AProtocolError(404, "NOT_FOUND", "TASK_NOT_FOUND", "A2A task не найден");
          }
          if (result.kind === "not_cancelable") {
            throw new A2AProtocolError(400, "FAILED_PRECONDITION", "TASK_NOT_CANCELABLE", "A2A task уже завершён и не может быть отменён");
          }
          a2aJson(response, 200, result.task);
          return;
        }

        const getTaskMatch = /^\/tasks\/([^/:]+)$/.exec(operationPath);
        if (request.method === "GET" && getTaskMatch?.[1]) {
          const historyLength = a2aInteger(url.searchParams.get("historyLength"), "historyLength", 0, 100, 1);
          const task = store.getA2ATask(endpoint.id, decodeA2APathSegment(getTaskMatch[1], "taskId"), historyLength, true);
          if (!task) throw new A2AProtocolError(404, "NOT_FOUND", "TASK_NOT_FOUND", "A2A task не найден");
          a2aJson(response, 200, task);
          return;
        }

        if (request.method === "GET" && operationPath === "/tasks") {
          const requestedStatus = url.searchParams.get("status");
          const supportedStates = new Set<A2ATaskState>([
            "TASK_STATE_SUBMITTED",
            "TASK_STATE_WORKING",
            "TASK_STATE_AUTH_REQUIRED",
            "TASK_STATE_COMPLETED",
            "TASK_STATE_FAILED",
            "TASK_STATE_CANCELED",
          ]);
          if (requestedStatus && !supportedStates.has(requestedStatus as A2ATaskState)) {
            throw new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_PARAMETER", "Фильтр status не поддерживается", { field: "status" });
          }
          const statusTimestampAfter = url.searchParams.get("statusTimestampAfter");
          if (statusTimestampAfter && Number.isNaN(Date.parse(statusTimestampAfter))) {
            throw new A2AProtocolError(400, "INVALID_ARGUMENT", "INVALID_PARAMETER", "statusTimestampAfter должен быть ISO timestamp", { field: "statusTimestampAfter" });
          }
          let result: Record<string, unknown>;
          try {
            result = store.listA2ATasks(endpoint.id, {
              contextId: url.searchParams.get("contextId") || undefined,
              status: requestedStatus as A2ATaskState | undefined,
              pageSize: a2aInteger(url.searchParams.get("pageSize"), "pageSize", 1, 100, 50),
              pageToken: url.searchParams.get("pageToken") || undefined,
              historyLength: a2aInteger(url.searchParams.get("historyLength"), "historyLength", 0, 100, 0),
              statusTimestampAfter: statusTimestampAfter || undefined,
              includeArtifacts: a2aBoolean(url.searchParams.get("includeArtifacts"), "includeArtifacts", false),
            });
          } catch (error) {
            throw a2aStoreError(error);
          }
          a2aJson(response, 200, result);
          return;
        }

        if (
          operationPath === "/extendedAgentCard"
        ) {
          throw new A2AProtocolError(400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION", "Эта A2A-операция не поддерживается endpoint");
        }
        if (operationPath.includes("/pushNotificationConfigs")) {
          throw new A2AProtocolError(400, "FAILED_PRECONDITION", "PUSH_NOTIFICATION_NOT_SUPPORTED", "A2A push notifications не поддерживаются endpoint");
        }
        throw new A2AProtocolError(404, "NOT_FOUND", "OPERATION_NOT_FOUND", "A2A-операция не найдена");
      }

      const temporalTickInstanceId = routeParam(pathname, /^\/api\/v1\/internal\/processes\/([^/]+)\/(?:tick|cancel)$/);
      if (request.method === "POST" && temporalTickInstanceId) {
        if (!config.temporalEnabled || !config.temporalInternalToken) throw new HttpError(404, "Маршрут API не найден");
        const supplied = request.headers["x-agat-temporal-token"];
        if (typeof supplied !== "string" || !tokensEqual(supplied, config.temporalInternalToken)) {
          throw new HttpError(401, "Внутренний токен Temporal недействителен");
        }
        const body = await readJson<{ projectId?: unknown }>(request);
        if (typeof body.projectId !== "string") throw new HttpError(400, "projectId обязателен");
        const state = pathname.endsWith("/cancel")
          ? store.temporalProcessCancel(temporalTickInstanceId, body.projectId)
          : store.temporalProcessTick(temporalTickInstanceId, body.projectId);
        if (!state) throw new HttpError(404, "Экземпляр Temporal-процесса не найден");
        json(response, 200, state);
        return;
      }

      const scheduledProcessId = routeParam(
        pathname,
        /^\/api\/v1\/internal\/processes\/([^/]+)\/scheduled-(?:start|cancel)$/,
      );
      if (request.method === "POST" && scheduledProcessId) {
        if (localIdentities && pathname.endsWith("/scheduled-start")) throw new HttpError(503, "Scheduled start требует квалифицированной индивидуальной service binding");
        if (!config.temporalEnabled || !config.temporalInternalToken) throw new HttpError(404, "Маршрут API не найден");
        const supplied = request.headers["x-agat-temporal-token"];
        if (typeof supplied !== "string" || !tokensEqual(supplied, config.temporalInternalToken)) {
          throw new HttpError(401, "Внутренний токен Temporal недействителен");
        }
        const body = await readJson<StartProcessInput & { projectId?: unknown }>(request, JSON_LIMIT_BYTES, true);
        if (typeof body.projectId !== "string") throw new HttpError(400, "projectId обязателен");
        const { projectId, ...input } = body;
        if (pathname.endsWith("/scheduled-cancel")) {
          json(response, 200, store.cancelScheduledProcess(scheduledProcessId, input, projectId, request.headers["idempotency-key"]));
          return;
        }
        const result = store.startScheduledProcess(scheduledProcessId, input, projectId,
          request.headers["idempotency-key"], {
            ...await scenarioContext(request), delivery: scheduleDelivery(request.headers["x-agat-schedule-delivery"]),
          });
        if (!result) throw new HttpError(404, "Процесс расписания не найден");
        json(response, 201, result);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/auth/config") {
        const realmMarker = "/realms/";
        const realmIndex = config.oidcIssuer.lastIndexOf(realmMarker);
        json(response, 200, {
          enabled: authenticationMode(config) === "oidc",
          mode: authenticationMode(config),
          deployment,
          url: authenticationMode(config) === "oidc" && realmIndex > 0 ? config.oidcIssuer.slice(0, realmIndex) : "",
          realm: authenticationMode(config) === "oidc" && realmIndex > 0 ? config.oidcIssuer.slice(realmIndex + realmMarker.length) : "",
          clientId: config.oidcClientId,
        });
        return;
      }

      if (pathname.startsWith("/api/v1/auth/local/")) {
        if (!localIdentities?.available) throw new HttpError(503, "Локальный вход не настроен");
        response.setHeader("cache-control", "no-store");
        if (request.method === "POST" && pathname === "/api/v1/auth/local/login") {
          if (request.headers.authorization !== undefined || request.headers["x-agat-admin-token"] !== undefined) throw new AuthenticationError(401, "Используйте индивидуальный ключ входа");
          const body = await readJson<{ token?: unknown }>(request, 4096);
          const result = localIdentities.login(request, typeof body.token === "string" ? body.token : "");
          response.setHeader("set-cookie", result.cookie);
          json(response, 200, { csrfToken: result.csrfToken });
        } else if (request.method === "GET" && pathname === "/api/v1/auth/local/session") {
          // An explicitly supplied invalid credential must never fall back to a cookie.
          if (request.headers.authorization !== undefined || request.headers["x-agat-admin-token"] !== undefined) throw new AuthenticationError(401, "Для UI session используйте cookie");
          const result = localIdentities.session(request);
          json(response, 200, { csrfToken: result.csrfToken });
        } else if (request.method === "POST" && pathname === "/api/v1/auth/local/logout") {
          localIdentities.assertOrigin(request);
          if (request.headers.authorization !== undefined) throw new AuthenticationError(401, "Logout требует UI session");
          response.setHeader("set-cookie", localIdentities.logout(request));
          closeInvalidIdentityStreams();
          noContent(response);
        } else throw new HttpError(404, "Маршрут локального входа не найден");
        return;
      }

      if (pathname === "/api/v1/auth/audit" || pathname === "/api/v1/auth/principals" || pathname.startsWith("/api/v1/auth/principals/") || pathname.startsWith("/api/v1/auth/credentials/")) {
        if (!localIdentities?.available) throw new HttpError(404, "Локальные идентичности выключены");
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true, true);
        response.setHeader("cache-control", "no-store");
        const subject = routeParam(pathname, /^\/api\/v1\/auth\/principals\/([^/]+)$/);
        const credentialSubject = routeParam(pathname, /^\/api\/v1\/auth\/principals\/([^/]+)\/credentials$/);
        const credentialAction = /^\/api\/v1\/auth\/credentials\/([^/]+)\/(revoke|rotate)$/.exec(pathname);
        if (pathname === "/api/v1/auth/audit" && request.method === "GET") json(response, 200, { events: store.listIdentityAudit(Number(url.searchParams.get("after") ?? 0) || 0) });
        else if (pathname === "/api/v1/auth/principals" && request.method === "GET") json(response, 200, { principals: localIdentities.listPrincipals() });
        else if (pathname === "/api/v1/auth/principals" && request.method === "POST") json(response, 201, localIdentities.createPrincipal(await readJson<CreateLocalPrincipal>(request)));
        else if (subject && request.method === "PATCH") {
          const principal = localIdentities.updatePrincipal(subject, await readJson<Partial<CreateLocalPrincipal> & { disabled?: boolean }>(request));
          store.enforceRunIdentities();
          closeInvalidIdentityStreams();
          json(response, 200, principal);
        } else if (credentialSubject && request.method === "GET") json(response, 200, { credentials: localIdentities.listCredentials(credentialSubject) });
        else if (credentialSubject && request.method === "POST") json(response, 201, localIdentities.issueCredential(credentialSubject, await readJson<IssueLocalCredential>(request)));
        else if (credentialAction && request.method === "POST") {
          const id = decodeURIComponent(credentialAction[1]!);
          const result = credentialAction[2] === "rotate" ? localIdentities.rotateCredential(id) : localIdentities.revokeCredential(id);
          store.enforceRunIdentities();
          const replacement = result && auth.credentialId === id && auth.identitySource === "local-session"
            ? localIdentities.login(request, result.token) : null;
          if (replacement) response.setHeader("set-cookie", replacement.cookie);
          closeInvalidIdentityStreams();
          if (result) json(response, 201, { ...result, ...(replacement ? { csrfToken: replacement.csrfToken } : {}) }); else noContent(response);
        } else throw new HttpError(405, "Метод управления доступом не поддерживается");
        return;
      }

      if (pathname.startsWith("/api/v1/chat/")) {
        if (!chat) throw new HttpError(404, "Диалоги не настроены");
        response.setHeader("cache-control", "no-store");
        if (request.method === "POST" && pathname === "/api/v1/chat/telegram/webhook") {
          const secret = request.headers["x-telegram-bot-api-secret-token"];
          chat.verifyWebhook(secret);
          chat.receiveTelegram(secret, await readJson(request, 64 * 1024, telegramNumbers));
          json(response, 200, { ok: true });
          return;
        }
        if (pathname.startsWith("/api/v1/chat/run-subscriptions/") && url.search &&
            !(request.method === "GET" && pathname.endsWith("/deliveries"))) {
          throw new HttpError(400, "Параметры запроса подписки не поддерживаются");
        }
        const telegramAdmin = /^\/api\/v1\/chat\/telegram\/(register|check|control|disable|enable|unregister)$/.test(pathname);
        if (telegramAdmin && url.search) throw new HttpError(400, "Параметры запроса для webhook не поддерживаются");
        const adminRoute = telegramAdmin || pathname === "/api/v1/chat/delivery-metrics";
        const roles = adminRoute ? ADMIN_ROLES : request.method === "GET" ? READ_ROLES : EXECUTE_ROLES;
        const auth = await authorize(request, config, identityProvider, roles, true);
        let input: unknown;
        if (request.method === "POST") input = await readJson(request, 64 * 1024, true);
        if (request.method === "GET" && pathname.endsWith("/deliveries")) {
          const { searchParams } = url;
          if ([...searchParams.keys()].some(k => k !== "before" && k !== "filter") ||
            searchParams.getAll("before").length > 1 || searchParams.getAll("filter").length > 1) {
            throw new HttpError(400, "Укажите только before и filter по одному разу");
          }
          input = { before: searchParams.get("before") ?? undefined, filter: searchParams.get("filter") ?? undefined };
        }
        if (request.method === "DELETE") {
          const turns = url.searchParams.getAll("turnId");
          if (turns.length > 1 || turns.length !== url.searchParams.size ||
              (turns.length === 1 && (!turns[0]?.trim() || turns[0].length > 120)) ||
              request.headers["transfer-encoding"] !== undefined || (request.headers["content-length"] ?? "0") !== "0") {
            throw new HttpError(400, "Для удаления диалога укажите только turnId последней реплики в адресе запроса");
          }
          input = {turnId: turns[0]};
        }
        if (request.method === "GET" && request.headers["x-agat-csrf-token"] !== undefined) {
          requireMatchingSession(request, auth, identityProvider, "Сеанс изменился. Обновите страницу.");
        }
        json(response, 200, await chat.request(auth, request.method ?? "", pathname, input,
          telegramAdmin ? requestAuthorizationGuards.get(request) : undefined));
        return;
      }

      if (pathname === "/api/v1/auth/channel-bindings" || pathname.startsWith("/api/v1/auth/channel-bindings/")) {
        if (!localIdentities?.available) throw new HttpError(404, "Локальные привязки выключены");
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const id = routeParam(pathname, /^\/api\/v1\/auth\/channel-bindings\/([^/]+)$/);
        const collection = pathname === "/api/v1/auth/channel-bindings";
        const query = bindingQuery(url.searchParams, request.method === "GET" && collection);
        const reauthorize = () => {
          requestAuthorizationGuards.get(request)?.();
          if (query) {
            const bot = config.chat?.enabled && config.chat.telegram;
            if (!bot || bot.project !== auth.projectId || bot.installation !== query.installationId) {
              throw new HttpError(409, "Установка Telegram изменилась. Обновите настройки диалогов.");
            }
          }
        };
        if (request.method === "GET" && collection) {
          const page = store.chatRead(() => {
            reauthorize();
            if (query || request.headers["x-agat-csrf-token"] !== undefined) {
              requireMatchingSession(request, auth, identityProvider, "Сеанс изменился. Обновите страницу.");
            }
            return query ? localIdentities.telegramBindingPage(auth.projectId, query.installationId, query.after)
              : { bindings: localIdentities.listBindings(auth.projectId) };
          });
          json(response, 200, page);
        } else if (request.method === "POST" && collection) {
          const body = await readJson<Omit<ChannelBinding, "id" | "projectId"> & { projectId?: string }>(request, 4096, true);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some(key => !["provider", "installationId", "externalUserId", "subject", "projectId"].includes(key))
            || (body.projectId !== undefined && typeof body.projectId !== "string")) {
            throw new HttpError(400, "Некорректные параметры привязки");
          }
          if (body.projectId !== undefined && body.projectId !== auth.projectId) throw new HttpError(403, "Проект привязки не совпадает с активным");
          if (query && (body.provider !== "telegram" || body.installationId !== query.installationId || body.projectId !== auth.projectId)) {
            throw new HttpError(409, "Проверьте проект и установку Telegram");
          }
          json(response, 201, localIdentities.createBinding({ ...body, projectId: auth.projectId }, reauthorize));
        } else if (request.method === "DELETE" && id) {
          if (await readText(request, 4096)) throw new HttpError(400, "Удаление привязки не принимает тело запроса");
          if (!channelBindingId.test(id) || !localIdentities.deleteBinding(id, auth.projectId, reauthorize, query?.installationId)) {
            throw new HttpError(404, "Привязка не найдена");
          }
          // The revocation is already committed. A later reconciliation failure is not a rejected DELETE.
          try { store.enforceRunIdentities(); }
          catch { throw new HttpError(503, "Привязка отозвана. Проверьте состояние активных запусков."); }
          noContent(response);
        } else throw new HttpError(405, "Метод привязки не поддерживается");
        return;
      }

      if (request.method === "GET" && (pathname === "/api/v1/capabilities" || pathname === "/api/v1/openapi.json")) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const operations = availableOperations(auth.roles).filter((item) => {
          if (!(identityProvider instanceof LocalIdentityProvider)) return true;
          try {
            identityProvider.authorizeOperation({ method: item.method, url: `/api/v1${item.path}` }, auth, item.roles);
            return true;
          } catch (error) {
            if (error instanceof AuthenticationError && error.status === 403) return false;
            throw error;
          }
        });
        if (pathname === "/api/v1/capabilities") {
          json(response, 200, { schemaVersion: 1, subject: auth.subject, projectId: auth.projectId, roles: [...auth.roles], operations });
        } else {
          const mode = authenticationMode(config);
          json(response, 200, invocationOpenApi(operations, mode === "legacy" && !config.adminToken ? "legacy-loopback" : mode));
        }
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/runs") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, { runs: store.getOverview(auth.projectId).runs });
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/approvals/history") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        response.setHeader("Cache-Control", "private, no-store");
        json(response, 200, store.listApprovalHistory(auth.projectId, url.searchParams));
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/approvals") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, { approvals: overviewApprovalItems(store, auth.projectId) });
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/auth/me") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false, true);
        const availableProjects = runWithPostgresSystemScope(() =>
          store.listProjects(hasGlobalProjectAccess(auth) ? undefined : auth.projectIds));
        const activeProjectId = availableProjects.some((project) => project.id === auth.projectId)
          ? auth.projectId
          : availableProjects[0]?.id ?? auth.projectId;
        json(response, 200, {
          subject: auth.subject,
          username: auth.username,
          email: auth.email,
          roles: [...auth.roles],
          projectIds: [...auth.projectIds],
          activeProjectId,
          local: auth.local,
          authenticationMode: authenticationMode(config),
          principalKind: auth.principalKind, identitySource: auth.identitySource, application: auth.application, scopes: auth.scopes ? [...auth.scopes] : undefined,
          globalProjectAccess: hasGlobalProjectAccess(auth),
        });
        return;
      }

      if (pathname === "/api/v1/deployment" || pathname === "/api/v1/deployment/preflight") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        if (request.method === "GET" && pathname === "/api/v1/deployment") {
          json(response, 200, deploymentStatus(auth.projectId, await liveRuntime(request)));
        }
        else if (request.method === "POST" && pathname === "/api/v1/deployment/preflight") {
          const body = await readJson<{ operations?: unknown }>(request);
          json(response, 200, deploymentPreflight(deploymentStatus(auth.projectId, await liveRuntime(request)), body.operations));
        } else throw new HttpError(405, "Метод не поддерживается");
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/overview") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        // liveRuntime refreshes local permissions after the asynchronous probe.
        const runtime = await liveRuntime(request);
        const ids = url.searchParams.getAll("instanceId");
        const requested = ids[0];
        if (ids.length > 1 || (requested !== undefined && !/^[a-zA-Z0-9_-]{1,80}$/.test(requested))) {
          throw new HttpError(400, "Нужен один номер экземпляра");
        }
        const overview = store.getOverview(auth.projectId);
        // A link can refer to a completed run beyond the overview window.
        // Keep the regular list and its counts unchanged.
        const linkedInstance = requested ? store.getProcessInstance(requested, auth.projectId) : undefined;
        const reportPack = store.getProcessPackHint("internal-report", auth.projectId);
        const mcp = overview.mcp && typeof overview.mcp === "object" ? overview.mcp as Record<string, unknown> : {};
        json(response, 200, {
          ...overview,
          linkedInstance,
          ...(authenticationMode(config) === "oidc" ? { oidcAccess: {
            subject: auth.subject, roles: [...auth.roles],
            globalProjectAccess: hasGlobalProjectAccess(auth), projectIds: [...auth.projectIds],
          } } : {}),
          ...(localIdentities ? { localAccess: {
            subject: auth.subject, roles: [...auth.roles], scopes: [...(auth.scopes ?? [])],
            globalProjectAccess: hasGlobalProjectAccess(auth), projectIds: [...auth.projectIds],
          } } : {}),
          reportPack: isDocumentReportPack(reportPack) ? reportPack : null,
          reportExampleEventId: reportPack?.version===1 ? lastPackEventId(store.db,auth.projectId) : undefined,
          reportUsageEnabled: reportUsageEnabled(auth),
          reportExampleAllowed: reportExampleAllowed(auth.projectId),
          reportOpeningEnabled: reportOpeningEnabled(auth.projectId),
          mcp: { ...mcp, enabled: config.mcpEnabled, sandbox: mcpGateway.sandboxSnapshot(),
            httpAccess:mcpHttpAccess(store,auth.projectId) },
          processRuntime: runtime,
          deployment: deploymentStatus(auth.projectId, runtime),
          ...(chat?.hasRunSubscriptions(auth) && { hasRunSubscriptions: true }),
        });
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/a2a") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        requireMatchingSession(request,auth,identityProvider,"Сессия изменилась. Откройте A2A заново.");
        const snapshot = store.getA2ASnapshot(auth.projectId);
        const {enabled,revision} = projectPolicy(store,auth.projectId,"agent");
        let push;
        try { push = projectPolicy(store,auth.projectId,"push"); }
        catch (error) {
          // Keep unrelated agent operations available if the independent
          // notification settings are invalid. Never infer an allow here.
          if (!(error instanceof TransferPolicyError && error.channel === "push" && error.status === 503)) throw error;
        }
        response.setHeader("cache-control","no-store");
        const endpoints = Array.isArray(snapshot.endpoints)
          ? snapshot.endpoints.map((item) => {
            const endpoint = item as Record<string, unknown>;
            const encodedId = encodeURIComponent(String(endpoint.id));
            return {
              ...endpoint,
              agentCardUrl: `${a2aPublicBaseUrl}/a2a/v1/endpoints/${encodedId}/agent-card.json`,
              interfaceUrl: `${a2aPublicBaseUrl}/a2a/v1/endpoints/${encodedId}`,
            };
          })
          : [];
        json(response, 200, {
          ...snapshot,
          enabled: config.a2aEnabled,
          outboundEnabled: config.a2aOutboundEnabled,
          directAccess: {projectId:auth.projectId, enabled, revision},
          pushAccess: push && {projectId:auth.projectId, enabled:push.enabled, revision:push.revision},
          ingress: localIdentities ? "local" : config.a2aEnabled ? "active" : "disabled",
          loopbackOutboundAllowed: config.a2aAllowLoopbackOutbound,
          publicBaseUrl: a2aPublicBaseUrl,
          endpoints,
        });
        return;
      }

      // Local receipt lookup must not contact the remote (including OAuth)
      // or replace the last confirmed state, even when outbound is enabled.
      const messageReceipt = /^\/api\/v1\/a2a\/remotes\/([^/]+)\/outbound-messages\/([^/]+)$/.exec(pathname);
      if (request.method === "GET" && messageReceipt) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        // This route is for UUIDs generated by the form. Never place
        // arbitrary text from custom message identifiers in the URL.
        const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
        if (!valid.test(messageReceipt[1]!) || !valid.test(messageReceipt[2]!)) throw new HttpError(400, "Проверьте идентификаторы A2A");
        const task = store.getDirectA2AReceipt(messageReceipt[1]!, messageReceipt[2]!, auth.projectId);
        if (!task) throw new HttpError(404, "Запись отправки A2A не найдена");
        response.setHeader("Cache-Control", "no-store");
        json(response, 200, task);
        return;
      }
      const localOutboundId = routeParam(pathname, /^\/api\/v1\/a2a\/outbound-tasks\/([^/]+)$/);
      if (request.method === "GET" && localOutboundId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const task = store.getA2AOutboundTask(localOutboundId, auth.projectId);
        if (!task) throw new HttpError(404, "Исходящая задача A2A не найдена");
        json(response, 200, task);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/a2a/endpoints") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateA2AEndpointInput>(request);
        json(response, 201, store.createA2AEndpoint(body, auth.projectId, auth.username));
        return;
      }

      const rotateA2AEndpointId = routeParam(pathname, /^\/api\/v1\/a2a\/endpoints\/([^/]+)\/token\/rotate$/);
      if (request.method === "POST" && rotateA2AEndpointId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const rotated = store.rotateA2AEndpointToken(rotateA2AEndpointId, auth.projectId, auth.username);
        if (!rotated) throw new HttpError(404, "A2A endpoint не найден");
        json(response, 200, rotated);
        return;
      }

      const manageA2AEndpointId = routeParam(pathname, /^\/api\/v1\/a2a\/endpoints\/([^/]+)$/);
      if (request.method === "PATCH" && manageA2AEndpointId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<UpdateA2AEndpointInput>(request);
        const updated = store.updateA2AEndpoint(manageA2AEndpointId, body, auth.projectId, auth.username);
        if (!updated) throw new HttpError(404, "A2A endpoint не найден");
        json(response, 200, updated);
        return;
      }
      if (request.method === "DELETE" && manageA2AEndpointId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (!store.deleteA2AEndpoint(manageA2AEndpointId, auth.projectId, auth.username)) {
          throw new HttpError(404, "A2A endpoint не найден");
        }
        noContent(response);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/a2a/remotes") {
        if (!config.a2aOutboundEnabled) throw new HttpError(503, "Outbound A2A выключен централизованной конфигурацией");
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const revision = requireTransfer(store,auth.projectId,"agent");
        const check = () => requireTransfer(store,auth.projectId,"agent",revision);
        const body = await readJson<CreateA2ARemoteInput>(request);
        checkTransferRevision("agent",revision,body?.expectedPolicyRevision);
        if (typeof body.agentCardUrl !== "string" || !body.auth) throw new HttpError(400, "agentCardUrl и auth обязательны");
        if (body.auth.mode === "oauth2_token_exchange") {
          if (!auth.roles.has("admin")) {
            throw new HttpError(403, "Delegated OAuth A2A peer может настраивать только admin");
          }
          if (typeof body.auth.tokenUrl === "string") {
            check();
            await validateA2AOutboundTarget(body.auth.tokenUrl, a2aOutboundPolicy);
          }
        }
        check();
        const discovered = await discoverA2ARemote(body.agentCardUrl, body.skillId, a2aOutboundPolicy,
          { beforeInterfaceLookup:check, dispatch:start=>store.withA2AHttp(auth.projectId,"agent",revision,start) });
        json(response, 201, store.createA2ARemote(body, discovered, auth.projectId, connectionActor(auth),revision));
        return;
      }

      const reviewRemoteId = routeParam(pathname, /^\/api\/v1\/a2a\/remotes\/([^/]+)\/message:review$/);
      const invokeA2ARemoteId = reviewRemoteId ?? routeParam(pathname, /^\/api\/v1\/a2a\/remotes\/([^/]+)\/message:send$/);
      if (request.method === "POST" && invokeA2ARemoteId) {
        if (!config.a2aOutboundEnabled) throw new HttpError(503, "Outbound A2A выключен централизованной конфигурацией");
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const revision = requireTransfer(store,auth.projectId,"agent");
        const remote = store.getA2ARemoteConnection(invokeA2ARemoteId, auth.projectId, true);
        const remoteAuth = store.getA2ARemoteAuth(invokeA2ARemoteId, auth.projectId);
        if (!remote || !remoteAuth) throw new HttpError(404, "Outbound A2A peer не найден или выключен");
        const input = await readJson<A2AOutboundInvocationInput | {request:A2AOutboundInvocationInput;reviewSha256:string}>(
          request,A2A_JSON_LIMIT_BYTES,true);
        if (!input || typeof input!=="object" || Array.isArray(input)) throw new HttpError(400,"Проверьте поручение A2A");
        // The reviewed envelope has no top-level message. An older server
        // cannot send it while overlooking a missing or changed review.
        const reviewed="request" in input || "reviewSha256" in input;
        if (reviewed && (reviewRemoteId || !("request" in input) || Object.keys(input).length!==2 ||
            typeof input.reviewSha256!=="string" || !/^[0-9a-f]{64}$/.test(input.reviewSha256))) {
          throw new HttpError(400,"Проверьте подтверждение передачи A2A");
        }
        const body = "request" in input ? input.request : input;
        if ((reviewed || reviewRemoteId) && (body?.expectedUpdatedAt===undefined || body.expectedPolicyRevision===undefined)) {
          throw new HttpError(400,"Для сверки нужны версии разрешения и регистрации A2A");
        }
        checkTransferRevision("agent",revision,body?.expectedPolicyRevision);
        if (body?.expectedUpdatedAt !== undefined && body.expectedUpdatedAt !== remote.updatedAt) {
          throw A2AOutboundConflict.registrationChanged();
        }
        const normalized = normalizeA2ASendMessageRequest(body, {
          inputModes: remote.inputModes,
          outputModes: remote.outputModes,
          maxInputCharacters: 100_000,
          fileArtifactsEnabled: remote.allowFileArtifacts,
          maxFileBytes: 2_000_000,
          maxFiles: 8,
          pushNotificationsEnabled: false,
        });
        if (normalized.message.messageId.startsWith("agat-draft-")) throw new HttpError(400, "Зарезервированный messageId A2A");
        const outboundRequest: Record<string, unknown> = {
          message: normalized.message,
          configuration: {
            acceptedOutputModes: body.configuration?.acceptedOutputModes ?? remote.outputModes,
            historyLength: normalized.historyLength,
            returnImmediately: normalized.returnImmediately,
          },
          ...(body.metadata ? { metadata: body.metadata } : {}),
          // Preserve the exact body hash (including the registered tenant) in the receipt.
          ...(remote.tenant ? {tenant:remote.tenant} : {}),
        };
        // Local credentials participate in the content check only. Never
        // delegate them to an OAuth endpoint.
        const bearer = bearerToken(request.headers.authorization);
        const subjectToken = auth.local ? null : bearer;
        const admin = request.headers["x-agat-admin-token"];
        const csrf = request.headers["x-agat-csrf-token"];
        const summary = reviewDirectMessage(remote,revision,auth,remoteAuth,
          [bearer,typeof admin==="string" ? admin : null,typeof csrf==="string" ? csrf : null],normalized,outboundRequest);
        if (reviewRemoteId) {
          store.checkA2ATransfer(remote,"agent",revision);
          if (remoteAuth.mode==="oauth2_token_exchange" && !subjectToken) throw new HttpError(403,"Для делегирования нужен вход через OIDC");
          response.setHeader("content-location",pathname);
          response.setHeader("x-agat-project-id",auth.projectId);
          response.setHeader("cache-control","no-store");
          json(response,200,summary);
          return;
        }
        if (!reviewed && summary.files.some(file=>file.inspection==="opaque")) {
          throw new DirectMessageError(409,"A2A_FILE_REVIEW_REQUIRED","Подтвердите точный состав вложений. Автоматическая проверка их формата недоступна.");
        }
        if ("request" in input && input.reviewSha256!==summary.reviewSha256) {
          throw new DirectMessageError(409,"A2A_REVIEW_CHANGED","Поручение или получатель изменились. Проверьте передачу заново.");
        }
        let localId: string | undefined;
        let handedOff = false;
        try {
          const check = () => store.checkA2ATransfer(remote,"agent",revision);
          check();
          const upstream = await invokeA2ARemote(remote, remoteAuth, subjectToken, "message:send", outboundRequest,
            a2aOutboundPolicy, {
              beforeExchange: check, afterExchange: check,
              beforeSend: () => {
                localId = store.reserveDirectA2A(remote,outboundRequest,{subject:auth.subject,display:auth.username},
                  remoteAuth.mode === "oauth2_token_exchange",revision);
              },
              dispatch:start=>store.withA2AHttp(auth.projectId,"agent",revision,()=>{
                requestAuthorizationGuards.get(request)?.();
                start();
              },remote),
              // The OAuth exchange has a distinct HTTP request.
              onRequestCreated:()=>{ handedOff = true; },
            });
          if (!localId) throw new Error("Нет записи об отправке A2A");
          const outboundTask = store.saveDirectA2AResult(remote, localId, upstream);
          json(response, 200, { outboundTask, response: upstream });
        } catch (error) {
          if (!localId) throw error;
          if (!handedOff) {
            store.markDirectA2ANotSent(remote,localId);
            throw error;
          }
          json(response, 502, { code: "A2A_OUTCOME_UNKNOWN", outboundTaskId: localId,
            error: "Не удалось подтвердить результат отправки. Перед повтором проверьте историю A2A. Номер записи " + localId });
        }
        return;
      }

      const outboundTaskMatch = /^\/api\/v1\/a2a\/remotes\/([^/]+)\/outbound-tasks\/([^/:]+)(:cancel)?$/.exec(pathname);
      if (outboundTaskMatch?.[1] && outboundTaskMatch[2]
        && (request.method === "GET" && !outboundTaskMatch[3] || request.method === "POST" && outboundTaskMatch[3] === ":cancel")) {
        if (!config.a2aOutboundEnabled) throw new HttpError(503, "Outbound A2A выключен централизованной конфигурацией");
        const cancelling = outboundTaskMatch[3] === ":cancel";
        const auth = await authorize(
          request,
          config,
          identityProvider,
          cancelling ? EXECUTE_ROLES : READ_ROLES,
          cancelling,
        );
        const remoteId = decodeURIComponent(outboundTaskMatch[1]);
        const outboundTaskId = decodeURIComponent(outboundTaskMatch[2]);
        const outboundTask = store.getA2AOutboundTask(outboundTaskId, auth.projectId);
        if (!outboundTask || outboundTask.remoteId !== remoteId || typeof outboundTask.remoteTaskId !== "string") {
          throw new HttpError(404, "Outbound A2A task не найден");
        }
        const draft = String(outboundTask.clientMessageId).startsWith("agat-draft-");
        const channel = draft ? "model" : "agent";
        const revision = requireTransfer(store,auth.projectId,channel);
        const remote = store.getA2ARemoteConnection(remoteId, auth.projectId, true);
        const remoteAuth = store.getA2ARemoteAuth(remoteId, auth.projectId);
        if (!remote || !remoteAuth) {
          throw new HttpError(404, "Outbound A2A task не найден");
        }
        const subjectToken = auth.local ? null : bearerToken(request.headers.authorization);
        const remoteTaskId = encodeURIComponent(outboundTask.remoteTaskId);
        const check = () => {
          if (remote.authMode !== remoteAuth.mode || (draft && (!supportsDraft(remote) ||
              store.getA2ARemoteAuth(remoteId, auth.projectId)?.bearerToken !== remoteAuth.bearerToken))) {
            throw new HttpError(409, "Подключение A2A изменилось");
          }
          store.checkA2ATransfer(remote,channel,revision);
        };
        check();
        const upstream = await invokeA2ARemote(
          remote,
          remoteAuth,
          subjectToken,
          cancelling ? `tasks/${remoteTaskId}:cancel` : `tasks/${remoteTaskId}`,
          cancelling ? {} : null,
          a2aOutboundPolicy,
          { omitTaskHistory:draft,beforeExchange:check,afterExchange:check,beforeSend:check,
            dispatch:start=>store.withA2AHttp(auth.projectId,channel,revision,start,remote) },
        );
        // Task cancellation has no historyLength. Peers including Agat can
        // return the input message here. Never mirror it to a draft reader.
        if (draft && cancelling) delete upstream.history;
        validateA2AOutboundResponse({ task: upstream }, remote);
        const updated = store.updateA2AOutboundTask(remote.id, outboundTask.remoteTaskId, upstream, auth.projectId, outboundTaskId,
          {updatedAt: remote.updatedAt, cancelling});
        if (!updated) throw new HttpError(404, "Outbound A2A task не найден");
        json(response, 200, { outboundTask: updated, response: upstream });
        return;
      }

      const manageA2ARemoteId = routeParam(pathname, /^\/api\/v1\/a2a\/remotes\/([^/]+)$/);
      if (request.method === "PATCH" && manageA2ARemoteId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<UpdateA2ARemoteInput>(request);
        if (body.skillId !== undefined) throw new HttpError(400, "Skill outbound peer неизменяем; создайте новую запись");
        let revision: number | undefined;
        if (body.auth?.mode === "oauth2_token_exchange") {
          if (!auth.roles.has("admin")) {
            throw new HttpError(403, "Delegated OAuth A2A peer может настраивать только admin");
          }
          revision = requireTransfer(store,auth.projectId,"agent");
          checkTransferRevision("agent",revision,body.expectedPolicyRevision);
          if (typeof body.auth.tokenUrl === "string") {
            await validateA2AOutboundTarget(body.auth.tokenUrl, a2aOutboundPolicy);
          }
        }
        const updated = store.updateA2ARemote(manageA2ARemoteId, body, auth.projectId, connectionActor(auth),revision);
        if (!updated) throw new HttpError(404, "Outbound A2A peer не найден");
        json(response, 200, updated);
        return;
      }
      if (request.method === "DELETE" && manageA2ARemoteId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const revisions = url.searchParams.getAll("expectedUpdatedAt");
        if (revisions.length > 1) throw new HttpError(400, "Передайте одну версию регистрации A2A");
        if (!store.deleteA2ARemote(manageA2ARemoteId, auth.projectId, connectionActor(auth), revisions[0])) {
          throw new HttpError(404, "Outbound A2A peer не найден");
        }
        noContent(response);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/projects") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false, true);
        const projects = runWithPostgresSystemScope(() =>
          store.listProjects(hasGlobalProjectAccess(auth) ? undefined : auth.projectIds));
        json(response, 200, {
          projects,
          activeProjectId: projects.some((project) => project.id === auth.projectId)
            ? auth.projectId
            : projects[0]?.id ?? auth.projectId,
        });
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/projects") {
        await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<CreateProjectInput>(request);
        json(response, 201, runWithPostgresSystemScope(() => store.createProject(body)));
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/fleet") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, runWithPostgresSystemScope(() => store.getFleetSnapshot(auth.projectId)));
        return;
      }

      if (request.method === "PATCH" && pathname === "/api/v1/fleet/project-policy") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<ProjectFleetPolicyInput>(request);
        json(response, 200, store.updateProjectFleetPolicy(body, auth.projectId, auth.username));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/fleet/releases") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<RegisterWorkerReleaseInput>(request);
        json(response, 201, runWithPostgresSystemScope(() => store.registerWorkerRelease(body, auth.username)));
        return;
      }

      const revokeReleaseId = routeParam(pathname, /^\/api\/v1\/fleet\/releases\/([^/]+)\/revoke$/);
      if (request.method === "POST" && revokeReleaseId) {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<{ reason?: string }>(request);
        if (!body.reason?.trim()) throw new HttpError(400, "Причина revoke release обязательна");
        const revoked = runWithPostgresSystemScope(() =>
          store.revokeWorkerRelease(revokeReleaseId, body.reason!, auth.username));
        if (!revoked) throw new HttpError(404, "Активный worker release не найден");
        noContent(response);
        return;
      }

      if (request.method === "PUT" && pathname === "/api/v1/fleet/rollouts") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<WorkerRolloutInput>(request);
        json(response, 200, runWithPostgresSystemScope(() =>
          store.updateWorkerRollout(body, auth.projectId, auth.username)));
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/fleet/siem/dead-letters") {
        const auth = await authorize(request, config, identityProvider, ["admin", "auditor"], true);
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
        json(response, 200, {
          deadLetters: runWithPostgresSystemScope(() => store.listAuditExportDeadLetters(
            hasGlobalProjectAccess(auth) ? undefined : auth.projectId,
            Number.isFinite(limit) ? limit : 100,
          )),
        });
        return;
      }

      const replaySiemEventId = routeParam(pathname, /^\/api\/v1\/fleet\/siem\/dead-letters\/(\d+)\/replay$/);
      if (request.method === "POST" && replaySiemEventId) {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<{ reason?: string; confirm?: string }>(request);
        if (body.confirm !== "REPLAY_SIEM_DEAD_LETTER" || !body.reason?.trim()) {
          throw new HttpError(400, "Replay требует reason и confirm=REPLAY_SIEM_DEAD_LETTER");
        }
        const replayed = runWithPostgresSystemScope(() => store.replayAuditExportDeadLetter(
          Number(replaySiemEventId),
          auth.username,
          body.reason!,
        ));
        if (!replayed) throw new HttpError(404, "Открытый SIEM dead-letter не найден");
        json(response, 202, { eventId: Number(replaySiemEventId), status: "pending" });
        return;
      }

      const resolveSiemEventId = routeParam(pathname, /^\/api\/v1\/fleet\/siem\/dead-letters\/(\d+)\/resolve$/);
      if (request.method === "POST" && resolveSiemEventId) {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<{ reason?: string; confirm?: string }>(request);
        if (body.confirm !== "RESOLVE_SIEM_DEAD_LETTER" || !body.reason?.trim()) {
          throw new HttpError(400, "Resolve требует reason и confirm=RESOLVE_SIEM_DEAD_LETTER");
        }
        const resolved = runWithPostgresSystemScope(() => store.resolveAuditExportDeadLetter(
          Number(resolveSiemEventId),
          auth.username,
          body.reason!,
        ));
        if (!resolved) throw new HttpError(404, "Открытый SIEM dead-letter не найден");
        json(response, 200, { eventId: Number(resolveSiemEventId), status: "resolved" });
        return;
      }

      const nodeRingId = routeParam(pathname, /^\/api\/v1\/fleet\/nodes\/([^/]+)\/ring$/);
      if (request.method === "PATCH" && nodeRingId) {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<{ ring?: string }>(request);
        if (!body.ring) throw new HttpError(400, "rollout ring обязателен");
        const node = runWithPostgresSystemScope(() => store.setNodeRolloutRing(nodeRingId, body.ring!, auth.username));
        if (!node) throw new HttpError(404, "Worker-узел не найден");
        json(response, 200, node);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/agents") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, { agents: store.listAgents(auth.projectId) });
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/credentials") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        // The editor checks its active tab before sending the new value.
        // Keep ordinary read-only clients compatible without this header.
        if (request.headers["x-agat-csrf-token"] !== undefined) {
          requireMatchingSession(request, auth, identityProvider, "Сеанс изменился. Откройте реквизиты заново.");
        }
        json(response, 200, { credentials: store.listCredentials(auth.projectId) });
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/credentials") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateCredentialInput>(request, JSON_LIMIT_BYTES, true);
        json(response, 201, store.createCredential(body, auth.projectId));
        return;
      }

      const credentialId = routeParam(pathname, /^\/api\/v1\/credentials\/([^/]+)$/);
      if (request.method === "PATCH" && credentialId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<UpdateCredentialInput>(request, JSON_LIMIT_BYTES, true);
        const updated = store.updateCredential(credentialId, body, auth.projectId);
        if (!updated) throw new HttpError(404, "Credentials не найдены");
        json(response, 200, updated);
        return;
      }
      if (request.method === "DELETE" && credentialId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const versions = url.searchParams.getAll("expectedUpdatedAt");
        const invalid = url.searchParams.getAll("expectedInvalidScope");
        if (versions.length > 1 || invalid.length > 1 || (invalid.length && !["true", "false"].includes(invalid[0]!))) {
          throw new HttpError(400, "Передайте одну версию и одно состояние области реквизитов");
        }
        if (!store.deleteCredential(credentialId, auth.projectId, {
          expectedUpdatedAt: versions[0], expectedInvalidScope: invalid.length ? invalid[0] === "true" : undefined,
        })) throw new HttpError(404, "Credentials не найдены");
        noContent(response);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/mcp/servers") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, {
          enabled: config.mcpEnabled,
          sandbox: mcpGateway.sandboxSnapshot(),
          servers: mcpGateway.listServers(auth.projectId),
          httpAccess:mcpHttpAccess(store,auth.projectId),
          policy: store.getMcpPolicySnapshot(auth.projectId),
        });
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/mcp/policy") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, store.getMcpPolicySnapshot(auth.projectId));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/mcp/policy/preview") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<{ document?: unknown }>(request);
        json(response, 200, store.previewMcpPolicy(body.document, auth.projectId));
        return;
      }

      if (request.method === "PUT" && pathname === "/api/v1/mcp/policy") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<{ document?: unknown; baseSha256?: unknown }>(request);
        if (typeof body.baseSha256 !== "string") throw new HttpError(400, "baseSha256 обязателен");
        json(response, 200, store.activateMcpPolicy(body.document, body.baseSha256, auth.projectId, {
          subject: auth.subject,
          display: auth.username,
        }));
        return;
      }

      const releaseMcpDeny = pathname === "/api/v1/mcp/emergency-deny/release";
      if (request.method === "PUT" && (pathname === "/api/v1/mcp/emergency-deny" || releaseMcpDeny)) {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<{ enabled?: unknown; reason?: unknown; expectedRevision?: unknown }>(
          request, JSON_LIMIT_BYTES, true);
        if (!hasInstallationAdminAccess(auth)) throw new HttpError(403, "Аварийный запрет MCP доступен только администратору установки");
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Ожидается объект");
        const { enabled, reason, expectedRevision } = body;
        if (typeof enabled !== "boolean") throw new HttpError(400, "enabled должен быть boolean");
        if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 500) {
          throw new HttpError(400, "Укажите причину длиной до 500 символов");
        }
        if (releaseMcpDeny && enabled) throw new HttpError(400, "Для снятия запрета требуется enabled=false");
        // An emergency stop must remain available without a prior read.
        if (!enabled && expectedRevision === undefined) throw new McpEmergencyConflict();
        if (expectedRevision !== undefined && (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision))) {
          throw new HttpError(400, "Неверная версия аварийного запрета MCP");
        }
        // The flag and the pending calls in every project must change in one transaction.
        json(response, 200, runWithPostgresSystemScope(() => store.setMcpEmergencyDeny(enabled, reason, {
          subject: auth.subject,
          display: auth.username,
        }, expectedRevision)));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/mcp/servers") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateMcpServerInput>(request, JSON_LIMIT_BYTES, "round-trip");
        if ((body.transport && body.transport !== "http") || body.sandbox) {
          if (!hasInstallationAdminAccess(auth)) throw new HttpError(403, "Изолированные MCP tools может настраивать только администратор установки");
        }
        json(response, 201, await mcpGateway.createServer(body, auth.projectId, connectionActor(auth)));
        return;
      }

      const syncMcpServerId = routeParam(pathname, /^\/api\/v1\/mcp\/servers\/([^/]+)\/sync$/);
      if (request.method === "POST" && syncMcpServerId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<Record<string,unknown>>(request,1024,"unsigned-integer");
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400,"Проверьте параметры синхронизации MCP");
        const {expectedPolicyRevision,expectedSettingsRevision,expectedTransport} = body;
        let expected;
        if (Object.keys(body).length) {
          if (Object.keys(body).length !== 2 || typeof expectedSettingsRevision !== "string" ||
              !/^[0-9a-f]{64}$/.test(expectedSettingsRevision)) {
            throw new HttpError(400,"Укажите версию настроек сервера MCP");
          }
          if (expectedTransport === "stdio") expected = {expectedSettingsRevision,expectedTransport:"stdio" as const};
          else if (typeof expectedPolicyRevision === "number") {
            expected = {expectedSettingsRevision,expectedPolicyRevision,expectedTransport:"http" as const};
          } else throw new HttpError(400,"Укажите версию разрешения HTTP или проверку STDIO");
        }
        const synced = await mcpGateway.syncServer(syncMcpServerId,auth.projectId,expected,server => {
          if (!hasInstallationAdminAccess(auth) && isManagedStdio(server.sandbox)) {
            throw new HttpError(403, "Запуск проверки MCP STDIO доступен только администратору установки");
          }
        });
        if (!synced) throw new HttpError(404, "MCP-сервер не найден");
        json(response, 200, synced);
        return;
      }

      const mcpToolPolicyMatch = /^\/api\/v1\/mcp\/servers\/([^/]+)\/tools\/([^/]+)$/.exec(pathname);
      if (request.method === "PATCH" && mcpToolPolicyMatch?.[1] && mcpToolPolicyMatch[2]) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<{ policy?: McpToolPolicy }>(request);
        if (!body.policy) throw new HttpError(400, "policy обязательна");
        const updated = mcpGateway.setToolPolicy(
          decodeURIComponent(mcpToolPolicyMatch[1]),
          decodeURIComponent(mcpToolPolicyMatch[2]),
          body.policy,
          auth.projectId,
          connectionActor(auth),
        );
        if (!updated) throw new HttpError(404, "MCP-сервер не найден");
        json(response, 200, updated);
        return;
      }

      const mcpServerId = routeParam(pathname, /^\/api\/v1\/mcp\/servers\/([^/]+)$/);
      if (request.method === "PATCH" && mcpServerId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<UpdateMcpServerInput>(request, JSON_LIMIT_BYTES, "round-trip");
        const current = mcpGateway.listServers(auth.projectId).find((item) => item.id === mcpServerId);
        if (!current) throw new HttpError(404, "MCP-сервер не найден");
        if ((current.transport !== "http" || (body.transport && body.transport !== "http") || body.sandbox !== undefined)
          && !hasInstallationAdminAccess(auth)) {
          throw new HttpError(403, "Изолированные MCP tools может настраивать только администратор установки");
        }
        const updated = mcpGateway.updateServer(mcpServerId, body, auth.projectId, connectionActor(auth));
        if (!updated) throw new HttpError(404, "MCP-сервер не найден");
        json(response, 200, updated);
        return;
      }
      if (request.method === "DELETE" && mcpServerId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const current = mcpGateway.listServers(auth.projectId).find((item) => item.id === mcpServerId);
        if (!current) throw new HttpError(404, "MCP-сервер не найден");
        if (current.transport !== "http" && !hasInstallationAdminAccess(auth)) {
          throw new HttpError(403, "Изолированные MCP tools может удалять только администратор установки");
        }
        const revisions = url.searchParams.getAll("expectedRemovalRevision");
        if (revisions.length > 1 || revisions.length === 1 && revisions[0] !== current.removalRevision) {
          throw new McpSettingsConflict();
        }
        if (!mcpGateway.deleteServer(mcpServerId, auth.projectId, String(current.removalRevision), connectionActor(auth))) {
          throw new HttpError(404, "MCP-сервер не найден");
        }
        noContent(response);
        return;
      }

      const workspaceCallId = routeParam(pathname, /^\/api\/v1\/mcp\/tool-calls\/([^/]+)\/workspace-evidence$/);
      if (request.method === "GET" && workspaceCallId) {
        const auth = await authorize(request, config, identityProvider, EXPORT_ROLES, true);
        requireMatchingSession(request, auth, identityProvider, "Сеанс изменился. Откройте проверку Git заново.");
        const evidence = store.developerWorkspaceEvidence(workspaceCallId, auth.projectId);
        if (!evidence) throw new HttpError(404, "Результат проверки патча не найден");
        json(response, 200, evidence);
        return;
      }

      const httpActionId = routeParam(pathname, /^\/api\/v1\/http-actions\/([^/]+)\/reconcile$/);
      if (request.method === "POST" && httpActionId) {
        const auth = await authorize(request, config, identityProvider, APPROVE_ROLES, true);
        const input = await readJson<unknown>(request, 2048, true);
        const receipt = store.reconcileHttpAction(httpActionId, auth.projectId, {subject: auth.subject, display: auth.username}, input);
        if (!receipt) throw new HttpError(404, "HTTP-операция не найдена");
        json(response, 200, {runId: (input as {runId: string}).runId, stageId: httpActionId, receipt});
        return;
      }

      const reconcileCallId = routeParam(pathname, /^\/api\/v1\/mcp\/tool-calls\/([^/]+)\/reconcile$/);
      if (request.method === "POST" && reconcileCallId) {
        const auth = await authorize(request, config, identityProvider, APPROVE_ROLES, true);
        const input = await readJson<unknown>(request, 2048, true);
        const receipt = store.reconcileMcpCall(reconcileCallId, auth.projectId, {subject: auth.subject, display: auth.username}, input);
        if (!receipt) throw new HttpError(404, "Вызов не найден");
        json(response, 200, receipt);
        return;
      }

      const mcpDecisionCallId = routeParam(pathname, /^\/api\/v1\/mcp\/tool-calls\/([^/]+)\/decision$/);
      if (request.method === "POST" && mcpDecisionCallId) {
        const auth = await authorize(request, config, identityProvider, APPROVE_ROLES, true);
        const body = approvalDecision(await readJson<unknown>(request));
        const currentApproval = overviewApprovalItems(store, auth.projectId)
          .find((item) => approvalMatches(item, "mcp_tool", "callId", mcpDecisionCallId));
        if (!currentApproval) throw new HttpError(404, "MCP approval не найден, истёк или уже обработан");
        const required = currentApproval as { requiredApprovals?: number; risk?: string; riskTier?: string };
        if (body.decision === "approve" && auth.local && (Number(required.requiredApprovals) > 1 || required.risk === "destructive" || required.riskTier === "critical")) {
          throw new HttpError(403, "Critical/four-eyes approval требует отдельно квалифицированного OIDC assurance");
        }
        const result = await mcpGateway.decideCall(
          mcpDecisionCallId,
          body.decision,
          auth.projectId,
          { subject: auth.subject, display: auth.username },
          (outcome, snapshot) => {
            // Policy can become stricter between reading the inbox and locking the call.
            if (body.decision === "approve" && auth.local && Number(outcome.requiredApprovals) > 1) {
              throw new HttpError(403, "Critical/four-eyes approval требует отдельно квалифицированного OIDC assurance");
            }
            store.recordPlatformEvent(
              "approval.decision.recorded",
              body.decision === "reject" ? "MCP-запрос отклонён оператором" : "MCP-запрос согласован оператором",
              approvalDecisionAuditData({
                projectId: auth.projectId,
                approval: snapshot,
                decision: body,
                outcome,
                actorSubject: auth.subject,
                actorDisplay: auth.username,
              }),
              body.decision === "reject" ? "warn" : "info",
            );
          },
        );
        json(response, result.status === "waiting_approval" || result.status === "executing" ? 202 : 200, result);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/local-workers") {
        await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, await localWorkerLauncher.snapshot());
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/local-workers") {
        await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<LaunchLocalWorkersInput>(request);
        const pool = await localWorkerLauncher.launch(body);
        store.recordPlatformEvent(
          "local-worker.pool.created",
          `Запущен локальный worker-пул «${pool.name}»`,
          { poolId: pool.id, model: pool.model, workers: pool.workers, concurrency: pool.concurrency },
        );
        json(response, 201, pool);
        return;
      }

      const localWorkerAction = /^\/api\/v1\/local-workers\/([^/]+)\/(start|stop)$/.exec(pathname);
      if (request.method === "POST" && localWorkerAction?.[1] && localWorkerAction[2]) {
        await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const poolId = decodeURIComponent(localWorkerAction[1]);
        const action = localWorkerAction[2];
        const pool = action === "start"
          ? await localWorkerLauncher.startPool(poolId)
          : await localWorkerLauncher.stopPool(poolId);
        if (action === "stop") store.markWorkerPoolOffline(pool.id);
        store.recordPlatformEvent(
          action === "start" ? "local-worker.pool.started" : "local-worker.pool.stopped",
          `${action === "start" ? "Запущен" : "Остановлен"} локальный worker-пул «${pool.name}»`,
          { poolId: pool.id, model: pool.model, workers: pool.workers },
        );
        json(response, 200, pool);
        return;
      }

      const localWorkerPoolId = routeParam(pathname, /^\/api\/v1\/local-workers\/([^/]+)$/);
      if (request.method === "DELETE" && localWorkerPoolId) {
        await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const pool = await localWorkerLauncher.deletePool(localWorkerPoolId);
        store.deleteWorkerPoolNodes(pool.id);
        store.recordPlatformEvent(
          "local-worker.pool.deleted",
          `Удалён локальный worker-пул «${pool.name}»`,
          { poolId: pool.id, model: pool.model, workers: pool.workers },
          "warn",
        );
        json(response, 200, pool);
        return;
      }

      const policyChannel = pathname === "/api/v1/connections/model-policy" ? "model"
        : pathname === "/api/v1/connections/agent-policy" ? "agent"
        : pathname === "/api/v1/connections/push-policy" ? "push"
        : pathname === "/api/v1/connections/mcp-policy" ? "mcp" : null;
      if (policyChannel && (request.method === "GET" || request.method === "PUT")) {
        const auth = await authorize(request,config,identityProvider,ADMIN_ROLES,true);
        requireMatchingSession(request,auth,identityProvider,"Сессия изменилась. Проверьте разрешение заново.");
        if (url.searchParams.size) throw new HttpError(400,"Параметры политики берутся из текущего проекта");
        const policy = request.method === "GET" ? projectPolicy(store,auth.projectId,policyChannel)
          : setProjectPolicy(store,auth.projectId,policyChannel,connectionActor(auth),await readJson<unknown>(request,1024,"unsigned-integer"));
        response.setHeader("content-location",pathname);
        response.setHeader("x-agat-project-id",auth.projectId);
        json(response,200,policy);
        return;
      }
      if (pathname === "/api/v1/connections" && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const query = connectionQuery(url.searchParams);
        if (!query) throw new HttpError(400, "Проверьте вид подключения и указатель страницы");
        json(response, 200, connectionPage(store, auth.projectId, config, query));
        return;
      }
      const status = /^\/api\/v1\/connections\/([^/]+)\/([^/]+)\/status$/.exec(pathname);
      if (status && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const target = connectionTarget(status[1]!, status[2]!);
        if (!target || url.searchParams.size) throw new HttpError(400, "Проверьте вид и идентификатор подключения");
        const result = connectionStatus(store,auth.projectId,config,target,
          target.kind==="mcp" ? mcpGateway.sandboxSnapshot() : null,!auth.local);
        if (!result) throw new HttpError(404, "Подключение не найдено");
        response.setHeader("content-location", pathname);
        json(response, 200, result);
        return;
      }
      const usage = /^\/api\/v1\/connections\/([^/]+)\/([^/]+)\/usage$/.exec(pathname);
      if (usage && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const query = connectionUsageQuery(usage[1]!, usage[2]!, url.searchParams);
        if (!query) throw new HttpError(400, "Проверьте вид подключения, раздел и указатель страницы");
        const result = connectionUsage(store, auth.projectId, query);
        if (!result) throw new HttpError(404, "Подключение не найдено");
        if (result === "invalid-cursor") throw new HttpError(400, "Обновите историю использования");
        response.setHeader("content-location", pathname + url.search);
        json(response, 200, result);
        return;
      }
      if (pathname === "/api/v1/model-connections" && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        requireMatchingSession(request,auth,identityProvider,"Сеанс изменился. Откройте подключения заново.");
        const query = parseModelJournalQuery(url.searchParams);
        if (!query) throw new HttpError(400,"Проверьте параметры журнала вызовов");
        json(response, 200, { ...store.modelConnections.summary(auth.projectId,query), endpoints: store.modelConnections.allowlist });
        return;
      }
      if (pathname === "/api/v1/model-connections" && request.method === "POST") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<Record<string,unknown>>(request, JSON_LIMIT_BYTES, "unsigned-integer");
        json(response, 201, store.modelConnections.create(auth.projectId,body,connectionActor(auth)));
        return;
      }
      const settlementCall = routeParam(pathname, /^\/api\/v1\/model-calls\/([^/]+)\/settlement$/);
      if (settlementCall && request.method === "PUT") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<unknown>(request, 4096, "unsigned-integer");
        json(response, 200, reconcileModelCall(store, auth.projectId, settlementCall, body, connectionActor(auth)));
        return;
      }
      if (pathname === "/api/v1/model-budgets" && request.method === "PUT") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        if (url.search) throw new HttpError(400,"Передайте лимиты и версию в теле запроса");
        const body = await readJson<Record<string,unknown>>(request, 4096, "unsigned-integer");
        json(response, 200, store.modelConnections.limits(auth.projectId,body,connectionActor(auth)));
        return;
      }
      const connectionId = routeParam(pathname, /^\/api\/v1\/model-connections\/([^/]+)$/);
      if (connectionId && request.method === "DELETE") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const raw = url.searchParams.get("revision");
        if (url.searchParams.size !== 1 || !raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          throw new HttpError(400, "Укажите текущую версию подключения");
        }
        const result = store.modelConnections.retire(auth.projectId,connectionId,Number(raw),connectionActor(auth));
        if (!result) throw new HttpError(404, "Подключение проекта не найдено");
        json(response, 200, result);
        return;
      }
      if (connectionId && request.method === "PATCH") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<Record<string,unknown>>(request, JSON_LIMIT_BYTES, "unsigned-integer");
        if (body?.restore && url.searchParams.size) throw new HttpError(400, "Восстановление не принимает параметры запроса");
        json(response, 200, store.modelConnections.update(auth.projectId,connectionId,body,connectionActor(auth)));
        return;
      }
      const catalogId = routeParam(pathname, /^\/api\/v1\/model-connections\/([^/]+)\/catalog(?:\/endpoints)?$/);
      if (catalogId && request.method === "POST") {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const revisions = url.searchParams.getAll("revision");
        const expected = revisions[0] === undefined ? undefined : Number(revisions[0]);
        if (revisions.length > 1 || (expected !== undefined &&
            (!Number.isSafeInteger(expected) || expected < 1 || String(expected) !== revisions[0]))) {
          throw new HttpError(400,"Некорректная версия подключения");
        }
        const endpoints = pathname.endsWith("/endpoints");
        if (endpoints && (expected===undefined || url.searchParams.size!==1)) {
          throw new HttpError(400,"Для проверки маршрутов укажите только версию подключения");
        }
        const snapshot = endpoints
          ? await store.modelConnections.endpointSnapshot(auth.projectId,catalogId,expected!)
          : await store.modelConnections.catalogSnapshot(auth.projectId,catalogId,expected);
        response.setHeader("content-location",pathname);
        response.setHeader("x-agat-project-id",auth.projectId);
        response.setHeader("x-agat-model-revision",String(snapshot.revision));
        response.setHeader("x-agat-catalog-observed-at",snapshot.observedAt);
        response.setHeader("x-agat-catalog-partial",String(snapshot.partial));
        json(response, 200, "models" in snapshot ? snapshot.models : snapshot);
        return;
      }

      if (request.method === "POST" && (pathname === "/api/v1/agents/model-check" || pathname === "/api/v1/agents/checked")) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<unknown>(request, JSON_LIMIT_BYTES, "unsigned-integer");
        if (identityProvider instanceof LocalIdentityProvider) {
          requireMatchingSession(request, auth, identityProvider, "Сеанс изменился. Повторите проверку.");
          identityProvider.assertCurrent(auth, auth.projectId, "design");
          identityProvider.assertCurrent(auth, auth.projectId, "read");
        }
        if (pathname === "/api/v1/agents/checked") {
          json(response, 201, store.createCheckedAgent(body as Parameters<AgatStore["createCheckedAgent"]>[0], auth.projectId));
        } else {
          json(response, 200, store.checkAgentModel(body as Parameters<AgatStore["checkAgentModel"]>[0], auth.projectId));
        }
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/agents") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateAgentInput>(request);
        json(response, 201, store.createAgent(body, auth.projectId));
        return;
      }

      const agentId = routeParam(pathname, /^\/api\/v1\/agents\/([^/]+)$/);
      if (request.method === "PATCH" && agentId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateAgentInput>(request);
        const updated = store.updateAgent(agentId, body, auth.projectId);
        if (!updated) throw new HttpError(404, "Агент не найден");
        json(response, 200, updated);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/evals") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, store.getEvalSnapshot(auth.projectId));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/evals/prompts") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreatePromptInput>(request);
        json(response, 201, store.createPrompt(body, auth.projectId, auth.username));
        return;
      }

      const promptVersionId = routeParam(pathname, /^\/api\/v1\/evals\/prompts\/([^/]+)\/versions$/);
      if (request.method === "POST" && promptVersionId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreatePromptVersionInput>(request);
        const created = store.createPromptVersion(promptVersionId, body, auth.projectId, auth.username);
        if (!created) throw new HttpError(404, "Prompt registry не найден");
        json(response, 201, created);
        return;
      }

      const promotePromptId = routeParam(pathname, /^\/api\/v1\/evals\/prompts\/([^/]+)\/promote$/);
      if (request.method === "POST" && promotePromptId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<PromotePromptInput>(request);
        const promoted = store.promotePrompt(promotePromptId, body, auth.projectId, auth.username);
        if (!promoted) throw new HttpError(404, "Prompt registry не найден");
        json(response, 200, promoted);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/evals/datasets") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateEvalDatasetInput>(request, KNOWLEDGE_JSON_LIMIT_BYTES);
        json(response, 201, store.createEvalDataset(body, auth.projectId, auth.username));
        return;
      }

      const datasetVersionId = routeParam(pathname, /^\/api\/v1\/evals\/datasets\/([^/]+)\/versions$/);
      if (request.method === "POST" && datasetVersionId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateEvalDatasetVersionInput>(request, KNOWLEDGE_JSON_LIMIT_BYTES);
        const created = store.createEvalDatasetVersion(datasetVersionId, body, auth.projectId, auth.username);
        if (!created) throw new HttpError(404, "Golden dataset не найден");
        json(response, 201, created);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/evals/experiments") {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const body = await readJson<CreateEvalExperimentInput>(request);
        json(response, 201, store.createEvalExperiment(body, auth.projectId, auth.username));
        return;
      }

      const judgeExperimentId = routeParam(pathname, /^\/api\/v1\/evals\/experiments\/([^/]+)\/judge$/);
      if (request.method === "POST" && judgeExperimentId) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const body = await readJson<JudgeEvalExperimentInput>(request);
        const experiment = store.judgeEvalExperiment(judgeExperimentId, body, auth.projectId, auth.username);
        if (!experiment) throw new HttpError(404, "Golden experiment не найден");
        json(response, 201, experiment);
        return;
      }

      const evalExperimentId = routeParam(pathname, /^\/api\/v1\/evals\/experiments\/([^/]+)$/);
      if (request.method === "GET" && evalExperimentId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const experiment = store.getEvalExperiment(evalExperimentId, auth.projectId);
        if (!experiment) throw new HttpError(404, "Golden experiment не найден");
        json(response, 200, experiment);
        return;
      }

      const reviewEvalItemId = routeParam(pathname, /^\/api\/v1\/evals\/items\/([^/]+)\/reviews$/);
      if (request.method === "POST" && reviewEvalItemId) {
        const auth = await authorize(
          request,
          config,
          identityProvider,
          ["admin", "designer", "operator", "auditor"],
          true,
        );
        const body = await readJson<HumanEvalReviewInput>(request);
        const experiment = store.reviewEvalItem(reviewEvalItemId, body, auth.projectId, auth.username);
        if (!experiment) throw new HttpError(404, "Golden eval item не найден");
        json(response, 201, experiment);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/data/sanitize") {
        response.setHeader("cache-control", "private, no-store");
        await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const body = await readJson<unknown>(request, 8 * 1024 * 1024);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once("close", cancel);
        try { json(response, 200, await sanitizeDataIsolated(body, controller.signal)); }
        catch (error) {
          if (error instanceof DataSanitizationError) throw new HttpError(error.status, error.message);
          throw new HttpError(500, "Обработчик данных недоступен");
        } finally { response.off("close", cancel); }
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/knowledge") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, store.getKnowledgeSnapshot(auth.projectId));
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/knowledge/export") {
        const auth = await authorize(request, config, identityProvider, EXPORT_ROLES, true);
        const payload = Buffer.from(JSON.stringify(store.exportKnowledge(auth.projectId), null, 2), "utf8");
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": payload.byteLength,
          "content-disposition": attachmentDisposition(`agat-knowledge-${auth.projectId}.json`),
          "cache-control": "private, no-store",
        });
        response.end(payload);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/knowledge/collections") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateKnowledgeCollectionInput>(request);
        json(response, 201, store.createKnowledgeCollection(body, auth.projectId));
        return;
      }

      const ingestKnowledgeMatch = /^\/api\/v1\/knowledge\/collections\/([^/]+)\/documents$/.exec(pathname);
      if (request.method === "GET" && ingestKnowledgeMatch?.[1]) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        if (url.searchParams.getAll("view").length > 1 || url.searchParams.getAll("cursor").length > 1) {
          throw new HttpError(400, "Параметры списка документов не должны повторяться");
        }
        const page = store.listKnowledgeDocuments(decodeURIComponent(ingestKnowledgeMatch[1]), auth.projectId,
          url.searchParams.get("view") ?? "all", url.searchParams.get("cursor") ?? undefined);
        if (!page) throw new HttpError(404, "Коллекция не найдена");
        json(response, 200, page);
        return;
      }
      if (request.method === "POST" && ingestKnowledgeMatch?.[1]) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<IngestKnowledgeDocumentInput>(request, KNOWLEDGE_JSON_LIMIT_BYTES);
        json(response, 201, store.ingestKnowledgeDocument(
          decodeURIComponent(ingestKnowledgeMatch[1]),
          body,
          auth.projectId,
        ));
        return;
      }

      const uploadKnowledgeId = routeParam(pathname, /^\/api\/v1\/knowledge\/collections\/([^/]+)\/documents\/upload$/);
      if (request.method === "POST" && uploadKnowledgeId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<UploadKnowledgeDocumentInput>(request, KNOWLEDGE_JSON_LIMIT_BYTES);
        const document = await store.uploadKnowledgeDocument(uploadKnowledgeId, body, auth.projectId);
        const upload = document.upload as { disposition: string };
        json(response, upload.disposition === "existing" ? 200 : 201, document);
        return;
      }

      const reviewExtractionId = routeParam(pathname, /^\/api\/v1\/knowledge\/documents\/([^/]+)\/review-extraction$/);
      if (request.method === "POST" && reviewExtractionId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const document = store.reviewKnowledgeExtraction(reviewExtractionId, await readJson<KnowledgeExtractionReviewInput>(request), auth.projectId, auth.subject);
        if (!document) throw new HttpError(404, "Документ не найден");
        json(response, 200, document);
        return;
      }

      const reindexKnowledgeId = routeParam(pathname, /^\/api\/v1\/knowledge\/documents\/([^/]+)\/reindex$/);
      if (request.method === "POST" && reindexKnowledgeId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const document = await store.reindexKnowledgeDocument(reindexKnowledgeId, auth.projectId);
        if (!document) throw new HttpError(404, "Документ не найден");
        json(response, 200, document);
        return;
      }

      const knowledgeFileId = routeParam(pathname, /^\/api\/v1\/knowledge\/documents\/([^/]+)\/file$/);
      if (request.method === "GET" && knowledgeFileId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const file = store.getKnowledgeDocumentFile(knowledgeFileId, auth.projectId);
        if (!file) throw new HttpError(404, "Исходный файл не найден");
        response.writeHead(200, { "content-type": file.mediaType, "content-length": file.bytes.length,
          "content-disposition": attachmentDisposition(file.name), "cache-control": "private, no-store",
          "x-content-type-options": "nosniff" });
        response.end(file.bytes);
        return;
      }

      const runKnowledgeId = routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)\/knowledge$/);
      if (request.method === "GET" && runKnowledgeId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const sources = store.getRunKnowledgeSources(runKnowledgeId, auth.projectId);
        if (!sources) throw new HttpError(404, "Запуск не найден");
        json(response, 200, { sources });
        return;
      }

      const knowledgeCollectionId = routeParam(pathname, /^\/api\/v1\/knowledge\/collections\/([^/]+)$/);
      if (request.method === "DELETE" && knowledgeCollectionId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (!store.deleteKnowledgeCollection(knowledgeCollectionId, auth.projectId)) {
          throw new HttpError(404, "Knowledge collection не найдена");
        }
        noContent(response);
        return;
      }

      const knowledgeDocumentId = routeParam(pathname, /^\/api\/v1\/knowledge\/documents\/([^/]+)$/);
      if (request.method === "GET" && knowledgeDocumentId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const document = store.getKnowledgeDocument(knowledgeDocumentId, auth.projectId);
        if (!document) throw new HttpError(404, "Документ не найден или удалён");
        json(response, 200, document);
        return;
      }
      if (request.method === "DELETE" && knowledgeDocumentId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (!store.deleteKnowledgeDocument(knowledgeDocumentId, auth.projectId)) {
          throw new HttpError(404, "Knowledge document не найден");
        }
        noContent(response);
        return;
      }

      if (request.method === "POST" && (pathname === "/api/v1/knowledge/memory/report-facts" || pathname === "/api/v1/knowledge/memory/report-facts/preview")) {
        const auth = await authorize(request, config, identityProvider, APPROVE_ROLES, true);
        const raw = await readJson<unknown>(request);
        if (auth.local && (auth.principalKind !== "user" || !auth.scopes?.has("approve"))) {
          throw new HttpError(403, "Нужен личный ключ пользователя с разрешением согласования");
        }
        if (pathname.endsWith("/preview")) {
          json(response, 200, store.previewReportFacts(raw, auth.projectId));
          return;
        }
        const saved = store.saveReportFact(raw, auth.projectId, auth.subject, memoryWriter(auth, auth.projectId, config.oidcIssuer));
        json(response, saved.created ? 201 : 200, saved);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/knowledge/memory") {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const body = await readJson<SaveMemoryInput>(request, JSON_LIMIT_BYTES, true);
        json(response, 201, store.saveMemory(body, auth.projectId, memoryWriter(auth, auth.projectId, config.oidcIssuer)));
        return;
      }

      const changesId = routeParam(pathname, /^\/api\/v1\/knowledge\/memory\/([^/]+)\/changes$/);
      const historyId = routeParam(pathname, /^\/api\/v1\/knowledge\/memory\/([^/]+)\/history$/);
      if ((request.method === "POST" && changesId) || (request.method === "GET" && historyId)) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (auth.local && auth.principalKind === "service") throw new HttpError(403, "Нужна личная учётная запись");
        if (historyId) {
          const result = store.memoryHistory(historyId, auth.projectId, historyCursor(url.searchParams));
          if (!result) throw new HttpError(404, "Запись памяти не найдена");
          json(response, 200, result);
          return;
        }
        if (url.searchParams.size) throw new HttpError(400, "Передайте параметры изменения только в теле запроса");
        const raw = await readJson<unknown>(request, JSON_LIMIT_BYTES, true);
        json(response, 200, store.changeMemory(changesId!, raw, auth.projectId, memoryWriter(auth, auth.projectId, config.oidcIssuer)));
        return;
      }

      const memoryId = routeParam(pathname, /^\/api\/v1\/knowledge\/memory\/([^/]+)$/);
      if (request.method === "DELETE" && memoryId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (!store.deleteMemory(memoryId, auth.projectId, memoryWriter(auth, auth.projectId, config.oidcIssuer))) throw new HttpError(404, "Memory entry не найдена");
        noContent(response);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/process-packs") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const manifest = getInternalReportPack();
        const { history, activeInstallation } = store.getProcessPackState(manifest.id, auth.projectId);
        const installed = (version: number) => history.find(item => item.manifest.version === version)?.installation ?? null;
        json(response, 200, {
          // Existing qualification clients explicitly consume the v1 catalog shape.
          packs: [{ ...manifest, installation: installed(1) }],
          releases: getProcessPackReleases().map((release) => ({ ...release, installation: installed(release.version) })),
          activeInstallation,
          usageEnabled: reportUsageEnabled(auth),
        });
        return;
      }

      const packHistoryMatch = /^\/api\/v1\/process-packs\/([^/]+)\/history$/.exec(pathname);
      if (request.method === "GET" && packHistoryMatch) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const id = decodeURIComponent(packHistoryMatch[1]!);
        if (id !== getInternalReportPack().id) throw new HttpError(404, "Пакет не найден");
        json(response, 200, store.getProcessPackState(id, auth.projectId));
        return;
      }

      const releasePath = "/api/v1/process-packs/internal-report/release";
      if (request.method === "GET" && pathname === releasePath + "/marker") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        requireMatchingSession(request,auth,identityProvider,"Сессия изменилась. Откройте обзор заново.");
        const pack = store.getProcessPackHint("internal-report", auth.projectId);
        const eventId = pack?.version===1 ? lastPackEventId(store.db,auth.projectId) : null;
        json(response, 200, {projectId:auth.projectId,eventId:eventId ?? null});
        return;
      }
      if (request.method === "GET" && pathname === releasePath + "/published") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const context = await scenarioContext(request, auth.projectId);
        json(response, 200, publishedPack(store, auth, context));
        return;
      }
      if (request.method === "GET" && pathname === releasePath + "/decisions") {
        const auth = await authorize(request, config, identityProvider, decisionReaders, true);
        const context = await scenarioContext(request, auth.projectId);
        json(response, 200, packDecisions(store, auth, context));
        return;
      }
      const releaseAction = releaseActions.find(action => pathname === releasePath + "/decisions/" + action);
      if (request.method === "POST" && releaseAction) {
        const auth = await authorize(request, config, identityProvider, decisionRoles(releaseAction), true);
        const body = await readJson<unknown>(request, 2048, true);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.hasOwn(body, "action")) {
          throw new BusinessReportDecisionError("pack_decision", "Проверьте состав решения о выпуске.");
        }
        const context = releaseAction === "reject" || releaseAction === "rollback" ? undefined : await scenarioContext(request, auth.projectId);
        json(response, 200, decidePackRelease(store, auth, {...body, action:releaseAction}, context));
        return;
      }
      if (request.method === "POST" && (pathname === releasePath + "/preview" || pathname === releasePath + "/evaluate")) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<unknown>(request, 1024, true);
        const context = await scenarioContext(request, auth.projectId);
        json(response, 200, pathname === releasePath + "/preview"
          ? store.previewPackRelease(body, auth.projectId, context)
          : store.evaluatePackRelease(body, auth.projectId, context));
        return;
      }

      const usagePath = "/api/v1/process-packs/internal-report/usage";
      if (pathname === usagePath && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, EXPORT_ROLES, true);
        json(response, 200, readUsageMetrics(store, auth.projectId, url.searchParams));
        return;
      }
      if (request.method === "POST" && (pathname === usagePath + "/start" || pathname === usagePath + "/open")) {
        const opening = pathname.endsWith("/open");
        const auth = await authorize(request, config, identityProvider, opening ? READ_ROLES : EXECUTE_ROLES, true);
        const body = await readJson<unknown>(request, 1024);
        json(response, 200, opening ? observeReportOpen(store, auth.projectId, body) : observeReportStart(store, auth, body));
        return;
      }
      const packMatch = /^\/api\/v1\/process-packs\/([^/]+)\/(preflight|install|activate)$/.exec(pathname);
      if (request.method === "POST" && packMatch) {
        const installing = packMatch[2] === "install";
        const activating = packMatch[2] === "activate";
        const auth = await authorize(request, config, identityProvider, installing || activating ? DESIGN_ROLES : READ_ROLES, installing || activating);
        const id = decodeURIComponent(packMatch[1]!);
        if (id !== getInternalReportPack().id) throw new HttpError(404, "Пакет не найден");
        if (activating) {
          const body = await readJson<ProcessPackActivation>(request, JSON_LIMIT_BYTES, true);
          json(response, 200, store.activateProcessPack(id, body, auth.projectId, await scenarioContext(request, auth.projectId)));
          return;
        }
        const body = await readJson<ProcessPackInput & { usageRequestId?: string }>(request, JSON_LIMIT_BYTES, true);
        const context = await scenarioContext(request, auth.projectId);
        const usageRequestId = body?.usageRequestId;
        if (usageRequestId !== undefined) delete body.usageRequestId;
        if (installing) {
          const result = store.packWrite(() => {
            const installed = store.installProcessPack(id, body, auth.projectId, context);
            reportPackUsage(store, auth, usageRequestId, installed, installed.created);
            return installed;
          });
          json(response, result.created ? 201 : 200, result);
        } else {
          const preview = store.preflightProcessPack(id, body, auth.projectId, context);
          // A previously active installation may now be history-only. Its
          // checks must not accrue to a draft started before the switch.
          if (typeof usageRequestId === "string" && (!preview.installation ||
            preview.activeInstallation?.processId === preview.installation.processId)) {
            reportBlocked(store, auth, usageRequestId, preview.manifest.version, preview.preflight);
          }
          json(response, 200, preview);
        }
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/process-templates") {
        await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, getProcessTemplateCatalog());
        return;
      }

      const preflightMatch = /^\/api\/v1\/(processes|process-templates)\/([^/]+)\/preflight$/.exec(pathname);
      if (request.method === "POST" && preflightMatch) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const id = decodeURIComponent(preflightMatch[2]!);
        const body = await readJson<ScenarioPreflightInput & { catalogTemplateVersion?: number; templateBindings?: Record<string, string> }>(request);
        const trigger = scenarioTrigger(body.trigger);
        const context = await scenarioContext(request, auth.projectId);
        if (preflightMatch[1] === "processes" && !store.getProcess(id, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        if (trigger.kind === "schedule" && context.runtime.mode === "temporal" && preflightMatch[1] === "processes") {
          if (!context.runtime.connected) context.scheduleError = true;
          else {
            try { context.schedule = await processRuntime.getProcessSchedule(id, auth.projectId); }
            catch { context.scheduleError = true; }
            requestAuthorizationGuards.get(request)?.();
          }
        }
        const result = preflightMatch[1] === "processes"
          ? store.preflightProcess(id, body, auth.projectId, context)
          : store.preflightTemplate(id, body, auth.projectId, context);
        json(response, 200, result);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/processes") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, { processes: store.listProcesses(auth.projectId) });
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/processes/import/bpmn") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const contentType = singleHeader(request.headers["content-type"])?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType && !["application/xml", "text/xml", "application/bpmn+xml"].includes(contentType)) {
          throw new HttpError(415, "BPMN import принимает application/xml, text/xml или application/bpmn+xml");
        }
        const imported = store.importProcessBpmn(await readText(request), {
          name: url.searchParams.get("name") ?? undefined,
          description: url.searchParams.get("description") ?? undefined,
          isTemplate: url.searchParams.get("template") === "true",
        }, auth.projectId);
        json(response, 201, imported);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/processes") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateProcessInput>(request);
        json(response, 201, store.createProcess(body, auth.projectId));
        return;
      }

      const publishProcessId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/publish$/);
      if (request.method === "POST" && publishProcessId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<{ expectedDraftRevision?: string }>(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Ожидается объект публикации");
        const published = store.publishProcess(publishProcessId, auth.projectId, body.expectedDraftRevision);
        if (!published) throw new HttpError(404, "Процесс не найден");
        json(response, 200, published);
        return;
      }

      const processVersionMatch = /^\/api\/v1\/processes\/([^/]+)\/versions\/([^/]+)$/.exec(pathname);
      if (request.method === "GET" && processVersionMatch?.[1] && processVersionMatch[2]) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const processId = decodeURIComponent(processVersionMatch[1]);
        const version = processVersion(decodeURIComponent(processVersionMatch[2]));
        const document = store.getProcessVersion(processId, version, auth.projectId);
        if (!document) throw new HttpError(404, "Версия процесса не найдена");
        json(response, 200, document);
        return;
      }

      const diffProcessId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/diff$/);
      if (request.method === "GET" && diffProcessId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const from = processVersion(url.searchParams.get("from"));
        const to = processVersion(url.searchParams.get("to"), "draft");
        const diff = store.diffProcessVersions(diffProcessId, from, to, auth.projectId);
        if (!diff) throw new HttpError(404, "Одна из сравниваемых версий процесса не найдена");
        json(response, 200, diff);
        return;
      }

      const exportBpmnProcessId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/export\/bpmn$/);
      if (request.method === "GET" && exportBpmnProcessId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const version = processVersion(url.searchParams.get("version"));
        const document = store.exportProcessBpmn(exportBpmnProcessId, version, auth.projectId);
        if (!document) throw new HttpError(404, "Версия процесса не найдена");
        xml(response, 200, document, `agat-${exportBpmnProcessId}-${version}.bpmn`);
        return;
      }

      const processWebhooksId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/webhooks$/);
      if (request.method === "GET" && processWebhooksId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        if (!store.getProcess(processWebhooksId, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        json(response, 200, { webhooks: store.listProcessWebhooks(processWebhooksId, auth.projectId) });
        return;
      }
      if (request.method === "POST" && processWebhooksId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<CreateProcessWebhookInput>(request);
        json(response, 201, store.createProcessWebhook(processWebhooksId, body, auth.projectId));
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/process-webhooks") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        json(response, 200, {webhooks: store.listWebhookTargets(auth.projectId)});
        return;
      }

      const receiptWebhookId = routeParam(pathname, /^\/api\/v1\/process-webhooks\/([^/]+)\/receipt$/);
      if (request.method === "GET" && receiptWebhookId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const key = singleHeader(request.headers["idempotency-key"]) ?? "";
        const receipt = store.getProcessWebhookReceipt(receiptWebhookId, key, auth.projectId);
        if (!receipt) throw new HttpError(404, "Квитанция события не найдена");
        json(response, 200, receipt);
        return;
      }

      const rotateProcessWebhookId = routeParam(pathname, /^\/api\/v1\/process-webhooks\/([^/]+)\/rotate$/);
      if (request.method === "POST" && rotateProcessWebhookId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const webhook = store.rotateProcessWebhook(rotateProcessWebhookId, auth.projectId);
        if (!webhook) throw new HttpError(404, "Process webhook не найден");
        json(response, 200, webhook);
        return;
      }

      const managedProcessWebhookId = routeParam(pathname, /^\/api\/v1\/process-webhooks\/([^/]+)$/);
      if (request.method === "DELETE" && managedProcessWebhookId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (!store.deleteProcessWebhook(managedProcessWebhookId, auth.projectId)) {
          throw new HttpError(404, "Process webhook не найден");
        }
        noContent(response);
        return;
      }

      const processSignalMatch = /^\/api\/v1\/processes\/([^/]+)\/signals\/([^/]+)$/.exec(pathname);
      if (request.method === "POST" && processSignalMatch?.[1] && processSignalMatch[2]) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const processId = decodeURIComponent(processSignalMatch[1]);
        const signalName = decodeURIComponent(processSignalMatch[2]);
        const body = await readJson<{ instanceId?: string; correlationKey?: string; payload?: unknown }>(request);
        const delivered = store.deliverProcessSignal(processId, signalName, body, auth.projectId);
        if (!delivered) throw new HttpError(404, "Процесс не найден");
        for (const instanceId of delivered.instanceIds) notifyProcessRuntime(processRuntime, store, instanceId, "process.signal.received");
        json(response, delivered.delivered ? 202 : 200, delivered);
        return;
      }

      const reportRequest = /^\/api\/v1\/processes\/([^/]+)\/report-tasks\/requests\/([^/]+)$/.exec(pathname);
      if (reportRequest && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        json(response, 200, { receipt: readReportReceipt(store, decodeURIComponent(reportRequest[1]!), auth, reportRequest[2]!) });
        return;
      }
      const reportProcessId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/report-tasks$/);
      if (reportProcessId && request.method === "POST") {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const payload = await readJson<unknown>(request);
        const receipt = startReportTask(store, reportProcessId, auth, payload,
          await scenarioContext(request, auth.projectId), process.env.AGAT_REPORT_PILOT_KEY);
        if (receipt.created) {
          try {
            await processRuntime.startProcess({ instanceId: receipt.instanceId, processId: reportProcessId,
              projectId: auth.projectId, priority: 50 });
          } catch {
            store.cancelProcessInstance(receipt.instanceId, auth.projectId);
            throw new HttpError(503, "Исполнитель не подтвердил запуск. Проверьте состояние с тем же UUID запроса");
          }
        }
        json(response, receipt.created ? 201 : 200, receipt);
        return;
      }
      if (reportProcessId && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, EXPORT_ROLES, true);
        if (!store.getProcess(reportProcessId, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        json(response, 200, readReportMetrics(store, auth.projectId, reportProcessId));
        return;
      }

      const previewProcess = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/start\/model-review$/);
      const startProcessId = previewProcess ?? routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/start$/);
      if (request.method === "POST" && startProcessId) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const definition = store.getProcess(startProcessId, auth.projectId);
        if (!definition) throw new HttpError(404, "Процесс не найден");
        const {body:raw, reviewSha256, requestSha256} = launchInput<StartProcessFileInput>(
          await readJson<unknown>(request, PROCESS_INPUT_JSON_LIMIT_BYTES, true), !!previewProcess);
        if ((previewProcess || reviewSha256) && raw.version === undefined)
          throw new HttpError(400, "Укажите опубликованную версию процесса для проверки передачи");
        if (raw?.version !== undefined && (!Number.isSafeInteger(raw.version) || raw.version < 1)) {
          throw new HttpError(400, "Версия процесса должна быть положительным целым числом");
        }
        // Parsing or OCR may outlive a concurrent publication. Bind the
        // transaction to the same version that selected the file processor.
        const version = raw?.version ?? Number(definition.publishedVersion);
        const document = store.getProcessVersion(startProcessId, version, auth.projectId);
        // A single file can become a plain string during parsing. Require
        // the version first, but preserve normal 409 preflight for text.
        if (!document && raw?.files?.length) throw new HttpError(400, "Для запуска выберите опубликованную версию процесса");
        const graph = document?.graph as import("./types.js").ProcessGraph | undefined;
        const form = graph?.nodes.find(node => node.type === "start")?.config.inputForm;
        if (!form && Array.isArray(raw?.files) && raw.files.some(file => file?.fieldId !== undefined)) {
          throw new HttpError(400, "Эта версия не принимает файлы формы");
        }
        const sanitizer = graph ? fileSanitizationNode(graph) : null;
        if (sanitizer && raw?.files?.length && raw.startNodeId) throw new HttpError(400, "Очистка файлов требует полного запуска со стартового шага");
        let body: Awaited<ReturnType<typeof prepareProcessStartInput>>;
        let files: PreparedSanitizationFiles | undefined;
        let formFiles: Awaited<ReturnType<typeof prepareProcessFormFiles>>["files"] | undefined;
        if (form && raw?.files?.length) {
          const prepared = await prepareProcessFormFiles(raw, form);
          body = prepared.body;
          formFiles = prepared.files;
        } else if (sanitizer && raw?.files?.length) {
          const { settings, input } = validateProcessStartInput(raw);
          const prepared = await preparePreservedFileStart({ files: raw.files, text: input, nodeId: sanitizer.id, config: sanitizer.config.sanitization! });
          body = { ...settings, input: prepared.input }; files = prepared.files;
        } else body = await prepareProcessStartInput(raw);
        const reviewer = () => launchActor(request, auth, identityProvider, requestSha256);
        if (previewProcess) {
          const review = store.reviewProcessLaunch(startProcessId, version, body, auth.projectId, reviewer(), files, formFiles);
          sendModelReview(response, pathname, auth.projectId, review);
          return;
        }
        const scenario = await scenarioContext(request, auth.projectId);
        const instance = store.startProcess(startProcessId, { ...body, version }, auth.projectId, scenario, files, formFiles,
          reviewSha256 ? {...reviewer(), reviewSha256} : undefined);
        if (!instance) throw new HttpError(404, "Процесс не найден");
        const instanceId = String(instance.id);
        try {
          await processRuntime.startProcess({
            instanceId,
            processId: startProcessId,
            projectId: auth.projectId,
            priority: typeof body.priority === "number" ? body.priority : 50,
          });
        } catch (error) {
          store.cancelProcessInstance(instanceId, auth.projectId);
          throw new HttpError(503, `Temporal не принял процесс: ${safeMessage(error)}`);
        }
        json(response, 201, instance);
        return;
      }

      const scheduleProcessId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/schedule$/);
      if (scheduleProcessId && request.method === "GET") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        if (!store.getProcess(scheduleProcessId, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        if (processRuntime.snapshot().mode !== "temporal") {
          json(response, 503, disabledSchedule);
          return;
        }
        const schedule = await processRuntime.getProcessSchedule(scheduleProcessId, auth.projectId)
          .catch(() => { throw new HttpError(503, "Не удалось прочитать расписание в Temporal"); });
        requestAuthorizationGuards.get(request)?.();
        if (!schedule) throw new HttpError(404, "Расписание процесса не найдено");
        json(response, 200, scheduleResponse(schedule, scheduleProcessId, auth.projectId));
        return;
      }
      if (scheduleProcessId && request.method === "PUT") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (!store.getProcess(scheduleProcessId, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        if (localIdentities) {
          json(response, 503, {code: "schedule_identity_unqualified",
            error: "Расписание требует квалифицированной индивидуальной service binding; используйте REST запуск"});
          return;
        }
        if (processRuntime.snapshot().mode !== "temporal") {
          json(response, 503, disabledSchedule);
          return;
        }
        const body = await readJson<unknown>(request);
        const scheduleInput = normalizeProcessScheduleInput(body, scheduleProcessId, auth.projectId);
        const {expectedEditVersion} = body as {expectedEditVersion?: unknown};
        if (expectedEditVersion !== undefined && expectedEditVersion !== null
          && (typeof expectedEditVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedEditVersion))) {
          throw new HttpError(400, "Укажите версию прочитанного расписания или null для создания");
        }
        // Check the form before validating potentially removed sources.
        // The runtime compares it again under the cross-coordinator claim.
        if (typeof expectedEditVersion === "string") {
          const previous = await processRuntime.getProcessSchedule(scheduleProcessId, auth.projectId)
            .catch(() => { throw new HttpError(503, "Не удалось прочитать расписание в Temporal"); });
          requestAuthorizationGuards.get(request)?.();
          if (previous?.editVersion !== expectedEditVersion) throw new HttpError(409, new ScheduleUpdateConflictError().message);
        }
        const knownCollections = new Set(
          ((store.getKnowledgeSnapshot(auth.projectId).collections ?? []) as Array<{ id?: unknown }>)
            .map((collection) => typeof collection.id === "string" ? collection.id : "")
            .filter(Boolean),
        );
        const missingCollection = scheduleInput.knowledgeCollectionIds.find((id) => !knownCollections.has(id));
        if (missingCollection) throw new HttpError(400, "Коллекция расписания не найдена. Обновите статус и проверьте источники.");
        const schedule = await scheduleWrite(request, scheduleProcessId, auth.projectId,
          check => processRuntime.upsertProcessSchedule(scheduleInput, expectedEditVersion, check));
        recordSchedule(
          scheduleProcessId,
          auth.projectId,
          "process.schedule.upserted",
          scheduleInput.paused ? "Расписание процесса сохранено на паузе" : "Расписание процесса активно",
          {
            scheduleId: schedule.scheduleId,
            kind: schedule.kind,
            everySeconds: schedule.everySeconds || null,
            cronExpression: schedule.cronExpression || null,
            timezone: schedule.timezone,
            paused: schedule.paused,
          },
        );
        json(response, 200, scheduleResponse(schedule, scheduleProcessId, auth.projectId));
        return;
      }
      if (scheduleProcessId && request.method === "DELETE") {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        if (!store.getProcess(scheduleProcessId, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        if (processRuntime.snapshot().mode !== "temporal") {
          json(response, 503, disabledSchedule);
          return;
        }
        if (!await scheduleWrite(request, scheduleProcessId, auth.projectId,
          check => processRuntime.deleteProcessSchedule(scheduleProcessId, auth.projectId, check))) {
          throw new HttpError(404, "Расписание процесса не найдено");
        }
        recordSchedule(
          scheduleProcessId,
          auth.projectId,
          "process.schedule.deleted",
          "Расписание процесса удалено",
          {},
        );
        noContent(response);
        return;
      }

      const triggerScheduleProcessId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/schedule\/trigger$/);
      if (triggerScheduleProcessId && request.method === "POST") {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        if (!store.getProcess(triggerScheduleProcessId, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        const deployment = deploymentStatus(auth.projectId, await liveRuntime(request));
        const schedules = deployment.capabilities.find(item => item.operation === "schedules");
        if (!schedules?.available) {
          json(response, 503, !localIdentities && processRuntime.snapshot().mode !== "temporal"
            ? disabledSchedule : {code: schedules?.code, error: schedules?.message ?? "Расписание недоступно"});
          return;
        }
        try {
          const schedule = await processRuntime.triggerProcessSchedule(triggerScheduleProcessId, auth.projectId);
          requestAuthorizationGuards.get(request)?.();
          store.recordProcessScheduleEvent(
            triggerScheduleProcessId,
            auth.projectId,
            "process.schedule.triggered",
            "Принят запрос на ручной запуск расписания",
            { scheduleId: schedule.scheduleId },
          );
          json(response, 202, scheduleResponse(schedule, triggerScheduleProcessId, auth.projectId));
        } catch (error) {
          if (error instanceof HttpError || error instanceof AuthenticationError) throw error;
          throw new HttpError(503, "Не удалось подтвердить запуск расписания. Перед повтором проверьте историю запусков.");
        }
        return;
      }

      const testProcessNodeId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/test-node$/);
      if (request.method === "POST" && testProcessNodeId) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        if (!store.getProcess(testProcessNodeId, auth.projectId)) throw new HttpError(404, "Процесс не найден");
        const body = await readJson<TestProcessNodeInput>(request);
        json(response, 201, store.testProcessNode(body, auth.projectId, testProcessNodeId));
        return;
      }

      const cohortProcessId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)\/decision-shadow-cohort$/);
      if (request.method === "GET" && cohortProcessId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const fields = ["processVersion", "startAt", "endAt"];
        if ([...url.searchParams.keys()].some(key => !fields.includes(key))
            || fields.some(key => url.searchParams.getAll(key).length !== 1)
            || !/^[1-9][0-9]*$/.test(url.searchParams.get("processVersion") ?? "")) {
          throw new HttpError(400, "Укажите processVersion, startAt и endAt без дополнительных фильтров");
        }
        const cohort = store.getDecisionShadowCohort(cohortProcessId, { processVersion: Number(url.searchParams.get("processVersion")),
          startAt: url.searchParams.get("startAt"), endAt: url.searchParams.get("endAt") }, auth.projectId);
        if (!cohort) throw new HttpError(404, "Версия процесса не найдена");
        json(response, 200, cohort);
        return;
      }

      const processId = routeParam(pathname, /^\/api\/v1\/processes\/([^/]+)$/);
      if (request.method === "GET" && processId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const process = store.getProcess(processId, auth.projectId);
        if (!process) throw new HttpError(404, "Процесс не найден");
        json(response, 200, process);
        return;
      }
      if (request.method === "PATCH" && processId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<UpdateProcessInput>(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Ожидается объект черновика");
        const updated = store.updateProcess(processId, body, auth.projectId);
        if (!updated) throw new HttpError(404, "Процесс не найден");
        json(response, 200, updated);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/process-instances") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        json(response, 200, { instances: store.listProcessInstances(100, auth.projectId) });
        return;
      }

      const replayProcessInstanceId = routeParam(pathname, /^\/api\/v1\/process-instances\/([^/]+)\/replay$/);
      if (request.method === "POST" && replayProcessInstanceId) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const body = await readJson<ReplayProcessInstanceInput>(request);
        const instance = store.replayProcessInstance(replayProcessInstanceId, body, auth.projectId, await scenarioContext(request, auth.projectId));
        if (!instance) throw new HttpError(404, "Экземпляр процесса не найден");
        const status = String(instance.status);
        if (!["completed", "failed", "cancelled"].includes(status)) {
          try {
            await processRuntime.startProcess({
              instanceId: String(instance.id),
              processId: String(instance.processId),
              projectId: auth.projectId,
              priority: typeof body.priority === "number" ? body.priority : 50,
            });
          } catch (error) {
            store.cancelProcessInstance(String(instance.id), auth.projectId);
            throw new HttpError(503, `Temporal не принял replay процесса: ${safeMessage(error)}`);
          }
        }
        json(response, 201, instance);
        return;
      }

      const intentPath = /^\/api\/v1\/process-instances\/([a-zA-Z0-9_-]{1,80})\/intent(\/commands(?:\/([a-zA-Z0-9_-]{1,80}))?)?$/.exec(pathname);
      if (intentPath?.[1]) {
        const instanceId = intentPath[1], commands = intentPath[2], commandId = intentPath[3];
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        if (request.method === "GET" && (!commands || commandId)) {
          const value = commandId ? store.getProcessIntentReceipt(instanceId, commandId, auth.projectId)
            : store.getProcessIntent(instanceId, auth.projectId);
          if (!value) throw new HttpError(404, "Экземпляр или команда не найдены");
          json(response, 200, value);
          return;
        }
        if (request.method !== "POST" || !commands || commandId) throw new HttpError(405, "Метод не поддерживается");
        const input = await readJson<unknown>(request, 32 * 1024, true);
        // readJson rechecks local credentials. Check OIDC expiry again after a slow upload.
        if (authenticationMode(config) === "oidc") await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const result = store.commandProcessIntent(instanceId, auth.subject, input, auth.projectId);
        if (!result) throw new HttpError(404, "Экземпляр процесса не найден");
        const { receipt } = result;
        if (receipt.status === "stale" || receipt.status === "rejected") {
          const stale = receipt.status === "stale";
          json(response, 409, { ...result, code: stale ? "INTENT_STALE" : "INTENT_REJECTED",
            error: stale ? "Состояние изменилось или срок ответа истёк" : "Команда сейчас недоступна" });
          return;
        }
        // A retry after committing but before notification must wake the same owner with the same Update ID.
        const updateId = "intent-v1-" + sha256Text(JSON.stringify([auth.projectId, instanceId, receipt.commandId]));
        notifyProcessRuntime(processRuntime, store, instanceId, "process.intent.changed", updateId);
        json(response, receipt.status === "accepted" ? 202 : 200, result);
        return;
      }

      const cancelProcessInstanceId = routeParam(pathname, /^\/api\/v1\/process-instances\/([^/]+)\/cancel$/);
      if (request.method === "POST" && cancelProcessInstanceId) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        if (!store.cancelProcessInstance(cancelProcessInstanceId, auth.projectId)) throw new HttpError(404, "Экземпляр процесса не найден");
        notifyProcessRuntime(processRuntime, store, cancelProcessInstanceId, "process.cancelled");
        noContent(response);
        return;
      }

      const processInstanceId = routeParam(pathname, /^\/api\/v1\/process-instances\/([^/]+)$/);
      if (request.method === "GET" && processInstanceId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const instance = store.getProcessInstance(processInstanceId, auth.projectId);
        if (!instance) throw new HttpError(404, "Экземпляр процесса не найден");
        json(response, 200, instance);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/events") {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        trackEventStream(response);
        if (localIdentities) localEventStreams.set(response, { request, projectId: auth.projectId });
        const afterFromQuery = Number.parseInt(url.searchParams.get("after") ?? "0", 10) || 0;
        const lastEventHeader = request.headers["last-event-id"];
        const lastEventId = Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader;
        let cursor = Math.max(afterFromQuery, Number.parseInt(lastEventId ?? "0", 10) || 0);
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        response.write(": connected\n\n");

        const flush = (): void => {
          if (response.destroyed || response.writableEnded) return;
          if (localIdentities) {
            try { localIdentities.assertCurrent(localIdentities.authenticate(request), auth.projectId, "read"); } catch { response.end(); return; }
          }
          for (const event of store.listEvents(cursor, 200, auth.projectId)) {
            cursor = event.id;
            response.write(`id: ${event.id}\n`);
            response.write(`event: ${event.type}\n`);
            response.write(`data: ${JSON.stringify(event)}\n\n`);
          }
        };
        flush();
        const interval = setInterval(flush, 1_000);
        const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
        response.once("close", () => {
          clearInterval(interval);
          clearInterval(heartbeat);
        });
        return;
      }

      const runHttpId = routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)\/http-actions$/);
      const runActionsId = runHttpId ?? routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)\/mcp-actions$/);
      if (request.method === "GET" && runActionsId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const before = url.searchParams.getAll("before");
        if (before.length > 1 || (before.length && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(before[0]!))) {
          throw new HttpError(400, "Укажите идентификатор вызова из предыдущей страницы");
        }
        const actions = runHttpId
          ? store.listRunHttpActions(runHttpId, auth.projectId, before[0])
          : store.listRunMcpActions(runActionsId, auth.projectId, before[0]);
        if (!actions) throw new HttpError(404, "Запуск или вызов не найден");
        json(response, 200, actions);
        return;
      }

      const runTraceId = routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)\/trace$/);
      if (request.method === "GET" && runTraceId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const trace = store.getRunTrace(runTraceId, auth.projectId);
        if (!trace) throw new HttpError(404, "Запуск не найден");
        json(response, 200, trace);
        return;
      }

      const replayRunId = routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)\/replay$/);
      if (request.method === "POST" && replayRunId) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const body = await readJson<ReplayRunInput>(request);
        const replay = store.replayRun(replayRunId, body, auth.projectId);
        if (!replay) throw new HttpError(404, "Запуск не найден");
        json(response, 201, replay);
        return;
      }

      const cancelRunId = routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)\/cancel$/);
      if (request.method === "POST" && cancelRunId) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const run = store.getRun(cancelRunId, auth.projectId);
        if (!run || !store.cancelRun(cancelRunId, auth.projectId)) throw new HttpError(404, "Запуск не найден");
        const process = run.process;
        const processInstanceId = process && typeof process === "object" && "instanceId" in process
          && typeof process.instanceId === "string" ? process.instanceId : null;
        if (processInstanceId) {
          notifyProcessRuntime(processRuntime, store, processInstanceId, "process.cancelled");
        }
        noContent(response);
        return;
      }

      const runId = routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)$/);
      if (request.method === "GET" && runId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, false);
        const run = store.getRun(runId, auth.projectId);
        if (!run) throw new HttpError(404, "Запуск не найден");
        json(response, 200, run);
        return;
      }

      const artifactRunId = routeParam(pathname, /^\/api\/v1\/runs\/([^/]+)\/artifacts$/);
      if (request.method === "GET" && artifactRunId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const result = store.getRunArtifacts(artifactRunId, auth.projectId);
        if (!result) throw new HttpError(404, "Запуск не найден");
        json(response, 200, result);
        return;
      }

      const reportDecisionArtifactId = routeParam(pathname, /^\/api\/v1\/artifacts\/([^/]+)\/decisions$/);
      if ((request.method === "GET" || request.method === "POST") && reportDecisionArtifactId) {
        const writing = request.method === "POST";
        const auth = await authorize(request, config, identityProvider, writing ? APPROVE_ROLES : READ_ROLES, true);
        const result = writing ? store.recordBusinessReportDecision(reportDecisionArtifactId, await readJson<unknown>(request, JSON_LIMIT_BYTES, true), auth.projectId, auth.subject)
          : store.getBusinessReportDecisions(reportDecisionArtifactId, auth.projectId, normalizeDecisionHistoryCursor(url.searchParams.get("beforeRevision")));
        if (!result) throw new HttpError(404, "Отчёт не найден");
        json(response, writing && "created" in result && result.created ? 201 : 200, result);
        return;
      }

      const reportEvalArtifactId = routeParam(pathname, /^\/api\/v1\/artifacts\/([^/]+)\/eval-candidate$/);
      if (request.method === "POST" && reportEvalArtifactId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const result = store.prepareBusinessReportEvalCandidate(reportEvalArtifactId, await readJson<unknown>(request), auth.projectId);
        if (!result) throw new HttpError(404, "Отчёт не найден");
        response.setHeader("Cache-Control", "no-store");
        json(response, 200, result);
        return;
      }

      const reportDatasetArtifactId = routeParam(pathname, /^\/api\/v1\/artifacts\/([^/]+)\/eval-dataset$/);
      if (request.method === "POST" && reportDatasetArtifactId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const result = store.createBusinessReportEvalDataset(reportDatasetArtifactId, await readJson<unknown>(request, KNOWLEDGE_JSON_LIMIT_BYTES), auth.projectId, auth.subject);
        if (!result) throw new HttpError(404, "Отчёт не найден");
        response.setHeader("Cache-Control", "no-store");
        json(response, result.created ? 201 : 200, result);
        return;
      }

      const reworkTaskId = routeParam(pathname, /^\/api\/v1\/report-rework-tasks\/([^/]+)$/);
      if (request.method === "GET" && reworkTaskId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const result = store.getBusinessReportReworkTask(reworkTaskId, auth.projectId);
        if (!result) throw new HttpError(404, "Задача исправления не найдена");
        json(response, 200, result);
        return;
      }

      const exportArtifactId = routeParam(pathname, /^\/api\/v1\/artifacts\/([^/]+)\/export$/);
      if (request.method === "POST" && exportArtifactId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const body = await readJson<{ format: unknown; expectedSha256: unknown; origin: unknown }>(request);
        const origin = normalizeOfficeOrigin(body?.origin);
        // Hash navigation in exported files must target this installation. The
        // normalized origin is part of the persisted derivative identity.
        const host = typeof request.headers.host === "string" ? request.headers.host : "";
        if (!host || new URL(origin).host !== new URL(`${new URL(origin).protocol}//${host}`).host) throw new HttpError(400, "Ссылки экспорта должны вести на текущий адрес АГАТ");
        const result = await store.exportBusinessReportArtifact(exportArtifactId, body, auth.projectId, auth.subject);
        if (!result) throw new HttpError(404, "Артефакт не найден");
        json(response, result.created ? 201 : 200, result);
        return;
      }

      const artifactId = routeParam(pathname, /^\/api\/v1\/artifacts\/([^/]+)\/download$/);
      if (request.method === "GET" && artifactId) {
        const auth = await authorize(request, config, identityProvider, READ_ROLES, true);
        const download = store.getArtifactDownload(artifactId, auth.projectId);
        if (!download) throw new HttpError(404, "Артефакт не найден");
        const filename = String(download.artifact.name ?? "artifact");
        const status = fs.statSync(download.filePath);
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": status.size,
          "content-disposition": attachmentDisposition(filename),
          "cache-control": "private, no-store",
        });
        fs.createReadStream(download.filePath).pipe(response);
        return;
      }

      if (request.method === "POST" && (pathname === "/api/v1/runs" || pathname === "/api/v1/runs/model-review")) {
        const auth = await authorize(request, config, identityProvider, EXECUTE_ROLES, true);
        const preview = pathname.endsWith("/model-review");
        const {body, reviewSha256, requestSha256} = launchInput<CreateRunInput>(
          await readJson<unknown>(request, JSON_LIMIT_BYTES, true), preview);
        const reviewer = () => launchActor(request, auth, identityProvider, requestSha256);
        if (preview) {
          sendModelReview(response, pathname, auth.projectId, store.reviewRunLaunch(body, auth.projectId, reviewer()));
          return;
        }
        const created = store.createRun(body, auth.projectId, null, reviewSha256 ? {...reviewer(), reviewSha256} : undefined);
        json(response, 201, created);
        return;
      }

      if (request.method === "PATCH" && pathname === "/api/v1/settings/scheduler") {
        await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<{ mode?: unknown; globalMaxConcurrency?: number }>(request);
        const mode = parseSchedulerMode(body.mode);
        runWithPostgresSystemScope(() => store.updateScheduler(mode, body.globalMaxConcurrency));
        json(response, 200, { mode, globalMaxConcurrency: body.globalMaxConcurrency });
        return;
      }

      if (pathname === "/api/v1/settings/data-policy" && (request.method === "GET" || request.method === "PUT")) {
        const auth = await authorize(request, config, identityProvider, request.method === "PUT" ? ADMIN_ROLES : READ_ROLES, request.method === "PUT");
        if (request.method === "PUT") {
          const body = await readJson<{ enabled?: unknown } | null>(request);
          const enabled = body?.enabled;
          if (typeof enabled !== "boolean") throw new HttpError(400, "Укажите логическое значение enabled");
          json(response, 200, runWithPostgresSystemScope(() => store.setDataPolicySettings(enabled, auth.username)));
        } else {
          json(response, 200, runWithPostgresSystemScope(() => store.getDataPolicySettings()));
        }
        return;
      }
      const modelPolicyNodeId = routeParam(pathname, /^\/api\/v1\/nodes\/([^/]+)\/model-data-policy$/);
      if (request.method === "PUT" && modelPolicyNodeId) {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<Parameters<AgatStore["setModelDataPolicy"]>[1]>(request);
        json(response, 200, runWithPostgresSystemScope(() => store.setModelDataPolicy(modelPolicyNodeId, body, auth.username)));
        return;
      }
      const protectCollectionId = routeParam(pathname, /^\/api\/v1\/knowledge\/collections\/([^/]+)\/data-protection$/);
      if (request.method === "PUT" && protectCollectionId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        json(response, 200, store.protectKnowledgeCollection(protectCollectionId, auth.projectId, auth.username));
        return;
      }
      const publicationDocumentId = routeParam(pathname, /^\/api\/v1\/knowledge\/documents\/([^/]+)\/publication$/);
      if (request.method === "PUT" && publicationDocumentId) {
        const auth = await authorize(request, config, identityProvider, DESIGN_ROLES, true);
        const body = await readJson<{ isPublic: boolean; revisionSha256?: string }>(request);
        json(response, 200, store.setDocumentPublication(publicationDocumentId, auth.projectId, body?.isPublic, auth.username, body?.revisionSha256));
        return;
      }
      const dataPrepareId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/data\/prepare$/);
      if (request.method === "POST" && dataPrepareId) {
        const node = requireWorker(request, store);
        json(response, 200, store.prepareDataContext(String(node.id), dataPrepareId));
        return;
      }
      const dataAuthorizeId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/data\/authorize$/);
      if (request.method === "POST" && dataAuthorizeId) {
        const node = requireWorker(request, store);
        const body = await readJson<Parameters<AgatStore["authorizeDataCall"]>[2]>(request);
        json(response, 200, store.authorizeDataCall(String(node.id), dataAuthorizeId, body));
        return;
      }

      if (request.method === "PATCH" && pathname === "/api/v1/settings/model-router") {
        await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<Partial<ModelRouterPolicy>>(request);
        if (body.strategy !== undefined && !["balanced", "performance", "efficiency"].includes(body.strategy)) {
          throw new HttpError(400, "strategy должен быть balanced, performance или efficiency");
        }
        for (const key of ["minContextTokens", "minQualityScore", "minBatteryPercent", "maxTemperatureC"] as const) {
          if (body[key] !== undefined && (typeof body[key] !== "number" || !Number.isFinite(body[key]))) {
            throw new HttpError(400, `${key} должен быть числом`);
          }
        }
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          throw new HttpError(400, "enabled должен быть boolean");
        }
        if (body.allowUnknownProfiles !== undefined && typeof body.allowUnknownProfiles !== "boolean") {
          throw new HttpError(400, "allowUnknownProfiles должен быть boolean");
        }
        json(response, 200, runWithPostgresSystemScope(() => store.updateModelRouterPolicy(body)));
        return;
      }

      const modelReviewId = routeParam(pathname, /^\/api\/v1\/approvals\/([^/]+)\/model-review$/);
      if (request.method === "POST" && modelReviewId) {
        const auth = await authorize(request,config,identityProvider,APPROVE_ROLES,true);
        const data = await readJson<Record<string,unknown>>(request,JSON_LIMIT_BYTES,true);
        if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some(key=>key!=="formData"))
          throw new HttpError(400,"Проверьте состав полей формы");
        const actor = modelReviewer(request,auth,identityProvider);
        const review = store.reviewModelStage(modelReviewId,auth.projectId,actor,data.formData);
        sendModelReview(response, pathname, auth.projectId, review);
        return;
      }

      const approvalStageId = routeParam(pathname, /^\/api\/v1\/approvals\/([^/]+)$/);
      if (request.method === "POST" && approvalStageId) {
        const auth = await authorize(request, config, identityProvider, APPROVE_ROLES, true);
        const data = await readJson<Record<string,unknown>>(request,JSON_LIMIT_BYTES,true);
        const reviewed = data && typeof data === "object" && ("request" in data || "modelReviewSha256" in data);
        if (reviewed && (Object.keys(data).length !== 2 || !("request" in data)
            || typeof data.modelReviewSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.modelReviewSha256)))
          throw new HttpError(400,"Проверьте подтверждение передачи");
        // A nested decision cannot be mistaken for an ordinary approval on an older replica.
        const body = approvalDecision(reviewed ? data.request : data);
        if (reviewed && body.decision !== "approve") throw new HttpError(400,"Для отказа подтверждение не нужно");
        const confirmation = reviewed ? {actor:modelReviewer(request,auth,identityProvider),
          reviewSha256:String(data.modelReviewSha256)} : undefined;
        const currentApproval = overviewApprovalItems(store, auth.projectId)
          .find((item) => approvalMatches(item, "stage", "stageId", approvalStageId));
        if (!currentApproval) throw new HttpError(404, "Согласование не найдено или уже обработано");
        const form = (currentApproval as { form?: ProcessApprovalForm }).form;
        if (body.decision === "approve" && form) {
          body.formData = validateProcessFormData(form, body.formData);
        }
        const processInstanceId = store.processDecisionWrite(() => {
          const instanceId = store.decideApproval(approvalStageId, body.decision === "approve", auth.projectId, body.formData, confirmation);
          store.recordPlatformEvent(
            "approval.decision.recorded",
            body.decision === "reject" ? "Запрос отклонён оператором" : "Запрос согласован оператором",
            approvalDecisionAuditData({
              projectId: auth.projectId,
              approval: currentApproval,
              decision: body,
              actorSubject: auth.subject,
              actorDisplay: auth.username,
            }),
            body.decision === "reject" ? "warn" : "info",
          );
          return instanceId;
        });
        notifyProcessRuntime(processRuntime, store, processInstanceId, `approval.${body.decision}`);
        noContent(response);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/edge/enrollment/challenges") {
        if (!config.edgeEnabled || !edgeAttestation.available) {
          throw new HttpError(503, edgeAttestation.reason ?? "Native edge enrollment выключен");
        }
        const body = await readJson<EdgeEnrollmentChallengeInput>(request);
        if (!body.enrollmentToken || !tokensEqual(body.enrollmentToken, config.enrollmentToken)) {
          throw new HttpError(403, "Токен регистрации недействителен");
        }
        if (body.platform !== "android" && body.platform !== "ios") {
          throw new HttpError(400, "platform должен быть android или ios");
        }
        const expectedApplicationId = body.platform === "android"
          ? config.edgeAndroidApplicationId
          : config.edgeIosApplicationId;
        if (!body.applicationId || body.applicationId !== expectedApplicationId) {
          throw new HttpError(403, "Application ID не разрешён edge policy");
        }
        json(response, 201, store.issueEdgeEnrollmentChallenge({
          name: body.name,
          platform: body.platform,
          applicationId: body.applicationId,
        }));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/edge/enroll") {
        if (!config.edgeEnabled || !edgeAttestation.available) {
          throw new HttpError(503, edgeAttestation.reason ?? "Native edge enrollment выключен");
        }
        const body = await readJson<EdgeWorkerRegistration>(request);
        if (body.platform !== "android" && body.platform !== "ios") {
          throw new HttpError(400, "platform должен быть android или ios");
        }
        if (!Array.isArray(body.models)) throw new HttpError(400, "models должен быть массивом");
        if (typeof body.challengeId !== "string" || !body.challengeId
          || body.challengeId.length > 120
          || typeof body.challenge !== "string" || !body.challenge
          || body.challenge.length > 512
          || typeof body.name !== "string" || !body.name.trim()
          || body.name.length > 120) {
          throw new HttpError(400, "Challenge или имя edge-узла заданы некорректно");
        }
        if (body.modelProfiles !== undefined && !Array.isArray(body.modelProfiles)) {
          throw new HttpError(400, "modelProfiles должен быть массивом");
        }
        if (body.embeddingModels !== undefined && !Array.isArray(body.embeddingModels)) {
          throw new HttpError(400, "embeddingModels должен быть массивом");
        }
        if (!body.attestation || typeof body.attestation !== "object"
          || (body.attestation.provider !== "play_integrity" && body.attestation.provider !== "app_attest")
          || typeof body.attestation.token !== "string" || !body.attestation.token
          || body.attestation.token.length > 256_000
          || typeof body.attestation.keyId !== "string" || !body.attestation.keyId
          || body.attestation.keyId.length > 1_024
          || typeof body.attestation.applicationId !== "string") {
          throw new HttpError(400, "Attestation evidence неполна или слишком велика");
        }
        const expectedApplicationId = body.platform === "android"
          ? config.edgeAndroidApplicationId
          : config.edgeIosApplicationId;
        if (body.attestation.applicationId !== expectedApplicationId) {
          throw new HttpError(403, "Application ID не разрешён edge policy");
        }
        const challenge = store.claimEdgeEnrollmentChallenge({
          id: body.challengeId,
          challenge: body.challenge,
          name: body.name,
          platform: body.platform,
          applicationId: body.attestation.applicationId,
        });
        if (!challenge) throw new HttpError(409, "Edge enrollment challenge истёк, использован или не совпадает");
        try {
          const verdict = await edgeAttestation.verify({ challenge, registration: body });
          const registered = store.registerEdgeNode(body, verdict);
          store.finishEdgeEnrollmentChallenge(challenge.id, true);
          json(response, 201, {
            ...registered,
            trust: {
              kind: "hardware_attested",
              provider: verdict.provider,
              applicationId: verdict.applicationId,
              attestedAt: verdict.issuedAt,
              environment: verdict.environment,
            },
          });
        } catch (error) {
          store.finishEdgeEnrollmentChallenge(challenge.id, false, safeMessage(error));
          throw error;
        }
        return;
      }

      const remoteWipeNodeId = routeParam(pathname, /^\/api\/v1\/nodes\/([^/]+)\/remote-wipe$/);
      if (request.method === "POST" && remoteWipeNodeId) {
        const auth = await authorize(request, config, identityProvider, ADMIN_ROLES, true);
        const body = await readJson<{ reason?: string }>(request);
        if (!body.reason?.trim()) throw new HttpError(400, "Причина remote wipe обязательна");
        json(response, 202, store.requestEdgeRemoteWipe(remoteWipeNodeId, body.reason, auth.subject));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/workers/attestation/challenge") {
        const body = await readJson<WorkerRuntimeAttestationChallengeInput>(request);
        if (!body.enrollmentToken || !tokensEqual(body.enrollmentToken, config.enrollmentToken)) {
          throw new HttpError(403, "Токен регистрации недействителен");
        }
        if (!body.release || !body.name?.trim() || !body.platform?.trim()) {
          throw new HttpError(400, "Runtime attestation challenge требует worker binding и signed release identity");
        }
        json(response, 201, runWithPostgresSystemScope(() =>
          store.issueWorkerRuntimeAttestationChallenge(body)));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/workers/attestation/refresh") {
        const node = requireWorker(request, store);
        const body = await readJson<{
          runtimeChallengeId?: string;
          runtimeAttestation?: WorkerRuntimeAttestationEnvelope;
        }>(request);
        if (!body.runtimeChallengeId || !body.runtimeAttestation) {
          throw new HttpError(400, "Runtime attestation refresh требует challenge и evidence");
        }
        try {
          json(response, 200, runWithPostgresSystemScope(() => store.refreshWorkerRuntimeAttestation(
            String(node.id),
            body.runtimeChallengeId!,
            body.runtimeAttestation!,
          )));
        } catch (error) {
          store.finishWorkerRuntimeAttestationChallenge(body.runtimeChallengeId, safeMessage(error));
          throw error;
        }
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/workers/register") {
        const body = await readJson<WorkerRegistration>(request);
        if (!body.enrollmentToken || !tokensEqual(body.enrollmentToken, config.enrollmentToken)) {
          throw new HttpError(403, "Токен регистрации недействителен");
        }
        if (!Array.isArray(body.models)) throw new HttpError(400, "models должен быть массивом");
        if (body.agentRuntimes !== undefined && !Array.isArray(body.agentRuntimes)) {
          throw new HttpError(400, "agentRuntimes должен быть массивом");
        }
        if (body.modelProfiles !== undefined && !Array.isArray(body.modelProfiles)) {
          throw new HttpError(400, "modelProfiles должен быть массивом");
        }
        if (body.embeddingModels !== undefined && !Array.isArray(body.embeddingModels)) {
          throw new HttpError(400, "embeddingModels должен быть массивом");
        }
        let registered: ReturnType<AgatStore["registerNode"]>;
        try {
          registered = store.registerNode(body);
        } catch (error) {
          if (body.runtimeChallengeId) {
            store.finishWorkerRuntimeAttestationChallenge(body.runtimeChallengeId, safeMessage(error));
          }
          throw error;
        }
        json(response, 201, registered);
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/workers/heartbeat") {
        const node = requireWorker(request, store, true);
        const body = await readJson<{ metrics?: WorkerMetrics; capabilities?: WorkerCapabilities }>(request);
        if (body.capabilities && !Array.isArray(body.capabilities.models)) {
          throw new HttpError(400, "capabilities.models должен быть массивом");
        }
        if (body.capabilities?.agentRuntimes !== undefined && !Array.isArray(body.capabilities.agentRuntimes)) {
          throw new HttpError(400, "capabilities.agentRuntimes должен быть массивом");
        }
        if (body.capabilities?.modelProfiles !== undefined && !Array.isArray(body.capabilities.modelProfiles)) {
          throw new HttpError(400, "capabilities.modelProfiles должен быть массивом");
        }
        if (body.capabilities?.embeddingModels !== undefined && !Array.isArray(body.capabilities.embeddingModels)) {
          throw new HttpError(400, "capabilities.embeddingModels должен быть массивом");
        }
        store.heartbeatNode(String(node.id), body.metrics ?? {}, body.capabilities);
        if (node.trust_kind === "hardware_attested") json(response, 200, store.edgeControl(String(node.id)));
        else noContent(response);
        return;
      }

      if (request.method === "GET" && pathname === "/api/v1/edge/control") {
        const node = requireWorker(request, store, true);
        if (node.trust_kind !== "hardware_attested") throw new HttpError(403, "Control channel доступен только edge-узлам");
        json(response, 200, store.edgeControl(String(node.id)));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/edge/control/wipe-ack") {
        const node = requireWorker(request, store, true);
        if (node.trust_kind !== "hardware_attested") throw new HttpError(403, "Control channel доступен только edge-узлам");
        const body = await readJson<EdgeWipeAcknowledgement>(request);
        if (typeof body.credentialsDeleted !== "boolean" || typeof body.localDataDeleted !== "boolean") {
          throw new HttpError(400, "wipe acknowledgement должен содержать boolean deletion flags");
        }
        json(response, 200, store.acknowledgeEdgeRemoteWipe(String(node.id), body));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/workers/knowledge/lease") {
        const node = requireWorker(request, store);
        const lease = store.leaseKnowledgeEmbedding(String(node.id));
        if (!lease) {
          noContent(response);
          return;
        }
        json(response, 200, lease);
        return;
      }

      const renewKnowledgeLeaseId = routeParam(pathname, /^\/api\/v1\/workers\/knowledge\/leases\/([^/]+)\/renew$/);
      if (request.method === "POST" && renewKnowledgeLeaseId) {
        const node = requireWorker(request, store);
        if (!store.renewKnowledgeEmbeddingLease(String(node.id), renewKnowledgeLeaseId)) {
          throw new HttpError(404, "Embedding-аренда не найдена");
        }
        noContent(response);
        return;
      }

      const completeKnowledgeLeaseId = routeParam(pathname, /^\/api\/v1\/workers\/knowledge\/leases\/([^/]+)\/complete$/);
      if (request.method === "POST" && completeKnowledgeLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<{ embeddings?: KnowledgeEmbeddingResult[] }>(request, KNOWLEDGE_JSON_LIMIT_BYTES);
        if (!Array.isArray(body.embeddings)) throw new HttpError(400, "embeddings должен быть массивом");
        json(response, 200, store.completeKnowledgeEmbedding(
          String(node.id),
          completeKnowledgeLeaseId,
          body.embeddings,
        ));
        return;
      }

      const failKnowledgeLeaseId = routeParam(pathname, /^\/api\/v1\/workers\/knowledge\/leases\/([^/]+)\/fail$/);
      if (request.method === "POST" && failKnowledgeLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<{ error?: unknown; contextLimit?: unknown }>(request);
        if (typeof body.error !== "string" || !body.error.trim()) throw new HttpError(400, "Описание ошибки обязательно");
        if (body.contextLimit !== undefined && body.contextLimit !== "embedding_input") {
          throw new HttpError(400, "Неизвестный лимит индексации");
        }
        json(response, 200, store.failKnowledgeEmbedding(String(node.id), failKnowledgeLeaseId, body.error, body.contextLimit));
        return;
      }

      if (request.method === "POST" && pathname === "/api/v1/workers/lease") {
        const node = requireWorker(request, store);
        const body = await readJson<{ workerVersion?: string; stageCheckpoints?: unknown }>(request, JSON_LIMIT_BYTES, true);
        requireWorker(request, store);
        const workerVersion = typeof body.workerVersion === "string" ? body.workerVersion : "unknown";
        const lease = store.leaseNext(String(node.id), workerVersion, config.mcpEnabled, mcpGateway.sandboxSnapshot(),
          checkpointCapability(body.stageCheckpoints));
        if (!lease) {
          noContent(response);
          return;
        }
        json(response, 200, lease);
        return;
      }

      const checkpointLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/checkpoint$/);
      if (request.method === "POST" && checkpointLeaseId) {
        requireWorker(request, store);
        const body = await readJson<unknown>(request, JSON_LIMIT_BYTES, true);
        const node = requireWorker(request, store);
        json(response, 200, store.saveCheckpoint(String(node.id), checkpointLeaseId, body));
        return;
      }

      const renewLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/renew$/);
      if (request.method === "POST" && renewLeaseId) {
        const node = requireWorker(request, store);
        if (!store.renewLease(String(node.id), renewLeaseId)) throw new HttpError(404, "Аренда не найдена");
        noContent(response);
        return;
      }

      const eventLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/events$/);
      if (request.method === "POST" && eventLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<{ level?: string; message?: string; data?: Record<string, unknown> }>(request);
        if (!body.message?.trim()) throw new HttpError(400, "Сообщение события обязательно");
        const event = store.appendLeaseEvent(
          String(node.id),
          eventLeaseId,
          body.level ?? "info",
          body.message,
          body.data ?? null,
        );
        json(response, 201, event);
        return;
      }

      const knowledgeSearchLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/knowledge\/search$/);
      if (request.method === "POST" && knowledgeSearchLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<KnowledgeSearchRequest>(request);
        const result = knowledgeSearch
          ? await knowledgeSearch.search(bearerToken(request.headers.authorization)!, String(node.id), knowledgeSearchLeaseId, body)
          : store.searchKnowledge(String(node.id), knowledgeSearchLeaseId, body);
        json(response, 200, result);
        return;
      }

      const mcpLeaseCallId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/mcp\/tools\/call$/);
      if (request.method === "POST" && mcpLeaseCallId) {
        const node = requireWorker(request, store);
        const body = await readJson<{
          publicName?: string;
          clientCallId?: string;
          arguments?: Record<string, unknown>;
        }>(request);
        if (typeof body.publicName !== "string" || !body.publicName) throw new HttpError(400, "publicName обязателен");
        if (typeof body.clientCallId !== "string" || !body.clientCallId) throw new HttpError(400, "clientCallId обязателен");
        const traceparentHeader = request.headers.traceparent;
        const result = await mcpGateway.callLeaseTool({
          nodeId: String(node.id),
          leaseId: mcpLeaseCallId,
          publicName: body.publicName,
          clientCallId: body.clientCallId,
          arguments: body.arguments === undefined ? {} : body.arguments,
          traceparent: typeof traceparentHeader === "string" ? traceparentHeader : null,
        });
        json(response, result.status === "waiting_approval" || result.status === "executing" ? 202 : 200, result);
        return;
      }

      const mcpLeaseStatusMatch = /^\/api\/v1\/leases\/([^/]+)\/mcp\/tool-calls\/([^/]+)$/.exec(pathname);
      if (request.method === "GET" && mcpLeaseStatusMatch?.[1] && mcpLeaseStatusMatch[2]) {
        const node = requireWorker(request, store);
        const result = mcpGateway.getLeaseCall(
          String(node.id),
          decodeURIComponent(mcpLeaseStatusMatch[1]),
          decodeURIComponent(mcpLeaseStatusMatch[2]),
        );
        if (!result) throw new HttpError(404, "MCP-вызов не найден");
        json(response, result.status === "waiting_approval" || result.status === "executing" ? 202 : 200, result);
        return;
      }

      const mcpLeaseCancelMatch = /^\/api\/v1\/leases\/([^/]+)\/mcp\/tool-calls\/([^/]+)\/cancel$/.exec(pathname);
      if (request.method === "POST" && mcpLeaseCancelMatch?.[1] && mcpLeaseCancelMatch[2]) {
        const node = requireWorker(request, store);
        const result = mcpGateway.cancelLeaseCall(
          String(node.id),
          decodeURIComponent(mcpLeaseCancelMatch[1]),
          decodeURIComponent(mcpLeaseCancelMatch[2]),
        );
        if (!result) throw new HttpError(404, "MCP-вызов не найден");
        json(response, result.status === "executing" ? 202 : 200, result);
        return;
      }

      const shadowIntentLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/decision-shadow\/intent$/);
      if (request.method === "POST" && shadowIntentLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<unknown>(request);
        json(response, 200, store.beginDecisionShadow(String(node.id), shadowIntentLeaseId, body));
        return;
      }

      const shadowLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/decision-shadow$/);
      if (request.method === "POST" && shadowLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<unknown>(request);
        const observation = store.recordDecisionShadow(String(node.id), shadowLeaseId, body);
        json(response, 200, observation);
        return;
      }

      const completeLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/complete$/);
      if (request.method === "POST" && completeLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<{
          output?: string;
          artifacts?: WorkerArtifactInput[];
          metrics?: WorkerExecutionMetrics;
        }>(request);
        if (typeof body.output !== "string") throw new HttpError(400, "output должен быть строкой");
        if (body.artifacts !== undefined && !Array.isArray(body.artifacts)) {
          throw new HttpError(400, "artifacts должен быть массивом");
        }
        const result = store.completeLease(
          String(node.id),
          completeLeaseId,
          body.output,
          body.artifacts ?? [],
          body.metrics ?? {},
        );
        notifyProcessRuntime(processRuntime, store, result.processInstanceId, "lease.completed");
        json(response, 200, result);
        return;
      }

      const failLeaseId = routeParam(pathname, /^\/api\/v1\/leases\/([^/]+)\/fail$/);
      if (request.method === "POST" && failLeaseId) {
        const node = requireWorker(request, store);
        const body = await readJson<{ error?: unknown; contextLimit?: unknown }>(request);
        if (typeof body?.error !== "string" || !body.error.trim()) throw new HttpError(400, "Описание ошибки обязательно");
        if (body.contextLimit !== undefined && !isWorkerContextLimit(body.contextLimit)) {
          throw new HttpError(400, "Неизвестный лимит контекста");
        }
        const result = store.failLease(String(node.id), failLeaseId, body.error, body.contextLimit);
        notifyProcessRuntime(processRuntime, store, result.processInstanceId, result.retrying ? "lease.retrying" : "lease.failed");
        json(response, 200, result);
        return;
      }

      if (pathname.startsWith("/a2a/")) {
        throw new A2AProtocolError(404, "NOT_FOUND", "OPERATION_NOT_FOUND", "A2A-операция не найдена");
      }
      if (pathname.startsWith("/api/")) {
        throw new HttpError(404, "Маршрут API не найден");
      }
      if (!serveStatic(config, pathname, response)) {
        throw new HttpError(404, "Страница не найдена");
      }
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (request.method === "GET" && pathname === "/api/v1/health/control-plane") {
        json(response, 503, {status: "degraded"});
        return;
      }
      if (error instanceof A2AProtocolError || pathname.startsWith("/a2a/")) {
        const protocolError = error instanceof A2AProtocolError
          ? error
          : new A2AProtocolError(500, "INTERNAL", "INTERNAL_ERROR", "Внутренняя ошибка A2A adapter");
        const headers: Record<string, string> = protocolError.httpStatus === 401
          ? { "www-authenticate": 'Bearer realm="agat-a2a"' }
          : {};
        a2aJson(response, protocolError.httpStatus, a2aErrorBody(protocolError), headers);
        return;
      }
      if (error instanceof ScenarioPreflightError) {
        json(response, 409, { error: safeMessage(error), preflight: error.preflight });
        return;
      }
      if (error instanceof MemoryConflict) {
        json(response, 409, {error: error.message, code: "MEMORY_VERSION_CONFLICT"});
        return;
      }
      if (error instanceof InvalidIntentCommand || error instanceof IntentJournalConflict) {
        const invalid = error instanceof InvalidIntentCommand;
        json(response, invalid ? 400 : 409, { error: error.message, code: invalid ? "INTENT_INVALID" : "INTENT_CONFLICT" });
        return;
      }
      if (error instanceof ModelJournalCursorError) {
        json(response, 400, {error:error.message,code:"MODEL_JOURNAL_CURSOR"});
        return;
      }
      if (error instanceof ModelReconciliationError) {
        json(response, error.status, {error:error.message,code:"MODEL_RECONCILIATION"});
        return;
      }
      if (error instanceof TransferPolicyError || error instanceof DirectMessageError) {
        json(response,error.status,{error:error.message,code:error.code});
        return;
      }
      if (error instanceof ModelRevisionConflict) {
        json(response, 409, { error: safeMessage(error), code: "MODEL_REVISION_CONFLICT" });
        return;
      }
      if (error instanceof A2AOutboundConflict) {
        json(response, 409, { error: error.message, code: error.code, outboundTaskId: error.outboundTaskId });
        return;
      }
      if (error instanceof McpStartLimitExceeded) {
        response.setHeader("Retry-After", String(error.retryAfterSeconds));
        json(response, 429, { error: error.message, code: "MCP_START_LIMIT", retryAfterSeconds: error.retryAfterSeconds });
        return;
      }
      if (error instanceof McpCallConflict) {
        json(response, 409, { error: safeMessage(error), code: "MCP_CALL_CONFLICT" });
        return;
      }
      if (error instanceof CredentialRevisionConflict) {
        json(response, 409, { error: safeMessage(error), code: "CREDENTIAL_REVISION_CONFLICT" });
        return;
      }
      if (error instanceof McpEmergencyConflict) {
        json(response, 409, { error: safeMessage(error), code: "MCP_EMERGENCY_CONFLICT" });
        return;
      }
      if (error instanceof McpSettingsConflict) {
        json(response, 409, { error: safeMessage(error), code: "MCP_SETTINGS_CONFLICT" });
        return;
      }
      if (error instanceof ProcessDraftConflict) {
        json(response, 409, { error: safeMessage(error), code: "PROCESS_DRAFT_CONFLICT" });
        return;
      }
      if (error instanceof ScheduledStartConflictError) {
        json(response, 409, { error: safeMessage(error), code: "SCHEDULED_START_IDEMPOTENCY_CONFLICT" });
        return;
      }
      if (error instanceof ScheduledStartCancelledError) {
        json(response, 409, { error: safeMessage(error), code: "SCHEDULED_START_CANCELLED" });
        return;
      }
      const status = error instanceof HttpError
        || error instanceof CheckpointConflict
        || error instanceof ApprovalConflict
        || error instanceof ChatError
        || error instanceof DataPolicyTargetNotFound
        || error instanceof DocumentPublicationConflict
        || error instanceof KnowledgeParserBusyError
        || error instanceof BusinessReportOfficeError
        || error instanceof BusinessReportDecisionError
        || error instanceof BusinessReportEvalError
        || error instanceof KnowledgeSearchExecutorError
        || error instanceof WorkerLauncherError
        || error instanceof AuthenticationError || error instanceof ChannelBindingConflict
        || error instanceof EdgeAttestationError
        ? error.status
        : error instanceof A2ATransportError
          ? error.httpStatus
        : error instanceof Error && "code" in error && (error.code === "AGAT_COMMIT_UNKNOWN" || error.code === "AGAT_COMMIT_ROLLED_BACK")
          ? 503
        : 400;
      json(response, status, {
        error: safeMessage(error),
        ...(error instanceof BusinessReportEvalError || error instanceof BusinessReportDecisionError ? { code: error.code } : {}),
        ...(status === 400 && error instanceof Error && "code" in error && error.code === "AGAT_RETRIEVAL_CANDIDATES"
          ? { contextLimit: "retrieval_candidates" } : {}),
      });
    }
    }));
    void requestTask.catch((error) => {
      if (!response.headersSent) json(response, 500, { error: safeMessage(error) });
      else response.end();
    });
  });
  if (processRuntime.snapshot().mode === "temporal") {
    const unsubscribe = store.onProcessLeaseFailure(id => notifyProcessRuntime(processRuntime, store, id, "lease.failed"));
    server.once("close", unsubscribe);
  }
  const providerStop = new AbortController();
  const providerSignal = AbortSignal.any([shutdownSignal, providerStop.signal]);
  let providerBusy = false;
  const providerTimer = store.modelConnections.allowlist.length || runWithPostgresSystemScope(() =>
    store.db.prepare("SELECT id FROM model_connections LIMIT 1").get()) ? setInterval(() => {
    if (providerBusy || providerSignal.aborted || !deploymentStatus().controlPlaneAvailable) return;
    providerBusy = true;
    void runWithPostgresSystemScope(() => runServerModel(store, providerSignal))
      .then(result => { if (result) notifyProcessRuntime(processRuntime,store,result.instance,result.reason); })
      .catch(() => { if (!providerSignal.aborted) console.warn("Не удалось обработать очередь серверных моделей"); })
      .finally(() => { providerBusy = false; });
  }, 500) : undefined;
  providerTimer?.unref();
  server.on("connection", socket => {
    if (serverStop.signal.aborted) {
      socket.destroy();
      return;
    }
    awaitingFirstRequest.add(socket);
    socket.once("close", () => {
      awaitingFirstRequest.delete(socket);
      // An early response may finish before the client closes mid-upload.
      incoming.delete(socket);
    });
  });
  server.once("close", () => { clearInterval(providerTimer); providerStop.abort(); });

  let pushPumpRunning = false;
  const pushTimer = setInterval(() => {
    if (shutdownSignal.aborted || !config.a2aEnabled || localIdentities || !deploymentStatus().controlPlaneAvailable || pushPumpRunning) return;
    pushPumpRunning = true;
    let deliveries: ReturnType<AgatStore["claimA2APushDeliveries"]>;
    try {
      deliveries = store.claimA2APushDeliveries(10);
    } catch (error) {
      pushPumpRunning = false;
      console.warn(`Ошибка A2A push outbox: ${safeMessage(error)}`);
      return;
    }
    void Promise.all(deliveries.map(async (delivery) => {
      try {
        await sendA2APush(delivery.url, delivery.authorization, delivery.payload, a2aOutboundPolicy,delivery);
        store.completeA2APushDelivery(delivery, null);
      } catch (error) {
        store.completeA2APushDelivery(delivery,error instanceof TransferPolicyError
          ? "Уведомление остановлено настройкой проекта" : "Не удалось подтвердить доставку уведомления");
      }
    })).finally(() => { pushPumpRunning = false; });
  }, 500);
  pushTimer.unref();
  server.once("close", () => {
    clearInterval(pushTimer);
    shutdownSignal.removeEventListener("abort", drainConnections);
  });
  if (chat) {
    const timer = setInterval(() => {
      if (!shutdownSignal.aborted && deploymentStatus().controlPlaneAvailable) {
        void chat.pump().catch(() => console.warn("Ошибка сверки диалогов. Проверьте состояние очереди доставки."));
      }
    }, 1000);
    timer.unref();
    const stopChat = () => { clearInterval(timer); chat.stop(); };
    server.once("close", stopChat);
    if (shutdownSignal.aborted) stopChat();
    else shutdownSignal.addEventListener("abort", stopChat, { once: true });
  }
  // A disconnected client can leave work running after the last socket
  // closes. Wait for MCP settlement and cleanup before releasing the store.
  let closing: Promise<void> | undefined;
  return Object.assign(server, {
    closeAndDrain(): Promise<void> {
      if (closing) return closing;
      // An external abort still permits a final HTTP 503. New idle
      // connections may therefore exist when the owner closes the listener.
      const wasAborted = shutdownSignal.aborted;
      let finish!: () => void;
      const httpClosed = new Promise<void>(resolve => { finish = resolve; });
      closing = Promise.all([httpClosed, mcpGateway.shutdown()]).then(() => undefined);
      serverStop.abort();
      if (wasAborted) drainConnections();
      // Node stops its request timeout checks when the listener closes.
      // Allow a final five seconds for bodies already being uploaded. A
      // complete request can still be waiting for its handler or response.
      const bodyDeadline = setTimeout(() => {
        for (const request of incoming.values()) {
          if (!request.complete) request.destroy();
        }
      }, 5_000);
      bodyDeadline.unref();
      server.close(() => {
        clearTimeout(bodyDeadline);
        finish();
      });
      return closing;
    },
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  validateRemoteBinding(config);
  if (process.env.AGAT_REPORT_VAULT) {
    const release = holdReportLocks([path.join(path.dirname(config.dbPath), ".coordinator.lock"),
      path.join(process.env.AGAT_REPORT_VAULT, ".coordinator.lock")]);
    process.once("exit", release);
  }
  const telemetry = new CoordinatorTelemetry({
    enabled: config.otelEnabled,
    serviceName: config.otelServiceName,
    exporterEndpoint: config.otelExporterEndpoint,
  });
  const poolAllocation = knowledgeSearchPoolAllocation(config.knowledgeSearchExecution, config.postgresPoolMax);
  const storeOptions: StoreOptions = {
    seedDemo: config.seedDemo,
    leaseTtlSeconds: config.leaseTtlSeconds,
    decisionShadowEnabled: config.decisionShadowEnabled,
    knowledgeSearchMaxCandidates: config.knowledgeSearchMaxCandidates,
    artifactsDir: config.artifactsDir,
    credentialsKey: config.credentialsKey,
    mcpToolStartsPerMinute: config.mcpToolStartsPerMinute,
    // The legacy credentials fallback can equal the admin token. Never use it to protect provider keys.
    modelCredentialsKey: providerCredentialsKey(config.credentialsKey, config.adminToken),
    modelEndpoints: config.modelEndpoints,
    modelA2APolicy: config.a2aEnabled && config.a2aOutboundEnabled ? {
      allowLoopback: config.a2aAllowLoopbackOutbound,
      timeoutMs: config.a2aOutboundTimeoutSeconds * 1000,
      maxResponseBytes: config.a2aMaxResponseBytes,
    } : undefined,
    temporalProcesses: config.temporalEnabled,
    edgeChallengeTtlSeconds: config.edgeChallengeTtlSeconds,
    telemetry,
    stateStoreDriver: config.stateStoreDriver,
    coordinatorInstanceId: config.coordinatorInstanceId,
    region: config.region,
    residencyDomain: config.residencyDomain,
    regionLossDrActivationId: config.regionLossDrActivationId,
    regionLossDrWriteEpoch: config.regionLossDrWriteEpoch,
    workerReleasePublicKeys: config.workerReleasePublicKeys,
    requireSignedWorkerReleases: config.requireSignedWorkerReleases,
    workerProvenancePublicKeys: config.workerProvenancePublicKeys,
    requireWorkerProvenance: config.requireWorkerProvenance,
    workerRuntimeAttestationPublicKeys: config.workerRuntimeAttestationPublicKeys,
    requireWorkerRuntimeAttestation: config.requireWorkerRuntimeAttestation,
    workerRuntimeAttestationProviders: config.workerRuntimeAttestationProviders,
    workerRuntimeIdentityPrefixes: config.workerRuntimeIdentityPrefixes,
    workerRuntimeChallengeTtlSeconds: config.workerRuntimeChallengeTtlSeconds,
    workerRuntimeMaxLifetimeSeconds: config.workerRuntimeMaxLifetimeSeconds,
    siemMaxAttempts: config.siemMaxAttempts,
    siemDeliveredRetentionDays: config.siemDeliveredRetentionDays,
    siemDlqRetentionDays: config.siemDlqRetentionDays,
    artifactStoreDriver: config.artifactStoreDriver,
    artifactRetentionDays: config.artifactRetentionDays,
    ...(config.artifactStoreDriver === "s3" ? {
      artifactS3: {
        endpoint: config.artifactS3Endpoint,
        region: config.artifactS3Region,
        bucket: config.artifactS3Bucket,
        prefix: config.artifactS3Prefix,
        forcePathStyle: config.artifactS3ForcePathStyle,
        ...(config.artifactS3AccessKeyId ? {
          accessKeyId: config.artifactS3AccessKeyId,
          secretAccessKey: config.artifactS3SecretAccessKey,
          ...(config.artifactS3SessionToken ? { sessionToken: config.artifactS3SessionToken } : {}),
        } : {}),
        requestTimeoutMs: config.artifactS3RequestTimeoutMs,
        maximumObjectBytes: config.artifactS3MaximumObjectBytes,
        serverSideEncryption: config.artifactS3Sse,
        ...(config.artifactS3KmsKeyId ? { kmsKeyId: config.artifactS3KmsKeyId } : {}),
        objectLockMode: config.artifactS3ObjectLockMode,
        requireVersioning: config.artifactS3RequireVersioning,
      },
    } : {}),
    ...(config.stateStoreDriver === "postgresql" ? {
      postgresSchemaMode: "runtime" as const,
      postgres: {
        systemUrl: config.postgresUrl,
        tenantUrl: config.postgresTenantUrl,
        roleMode: "runtime" as const,
        applicationName: `agat-${config.coordinatorInstanceId}`,
        poolMax: poolAllocation.coordinator,
        connectTimeoutMs: config.postgresConnectTimeoutMs,
        idleTimeoutMs: config.postgresIdleTimeoutMs,
        statementTimeoutMs: config.postgresStatementTimeoutMs,
        sslMode: config.postgresSslMode,
        sslCa: config.postgresCaCertPath ? fs.readFileSync(config.postgresCaCertPath, "utf8") : "",
        sslCert: config.postgresClientCertPath ? fs.readFileSync(config.postgresClientCertPath, "utf8") : "",
        sslKey: config.postgresClientKeyPath ? fs.readFileSync(config.postgresClientKeyPath, "utf8") : "",
      },
    } : {}),
  };
  const store = new AgatStore(config.dbPath, storeOptions);
  let knowledgeSearch: KnowledgeSearchExecutor | undefined;
  if (config.knowledgeSearchExecution === "isolated") {
    const { telemetry: _telemetry, ...workerOptions } = storeOptions;
    knowledgeSearch = await KnowledgeSearchExecutor.create(config.dbPath, {
      ...workerOptions,
      postgres: { ...workerOptions.postgres!, poolMax: poolAllocation.retrieval,
        applicationName: `agat-retrieval-${config.coordinatorInstanceId}` },
    }, { maxPending: config.knowledgeSearchMaxPending, timeoutMs: config.knowledgeSearchTimeoutMs });
  }
  const processRuntime = await createProcessRuntime(config);
  for (const process of store.listActiveDurableProcesses()) {
    await processRuntime.startProcess(process);
  }
  const localWorkerLauncher = createLocalWorkerLauncher(config);
  const mcpGateway = new McpGateway(store, telemetry, {
    enabled: config.mcpEnabled,
    requestTimeoutSeconds: config.mcpRequestTimeoutSeconds,
    maxResponseBytes: config.mcpMaxResponseBytes,
    approvalTtlSeconds: config.mcpApprovalTtlSeconds,
  }, undefined, createSandboxExecutor(config));
  const server = createCoordinatorServer(config, store, localWorkerLauncher, processRuntime, mcpGateway, undefined, knowledgeSearch);

  void localWorkerLauncher.snapshot().then((snapshot) => {
    if (!snapshot.available) return;
    const removed = store.reconcileWorkerPoolNodes(new Set(snapshot.pools.map((pool) => pool.id)));
    if (removed > 0) console.log(`Удалены устаревшие записи управляемых workers: ${removed}`);
  }).catch((error) => {
    console.warn(`Не удалось сверить управляемые worker-пулы: ${safeMessage(error)}`);
  });

  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = address && typeof address === "object" ? address.port : config.port;
    if (process.env.AGAT_REPORT_CONTROL === "pipe-v1" && process.connected && process.send) {
      process.send({type: "report.listening", host: config.host, port}, error => { if (error) shutdown(); });
    }
    console.log(`АГАТ слушает http://${config.host}:${port}`);
    console.log(`State store: ${config.stateStoreDriver}`);
    console.log(`HA-cell: ${config.region}/${config.residencyDomain} · ${config.coordinatorInstanceId}`);
    console.log(`Artifact store: ${config.artifactStoreDriver}${config.artifactStoreDriver === "s3" ? ` · bucket ${config.artifactS3Bucket}` : ` · cache ${config.artifactsDir}`}`);
    console.log(`Локальный worker launcher: ${config.localWorkerLauncherEnabled ? "включён" : "выключен"}`);
    console.log(`Runtime процессов: ${processRuntime.snapshot().mode}`);
    console.log(`OpenTelemetry: ${config.otelEnabled ? "включён" : "выключен"}`);
    console.log(`MCP gateway: ${config.mcpEnabled ? "включён" : "выключен"}`);
    const sandbox = mcpGateway.sandboxSnapshot();
    console.log(`Tool sandbox: ${sandbox?.available ? "доступен" : sandbox?.reason ?? "не настроен"}`);
    console.log(`A2A adapter: ${config.a2aEnabled ? `включён · ${config.a2aPublicBaseUrl}` : "выключен"}`);
    console.log(`Native edge workers: ${config.edgeEnabled ? `включены · attestation ${config.edgeAttestationMode}` : "выключены"}`);
  });

  const maintenanceTimer = setInterval(() => {
    try {
      store.maintenanceTick();
    } catch (error) {
      console.warn(`Ошибка фонового обслуживания: ${safeMessage(error)}`);
    }
  }, 1_000);
  maintenanceTimer.unref();

  const artifactLifecycleTimer = setInterval(() => {
    try {
      const result = runWithPostgresSystemScope(() => store.runArtifactLifecycle());
      if (result.delivered > 0 || result.retried > 0 || result.dead > 0) {
        console.log(`Artifact lifecycle: staged=${result.staged} delivered=${result.delivered} retried=${result.retried} dead=${result.dead}`);
      }
    } catch (error) {
      console.warn(`Ошибка artifact lifecycle: ${safeMessage(error)}`);
    }
  }, config.artifactLifecycleIntervalSeconds * 1_000);
  artifactLifecycleTimer.unref();

  let mcpRefreshRunning = false;
  const mcpRefreshTimer = setInterval(() => {
    if (mcpRefreshRunning) return;
    mcpRefreshRunning = true;
    void mcpGateway.refreshDueServers()
      .catch((error) => console.warn(`Ошибка обновления MCP-каталогов: ${safeMessage(error)}`))
      .finally(() => { mcpRefreshRunning = false; });
  }, config.mcpRefreshSeconds * 1_000);
  mcpRefreshTimer.unref();

  let siemExportRunning = false;
  const pumpSiem = async (): Promise<void> => {
    if (!config.siemEnabled || siemExportRunning) return;
    siemExportRunning = true;
    let batch: Array<Record<string, unknown>> = [];
    try {
      batch = runWithPostgresSystemScope(() => store.claimAuditExportBatch(config.siemBatchSize));
      if (batch.length === 0) return;
      const firstId = Number(batch[0]?.id);
      const lastId = Number(batch.at(-1)?.id);
      const batchAck = `${firstId}-${lastId}`;
      const response = await fetch(config.siemUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/x-ndjson",
          "user-agent": "agat-coordinator/1.7.0",
          "x-agat-audit-batch": batchAck,
          ...(config.siemBearerToken ? { authorization: `Bearer ${config.siemBearerToken}` } : {}),
        },
        body: `${batch.map((event) => JSON.stringify(event)).join("\n")}\n`,
        signal: AbortSignal.timeout(config.siemTimeoutSeconds * 1_000),
      });
      await response.body?.cancel();
      const ack = response.headers.get("x-agat-audit-ack") ?? "";
      const responseSha256 = sha256Text(`${response.status}\n${ack}`);
      const decision = evaluateSiemResponse(response.status, ack, batchAck, config.siemRequireAck);
      if (!decision.delivered) {
        runWithPostgresSystemScope(() => store.completeAuditExport(
          batch.map((event) => Number(event.id)),
          decision.errorMessage,
          {
            reasonCode: decision.reasonCode ?? undefined,
            responseSha256,
            terminal: decision.terminal,
          },
        ));
        console.warn(`SIEM audit export отклонён: ${decision.errorMessage}`);
        return;
      }
      runWithPostgresSystemScope(() => store.completeAuditExport(
        batch.map((event) => Number(event.id)),
        null,
        { responseSha256 },
      ));
    } catch (error) {
      if (batch.length > 0) {
        const message = safeMessage(error);
        runWithPostgresSystemScope(() => store.completeAuditExport(
          batch.map((event) => Number(event.id)),
          message,
          { reasonCode: /timeout|timed out|abort/i.test(message) ? "timeout" : "network_error" },
        ));
      }
      console.warn(`Ошибка SIEM audit export: ${safeMessage(error)}`);
    } finally {
      siemExportRunning = false;
    }
  };
  const siemTimer = setInterval(() => void pumpSiem(), config.siemIntervalSeconds * 1_000);
  siemTimer.unref();
  if (config.siemEnabled) void pumpSiem();

  const siemRetentionTimer = setInterval(() => {
    try {
      const result = runWithPostgresSystemScope(() => store.runAuditExportRetention());
      if (result.deliveredPurged > 0 || result.deadLettersPurged > 0) {
        console.log(`SIEM retention: delivered=${result.deliveredPurged} deadLetters=${result.deadLettersPurged}`);
      }
    } catch (error) {
      console.warn(`Ошибка SIEM retention: ${safeMessage(error)}`);
    }
  }, config.siemRetentionIntervalSeconds * 1_000);
  siemRetentionTimer.unref();

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(maintenanceTimer);
    clearInterval(artifactLifecycleTimer);
    clearInterval(mcpRefreshTimer);
    clearInterval(siemTimer);
    clearInterval(siemRetentionTimer);
    // Reject queued retrievals before waiting for HTTP and MCP. An active
    // retrieval retains its deadline and may still finish normally.
    const serverClosed = server.closeAndDrain();
    const retrievalClosed = knowledgeSearch?.close();
    void Promise.all([serverClosed, retrievalClosed]).then(async () => {
      store.close();
      await processRuntime.close();
      await telemetry.shutdown();
      process.exit(0);
    }).catch(() => {
      console.error("Не удалось штатно остановить координатор");
      process.exit(1);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.env.AGAT_REPORT_CONTROL === "pipe-v1" || process.env.AGAT_REPORT_CONTROL === "monitor-v1") {
    process.once("disconnect", shutdown);
    if (!process.connected) shutdown();
  }
}

const entryPoint = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === entryPoint) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
