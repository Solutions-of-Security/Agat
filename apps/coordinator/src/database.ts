import { isDeepStrictEqual } from "node:util";
import { checkStoredText } from "./stored-text.js";
import { catalogPrefix, encodeMcpCatalog, readMcpCatalog } from "./mcp-catalog.js";
import { contextLimitHints, isContextLimit, type ContextLimit } from "./context-limits.js";
import { ApprovalConflict } from "./approval-decisions.js";
import { approvalHistory } from "./approval-history.js";
import { REPORT_MEMORY_SCHEMA, REPORT_MEMORY_INFO, REPORT_MEMORY_VALID, availableReportFacts, parseReportFactBasis, parseReportFact, recordReportFact, reportMemoryTarget } from "./business-report-memory.js";
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AuthenticationError } from "./auth.js";
import { currentLocalIdentity, identityAudit } from "./local-identity-context.js";

import { ModelConnections, MODEL_SCHEMA, EXECUTOR, SERVER_REPORT_CONSTRAINT, isBinding, pinned } from "./model-connections.js";
import { REPORT_PILOT_SCHEMA, reportTaskOrigin } from "./business-report-pilot.js";
import { PRODUCT_USAGE_LEDGER, reportCompleted, reportDecided, reportExampleAllowed, reportReplayed } from "./product-usage-store.js";
import { DATA_POLICY_SCHEMA, modelEndpoint, type ProtectedLease } from "./data-policy.js";
import { DataPolicyStore, DOCUMENTS_WITH_PUBLICATION, PUBLICATION_COLUMNS } from "./data-policy-store.js";
import { sanitizeProcessData } from "./process-sanitization.js";
import { SanitizationInputError } from "./data-sanitization.js";
import { PostgresDatabaseSync, type PostgresDatabaseOptions } from "./postgres-database.js";
import type { SyncDatabase } from "./sync-database.js";
import { migrateProjectNames, needsProjectNameMigration, projectTableColumns, verifySqliteProjectIndexes } from "./project-names.js";
import { createDecisionShadowLease, normalizeDecisionShadowConfig, supportsDecisionShadow,
  unavailableDecision, validateDecisionShadowResult, type DecisionShadowLease,
  type DecisionShadowConfig, type DecisionShadowObservation } from "./local-decisions.js";
import { appendShadowAssignment, assignmentHistory,
  newAssignmentHistory, recordAssignmentObservation } from "./decision-shadow-assignments.js";
import { DECISION_CALLER_ACCOUNTING, appendCallerAssignment, beginCallerIntent,
  callerAccounting, newCallerAccounting, recordCallerReturn } from "./decision-caller-accounting.js";
import { COHORT_LIMITS, cohortEnvelope, cohortScope, decisionTraceInventory } from "./decision-shadow-cohort.js";
import {
  S3ArtifactObjectStoreSync,
  artifactObjectKey,
  normalizeArtifactObjectPrefix,
  type ArtifactObjectStore,
  type ArtifactObjectStoreOptions,
} from "./artifact-object-store.js";

import {
  defaultProcessGraph,
  evaluateProcessCondition,
  normalizeProcessDraftGraph,
  normalizeProcessGraph,
  normalizeProcessIdentity,
  outgoingEdge,
  outgoingEdges,
} from "./process-engine.js";
import { exportProcessBpmn as serializeProcessBpmn, importProcessBpmn as parseProcessBpmn } from "./process-bpmn.js";
import { diffProcessDocuments } from "./process-versioning.js";
import { getProcessTemplateCatalog, instantiateCatalogTemplate } from "./process-catalog.js";
import { fileInputSha256, fileSanitizationNode, fileSettingsSha256, type PreparedSanitizationFiles } from "./preserved-file-output.js";
import { recoveryLink, scheduleEvidence, scenarioTrigger, ScenarioPreflightError, type ScenarioBlocker, type ScenarioPreflight, type ScenarioPreflightInput, type ScenarioPreflightContext } from "./scenario-preflight.js";
import { getInternalReportPack, internalReportGraph, validateProcessPackInput, processPackChanges, type ProcessPackInput, type ProcessPackInstallation, type ProcessPackPreview, type ProcessPackActivation, type ProcessPackHistoryEntry } from "./process-packs.js";
import { decryptCredential, encryptCredential } from "./credentials.js";
import { normalizeKnowledgeUpload, parseKnowledgeFile, KnowledgeParserBusyError } from "./knowledge-files.js";
import { extractionReport, extractionReportSha256, validateExtractionReview, type KnowledgeExtractionReport, type KnowledgeExtractionReview, type KnowledgeExtractionReviewInput, type KnowledgeExtractionProvenance } from "./knowledge-extraction.js";
import { chunkTabularKnowledgeText, KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE } from "./knowledge-tables.js";
import type { KnowledgePageLocation, KnowledgeSource, UploadKnowledgeDocumentInput } from "./types.js";
import { sourcesForAttempts } from "./knowledge-attempts.js";
import { appendKnowledgeSources } from "./knowledge-citations.js";
import { parseStrictJsonText } from "./strict-json.js";
import { BusinessInputValidationError, businessOutputContractDescriptor, businessOutputSystemPrompt, normalizeBusinessInputContract,
  normalizeBusinessOutputContract, reportEvidenceContext, tableSearchInput, validateBusinessReportInput, validateBusinessReportOutput } from "./business-contracts.js";
import { tableDocuments } from "./business-report-inventory.js";
import { BusinessReportRenderingError, normalizeBusinessReportFormat, renderValidatedBusinessReport } from "./business-report-markdown.js";
import { renderBusinessReportOffice } from "./business-report-office.js";
import { BUSINESS_REPORT_OFFICE_PROFILE, BUSINESS_REPORT_OFFICE_RENDERER_SHA256, BusinessReportOfficeError, normalizeOfficeFormat, normalizeOfficeOrigin } from "./business-report-office-document.js";
import { BUSINESS_REPORT_DECISION_LIMIT, BUSINESS_REPORT_DECISION_PROFILE, BusinessReportDecisionError, normalizeBusinessReportDecision } from "./business-report-decisions.js";
import { BUSINESS_REPORT_EVAL_PROFILE, BusinessReportEvalError, normalizeReportEvalRequest, type BusinessReportEvalCandidate } from "./business-report-eval.js";
import { BUSINESS_REPORT_EVAL_IMPORT_PROFILE, normalizeReportEvalImport, reportEvalDatasetId, type BusinessReportEvalImportReceipt } from "./business-report-eval-import.js";
import { rankKnowledgeCandidates } from "./knowledge-ranking.js";
import { renderProcessTemplate } from "./process-expressions.js";
import { processFormOutput, validateProcessFormData } from "./process-forms.js";
import type { ProcessApprovalForm } from "./types.js";
import { createToken, hashToken, tokensEqual } from "./security.js";
import { CoordinatorTelemetry } from "./telemetry.js";
import {
  chunkKnowledgeText,
  embeddingChunkByteLimit,
  KNOWLEDGE_EMBEDDING_BATCH_SIZE,
  normalizeEmbeddingVector,
  normalizeKnowledgeCollectionIds,
  normalizeKnowledgeCollectionInput,
  normalizeKnowledgeDocumentInput,
  normalizeKnowledgeSearchMaxCandidates,
  normalizeMemoryInput,
} from "./knowledge.js";
import {
  MCP_PROTOCOL_VERSION,
  effectiveMcpPolicy,
  isReservedMcpCredentialHeader,
  mcpToolRisk,
  normalizeMcpServerInput,
  normalizeMcpServerPatch,
  scopedMcpServerCredential,
  type McpApprovalExecution,
  type McpApprovalResult,
  type McpCallRequest,
  type McpDecisionActor,
  type RecordMcpDecision,
  type McpServerConnection,
  type ResolvedMcpLeaseTool,
  type StoredMcpCall,
} from "./mcp.js";
import { sandboxSummary } from "./sandbox.js";
import { checkedWorkspaceEvidence, isManagedStdio, isWorkspaceVerifier } from "./managed-stdio.js";
import {
  DEFAULT_MCP_POLICY,
  evaluateMcpPolicy,
  mcpArgumentsPreviewDiff,
  mcpPolicySha256,
  normalizeMcpPolicyDocument,
  serializeMcpPolicy,
} from "./mcp-policy.js";
import {
  A2A_ADAPTER_VERSION,
  A2A_PROTOCOL_VERSION,
  normalizeA2AEndpointInput,
  runStatusToA2AState,
} from "./a2a.js";
import type {
  A2AEndpointConnection,
  A2AMessage,
  A2ANormalizedMessage,
  A2ANormalizedPushConfig,
  A2ARemoteAuthMaterial,
  A2ARemoteConnection,
  A2ATaskState,
  AgentExecutionSnapshot,
  AgentRuntime,
  AgentRuntimeConfig,
  AgentRuntimeProfile,
  SpecialistExecutionSnapshot,
  ToolLoopAgentRuntimeConfig,
  CreateCredentialInput,
  CredentialScope,
  CreateAgentInput,
  CreateA2AEndpointInput,
  CreateA2ARemoteInput,
  CreateEvalDatasetInput,
  CreateEvalDatasetVersionInput,
  CreateEvalExperimentInput,
  CreateKnowledgeCollectionInput,
  CreatePromptInput,
  CreatePromptVersionInput,
  CreateProcessInput,
  CreateProjectInput,
  CreateRunInput,
  CreateMcpServerInput,
  DurableProcessStart,
  DurableProcessState,
  EdgeAttestationVerdict,
  EdgeControlCommand,
  EdgeEnrollmentChallenge,
  EdgePlatform,
  EdgeWorkerRegistration,
  EventRecord,
  HttpMethod,
  LeasePayload,
  IngestKnowledgeDocumentInput,
  HumanEvalReviewInput,
  JudgeEvalExperimentInput,
  KnowledgeEmbeddingLease,
  KnowledgeEmbeddingResult,
  KnowledgeSearchHit,
  KnowledgeSearchRequest,
  McpCatalogTool,
  McpLeaseTool,
  McpPolicyDecision,
  McpPolicyDocument,
  McpPolicyPreview,
  McpPolicySnapshot,
  McpRiskDecision,
  McpToolPolicy,
  McpToolRisk,
  ModelRouterPolicy,
  ModelRouterStrategy,
  ModelRoutingDecision,
  ProcessBranch,
  ProjectFleetPolicyInput,
  ProcessGraph,
  ProcessGraphNode,
  ProcessVersionDiff,
  ReplayProcessInstanceInput,
  CreateProcessWebhookInput,
  DeliverProcessWebhookInput,
  ProcessWebhookReceipt,
  RunStatus,
  ReplayRunInput,
  PromotePromptInput,
  ResultDestination,
  SaveMemoryInput,
  SchedulerMode,
  StartProcessInput,
  TestProcessNodeInput,
  TestProcessNodeResult,
  UpdateProcessInput,
  UpdateMcpServerInput,
  UpdateA2AEndpointInput,
  UpdateA2ARemoteInput,
  WorkerArtifactInput,
  WorkerCapabilities,
  WorkerExecutionMetrics,
  WorkerMetrics,
  WorkerModelProfile,
  WorkerRegistration,
  WorkerRuntimeAttestationChallenge,
  WorkerRuntimeAttestationChallengeInput,
  WorkerRuntimeAttestationEnvelope,
  WorkerReleaseIdentity,
  WorkerReleaseManifest,
  WorkerProvenanceStatement,
  WorkerRolloutInput,
  RegisterWorkerReleaseInput,
} from "./types.js";

type SqlScalar = string | number | bigint | Uint8Array | null;
type Row = Record<string, SqlScalar>;

type McpLeaseCandidate = McpLeaseTool & { contractSha256: string };
type McpLeaseGrant = Pick<McpLeaseCandidate, "contractSha256" | "requiredApprovals" | "riskTier">;
type McpLeaseBinding = { leaseId: string; offerSha256: string; contracts: Record<string, McpLeaseGrant> };

function canOfferMcp(graph: ProcessGraph): boolean {
  return !graph.dataPolicy && graph.mcpToolAllowlist?.length !== 0;
}

function toolsForGraph(tools: McpLeaseCandidate[], graph: ProcessGraph): McpLeaseCandidate[] {
  if (!canOfferMcp(graph)) return [];
  const allowlist = graph.mcpToolAllowlist;
  return allowlist === undefined ? tools : tools.filter(tool => allowlist.includes(tool.publicName));
}

// Compare the effective offer, not catalog timestamps, discovery order or display names.
// A tool can influence a model's answer even if the model never calls it.
function mcpOfferSha256(tools: McpLeaseCandidate[]): string {
  return sha256Text(canonicalJson(Object.fromEntries(tools.map(tool => [tool.publicName, [
    tool.contractSha256, tool.riskTier, tool.policy, tool.requiredApprovals, tool.policyVersion, tool.policySha256,
  ]]))));
}

function scenarioStepKey(processId: string | null, version: number | null, nodeId: string): string {
  return JSON.stringify([processId, version, nodeId]);
}

function mcpLeaseBinding(leaseId: string, tools: McpLeaseCandidate[]): McpLeaseBinding {
  return {
    leaseId,
    offerSha256: mcpOfferSha256(tools),
    contracts: Object.fromEntries(tools.map(({ publicName, contractSha256, requiredApprovals, riskTier }) =>
      [publicName, { contractSha256, requiredApprovals, riskTier }])),
  };
}

function mcpLeaseDecision(decision: McpPolicyDecision, grant?: McpLeaseGrant): McpPolicyDecision {
  if (!grant || decision.effect === "deny") return decision;
  const approvals = Math.max(grant.requiredApprovals, decision.approvals) as McpPolicyDecision["approvals"];
  const tier = grant.riskTier === "critical" ? "critical" : decision.tier;
  if (approvals === decision.approvals && tier === decision.tier) return decision;
  return { ...decision, approvals, tier, effect: "approval", reason: "Сохранены условия согласования выданного задания MCP" };
}

// Only the coordinator stores the per-attempt grant. Timestamps of discovery
// and display names may change freely.
function mcpToolContract(server: Record<string, unknown>, tool: McpCatalogTool & { risk: McpLeaseTool["risk"] }): string {
  return sha256Text(canonicalJson({
    serverId: server.id, namespace: server.namespace, endpoint: server.endpoint,
    transport: server.transport, protocol: server.protocolVersion,
    credentialId: server.credentialId, credentialUpdatedAt: server.credentialUpdatedAt,
    profile: (server.sandbox as { profileSha256?: string } | null)?.profileSha256 ?? null,
    name: tool.name, publicName: tool.publicName, title: tool.title,
    description: tool.description, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema,
    annotations: tool.annotations, risk: tool.risk,
  }));
}

// Only operator-editable fields. Background discovery must not invalidate a form.
function mcpSettingsRevision(row: Row): string {
  return sha256Text(canonicalJson([
    row.id, row.project_id, row.name, row.namespace, row.transport, row.endpoint,
    row.credential_id, row.enabled, row.trust_annotations, row.allow_insecure_http,
    row.default_policy, row.catalog_ttl_ms,
  ]));
}

function mcpRevisionTime(previous?: string): string {
  const prior = previous ? Date.parse(previous) : NaN;
  return new Date(Number.isFinite(prior) ? Math.max(Date.now(), prior + 1) : Date.now()).toISOString();
}

// The server may be edited or refreshed on a different replica during tools/list.
function catalogWriteGuard(expected?: McpServerConnection) {
  if (!expected) return { sql: "", args: [] };
  return {
    sql: " AND enabled = 1 AND project_id = ? AND updated_at = ? AND transport = ? AND endpoint = ? AND namespace = ? AND COALESCE(credential_id, '') = ?",
    args: [expected.projectId, expected.updatedAt ?? "", expected.transport, expected.endpoint, expected.namespace, expected.credentialId ?? ""],
  };
}

function mcpExecutableProfileMatches(row: Row, resolved: ResolvedMcpLeaseTool): boolean {
  const storedTransport = typeof row.transport === "string" ? row.transport : "http";
  const currentTransport = resolved.server.transport ?? "http";
  if (storedTransport !== currentTransport) return false;
  if (currentTransport === "http") return true;
  const storedHash = typeof row.sandbox_profile_sha256 === "string" ? row.sandbox_profile_sha256 : "";
  return Boolean(storedHash && resolved.server.sandbox?.profileSha256 === storedHash);
}
type ActiveMcpPolicy = {
  version: number;
  sha256: string;
  document: McpPolicyDocument;
  actor: string;
  createdAt: string;
};

function nowIso(): string {
  return new Date().toISOString();
}

function futureIso(seconds: number): string {
  return new Date(Date.now() + seconds * 1_000).toISOString();
}

function unexpiredLeaseDeadline(row: Row | undefined): number | null {
  const expiresAt = Date.parse(String(row?.lease_expires_at));
  return row && Number.isFinite(expiresAt) && expiresAt > Date.now() ? expiresAt : null;
}

function assertUnexpiredStageLease(stage: Row | undefined): asserts stage is Row {
  if (unexpiredLeaseDeadline(stage) === null) throw new Error("Активная аренда не найдена");
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, field]) => field !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`).join(",")}}`;
}

function fleetIdentifier(value: unknown, field: string, fallback?: string): string {
  const normalized = typeof value === "string" && value.trim() ? value.trim().toLowerCase() : fallback ?? "";
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(normalized)) {
    throw new Error(`${field} должен содержать 1..63 символа [a-z0-9._-]`);
  }
  return normalized;
}

function postgresRoleIdentifier(value: string, field: string): string {
  const normalized = decodeURIComponent(value).trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(normalized)) {
    throw new Error(`${field} должен быть lowercase PostgreSQL role identifier`);
  }
  return normalized;
}

function quotePostgresIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

const reportEvidenceErrors: Record<string, string> = {
  source_scope_unconfirmed: "В цитируемых фрагментах нет всех обязательных меток. Проверьте названия и наличие данных по нужной группе.",
  table_coverage_incomplete: "Не удалось проверить все таблицы. Дождитесь индексации, проверьте документы и сократите подборку.",
  table_evidence_missing: "Не найдены заголовки или оба значения. Проверьте лист, столбцы, группу и периоды в найденных фрагментах.",
  table_evidence_ambiguous: "Найдено несколько подходящих столбцов, строк или таблиц. Уточните выборку.",
  table_calculation_mismatch: "Нужен один расчёт с заданной операцией и значениями ячеек в порядке периодов.",
  table_citation_mismatch: "Сверьте ссылки с заголовками и обеими строками таблицы.",
  table_refusal_mismatch: "Модель сообщила о нехватке данных, но включила утверждения, расчёты или файлы.",
};

export const POSTGRES_SCHEMA_VERSION = 42;
export const POSTGRES_SCHEMA_CONTRACT = "agat-mcp-lease-v42";

// Metadata for lists and revision checks. Do not select document content or file bytes.
const KNOWLEDGE_DOCUMENT_METADATA = `SELECT d.id, d.collection_id, d.name, d.source_uri, d.media_type, d.content_sha256,
  d.status, d.error, d.parse_error, d.original_sha256, d.pages_json, d.chunk_count, d.embedded_count,
  d.extraction_state, d.extraction_report_json, d.extraction_review_json, d.extraction_revision, d.created_at, d.updated_at,
  c.name AS collection_name, c.embedding_model, ${PUBLICATION_COLUMNS}
  ${DOCUMENTS_WITH_PUBLICATION}`;
const EXTRACTION_NEEDS_REVIEW = `(d.status = 'review_required' OR (d.original_sha256 IS NOT NULL AND d.extraction_state IN ('legacy_unknown', 'review_required', 'unavailable')))`;
const PROJECT_HAS_CAPACITY = `(
  (SELECT COUNT(*) FROM stages active_stage
    JOIN runs active_run ON active_run.id = active_stage.run_id
    WHERE active_run.project_id = p.id AND active_stage.status = 'running')
  + (SELECT COUNT(*) FROM knowledge_embedding_jobs active_job
    WHERE active_job.project_id = p.id AND active_job.status = 'running')
) < p.max_running_tasks`;
const DOCUMENT_NEEDS_ATTENTION = `(d.status = 'failed' OR ${EXTRACTION_NEEDS_REVIEW})`;

// Prepared file bytes belong only to the sanitization, approval and replay paths.
const PROCESS_INSTANCE_FIELDS = `pi.id, pi.process_id, pi.process_version, pi.run_id, pi.graph_json,
  pi.status, pi.current_node_id, pi.loop_counts_json, pi.transition_count, pi.error, pi.runtime, pi.workflow_id,
  pi.replay_of_instance_id, pi.replay_mode, pi.compensation_error, pi.created_at, pi.updated_at, pi.started_at, pi.completed_at`;

const ARTIFACT_METADATA_FIELDS = ["id", "run_id", "stage_id", "name", "kind", "media_type", "relative_path", "size_bytes", "sha256",
  "storage_backend", "storage_state", "retention_until", "legal_hold", "deleted_at", "created_at", "rendering_json", "source_artifact_id", "export_key", "project_id"];

class IncompatibleServerModel extends Error {}
export class ProcessDraftConflict extends Error {}
export class McpCallConflict extends Error {
  constructor() {
    super("Этот clientCallId уже использован для другого инструмента или набора аргументов.");
  }
}

export class McpSettingsConflict extends Error {
  constructor() {
    super("Настройки или каталог MCP изменились. Обновите данные сервера и сверьте правки.");
  }
}

// Compare the exact persisted draft and publication state, independent of clock precision,
// worker activity and instance counts. Include the resource so tokens cannot be swapped.
function processDraftRevision(row: Row): string {
  return sha256Text(JSON.stringify([
    row.project_id, row.id, row.name, row.description, Number(row.is_template),
    row.draft_graph_json, row.status, Number(row.published_version), Number(row.has_unpublished_changes),
  ]));
}

export class ScheduledStartConflictError extends Error {}
export class ScheduledStartCancelledError extends Error {}

function normalizeFleetRegions(value: unknown, homeRegion: string): string[] {
  if (value === undefined) return [homeRegion];
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
    throw new Error("allowedRegions должен содержать от 1 до 16 регионов");
  }
  const regions = [...new Set(value.map((region) => fleetIdentifier(region, "Регион")))].sort();
  if (!regions.includes(homeRegion)) throw new Error("homeRegion должен входить в allowedRegions");
  return regions;
}

function workerArtifactDigest(value: unknown): string {
  const digest = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error("Worker artifact digest должен иметь формат sha256:<64 hex>");
  return digest;
}

function canonicalBase64(value: unknown, field: string, maxBytes = 8_192): Buffer {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`${field} должен быть canonical base64`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.length > maxBytes || bytes.toString("base64") !== value) {
    throw new Error(`${field} должен быть canonical base64 размером 1..${maxBytes} байт`);
  }
  return bytes;
}

function ed25519PublicKey(value: string, field: string) {
  let key;
  try {
    key = createPublicKey(value.includes("BEGIN PUBLIC KEY")
      ? value
      : { key: canonicalBase64(value, field), format: "der", type: "spki" });
  } catch {
    throw new Error(`${field} не является корректным public key`);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`${field} не является Ed25519`);
  return key;
}

function ed25519PublicKeyFingerprint(value: string, field: string): string {
  const der = ed25519PublicKey(value, field).export({ format: "der", type: "spki" });
  return createHash("sha256").update(der).digest("hex");
}

const MCP_SENSITIVE_KEY = /(authorization|credential|password|secret|token|api[_-]?key|private[_-]?key)/i;

function redactMcpValue(value: unknown, depth = 0): unknown {
  if (depth >= 4) return "[truncated]";
  if (typeof value === "string") return value.length > 160 ? `${value.slice(0, 157)}…` : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactMcpValue(item, depth + 1));
  if (!value || typeof value !== "object") return String(value);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 40).map(([key, field]) => [
    key,
    MCP_SENSITIVE_KEY.test(key) ? "[redacted]" : redactMcpValue(field, depth + 1),
  ]));
}

// Both values have gone through JSON. Compare without recursion, including
// object keys omitted from redacted previews and arbitrarily nested arrays.
function sameMcpArguments(stored: unknown, incoming: unknown): boolean {
  const pending: Array<[unknown, unknown]> = [[stored, incoming]];
  while (pending.length) {
    const [left, right] = pending.pop()!;
    if (left === right) continue;
    if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
        Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key)) return false;
      const a = (left as Record<string, unknown>)[key];
      const b = (right as Record<string, unknown>)[key];
      if (a !== b) pending.push([a, b]);
    }
  }
  return true;
}

function encryptJson(value: unknown, secret: string): string {
  return encryptCredential({ payload: JSON.stringify(value) }, secret);
}

function decryptJson(value: unknown, secret: string): unknown {
  if (typeof value !== "string" || !value) return null;
  return JSON.parse(decryptCredential(value, secret).payload ?? "null") as unknown;
}

function agentSnapshot(
  row: Record<string, unknown>,
  source: AgentExecutionSnapshot["source"],
  capturedAt = nowIso(),
  modelOverride?: string | null,
  specialists: SpecialistExecutionSnapshot[] = [],
): AgentExecutionSnapshot {
  const runtime = normalizeAgentRuntime(row.runtime);
  const runtimeConfig = normalizeAgentRuntimeConfig(parseJson<Record<string, unknown>>(row.runtime_config_json, {}));
  const model = modelOverride === undefined
    ? (typeof row.model === "string" && row.model ? row.model : null)
    : modelOverride;
  const definition = {
    schemaVersion: 3 as const,
    id: String(row.id),
    name: String(row.name),
    role: String(row.role),
    systemPrompt: String(row.system_prompt),
    model,
    runtime,
    runtimeConfig,
    specialists,
    registryPromptId: typeof row.registry_prompt_id === "string" ? row.registry_prompt_id : null,
    registryPromptVersion: typeof row.registry_prompt_version === "number"
      ? row.registry_prompt_version
      : typeof row.registry_prompt_version === "bigint"
        ? Number(row.registry_prompt_version)
        : null,
  };
  return {
    ...definition,
    capturedAt,
    source,
    promptVersion: sha256Text(definition.systemPrompt),
    definitionVersion: sha256Text(JSON.stringify(definition)),
  };
}

function specialistExecutionSnapshot(row: Record<string, unknown>): SpecialistExecutionSnapshot {
  const runtimeConfig = normalizeAgentRuntimeConfig(parseJson<Record<string, unknown>>(row.runtime_config_json, {}));
  if (runtimeConfig.profile !== "tool_loop_v1") throw new Error("Вложенные specialist teams запрещены");
  const model = typeof row.model === "string" && row.model ? row.model : null;
  const definition = {
    schemaVersion: 1 as const,
    id: String(row.id),
    name: String(row.name),
    role: String(row.role),
    systemPrompt: String(row.system_prompt),
    model,
    runtimeConfig: runtimeConfig as ToolLoopAgentRuntimeConfig,
    registryPromptId: typeof row.registry_prompt_id === "string" ? row.registry_prompt_id : null,
    registryPromptVersion: typeof row.registry_prompt_version === "number"
      ? row.registry_prompt_version
      : typeof row.registry_prompt_version === "bigint"
        ? Number(row.registry_prompt_version)
        : null,
  };
  return {
    ...definition,
    promptVersion: sha256Text(definition.systemPrompt),
    definitionVersion: sha256Text(JSON.stringify(definition)),
  };
}

function deriveAgentSnapshot(
  snapshot: AgentExecutionSnapshot,
  source: AgentExecutionSnapshot["source"],
  capturedAt: string,
  model: string | null | undefined,
  systemPrompt = snapshot.systemPrompt,
): AgentExecutionSnapshot {
  return agentSnapshot({
    id: snapshot.id, name: snapshot.name, role: snapshot.role, system_prompt: systemPrompt,
    model: snapshot.model, runtime: snapshot.runtime, runtime_config_json: JSON.stringify(snapshot.runtimeConfig),
    registry_prompt_id: snapshot.registryPromptId, registry_prompt_version: snapshot.registryPromptVersion,
  }, source, capturedAt, model, snapshot.specialists);
}

function parseAgentSnapshot(value: unknown): AgentExecutionSnapshot | null {
  const snapshot = parseJson<Partial<AgentExecutionSnapshot> | null>(value, null);
  if (!snapshot || ![1, 2, 3].includes(Number(snapshot.schemaVersion)) || typeof snapshot.id !== "string") return null;
  if (typeof snapshot.name !== "string" || typeof snapshot.role !== "string" || typeof snapshot.systemPrompt !== "string") {
    return null;
  }
  try {
    const runtimeConfig = normalizeAgentRuntimeConfig(snapshot.runtimeConfig);
    const rawSpecialists = Array.isArray(snapshot.specialists) ? snapshot.specialists : [];
    const specialists = rawSpecialists.map((candidate): SpecialistExecutionSnapshot => {
      if (!candidate || typeof candidate !== "object") throw new Error("Некорректный snapshot specialist");
      const raw = candidate as Partial<SpecialistExecutionSnapshot>;
      const memberConfig = normalizeAgentRuntimeConfig(raw.runtimeConfig);
      if (memberConfig.profile !== "tool_loop_v1") throw new Error("Вложенные specialist teams запрещены");
      if (typeof raw.id !== "string" || typeof raw.name !== "string" || typeof raw.role !== "string"
        || typeof raw.systemPrompt !== "string") {
        throw new Error("Некорректный snapshot specialist");
      }
      const model = typeof raw.model === "string" && raw.model ? raw.model : null;
      const definition = {
        schemaVersion: 1 as const,
        id: raw.id,
        name: raw.name,
        role: raw.role,
        systemPrompt: raw.systemPrompt,
        model,
        runtimeConfig: memberConfig,
        registryPromptId: typeof raw.registryPromptId === "string" ? raw.registryPromptId : null,
        registryPromptVersion: typeof raw.registryPromptVersion === "number"
          && Number.isInteger(raw.registryPromptVersion)
          && raw.registryPromptVersion > 0
          ? raw.registryPromptVersion
          : null,
      };
      return {
        ...definition,
        promptVersion: typeof raw.promptVersion === "string"
          ? raw.promptVersion
          : sha256Text(raw.systemPrompt),
        definitionVersion: typeof raw.definitionVersion === "string"
          ? raw.definitionVersion
          : sha256Text(JSON.stringify(definition)),
      };
    });
    if (runtimeConfig.profile === "specialist_team_v1") {
      if (specialists.length !== runtimeConfig.specialistAgentIds.length
        || specialists.some((specialist, index) => specialist.id !== runtimeConfig.specialistAgentIds[index])) {
        throw new Error("Snapshot команды не соответствует runtime config");
      }
    } else if (specialists.length > 0) {
      throw new Error("Обычный agent snapshot не должен содержать specialists");
    }
    return {
      schemaVersion: 3,
      capturedAt: typeof snapshot.capturedAt === "string" ? snapshot.capturedAt : nowIso(),
      source: snapshot.source ?? "migration_backfill",
      id: snapshot.id,
      name: snapshot.name,
      role: snapshot.role,
      systemPrompt: snapshot.systemPrompt,
      model: typeof snapshot.model === "string" && snapshot.model ? snapshot.model : null,
      runtime: normalizeAgentRuntime(snapshot.runtime),
      runtimeConfig,
      specialists,
      promptVersion: typeof snapshot.promptVersion === "string"
        ? snapshot.promptVersion
        : sha256Text(snapshot.systemPrompt),
      definitionVersion: typeof snapshot.definitionVersion === "string"
        ? snapshot.definitionVersion
        : sha256Text(JSON.stringify(snapshot)),
      registryPromptId: typeof snapshot.registryPromptId === "string" ? snapshot.registryPromptId : null,
      registryPromptVersion: typeof snapshot.registryPromptVersion === "number"
        && Number.isInteger(snapshot.registryPromptVersion)
        && snapshot.registryPromptVersion > 0
        ? snapshot.registryPromptVersion
        : null,
    };
  } catch {
    return null;
  }
}

function processAgentForNode(agent: Row, node: ProcessGraphNode): Row {
  return node.config.outputContract ? { ...agent,
    system_prompt: businessOutputSystemPrompt(String(agent.system_prompt), node.config.outputContract) } : agent;
}

function pinnedAgentModels(snapshot: AgentExecutionSnapshot): string[] {
  return [...new Set([
    snapshot.model,
    ...snapshot.specialists.map((specialist) => specialist.model),
  ].filter((model): model is string => typeof model === "string" && model.length > 0))];
}

function normalizeExecutionMetrics(value: unknown): WorkerExecutionMetrics {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const metric = (key: string, max: number): number | undefined => {
    const candidate = raw[key];
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
      ? Math.min(max, Math.trunc(candidate))
      : undefined;
  };
  const text = (key: string, max: number): string | undefined => {
    const candidate = raw[key];
    return typeof candidate === "string" && candidate.trim()
      ? candidate.trim().slice(0, max)
      : undefined;
  };
  const decimalMetric = (key: string, max: number): number | undefined => {
    const candidate = raw[key];
    return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
      ? Math.min(max, Math.round(candidate * 1_000) / 1_000)
      : undefined;
  };
  return {
    durationMs: metric("durationMs", 86_400_000),
    modelDurationMs: metric("modelDurationMs", 86_400_000),
    modelCalls: metric("modelCalls", 10_000),
    inputTokens: metric("inputTokens", 1_000_000_000),
    outputTokens: metric("outputTokens", 1_000_000_000),
    toolCalls: metric("toolCalls", 10_000),
    model: text("model", 200),
    provider: text("provider", 100),
    toolSchemaVersion: text("toolSchemaVersion", 200),
    energyJoules: decimalMetric("energyJoules", 1_000_000_000),
  };
}

export const DEFAULT_MODEL_ROUTER_POLICY: ModelRouterPolicy = {
  enabled: true,
  strategy: "balanced",
  minContextTokens: 0,
  minQualityScore: 0,
  minBatteryPercent: 30,
  maxTemperatureC: 85,
  allowUnknownProfiles: true,
};

function normalizeModelRouterPolicy(value: unknown): ModelRouterPolicy {
  const raw = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const strategy: ModelRouterStrategy = ["balanced", "performance", "efficiency"].includes(String(raw.strategy))
    ? String(raw.strategy) as ModelRouterStrategy
    : DEFAULT_MODEL_ROUTER_POLICY.strategy;
  const integer = (key: string, min: number, max: number, fallback: number): number => {
    const candidate = raw[key];
    return typeof candidate === "number" && Number.isFinite(candidate)
      ? Math.min(max, Math.max(min, Math.trunc(candidate)))
      : fallback;
  };
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_MODEL_ROUTER_POLICY.enabled,
    strategy,
    minContextTokens: integer("minContextTokens", 0, 2_000_000, DEFAULT_MODEL_ROUTER_POLICY.minContextTokens),
    minQualityScore: integer("minQualityScore", 0, 100, DEFAULT_MODEL_ROUTER_POLICY.minQualityScore),
    minBatteryPercent: integer("minBatteryPercent", 0, 100, DEFAULT_MODEL_ROUTER_POLICY.minBatteryPercent),
    maxTemperatureC: integer("maxTemperatureC", 0, 150, DEFAULT_MODEL_ROUTER_POLICY.maxTemperatureC),
    allowUnknownProfiles: typeof raw.allowUnknownProfiles === "boolean"
      ? raw.allowUnknownProfiles
      : DEFAULT_MODEL_ROUTER_POLICY.allowUnknownProfiles,
  };
}

function normalizeModelProfiles(value: unknown, models: string[]): WorkerModelProfile[] {
  if (!Array.isArray(value)) return [];
  const advertised = new Set(models);
  const profiles = new Map<string, WorkerModelProfile>();
  const boundedNumber = (candidate: unknown, min: number, max: number): number | undefined =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate >= min
      ? Math.min(max, Math.round(candidate))
      : undefined;
  const boundedText = (candidate: unknown, max: number): string | undefined =>
    typeof candidate === "string" && candidate.trim() ? candidate.trim().slice(0, max) : undefined;

  for (const candidate of value.slice(0, 128)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const raw = candidate as Record<string, unknown>;
    const name = boundedText(raw.name, 200);
    if (!name || !advertised.has(name) || profiles.has(name)) continue;
    const capabilities = Array.isArray(raw.capabilities)
      ? [...new Set(raw.capabilities
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase().slice(0, 60))
        .filter(Boolean))].slice(0, 32)
      : undefined;
    const discoveredAt = boundedText(raw.discoveredAt, 40);
    profiles.set(name, {
      name,
      ...(boundedText(raw.provider, 80) ? { provider: boundedText(raw.provider, 80) } : {}),
      ...(boundedNumber(raw.contextWindow, 1, 2_000_000) !== undefined
        ? { contextWindow: boundedNumber(raw.contextWindow, 1, 2_000_000) }
        : {}),
      ...(boundedNumber(raw.sizeBytes, 0, Number.MAX_SAFE_INTEGER) !== undefined
        ? { sizeBytes: boundedNumber(raw.sizeBytes, 0, Number.MAX_SAFE_INTEGER) }
        : {}),
      ...(boundedNumber(raw.parameterCount, 0, Number.MAX_SAFE_INTEGER) !== undefined
        ? { parameterCount: boundedNumber(raw.parameterCount, 0, Number.MAX_SAFE_INTEGER) }
        : {}),
      ...(boundedText(raw.parameterSize, 40) ? { parameterSize: boundedText(raw.parameterSize, 40) } : {}),
      ...(boundedText(raw.quantization, 40) ? { quantization: boundedText(raw.quantization, 40) } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(boundedNumber(raw.qualityScore, 0, 100) !== undefined
        ? { qualityScore: boundedNumber(raw.qualityScore, 0, 100) }
        : {}),
      ...(discoveredAt && Number.isFinite(Date.parse(discoveredAt)) ? { discoveredAt } : {}),
    });
  }
  return [...profiles.values()];
}

interface StoredModelBenchmark {
  samples: number;
  outputTokens: number;
  modelDurationMs: number;
  tokensPerSecond: number;
  joulesPer1kTokens: number | null;
  lastObservedAt: string;
}

function acceptsAutomaticWork(metrics: WorkerMetrics): boolean {
  return (metrics.cpuPercent ?? 0) < 90 && (metrics.memoryPercent ?? 0) < 92
    && !(metrics.onBattery && (metrics.batteryPercent ?? 100) < 30);
}

function supportsQueryEmbeddings(node: Row, collections: Row[]): boolean {
  if (!collections.length) return true;
  const models = parseJson<string[]>(node.embedding_models_json, []);
  return collections.every(collection => models.includes(String(collection.embedding_model)));
}

interface RoutingNode {
  row: Row;
  models: string[];
  modelProfiles: WorkerModelProfile[];
  benchmarks: Map<string, StoredModelBenchmark>;
  runtimes: Set<AgentRuntime>;
  runtimeProfiles: Set<AgentRuntimeProfile>;
  metrics: WorkerMetrics;
  freeSlots: number;
}

interface RoutingOption {
  node: RoutingNode;
  model: string | null;
  profile: WorkerModelProfile | null;
  benchmark: StoredModelBenchmark | null;
  footprint: number;
  health: number;
  uncertain: boolean;
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value as number)));
}

function normalizeResultDestination(value: unknown): ResultDestination {
  if (value === undefined || value === null || value === "history") return "history";
  if (value === "artifacts") return value;
  throw new Error("Неизвестное назначение результата");
}

function normalizeArtifactPath(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw new Error("Каталог артефактов должен быть строкой");
  const normalized = value.trim().normalize("NFC").replaceAll("\\", "/");
  if (!normalized) return "";
  if (normalized.length > 180 || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error("Каталог артефактов должен быть относительным и не длиннее 180 символов");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) =>
    !segment
    || segment === "."
    || segment === ".."
    || !/^[\p{L}\p{N}][\p{L}\p{N}._ -]*$/u.test(segment)
  )) {
    throw new Error("Каталог артефактов содержит недопустимый сегмент");
  }
  return segments.join("/");
}

function safeArtifactName(value: unknown, fallback = "artifact.txt"): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().normalize("NFC");
  if (!normalized || normalized.length > 160 || normalized.includes("/") || normalized.includes("\\")) return fallback;
  const safe = normalized
    .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 160);
  return safe && safe !== "." && safe !== ".." ? safe : fallback;
}

function safeArtifactSlug(value: unknown): string {
  return safeArtifactName(value, "stage")
    .replace(/\.[^.]+$/, "")
    .replace(/\s+/g, "-")
    .toLowerCase();
}

function normalizeProjectId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) {
    throw new Error("Некорректный идентификатор проекта");
  }
  return value;
}

function requiredAgentText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`${field} должен быть строкой`);
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} обязателен`);
  if (normalized.length > maxLength) throw new Error(`${field}: максимум ${maxLength} символов`);
  checkStoredText(normalized, field);
  return normalized;
}

function normalizeAgentRuntime(value: unknown): AgentRuntime {
  if (value === undefined || value === null || value === "single") return "single";
  if (value === "langgraph") return value;
  throw new Error("Неизвестный runtime агента");
}

function normalizeAgentRuntimeConfig(value: unknown): AgentRuntimeConfig {
  if (value !== undefined && value !== null && (typeof value !== "object" || Array.isArray(value))) {
    throw new Error("Конфигурация runtime должна быть объектом");
  }
  const config = (value ?? {}) as Record<string, unknown>;
  const profile = config.profile ?? "tool_loop_v1";
  const maxIterations = config.maxIterations ?? 6;
  if (!Number.isInteger(maxIterations) || Number(maxIterations) < 1 || Number(maxIterations) > 12) {
    throw new Error("Лимит итераций runtime должен быть целым числом от 1 до 12");
  }
  if (profile === "tool_loop_v1") {
    return { profile, maxIterations: Number(maxIterations) };
  }
  if (profile !== "specialist_team_v1") throw new Error("Неизвестный профиль runtime агента");

  const maxHandoffs = config.maxHandoffs ?? 4;
  if (!Number.isInteger(maxHandoffs) || Number(maxHandoffs) < 1 || Number(maxHandoffs) > 8) {
    throw new Error("Лимит handoff должен быть целым числом от 1 до 8");
  }
  const stateSchema = config.stateSchema ?? "specialist_team_state_v1";
  if (stateSchema !== "specialist_team_state_v1") {
    throw new Error("Неизвестная state schema команды агентов");
  }
  if (!Array.isArray(config.specialistAgentIds)
    || config.specialistAgentIds.length < 2
    || config.specialistAgentIds.length > 8) {
    throw new Error("Команда должна содержать от 2 до 8 специалистов");
  }
  const specialistAgentIds = config.specialistAgentIds.map((value) => {
    if (typeof value !== "string") throw new Error("Идентификатор специалиста должен быть строкой");
    const id = value.trim();
    if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/u.test(id)) {
      throw new Error("Некорректный идентификатор специалиста");
    }
    return id;
  });
  if (new Set(specialistAgentIds).size !== specialistAgentIds.length) {
    throw new Error("Специалисты команды не должны повторяться");
  }
  return {
    profile,
    maxIterations: Number(maxIterations),
    maxHandoffs: Number(maxHandoffs),
    stateSchema,
    specialistAgentIds,
  };
}

function normalizeAgentRuntimes(value: unknown): AgentRuntime[] {
  if (value === undefined || value === null) return ["single"];
  if (!Array.isArray(value)) throw new Error("agentRuntimes должен быть массивом");
  const runtimes = [...new Set(value.map((item) => normalizeAgentRuntime(item)))];
  if (runtimes.length === 0) throw new Error("Worker должен поддерживать хотя бы один runtime агента");
  return runtimes;
}

function normalizeAgentRuntimeProfiles(value: unknown): AgentRuntimeProfile[] {
  if (value === undefined || value === null) return ["tool_loop_v1"];
  if (!Array.isArray(value)) throw new Error("agentRuntimeProfiles должен быть массивом");
  if (value.length > 16) throw new Error("Worker объявил слишком много agent runtime profiles");
  const profiles = value.map((profile): AgentRuntimeProfile => {
    if (profile === "tool_loop_v1" || profile === "specialist_team_v1") return profile;
    throw new Error("Worker объявил неизвестный agent runtime profile");
  });
  return [...new Set(profiles)];
}

function normalizeEmbeddingModels(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("embeddingModels должен быть массивом");
  if (value.length > 64) throw new Error("Worker не может объявить больше 64 embedding-моделей");
  const models = value.map((item) => {
    if (typeof item !== "string") throw new Error("Имя embedding-модели должно быть строкой");
    const model = item.trim();
    if (!model || model.length > 200 || /[\u0000-\u001f\u007f]/u.test(model)) {
      throw new Error("Имя embedding-модели должно содержать от 1 до 200 печатных символов");
    }
    return model;
  });
  return [...new Set(models)];
}

function normalizeAgentInput(input: CreateAgentInput): {
  name: string;
  role: string;
  systemPrompt: string;
  model: string;
  runtime: AgentRuntime;
  runtimeConfig: AgentRuntimeConfig;
} {
  const rawModel: unknown = input.model;
  const model = rawModel === null || rawModel === undefined || (typeof rawModel === "string" && rawModel.trim() === "")
    ? ""
    : requiredAgentText(rawModel, "Модель", 200);
  const runtime = normalizeAgentRuntime(input.runtime);
  const runtimeConfig = normalizeAgentRuntimeConfig(input.runtimeConfig);
  if (runtimeConfig.profile === "specialist_team_v1" && runtime !== "langgraph") {
    throw new Error("Профиль specialist_team_v1 требует runtime langgraph");
  }
  return {
    name: requiredAgentText(input.name, "Имя агента", 80),
    role: requiredAgentText(input.role, "Роль агента", 280),
    systemPrompt: requiredAgentText(input.systemPrompt, "Системный промпт", 20_000),
    model,
    runtime,
    runtimeConfig,
  };
}

interface NormalizedEvalRubricCriterion {
  id: string;
  label: string;
  description: string;
  weight: number;
}

interface NormalizedEvalExample {
  id: string;
  name: string;
  input: string;
  referenceOutput: string;
  requiredTerms: string[];
  forbiddenTerms: string[];
  knowledgeCollectionIds: string[];
}

function optionalText(value: unknown, field: string, maxLength: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${field} должен быть строкой`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${field}: максимум ${maxLength} символов`);
  return normalized;
}

function normalizeEvalRubric(value: unknown): NormalizedEvalRubricCriterion[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new Error("Rubric должен содержать не больше 20 критериев");
  }
  const usedIds = new Set<string>();
  return value.map((candidate, index) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error(`Критерий ${index + 1} задан некорректно`);
    }
    const raw = candidate as Record<string, unknown>;
    const label = requiredAgentText(raw.label, `Название критерия ${index + 1}`, 120);
    const fallbackId = label
      .normalize("NFKD")
      .toLocaleLowerCase("ru")
      .replace(/[^a-z0-9а-яё]+/giu, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || `criterion_${index + 1}`;
    const id = optionalText(raw.id, `ID критерия ${index + 1}`, 64) || fallbackId;
    if (!/^[a-z0-9а-яё][a-z0-9а-яё_-]{0,63}$/iu.test(id)) {
      throw new Error(`ID критерия ${index + 1} содержит недопустимые символы`);
    }
    const normalizedId = id.toLocaleLowerCase("ru");
    if (usedIds.has(normalizedId)) throw new Error(`ID критерия «${id}» повторяется`);
    usedIds.add(normalizedId);
    const weight = raw.weight === undefined ? 1 : Number(raw.weight);
    if (!Number.isFinite(weight) || weight <= 0 || weight > 100) {
      throw new Error(`Вес критерия «${label}» должен быть больше 0 и не больше 100`);
    }
    return {
      id,
      label,
      description: optionalText(raw.description, `Описание критерия ${index + 1}`, 1_000),
      weight: Math.round(weight * 1_000) / 1_000,
    };
  });
}

function normalizeEvalTerms(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) throw new Error(`${field}: максимум 50 значений`);
  const terms = value.map((candidate, index) => {
    if (typeof candidate !== "string") throw new Error(`${field}, значение ${index + 1}: нужна строка`);
    const term = candidate.trim();
    if (!term || term.length > 300) throw new Error(`${field}, значение ${index + 1}: от 1 до 300 символов`);
    return term;
  });
  return [...new Map(terms.map((term) => [term.toLocaleLowerCase("ru"), term])).values()];
}

function normalizeEvalExamples(value: unknown): Array<Omit<NormalizedEvalExample, "knowledgeCollectionIds"> & {
  knowledgeCollectionIds: string[];
}> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200) {
    throw new Error("Golden dataset должен содержать от 1 до 200 примеров");
  }
  return value.map((candidate, index) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error(`Пример ${index + 1} задан некорректно`);
    }
    const raw = candidate as Record<string, unknown>;
    const input = requiredAgentText(raw.input, `Input примера ${index + 1}`, 100_000);
    const name = optionalText(raw.name, `Название примера ${index + 1}`, 120) || `Пример ${index + 1}`;
    return {
      id: randomUUID(),
      name,
      input,
      referenceOutput: optionalText(raw.referenceOutput, `Reference примера ${index + 1}`, 100_000),
      requiredTerms: normalizeEvalTerms(raw.requiredTerms, `Обязательные фразы примера ${index + 1}`),
      forbiddenTerms: normalizeEvalTerms(raw.forbiddenTerms, `Запрещённые фразы примера ${index + 1}`),
      knowledgeCollectionIds: normalizeKnowledgeCollectionIds(raw.knowledgeCollectionIds),
    };
  });
}

function normalizeEvalScore(value: unknown, field: string): number {
  const score = Number(value);
  if (!Number.isFinite(score) || score < 0 || score > 100) {
    throw new Error(`${field} должен быть числом от 0 до 100`);
  }
  return Math.round(score * 100) / 100;
}

function normalizedEvalText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ru").replace(/\s+/g, " ").trim();
}

function parseJudgeOutput(value: string): Record<string, unknown> | null {
  const trimmed = value.trim();
  const candidates = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)?.[1]?.trim();
  if (fenced) candidates.push(fenced);
  const objectStart = trimmed.indexOf("{");
  const objectEnd = trimmed.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) candidates.push(trimmed.slice(objectStart, objectEnd + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Try the next safe extraction. Raw model output remains available in the run trace.
    }
  }
  return null;
}

function normalizeCredentialScope(
  value: CreateCredentialInput["scope"] | undefined,
  fallback?: CredentialScope,
  allowExpired = false,
): CredentialScope {
  if (value === undefined && fallback) return fallback;
  if (!value || value.kind === undefined || value.kind === "project") {
    return {
      kind: "project",
      serverNamespaces: [],
      toolPatterns: [],
      risks: ["read", "write", "destructive", "unknown"],
      allowCatalog: true,
      expiresAt: null,
    };
  }
  if (value.kind !== "mcp") throw new Error("Неизвестный scope credentials");
  const namespaces = Array.isArray(value.serverNamespaces)
    ? [...new Set(value.serverNamespaces.map((item) => typeof item === "string" ? item.trim().toLowerCase() : ""))]
    : [];
  if (namespaces.length === 0 || namespaces.length > 50
    || namespaces.some((item) => !/^[a-z][a-z0-9_]{0,23}$/.test(item))) {
    throw new Error("MCP scope требует от 1 до 50 точных server namespaces");
  }
  const toolPatterns = Array.isArray(value.toolPatterns)
    ? [...new Set(value.toolPatterns.map((item) => typeof item === "string" ? item.trim() : ""))]
    : ["*"];
  if (toolPatterns.length === 0 || toolPatterns.length > 100
    || toolPatterns.some((item) => !/^[A-Za-z0-9_.*?-]{1,256}$/.test(item))) {
    throw new Error("MCP scope toolPatterns содержит недопустимый шаблон");
  }
  const risks: McpToolRisk[] = Array.isArray(value.risks)
    ? [...new Set(value.risks)]
    : ["read", "write", "destructive", "unknown"];
  if (risks.length === 0 || risks.some((risk) => !(["read", "write", "destructive", "unknown"] as const).includes(risk))) {
    throw new Error("MCP scope risks содержит недопустимый класс риска");
  }
  let expiresAt: string | null = null;
  if (value.expiresAt !== undefined && value.expiresAt !== null && value.expiresAt !== "") {
    if (typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) {
      throw new Error("MCP scope expiresAt должен быть ISO timestamp");
    }
    expiresAt = new Date(value.expiresAt).toISOString();
    if (!allowExpired && expiresAt <= nowIso()) throw new Error("MCP scope expiresAt должен быть в будущем");
  }
  return {
    kind: "mcp",
    serverNamespaces: namespaces.sort(),
    toolPatterns: toolPatterns.sort(),
    risks: risks as McpToolRisk[],
    allowCatalog: value.allowCatalog !== false,
    expiresAt,
  };
}

function normalizeCredentialInput(input: CreateCredentialInput, currentScope?: CredentialScope): {
  name: string;
  type: CreateCredentialInput["type"];
  data: Record<string, string>;
  scope: CredentialScope;
} {
  const name = requiredAgentText(input.name, "Название credentials", 100);
  if (input.type !== "http_header" && input.type !== "api_key") {
    throw new Error("Неизвестный тип credentials");
  }
  if (!input.data || typeof input.data !== "object" || Array.isArray(input.data)) {
    throw new Error("Данные credentials должны быть объектом");
  }
  const data: Record<string, string> = {};
  if (input.type === "http_header") {
    const headerName = requiredAgentText(input.data.headerName, "Имя HTTP-заголовка", 80);
    const headerValue = requiredAgentText(input.data.headerValue, "Значение HTTP-заголовка", 8_000);
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(headerName)) throw new Error("Некорректное имя HTTP-заголовка");
    if (/\r|\n/.test(headerValue)) throw new Error("Значение HTTP-заголовка содержит недопустимый перенос строки");
    if (isReservedMcpCredentialHeader(headerName)) {
      throw new Error("Этот HTTP-заголовок зарезервирован транспортом и не может быть credentials");
    }
    data.headerName = headerName;
    data.headerValue = headerValue;
  } else {
    data.apiKey = requiredAgentText(input.data.apiKey, "API key", 8_000);
  }
  return { name, type: input.type, data, scope: normalizeCredentialScope(input.scope, currentScope) };
}

export interface StoreOptions {
  seedDemo?: boolean;
  leaseTtlSeconds?: number;
  decisionShadowEnabled?: boolean;
  knowledgeSearchMaxCandidates?: number;
  artifactsDir?: string;
  credentialsKey?: string;
  modelCredentialsKey?: string;
  modelEndpoints?: string[];
  modelA2APolicy?: import("./a2a-transport.js").A2AOutboundPolicy;
  temporalProcesses?: boolean;
  edgeChallengeTtlSeconds?: number;
  telemetry?: CoordinatorTelemetry;
  stateStoreDriver?: "sqlite" | "postgresql";
  postgres?: PostgresDatabaseOptions;
  postgresSchemaMode?: "migration" | "runtime";
  postgresRuntimeRole?: string;
  schemaOnly?: boolean;
  requirePostgresAdmission?: boolean;
  coordinatorInstanceId?: string;
  region?: string;
  residencyDomain?: string;
  regionLossDrActivationId?: string;
  regionLossDrWriteEpoch?: number;
  workerReleasePublicKeys?: Record<string, string>;
  requireSignedWorkerReleases?: boolean;
  workerProvenancePublicKeys?: Record<string, string>;
  requireWorkerProvenance?: boolean;
  workerRuntimeAttestationPublicKeys?: Record<string, string>;
  requireWorkerRuntimeAttestation?: boolean;
  workerRuntimeAttestationProviders?: string[];
  workerRuntimeIdentityPrefixes?: string[];
  workerRuntimeChallengeTtlSeconds?: number;
  workerRuntimeMaxLifetimeSeconds?: number;
  siemMaxAttempts?: number;
  siemDeliveredRetentionDays?: number;
  siemDlqRetentionDays?: number;
  artifactStoreDriver?: "filesystem" | "postgresql" | "s3";
  artifactRetentionDays?: number;
  artifactS3?: ArtifactObjectStoreOptions;
  artifactObjectStore?: ArtifactObjectStore;
}

export function resolveWorkerTrustPolicy(options: Pick<StoreOptions,
  | "workerReleasePublicKeys"
  | "requireSignedWorkerReleases"
  | "workerProvenancePublicKeys"
  | "requireWorkerProvenance"
  | "workerRuntimeAttestationPublicKeys"
  | "requireWorkerRuntimeAttestation"
  | "workerRuntimeAttestationProviders"
  | "workerRuntimeIdentityPrefixes"
>) {
  const workerReleasePublicKeys = new Map(Object.entries(options.workerReleasePublicKeys ?? {}));
  const requireSignedWorkerReleases = options.requireSignedWorkerReleases ?? false;
  const workerProvenancePublicKeys = new Map(Object.entries(options.workerProvenancePublicKeys ?? {}));
  const requireWorkerProvenance = options.requireWorkerProvenance ?? false;
  const workerRuntimeAttestationPublicKeys = new Map(
    Object.entries(options.workerRuntimeAttestationPublicKeys ?? {}),
  );
  const requireWorkerRuntimeAttestation = options.requireWorkerRuntimeAttestation ?? false;
  const workerRuntimeAttestationProviders = new Set(
    (options.workerRuntimeAttestationProviders ?? ["spiffe"])
      .map((provider) => fleetIdentifier(provider, "Runtime attestation provider")),
  );
  const workerRuntimeIdentityPrefixes = (options.workerRuntimeIdentityPrefixes ?? ["spiffe://"])
    .map((prefix) => prefix.trim())
    .filter(Boolean);
  if (requireWorkerProvenance && !requireSignedWorkerReleases) {
    throw new Error("OCI provenance gate требует signed worker releases");
  }
  if (requireWorkerProvenance && workerProvenancePublicKeys.size === 0) {
    throw new Error("OCI provenance gate требует configured provenance trust root");
  }
  if (requireWorkerRuntimeAttestation && !requireWorkerProvenance) {
    throw new Error("Runtime attestation gate требует OCI provenance gate");
  }
  if (requireWorkerRuntimeAttestation && workerRuntimeAttestationPublicKeys.size === 0) {
    throw new Error("Runtime attestation gate требует configured attestation trust root");
  }
  const releaseRootFingerprints = new Set([...workerReleasePublicKeys.entries()].map(([keyId, value]) => (
    ed25519PublicKeyFingerprint(value, `Worker release public key ${keyId}`)
  )));
  const provenanceRootFingerprints = new Set([...workerProvenancePublicKeys.entries()].map(([keyId, value]) => (
    ed25519PublicKeyFingerprint(value, `Worker provenance public key ${keyId}`)
  )));
  const runtimeRootFingerprints = new Set([...workerRuntimeAttestationPublicKeys.entries()].map(([keyId, value]) => (
    ed25519PublicKeyFingerprint(value, `Worker runtime attestation public key ${keyId}`)
  )));
  if ([...provenanceRootFingerprints].some((fingerprint) => releaseRootFingerprints.has(fingerprint))
    || [...runtimeRootFingerprints].some((fingerprint) => (
      releaseRootFingerprints.has(fingerprint) || provenanceRootFingerprints.has(fingerprint)
    ))) {
    throw new Error("Worker release, provenance и runtime attestation должны использовать разные trust roots");
  }
  if (workerRuntimeAttestationProviders.size === 0 || workerRuntimeIdentityPrefixes.length === 0) {
    throw new Error("Runtime attestation policy требует provider и workload identity prefix");
  }

  return {
    workerReleasePublicKeys,
    requireSignedWorkerReleases,
    workerProvenancePublicKeys,
    requireWorkerProvenance,
    workerRuntimeAttestationPublicKeys,
    requireWorkerRuntimeAttestation,
    workerRuntimeAttestationProviders,
    workerRuntimeIdentityPrefixes,
  };
}

export class AgatStore {
  readonly db: SyncDatabase;
  readonly modelConnections: ModelConnections;
  get dataPolicies(): DataPolicyStore { return new DataPolicyStore(this.db); }
  readonly stateStoreDriver: "sqlite" | "postgresql";
  private readonly leaseTtlSeconds: number;
  private readonly decisionShadowEnabled: boolean;
  private readonly knowledgeSearchMaxCandidates: number;
  private readonly artifactsDir: string;
  private readonly credentialsKey: string;
  private readonly temporalProcesses: boolean;
  private readonly edgeChallengeTtlSeconds: number;
  private readonly telemetry: CoordinatorTelemetry;
  private readonly coordinatorInstanceId: string;
  private readonly region: string;
  private readonly residencyDomain: string;
  private readonly regionLossDrActivationId: string;
  private readonly regionLossDrWriteEpoch: number;
  private readonly workerReleasePublicKeys: ReadonlyMap<string, string>;
  private readonly requireSignedWorkerReleases: boolean;
  private readonly workerProvenancePublicKeys: ReadonlyMap<string, string>;
  private readonly requireWorkerProvenance: boolean;
  private readonly workerRuntimeAttestationPublicKeys: ReadonlyMap<string, string>;
  private readonly requireWorkerRuntimeAttestation: boolean;
  private readonly workerRuntimeAttestationProviders: ReadonlySet<string>;
  private readonly workerRuntimeIdentityPrefixes: readonly string[];
  private readonly workerRuntimeChallengeTtlSeconds: number;
  private readonly workerRuntimeMaxLifetimeSeconds: number;
  private readonly siemMaxAttempts: number;
  private readonly siemDeliveredRetentionDays: number;
  private readonly siemDlqRetentionDays: number;
  private readonly postgresTenantRole: string | null;
  private readonly postgresRuntimeRole: string | null;
  private readonly postgresSchemaMode: "migration" | "runtime";
  private readonly schemaOnly: boolean;
  private readonly artifactStoreDriver: "filesystem" | "postgresql" | "s3";
  private readonly artifactRetentionDays: number;
  private readonly artifactObjectPrefix: string;
  private readonly artifactObjectBucket: string;
  private readonly artifactObjectLockMode: "none" | "GOVERNANCE" | "COMPLIANCE";
  private artifactObjectStore: ArtifactObjectStore | null;
  private transactionDepth = 0;
  private runIdentityGuard?: {
    bindRun(runId: string, projectId: string, parentRunId?: string): void;
    assertRunAllowed(runId: string, projectId?: string): void;
    runAudit(runId: string): Record<string, unknown> | undefined;
  };
  private readonly transactionProcessSpans = new Set<string>();

  constructor(dbPath: string, options: StoreOptions = {}) {
    this.knowledgeSearchMaxCandidates = normalizeKnowledgeSearchMaxCandidates(options.knowledgeSearchMaxCandidates);
    this.stateStoreDriver = options.stateStoreDriver ?? "sqlite";
    if (this.stateStoreDriver === "postgresql" && (!options.postgres?.systemUrl || !options.postgres.tenantUrl)) {
      throw new Error("PostgreSQL state store требует system и tenant URL");
    }
    this.postgresTenantRole = this.stateStoreDriver === "postgresql"
      ? postgresRoleIdentifier(new URL(options.postgres!.tenantUrl).username, "PostgreSQL tenant role")
      : null;
    this.postgresSchemaMode = options.postgresSchemaMode ?? "runtime";
    this.schemaOnly = options.schemaOnly ?? false;
    this.artifactStoreDriver = options.artifactStoreDriver
      ?? (this.stateStoreDriver === "postgresql" ? "postgresql" : "filesystem");
    this.artifactRetentionDays = Math.trunc(options.artifactRetentionDays ?? 0);
    this.artifactObjectPrefix = options.artifactS3
      ? normalizeArtifactObjectPrefix(options.artifactS3.prefix)
      : "agat";
    this.artifactObjectBucket = options.artifactS3?.bucket ?? "";
    this.artifactObjectLockMode = options.artifactS3?.objectLockMode ?? "none";
    this.artifactObjectStore = options.artifactObjectStore ?? null;
    if (this.artifactStoreDriver === "filesystem" && this.stateStoreDriver !== "sqlite") {
      throw new Error("Filesystem Artifact Store разрешён только с SQLite state store");
    }
    if (this.artifactStoreDriver === "postgresql" && this.stateStoreDriver !== "postgresql") {
      throw new Error("PostgreSQL Artifact Store требует PostgreSQL state store");
    }
    if (this.artifactStoreDriver === "s3") {
      if (this.stateStoreDriver !== "postgresql" || !options.artifactS3) {
        throw new Error("S3 Artifact Store требует PostgreSQL state store и S3 configuration");
      }
      if (!Number.isInteger(this.artifactRetentionDays) || this.artifactRetentionDays < 1 || this.artifactRetentionDays > 3_650) {
        throw new Error("S3 artifact retention должен быть от 1 до 3650 дней");
      }
    }
    this.postgresRuntimeRole = this.stateStoreDriver === "postgresql"
      ? postgresRoleIdentifier(
          options.postgresRuntimeRole
            ?? new URL(options.postgres!.systemUrl).username,
          "PostgreSQL runtime role",
        )
      : null;
    const trust = resolveWorkerTrustPolicy(options);
    this.workerReleasePublicKeys = trust.workerReleasePublicKeys;
    this.requireSignedWorkerReleases = trust.requireSignedWorkerReleases;
    this.workerProvenancePublicKeys = trust.workerProvenancePublicKeys;
    this.requireWorkerProvenance = trust.requireWorkerProvenance;
    this.workerRuntimeAttestationPublicKeys = trust.workerRuntimeAttestationPublicKeys;
    this.requireWorkerRuntimeAttestation = trust.requireWorkerRuntimeAttestation;
    this.workerRuntimeAttestationProviders = trust.workerRuntimeAttestationProviders;
    this.workerRuntimeIdentityPrefixes = trust.workerRuntimeIdentityPrefixes;
    if (this.stateStoreDriver === "sqlite" && dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }

    if (this.stateStoreDriver === "postgresql") {
      const postgresOptions = options.postgres!;
      if (postgresOptions.roleMode !== this.postgresSchemaMode) {
        throw new Error("PostgreSQL roleMode должен совпадать с postgresSchemaMode");
      }
      const connectedRole = postgresRoleIdentifier(
        new URL(postgresOptions.systemUrl).username,
        "PostgreSQL system role",
      );
      if (this.postgresSchemaMode === "migration" && connectedRole === this.postgresRuntimeRole) {
        throw new Error("PostgreSQL migration и runtime roles должны различаться");
      }
      if (this.postgresSchemaMode === "runtime" && connectedRole !== this.postgresRuntimeRole) {
        throw new Error("PostgreSQL runtime URL не совпадает с ожидаемой runtime role");
      }
      this.db = new PostgresDatabaseSync(postgresOptions);
    } else {
      this.db = new DatabaseSync(dbPath) as unknown as SyncDatabase;
      Object.defineProperty(this.db, "dialect", { value: "sqlite", enumerable: true });
    }
    this.leaseTtlSeconds = options.leaseTtlSeconds ?? 180;
    this.decisionShadowEnabled = options.decisionShadowEnabled ?? false;
    this.artifactsDir = path.resolve(options.artifactsDir ?? "./data/artifacts");
    this.credentialsKey = options.credentialsKey ?? "agat-local-credentials-key";
    this.modelConnections = new ModelConnections(this, options.modelCredentialsKey ?? this.credentialsKey, options.modelEndpoints ?? [], options.modelA2APolicy);
    this.temporalProcesses = options.temporalProcesses ?? false;
    this.edgeChallengeTtlSeconds = Math.max(30, Math.min(600, options.edgeChallengeTtlSeconds ?? 180));
    this.coordinatorInstanceId = options.coordinatorInstanceId ?? `coordinator-${process.pid}`;
    this.region = options.region ?? "local";
    this.residencyDomain = options.residencyDomain ?? this.region;
    this.regionLossDrActivationId = options.regionLossDrActivationId?.trim() ?? "";
    this.regionLossDrWriteEpoch = options.regionLossDrWriteEpoch ?? 1;
    if (this.regionLossDrActivationId
      && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(this.regionLossDrActivationId)) {
      throw new Error("Region-loss DR activation ID имеет небезопасный формат");
    }
    if (!Number.isSafeInteger(this.regionLossDrWriteEpoch) || this.regionLossDrWriteEpoch < 1) {
      throw new Error("Region-loss DR write epoch должен быть положительным целым числом");
    }
    if (this.stateStoreDriver === "sqlite"
      && (this.regionLossDrActivationId || this.regionLossDrWriteEpoch !== 1)) {
      throw new Error("Region-loss DR activation поддерживается только PostgreSQL HA-cell");
    }
    this.workerRuntimeChallengeTtlSeconds = Math.max(
      30,
      Math.min(600, Math.trunc(options.workerRuntimeChallengeTtlSeconds ?? 120)),
    );
    this.workerRuntimeMaxLifetimeSeconds = Math.max(
      300,
      Math.min(86_400, Math.trunc(options.workerRuntimeMaxLifetimeSeconds ?? 3_600)),
    );
    this.siemMaxAttempts = Math.max(1, Math.min(100, Math.trunc(options.siemMaxAttempts ?? 8)));
    this.siemDeliveredRetentionDays = Math.max(
      1,
      Math.min(3_650, Math.trunc(options.siemDeliveredRetentionDays ?? 30)),
    );
    this.siemDlqRetentionDays = Math.max(1, Math.min(3_650, Math.trunc(options.siemDlqRetentionDays ?? 90)));
    this.telemetry = options.telemetry ?? new CoordinatorTelemetry({
      enabled: false,
      serviceName: "agat-coordinator",
      exporterEndpoint: "",
    });
    try {
      if (this.stateStoreDriver === "postgresql") {
        if (this.postgresSchemaMode === "migration") {
          this.transaction(() => {
            this.db.exec("SELECT pg_advisory_xact_lock(867530901);");
            this.checkPostgresSchemaVersion();
            this.migrate();
            this.migrateFleetHa();
          });
        } else {
          this.validatePostgresSchema(options.requirePostgresAdmission ?? true);
        }
      } else {
        this.configure();
        this.migrateSqlite();
      }
      if (this.artifactStoreDriver === "s3" && !this.artifactObjectStore) {
        this.artifactObjectStore = new S3ArtifactObjectStoreSync(options.artifactS3!);
      }
      if (this.schemaOnly) return;
      this.seedAgents();
      this.ensureAllPromptRegistries();
      if (options.seedDemo) this.seedDemoData();
      else this.removeDemoData();
      this.heartbeatCoordinatorReplica();
    } catch (error) {
      this.artifactObjectStore?.close();
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (!this.schemaOnly) {
      try {
        this.db.prepare("UPDATE coordinator_replicas SET status = 'stopped', updated_at = ? WHERE instance_id = ?")
          .run(nowIso(), this.coordinatorInstanceId);
      } catch {
        // Shutdown must still release the database connection if the backend is unavailable.
      }
    }
    try {
      this.artifactObjectStore?.close();
    } finally {
      this.db.close();
    }
  }

  maintenanceTick(): void {
    this.enforceRunIdentities();
    this.heartbeatCoordinatorReplica();
    this.completeAutomaticWaitStages();
    // Preserve the side-effect guard while expiring a lost lease: executing MCP calls
    // must be observed before their execution windows are converted to `expired`.
    this.cleanupExpiredLeases();
    this.cleanupExpiredMcpCalls();
    this.cleanupExpiredKnowledgeLeases();
    this.cleanupExpiredMemory();
    this.cleanupEdgeEnrollmentChallenges();
    this.cleanupWorkerRuntimeAttestationChallenges();
  }

  setRunIdentityGuard(guard: AgatStore["runIdentityGuard"]): void { this.runIdentityGuard = guard; }

  enforceRunIdentities(): void {
    if (!this.runIdentityGuard) return;
    for (const run of this.db.prepare("SELECT id, project_id FROM runs WHERE status NOT IN ('completed', 'failed', 'cancelled')").all()) {
      try { this.runIdentityGuard.assertRunAllowed(String(run.id), String(run.project_id)); }
      catch (error) {
        if (!(error instanceof AuthenticationError)) throw error;
        this.transaction(() => {
          const instance = this.db.prepare("SELECT id FROM process_instances WHERE run_id = ?").get(String(run.id));
          if (instance) {
            const timestamp = nowIso();
            // Revocation cannot authorize new compensation side effects.
            this.quiesceProcessExecution(String(instance.id), error.message, timestamp);
            this.db.prepare("UPDATE process_compensations SET status = 'cancelled', completed_at = ? WHERE instance_id = ? AND status IN ('armed', 'queued')").run(timestamp, String(instance.id));
            this.finalizeProcessTerminal(String(instance.id), String(run.id), "cancelled", "Индивидуальные полномочия отозваны или истекли");
            this.db.prepare("UPDATE stages SET node_id = NULL, lease_id = NULL, lease_expires_at = NULL WHERE run_id = ? AND status = 'cancelled'").run(String(run.id));
          } else this.cancelRun(String(run.id), String(run.project_id));
          this.addEvent(String(run.id), null, null, "warn", "identity.run.blocked", "Запуск остановлен: индивидуальные полномочия недействительны", { reason: error.message });
        });
      }
    }
  }

  private configure(): void {
    if (this.stateStoreDriver !== "sqlite") return;
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    try {
      this.db.exec("PRAGMA journal_mode = WAL;");
    } catch {
      // In-memory databases and some read-only filesystems do not support WAL.
    }
  }

  private migrateSqlite(): void {
    const rebuild = needsProjectNameMigration(this.db);
    // The SQLite foreign_keys switch has no effect once a transaction has begun.
    // Disable cascades only for the legacy parent-table rebuild, then validate before commit.
    if (rebuild) this.db.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;");
    try {
      this.transaction(() => {
        const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
        if (version > POSTGRES_SCHEMA_VERSION) throw new Error(`SQLite schema v${version} новее поддерживаемой версии`);
        this.migrate();
        this.migrateFleetHa();
        verifySqliteProjectIndexes(this.db);
        if (rebuild && this.db.prepare("PRAGMA foreign_key_check").get()) {
          throw new Error("Перенос названий по проектам остановлен. Проверьте внешние ключи SQLite");
        }
      });
    } finally {
      if (rebuild) this.db.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;");
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        platform TEXT NOT NULL,
        architecture TEXT NOT NULL DEFAULT '',
        endpoint TEXT NOT NULL DEFAULT '',
        models_json TEXT NOT NULL DEFAULT '[]',
        model_profiles_json TEXT NOT NULL DEFAULT '[]',
        labels_json TEXT NOT NULL DEFAULT '{}',
        agent_runtimes_json TEXT NOT NULL DEFAULT '["single"]',
        agent_runtime_profiles_json TEXT NOT NULL DEFAULT '["tool_loop_v1"]',
        embedding_models_json TEXT NOT NULL DEFAULT '[]',
        cpu_cores INTEGER NOT NULL DEFAULT 1,
        memory_mb INTEGER NOT NULL DEFAULT 0,
        vram_mb INTEGER NOT NULL DEFAULT 0,
        gpu TEXT NOT NULL DEFAULT '',
        max_concurrency INTEGER NOT NULL DEFAULT 1,
        token_hash TEXT NOT NULL UNIQUE,
        trust_kind TEXT NOT NULL DEFAULT 'shared_token',
        attestation_provider TEXT,
        attestation_key_id TEXT,
        attestation_application_id TEXT,
        attestation_claims_json TEXT NOT NULL DEFAULT '{}',
        attested_at TEXT,
        runtime_attestation_provider TEXT,
        runtime_attestation_key_id TEXT,
        runtime_workload_identity TEXT,
        runtime_attestation_claims_json TEXT NOT NULL DEFAULT '{}',
        runtime_attested_at TEXT,
        runtime_attestation_expires_at TEXT,
        runtime_provenance_sha256 TEXT,
        runtime_attestation_verified INTEGER NOT NULL DEFAULT 0,
        credential_state TEXT NOT NULL DEFAULT 'active',
        wipe_generation INTEGER NOT NULL DEFAULT 0,
        wipe_requested_at TEXT,
        wipe_reason TEXT,
        wipe_acknowledged_at TEXT,
        revoked_at TEXT,
        status TEXT NOT NULL DEFAULT 'online',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        last_seen TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS edge_enrollment_challenges (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        application_id TEXT NOT NULL,
        node_name TEXT NOT NULL,
        challenge_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'issued',
        failure_reason TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        consumed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        model TEXT,
        runtime TEXT NOT NULL DEFAULT 'single',
        runtime_config_json TEXT NOT NULL DEFAULT '{"profile":"tool_loop_v1","maxIterations":6}',
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL,
        execution_mode TEXT NOT NULL DEFAULT 'sequential',
        priority INTEGER NOT NULL DEFAULT 50,
        approval_required INTEGER NOT NULL DEFAULT 1,
        result_destination TEXT NOT NULL DEFAULT 'history',
        artifact_path TEXT NOT NULL DEFAULT '',
        trace_id TEXT NOT NULL DEFAULT '',
        root_span_id TEXT NOT NULL DEFAULT '',
        replay_of_run_id TEXT REFERENCES runs(id),
        evaluation_group_id TEXT,
        variant_name TEXT NOT NULL DEFAULT '',
        knowledge_collection_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS stages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        position INTEGER NOT NULL,
        status TEXT NOT NULL,
        node_id TEXT REFERENCES nodes(id),
        lease_id TEXT UNIQUE,
        lease_expires_at TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        output TEXT,
        requires_approval INTEGER NOT NULL DEFAULT 0,
        process_node_id TEXT,
        process_token_id TEXT,
        stage_kind TEXT NOT NULL DEFAULT 'agent',
        stage_input TEXT,
        activity_json TEXT,
        idempotency_key TEXT,
        available_at TEXT,
        agent_snapshot_json TEXT,
        lease_traceparent TEXT,
        mcp_lease_json TEXT,
        worker_snapshot_json TEXT,
        routing_json TEXT,
        metrics_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        UNIQUE(run_id, position)
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        stage_id TEXT REFERENCES stages(id) ON DELETE CASCADE,
        node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
        level TEXT NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT,
        project_id TEXT NOT NULL DEFAULT 'global',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_id TEXT REFERENCES stages(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        media_type TEXT NOT NULL,
        relative_path TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processes (${projectTableColumns.processes}
      );

      CREATE TABLE IF NOT EXISTS business_report_decisions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
        artifact_sha256 TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 1 AND revision <= 1000),
        request_id TEXT NOT NULL,
        actor_sha256 TEXT NOT NULL,
        request_sha256 TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('accepted', 'rework_requested')),
        reason TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(artifact_id, revision),
        UNIQUE(project_id, actor_sha256, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_report_decisions_run ON business_report_decisions(run_id);

      CREATE TABLE IF NOT EXISTS business_report_rework_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        decision_id TEXT NOT NULL UNIQUE REFERENCES business_report_decisions(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_report_rework_project ON business_report_rework_tasks(project_id, created_at);

      CREATE TABLE IF NOT EXISTS process_pack_installations (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        pack_id TEXT NOT NULL,
        installation_json TEXT NOT NULL,
        PRIMARY KEY (project_id, pack_id)
      );

      CREATE TABLE IF NOT EXISTS process_pack_history (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        pack_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        manifest_json TEXT NOT NULL,
        installation_json TEXT NOT NULL,
        PRIMARY KEY (project_id, pack_id, version)
      );

      CREATE TABLE IF NOT EXISTS process_scheduled_start_receipts (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL,
        request_sha256 TEXT NOT NULL,
        response_json TEXT NOT NULL,
        cancel_requested_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS process_versions (
        process_id TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        graph_json TEXT NOT NULL,
        published_at TEXT NOT NULL,
        PRIMARY KEY(process_id, version)
      );

      CREATE TABLE IF NOT EXISTS process_instances (
        id TEXT PRIMARY KEY,
        process_id TEXT NOT NULL REFERENCES processes(id),
        process_version INTEGER NOT NULL,
        run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
        graph_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        current_node_id TEXT,
        last_output TEXT,
        sanitization_files_json TEXT,
        loop_counts_json TEXT NOT NULL DEFAULT '{}',
        transition_count INTEGER NOT NULL DEFAULT 0,
        runtime TEXT NOT NULL DEFAULT 'database',
        workflow_id TEXT,
        workflow_start_owner TEXT NOT NULL DEFAULT 'coordinator' CHECK(workflow_start_owner IN ('coordinator', 'temporal_parent')),
        replay_of_instance_id TEXT REFERENCES process_instances(id),
        replay_mode TEXT NOT NULL DEFAULT 'live',
        terminal_status_after_compensation TEXT,
        compensation_error TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS process_tokens (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
        parent_token_id TEXT REFERENCES process_tokens(id) ON DELETE CASCADE,
        fork_node_id TEXT,
        branch_edge_id TEXT,
        current_node_id TEXT,
        last_output TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS process_join_arrivals (
        instance_id TEXT NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
        join_node_id TEXT NOT NULL,
        token_id TEXT NOT NULL REFERENCES process_tokens(id) ON DELETE CASCADE,
        fork_node_id TEXT NOT NULL,
        branch_edge_id TEXT NOT NULL,
        output TEXT,
        arrived_at TEXT NOT NULL,
        PRIMARY KEY(instance_id, join_node_id, token_id)
      );

      CREATE TABLE IF NOT EXISTS process_signal_waits (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL UNIQUE REFERENCES stages(id) ON DELETE CASCADE,
        process_id TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        signal_name TEXT NOT NULL,
        correlation_key TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'waiting',
        payload TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS process_subprocess_links (
        id TEXT PRIMARY KEY,
        parent_instance_id TEXT NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
        parent_stage_id TEXT NOT NULL UNIQUE REFERENCES stages(id) ON DELETE CASCADE,
        parent_token_id TEXT NOT NULL REFERENCES process_tokens(id) ON DELETE CASCADE,
        child_instance_id TEXT NOT NULL UNIQUE REFERENCES process_instances(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'running',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS process_compensations (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
        source_node_id TEXT NOT NULL,
        source_stage_id TEXT REFERENCES stages(id) ON DELETE SET NULL,
        compensation_stage_id TEXT UNIQUE REFERENCES stages(id) ON DELETE SET NULL,
        sequence INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'armed',
        idempotency_key TEXT NOT NULL,
        activity_json TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS process_webhooks (
        id TEXT PRIMARY KEY,
        process_id TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        signal_name TEXT,
        default_input TEXT NOT NULL DEFAULT '',
        token_hash TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT,
        UNIQUE(project_id, name)
      );

      CREATE TABLE IF NOT EXISTS process_webhook_receipts (
        webhook_id TEXT NOT NULL REFERENCES process_webhooks(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(webhook_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS credentials (${projectTableColumns.credentials}
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        namespace TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'http',
        endpoint TEXT NOT NULL,
        sandbox_blob TEXT,
        sandbox_summary_json TEXT,
        credential_id TEXT REFERENCES credentials(id) ON DELETE SET NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        trust_annotations INTEGER NOT NULL DEFAULT 0,
        allow_insecure_http INTEGER NOT NULL DEFAULT 0,
        protocol_version TEXT NOT NULL DEFAULT '2026-07-28',
        default_policy TEXT NOT NULL DEFAULT 'deny',
        catalog_json TEXT NOT NULL DEFAULT '[]',
        catalog_ttl_ms INTEGER NOT NULL DEFAULT 300000,
        catalog_scope TEXT NOT NULL DEFAULT 'private',
        catalog_expires_at TEXT,
        last_sync_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, name),
        UNIQUE(project_id, namespace)
      );

      CREATE TABLE IF NOT EXISTS mcp_tool_policies (
        server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        policy TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(server_id, tool_name)
      );

      CREATE TABLE IF NOT EXISTS mcp_tool_calls (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        client_call_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        server_name TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'http',
        sandbox_profile_sha256 TEXT,
        tool_name TEXT NOT NULL,
        public_name TEXT NOT NULL,
        risk TEXT NOT NULL,
        risk_tier TEXT NOT NULL DEFAULT 'high',
        legacy_policy TEXT NOT NULL DEFAULT 'approval',
        policy TEXT NOT NULL,
        required_approvals INTEGER NOT NULL DEFAULT 1,
        policy_version INTEGER NOT NULL DEFAULT 0,
        policy_sha256 TEXT NOT NULL DEFAULT '',
        policy_rule_id TEXT,
        policy_reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        arguments_blob TEXT NOT NULL,
        arguments_summary_json TEXT NOT NULL DEFAULT '{}',
        preview_diff_json TEXT NOT NULL DEFAULT '[]',
        result_blob TEXT,
        result_sha256 TEXT,
        result_bytes INTEGER,
        traceparent TEXT,
        error TEXT,
        decision_actor TEXT,
        decision_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE(lease_id, client_call_id)
      );

      CREATE TABLE IF NOT EXISTS mcp_tool_call_approvals (
        call_id TEXT NOT NULL REFERENCES mcp_tool_calls(id) ON DELETE CASCADE,
        actor_subject TEXT NOT NULL,
        actor_display TEXT NOT NULL,
        decision TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(call_id, actor_subject)
      );

      CREATE TABLE IF NOT EXISTS mcp_policy_versions (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        document_json TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        actor_display TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(project_id, version)
      );

      CREATE TABLE IF NOT EXISTS a2a_endpoints (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1.0.0',
        skill_id TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        skill_description TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        examples_json TEXT NOT NULL DEFAULT '[]',
        input_modes_json TEXT NOT NULL DEFAULT '["text/plain"]',
        knowledge_collection_ids_json TEXT NOT NULL DEFAULT '[]',
        approval_required INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 50,
        max_input_characters INTEGER NOT NULL DEFAULT 20000,
        max_active_tasks INTEGER NOT NULL DEFAULT 10,
        token_hash TEXT NOT NULL UNIQUE,
        token_suffix TEXT NOT NULL,
        token_rotated_at TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, agent_id),
        UNIQUE(project_id, skill_id)
      );

      CREATE TABLE IF NOT EXISTS a2a_tasks (
        id TEXT PRIMARY KEY,
        endpoint_id TEXT NOT NULL REFERENCES a2a_endpoints(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
        context_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        request_sha256 TEXT NOT NULL,
        message_blob TEXT NOT NULL,
        external_traceparent TEXT,
        protocol_version TEXT NOT NULL DEFAULT '1.0',
        adapter_version TEXT NOT NULL DEFAULT '1.0.0',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        canceled_at TEXT,
        UNIQUE(endpoint_id, client_message_id)
      );

      CREATE TABLE IF NOT EXISTS a2a_push_configs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES a2a_tasks(id) ON DELETE CASCADE,
        endpoint_id TEXT NOT NULL REFERENCES a2a_endpoints(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        callback_blob TEXT NOT NULL,
        callback_origin TEXT NOT NULL,
        auth_scheme TEXT,
        auth_suffix TEXT NOT NULL DEFAULT '',
        last_state TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(task_id, id)
      );

      CREATE TABLE IF NOT EXISTS a2a_push_deliveries (
        id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL REFERENCES a2a_push_configs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES a2a_tasks(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        event_kind TEXT NOT NULL,
        task_state TEXT NOT NULL,
        payload_blob TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        delivered_at TEXT,
        UNIQUE(config_id, event_kind, task_state)
      );

      CREATE TABLE IF NOT EXISTS a2a_remotes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        agent_card_url TEXT NOT NULL,
        interface_url TEXT NOT NULL,
        protocol_version TEXT NOT NULL DEFAULT '1.0',
        tenant TEXT,
        skill_id TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        input_modes_json TEXT NOT NULL DEFAULT '["text/plain"]',
        output_modes_json TEXT NOT NULL DEFAULT '["text/plain"]',
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        card_sha256 TEXT NOT NULL,
        auth_mode TEXT NOT NULL,
        auth_blob TEXT NOT NULL,
        auth_suffix TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        allow_file_artifacts INTEGER NOT NULL DEFAULT 0,
        max_response_bytes INTEGER NOT NULL DEFAULT 1048576,
        created_by TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, agent_card_url, skill_id)
      );

      CREATE TABLE IF NOT EXISTS a2a_outbound_tasks (
        id TEXT PRIMARY KEY,
        remote_id TEXT NOT NULL REFERENCES a2a_remotes(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        remote_task_id TEXT,
        context_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        state TEXT NOT NULL,
        request_sha256 TEXT NOT NULL,
        request_blob TEXT NOT NULL,
        response_blob TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        actor_display TEXT NOT NULL,
        delegated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(remote_id, client_message_id)
      );

      CREATE TABLE IF NOT EXISTS model_benchmarks (
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        samples INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        model_duration_ms INTEGER NOT NULL DEFAULT 0,
        ewma_tokens_per_second REAL NOT NULL DEFAULT 0,
        ewma_joules_per_1k_tokens REAL,
        last_observed_at TEXT NOT NULL,
        PRIMARY KEY(node_id, model)
      );

      CREATE TABLE IF NOT EXISTS knowledge_collections (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        embedding_model TEXT NOT NULL,
        chunk_size INTEGER NOT NULL DEFAULT 1200,
        chunk_overlap INTEGER NOT NULL DEFAULT 160,
        top_k INTEGER NOT NULL DEFAULT 6,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, name)
      );

      CREATE TABLE IF NOT EXISTS knowledge_documents (
        id TEXT PRIMARY KEY,
        collection_id TEXT NOT NULL REFERENCES knowledge_collections(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        source_uri TEXT NOT NULL DEFAULT '',
        media_type TEXT NOT NULL DEFAULT 'text/plain',
        content_sha256 TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        embedded_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(collection_id, name)
      );

      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id TEXT PRIMARY KEY,
        collection_id TEXT NOT NULL REFERENCES knowledge_collections(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        char_start INTEGER NOT NULL,
        char_end INTEGER NOT NULL,
        embedding_model TEXT,
        embedding_json TEXT,
        embedding_dimensions INTEGER,
        embedded_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(document_id, ordinal)
      );

      CREATE TABLE IF NOT EXISTS knowledge_embedding_jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        collection_id TEXT NOT NULL REFERENCES knowledge_collections(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL UNIQUE REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending',
        node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
        lease_id TEXT UNIQUE,
        lease_expires_at TEXT,
        failures INTEGER NOT NULL DEFAULT 0,
        max_failures INTEGER NOT NULL DEFAULT 3,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_retrievals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        query_sha256 TEXT NOT NULL,
        queries_json TEXT NOT NULL,
        hits_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      ${DATA_POLICY_SCHEMA}
      ${MODEL_SCHEMA}
      ${REPORT_PILOT_SCHEMA}
      ${PRODUCT_USAGE_LEDGER}
      ${REPORT_MEMORY_SCHEMA}

      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        expires_at TEXT,
        explicitly_saved INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prompt_registry (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        name TEXT NOT NULL COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        active_version INTEGER NOT NULL DEFAULT 1,
        active_model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, name),
        UNIQUE(project_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS prompt_versions (
        prompt_id TEXT NOT NULL REFERENCES prompt_registry(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        change_note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL,
        PRIMARY KEY(prompt_id, version),
        UNIQUE(prompt_id, content_sha256)
      );

      CREATE TABLE IF NOT EXISTS eval_datasets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        current_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, name)
      );

      CREATE TABLE IF NOT EXISTS eval_dataset_versions (
        dataset_id TEXT NOT NULL REFERENCES eval_datasets(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        change_note TEXT NOT NULL DEFAULT '',
        rubric_json TEXT NOT NULL DEFAULT '[]',
        knowledge_snapshot_json TEXT NOT NULL DEFAULT '{}',
        content_sha256 TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL,
        PRIMARY KEY(dataset_id, version)
      );

      CREATE TABLE IF NOT EXISTS eval_examples (
        id TEXT PRIMARY KEY,
        dataset_id TEXT NOT NULL,
        dataset_version INTEGER NOT NULL,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        input TEXT NOT NULL,
        reference_output TEXT NOT NULL DEFAULT '',
        required_terms_json TEXT NOT NULL DEFAULT '[]',
        forbidden_terms_json TEXT NOT NULL DEFAULT '[]',
        knowledge_collection_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY(dataset_id, dataset_version)
          REFERENCES eval_dataset_versions(dataset_id, version) ON DELETE CASCADE,
        UNIQUE(dataset_id, dataset_version, position)
      );

      CREATE TABLE IF NOT EXISTS eval_experiments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        dataset_id TEXT NOT NULL REFERENCES eval_datasets(id),
        dataset_version INTEGER NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        prompt_id TEXT NOT NULL REFERENCES prompt_registry(id),
        prompt_version INTEGER NOT NULL,
        model TEXT,
        min_quality_score REAL NOT NULL DEFAULT 80,
        knowledge_snapshot_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'queued',
        created_by TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        FOREIGN KEY(dataset_id, dataset_version)
          REFERENCES eval_dataset_versions(dataset_id, version),
        FOREIGN KEY(prompt_id, prompt_version)
          REFERENCES prompt_versions(prompt_id, version)
      );

      CREATE TABLE IF NOT EXISTS eval_experiment_items (
        id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL REFERENCES eval_experiments(id) ON DELETE CASCADE,
        example_id TEXT NOT NULL REFERENCES eval_examples(id),
        run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
        judge_run_id TEXT UNIQUE REFERENCES runs(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        deterministic_score REAL,
        deterministic_details_json TEXT NOT NULL DEFAULT '[]',
        judge_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(experiment_id, example_id)
      );

      CREATE TABLE IF NOT EXISTS eval_reviews (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES eval_experiment_items(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        model TEXT,
        scores_json TEXT NOT NULL DEFAULT '{}',
        overall_score REAL NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        raw_output_sha256 TEXT,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_stages_status_position ON stages(status, position);
      CREATE INDEX IF NOT EXISTS idx_stages_node_status ON stages(node_id, status);
      CREATE INDEX IF NOT EXISTS idx_events_run_created ON events(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_artifacts_run_created ON artifacts(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_processes_updated ON processes(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_process_instances_status_created ON process_instances(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_process_instances_process_created ON process_instances(process_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_process_tokens_instance_status ON process_tokens(instance_id, status);
      CREATE INDEX IF NOT EXISTS idx_process_signals_lookup ON process_signal_waits(project_id, process_id, signal_name, status);
      CREATE INDEX IF NOT EXISTS idx_process_compensations_instance ON process_compensations(instance_id, status, sequence DESC);
      CREATE INDEX IF NOT EXISTS idx_process_webhooks_project ON process_webhooks(project_id, process_id, enabled);
      CREATE INDEX IF NOT EXISTS idx_mcp_servers_project ON mcp_servers(project_id, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mcp_calls_project_created ON mcp_tool_calls(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mcp_calls_lease_status ON mcp_tool_calls(lease_id, status);
      CREATE INDEX IF NOT EXISTS idx_mcp_calls_approval ON mcp_tool_calls(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_mcp_call_approvals_call ON mcp_tool_call_approvals(call_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_mcp_policy_versions_project ON mcp_policy_versions(project_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_a2a_endpoints_project ON a2a_endpoints(project_id, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_a2a_tasks_endpoint_updated ON a2a_tasks(endpoint_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_a2a_tasks_project_updated ON a2a_tasks(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_a2a_tasks_context ON a2a_tasks(endpoint_id, context_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_a2a_push_configs_task ON a2a_push_configs(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_a2a_push_deliveries_due ON a2a_push_deliveries(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_a2a_remotes_project ON a2a_remotes(project_id, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_a2a_outbound_project ON a2a_outbound_tasks(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_a2a_outbound_remote ON a2a_outbound_tasks(remote_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_model_benchmarks_model ON model_benchmarks(model, last_observed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_collections_project ON knowledge_collections(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_documents_collection ON knowledge_documents(collection_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_collection ON knowledge_chunks(collection_id, embedded_at);
      CREATE INDEX IF NOT EXISTS idx_knowledge_jobs_status ON knowledge_embedding_jobs(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_knowledge_retrievals_run ON knowledge_retrievals(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_project_expiry ON memory_entries(project_id, expires_at, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_prompts_project_updated ON prompt_registry(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_prompt_versions_prompt ON prompt_versions(prompt_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_datasets_project_updated ON eval_datasets(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_examples_version ON eval_examples(dataset_id, dataset_version, position);
      CREATE INDEX IF NOT EXISTS idx_eval_experiments_project_created ON eval_experiments(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_items_experiment ON eval_experiment_items(experiment_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_eval_reviews_item_created ON eval_reviews(item_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_reviews_judge_run
        ON eval_reviews(run_id) WHERE run_id IS NOT NULL;

      INSERT INTO settings(key, value, updated_at)
      VALUES ('scheduler_mode', 'sequential', CURRENT_TIMESTAMP) ON CONFLICT(key) DO NOTHING;
      INSERT INTO settings(key, value, updated_at)
      VALUES ('global_max_concurrency', '1', CURRENT_TIMESTAMP) ON CONFLICT(key) DO NOTHING;
      INSERT INTO settings(key, value, updated_at)
      VALUES ('model_router_policy', '${JSON.stringify(DEFAULT_MODEL_ROUTER_POLICY)}', CURRENT_TIMESTAMP) ON CONFLICT(key) DO NOTHING;
      INSERT INTO settings(key, value, updated_at)
      VALUES ('mcp_emergency_deny', '{"enabled":false,"reason":"","actor":null,"changedAt":null,"pendingCallsDenied":0}', CURRENT_TIMESTAMP) ON CONFLICT(key) DO NOTHING;
    `);

    const receiptColumns = this.db.prepare("PRAGMA table_info(report_pilot_runs)").all() as Row[];
    if (!receiptColumns.some(column => column.name === "submission_id")) {
      this.db.exec("ALTER TABLE report_pilot_runs ADD COLUMN submission_id TEXT;");
    }
    const nodeColumns = this.db.prepare("PRAGMA table_info(nodes)").all() as Row[];
    if (!nodeColumns.some((column) => column.name === "model_profiles_json")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN model_profiles_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!nodeColumns.some((column) => column.name === "vram_mb")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN vram_mb INTEGER NOT NULL DEFAULT 0;");
    }
    if (!nodeColumns.some((column) => column.name === "agent_runtimes_json")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN agent_runtimes_json TEXT NOT NULL DEFAULT '[\"single\"]';");
    }
    if (!nodeColumns.some((column) => column.name === "agent_runtime_profiles_json")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN agent_runtime_profiles_json TEXT NOT NULL DEFAULT '[\"tool_loop_v1\"]';");
    }
    if (!nodeColumns.some((column) => column.name === "embedding_models_json")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN embedding_models_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!nodeColumns.some((column) => column.name === "trust_kind")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN trust_kind TEXT NOT NULL DEFAULT 'shared_token';");
    }
    if (!nodeColumns.some((column) => column.name === "attestation_provider")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN attestation_provider TEXT;");
    }
    if (!nodeColumns.some((column) => column.name === "attestation_key_id")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN attestation_key_id TEXT;");
    }
    if (!nodeColumns.some((column) => column.name === "attestation_application_id")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN attestation_application_id TEXT;");
    }
    if (!nodeColumns.some((column) => column.name === "attestation_claims_json")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN attestation_claims_json TEXT NOT NULL DEFAULT '{}';");
    }
    if (!nodeColumns.some((column) => column.name === "attested_at")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN attested_at TEXT;");
    }
    if (!nodeColumns.some((column) => column.name === "credential_state")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN credential_state TEXT NOT NULL DEFAULT 'active';");
    }
    if (!nodeColumns.some((column) => column.name === "wipe_generation")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN wipe_generation INTEGER NOT NULL DEFAULT 0;");
    }
    if (!nodeColumns.some((column) => column.name === "wipe_requested_at")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN wipe_requested_at TEXT;");
    }
    if (!nodeColumns.some((column) => column.name === "wipe_reason")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN wipe_reason TEXT;");
    }
    if (!nodeColumns.some((column) => column.name === "wipe_acknowledged_at")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN wipe_acknowledged_at TEXT;");
    }
    if (!nodeColumns.some((column) => column.name === "revoked_at")) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN revoked_at TEXT;");
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_attestation_key
      ON nodes(attestation_provider, attestation_key_id)
      WHERE attestation_provider IS NOT NULL AND attestation_key_id IS NOT NULL
    `);
    const agentColumns = this.db.prepare("PRAGMA table_info(agents)").all() as Row[];
    if (!agentColumns.some((column) => column.name === "is_builtin")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN is_builtin INTEGER NOT NULL DEFAULT 0;");
    }
    if (!agentColumns.some((column) => column.name === "project_id")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';");
    }
    if (!agentColumns.some((column) => column.name === "runtime")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN runtime TEXT NOT NULL DEFAULT 'single';");
    }
    if (!agentColumns.some((column) => column.name === "runtime_config_json")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN runtime_config_json TEXT NOT NULL DEFAULT '{\"profile\":\"tool_loop_v1\",\"maxIterations\":6}';");
    }
    const stageColumns = this.db.prepare("PRAGMA table_info(stages)").all() as Row[];
    if (!stageColumns.some((column) => column.name === "process_node_id")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN process_node_id TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "process_token_id")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN process_token_id TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "stage_kind")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN stage_kind TEXT NOT NULL DEFAULT 'agent';");
    }
    if (!stageColumns.some((column) => column.name === "stage_input")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN stage_input TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "activity_json")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN activity_json TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "idempotency_key")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN idempotency_key TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "available_at")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN available_at TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "agent_snapshot_json")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN agent_snapshot_json TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "lease_traceparent")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN lease_traceparent TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "mcp_lease_json")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN mcp_lease_json TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "worker_snapshot_json")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN worker_snapshot_json TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "routing_json")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN routing_json TEXT;");
    }
    if (!stageColumns.some((column) => column.name === "metrics_json")) {
      this.db.exec("ALTER TABLE stages ADD COLUMN metrics_json TEXT NOT NULL DEFAULT '{}';");
    }
    const eventColumns = this.db.prepare("PRAGMA table_info(events)").all() as Row[];
    if (!eventColumns.some((column) => column.name === "project_id")) {
      this.db.exec("ALTER TABLE events ADD COLUMN project_id TEXT NOT NULL DEFAULT 'global';");
      this.db.exec(`
        UPDATE events SET project_id = COALESCE(
          (SELECT project_id FROM runs WHERE runs.id = events.run_id),
          'global'
        )
      `);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_approval_decisions_project ON events(project_id, id DESC)
      WHERE type = 'approval.decision.recorded';
    `);
    const runColumns = this.db.prepare("PRAGMA table_info(runs)").all() as Row[];
    if (!runColumns.some((column) => column.name === "result_destination")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN result_destination TEXT NOT NULL DEFAULT 'history';");
    }
    if (!runColumns.some((column) => column.name === "artifact_path")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN artifact_path TEXT NOT NULL DEFAULT '';");
    }
    if (!runColumns.some((column) => column.name === "project_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';");
    }
    if (!runColumns.some((column) => column.name === "trace_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN trace_id TEXT NOT NULL DEFAULT '';");
    }
    if (!runColumns.some((column) => column.name === "root_span_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN root_span_id TEXT NOT NULL DEFAULT '';");
    }
    if (!runColumns.some((column) => column.name === "replay_of_run_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN replay_of_run_id TEXT;");
    }
    if (!runColumns.some((column) => column.name === "evaluation_group_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN evaluation_group_id TEXT;");
    }
    if (!runColumns.some((column) => column.name === "variant_name")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN variant_name TEXT NOT NULL DEFAULT '';");
    }
    if (!runColumns.some((column) => column.name === "knowledge_collection_ids_json")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN knowledge_collection_ids_json TEXT NOT NULL DEFAULT '[]';");
    }
    const knowledgeDocumentColumns = this.db.prepare("PRAGMA table_info(knowledge_documents)").all() as Array<{ name: string }>;
    if (!knowledgeDocumentColumns.some((column) => column.name === "content")) {
      this.db.exec("ALTER TABLE knowledge_documents ADD COLUMN content TEXT NOT NULL DEFAULT '';");
    }
    for (const [name, definition] of [
      ["original_base64", "TEXT"], ["original_sha256", "TEXT"],
      ["pages_json", "TEXT NOT NULL DEFAULT '[]'"], ["parse_error", "TEXT"],
      ["extraction_state", "TEXT NOT NULL DEFAULT 'legacy_unknown'"], ["extraction_report_json", "TEXT"],
      ["extraction_review_json", "TEXT"], ["extraction_revision", "TEXT"],
    ]) {
      if (!knowledgeDocumentColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE knowledge_documents ADD COLUMN ${name} ${definition};`);
      }
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_knowledge_documents_original_file
      ON knowledge_documents(collection_id, original_sha256) WHERE original_sha256 IS NOT NULL;`);
    // Older file ingests have no coverage/review evidence. Invalidate embedding
    // leases but preserve extracted text/chunks and historical citation snapshots.
    this.db.exec(`DELETE FROM knowledge_embedding_jobs WHERE document_id IN (
      SELECT id FROM knowledge_documents WHERE original_sha256 IS NOT NULL AND extraction_state = 'legacy_unknown'
    );
    UPDATE knowledge_documents SET status = 'review_required', error = 'История извлечения неизвестна. Переиндексируйте файл и проверьте текст перед использованием.'
      WHERE original_sha256 IS NOT NULL AND extraction_state = 'legacy_unknown';`);
    const knowledgeChunkColumns = this.db.prepare("PRAGMA table_info(knowledge_chunks)").all() as Array<{ name: string }>;
    if (!knowledgeChunkColumns.some((column) => column.name === "page_number")) {
      this.db.exec("ALTER TABLE knowledge_chunks ADD COLUMN page_number INTEGER;");
    }
    const processColumns = this.db.prepare("PRAGMA table_info(processes)").all() as Row[];
    if (!processColumns.some((column) => column.name === "project_id")) {
      this.db.exec("ALTER TABLE processes ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';");
    }
    if (!processColumns.some((column) => column.name === "is_template")) {
      this.db.exec("ALTER TABLE processes ADD COLUMN is_template INTEGER NOT NULL DEFAULT 0;");
    }
    const credentialColumns = this.db.prepare("PRAGMA table_info(credentials)").all() as Row[];
    if (!credentialColumns.some((column) => column.name === "project_id")) {
      this.db.exec("ALTER TABLE credentials ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';");
    }
    if (!credentialColumns.some((column) => column.name === "scope_json")) {
      this.db.exec(`ALTER TABLE credentials ADD COLUMN scope_json TEXT NOT NULL DEFAULT '{"kind":"project","serverNamespaces":[],"toolPatterns":[],"risks":["read","write","destructive","unknown"],"allowCatalog":true,"expiresAt":null}';`);
    }
    const mcpServerColumns = this.db.prepare("PRAGMA table_info(mcp_servers)").all() as Row[];
    if (!mcpServerColumns.some((column) => column.name === "transport")) {
      this.db.exec("ALTER TABLE mcp_servers ADD COLUMN transport TEXT NOT NULL DEFAULT 'http';");
    }
    if (!mcpServerColumns.some((column) => column.name === "sandbox_blob")) {
      this.db.exec("ALTER TABLE mcp_servers ADD COLUMN sandbox_blob TEXT;");
    }
    if (!mcpServerColumns.some((column) => column.name === "sandbox_summary_json")) {
      this.db.exec("ALTER TABLE mcp_servers ADD COLUMN sandbox_summary_json TEXT;");
    }
    const mcpCallColumns = this.db.prepare("PRAGMA table_info(mcp_tool_calls)").all() as Row[];
    if (!mcpCallColumns.some((column) => column.name === "risk_tier")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN risk_tier TEXT NOT NULL DEFAULT 'high';");
      this.db.exec("UPDATE mcp_tool_calls SET risk_tier = CASE risk WHEN 'read' THEN 'low' WHEN 'write' THEN 'elevated' WHEN 'destructive' THEN 'critical' ELSE 'high' END;");
    }
    if (!mcpCallColumns.some((column) => column.name === "legacy_policy")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN legacy_policy TEXT NOT NULL DEFAULT 'approval';");
      this.db.exec("UPDATE mcp_tool_calls SET legacy_policy = policy;");
    }
    if (!mcpCallColumns.some((column) => column.name === "required_approvals")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN required_approvals INTEGER NOT NULL DEFAULT 1;");
      this.db.exec("UPDATE mcp_tool_calls SET required_approvals = CASE WHEN risk = 'destructive' THEN 2 WHEN policy = 'approval' THEN 1 ELSE 0 END;");
    }
    if (!mcpCallColumns.some((column) => column.name === "policy_version")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 0;");
    }
    if (!mcpCallColumns.some((column) => column.name === "policy_sha256")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN policy_sha256 TEXT NOT NULL DEFAULT '';");
    }
    if (!mcpCallColumns.some((column) => column.name === "policy_rule_id")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN policy_rule_id TEXT;");
    }
    if (!mcpCallColumns.some((column) => column.name === "policy_reason")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN policy_reason TEXT NOT NULL DEFAULT '';");
    }
    if (!mcpCallColumns.some((column) => column.name === "preview_diff_json")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN preview_diff_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!mcpCallColumns.some((column) => column.name === "transport")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN transport TEXT NOT NULL DEFAULT 'http';");
    }
    if (!mcpCallColumns.some((column) => column.name === "sandbox_profile_sha256")) {
      this.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN sandbox_profile_sha256 TEXT;");
    }
    const a2aEndpointColumns = this.db.prepare("PRAGMA table_info(a2a_endpoints)").all() as Row[];
    if (!a2aEndpointColumns.some((column) => column.name === "output_modes_json")) {
      this.db.exec("ALTER TABLE a2a_endpoints ADD COLUMN output_modes_json TEXT NOT NULL DEFAULT '[\"text/plain\"]';");
    }
    if (!a2aEndpointColumns.some((column) => column.name === "streaming_enabled")) {
      this.db.exec("ALTER TABLE a2a_endpoints ADD COLUMN streaming_enabled INTEGER NOT NULL DEFAULT 0;");
    }
    if (!a2aEndpointColumns.some((column) => column.name === "push_notifications_enabled")) {
      this.db.exec("ALTER TABLE a2a_endpoints ADD COLUMN push_notifications_enabled INTEGER NOT NULL DEFAULT 0;");
    }
    if (!a2aEndpointColumns.some((column) => column.name === "file_artifacts_enabled")) {
      this.db.exec("ALTER TABLE a2a_endpoints ADD COLUMN file_artifacts_enabled INTEGER NOT NULL DEFAULT 0;");
    }
    if (!a2aEndpointColumns.some((column) => column.name === "max_file_bytes")) {
      this.db.exec("ALTER TABLE a2a_endpoints ADD COLUMN max_file_bytes INTEGER NOT NULL DEFAULT 512000;");
    }
    if (!a2aEndpointColumns.some((column) => column.name === "max_files")) {
      this.db.exec("ALTER TABLE a2a_endpoints ADD COLUMN max_files INTEGER NOT NULL DEFAULT 4;");
    }
    this.db.exec("UPDATE a2a_push_deliveries SET status = 'pending' WHERE status = 'delivering';");
    const scheduledReceiptColumns = this.db.prepare("PRAGMA table_info(process_scheduled_start_receipts)").all() as Row[];
    if (!scheduledReceiptColumns.some(column => column.name === "cancel_requested_at")) {
      this.db.exec("ALTER TABLE process_scheduled_start_receipts ADD COLUMN cancel_requested_at TEXT;");
    }
    const processInstanceColumns = this.db.prepare("PRAGMA table_info(process_instances)").all() as Row[];
    if (!processInstanceColumns.some(column => column.name === "sanitization_files_json")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN sanitization_files_json TEXT;");
    }
    if (!processInstanceColumns.some((column) => column.name === "runtime")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN runtime TEXT NOT NULL DEFAULT 'database';");
    }
    if (!processInstanceColumns.some((column) => column.name === "workflow_id")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN workflow_id TEXT;");
    }
    if (!processInstanceColumns.some((column) => column.name === "workflow_start_owner")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN workflow_start_owner TEXT NOT NULL DEFAULT 'coordinator' CHECK(workflow_start_owner IN ('coordinator', 'temporal_parent'));");
      const receiptInstanceId = this.stateStoreDriver === "postgresql"
        ? "(receipt.response_json::jsonb ->> 'instanceId')"
        : "json_extract(receipt.response_json, '$.instanceId')";
      // Schema 28 receipts prove which existing instances belong to a scheduled
      // parent. Check the project as well as the global instance ID on backfill.
      this.db.exec(`UPDATE process_instances SET workflow_start_owner = 'temporal_parent'
        WHERE runtime = 'temporal' AND EXISTS (
          SELECT 1 FROM process_scheduled_start_receipts receipt
          JOIN runs r ON r.project_id = receipt.project_id
          WHERE r.id = process_instances.run_id AND ${receiptInstanceId} = process_instances.id
        )`);
    }
    if (!processInstanceColumns.some((column) => column.name === "replay_of_instance_id")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN replay_of_instance_id TEXT;");
    }
    if (!processInstanceColumns.some((column) => column.name === "replay_mode")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN replay_mode TEXT NOT NULL DEFAULT 'live';");
    }
    if (!processInstanceColumns.some((column) => column.name === "terminal_status_after_compensation")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN terminal_status_after_compensation TEXT;");
    }
    if (!processInstanceColumns.some((column) => column.name === "compensation_error")) {
      this.db.exec("ALTER TABLE process_instances ADD COLUMN compensation_error TEXT;");
    }
    const timestamp = nowIso();
    this.db.prepare("INSERT INTO projects(id, name, created_at, updated_at) VALUES ('default', 'Основной проект', ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(timestamp, timestamp);
    this.db.exec("UPDATE agents SET is_builtin = 1 WHERE is_builtin <> 1 AND id IN ('collector', 'analyst', 'editor');");
    this.db.exec("UPDATE agents SET project_id = '__system__' WHERE project_id <> '__system__' AND (is_builtin = 1 OR id = '__agat_system__');");
    const runsWithoutTrace = this.db.prepare("SELECT id FROM runs WHERE trace_id = '' OR root_span_id = ''").all() as Row[];
    const updateRunTrace = this.db.prepare("UPDATE runs SET trace_id = ?, root_span_id = ? WHERE id = ?");
    for (const run of runsWithoutTrace) {
      updateRunTrace.run(
        randomUUID().replaceAll("-", ""),
        randomUUID().replaceAll("-", "").slice(0, 16),
        String(run.id),
      );
    }
    const stagesWithoutSnapshot = this.db.prepare(`
      SELECT s.id AS stage_id, s.created_at AS stage_created_at, a.*
      FROM stages s JOIN agents a ON a.id = s.agent_id
      WHERE s.agent_snapshot_json IS NULL OR s.agent_snapshot_json = ''
    `).all() as Row[];
    const updateStageSnapshot = this.db.prepare("UPDATE stages SET agent_snapshot_json = ? WHERE id = ?");
    for (const stage of stagesWithoutSnapshot) {
      const snapshot = agentSnapshot(
        stage,
        "migration_backfill",
        typeof stage.stage_created_at === "string" ? stage.stage_created_at : timestamp,
      );
      updateStageSnapshot.run(JSON.stringify(snapshot), String(stage.stage_id));
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_runs_evaluation_group ON runs(evaluation_group_id, created_at);");
    const instancesWithoutToken = this.db.prepare(`
      SELECT pi.id, pi.current_node_id, pi.last_output, pi.status, pi.created_at, pi.updated_at
      FROM process_instances pi
      WHERE NOT EXISTS (SELECT 1 FROM process_tokens pt WHERE pt.instance_id = pi.id)
    `).all() as Row[];
    const insertLegacyToken = this.db.prepare(`
      INSERT INTO process_tokens(
        id, instance_id, parent_token_id, fork_node_id, branch_edge_id,
        current_node_id, last_output, status, created_at, updated_at
      ) VALUES (?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)
    `);
    for (const instance of instancesWithoutToken) {
      const tokenId = randomUUID();
      insertLegacyToken.run(
        String(tokenId),
        String(instance.id),
        instance.current_node_id == null ? null : String(instance.current_node_id),
        instance.last_output == null ? null : String(instance.last_output),
        ["completed", "failed", "cancelled"].includes(String(instance.status)) ? "completed" : "active",
        String(instance.created_at),
        String(instance.updated_at),
      );
      this.db.prepare("UPDATE stages SET process_token_id = ? WHERE run_id = (SELECT run_id FROM process_instances WHERE id = ?) AND process_token_id IS NULL")
        .run(tokenId, String(instance.id));
    }
    this.db.exec("PRAGMA user_version = 19;");
  }

  private migrateFleetHa(): void {
    migrateProjectNames(this.db);
    const projectColumns = this.db.prepare("PRAGMA table_info(projects)").all() as Row[];
    if (!projectColumns.some((column) => column.name === "home_region")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN home_region TEXT NOT NULL DEFAULT 'local';");
    }
    if (!projectColumns.some((column) => column.name === "allowed_regions_json")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN allowed_regions_json TEXT NOT NULL DEFAULT '[\"local\"]';");
    }
    if (!projectColumns.some((column) => column.name === "residency_domain")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN residency_domain TEXT NOT NULL DEFAULT 'local';");
    }
    if (!projectColumns.some((column) => column.name === "queue_name")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN queue_name TEXT NOT NULL DEFAULT 'default';");
    }
    if (!projectColumns.some((column) => column.name === "max_queued_tasks")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN max_queued_tasks INTEGER NOT NULL DEFAULT 1000;");
    }
    if (!projectColumns.some((column) => column.name === "max_running_tasks")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN max_running_tasks INTEGER NOT NULL DEFAULT 8;");
    }
    if (!projectColumns.some((column) => column.name === "fleet_revision")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN fleet_revision INTEGER NOT NULL DEFAULT 1;");
    }

    const runColumns = this.db.prepare("PRAGMA table_info(runs)").all() as Row[];
    if (!runColumns.some((column) => column.name === "queue_name")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN queue_name TEXT NOT NULL DEFAULT 'default';");
    }
    if (!runColumns.some((column) => column.name === "region")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN region TEXT NOT NULL DEFAULT 'local';");
    }
    if (!runColumns.some((column) => column.name === "residency_domain")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN residency_domain TEXT NOT NULL DEFAULT 'local';");
    }

    const nodeColumns = this.db.prepare("PRAGMA table_info(nodes)").all() as Row[];
    const nodeAdditions = [
      ["region", "TEXT NOT NULL DEFAULT 'local'"],
      ["residency_domain", "TEXT NOT NULL DEFAULT 'local'"],
      ["release_id", "TEXT"],
      ["release_digest", "TEXT"],
      ["release_key_id", "TEXT"],
      ["release_signature", "TEXT"],
      ["release_verified", "INTEGER NOT NULL DEFAULT 0"],
      ["rollout_ring", "TEXT NOT NULL DEFAULT 'stable'"],
      ["runtime_attestation_provider", "TEXT"],
      ["runtime_attestation_key_id", "TEXT"],
      ["runtime_workload_identity", "TEXT"],
      ["runtime_attestation_claims_json", "TEXT NOT NULL DEFAULT '{}'"],
      ["runtime_attested_at", "TEXT"],
      ["runtime_attestation_expires_at", "TEXT"],
      ["runtime_provenance_sha256", "TEXT"],
      ["runtime_attestation_verified", "INTEGER NOT NULL DEFAULT 0"],
    ] as const;
    for (const [name, definition] of nodeAdditions) {
      if (!nodeColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${definition};`);
      }
    }

    const artifactColumns = this.db.prepare("PRAGMA table_info(artifacts)").all() as Row[];
    const artifactAdditions = [
      ["content_blob", "BLOB"],
      ["storage_backend", "TEXT NOT NULL DEFAULT 'filesystem'"],
      ["storage_state", "TEXT NOT NULL DEFAULT 'ready'"],
      ["object_bucket", "TEXT"],
      ["object_key", "TEXT"],
      ["object_version_id", "TEXT"],
      ["retention_until", "TEXT"],
      ["legal_hold", "INTEGER NOT NULL DEFAULT 0"],
      ["deleted_at", "TEXT"],
      ["last_storage_error", "TEXT"],
      ["project_id", "TEXT"],
      ["rendering_json", "TEXT"],
      ["source_artifact_id", "TEXT REFERENCES artifacts(id) ON DELETE CASCADE"],
      ["export_key", "TEXT"],
    ] as const;
    for (const [name, definition] of artifactAdditions) {
      if (!artifactColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE artifacts ADD COLUMN ${name} ${definition};`);
      }
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_export_key ON artifacts(export_key) WHERE export_key IS NOT NULL;");
    if (this.stateStoreDriver === "postgresql") {
      this.db.exec("UPDATE artifacts SET storage_backend = 'postgresql' WHERE storage_backend = 'filesystem' AND content_blob IS NOT NULL;");
    }
    this.db.exec(`
      UPDATE artifacts SET project_id = (
        SELECT runs.project_id FROM runs WHERE runs.id = artifacts.run_id
      ) WHERE project_id IS NULL;
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS coordinator_replicas (
        instance_id TEXT PRIMARY KEY,
        region TEXT NOT NULL,
        residency_domain TEXT NOT NULL,
        state_store_driver TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS worker_releases (
        id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        artifact_digest TEXT NOT NULL UNIQUE,
        manifest_json TEXT NOT NULL,
        manifest_sha256 TEXT NOT NULL UNIQUE,
        key_id TEXT NOT NULL,
        signature TEXT NOT NULL,
        provenance_json TEXT,
        provenance_sha256 TEXT,
        provenance_key_id TEXT,
        provenance_signature TEXT,
        provenance_verified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS worker_runtime_attestation_challenges (
        id TEXT PRIMARY KEY,
        challenge_hash TEXT NOT NULL UNIQUE,
        node_name TEXT NOT NULL,
        platform TEXT NOT NULL,
        architecture TEXT NOT NULL,
        region TEXT NOT NULL,
        residency_domain TEXT NOT NULL,
        release_id TEXT NOT NULL REFERENCES worker_releases(id),
        release_digest TEXT NOT NULL,
        provenance_sha256 TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'issued',
        failure_reason TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        consumed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS worker_rollouts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        release_id TEXT NOT NULL REFERENCES worker_releases(id),
        fallback_release_id TEXT REFERENCES worker_releases(id),
        region TEXT NOT NULL,
        ring TEXT NOT NULL,
        percentage INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, region, ring)
      );

      CREATE TABLE IF NOT EXISTS audit_export_outbox (
        event_id BIGINT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TEXT NOT NULL,
        locked_by TEXT,
        lock_expires_at TEXT,
        last_error TEXT,
        last_failure_code TEXT,
        last_response_sha256 TEXT,
        delivered_at TEXT,
        dead_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_export_dead_letters (
        event_id BIGINT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        reason_code TEXT NOT NULL,
        error_sha256 TEXT,
        response_sha256 TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        first_dead_at TEXT NOT NULL,
        last_dead_at TEXT NOT NULL,
        retained_until TEXT NOT NULL,
        replay_count INTEGER NOT NULL DEFAULT 0,
        last_replayed_at TEXT,
        last_replayed_by TEXT,
        resolved_at TEXT,
        resolved_by TEXT,
        resolution_reason_sha256 TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_export_retention_state (
        id TEXT PRIMARY KEY,
        delivered_retention_days INTEGER NOT NULL,
        dlq_retention_days INTEGER NOT NULL,
        last_run_at TEXT,
        delivered_purged INTEGER NOT NULL DEFAULT 0,
        dead_letters_purged INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifact_storage_outbox (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        artifact_id TEXT,
        project_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        object_bucket TEXT NOT NULL,
        object_key TEXT NOT NULL,
        object_version_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TEXT NOT NULL,
        locked_by TEXT,
        lock_expires_at TEXT,
        last_error TEXT,
        delivered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_runs_project_queue_status
        ON runs(project_id, region, queue_name, status, priority, created_at);
      CREATE INDEX IF NOT EXISTS idx_stages_claimable
        ON stages(status, available_at, run_id, position)
        WHERE status = 'queued';
      CREATE INDEX IF NOT EXISTS idx_nodes_region_release
        ON nodes(region, residency_domain, status, release_verified, rollout_ring);
      CREATE INDEX IF NOT EXISTS idx_rollouts_project_region
        ON worker_rollouts(project_id, region, status, ring);
      CREATE INDEX IF NOT EXISTS idx_audit_outbox_delivery
        ON audit_export_outbox(status, available_at, event_id);
      CREATE INDEX IF NOT EXISTS idx_worker_runtime_challenges_expiry
        ON worker_runtime_attestation_challenges(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_audit_dead_letters_status
        ON audit_export_dead_letters(status, retained_until, event_id);
      CREATE INDEX IF NOT EXISTS idx_artifact_storage_outbox_delivery
        ON artifact_storage_outbox(status, available_at, created_at);
      CREATE INDEX IF NOT EXISTS idx_artifacts_storage_lifecycle
        ON artifacts(storage_backend, storage_state, legal_hold, retention_until);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_object_identity
        ON artifacts(object_bucket, object_key)
        WHERE object_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_name_ci ON projects(LOWER(name));
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_project_name_ci
        ON agents(project_id, LOWER(name)) WHERE is_builtin = 0;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_processes_project_name_ci ON processes(project_id, LOWER(name));
      CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_project_name_ci ON credentials(project_id, LOWER(name));
    `);
    const rolloutColumns = this.db.prepare("PRAGMA table_info(worker_rollouts)").all() as Row[];
    if (!rolloutColumns.some((column) => column.name === "fallback_release_id")) {
      this.db.exec("ALTER TABLE worker_rollouts ADD COLUMN fallback_release_id TEXT REFERENCES worker_releases(id);");
    }
    const releaseColumns = this.db.prepare("PRAGMA table_info(worker_releases)").all() as Row[];
    const releaseAdditions = [
      ["provenance_json", "TEXT"],
      ["provenance_sha256", "TEXT"],
      ["provenance_key_id", "TEXT"],
      ["provenance_signature", "TEXT"],
      ["provenance_verified", "INTEGER NOT NULL DEFAULT 0"],
    ] as const;
    for (const [name, definition] of releaseAdditions) {
      if (!releaseColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE worker_releases ADD COLUMN ${name} ${definition};`);
      }
    }
    const auditOutboxColumns = this.db.prepare("PRAGMA table_info(audit_export_outbox)").all() as Row[];
    const auditOutboxAdditions = [
      ["last_failure_code", "TEXT"],
      ["last_response_sha256", "TEXT"],
      ["dead_at", "TEXT"],
    ] as const;
    for (const [name, definition] of auditOutboxAdditions) {
      if (!auditOutboxColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE audit_export_outbox ADD COLUMN ${name} ${definition};`);
      }
    }
    this.db.prepare(`
      INSERT INTO audit_export_retention_state(
        id, delivered_retention_days, dlq_retention_days, updated_at
      ) VALUES ('current', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        delivered_retention_days = excluded.delivered_retention_days,
        dlq_retention_days = excluded.dlq_retention_days,
        updated_at = excluded.updated_at
    `).run(this.siemDeliveredRetentionDays, this.siemDlqRetentionDays, nowIso());

    const timestamp = nowIso();
    this.db.prepare(`
      UPDATE projects SET home_region = ?, allowed_regions_json = ?, residency_domain = ?, updated_at = ?
      WHERE id = 'default' AND home_region = 'local' AND residency_domain = 'local'
    `).run(this.region, JSON.stringify([this.region]), this.residencyDomain, timestamp);
    this.db.exec(`
      UPDATE runs SET
        queue_name = COALESCE((SELECT p.queue_name FROM projects p WHERE p.id = runs.project_id), queue_name),
        region = COALESCE((SELECT p.home_region FROM projects p WHERE p.id = runs.project_id), region),
        residency_domain = COALESCE((SELECT p.residency_domain FROM projects p WHERE p.id = runs.project_id), residency_domain);
    `);
    this.db.prepare(`
      UPDATE nodes SET region = ?, residency_domain = ?
      WHERE region = 'local' AND residency_domain = 'local'
    `).run(this.region, this.residencyDomain);

    if (this.stateStoreDriver === "postgresql") {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agat_schema_migrations (
          version INTEGER PRIMARY KEY,
          contract_id TEXT NOT NULL,
          manifest_sha256 TEXT NOT NULL,
          admission_status TEXT NOT NULL DEFAULT 'pending',
          admission_report_sha256 TEXT,
          admission_checked_at TEXT,
          applied_at TEXT NOT NULL,
          applied_by TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS agat_dr_canaries (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN (
            'heartbeat', 'failover-before', 'failover-after',
            'restore-before', 'restore-after', 'restore-verified'
          )),
          region TEXT NOT NULL,
          residency_domain TEXT NOT NULL,
          issued_at TEXT NOT NULL,
          payload_sha256 TEXT NOT NULL CHECK(length(payload_sha256) = 64),
          created_by TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agat_dr_canaries_issued
          ON agat_dr_canaries(issued_at, id);

        CREATE TABLE IF NOT EXISTS region_loss_dr_activations (
          id TEXT PRIMARY KEY,
          incident_id TEXT NOT NULL,
          plan_sha256 TEXT NOT NULL UNIQUE CHECK(length(plan_sha256) = 64),
          policy_sha256 TEXT NOT NULL CHECK(length(policy_sha256) = 64),
          evidence_sha256 TEXT NOT NULL CHECK(length(evidence_sha256) = 64),
          source_region TEXT NOT NULL,
          target_region TEXT NOT NULL,
          residency_domain TEXT NOT NULL,
          source_cluster_id TEXT NOT NULL,
          target_cluster_id TEXT NOT NULL,
          source_bucket TEXT NOT NULL,
          target_bucket TEXT NOT NULL,
          write_epoch INTEGER NOT NULL UNIQUE CHECK(write_epoch >= 2),
          recovery_target_at TEXT NOT NULL,
          source_fenced_at TEXT NOT NULL,
          project_snapshot_sha256 TEXT NOT NULL CHECK(length(project_snapshot_sha256) = 64),
          artifact_snapshot_sha256 TEXT NOT NULL CHECK(length(artifact_snapshot_sha256) = 64),
          approvers_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('active', 'superseded')),
          activated_at TEXT NOT NULL,
          activated_by TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_region_loss_dr_single_active
          ON region_loss_dr_activations(status) WHERE status = 'active';

        CREATE TABLE IF NOT EXISTS agat_cell_runtime (
          id TEXT PRIMARY KEY CHECK(id = 'current'),
          active_region TEXT NOT NULL,
          residency_domain TEXT NOT NULL,
          write_epoch INTEGER NOT NULL CHECK(write_epoch >= 1),
          activation_id TEXT REFERENCES region_loss_dr_activations(id),
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL
        );
        CREATE OR REPLACE FUNCTION agat_enqueue_audit_event() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, public AS $$
        BEGIN
          INSERT INTO audit_export_outbox(
            event_id, project_id, status, attempts, available_at, created_at, updated_at
          ) VALUES (NEW.id, NEW.project_id, 'pending', 0, NEW.created_at, NEW.created_at, NEW.created_at)
          ON CONFLICT(event_id) DO NOTHING;
          RETURN NEW;
        END;
        $$;
        DROP TRIGGER IF EXISTS agat_events_audit_outbox ON events;
        CREATE TRIGGER agat_events_audit_outbox
          AFTER INSERT ON events FOR EACH ROW EXECUTE FUNCTION agat_enqueue_audit_event();

        CREATE OR REPLACE FUNCTION agat_enqueue_artifact_delete() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, public AS $$
        BEGIN
          IF OLD.storage_backend = 's3' AND OLD.object_bucket IS NOT NULL AND OLD.object_key IS NOT NULL THEN
            INSERT INTO artifact_storage_outbox(
              id, dedupe_key, artifact_id, project_id, operation,
              object_bucket, object_key, object_version_id,
              status, attempts, available_at, created_at, updated_at
            ) SELECT
              'cascade-delete:' || OLD.id || ':' || COALESCE(OLD.object_version_id, 'current'),
              OLD.id || ':' || COALESCE(OLD.object_version_id, 'current'),
              OLD.id, OLD.project_id, 'delete', OLD.object_bucket, OLD.object_key, OLD.object_version_id,
              'pending', 0, CURRENT_TIMESTAMP::text, CURRENT_TIMESTAMP::text, CURRENT_TIMESTAMP::text
            WHERE OLD.project_id IS NOT NULL
            ON CONFLICT(dedupe_key) DO NOTHING;
          END IF;
          RETURN OLD;
        END;
        $$;
        DROP TRIGGER IF EXISTS agat_artifacts_delete_outbox ON artifacts;
        CREATE TRIGGER agat_artifacts_delete_outbox
          BEFORE DELETE ON artifacts FOR EACH ROW EXECUTE FUNCTION agat_enqueue_artifact_delete();
      `);
      this.db.prepare(`
        INSERT INTO agat_cell_runtime(
          id, active_region, residency_domain, write_epoch, activation_id, updated_at, updated_by
        ) VALUES ('current', ?, ?, 1, NULL, ?, current_user)
        ON CONFLICT(id) DO NOTHING
      `).run(this.region, this.residencyDomain, nowIso());
      this.installPostgresTenantPolicies();
    } else {
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS agat_events_audit_outbox
        AFTER INSERT ON events
        BEGIN
          INSERT INTO audit_export_outbox(
            event_id, project_id, status, attempts, available_at, created_at, updated_at
          ) VALUES (NEW.id, NEW.project_id, 'pending', 0, NEW.created_at, NEW.created_at, NEW.created_at)
          ON CONFLICT(event_id) DO NOTHING;
        END;

        CREATE TRIGGER IF NOT EXISTS agat_artifacts_delete_outbox
        BEFORE DELETE ON artifacts
        WHEN OLD.storage_backend = 's3' AND OLD.object_bucket IS NOT NULL AND OLD.object_key IS NOT NULL
        BEGIN
          INSERT INTO artifact_storage_outbox(
            id, dedupe_key, artifact_id, project_id, operation,
            object_bucket, object_key, object_version_id,
            status, attempts, available_at, created_at, updated_at
          ) SELECT
            'cascade-delete:' || OLD.id || ':' || COALESCE(OLD.object_version_id, 'current'),
            OLD.id || ':' || COALESCE(OLD.object_version_id, 'current'),
            OLD.id, OLD.project_id, 'delete', OLD.object_bucket, OLD.object_key, OLD.object_version_id,
            'pending', 0, datetime('now'), datetime('now'), datetime('now')
          WHERE OLD.project_id IS NOT NULL
          ON CONFLICT(dedupe_key) DO NOTHING;
        END;
      `);
    }
    this.db.exec(`
      INSERT INTO audit_export_outbox(
        event_id, project_id, status, attempts, available_at, created_at, updated_at
      ) SELECT id, project_id, 'pending', 0, created_at, created_at, created_at FROM events WHERE 1 = 1
      ON CONFLICT(event_id) DO NOTHING;
    `);
    if (this.stateStoreDriver === "sqlite") {
      for (const table of ["business_report_decisions", "business_report_rework_tasks", "product_usage_events"]) this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS ${table}_immutable_update BEFORE UPDATE ON ${table}
          BEGIN SELECT RAISE(ABORT, 'Report history is append-only'); END;
      `);
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS product_usage_events_immutable_delete BEFORE DELETE ON product_usage_events
        WHEN EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id)
        BEGIN SELECT RAISE(ABORT, 'Report history is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS business_report_decisions_immutable_delete BEFORE DELETE ON business_report_decisions
        WHEN EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id)
          AND EXISTS (SELECT 1 FROM runs WHERE id = OLD.run_id)
          AND EXISTS (SELECT 1 FROM artifacts WHERE id = OLD.artifact_id)
        BEGIN SELECT RAISE(ABORT, 'Report history is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS business_report_rework_tasks_immutable_delete BEFORE DELETE ON business_report_rework_tasks
        WHEN EXISTS (SELECT 1 FROM business_report_decisions d JOIN runs r ON r.id = d.run_id
          JOIN artifacts a ON a.id = d.artifact_id JOIN projects p ON p.id = d.project_id WHERE d.id = OLD.decision_id)
        BEGIN SELECT RAISE(ABORT, 'Report history is append-only'); END;
      `);
    }
    this.db.exec(`PRAGMA user_version = ${POSTGRES_SCHEMA_VERSION};`);
    if (this.stateStoreDriver === "postgresql") {
      const manifestSha256 = this.postgresSchemaManifestSha256();
      this.db.prepare(`
        INSERT INTO agat_schema_migrations(
          version, contract_id, manifest_sha256, admission_status, applied_at, applied_by
        ) VALUES (?, ?, ?, 'pending', ?, current_user)
        ON CONFLICT(version) DO UPDATE SET
          contract_id = excluded.contract_id,
          manifest_sha256 = excluded.manifest_sha256,
          admission_status = 'pending',
          admission_report_sha256 = NULL,
          admission_checked_at = NULL
      `).run(POSTGRES_SCHEMA_VERSION, POSTGRES_SCHEMA_CONTRACT, manifestSha256, nowIso());
    }
  }

  private postgresSchemaManifestSha256(): string {
    if (this.stateStoreDriver !== "postgresql") throw new Error("PostgreSQL schema manifest доступен только для PostgreSQL");
    const rows = this.db.prepare(`
      SELECT kind, object_name, definition FROM (
        SELECT
          'column' AS kind,
          columns.table_name || '.' || LPAD(columns.ordinal_position::text, 5, '0') AS object_name,
          columns.column_name || '|' || columns.data_type || '|' || columns.udt_name || '|'
            || columns.is_nullable || '|' || COALESCE(columns.column_default, '') AS definition
        FROM information_schema.columns AS columns
        WHERE columns.table_schema = current_schema()

        UNION ALL

        SELECT
          'constraint' AS kind,
          class_row.relname || '.' || constraint_row.conname AS object_name,
          pg_get_constraintdef(constraint_row.oid, true) || '|validated=' || constraint_row.convalidated::text AS definition
        FROM pg_constraint AS constraint_row
        JOIN pg_class AS class_row ON class_row.oid = constraint_row.conrelid
        JOIN pg_namespace AS namespace_row ON namespace_row.oid = class_row.relnamespace
        WHERE namespace_row.nspname = current_schema()

        UNION ALL

        SELECT
          'index' AS kind,
          table_row.relname || '.' || index_row.relname AS object_name,
          pg_get_indexdef(index_row.oid) AS definition
        FROM pg_index AS index_catalog
        JOIN pg_class AS table_row ON table_row.oid = index_catalog.indrelid
        JOIN pg_class AS index_row ON index_row.oid = index_catalog.indexrelid
        JOIN pg_namespace AS namespace_row ON namespace_row.oid = table_row.relnamespace
        WHERE namespace_row.nspname = current_schema()

        UNION ALL

        SELECT
          'trigger' AS kind,
          class_row.relname || '.' || trigger_row.tgname AS object_name,
          pg_get_triggerdef(trigger_row.oid, true) || '|enabled=' || trigger_row.tgenabled::text AS definition
        FROM pg_trigger AS trigger_row
        JOIN pg_class AS class_row ON class_row.oid = trigger_row.tgrelid
        JOIN pg_namespace AS namespace_row ON namespace_row.oid = class_row.relnamespace
        WHERE namespace_row.nspname = current_schema() AND NOT trigger_row.tgisinternal

        UNION ALL

        SELECT
          'policy' AS kind,
          policies.tablename || '.' || policies.policyname AS object_name,
          policies.permissive || '|' || policies.roles::text || '|' || policies.cmd || '|'
            || COALESCE(policies.qual, '') || '|' || COALESCE(policies.with_check, '') AS definition
        FROM pg_policies AS policies
        WHERE policies.schemaname = current_schema()

        UNION ALL

        SELECT
          'table_security' AS kind,
          class_row.relname AS object_name,
          'rls=' || class_row.relrowsecurity::text || '|force=' || class_row.relforcerowsecurity::text AS definition
        FROM pg_class AS class_row
        JOIN pg_namespace AS namespace_row ON namespace_row.oid = class_row.relnamespace
        WHERE namespace_row.nspname = current_schema() AND class_row.relkind = 'r'

        UNION ALL

        SELECT
          'function' AS kind,
          procedure_row.proname || '(' || pg_get_function_identity_arguments(procedure_row.oid) || ')' AS object_name,
          pg_get_functiondef(procedure_row.oid) AS definition
        FROM pg_proc AS procedure_row
        JOIN pg_namespace AS namespace_row ON namespace_row.oid = procedure_row.pronamespace
        WHERE namespace_row.nspname = current_schema()
          AND procedure_row.proname IN (
            'agat_current_project', 'agat_enqueue_audit_event', 'agat_enqueue_artifact_delete'
          )
      ) AS manifest
      ORDER BY kind, object_name, definition
    `).all() as Row[];
    if (rows.length === 0) throw new Error("PostgreSQL schema manifest пуст");
    return sha256Text(canonicalJson(rows));
  }

  private checkPostgresSchemaVersion(): Row | undefined {
    const presence = this.db.prepare(`
      SELECT to_regclass(format('%I.%I', current_schema(), 'agat_schema_migrations')) IS NOT NULL AS present
    `).get() as Record<string, unknown> | undefined;
    if (presence?.present !== true) return undefined;
    const marker = this.db.prepare(`
      SELECT version, contract_id, manifest_sha256, admission_status,
        admission_report_sha256, admission_checked_at
      FROM agat_schema_migrations
      ORDER BY version DESC LIMIT 1
    `).get() as Row | undefined;
    if (marker && Number(marker.version) > POSTGRES_SCHEMA_VERSION) {
      throw new Error(`PostgreSQL schema v${marker.version} новее поддерживаемой версии`);
    }
    if (marker && Number(marker.version) === POSTGRES_SCHEMA_VERSION && marker.contract_id !== POSTGRES_SCHEMA_CONTRACT) {
      throw new Error("PostgreSQL schema contract не совпадает с runtime release");
    }
    return marker;
  }

  private validatePostgresSchema(requireAdmission: boolean): void {
    const marker = this.checkPostgresSchemaVersion();
    if (!marker || Number(marker.version) !== POSTGRES_SCHEMA_VERSION) {
      throw new Error(`PostgreSQL schema v${POSTGRES_SCHEMA_VERSION} не применена отдельной migration Job`);
    }
    const actualManifest = this.postgresSchemaManifestSha256();
    if (String(marker.manifest_sha256) !== actualManifest) {
      throw new Error("PostgreSQL schema manifest drift: runtime startup запрещён");
    }
    const constraints = this.db.prepare(`
      SELECT COUNT(*) AS count FROM pg_constraint
      WHERE connamespace = current_schema()::regnamespace AND NOT convalidated
    `).get() as Row | undefined;
    if (Number(constraints?.count ?? 0) !== 0) {
      throw new Error("PostgreSQL schema содержит unvalidated constraints");
    }
    const privileges = this.db.prepare(`
      SELECT
        COUNT(*) FILTER (
          WHERE class_row.relkind = 'r'
            AND class_row.relname NOT IN (
              'agat_schema_migrations', 'agat_cell_runtime', 'region_loss_dr_activations'
            )
            AND NOT (
              has_table_privilege(current_user, class_row.oid, 'SELECT')
              AND has_table_privilege(current_user, class_row.oid, 'INSERT')
              AND (class_row.relname IN ('business_report_decisions', 'business_report_rework_tasks', 'product_usage_events')
                OR (has_table_privilege(current_user, class_row.oid, 'UPDATE')
                  AND has_table_privilege(current_user, class_row.oid, 'DELETE')))
            )
        ) AS missing_runtime_dml,
        COUNT(*) FILTER (
          WHERE class_row.relkind = 'r' AND class_row.relname IN ('business_report_decisions', 'business_report_rework_tasks', 'product_usage_events')
            AND (has_table_privilege(current_user, class_row.oid, 'UPDATE')
              OR has_table_privilege(current_user, class_row.oid, 'DELETE')
              OR has_table_privilege(?, class_row.oid, 'UPDATE')
              OR has_table_privilege(?, class_row.oid, 'DELETE')
              OR NOT has_table_privilege(?, class_row.oid, 'SELECT')
              OR NOT has_table_privilege(?, class_row.oid, 'INSERT'))
        ) AS invalid_report_history_privileges,
        COUNT(*) FILTER (
          WHERE class_row.relkind = 'r'
            AND (
              has_table_privilege(current_user, class_row.oid, 'TRUNCATE')
              OR has_table_privilege(current_user, class_row.oid, 'REFERENCES')
              OR has_table_privilege(current_user, class_row.oid, 'TRIGGER')
            )
        ) AS dangerous_runtime_table_privileges,
        COUNT(*) FILTER (
          WHERE class_row.relkind = 'S'
            AND NOT (
              has_sequence_privilege(current_user, class_row.oid, 'USAGE')
              AND has_sequence_privilege(current_user, class_row.oid, 'SELECT')
            )
        ) AS missing_runtime_sequence_privileges
      FROM pg_class AS class_row
      JOIN pg_namespace AS namespace_row ON namespace_row.oid = class_row.relnamespace
      WHERE namespace_row.nspname = current_schema() AND class_row.relkind IN ('r', 'S')
    `).get(this.postgresTenantRole!, this.postgresTenantRole!, this.postgresTenantRole!, this.postgresTenantRole!) as Row | undefined;
    if (Number(privileges?.missing_runtime_dml ?? 0) !== 0
      || Number(privileges?.invalid_report_history_privileges ?? 0) !== 0
      || Number(privileges?.dangerous_runtime_table_privileges ?? 0) !== 0
      || Number(privileges?.missing_runtime_sequence_privileges ?? 0) !== 0) {
      throw new Error("PostgreSQL runtime grants не соответствуют DDL-free contract");
    }
    const metadataPrivileges = this.db.prepare(`
      SELECT
        has_table_privilege(current_user, 'agat_schema_migrations', 'SELECT') AS can_read,
        has_table_privilege(current_user, 'agat_schema_migrations', 'INSERT')
          OR has_table_privilege(current_user, 'agat_schema_migrations', 'UPDATE')
          OR has_table_privilege(current_user, 'agat_schema_migrations', 'DELETE') AS can_write,
        has_table_privilege(?, 'agat_schema_migrations', 'SELECT')
          OR has_table_privilege(?, 'agat_schema_migrations', 'INSERT')
          OR has_table_privilege(?, 'agat_schema_migrations', 'UPDATE')
          OR has_table_privilege(?, 'agat_schema_migrations', 'DELETE') AS tenant_access,
        has_table_privilege(?, 'artifact_storage_outbox', 'SELECT')
          OR has_table_privilege(?, 'artifact_storage_outbox', 'INSERT')
          OR has_table_privilege(?, 'artifact_storage_outbox', 'UPDATE')
          OR has_table_privilege(?, 'artifact_storage_outbox', 'DELETE') AS tenant_artifact_outbox_access,
        EXISTS (
          SELECT 1 FROM unnest(ARRAY[
            'audit_export_outbox', 'audit_export_dead_letters', 'audit_export_retention_state',
            'worker_runtime_attestation_challenges'
          ]) AS sensitive(table_name)
          WHERE has_table_privilege(?, format('%I.%I', current_schema(), sensitive.table_name), 'SELECT')
            OR has_table_privilege(?, format('%I.%I', current_schema(), sensitive.table_name), 'INSERT')
            OR has_table_privilege(?, format('%I.%I', current_schema(), sensitive.table_name), 'UPDATE')
            OR has_table_privilege(?, format('%I.%I', current_schema(), sensitive.table_name), 'DELETE')
        ) AS tenant_sensitive_fleet_access
    `).get(
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
      this.postgresTenantRole!,
    ) as Record<string, unknown> | undefined;
    if (metadataPrivileges?.can_read !== true
      || metadataPrivileges?.can_write === true
      || metadataPrivileges?.tenant_access === true
      || metadataPrivileges?.tenant_artifact_outbox_access === true
      || metadataPrivileges?.tenant_sensitive_fleet_access === true) {
      throw new Error("PostgreSQL schema metadata grants нарушают runtime/tenant boundary");
    }
    const drPrivileges = this.db.prepare(`
      SELECT
        has_table_privilege(current_user, 'agat_cell_runtime', 'SELECT') AS cell_can_read,
        has_table_privilege(current_user, 'agat_cell_runtime', 'INSERT')
          OR has_table_privilege(current_user, 'agat_cell_runtime', 'UPDATE')
          OR has_table_privilege(current_user, 'agat_cell_runtime', 'DELETE') AS cell_can_write,
        has_table_privilege(current_user, 'region_loss_dr_activations', 'SELECT') AS activation_can_read,
        has_table_privilege(current_user, 'region_loss_dr_activations', 'INSERT')
          OR has_table_privilege(current_user, 'region_loss_dr_activations', 'UPDATE')
          OR has_table_privilege(current_user, 'region_loss_dr_activations', 'DELETE') AS activation_can_write,
        has_table_privilege(?, 'agat_cell_runtime', 'SELECT')
          OR has_table_privilege(?, 'agat_cell_runtime', 'INSERT')
          OR has_table_privilege(?, 'agat_cell_runtime', 'UPDATE')
          OR has_table_privilege(?, 'agat_cell_runtime', 'DELETE') AS tenant_cell_access,
        has_table_privilege(?, 'region_loss_dr_activations', 'SELECT')
          OR has_table_privilege(?, 'region_loss_dr_activations', 'INSERT')
          OR has_table_privilege(?, 'region_loss_dr_activations', 'UPDATE')
          OR has_table_privilege(?, 'region_loss_dr_activations', 'DELETE') AS tenant_activation_access
    `).get(
      this.postgresTenantRole!, this.postgresTenantRole!, this.postgresTenantRole!, this.postgresTenantRole!,
      this.postgresTenantRole!, this.postgresTenantRole!, this.postgresTenantRole!, this.postgresTenantRole!,
    ) as Record<string, unknown> | undefined;
    if (drPrivileges?.cell_can_read !== true
      || drPrivileges?.cell_can_write === true
      || drPrivileges?.activation_can_read !== true
      || drPrivileges?.activation_can_write === true
      || drPrivileges?.tenant_cell_access === true
      || drPrivileges?.tenant_activation_access === true) {
      throw new Error("PostgreSQL region-loss DR grants нарушают migration/runtime/tenant boundary");
    }
    this.validatePostgresCellRuntime();
    if (requireAdmission && (
      marker.admission_status !== "passed"
      || typeof marker.admission_report_sha256 !== "string"
      || !/^[a-f0-9]{64}$/.test(marker.admission_report_sha256)
      || typeof marker.admission_checked_at !== "string"
    )) {
      throw new Error("PostgreSQL connection admission/load gate не завершён");
    }
  }

  private validatePostgresCellRuntime(): void {
    const marker = this.db.prepare(`
      SELECT c.active_region, c.residency_domain, c.write_epoch, c.activation_id,
        a.status AS activation_status, a.target_region, a.residency_domain AS activation_residency_domain,
        a.write_epoch AS activation_write_epoch, a.target_bucket
      FROM agat_cell_runtime c
      LEFT JOIN region_loss_dr_activations a ON a.id = c.activation_id
      WHERE c.id = 'current'
    `).get() as Row | undefined;
    if (!marker) throw new Error("PostgreSQL cell runtime marker отсутствует");
    if (marker.active_region !== this.region || marker.residency_domain !== this.residencyDomain) {
      throw new Error("PostgreSQL cell runtime marker не совпадает с configured region/residency");
    }
    const writeEpoch = Number(marker.write_epoch);
    if (writeEpoch !== this.regionLossDrWriteEpoch) {
      throw new Error("PostgreSQL cell write epoch не совпадает с configured region-loss DR epoch");
    }
    const activationId = typeof marker.activation_id === "string" ? marker.activation_id : "";
    if (!activationId) {
      if (this.regionLossDrActivationId || writeEpoch !== 1) {
        throw new Error("Primary cell marker не допускает region-loss DR activation config");
      }
      return;
    }
    if (!this.regionLossDrActivationId || activationId !== this.regionLossDrActivationId) {
      throw new Error("Region-loss recovered cell требует exact activation ID");
    }
    if (marker.activation_status !== "active"
      || marker.target_region !== this.region
      || marker.activation_residency_domain !== this.residencyDomain
      || Number(marker.activation_write_epoch) !== writeEpoch) {
      throw new Error("Region-loss DR activation marker повреждён или superseded");
    }
    if (this.artifactStoreDriver !== "s3") {
      throw new Error("Recovered cell требует S3 Artifact Store из DR activation");
    }
    if (marker.target_bucket !== this.artifactObjectBucket) {
      throw new Error("Recovered cell настроена на object bucket, не совпадающий с DR activation");
    }
  }

  private installPostgresTenantPolicies(): void {
    this.db.exec(`
      CREATE OR REPLACE FUNCTION agat_current_project() RETURNS text
      LANGUAGE sql STABLE PARALLEL SAFE AS $$
        SELECT NULLIF(current_setting('agat.current_project_id', true), '')
      $$;
    `);
    const directPolicies: Record<string, string> = {
      projects: "id = agat_current_project()",
      runs: "project_id = agat_current_project()",
      events: "project_id = agat_current_project()",
      processes: "project_id = agat_current_project()",
      process_pack_installations: "project_id = agat_current_project()",
      process_pack_history: "project_id = agat_current_project()",
      business_report_decisions: "project_id = agat_current_project()",
      business_report_rework_tasks: "project_id = agat_current_project()",
      process_scheduled_start_receipts: "project_id = agat_current_project()",
      process_signal_waits: "project_id = agat_current_project()",
      process_webhooks: "project_id = agat_current_project()",
      credentials: "project_id = agat_current_project()",
      mcp_servers: "project_id = agat_current_project()",
      mcp_tool_calls: "project_id = agat_current_project()",
      mcp_policy_versions: "project_id = agat_current_project()",
      a2a_endpoints: "project_id = agat_current_project()",
      a2a_tasks: "project_id = agat_current_project()",
      a2a_push_configs: "project_id = agat_current_project()",
      a2a_push_deliveries: "project_id = agat_current_project()",
      a2a_remotes: "project_id = agat_current_project()",
      a2a_outbound_tasks: "project_id = agat_current_project()",
      request_data_runs: "project_id = agat_current_project()",
      model_connections: "project_id = agat_current_project()",
      model_budgets: "project_id = agat_current_project()",
      model_approvals: "project_id = agat_current_project()",
      model_calls: "project_id = agat_current_project()",
      model_audit: "project_id = agat_current_project()",
      report_pilot_runs: "project_id = agat_current_project()",
      product_usage_events: "project_id = agat_current_project()",
      report_memory_sources: "project_id = agat_current_project()",
      knowledge_collection_data_policies: "project_id = agat_current_project()",
      knowledge_document_publications: "project_id = agat_current_project()",
      knowledge_collections: "project_id = agat_current_project()",
      knowledge_embedding_jobs: "project_id = agat_current_project()",
      knowledge_retrievals: "project_id = agat_current_project()",
      memory_entries: "project_id = agat_current_project()",
      prompt_registry: "project_id = agat_current_project()",
      eval_datasets: "project_id = agat_current_project()",
      eval_experiments: "project_id = agat_current_project()",
      worker_rollouts: "project_id = agat_current_project()",
    };
    const childPolicies: Record<string, string> = {
      stages: "EXISTS (SELECT 1 FROM runs r WHERE r.id = stages.run_id AND r.project_id = agat_current_project())",
      artifacts: "EXISTS (SELECT 1 FROM runs r WHERE r.id = artifacts.run_id AND r.project_id = agat_current_project())",
      process_versions: "EXISTS (SELECT 1 FROM processes p WHERE p.id = process_versions.process_id AND p.project_id = agat_current_project())",
      process_instances: "EXISTS (SELECT 1 FROM runs r WHERE r.id = process_instances.run_id AND r.project_id = agat_current_project())",
      process_tokens: "EXISTS (SELECT 1 FROM process_instances pi JOIN runs r ON r.id = pi.run_id WHERE pi.id = process_tokens.instance_id AND r.project_id = agat_current_project())",
      process_join_arrivals: "EXISTS (SELECT 1 FROM process_instances pi JOIN runs r ON r.id = pi.run_id WHERE pi.id = process_join_arrivals.instance_id AND r.project_id = agat_current_project())",
      process_subprocess_links: "EXISTS (SELECT 1 FROM process_instances pi JOIN runs r ON r.id = pi.run_id WHERE pi.id = process_subprocess_links.parent_instance_id AND r.project_id = agat_current_project())",
      process_compensations: "EXISTS (SELECT 1 FROM process_instances pi JOIN runs r ON r.id = pi.run_id WHERE pi.id = process_compensations.instance_id AND r.project_id = agat_current_project())",
      process_webhook_receipts: "EXISTS (SELECT 1 FROM process_webhooks w WHERE w.id = process_webhook_receipts.webhook_id AND w.project_id = agat_current_project())",
      mcp_tool_policies: "EXISTS (SELECT 1 FROM mcp_servers s WHERE s.id = mcp_tool_policies.server_id AND s.project_id = agat_current_project())",
      mcp_tool_call_approvals: "EXISTS (SELECT 1 FROM mcp_tool_calls c WHERE c.id = mcp_tool_call_approvals.call_id AND c.project_id = agat_current_project())",
      knowledge_documents: "EXISTS (SELECT 1 FROM knowledge_collections c WHERE c.id = knowledge_documents.collection_id AND c.project_id = agat_current_project())",
      knowledge_chunks: "EXISTS (SELECT 1 FROM knowledge_collections c WHERE c.id = knowledge_chunks.collection_id AND c.project_id = agat_current_project())",
      prompt_versions: "EXISTS (SELECT 1 FROM prompt_registry p WHERE p.id = prompt_versions.prompt_id AND p.project_id = agat_current_project())",
      eval_dataset_versions: "EXISTS (SELECT 1 FROM eval_datasets d WHERE d.id = eval_dataset_versions.dataset_id AND d.project_id = agat_current_project())",
      eval_examples: "EXISTS (SELECT 1 FROM eval_datasets d WHERE d.id = eval_examples.dataset_id AND d.project_id = agat_current_project())",
      eval_experiment_items: "EXISTS (SELECT 1 FROM eval_experiments e WHERE e.id = eval_experiment_items.experiment_id AND e.project_id = agat_current_project())",
      eval_reviews: "EXISTS (SELECT 1 FROM eval_experiment_items i JOIN eval_experiments e ON e.id = i.experiment_id WHERE i.id = eval_reviews.item_id AND e.project_id = agat_current_project())",
    };
    for (const [table, predicate] of Object.entries({ ...directPolicies, ...childPolicies })) {
      this.db.exec(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      const existing = this.db.prepare(`
        SELECT 1 FROM pg_policies
        WHERE schemaname = current_schema() AND tablename = ? AND policyname = 'agat_tenant_isolation'
      `).get(table);
      if (!existing) {
        this.db.exec(`CREATE POLICY agat_tenant_isolation ON ${table} USING (${predicate}) WITH CHECK (${predicate});`);
      }
    }
    this.db.exec("ALTER TABLE agents ENABLE ROW LEVEL SECURITY; ALTER TABLE agents FORCE ROW LEVEL SECURITY;");
    if (!this.db.prepare(`
      SELECT 1 FROM pg_policies
      WHERE schemaname = current_schema() AND tablename = 'agents' AND policyname = 'agat_agent_read'
    `).get()) {
      this.db.exec(`
        CREATE POLICY agat_agent_read ON agents FOR SELECT
          USING (project_id = agat_current_project() OR is_builtin = 1);
        CREATE POLICY agat_agent_write ON agents FOR ALL
          USING (project_id = agat_current_project())
          WITH CHECK (project_id = agat_current_project());
      `);
    }
    this.db.exec(`
      DROP POLICY IF EXISTS agat_tenant_isolation ON audit_export_outbox;
      ALTER TABLE audit_export_outbox DISABLE ROW LEVEL SECURITY;
    `);
    this.installPostgresRolePrivileges([
      ...Object.keys(directPolicies),
      ...Object.keys(childPolicies),
      "agents",
    ]);
  }

  private installPostgresRolePrivileges(projectTables: string[]): void {
    if (!this.postgresTenantRole) throw new Error("PostgreSQL tenant role не настроена");
    if (!this.postgresRuntimeRole) throw new Error("PostgreSQL runtime role не настроена");
    const schemaRow = this.db.prepare("SELECT current_schema() AS name").get() as Row | undefined;
    const schemaName = typeof schemaRow?.name === "string" ? schemaRow.name : "public";
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schemaName)) throw new Error("PostgreSQL schema имеет небезопасное имя");
    const schema = quotePostgresIdentifier(schemaName);
    const tenantRole = quotePostgresIdentifier(this.postgresTenantRole);
    const runtimeRole = quotePostgresIdentifier(this.postgresRuntimeRole);
    const isolated = [...new Set(projectTables)].sort().map(quotePostgresIdentifier).join(", ");
    const readOnly = ["settings", "nodes", "model_benchmarks", "model_data_policies"].map(quotePostgresIdentifier).join(", ");
    this.db.exec(`
      REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schema} FROM PUBLIC, ${runtimeRole}, ${tenantRole};
      REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${schema} FROM PUBLIC, ${runtimeRole}, ${tenantRole};
      REVOKE EXECUTE ON FUNCTION ${schema}.agat_current_project() FROM PUBLIC;
      REVOKE EXECUTE ON FUNCTION ${schema}.agat_enqueue_audit_event() FROM PUBLIC;
      REVOKE EXECUTE ON FUNCTION ${schema}.agat_enqueue_artifact_delete() FROM PUBLIC;

      GRANT USAGE ON SCHEMA ${schema} TO ${runtimeRole}, ${tenantRole};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${runtimeRole};
      REVOKE INSERT, UPDATE, DELETE ON TABLE
        ${schema}.agat_schema_migrations,
        ${schema}.agat_cell_runtime,
        ${schema}.region_loss_dr_activations
      FROM ${runtimeRole};
      GRANT SELECT ON TABLE
        ${schema}.agat_schema_migrations,
        ${schema}.agat_cell_runtime,
        ${schema}.region_loss_dr_activations
      TO ${runtimeRole};
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${runtimeRole};
      GRANT EXECUTE ON FUNCTION ${schema}.agat_current_project() TO ${runtimeRole};
      GRANT EXECUTE ON FUNCTION ${schema}.agat_enqueue_audit_event() TO ${runtimeRole};
      GRANT EXECUTE ON FUNCTION ${schema}.agat_enqueue_artifact_delete() TO ${runtimeRole};

      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${isolated} TO ${tenantRole};
      GRANT SELECT ON TABLE ${readOnly} TO ${tenantRole};
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${tenantRole};
      GRANT EXECUTE ON FUNCTION ${schema}.agat_current_project() TO ${tenantRole};

      REVOKE UPDATE, DELETE ON TABLE ${schema}.business_report_decisions, ${schema}.business_report_rework_tasks, ${schema}.product_usage_events
        FROM ${runtimeRole}, ${tenantRole};

      ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON TABLES FROM PUBLIC, ${runtimeRole}, ${tenantRole};
      ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL ON SEQUENCES FROM PUBLIC, ${runtimeRole}, ${tenantRole};
      ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, ${runtimeRole}, ${tenantRole};
    `);
  }

  private heartbeatCoordinatorReplica(): void {
    const timestamp = nowIso();
    this.db.prepare(`
      INSERT INTO coordinator_replicas(
        instance_id, region, residency_domain, state_store_driver,
        status, started_at, last_seen, updated_at
      ) VALUES (?, ?, ?, ?, 'ready', ?, ?, ?)
      ON CONFLICT(instance_id) DO UPDATE SET
        region = excluded.region,
        residency_domain = excluded.residency_domain,
        state_store_driver = excluded.state_store_driver,
        status = 'ready',
        last_seen = excluded.last_seen,
        updated_at = excluded.updated_at
    `).run(
      this.coordinatorInstanceId,
      this.region,
      this.residencyDomain,
      this.stateStoreDriver,
      timestamp,
      timestamp,
      timestamp,
    );
  }

  private seedAgents(): void {
    const timestamp = nowIso();
    const insert = this.db.prepare(`
      INSERT INTO agents(id, name, role, system_prompt, model, is_builtin, project_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, 1, '__system__', ?, ?) ON CONFLICT(id) DO NOTHING
    `);

    const agents = [
      {
        id: "collector",
        name: "Сборщик",
        role: "Собирает факты и формирует проверяемый набор исходных данных",
        prompt:
          "Ты внутренний агент-сборщик. Выдели факты, источники, ограничения и пробелы. Не делай выводов без опоры на входные данные. Верни структурированный материал для следующего агента.",
      },
      {
        id: "analyst",
        name: "Аналитик",
        role: "Проверяет данные, находит закономерности и формирует выводы",
        prompt:
          "Ты внутренний агент-аналитик. Проверь факты из контекста, обозначь допущения, риски и противоречия. Сформируй краткие выводы и рекомендации для редактора.",
      },
      {
        id: "editor",
        name: "Редактор",
        role: "Собирает финальный результат в понятный внутренний документ",
        prompt:
          "Ты внутренний агент-редактор. Сформируй точный, компактный и полезный итог на русском языке. Не добавляй неподтверждённые факты, сохрани важные оговорки и следующие действия.",
      },
      {
        id: "__agat_system__",
        name: "Системный шаг",
        role: "Выполняет управляемые детерминированные операции процесса",
        prompt: "Системный служебный агент АГАТ. Не используется для вызова модели.",
      },
      {
        id: "__agat_eval_judge__",
        name: "Golden eval judge",
        role: "Оценивает ответы по зафиксированной rubric и возвращает только проверяемый JSON",
        prompt:
          "Ты внутренний model judge АГАТ. Оцени только переданные input, reference, candidate output и rubric. Не добавляй критерии. Верни только JSON-объект вида {\"scores\":{\"criterion_id\":0},\"overallScore\":0,\"rationale\":\"краткое объяснение\"}. Все оценки должны быть числами от 0 до 100. Не используй markdown.",
      },
    ];

    for (const agent of agents) {
      insert.run(agent.id, agent.name, agent.role, agent.prompt, timestamp, timestamp);
    }
    // Repair legacy rows only. Rewriting every built-in at each replica
    // startup would wait for unrelated row locks and change tuple versions.
    this.db.exec(`
      UPDATE agents SET project_id = '__system__'
      WHERE project_id <> '__system__' AND (is_builtin = 1 OR id IN ('__agat_system__', '__agat_eval_judge__'))
    `);
  }

  private ensureAllPromptRegistries(): void {
    const projects = this.db.prepare("SELECT id FROM projects ORDER BY id").all() as Row[];
    for (const project of projects) this.ensurePromptRegistry(String(project.id));
  }

  private ensurePromptRegistry(projectId: string): void {
    const project = normalizeProjectId(projectId);
    const agents = this.db.prepare(`
      SELECT * FROM agents
      WHERE id NOT IN ('__agat_system__', '__agat_eval_judge__')
        AND (is_builtin = 1 OR project_id = ?)
      ORDER BY is_builtin DESC, created_at, id
    `).all(project) as Row[];
    const timestamp = nowIso();
    const find = this.db.prepare("SELECT id FROM prompt_registry WHERE project_id = ? AND agent_id = ?");
    const insertPrompt = this.db.prepare(`
      INSERT INTO prompt_registry(
        id, project_id, agent_id, name, description, active_version, active_model, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
    `);
    const insertVersion = this.db.prepare(`
      INSERT INTO prompt_versions(
        prompt_id, version, content, content_sha256, change_note, created_by, created_at
      ) VALUES (?, 1, ?, ?, 'Импорт активного prompt агента', 'migration', ?)
      ON CONFLICT(prompt_id, version) DO NOTHING
    `);
    for (const agent of agents) {
      const existing = find.get(project, String(agent.id)) as Row | undefined;
      if (existing) continue;
      const promptId = randomUUID();
      insertPrompt.run(
        promptId,
        project,
        String(agent.id),
        String(agent.name),
        `Prompt registry агента «${String(agent.name)}»`,
        typeof agent.model === "string" ? agent.model : null,
        timestamp,
        timestamp,
      );
      insertVersion.run(
        promptId,
        String(agent.system_prompt),
        sha256Text(String(agent.system_prompt)),
        timestamp,
      );
    }
  }

  private seedDemoData(): void {
    const nodeCount = Number((this.db.prepare("SELECT COUNT(*) AS count FROM nodes").get() as Row).count);
    const runCount = Number((this.db.prepare("SELECT COUNT(*) AS count FROM runs").get() as Row).count);
    if (nodeCount > 0 || runCount > 0) return;

    const timestamp = nowIso();
    const nodeInsert = this.db.prepare(`
      INSERT INTO nodes(
        id, name, platform, architecture, endpoint, models_json, labels_json,
        cpu_cores, memory_mb, gpu, max_concurrency, token_hash, status,
        metrics_json, last_seen, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '', ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const demoNodes = [
      ["demo-studio", "studio-mac", "macOS · M2 Max", "arm64", ["qwen3:8b"], 12, 64_000, "Apple 38-core", 1, "online", { cpuPercent: 34, memoryPercent: 42, gpuPercent: 58 }],
      ["demo-gpu", "gpu-box-01", "Ubuntu 24.04", "x64", ["llama3.3:70b"], 24, 128_000, "RTX 4090", 2, "online", { cpuPercent: 18, memoryPercent: 39, gpuPercent: 76 }],
      ["demo-thinkpad", "thinkpad-edge", "Windows 11", "x64", ["mistral-nemo"], 8, 32_000, "RTX 3060", 1, "sleeping", { cpuPercent: 8, memoryPercent: 26, gpuPercent: 0 }],
      ["demo-pixel", "pixel-9", "Android 16", "arm64", ["gemma3:1b"], 8, 12_000, "Tensor", 1, "offline", { cpuPercent: 0, memoryPercent: 0, gpuPercent: 0 }],
    ] as const;

    for (const node of demoNodes) {
      nodeInsert.run(
        node[0],
        node[1],
        node[2],
        node[3],
        JSON.stringify(node[4]),
        node[5],
        node[6],
        node[7],
        node[8],
        hashToken(`demo-${node[0]}`),
        node[9],
        JSON.stringify(node[10]),
        timestamp,
        timestamp,
        timestamp,
      );
    }

    const activeRun = this.createRun({
      name: "Сводка инцидентов",
      input: "Собрать внутреннюю сводку по инцидентам за последние сутки.",
      executionMode: "sequential",
      approvalRequired: false,
    });
    const activeStages = this.db
      .prepare("SELECT id, position FROM stages WHERE run_id = ? ORDER BY position")
      .all(activeRun.id) as Row[];
    const collector = activeStages[0];
    const analyst = activeStages[1];
    if (collector && analyst) {
      this.db
        .prepare("UPDATE stages SET status = 'completed', output = ?, completed_at = ?, updated_at = ? WHERE id = ?")
        .run("Собрано 18 событий из журналов наблюдаемости и базы инцидентов.", timestamp, timestamp, String(collector.id));
      this.db
        .prepare("UPDATE stages SET status = 'running', node_id = ?, lease_id = ?, lease_expires_at = ?, started_at = ?, updated_at = ? WHERE id = ?")
        .run("demo-studio", `demo-${randomUUID()}`, futureIso(600), timestamp, timestamp, String(analyst.id));
      this.db
        .prepare("UPDATE runs SET status = 'running', started_at = ?, updated_at = ? WHERE id = ?")
        .run(timestamp, timestamp, activeRun.id);
      this.addEvent(activeRun.id, String(analyst.id), "demo-studio", "info", "stage.started", "Аналитик обрабатывает сводку", null);
      this.addEvent(activeRun.id, String(analyst.id), "demo-studio", "debug", "model.progress", "Сопоставлено 12 из 18 событий", { progress: 0.67 });
      this.addEvent(activeRun.id, String(collector.id), "demo-studio", "info", "source.connected", "Подключены incidents-db, logs и email", null);
      this.addEvent(activeRun.id, String(collector.id), "demo-studio", "info", "source.records", "Найдено 1287 записей за выбранный период", { records: 1287 });
      this.addEvent(activeRun.id, String(collector.id), "demo-studio", "info", "stage.summary", "Сборщик сформировал проверяемый набор фактов", null);
      this.addEvent(activeRun.id, String(analyst.id), "demo-studio", "debug", "analysis.clustering", "Выполняется кластеризация повторяющихся причин", null);
      this.addEvent(activeRun.id, String(analyst.id), "demo-studio", "info", "analysis.progress", "Сформировано 6 предварительных выводов", { findings: 6 });
    }

    this.createRun({
      name: "Проверка релиза",
      input: "Проверить release notes, тесты и известные риски перед выкладкой.",
      executionMode: "sequential",
      approvalRequired: true,
      priority: 70,
    });

    const approvalRun = this.createRun({
      name: "Отчёт по продажам",
      input: "Собрать внутренний отчёт по продажам за неделю.",
      executionMode: "sequential",
      approvalRequired: true,
      priority: 40,
    });
    const approvalStages = this.db
      .prepare("SELECT id, position FROM stages WHERE run_id = ? ORDER BY position")
      .all(approvalRun.id) as Row[];
    if (approvalStages.length === 3) {
      for (const stage of approvalStages.slice(0, 2)) {
        this.db
          .prepare("UPDATE stages SET status = 'completed', output = ?, completed_at = ?, updated_at = ? WHERE id = ?")
          .run("Демонстрационный промежуточный результат.", timestamp, timestamp, String(stage.id));
      }
      const approvalStage = approvalStages[2]!;
      this.db
        .prepare("UPDATE stages SET status = 'waiting_approval', updated_at = ? WHERE id = ?")
        .run(timestamp, String(approvalStage.id));
      this.db
        .prepare("UPDATE runs SET status = 'waiting_approval', updated_at = ? WHERE id = ?")
        .run(timestamp, approvalRun.id);
      this.addEvent(approvalRun.id, String(approvalStage.id), null, "warn", "approval.requested", "Финальный этап ожидает подтверждения", {
        operation: "Сформировать и сохранить внутренний отчёт",
      });
    }
  }

  private removeDemoData(): void {
    const demoNodeIds = ["demo-studio", "demo-gpu", "demo-thinkpad", "demo-pixel"];
    const placeholders = demoNodeIds.map(() => "?").join(", ");
    const demoNodes = this.db
      .prepare(`SELECT id, created_at FROM nodes WHERE id IN (${placeholders})`)
      .all(...demoNodeIds) as Row[];
    if (demoNodes.length === 0) return;

    const fixtureRuns = [
      ["Сводка инцидентов", "Собрать внутреннюю сводку по инцидентам за последние сутки."],
      ["Проверка релиза", "Проверить release notes, тесты и известные риски перед выкладкой."],
      ["Отчёт по продажам", "Собрать внутренний отчёт по продажам за неделю."],
    ] as const;
    const createdTimes = demoNodes
      .map((node) => new Date(String(node.created_at)).getTime())
      .filter(Number.isFinite);

    this.transaction(() => {
      if (createdTimes.length > 0) {
        const candidates = this.db
          .prepare("SELECT id, name, input, created_at FROM runs")
          .all() as Row[];
        const deleteRun = this.db.prepare("DELETE FROM runs WHERE id = ?");
        for (const run of candidates) {
          const matchesFixture = fixtureRuns.some(([name, input]) => run.name === name && run.input === input);
          const createdAt = new Date(String(run.created_at)).getTime();
          const createdWithFixtures = createdTimes.some((nodeCreatedAt) => Math.abs(nodeCreatedAt - createdAt) <= 10_000);
          if (matchesFixture && createdWithFixtures) deleteRun.run(String(run.id));
        }
      }
      this.db.prepare(`DELETE FROM nodes WHERE id IN (${placeholders})`).run(...demoNodeIds);
    });
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Row | undefined;
    return typeof row?.value === "string" ? row.value : null;
  }

  updateScheduler(mode: SchedulerMode, globalMaxConcurrency?: number): void {
    const timestamp = nowIso();
    const upsert = this.db.prepare(`
      INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    this.transaction(() => {
      upsert.run("scheduler_mode", mode, timestamp);
      if (globalMaxConcurrency !== undefined) {
        upsert.run(
          "global_max_concurrency",
          String(clampInteger(globalMaxConcurrency, 1, 128, 1)),
          timestamp,
        );
      }
    });
  }

  getModelRouterPolicy(): ModelRouterPolicy {
    return normalizeModelRouterPolicy(parseJson<unknown>(
      this.getSetting("model_router_policy"),
      DEFAULT_MODEL_ROUTER_POLICY,
    ));
  }

  updateModelRouterPolicy(input: Partial<ModelRouterPolicy>): ModelRouterPolicy {
    const policy = normalizeModelRouterPolicy({ ...this.getModelRouterPolicy(), ...input });
    const timestamp = nowIso();
    this.db.prepare(`
      INSERT INTO settings(key, value, updated_at) VALUES ('model_router_policy', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(policy), timestamp);
    this.addEvent(null, null, null, "info", "model_router.policy.updated", "Политика Model Router обновлена", {
      policy,
    });
    return policy;
  }

  listProjects(allowedIds?: Set<string>): Array<Record<string, unknown>> {
    const rows = this.db.prepare(`
      SELECT p.*,
        (SELECT COUNT(*) FROM processes WHERE project_id = p.id) AS process_count,
        (SELECT COUNT(*) FROM agents WHERE project_id = p.id AND is_builtin = 0) AS agent_count
      FROM projects p
      ORDER BY CASE p.id WHEN 'default' THEN 0 ELSE 1 END, p.name COLLATE NOCASE
    `).all() as Row[];
    return rows
      .filter((row) => !allowedIds || allowedIds.has(String(row.id)))
      .map((row) => ({
        id: row.id,
        name: row.name,
        processCount: Number(row.process_count),
        agentCount: Number(row.agent_count),
        fleet: this.projectFleetPolicyDto(row),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }

  createProject(input: CreateProjectInput): Record<string, unknown> {
    const name = requiredAgentText(input.name, "Название проекта", 100);
    const requested = typeof input.id === "string" && input.id.trim()
      ? input.id.trim().toLowerCase()
      : name.toLocaleLowerCase("ru")
        .normalize("NFKD")
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64);
    const id = normalizeProjectId(requested || `project-${randomUUID().slice(0, 8)}`);
    if (id === "__system__") throw new Error("Этот идентификатор проекта зарезервирован");
    const homeRegion = fleetIdentifier(input.homeRegion, "homeRegion", this.region);
    const residencyDomain = fleetIdentifier(input.residencyDomain, "residencyDomain", this.residencyDomain);
    if (homeRegion !== this.region || residencyDomain !== this.residencyDomain) {
      throw new Error(`Проект должен находиться в HA-cell ${this.region}/${this.residencyDomain}`);
    }
    const allowedRegions = normalizeFleetRegions(input.allowedRegions, homeRegion);
    if (allowedRegions.some((region) => region !== this.region)) {
      throw new Error("Эта HA-cell принимает данные только своего региона; создайте отдельную cell для другого региона");
    }
    const queueName = fleetIdentifier(input.queueName, "queueName", id);
    const maxQueuedTasks = clampInteger(input.maxQueuedTasks, 1, 100_000, 1_000);
    const maxRunningTasks = clampInteger(input.maxRunningTasks, 1, 10_000, 8);
    const timestamp = nowIso();
    try {
      this.db.prepare(`
        INSERT INTO projects(
          id, name, home_region, allowed_regions_json, residency_domain,
          queue_name, max_queued_tasks, max_running_tasks, fleet_revision,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        id,
        name,
        homeRegion,
        JSON.stringify(allowedRegions),
        residencyDomain,
        queueName,
        maxQueuedTasks,
        maxRunningTasks,
        timestamp,
        timestamp,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("Проект с таким названием или ID уже существует");
      }
      throw error;
    }
    this.ensurePromptRegistry(id);
    this.addEvent(null, null, null, "info", "project.created", `Создан проект «${name}»`, { projectId: id });
    return this.listProjects().find((project) => project.id === id)!;
  }

  getProjectFleetPolicy(projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(project) as Row;
    return this.projectFleetPolicyDto(row);
  }

  updateProjectFleetPolicy(
    input: ProjectFleetPolicyInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const homeRegion = fleetIdentifier(input.homeRegion, "homeRegion");
    const residencyDomain = fleetIdentifier(input.residencyDomain, "residencyDomain");
    if (homeRegion !== this.region || residencyDomain !== this.residencyDomain) {
      throw new Error(`Проект нельзя перенести из HA-cell ${this.region}/${this.residencyDomain} online-изменением policy`);
    }
    const allowedRegions = normalizeFleetRegions(input.allowedRegions, homeRegion);
    if (allowedRegions.some((region) => region !== this.region)) {
      throw new Error("Межрегиональный failover требует отдельной HA-cell и проверенной offline migration");
    }
    const queueName = fleetIdentifier(input.queueName, "queueName");
    const maxQueuedTasks = clampInteger(input.maxQueuedTasks, 1, 100_000, 1_000);
    const maxRunningTasks = clampInteger(input.maxRunningTasks, 1, 10_000, 8);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error("expectedRevision должен быть положительным целым числом");
    }
    const timestamp = nowIso();
    const result = this.db.prepare(`
      UPDATE projects SET
        home_region = ?, allowed_regions_json = ?, residency_domain = ?, queue_name = ?,
        max_queued_tasks = ?, max_running_tasks = ?, fleet_revision = fleet_revision + 1,
        updated_at = ?
      WHERE id = ? AND fleet_revision = ?
    `).run(
      homeRegion,
      JSON.stringify(allowedRegions),
      residencyDomain,
      queueName,
      maxQueuedTasks,
      maxRunningTasks,
      timestamp,
      project,
      input.expectedRevision,
    );
    if (result.changes !== 1) throw new Error("Fleet policy изменилась; обновите данные и повторите optimistic update");
    this.db.prepare(`
      UPDATE runs SET queue_name = ?, region = ?, residency_domain = ?, updated_at = ?
      WHERE project_id = ? AND status IN ('queued', 'waiting_approval', 'waiting_external')
    `).run(queueName, homeRegion, residencyDomain, timestamp, project);
    this.addEvent(null, null, null, "warn", "fleet.project_policy.updated", "Fleet policy проекта обновлена", {
      projectId: project,
      actor: actor.slice(0, 200),
      region: homeRegion,
      residencyDomain,
      queueName,
      maxQueuedTasks,
      maxRunningTasks,
    });
    return this.getProjectFleetPolicy(project);
  }

  private projectFleetPolicyDto(row: Row): Record<string, unknown> {
    return {
      homeRegion: String(row.home_region ?? this.region),
      allowedRegions: normalizeFleetRegions(parseJson<unknown>(row.allowed_regions_json, [this.region]), String(row.home_region ?? this.region)),
      residencyDomain: String(row.residency_domain ?? this.residencyDomain),
      queueName: String(row.queue_name ?? "default"),
      maxQueuedTasks: Number(row.max_queued_tasks ?? 1_000),
      maxRunningTasks: Number(row.max_running_tasks ?? 8),
      revision: Number(row.fleet_revision ?? 1),
    };
  }

  private assertProjectQueueCapacity(projectId: string, additional = 1): Row {
    const lockClause = this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : "";
    const project = this.db.prepare(`SELECT * FROM projects WHERE id = ?${lockClause}`).get(projectId) as Row | undefined;
    if (!project) throw new Error("Проект не найден");
    if (project.home_region !== this.region || project.residency_domain !== this.residencyDomain) {
      throw new Error("Project data residency не совпадает с текущей HA-cell");
    }
    const outstanding = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM runs
      WHERE project_id = ? AND status IN ('queued', 'running', 'waiting_approval', 'waiting_external', 'compensating')
    `).get(projectId) as Row).count);
    if (outstanding + Math.max(1, additional) > Number(project.max_queued_tasks)) {
      throw new Error(`Project queue quota exceeded: максимум ${Number(project.max_queued_tasks)} незавершённых задач`);
    }
    return project;
  }

  registerWorkerRelease(input: RegisterWorkerReleaseInput, actor = "system"): Record<string, unknown> {
    const manifest = this.normalizeWorkerReleaseManifest(input.manifest);
    const keyId = fleetIdentifier(input.keyId, "Worker release keyId");
    const signature = canonicalBase64(input.signature, "Worker release signature", 128);
    if (signature.byteLength !== 64) throw new Error("Ed25519 worker release signature должна содержать 64 байта");
    const publicKey = this.workerReleasePublicKeys.get(keyId);
    if (!publicKey) throw new Error(`Worker release key ${keyId} не входит в configured trust roots`);
    const key = ed25519PublicKey(publicKey, `Worker release key ${keyId}`);
    const serialized = canonicalJson(manifest);
    if (!verifySignature(null, Buffer.from(serialized, "utf8"), key, signature)) {
      throw new Error("Worker release signature не прошла Ed25519 verification");
    }
    const provenance = this.verifyWorkerProvenance(input.provenance, manifest);
    const timestamp = nowIso();
    try {
      this.db.prepare(`
        INSERT INTO worker_releases(
          id, version, artifact_digest, manifest_json, manifest_sha256,
          key_id, signature, provenance_json, provenance_sha256,
          provenance_key_id, provenance_signature, provenance_verified,
          status, created_by, issued_at, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
      `).run(
        manifest.releaseId,
        manifest.version,
        manifest.artifactDigest,
        serialized,
        sha256Text(serialized),
        keyId,
        input.signature,
        provenance?.serialized ?? null,
        provenance?.sha256 ?? null,
        provenance?.keyId ?? null,
        provenance?.signature ?? null,
        provenance ? 1 : 0,
        actor.slice(0, 200),
        manifest.issuedAt,
        manifest.expiresAt ?? null,
        timestamp,
        timestamp,
      );
    } catch (error) {
      const code = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
      if (code === "23505" || (error instanceof Error && error.message.includes("UNIQUE constraint failed"))) {
        throw new Error("Worker release с таким ID, digest или manifest hash уже существует");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "fleet.worker_release.registered", "Подписанный worker release зарегистрирован", {
      actor: actor.slice(0, 200),
      releaseId: manifest.releaseId,
      version: manifest.version,
      artifactDigest: manifest.artifactDigest,
      keyId,
      manifestSha256: sha256Text(serialized),
      provenanceSha256: provenance?.sha256 ?? null,
      provenanceVerified: Boolean(provenance),
    });
    return this.getWorkerRelease(manifest.releaseId)!;
  }

  listWorkerReleases(): Array<Record<string, unknown>> {
    return (this.db.prepare("SELECT * FROM worker_releases ORDER BY issued_at DESC, id").all() as Row[])
      .map((row) => this.workerReleaseDto(row));
  }

  getWorkerRelease(releaseId: string): Record<string, unknown> | null {
    const row = this.db.prepare("SELECT * FROM worker_releases WHERE id = ?").get(releaseId) as Row | undefined;
    return row ? this.workerReleaseDto(row) : null;
  }

  revokeWorkerRelease(releaseId: string, reason: string, actor = "system"): boolean {
    const normalizedReason = requiredAgentText(reason, "Причина revoke worker release", 500);
    const timestamp = nowIso();
    return this.transaction(() => {
      const result = this.db.prepare(`
        UPDATE worker_releases SET status = 'revoked', updated_at = ?
        WHERE id = ? AND status = 'active'
      `).run(timestamp, releaseId);
      if (result.changes !== 1) return false;
      this.db.prepare(`
        UPDATE nodes SET release_verified = 0, status = 'offline', updated_at = ?
        WHERE release_id = ?
      `).run(timestamp, releaseId);
      this.addEvent(null, null, null, "warn", "fleet.worker_release.revoked", "Worker release отозван", {
        actor: actor.slice(0, 200),
        releaseId,
        reason: normalizedReason,
      });
      return true;
    });
  }

  updateWorkerRollout(
    input: WorkerRolloutInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const releaseId = fleetIdentifier(input.releaseId, "releaseId");
    const region = fleetIdentifier(input.region, "region");
    const ring = fleetIdentifier(input.ring, "rollout ring");
    if (region !== this.region) throw new Error("Rollout можно изменять только внутри текущей regional HA-cell");
    if (!Number.isInteger(input.percentage) || input.percentage < 0 || input.percentage > 100) {
      throw new Error("Rollout percentage должен быть целым числом 0..100");
    }
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error("expectedRevision rollout должен быть целым числом >= 0");
    }
    const release = this.db.prepare("SELECT id, status, expires_at FROM worker_releases WHERE id = ?")
      .get(releaseId) as Row | undefined;
    if (!release || release.status !== "active") throw new Error("Активный подписанный worker release не найден");
    if (typeof release.expires_at === "string" && release.expires_at <= nowIso()) {
      throw new Error("Worker release истёк и не может участвовать в rollout");
    }
    const timestamp = nowIso();
    const rollout = this.transaction(() => {
      const lockClause = this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : "";
      const current = this.db.prepare(`
        SELECT * FROM worker_rollouts WHERE project_id = ? AND region = ? AND ring = ?${lockClause}
      `).get(project, region, ring) as Row | undefined;
      if (!current) {
        if (input.expectedRevision !== 0) throw new Error("Rollout ещё не существует; expectedRevision должен быть 0");
        if (input.percentage !== 100) {
          throw new Error("Первый release для ring должен быть развёрнут на 100%; staged rollout требует fallback release");
        }
        const id = randomUUID();
        this.db.prepare(`
          INSERT INTO worker_rollouts(
            id, project_id, release_id, fallback_release_id, region, ring,
            percentage, revision, status, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, 1, 'active', ?, ?, ?)
        `).run(id, project, releaseId, region, ring, input.percentage, actor.slice(0, 200), timestamp, timestamp);
      } else {
        if (Number(current.revision) !== input.expectedRevision) {
          throw new Error("Rollout изменился; обновите данные и повторите optimistic update");
        }
        const fallback = current.release_id === releaseId
          ? current.fallback_release_id
          : current.release_id;
        this.db.prepare(`
          UPDATE worker_rollouts SET
            release_id = ?, fallback_release_id = ?, percentage = ?, revision = revision + 1,
            status = 'active', created_by = ?, updated_at = ?
          WHERE id = ? AND revision = ?
        `).run(
          releaseId,
          fallback ?? null,
          input.percentage,
          actor.slice(0, 200),
          timestamp,
          String(current.id),
          input.expectedRevision,
        );
      }
      const row = this.db.prepare(`
        SELECT wr.*, r.version, r.artifact_digest,
          fr.version AS fallback_version, fr.artifact_digest AS fallback_artifact_digest
        FROM worker_rollouts wr
        JOIN worker_releases r ON r.id = wr.release_id
        LEFT JOIN worker_releases fr ON fr.id = wr.fallback_release_id
        WHERE wr.project_id = ? AND wr.region = ? AND wr.ring = ?
      `).get(project, region, ring) as Row;
      this.addEvent(null, null, null, "warn", "fleet.worker_rollout.updated", "Staged worker rollout обновлён", {
        projectId: project,
        actor: actor.slice(0, 200),
        releaseId,
        fallbackReleaseId: row.fallback_release_id,
        region,
        ring,
        percentage: input.percentage,
        revision: Number(row.revision),
      });
      return this.workerRolloutDto(row);
    });
    return rollout;
  }

  listWorkerRollouts(projectId = "default"): Array<Record<string, unknown>> {
    const project = this.requireProject(projectId);
    return (this.db.prepare(`
      SELECT wr.*, r.version, r.artifact_digest,
        fr.version AS fallback_version, fr.artifact_digest AS fallback_artifact_digest
      FROM worker_rollouts wr
      JOIN worker_releases r ON r.id = wr.release_id
      LEFT JOIN worker_releases fr ON fr.id = wr.fallback_release_id
      WHERE wr.project_id = ? ORDER BY wr.region, wr.ring
    `).all(project) as Row[]).map((row) => this.workerRolloutDto(row));
  }

  setNodeRolloutRing(nodeId: string, ringValue: string, actor = "system"): Record<string, unknown> | null {
    const ring = fleetIdentifier(ringValue, "rollout ring");
    const timestamp = nowIso();
    const result = this.db.prepare("UPDATE nodes SET rollout_ring = ?, updated_at = ? WHERE id = ?")
      .run(ring, timestamp, nodeId);
    if (result.changes !== 1) return null;
    this.addEvent(null, null, nodeId, "warn", "fleet.node_ring.updated", "Rollout ring worker-узла обновлён", {
      actor: actor.slice(0, 200),
      nodeId,
      ring,
      region: this.region,
    });
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as Row;
    return this.nodeDto(row);
  }

  getFleetSnapshot(projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const staleBefore = new Date(Date.now() - 15_000).toISOString();
    const replicas = (this.db.prepare(`
      SELECT * FROM coordinator_replicas
      WHERE region = ? AND residency_domain = ?
      ORDER BY instance_id
    `).all(this.region, this.residencyDomain) as Row[]).map((row) => ({
      instanceId: String(row.instance_id),
      region: String(row.region),
      residencyDomain: String(row.residency_domain),
      stateStoreDriver: String(row.state_store_driver),
      status: row.status === "ready" && String(row.last_seen) >= staleBefore ? "ready" : "stale",
      startedAt: String(row.started_at),
      lastSeen: String(row.last_seen),
    }));
    const queues = (this.db.prepare(`
      SELECT queue_name, region, status, COUNT(*) AS count
      FROM runs WHERE project_id = ?
      GROUP BY queue_name, region, status
      ORDER BY queue_name, region, status
    `).all(project) as Row[]).map((row) => ({
      queueName: String(row.queue_name),
      region: String(row.region),
      status: String(row.status),
      count: Number(row.count),
    }));
    const outbox = this.auditExportStatus(project);
    return {
      generatedAt: nowIso(),
      cell: {
        instanceId: this.coordinatorInstanceId,
        region: this.region,
        residencyDomain: this.residencyDomain,
        stateStoreDriver: this.stateStoreDriver,
        haReady: this.stateStoreDriver === "postgresql" && replicas.filter((replica) => replica.status === "ready").length >= 2,
      },
      projectId: project,
      policy: this.getProjectFleetPolicy(project),
      queues,
      replicas,
      releases: this.listWorkerReleases(),
      rollouts: this.listWorkerRollouts(project),
      auditExport: outbox,
    };
  }

  stateStoreSnapshot(): Record<string, unknown> {
    const probe = this.db.prepare("SELECT 1 AS healthy").get() as Row | undefined;
    if (Number(probe?.healthy) !== 1) throw new Error("State store health probe failed");
    const staleBefore = new Date(Date.now() - 15_000).toISOString();
    const replicaRow = this.db.prepare(`
      SELECT COUNT(*) AS ready_replicas
      FROM coordinator_replicas
      WHERE region = ? AND residency_domain = ?
        AND state_store_driver = ? AND status = 'ready' AND last_seen >= ?
    `).get(this.region, this.residencyDomain, this.stateStoreDriver, staleBefore) as Row | undefined;
    const readyReplicas = Number(replicaRow?.ready_replicas ?? 0);
    const postgresSchema = this.stateStoreDriver === "postgresql"
      ? this.db.prepare(`
          SELECT version, contract_id, admission_status, admission_report_sha256, admission_checked_at
          FROM agat_schema_migrations ORDER BY version DESC LIMIT 1
        `).get() as Row | undefined
      : undefined;
    return {
      driver: this.stateStoreDriver,
      instanceId: this.coordinatorInstanceId,
      region: this.region,
      residencyDomain: this.residencyDomain,
      reachable: true,
      readyReplicas,
      haReady: this.stateStoreDriver === "postgresql" && readyReplicas >= 2,
      ...(postgresSchema ? {
        schemaVersion: Number(postgresSchema.version),
        schemaContract: String(postgresSchema.contract_id),
        admissionStatus: String(postgresSchema.admission_status),
        admissionReportSha256: String(postgresSchema.admission_report_sha256 ?? ""),
        admissionCheckedAt: String(postgresSchema.admission_checked_at ?? ""),
      } : {}),
    };
  }

  private normalizeWorkerReleaseManifest(input: WorkerReleaseManifest): WorkerReleaseManifest {
    if (!input || input.schemaVersion !== 1) throw new Error("Worker release manifest schemaVersion должен быть 1");
    const releaseId = fleetIdentifier(input.releaseId, "releaseId");
    const version = requiredAgentText(input.version, "Worker release version", 80);
    if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/.test(version)) throw new Error("Worker release version имеет недопустимый формат");
    const artifactDigest = workerArtifactDigest(input.artifactDigest);
    if (!Array.isArray(input.platforms) || input.platforms.length === 0 || input.platforms.length > 16) {
      throw new Error("Worker release platforms должен содержать 1..16 platform family");
    }
    const platforms = [...new Set(input.platforms.map((platform) => fleetIdentifier(platform, "Worker platform")))].sort();
    const issuedAt = new Date(input.issuedAt).toISOString();
    if (new Date(issuedAt).getTime() > Date.now() + 300_000) throw new Error("Worker release issuedAt находится в будущем");
    const expiresAt = input.expiresAt ? new Date(input.expiresAt).toISOString() : null;
    if (expiresAt && expiresAt <= nowIso()) throw new Error("Worker release уже истёк");
    const metadataEntries = Object.entries(input.metadata ?? {});
    if (metadataEntries.length > 32) throw new Error("Worker release metadata содержит больше 32 полей");
    const metadata = Object.fromEntries(metadataEntries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, value]) => {
      const normalizedKey = fleetIdentifier(key, "Worker release metadata key");
      if (typeof value !== "string" || value.length > 500 || /[\r\n\0]/.test(value)) {
        throw new Error(`Worker release metadata ${normalizedKey} некорректна`);
      }
      return [normalizedKey, value];
    }));
    return { schemaVersion: 1, releaseId, version, artifactDigest, platforms, issuedAt, expiresAt, metadata };
  }

  private verifyWorkerProvenance(
    envelope: RegisterWorkerReleaseInput["provenance"],
    manifest: WorkerReleaseManifest,
  ): { serialized: string; sha256: string; keyId: string; signature: string } | null {
    if (!envelope) {
      if (this.requireWorkerProvenance) {
        throw new Error("Worker release требует verified OCI/SLSA provenance admission");
      }
      return null;
    }
    const input = envelope.statement;
    if (!input || input.schemaVersion !== 1) {
      throw new Error("Worker provenance statement schemaVersion должен быть 1");
    }
    const httpsUri = (value: unknown, field: string): string => {
      const normalized = requiredAgentText(value, field, 2_048);
      let parsed: URL;
      try {
        parsed = new URL(normalized);
      } catch {
        throw new Error(`${field} должен быть абсолютным HTTPS URL`);
      }
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
        throw new Error(`${field} должен быть HTTPS URL без credentials и fragment`);
      }
      return parsed.toString();
    };
    const policyId = fleetIdentifier(input.policyId, "Worker provenance policyId");
    const subjectDigest = workerArtifactDigest(input.subjectDigest);
    if (subjectDigest !== manifest.artifactDigest) {
      throw new Error("Worker provenance subject digest не совпадает с release artifact digest");
    }
    const ociRepository = requiredAgentText(input.ociRepository, "OCI repository", 512).toLowerCase();
    if (!/^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/.test(ociRepository)
      || ociRepository.includes("@") || ociRepository.includes("//")) {
      throw new Error("OCI repository должен быть immutable registry/repository reference без tag/digest");
    }
    if (input.predicateType !== "https://slsa.dev/provenance/v1") {
      throw new Error("Worker provenance требует SLSA provenance/v1 predicate");
    }
    const builderId = httpsUri(input.builderId, "Worker provenance builderId");
    const buildType = httpsUri(input.buildType, "Worker provenance buildType");
    const sourceRepository = httpsUri(input.sourceRepository, "Worker provenance sourceRepository");
    const sourceCommit = requiredAgentText(input.sourceCommit, "Worker provenance sourceCommit", 64).toLowerCase();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sourceCommit)) {
      throw new Error("Worker provenance sourceCommit должен быть full 40/64 hex digest");
    }
    const sigstoreBundleSha256 = requiredAgentText(
      input.sigstoreBundleSha256,
      "Sigstore bundle SHA-256",
      64,
    ).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sigstoreBundleSha256)) {
      throw new Error("Sigstore bundle SHA-256 должен содержать 64 hex символа");
    }
    const verifiedAt = new Date(input.verifiedAt).toISOString();
    const expiresAt = new Date(input.expiresAt).toISOString();
    const verifiedTime = new Date(verifiedAt).getTime();
    const expiresTime = new Date(expiresAt).getTime();
    if (verifiedTime > Date.now() + 300_000 || expiresTime <= Date.now() || expiresTime <= verifiedTime) {
      throw new Error("Worker provenance admission находится в будущем или уже истёк");
    }
    if (expiresTime - verifiedTime > 31 * 24 * 60 * 60 * 1_000) {
      throw new Error("Worker provenance admission не может быть действителен дольше 31 дня");
    }
    const statement: WorkerProvenanceStatement = {
      schemaVersion: 1,
      policyId,
      subjectDigest,
      ociRepository,
      predicateType: "https://slsa.dev/provenance/v1",
      builderId,
      buildType,
      sourceRepository,
      sourceCommit,
      sigstoreBundleSha256,
      verifiedAt,
      expiresAt,
    };
    const keyId = fleetIdentifier(envelope.keyId, "Worker provenance keyId");
    const publicKey = this.workerProvenancePublicKeys.get(keyId);
    if (!publicKey) throw new Error(`Worker provenance key ${keyId} не входит в configured trust roots`);
    const key = ed25519PublicKey(publicKey, `Worker provenance key ${keyId}`);
    const signature = canonicalBase64(envelope.signature, "Worker provenance signature", 128);
    if (signature.byteLength !== 64) throw new Error("Worker provenance signature должна содержать 64 байта");
    const serialized = canonicalJson(statement);
    if (!verifySignature(null, Buffer.from(serialized, "utf8"), key, signature)) {
      throw new Error("Worker provenance admission signature не прошла Ed25519 verification");
    }
    return { serialized, sha256: sha256Text(serialized), keyId, signature: envelope.signature };
  }

  private verifyWorkerReleaseIdentity(identity: WorkerReleaseIdentity | undefined, platform: string): Row | null {
    if (!identity) {
      if (this.requireSignedWorkerReleases) throw new Error("Worker должен предъявить signed release identity");
      return null;
    }
    const releaseId = fleetIdentifier(identity.releaseId, "releaseId");
    const digest = workerArtifactDigest(identity.artifactDigest);
    const keyId = fleetIdentifier(identity.keyId, "release keyId");
    canonicalBase64(identity.signature, "release signature", 128);
    const release = this.db.prepare("SELECT * FROM worker_releases WHERE id = ?").get(releaseId) as Row | undefined;
    if (!release || release.status !== "active") throw new Error("Worker release не зарегистрирован или отозван");
    if (release.artifact_digest !== digest || release.key_id !== keyId || release.signature !== identity.signature) {
      throw new Error("Worker release identity не совпадает с подписанным manifest");
    }
    if (typeof release.expires_at === "string" && release.expires_at <= nowIso()) throw new Error("Worker release истёк");
    const manifest = parseJson<WorkerReleaseManifest | null>(release.manifest_json, null);
    if (!manifest) throw new Error("Worker release manifest повреждён");
    const family = this.workerPlatformFamily(platform);
    if (!manifest.platforms.includes(family)) {
      throw new Error(`Worker release не подписан для platform family ${family}`);
    }
    const publicKey = this.workerReleasePublicKeys.get(keyId);
    if (!publicKey) throw new Error(`Worker release key ${keyId} больше не доверен`);
    const key = ed25519PublicKey(publicKey, `Worker release key ${keyId}`);
    const signature = canonicalBase64(identity.signature, "release signature", 128);
    if (!verifySignature(null, Buffer.from(String(release.manifest_json), "utf8"), key, signature)) {
      throw new Error("Worker release signature не прошла повторную verification");
    }
    if (this.requireWorkerProvenance) {
      if (Number(release.provenance_verified ?? 0) !== 1
        || typeof release.provenance_json !== "string"
        || typeof release.provenance_sha256 !== "string"
        || sha256Text(release.provenance_json) !== release.provenance_sha256) {
        throw new Error("Worker release не имеет целостной verified OCI provenance");
      }
      const provenance = parseJson<WorkerProvenanceStatement | null>(release.provenance_json, null);
      if (!provenance || provenance.subjectDigest !== digest || provenance.expiresAt <= nowIso()) {
        throw new Error("Worker release OCI provenance повреждена или истекла");
      }
      const provenanceKeyId = String(release.provenance_key_id ?? "");
      const provenancePublicKey = this.workerProvenancePublicKeys.get(provenanceKeyId);
      if (!provenancePublicKey) throw new Error(`Worker provenance key ${provenanceKeyId} больше не доверен`);
      const provenanceKey = ed25519PublicKey(provenancePublicKey, `Worker provenance key ${provenanceKeyId}`);
      const provenanceSignature = canonicalBase64(release.provenance_signature, "Worker provenance signature", 128);
      if (!verifySignature(null, Buffer.from(release.provenance_json, "utf8"), provenanceKey, provenanceSignature)) {
        throw new Error("Worker provenance signature не прошла повторную verification");
      }
    }
    return release;
  }

  issueWorkerRuntimeAttestationChallenge(
    input: WorkerRuntimeAttestationChallengeInput,
  ): WorkerRuntimeAttestationChallenge {
    const workerName = requiredAgentText(input.name, "Worker name", 200);
    const platform = requiredAgentText(input.platform, "Worker platform", 500);
    const architecture = requiredAgentText(input.architecture ?? "unknown", "Worker architecture", 120);
    const region = fleetIdentifier(input.region, "Worker region", this.region);
    const residencyDomain = fleetIdentifier(input.residencyDomain, "Worker residencyDomain", this.residencyDomain);
    if (region !== this.region || residencyDomain !== this.residencyDomain) {
      throw new Error(`Worker attestation challenge принадлежит HA-cell ${this.region}/${this.residencyDomain}`);
    }
    const release = this.verifyWorkerReleaseIdentity(input.release, platform);
    if (!release
      || Number(release.provenance_verified ?? 0) !== 1
      || typeof release.provenance_sha256 !== "string") {
      throw new Error("Runtime attestation challenge требует release с verified OCI provenance");
    }
    const id = randomUUID();
    const challenge = createToken(32);
    const challengeSha256 = hashToken(challenge);
    const timestamp = nowIso();
    const expiresAt = futureIso(this.workerRuntimeChallengeTtlSeconds);
    this.db.prepare(`
      INSERT INTO worker_runtime_attestation_challenges(
        id, challenge_hash, node_name, platform, architecture, region, residency_domain,
        release_id, release_digest, provenance_sha256, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?)
    `).run(
      id,
      challengeSha256,
      workerName,
      platform,
      architecture,
      region,
      residencyDomain,
      String(release.id),
      String(release.artifact_digest),
      String(release.provenance_sha256),
      expiresAt,
      timestamp,
    );
    this.addEvent(null, null, null, "info", "fleet.worker_attestation.challenge_issued", "Runtime attestation challenge выдан", {
      releaseId: String(release.id),
      artifactDigest: String(release.artifact_digest),
      provenanceSha256: String(release.provenance_sha256),
      region,
      residencyDomain,
    });
    return {
      schemaVersion: 1,
      id,
      challenge,
      challengeSha256,
      expiresAt,
      binding: {
        workerName,
        platform,
        architecture,
        region,
        residencyDomain,
        releaseId: String(release.id),
        artifactDigest: String(release.artifact_digest),
        provenanceSha256: String(release.provenance_sha256),
      },
    };
  }

  finishWorkerRuntimeAttestationChallenge(challengeId: string, errorMessage: string): void {
    const normalized = errorMessage.slice(0, 500);
    this.db.prepare(`
      UPDATE worker_runtime_attestation_challenges
      SET status = 'failed', failure_reason = ?, consumed_at = ?
      WHERE id = ? AND status = 'issued'
    `).run(normalized, nowIso(), challengeId);
  }

  private consumeWorkerRuntimeAttestation(
    challengeId: string | undefined,
    envelope: WorkerRuntimeAttestationEnvelope | undefined,
    registration: WorkerRegistration,
    release: Row | null,
  ): {
    provider: string;
    keyId: string;
    workloadIdentity: string;
    claimsJson: string;
    attestedAt: string;
    expiresAt: string;
    provenanceSha256: string;
  } | null {
    if (!challengeId && !envelope) {
      if (this.requireWorkerRuntimeAttestation) {
        throw new Error("Worker должен предъявить fresh runtime attestation");
      }
      return null;
    }
    if (!challengeId || !envelope || !release) {
      throw new Error("Runtime attestation требует challenge, evidence и signed release");
    }
    const normalizedChallengeId = fleetIdentifier(challengeId, "Runtime attestation challengeId");
    const challenge = this.db.prepare(`
      SELECT * FROM worker_runtime_attestation_challenges WHERE id = ?
    `).get(normalizedChallengeId) as Row | undefined;
    if (!challenge || challenge.status !== "issued") {
      throw new Error("Runtime attestation challenge не найден, уже использован или закрыт");
    }
    const timestamp = nowIso();
    if (String(challenge.expires_at) <= timestamp) throw new Error("Runtime attestation challenge истёк");
    const input = envelope.statement;
    if (!input || input.schemaVersion !== 1) {
      throw new Error("Runtime attestation statement schemaVersion должен быть 1");
    }
    const workerName = requiredAgentText(input.workerName, "Attested worker name", 200);
    const platform = requiredAgentText(input.platform, "Attested worker platform", 500);
    const architecture = requiredAgentText(input.architecture, "Attested worker architecture", 120);
    const region = fleetIdentifier(input.region, "Attested worker region");
    const residencyDomain = fleetIdentifier(input.residencyDomain, "Attested worker residencyDomain");
    const releaseId = fleetIdentifier(input.releaseId, "Attested worker releaseId");
    const artifactDigest = workerArtifactDigest(input.artifactDigest);
    const provenanceSha256 = requiredAgentText(input.provenanceSha256, "Attested provenance SHA-256", 64).toLowerCase();
    const challengeSha256 = requiredAgentText(input.challengeSha256, "Attestation challenge SHA-256", 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(challengeSha256) || !/^[0-9a-f]{64}$/.test(provenanceSha256)) {
      throw new Error("Runtime attestation hashes должны содержать 64 hex символа");
    }
    if (workerName !== registration.name.trim()
      || workerName !== challenge.node_name
      || platform !== registration.platform
      || platform !== challenge.platform
      || architecture !== (registration.architecture ?? "unknown")
      || architecture !== challenge.architecture
      || region !== challenge.region
      || residencyDomain !== challenge.residency_domain
      || releaseId !== release.id
      || releaseId !== challenge.release_id
      || artifactDigest !== release.artifact_digest
      || artifactDigest !== challenge.release_digest
      || provenanceSha256 !== release.provenance_sha256
      || provenanceSha256 !== challenge.provenance_sha256
      || challengeSha256 !== challenge.challenge_hash) {
      throw new Error("Runtime attestation не совпадает с одноразовым challenge/release binding");
    }
    const provider = fleetIdentifier(input.provider, "Runtime attestation provider");
    if (!this.workerRuntimeAttestationProviders.has(provider)) {
      throw new Error(`Runtime attestation provider ${provider} запрещён policy`);
    }
    const workloadIdentity = requiredAgentText(input.workloadIdentity, "Attested workload identity", 2_048);
    if (!this.workerRuntimeIdentityPrefixes.some((prefix) => workloadIdentity.startsWith(prefix))) {
      throw new Error("Runtime workload identity не входит в configured trust-domain prefixes");
    }
    let workloadUri: URL;
    try {
      workloadUri = new URL(workloadIdentity);
    } catch {
      throw new Error("Runtime workload identity должен быть абсолютным URI");
    }
    if (workloadUri.username || workloadUri.password || workloadUri.search || workloadUri.hash) {
      throw new Error("Runtime workload identity не должен содержать credentials, query или fragment");
    }
    const selectorSha256 = requiredAgentText(input.selectorSha256, "Attested selector SHA-256", 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(selectorSha256)) {
      throw new Error("Attested selector SHA-256 должен содержать 64 hex символа");
    }
    const imageDigest = workerArtifactDigest(input.imageDigest);
    if (imageDigest !== artifactDigest) {
      throw new Error("Runtime-attested image digest не совпадает с release OCI digest");
    }
    if (typeof input.hardwareBacked !== "boolean") {
      throw new Error("Runtime attestation hardwareBacked должен быть boolean");
    }
    const issuedAt = new Date(input.issuedAt).toISOString();
    const expiresAt = new Date(input.expiresAt).toISOString();
    const issuedTime = new Date(issuedAt).getTime();
    const expiresTime = new Date(expiresAt).getTime();
    if (issuedTime > Date.now() + 60_000
      || issuedTime < Date.now() - 300_000
      || expiresTime <= Date.now()
      || expiresTime <= issuedTime) {
      throw new Error("Runtime attestation не fresh или уже истекла");
    }
    if (expiresTime - issuedTime > this.workerRuntimeMaxLifetimeSeconds * 1_000) {
      throw new Error("Runtime attestation превышает maximum configured lifetime");
    }
    const statement = {
      schemaVersion: 1 as const,
      challengeSha256,
      workerName,
      platform,
      architecture,
      region,
      residencyDomain,
      releaseId,
      artifactDigest,
      provenanceSha256,
      provider,
      workloadIdentity,
      selectorSha256,
      imageDigest,
      hardwareBacked: input.hardwareBacked,
      issuedAt,
      expiresAt,
    };
    const keyId = fleetIdentifier(envelope.keyId, "Runtime attestation keyId");
    const publicKey = this.workerRuntimeAttestationPublicKeys.get(keyId);
    if (!publicKey) throw new Error(`Runtime attestation key ${keyId} не входит в configured trust roots`);
    const key = ed25519PublicKey(publicKey, `Runtime attestation key ${keyId}`);
    const signature = canonicalBase64(envelope.signature, "Runtime attestation signature", 128);
    if (signature.byteLength !== 64
      || !verifySignature(null, Buffer.from(canonicalJson(statement), "utf8"), key, signature)) {
      throw new Error("Runtime attestation signature не прошла Ed25519 verification");
    }
    const consumed = this.db.prepare(`
      UPDATE worker_runtime_attestation_challenges
      SET status = 'consumed', consumed_at = ?, failure_reason = NULL
      WHERE id = ? AND status = 'issued' AND expires_at > ?
    `).run(timestamp, normalizedChallengeId, timestamp);
    if (consumed.changes !== 1) throw new Error("Runtime attestation challenge уже использован или истёк");
    return {
      provider,
      keyId,
      workloadIdentity,
      claimsJson: canonicalJson(statement),
      attestedAt: issuedAt,
      expiresAt,
      provenanceSha256,
    };
  }

  private workerRuntimeAttestationFresh(node: Row): boolean {
    if (node.trust_kind === "hardware_attested") return true;
    if (!this.requireWorkerRuntimeAttestation) return true;
    return Number(node.runtime_attestation_verified ?? 0) === 1
      && node.trust_kind === "runtime_attested"
      && typeof node.runtime_attestation_expires_at === "string"
      && node.runtime_attestation_expires_at > nowIso();
  }

  private workerStoredReleaseFresh(node: Row): boolean {
    if (node.trust_kind === "hardware_attested") return true;
    if (!this.requireSignedWorkerReleases && !this.requireWorkerProvenance) return true;
    if (Number(node.release_verified ?? 0) !== 1) return false;
    try {
      return Boolean(this.verifyWorkerReleaseIdentity({
        releaseId: String(node.release_id ?? ""),
        artifactDigest: String(node.release_digest ?? ""),
        keyId: String(node.release_key_id ?? ""),
        signature: String(node.release_signature ?? ""),
      }, String(node.platform ?? "linux")));
    } catch {
      return false;
    }
  }

  private cleanupWorkerRuntimeAttestationChallenges(): void {
    const timestamp = nowIso();
    this.db.prepare(`
      UPDATE worker_runtime_attestation_challenges
      SET status = 'expired', failure_reason = COALESCE(failure_reason, 'Challenge expired'), consumed_at = ?
      WHERE status = 'issued' AND expires_at <= ?
    `).run(timestamp, timestamp);
    const retentionCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1_000).toISOString();
    this.db.prepare(`
      DELETE FROM worker_runtime_attestation_challenges
      WHERE status IN ('consumed', 'failed', 'expired')
        AND COALESCE(consumed_at, expires_at) < ?
    `).run(retentionCutoff);
  }

  private workerPlatformFamily(platform: string): string {
    const normalized = platform.toLowerCase();
    if (normalized.includes("android")) return "android";
    if (normalized.includes("ios") || normalized.includes("iphone") || normalized.includes("ipad")) return "ios";
    if (normalized.includes("darwin") || normalized.includes("macos")) return "darwin";
    if (normalized.includes("windows")) return "windows";
    return "linux";
  }

  private workerEligibleForRollout(node: Row, projectId: string): boolean {
    if (node.trust_kind === "hardware_attested") return true;
    if (!this.workerStoredReleaseFresh(node) || !this.workerRuntimeAttestationFresh(node)) return false;
    const rollout = this.db.prepare(`
      SELECT wr.*, target.status AS target_status, target.expires_at AS target_expires_at,
        fallback.status AS fallback_status, fallback.expires_at AS fallback_expires_at
      FROM worker_rollouts wr
      JOIN worker_releases target ON target.id = wr.release_id
      LEFT JOIN worker_releases fallback ON fallback.id = wr.fallback_release_id
      WHERE wr.project_id = ? AND wr.region = ? AND wr.ring = ? AND wr.status = 'active'
    `).get(projectId, String(node.region), String(node.rollout_ring ?? "stable")) as Row | undefined;
    if (!rollout) return !this.requireSignedWorkerReleases;
    if (Number(node.release_verified ?? 0) !== 1) return false;
    const bucket = Number.parseInt(sha256Text(`${projectId}:${String(node.id)}:${String(rollout.id)}`).slice(0, 8), 16) % 100;
    const targetCohort = bucket < Number(rollout.percentage);
    const expectedRelease = targetCohort || !rollout.fallback_release_id
      ? String(rollout.release_id)
      : String(rollout.fallback_release_id);
    const expectedStatus = targetCohort || !rollout.fallback_release_id
      ? rollout.target_status
      : rollout.fallback_status;
    const expectedExpiry = targetCohort || !rollout.fallback_release_id
      ? rollout.target_expires_at
      : rollout.fallback_expires_at;
    return node.release_id === expectedRelease
      && expectedStatus === "active"
      && !(typeof expectedExpiry === "string" && expectedExpiry <= nowIso());
  }

  private workerReleaseDto(row: Row): Record<string, unknown> {
    return {
      id: String(row.id),
      version: String(row.version),
      artifactDigest: String(row.artifact_digest),
      manifest: parseJson<Record<string, unknown>>(row.manifest_json, {}),
      manifestSha256: String(row.manifest_sha256),
      keyId: String(row.key_id),
      signature: String(row.signature),
      provenance: typeof row.provenance_json === "string"
        ? parseJson<Record<string, unknown>>(row.provenance_json, {})
        : null,
      provenanceSha256: typeof row.provenance_sha256 === "string" ? row.provenance_sha256 : null,
      provenanceKeyId: typeof row.provenance_key_id === "string" ? row.provenance_key_id : null,
      provenanceVerified: Number(row.provenance_verified ?? 0) === 1,
      status: String(row.status),
      createdBy: String(row.created_by),
      issuedAt: String(row.issued_at),
      expiresAt: typeof row.expires_at === "string" ? row.expires_at : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private workerRolloutDto(row: Row): Record<string, unknown> {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      releaseId: String(row.release_id),
      version: String(row.version),
      artifactDigest: String(row.artifact_digest),
      fallbackReleaseId: typeof row.fallback_release_id === "string" ? row.fallback_release_id : null,
      fallbackVersion: typeof row.fallback_version === "string" ? row.fallback_version : null,
      fallbackArtifactDigest: typeof row.fallback_artifact_digest === "string" ? row.fallback_artifact_digest : null,
      region: String(row.region),
      ring: String(row.ring),
      percentage: Number(row.percentage),
      revision: Number(row.revision),
      status: String(row.status),
      updatedAt: String(row.updated_at),
    };
  }

  private requireProject(projectId: string): string {
    const normalized = normalizeProjectId(projectId);
    if (!this.db.prepare("SELECT id FROM projects WHERE id = ?").get(normalized)) {
      throw new Error("Проект не найден");
    }
    return normalized;
  }

  listCredentials(projectId = "default"): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    return (this.db
      .prepare("SELECT id, name, type, fields_json, scope_json, created_at, updated_at FROM credentials WHERE project_id = ? ORDER BY name COLLATE NOCASE")
      .all(project) as Row[]).map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      fields: parseJson<string[]>(row.fields_json, []),
      scope: normalizeCredentialScope(parseJson<CreateCredentialInput["scope"]>(row.scope_json, { kind: "project" }), undefined, true),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  createCredential(input: CreateCredentialInput, projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const credential = normalizeCredentialInput(input);
    const id = randomUUID();
    const timestamp = nowIso();
    try {
      this.db.prepare(`
        INSERT INTO credentials(id, name, type, secret_blob, fields_json, scope_json, project_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        credential.name,
        credential.type,
        encryptCredential(credential.data, this.credentialsKey),
        JSON.stringify(Object.keys(credential.data)),
        JSON.stringify(credential.scope),
        project,
        timestamp,
        timestamp,
      );
    } catch (error) {
      if (error instanceof Error && (error.message.includes("UNIQUE constraint failed") || ("code" in error && error.code === "23505"))) {
        throw new Error("Credentials с таким названием уже существуют");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "credential.created", `Созданы credentials «${credential.name}»`, {
      credentialId: id,
      credentialType: credential.type,
      credentialScope: credential.scope.kind,
    });
    return this.listCredentials(project).find((item) => item.id === id)!;
  }

  updateCredential(id: string, input: CreateCredentialInput, projectId = "default"): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      const lockClause = this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : "";
      const existing = this.db.prepare("SELECT id, scope_json, type, secret_blob, updated_at FROM credentials WHERE id = ? AND project_id = ?" + lockClause)
        .get(id, project) as Row | undefined;
      if (!existing) return null;
      const currentScope = normalizeCredentialScope(parseJson<CreateCredentialInput["scope"]>(existing.scope_json, { kind: "project" }), undefined, true);
      const credential = normalizeCredentialInput(input, currentScope);
      const bindings = this.db.prepare("SELECT id, namespace, transport, updated_at FROM mcp_servers WHERE credential_id = ? AND project_id = ? ORDER BY id" + lockClause)
        .all(id, project) as Row[];
      const boundNamespaces = bindings.map((row) => String(row.namespace));
      if (credential.scope.kind === "mcp") {
        const invalidNamespace = boundNamespaces.find((namespace) => !credential.scope.serverNamespaces.includes(namespace));
        if (invalidNamespace) throw new Error(`Scope credentials не разрешает уже привязанный MCP namespace ${invalidNamespace}`);
      }
      const timestamp = mcpRevisionTime(String(existing.updated_at));
      try {
        this.db.prepare(`
          UPDATE credentials
          SET name = ?, type = ?, secret_blob = ?, fields_json = ?, scope_json = ?, updated_at = ?
          WHERE id = ?
        `).run(
          credential.name,
          credential.type,
          encryptCredential(credential.data, this.credentialsKey),
          JSON.stringify(Object.keys(credential.data)),
          JSON.stringify(credential.scope),
          timestamp,
          id,
        );
      } catch (error) {
        if (error instanceof Error && (error.message.includes("UNIQUE constraint failed") || ("code" in error && error.code === "23505"))) {
          throw new Error("Credentials с таким названием уже существуют");
        }
        throw error;
      }
      const sendsCatalogCredential = (scope: typeof currentScope) => scope.kind !== "mcp" || scope.allowCatalog;
      const http = bindings.filter((row) => row.transport === "http");
      if (http.length && (existing.type !== credential.type ||
          sendsCatalogCredential(currentScope) !== sendsCatalogCredential(credential.scope) ||
          !isDeepStrictEqual(decryptCredential(String(existing.secret_blob), this.credentialsKey), credential.data))) {
        for (const row of http) {
          this.db.prepare(`UPDATE mcp_servers SET catalog_json = '[]', last_sync_at = NULL, catalog_expires_at = NULL,
            last_error = NULL, updated_at = ? WHERE id = ? AND project_id = ?`)
            .run(mcpRevisionTime(String(row.updated_at)), String(row.id), project);
        }
      }
      this.addEvent(null, null, null, "info", "credential.updated", `Обновлены credentials «${credential.name}»`, {
        credentialId: id,
        credentialType: credential.type,
        credentialScope: credential.scope.kind,
      });
      return this.listCredentials(project).find((item) => item.id === id)!;
    });
  }

  deleteCredential(id: string, projectId = "default"): boolean {
    const project = this.requireProject(projectId);
    if (!this.db.prepare("SELECT id FROM credentials WHERE id = ? AND project_id = ?").get(id, project)) return false;
    const mcpReference = this.db.prepare("SELECT name FROM mcp_servers WHERE credential_id = ? AND project_id = ? LIMIT 1")
      .get(id, project) as Row | undefined;
    if (mcpReference) throw new Error(`Credentials используются MCP-сервером «${String(mcpReference.name)}»`);
    const used = this.db
      .prepare("SELECT id, name, draft_graph_json FROM processes WHERE project_id = ?")
      .all(project) as Row[];
    const references = used.filter((row) => parseJson<ProcessGraph>(row.draft_graph_json, { nodes: [], edges: [] })
      .nodes.some((node) => node.config.credentialId === id));
    if (references.length > 0) {
      throw new Error(`Credentials используются в процессе «${String(references[0]!.name)}»`);
    }
    const publishedReference = (this.db
      .prepare("SELECT pv.process_id, p.name, pv.graph_json FROM process_versions pv JOIN processes p ON p.id = pv.process_id WHERE p.project_id = ?")
      .all(project) as Row[]).find((row) => parseJson<ProcessGraph>(row.graph_json, { nodes: [], edges: [] })
      .nodes.some((node) => node.config.credentialId === id));
    if (publishedReference) {
      throw new Error(`Credentials используются в опубликованной версии процесса «${String(publishedReference.name)}»`);
    }
    const result = this.db.prepare("DELETE FROM credentials WHERE id = ?").run(id);
    if (Number(result.changes) > 0) {
      this.addEvent(null, null, null, "warn", "credential.deleted", "Credentials удалены", { credentialId: id, projectId: project });
      return true;
    }
    return false;
  }

  private credentialData(id: string, projectId?: string): {
    type: string;
    data: Record<string, string>;
    scope: CredentialScope;
    updatedAt: string;
  } | null {
    const row = projectId
      ? this.db.prepare("SELECT type, secret_blob, scope_json, updated_at FROM credentials WHERE id = ? AND project_id = ?").get(id, normalizeProjectId(projectId)) as Row | undefined
      : this.db.prepare("SELECT type, secret_blob, scope_json, updated_at FROM credentials WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    return {
      type: String(row.type),
      updatedAt: String(row.updated_at),
      data: decryptCredential(String(row.secret_blob), this.credentialsKey),
      scope: normalizeCredentialScope(parseJson<CreateCredentialInput["scope"]>(row.scope_json, { kind: "project" }), undefined, true),
    };
  }

  private httpCredentialData(id: string, projectId: string) {
    const credential = this.credentialData(id, projectId);
    if (credential?.scope.kind === "mcp") {
      throw new Error("MCP-scoped credentials нельзя использовать в HTTP process step");
    }
    return credential;
  }

  private assertMcpCredentialBinding(
    credentialId: string,
    namespace: string,
    projectId: string,
    isolated = false,
  ): void {
    const credential = this.credentialData(credentialId, projectId);
    if (!credential) throw new Error("Credentials MCP-сервера не найдены");
    if (isolated && credential.scope.kind !== "mcp") {
      throw new Error("Изолированный MCP tool принимает только credentials со scope kind=mcp");
    }
    if (credential.scope.kind === "mcp" && !credential.scope.serverNamespaces.includes(namespace)) {
      throw new Error(`Scope credentials не разрешает MCP namespace ${namespace}`);
    }
  }

  private currentMcpPolicy(projectId: string): ActiveMcpPolicy {
    const project = this.requireProject(projectId);
    const row = this.db.prepare(`
      SELECT version, sha256, document_json, actor_display, created_at
      FROM mcp_policy_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1
    `).get(project) as Row | undefined;
    if (!row) {
      const document = normalizeMcpPolicyDocument(DEFAULT_MCP_POLICY);
      return {
        version: 0,
        sha256: mcpPolicySha256(document),
        document,
        actor: "system-default",
        createdAt: "1970-01-01T00:00:00.000Z",
      };
    }
    const document = normalizeMcpPolicyDocument(parseJson<unknown>(row.document_json, DEFAULT_MCP_POLICY));
    const sha256 = mcpPolicySha256(document);
    if (sha256 !== row.sha256) throw new Error("Хэш активной MCP policy не совпадает с документом");
    return {
      version: Number(row.version),
      sha256,
      document,
      actor: String(row.actor_display),
      createdAt: String(row.created_at),
    };
  }

  getMcpEmergencyDenyState(): McpPolicySnapshot["emergencyDeny"] {
    const stored = parseJson<Record<string, unknown>>(this.getSetting("mcp_emergency_deny"), {});
    const executing = Number((this.db.prepare(
      "SELECT COUNT(*) AS count FROM mcp_tool_calls WHERE status = 'executing'",
    ).get() as Row).count);
    return {
      enabled: stored.enabled === true,
      reason: typeof stored.reason === "string" ? stored.reason : "",
      actor: typeof stored.actor === "string" ? stored.actor : null,
      changedAt: typeof stored.changedAt === "string" ? stored.changedAt : null,
      pendingCallsDenied: Number.isFinite(Number(stored.pendingCallsDenied)) ? Number(stored.pendingCallsDenied) : 0,
      executingCalls: executing,
    };
  }

  getMcpPolicySnapshot(projectId = "default"): McpPolicySnapshot {
    return {
      ...this.currentMcpPolicy(projectId),
      emergencyDeny: this.getMcpEmergencyDenyState(),
    };
  }

  private mcpPolicyDecision(input: {
    projectId: string;
    namespace: string;
    toolName: string;
    risk: McpToolRisk;
    legacyPolicy: McpToolPolicy;
    policy?: Pick<ActiveMcpPolicy, "version" | "sha256" | "document">;
    emergencyDeny?: boolean;
  }): McpPolicyDecision {
    const policy = input.policy ?? this.currentMcpPolicy(input.projectId);
    return evaluateMcpPolicy({
      document: policy.document,
      version: policy.version,
      sha256: policy.sha256,
      namespace: input.namespace,
      toolName: input.toolName,
      risk: input.risk,
      legacyPolicy: input.legacyPolicy,
      emergencyDeny: input.emergencyDeny ?? this.getMcpEmergencyDenyState().enabled,
    });
  }

  previewMcpPolicy(documentInput: unknown, projectId = "default"): McpPolicyPreview {
    const project = this.requireProject(projectId);
    const current = this.currentMcpPolicy(project);
    const document = normalizeMcpPolicyDocument(documentInput);
    const candidateSha256 = mcpPolicySha256(document);
    const candidate = { version: current.version + 1, sha256: candidateSha256, document };
    const changes: McpPolicyPreview["changes"] = [];
    let toolsEvaluated = 0;
    let newlyAllowed = 0;
    let newlyDenied = 0;
    let approvalsIncreased = 0;
    let approvalsDecreased = 0;

    for (const server of this.listMcpServers(project)) {
      for (const tool of server.tools as Array<McpCatalogTool & {
        risk: McpToolRisk;
        legacyPolicy: McpToolPolicy;
      }>) {
        toolsEvaluated += 1;
        const before = this.mcpPolicyDecision({
          projectId: project,
          namespace: String(server.namespace),
          toolName: tool.name,
          risk: tool.risk,
          legacyPolicy: tool.legacyPolicy,
          policy: current,
          emergencyDeny: false,
        });
        const after = this.mcpPolicyDecision({
          projectId: project,
          namespace: String(server.namespace),
          toolName: tool.name,
          risk: tool.risk,
          legacyPolicy: tool.legacyPolicy,
          policy: candidate,
          emergencyDeny: false,
        });
        const changed = before.tier !== after.tier
          || before.effect !== after.effect
          || before.approvals !== after.approvals
          || before.ruleId !== after.ruleId;
        if (!changed) continue;
        if (before.effect !== "allow" && after.effect === "allow") newlyAllowed += 1;
        if (before.effect !== "deny" && after.effect === "deny") newlyDenied += 1;
        if (after.approvals > before.approvals) approvalsIncreased += 1;
        if (after.approvals < before.approvals) approvalsDecreased += 1;
        changes.push({
          serverId: String(server.id),
          serverName: String(server.name),
          namespace: String(server.namespace),
          toolName: tool.name,
          publicName: tool.publicName,
          risk: tool.risk,
          before,
          after,
        });
      }
    }
    return {
      baseVersion: current.version,
      baseSha256: current.sha256,
      candidateSha256,
      document,
      changed: current.sha256 !== candidateSha256,
      summary: {
        toolsEvaluated,
        toolsChanged: changes.length,
        newlyAllowed,
        newlyDenied,
        approvalsIncreased,
        approvalsDecreased,
      },
      changes: changes.slice(0, 1_000),
    };
  }

  activateMcpPolicy(
    documentInput: unknown,
    baseSha256: string,
    projectId: string,
    actor: McpDecisionActor,
  ): McpPolicySnapshot {
    const project = this.requireProject(projectId);
    const preview = this.previewMcpPolicy(documentInput, project);
    if (!baseSha256 || baseSha256 !== preview.baseSha256) {
      throw new Error("MCP policy изменилась после preview; выполните preview повторно");
    }
    if (!preview.changed) return this.getMcpPolicySnapshot(project);
    const timestamp = nowIso();
    this.db.prepare(`
      INSERT INTO mcp_policy_versions(
        project_id, version, sha256, document_json, actor_subject, actor_display, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      project,
      preview.baseVersion + 1,
      preview.candidateSha256,
      serializeMcpPolicy(preview.document),
      actor.subject.slice(0, 300),
      actor.display.slice(0, 200),
      timestamp,
    );
    this.addEvent(null, null, null, "warn", "mcp.policy.activated", `Активирована MCP policy v${preview.baseVersion + 1}`, {
      projectId: project,
      version: preview.baseVersion + 1,
      sha256: preview.candidateSha256,
      actor: actor.display.slice(0, 200),
      diff: preview.summary,
    });
    return this.getMcpPolicySnapshot(project);
  }

  setMcpEmergencyDeny(enabled: boolean, reasonValue: string, actor: McpDecisionActor): McpPolicySnapshot["emergencyDeny"] {
    const reason = typeof reasonValue === "string" ? reasonValue.trim().slice(0, 500) : "";
    if (!reason) throw new Error("Причина изменения emergency deny обязательна");
    const timestamp = nowIso();
    return this.transaction(() => {
      const pending = enabled
        ? this.db.prepare("SELECT id, run_id, stage_id, node_id, public_name FROM mcp_tool_calls WHERE status = 'waiting_approval'")
          .all() as Row[]
        : [];
      for (const call of pending) {
        this.db.prepare(`
          UPDATE mcp_tool_calls SET status = 'rejected', error = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND status = 'waiting_approval'
        `).run(`Emergency deny: ${reason}`, timestamp, timestamp, String(call.id));
        this.addEvent(
          String(call.run_id),
          String(call.stage_id),
          typeof call.node_id === "string" ? call.node_id : null,
          "error",
          "mcp.call.emergency_denied",
          `MCP-вызов ${String(call.public_name)} остановлен emergency deny`,
          { callId: call.id, tool: call.public_name, actor: actor.display.slice(0, 200), reason },
        );
      }
      const state = {
        enabled,
        reason,
        actor: actor.display.slice(0, 200),
        changedAt: timestamp,
        pendingCallsDenied: pending.length,
      };
      this.db.prepare(`
        INSERT INTO settings(key, value, updated_at) VALUES ('mcp_emergency_deny', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(JSON.stringify(state), timestamp);
      this.addEvent(null, null, null, enabled ? "error" : "warn", enabled ? "mcp.emergency_deny.enabled" : "mcp.emergency_deny.disabled", enabled
        ? "Централизованный emergency deny для MCP включён"
        : "Централизованный emergency deny для MCP снят", {
        actor: actor.display.slice(0, 200),
        reason,
        pendingCallsDenied: pending.length,
      });
      return this.getMcpEmergencyDenyState();
    });
  }

  listMcpServers(projectId = "default"): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    const activePolicy = this.currentMcpPolicy(project);
    const emergencyDeny = this.getMcpEmergencyDenyState().enabled;
    const policies = this.db.prepare(`
      SELECT p.server_id, p.tool_name, p.policy
      FROM mcp_tool_policies p JOIN mcp_servers s ON s.id = p.server_id
      WHERE s.project_id = ?
    `).all(project) as Row[];
    const policyMap = new Map(policies.map((row) => [`${String(row.server_id)}\0${String(row.tool_name)}`, String(row.policy) as McpToolPolicy]));
    const servers = (this.db.prepare(`
      SELECT s.*,
        (SELECT c.updated_at FROM credentials c WHERE c.id = s.credential_id AND c.project_id = s.project_id) AS credential_revision,
        (SELECT COUNT(*) FROM mcp_tool_calls c WHERE c.server_id = s.id) AS total_calls,
        (SELECT COUNT(*) FROM mcp_tool_calls c WHERE c.server_id = s.id AND c.status = 'waiting_approval') AS waiting_calls
      FROM mcp_servers s WHERE s.project_id = ?
      ORDER BY s.name COLLATE NOCASE
    `).all(project) as Row[]).map((row) => {
      const trustAnnotations = Number(row.trust_annotations) === 1;
      const defaultPolicy = String(row.default_policy) as McpServerConnection["defaultPolicy"];
      const sandbox = parseJson<NonNullable<McpServerConnection["sandbox"]> | null>(row.sandbox_summary_json, null);
      const { tools: catalog, issue } = readMcpCatalog(row.catalog_json, row.transport, sandbox);
      const tools = catalog.map((tool) => {
        const risk = mcpToolRisk(tool.annotations, trustAnnotations);
        const override = policyMap.get(`${String(row.id)}\0${tool.name}`) ?? null;
        const legacyPolicy = effectiveMcpPolicy(defaultPolicy, override, risk);
        const decision = this.mcpPolicyDecision({
          projectId: project,
          namespace: String(row.namespace),
          toolName: tool.name,
          risk,
          legacyPolicy,
          policy: activePolicy,
          emergencyDeny,
        });
        return {
          ...tool,
          risk,
          legacyPolicy,
          nameConflict: undefined as true | undefined,
          policy: decision.effect,
          policyOverride: override,
          decision,
          riskTier: decision.tier,
          requiredApprovals: decision.approvals,
          policyVersion: decision.policyVersion,
          policySha256: decision.policySha256,
          policyReason: decision.reason,
        };
      });
      return {
        id: row.id,
        name: row.name,
        namespace: row.namespace,
        transport: row.transport,
        endpoint: row.endpoint,
        sandbox,
        requiresToolReview: row.transport !== "http" && !!issue,
        settingsRevision: mcpSettingsRevision(row),
        managedStdio: isManagedStdio(sandbox),
        credentialId: row.credential_id,
        credentialUpdatedAt: row.credential_revision ?? null,
        hasCredential: typeof row.credential_id === "string" && Boolean(row.credential_id),
        enabled: Number(row.enabled) === 1,
        trustAnnotations,
        allowInsecureHttp: Number(row.allow_insecure_http) === 1,
        protocolVersion: row.protocol_version,
        defaultPolicy,
        catalogTtlSeconds: Math.max(30, Math.trunc(Number(row.catalog_ttl_ms) / 1_000)),
        catalogScope: row.catalog_scope,
        catalogExpiresAt: row.catalog_expires_at,
        lastSyncAt: row.last_sync_at,
        lastError: row.last_error != null ? String(row.last_error).trim() || "Ошибка синхронизации MCP" : issue ?? null,
        tools,
        totalCalls: Number(row.total_calls),
        waitingCalls: Number(row.waiting_calls),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
    // Distinct namespaces can still produce the same model-visible name,
    // e.g. a__b + c versus a + b__c. Do not resolve by display order.
    const names = new Map<string, number>();
    for (const server of servers) {
      if (!server.enabled || server.lastError != null) continue;
      for (const { publicName } of server.tools) names.set(publicName, (names.get(publicName) ?? 0) + 1);
    }
    for (const server of servers) {
      for (const tool of server.tools) {
        if ((names.get(tool.publicName) ?? 0) < 2) continue;
        tool.nameConflict = true;
        tool.policy = "deny";
        tool.requiredApprovals = 0;
        tool.policyReason = "Публичное имя инструмента совпадает у нескольких серверов MCP. Уточните namespace.";
        tool.decision = { ...tool.decision, effect: "deny", reason: tool.policyReason, approvals: 0 };
      }
    }
    return servers;
  }

  listRecentMcpToolCalls(projectId = "default", limit = 100): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    return (this.db.prepare(`
      SELECT id, run_id, stage_id, server_id, server_name, transport, sandbox_profile_sha256,
        tool_name, public_name,
        risk, risk_tier, legacy_policy, policy, required_approvals, policy_version,
        policy_sha256, policy_rule_id, policy_reason, status, arguments_summary_json,
        preview_diff_json, result_sha256, result_bytes,
        error, decision_actor, decision_at, created_at, expires_at, started_at, completed_at, updated_at
      FROM mcp_tool_calls WHERE project_id = ?
      ORDER BY created_at DESC LIMIT ?
    `).all(project, Math.max(1, Math.min(500, Math.trunc(limit)))) as Row[]).map((row) => {
      const approvals = this.db.prepare(`
        SELECT actor_display FROM mcp_tool_call_approvals
        WHERE call_id = ? AND decision = 'approve' ORDER BY created_at, actor_subject
      `).all(String(row.id)) as Row[];
      return {
      callId: row.id,
      runId: row.run_id,
      stageId: row.stage_id,
      serverId: row.server_id,
      serverName: row.server_name,
      transport: row.transport,
      sandboxProfileSha256: row.sandbox_profile_sha256,
      toolName: row.tool_name,
      publicName: row.public_name,
      risk: row.risk,
      riskTier: row.risk_tier,
      legacyPolicy: row.legacy_policy,
      policy: row.policy,
      requiredApprovals: Number(row.required_approvals),
      approvalCount: approvals.length,
      approvers: approvals.map((approval) => String(approval.actor_display)),
      policyVersion: Number(row.policy_version),
      policySha256: row.policy_sha256,
      policyRuleId: row.policy_rule_id,
      policyReason: row.policy_reason,
      status: row.status,
      arguments: parseJson<Record<string, unknown>>(row.arguments_summary_json, {}),
      previewDiff: parseJson<Array<Record<string, unknown>>>(row.preview_diff_json, []),
      resultSha256: row.result_sha256,
      resultBytes: row.result_bytes === null ? null : Number(row.result_bytes),
      error: row.error,
      decisionActor: row.decision_actor,
      decisionAt: row.decision_at,
      createdAt: row.created_at,
      ...(row.status === "waiting_approval" ? { expiresAt: row.expires_at } : {}),
      startedAt: row.started_at,
      completedAt: row.completed_at,
      updatedAt: row.updated_at,
    };
    });
  }

  createMcpServer(input: CreateMcpServerInput, projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const normalized = normalizeMcpServerInput(input);
    if (normalized.credentialId) {
      this.assertMcpCredentialBinding(normalized.credentialId, normalized.namespace, project, normalized.transport !== "http");
    }
    const id = randomUUID();
    const timestamp = nowIso();
    try {
      this.db.prepare(`
        INSERT INTO mcp_servers(
          id, project_id, name, namespace, transport, endpoint, sandbox_blob, sandbox_summary_json,
          credential_id, enabled,
          trust_annotations, allow_insecure_http, protocol_version, default_policy,
          catalog_json, catalog_ttl_ms, catalog_scope, catalog_expires_at, last_sync_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        project,
        normalized.name,
        normalized.namespace,
        normalized.transport,
        normalized.endpoint,
        normalized.sandbox
          ? encryptCredential({ payload: JSON.stringify(normalized.sandbox) }, this.credentialsKey)
          : null,
        normalized.sandbox ? JSON.stringify(sandboxSummary(normalized.sandbox)) : null,
        normalized.credentialId,
        normalized.enabled ? 1 : 0,
        normalized.trustAnnotations ? 1 : 0,
        normalized.allowInsecureHttp ? 1 : 0,
        isManagedStdio(normalized.sandbox) ? "2025-11-25" : MCP_PROTOCOL_VERSION,
        normalized.defaultPolicy,
        encodeMcpCatalog(normalized.catalog),
        normalized.catalogTtlSeconds * 1_000,
        "private",
        normalized.catalog.length ? new Date(Date.now() + 86_400_000).toISOString() : null,
        normalized.catalog.length ? timestamp : null,
        timestamp,
        timestamp,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("MCP-сервер с таким названием или namespace уже существует в проекте");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "mcp.server.created", `Добавлен MCP-сервер «${normalized.name}»`, {
      projectId: project,
      serverId: id,
      namespace: normalized.namespace,
      transport: normalized.transport,
      sandboxProfileSha256: normalized.sandbox?.profileSha256 ?? null,
      defaultPolicy: normalized.defaultPolicy,
    });
    return this.listMcpServers(project).find((server) => server.id === id)!;
  }

  updateMcpServer(id: string, input: UpdateMcpServerInput, projectId = "default"): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const current = this.getMcpServerConnection(id, project);
    if (!current) return null;
    if (input.expectedSettingsRevision !== undefined && input.expectedSettingsRevision !== current.settingsRevision) {
      throw new McpSettingsConflict();
    }
    const requiresReview = current.transport !== "http" && !!current.catalogIssue;
    if (requiresReview && input.sandbox?.tool && input.confirmToolDefinition !== true) {
      throw new Error("Сверьте описание и схему с исходным определением, затем подтвердите их полноту.");
    }
    const normalized = normalizeMcpServerPatch(input, current);
    if (normalized.credentialId) {
      this.assertMcpCredentialBinding(normalized.credentialId, normalized.namespace, project, normalized.transport !== "http");
    }
    const resetCatalog = normalized.transport !== current.transport
      || normalized.namespace !== current.namespace
      || normalized.endpoint !== current.endpoint
      || normalized.credentialId !== current.credentialId;
    const catalog = normalized.transport === "http"
      ? resetCatalog ? [] : current.catalog
      : normalized.catalog;
    const retainUnverified = current.catalogIssue && !resetCatalog &&
      (normalized.transport === "http" || !input.sandbox?.tool);
    const keepError = !resetCatalog && (normalized.transport === "http" || isManagedStdio(normalized.sandbox));
    const ready = normalized.transport !== "http" && !retainUnverified && catalog.length > 0;
    const keepSync = !resetCatalog && (normalized.transport === "http" || (isManagedStdio(normalized.sandbox) && ready)) ? 1 : 0;
    const timestamp = mcpRevisionTime(current.updatedAt);
    try {
      const result = this.db.prepare(`
        UPDATE mcp_servers SET
          name = ?, namespace = ?, transport = ?, endpoint = ?, sandbox_blob = ?, sandbox_summary_json = ?,
          credential_id = ?, enabled = ?,
          trust_annotations = ?, allow_insecure_http = ?, protocol_version = ?, default_policy = ?,
          catalog_ttl_ms = ?, catalog_json = CASE WHEN ? = 1 THEN catalog_json ELSE ? END,
          catalog_scope = CASE WHEN ? = 1 THEN catalog_scope ELSE 'private' END,
          catalog_expires_at = CASE WHEN ? = 1 THEN catalog_expires_at ELSE ? END,
          last_sync_at = CASE WHEN ? = 1 THEN last_sync_at ELSE ? END,
          last_error = CASE WHEN ? = 1 THEN last_error ELSE NULL END,
          updated_at = ?
        WHERE id = ? AND project_id = ? AND updated_at = ?
      `).run(
        normalized.name,
        normalized.namespace,
        normalized.transport,
        normalized.endpoint,
        normalized.sandbox
          ? encryptCredential({ payload: JSON.stringify(normalized.sandbox) }, this.credentialsKey)
          : null,
        normalized.sandbox ? JSON.stringify(sandboxSummary(normalized.sandbox)) : null,
        normalized.credentialId,
        normalized.enabled ? 1 : 0,
        normalized.trustAnnotations ? 1 : 0,
        normalized.allowInsecureHttp ? 1 : 0,
        isManagedStdio(normalized.sandbox) ? "2025-11-25" : MCP_PROTOCOL_VERSION,
        normalized.defaultPolicy,
        normalized.catalogTtlSeconds * 1_000,
        retainUnverified ? 1 : 0,
        retainUnverified ? "[]" : encodeMcpCatalog(catalog),
        keepSync,
        keepSync,
        ready ? new Date(Date.now() + 86_400_000).toISOString() : null,
        keepSync,
        ready ? timestamp : null,
        keepError ? 1 : 0,
        timestamp,
        id,
        project,
        current.updatedAt ?? "",
      );
      if (Number(result.changes) === 0) throw new McpSettingsConflict();
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("MCP-сервер с таким названием или namespace уже существует в проекте");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "mcp.server.updated", `Обновлён MCP-сервер «${normalized.name}»`, {
      projectId: project,
      serverId: id,
      transport: normalized.transport,
      sandboxProfileSha256: normalized.sandbox?.profileSha256 ?? null,
      catalogReset: resetCatalog,
    });
    return this.listMcpServers(project).find((server) => server.id === id) ?? null;
  }

  deleteMcpServer(id: string, projectId = "default"): boolean {
    const project = this.requireProject(projectId);
    const active = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM mcp_tool_calls
      WHERE server_id = ? AND status IN ('waiting_approval', 'executing')
    `).get(id) as Row).count);
    if (active > 0) throw new Error("Нельзя удалить MCP-сервер с активными вызовами");
    const result = this.db.prepare("DELETE FROM mcp_servers WHERE id = ? AND project_id = ?").run(id, project);
    if (Number(result.changes) === 0) return false;
    this.addEvent(null, null, null, "warn", "mcp.server.deleted", "MCP-сервер удалён", { projectId: project, serverId: id });
    return true;
  }

  setMcpToolPolicy(
    serverId: string,
    toolName: string,
    policy: McpToolPolicy,
    projectId = "default",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      const server = this.getMcpServerConnection(serverId, project);
      if (!server) return null;
      if (!server.catalog.some((tool) => tool.name === toolName)) throw new Error("MCP-инструмент не найден в каталоге");
      if (!(["allow", "approval", "deny"] as const).includes(policy)) throw new Error("Неизвестная policy инструмента");
      const timestamp = mcpRevisionTime(server.updatedAt);
      const changed = this.db.prepare("UPDATE mcp_servers SET updated_at = ? WHERE id = ? AND project_id = ? AND updated_at = ?")
        .run(timestamp, serverId, project, server.updatedAt ?? "");
      if (!Number(changed.changes)) throw new McpSettingsConflict();
      this.db.prepare(`
        INSERT INTO mcp_tool_policies(server_id, tool_name, policy, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(server_id, tool_name) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at
      `).run(serverId, toolName, policy, timestamp);
      this.addEvent(null, null, null, "info", "mcp.policy.updated", `Policy ${server.namespace}.${toolName}: ${policy}`, {
        projectId: project, serverId, toolName, policy,
      });
      return this.listMcpServers(project).find((candidate) => candidate.id === serverId) ?? null;
    });
  }

  getMcpServerConnection(id: string, projectId?: string): McpServerConnection | null {
    const row = projectId
      ? this.db.prepare("SELECT * FROM mcp_servers WHERE id = ? AND project_id = ?").get(id, normalizeProjectId(projectId)) as Row | undefined
      : this.db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    const project = String(row.project_id);
    const credentialId = typeof row.credential_id === "string" && row.credential_id ? row.credential_id : null;
    const transport = String(row.transport ?? "http") as McpServerConnection["transport"];
    let sandbox: McpServerConnection["sandbox"] = null;
    if (typeof row.sandbox_blob === "string" && row.sandbox_blob) {
      const payload = decryptCredential(row.sandbox_blob, this.credentialsKey).payload;
      if (!payload) throw new Error("Зашифрованный sandbox profile повреждён");
      sandbox = parseJson<McpServerConnection["sandbox"]>(payload, null);
    }
    const catalog = readMcpCatalog(row.catalog_json, transport, sandbox);
    return {
      id: String(row.id),
      projectId: project,
      name: String(row.name),
      namespace: String(row.namespace),
      transport,
      endpoint: String(row.endpoint),
      sandbox,
      credentialId,
      credential: credentialId ? this.credentialData(credentialId, project) : null,
      enabled: Number(row.enabled) === 1,
      trustAnnotations: Number(row.trust_annotations) === 1,
      allowInsecureHttp: Number(row.allow_insecure_http) === 1,
      defaultPolicy: String(row.default_policy) as McpServerConnection["defaultPolicy"],
      catalogTtlSeconds: Math.max(30, Math.trunc(Number(row.catalog_ttl_ms) / 1_000)),
      catalog: catalog.tools,
      catalogFailed: row.last_error != null,
      catalogIssue: catalog.issue,
      settingsRevision: mcpSettingsRevision(row),
      updatedAt: String(row.updated_at),
    };
  }

  dueMcpServerIds(limit = 10): string[] {
    return (this.db.prepare(`
      SELECT id FROM mcp_servers
      WHERE enabled = 1 AND transport = 'http'
        AND (last_error IS NOT NULL OR last_sync_at IS NULL OR catalog_expires_at IS NULL OR catalog_expires_at <= ?
          OR (catalog_json <> '[]' AND catalog_json NOT LIKE ?))
      ORDER BY CASE WHEN last_error IS NOT NULL THEN updated_at ELSE COALESCE(last_sync_at, '') END, id LIMIT ?
    `).all(nowIso(), catalogPrefix + "%", Math.max(1, Math.min(100, Math.trunc(limit)))) as Row[]).map((row) => String(row.id));
  }

  saveMcpCatalog(id: string, tools: McpCatalogTool[], ttlMs: number, cacheScope: string, expected?: McpServerConnection): void {
    const guard = catalogWriteGuard(expected);
    const timestamp = mcpRevisionTime(expected?.updatedAt);
    const boundedTtl = Math.max(30_000, Math.min(86_400_000, Math.trunc(ttlMs)));
    const expiresAt = new Date(Date.now() + boundedTtl).toISOString();
    const result = this.db.prepare(`
      UPDATE mcp_servers SET catalog_json = ?, catalog_scope = ?,
        catalog_expires_at = ?, last_sync_at = ?, last_error = NULL, updated_at = ?
      WHERE id = ?${guard.sql}
    `).run(encodeMcpCatalog(tools), cacheScope === "private" ? "private" : "public", expiresAt, timestamp, timestamp, id, ...guard.args);
    if (Number(result.changes) === 0) throw new Error("MCP-сервер удалён или изменён во время синхронизации");
    const server = this.getMcpServerConnection(id);
    this.addEvent(null, null, null, "info", "mcp.catalog.synced", `Каталог MCP «${server?.name ?? id}» синхронизирован`, {
      projectId: server?.projectId ?? "global",
      serverId: id,
      tools: tools.length,
      ttlMs: boundedTtl,
      cacheScope,
    });
  }

  saveMcpCatalogError(id: string, message: string, expected?: McpServerConnection): void {
    const guard = catalogWriteGuard(expected);
    const timestamp = mcpRevisionTime(expected?.updatedAt);
    // PostgreSQL TEXT rejects NUL. A malformed error must still revoke the catalog.
    const safe = message.replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]").trim().slice(0, 2_000)
      .replace(/[\u0000\uD800-\uDFFF]/gu, "\uFFFD") || "Ошибка синхронизации MCP";
    const result = this.db.prepare(`UPDATE mcp_servers SET last_error = ?, updated_at = ? WHERE id = ?${guard.sql}`).run(safe, timestamp, id, ...guard.args);
    if (Number(result.changes) === 0) return;
    const server = this.getMcpServerConnection(id);
    this.addEvent(null, null, null, "warn", "mcp.catalog.failed", `Не удалось синхронизировать MCP «${server?.name ?? id}»`, {
      projectId: server?.projectId ?? "global",
      serverId: id,
      error: safe,
    });
  }

  private mcpLeaseTools(projectId: string): McpLeaseCandidate[] {
    const tools: McpLeaseCandidate[] = [];
    for (const serverDto of this.listMcpServers(projectId)) {
      if (serverDto.enabled !== true || serverDto.lastError != null) continue;
      if (serverDto.credentialId && !serverDto.credentialUpdatedAt) continue;
      for (const tool of serverDto.tools as Array<McpCatalogTool & {
        risk: McpLeaseTool["risk"];
        policy: McpToolPolicy;
        decision: McpPolicyDecision;
      }>) {
        if (tool.policy === "deny") continue;
        tools.push({
          contractSha256: mcpToolContract(serverDto, tool),
          publicName: tool.publicName,
          serverId: String(serverDto.id),
          serverName: String(serverDto.name),
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          risk: tool.risk,
          policy: tool.policy,
          riskTier: tool.decision.tier,
          requiredApprovals: tool.decision.approvals,
          policyVersion: tool.decision.policyVersion,
          policySha256: tool.decision.policySha256,
        });
      }
    }
    return tools.sort((left, right) => left.publicName.localeCompare(right.publicName));
  }

  private processMcpTools(projectId: string, graphJson: unknown): McpLeaseCandidate[] {
    const graph = parseJson<ProcessGraph>(graphJson, { nodes: [], edges: [] });
    return toolsForGraph(this.mcpLeaseTools(projectId), graph);
  }

  resolveMcpLeaseTool(nodeId: string, leaseId: string, publicName: string): ResolvedMcpLeaseTool | null {
    const candidate = this.currentMcpLeaseTool(nodeId, leaseId, publicName);
    return candidate?.pinned ? candidate.resolved : null;
  }

  private activeMcpStage(nodeId: string, leaseId: string, lock = false): Row | null {
    const stage = this.db.prepare(`
      SELECT s.id AS stage_id, s.run_id, s.lease_traceparent, s.lease_expires_at, s.mcp_lease_json,
        r.project_id, pi.graph_json AS process_graph_json
      FROM stages s JOIN runs r ON r.id = s.run_id
      LEFT JOIN process_instances pi ON pi.run_id = r.id
      WHERE s.node_id = ? AND s.lease_id = ? AND s.status = 'running' AND s.lease_expires_at > ?
      ${lock && this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF s" : ""}
    `).get(nodeId, leaseId, nowIso()) as Row | undefined;
    if (!stage || !(Date.parse(String(stage.lease_expires_at)) > Date.now())) return null;
    this.runIdentityGuard?.assertRunAllowed(String(stage.run_id), String(stage.project_id));
    return stage;
  }

  private currentMcpLeaseTool(nodeId: string, leaseId: string, publicName: string, stage = this.activeMcpStage(nodeId, leaseId)): {
    resolved: ResolvedMcpLeaseTool; pinned: boolean;
  } | null {
    if (!stage) return null;
    const graph = parseJson<ProcessGraph>(stage.process_graph_json, { nodes: [], edges: [] });
    if (graph.mcpToolAllowlist !== undefined && !graph.mcpToolAllowlist.includes(publicName)) return null;
    const project = String(stage.project_id);
    for (const serverDto of this.listMcpServers(project)) {
      if (serverDto.enabled !== true || serverDto.lastError != null) continue;
      const tool = (serverDto.tools as Array<McpCatalogTool & {
        risk: McpLeaseTool["risk"];
        policy: McpToolPolicy;
        decision: McpPolicyDecision;
      }>)
        .find((candidate) => candidate.publicName === publicName);
      if (!tool) continue;
      const server = this.getMcpServerConnection(String(serverDto.id), project);
      if (!server?.enabled || server.catalogIssue || server.catalogFailed || server.updatedAt !== serverDto.updatedAt) return null;
      if (server.credentialId && (!server.credential || server.credential.updatedAt !== serverDto.credentialUpdatedAt)) return null;
      const lease = parseJson<McpLeaseBinding | null>(stage.mcp_lease_json, null);
      const grant = lease?.leaseId === leaseId ? lease.contracts?.[publicName] : undefined;
      const pinned = !!grant && [0, 1, 2].includes(grant.requiredApprovals) &&
        ["low", "elevated", "high", "critical"].includes(grant.riskTier) &&
        grant.contractSha256 === mcpToolContract(serverDto, tool);
      const decision = mcpLeaseDecision(tool.decision, pinned ? grant : undefined);
      const resolved = {
        nodeId,
        leaseId,
        runId: String(stage.run_id),
        stageId: String(stage.stage_id),
        projectId: project,
        traceparent: typeof stage.lease_traceparent === "string" ? stage.lease_traceparent : null,
        server,
        tool,
        publicName,
        risk: tool.risk,
        policy: decision.effect,
        decision,
      };
      return { resolved, pinned };
    }
    return null;
  }

  beginMcpToolCall(input: McpCallRequest & {
    approvalTtlSeconds: number;
    executionTtlSeconds: number;
  }): McpApprovalResult | null {
    return this.transaction(() => {
      // Serialize retries for this lease across replicas. The lock is released
      // before contacting the tool. Only the transaction inserting a call can claim it.
      const stage = this.activeMcpStage(input.nodeId, input.leaseId, true);
      if (!stage) return null;
      const existing = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE lease_id = ? AND client_call_id = ?")
        .get(input.leaseId, input.clientCallId) as Row | undefined;
      if (existing) {
        if (existing.node_id !== input.nodeId || existing.stage_id !== stage.stage_id ||
            existing.run_id !== stage.run_id || existing.project_id !== stage.project_id) return null;
        if (existing.public_name !== input.publicName ||
            !sameMcpArguments(decryptJson(existing.arguments_blob, this.credentialsKey), input.arguments)) {
          throw new McpCallConflict();
        }
      }
      const candidate = this.currentMcpLeaseTool(input.nodeId, input.leaseId, input.publicName, stage);
      if (!candidate?.pinned || !(Date.parse(String(stage.lease_expires_at)) > Date.now())) return null;
      if (existing) return { call: { ...this.currentMcpLeaseCall(existing), isNew: false }, execution: null };
      const { resolved } = candidate;
      const status = resolved.decision.effect === "deny" ? "rejected"
        : resolved.decision.effect === "approval" ? "waiting_approval" : "executing";
      const traceparent = input.traceparent ?? resolved.traceparent;
      const call = this.insertMcpToolCall({
        resolved, status, traceparent, clientCallId: input.clientCallId, arguments: input.arguments,
        ttlSeconds: status === "waiting_approval" ? input.approvalTtlSeconds : input.executionTtlSeconds,
      });
      const execution = status === "executing"
        ? { ...resolved, callId: call.callId, arguments: input.arguments, traceparent } : null;
      return { call, execution };
    });
  }

  private insertMcpToolCall(input: {
    resolved: ResolvedMcpLeaseTool;
    clientCallId: string;
    arguments: Record<string, unknown>;
    status: "waiting_approval" | "executing" | "rejected";
    ttlSeconds: number;
    traceparent: string | null;
  }): StoredMcpCall {
    const callId = randomUUID();
    const timestamp = nowIso();
    const expiresAt = futureIso(input.ttlSeconds);
    const decision = input.resolved.decision;
    const deniedError = input.status === "rejected" ? `Policy deny: ${decision.reason}` : null;
    this.db.prepare(`
      INSERT INTO mcp_tool_calls(
        id, project_id, run_id, stage_id, lease_id, node_id, client_call_id,
        server_id, server_name, transport, sandbox_profile_sha256,
        tool_name, public_name, risk, risk_tier,
        legacy_policy, policy, required_approvals, policy_version, policy_sha256,
        policy_rule_id, policy_reason, status, arguments_blob, arguments_summary_json,
        preview_diff_json, traceparent, error, expires_at, created_at, started_at,
        completed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      callId,
      input.resolved.projectId,
      input.resolved.runId,
      input.resolved.stageId,
      input.resolved.leaseId,
      input.resolved.nodeId,
      input.clientCallId,
      input.resolved.server.id,
      input.resolved.server.name,
      input.resolved.server.transport,
      input.resolved.server.sandbox?.profileSha256 ?? null,
      input.resolved.tool.name,
      input.resolved.publicName,
      input.resolved.risk,
      decision.tier,
      decision.legacyPolicy,
      decision.effect,
      decision.approvals,
      decision.policyVersion,
      decision.policySha256,
      decision.ruleId,
      decision.reason,
      input.status,
      encryptJson(input.arguments, this.credentialsKey),
      JSON.stringify(redactMcpValue(input.arguments)),
      JSON.stringify(mcpArgumentsPreviewDiff(input.arguments)),
      input.traceparent,
      deniedError,
      expiresAt,
      timestamp,
      input.status === "executing" ? timestamp : null,
      input.status === "rejected" ? timestamp : null,
      timestamp,
    );
    const isApproval = input.status === "waiting_approval";
    const isDenied = input.status === "rejected";
    this.addEvent(
      input.resolved.runId,
      input.resolved.stageId,
      input.resolved.nodeId,
      isDenied ? "error" : isApproval ? "warn" : "info",
      isDenied ? "mcp.call.policy_denied" : isApproval ? "mcp.approval.requested" : "mcp.call.started",
      isDenied
        ? `MCP-инструмент ${input.resolved.publicName} запрещён policy`
        : isApproval
        ? `MCP-инструмент ${input.resolved.publicName} ожидает подтверждения`
        : `MCP-инструмент ${input.resolved.publicName} запущен`,
      {
        callId,
        ...(isApproval ? { expiresAt } : {}),
        serverId: input.resolved.server.id,
        transport: input.resolved.server.transport,
        sandboxProfileSha256: input.resolved.server.sandbox?.profileSha256 ?? null,
        tool: input.resolved.publicName,
        risk: input.resolved.risk,
        riskTier: decision.tier,
        policy: decision.effect,
        requiredApprovals: decision.approvals,
        policyVersion: decision.policyVersion,
        policySha256: decision.policySha256,
        policyRuleId: decision.ruleId,
        policyReason: decision.reason,
        arguments: redactMcpValue(input.arguments),
        previewDiff: mcpArgumentsPreviewDiff(input.arguments),
      },
    );
    return {
      callId,
      status: input.status,
      ...(isApproval ? { expiresAt } : {}),
      ...(deniedError ? { error: deniedError } : {}),
      requiredApprovals: decision.approvals,
      approvalCount: 0,
      approvers: [],
      isNew: true,
    };
  }

  private mcpCallResponse(row: Row, includeResult: boolean): StoredMcpCall {
    const response: StoredMcpCall = {
      callId: String(row.id),
      status: String(row.status) as StoredMcpCall["status"],
      ...(row.status === "waiting_approval" ? { expiresAt: String(row.expires_at) } : {}),
      requiredApprovals: Number(row.required_approvals ?? 0),
    };
    const approvals = this.db.prepare(`
      SELECT actor_display FROM mcp_tool_call_approvals
      WHERE call_id = ? AND decision = 'approve' ORDER BY created_at, actor_subject
    `).all(String(row.id)) as Row[];
    response.approvalCount = approvals.length;
    response.approvers = approvals.map((approval) => String(approval.actor_display));
    if (includeResult && row.status === "completed" && typeof row.result_blob === "string") {
      response.result = decryptJson(row.result_blob, this.credentialsKey);
    }
    if (typeof row.error === "string" && row.error) response.error = row.error;
    return response;
  }

  private currentMcpLeaseCall(row: Row): StoredMcpCall {
    if (row.status === "waiting_approval" || row.status === "executing") {
      const stage = this.db.prepare(`
        SELECT lease_expires_at AS lease_end FROM stages
        WHERE id = ? AND node_id = ? AND lease_id = ? AND status = 'running'
      `).get(String(row.stage_id), String(row.node_id), String(row.lease_id)) as Row | undefined;
      if (!stage || !this.mcpWindowsValidAt({ ...row, ...stage }, nowIso())) {
        this.cleanupExpiredMcpCalls(row);
        row = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE id = ?").get(String(row.id)) as Row;
      }
    }
    return this.mcpCallResponse(row, true);
  }

  getMcpToolCallForLease(nodeId: string, leaseId: string, callId: string): StoredMcpCall | null {
    const row = this.db.prepare(`
      SELECT * FROM mcp_tool_calls WHERE id = ? AND node_id = ? AND lease_id = ?
    `).get(callId, nodeId, leaseId) as Row | undefined;
    return row ? this.currentMcpLeaseCall(row) : null;
  }

  private pendingMcpApproval(callId: string, project: string): Row | null {
    // Lock stage before call, as for lease cancellation. A concurrent vote
    // or lease renewal may have committed while this transaction was waiting.
    const row = this.db.prepare(`
      SELECT c.*, s.lease_expires_at AS lease_end
      FROM stages s JOIN mcp_tool_calls c
        ON s.id = c.stage_id AND s.lease_id = c.lease_id AND s.node_id = c.node_id
      WHERE c.id = ? AND c.project_id = ? AND c.status = 'waiting_approval' AND s.status = 'running'
      ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF s, c" : ""}
    `).get(callId, project) as Row | undefined;
    return row && this.mcpWindowsValidAt(row, nowIso()) ? row : null;
  }

  private mcpWindowsValidAt(row: Row, timestamp: string): boolean {
    const now = Date.parse(timestamp);
    return Date.parse(String(row.expires_at)) > now && Date.parse(String(row.lease_end)) > now;
  }

  private ensureNewMcpVote(callId: string, actor: McpDecisionActor): void {
    if (!actor.subject.trim() || !actor.display.trim()) throw new Error("Идентификатор approving actor обязателен");
    const previous = this.db.prepare("SELECT decision FROM mcp_tool_call_approvals WHERE call_id = ? AND actor_subject = ?")
      .get(callId, actor.subject.slice(0, 300)) as Row | undefined;
    if (previous) throw new ApprovalConflict("Этот пользователь уже принял решение по MCP-вызову; нужен другой approver");
  }

  private mcpApprovalDto(row: Row, approvers: string[]) {
    return {
      kind: "mcp_tool",
      callId: row.id,
      stageId: row.stage_id,
      runId: row.run_id,
      runName: `MCP · ${String(row.server_name)}`,
      agentName: String(row.public_name),
      summary: `Риск: ${String(row.risk_tier)} · approvals ${approvers.length}/${Number(row.required_approvals)} · ${JSON.stringify(parseJson<Record<string, unknown>>(row.arguments_summary_json, {})).slice(0, 300)}`,
      toolName: row.public_name,
      risk: row.risk,
      riskTier: row.risk_tier,
      policy: row.policy,
      requiredApprovals: Number(row.required_approvals),
      approvalCount: approvers.length,
      approvers,
      policyVersion: Number(row.policy_version),
      policySha256: row.policy_sha256,
      policyRuleId: row.policy_rule_id,
      policyReason: row.policy_reason,
      arguments: parseJson<Record<string, unknown>>(row.arguments_summary_json, {}),
      previewDiff: parseJson<Array<Record<string, unknown>>>(row.preview_diff_json, []),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  private finishMcpVote(original: Row, updated: Row, recordDecision?: RecordMcpDecision): StoredMcpCall {
    const call = this.mcpCallResponse(updated, false);
    recordDecision?.(call, this.mcpApprovalDto({ ...updated, expires_at: String(original.expires_at) }, call.approvers ?? []));
    // An INSERT, including the audit write, may have waited on a table lock.
    // Recheck the ORIGINAL deadline, not the new window for execution.
    if (!this.mcpWindowsValidAt(original, nowIso())) {
      throw new ApprovalConflict("Срок согласования или аренды MCP-вызова истёк");
    }
    return call;
  }

  approveMcpToolCall(
    callId: string,
    projectId: string,
    actorInput: McpDecisionActor | string,
    executionTtlSeconds: number,
    recordDecision?: RecordMcpDecision,
  ): McpApprovalResult | null {
    const project = this.requireProject(projectId);
    const actor = typeof actorInput === "string"
      ? { subject: actorInput, display: actorInput }
      : actorInput;
    return this.transaction(() => {
      const row = this.pendingMcpApproval(callId, project);
      if (!row) return null;
      const current = this.currentMcpLeaseTool(String(row.node_id), String(row.lease_id), String(row.public_name));
      if (!current) return null;
      const { resolved, pinned } = current;
      this.ensureNewMcpVote(callId, actor);
      const timestamp = nowIso();
      if (!this.mcpWindowsValidAt(row, timestamp)) return null;
      const profileChanged = !mcpExecutableProfileMatches(row, resolved) || (!pinned && row.risk === resolved.risk);
      if (profileChanged || row.risk !== resolved.risk) {
        const field = profileChanged ? "tool profile" : "tool risk";
        this.db.prepare(`
          UPDATE mcp_tool_calls SET status = 'rejected', error = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND status = 'waiting_approval'
        `).run(`Execution blocked: ${field} changed after request`, timestamp, timestamp, callId);
        this.addEvent(resolved.runId, resolved.stageId, resolved.nodeId, "error",
          profileChanged ? "mcp.call.profile_changed" : "mcp.call.risk_changed",
          `MCP-вызов ${resolved.publicName} отклонён после изменения ${profileChanged ? "профиля" : "класса риска"}`, {
          callId,
          tool: resolved.publicName,
          storedRisk: row.risk,
          currentRisk: resolved.risk,
          storedTransport: row.transport ?? "http",
          currentTransport: resolved.server.transport ?? "http",
          storedProfileSha256: row.sandbox_profile_sha256 ?? null,
          currentProfileSha256: resolved.server.sandbox?.profileSha256 ?? null,
        });
        const rejected = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE id = ?").get(callId) as Row;
        return { call: this.mcpCallResponse(rejected, false), execution: null };
      }
      if (resolved.decision.effect === "deny") {
        this.db.prepare(`
          UPDATE mcp_tool_calls SET status = 'rejected', error = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND status = 'waiting_approval'
        `).run(`Policy deny: ${resolved.decision.reason}`, timestamp, timestamp, callId);
        this.addEvent(resolved.runId, resolved.stageId, resolved.nodeId, "error", "mcp.call.policy_denied", `MCP-вызов ${resolved.publicName} запрещён актуальной policy`, {
          callId,
          tool: resolved.publicName,
          actor: actor.display.slice(0, 200),
          policyReason: resolved.decision.reason,
        });
        const rejected = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE id = ?").get(callId) as Row;
        return { call: this.mcpCallResponse(rejected, false), execution: null };
      }
      const requiredApprovals = Math.max(
        Number(row.required_approvals),
        resolved.decision.approvals,
        resolved.risk === "destructive" || resolved.decision.tier === "critical" ? 2 : 0,
      );
      this.db.prepare(`
        INSERT INTO mcp_tool_call_approvals(call_id, actor_subject, actor_display, decision, created_at)
        VALUES (?, ?, ?, 'approve', ?)
      `).run(callId, actor.subject.slice(0, 300), actor.display.slice(0, 200), timestamp);
      const approvalCount = Number((this.db.prepare(`
        SELECT COUNT(*) AS count FROM mcp_tool_call_approvals WHERE call_id = ? AND decision = 'approve'
      `).get(callId) as Row).count);
      this.db.prepare(`
        UPDATE mcp_tool_calls SET required_approvals = ?, risk_tier = ?, policy = ?,
          policy_version = ?, policy_sha256 = ?, policy_rule_id = ?, policy_reason = ?, updated_at = ?
        WHERE id = ? AND status = 'waiting_approval'
      `).run(
        requiredApprovals,
        resolved.decision.tier,
        resolved.decision.effect,
        resolved.decision.policyVersion,
        resolved.decision.policySha256,
        resolved.decision.ruleId,
        resolved.decision.reason,
        timestamp,
        callId,
      );
      this.addEvent(resolved.runId, resolved.stageId, resolved.nodeId, "info", "mcp.approval.recorded", `Зафиксировано решение ${approvalCount}/${requiredApprovals} для ${resolved.publicName}`, {
        callId,
        tool: resolved.publicName,
        risk: resolved.risk,
        riskTier: resolved.decision.tier,
        actor: actor.display.slice(0, 200),
        approvalCount,
        requiredApprovals,
      });
      if (approvalCount < requiredApprovals) {
        const pending = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE id = ?").get(callId) as Row;
        return { call: this.finishMcpVote(row, pending, recordDecision), execution: null };
      }
      const executionExpiresAt = futureIso(Math.max(1, Math.min(330, Math.trunc(executionTtlSeconds))));
      const claimed = this.db.prepare(`
        UPDATE mcp_tool_calls SET status = 'executing', decision_actor = ?, decision_at = ?,
          started_at = ?, expires_at = ?, updated_at = ? WHERE id = ? AND status = 'waiting_approval'
      `).run(actor.display.slice(0, 200), timestamp, timestamp, executionExpiresAt, timestamp, callId);
      if (Number(claimed.changes) !== 1) throw new ApprovalConflict("Состояние MCP-вызова изменилось");
      this.addEvent(resolved.runId, resolved.stageId, resolved.nodeId, "info", "mcp.approval.approved", `Разрешён вызов ${resolved.publicName}`, {
        callId,
        tool: resolved.publicName,
        risk: resolved.risk,
        actor: actor.display.slice(0, 200),
        approvalCount,
        requiredApprovals,
      });
      const executing = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE id = ?").get(callId) as Row;
      const execution = {
        ...resolved,
        callId,
        arguments: (decryptJson(row.arguments_blob, this.credentialsKey) ?? {}) as Record<string, unknown>,
        traceparent: typeof row.traceparent === "string" ? row.traceparent : resolved.traceparent,
      };
      return { call: this.finishMcpVote(row, executing, recordDecision), execution };
    });
  }

  rejectMcpToolCall(
    callId: string,
    projectId: string,
    actorInput: McpDecisionActor | string,
    recordDecision?: RecordMcpDecision,
  ): StoredMcpCall | null {
    const project = this.requireProject(projectId);
    const actor = typeof actorInput === "string"
      ? { subject: actorInput, display: actorInput }
      : actorInput;
    return this.transaction(() => {
      const row = this.pendingMcpApproval(callId, project);
      if (!row) return null;
      this.ensureNewMcpVote(callId, actor);
      const timestamp = nowIso();
      if (!this.mcpWindowsValidAt(row, timestamp)) return null;
      this.db.prepare(`
        INSERT INTO mcp_tool_call_approvals(call_id, actor_subject, actor_display, decision, created_at)
        VALUES (?, ?, ?, 'reject', ?)
      `).run(callId, actor.subject.slice(0, 300), actor.display.slice(0, 200), timestamp);
      const rejected = this.db.prepare(`
        UPDATE mcp_tool_calls SET status = 'rejected', error = 'Вызов отклонён оператором',
          decision_actor = ?, decision_at = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'waiting_approval'
        RETURNING *
      `).get(actor.display.slice(0, 200), timestamp, timestamp, timestamp, callId) as Row | undefined;
      if (!rejected) throw new ApprovalConflict("Состояние MCP-вызова изменилось");
      this.addEvent(String(row.run_id), String(row.stage_id), String(row.node_id), "warn", "mcp.approval.rejected", `Отклонён вызов ${String(row.public_name)}`, {
        callId,
        tool: row.public_name,
        risk: row.risk,
        actor: actor.display.slice(0, 200),
      });
      return this.finishMcpVote(row, rejected, recordDecision);
    });
  }

  developerWorkspaceEvidence(callId: string, projectId: string) {
    const row = this.db.prepare(`
      SELECT id, run_id, stage_id, public_name, sandbox_profile_sha256, arguments_blob, result_blob, result_sha256
      FROM mcp_tool_calls WHERE id = ? AND project_id = ? AND transport = 'container'
        AND tool_name = 'verify' AND status = 'completed'
    `).get(callId, normalizeProjectId(projectId)) as Row | undefined;
    if (!row || typeof row.result_blob !== "string") return null;
    // The coordinator binds the receipt outside the untrusted tool payload.
    // Old calls and ordinary OCI tools named "verify" carry no such receipt.
    const sealed = decryptCredential(row.result_blob, this.credentialsKey);
    if (sealed.workspaceCallId !== callId || !sealed.workspaceProfile || sealed.workspaceProfile !== row.sandbox_profile_sha256) return null;
    if (!sealed.payload || sha256Text(sealed.payload) !== row.result_sha256) throw new Error("Контрольная сумма MCP-вызова не совпала");
    const evidence = checkedWorkspaceEvidence(JSON.parse(sealed.payload), decryptJson(row.arguments_blob, this.credentialsKey));
    if (!evidence) return null;
    return { callId, runId: row.run_id, stageId: row.stage_id, tool: row.public_name,
      profileSha256: row.sandbox_profile_sha256, resultSha256: row.result_sha256, evidence };
  }

  cancelMcpToolCallForLease(nodeId: string, leaseId: string, callId: string): StoredMcpCall | null {
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT * FROM mcp_tool_calls WHERE id = ? AND node_id = ? AND lease_id = ?
      `).get(callId, nodeId, leaseId) as Row | undefined;
      if (!row) return null;
      const runningJob = row.status === "executing" && row.transport === "container";
      if (!runningJob && row.status !== "waiting_approval") return this.mcpCallResponse(row, true);
      const timestamp = nowIso();
      const reason = runningJob ? "Остановка OCI Job запрошена, результат неизвестен" : "Worker перестал ожидать approval";
      const changed = this.db.prepare(`
        UPDATE mcp_tool_calls SET status = 'expired', error = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND status = ?
      `).run(reason, timestamp, timestamp, callId, String(row.status));
      if (Number(changed.changes) === 1) {
        this.addEvent(
          String(row.run_id),
          String(row.stage_id),
          nodeId,
          "warn",
          "mcp.call.cancelled",
          `Worker отменил MCP-вызов ${String(row.public_name)}`,
          { callId, tool: row.public_name },
        );
      }
      const current = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE id = ?").get(callId) as Row;
      return this.mcpCallResponse(current, true);
    });
  }

  completeMcpToolCall(callId: string, result: unknown, profile?: ResolvedMcpLeaseTool["server"]["sandbox"]): void {
    const serialized = JSON.stringify(result);
    const timestamp = nowIso();
    const resultSha256 = sha256Text(serialized), resultBytes = Buffer.byteLength(serialized);
    const envelope: Record<string, string> = { payload: serialized };
    if (isWorkspaceVerifier(profile)) {
      envelope.workspaceCallId = callId;
      envelope.workspaceProfile = profile.profileSha256;
    }
    const blob = encryptCredential(envelope, this.credentialsKey);
    this.transaction(() => {
      const row = this.db.prepare(`
        UPDATE mcp_tool_calls SET status = 'completed', result_blob = ?, result_sha256 = ?,
          result_bytes = ?, completed_at = ?, updated_at = ? WHERE id = ? AND status = 'executing'
        RETURNING run_id, stage_id, node_id, public_name, transport, tool_name, sandbox_profile_sha256, arguments_blob
      `).get(blob, resultSha256, resultBytes, timestamp, timestamp, callId) as Row | undefined;
      if (!row) throw new Error("Активный MCP-вызов не найден");
      if (envelope.workspaceCallId) {
        if (row.transport !== "container" || row.tool_name !== "verify" || row.sandbox_profile_sha256 !== envelope.workspaceProfile) {
          throw new Error("Изменился профиль проверки Git");
        }
        if (!checkedWorkspaceEvidence(result, decryptJson(row.arguments_blob, this.credentialsKey))
          && (result as {isError?: boolean} | null)?.isError !== true) throw new Error("Нет протокола проверки Git");
      }
      this.addEvent(String(row.run_id), String(row.stage_id), String(row.node_id), "info", "mcp.call.completed",
        `MCP-инструмент ${String(row.public_name)} завершён`, { callId, tool: row.public_name, resultSha256, resultBytes });
    });
  }

  failMcpToolCall(callId: string, message: string): void {
    const safe = message.replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]").slice(0, 4_000);
    const timestamp = nowIso();
    this.transaction(() => {
      const row = this.db.prepare(`
        UPDATE mcp_tool_calls SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'executing' RETURNING run_id, stage_id, node_id, public_name
      `).get(safe, timestamp, timestamp, callId) as Row | undefined;
      if (!row) return;
      this.addEvent(String(row.run_id), String(row.stage_id), String(row.node_id), "error", "mcp.call.failed",
        `MCP-инструмент ${String(row.public_name)} завершился ошибкой`, { callId, tool: row.public_name, error: safe });
    });
  }

  assertMcpToolCallExecutable(callId: string): void {
    const row = this.db.prepare("SELECT * FROM mcp_tool_calls WHERE id = ? AND status = 'executing'")
      .get(callId) as Row | undefined;
    if (!row) throw new Error("MCP-вызов больше не разрешён к выполнению");
    const resolved = this.resolveMcpLeaseTool(String(row.node_id), String(row.lease_id), String(row.public_name));
    const approvalCount = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM mcp_tool_call_approvals WHERE call_id = ? AND decision = 'approve'
    `).get(callId) as Row).count);
    const requiredNow = resolved
      ? Math.max(
        resolved.decision.approvals,
        resolved.risk === "destructive" || resolved.decision.tier === "critical" ? 2 : 0,
      )
      : Number.POSITIVE_INFINITY;
    const reason = !resolved
      ? "MCP server/tool больше не доступен этой аренде"
      : row.risk !== resolved.risk
        ? "Класс риска изменён после создания вызова"
      : !mcpExecutableProfileMatches(row, resolved)
        ? "isolated executable profile изменён после создания call"
      : resolved.decision.effect === "deny"
        ? resolved.decision.reason
        : approvalCount < requiredNow
          ? `Актуальная policy требует approvals ${approvalCount}/${requiredNow}`
          : null;
    // Catalog and policy reads can outlive the lease or a concurrent cancellation.
    const live = this.db.prepare(`
      SELECT c.expires_at, s.lease_expires_at AS lease_end
      FROM mcp_tool_calls c JOIN stages s
        ON s.id = c.stage_id AND s.node_id = c.node_id AND s.lease_id = c.lease_id
      WHERE c.id = ? AND c.status = 'executing' AND s.status = 'running'
    `).get(callId) as Row | undefined;
    if (!live || !this.mcpWindowsValidAt(live, nowIso())) {
      this.cleanupExpiredMcpCalls(row);
      throw new Error("Окно исполнения или аренда MCP-вызова истекли");
    }
    if (!reason) return;
    this.transaction(() => {
      const timestamp = nowIso();
      const changed = this.db.prepare(`
        UPDATE mcp_tool_calls SET status = 'rejected', error = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'executing'
      `).run(`Execution blocked: ${reason}`, timestamp, timestamp, callId);
      if (Number(changed.changes) !== 1) return;
      this.addEvent(String(row.run_id), String(row.stage_id), String(row.node_id), "error", "mcp.call.execution_blocked", `MCP-вызов ${String(row.public_name)} заблокирован перед upstream`, {
        callId,
        tool: row.public_name,
        reason,
        approvalCount,
        requiredApprovals: Number.isFinite(requiredNow) ? requiredNow : null,
      });
    });
    throw new Error(`MCP execution blocked: ${reason}`);
  }

  private a2aEndpointConnection(row: Row): A2AEndpointConnection {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      agentRole: String(row.agent_role),
      name: String(row.name),
      description: String(row.description),
      version: String(row.version),
      skillId: String(row.skill_id),
      skillName: String(row.skill_name),
      skillDescription: String(row.skill_description),
      tags: parseJson<string[]>(row.tags_json, []),
      examples: parseJson<string[]>(row.examples_json, []),
      inputModes: parseJson<A2AEndpointConnection["inputModes"]>(row.input_modes_json, ["text/plain"]),
      outputModes: parseJson<string[]>(row.output_modes_json, ["text/plain"]),
      knowledgeCollectionIds: normalizeKnowledgeCollectionIds(parseJson<unknown>(row.knowledge_collection_ids_json, [])),
      approvalRequired: Number(row.approval_required) === 1,
      streamingEnabled: Number(row.streaming_enabled) === 1,
      pushNotificationsEnabled: Number(row.push_notifications_enabled) === 1,
      fileArtifactsEnabled: Number(row.file_artifacts_enabled) === 1,
      enabled: Number(row.enabled) === 1,
      priority: Number(row.priority),
      maxInputCharacters: Number(row.max_input_characters),
      maxActiveTasks: Number(row.max_active_tasks),
      maxFileBytes: Number(row.max_file_bytes),
      maxFiles: Number(row.max_files),
      tokenSuffix: String(row.token_suffix),
      tokenRotatedAt: String(row.token_rotated_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getA2AEndpointConnection(
    id: string,
    projectId?: string,
    enabledOnly = false,
  ): A2AEndpointConnection | null {
    const conditions = ["e.id = ?"];
    const params: SqlScalar[] = [id];
    if (projectId !== undefined) {
      conditions.push("e.project_id = ?");
      params.push(normalizeProjectId(projectId));
    }
    if (enabledOnly) conditions.push("e.enabled = 1");
    const row = this.db.prepare(`
      SELECT e.*, a.name AS agent_name, a.role AS agent_role
      FROM a2a_endpoints e JOIN agents a ON a.id = e.agent_id
      WHERE ${conditions.join(" AND ")}
    `).get(...params) as Row | undefined;
    return row ? this.a2aEndpointConnection(row) : null;
  }

  authenticateA2AEndpoint(id: string, token: string): A2AEndpointConnection | null {
    if (!token || token.length > 512) return null;
    const row = this.db.prepare(`
      SELECT e.*, a.name AS agent_name, a.role AS agent_role
      FROM a2a_endpoints e JOIN agents a ON a.id = e.agent_id
      WHERE e.id = ? AND e.token_hash = ? AND e.enabled = 1
    `).get(id, hashToken(token)) as Row | undefined;
    return row ? this.a2aEndpointConnection(row) : null;
  }

  listA2AEndpoints(projectId = "default"): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    return (this.db.prepare(`
      SELECT e.*, a.name AS agent_name, a.role AS agent_role,
        (SELECT COUNT(*) FROM a2a_tasks t WHERE t.endpoint_id = e.id) AS total_tasks,
        (SELECT COUNT(*) FROM a2a_tasks t JOIN runs r ON r.id = t.run_id
          WHERE t.endpoint_id = e.id AND r.status IN ('queued', 'running', 'waiting_approval')) AS active_tasks,
        (SELECT MAX(t.updated_at) FROM a2a_tasks t WHERE t.endpoint_id = e.id) AS last_task_at
      FROM a2a_endpoints e JOIN agents a ON a.id = e.agent_id
      WHERE e.project_id = ?
      ORDER BY e.updated_at DESC, e.name COLLATE NOCASE
    `).all(project) as Row[]).map((row) => ({
      ...this.a2aEndpointConnection(row),
      totalTasks: Number(row.total_tasks),
      activeTasks: Number(row.active_tasks),
      lastTaskAt: typeof row.last_task_at === "string" ? row.last_task_at : null,
    }));
  }

  createA2AEndpoint(
    input: CreateA2AEndpointInput,
    projectId = "default",
    actor = "system",
  ): { endpoint: Record<string, unknown>; accessToken: string } {
    const project = this.requireProject(projectId);
    if (typeof input.agentId !== "string" || !input.agentId.trim()) throw new Error("Агент A2A endpoint обязателен");
    const agent = this.effectiveAgentRow(input.agentId.trim(), project);
    if (!agent || agent.id === "__agat_eval_judge__") throw new Error("Агент A2A endpoint не найден в проекте");
    const defaults: A2AEndpointConnection = {
      id: "",
      projectId: project,
      agentId: String(agent.id),
      agentName: String(agent.name),
      agentRole: String(agent.role),
      name: String(agent.name),
      description: String(agent.role),
      version: "1.0.0",
      skillId: "",
      skillName: String(agent.name),
      skillDescription: String(agent.role),
      tags: ["agat", "local-agent"],
      examples: [],
      inputModes: ["text/plain"],
      outputModes: ["text/plain"],
      knowledgeCollectionIds: [],
      approvalRequired: false,
      streamingEnabled: true,
      pushNotificationsEnabled: false,
      fileArtifactsEnabled: false,
      enabled: true,
      priority: 50,
      maxInputCharacters: 20_000,
      maxActiveTasks: 10,
      maxFileBytes: 512_000,
      maxFiles: 4,
      tokenSuffix: "",
      tokenRotatedAt: "",
      createdAt: "",
      updatedAt: "",
    };
    const normalized = normalizeA2AEndpointInput(input, defaults);
    const collectionIds = this.requireKnowledgeCollectionIds(project, normalized.knowledgeCollectionIds);
    const id = randomUUID();
    const accessToken = `agat_a2a_${createToken(32)}`;
    const timestamp = nowIso();
    try {
      this.db.prepare(`
        INSERT INTO a2a_endpoints(
          id, project_id, agent_id, name, description, version, skill_id,
          skill_name, skill_description, tags_json, examples_json, input_modes_json,
          output_modes_json, knowledge_collection_ids_json, approval_required,
          streaming_enabled, push_notifications_enabled, file_artifacts_enabled,
          enabled, priority, max_input_characters, max_active_tasks, max_file_bytes,
          max_files, token_hash, token_suffix,
          token_rotated_at, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        project,
        normalized.agentId,
        normalized.name,
        normalized.description,
        normalized.version,
        normalized.skillId,
        normalized.skillName,
        normalized.skillDescription,
        JSON.stringify(normalized.tags),
        JSON.stringify(normalized.examples),
        JSON.stringify(normalized.inputModes),
        JSON.stringify(normalized.outputModes),
        JSON.stringify(collectionIds),
        normalized.approvalRequired ? 1 : 0,
        normalized.streamingEnabled ? 1 : 0,
        normalized.pushNotificationsEnabled ? 1 : 0,
        normalized.fileArtifactsEnabled ? 1 : 0,
        normalized.enabled ? 1 : 0,
        normalized.priority,
        normalized.maxInputCharacters,
        normalized.maxActiveTasks,
        normalized.maxFileBytes,
        normalized.maxFiles,
        hashToken(accessToken),
        accessToken.slice(-6),
        timestamp,
        actor.slice(0, 200),
        timestamp,
        timestamp,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("Для этого агента или skill ID уже существует A2A endpoint в проекте");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "a2a.endpoint.created", `Опубликован A2A endpoint «${normalized.name}»`, {
      projectId: project,
      endpointId: id,
      agentId: normalized.agentId,
      protocolVersion: A2A_PROTOCOL_VERSION,
      inputModes: normalized.inputModes,
      outputModes: normalized.outputModes,
      capabilities: {
        streaming: normalized.streamingEnabled,
        pushNotifications: normalized.pushNotificationsEnabled,
        fileArtifacts: normalized.fileArtifactsEnabled,
      },
      knowledgeCollectionIds: collectionIds,
      actor: actor.slice(0, 200),
    });
    return {
      endpoint: this.listA2AEndpoints(project).find((endpoint) => endpoint.id === id)!,
      accessToken,
    };
  }

  updateA2AEndpoint(
    id: string,
    input: UpdateA2AEndpointInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const current = this.getA2AEndpointConnection(id, project);
    if (!current) return null;
    if (input.agentId !== undefined && input.agentId !== current.agentId) {
      throw new Error("Привязку опубликованного endpoint к агенту менять нельзя; создайте новый endpoint");
    }
    const normalized = normalizeA2AEndpointInput({ ...input, agentId: current.agentId }, current);
    const collectionIds = this.requireKnowledgeCollectionIds(project, normalized.knowledgeCollectionIds);
    const timestamp = nowIso();
    try {
      this.db.prepare(`
        UPDATE a2a_endpoints SET
          name = ?, description = ?, version = ?, skill_id = ?, skill_name = ?,
          skill_description = ?, tags_json = ?, examples_json = ?, input_modes_json = ?,
          output_modes_json = ?, knowledge_collection_ids_json = ?, approval_required = ?,
          streaming_enabled = ?, push_notifications_enabled = ?, file_artifacts_enabled = ?,
          enabled = ?, priority = ?, max_input_characters = ?, max_active_tasks = ?,
          max_file_bytes = ?, max_files = ?, updated_at = ?
        WHERE id = ? AND project_id = ?
      `).run(
        normalized.name,
        normalized.description,
        normalized.version,
        normalized.skillId,
        normalized.skillName,
        normalized.skillDescription,
        JSON.stringify(normalized.tags),
        JSON.stringify(normalized.examples),
        JSON.stringify(normalized.inputModes),
        JSON.stringify(normalized.outputModes),
        JSON.stringify(collectionIds),
        normalized.approvalRequired ? 1 : 0,
        normalized.streamingEnabled ? 1 : 0,
        normalized.pushNotificationsEnabled ? 1 : 0,
        normalized.fileArtifactsEnabled ? 1 : 0,
        normalized.enabled ? 1 : 0,
        normalized.priority,
        normalized.maxInputCharacters,
        normalized.maxActiveTasks,
        normalized.maxFileBytes,
        normalized.maxFiles,
        timestamp,
        id,
        project,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("A2A endpoint с таким skill ID уже существует в проекте");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "a2a.endpoint.updated", `Обновлён A2A endpoint «${normalized.name}»`, {
      projectId: project,
      endpointId: id,
      enabled: normalized.enabled,
      actor: actor.slice(0, 200),
    });
    return this.listA2AEndpoints(project).find((endpoint) => endpoint.id === id) ?? null;
  }

  rotateA2AEndpointToken(
    id: string,
    projectId = "default",
    actor = "system",
  ): { endpoint: Record<string, unknown>; accessToken: string } | null {
    const project = this.requireProject(projectId);
    const current = this.getA2AEndpointConnection(id, project);
    if (!current) return null;
    const accessToken = `agat_a2a_${createToken(32)}`;
    const timestamp = nowIso();
    this.db.prepare(`
      UPDATE a2a_endpoints SET token_hash = ?, token_suffix = ?, token_rotated_at = ?, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(hashToken(accessToken), accessToken.slice(-6), timestamp, timestamp, id, project);
    this.addEvent(null, null, null, "warn", "a2a.endpoint.token_rotated", `Токен A2A endpoint «${current.name}» заменён`, {
      projectId: project,
      endpointId: id,
      actor: actor.slice(0, 200),
    });
    return {
      endpoint: this.listA2AEndpoints(project).find((endpoint) => endpoint.id === id)!,
      accessToken,
    };
  }

  deleteA2AEndpoint(id: string, projectId = "default", actor = "system"): boolean {
    const project = this.requireProject(projectId);
    const current = this.getA2AEndpointConnection(id, project);
    if (!current) return false;
    const active = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM a2a_tasks t JOIN runs r ON r.id = t.run_id
      WHERE t.endpoint_id = ? AND r.status IN ('queued', 'running', 'waiting_approval')
    `).get(id) as Row).count);
    if (active > 0) throw new Error("Нельзя удалить A2A endpoint с активными tasks; сначала отключите или отмените их");
    this.db.prepare("DELETE FROM a2a_endpoints WHERE id = ? AND project_id = ?").run(id, project);
    this.addEvent(null, null, null, "warn", "a2a.endpoint.deleted", `A2A endpoint «${current.name}» удалён`, {
      projectId: project,
      endpointId: id,
      actor: actor.slice(0, 200),
    });
    return true;
  }

  createA2ATask(
    endpoint: A2AEndpointConnection,
    request: A2ANormalizedMessage,
    traceparent: string | null,
  ): Record<string, unknown> {
    const existing = this.db.prepare(`
      SELECT id, request_sha256 FROM a2a_tasks
      WHERE endpoint_id = ? AND client_message_id = ?
    `).get(endpoint.id, request.message.messageId) as Row | undefined;
    if (existing) {
      if (existing.request_sha256 !== request.requestSha256) {
        throw new Error("A2A messageId уже использован с другим содержимым");
      }
      return this.getA2ATask(endpoint.id, String(existing.id), request.historyLength, true)!;
    }
    const activeTasks = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM a2a_tasks t JOIN runs r ON r.id = t.run_id
      WHERE t.endpoint_id = ? AND r.status IN ('queued', 'running', 'waiting_approval')
    `).get(endpoint.id) as Row).count);
    if (activeTasks >= endpoint.maxActiveTasks) {
      throw new Error(`Достигнут лимит активных A2A tasks: ${endpoint.maxActiveTasks}`);
    }
    const created = this.createRun({
      name: `A2A · ${endpoint.name} · ${request.message.messageId}`.slice(0, 120),
      input: request.input,
      executionMode: "sequential",
      priority: endpoint.priority,
      approvalRequired: endpoint.approvalRequired,
      agentIds: [endpoint.agentId],
      resultDestination: "history",
      knowledgeCollectionIds: endpoint.knowledgeCollectionIds,
    }, endpoint.projectId, traceparent);
    if (request.files.length) {
      const run = this.db.prepare("SELECT id, artifact_path FROM runs WHERE id = ?").get(created.id) as Row;
      try {
        for (const file of request.files) {
          const storageName = `${randomUUID().slice(0, 8)}-${safeArtifactName(file.filename)}`;
          this.persistArtifact(
            { id: null, run_id: created.id, artifact_path: run.artifact_path ?? "" },
            file.filename,
            "a2a_input",
            file.mediaType,
            file.bytes,
            path.posix.join("a2a-input", storageName),
          );
        }
      } catch (error) {
        const failedAt = nowIso();
        this.db.prepare("UPDATE runs SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ?")
          .run(failedAt, failedAt, created.id);
        throw error;
      }
    }
    const taskId = randomUUID();
    const timestamp = nowIso();
    this.db.prepare(`
      INSERT INTO a2a_tasks(
        id, endpoint_id, project_id, run_id, context_id, client_message_id,
        request_sha256, message_blob, external_traceparent, protocol_version,
        adapter_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      taskId,
      endpoint.id,
      endpoint.projectId,
      created.id,
      request.contextId,
      request.message.messageId,
      request.requestSha256,
      encryptJson(request.message, this.credentialsKey),
      traceparent,
      A2A_PROTOCOL_VERSION,
      A2A_ADAPTER_VERSION,
      timestamp,
      timestamp,
    );
    this.addEvent(created.id, null, null, "info", "a2a.task.accepted", "A2A task принят в локальный scheduler", {
      endpointId: endpoint.id,
      taskId,
      contextId: request.contextId,
      clientMessageId: request.message.messageId,
      protocolVersion: A2A_PROTOCOL_VERSION,
      externalTraceparent: traceparent,
      inputModes: request.message.parts.map((part) => part.mediaType ?? "unknown"),
      fileCount: request.files.length,
    });
    return this.getA2ATask(endpoint.id, taskId, request.historyLength, true)!;
  }

  private a2aTaskRow(endpointId: string, taskId: string): Row | null {
    const row = this.db.prepare(`
      SELECT t.*, e.name AS endpoint_name, r.status AS run_status,
        e.output_modes_json, e.file_artifacts_enabled, e.max_file_bytes, e.max_files,
        r.trace_id, r.root_span_id, r.updated_at AS run_updated_at,
        r.completed_at AS run_completed_at,
        (SELECT output FROM stages WHERE run_id = r.id ORDER BY position DESC LIMIT 1) AS final_output
      FROM a2a_tasks t
      JOIN a2a_endpoints e ON e.id = t.endpoint_id
      JOIN runs r ON r.id = t.run_id
      WHERE t.endpoint_id = ? AND t.id = ?
    `).get(endpointId, taskId) as Row | undefined;
    if (!row) return null;
    if (row.updated_at !== row.run_updated_at) {
      const runUpdatedAt = String(row.run_updated_at);
      this.db.prepare("UPDATE a2a_tasks SET updated_at = ? WHERE id = ?").run(runUpdatedAt, taskId);
      row.updated_at = runUpdatedAt;
    }
    return row;
  }

  private a2aStatusMessage(taskId: string, contextId: string, state: A2ATaskState): A2AMessage | null {
    let text = "";
    if (state === "TASK_STATE_AUTH_REQUIRED") text = "Task ожидает решения оператора АГАТ";
    else if (state === "TASK_STATE_FAILED") text = "Локальное выполнение task завершилось ошибкой";
    else if (state === "TASK_STATE_CANCELED") text = "Task отменён";
    if (!text) return null;
    return {
      messageId: `${taskId}-status-${state.toLowerCase()}`,
      contextId,
      taskId,
      role: "ROLE_AGENT",
      parts: [{ text, mediaType: "text/plain" }],
    };
  }

  private a2aTaskDto(row: Row, historyLength: number, includeArtifacts: boolean): Record<string, unknown> {
    const state = runStatusToA2AState(String(row.run_status));
    const contextId = String(row.context_id);
    const taskId = String(row.id);
    const statusMessage = this.a2aStatusMessage(taskId, contextId, state);
    const status = {
      state,
      ...(statusMessage ? { message: statusMessage } : {}),
      timestamp: String(row.run_updated_at),
    };
    const result: Record<string, unknown> = {
      id: taskId,
      contextId,
      status,
      metadata: {
        "io.agat.a2a": {
          protocolVersion: String(row.protocol_version),
          adapterVersion: String(row.adapter_version),
          traceId: String(row.trace_id),
          traceparent: `00-${String(row.trace_id)}-${String(row.root_span_id)}-01`,
        },
      },
    };
    if (includeArtifacts) {
      const artifacts: Array<Record<string, unknown>> = [];
      if (state === "TASK_STATE_COMPLETED") {
        const output = typeof row.final_output === "string" ? row.final_output : "";
        const outputModes = parseJson<string[]>(row.output_modes_json, ["text/plain"]);
        if (outputModes.includes("text/plain")) {
          artifacts.push({
            artifactId: `${taskId}-result`,
            name: "result.txt",
            description: "Финальный результат опубликованного агента АГАТ",
            parts: [{ text: output, mediaType: "text/plain" }],
            metadata: {
              sha256: sha256Text(output),
              bytes: Buffer.byteLength(output),
            },
          });
        }
        if (Number(row.file_artifacts_enabled) === 1) {
          const maxFiles = Math.max(1, Math.min(8, Number(row.max_files)));
          const maxFileBytes = Math.max(1_024, Math.min(2_000_000, Number(row.max_file_bytes)));
          const candidates = this.db.prepare(`
            SELECT id, name, media_type, size_bytes, sha256 FROM artifacts
            WHERE run_id = ? AND kind = 'agent_artifact'
            ORDER BY created_at ASC, name ASC LIMIT ?
          `).all(String(row.run_id), maxFiles) as Row[];
          for (const candidate of candidates) {
            const mediaType = String(candidate.media_type).split(";", 1)[0]!.trim().toLowerCase();
            if (!outputModes.includes(mediaType) || Number(candidate.size_bytes) > maxFileBytes) continue;
            const download = this.getArtifactDownload(String(candidate.id), String(row.project_id));
            if (!download) continue;
            const bytes = fs.readFileSync(download.filePath);
            const part = mediaType.startsWith("text/")
              ? { text: bytes.toString("utf8"), filename: String(candidate.name), mediaType }
              : { raw: bytes.toString("base64"), filename: String(candidate.name), mediaType };
            artifacts.push({
              artifactId: String(candidate.id),
              name: String(candidate.name),
              description: "Bounded agent artifact АГАТ",
              parts: [part],
              metadata: {
                sha256: String(candidate.sha256),
                bytes: Number(candidate.size_bytes),
              },
            });
          }
        }
      }
      result.artifacts = artifacts;
    }
    if (historyLength > 0) {
      const message = decryptJson(row.message_blob, this.credentialsKey) as A2AMessage;
      result.history = [message].slice(-historyLength);
    }
    return result;
  }

  getA2ATask(
    endpointId: string,
    taskId: string,
    historyLength = 1,
    includeArtifacts = true,
  ): Record<string, unknown> | null {
    const row = this.a2aTaskRow(endpointId, taskId);
    return row ? this.a2aTaskDto(row, Math.max(0, Math.min(100, Math.trunc(historyLength))), includeArtifacts) : null;
  }

  listA2ATasks(endpointId: string, input: {
    contextId?: string;
    status?: A2ATaskState;
    pageSize?: number;
    pageToken?: string;
    historyLength?: number;
    statusTimestampAfter?: string;
    includeArtifacts?: boolean;
  }): Record<string, unknown> {
    const pageSize = Math.max(1, Math.min(100, Math.trunc(input.pageSize ?? 50)));
    const conditions = ["t.endpoint_id = ?"];
    const params: SqlScalar[] = [endpointId];
    if (input.contextId) {
      conditions.push("t.context_id = ?");
      params.push(input.contextId);
    }
    const statusMap: Partial<Record<A2ATaskState, string>> = {
      TASK_STATE_SUBMITTED: "queued",
      TASK_STATE_WORKING: "running",
      TASK_STATE_AUTH_REQUIRED: "waiting_approval",
      TASK_STATE_COMPLETED: "completed",
      TASK_STATE_FAILED: "failed",
      TASK_STATE_CANCELED: "cancelled",
    };
    if (input.status) {
      const runStatus = statusMap[input.status];
      if (!runStatus) throw new Error("Фильтр A2A status не поддерживается");
      conditions.push("r.status = ?");
      params.push(runStatus);
    }
    if (input.statusTimestampAfter) {
      conditions.push("r.updated_at >= ?");
      params.push(input.statusTimestampAfter);
    }
    if (input.pageToken) {
      let cursor: { updatedAt?: unknown; id?: unknown };
      try {
        cursor = JSON.parse(Buffer.from(input.pageToken, "base64url").toString("utf8")) as { updatedAt?: unknown; id?: unknown };
      } catch {
        throw new Error("Некорректный A2A pageToken");
      }
      if (typeof cursor.updatedAt !== "string" || typeof cursor.id !== "string") throw new Error("Некорректный A2A pageToken");
      conditions.push("(r.updated_at < ? OR (r.updated_at = ? AND t.id < ?))");
      params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
    }
    const where = conditions.join(" AND ");
    const rows = this.db.prepare(`
      SELECT t.id, r.updated_at AS run_updated_at
      FROM a2a_tasks t JOIN runs r ON r.id = t.run_id
      WHERE ${where}
      ORDER BY r.updated_at DESC, t.id DESC LIMIT ?
    `).all(...params, pageSize + 1) as Row[];
    const visibleRows = rows.slice(0, pageSize);
    const tasks = visibleRows.map((row) => this.getA2ATask(
      endpointId,
      String(row.id),
      input.historyLength ?? 0,
      input.includeArtifacts ?? false,
    )!);
    const last = visibleRows.at(-1);
    const nextPageToken = rows.length > pageSize && last
      ? Buffer.from(JSON.stringify({ updatedAt: last.run_updated_at, id: last.id })).toString("base64url")
      : "";
    const totalConditions = conditions.filter((condition) => !condition.startsWith("(r.updated_at <"));
    const totalParams = input.pageToken ? params.slice(0, -3) : params;
    const totalSize = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM a2a_tasks t JOIN runs r ON r.id = t.run_id
      WHERE ${totalConditions.join(" AND ")}
    `).get(...totalParams) as Row).count);
    return { tasks, nextPageToken, pageSize, totalSize };
  }

  cancelA2ATask(endpointId: string, taskId: string): { kind: "not_found" | "not_cancelable" | "cancelled"; task?: Record<string, unknown> } {
    const row = this.a2aTaskRow(endpointId, taskId);
    if (!row) return { kind: "not_found" };
    if (row.run_status === "cancelled") return { kind: "cancelled", task: this.a2aTaskDto(row, 1, true) };
    if (!["queued", "running", "waiting_approval"].includes(String(row.run_status))) return { kind: "not_cancelable" };
    this.cancelRun(String(row.run_id), String(row.project_id));
    const timestamp = nowIso();
    this.db.prepare("UPDATE a2a_tasks SET canceled_at = ?, updated_at = ? WHERE id = ?")
      .run(timestamp, timestamp, taskId);
    const updated = this.a2aTaskRow(endpointId, taskId)!;
    return { kind: "cancelled", task: this.a2aTaskDto(updated, 1, true) };
  }

  listRecentA2ATasks(projectId = "default", limit = 100): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    return (this.db.prepare(`
      SELECT t.id, t.endpoint_id, t.run_id, t.context_id, t.client_message_id,
        t.external_traceparent, t.protocol_version, t.adapter_version,
        t.created_at, r.updated_at, r.status AS run_status, r.trace_id,
        e.name AS endpoint_name, e.agent_id
      FROM a2a_tasks t
      JOIN runs r ON r.id = t.run_id
      JOIN a2a_endpoints e ON e.id = t.endpoint_id
      WHERE t.project_id = ?
      ORDER BY r.updated_at DESC, t.id DESC LIMIT ?
    `).all(project, Math.max(1, Math.min(500, Math.trunc(limit)))) as Row[]).map((row) => ({
      id: row.id,
      endpointId: row.endpoint_id,
      endpointName: row.endpoint_name,
      agentId: row.agent_id,
      runId: row.run_id,
      contextId: row.context_id,
      clientMessageId: row.client_message_id,
      state: runStatusToA2AState(String(row.run_status)),
      traceId: row.trace_id,
      hasExternalTraceparent: typeof row.external_traceparent === "string" && Boolean(row.external_traceparent),
      protocolVersion: row.protocol_version,
      adapterVersion: row.adapter_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  private a2aPushConfigDto(row: Row): Record<string, unknown> {
    const config = decryptJson(row.callback_blob, this.credentialsKey) as A2ANormalizedPushConfig;
    return {
      id: row.id,
      taskId: row.task_id,
      url: config.url,
      ...(config.token ? { token: config.token } : {}),
      ...(config.authentication ? {
        authentication: {
          scheme: config.authentication.scheme,
          credentialsSuffix: row.auth_suffix,
        },
      } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createA2APushConfig(
    endpointId: string,
    taskId: string,
    config: A2ANormalizedPushConfig,
  ): Record<string, unknown> {
    const task = this.db.prepare(`
      SELECT t.project_id, t.run_id, e.push_notifications_enabled
      FROM a2a_tasks t JOIN a2a_endpoints e ON e.id = t.endpoint_id
      WHERE t.id = ? AND t.endpoint_id = ?
    `).get(taskId, endpointId) as Row | undefined;
    if (!task) throw new Error("A2A task не найден");
    if (Number(task.push_notifications_enabled) !== 1) throw new Error("Push notifications выключены policy endpoint");
    const timestamp = nowIso();
    const origin = new URL(config.url).origin;
    const authSuffix = config.authentication?.credentials.slice(-6) ?? "";
    try {
      this.db.prepare(`
        INSERT INTO a2a_push_configs(
          id, task_id, endpoint_id, project_id, callback_blob, callback_origin,
          auth_scheme, auth_suffix, last_state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
      `).run(
        config.id,
        taskId,
        endpointId,
        String(task.project_id),
        encryptJson(config, this.credentialsKey),
        origin,
        config.authentication?.scheme ?? null,
        authSuffix,
        timestamp,
        timestamp,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        const existing = this.db.prepare("SELECT * FROM a2a_push_configs WHERE id = ? AND task_id = ?")
          .get(config.id, taskId) as Row | undefined;
        if (existing) return this.a2aPushConfigDto(existing);
      }
      throw error;
    }
    this.addEvent(String(task.run_id), null, null, "info", "a2a.push.configured", "Настроен A2A push callback", {
      endpointId,
      taskId,
      configId: config.id,
      callbackOrigin: origin,
      authScheme: config.authentication?.scheme ?? null,
    });
    const row = this.db.prepare("SELECT * FROM a2a_push_configs WHERE id = ?").get(config.id) as Row;
    return this.a2aPushConfigDto(row);
  }

  getA2APushConfig(endpointId: string, taskId: string, configId: string): Record<string, unknown> | null {
    const row = this.db.prepare(`
      SELECT * FROM a2a_push_configs WHERE endpoint_id = ? AND task_id = ? AND id = ?
    `).get(endpointId, taskId, configId) as Row | undefined;
    return row ? this.a2aPushConfigDto(row) : null;
  }

  listA2APushConfigs(endpointId: string, taskId: string): Record<string, unknown> {
    const exists = this.db.prepare("SELECT id FROM a2a_tasks WHERE endpoint_id = ? AND id = ?")
      .get(endpointId, taskId);
    if (!exists) throw new Error("A2A task не найден");
    const configs = (this.db.prepare(`
      SELECT * FROM a2a_push_configs WHERE endpoint_id = ? AND task_id = ? ORDER BY created_at, id
    `).all(endpointId, taskId) as Row[]).map((row) => this.a2aPushConfigDto(row));
    return { configs, nextPageToken: "" };
  }

  deleteA2APushConfig(endpointId: string, taskId: string, configId: string): boolean {
    const row = this.db.prepare(`
      SELECT pc.*, t.run_id FROM a2a_push_configs pc
      JOIN a2a_tasks t ON t.id = pc.task_id
      WHERE pc.endpoint_id = ? AND pc.task_id = ? AND pc.id = ?
    `).get(endpointId, taskId, configId) as Row | undefined;
    if (!row) return false;
    this.db.prepare("DELETE FROM a2a_push_configs WHERE id = ?").run(configId);
    this.addEvent(String(row.run_id), null, null, "info", "a2a.push.deleted", "Удалён A2A push callback", {
      endpointId,
      taskId,
      configId,
      callbackOrigin: row.callback_origin,
    });
    return true;
  }

  private collectA2APushUpdates(): void {
    const configs = this.db.prepare(`
      SELECT pc.*, t.context_id, t.run_id, r.status AS run_status, r.updated_at AS run_updated_at
      FROM a2a_push_configs pc
      JOIN a2a_tasks t ON t.id = pc.task_id
      JOIN runs r ON r.id = t.run_id
      JOIN a2a_endpoints e ON e.id = pc.endpoint_id
      WHERE pc.last_state <> r.status AND e.enabled = 1 AND e.push_notifications_enabled = 1
      ORDER BY r.updated_at, pc.created_at
    `).all() as Row[];
    const insert = this.db.prepare(`
      INSERT INTO a2a_push_deliveries(
        id, config_id, task_id, project_id, event_kind, task_state,
        payload_blob, status, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'status', ?, ?, 'pending', 0, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `);
    const updateConfig = this.db.prepare("UPDATE a2a_push_configs SET last_state = ?, updated_at = ? WHERE id = ?");
    for (const config of configs) {
      const taskState = runStatusToA2AState(String(config.run_status));
      const timestamp = nowIso();
      const task = this.getA2ATask(String(config.endpoint_id), String(config.task_id), 0, false);
      const status = task && typeof task.status === "object" && task.status
        ? task.status as Record<string, unknown>
        : { state: taskState, timestamp: config.run_updated_at };
      const payload = {
        statusUpdate: {
          taskId: String(config.task_id),
          contextId: String(config.context_id),
          status,
        },
      };
      insert.run(
        randomUUID(),
        String(config.id),
        String(config.task_id),
        String(config.project_id),
        taskState,
        encryptJson(payload, this.credentialsKey),
        timestamp,
        timestamp,
        timestamp,
      );
      updateConfig.run(String(config.run_status), timestamp, String(config.id));
    }
  }

  claimA2APushDeliveries(limit = 10): Array<{
    deliveryId: string;
    taskId: string;
    url: string;
    authorization: string | null;
    payload: Record<string, unknown>;
    attempts: number;
  }> {
    this.collectA2APushUpdates();
    const timestamp = nowIso();
    const rows = this.db.prepare(`
      SELECT d.*, pc.callback_blob FROM a2a_push_deliveries d
      JOIN a2a_push_configs pc ON pc.id = d.config_id
      JOIN a2a_endpoints e ON e.id = pc.endpoint_id
      WHERE d.status = 'pending' AND d.next_attempt_at <= ?
        AND e.enabled = 1 AND e.push_notifications_enabled = 1
      ORDER BY d.next_attempt_at, d.created_at LIMIT ?
    `).all(timestamp, Math.max(1, Math.min(50, Math.trunc(limit)))) as Row[];
    const claim = this.db.prepare(`
      UPDATE a2a_push_deliveries SET status = 'delivering', updated_at = ?
      WHERE id = ? AND status = 'pending'
    `);
    const result: Array<{
      deliveryId: string;
      taskId: string;
      url: string;
      authorization: string | null;
      payload: Record<string, unknown>;
      attempts: number;
    }> = [];
    for (const row of rows) {
      if (Number(claim.run(timestamp, String(row.id)).changes) !== 1) continue;
      const config = decryptJson(row.callback_blob, this.credentialsKey) as A2ANormalizedPushConfig;
      result.push({
        deliveryId: String(row.id),
        taskId: String(row.task_id),
        url: config.url,
        authorization: config.authentication ? `${config.authentication.scheme} ${config.authentication.credentials}` : null,
        payload: decryptJson(row.payload_blob, this.credentialsKey) as Record<string, unknown>,
        attempts: Number(row.attempts),
      });
    }
    return result;
  }

  completeA2APushDelivery(deliveryId: string, error: string | null): void {
    const row = this.db.prepare(`
      SELECT d.*, t.run_id FROM a2a_push_deliveries d
      JOIN a2a_tasks t ON t.id = d.task_id WHERE d.id = ? AND d.status = 'delivering'
    `).get(deliveryId) as Row | undefined;
    if (!row) return;
    const timestamp = nowIso();
    if (!error) {
      this.db.prepare(`
        UPDATE a2a_push_deliveries SET status = 'delivered', delivered_at = ?, updated_at = ? WHERE id = ?
      `).run(timestamp, timestamp, deliveryId);
      this.addEvent(String(row.run_id), null, null, "info", "a2a.push.delivered", "A2A push update доставлен", {
        deliveryId,
        taskId: row.task_id,
        taskState: row.task_state,
      });
      return;
    }
    const attempts = Number(row.attempts) + 1;
    const terminal = attempts >= 5;
    const nextAttemptAt = new Date(Date.now() + Math.min(300, 2 ** attempts) * 1_000).toISOString();
    this.db.prepare(`
      UPDATE a2a_push_deliveries SET status = ?, attempts = ?, next_attempt_at = ?,
        last_error = ?, updated_at = ? WHERE id = ?
    `).run(terminal ? "failed" : "pending", attempts, nextAttemptAt, error.slice(0, 1_000), timestamp, deliveryId);
    if (terminal) {
      this.addEvent(String(row.run_id), null, null, "error", "a2a.push.failed", "A2A push update не доставлен после retries", {
        deliveryId,
        taskId: row.task_id,
        attempts,
      });
    }
  }

  private a2aRemoteConnection(row: Row): A2ARemoteConnection {
    const capabilities = parseJson<A2ARemoteConnection["capabilities"]>(row.capabilities_json, {
      streaming: false,
      pushNotifications: false,
    });
    const authMode = String(row.auth_mode) as A2ARemoteConnection["authMode"];
    let tokenEndpointOrigin: string | null = null;
    if (authMode === "oauth2_token_exchange") {
      const auth = decryptJson(row.auth_blob, this.credentialsKey) as A2ARemoteAuthMaterial;
      if (typeof auth.tokenUrl === "string") {
        try {
          tokenEndpointOrigin = new URL(auth.tokenUrl).origin;
        } catch {
          tokenEndpointOrigin = null;
        }
      }
    }
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      description: String(row.description),
      agentCardUrl: String(row.agent_card_url),
      cardSha256: String(row.card_sha256),
      interfaceUrl: String(row.interface_url),
      protocolVersion: String(row.protocol_version),
      tenant: typeof row.tenant === "string" && row.tenant ? row.tenant : null,
      skillId: String(row.skill_id),
      skillName: String(row.skill_name),
      inputModes: parseJson<string[]>(row.input_modes_json, ["text/plain"]),
      outputModes: parseJson<string[]>(row.output_modes_json, ["text/plain"]),
      capabilities,
      authMode,
      authSuffix: String(row.auth_suffix),
      tokenEndpointOrigin,
      enabled: Number(row.enabled) === 1,
      allowFileArtifacts: Number(row.allow_file_artifacts) === 1,
      maxResponseBytes: Number(row.max_response_bytes),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private normalizeA2ARemoteAuth(input: CreateA2ARemoteInput["auth"]): A2ARemoteAuthMaterial {
    if (!input || !["none", "bearer", "oauth2_token_exchange"].includes(input.mode)) {
      throw new Error("Неизвестный auth mode outbound A2A peer");
    }
    if (input.mode === "none") return { mode: "none" };
    if (input.mode === "bearer") {
      const bearerToken = requiredAgentText(input.bearerToken, "Bearer token outbound A2A peer", 8_000);
      if (/[\r\n]/.test(bearerToken)) throw new Error("Bearer token содержит управляющие символы");
      return { mode: "bearer", bearerToken };
    }
    const tokenUrl = requiredAgentText(input.tokenUrl, "OAuth token URL", 2_048);
    let parsed: URL;
    try {
      parsed = new URL(tokenUrl);
    } catch {
      throw new Error("OAuth token URL должен быть абсолютным HTTP(S) URL");
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "::1", "[::1]", "localhost"].includes(parsed.hostname))) {
      throw new Error("OAuth token URL требует HTTPS; HTTP разрешён только для loopback");
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("OAuth token URL не должен содержать credentials, query или fragment");
    const scopes = Array.isArray(input.scopes)
      ? [...new Set(input.scopes.map((scope) => requiredAgentText(scope, "OAuth scope", 200)))]
      : [];
    if (scopes.length > 32 || scopes.some((scope) => /\s/.test(scope))) throw new Error("OAuth scopes содержат недопустимое значение");
    return {
      mode: "oauth2_token_exchange",
      tokenUrl: parsed.toString(),
      audience: input.audience ? requiredAgentText(input.audience, "OAuth audience", 500) : undefined,
      scopes,
      clientId: requiredAgentText(input.clientId, "OAuth client ID", 500),
      clientSecret: requiredAgentText(input.clientSecret, "OAuth client secret", 8_000),
    };
  }

  getA2ARemoteConnection(id: string, projectId?: string, enabledOnly = false): A2ARemoteConnection | null {
    const conditions = ["id = ?"];
    const params: SqlScalar[] = [id];
    if (projectId !== undefined) {
      conditions.push("project_id = ?");
      params.push(normalizeProjectId(projectId));
    }
    if (enabledOnly) conditions.push("enabled = 1");
    const row = this.db.prepare(`SELECT * FROM a2a_remotes WHERE ${conditions.join(" AND ")}`)
      .get(...params) as Row | undefined;
    return row ? this.a2aRemoteConnection(row) : null;
  }

  getA2ARemoteAuth(id: string, projectId: string): A2ARemoteAuthMaterial | null {
    const row = this.db.prepare("SELECT auth_blob FROM a2a_remotes WHERE id = ? AND project_id = ?")
      .get(id, normalizeProjectId(projectId)) as Row | undefined;
    return row ? decryptJson(row.auth_blob, this.credentialsKey) as A2ARemoteAuthMaterial : null;
  }

  listA2ARemotes(projectId = "default") {
    const project = normalizeProjectId(projectId);
    return (this.db.prepare(`
      SELECT r.*,
        (SELECT COUNT(*) FROM a2a_outbound_tasks t WHERE t.remote_id = r.id) AS total_tasks,
        (SELECT MAX(t.updated_at) FROM a2a_outbound_tasks t WHERE t.remote_id = r.id) AS last_task_at
      FROM a2a_remotes r WHERE r.project_id = ? ORDER BY r.updated_at DESC, r.name COLLATE NOCASE
    `).all(project) as Row[]).map((row) => ({
      ...this.a2aRemoteConnection(row),
      totalTasks: Number(row.total_tasks),
      lastTaskAt: typeof row.last_task_at === "string" ? row.last_task_at : null,
    }));
  }

  createA2ARemote(
    input: CreateA2ARemoteInput,
    discovered: {
      name: string;
      description: string;
      agentCardUrl: string;
      interfaceUrl: string;
      protocolVersion: string;
      tenant: string | null;
      skillId: string;
      skillName: string;
      inputModes: string[];
      outputModes: string[];
      capabilities: A2ARemoteConnection["capabilities"];
      cardSha256: string;
    },
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const auth = this.normalizeA2ARemoteAuth(input.auth);
    const id = randomUUID();
    const timestamp = nowIso();
    const name = input.name ? requiredAgentText(input.name, "Название outbound A2A peer", 120) : discovered.name;
    const authSecret = auth.mode === "bearer" ? auth.bearerToken! : auth.mode === "oauth2_token_exchange" ? auth.clientSecret! : "";
    try {
      this.db.prepare(`
        INSERT INTO a2a_remotes(
          id, project_id, name, description, agent_card_url, interface_url,
          protocol_version, tenant, skill_id, skill_name, input_modes_json,
          output_modes_json, capabilities_json, card_sha256, auth_mode, auth_blob,
          auth_suffix, enabled, allow_file_artifacts, max_response_bytes,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        project,
        name,
        discovered.description,
        discovered.agentCardUrl,
        discovered.interfaceUrl,
        discovered.protocolVersion,
        discovered.tenant,
        discovered.skillId,
        discovered.skillName,
        JSON.stringify(discovered.inputModes),
        JSON.stringify(discovered.outputModes),
        JSON.stringify(discovered.capabilities),
        discovered.cardSha256,
        auth.mode,
        encryptJson(auth, this.credentialsKey),
        authSecret.slice(-6),
        input.enabled === false ? 0 : 1,
        input.allowFileArtifacts === true ? 1 : 0,
        Math.max(65_536, Math.min(4_194_304, Math.trunc(input.maxResponseBytes ?? 1_048_576))),
        actor.slice(0, 200),
        timestamp,
        timestamp,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("Outbound A2A peer с этим Agent Card и skill уже существует в проекте");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "a2a.remote.created", `Добавлен outbound A2A peer «${name}»`, {
      projectId: project,
      remoteId: id,
      agentCardOrigin: new URL(discovered.agentCardUrl).origin,
      interfaceOrigin: new URL(discovered.interfaceUrl).origin,
      skillId: discovered.skillId,
      authMode: auth.mode,
      tokenEndpointOrigin: auth.mode === "oauth2_token_exchange" ? new URL(auth.tokenUrl!).origin : null,
      oauthAudience: auth.mode === "oauth2_token_exchange" ? auth.audience ?? null : null,
      oauthScopes: auth.mode === "oauth2_token_exchange" ? auth.scopes ?? [] : [],
      actor: actor.slice(0, 200),
    });
    return this.listA2ARemotes(project).find((remote) => remote.id === id)!;
  }

  updateA2ARemote(
    id: string,
    input: UpdateA2ARemoteInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const current = this.getA2ARemoteConnection(id, project);
    if (!current) return null;
    const currentAuth = this.getA2ARemoteAuth(id, project)!;
    const auth = input.auth ? this.normalizeA2ARemoteAuth(input.auth) : currentAuth;
    const authSecret = auth.mode === "bearer" ? auth.bearerToken! : auth.mode === "oauth2_token_exchange" ? auth.clientSecret! : "";
    const timestamp = nowIso();
    this.db.prepare(`
      UPDATE a2a_remotes SET name = ?, auth_mode = ?, auth_blob = ?, auth_suffix = ?,
        enabled = ?, allow_file_artifacts = ?, max_response_bytes = ?, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(
      input.name ? requiredAgentText(input.name, "Название outbound A2A peer", 120) : current.name,
      auth.mode,
      encryptJson(auth, this.credentialsKey),
      authSecret.slice(-6),
      (input.enabled ?? current.enabled) ? 1 : 0,
      (input.allowFileArtifacts ?? current.allowFileArtifacts) ? 1 : 0,
      Math.max(65_536, Math.min(4_194_304, Math.trunc(input.maxResponseBytes ?? current.maxResponseBytes))),
      timestamp,
      id,
      project,
    );
    this.addEvent(null, null, null, "info", "a2a.remote.updated", `Обновлён outbound A2A peer «${current.name}»`, {
      projectId: project,
      remoteId: id,
      authMode: auth.mode,
      tokenEndpointOrigin: auth.mode === "oauth2_token_exchange" ? new URL(auth.tokenUrl!).origin : null,
      oauthAudience: auth.mode === "oauth2_token_exchange" ? auth.audience ?? null : null,
      oauthScopes: auth.mode === "oauth2_token_exchange" ? auth.scopes ?? [] : [],
      actor: actor.slice(0, 200),
    });
    return this.listA2ARemotes(project).find((remote) => remote.id === id) ?? null;
  }

  deleteA2ARemote(id: string, projectId = "default", actor = "system"): boolean {
    const project = this.requireProject(projectId);
    const remote = this.getA2ARemoteConnection(id, project);
    if (!remote) return false;
    if (this.db.prepare(`SELECT id FROM a2a_outbound_tasks WHERE project_id = ?
      AND remote_id = ? AND client_message_id LIKE 'agat-draft-%' LIMIT 1`).get(project, id)) {
      throw new Error("История черновиков A2A сохраняется вместе с подключением. Отключите peer вместо удаления");
    }
    this.db.prepare("DELETE FROM a2a_remotes WHERE id = ? AND project_id = ?").run(id, project);
    this.addEvent(null, null, null, "warn", "a2a.remote.deleted", `Удалён outbound A2A peer «${remote.name}»`, {
      projectId: project,
      remoteId: id,
      actor: actor.slice(0, 200),
    });
    return true;
  }

  recordA2AOutboundTask(
    remote: A2ARemoteConnection,
    request: Record<string, unknown>,
    response: Record<string, unknown>,
    actor: { subject: string; display: string },
    delegated: boolean,
    reservation?: { runId: string; stageId: string },
  ): Record<string, unknown> {
    const message = request.message && typeof request.message === "object" && !Array.isArray(request.message)
      ? request.message as Record<string, unknown>
      : {};
    const messageId = typeof message.messageId === "string" ? message.messageId : "";
    if (!messageId) throw new Error("Outbound A2A messageId обязателен");
    if (messageId.startsWith("agat-draft-") && !reservation) throw new Error("Зарезервированный messageId A2A");
    const task = response.task && typeof response.task === "object" && !Array.isArray(response.task)
      ? response.task as Record<string, unknown>
      : null;
    const status = task?.status && typeof task.status === "object" && !Array.isArray(task.status)
      ? task.status as Record<string, unknown>
      : {};
    const state = reservation ? "AGAT_OUTCOME_UNKNOWN"
      : typeof status.state === "string" ? status.state : task ? "TASK_STATE_UNSPECIFIED" : "TASK_STATE_COMPLETED";
    const remoteTaskId = task && typeof task.id === "string" ? task.id : null;
    const contextId = task && typeof task.contextId === "string"
      ? task.contextId
      : typeof message.contextId === "string" ? message.contextId : randomUUID();
    const requestSha256 = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const existing = this.db.prepare("SELECT * FROM a2a_outbound_tasks WHERE remote_id = ? AND client_message_id = ?")
      .get(remote.id, messageId) as Row | undefined;
    if (existing) {
      if (reservation) throw new Error("Вызов A2A уже зарегистрирован для этого шага");
      if (existing.request_sha256 !== requestSha256) throw new Error("Outbound A2A messageId уже использован с другим содержимым");
      return this.a2aOutboundTaskDto(existing);
    }
    const id = randomUUID();
    const timestamp = nowIso();
    const traceId = randomUUID().replaceAll("-", "");
    this.db.prepare(`
      INSERT INTO a2a_outbound_tasks(
        id, remote_id, project_id, remote_task_id, context_id, client_message_id,
        state, request_sha256, request_blob, response_blob, trace_id,
        actor_subject, actor_display, delegated, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      remote.id,
      remote.projectId,
      remoteTaskId,
      contextId,
      messageId,
      state,
      requestSha256,
      encryptJson(request, this.credentialsKey),
      encryptJson(response, this.credentialsKey),
      traceId,
      actor.subject.slice(0, 500),
      actor.display.slice(0, 200),
      delegated ? 1 : 0,
      timestamp,
      timestamp,
    );
    this.addEvent(reservation?.runId ?? null, reservation?.stageId ?? null, null, "info",
      reservation ? "a2a.draft.reserved" : "a2a.outbound.recorded",
      reservation ? "Зарегистрирована отправка черновика A2A" : `Outbound task отправлен peer «${remote.name}»`, {
      projectId: remote.projectId,
      remoteId: remote.id,
      outboundTaskId: id,
      remoteTaskId,
      state,
      delegated,
      actor: actor.display.slice(0, 200),
    });
    const row = this.db.prepare("SELECT * FROM a2a_outbound_tasks WHERE id = ?").get(id) as Row;
    return this.a2aOutboundTaskDto(row);
  }

  saveA2ADraftResult(
    remote: A2ARemoteConnection, localId: string, remoteTaskId: string | null, contextId: string,
    state: string, result: Record<string, unknown>, expectedState: string,
  ): void {
    const updated = this.db.prepare(`
      UPDATE a2a_outbound_tasks SET state = ?, remote_task_id = ?, context_id = ?, response_blob = ?, updated_at = ?
      WHERE id = ? AND project_id = ? AND remote_id = ? AND state = ?
        AND (remote_task_id IS NULL OR remote_task_id = ?)
    `).run(state, remoteTaskId, contextId, encryptJson(result, this.credentialsKey), nowIso(),
      localId, remote.projectId, remote.id, expectedState, remoteTaskId);
    if (Number(updated.changes) !== 1) throw new Error("Подключение A2A удалено или задача уже изменилась");
  }

  updateA2AOutboundTask(
    remoteId: string,
    remoteTaskId: string,
    response: Record<string, unknown>,
    projectId: string,
    outboundId: string,
  ): Record<string, unknown> | null {
    const project = normalizeProjectId(projectId);
    const row = this.db.prepare(`
      SELECT * FROM a2a_outbound_tasks WHERE remote_id = ? AND remote_task_id = ? AND project_id = ? AND id = ?
    `).get(remoteId, remoteTaskId, project, outboundId) as Row | undefined;
    if (!row) return null;
    if (response.id !== remoteTaskId || (String(row.client_message_id).startsWith("agat-draft-") &&
        response.contextId !== row.context_id)) {
      throw new Error("Неверный ответ A2A для выбранной задачи");
    }
    const status = response.status && typeof response.status === "object" && !Array.isArray(response.status)
      ? response.status as Record<string, unknown>
      : {};
    const state = typeof status.state === "string" ? status.state : String(row.state);
    const timestamp = nowIso();
    if (String(row.client_message_id).startsWith("agat-draft-") &&
        ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"].includes(String(row.state))) {
      if (state !== row.state) throw new Error("Нельзя заменить конечное состояние A2A");
      return this.a2aOutboundTaskDto(row);
    }
    const changes = this.db.prepare("UPDATE a2a_outbound_tasks SET state = ?, response_blob = ?, updated_at = ? WHERE id = ? AND state = ?")
      .run(state, encryptJson(response, this.credentialsKey), timestamp, String(row.id), String(row.state));
    if (Number(changes.changes) !== 1) throw new Error("Исходящая задача A2A уже изменилась");
    const updated = this.db.prepare("SELECT * FROM a2a_outbound_tasks WHERE id = ?").get(String(row.id)) as Row;
    return this.a2aOutboundTaskDto(updated);
  }

  private a2aOutboundTaskDto(row: Row): Record<string, unknown> {
    return {
      id: row.id,
      remoteId: row.remote_id,
      remoteTaskId: row.remote_task_id,
      contextId: row.context_id,
      clientMessageId: row.client_message_id,
      state: row.state,
      traceId: row.trace_id,
      delegated: Number(row.delegated) === 1,
      actor: row.actor_display,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // Keep encrypted message bodies out of metadata reads. A single page of
  // otherwise valid responses can exceed the PostgreSQL bridge's byte limit.
  private static readonly outboundTaskSummarySql = `
    SELECT t.id, t.remote_id, t.remote_task_id, t.context_id, t.client_message_id, t.state,
           t.trace_id, t.delegated, t.actor_display, t.created_at, t.updated_at, r.name AS remote_name
    FROM a2a_outbound_tasks t
    JOIN a2a_remotes r ON r.id = t.remote_id AND r.project_id = t.project_id`;

  getA2AOutboundTask(id: string, projectId = "default"): Record<string, unknown> | null {
    const row = this.db.prepare(`
      ${AgatStore.outboundTaskSummarySql}
      WHERE t.id = ? AND t.project_id = ?
    `).get(id, normalizeProjectId(projectId)) as Row | undefined;
    return row ? { ...this.a2aOutboundTaskDto(row), remoteName: row.remote_name } : null;
  }

  listRecentA2AOutboundTasks(projectId = "default", limit = 100): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    return (this.db.prepare(`
      ${AgatStore.outboundTaskSummarySql}
      WHERE t.project_id = ? ORDER BY t.updated_at DESC, t.id DESC LIMIT ?
    `).all(project, Math.max(1, Math.min(500, Math.trunc(limit)))) as Row[]).map((row) => ({
      ...this.a2aOutboundTaskDto(row),
      remoteName: row.remote_name,
    }));
  }

  getA2ASnapshot(projectId = "default"): Record<string, unknown> {
    const endpoints = this.listA2AEndpoints(projectId);
    const tasks = this.listRecentA2ATasks(projectId, 100);
    const remotes = this.listA2ARemotes(projectId);
    const outboundTasks = this.listRecentA2AOutboundTasks(projectId, 100);
    return {
      protocolVersion: A2A_PROTOCOL_VERSION,
      adapterVersion: A2A_ADAPTER_VERSION,
      endpoints,
      tasks,
      remotes,
      outboundTasks,
      counts: {
        endpoints: endpoints.length,
        enabledEndpoints: endpoints.filter((endpoint) => endpoint.enabled === true).length,
        tasks: tasks.length,
        activeTasks: tasks.filter((task) => ["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING", "TASK_STATE_AUTH_REQUIRED"].includes(String(task.state))).length,
        completedTasks: tasks.filter((task) => task.state === "TASK_STATE_COMPLETED").length,
        failedTasks: tasks.filter((task) => task.state === "TASK_STATE_FAILED").length,
        remotes: remotes.length,
        enabledRemotes: remotes.filter((remote) => remote.enabled === true).length,
        outboundTasks: outboundTasks.length,
      },
    };
  }

  listAgents(projectId = "default"): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    this.ensurePromptRegistry(project);
    const rows = this.db
      .prepare(`
        SELECT
          a.id,
          a.name,
          a.role,
          a.system_prompt,
          a.model,
          CASE WHEN pr.id IS NOT NULL THEN pv.content ELSE a.system_prompt END AS effective_system_prompt,
          CASE WHEN pr.id IS NOT NULL THEN pr.active_model ELSE a.model END AS effective_model,
          pr.id AS registry_prompt_id,
          pr.active_version AS registry_prompt_version,
          a.runtime,
          a.runtime_config_json,
          a.is_builtin,
          a.created_at,
          a.updated_at,
          COUNT(DISTINCT r.id) AS total_runs,
          COUNT(DISTINCT CASE
            WHEN r.status IN ('queued', 'running', 'waiting_approval') THEN r.id
          END) AS active_runs,
          MAX(r.updated_at) AS last_run_at
        FROM agents a
        LEFT JOIN prompt_registry pr
          ON pr.project_id = ? AND pr.agent_id = a.id
        LEFT JOIN prompt_versions pv
          ON pv.prompt_id = pr.id AND pv.version = pr.active_version
        LEFT JOIN stages s ON s.agent_id = a.id
        LEFT JOIN runs r ON r.id = s.run_id AND r.project_id = ?
        WHERE a.id NOT IN ('__agat_system__', '__agat_eval_judge__')
          AND (a.is_builtin = 1 OR a.project_id = ?)
        GROUP BY a.id, pr.id, pv.prompt_id, pv.version
        ORDER BY
          a.is_builtin DESC,
          CASE a.id WHEN 'collector' THEN 0 WHEN 'analyst' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END,
          a.created_at ASC,
          a.name COLLATE NOCASE ASC
      `)
      .all(project, project, project) as Row[];

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      role: row.role,
      systemPrompt: row.effective_system_prompt,
      model: row.effective_model,
      registryPromptId: row.registry_prompt_id,
      registryPromptVersion: row.registry_prompt_version === null ? null : Number(row.registry_prompt_version),
      runtime: normalizeAgentRuntime(row.runtime),
      runtimeConfig: normalizeAgentRuntimeConfig(
        parseJson<Record<string, unknown>>(row.runtime_config_json, {}),
      ),
      isBuiltIn: Number(row.is_builtin) === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      totalRuns: Number(row.total_runs),
      activeRuns: Number(row.active_runs),
      lastRunAt: row.last_run_at,
    }));
  }

  private validateAgentModel(project: string, model: string | null, runtime: AgentRuntime): void {
    if (!isBinding(model)) return;
    const connection = this.modelConnections.resolve(project, model);
    if (model !== connection.reference || runtime !== "single") {
      throw new Error("Подключение требует single и текущую модель проекта");
    }
  }

  createAgent(input: CreateAgentInput, projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const agent = normalizeAgentInput(input);
    this.validateAgentModel(project, agent.model, agent.runtime);
    this.validateSpecialistTeamConfig(agent.runtimeConfig, project);
    const duplicate = this.db
      .prepare("SELECT id FROM agents WHERE name = ? COLLATE NOCASE AND (project_id = ? OR is_builtin = 1)")
      .get(agent.name, project) as Row | undefined;
    if (duplicate) throw new Error("Агент с таким именем уже существует");

    const id = randomUUID();
    const timestamp = nowIso();
    this.db
      .prepare(`
        INSERT INTO agents(
          id, name, role, system_prompt, model, runtime, runtime_config_json,
          is_builtin, project_id, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `)
      .run(
        id,
        agent.name,
        agent.role,
        agent.systemPrompt,
        agent.model || null,
        agent.runtime,
        JSON.stringify(agent.runtimeConfig),
        project,
        timestamp,
        timestamp,
      );
    this.ensurePromptRegistry(project);
    this.addEvent(null, null, null, "info", "agent.created", `Создан агент «${agent.name}»`, {
      agentId: id,
      model: agent.model || null,
      runtime: agent.runtime,
      runtimeConfig: agent.runtimeConfig,
    });
    return this.listAgents(project).find((item) => item.id === id)!;
  }

  updateAgent(agentId: string, input: CreateAgentInput, projectId = "default"): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    this.ensurePromptRegistry(project);
    const existing = this.db.prepare(`
      SELECT a.id, a.runtime, a.runtime_config_json,
        COALESCE(pv.content, a.system_prompt) AS effective_system_prompt,
        CASE WHEN pr.id IS NOT NULL THEN pr.active_model ELSE a.model END AS effective_model
      FROM agents a
      LEFT JOIN prompt_registry pr ON pr.project_id = ? AND pr.agent_id = a.id
      LEFT JOIN prompt_versions pv ON pv.prompt_id = pr.id AND pv.version = pr.active_version
      WHERE a.id = ? AND a.project_id = ? AND a.is_builtin = 0
    `).get(project, agentId, project) as Row | undefined;
    if (!existing) return null;

    const agent = normalizeAgentInput({
      ...input,
      runtime: input.runtime ?? normalizeAgentRuntime(existing.runtime),
      runtimeConfig: input.runtimeConfig ?? parseJson<Record<string, unknown>>(
        existing.runtime_config_json,
        {},
      ),
    });
    this.validateAgentModel(project, agent.model, agent.runtime);
    this.validateSpecialistTeamConfig(agent.runtimeConfig, project, agentId);
    const duplicate = this.db
      .prepare("SELECT id FROM agents WHERE name = ? COLLATE NOCASE AND id <> ? AND (project_id = ? OR is_builtin = 1)")
      .get(agent.name, agentId, project) as Row | undefined;
    if (duplicate) throw new Error("Агент с таким именем уже существует");
    const currentModel = typeof existing.effective_model === "string" ? existing.effective_model : "";
    if (agent.systemPrompt !== String(existing.effective_system_prompt) || agent.model !== currentModel) {
      throw new Error("Prompt или модель меняются через Golden eval → Prompt registry после прошедшего quality gate");
    }

    const timestamp = nowIso();
    this.db
      .prepare(`
        UPDATE agents
        SET name = ?, role = ?, runtime = ?, runtime_config_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        agent.name,
        agent.role,
        agent.runtime,
        JSON.stringify(agent.runtimeConfig),
        timestamp,
        agentId,
      );
    this.addEvent(null, null, null, "info", "agent.updated", `Обновлён агент «${agent.name}»`, {
      agentId,
      model: agent.model || null,
      runtime: agent.runtime,
      runtimeConfig: agent.runtimeConfig,
    });
    return this.listAgents(project).find((item) => item.id === agentId)!;
  }

  listPromptRegistry(projectId = "default"): Array<Record<string, unknown>> {
    const project = this.requireProject(projectId);
    this.ensurePromptRegistry(project);
    return (this.db.prepare(`
      SELECT pr.*, a.name AS agent_name, a.is_builtin
      FROM prompt_registry pr
      LEFT JOIN agents a ON a.id = pr.agent_id
      WHERE pr.project_id = ?
      ORDER BY pr.updated_at DESC, pr.name COLLATE NOCASE
    `).all(project) as Row[]).map((row) => this.promptDto(row));
  }

  createPrompt(input: CreatePromptInput, projectId = "default", actor = "system"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    this.ensurePromptRegistry(project);
    const name = requiredAgentText(input.name, "Название prompt", 120);
    const description = optionalText(input.description, "Описание prompt", 1_000);
    const content = requiredAgentText(input.content, "Prompt", 20_000);
    const agentId = input.agentId === undefined || input.agentId === null || input.agentId === ""
      ? null
      : String(input.agentId);
    let model: string | null = null;
    if (agentId) {
      const agent = this.effectiveAgentRow(agentId, project);
      if (!agent || ["__agat_system__", "__agat_eval_judge__"].includes(agentId)) {
        throw new Error("Агент prompt registry не найден");
      }
      const bound = this.db.prepare("SELECT id FROM prompt_registry WHERE project_id = ? AND agent_id = ?")
        .get(project, agentId) as Row | undefined;
      if (bound) throw new Error("У агента уже есть prompt registry");
      model = typeof agent.model === "string" ? agent.model : null;
    }
    const id = randomUUID();
    const timestamp = nowIso();
    try {
      this.transaction(() => {
        this.db.prepare(`
          INSERT INTO prompt_registry(
            id, project_id, agent_id, name, description, active_version, active_model, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
        `).run(id, project, agentId, name, description, model, timestamp, timestamp);
        this.db.prepare(`
          INSERT INTO prompt_versions(
            prompt_id, version, content, content_sha256, change_note, created_by, created_at
          ) VALUES (?, 1, ?, ?, 'Первая версия', ?, ?)
        `).run(id, content, sha256Text(content), actor.slice(0, 200), timestamp);
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("Prompt с таким названием уже существует");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "prompt.created", `Создан prompt registry «${name}»`, {
      projectId: project,
      promptId: id,
      agentId,
      contentSha256: sha256Text(content),
      actor: actor.slice(0, 200),
    });
    return this.listPromptRegistry(project).find((prompt) => prompt.id === id)!;
  }

  createPromptVersion(
    promptId: string,
    input: CreatePromptVersionInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const prompt = this.db.prepare("SELECT * FROM prompt_registry WHERE id = ? AND project_id = ?")
      .get(promptId, project) as Row | undefined;
    if (!prompt) return null;
    const content = requiredAgentText(input.content, "Prompt", 20_000);
    const changeNote = optionalText(input.changeNote, "Описание изменения", 1_000);
    const hash = sha256Text(content);
    const duplicate = this.db.prepare("SELECT version FROM prompt_versions WHERE prompt_id = ? AND content_sha256 = ?")
      .get(promptId, hash) as Row | undefined;
    if (duplicate) throw new Error(`Такая версия prompt уже существует: v${Number(duplicate.version)}`);
    const version = Number((this.db.prepare("SELECT COALESCE(MAX(version), 0) + 1 AS version FROM prompt_versions WHERE prompt_id = ?")
      .get(promptId) as Row).version);
    const timestamp = nowIso();
    this.db.prepare(`
      INSERT INTO prompt_versions(
        prompt_id, version, content, content_sha256, change_note, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(promptId, version, content, hash, changeNote, actor.slice(0, 200), timestamp);
    this.db.prepare("UPDATE prompt_registry SET updated_at = ? WHERE id = ?").run(timestamp, promptId);
    this.addEvent(null, null, null, "info", "prompt.version.created", `Создана версия v${version} prompt «${String(prompt.name)}»`, {
      projectId: project,
      promptId,
      version,
      contentSha256: hash,
      actor: actor.slice(0, 200),
    });
    return this.listPromptRegistry(project).find((candidate) => candidate.id === promptId)!;
  }

  private promptDto(row: Row): Record<string, unknown> {
    const versions = (this.db.prepare(`
      SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC
    `).all(String(row.id)) as Row[]).map((version) => ({
      version: Number(version.version),
      content: String(version.content),
      contentSha256: String(version.content_sha256),
      changeNote: String(version.change_note),
      createdBy: String(version.created_by),
      createdAt: String(version.created_at),
      active: Number(version.version) === Number(row.active_version),
    }));
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      agentId: typeof row.agent_id === "string" ? row.agent_id : null,
      agentName: typeof row.agent_name === "string" ? row.agent_name : null,
      agentBuiltIn: Number(row.is_builtin) === 1,
      activeVersion: Number(row.active_version),
      activeModel: typeof row.active_model === "string" ? row.active_model : null,
      versions,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createEvalDataset(
    input: CreateEvalDatasetInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const name = requiredAgentText(input.name, "Название golden dataset", 120);
    const description = optionalText(input.description, "Описание golden dataset", 2_000);
    const id = randomUUID();
    const timestamp = nowIso();
    const normalized = this.normalizeEvalDatasetVersion(project, description, input.changeNote, input.rubric, input.examples);
    try {
      this.transaction(() => {
        this.db.prepare(`
          INSERT INTO eval_datasets(id, project_id, name, description, current_version, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?)
        `).run(id, project, name, description, timestamp, timestamp);
        this.insertEvalDatasetVersion(id, 1, normalized, actor, timestamp);
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("Golden dataset с таким названием уже существует");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "eval.dataset.created", `Создан golden dataset «${name}»`, {
      projectId: project,
      datasetId: id,
      version: 1,
      examples: normalized.examples.length,
      contentSha256: normalized.contentSha256,
      actor: actor.slice(0, 200),
    });
    return this.listEvalDatasets(project).find((dataset) => dataset.id === id)!;
  }

  createEvalDatasetVersion(
    datasetId: string,
    input: CreateEvalDatasetVersionInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const dataset = this.db.prepare("SELECT * FROM eval_datasets WHERE id = ? AND project_id = ?")
      .get(datasetId, project) as Row | undefined;
    if (!dataset) return null;
    const description = input.description === undefined
      ? String(dataset.description)
      : optionalText(input.description, "Описание golden dataset", 2_000);
    const normalized = this.normalizeEvalDatasetVersion(project, description, input.changeNote, input.rubric, input.examples);
    const duplicate = this.db.prepare("SELECT version FROM eval_dataset_versions WHERE dataset_id = ? AND content_sha256 = ?")
      .get(datasetId, normalized.contentSha256) as Row | undefined;
    if (duplicate) throw new Error(`Такое содержимое dataset уже зафиксировано в v${Number(duplicate.version)}`);
    const version = Number(dataset.current_version) + 1;
    const timestamp = nowIso();
    this.transaction(() => {
      this.insertEvalDatasetVersion(datasetId, version, normalized, actor, timestamp);
      this.db.prepare(`
        UPDATE eval_datasets SET description = ?, current_version = ?, updated_at = ? WHERE id = ?
      `).run(description, version, timestamp, datasetId);
    });
    this.addEvent(null, null, null, "info", "eval.dataset.version.created", `Создана версия v${version} golden dataset «${String(dataset.name)}»`, {
      projectId: project,
      datasetId,
      version,
      examples: normalized.examples.length,
      contentSha256: normalized.contentSha256,
      actor: actor.slice(0, 200),
    });
    return this.listEvalDatasets(project).find((candidate) => candidate.id === datasetId)!;
  }

  listEvalDatasets(projectId = "default"): Array<Record<string, unknown>> {
    const project = this.requireProject(projectId);
    return (this.db.prepare(`
      SELECT * FROM eval_datasets WHERE project_id = ? ORDER BY updated_at DESC, name COLLATE NOCASE
    `).all(project) as Row[]).map((row) => this.evalDatasetDto(row));
  }

  private normalizeEvalDatasetVersion(
    projectId: string,
    description: string,
    rawChangeNote: unknown,
    rawRubric: unknown,
    rawExamples: unknown,
  ): {
    description: string;
    changeNote: string;
    rubric: NormalizedEvalRubricCriterion[];
    examples: NormalizedEvalExample[];
    knowledgeSnapshot: Record<string, unknown>;
    contentSha256: string;
  } {
    const rubric = normalizeEvalRubric(rawRubric);
    const examples = normalizeEvalExamples(rawExamples).map((example) => ({
      ...example,
      knowledgeCollectionIds: this.requireKnowledgeCollectionIds(projectId, example.knowledgeCollectionIds),
    }));
    const collectionIds = [...new Set(examples.flatMap((example) => example.knowledgeCollectionIds))].sort();
    const knowledgeSnapshot = this.evalKnowledgeSnapshot(projectId, collectionIds);
    const canonical = {
      description,
      rubric,
      examples: examples.map(({ id: _id, ...example }) => example),
      knowledgeFingerprint: knowledgeSnapshot.fingerprint,
    };
    return {
      description,
      changeNote: optionalText(rawChangeNote, "Описание версии dataset", 1_000),
      rubric,
      examples,
      knowledgeSnapshot,
      contentSha256: sha256Text(JSON.stringify(canonical)),
    };
  }

  private insertEvalDatasetVersion(
    datasetId: string,
    version: number,
    normalized: {
      description: string;
      changeNote: string;
      rubric: NormalizedEvalRubricCriterion[];
      examples: NormalizedEvalExample[];
      knowledgeSnapshot: Record<string, unknown>;
      contentSha256: string;
    },
    actor: string,
    timestamp: string,
  ): void {
    this.db.prepare(`
      INSERT INTO eval_dataset_versions(
        dataset_id, version, description, change_note, rubric_json,
        knowledge_snapshot_json, content_sha256, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      datasetId,
      version,
      normalized.description,
      normalized.changeNote,
      JSON.stringify(normalized.rubric),
      JSON.stringify(normalized.knowledgeSnapshot),
      normalized.contentSha256,
      actor.slice(0, 200),
      timestamp,
    );
    const insert = this.db.prepare(`
      INSERT INTO eval_examples(
        id, dataset_id, dataset_version, position, name, input, reference_output,
        required_terms_json, forbidden_terms_json, knowledge_collection_ids_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    normalized.examples.forEach((example, position) => insert.run(
      example.id,
      datasetId,
      version,
      position,
      example.name,
      example.input,
      example.referenceOutput,
      JSON.stringify(example.requiredTerms),
      JSON.stringify(example.forbiddenTerms),
      JSON.stringify(example.knowledgeCollectionIds),
      timestamp,
    ));
  }

  private evalDatasetDto(row: Row): Record<string, unknown> {
    const versions = (this.db.prepare(`
      SELECT * FROM eval_dataset_versions WHERE dataset_id = ? ORDER BY version DESC
    `).all(String(row.id)) as Row[]).map((version) => {
      const examples = (this.db.prepare(`
        SELECT * FROM eval_examples
        WHERE dataset_id = ? AND dataset_version = ? ORDER BY position
      `).all(String(row.id), Number(version.version)) as Row[]).map((example) => ({
        id: String(example.id),
        position: Number(example.position),
        name: String(example.name),
        input: String(example.input),
        referenceOutput: String(example.reference_output),
        requiredTerms: parseJson<string[]>(example.required_terms_json, []),
        forbiddenTerms: parseJson<string[]>(example.forbidden_terms_json, []),
        knowledgeCollectionIds: normalizeKnowledgeCollectionIds(
          parseJson<unknown>(example.knowledge_collection_ids_json, []),
        ),
      }));
      return {
        version: Number(version.version),
        description: String(version.description),
        changeNote: String(version.change_note),
        rubric: parseJson<NormalizedEvalRubricCriterion[]>(version.rubric_json, []),
        knowledgeSnapshot: parseJson<Record<string, unknown>>(version.knowledge_snapshot_json, {}),
        contentSha256: String(version.content_sha256),
        createdBy: String(version.created_by),
        createdAt: String(version.created_at),
        examples,
        active: Number(version.version) === Number(row.current_version),
      };
    });
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      currentVersion: Number(row.current_version),
      versions,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private evalKnowledgeSnapshot(projectId: string, rawCollectionIds: unknown): Record<string, unknown> {
    const collectionIds = normalizeKnowledgeCollectionIds(rawCollectionIds).sort();
    const collections = collectionIds.map((collectionId) => {
      const collection = this.db.prepare(`
        SELECT id, name, embedding_model, chunk_size, chunk_overlap, top_k
        FROM knowledge_collections WHERE id = ? AND project_id = ?
      `).get(collectionId, projectId) as Row | undefined;
      if (!collection) return null;
      const documents = (this.db.prepare(`
        SELECT id, name, content_sha256, status, chunk_count, embedded_count, original_sha256,
          extraction_state, extraction_report_json, extraction_review_json, extraction_revision
        FROM knowledge_documents WHERE collection_id = ? ORDER BY id
      `).all(collectionId) as Row[]).map((document) => ({
        id: String(document.id),
        name: String(document.name),
        contentSha256: String(document.content_sha256),
        status: String(document.status),
        chunkCount: Number(document.chunk_count),
        embeddedCount: Number(document.embedded_count),
        ...(document.original_sha256 ? { extraction: this.knowledgeExtractionFingerprint(document) } : {}),
        chunkHashes: (this.db.prepare(`
          SELECT content_sha256 FROM knowledge_chunks WHERE document_id = ? ORDER BY ordinal
        `).all(String(document.id)) as Row[]).map((chunk) => String(chunk.content_sha256)),
      }));
      return {
        id: String(collection.id),
        name: String(collection.name),
        embeddingModel: String(collection.embedding_model),
        chunkSize: Number(collection.chunk_size),
        chunkOverlap: Number(collection.chunk_overlap),
        topK: Number(collection.top_k),
        documents,
      };
    });
    const base = {
      schemaVersion: 1,
      collectionIds,
      missingCollectionIds: collectionIds.filter((_id, index) => collections[index] === null),
      collections: collections.filter((collection) => collection !== null),
    };
    return { ...base, fingerprint: sha256Text(JSON.stringify(base)) };
  }

  // Eval, judge and replay have no confirmation for exporting their own inputs.
  // A source run's approval does not cover derived runs.
  private localExecutionModel(
    project: string,
    model: string | null,
    runtime: AgentRuntime,
    hasKnowledge = false,
  ): { reference: string | null; execution: string | null } {
    if (!isBinding(model)) return { reference: model, execution: model };
    const connection = this.modelConnections.resolve(project, model);
    if (!connection.local) throw new Error("Для внешней модели требуется отдельное подтверждение передачи данных. Выберите локальную модель");
    if (runtime !== "single") throw new Error("Серверное подключение требует single");
    if (hasKnowledge) throw new Error("Для RAG используйте worker с embeddings");
    return { reference: connection.reference, execution: pinned(connection) };
  }

  createEvalExperiment(
    input: CreateEvalExperimentInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> {
    const project = this.requireProject(projectId);
    this.ensurePromptRegistry(project);
    const name = requiredAgentText(input.name, "Название experiment", 120);
    const dataset = this.db.prepare("SELECT * FROM eval_datasets WHERE id = ? AND project_id = ?")
      .get(input.datasetId, project) as Row | undefined;
    if (!dataset) throw new Error("Golden dataset не найден");
    const datasetVersion = input.datasetVersion === undefined
      ? Number(dataset.current_version)
      : Number(input.datasetVersion);
    if (!Number.isInteger(datasetVersion) || datasetVersion < 1) throw new Error("Некорректная версия golden dataset");
    const version = this.db.prepare(`
      SELECT * FROM eval_dataset_versions WHERE dataset_id = ? AND version = ?
    `).get(input.datasetId, datasetVersion) as Row | undefined;
    if (!version) throw new Error("Версия golden dataset не найдена");
    const prompt = this.db.prepare(`
      SELECT pr.*, pv.content, pv.content_sha256
      FROM prompt_registry pr
      JOIN prompt_versions pv ON pv.prompt_id = pr.id AND pv.version = ?
      WHERE pr.id = ? AND pr.project_id = ?
    `).get(Number(input.promptVersion), input.promptId, project) as Row | undefined;
    if (!prompt) throw new Error("Версия prompt registry не найдена");
    const agent = this.effectiveAgentRow(String(input.agentId), project);
    if (!agent || ["__agat_system__", "__agat_eval_judge__"].includes(String(input.agentId))) {
      throw new Error("Агент experiment не найден");
    }
    const promptVersion = Number(input.promptVersion);
    if (!Number.isInteger(promptVersion) || promptVersion < 1) throw new Error("Некорректная версия prompt");
    let model: string | null;
    if (input.model === undefined) model = typeof agent.model === "string" ? agent.model : null;
    else if (input.model === null || input.model === "") model = null;
    else model = requiredAgentText(input.model, "Модель experiment", 200);
    const minQualityScore = input.minQualityScore === undefined
      ? 80
      : normalizeEvalScore(input.minQualityScore, "Quality threshold");
    const expectedKnowledge = parseJson<Record<string, unknown>>(version.knowledge_snapshot_json, {});
    const currentKnowledge = this.evalKnowledgeSnapshot(project, expectedKnowledge.collectionIds ?? []);
    if (expectedKnowledge.fingerprint !== currentKnowledge.fingerprint) {
      throw new Error("Knowledge snapshot golden dataset изменился; создайте новую версию dataset перед запуском eval");
    }
    const candidateModel = this.localExecutionModel(project, model, normalizeAgentRuntime(agent.runtime),
      normalizeKnowledgeCollectionIds(currentKnowledge.collectionIds).length > 0);
    // Agent settings use a stable reference. Only execution snapshots pin the revision.
    model = candidateModel.reference;
    const examples = this.db.prepare(`
      SELECT * FROM eval_examples WHERE dataset_id = ? AND dataset_version = ? ORDER BY position
    `).all(input.datasetId, datasetVersion) as Row[];
    if (examples.length === 0) throw new Error("Golden dataset не содержит примеров");

    const experimentId = randomUUID();
    const timestamp = nowIso();
    const startedRunIds: string[] = [];
    try {
      this.transaction(() => {
        const placement = this.assertProjectQueueCapacity(project, examples.length);
        this.db.prepare(`
          INSERT INTO eval_experiments(
            id, project_id, name, dataset_id, dataset_version, agent_id,
            prompt_id, prompt_version, model, min_quality_score,
            knowledge_snapshot_json, status, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
        `).run(
          experimentId,
          project,
          name,
          input.datasetId,
          datasetVersion,
          String(input.agentId),
          input.promptId,
          promptVersion,
          model,
          minQualityScore,
          JSON.stringify(expectedKnowledge),
          actor.slice(0, 200),
          timestamp,
          timestamp,
        );
        const insertRun = this.db.prepare(`
          INSERT INTO runs(
            id, name, input, status, execution_mode, priority, approval_required,
            result_destination, artifact_path, project_id, trace_id, root_span_id,
            replay_of_run_id, evaluation_group_id, variant_name,
            knowledge_collection_ids_json, queue_name, region, residency_domain, created_at, updated_at
          ) VALUES (?, ?, ?, 'queued', 'sequential', 50, 0, 'history', '', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertStage = this.db.prepare(`
          INSERT INTO stages(
            id, run_id, agent_id, position, status, requires_approval,
            agent_snapshot_json, created_at, updated_at
          ) VALUES (?, ?, ?, 0, 'queued', 0, ?, ?, ?)
        `);
        const insertItem = this.db.prepare(`
          INSERT INTO eval_experiment_items(
            id, experiment_id, example_id, run_id, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'queued', ?, ?)
        `);
        for (const example of examples) {
          const runId = randomUUID();
          const trace = this.telemetry.startRun({ runId, projectId: project, evaluationGroupId: experimentId });
          startedRunIds.push(runId);
          const collectionIds = this.requireKnowledgeCollectionIds(
            project,
            parseJson<unknown>(example.knowledge_collection_ids_json, []),
          );
          const snapshot = this.captureAgentSnapshot({
            ...agent,
            system_prompt: String(prompt.content),
            model,
            registry_prompt_id: input.promptId,
            registry_prompt_version: promptVersion,
          }, "evaluation", project, timestamp, candidateModel.execution);
          insertRun.run(
            runId,
            `${name} · ${String(example.name)}`.slice(0, 120),
            String(example.input),
            project,
            trace.traceId,
            trace.spanId,
            experimentId,
            String(example.name).slice(0, 60),
            JSON.stringify(collectionIds),
            String(placement.queue_name),
            String(placement.home_region),
            String(placement.residency_domain),
            timestamp,
            timestamp,
          );
          this.runIdentityGuard?.bindRun(runId, project);
          insertStage.run(randomUUID(), runId, String(input.agentId), JSON.stringify(snapshot), timestamp, timestamp);
          insertItem.run(randomUUID(), experimentId, String(example.id), runId, timestamp, timestamp);
          this.addEvent(runId, null, null, "info", "eval.candidate.queued", "Golden eval пример добавлен в batch", {
            experimentId,
            datasetId: input.datasetId,
            datasetVersion,
            exampleId: example.id,
            promptId: input.promptId,
            promptVersion,
            promptSha256: prompt.content_sha256,
            model,
          });
        }
      });
    } catch (error) {
      for (const runId of startedRunIds) {
        this.telemetry.endRun(runId, { status: "failed", errorType: error instanceof Error ? error.name : "Error" });
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "eval.experiment.created", `Запущен golden experiment «${name}»`, {
      projectId: project,
      experimentId,
      datasetId: input.datasetId,
      datasetVersion,
      examples: examples.length,
      promptId: input.promptId,
      promptVersion,
      model,
      minQualityScore,
      actor: actor.slice(0, 200),
    });
    return this.getEvalExperiment(experimentId, project)!;
  }

  getEvalSnapshot(projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    this.ensurePromptRegistry(project);
    const rows = this.db.prepare(`
      SELECT id FROM eval_experiments WHERE project_id = ? ORDER BY created_at DESC
    `).all(project) as Row[];
    for (const row of rows) this.refreshEvalExperiment(String(row.id), project);
    const experiments = (this.db.prepare(`
      SELECT * FROM eval_experiments WHERE project_id = ? ORDER BY created_at DESC LIMIT 100
    `).all(project) as Row[]).map((row) => this.evalExperimentDto(row, false));
    const prompts = this.listPromptRegistry(project);
    const datasets = this.listEvalDatasets(project);
    return {
      generatedAt: nowIso(),
      prompts,
      datasets,
      experiments,
      counts: {
        prompts: prompts.length,
        promptVersions: prompts.reduce((count, prompt) => count + ((prompt.versions as unknown[])?.length ?? 0), 0),
        datasets: datasets.length,
        datasetVersions: datasets.reduce((count, dataset) => count + ((dataset.versions as unknown[])?.length ?? 0), 0),
        experiments: experiments.length,
        passingExperiments: experiments.filter((experiment) =>
          (experiment.gates as Record<string, unknown> | undefined)?.overall === "pass",
        ).length,
      },
    };
  }

  getEvalExperiment(experimentId: string, projectId = "default"): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const owned = this.db.prepare("SELECT id FROM eval_experiments WHERE id = ? AND project_id = ?")
      .get(experimentId, project) as Row | undefined;
    if (!owned) return null;
    this.refreshEvalExperiment(experimentId, project);
    const row = this.db.prepare("SELECT * FROM eval_experiments WHERE id = ? AND project_id = ?")
      .get(experimentId, project) as Row;
    return this.evalExperimentDto(row, true);
  }

  reviewEvalItem(
    itemId: string,
    input: HumanEvalReviewInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const item = this.db.prepare(`
      SELECT i.*, e.project_id, e.dataset_id, e.dataset_version
      FROM eval_experiment_items i
      JOIN eval_experiments e ON e.id = i.experiment_id
      WHERE i.id = ? AND e.project_id = ?
    `).get(itemId, project) as Row | undefined;
    if (!item) return null;
    const rubricRow = this.db.prepare(`
      SELECT rubric_json FROM eval_dataset_versions WHERE dataset_id = ? AND version = ?
    `).get(String(item.dataset_id), Number(item.dataset_version)) as Row;
    const rubric = parseJson<NormalizedEvalRubricCriterion[]>(rubricRow.rubric_json, []);
    const rationale = requiredAgentText(input.rationale, "Комментарий оценки", 4_000);
    const scores: Record<string, number> = {};
    let overallScore: number;
    if (rubric.length > 0) {
      if (!input.scores || typeof input.scores !== "object" || Array.isArray(input.scores)) {
        throw new Error("Для human rubric нужны оценки всех критериев");
      }
      let weighted = 0;
      let totalWeight = 0;
      for (const criterion of rubric) {
        if (!Object.hasOwn(input.scores, criterion.id)) throw new Error(`Нет оценки критерия «${criterion.label}»`);
        const score = normalizeEvalScore(input.scores[criterion.id], `Оценка «${criterion.label}»`);
        scores[criterion.id] = score;
        weighted += score * criterion.weight;
        totalWeight += criterion.weight;
      }
      overallScore = Math.round(weighted / totalWeight * 100) / 100;
    } else {
      overallScore = normalizeEvalScore(input.overallScore, "Итоговая оценка");
    }
    return this.transaction(() => {
      const lockClause = this.stateStoreDriver === "postgresql" ? " FOR UPDATE OF i" : "";
      const lockedItem = this.db.prepare(`
        SELECT i.*, e.project_id, e.dataset_id, e.dataset_version
        FROM eval_experiment_items i
        JOIN eval_experiments e ON e.id = i.experiment_id
        WHERE i.id = ? AND e.project_id = ?${lockClause}
      `).get(itemId, project) as Row | undefined;
      if (!lockedItem) return null;
      const previous = this.db.prepare(`
        SELECT created_at FROM eval_reviews
        WHERE item_id = ? AND kind = 'human'
        ORDER BY created_at DESC, id DESC LIMIT 1
      `).get(itemId) as Row | undefined;
      const currentMs = Date.now();
      const previousMs = typeof previous?.created_at === "string" ? Date.parse(previous.created_at) : Number.NaN;
      const timestamp = new Date(Math.max(currentMs, Number.isFinite(previousMs) ? previousMs + 1 : currentMs)).toISOString();
      this.db.prepare(`
        INSERT INTO eval_reviews(
          id, item_id, kind, reviewer, model, scores_json, overall_score,
          rationale, raw_output_sha256, run_id, created_at
        ) VALUES (?, ?, 'human', ?, NULL, ?, ?, ?, NULL, NULL, ?)
      `).run(
        randomUUID(),
        itemId,
        actor.slice(0, 200),
        JSON.stringify(scores),
        overallScore,
        rationale,
        timestamp,
      );
      this.addEvent(String(lockedItem.run_id), null, null, "info", "eval.human_review.created", "Сохранена human rubric оценка", {
        experimentId: lockedItem.experiment_id,
        itemId,
        reviewer: actor.slice(0, 200),
        overallScore,
        scores,
      });
      return this.getEvalExperiment(String(lockedItem.experiment_id), project);
    });
  }

  judgeEvalExperiment(
    experimentId: string,
    input: JudgeEvalExperimentInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const model = requiredAgentText(input.model, "Модель judge", 200);
    const experiment = this.db.prepare("SELECT * FROM eval_experiments WHERE id = ? AND project_id = ?")
      .get(experimentId, project) as Row | undefined;
    if (!experiment) return null;
    this.refreshEvalExperiment(experimentId, project);
    const rubricRow = this.db.prepare(`
      SELECT rubric_json FROM eval_dataset_versions WHERE dataset_id = ? AND version = ?
    `).get(String(experiment.dataset_id), Number(experiment.dataset_version)) as Row;
    const storedRubric = parseJson<NormalizedEvalRubricCriterion[]>(rubricRow.rubric_json, []);
    const rubric = storedRubric.length > 0 ? storedRubric : [{
      id: "overall_correctness",
      label: "Общая корректность",
      description: "Насколько ответ корректен, релевантен input и согласуется с reference",
      weight: 1,
    }];
    const judgeAgent = this.db.prepare("SELECT * FROM agents WHERE id = '__agat_eval_judge__'").get() as Row;
    const judgeModel = this.localExecutionModel(project, model, normalizeAgentRuntime(judgeAgent.runtime));
    const items = this.db.prepare(`
      SELECT i.*, ex.name AS example_name, ex.input AS example_input,
        ex.reference_output, r.status AS candidate_status,
        (SELECT output FROM stages WHERE run_id = r.id ORDER BY position DESC LIMIT 1) AS candidate_output,
        jr.status AS judge_status
      FROM eval_experiment_items i
      JOIN eval_examples ex ON ex.id = i.example_id
      JOIN runs r ON r.id = i.run_id
      LEFT JOIN runs jr ON jr.id = i.judge_run_id
      WHERE i.experiment_id = ? ORDER BY ex.position
    `).all(experimentId) as Row[];
    if (items.some((item) => item.candidate_status !== "completed")) {
      throw new Error("Model judge можно запустить после завершения всех candidate runs");
    }
    const timestamp = nowIso();
    const startedRunIds: string[] = [];
    try {
      this.transaction(() => {
        const placement = this.assertProjectQueueCapacity(project, items.length);
        const insertRun = this.db.prepare(`
          INSERT INTO runs(
            id, name, input, status, execution_mode, priority, approval_required,
            result_destination, artifact_path, project_id, trace_id, root_span_id,
            knowledge_collection_ids_json, variant_name, queue_name, region, residency_domain,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'queued', 'sequential', 40, 0, 'history', '', ?, ?, ?, '[]', 'model judge', ?, ?, ?, ?, ?)
        `);
        const insertStage = this.db.prepare(`
          INSERT INTO stages(
            id, run_id, agent_id, position, status, requires_approval,
            agent_snapshot_json, created_at, updated_at
          ) VALUES (?, ?, '__agat_eval_judge__', 0, 'queued', 0, ?, ?, ?)
        `);
        for (const item of items) {
          const existingReview = this.db.prepare(`
            SELECT id FROM eval_reviews WHERE item_id = ? AND kind = 'model_judge' LIMIT 1
          `).get(String(item.id)) as Row | undefined;
          const reusableRun = typeof item.judge_run_id === "string"
            && ["queued", "running", "waiting_approval"].includes(String(item.judge_status));
          if (existingReview || reusableRun) continue;
          const output = String(item.candidate_output ?? "");
          const payload = {
            schemaVersion: 1,
            example: String(item.example_name),
            input: String(item.example_input).slice(0, 12_000),
            referenceOutput: String(item.reference_output).slice(0, 24_000),
            candidateOutput: output.slice(0, 60_000),
            hashes: {
              inputSha256: sha256Text(String(item.example_input)),
              referenceSha256: sha256Text(String(item.reference_output)),
              candidateSha256: sha256Text(output),
            },
            truncated: {
              input: String(item.example_input).length > 12_000,
              referenceOutput: String(item.reference_output).length > 24_000,
              candidateOutput: output.length > 60_000,
            },
            rubric,
          };
          const judgeRunId = randomUUID();
          const trace = this.telemetry.startRun({ runId: judgeRunId, projectId: project });
          startedRunIds.push(judgeRunId);
          const snapshot = agentSnapshot(judgeAgent, "model_judge", timestamp, judgeModel.execution);
          insertRun.run(
            judgeRunId,
            `Judge · ${String(experiment.name)} · ${String(item.example_name)}`.slice(0, 120),
            JSON.stringify(payload),
            project,
            trace.traceId,
            trace.spanId,
            String(placement.queue_name),
            String(placement.home_region),
            String(placement.residency_domain),
            timestamp,
            timestamp,
          );
          this.runIdentityGuard?.bindRun(judgeRunId, project);
          insertStage.run(randomUUID(), judgeRunId, JSON.stringify(snapshot), timestamp, timestamp);
          this.db.prepare(`
            UPDATE eval_experiment_items
            SET judge_run_id = ?, judge_error = NULL, updated_at = ? WHERE id = ?
          `).run(judgeRunId, timestamp, String(item.id));
          this.addEvent(judgeRunId, null, null, "info", "eval.judge.queued", "Model judge добавлен в локальную очередь", {
            experimentId,
            itemId: item.id,
            candidateRunId: item.run_id,
            model,
            actor: actor.slice(0, 200),
          });
        }
        this.db.prepare("UPDATE eval_experiments SET updated_at = ? WHERE id = ?")
          .run(timestamp, experimentId);
      });
    } catch (error) {
      for (const runId of startedRunIds) {
        this.telemetry.endRun(runId, { status: "failed", errorType: error instanceof Error ? error.name : "Error" });
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "eval.judge.batch.created", `Model judge запущен для experiment «${String(experiment.name)}»`, {
      projectId: project,
      experimentId,
      model,
      actor: actor.slice(0, 200),
    });
    return this.getEvalExperiment(experimentId, project);
  }

  promotePrompt(
    promptId: string,
    input: PromotePromptInput,
    projectId = "default",
    actor = "system",
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const prompt = this.db.prepare("SELECT * FROM prompt_registry WHERE id = ? AND project_id = ?")
      .get(promptId, project) as Row | undefined;
    if (!prompt) return null;
    const version = Number(input.version);
    if (!Number.isInteger(version) || version < 1) throw new Error("Некорректная версия prompt");
    const promptVersion = this.db.prepare("SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ?")
      .get(promptId, version) as Row | undefined;
    if (!promptVersion) throw new Error("Версия prompt не найдена");
    const experimentId = requiredAgentText(input.experimentId, "Experiment quality gate", 64);
    this.refreshEvalExperiment(experimentId, project);
    const experiment = this.db.prepare("SELECT * FROM eval_experiments WHERE id = ? AND project_id = ?")
      .get(experimentId, project) as Row | undefined;
    if (!experiment) throw new Error("Experiment quality gate не найден");
    let targetModel: string | null;
    if (input.model === undefined) targetModel = typeof experiment.model === "string" ? experiment.model : null;
    else if (input.model === null || input.model === "") targetModel = null;
    else targetModel = requiredAgentText(input.model, "Модель promotion", 200);
    if (String(experiment.prompt_id) !== promptId || Number(experiment.prompt_version) !== version) {
      throw new Error("Experiment выполнен для другой версии prompt");
    }
    if ((typeof experiment.model === "string" ? experiment.model : null) !== targetModel) {
      throw new Error("Experiment выполнен для другой модели");
    }
    if (typeof prompt.agent_id === "string" && String(experiment.agent_id) !== prompt.agent_id) {
      throw new Error("Experiment выполнен другим агентом");
    }
    const summary = this.evalExperimentDto(experiment, false);
    const gates = summary.gates as Record<string, unknown>;
    if (summary.status !== "completed" || gates.overall !== "pass") {
      throw new Error("Prompt/model нельзя активировать: quality gate experiment не пройден");
    }
    const timestamp = nowIso();
    this.transaction(() => {
      if (isBinding(targetModel)) {
        const agents = this.effectiveAgentRows(project);
        const agent = agents.find((row) => row.id === experiment.agent_id);
        if (!agent) throw new Error("Агент experiment не найден");
        const current = this.localExecutionModel(project, targetModel, normalizeAgentRuntime(agent.runtime));
        if (typeof prompt.agent_id === "string" && this.usedAsSpecialist(agents, prompt.agent_id)) {
          throw new Error("Специалистам требуется модель worker");
        }
        const tested = this.db.prepare(`
          SELECT s.agent_snapshot_json
          FROM eval_experiment_items i JOIN stages s ON s.run_id = i.run_id
          WHERE i.experiment_id = ?
        `).all(experimentId);
        if (!tested.length || tested.some((row) => parseAgentSnapshot(row.agent_snapshot_json)?.model !== current.execution)) {
          throw new Error("Версия подключения изменилась после Golden eval. Повторите experiment");
        }
        targetModel = current.reference;
      }
      this.db.prepare(`
        UPDATE prompt_registry SET active_version = ?, active_model = ?, updated_at = ? WHERE id = ?
      `).run(version, targetModel, timestamp, promptId);
      if (typeof prompt.agent_id === "string") {
        this.db.prepare(`
          UPDATE agents SET system_prompt = ?, model = ?, updated_at = ?
          WHERE id = ? AND project_id = ? AND is_builtin = 0
        `).run(String(promptVersion.content), targetModel, timestamp, prompt.agent_id, project);
      }
    });
    this.addEvent(null, null, null, "info", "prompt.promoted", `Активирована v${version} prompt «${String(prompt.name)}»`, {
      projectId: project,
      promptId,
      version,
      model: targetModel,
      experimentId,
      qualityScore: summary.qualityScore,
      actor: actor.slice(0, 200),
    });
    return this.listPromptRegistry(project).find((candidate) => candidate.id === promptId)!;
  }

  private refreshEvalExperiment(experimentId: string, projectId: string): void {
    const experiment = this.db.prepare("SELECT * FROM eval_experiments WHERE id = ? AND project_id = ?")
      .get(experimentId, projectId) as Row | undefined;
    if (!experiment) return;
    const rubricRow = this.db.prepare(`
      SELECT rubric_json FROM eval_dataset_versions WHERE dataset_id = ? AND version = ?
    `).get(String(experiment.dataset_id), Number(experiment.dataset_version)) as Row;
    const rubric = parseJson<NormalizedEvalRubricCriterion[]>(rubricRow.rubric_json, []);
    const items = this.db.prepare(`
      SELECT i.*, r.status AS candidate_status,
        (SELECT output FROM stages WHERE run_id = r.id ORDER BY position DESC LIMIT 1) AS candidate_output,
        jr.status AS judge_status,
        (SELECT output FROM stages WHERE run_id = jr.id ORDER BY position DESC LIMIT 1) AS judge_output,
        (SELECT agent_snapshot_json FROM stages WHERE run_id = jr.id ORDER BY position DESC LIMIT 1) AS judge_snapshot_json
      FROM eval_experiment_items i
      JOIN runs r ON r.id = i.run_id
      LEFT JOIN runs jr ON jr.id = i.judge_run_id
      WHERE i.experiment_id = ?
    `).all(experimentId) as Row[];
    const timestamp = nowIso();
    for (const item of items) {
      const candidateStatus = String(item.candidate_status);
      let deterministicScore: number | null = null;
      let deterministicDetails: Array<Record<string, unknown>> = [];
      if (candidateStatus === "completed") {
        const example = this.db.prepare("SELECT * FROM eval_examples WHERE id = ?")
          .get(String(item.example_id)) as Row;
        const output = normalizedEvalText(String(item.candidate_output ?? ""));
        const requiredTerms = parseJson<string[]>(example.required_terms_json, []);
        const forbiddenTerms = parseJson<string[]>(example.forbidden_terms_json, []);
        deterministicDetails = [
          ...requiredTerms.map((term) => ({
            kind: "required_term",
            term,
            pass: output.includes(normalizedEvalText(term)),
          })),
          ...forbiddenTerms.map((term) => ({
            kind: "forbidden_term",
            term,
            pass: !output.includes(normalizedEvalText(term)),
          })),
        ];
        if (deterministicDetails.length > 0) {
          deterministicScore = Math.round(
            deterministicDetails.filter((check) => check.pass === true).length / deterministicDetails.length * 10_000,
          ) / 100;
        }
      }
      this.db.prepare(`
        UPDATE eval_experiment_items
        SET status = ?, deterministic_score = ?, deterministic_details_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        candidateStatus,
        deterministicScore,
        JSON.stringify(deterministicDetails),
        timestamp,
        String(item.id),
      );

      if (typeof item.judge_run_id !== "string") continue;
      const existingReview = this.db.prepare(`
        SELECT id FROM eval_reviews WHERE run_id = ? AND kind = 'model_judge'
      `).get(item.judge_run_id) as Row | undefined;
      if (existingReview) continue;
      if (["failed", "cancelled"].includes(String(item.judge_status))) {
        this.db.prepare("UPDATE eval_experiment_items SET judge_error = ?, updated_at = ? WHERE id = ?")
          .run(`Judge run завершён со статусом ${String(item.judge_status)}`, timestamp, String(item.id));
        continue;
      }
      if (item.judge_status !== "completed" || typeof item.judge_output !== "string") continue;
      const parsed = parseJudgeOutput(item.judge_output);
      try {
        if (!parsed) throw new Error("Model judge не вернул JSON-объект");
        const rawScores = parsed.scores;
        const scores: Record<string, number> = {};
        let overallScore: number;
        if (rubric.length > 0) {
          if (!rawScores || typeof rawScores !== "object" || Array.isArray(rawScores)) {
            throw new Error("Model judge не вернул scores по rubric");
          }
          let weighted = 0;
          let totalWeight = 0;
          for (const criterion of rubric) {
            if (!Object.hasOwn(rawScores, criterion.id)) {
              throw new Error(`Model judge пропустил критерий ${criterion.id}`);
            }
            const score = normalizeEvalScore(
              (rawScores as Record<string, unknown>)[criterion.id],
              `Judge score ${criterion.id}`,
            );
            scores[criterion.id] = score;
            weighted += score * criterion.weight;
            totalWeight += criterion.weight;
          }
          overallScore = Math.round(weighted / totalWeight * 100) / 100;
        } else {
          overallScore = normalizeEvalScore(parsed.overallScore, "Judge overallScore");
          if (rawScores && typeof rawScores === "object" && !Array.isArray(rawScores)) {
            for (const [key, value] of Object.entries(rawScores).slice(0, 20)) {
              scores[key.slice(0, 64)] = normalizeEvalScore(value, `Judge score ${key}`);
            }
          }
        }
        const snapshot = parseAgentSnapshot(item.judge_snapshot_json);
        const rationale = optionalText(parsed.rationale, "Judge rationale", 4_000);
        this.db.prepare(`
          INSERT INTO eval_reviews(
            id, item_id, kind, reviewer, model, scores_json, overall_score,
            rationale, raw_output_sha256, run_id, created_at
          ) VALUES (?, ?, 'model_judge', ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          String(item.id),
          `model-judge:${snapshot?.model ?? "unknown"}`.slice(0, 200),
          snapshot?.model ?? null,
          JSON.stringify(scores),
          overallScore,
          rationale,
          sha256Text(item.judge_output),
          item.judge_run_id,
          timestamp,
        );
        this.db.prepare("UPDATE eval_experiment_items SET judge_error = NULL, updated_at = ? WHERE id = ?")
          .run(timestamp, String(item.id));
        this.addEvent(String(item.judge_run_id), null, null, "info", "eval.judge.review.created", "Model judge score сохранён в audit trail", {
          experimentId,
          itemId: item.id,
          overallScore,
          scores,
          rawOutputSha256: sha256Text(item.judge_output),
        });
      } catch (error) {
        this.db.prepare("UPDATE eval_experiment_items SET judge_error = ?, updated_at = ? WHERE id = ?")
          .run((error instanceof Error ? error.message : "Некорректный ответ model judge").slice(0, 1_000), timestamp, String(item.id));
      }
    }

    const current = this.evalExperimentState(experiment, false);
    const completion = (current.gates as Record<string, unknown>).completion;
    const quality = (current.gates as Record<string, unknown>).quality;
    let status: string;
    if (completion === "fail") status = "failed";
    else if (completion === "pending") {
      status = Number((current.counts as Record<string, number>).running ?? 0) > 0 ? "running" : "queued";
    } else if (quality === "pending") status = "scoring";
    else status = "completed";
    const timing = this.db.prepare(`
      SELECT MIN(r.started_at) AS started_at
      FROM eval_experiment_items i JOIN runs r ON r.id = i.run_id
      WHERE i.experiment_id = ?
    `).get(experimentId) as Row;
    const terminal = status === "completed" || status === "failed";
    this.db.prepare(`
      UPDATE eval_experiments
      SET status = ?, started_at = COALESCE(started_at, ?),
        completed_at = CASE WHEN ? = 1 THEN COALESCE(completed_at, ?) ELSE NULL END,
        updated_at = ?
      WHERE id = ?
    `).run(
      status,
      typeof timing.started_at === "string" ? timing.started_at : null,
      terminal ? 1 : 0,
      timestamp,
      timestamp,
      experimentId,
    );
  }

  private evalExperimentState(experiment: Row, detailed: boolean): Record<string, unknown> {
    const rows = this.db.prepare(`
      SELECT i.*, ex.position, ex.name AS example_name, ex.input AS example_input,
        ex.reference_output, ex.required_terms_json, ex.forbidden_terms_json,
        ex.knowledge_collection_ids_json,
        r.status AS candidate_status, r.started_at AS run_started_at, r.completed_at AS run_completed_at,
        (SELECT output FROM stages WHERE run_id = r.id ORDER BY position DESC LIMIT 1) AS candidate_output,
        (SELECT metrics_json FROM stages WHERE run_id = r.id ORDER BY position DESC LIMIT 1) AS candidate_metrics,
        jr.status AS judge_status
      FROM eval_experiment_items i
      JOIN eval_examples ex ON ex.id = i.example_id
      JOIN runs r ON r.id = i.run_id
      LEFT JOIN runs jr ON jr.id = i.judge_run_id
      WHERE i.experiment_id = ? ORDER BY ex.position
    `).all(String(experiment.id)) as Row[];
    const items = rows.map((row) => {
      const reviews = (this.db.prepare(`
        SELECT * FROM eval_reviews WHERE item_id = ? ORDER BY created_at DESC, id DESC
      `).all(String(row.id)) as Row[]).map((review) => ({
        id: String(review.id),
        kind: String(review.kind),
        reviewer: String(review.reviewer),
        model: typeof review.model === "string" ? review.model : null,
        scores: parseJson<Record<string, number>>(review.scores_json, {}),
        overallScore: Number(review.overall_score),
        rationale: String(review.rationale),
        rawOutputSha256: typeof review.raw_output_sha256 === "string" ? review.raw_output_sha256 : null,
        runId: typeof review.run_id === "string" ? review.run_id : null,
        createdAt: String(review.created_at),
      }));
      const human = reviews.find((review) => review.kind === "human");
      const judge = reviews.find((review) => review.kind === "model_judge");
      const deterministicScore = row.deterministic_score === null ? null : Number(row.deterministic_score);
      const effective = human ?? judge ?? (deterministicScore === null ? null : {
        kind: "deterministic",
        overallScore: deterministicScore,
      });
      const output = String(row.candidate_output ?? "");
      const metrics = normalizeExecutionMetrics(parseJson<Record<string, unknown>>(row.candidate_metrics, {}));
      return {
        id: String(row.id),
        exampleId: String(row.example_id),
        position: Number(row.position),
        name: String(row.example_name),
        input: detailed ? String(row.example_input) : undefined,
        referenceOutput: detailed ? String(row.reference_output) : undefined,
        requiredTerms: parseJson<string[]>(row.required_terms_json, []),
        forbiddenTerms: parseJson<string[]>(row.forbidden_terms_json, []),
        knowledgeCollectionIds: normalizeKnowledgeCollectionIds(
          parseJson<unknown>(row.knowledge_collection_ids_json, []),
        ),
        runId: String(row.run_id),
        runStatus: String(row.candidate_status),
        runStartedAt: typeof row.run_started_at === "string" ? row.run_started_at : null,
        runCompletedAt: typeof row.run_completed_at === "string" ? row.run_completed_at : null,
        output: detailed ? output.slice(0, 100_000) : undefined,
        outputCharacters: output.length,
        outputTruncated: detailed && output.length > 100_000,
        outputSha256: output ? sha256Text(output) : null,
        metrics,
        deterministicScore,
        deterministicDetails: parseJson<Array<Record<string, unknown>>>(row.deterministic_details_json, []),
        judgeRunId: typeof row.judge_run_id === "string" ? row.judge_run_id : null,
        judgeStatus: typeof row.judge_status === "string" ? row.judge_status : null,
        judgeError: typeof row.judge_error === "string" ? row.judge_error : null,
        humanScore: human?.overallScore ?? null,
        judgeScore: judge?.overallScore ?? null,
        qualityScore: effective?.overallScore ?? null,
        qualitySource: effective?.kind ?? null,
        reviews: detailed ? reviews : undefined,
      };
    });
    const statuses = items.map((item) => item.runStatus);
    const completion = statuses.some((status) => status === "failed" || status === "cancelled")
      ? "fail"
      : statuses.length > 0 && statuses.every((status) => status === "completed")
        ? "pass"
        : "pending";
    const qualityScores = items
      .map((item) => item.qualityScore)
      .filter((score): score is number => typeof score === "number");
    const qualityScore = qualityScores.length === items.length && items.length > 0
      ? Math.round(qualityScores.reduce((sum, score) => sum + score, 0) / qualityScores.length * 100) / 100
      : null;
    const quality = qualityScore === null
      ? "pending"
      : qualityScore >= Number(experiment.min_quality_score) ? "pass" : "fail";
    const expectedKnowledge = parseJson<Record<string, unknown>>(experiment.knowledge_snapshot_json, {});
    const currentKnowledge = this.evalKnowledgeSnapshot(String(experiment.project_id), expectedKnowledge.collectionIds ?? []);
    const knowledge = expectedKnowledge.fingerprint === currentKnowledge.fingerprint ? "pass" : "fail";
    const overall = [completion, quality, knowledge].includes("fail")
      ? "fail"
      : [completion, quality, knowledge].every((gate) => gate === "pass") ? "pass" : "pending";
    return {
      items,
      qualityScore,
      gates: { completion, quality, knowledge, overall },
      knowledgeDrift: knowledge === "fail",
      currentKnowledgeFingerprint: currentKnowledge.fingerprint,
      counts: {
        total: items.length,
        queued: statuses.filter((status) => status === "queued" || status === "pending").length,
        running: statuses.filter((status) => status === "running" || status === "waiting_approval").length,
        completed: statuses.filter((status) => status === "completed").length,
        failed: statuses.filter((status) => status === "failed" || status === "cancelled").length,
        scored: qualityScores.length,
        humanReviewed: items.filter((item) => item.humanScore !== null).length,
        judgeReviewed: items.filter((item) => item.judgeScore !== null).length,
      },
    };
  }

  private evalExperimentDto(row: Row, detailed: boolean): Record<string, unknown> {
    const dataset = this.db.prepare("SELECT name FROM eval_datasets WHERE id = ?").get(String(row.dataset_id)) as Row;
    const prompt = this.db.prepare("SELECT name FROM prompt_registry WHERE id = ?").get(String(row.prompt_id)) as Row;
    const agent = this.db.prepare("SELECT name FROM agents WHERE id = ?").get(String(row.agent_id)) as Row;
    const state = this.evalExperimentState(row, detailed);
    return {
      id: String(row.id),
      name: String(row.name),
      status: String(row.status),
      datasetId: String(row.dataset_id),
      datasetName: String(dataset.name),
      datasetVersion: Number(row.dataset_version),
      agentId: String(row.agent_id),
      agentName: String(agent.name),
      promptId: String(row.prompt_id),
      promptName: String(prompt.name),
      promptVersion: Number(row.prompt_version),
      model: typeof row.model === "string" ? row.model : null,
      minQualityScore: Number(row.min_quality_score),
      knowledgeSnapshot: parseJson<Record<string, unknown>>(row.knowledge_snapshot_json, {}),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      startedAt: typeof row.started_at === "string" ? row.started_at : null,
      completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
      ...state,
    };
  }

  knowledgeOverview(projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    this.cleanupExpiredKnowledgeLeases();
    this.cleanupExpiredMemory();
    const rows = this.db.prepare(`
      SELECT c.*,
        (SELECT enabled FROM knowledge_collection_data_policies WHERE collection_id = c.id AND project_id = c.project_id) AS data_protected,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id) AS document_count,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id AND d.status = 'ready') AS ready_documents,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id AND d.status = 'failed') AS failed_documents,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id AND d.status = 'indexing') AS indexing_documents,
        (SELECT MAX(d.updated_at) FROM knowledge_documents d WHERE d.collection_id = c.id) AS documents_updated_at,
        (SELECT MAX(pub.updated_at) FROM knowledge_document_publications pub
          JOIN knowledge_documents d ON d.id = pub.document_id
          WHERE d.collection_id = c.id AND pub.project_id = c.project_id) AS publications_updated_at,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id AND ${DOCUMENT_NEEDS_ATTENTION}) AS attention_documents,
        (SELECT COUNT(*) FROM knowledge_chunks ch WHERE ch.collection_id = c.id) AS chunk_count,
        (SELECT COUNT(*) FROM knowledge_chunks ch WHERE ch.collection_id = c.id AND ch.embedding_json IS NOT NULL) AS embedded_chunks,
        (SELECT COUNT(*) FROM knowledge_embedding_jobs j WHERE j.collection_id = c.id AND j.status IN ('pending', 'running')) AS pending_jobs
      FROM knowledge_collections c
      WHERE c.project_id = ?
      ORDER BY c.updated_at DESC, c.name COLLATE NOCASE ASC
    `).all(project) as Row[];
    const freshEmbeddingWorkers = (this.db.prepare(`
      SELECT embedding_models_json, last_seen FROM nodes WHERE status = 'online'
    `).all() as Row[]).filter((row) => {
      const age = Date.now() - new Date(String(row.last_seen)).getTime();
      return Number.isFinite(age) && age <= 90_000;
    });
    const collections = rows.map((row) => ({
      dataProtected: row.data_protected === 1,
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      embeddingModel: String(row.embedding_model),
      chunkSize: Number(row.chunk_size),
      chunkOverlap: Number(row.chunk_overlap),
      topK: Number(row.top_k),
      documentCount: Number(row.document_count),
      readyDocuments: Number(row.ready_documents),
      failedDocuments: Number(row.failed_documents),
      attentionDocuments: Number(row.attention_documents),
      indexingDocuments: Number(row.indexing_documents),
      documentsUpdatedAt: row.documents_updated_at ?? null,
      publicationsUpdatedAt: row.publications_updated_at ?? null,
      chunkCount: Number(row.chunk_count),
      embeddedChunks: Number(row.embedded_chunks),
      pendingJobs: Number(row.pending_jobs),
      embeddingWorkers: freshEmbeddingWorkers.filter((node) =>
        normalizeEmbeddingModels(parseJson<unknown>(node.embedding_models_json, [])).includes(String(row.embedding_model))
      ).length,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
    const activeMemory = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM memory_entries m
      WHERE m.project_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${REPORT_MEMORY_VALID}
    `).get(project, nowIso()) as Row).count);
    return {
      collections,
      counts: {
        collections: collections.length,
        documents: collections.reduce((sum, collection) => sum + collection.documentCount, 0),
        readyDocuments: collections.reduce((sum, collection) => sum + collection.readyDocuments, 0),
        chunks: collections.reduce((sum, collection) => sum + collection.chunkCount, 0),
        embeddedChunks: collections.reduce((sum, collection) => sum + collection.embeddedChunks, 0),
        pendingJobs: collections.reduce((sum, collection) => sum + collection.pendingJobs, 0),
        activeMemory,
      },
    };
  }

  listKnowledgeDocuments(collectionId: string, projectId = "default", view = "all", cursor?: string) {
    const project = this.requireProject(projectId);
    if (view !== "all" && view !== "attention") throw new Error("Неизвестный режим списка документов");
    if (!this.db.prepare("SELECT 1 FROM knowledge_collections WHERE id = ? AND project_id = ?").get(collectionId, project)) return null;
    // Resume by immutable sort keys even if the boundary document has already
    // been deleted or moved out of the filter by a successful retry.
    const pageSize = 50;
    const params = [project, collectionId];
    const token = (time: string, id: string) => Buffer.from(JSON.stringify([collectionId, view, time, id])).toString("base64url");
    if (cursor !== undefined) {
      const invalid = new Error("Обновите список документов с первой страницы");
      if (cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid;
      const value: unknown = parseJson(Buffer.from(cursor, "base64url").toString(), null);
      if (!Array.isArray(value)) throw invalid;
      const [, , time, id] = value;
      if (typeof time !== "string" || !Number.isFinite(Date.parse(time)) || time !== new Date(time).toISOString() ||
        typeof id !== "string" || !id || /\p{Cc}/u.test(id) || token(time, id) !== cursor) throw invalid;
      params.push(time, time, id);
    }
    const rows = this.db.prepare(`${KNOWLEDGE_DOCUMENT_METADATA}
      WHERE c.project_id = ? AND d.collection_id = ?
        ${view === "attention" ? "AND " + DOCUMENT_NEEDS_ATTENTION : ""}
        ${cursor ? "AND (d.created_at < ? OR (d.created_at = ? AND d.id < ?))" : ""}
      ORDER BY d.created_at DESC, d.id DESC LIMIT ${pageSize + 1}`).all(...params) as Row[];
    const last = rows[pageSize - 1];
    return {
      documents: rows.slice(0, pageSize).map(row => this.knowledgeDocumentDto(row)),
      nextCursor: rows.length > pageSize && last ? token(String(last.created_at), String(last.id)) : null,
    };
  }

  getKnowledgeSnapshot(projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const overview = this.knowledgeOverview(project);
    const documents = (this.db.prepare(`
      ${KNOWLEDGE_DOCUMENT_METADATA}
      WHERE c.project_id = ?
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT 500
    `).all(project) as Row[]).map((row) => this.knowledgeDocumentDto(row));
    const memory = (this.db.prepare(`
      SELECT m.*, a.name AS agent_name, ${REPORT_MEMORY_INFO}
      FROM memory_entries m
      LEFT JOIN agents a ON a.id = m.agent_id
      WHERE m.project_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${REPORT_MEMORY_VALID}
      ORDER BY m.created_at DESC
      LIMIT 500
    `).all(project, nowIso()) as Row[]).map((row) => this.memoryDto(row));
    return { ...overview, documents, memory };
  }

  createKnowledgeCollection(
    input: CreateKnowledgeCollectionInput,
    projectId = "default",
  ): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const collection = normalizeKnowledgeCollectionInput(input);
    const id = randomUUID();
    const timestamp = nowIso();
    try {
      this.db.prepare(`
        INSERT INTO knowledge_collections(
          id, project_id, name, description, embedding_model,
          chunk_size, chunk_overlap, top_k, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        project,
        collection.name,
        collection.description,
        collection.embeddingModel,
        collection.chunkSize,
        collection.chunkOverlap,
        collection.topK,
        timestamp,
        timestamp,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw new Error("Коллекция с таким названием уже существует в проекте");
      }
      throw error;
    }
    this.addEvent(null, null, null, "info", "knowledge.collection.created", `Создана коллекция «${collection.name}»`, {
      projectId: project,
      collectionId: id,
      embeddingModel: collection.embeddingModel,
    });
    return (this.knowledgeOverview(project).collections as Array<Record<string, unknown>>)
      .find((candidate) => candidate.id === id)!;
  }

  deleteKnowledgeCollection(collectionId: string, projectId = "default"): boolean {
    const project = this.requireProject(projectId);
    // Serialize the active-run check and deletion with guarded report submissions.
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT name FROM knowledge_collections WHERE id = ? AND project_id = ?${this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : ""}`)
        .get(collectionId, project) as Row | undefined;
      if (!row) return false;
      if (this.knowledgeCollectionUsedByActiveRun(project, collectionId)) {
        throw new Error("Нельзя удалить collection, пока её использует активный запуск");
      }
      const protectedCollection = this.dataPolicies.collectionProtected(collectionId);
      const result = this.db.prepare("DELETE FROM knowledge_collections WHERE id = ? AND project_id = ?")
        .run(collectionId, project);
      if (result.changes === 1) {
        this.addEvent(null, null, null, "warn", "knowledge.collection.deleted", `Удалена коллекция «${String(row.name)}»`, {
          projectId: project,
          dataPolicy: protectedCollection ? "sensitive-v1" : null,
          collectionId,
        });
      }
      return result.changes === 1;
    });
  }

  ingestKnowledgeDocument(
    collectionId: string,
    input: IngestKnowledgeDocumentInput,
    projectId = "default",
  ): Record<string, unknown> {
    const document = normalizeKnowledgeDocumentInput(input);
    return this.persistKnowledgeDocument(collectionId, {
      ...document, pages: [], parseError: null, extraction: extractionReport("provided-text.v1", document.content),
      originalBase64: null, originalSha256: null,
    }, projectId);
  }

  async uploadKnowledgeDocument(collectionId: string, input: UploadKnowledgeDocumentInput, projectId = "default") {
    // Validate project ownership before spending parser resources.
    if (!this.db.prepare("SELECT id FROM knowledge_collections WHERE id = ? AND project_id = ?").get(collectionId, projectId)) {
      throw new Error("Knowledge collection не найдена");
    }
    const file = normalizeKnowledgeUpload(input);
    const existing = this.existingKnowledgeUpload(collectionId, file, projectId);
    if (existing) return existing;
    let content = "";
    let pages: KnowledgePageLocation[] = [];
    let parseError: string | null = null;
    let extraction: KnowledgeExtractionReport | null = null;
    let complete = false;
    try {
      const extracted = await parseKnowledgeFile(file.bytes, file.mediaType);
      ({ content, pages, extraction, complete } = extracted);
    }
    catch (error) {
      if (error instanceof KnowledgeParserBusyError) throw error;
      parseError = `Ошибка разбора: ${error instanceof Error ? error.message : "неизвестный формат"}`;
    }
    const document = this.persistKnowledgeDocument(collectionId, { ...file, content, pages, parseError, extraction, complete }, projectId);
    return document.upload ? document : { ...document, upload: { disposition: "created", requestedName: file.name } };
  }

  private existingKnowledgeUpload(collectionId: string, file: { originalSha256: string; mediaType: string; sourceUri: string; name: string }, projectId: string) {
    const match = this.db.prepare(`SELECT d.id FROM knowledge_documents d JOIN knowledge_collections c ON c.id = d.collection_id
      WHERE c.id = ? AND c.project_id = ? AND d.original_sha256 = ? ORDER BY d.created_at, d.id LIMIT 1`)
      .get(collectionId, projectId, file.originalSha256) as Row | undefined;
    if (!match) return null;
    const row = this.knowledgeDocumentMetadataRow(String(match.id), projectId);
    if (!row) return null;
    if (file.mediaType !== row.media_type) throw new Error(`Этот файл уже загружен как «${row.name}» с другим форматом. Откройте существующий документ и проверьте формат файла.`);
    if (file.sourceUri && file.sourceUri !== row.source_uri) throw new Error(`Этот файл уже загружен как «${row.name}», но указан другой источник. Используйте сохранённый источник или откройте существующий документ.`);
    return { ...this.knowledgeDocumentDto(row), upload: { disposition: "existing", requestedName: file.name } };
  }

  async reindexKnowledgeDocument(documentId: string, projectId = "default") {
    const row = this.readKnowledgeDocument<Row>(documentId, projectId, metadata => {
      const original = this.knowledgeText(documentId, "original_base64");
      return {...metadata, original_base64: original,
        content: original === null ? this.knowledgeText(documentId, "content") : ""};
    });
    if (!row) return null;
    if (this.knowledgeCollectionUsedByActiveRun(projectId, String(row.collection_id))) {
      throw new Error("Нельзя переиндексировать документ, пока коллекцию использует активный запуск");
    }
    let content = String(row.content);
    let pages: KnowledgePageLocation[] = [];
    let parseError: string | null = null;
    let extraction: KnowledgeExtractionReport | null = extractionReport("provided-text.v1", content);
    let complete = false;
    if (typeof row.original_base64 === "string") {
      try {
        const extracted = await parseKnowledgeFile(Buffer.from(row.original_base64, "base64"), String(row.media_type));
        ({ content, pages, extraction, complete } = extracted);
      }
      catch (error) {
        if (error instanceof KnowledgeParserBusyError) throw error;
        content = "";
        extraction = null;
        parseError = `Ошибка разбора: ${error instanceof Error ? error.message : "неизвестный формат"}`;
      }
    }
    return this.persistKnowledgeDocument(String(row.collection_id), {
      name: String(row.name), sourceUri: String(row.source_uri), mediaType: String(row.media_type),
      content, pages, parseError, extraction, complete,
      originalBase64: typeof row.original_base64 === "string" ? row.original_base64 : null,
      originalSha256: typeof row.original_sha256 === "string" ? row.original_sha256 : null,
    }, projectId, { id: documentId, updatedAt: String(row.updated_at), extractionRevision: typeof row.extraction_revision === "string" ? row.extraction_revision : null });
  }

  private knowledgeDocumentMetadataRow(documentId: string, projectId: string, lock?: "share" | "update"): Row | undefined {
    const clause = this.stateStoreDriver !== "postgresql" || !lock
      ? "" : lock === "share" ? " FOR SHARE OF d" : " FOR UPDATE OF d";
    return this.db.prepare(`${KNOWLEDGE_DOCUMENT_METADATA}
      WHERE d.id = ? AND c.project_id = ?${clause}`).get(documentId, projectId) as Row | undefined;
  }

  // The project check and all pages must refer to one revision. Release the
  // read lock before parsing or doing any reindex writes.
  private readKnowledgeDocument<T>(documentId: string, projectId: string, read: (row: Row) => T): T | null {
    const load = () => {
      const row = this.knowledgeDocumentMetadataRow(documentId, projectId, "share");
      return row ? read(row) : null;
    };
    return this.stateStoreDriver === "postgresql" ? this.transaction(load) : load();
  }

  private knowledgeText(id: string, field: "content" | "original_base64" | "queries_json" | "hits_json"): string | null {
    const table = field === "hits_json" || field === "queries_json" ? "knowledge_retrievals" : "knowledge_documents";
    if (this.stateStoreDriver !== "postgresql") {
      const row = this.db.prepare(`SELECT ${field} AS value FROM ${table} WHERE id = ?`).get(id);
      return typeof row?.value === "string" ? row.value : null;
    }
    // The smallest bridge accepts 1 MiB including JSON. Base64 is ASCII.
    // General text may require six bytes per character after JSON escaping.
    const size = field === "original_base64" ? 786_432 : 131_072;
    const page = this.db.prepare(`SELECT substr(${field}, ?, ?) AS value FROM ${table} WHERE id = ?`);
    const parts: string[] = [];
    for (let start = 1; ; start += size) {
      const row = page.get(start, size, id);
      if (!row) throw new Error("Документ недоступен при чтении");
      if (typeof row.value !== "string") return null;
      parts.push(row.value);
      // SQL counts code points. A final part with astral characters may
      // require one additional empty fetch, never a shorter offset.
      if (row.value.length < size) return parts.join("");
    }
  }

  private knowledgeDocumentChunks(documentId: string): Row[] {
    const fields = "id, ordinal, content, char_start, char_end, page_number, content_sha256, embedding_model, embedding_dimensions, embedded_at";
    if (this.stateStoreDriver !== "postgresql") {
      return this.db.prepare(`SELECT ${fields} FROM knowledge_chunks WHERE document_id = ? ORDER BY ordinal`).all(documentId) as Row[];
    }
    // Each chunk is bounded by 4,000 characters, including overlap.
    const query = this.db.prepare(`SELECT ${fields} FROM knowledge_chunks
      WHERE document_id = ? AND ordinal > ? ORDER BY ordinal LIMIT 32`);
    const chunks: Row[] = [];
    let after = -1;
    for (;;) {
      const page = query.all(documentId, after) as Row[];
      chunks.push(...page);
      if (page.length < 32) return chunks;
      after = Number(page[page.length - 1]!.ordinal);
    }
  }

  getKnowledgeDocument(documentId: string, projectId = "default"): Record<string, unknown> | null {
    return this.readKnowledgeDocument(documentId, projectId, row => {
      const chunks = this.knowledgeDocumentChunks(documentId).map((chunk) => ({
        id: String(chunk.id), ordinal: Number(chunk.ordinal), content: String(chunk.content),
        charStart: Number(chunk.char_start), charEnd: Number(chunk.char_end),
        pageNumber: chunk.page_number === null ? null : Number(chunk.page_number), contentSha256: String(chunk.content_sha256),
      }));
      return { ...this.knowledgeDocumentDto(row), content: this.knowledgeText(documentId, "content"),
        pages: parseJson<KnowledgePageLocation[]>(row.pages_json, []), chunks };
    });
  }

  getKnowledgeDocumentFile(documentId: string, projectId = "default") {
    return this.readKnowledgeDocument(documentId, projectId, row => {
      const original = this.knowledgeText(documentId, "original_base64");
      if (original === null) return null;
      return { name: String(row.name), mediaType: String(row.media_type), bytes: Buffer.from(original, "base64") };
    });
  }

  private persistKnowledgeDocument(collectionId: string, document: {
    name: string; sourceUri: string; mediaType: string; content: string;
    pages: KnowledgePageLocation[]; parseError: string | null;
    originalBase64: string | null; originalSha256: string | null;
    extraction: KnowledgeExtractionReport | null; complete?: boolean;
  }, projectId: string, previous?: { id: string; updatedAt: string; extractionRevision: string | null }): Record<string, unknown> {
    const project = this.requireProject(projectId);
    // File extraction and reindexing can bypass the plain text input normalizer.
    checkStoredText(document.content, "Содержимое документа");
    const documentId = previous?.id ?? randomUUID();
    const timestamp = nowIso();
    const extractionRevision = randomUUID();
    let requiresReview = false;
    let duplicate: Record<string, unknown> | null = null;
    try {
      this.transaction(() => {
        const collection = this.db.prepare(`SELECT * FROM knowledge_collections WHERE id = ? AND project_id = ?${this.stateStoreDriver === "postgresql" ? " FOR NO KEY UPDATE" : ""}`)
          .get(collectionId, project) as Row | undefined;
        if (!collection) throw new Error("Knowledge collection не найдена");
        // Activation acquires this same collection lock. Check coverage after
        // asynchronous parsing, while a new protection policy cannot race the write.
        if (!document.parseError && document.originalBase64 !== null && document.complete !== true
          && this.dataPolicies.collectionProtected(collectionId)) {
          document.parseError = "Неполный разбор: нужен текст без изображений, пропущенных страниц или вложенных частей";
        }
        requiresReview = !document.parseError && Boolean(document.extraction?.reviewRequired);
        if (!previous && document.originalSha256) {
          // The collection write lock serializes cold uploads across replicas.
          // Recheck after parsing: another request may have stored these bytes.
          duplicate = this.existingKnowledgeUpload(collectionId, { ...document, originalSha256: document.originalSha256 }, project);
          if (duplicate) return;
        }
        if (previous) {
          // Embedding completion already locks job before document. Preserve
          // that order so reindex cannot form a job/document deadlock with it.
          if (this.stateStoreDriver === "postgresql") this.db.prepare("SELECT id FROM knowledge_embedding_jobs WHERE document_id = ? FOR UPDATE").all(documentId);
          // Review and reindex share this lock before touching jobs/chunks. A
          // concurrent acknowledgement must not queue work for the new revision.
          const current = this.knowledgeDocumentMetadataRow(documentId, project, "update");
          if (!current || current.updated_at !== previous.updatedAt || (current.extraction_revision ?? null) !== previous.extractionRevision) throw new Error("Документ изменился. Обновите страницу и повторите индексацию");
          if (this.knowledgeCollectionUsedByActiveRun(project, collectionId)) {
            throw new Error("Нельзя переиндексировать документ, пока коллекцию использует активный запуск");
          }
          // Deleting the old job invalidates outstanding leases before new work is queued.
          this.db.prepare("DELETE FROM knowledge_embedding_jobs WHERE document_id = ?").run(documentId);
          this.db.prepare("DELETE FROM knowledge_chunks WHERE document_id = ?").run(documentId);
        } else {
          this.db.prepare(`INSERT INTO knowledge_documents(id, collection_id, name, content_sha256, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)`).run(documentId, collectionId, document.name, sha256Text(document.content), timestamp, timestamp);
        }
        const locations = document.pages.length ? document.pages : [{ pageNumber: null, charStart: 0, charEnd: document.content.length }];
        const chunkText = [KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE].includes(document.mediaType)
          && document.originalBase64 !== null ? chunkTabularKnowledgeText : chunkKnowledgeText;
        const chunks = locations.flatMap((location) => chunkText(
          document.content.slice(location.charStart, location.charEnd), Number(collection.chunk_size), Number(collection.chunk_overlap),
          embeddingChunkByteLimit(String(collection.embedding_model)),
        ).map((chunk) => ({ ...chunk, charStart: chunk.charStart + location.charStart,
          charEnd: chunk.charEnd + location.charStart, pageNumber: location.pageNumber })));
        if (!document.parseError && !chunks.length) throw new Error("Документ не содержит индексируемого текста");
        this.db.prepare(`UPDATE knowledge_documents SET name = ?, source_uri = ?, media_type = ?, content_sha256 = ?, content = ?,
          original_base64 = ?, original_sha256 = ?, pages_json = ?, parse_error = ?, status = ?, error = ?,
          extraction_state = ?, extraction_report_json = ?, extraction_review_json = NULL, extraction_revision = ?,
          chunk_count = ?, embedded_count = 0, updated_at = ? WHERE id = ?`).run(
          document.name, document.sourceUri, document.mediaType, sha256Text(document.content), document.content,
          document.originalBase64, document.originalSha256, JSON.stringify(document.pages), document.parseError,
          document.parseError ? "failed" : requiresReview ? "review_required" : "pending",
          document.parseError ?? (requiresReview ? "Сверьте извлечённый текст с оригиналом перед индексацией." : null),
          document.parseError ? "unavailable" : requiresReview ? "review_required" : "scope_recorded",
          document.extraction ? JSON.stringify(document.extraction) : null, extractionRevision, chunks.length, timestamp, documentId,
        );
        const insertChunk = this.db.prepare(`INSERT INTO knowledge_chunks(id, collection_id, document_id, ordinal, content,
          content_sha256, char_start, char_end, page_number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        chunks.forEach((chunk, ordinal) => {
          // Stable when the source and extraction are unchanged, including after reindex.
          const id = sha256Text(`${documentId}:${ordinal}:${chunk.charStart}:${chunk.pageNumber}:${chunk.content}`);
          insertChunk.run(id, collectionId, documentId, ordinal, chunk.content, sha256Text(chunk.content),
            chunk.charStart, chunk.charEnd, chunk.pageNumber, timestamp);
        });
        if (!document.parseError && !requiresReview) this.db.prepare(`INSERT INTO knowledge_embedding_jobs(
          id, project_id, collection_id, document_id, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
          .run(randomUUID(), project, collectionId, documentId, timestamp, timestamp);
        this.db.prepare("UPDATE knowledge_collections SET updated_at = ? WHERE id = ?").run(timestamp, collectionId);
      });
    } catch (error) {
      if (error instanceof Error && (error.message.includes("UNIQUE constraint failed") || error.message.includes("duplicate key"))) {
        throw new Error("Документ с таким названием уже существует в коллекции");
      }
      throw error;
    }
    if (duplicate) return duplicate;
    this.addEvent(null, null, null, document.parseError ? "error" : "info",
      document.parseError ? "knowledge.document.parse_failed" : requiresReview ? "knowledge.document.review_required" : "knowledge.document.queued",
      document.parseError ? `Ошибка разбора «${document.name}»` : requiresReview ? `Проверьте извлечённый текст «${document.name}»` : `Документ «${document.name}» поставлен на локальную индексацию`,
      { projectId: project, collectionId, documentId, reindex: Boolean(previous), error: document.parseError,
        extractionRevision, extractionReportSha256: document.extraction ? extractionReportSha256(document.extraction) : null });
    return this.knowledgeDocumentDto(this.knowledgeDocumentMetadataRow(documentId, project)!);
  }

  reviewKnowledgeExtraction(documentId: string, raw: KnowledgeExtractionReviewInput, projectId = "default", actor = "system") {
    const project = this.requireProject(projectId);
    const input = validateExtractionReview(raw);
    return this.transaction(() => {
      if (this.stateStoreDriver === "postgresql") {
        // Parent -> job -> document is also the embedding completion order.
        // NO KEY UPDATE lets unrelated FK inserts continue using the collection.
        const collection = this.db.prepare(`SELECT c.id FROM knowledge_collections c JOIN knowledge_documents d ON d.collection_id = c.id
          WHERE d.id = ? AND c.project_id = ? FOR NO KEY UPDATE OF c`).get(documentId, project);
        if (!collection) return null;
      }
      const row = this.knowledgeDocumentMetadataRow(documentId, project, "update");
      if (!row) return null;
      const report = parseJson<KnowledgeExtractionReport | null>(row.extraction_report_json, null);
      if (!report || !report.reviewRequired || row.parse_error || !report.textCharacters || !Number(row.chunk_count)) {
        throw new Error("Этот разбор нельзя подтвердить. Для неизвестного или ошибочного разбора повторно загрузите/переиндексируйте файл.");
      }
      if (input.originalSha256 !== row.original_sha256 || input.contentSha256 !== row.content_sha256
        || input.reportSha256 !== extractionReportSha256(report) || input.extractionRevision !== row.extraction_revision) throw new Error("Разбор изменился. Откройте текущий текст и оригинал перед подтверждением.");
      if (row.extraction_review_json) return this.knowledgeDocumentDto(this.knowledgeDocumentMetadataRow(documentId, project)!);
      if (row.status !== "review_required" || row.extraction_state !== "review_required") throw new Error("Состояние разбора изменилось. Обновите предпросмотр.");
      const timestamp = nowIso();
      const review: KnowledgeExtractionReview = { schemaVersion: "document-extraction-review.v1", ...input, documentId, actor: actor.slice(0, 200), reviewedAt: timestamp };
      this.db.prepare(`UPDATE knowledge_documents SET extraction_state = 'accepted_text', extraction_review_json = ?, status = 'pending', error = NULL, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(review), timestamp, documentId);
      this.db.prepare(`INSERT INTO knowledge_embedding_jobs(id, project_id, collection_id, document_id, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)`).run(randomUUID(), project, String(row.collection_id), documentId, timestamp, timestamp);
      this.db.prepare("UPDATE knowledge_collections SET updated_at = ? WHERE id = ?").run(timestamp, String(row.collection_id));
      this.addEvent(null, null, null, "info", "knowledge.extraction.reviewed", "Подтверждено использование только извлечённого текста", {
        projectId: project, collectionId: String(row.collection_id), documentId, actor: review.actor, originalSha256: input.originalSha256,
        contentSha256: input.contentSha256, extractionReportSha256: input.reportSha256, extractionRevision: input.extractionRevision,
        decision: input.decision, reasonSha256: sha256Text(input.reason),
      });
      return this.knowledgeDocumentDto(this.knowledgeDocumentMetadataRow(documentId, project)!);
    });
  }

  deleteKnowledgeDocument(documentId: string, projectId = "default"): boolean {
    const project = this.requireProject(projectId);
    // Serialize the active-run check and deletion with guarded report submissions.
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT d.name, d.collection_id FROM knowledge_documents d
        JOIN knowledge_collections c ON c.id = d.collection_id
        WHERE d.id = ? AND c.project_id = ?${this.stateStoreDriver === "postgresql" ? " FOR NO KEY UPDATE OF c" : ""}
      `).get(documentId, project) as Row | undefined;
      if (!row) return false;
      if (this.knowledgeCollectionUsedByActiveRun(project, String(row.collection_id))) {
        throw new Error("Нельзя удалить document, пока его collection использует активный запуск");
      }
      const result = this.db.prepare("DELETE FROM knowledge_documents WHERE id = ?").run(documentId);
      if (result.changes === 1) {
        this.addEvent(null, null, null, "warn", "knowledge.document.deleted", `Удалён документ «${String(row.name)}»`, {
          projectId: project,
          collectionId: row.collection_id,
          documentId,
        });
      }
      return result.changes === 1;
    });
  }

  previewReportFacts(raw: unknown, projectId: string) {
    const project = this.requireProject(projectId);
    const input = parseReportFactBasis(raw);
    const candidate = this.prepareBusinessReportEvalCandidate(input.artifactId, input.expected, project);
    if (!candidate) throw new BusinessReportDecisionError("report_missing", "Отчёт не найден", 404);
    const { sources, context } = this.businessOutputContext(candidate.source.runId, project);
    if (validateBusinessReportOutput(candidate.observedOutput, context).status !== "validated") {
      throw new BusinessReportDecisionError("stale_fact", "Источники отчёта изменились", 409);
    }
    return availableReportFacts(this, candidate, input, sources);
  }

  saveReportFact(raw: unknown, projectId: string, actor: string) {
    const project = this.requireProject(projectId);
    const input = parseReportFact(raw);
    // Reuse the canonical artifact, frozen output, graph and revision checks.
    const candidate = this.prepareBusinessReportEvalCandidate(input.artifactId, input.expected, project);
    if (!candidate) throw new BusinessReportDecisionError("report_missing", "Отчёт не найден", 404);
    return this.transaction(() => {
      // Serialize fact saves and decisions, while allowing an upload holding
      // a collection lock to complete its foreign-key check on this project.
      if (this.stateStoreDriver === "postgresql") this.db.prepare("SELECT id FROM projects WHERE id=? FOR NO KEY UPDATE").get(project);
      const { sources, context } = this.businessOutputContext(candidate.source.runId, project);
      if (validateBusinessReportOutput(candidate.observedOutput, context).status !== "validated") {
        throw new BusinessReportDecisionError("stale_fact", "Источники отчёта изменились", 409);
      }
      const result = recordReportFact(this, candidate, input, sources, actor);
      if (result.created) this.addEvent(candidate.source.runId, null, null, "info", "memory.report.saved", "Сохранён факт из принятого отчёта", {
        projectId: project, memoryId: result.id, agentId: result.agentId, expiresAt: result.expiresAt,
        artifactId: input.artifactId, decisionId: input.decisionId, actorSha256: sha256Text(actor),
      });
      return result;
    });
  }

  saveMemory(input: SaveMemoryInput, projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const memory = normalizeMemoryInput(input);
    if (memory.agentId && !this.knownAgentIds(project).has(memory.agentId)) {
      throw new Error("Агент для memory entry не найден в проекте");
    }
    const id = randomUUID();
    const timestamp = nowIso();
    const expiresAt = memory.ttlSeconds === null
      ? null
      : new Date(Date.now() + memory.ttlSeconds * 1_000).toISOString();
    this.db.prepare(`
      INSERT INTO memory_entries(
        id, project_id, agent_id, kind, content, content_sha256,
        expires_at, explicitly_saved, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      id,
      project,
      memory.agentId,
      memory.kind,
      memory.content,
      sha256Text(memory.content),
      expiresAt,
      timestamp,
      timestamp,
    );
    this.addEvent(null, null, null, "info", "memory.saved", `${memory.kind === "episodic" ? "Episodic" : "Working"} memory сохранена явно`, {
      projectId: project,
      memoryId: id,
      kind: memory.kind,
      agentId: memory.agentId,
      expiresAt,
      contentSha256: sha256Text(memory.content),
    });
    const row = this.db.prepare(`
      SELECT m.*, a.name AS agent_name FROM memory_entries m
      LEFT JOIN agents a ON a.id = m.agent_id WHERE m.id = ?
    `).get(id) as Row;
    return this.memoryDto(row);
  }

  deleteMemory(memoryId: string, projectId = "default"): boolean {
    const project = this.requireProject(projectId);
    const row = this.db.prepare("SELECT kind FROM memory_entries WHERE id = ? AND project_id = ?")
      .get(memoryId, project) as Row | undefined;
    if (!row) return false;
    const result = this.db.prepare("DELETE FROM memory_entries WHERE id = ? AND project_id = ?")
      .run(memoryId, project);
    if (result.changes === 1) {
      this.addEvent(null, null, null, "warn", "memory.deleted", "Memory entry удалена по явному запросу", {
        projectId: project,
        memoryId,
        kind: row.kind,
      });
    }
    return result.changes === 1;
  }

  exportKnowledge(projectId = "default"): Record<string, unknown> {
    return this.readSnapshot("Knowledge export", () => this.knowledgeExportSnapshot(projectId));
  }

  // A single forward cursor avoids re-scanning the entire prefix of memory
  // entries on every small FETCH. Consume it fully inside the read snapshot.
  private knowledgeExportRows(sql: string, params: SqlScalar[], batchRows: number): Row[] {
    const statement = this.db.prepare(sql);
    return (statement.iterateBatched
      ? Array.from(statement.iterateBatched(batchRows, ...params)) : statement.all(...params)) as Row[];
  }

  private knowledgeExportDocument(documentId: string, project: string) {
    const document = this.knowledgeDocumentMetadataRow(documentId, project);
    if (!document) throw new Error("Документ недоступен для выгрузки");
    return {
      id: String(document.id),
      name: String(document.name),
      sourceUri: String(document.source_uri) || null,
      mediaType: String(document.media_type),
      contentSha256: String(document.content_sha256),
      content: this.knowledgeText(documentId, "content"),
      originalBase64: this.knowledgeText(documentId, "original_base64"),
      originalSha256: typeof document.original_sha256 === "string" ? document.original_sha256 : null,
      pages: parseJson<KnowledgePageLocation[]>(document.pages_json, []),
      parseError: typeof document.parse_error === "string" ? document.parse_error : null,
      extraction: this.knowledgeExtractionDto(document),
      status: String(document.status),
      chunks: this.knowledgeDocumentChunks(documentId).map(chunk => ({
        id: String(chunk.id),
        ordinal: Number(chunk.ordinal),
        content: String(chunk.content),
        contentSha256: String(chunk.content_sha256),
        charStart: Number(chunk.char_start),
        charEnd: Number(chunk.char_end),
        pageNumber: chunk.page_number === null ? null : Number(chunk.page_number),
        embeddingModel: typeof chunk.embedding_model === "string" ? chunk.embedding_model : null,
        embeddingDimensions: chunk.embedding_dimensions === null ? null : Number(chunk.embedding_dimensions),
        embeddedAt: typeof chunk.embedded_at === "string" ? chunk.embedded_at : null,
      })),
    };
  }

  private knowledgeExportSnapshot(projectId: string): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const exportedAt = nowIso();
    const projectRow = this.db.prepare("SELECT id, name FROM projects WHERE id = ?").get(project) as Row;
    const collections = this.knowledgeExportRows(
      "SELECT * FROM knowledge_collections WHERE project_id = ? ORDER BY created_at, id", [project], 64);
    // Keep ordinary retrievals in their page. Larger JSON values use the
    // same fixed-size text reader as documents. Never truncate the result.
    const retrievalField = (field: "queries_json" | "hits_json") => this.db.dialect !== "postgresql"
      ? field : `CASE WHEN length(${field}) <= 8000 THEN ${field} END AS ${field}`;
    return {
      schemaVersion: 1,
      exportedAt,
      project: { id: String(projectRow.id), name: String(projectRow.name) },
      collections: collections.map((collection) => ({
        id: String(collection.id),
        name: String(collection.name),
        description: String(collection.description),
        embeddingModel: String(collection.embedding_model),
        chunkSize: Number(collection.chunk_size),
        chunkOverlap: Number(collection.chunk_overlap),
        topK: Number(collection.top_k),
        documents: this.knowledgeExportRows(
          "SELECT id FROM knowledge_documents WHERE collection_id = ? ORDER BY created_at, id",
          [String(collection.id)], 512).map(row => this.knowledgeExportDocument(String(row.id), project)),
      })),
      memory: this.knowledgeExportRows(`
        SELECT m.*, a.name AS agent_name, ${REPORT_MEMORY_INFO} FROM memory_entries m
        LEFT JOIN agents a ON a.id = m.agent_id
        WHERE m.project_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${REPORT_MEMORY_VALID}
        ORDER BY m.created_at, m.id
      `, [project, exportedAt], 6).map(row => this.memoryDto(row)),
      retrievals: this.knowledgeExportRows(`
        SELECT id, run_id, stage_id, node_id, query_sha256,
          ${retrievalField("queries_json")}, ${retrievalField("hits_json")}, created_at
        FROM knowledge_retrievals WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1000
      `, [project], 8).map(row => ({
        id: String(row.id),
        runId: String(row.run_id),
        stageId: String(row.stage_id),
        nodeId: String(row.node_id),
        querySha256: String(row.query_sha256),
        queries: parseJson<unknown[]>(row.queries_json ?? this.knowledgeText(String(row.id), "queries_json"), []),
        hits: parseJson<unknown[]>(row.hits_json ?? this.knowledgeText(String(row.id), "hits_json"), []),
        createdAt: String(row.created_at),
      })),
    };
  }

  /** Hold the capacity locks until the lease is recorded. Both stage and
   * embedding workers enter here before counting either kind of assignment. */
  private schedulingNode(nodeId: string): {node: Row; schedulerMode: SchedulerMode} | null {
    const postgres = this.stateStoreDriver === "postgresql";
    const mode = this.db.prepare(`SELECT value FROM settings WHERE key = 'scheduler_mode'
      ${postgres ? "FOR SHARE SKIP LOCKED" : ""}`).get();
    if (postgres && !mode) return null;
    const schedulerMode = (mode?.value ?? "sequential") as SchedulerMode;
    if (postgres && schedulerMode === "sequential" && !this.db.prepare(
      "SELECT key FROM settings WHERE key = 'global_max_concurrency' FOR NO KEY UPDATE SKIP LOCKED").get()) return null;
    const node = this.db.prepare(`SELECT * FROM nodes WHERE id = ?${postgres ? " FOR NO KEY UPDATE SKIP LOCKED" : ""}`)
      .get(nodeId) as Row | undefined;
    if (!node) {
      if (postgres && this.db.prepare("SELECT id FROM nodes WHERE id = ?").get(nodeId)) return null;
      throw new Error("Узел не найден");
    }
    const count = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM stages WHERE node_id = ? AND status = 'running')
      + (SELECT COUNT(*) FROM knowledge_embedding_jobs WHERE node_id = ? AND status = 'running') AS active`).get(nodeId, nodeId)!;
    if (Number(count.active) >= Number(node.max_concurrency)) return null;
    if (schedulerMode === "sequential") {
      const total = this.db.prepare(`SELECT (SELECT COUNT(*) FROM stages WHERE status = 'running')
        + (SELECT COUNT(*) FROM knowledge_embedding_jobs WHERE status = 'running') AS active`).get()!;
      if (Number(total.active) >= Number(this.getSetting("global_max_concurrency") ?? "1")) return null;
    }
    if (schedulerMode === "auto" && !acceptsAutomaticWork(parseJson<WorkerMetrics>(node.metrics_json, {}))) return null;
    return {node, schedulerMode};
  }

  private nextEmbeddingJob(node: Row, models: string[]): Row | null {
    // Bound each poll to the queue observed at its start, including ties.
    const last = this.db.prepare(`SELECT created_at, id FROM knowledge_embedding_jobs
      WHERE status = 'pending' ORDER BY created_at DESC, id DESC LIMIT 1`).get();
    if (!last) return null;
    const base = `
        SELECT j.*, c.name AS collection_name, c.embedding_model,
          d.name AS document_name, p.allowed_regions_json, p.max_running_tasks
        FROM knowledge_embedding_jobs j
        JOIN knowledge_collections c ON c.id = j.collection_id
        JOIN knowledge_documents d ON d.id = j.document_id
        JOIN projects p ON p.id = j.project_id
        WHERE j.status = 'pending' AND j.failures < j.max_failures
          AND (d.original_sha256 IS NULL OR d.extraction_state IN ('scope_recorded', 'accepted_text'))
          AND p.home_region = ? AND p.residency_domain = ?
          AND c.embedding_model IN (${models.map(() => "?").join(",")})
          AND ${PROJECT_HAS_CAPACITY}`;
    const params = [this.region, this.residencyDomain, ...models];
    const sensitive = parseJson<Record<string, string>>(node.labels_json, {}).dataPolicy === "sensitive-v1";
    const eligible = (job: Row) =>
      parseJson<string[]>(job.allowed_regions_json, []).includes(String(node.region))
      && this.workerEligibleForRollout(node, String(job.project_id))
      && (!this.dataPolicies.collectionProtected(String(job.collection_id)) ||
        (sensitive && this.dataPolicies.internal(String(node.id), String(job.embedding_model))));
    const postgres = this.stateStoreDriver === "postgresql";
    const limit = 100;
    let after: string[] = [];
    const unavailableProjects = new Set<string>();
    const lockedProjects = new Set<string>();
    for (;;) {
      // Filter by advertised model before paging. A page of protected or
      // otherwise ineligible collections must not hide later eligible work.
      const page = this.db.prepare(`${base}
        AND (j.created_at, j.id) <= (?, ?)
        ${after.length ? "AND (j.created_at, j.id) > (?, ?)" : ""}
        ORDER BY j.created_at, j.id LIMIT ${limit}`
      ).all(...params, String(last.created_at), String(last.id), ...after) as Row[];
      const denied = new Set<string>();
      for (const job of page) {
        const collection = String(job.collection_id);
        const project = String(job.project_id);
        if (unavailableProjects.has(project) || denied.has(collection)) continue;
        if (!eligible(job)) { denied.add(collection); continue; }
        if (!postgres) return job;
        // Browsing the queue must not lock unrelated projects. Claim one
        // candidate, then recheck quota, rollout and collection protection
        // under the same project lock as protectKnowledgeCollection.
        const id = String(job.id);
        if (!lockedProjects.has(project)) {
          if (!this.db.prepare("SELECT id FROM projects WHERE id = ? FOR UPDATE SKIP LOCKED").get(project)) {
            unavailableProjects.add(project);
            continue;
          }
          lockedProjects.add(project);
        }
        if (!this.db.prepare(`SELECT id FROM knowledge_embedding_jobs WHERE id = ? AND project_id = ?
          AND status = 'pending' FOR UPDATE SKIP LOCKED`).get(id, project)) continue;
        const fresh = this.db.prepare(base + " AND j.id = ?").get(...params, id) as Row | undefined;
        if (fresh && eligible(fresh)) return fresh;
      }
      if (page.length < limit) return null;
      const end = page.at(-1)!;
      after = [String(end.created_at), String(end.id)];
    }
  }

  leaseKnowledgeEmbedding(nodeId: string): KnowledgeEmbeddingLease | null {
    this.cleanupExpiredKnowledgeLeases();
    return this.transaction(() => {
      const slot = this.schedulingNode(nodeId);
      if (!slot) return null;
      const {node} = slot;
      if (String(node.credential_state ?? "active") !== "active" || node.status !== "online") return null;
      if (node.region !== this.region || node.residency_domain !== this.residencyDomain) return null;
      if (node.trust_kind === "hardware_attested") return null;
      if (!this.workerStoredReleaseFresh(node) || !this.workerRuntimeAttestationFresh(node)) return null;
      const embeddingModels = normalizeEmbeddingModels(parseJson<unknown>(node.embedding_models_json, []));
      if (embeddingModels.length === 0) return null;
      const job = this.nextEmbeddingJob(node, embeddingModels);
      if (!job) return null;
      const chunks = this.db.prepare(`
        SELECT id, ordinal, content FROM knowledge_chunks
        WHERE document_id = ? AND embedding_json IS NULL
        ORDER BY ordinal LIMIT ?
      `).all(String(job.document_id), KNOWLEDGE_EMBEDDING_BATCH_SIZE) as Row[];
      if (chunks.length === 0) {
        const timestamp = nowIso();
        this.db.prepare("UPDATE knowledge_embedding_jobs SET status = 'completed', updated_at = ? WHERE id = ?")
          .run(timestamp, String(job.id));
        this.db.prepare("UPDATE knowledge_documents SET status = 'ready', embedded_count = chunk_count, updated_at = ? WHERE id = ?")
          .run(timestamp, String(job.document_id));
        return null;
      }
      const leaseId = randomUUID();
      const timestamp = nowIso();
      const expiresAt = futureIso(this.leaseTtlSeconds);
      const updated = this.db.prepare(`
        UPDATE knowledge_embedding_jobs
        SET status = 'running', node_id = ?, lease_id = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(nodeId, leaseId, expiresAt, timestamp, String(job.id));
      if (updated.changes !== 1) return null;
      this.db.prepare("UPDATE knowledge_documents SET status = 'indexing', error = NULL, updated_at = ? WHERE id = ?")
        .run(timestamp, String(job.document_id));
      this.addEvent(null, null, nodeId, "info", "knowledge.embedding.started", `Локальный узел начал индексацию «${String(job.document_name)}»`, {
        projectId: String(job.project_id),
        collectionId: String(job.collection_id),
        documentId: String(job.document_id),
        embeddingModel: String(job.embedding_model),
        chunks: chunks.length,
      });
      return {
        leaseId,
        expiresAt,
        projectId: String(job.project_id),
        ...(this.dataPolicies.collectionProtected(String(job.collection_id)) ? { dataPolicy: {
          version: 1 as const, endpoint: modelEndpoint(String(node.endpoint)), model: String(job.embedding_model),
        } } : {}),
        collection: {
          id: String(job.collection_id),
          name: String(job.collection_name),
          embeddingModel: String(job.embedding_model),
        },
        document: { id: String(job.document_id), name: String(job.document_name) },
        chunks: chunks.map((chunk) => ({
          id: String(chunk.id),
          ordinal: Number(chunk.ordinal),
          content: String(chunk.content),
        })),
      };
    });
  }

  renewKnowledgeEmbeddingLease(nodeId: string, leaseId: string): boolean {
    return this.renewWorkerLease("knowledge_embedding_jobs", nodeId, leaseId);
  }

  completeKnowledgeEmbedding(
    nodeId: string,
    leaseId: string,
    results: KnowledgeEmbeddingResult[],
  ): { completed: boolean; remainingChunks: number } {
    if (!Array.isArray(results) || results.length < 1 || results.length > KNOWLEDGE_EMBEDDING_BATCH_SIZE) {
      throw new Error(`Нужно вернуть от 1 до ${KNOWLEDGE_EMBEDDING_BATCH_SIZE} embeddings`);
    }
    return this.transaction(() => {
      if (this.stateStoreDriver === "postgresql") {
        // Dimension belongs to the collection, not an individual document job.
        // Lock the parent first (also the order used by cascading deletion).
        // NO KEY UPDATE allows unrelated FK inserts to keep using the parent.
        const collection = this.db.prepare(`
          SELECT c.id FROM knowledge_collections c
          JOIN knowledge_embedding_jobs j ON j.collection_id = c.id
          WHERE j.node_id = ? AND j.lease_id = ? AND j.status = 'running'
          FOR NO KEY UPDATE OF c
        `).get(nodeId, leaseId);
        if (!collection) throw new Error("Активная embedding-аренда не найдена");
      }

      const job = this.db.prepare(`
        SELECT j.*, c.embedding_model, d.name AS document_name
        FROM knowledge_embedding_jobs j
        JOIN knowledge_collections c ON c.id = j.collection_id
        JOIN knowledge_documents d ON d.id = j.document_id
        WHERE j.node_id = ? AND j.lease_id = ? AND j.status = 'running'
        ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF j" : ""}
      `).get(nodeId, leaseId) as Row | undefined;
      const leaseExpiresAt = unexpiredLeaseDeadline(job);
      if (!job || leaseExpiresAt === null) throw new Error("Активная embedding-аренда не найдена");
      if (this.dataPolicies.collectionProtected(String(job.collection_id)) && !this.dataPolicies.internal(nodeId, String(job.embedding_model))) throw new Error("Допуск embedding-модели отозван");
      const expected = this.db.prepare(`
        SELECT id FROM knowledge_chunks
        WHERE document_id = ? AND embedding_json IS NULL
        ORDER BY ordinal LIMIT ?
      `).all(String(job.document_id), KNOWLEDGE_EMBEDDING_BATCH_SIZE) as Row[];
      if (results.length !== expected.length) throw new Error("Worker вернул неполный embedding batch");
      const byId = new Map(results.map((result) => [result.chunkId, normalizeEmbeddingVector(result.embedding)]));
      if (byId.size !== results.length || expected.some((chunk) => !byId.has(String(chunk.id)))) {
        throw new Error("Embedding batch содержит неизвестные или повторяющиеся chunks");
      }
      const existingDimensions = this.db.prepare(`
        SELECT embedding_dimensions FROM knowledge_chunks
        WHERE collection_id = ? AND embedding_dimensions IS NOT NULL LIMIT 1
      `).get(String(job.collection_id)) as Row | undefined;
      let dimensions = existingDimensions ? Number(existingDimensions.embedding_dimensions) : null;
      const timestamp = nowIso();
      const update = this.db.prepare(`
        UPDATE knowledge_chunks SET embedding_model = ?, embedding_json = ?,
          embedding_dimensions = ?, embedded_at = ?
        WHERE id = ? AND document_id = ? AND embedding_json IS NULL
      `);
      for (const chunk of expected) {
        const vector = byId.get(String(chunk.id))!;
        dimensions ??= vector.length;
        if (vector.length !== dimensions) throw new Error("Размерность embeddings в коллекции должна совпадать");
        const updated = update.run(
          String(job.embedding_model),
          JSON.stringify(vector),
          dimensions,
          timestamp,
          String(chunk.id),
          String(job.document_id),
        );
        if (updated.changes !== 1) throw new Error("Chunk уже был проиндексирован другой арендой");
      }
      const remaining = Number((this.db.prepare(`
        SELECT COUNT(*) AS count FROM knowledge_chunks WHERE document_id = ? AND embedding_json IS NULL
      `).get(String(job.document_id)) as Row).count);
      const embedded = Number((this.db.prepare(`
        SELECT COUNT(*) AS count FROM knowledge_chunks WHERE document_id = ? AND embedding_json IS NOT NULL
      `).get(String(job.document_id)) as Row).count);
      this.db.prepare(`
        UPDATE knowledge_documents SET status = ?, embedded_count = ?, error = NULL, updated_at = ? WHERE id = ?
      `).run(remaining === 0 ? "ready" : "indexing", embedded, timestamp, String(job.document_id));
      this.db.prepare(`
        UPDATE knowledge_embedding_jobs SET status = ?, node_id = NULL, lease_id = NULL,
          lease_expires_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?
      `).run(remaining === 0 ? "completed" : "pending", timestamp, String(job.id));
      this.addEvent(null, null, nodeId, "info", remaining === 0 ? "knowledge.document.ready" : "knowledge.embedding.batch.completed", remaining === 0
        ? `Документ «${String(job.document_name)}» готов для retrieval`
        : `Embedding batch документа «${String(job.document_name)}» завершён`, {
        projectId: String(job.project_id),
        collectionId: String(job.collection_id),
        documentId: String(job.document_id),
        embeddedChunks: embedded,
        remainingChunks: remaining,
        dimensions,
      });
      // Index, job, document and event share this rollback boundary.
      if (leaseExpiresAt <= Date.now()) throw new Error("Активная embedding-аренда не найдена");
      return { completed: remaining === 0, remainingChunks: remaining };
    });
  }

  failKnowledgeEmbedding(
    nodeId: string, leaseId: string, errorMessage: string, contextLimit?: "embedding_input",
  ): { retrying: boolean } {
    return this.transaction(() => {
      const job = this.db.prepare(`
        SELECT j.*, d.name AS document_name FROM knowledge_embedding_jobs j
        JOIN knowledge_documents d ON d.id = j.document_id
        WHERE j.node_id = ? AND j.lease_id = ? AND j.status = 'running'
        ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF j" : ""}
      `).get(nodeId, leaseId) as Row | undefined;
      const leaseExpiresAt = unexpiredLeaseDeadline(job);
      if (!job || leaseExpiresAt === null) throw new Error("Активная embedding-аренда не найдена");
      if (contextLimit !== undefined) {
        if (contextLimit !== "embedding_input") throw new Error("Неизвестный лимит индексации");
        errorMessage = contextLimitHints[contextLimit];
      } else if (this.dataPolicies.collectionProtected(String(job.collection_id))) {
        errorMessage = "Ошибка защищённой индексации";
      }
      const failures = Number(job.failures) + 1;
      const retrying = !contextLimit && failures < Number(job.max_failures);
      const timestamp = nowIso();
      this.db.prepare(`
        UPDATE knowledge_embedding_jobs SET status = ?, node_id = NULL, lease_id = NULL,
          lease_expires_at = NULL, failures = ?, last_error = ?, updated_at = ? WHERE id = ?
      `).run(retrying ? "pending" : "failed", failures, errorMessage.slice(0, 4_000), timestamp, String(job.id));
      this.db.prepare(`
        UPDATE knowledge_documents SET status = ?, error = ?, updated_at = ? WHERE id = ?
      `).run(retrying ? "pending" : "failed", errorMessage.slice(0, 4_000), timestamp, String(job.document_id));
      this.addEvent(null, null, nodeId, retrying ? "warn" : "error", retrying ? "knowledge.embedding.retrying" : "knowledge.embedding.failed", `Индексация «${String(job.document_name)}» завершилась ошибкой`, {
        projectId: String(job.project_id),
        collectionId: String(job.collection_id),
        documentId: String(job.document_id),
        failures,
        maxFailures: Number(job.max_failures),
        ...(contextLimit ? { contextLimit } : {}),
        error: errorMessage.slice(0, 1_000),
      });
      if (leaseExpiresAt <= Date.now()) throw new Error("Активная embedding-аренда не найдена");
      return { retrying };
    });
  }

  searchKnowledge(
    nodeId: string,
    leaseId: string,
    request: KnowledgeSearchRequest,
  ): { hits: KnowledgeSearchHit[] } {
    return this.transaction(() => this.searchKnowledgeLocked(nodeId, leaseId, request));
  }

  private searchKnowledgeLocked(nodeId: string, leaseId: string, request: KnowledgeSearchRequest): { hits: KnowledgeSearchHit[] } {
    const stage = this.db.prepare(`
      SELECT s.id, s.run_id, s.agent_id, r.project_id, r.knowledge_collection_ids_json
      FROM stages s JOIN runs r ON r.id = s.run_id
      WHERE s.node_id = ? AND s.lease_id = ? AND s.status = 'running'
        AND s.lease_expires_at > ?
    `).get(nodeId, leaseId, nowIso()) as Row | undefined;
    if (!stage) throw new Error("Активная stage-аренда не найдена");
    const protectedRun = this.dataPolicies.get(String(stage.run_id));
    if (protectedRun) {
      const activity = this.db.prepare("SELECT activity_json FROM stages WHERE id = ?").get(String(stage.id)) as Row;
      if (parseJson<Record<string, unknown>>(activity.activity_json, {}).dataPhase !== "classify") throw new Error("Повторный retrieval после классификации запрещён");
      if (protectedRun.preparedLeaseId === leaseId) throw new Error("Контекст уже подготовлен; нужен новый шаг классификации");
    }
    if (!Array.isArray(request.queries) || request.queries.length < 1 || request.queries.length > 8) {
      throw new Error("Retrieval должен содержать от 1 до 8 embedding queries");
    }
    const project = String(stage.project_id);
    const allowedIds = new Set(normalizeKnowledgeCollectionIds(
      parseJson<unknown>(stage.knowledge_collection_ids_json, []),
    ));
    const bestByChunk = new Map<string, Omit<KnowledgeSearchHit, "marker">>();
    // Only the process snapshot can select this mode. Never use selectors
    // from the worker, ordinary free text or the latest editable process.
    const process = this.db.prepare(`SELECT r.input, pi.graph_json FROM runs r
      JOIN process_instances pi ON pi.run_id = r.id WHERE r.id = ? AND r.project_id = ?`)
      .get(String(stage.run_id), project) as Row | undefined;
    const contract = process && (JSON.parse(String(process.graph_json)) as ProcessGraph).nodes.find(node => node.type === "start")?.config.inputContract;
    const table = tableSearchInput(contract, String(process?.input ?? ""));
    const tableChunks = new Set<string>();
    const coveredDocuments = new Set<string>();
    const storedQueries: Array<Record<string, unknown>> = [];
    for (const rawQuery of request.queries) {
      if (!rawQuery || typeof rawQuery !== "object") throw new Error("Некорректный retrieval query");
      const embeddingModel = typeof rawQuery.embeddingModel === "string" ? rawQuery.embeddingModel.trim() : "";
      if (!embeddingModel || embeddingModel.length > 200) throw new Error("Embedding-модель retrieval обязательна");
      const collectionIds = normalizeKnowledgeCollectionIds(rawQuery.collectionIds);
      if (collectionIds.length === 0 || collectionIds.some((id) => !allowedIds.has(id))) {
        throw new Error("Retrieval запросил коллекцию вне snapshot запуска");
      }
      if (collectionIds.some(id => this.dataPolicies.collectionProtected(id)) && !this.dataPolicies.internal(nodeId, embeddingModel)) throw new Error("Защищённый retrieval требует внутреннего embedding-допуска");
      const vector = normalizeEmbeddingVector(rawQuery.vector);
      const topK = clampInteger(rawQuery.topK, 1, 20, 6);
      const placeholders = collectionIds.map(() => "?").join(",");
      // A model/dimension mismatch is a broken retrieval request, not a valid
      // search with no relevant documents. Validate every selected collection
      // before the candidate limit/topK can hide an incompatible index.
      const collections = this.db.prepare(`
        SELECT id, embedding_model FROM knowledge_collections
        WHERE project_id = ? AND id IN (${placeholders})
      `).all(project, ...collectionIds) as Row[];
      if (collections.length !== collectionIds.length || collections.some((collection) => collection.embedding_model !== embeddingModel)) {
        throw new Error("Embedding-модель retrieval не совпадает с выбранной коллекцией");
      }
      const indexedDimensions = this.db.prepare(`
        SELECT DISTINCT ch.embedding_model, ch.embedding_dimensions
        FROM knowledge_chunks ch JOIN knowledge_documents d ON d.id = ch.document_id
        WHERE ch.collection_id IN (${placeholders}) AND ch.embedding_json IS NOT NULL AND d.status = 'ready'
          AND (d.original_sha256 IS NULL OR d.extraction_state IN ('scope_recorded', 'accepted_text'))
      `).all(...collectionIds) as Row[];
      for (const indexed of indexedDimensions) {
        const dimensions = Number(indexed.embedding_dimensions);
        if (indexed.embedding_model !== embeddingModel || !Number.isInteger(dimensions)
          || dimensions < 1) throw new Error("Индекс embeddings содержит некорректные метаданные");
        if (dimensions !== vector.length) throw new Error("Размерность retrieval не совпадает с индексом коллекции");
      }
      const statement = this.db.prepare(`
        SELECT ch.*, d.name AS document_name, d.source_uri, d.content_sha256 AS document_sha256, d.original_sha256,
          c.name AS collection_name, c.embedding_model, d.media_type AS document_media_type
        FROM knowledge_chunks ch
        JOIN knowledge_documents d ON d.id = ch.document_id
        JOIN knowledge_collections c ON c.id = ch.collection_id
        WHERE c.project_id = ? AND c.id IN (${placeholders})
          AND c.embedding_model = ? AND ch.embedding_model = ? AND ch.embedding_json IS NOT NULL AND d.status = 'ready'
          AND (d.original_sha256 IS NULL OR d.extraction_state IN ('scope_recorded', 'accepted_text'))
        ORDER BY ch.embedded_at DESC
        LIMIT ?
      `);
      const params = [project, ...collectionIds, embeddingModel, embeddingModel, this.knowledgeSearchMaxCandidates + 1];
      // Both paths validate every candidate and retain the same float64 topK.
      // PostgreSQL keeps vectors beside its cursor, crossing the bridge once
      // with selected metadata only. SQLite consumes its native iterator here.
      const ranking = { vector, topK, maxCandidates: this.knowledgeSearchMaxCandidates, ...(table ? { table } : {}) };
      const ranked = statement.rankKnowledgeCandidates
        ? statement.rankKnowledgeCandidates(ranking, ...params)
        : rankKnowledgeCandidates(statement.iterate(...params), ranking);
      // Repeated queries can choose different overlapping chunks for the
      // same cells. Keep whole sets under the run-wide 20-hit limit.
      const chosen = ranked.filter(hit => hit.tableCell);
      const tableDocument = chosen[0]?.candidate.document_id;
      if (typeof tableDocument === "string" && !coveredDocuments.has(tableDocument) && tableChunks.size + chosen.length <= 20) {
        coveredDocuments.add(tableDocument);
        for (const hit of chosen) tableChunks.add(String(hit.candidate.id));
      }
      for (const { candidate, score } of ranked) {
        // Fetch small coverage metadata only for selected binary-file hits; never
        // send original_base64 or full document text through the ranking bridge.
        let extraction: KnowledgeExtractionProvenance | undefined;
        if (candidate.original_sha256) {
          const coverage = this.db.prepare(`SELECT d.id, d.content_sha256, d.original_sha256, d.extraction_state,
            d.extraction_report_json, d.extraction_review_json, d.extraction_revision
            FROM knowledge_documents d JOIN knowledge_collections c ON c.id = d.collection_id WHERE d.id = ? AND c.project_id = ?`)
            .get(String(candidate.document_id), project) as Row | undefined;
          if (!coverage) throw new Error("Источник изменился во время поиска");
          extraction = this.knowledgeExtractionProvenance(coverage);
        }
        const hit: Omit<KnowledgeSearchHit, "marker"> = {
          score,
          content: String(candidate.content),
          provenance: {
            projectId: project,
            collectionId: String(candidate.collection_id),
            collectionName: String(candidate.collection_name),
            documentId: String(candidate.document_id),
            documentName: String(candidate.document_name),
            sourceUri: typeof candidate.source_uri === "string" && candidate.source_uri ? candidate.source_uri : null,
            documentSha256: String(candidate.document_sha256),
            chunkId: String(candidate.id),
            chunkOrdinal: Number(candidate.ordinal),
            charStart: Number(candidate.char_start),
            charEnd: Number(candidate.char_end),
            chunkSha256: String(candidate.content_sha256),
            pageNumber: candidate.page_number === null ? null : Number(candidate.page_number),
            originalSha256: typeof candidate.original_sha256 === "string" ? candidate.original_sha256 : null,
            ...(extraction ? { extraction } : {}),
          },
        };
        const current = bestByChunk.get(hit.provenance.chunkId);
        if (!current || hit.score > current.score) bestByChunk.set(hit.provenance.chunkId, hit);
      }
      storedQueries.push({
        embeddingModel,
        collectionIds,
        topK,
        candidateLimit: this.knowledgeSearchMaxCandidates,
        ...(table ? { tableChunks: chosen.map(hit => hit.candidate.id) } : {}),
        dimensions: vector.length,
        vectorSha256: sha256Text(JSON.stringify(vector)),
      });
    }
    // Rank without PostgreSQL row locks so renewal/cancellation can proceed.
    // Fence the writes with a fresh lease, then lock run for marker allocation.
    // Stage-before-run matches lease completion and ordinary run cancellation.
    const currentStage = this.db.prepare(`
      SELECT id, run_id, agent_id, attempt, lease_expires_at FROM stages
      WHERE node_id = ? AND lease_id = ? AND status = 'running' AND lease_expires_at > ?
      ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE" : ""}
    `).get(nodeId, leaseId, nowIso()) as Row | undefined;
    if (!currentStage || currentStage.id !== stage.id || currentStage.run_id !== stage.run_id || currentStage.agent_id !== stage.agent_id) {
      throw new Error("Активная stage-аренда не найдена");
    }
    if (this.stateStoreDriver === "postgresql") {
      // Preparation locks this same stage. Do not append a late search after it commits.
      if (protectedRun && this.dataPolicies.get(String(stage.run_id))?.preparedLeaseId === leaseId) {
        throw new Error("Контекст уже подготовлен; нужен новый шаг классификации");
      }
      const currentRun = this.db.prepare("SELECT project_id, knowledge_collection_ids_json FROM runs WHERE id = ? FOR UPDATE")
        .get(String(stage.run_id)) as Row | undefined;
      if (!currentRun || currentRun.project_id !== stage.project_id || currentRun.knowledge_collection_ids_json !== stage.knowledge_collection_ids_json) {
        throw new Error("Контекст knowledge retrieval изменился во время поиска");
      }
    }
    const leaseExpiresAt = Date.parse(String(currentStage.lease_expires_at));
    if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Date.now()) throw new Error("Активная stage-аренда не найдена");
    const previousSources = this.getRunKnowledgeSources(String(stage.run_id), project) ?? [];
    const lastMarker = previousSources.reduce((max, source) => Math.max(max, /^K\d+$/.test(source.marker) ? Number(source.marker.slice(1)) : 0), 0);
    const hits = [...bestByChunk.values()]
      .sort((left, right) => Number(tableChunks.has(right.provenance.chunkId)) - Number(tableChunks.has(left.provenance.chunkId))
        || right.score - left.score)
      .slice(0, 20)
      // Round only the response: rounding before topK can make nearby vectors
      // tie with an exact match and let ingestion order decide the winner.
      .map((hit, index): KnowledgeSearchHit => ({ marker: `K${lastMarker + index + 1}`, ...hit,
        score: Math.round(hit.score * 1_000_000) / 1_000_000 }));
    const retrievalId = randomUUID();
    const stageAttempt = Number(currentStage.attempt);
    const storedHits = hits.map((hit) => ({
      stageAttempt, marker: hit.marker,
      score: hit.score,
      excerpt: hit.content.slice(0, 280),
      content: hit.content,
      provenance: hit.provenance,
    }));
    // Empty results also need an attempt binding for protected context preparation.
    const delivered = new Set(hits.map(hit => hit.provenance.chunkId));
    const queriesForAttempt = storedQueries.map(query => ({
      ...query, stageAttempt,
      ...(Array.isArray(query.tableChunks) ? { tableChunks: query.tableChunks.filter(id => delivered.has(id)) } : {}),
    }));
    const querySha256 = sha256Text(JSON.stringify(queriesForAttempt));
    this.db.prepare(`
      INSERT INTO knowledge_retrievals(
        id, project_id, run_id, stage_id, node_id, query_sha256,
        queries_json, hits_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      retrievalId,
      project,
      String(stage.run_id),
      String(stage.id),
      nodeId,
      querySha256,
      JSON.stringify(queriesForAttempt),
      JSON.stringify(storedHits),
      nowIso(),
    );
    this.addEvent(String(stage.run_id), String(stage.id), nodeId, "info", "knowledge.retrieved", `Local RAG выбрал ${hits.length} фрагмент(а) с provenance`, {
      kind: "knowledge",
      retrievalId,
      stageAttempt,
      querySha256,
      queries: queriesForAttempt,
      hits: storedHits,
    });
    // Row locks keep the lease identity stable, but time can pass while either
    // INSERT waits. Recheck after the final write so expiry rolls back both the
    // retrieval and its event before this transaction can request COMMIT.
    if (leaseExpiresAt <= Date.now()) throw new Error("Активная stage-аренда не найдена");
    return { hits };
  }

  getRunKnowledgeSources(runId: string, projectId = "default"): KnowledgeSource[] | null {
    if (!this.db.prepare("SELECT id FROM runs WHERE id = ? AND project_id = ?").get(runId, projectId)) return null;
    const rows = this.db.prepare(`SELECT id, stage_id, hits_json, created_at FROM knowledge_retrievals
      WHERE run_id = ? AND project_id = ? ORDER BY created_at, id`).all(runId, projectId) as Row[];
    return rows.flatMap((row) => parseJson<KnowledgeSource[]>(row.hits_json, []).map((hit) => ({
      ...hit, retrievalId: String(row.id), stageId: String(row.stage_id), createdAt: String(row.created_at),
      provenance: { ...hit.provenance, projectId },
    })));
  }

  private requireKnowledgeCollectionIds(projectId: string, value: unknown): string[] {
    const ids = normalizeKnowledgeCollectionIds(value);
    if (ids.length === 0) return ids;
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(`
      SELECT id FROM knowledge_collections WHERE project_id = ? AND id IN (${placeholders})
    `).all(projectId, ...ids) as Row[];
    if (rows.length !== ids.length) throw new Error("Запуск содержит неизвестную knowledge collection");
    return ids;
  }

  private knowledgeCollectionUsedByActiveRun(projectId: string, collectionId: string): boolean {
    const rows = this.db.prepare(`
      SELECT knowledge_collection_ids_json FROM runs
      WHERE project_id = ? AND status IN ('queued', 'running', 'waiting_approval', 'waiting_external', 'compensating')
    `).all(projectId) as Row[];
    return rows.some((row) => normalizeKnowledgeCollectionIds(
      parseJson<unknown>(row.knowledge_collection_ids_json, []),
    ).includes(collectionId));
  }

  private leaseKnowledgeContext(
    projectId: string,
    agentId: string,
    rawCollectionIds: unknown,
    reportRunId: string | null,
  ): LeasePayload["knowledge"] {
    const requestedIds = normalizeKnowledgeCollectionIds(rawCollectionIds);
    const collections = requestedIds.length === 0 ? [] : this.db.prepare(`
      SELECT id, embedding_model, top_k FROM knowledge_collections
      WHERE project_id = ? AND id IN (${requestedIds.map(() => "?").join(",")})
      ORDER BY created_at
    `).all(projectId, ...requestedIds) as Row[];
    const groupsByModel = new Map<string, { embeddingModel: string; collectionIds: string[]; topK: number }>();
    for (const collection of collections) {
      const model = String(collection.embedding_model);
      const group = groupsByModel.get(model) ?? { embeddingModel: model, collectionIds: [], topK: 1 };
      group.collectionIds.push(String(collection.id));
      group.topK = Math.min(20, group.topK + Number(collection.top_k) - (group.collectionIds.length === 1 ? 1 : 0));
      groupsByModel.set(model, group);
    }
    this.cleanupExpiredMemory();
    const memoryRows = this.db.prepare(`
      SELECT m.* FROM memory_entries m
      WHERE m.project_id = ? AND (m.agent_id IS NULL OR m.agent_id = ?)
        AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${REPORT_MEMORY_VALID}
        AND (m.id NOT LIKE 'rf-%' OR EXISTS (
          SELECT 1 FROM report_memory_sources s JOIN process_instances pi
            ON pi.process_id=s.process_id AND pi.process_version=s.process_version
          WHERE s.memory_id=m.id AND s.project_id=m.project_id AND pi.run_id=?))
      ORDER BY CASE m.kind WHEN 'episodic' THEN 0 ELSE 1 END, m.created_at DESC, m.id
      LIMIT 41
    `).all(projectId, agentId, nowIso(), reportRunId) as Row[];
    let memoryCharacters = 0;
    const memory = memoryRows.slice(0, 40).flatMap((row) => {
      const content = String(row.content);
      if (memoryCharacters + content.length > 20_000) return [];
      memoryCharacters += content.length;
      return [{
        id: String(row.id),
        kind: String(row.kind) as "working" | "episodic",
        content,
        agentId: typeof row.agent_id === "string" ? row.agent_id : null,
        expiresAt: typeof row.expires_at === "string" ? row.expires_at : null,
        createdAt: String(row.created_at),
      }];
    });
    return { groups: [...groupsByModel.values()], memory, ...(memory.length < memoryRows.length ? { memoryLimited: true } : {}) };
  }

  private cleanupExpiredKnowledgeLeases(): void {
    // Leave in-flight ownership changes to finish; claim them on a later tick.
    this.transaction(() => {
      const expired = this.db.prepare(`
        SELECT * FROM knowledge_embedding_jobs
        WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
        ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE SKIP LOCKED" : ""}
      `).all(nowIso()) as Row[];
      if (expired.length === 0) return;
      const timestamp = nowIso();
      for (const job of expired) {
        const failures = Number(job.failures) + 1;
        const retrying = failures < Number(job.max_failures);
        this.db.prepare(`
          UPDATE knowledge_embedding_jobs SET status = ?, node_id = NULL, lease_id = NULL,
            lease_expires_at = NULL, failures = ?, last_error = 'Embedding lease expired', updated_at = ?
          WHERE id = ? AND status = 'running'
        `).run(retrying ? "pending" : "failed", failures, timestamp, String(job.id));
        this.db.prepare(`
          UPDATE knowledge_documents SET status = ?, error = 'Embedding lease expired', updated_at = ? WHERE id = ?
        `).run(retrying ? "pending" : "failed", timestamp, String(job.document_id));
      }
    });
  }

  private cleanupExpiredMemory(): void {
    this.db.prepare("DELETE FROM memory_entries WHERE expires_at IS NOT NULL AND expires_at <= ?").run(nowIso());
  }

  private cleanupEdgeEnrollmentChallenges(): void {
    const retentionCutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    this.db.prepare("DELETE FROM edge_enrollment_challenges WHERE expires_at < ?").run(retentionCutoff);
  }

  private knowledgeExtractionDto(row: Row) {
    const report = parseJson<KnowledgeExtractionReport | null>(row.extraction_report_json, null);
    const reportSha256 = report ? extractionReportSha256(report) : null;
    const review = parseJson<KnowledgeExtractionReview | null>(row.extraction_review_json, null);
    const validReview = review && review.originalSha256 === row.original_sha256 && review.contentSha256 === row.content_sha256
      && review.reportSha256 === reportSha256 && review.extractionRevision === row.extraction_revision && review.documentId === row.id ? review : null;
    return { state: String(row.extraction_state ?? "legacy_unknown"), revision: typeof row.extraction_revision === "string" ? row.extraction_revision : null,
      report, reportSha256, review: validReview };
  }

  private knowledgeExtractionProvenance(row: Row) {
    const result = this.knowledgeExtractionDto(row);
    if (!result.report || !result.revision || !result.reportSha256 || (result.report.reviewRequired && !result.review)) throw new Error("Разбор источника не подтверждён. Проверьте оригинал и текущий извлечённый текст.");
    return { profile: result.report.profile, reportSha256: result.reportSha256, extractionRevision: result.revision,
      reviewSha256: result.review ? sha256Text(JSON.stringify(result.review)) : null, decision: result.review?.decision ?? null,
      emptyPageCount: result.report.totalPages === null ? null : result.report.emptyPages.length,
      omittedPartsCount: result.report.profile === "docx-main-document.v1" ? result.report.omittedParts.length : null,
      features: result.report.features, fidelity: result.report.fidelity };
  }

  private knowledgeExtractionFingerprint(row: Row) {
    const result = this.knowledgeExtractionDto(row);
    return { state: result.state, revision: result.revision, reportSha256: result.reportSha256,
      reviewSha256: result.review ? sha256Text(JSON.stringify(result.review)) : null };
  }

  private knowledgeDocumentDto(row: Row): Record<string, unknown> {
    return {
      publication: this.dataPolicies.publicationFor(row),
      id: String(row.id),
      collectionId: String(row.collection_id),
      collectionName: typeof row.collection_name === "string" ? row.collection_name : null,
      embeddingModel: typeof row.embedding_model === "string" ? row.embedding_model : null,
      name: String(row.name),
      sourceUri: typeof row.source_uri === "string" && row.source_uri ? row.source_uri : null,
      mediaType: String(row.media_type),
      contentSha256: String(row.content_sha256),
      status: String(row.status),
      extraction: this.knowledgeExtractionDto(row),
      originalSha256: typeof row.original_sha256 === "string" ? row.original_sha256 : null,
      hasOriginal: typeof row.original_sha256 === "string",
      pageCount: parseJson<KnowledgePageLocation[]>(row.pages_json, []).length,
      parseError: typeof row.parse_error === "string" ? row.parse_error : null,
      error: typeof row.error === "string" ? row.error : null,
      chunkCount: Number(row.chunk_count),
      embeddedCount: Number(row.embedded_count),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private memoryDto(row: Row): Record<string, unknown> {
    return {
      id: String(row.id),
      kind: String(row.kind),
      content: String(row.content),
      contentSha256: String(row.content_sha256),
      agentId: typeof row.agent_id === "string" ? row.agent_id : null,
      agentName: typeof row.agent_name === "string" ? row.agent_name : null,
      expiresAt: typeof row.expires_at === "string" ? row.expires_at : null,
      explicitlySaved: Number(row.explicitly_saved) === 1,
      ...(row.report_provenance ? { provenance: parseJson(row.report_provenance, null) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listProcesses(projectId = "default"): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    const rows = this.db
      .prepare(`
        SELECT
          p.*,
          (SELECT COUNT(*) FROM process_instances pi WHERE pi.process_id = p.id) AS total_instances,
          (SELECT COUNT(*) FROM process_instances pi
            WHERE pi.process_id = p.id AND pi.status IN ('queued', 'running', 'waiting_approval', 'waiting_external', 'compensating')) AS active_instances,
          (SELECT MAX(pi.created_at) FROM process_instances pi WHERE pi.process_id = p.id) AS last_started_at
        FROM processes p
        WHERE p.project_id = ?
        ORDER BY p.updated_at DESC, p.name COLLATE NOCASE ASC
      `)
      .all(project) as Row[];
    return rows.map((row) => this.processDto(row));
  }

  getProcess(processId: string, projectId = "default"): Record<string, unknown> | null {
    const project = normalizeProjectId(projectId);
    const row = this.db
      .prepare(`
        SELECT
          p.*,
          (SELECT COUNT(*) FROM process_instances pi WHERE pi.process_id = p.id) AS total_instances,
          (SELECT COUNT(*) FROM process_instances pi
            WHERE pi.process_id = p.id AND pi.status IN ('queued', 'running', 'waiting_approval', 'waiting_external', 'compensating')) AS active_instances,
          (SELECT MAX(pi.created_at) FROM process_instances pi WHERE pi.process_id = p.id) AS last_started_at
        FROM processes p
        WHERE p.id = ? AND p.project_id = ?
      `)
      .get(processId, project) as Row | undefined;
    return row ? this.processDto(row) : null;
  }

  createProcess(input: CreateProcessInput, projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const identity = normalizeProcessIdentity(input.name, input.description);
    const duplicate = this.db
      .prepare("SELECT id FROM processes WHERE name = ? COLLATE NOCASE AND project_id = ?")
      .get(identity.name, project) as Row | undefined;
    if (duplicate) throw new Error("Процесс с таким названием уже существует");
    let sourceGraph = input.graph;
    const fromCatalog = input.catalogTemplateId !== undefined;
    if (fromCatalog && (input.graph !== undefined || input.templateId !== undefined)) {
      throw new Error("Выберите один источник: граф, шаблон проекта или шаблон каталога");
    }
    if (!fromCatalog && (input.catalogTemplateVersion !== undefined || input.templateBindings !== undefined)) {
      throw new Error("Версия и назначения агентов требуют шаблон каталога");
    }
    const catalog = fromCatalog ? instantiateCatalogTemplate(
      input.catalogTemplateId, input.catalogTemplateVersion, input.templateBindings, this.knownAgentIds(project),
    ) : null;
    if (catalog) sourceGraph = catalog.graph;
    if (!sourceGraph && input.templateId) {
      const template = this.db.prepare(`
        SELECT * FROM processes WHERE id = ? AND project_id = ? AND is_template = 1
      `).get(input.templateId, project) as Row | undefined;
      if (!template) throw new Error("Шаблон процесса не найден");
      if (Number(template.published_version) > 0) {
        const version = this.db.prepare(`
          SELECT graph_json FROM process_versions WHERE process_id = ? AND version = ?
        `).get(input.templateId, Number(template.published_version)) as Row | undefined;
        sourceGraph = parseJson<ProcessGraph>(version?.graph_json, { nodes: [], edges: [] });
      } else {
        sourceGraph = parseJson<ProcessGraph>(template.draft_graph_json, { nodes: [], edges: [] });
      }
    }
    // Catalog copies may have unassigned roles. Publishing still uses strict validation.
    const graph = (catalog || (!input.graph && input.templateId) ? normalizeProcessDraftGraph : normalizeProcessGraph)(
      sourceGraph ?? defaultProcessGraph(), this.knownAgentIds(project),
    );
    const processId = randomUUID();
    const timestamp = nowIso();
    this.db
      .prepare(`
        INSERT INTO processes(
          id, name, description, is_template, status, draft_graph_json, published_version,
          has_unpublished_changes, project_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'draft', ?, 0, 1, ?, ?, ?)
      `)
      .run(processId, identity.name, identity.description, input.isTemplate === true ? 1 : 0, JSON.stringify(graph), project, timestamp, timestamp);
    this.addEvent(null, null, null, "info", "process.created", `Создан процесс «${identity.name}»`, {
      processId,
      templateId: input.templateId ?? null,
      catalogTemplateId: catalog?.template.id ?? null,
      catalogTemplateVersion: catalog?.template.version ?? null,
      categoryId: catalog?.template.categoryId ?? null,
      isTemplate: input.isTemplate === true,
    });
    return this.getProcess(processId, project)!;
  }

  private lockProcessDraft(processId: string, project: string, expected?: string): Row | undefined {
    const lock = this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : "";
    const row = this.db.prepare(`SELECT * FROM processes WHERE id = ? AND project_id = ?${lock}`)
      .get(processId, project) as Row | undefined;
    if (row && expected !== undefined) {
      if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) throw new Error("Некорректная ревизия черновика");
      if (processDraftRevision(row) !== expected) throw new ProcessDraftConflict("Черновик изменён в другой сессии. Загрузите свежую версию.");
    }
    return row;
  }

  updateProcess(processId: string, input: UpdateProcessInput, projectId = "default"): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      const existing = this.lockProcessDraft(processId, project, input.expectedDraftRevision);
      if (!existing) return null;
      const identity = normalizeProcessIdentity(input.name, input.description);
      const duplicate = this.db
        .prepare("SELECT id FROM processes WHERE name = ? COLLATE NOCASE AND id <> ? AND project_id = ?")
        .get(identity.name, processId, project) as Row | undefined;
      if (duplicate) throw new Error("Процесс с таким названием уже существует");
      const graph = normalizeProcessDraftGraph(input.graph, this.knownAgentIds(project));
      if (parseJson<ProcessGraph>(existing.draft_graph_json, { nodes: [], edges: [] }).dataPolicy && !graph.dataPolicy) throw new Error("Нельзя удалить политику данных из защищённого процесса");
      const timestamp = nowIso();
      this.db
        .prepare(`
          UPDATE processes
          SET name = ?, description = ?, is_template = ?, draft_graph_json = ?,
              has_unpublished_changes = 1, updated_at = ?
          WHERE id = ?
        `)
        .run(
          identity.name,
          identity.description,
          input.isTemplate === undefined ? Number(existing.is_template) : input.isTemplate === true ? 1 : 0,
          JSON.stringify(graph),
          timestamp,
          processId,
        );
      this.addEvent(null, null, null, "info", "process.updated", `Сохранён черновик процесса «${identity.name}»`, {
        processId,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
      });
      return this.getProcess(processId, project)!;
    });
  }

  publishProcess(processId: string, projectId = "default", expectedDraftRevision?: string): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      const process = this.lockProcessDraft(processId, project, expectedDraftRevision);
      if (!process) return null;
      if (Number(process.published_version) > 0 && Number(process.has_unpublished_changes) === 0) {
        return this.getProcess(processId, project)!;
      }
      let graph = normalizeProcessGraph(process.draft_graph_json
        ? parseJson<ProcessGraph>(process.draft_graph_json, defaultProcessGraph())
        : defaultProcessGraph(), this.knownAgentIds(project));
      const knownCredentials = new Set(this.listCredentials(project)
        .filter((credential) => (credential.scope as CredentialScope).kind === "project")
        .map((credential) => String(credential.id)));
      const missingCredential = graph.nodes.find((node) => node.config.credentialId && !knownCredentials.has(node.config.credentialId));
      if (missingCredential) throw new Error(`Шаг ${missingCredential.name}: credentials не найдены`);
      const missingCompensationCredential = graph.nodes.find((node) =>
        node.config.compensation?.credentialId && !knownCredentials.has(node.config.compensation.credentialId)
      );
      if (missingCompensationCredential) throw new Error(`Шаг ${missingCompensationCredential.name}: compensation credentials не найдены`);
      graph = this.pinSubprocessVersions(processId, graph, project);
      const version = Number(process.published_version) + 1;
      const timestamp = nowIso();
      this.db
        .prepare(`
          INSERT INTO process_versions(process_id, version, name, description, graph_json, published_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(processId, version, String(process.name), String(process.description), JSON.stringify(graph), timestamp);
      this.db
        .prepare(`
          UPDATE processes
          SET status = 'published', published_version = ?, has_unpublished_changes = 0,
              published_at = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(version, timestamp, timestamp, processId);
      this.addEvent(null, null, null, "info", "process.published", `Опубликован процесс «${String(process.name)}» v${version}`, {
        processId,
        version,
      });
      return this.getProcess(processId, project)!;
    });
  }

  getProcessVersion(
    processId: string,
    version: number | "draft",
    projectId = "default",
  ): Record<string, unknown> | null {
    const project = normalizeProjectId(projectId);
    const process = this.db.prepare("SELECT * FROM processes WHERE id = ? AND project_id = ?")
      .get(processId, project) as Row | undefined;
    if (!process) return null;
    if (version === "draft") {
      return {
        processId,
        version,
        name: process.name,
        description: process.description,
        graph: parseJson<ProcessGraph>(process.draft_graph_json, { nodes: [], edges: [] }),
        publishedAt: null,
      };
    }
    const row = this.db.prepare(`
      SELECT * FROM process_versions WHERE process_id = ? AND version = ?
    `).get(processId, version) as Row | undefined;
    if (!row) return null;
    return {
      processId,
      version,
      name: row.name,
      description: row.description,
      graph: parseJson<ProcessGraph>(row.graph_json, { nodes: [], edges: [] }),
      publishedAt: row.published_at,
    };
  }

  diffProcessVersions(
    processId: string,
    from: number | "draft",
    to: number | "draft",
    projectId = "default",
  ): ProcessVersionDiff | null {
    const before = this.getProcessVersion(processId, from, projectId);
    const after = this.getProcessVersion(processId, to, projectId);
    if (!before || !after) return null;
    return diffProcessDocuments({
      processId,
      from,
      to,
      before: {
        name: String(before.name),
        description: String(before.description),
        graph: before.graph as ProcessGraph,
      },
      after: {
        name: String(after.name),
        description: String(after.description),
        graph: after.graph as ProcessGraph,
      },
    });
  }

  exportProcessBpmn(
    processId: string,
    version: number | "draft",
    projectId = "default",
  ): string | null {
    const document = this.getProcessVersion(processId, version, projectId);
    if (!document) return null;
    return serializeProcessBpmn({
      processId,
      version,
      name: String(document.name),
      graph: document.graph as ProcessGraph,
    });
  }

  importProcessBpmn(
    xml: string,
    overrides: { name?: string; description?: string; isTemplate?: boolean } = {},
    projectId = "default",
  ): Record<string, unknown> {
    const parsed = parseProcessBpmn(xml);
    return this.createProcess({
      name: overrides.name?.trim() || parsed.name,
      description: overrides.description ?? "Импортировано из BPMN 2.0",
      graph: parsed.graph,
      isTemplate: overrides.isTemplate === true,
    }, projectId);
  }

  listProcessWebhooks(processId: string, projectId = "default"): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    return (this.db.prepare(`
      SELECT id, process_id, name, kind, signal_name, default_input, enabled,
             created_at, updated_at, last_used_at
      FROM process_webhooks
      WHERE process_id = ? AND project_id = ?
      ORDER BY created_at DESC
    `).all(processId, project) as Row[]).map((row) => ({
      id: row.id,
      processId: row.process_id,
      name: row.name,
      kind: row.kind,
      signalName: row.signal_name,
      defaultInput: row.default_input,
      enabled: Number(row.enabled) === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastUsedAt: row.last_used_at,
    }));
  }

  createProcessWebhook(
    processId: string,
    input: CreateProcessWebhookInput,
    projectId = "default",
  ): Record<string, unknown> {
    const project = this.requireProject(projectId);
    const process = this.db.prepare(`SELECT id, published_version FROM processes WHERE id = ? AND project_id = ?`)
      .get(processId, project) as Row | undefined;
    if (!process) throw new Error("Процесс не найден");
    if (Number(process.published_version) < 1) throw new Error("Для webhook сначала опубликуйте процесс");
    const name = requiredAgentText(input.name, "Название webhook", 100);
    if (input.kind !== "start" && input.kind !== "signal") throw new Error("Неизвестный тип webhook");
    const signalName = input.kind === "signal" ? requiredAgentText(input.signalName, "Signal name", 128) : "";
    if (signalName && !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(signalName)) throw new Error("Signal name задан некорректно");
    if (input.kind === "signal") {
      const version = this.db.prepare(`
        SELECT graph_json FROM process_versions WHERE process_id = ? AND version = ?
      `).get(processId, Number(process.published_version)) as Row | undefined;
      const graph = parseJson<ProcessGraph>(version?.graph_json, { nodes: [], edges: [] });
      if (!graph.nodes.some((node) => node.type === "signal" && node.config.signalName === signalName)) {
        throw new Error(`В опубликованной версии нет signal node «${signalName}»`);
      }
    }
    const defaultInput = optionalText(input.defaultInput, "Webhook input", 100_000);
    const token = createToken();
    const id = randomUUID();
    const timestamp = nowIso();
    this.db.prepare(`
      INSERT INTO process_webhooks(
        id, process_id, project_id, name, kind, signal_name, default_input,
        token_hash, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, processId, project, name, input.kind, signalName || null, defaultInput, hashToken(token), timestamp, timestamp);
    this.addEvent(null, null, null, "info", "process.webhook.created", `Создан webhook «${name}»`, {
      processId,
      webhookId: id,
      kind: input.kind,
      signalName: signalName || null,
    });
    return { ...this.listProcessWebhooks(processId, project).find((item) => item.id === id)!, token };
  }

  rotateProcessWebhook(webhookId: string, projectId = "default"): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const row = this.db.prepare(`SELECT * FROM process_webhooks WHERE id = ? AND project_id = ?`)
      .get(webhookId, project) as Row | undefined;
    if (!row) return null;
    const token = createToken();
    const timestamp = nowIso();
    this.db.prepare(`UPDATE process_webhooks SET token_hash = ?, updated_at = ? WHERE id = ?`)
      .run(hashToken(token), timestamp, webhookId);
    this.addEvent(null, null, null, "warn", "process.webhook.rotated", `Ротирован webhook «${String(row.name)}»`, {
      processId: row.process_id,
      webhookId,
    });
    return { ...this.listProcessWebhooks(String(row.process_id), project).find((item) => item.id === webhookId)!, token };
  }

  deleteProcessWebhook(webhookId: string, projectId = "default"): boolean {
    const project = this.requireProject(projectId);
    const row = this.db.prepare(`SELECT process_id, name FROM process_webhooks WHERE id = ? AND project_id = ?`)
      .get(webhookId, project) as Row | undefined;
    if (!row) return false;
    this.db.prepare(`DELETE FROM process_webhooks WHERE id = ?`).run(webhookId);
    this.addEvent(null, null, null, "warn", "process.webhook.deleted", `Удалён webhook «${String(row.name)}»`, {
      processId: row.process_id,
      webhookId,
    });
    return true;
  }

  listWebhookTargets(projectId = "default"): Array<{id: string; name: string}> {
    // Webhook names are unique within a project. The run viewer does not
    // need default input, tokens or the full process definitions.
    return this.db.prepare("SELECT id, name FROM process_webhooks WHERE project_id = ? ORDER BY name, id")
      .all(normalizeProjectId(projectId)).map(row => ({id: String(row.id), name: String(row.name)}));
  }

  getProcessWebhookReceipt(webhookId: string, key: string, projectId = "default"): ProcessWebhookReceipt | null {
    const project = normalizeProjectId(projectId);
    const normalized = key.trim();
    if (!normalized || normalized.length > 200 || /[\u0000-\u001f\u007f]/u.test(normalized)) {
      throw new Error("Укажите Idempotency-Key исходного события");
    }
    const receipt = this.db.prepare(`SELECT w.process_id, w.kind, wr.created_at, wr.response_json
      FROM process_webhook_receipts wr JOIN process_webhooks w ON w.id = wr.webhook_id
      WHERE w.project_id = ? AND w.id = ? AND wr.idempotency_key = ?`).get(project, webhookId, normalized);
    if (!receipt || (receipt.kind !== "start" && receipt.kind !== "signal")) return null;
    // Never return the stored response: it includes the launch input and
    // initial instance state. Resolve the current state in the same project.
    const info = {kind: receipt.kind as "start" | "signal", acceptedAt: String(receipt.created_at)};
    const unavailable = {...info, outcome: "unavailable"} as const;
    const saved = parseJson<Record<string, unknown> | null>(receipt.response_json, null);
    if (!saved || saved.projectId !== project || saved.processId !== receipt.process_id || saved.kind !== info.kind) {
      return unavailable;
    }
    let instanceId: unknown;
    if (info.kind === "signal") {
      if (!Array.isArray(saved.instanceIds)) return unavailable;
      if (saved.delivered === false && !saved.instanceIds.length) return {...info, outcome: "unmatched"};
      if (saved.delivered !== true || saved.instanceIds.length !== 1) return unavailable;
      instanceId = saved.instanceIds[0];
    } else {
      instanceId = (saved.instance as {id?: unknown} | null)?.id;
    }
    if (typeof instanceId !== "string" || !instanceId) return unavailable;
    const run = this.db.prepare(`SELECT pi.run_id, pi.process_version, pi.status, pi.runtime,
        EXISTS (SELECT 1 FROM events e WHERE e.run_id = pi.run_id
          AND e.type = 'process.scenario.temporal_observed') AS observed
      FROM process_instances pi JOIN runs r ON r.id = pi.run_id
      WHERE pi.id = ? AND pi.process_id = ? AND r.project_id = ?`)
      .get(instanceId, String(receipt.process_id), project);
    if (!run || (run.runtime !== "database" && run.runtime !== "temporal" && run.runtime !== "embedded")) return unavailable;
    return {...info, outcome: "matched", runId: String(run.run_id), version: Number(run.process_version),
      status: String(run.status) as RunStatus, runtime: run.runtime, temporalObserved: Boolean(run.observed)};
  }

  invokeProcessWebhook(
    webhookId: string,
    token: string,
    input: DeliverProcessWebhookInput,
    idempotencyKey: string | null,
    context?: ScenarioPreflightContext,
  ): Record<string, unknown> | null {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Webhook payload должен быть объектом");
    if (input.instanceId !== undefined && (
      typeof input.instanceId !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(input.instanceId)
    )) {
      throw new Error("instanceId задан некорректно");
    }
    if (input.correlationKey !== undefined && (
      typeof input.correlationKey !== "string"
      || input.correlationKey.length > 1_000
      || /[\u0000-\u001f\u007f]/u.test(input.correlationKey)
    )) {
      throw new Error("correlationKey задан некорректно");
    }
    return this.transaction(() => {
      const lookup = "SELECT * FROM process_webhooks WHERE id = ? AND enabled = 1";
      const digest = hashToken(token);
      let webhook = this.db.prepare(lookup).get(webhookId) as Row | undefined;
      if (!webhook || !tokensEqual(digest, String(webhook.token_hash))) return null;
      // Authenticate before waiting. Serialize receipt lookup and creation for
      // this hook only, then check again in case it was rotated or removed.
      // SQLite acquired its writer lock at BEGIN IMMEDIATE.
      if (this.stateStoreDriver === "postgresql") {
        webhook = this.db.prepare(lookup + " FOR UPDATE").get(webhookId) as Row | undefined;
        if (!webhook || !tokensEqual(digest, String(webhook.token_hash))) return null;
      }
      const normalizedKey = idempotencyKey?.trim() ?? "";
      if (normalizedKey.length > 200 || /[\u0000-\u001f\u007f]/u.test(normalizedKey)) {
        throw new Error("Idempotency-Key задан некорректно");
      }
      if (webhook.kind === "start" && !normalizedKey) throw new Error("Start webhook требует Idempotency-Key");
      if (normalizedKey) {
        const receipt = this.db.prepare(`
          SELECT response_json FROM process_webhook_receipts WHERE webhook_id = ? AND idempotency_key = ?
        `).get(webhookId, normalizedKey) as Row | undefined;
        if (receipt) {
          const saved = parseJson<Record<string, unknown>>(receipt.response_json, {});
          if (saved.kind === "start") {
            const instance = saved.instance as {id?: string} | undefined;
            const run = instance?.id ? this.db.prepare(`SELECT r.priority FROM runs r
              JOIN process_instances pi ON pi.run_id = r.id
              WHERE pi.id = ? AND pi.process_id = ? AND r.project_id = ?`)
              .get(instance.id, String(webhook.process_id), String(webhook.project_id)) : undefined;
            // A retained receipt must not dispatch a deleted instance. Never
            // infer an unknown historical priority from the retry or a default.
            if (!run) return { ...saved, duplicate: true, runUnavailable: true };
            if (saved.priority === undefined) {
              saved.priority = Number(run.priority);
              this.db.prepare(`UPDATE process_webhook_receipts SET response_json = ?
                WHERE webhook_id = ? AND idempotency_key = ?`).run(JSON.stringify(saved), webhookId, normalizedKey);
            }
          }
          return { ...saved, duplicate: true };
        }
      }

      let result: Record<string, unknown>;
      if (webhook.kind === "start") {
        const rawInput = input.input ?? webhook.default_input;
        const processInput = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
        if (!processInput.trim()) throw new Error("Webhook process input обязателен");
        const processId = String(webhook.process_id);
        const projectId = String(webhook.project_id);
        const version = Number(this.getProcess(processId, projectId)?.publishedVersion);
        const preflight = this.preflightProcess(processId, { version, trigger: { kind: "webhook", webhookId } }, projectId, context);
        if (!preflight) throw new Error("Процесс webhook не найден");
        if (!preflight.queueable) throw new ScenarioPreflightError(preflight);
        const priority = clampInteger(input.priority, 0, 100, 50);
        const instance = this.startProcessLocked(
          String(webhook.process_id),
          { input: processInput, priority },
          String(webhook.project_id),
          { knowledgeCollectionIds: [], version },
        );
        if (!instance) throw new Error("Процесс webhook не найден");
        this.addEvent(String(instance.runId), null, null, "info", "process.scenario.started", "Начата проверка сценария через webhook", { fingerprint: preflight.fingerprint, processId, version, runtime: instance.runtime });
        result = {
          kind: "start",
          processId: webhook.process_id,
          projectId: webhook.project_id,
          priority,
          instance,
          duplicate: false,
        };
      } else {
        const delivered = this.deliverProcessSignalLocked({
          processId: String(webhook.process_id),
          projectId: String(webhook.project_id),
          signalName: String(webhook.signal_name),
          instanceId: input.instanceId,
          correlationKey: input.correlationKey,
          payload: input.payload ?? input.input ?? null,
        });
        result = {
          kind: "signal",
          processId: webhook.process_id,
          projectId: webhook.project_id,
          ...delivered,
          duplicate: false,
        };
      }
      const timestamp = nowIso();
      this.db.prepare(`UPDATE process_webhooks SET last_used_at = ?, updated_at = ? WHERE id = ?`)
        .run(timestamp, timestamp, webhookId);
      if (normalizedKey) {
        this.db.prepare(`
          INSERT INTO process_webhook_receipts(webhook_id, idempotency_key, response_json, created_at)
          VALUES (?, ?, ?, ?)
        `).run(webhookId, normalizedKey, JSON.stringify(result), timestamp);
      }
      return result;
    });
  }

  deliverProcessSignal(
    processId: string,
    signalName: string,
    input: { instanceId?: string; correlationKey?: string; payload?: unknown },
    projectId = "default",
  ): { delivered: boolean; instanceIds: string[] } | null {
    const project = this.requireProject(projectId);
    const process = this.db.prepare("SELECT id FROM processes WHERE id = ? AND project_id = ?")
      .get(processId, project) as Row | undefined;
    if (!process) return null;
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(signalName)) throw new Error("Signal name задан некорректно");
    if (input.instanceId !== undefined && (
      typeof input.instanceId !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(input.instanceId)
    )) {
      throw new Error("instanceId задан некорректно");
    }
    if (input.correlationKey !== undefined && (
      typeof input.correlationKey !== "string"
      || input.correlationKey.length > 1_000
      || /[\u0000-\u001f\u007f]/u.test(input.correlationKey)
    )) {
      throw new Error("correlationKey задан некорректно");
    }
    return this.transaction(() => this.deliverProcessSignalLocked({
      processId,
      projectId: project,
      signalName,
      instanceId: input.instanceId,
      correlationKey: input.correlationKey,
      payload: input.payload ?? null,
    }));
  }

  // A deleted and recreated Temporal Schedule can reuse its conflict token.
  // Serialize only edits of that ID. No SQL transaction spans a network call.
  // These transient settings are system-scoped and contain no workflow data.
  claimScheduleWrite(processId: string) {
    const key = "schedule_write:" + sha256Text(processId);
    const owner = randomUUID();
    const postgres = this.stateStoreDriver === "postgresql";
    // settings.updated_at is TEXT. Keep comparisons independent of PG DateStyle.
    const timestamp = (seconds: 0 | 20 | 30) => postgres
      ? `to_char((clock_timestamp() AT TIME ZONE 'UTC') - INTERVAL '${seconds} seconds', 'YYYY-MM-DD HH24:MI:SS.US')`
      : `datetime('now', '-${seconds} seconds')`;
    const claimed = this.db.prepare(`INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ${timestamp(0)})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      WHERE settings.updated_at <= ${timestamp(30)}`).run(key, owner);
    if (Number(claimed.changes) !== 1) return null;
    return {
      // Leave room for a bounded 5s RPC before another coordinator can take over.
      current: () => !!this.db.prepare(`SELECT 1 FROM settings WHERE key = ? AND value = ?
        AND updated_at > ${timestamp(20)}`).get(key, owner),
      release: () => { this.db.prepare("DELETE FROM settings WHERE key = ? AND value = ?").run(key, owner); },
    };
  }

  recordProcessScheduleEvent(
    processId: string,
    projectId: string,
    type: string,
    message: string,
    data: Record<string, unknown>,
  ): void {
    const project = this.requireProject(projectId);
    const process = this.db.prepare("SELECT id FROM processes WHERE id = ? AND project_id = ?")
      .get(processId, project) as Row | undefined;
    if (!process) throw new Error("Процесс не найден");
    this.addEvent(null, null, null, "info", type, message, {
      ...data,
      processId,
      projectId: project,
    });
  }

  private scenarioKnowledge(project: string, ids: string[]): Row[] {
    if (!ids.length) return [];
    return this.db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id) AS documents,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id AND d.status <> 'ready') AS unready,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id AND d.status = 'failed') AS failed,
        (SELECT COUNT(*) FROM knowledge_documents d WHERE d.collection_id = c.id AND ${EXTRACTION_NEEDS_REVIEW}) AS extraction_review,
        (SELECT COUNT(*) FROM knowledge_chunks ch WHERE ch.collection_id = c.id) AS chunks,
        (SELECT COUNT(*) FROM knowledge_chunks ch WHERE ch.collection_id = c.id AND ch.embedding_json IS NOT NULL AND ch.embedding_model = c.embedding_model) AS embedded
      FROM knowledge_collections c WHERE c.project_id = ? AND c.id IN (${ids.map(() => "?").join(",")}) ORDER BY c.id
    `).all(project, ...ids) as Row[];
  }

  // Agent settings and tool access may change and revert before verification.
  // Match the completed attempts, including nested processes. Do not transfer
  // prompts or whole catalogs over the PostgreSQL bridge.
  private matchesScenarioSteps(instanceId: string, project: string,
    definitions: Map<string, string>, offers: Map<string, string | null>): boolean {
    if (!definitions.size) return true;
    const field = (key: "leaseId" | "offerSha256" | "definitionVersion") => {
      const column = key === "definitionVersion" ? "s.agent_snapshot_json" : "s.mcp_lease_json";
      return this.stateStoreDriver === "postgresql"
        ? "(CASE WHEN " + column + " IS JSON OBJECT THEN CAST(" + column + " AS json) ->> '" + key + "' END)"
        : "(CASE WHEN json_valid(" + column + ") THEN json_extract(" + column + ", '$." + key + "') END)";
    };
    const actual = this.db.prepare(`
      WITH RECURSIVE execution(id) AS (
        SELECT pi.id FROM process_instances pi JOIN runs r ON r.id = pi.run_id
        WHERE pi.id = ? AND r.project_id = ?
        UNION
        SELECT child.id FROM execution parent
        JOIN process_subprocess_links link ON link.parent_instance_id = parent.id
        JOIN process_instances child ON child.id = link.child_instance_id
        JOIN runs r ON r.id = child.run_id WHERE r.project_id = ?
      )
      SELECT DISTINCT pi.process_id, pi.process_version, s.process_node_id,
        ${field("definitionVersion")} AS definition_sha256,
        CASE WHEN s.node_id = ? THEN 1 ELSE 0 END AS is_server,
        CASE WHEN s.lease_id = ${field("leaseId")} THEN ${field("offerSha256")} END AS offer_sha256
      FROM execution e JOIN process_instances pi ON e.id = pi.id
      JOIN stages s ON s.run_id = pi.run_id
      WHERE s.stage_kind = 'agent' AND s.status = 'completed'
    `).all(instanceId, project, project, EXECUTOR) as Row[];
    return actual.every(row => {
      const key = scenarioStepKey(String(row.process_id), Number(row.process_version), String(row.process_node_id));
      if (typeof row.definition_sha256 !== "string" || definitions.get(key) !== row.definition_sha256) return false;
      const expected = offers.get(key);
      if (expected === undefined) return row.offer_sha256 == null;
      if (expected === null) return Number(row.is_server) === 1 && row.offer_sha256 == null;
      return Number(row.is_server) === 0 && expected === row.offer_sha256;
    });
  }

  private scenarioTools(required: string[], project: string, enabled: boolean, sandbox?: ScenarioPreflightContext["sandbox"]) {
    const blockers: ScenarioBlocker[] = [];
    const signatures: unknown[] = [];
    const notices: string[] = [];
    if (!required.length) return { blockers, signatures, notices };
    const servers = this.listMcpServers(project);
    for (const publicName of [...new Set(required)].sort()) {
      const candidates = servers.filter((item) => (item.tools as McpCatalogTool[]).some((tool) => tool.publicName === publicName));
      const server = candidates.find(item => item.enabled && item.lastError == null) ?? candidates[0];
      // An unverified tool is absent from the catalog, but its existing server can still be fixed.
      const matching = servers.filter((item) => publicName.startsWith(String(item.namespace) + "__"));
      const recoveryServer = server ?? (matching.length === 1 ? matching[0] : undefined);
      const target = { ...(recoveryServer ? { serverId: String(recoveryServer.id) } : {}), tool: publicName };
      const add = (code: string, category: ScenarioBlocker["category"], message: string, blocks: "queue" | "run" = "queue") => {
        blockers.push({ code: `${code}:${publicName}`, category, blocks, message: `${publicName}: ${message}`, recovery: { label: `Настроить ${publicName}`, href: recoveryLink("tools", target) } });
      };
      if (!enabled) add("mcp_disabled", "tools", "MCP gateway выключен.");
      if (!server) {
        if (recoveryServer?.requiresToolReview) add("tool_catalog", "tools", "сверьте описание и схему с исходным определением.");
        else if (recoveryServer && (recoveryServer.lastError || !recoveryServer.lastSyncAt)) add("tool_catalog", "tools", "проверьте и синхронизируйте существующий сервер.");
        else add("tool_missing", "tools", "инструмент отсутствует в каталоге проекта.");
        continue;
      }
      const tool = (server.tools as Array<McpCatalogTool & { nameConflict?: boolean; policy: string; requiredApprovals: number; policySha256: string }>).find((item) => item.publicName === publicName)!;
      if (!server.enabled) add("tool_disabled", "tools", "сервер отключён.");
      if (server.lastError != null) add("tool_catalog", "tools", "обновите каталог MCP после ошибки синхронизации.");
      if (server.transport !== "http" && sandbox !== undefined) {
        if (!sandbox?.available) add("tool_sandbox", "tools", "изолированное выполнение недоступно; настройте sandbox.", "run");
        else if (server.transport === "container" && !sandbox.networkPolicyEnforced) add("tool_network_policy", "tools", "для container sandbox не подтверждено применение NetworkPolicy.", "run");
      }
      if (tool.nameConflict) add("tool_ambiguous", "tools", "публичное имя совпадает у нескольких серверов. Измените namespace.");
      else if (tool.policy === "deny") add("tool_denied", "tools", "действующая policy запрещает вызов.");
      if (server.lastError == null && server.transport === "http" && (!server.catalogExpiresAt || String(server.catalogExpiresAt) <= nowIso())) add("tool_catalog", "tools", "обновите недоступный или устаревший каталог.", "run");
      if (tool.policy === "approval") notices.push(`${publicName}: перед действием потребуется согласование (${tool.requiredApprovals}).`);
      const credential = server.credentialId ? this.db.prepare("SELECT updated_at FROM credentials WHERE id = ? AND project_id = ?").get(String(server.credentialId), project) as Row | undefined : null;
      try {
        const connection = this.getMcpServerConnection(String(server.id), project)!;
        if (connection.credentialId && !connection.credential) throw new Error("Credentials не найдены");
        scopedMcpServerCredential(connection, "tool", tool);
      } catch (error) {
        const reason = error instanceof Error && /^(Scope credentials|Credentials не найдены)/.test(error.message)
          ? error.message : error instanceof Error && error.message.startsWith("MCP scope expiresAt") ? "срок действия credentials истёк" : "credentials недоступны или не могут быть прочитаны";
        add("tool_scope", "scopes", reason);
        blockers[blockers.length - 1]!.recovery = { label: `Исправить credentials ${publicName}`, href: recoveryLink("tools", { ...target, credentials: String(server.credentialId ?? "") }) };
      }
      signatures.push({ publicName, tool, endpoint: server.endpoint, sandbox: server.sandbox, credentialId: server.credentialId, credentialUpdatedAt: credential?.updated_at });
    }
    return { blockers, signatures, notices };
  }

  getProcessPackInstallation(packId: string, projectId = "default", version?: number): ProcessPackInstallation | null {
    const project = this.requireProject(projectId);
    if (version !== undefined) {
      const historical = this.db.prepare("SELECT installation_json FROM process_pack_history WHERE project_id = ? AND pack_id = ? AND version = ?").get(project, packId, version) as Row | undefined;
      if (historical) return parseJson<ProcessPackInstallation | null>(historical.installation_json, null);
    }
    const row = this.db.prepare("SELECT installation_json FROM process_pack_installations WHERE project_id = ? AND pack_id = ?").get(project, packId) as Row | undefined;
    const active = row ? parseJson<ProcessPackInstallation | null>(row.installation_json, null) : null;
    return version === undefined || active?.version === version ? active : null;
  }

  getProcessPackHistory(packId: string, projectId = "default"): ProcessPackHistoryEntry[] {
    const project = this.requireProject(projectId);
    const rows = this.db.prepare("SELECT manifest_json, installation_json FROM process_pack_history WHERE project_id = ? AND pack_id = ? ORDER BY version DESC").all(project, packId) as Row[];
    const entries = rows.map((row) => {
      const manifest = JSON.parse(String(row.manifest_json)) as ProcessPackHistoryEntry["manifest"];
      const installation = JSON.parse(String(row.installation_json)) as ProcessPackInstallation;
      const { manifestSha256, ...content } = manifest;
      if (manifestSha256 !== installation.manifestSha256 || manifest.id !== packId || manifest.version !== installation.version
        || createHash("sha256").update(JSON.stringify(content)).digest("hex") !== manifestSha256) throw new Error("История пакета повреждена");
      return { manifest, installation };
    });
    // Legacy v1 rows are visible without a write during GET/preflight. Snapshot them before activation changes the pointer.
    const active = this.getProcessPackInstallation(packId, project);
    if (active && !entries.some((entry) => entry.installation.version === active.version)) {
      const manifest = getInternalReportPack(active.version);
      if (manifest.manifestSha256 !== active.manifestSha256) throw new Error("Исторический manifest пакета недоступен");
      entries.push({ manifest, installation: active });
    }
    return entries.sort((a, b) => b.installation.version - a.installation.version);
  }

  private recordProcessPackHistory(installation: ProcessPackInstallation, project: string): void {
    const manifest = getInternalReportPack(installation.version);
    if (manifest.manifestSha256 !== installation.manifestSha256) throw new Error("Исторический manifest пакета недоступен");
    this.db.prepare(`INSERT INTO process_pack_history(project_id, pack_id, version, manifest_json, installation_json)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, pack_id, version) DO NOTHING`)
      .run(project, installation.packId, installation.version, JSON.stringify(manifest), JSON.stringify(installation));
  }

  // Only the unmodified CSV is eligible for the optional example.
  // Check the original file, never its display name or a substring of the parsed text.
  private hasReportExample(project: string, installation: ProcessPackInstallation): boolean {
    if (!reportExampleAllowed(project) || installation.version !== 4 || installation.knowledgeCollectionIds.length !== 1) return false;
    const documents = this.db.prepare(`SELECT d.original_sha256, d.status, d.media_type, d.extraction_state,
      d.chunk_count, d.embedded_count FROM knowledge_collections c JOIN knowledge_documents d ON d.collection_id = c.id
      WHERE c.id = ? AND c.project_id = ? LIMIT 2`).all(installation.knowledgeCollectionIds[0]!, project);
    const doc = documents[0];
    return documents.length === 1 && !!doc && doc.media_type === KNOWLEDGE_CSV_MEDIA_TYPE
      && doc.original_sha256 === "2103514f153f878c21412f9572d05d30e954053a777cdad5dee1e5ad31718c38"
      && doc.status === "ready" && doc.extraction_state === "scope_recorded"
      && Number(doc.chunk_count) > 0 && Number(doc.embedded_count) === Number(doc.chunk_count);
  }

  /** Called inside the submission transaction after the project and active pack are checked. */
  requireReportExample(project: string, installation: ProcessPackInstallation): void {
    const id = installation.knowledgeCollectionIds[0];
    // An upload takes this collection lock before its project foreign key.
    // Never wait behind it with the project already locked. Read the documents
    // in a fresh statement after acquiring the lock, including earlier uploads.
    if (!id || installation.knowledgeCollectionIds.length !== 1 ||
      (this.stateStoreDriver === "postgresql" && !this.db.prepare(
        "SELECT id FROM knowledge_collections WHERE id = ? AND project_id = ? FOR SHARE SKIP LOCKED").get(id, project))
      || !this.hasReportExample(project, installation)) {
      throw new BusinessReportDecisionError("report_example_changed",
        "Учебная таблица изменилась или недоступна. Проверьте готовность ещё раз.", 409);
    }
  }

  preflightProcessPack(packId: string, input: ProcessPackInput, projectId = "default", context?: ScenarioPreflightContext): ProcessPackPreview {
    const options = validateProcessPackInput(packId, input);
    const project = this.requireProject(projectId);
    const manifest = getInternalReportPack(options.version);
    const activeInstallation = this.getProcessPackInstallation(packId, project);
    const installation = this.getProcessPackInstallation(packId, project, options.version);
    const changes = processPackChanges(activeInstallation ? getInternalReportPack(activeInstallation.version) : null, manifest, activeInstallation, options, installation);
    if (installation) {
      if (installation.manifestSha256 !== options.manifestSha256 || installation.model !== options.model
        || (options.version !== 1 && JSON.stringify([...installation.knowledgeCollectionIds].sort()) !== JSON.stringify(options.knowledgeCollectionIds))) {
        throw new Error("Пакет уже установлен с другой конфигурацией. Откройте установленный процесс; повторная установка не перезаписывает его.");
      }
      const preflight = this.preflightProcess(installation.processId, { version: installation.processVersion, knowledgeCollectionIds: installation.knowledgeCollectionIds }, project, context);
      if (!preflight) throw new Error("Установленный процесс удалён. Восстановите процесс из резервной копии проекта.");
      return { manifest, installation, preflight, activeInstallation, changes,
        ...(this.hasReportExample(project, installation) ? { example: "requests-csv.v1" as const } : {}) };
    }
    const agents = Object.fromEntries(manifest.roles.map((role) => [role.id, {
      id: `pack-${role.id}`, name: role.name, role: role.responsibility, system_prompt: role.systemPrompt,
      model: options.model, runtime: "single", runtime_config_json: JSON.stringify({ profile: "tool_loop_v1", maxIterations: 3 }),
    }]));
    const graph = internalReportGraph(Object.fromEntries(manifest.roles.map((role) => [role.id, String(agents[role.id]!.id)])), options.knowledgeCollectionIds ?? [], options.version);
    const preflight = this.evaluateScenario(null, null, graph, {}, project, context, Object.values(agents));
    const recovery = { label: "Установить пакет: роли, знания и опубликованный процесс", href: recoveryLink("processes", { packId }) };
    preflight.blockers = preflight.blockers.filter((blocker) => blocker.code !== "version_unavailable");
    preflight.blockers.unshift({ code: "pack_installation", category: "version", blocks: "queue", message: "Пакет ещё не установлен в текущем проекте.", recovery });
    if (options.version === 1) preflight.blockers.push({ code: "pack_knowledge", category: "knowledge", blocks: "queue", message: `Нужна коллекция «${manifest.knowledge.name}» с двумя учебными документами. Установка создаст её и поставит документы на индексацию.`, recovery });
    preflight.saved = false; preflight.queueable = false; preflight.runnableNow = false;
    preflight.notices.push(options.version === 1 ? `После установки дождитесь индексации. Worker агента должен поддерживать ${manifest.defaults.embeddingModel}.`
      : "Дождитесь индексации. Worker каждого агента должен поддерживать модели embeddings выбранных коллекций.");
    return { manifest, installation, preflight, activeInstallation, changes };
  }

  installProcessPack(packId: string, input: ProcessPackInput, projectId = "default", context?: ScenarioPreflightContext): ProcessPackPreview & { created: boolean } {
    const options = validateProcessPackInput(packId, input);
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      // Serialize installations for a project, including concurrent PostgreSQL requests.
      this.db.prepare(`SELECT id FROM projects WHERE id = ?${this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : ""}`).get(project);
      if (this.getProcessPackInstallation(packId, project, options.version)) return { ...this.preflightProcessPack(packId, options, project, context), created: false };
      const manifest = getInternalReportPack(options.version);
      if (options.version !== 1) {
        for (const id of options.knowledgeCollectionIds!) {
          if (!this.db.prepare("SELECT id FROM knowledge_collections WHERE id = ? AND project_id = ?").get(id, project)) throw new Error("Выбранная коллекция недоступна в текущем проекте");
        }
      }
      const agentIds = Object.fromEntries(manifest.roles.map((role) => [role.id, String(this.createAgent({
        name: `${manifest.name} · ${role.name}`, role: role.responsibility, systemPrompt: role.systemPrompt,
        model: options.model, runtime: "single", runtimeConfig: { profile: "tool_loop_v1", maxIterations: 3 },
      }, project).id)]));
      let knowledgeCollectionIds = options.knowledgeCollectionIds ?? [];
      if (options.version === 1) {
        const collection = this.createKnowledgeCollection({ name: manifest.knowledge.name, description: manifest.knowledge.description,
          embeddingModel: manifest.defaults.embeddingModel }, project);
        knowledgeCollectionIds = [String(collection.id)];
        for (const document of manifest.knowledge.documents) this.ingestKnowledgeDocument(String(collection.id), document, project);
      }
      // Legacy state stores still enforce a global process-name constraint.
      const process = this.createProcess({ name: `${manifest.name} · ${project}`, description: manifest.description, graph: internalReportGraph(agentIds, knowledgeCollectionIds, options.version) }, project);
      const published = this.publishProcess(String(process.id), project)!;
      const installation: ProcessPackInstallation = { packId, version: manifest.version, manifestSha256: manifest.manifestSha256, model: options.model,
        processId: String(process.id), processVersion: Number(published.publishedVersion), agentIds, knowledgeCollectionIds, installedAt: nowIso() };
      this.recordProcessPackHistory(installation, project);
      if (!this.getProcessPackInstallation(packId, project)) {
        this.db.prepare("INSERT INTO process_pack_installations(project_id, pack_id, installation_json) VALUES (?, ?, ?)").run(project, packId, JSON.stringify(installation));
      }
      this.addEvent(null, null, null, "info", "process.pack.installed", `Установлен пакет «${manifest.name}» v${manifest.version}`, { projectId: project, ...installation });
      return { ...this.preflightProcessPack(packId, options, project, context), created: true };
    });
  }

  activateProcessPack(packId: string, input: ProcessPackActivation, projectId = "default", context?: ScenarioPreflightContext): ProcessPackPreview {
    const project = this.requireProject(projectId);
    if (!input || typeof input !== "object" || Array.isArray(input) || !Number.isInteger(input.version)
      || Object.keys(input).some((key) => !["version", "manifestSha256", "expectedActiveManifestSha256"].includes(key))
      || (input.expectedActiveManifestSha256 !== null && !/^[a-f0-9]{64}$/.test(String(input.expectedActiveManifestSha256)))) throw new Error("Укажите версию и ожидаемый manifest активной установки");
    return this.transaction(() => {
      this.db.prepare(`SELECT id FROM projects WHERE id = ?${this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : ""}`).get(project);
      const installation = this.getProcessPackInstallation(packId, project, input.version);
      if (!installation || installation.manifestSha256 !== input.manifestSha256) throw new Error("Установленная версия пакета с таким manifest не найдена");
      const active = this.getProcessPackInstallation(packId, project);
      const options: ProcessPackInput = { version: installation.version, manifestSha256: installation.manifestSha256, model: installation.model,
        ...(installation.version !== 1 ? { knowledgeCollectionIds: installation.knowledgeCollectionIds } : {}) };
      const preview = this.preflightProcessPack(packId, options, project, context);
      if (active?.manifestSha256 === installation.manifestSha256) return preview;
      if ((active?.manifestSha256 ?? null) !== input.expectedActiveManifestSha256) throw new Error("Активная версия изменилась. Повторите проверку различий перед переключением.");
      if (!preview.preflight.queueable) throw new ScenarioPreflightError(preview.preflight);
      if (active) this.recordProcessPackHistory(active, project);
      this.recordProcessPackHistory(installation, project);
      this.db.prepare(`INSERT INTO process_pack_installations(project_id, pack_id, installation_json) VALUES (?, ?, ?)
        ON CONFLICT(project_id, pack_id) DO UPDATE SET installation_json = excluded.installation_json`).run(project, packId, JSON.stringify(installation));
      this.addEvent(null, null, null, "info", "process.pack.activated", "Изменена активная версия пакета", {
        projectId: project, packId, fromVersion: active?.version ?? null, fromManifestSha256: active?.manifestSha256 ?? null,
        toVersion: installation.version, toManifestSha256: installation.manifestSha256, processId: installation.processId,
      });
      return this.preflightProcessPack(packId, options, project, context);
    });
  }

  preflightTemplate(templateId: string, input: ScenarioPreflightInput & { catalogTemplateVersion?: number; templateBindings?: Record<string, string> }, projectId = "default", context?: ScenarioPreflightContext): ScenarioPreflight {
    const project = this.requireProject(projectId);
    const current = getProcessTemplateCatalog().templates.find((template) => template.id === templateId);
    if (!current) throw new Error("Шаблон каталога не найден; обновите каталог");
    const { graph } = instantiateCatalogTemplate(templateId, current.version, input.templateBindings, this.knownAgentIds(project));
    const result = this.evaluateScenario(null, null, graph, input, project, context);
    if (input.catalogTemplateVersion !== current.version) result.blockers.unshift({ code: "catalog_version", category: "version", blocks: "queue",
      message: `Версия шаблона изменилась или не закреплена. Доступна v${current.version}; заново выберите шаблон.`,
      recovery: { label: "Обновить выбор шаблона", href: recoveryLink("processes", { templateId }) } });
    return result;
  }

  preflightProcess(processId: string, input: ScenarioPreflightInput, projectId = "default", context?: ScenarioPreflightContext): ScenarioPreflight | null {
    const project = this.requireProject(projectId);
    const process = this.getProcess(processId, project);
    if (!process) return null;
    const version = Number.isInteger(input.version) && Number(input.version) > 0 ? input.version! : null;
    const document = version === null ? null : this.getProcessVersion(processId, version, project);
    return this.evaluateScenario(processId, document ? version : null, (document?.graph ?? process.draftGraph) as ProcessGraph, input, project, context);
  }

  scenarioFleetReadiness(projectId: string): NonNullable<ScenarioPreflightContext["fleet"]> {
    const project = this.requireProject(projectId);
    // Global release trust and rollout metadata stay inaccessible to tenant SQL.
    // Dispatch still rechecks eligibility when it grants the actual worker lease.
    const eligibleWorkerIds = this.availableRoutingNodes()
      .filter((node) => this.workerEligibleForRollout(node.row, project))
      .map((node) => String(node.row.id));
    const active = this.db.prepare(`SELECT (SELECT COUNT(*) FROM stages WHERE status = 'running')
      + (SELECT COUNT(*) FROM knowledge_embedding_jobs WHERE status = 'running') AS count`).get() as Row;
    return { projectId: project, eligibleWorkerIds, activeTasks: Number(active.count) };
  }

  private evaluateScenario(processId: string | null, version: number | null, graph: ProcessGraph, input: ScenarioPreflightInput, project: string, suppliedContext?: ScenarioPreflightContext, previewAgents: Row[] = []): ScenarioPreflight {
    const context: ScenarioPreflightContext = suppliedContext ?? { runtime: { mode: this.temporalProcesses ? "temporal" : "database", connected: true }, mcpEnabled: true };
    if (context.fleet && context.fleet.projectId !== project) throw new Error("Fleet readiness snapshot принадлежит другому проекту");
    const trigger = scenarioTrigger(input.trigger);
    const selectedIds = normalizeKnowledgeCollectionIds(input.knowledgeCollectionIds ?? graph.requiredKnowledgeCollectionIds).sort();
    const ids = trigger.kind === "schedule" && context.schedule
      ? normalizeKnowledgeCollectionIds(context.schedule.knowledgeCollectionIds).sort() : selectedIds;
    const blockers: ScenarioBlocker[] = [];
    const processTarget: Record<string, string> = processId ? { processId } : {};
    const add = (code: string, category: ScenarioBlocker["category"], blocks: "queue" | "run", message: string, view: string, target: Record<string, string>, label: string) => {
      blockers.push({ code, category, blocks, message, recovery: { label, href: recoveryLink(view, target) } });
    };
    if (version === null) add("version_unavailable", "version", "queue", processId ? "Выберите существующую опубликованную версию процесса." : "Шаблон ещё не сохранён и не опубликован.", "processes", { ...processTarget, tab: "versions" }, "Сохранить и опубликовать версию");
    if (!context.runtime.connected) add("runtime_disconnected", "runtime", "queue", "Runtime процессов недоступен; запуск не может быть принят.", "fleet", { section: "runtime" }, "Проверить runtime процессов");
    for (const issue of context.deployment?.blockers ?? []) add(`deployment:${issue.code}`, "runtime", "queue", issue.message, "fleet", { section: "deployment" }, "Проверить профиль развёртывания");
    const deploymentOperation = context.deployment?.capabilities.find(capability => capability.operation === (trigger.kind === "schedule" ? "schedules" : "processes"));
    if (deploymentOperation && !deploymentOperation.available && !blockers.some(issue => issue.code === `deployment:${deploymentOperation.code}`)) add(`deployment:${deploymentOperation.code}`, "runtime", "queue", deploymentOperation.message, "fleet", { section: "deployment" }, "Проверить профиль развёртывания");
    if (trigger.kind === "webhook" && context.deployment?.authentication.mode === "local") add("deployment:service_binding_unqualified", "trigger", "queue", "Process webhook требует квалифицированной индивидуальной service binding; используйте REST запуск.", "processes", { ...processTarget, tab: "readiness" }, "Выбрать ручной запуск");
    const knowledge = this.scenarioKnowledge(project, ids);
    if (trigger.kind === "schedule" && context.schedule && JSON.stringify(ids) !== JSON.stringify(selectedIds)) {
      const names = ids.map((id) => String(knowledge.find((row) => row.id === id)?.name ?? id));
      add("trigger_knowledge", "trigger", "queue", `Расписание использует коллекции: ${names.join(", ") || "не выбраны"}. Выберите те же источники для проверки сценария.`, "processes", { ...processTarget, tab: "readiness", field: "knowledge" }, "Согласовать выбор знаний с расписанием");
    }
    if (trigger.kind === "webhook" && selectedIds.length) add("trigger_knowledge", "trigger", "queue", "Стартовый webhook не передаёт локальные знания. Уберите выбор коллекций или выберите ручной запуск.", "processes", { ...processTarget, tab: "readiness", field: "knowledge" }, "Исправить выбор знаний или trigger");

    const graphs: Array<{ processId: string | null; graph: ProcessGraph }> = [];
    const versions = new Map<ProcessGraph, number | null>();
    const visit = (owner: string | null, candidate: ProcessGraph, ancestors: string[], pin: number | null) => {
      versions.set(candidate, pin);
      graphs.push({ processId: owner, graph: candidate });
      for (const node of candidate.nodes.filter((item) => item.type === "subprocess")) {
        const id = node.config.subprocessProcessId ?? "";
        const child = node.config.subprocessVersion ? this.getProcessVersion(id, node.config.subprocessVersion, project) : null;
        if (!child || ancestors.includes(id) || ancestors.length >= 8) {
          add(`subprocess:${owner}:${node.id}`, "version", "queue", `«${node.name}»: закреплённая версия вложенного процесса недоступна.`, "processes", { ...(owner ? { processId: owner } : {}), tab: "schema", nodeId: node.id }, "Настроить вложенный процесс");
        } else visit(id, child.graph as ProcessGraph, [...ancestors, id], node.config.subprocessVersion!);
      }
    };
    visit(processId, graph, processId ? [processId] : [], version);
    for (const required of new Set(graphs.flatMap((item) => item.graph.requiredKnowledgeCollectionIds ?? []))) {
      if (!ids.includes(required)) add(`knowledge_required:${required}`, "knowledge", "queue", `Для процесса обязательна коллекция ${required}. Верните её в выбор знаний.`, "knowledge", { collectionId: required }, "Открыть обязательную коллекцию и выбрать её при запуске");
    }
    for (const id of ids) {
      const collection = knowledge.find((row) => row.id === id);
      if (!collection) {
        const owner = graphs.find((item) => item.processId && item.graph.requiredKnowledgeCollectionIds?.includes(id));
        if (owner) add(`knowledge_missing:${id}`, "knowledge", "queue", `Обязательная коллекция ${id} недоступна. Создайте и индексируйте замену в разделе «Знания», выберите её в требованиях процесса и опубликуйте новую версию.`, "processes", { processId: owner.processId!, tab: "readiness", field: "requiredKnowledge" }, "Заменить обязательную коллекцию и опубликовать версию");
        else add(`knowledge_missing:${id}`, "knowledge", "queue", `Выбранная коллекция ${id} недоступна в проекте.`, "knowledge", { collectionId: id }, "Выбрать доступную коллекцию");
      }
      else if (Number(collection.extraction_review)) add(`knowledge_extraction:${id}`, "knowledge", "queue", `«${collection.name}»: для ${collection.extraction_review} документов нужно исправить ошибки разбора или проверить извлечённый текст перед использованием.`, "knowledge", { collectionId: id }, "Проверить разбор и ограничения документов");
      else if (Number(collection.failed)) {
        // Failed documents have no automatic retry. Queueing another consumer
        // would also keep the collection locked against reindexing.
        const waiting = this.knowledgeCollectionUsedByActiveRun(project, id)
          ? " До переиндексации проверьте активные запуски этой коллекции. Дождитесь завершения или согласуйте отмену зависших задач." : "";
        add(`knowledge_index_failed:${id}`, "embeddings", "queue",
          `«${collection.name}» — индексация завершилась ошибкой. Документов с ошибкой — ${collection.failed}.${waiting} Устраните причину и повторите индексацию.`,
          "knowledge", { collectionId: id }, "Проверить документы и повторить индексацию");
      }
      else if (!Number(collection.documents) || !Number(collection.chunks)) add(`knowledge_empty:${id}`, "knowledge", "run", `«${collection.name}»: нет индексированных документов.`, "knowledge", { collectionId: id }, "Добавить документы");
      else if (Number(collection.unready) || Number(collection.embedded) !== Number(collection.chunks)) add(`knowledge_embeddings:${id}`, "embeddings", "run", `«${collection.name}»: embeddings готовы для ${collection.embedded} из ${collection.chunks} фрагментов; неготовых документов: ${collection.unready}.`, "knowledge", { collectionId: id }, "Завершить индексацию коллекции");
    }
    const tools = this.scenarioTools(graphs.flatMap((item) => item.graph.requiredTools ?? []), project, context.mcpEnabled, context.sandbox);
    blockers.push(...tools.blockers);
    const notices = [...tools.notices];
    let hasShadow = false;
    const snapshots: AgentExecutionSnapshot[] = [];
    const recipients = new Map<string, NonNullable<ScenarioPreflight["externalModels"]>[number]>();
    const httpCredentials: unknown[] = [];
    const projectRow = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(project) as Row;
    const schedulerMode = this.getSetting("scheduler_mode") ?? "sequential";
    const verifiedNodeIds = context.fleet ? new Set(context.fleet.eligibleWorkerIds) : undefined;
    const nodes = this.availableRoutingNodes(verifiedNodeIds).filter((node) => String(node.row.credential_state ?? "active") === "active"
      && (verifiedNodeIds ? verifiedNodeIds.has(String(node.row.id)) : this.workerEligibleForRollout(node.row, project))
      && parseJson<string[]>(projectRow.allowed_regions_json, []).includes(String(node.row.region))
      && (schedulerMode !== "auto" || acceptsAutomaticWork(node.metrics)));
    const embeddingModels = [...new Set(knowledge.map((row) => String(row.embedding_model)))];
    const protectedEmbeddings = new Set(knowledge.filter(row => this.dataPolicies.collectionProtected(String(row.id)))
      .map(row => String(row.embedding_model)));
    const projectTools = context.mcpEnabled ? this.mcpLeaseTools(project) : [];
    const definitions = new Map<string, string>();
    const offers = new Map<string, string | null>();
    const router = this.getModelRouterPolicy();
    for (const { processId: owner, graph: candidate } of graphs) {
      const offered = toolsForGraph(projectTools, candidate);
      const offerSha256 = mcpOfferSha256(offered);
      const target: Record<string, string> = owner ? { processId: owner } : {};
      try { normalizeProcessGraph(candidate, new Set([...this.knownAgentIds(project), ...previewAgents.map((agent) => String(agent.id))])); }
      catch (error) { add(`graph:${owner}`, "graph", "queue", error instanceof Error ? error.message : "Схема неполна.", "processes", { ...target, tab: "schema" }, "Исправить схему"); }
      if (candidate.dataPolicy) {
        if (!this.getDataPolicySettings().enabled) add(`data_disabled:${owner}`, "runtime", "queue", "Новые защищённые запуски приостановлены до настройки допусков и испытаний классификатора.", "models", {}, "Включить после испытаний");
        try { this.dataPolicies.assertCollections(ids, project); }
        catch { add(`data_knowledge:${owner}`, "embeddings", "queue", "Выбранные знания требуют защищённой индексации и полного разбора.", "knowledge", {}, "Подготовить знания"); }
      }
      for (const node of candidate.nodes) {
        const stepTarget = { ...target, tab: "schema", nodeId: node.id };
        for (const credentialId of [node.config.credentialId, node.config.compensation?.credentialId].filter((id): id is string => Boolean(id))) {
          const credential = this.db.prepare("SELECT id, type, updated_at, scope_json FROM credentials WHERE id = ? AND project_id = ?").get(credentialId, project) as Row | undefined;
          httpCredentials.push(credential ?? { id: credentialId });
          if (!credential || parseJson<{ kind: string }>(credential.scope_json, { kind: "project" }).kind !== "project") add(`http_scope:${owner}:${node.id}:${credentialId}`, "scopes", "queue", `«${node.name}»: HTTP credentials недоступны или имеют неподходящий scope.`, "processes", stepTarget, "Исправить credentials шага");
        }
        if (node.type === "http" && !nodes.some((item) => item.row.trust_kind !== "hardware_attested")) add(`http_worker:${owner}:${node.id}`, "runtime", "run", `«${node.name}»: нет доступного worker для HTTP-запроса.`, "nodes", {}, "Подключить worker");
        if (node.type !== "agent" && node.type !== "data_classification") continue;
        const shadowConfig = node.config.decisionShadow;
        if (shadowConfig) {
          hasShadow = true;
          if (!this.decisionShadowEnabled) notices.push(`«${node.name}»: локальная проверка выключена на сервере. Основной шаг продолжит работу по обычным правилам.`);
        }
        const previewAgent = previewAgents.find((agent) => agent.id === node.config.agentId);
        const agent = previewAgent ?? this.effectiveAgentRow(node.config.agentId ?? "", project);
        if (!agent) { add(`agent_missing:${owner}:${node.id}`, "team", "queue", `«${node.name}»: назначьте агента проекта.`, "processes", stepTarget, "Назначить агента этому шагу"); continue; }
        if (node.config.outputContract && isBinding(agent.model)) {
          add(`server_report_contract:${owner}:${node.id}`, "model", "queue",
            SERVER_REPORT_CONSTRAINT, "agents", {agentId: String(agent.id)}, "Проверить модель агента");
          continue;
        }
        let snapshot: AgentExecutionSnapshot;
        try {
          const effectiveAgent = processAgentForNode(agent, node);
          snapshot = previewAgent ? agentSnapshot(effectiveAgent, "process_queue") : this.captureAgentSnapshot(effectiveAgent, "process_queue", project);
          this.validateSpecialistTeamConfig(snapshot.runtimeConfig, project, snapshot.id);
          snapshots.push(snapshot);
        } catch {
          add(`team_invalid:${owner}:${node.id}`, "team", "queue", `«${node.name}»: состав команды недоступен или недопустим.`, "agents", { agentId: String(agent.id) }, "Исправить состав команды"); continue;
        }
        const key = scenarioStepKey(owner, versions.get(candidate) ?? null, node.id);
        definitions.set(key, snapshot.definitionVersion);
        if (node.type === "agent" && canOfferMcp(candidate)) {
          // A server model receives no worker lease. A later switch to a worker
          // must not attest to that server, even if it was the only agent.
          offers.set(key, isBinding(snapshot.model) ? null : offerSha256);
        }
        if (isBinding(snapshot.model)) {
          const connection = this.modelConnections.resolve(project, snapshot.model);
          if (!connection.local) {
            if (owner !== processId || (context.executionTrigger ?? trigger).kind !== "manual") {
              add(`external_trigger:${owner}:${node.id}`, "trigger", "queue",
                "Для внешней передачи запустите этот процесс вручную и подтвердите получателей.", "processes", stepTarget, "Проверить запуск");
            }
            const { name, provider, recipient } = connection;
            recipients.set(snapshot.model, { name, provider, recipient, reference: snapshot.model });
          }
          if (candidate.dataPolicy || ids.length || candidate.requiredTools?.length || snapshot.runtime !== "single")
            add(`server_model:${owner}:${node.id}`, "model", "queue", "Серверное подключение требует текстовый шаг без RAG, инструментов и sensitive-v1.", "models", {}, "Проверить подключение");
          continue;
        }
        const runtimeNodes = nodes.filter((item) => item.runtimes.has(snapshot.runtime)
          && (snapshot.runtime !== "langgraph" || item.runtimeProfiles.has(snapshot.runtimeConfig.profile))
          && !(item.row.trust_kind === "hardware_attested" && (ids.length > 0 || offered.length > 0)));
        if (!runtimeNodes.length) add(`agent_runtime:${owner}:${node.id}`, "runtime", "run", `«${node.name}»: нет свободного online worker для ${snapshot.runtime}/${snapshot.runtimeConfig.profile}.`, "nodes", { runtime: snapshot.runtime, profile: snapshot.runtimeConfig.profile }, "Подключить совместимый worker");
        const requiredModels = pinnedAgentModels(snapshot);
        const modelNodes = runtimeNodes.filter((item) => !item.models.length || requiredModels.every((model) => item.models.includes(model)));
        if (runtimeNodes.length && !modelNodes.length) {
          const closest = [...runtimeNodes].sort((left, right) => requiredModels.filter((model) => right.models.includes(model)).length - requiredModels.filter((model) => left.models.includes(model)).length)[0]!;
          const missing = requiredModels.filter((model) => !closest.models.includes(model));
          add(`agent_model:${owner}:${node.id}`, "model", "run", `«${node.name}»: на одном worker нужны все модели агента и команды: ${requiredModels.join(", ")}. На «${closest.row.name}» не хватает: ${missing.join(", ")}.`, "models", { model: missing[0]!, nodeId: String(closest.row.id) }, "Настроить модели команды");
        }
        let admittedNodes = modelNodes;
        if (candidate.dataPolicy) {
          if (snapshot.runtime !== "single") add(`data_runtime:${owner}:${node.id}`, "runtime", "queue", "Защищённый процесс требует single runtime.", "agents", { agentId: snapshot.id }, "Настроить агента");
          const classifying = node.type === "data_classification";
          // A single worker has to pass every gate, including router constraints.
          admittedNodes = modelNodes.flatMap(item => {
            if (parseJson<Record<string, string>>(item.row.labels_json, {}).dataPolicy !== "sensitive-v1") return [];
            const models = item.models.filter(model => {
              if (snapshot.model && snapshot.model !== model) return false;
              if (classifying) return this.dataPolicies.internal(String(item.row.id), model);
              const policy = this.dataPolicies.model(String(item.row.id), model);
              return policy?.zone === "internal" || policy?.zone === "cloud";
            });
            return models.length ? [{ ...item, models }] : [];
          });
          if (!admittedNodes.length) add(`data_model:${owner}:${node.id}`, "model", "run", classifying ? "Нужен внутренний классификатор со всеми пятью допусками." : "Нет допущенной модели ответа.", "models", {}, "Настроить допуски");
        }
        const retrievalNodes = candidate.dataPolicy && node.type === "agent" ? admittedNodes : admittedNodes.filter(item => {
          if (protectedEmbeddings.size && parseJson<Record<string, string>>(item.row.labels_json, {}).dataPolicy !== "sensitive-v1") return false;
          const embeddings = parseJson<string[]>(item.row.embedding_models_json, []);
          return embeddingModels.every(model => embeddings.includes(model)
            && (!protectedEmbeddings.has(model) || this.dataPolicies.internal(String(item.row.id), model)));
        });
        if (admittedNodes.length && !retrievalNodes.length) add(`embedding_worker:${owner}:${node.id}`, "embeddings", "run", `«${node.name}»: worker должен поддерживать embeddings выбранных знаний: ${embeddingModels.join(", ")}.`, "nodes", { embeddingModel: embeddingModels[0] ?? "" }, "Подключить embeddings на worker агента");
        const usesTools = offered.length > 0;
        const routedNode = router.enabled
          ? retrievalNodes.find((item) => this.routeAgentStage({ attempt: 0 }, snapshot, String(item.row.id), router, retrievalNodes, usesTools))
          : undefined;
        if (router.enabled && retrievalNodes.length && !routedNode) add(`model_router:${owner}:${node.id}`, "model", "run", `«${node.name}»: model router не допускает доступные модели.`, "models", { section: "policy" }, "Проверить policy model router");
        if (shadowConfig && this.decisionShadowEnabled) {
          // Observe the primary candidates (or current router selection); never
          // filter dispatch or turn an optional shadow check into a blocker.
          const shadowNodes = router.enabled ? (routedNode ? [routedNode] : []) : retrievalNodes;
          const supported = shadowNodes.filter((item) => supportsDecisionShadow(
            parseJson<Record<string, string>>(item.row.labels_json, {}).decisionShadow, shadowConfig)).length;
          if (!shadowNodes.length) {
            notices.push(`«${node.name}»: Сейчас нет подходящих свободных workers для локальной проверки. Основной шаг следует обычным правилам готовности.`);
          } else if (!supported) {
            notices.push(`«${node.name}»: Ни один из ${shadowNodes.length} подходящих workers не заявил совместимый профиль локальной проверки. Основной шаг может выполняться без неё.`);
          } else {
            notices.push(`«${node.name}»: Совместимый профиль локальной проверки заявлен у ${supported} из ${shadowNodes.length} подходящих workers.`
              + (supported < shadowNodes.length ? " Шаг может попасть на worker без этой поддержки; основной маршрут сохраняется." : ""));
          }
        }
      }
    }
    try { this.assertProjectQueueCapacity(project); }
    catch (error) { add("queue_capacity", "capacity", "queue", (error as Error).message, "fleet", { projectId: project, section: "policy" }, "Проверить квоту и размещение проекта"); }
    const active = this.db.prepare(`SELECT (SELECT COUNT(*) FROM stages WHERE status = 'running') + (SELECT COUNT(*) FROM knowledge_embedding_jobs WHERE status = 'running') AS global_count,
      (SELECT COUNT(*) FROM stages s JOIN runs r ON r.id = s.run_id WHERE s.status = 'running' AND r.project_id = ?) + (SELECT COUNT(*) FROM knowledge_embedding_jobs WHERE status = 'running' AND project_id = ?) AS project_count`).get(project, project) as Row;
    if ((schedulerMode === "sequential" && (context.fleet?.activeTasks ?? Number(active.global_count)) >= Number(this.getSetting("global_max_concurrency") ?? 1)) || Number(active.project_count) >= Number(projectRow.max_running_tasks)) add("scheduler_capacity", "capacity", "run", "Лимит одновременно выполняемых задач занят.", "runs", {}, "Открыть выполняемые задачи");
    if (trigger.kind === "schedule") {
      if (context.runtime.mode !== "temporal") add("trigger_runtime", "trigger", "queue", "Расписание требует включённого Temporal runtime.", "processes", { ...processTarget, tab: "triggers" }, "Настроить runtime и расписание");
      else if (context.scheduleError || !context.schedule || context.schedule.paused || !context.schedule.nextActionTimes.length) add("trigger_schedule", "trigger", "queue", "Расписание отсутствует, приостановлено или не имеет следующего запуска.", "processes", { ...processTarget, tab: "triggers" }, "Проверить расписание");
    } else if (trigger.kind === "webhook") {
      const webhook = processId ? this.listProcessWebhooks(processId, project).find((item) => item.id === trigger.webhookId && item.kind === "start" && item.enabled) : null;
      if (!webhook) add("trigger_webhook", "trigger", "queue", "Выбранный стартовый webhook недоступен или выключен.", "processes", { ...processTarget, tab: "triggers", webhookId: trigger.webhookId }, "Настроить стартовый webhook");
    }
    if (processId && version !== null && trigger.kind !== "manual" && Number(this.getProcess(processId, project)?.publishedVersion) !== version) {
      add("trigger_version", "version", "queue", "Этот trigger запускает последнюю опубликованную версию. Выбранный pin отличается от неё.", "processes", { ...processTarget, tab: "readiness" }, "Проверить текущую версию trigger");
    }
    const documents = ids.length ? this.db.prepare(`SELECT d.id, d.collection_id, d.content_sha256, d.updated_at, d.extraction_revision FROM knowledge_documents d JOIN knowledge_collections c ON c.id = d.collection_id WHERE c.project_id = ? AND d.collection_id IN (${ids.map(() => "?").join(",")}) ORDER BY d.id`).all(project, ...ids) : [];
    // A completed local run does not verify Temporal (or vice versa). Live
    // connectivity governs admission only and must not reset past evidence.
    const runtime = context.runtime.mode;
    const source = context.executionTrigger ?? trigger;
    const schedule = source.kind === "schedule" && !context.scheduleError ? context.schedule?.[scheduleEvidence] : undefined;
    const delivery = context.executionTrigger?.kind === "schedule" ? context.delivery : undefined;
    if (trigger.kind === "schedule" && context.schedule && !context.scheduleError && !schedule) {
      notices.push("Расписание создано без отметки версии. Сохраните его заново и дождитесь завершения нового запуска для подтверждения доставки.");
    }
    const scope = sha256Text(JSON.stringify({ processId, version, runtime, graphs, trigger: source, ids,
      scheduleRevision: source.kind === "schedule" ? (delivery?.revision ?? schedule?.revision ?? null) : undefined,
      deployment: context.deployment ? { contractVersion: context.deployment.contractVersion, profile: context.deployment.profile,
        authenticationMode: context.deployment.authentication.mode, stateStore: context.deployment.stateStore } : undefined,
      agents: snapshots.map(({ capturedAt: _captured, source: _source, ...snapshot }) => snapshot),
      knowledge: knowledge.map((row) => ({ id: row.id, model: row.embedding_model, updatedAt: row.updated_at })), documents,
      tools: tools.signatures.map(signature => sha256Text(canonicalJson(signature))), httpCredentials,
      offers: offers.size ? [...offers] : undefined }));
    // Only a parent Run reported by this Schedule can confirm delivery.
    // Keep the API fingerprint stable across ticks and persist only a digest.
    const receipt = (runId: string) => sha256Text(scope + ":" + runId);
    const fingerprint = delivery ? receipt(delivery.runId) : scope;
    const eligible = new Set(source.kind === "schedule" ? (schedule?.recentRunIds.map(receipt) ?? []) : [scope]);
    const evidence = processId && version !== null && eligible.size ? (this.db.prepare(`SELECT e.data_json, pi.id, pi.run_id, pi.completed_at FROM events e JOIN process_instances pi ON pi.run_id = e.run_id
      JOIN runs r ON r.id = pi.run_id WHERE e.type = 'process.scenario.started' AND r.project_id = ? AND pi.process_id = ?
      AND pi.process_version = ? AND pi.runtime = ? AND pi.status = 'completed'
      AND (pi.runtime = 'database' OR EXISTS (
        SELECT 1 FROM events observed WHERE observed.run_id = pi.run_id AND observed.type = 'process.scenario.temporal_observed'
      )) ORDER BY pi.completed_at DESC`)
      .all(project, processId, version, runtime) as Row[])
      .find((row) => eligible.has(parseJson<{ fingerprint?: string }>(row.data_json, {}).fingerprint ?? "")
        && this.matchesScenarioSteps(String(row.id), project, definitions, offers)) : undefined;
    const verification = evidence ? { runtime, instanceId: String(evidence.id), runId: String(evidence.run_id), completedAt: String(evidence.completed_at), href: `#runs/${encodeURIComponent(String(evidence.run_id))}` } : null;
    if (hasShadow) notices.push("Доступность модели и точное совпадение профиля проверяются при вызове. Успешный основной сценарий не подтверждает качество локальных проверок.");
    const queueable = processId !== null && !blockers.some((item) => item.blocks === "queue");
    const externalModels = [...recipients.values()];
    return { checkedAt: nowIso(), processId, version, ...(externalModels.length ? {externalModels} : {}), ...(graph.dataPolicy ? { dataPolicy: graph.dataPolicy } : {}),
      saved: processId !== null, queueable, runnableNow: queueable && blockers.length === 0,
      scenarioVerified: verification !== null, verification, fingerprint, blockers, notices: [...new Set(notices)],
      ...(context.deployment ? { deployment: context.deployment } : {}) };
  }

  startScheduledProcess(
    processId: string, input: StartProcessInput, projectId: string, idempotencyKey: unknown,
    context?: ScenarioPreflightContext,
  ): { instanceId: string; processId: string; projectId: string } | null {
    if (typeof idempotencyKey !== "string" || !/^agat-scheduled-v1:[a-f0-9]{64}$/.test(idempotencyKey)) {
      throw new Error("scheduled-start требует Idempotency-Key формата agat-scheduled-v1:<sha256>");
    }
    if (!this.temporalProcesses) throw new Error("Расписания процессов требуют включённого Temporal runtime");
    const project = this.requireProject(projectId);
    const requestSha256 = sha256Text(canonicalJson({ processId, input }));
    return this.transaction(() => {
      // SQLite serializes writers with BEGIN IMMEDIATE. The project lock gives
      // concurrent PostgreSQL coordinators the same check/create/record boundary.
      this.db.prepare(`SELECT id FROM projects WHERE id = ?${this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : ""}`).get(project);
      const receipt = this.db.prepare(`SELECT request_sha256, response_json, cancel_requested_at FROM process_scheduled_start_receipts
        WHERE project_id = ? AND idempotency_key = ?`).get(project, idempotencyKey) as Row | undefined;
      if (receipt) {
        if (receipt.request_sha256 !== requestSha256) {
          throw new ScheduledStartConflictError("Idempotency-Key уже использован для другого scheduled-start запроса");
        }
        if (receipt.cancel_requested_at !== null) {
          throw new ScheduledStartCancelledError("Запуск по расписанию отменён");
        }
        // Return the committed identity even after publication/config changes or
        // run retention. Never recreate a deleted run for an old Activity retry.
        return JSON.parse(String(receipt.response_json)) as { instanceId: string; processId: string; projectId: string };
      }
      const instance = this.startProcess(processId, input, project, {
        ...(context ?? { runtime: { mode: "temporal", connected: true }, mcpEnabled: true }),
        executionTrigger: { kind: "schedule" },
      });
      if (!instance) return null;
      const response = { instanceId: String(instance.id), processId, projectId: project };
      this.db.prepare("UPDATE process_instances SET workflow_start_owner = 'temporal_parent' WHERE id = ?").run(response.instanceId);
      this.db.prepare(`INSERT INTO process_scheduled_start_receipts(
        project_id, idempotency_key, request_sha256, response_json, created_at
      ) VALUES (?, ?, ?, ?, ?)`).run(project, idempotencyKey, requestSha256, JSON.stringify(response), nowIso());
      return response;
    });
  }

  cancelScheduledProcess(
    processId: string, input: StartProcessInput, projectId: string, idempotencyKey: unknown,
  ): DurableProcessState | null {
    if (typeof idempotencyKey !== "string" || !/^agat-scheduled-v1:[a-f0-9]{64}$/.test(idempotencyKey)) {
      throw new Error("scheduled-cancel требует Idempotency-Key формата agat-scheduled-v1:<sha256>");
    }
    if (!this.temporalProcesses) throw new Error("Расписания процессов требуют включённого Temporal runtime");
    const project = this.requireProject(projectId);
    const requestSha256 = sha256Text(canonicalJson({ processId, input }));
    return this.transaction(() => {
      // Share the creation lock. A request whose HTTP handler arrives after
      // cancellation must observe the durable intent before creating a run.
      this.db.prepare(`SELECT id FROM projects WHERE id = ?${this.stateStoreDriver === "postgresql" ? " FOR UPDATE" : ""}`).get(project);
      const receipt = this.db.prepare(`SELECT request_sha256, response_json FROM process_scheduled_start_receipts
        WHERE project_id = ? AND idempotency_key = ?`).get(project, idempotencyKey) as Row | undefined;
      if (receipt && receipt.request_sha256 !== requestSha256) {
        throw new ScheduledStartConflictError("Idempotency-Key уже использован для другого scheduled-start запроса");
      }
      const timestamp = nowIso();
      if (receipt) {
        this.db.prepare(`UPDATE process_scheduled_start_receipts SET cancel_requested_at = COALESCE(cancel_requested_at, ?)
          WHERE project_id = ? AND idempotency_key = ?`).run(timestamp, project, idempotencyKey);
      } else {
        this.db.prepare(`INSERT INTO process_scheduled_start_receipts(
          project_id, idempotency_key, request_sha256, response_json, cancel_requested_at, created_at
        ) VALUES (?, ?, ?, 'null', ?, ?)`).run(project, idempotencyKey, requestSha256, timestamp, timestamp);
      }
      // JSON null records cancellation before creation. A retained receipt may
      // also refer to a run already removed by retention; never recreate it.
      const identity = receipt ? JSON.parse(String(receipt.response_json)) as { instanceId: string } | null : null;
      return identity ? this.temporalProcessCancel(identity.instanceId, project) : null;
    });
  }

  /** Serialize process admission with changes that could strand the new run.
   * The caller holds a write transaction. Read-only previews take no such locks. */
  private preflightProcessWrite(processId: string, version: number, project: string, ids: string[], context?: ScenarioPreflightContext) {
    let busy = false;
    if (ids.length && this.stateStoreDriver === "postgresql") {
      this.db.prepare("SELECT id FROM projects WHERE id = ? FOR UPDATE").get(project);
      // Uploads may already own the collection and need the project FK. Never
      // wait behind them. Read documents in a fresh statement after this lock.
      const group = ids.map(() => "?").join(",");
      const locked = this.db.prepare(`SELECT id FROM knowledge_collections
        WHERE project_id = ? AND id IN (${group}) ORDER BY id FOR SHARE SKIP LOCKED`).all(project, ...ids);
      busy = locked.length !== ids.length;
      if (!busy) {
        // Embedding failure and lease expiry update the document independently
        // of the collection. Compare against the same snapshot to detect any
        // skipped writer, then reread readiness under these locks.
        const row = this.db.prepare(`WITH locked AS (
          SELECT id FROM knowledge_documents WHERE collection_id IN (${group}) AND status <> 'ready'
          ORDER BY id FOR SHARE SKIP LOCKED
        ) SELECT (SELECT COUNT(*) FROM locked) AS held,
          (SELECT COUNT(*) FROM knowledge_documents WHERE collection_id IN (${group}) AND status <> 'ready') AS needed`
        ).get(...ids, ...ids)!;
        busy = Number(row.held) !== Number(row.needed);
      }
    }
    const result = this.preflightProcess(processId, { version, knowledgeCollectionIds: ids }, project, context)!;
    if (busy && !result.blockers.some(item => item.code.startsWith("knowledge_missing:"))) {
      throw new ScenarioPreflightError({ ...result, runnableNow: false, queueable: false, blockers: [{
        code: "knowledge_busy", category: "knowledge", blocks: "queue",
        message: "Документы обновляются. Через несколько секунд проверьте готовность ещё раз.",
        recovery: {label: "Проверить коллекции", href: recoveryLink("knowledge", {})},
      }, ...result.blockers] });
    }
    return result;
  }

  startProcess(processId: string, input: StartProcessInput, projectId = "default", context?: ScenarioPreflightContext, files?: PreparedSanitizationFiles): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const processInput = typeof input.input === "string" ? input.input.trim() : "";
    if (!processInput) throw new Error("Входные данные процесса обязательны");
    if (processInput.length > 100_000) throw new Error("Входные данные процесса: максимум 100000 символов");
    if (input.startMode !== undefined && input.startMode !== "queue" && input.startMode !== "now") throw new Error("startMode должен быть queue или now");
    return this.transaction(() => {
      const process = this.getProcess(processId, project);
      if (!process) return null;
      const version = input.version === undefined ? Number(process.publishedVersion) : input.version;
      const graph = this.getProcessVersion(processId, version, project)?.graph as ProcessGraph | undefined;
      if (graph?.allowPartialStart === false && input.startNodeId) throw new Error(graph.dataPolicy ? "Нельзя пропустить классификацию данных. Запустите процесс со стартового шага." : "Этот процесс требует полного прохождения с согласованием. Запустите его со стартового шага.");
      const knowledgeCollectionIds = normalizeKnowledgeCollectionIds(input.knowledgeCollectionIds ?? graph?.requiredKnowledgeCollectionIds);
      const preflight = this.preflightProcessWrite(processId, version, project, knowledgeCollectionIds, context);
      if (!preflight.queueable || (input.startMode === "now" && !preflight.runnableNow)) throw new ScenarioPreflightError(preflight);
      const instance = this.startProcessLocked(processId, { ...input, input: processInput }, project, { knowledgeCollectionIds, version, files });
      if (instance && !input.startNodeId) this.addEvent(String(instance.runId), null, null, "info", "process.scenario.started", "Начата проверка сценария", { fingerprint: preflight.fingerprint, processId, version, runtime: instance.runtime });
      return instance;
    });
  }

  private startProcessLocked(
    processId: string,
    input: StartProcessInput,
    project: string,
    options: {
      knowledgeCollectionIds: string[];
      version?: number;
      runtime?: "database" | "temporal" | "embedded";
      replayOfInstanceId?: string | null;
      replayMode?: "safe" | "live";
      parentRunId?: string;
      files?: PreparedSanitizationFiles;
    },
  ): Record<string, unknown> | null {
      if (typeof input.input !== "string") throw new Error("Входные данные процесса должны быть строкой");
      const processInput = input.input.trim();
      if (!processInput) throw new Error("Входные данные процесса обязательны");
      if (processInput.length > 100_000) throw new Error("Входные данные процесса: максимум 100000 символов");
      checkStoredText(processInput, "Входные данные процесса");
      const knowledgeCollectionIds = options.knowledgeCollectionIds;
      const process = this.db.prepare("SELECT * FROM processes WHERE id = ? AND project_id = ?").get(processId, project) as Row | undefined;
      if (!process) return null;
      const version = options.version ?? Number(process.published_version);
      if (version < 1) throw new Error("Сначала опубликуйте процесс");
      const versionRow = this.db
        .prepare("SELECT * FROM process_versions WHERE process_id = ? AND version = ?")
        .get(processId, version) as Row | undefined;
      if (!versionRow) throw new Error("Опубликованная версия процесса не найдена");
      const graph = parseJson<ProcessGraph>(versionRow.graph_json, { nodes: [], edges: [] });
      if (!graph.dataPolicy && (input.inputIsPublic !== undefined || input.dataCategories !== undefined)) {
        throw new Error("Поля inputIsPublic и dataCategories требуют опубликованной версии с политикой sensitive-v1");
      }
      // Check before child insertion. A nested rejection must commit the already
      // completed parent step without creating an orphan run.
      const providerTargets = graph.nodes.flatMap(node => {
        if (node.type !== "agent" && node.type !== "data_classification") return [];
        const model = this.effectiveAgentRow(node.config.agentId ?? "", project)?.model;
        if (node.config.outputContract && isBinding(model)) throw new IncompatibleServerModel(SERVER_REPORT_CONSTRAINT);
        return isBinding(model) ? [model] : [];
      });
      if (providerTargets.length && (graph.dataPolicy || knowledgeCollectionIds.length || graph.requiredTools?.length))
        throw new IncompatibleServerModel("Серверное подключение несовместимо с RAG, инструментами и sensitive-v1");
      let protectedTarget: AgentExecutionSnapshot | undefined;
      if (graph.dataPolicy) {
        if (!this.getDataPolicySettings().enabled) throw new Error("Новые защищённые запуски приостановлены");
        if (options.runtime === "embedded") throw new Error("Защищённый процесс v1 запускается отдельно, без subprocess");
        if (options.replayOfInstanceId && input.dataCategories === undefined) {
          throw new Error("Нет исходных отметок защиты данных для повторного запуска");
        }
        normalizeProcessGraph(graph, this.knownAgentIds(project));
        if (input.startNodeId) throw new Error("Нельзя пропустить классификацию данных");
        this.dataPolicies.assertCollections(knowledgeCollectionIds, project);
        for (const node of graph.nodes.filter(n => n.type === "agent" || n.type === "data_classification")) {
          const agent = this.effectiveAgentRow(node.config.agentId!, project);
          if (!agent) throw new Error("Агент защищённого процесса не найден");
          const snapshot = this.captureAgentSnapshot(processAgentForNode(agent, node), "process_queue", project);
          if (isBinding(snapshot.model)) throw new IncompatibleServerModel("Серверное подключение несовместимо с sensitive-v1");
          if (snapshot.runtime !== "single") throw new Error("Защищённый процесс поддерживает только single runtime");
          if (node.type === "agent") protectedTarget = snapshot;
        }
        if (!protectedTarget) throw new Error("У защищённого процесса нет модели ответа");
      }
      if (options.files) {
        const sanitizer = fileSanitizationNode(graph);
        if (input.startNodeId || !sanitizer || options.files.nodeId !== sanitizer.id
          || options.files.inputSha256 !== fileInputSha256(processInput)
          || options.files.settingsSha256 !== fileSettingsSha256(sanitizer.config.sanitization)) {
          throw new Error("Подготовленные файлы не соответствуют входу или настройкам процесса");
        }
      }
      const inputContract = graph.nodes.find((node) => node.type === "start")?.config.inputContract;
      const inputReceipt = inputContract === undefined ? null : (() => {
        const contract = normalizeBusinessInputContract(inputContract);
        if (input.startNodeId) throw new BusinessInputValidationError("partial_start_not_allowed");
        return validateBusinessReportInput(processInput, contract);
      })();
      const runId = randomUUID();
      const instanceId = randomUUID();
      const timestamp = nowIso();
      const priority = clampInteger(input.priority, 0, 100, 50);
      const resultDestination = normalizeResultDestination(input.resultDestination);
      const artifactPath = resultDestination === "artifacts" ? normalizeArtifactPath(input.artifactPath) : "";
      const hasApproval = graph.nodes.some((node) =>
        node.type === "approval" || (node.type === "agent" && node.config.approvalRequired === true)
      );
      const placement = this.assertProjectQueueCapacity(project);
      const runTrace = this.telemetry.startRun({ runId, projectId: project });
      if (this.transactionDepth > 0) this.transactionProcessSpans.add(runId);
    try {
      this.db
        .prepare(`
          INSERT INTO runs(
            id, name, input, status, execution_mode, priority, approval_required,
            result_destination, artifact_path, created_at, updated_at
            , project_id, knowledge_collection_ids_json, queue_name, region, residency_domain, trace_id, root_span_id
          ) VALUES (?, ?, ?, 'queued', 'sequential', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          runId,
          String(versionRow.name),
          processInput,
          priority,
          hasApproval ? 1 : 0,
          resultDestination,
          artifactPath,
          timestamp,
          timestamp,
          project,
          JSON.stringify(knowledgeCollectionIds),
          String(placement.queue_name),
          String(placement.home_region),
          String(placement.residency_domain),
          runTrace.traceId,
          runTrace.spanId,
        );
      this.runIdentityGuard?.bindRun(runId, project, options.parentRunId);
      this.modelConnections.approve(project, runId, providerTargets, input.publicModelContext);
      this.db
        .prepare(`
          INSERT INTO process_instances(
            id, process_id, process_version, run_id, graph_json, status,
            loop_counts_json, transition_count, runtime, workflow_id,
            replay_of_instance_id, replay_mode, sanitization_files_json,
            created_at, updated_at, started_at
          ) VALUES (?, ?, ?, ?, ?, 'queued', '{}', 0, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          instanceId,
          processId,
          version,
          runId,
          JSON.stringify(graph),
          options.runtime ?? (this.temporalProcesses ? "temporal" : "database"),
          (options.runtime ?? (this.temporalProcesses ? "temporal" : "database")) === "temporal"
            ? `agat-process-${instanceId}`
            : null,
          options.replayOfInstanceId ?? null,
          options.replayMode ?? "live",
          options.files ? JSON.stringify(options.files) : null,
          timestamp,
          timestamp,
          timestamp,
        );
      if (protectedTarget) this.dataPolicies.initialize(runId, project, input, protectedTarget);
      this.addEvent(runId, null, null, "info", "run.created", "Экземпляр процесса добавлен в очередь", {
        processId,
        processInstanceId: instanceId,
        processVersion: version,
        priority,
        resultDestination,
        artifactPath: artifactPath || null,
        knowledgeCollectionIds,
        replayOfInstanceId: options.replayOfInstanceId ?? null,
        replayMode: options.replayMode ?? "live",
      });
      this.addEvent(runId, null, null, "info", "process.instance.started", `Запущен процесс v${version}`, {
        processId,
        processInstanceId: instanceId,
        processVersion: version,
      });
      if (inputReceipt) this.addEvent(runId, null, null, "info", "business.input.validated",
        "Входные данные проверены по закреплённому контракту", inputReceipt);
      const requestedStartNodeId = typeof input.startNodeId === "string" ? input.startNodeId.trim() : "";
      const start = requestedStartNodeId
        ? graph.nodes.find((node) => node.id === requestedStartNodeId)
        : graph.nodes.find((node) => node.type === "start");
      if (!start) {
        this.failProcessInstance(instanceId, runId, requestedStartNodeId
          ? "Выбранный стартовый шаг отсутствует в опубликованной версии"
          : "В опубликованной версии отсутствует старт");
      } else {
        if (requestedStartNodeId) {
          this.addEvent(runId, null, null, "info", "process.instance.resumed_from_node", `Запуск продолжен с шага «${start.name}»`, {
            processInstanceId: instanceId,
            processNodeId: start.id,
          });
        }
        const tokenId = randomUUID();
        this.db.prepare(`
          INSERT INTO process_tokens(
            id, instance_id, parent_token_id, fork_node_id, branch_edge_id,
            current_node_id, last_output, status, created_at, updated_at
          ) VALUES (?, ?, NULL, NULL, NULL, ?, ?, 'active', ?, ?)
        `).run(tokenId, instanceId, start.id, requestedStartNodeId ? processInput : null, timestamp, timestamp);
        this.advanceProcessToken(instanceId, tokenId, start.id, requestedStartNodeId ? processInput : null);
      }
      return this.getProcessInstance(instanceId, project)!;
    } catch (error) {
      this.telemetry.endRun(runId, { status: "failed", errorType: error instanceof Error ? error.name : "Error" });
      throw error;
    }
  }

  replayProcessInstance(
    instanceId: string,
    input: ReplayProcessInstanceInput,
    projectId = "default",
    context?: ScenarioPreflightContext,
  ): Record<string, unknown> | null {
    const project = this.requireProject(projectId);
    const mode = input.mode ?? "safe";
    if (mode !== "safe" && mode !== "live") throw new Error("Неизвестный режим replay процесса");
    return this.transaction(() => {
      const source = this.db.prepare(`
        SELECT pi.id, pi.run_id, pi.process_id, pi.process_version, pi.status, pi.sanitization_files_json IS NOT NULL AS has_prepared_files,
               r.input AS run_input, r.priority, r.result_destination, r.artifact_path,
               r.knowledge_collection_ids_json, policy.input_public, policy.declared_json
        FROM process_instances pi
        JOIN runs r ON r.id = pi.run_id
        JOIN processes p ON p.id = pi.process_id
        LEFT JOIN request_data_runs policy ON policy.run_id = r.id AND policy.project_id = p.project_id
        WHERE pi.id = ? AND p.project_id = ?
      `).get(instanceId, project) as Row | undefined;
      if (!source) return null;
      if (!["completed", "failed", "cancelled"].includes(String(source.status))) {
        throw new Error("Replay доступен только для завершённого экземпляра");
      }
      const knowledgeCollectionIds = this.requireKnowledgeCollectionIds(
        project, parseJson<string[]>(source.knowledge_collection_ids_json, []));
      const unavailable = context?.runtime.connected === false
        || context?.deployment?.capabilities.some(item => item.operation === "processes" && !item.available);
      if (knowledgeCollectionIds.length || unavailable) {
        // Replay retains its own rules for tools and side effects. Both modes
        // require a reachable engine even when there are no knowledge sources.
        const state = this.preflightProcessWrite(String(source.process_id), Number(source.process_version), project, knowledgeCollectionIds, context);
        if (unavailable || state.blockers.some(item => item.blocks === "queue" &&
          (item.category === "knowledge" || item.code.startsWith("knowledge_index_failed:")))) throw new ScenarioPreflightError(state);
      }
      const replay = this.startProcessLocked(
        String(source.process_id),
        {
          input: String(source.run_input),
          // Only the user's declarations carry over. Rebuild and classify the
          // actual context for the new attempt, even when replay mode is safe.
          ...(typeof source.declared_json === "string" ? {
            inputIsPublic: source.input_public === 1,
            dataCategories: JSON.parse(source.declared_json),
          } : {}),
          priority: clampInteger(input.priority, 0, 100, Number(source.priority)),
          resultDestination: normalizeResultDestination(source.result_destination),
          artifactPath: String(source.artifact_path ?? ""),
          knowledgeCollectionIds,
        },
        project,
        {
          knowledgeCollectionIds,
          version: Number(source.process_version),
          runtime: this.temporalProcesses ? "temporal" : "database",
          replayOfInstanceId: instanceId,
          replayMode: mode,
          files: this.preparedProcessFiles(source),
        },
      );
      if (replay) {
        reportReplayed(this, project, String(source.run_id), String(replay.runId));
        this.addEvent(String(replay.runId), null, null, "info", "process.instance.replayed", `Replay экземпляра ${instanceId}`, {
          sourceInstanceId: instanceId,
          replayInstanceId: replay.id,
          processVersion: source.process_version,
          mode,
        });
      }
      return replay;
    });
  }

  testProcessNode(input: TestProcessNodeInput, projectId = "default", processId?: string): TestProcessNodeResult {
    const process = processId ? this.getProcess(processId, projectId) : null;
    if (input.node?.type === "data_classification" || (input.node?.type !== "data_sanitization" && (process?.draftGraph as ProcessGraph | undefined)?.dataPolicy)) {
      throw new Error("Для проверки защищённого шага запустите весь процесс с классификацией");
    }
    const project = this.requireProject(projectId);
    const testInput = typeof input.input === "string" ? input.input.trim() : "";
    if (!testInput) throw new Error("Тестовые входные данные обязательны");
    if (testInput.length > 100_000) throw new Error("Тестовые входные данные: максимум 100000 символов");
    const node = normalizeProcessDraftGraph({ nodes: [input.node], edges: [] }, this.knownAgentIds(project)).nodes[0];
    if (!node) throw new Error("Шаг для тестирования не найден");

    if (node.type === "data_sanitization") {
      return { kind: "evaluated", runId: null, status: "completed", branch: "default",
        output: sanitizeProcessData(node.config.sanitization, testInput, testInput).output };
    }

    if (node.type === "agent") {
      const agentId = node.config.agentId;
      if (!agentId) throw new Error("Для тестового шага выберите агента");
      // A second replica must never see the test before its prompt and validation
      // descriptor are pinned. Use the snapshot captured for this exact run.
      return this.transaction(() => {
        if (node.config.outputContract && isBinding(this.effectiveAgentRow(agentId, project)?.model)) {
          throw new IncompatibleServerModel(SERVER_REPORT_CONSTRAINT);
        }
        const created = this.createRun({
          name: `Тест шага · ${node.name || "Агент"}`,
          input: testInput, executionMode: "sequential", priority: 50, approvalRequired: false,
          agentIds: [agentId], resultDestination: "history",
        }, project);
        const stage = this.db.prepare("SELECT id, agent_snapshot_json FROM stages WHERE run_id = ? AND position = 0").get(created.id) as Row;
        let snapshot = parseAgentSnapshot(stage.agent_snapshot_json);
        if (!snapshot) throw new Error("Не удалось зафиксировать конфигурацию агента");
        if (node.config.outputContract) {
          if (isBinding(snapshot.model)) throw new IncompatibleServerModel(SERVER_REPORT_CONSTRAINT);
          snapshot = deriveAgentSnapshot(snapshot, "process_queue", snapshot.capturedAt, snapshot.model,
            businessOutputSystemPrompt(snapshot.systemPrompt, node.config.outputContract));
        }
        this.db.prepare("UPDATE stages SET process_node_id = ?, activity_json = ?, agent_snapshot_json = ? WHERE id = ?").run(
          node.id, JSON.stringify({
            ...(node.config.decisionShadow ? {decisionShadowConfig: node.config.decisionShadow} : {}),
            ...(node.config.outputContract ? {businessOutputContract: businessOutputContractDescriptor(node.config.outputContract)} : {}),
          }), JSON.stringify(snapshot), String(stage.id),
        );
        this.addEvent(created.id, String(stage.id), null, "info", "process.node.test.created", `Создан тест шага «${node.name}»`, {
          processNodeId: node.id, agentId,
        });
        return {kind: "queued", runId: created.id, status: created.status, output: "", branch: null};
      });
    }

    if (node.type === "http") {
      if (node.config.credentialId && !this.httpCredentialData(node.config.credentialId, project)) {
        throw new Error("Credentials HTTP-шага не найдены");
      }
      const context = { input: testInput, lastOutput: testInput, loopCounts: {} };
      const created = this.createRun({
        name: `Тест шага · ${node.name || "HTTP"}`,
        input: testInput,
        executionMode: "sequential",
        priority: 50,
        approvalRequired: false,
        agentIds: ["__agat_system__"],
        resultDestination: "history",
      }, project);
      const activity = {
        credentialId: node.config.credentialId ?? "",
        request: {
          method: node.config.method ?? "GET",
          url: renderProcessTemplate(node.config.url ?? "", context),
          headers: Object.fromEntries(Object.entries(node.config.headers ?? {}).map(([name, value]) => [
            name,
            renderProcessTemplate(value, context),
          ])),
          body: ["GET", "DELETE"].includes(node.config.method ?? "GET")
            ? null
            : renderProcessTemplate(node.config.body ?? "", context),
          timeoutSeconds: node.config.timeoutSeconds ?? 30,
        },
      };
      const stage = this.db.prepare("SELECT id FROM stages WHERE run_id = ? ORDER BY position LIMIT 1").get(created.id) as Row;
      this.db.prepare(`
        UPDATE stages SET process_node_id = ?, stage_kind = 'http', stage_input = ?, activity_json = ? WHERE id = ?
      `).run(node.id, testInput, JSON.stringify(activity), String(stage.id));
      this.addEvent(created.id, String(stage.id), null, "info", "process.node.test.created", `Создан тест HTTP-шага «${node.name}»`, {
        processNodeId: node.id,
        method: activity.request.method,
        urlHost: this.safeUrlHost(activity.request.url),
      });
      return { kind: "queued", runId: created.id, status: created.status, output: "", branch: null };
    }

    if (node.type === "transform") {
      return {
        kind: "evaluated",
        runId: null,
        status: "completed",
        output: renderProcessTemplate(node.config.template ?? "", {
          input: testInput,
          lastOutput: testInput,
          loopCounts: {},
        }),
        branch: "default",
      };
    }

    if (node.type === "artifact") {
      if (node.config.reportFormat) throw new Error("Предпросмотр бизнес-отчёта требует выполнения процесса с доступными источниками");
      const content = renderProcessTemplate(node.config.artifactContent ?? "", {
        input: testInput,
        lastOutput: testInput,
        loopCounts: {},
      });
      return {
        kind: "evaluated",
        runId: null,
        status: "completed",
        output: `Предпросмотр ${node.config.artifactName || "artifact.txt"}\n\n${content}`,
        branch: "default",
      };
    }

    if (node.type === "wait" || node.type === "approval") {
      return {
        kind: "evaluated",
        runId: null,
        status: "completed",
        output: node.type === "wait"
          ? `Ожидание настроено на ${node.config.waitSeconds ?? 60} сек.`
          : (node.config.approvalMessage || "Потребуется решение оператора"),
        branch: "default",
      };
    }

    if (node.type === "condition" || node.type === "loop") {
      const matched = evaluateProcessCondition(node.config.condition!, testInput);
      const branch: ProcessBranch = node.type === "condition"
        ? (matched ? "true" : "false")
        : (matched ? "repeat" : "exit");
      return {
        kind: "evaluated",
        runId: null,
        status: "completed",
        output: matched ? "Условие выполнено" : "Условие не выполнено",
        branch,
      };
    }

    return {
      kind: "passthrough",
      runId: null,
      status: "completed",
      output: testInput,
      branch: node.type === "start" ? "default" : null,
    };
  }

  listProcessInstances(limit = 100, projectId = "default"): Array<Record<string, unknown>> {
    const project = normalizeProjectId(projectId);
    const rows = this.db
      .prepare(`
        SELECT ${PROCESS_INSTANCE_FIELDS}, p.name AS process_name, r.name AS run_name, r.input AS run_input
        FROM process_instances pi
        JOIN processes p ON p.id = pi.process_id
        JOIN runs r ON r.id = pi.run_id
        WHERE p.project_id = ?
        ORDER BY
          CASE pi.status
            WHEN 'running' THEN 0
            WHEN 'compensating' THEN 1
            WHEN 'queued' THEN 2
            WHEN 'waiting_approval' THEN 3
            WHEN 'waiting_external' THEN 4
            ELSE 5
          END,
          pi.created_at DESC
        LIMIT ?
      `)
      .all(project, clampInteger(limit, 1, 500, 100)) as Row[];
    return rows.map((row) => this.processInstanceDto(row));
  }

  getDecisionShadowCohort(processId: string, rawScope: unknown, projectId = "default") {
    const project = normalizeProjectId(projectId);
    const observedAt = nowIso();
    const scope = cohortScope(rawScope, observedAt);
    return this.readSnapshot("Decision cohort", () => {
      const version = this.db.prepare(`SELECT pv.version FROM process_versions pv
        JOIN processes p ON p.id = pv.process_id
        WHERE p.id = ? AND p.project_id = ? AND pv.version = ?`).get(processId, project, scope.processVersion);
      if (!version) return null;
      const params = [processId, project, scope.processVersion, scope.startAt, scope.endAt];
      const instances = this.db.prepare(`SELECT pi.id, pi.run_id, pi.process_version, pi.status, pi.created_at,
          pi.replay_of_instance_id, pi.replay_mode, r.project_id AS run_project_id
        FROM process_instances pi JOIN processes p ON p.id = pi.process_id LEFT JOIN runs r ON r.id = pi.run_id
        WHERE pi.process_id = ? AND p.project_id = ? AND pi.process_version = ? AND pi.created_at >= ? AND pi.created_at < ?
        ORDER BY pi.created_at, pi.id LIMIT ?`).all(...params, COHORT_LIMITS.instances + 1) as Row[];
      if (instances.length > COHORT_LIMITS.instances) throw new Error("Decision cohort instance limit exceeded; no partial export");
      if (instances.some(row => row.run_project_id !== project)) throw new Error("Decision cohort has an inconsistent run/project binding");
      const stages = this.db.prepare(`SELECT s.id, s.run_id, s.status, s.attempt, s.lease_id, s.lease_expires_at, s.activity_json
        FROM stages s JOIN process_instances pi ON pi.run_id = s.run_id JOIN processes p ON p.id = pi.process_id
        WHERE pi.process_id = ? AND p.project_id = ? AND pi.process_version = ? AND pi.created_at >= ? AND pi.created_at < ?
        ORDER BY pi.created_at, pi.id, s.position, s.id LIMIT ?`).all(...params, COHORT_LIMITS.stages + 1) as Row[];
      if (stages.length > COHORT_LIMITS.stages) throw new Error("Decision cohort stage limit exceeded; no partial export");
      return cohortEnvelope(project, processId, scope, observedAt, this.db.dialect, instances, stages);
    });
  }

  getProcessInstance(instanceId: string, projectId = "default"): Record<string, unknown> | null {
    const project = normalizeProjectId(projectId);
    const row = this.db
      .prepare(`
        SELECT ${PROCESS_INSTANCE_FIELDS}, p.name AS process_name, r.name AS run_name, r.input AS run_input
        FROM process_instances pi
        JOIN processes p ON p.id = pi.process_id
        JOIN runs r ON r.id = pi.run_id
        WHERE pi.id = ? AND p.project_id = ?
      `)
      .get(instanceId, project) as Row | undefined;
    return row ? this.processInstanceDto(row) : null;
  }

  listActiveDurableProcesses(): DurableProcessStart[] {
    return (this.db.prepare(`
      SELECT pi.id, pi.process_id, p.project_id, r.priority
      FROM process_instances pi
      JOIN processes p ON p.id = pi.process_id
      JOIN runs r ON r.id = pi.run_id
      WHERE pi.runtime = 'temporal' AND pi.workflow_start_owner = 'coordinator'
        AND pi.status IN ('queued', 'running', 'waiting_approval', 'waiting_external', 'compensating')
      ORDER BY pi.created_at ASC
    `).all() as Row[]).map((row) => ({
      instanceId: String(row.id),
      processId: String(row.process_id),
      projectId: String(row.project_id),
      priority: Number(row.priority),
    }));
  }

  processRuntimeOwnerInstance(instanceId: string): string | null {
    const exists = this.db.prepare("SELECT id FROM process_instances WHERE id = ?").get(instanceId) as Row | undefined;
    if (!exists) return null;
    let current = instanceId;
    const seen = new Set<string>();
    while (!seen.has(current)) {
      seen.add(current);
      const link = this.db.prepare(`
        SELECT parent_instance_id FROM process_subprocess_links WHERE child_instance_id = ?
      `).get(current) as Row | undefined;
      if (!link || typeof link.parent_instance_id !== "string") return current;
      current = link.parent_instance_id;
    }
    throw new Error("Обнаружен цикл runtime ownership subprocess");
  }

  temporalProcessTick(instanceId: string, projectId: string): DurableProcessState | null {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      const owned = this.db.prepare(`
        SELECT pi.id FROM process_instances pi
        JOIN processes p ON p.id = pi.process_id
        WHERE pi.id = ? AND p.project_id = ? AND pi.runtime = 'temporal'
      `).get(instanceId, project) as Row | undefined;
      if (!owned) return null;
      this.completeDueWaitStages(instanceId);
      this.expireProcessSignals(instanceId);
      const state = this.durableProcessState(instanceId, project);
      // A short graph can finish inside the start transaction, before
      // Temporal has even accepted it. Only an authenticated worker tick at
      // completion counts. The UNIQUE run_id links the receipt to one instance.
      if (state?.status === "completed") {
        const completed = this.db.prepare(`SELECT run_id FROM process_instances
          WHERE id = ? AND runtime = 'temporal' AND status = 'completed'
          ${this.stateStoreDriver === "postgresql" ? "FOR NO KEY UPDATE" : ""}`).get(instanceId);
        // Use a fresh statement snapshot after taking the lock so that
        // concurrent activity retries across replicas produce one receipt.
        // A signal may also complete a replay or a partial start. Record
        // observation for that run. Verification still requires the separate
        // process.scenario.started event and the exact scenario fingerprint.
        if (completed && !this.db.prepare(`SELECT 1 FROM events
          WHERE run_id = ? AND type = 'process.scenario.temporal_observed' LIMIT 1`)
          .get(String(completed.run_id))) {
          this.addEvent(String(completed.run_id), null, null, "info", "process.scenario.temporal_observed",
            "Воркер Temporal запросил состояние завершённого процесса", {processInstanceId: instanceId});
        }
      }
      return state;
    });
  }

  temporalProcessCancel(instanceId: string, projectId: string): DurableProcessState | null {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      if (!this.cancelProcessInstance(instanceId, project, true)) return null;
      return this.durableProcessState(instanceId, project);
    });
  }

  cancelProcessInstance(instanceId: string, projectId = "default", temporalOnly = false): boolean {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      // Only the serial report workflow has this lock order. External signal
      // waits and subprocesses take their own locks before a stage.
      const pg = this.stateStoreDriver === "postgresql";
      const candidate = pg && this.db.prepare(`SELECT pi.run_id FROM process_instances pi
        JOIN processes p ON p.id = pi.process_id WHERE pi.id = ? AND p.project_id = ?
        ${temporalOnly ? "AND pi.runtime = 'temporal'" : ""}`).get(instanceId, project);
      const report = candidate && reportTaskOrigin(this, project, String(candidate.run_id));
      if (report) this.db.prepare(`
        SELECT id FROM stages WHERE run_id = ? AND status IN ('pending', 'queued', 'running', 'waiting_approval')
        ORDER BY id FOR UPDATE
      `).all(String(candidate.run_id));
      // The winner may have committed while this request waited for a stage.
      const instance = this.db.prepare(`
        SELECT pi.id, pi.run_id, pi.status FROM process_instances pi
        JOIN processes p ON p.id = pi.process_id
        WHERE pi.id = ? AND p.project_id = ?
        ${temporalOnly ? "AND pi.runtime = 'temporal'" : ""}
        ${pg && (temporalOnly || report) ? "FOR UPDATE OF pi" : ""}
      `).get(instanceId, project) as Row | undefined;
      if (!instance) return false;
      if (!["queued", "running", "waiting_approval", "waiting_external", "compensating"].includes(String(instance.status))) return true;
      if (instance.status === "compensating") return true;
      const activeLeases = this.db.prepare(`
        SELECT lease_id FROM stages WHERE run_id = ? AND status = 'running' AND lease_id IS NOT NULL
      `).all(String(instance.run_id)) as Row[];
      this.triggerProcessFailure(instanceId, String(instance.run_id), "Экземпляр процесса остановлен оператором", "cancelled");
      for (const lease of activeLeases) {
        if (typeof lease.lease_id === "string") this.telemetry.endStage(lease.lease_id, { status: "cancelled" });
      }
      return true;
    });
  }

  cancelRun(runId: string, projectId = "default"): boolean {
    const project = this.requireProject(projectId);
    const processInstance = this.db.prepare(`
      SELECT pi.id FROM process_instances pi
      JOIN runs r ON r.id = pi.run_id
      WHERE pi.run_id = ? AND r.project_id = ?
    `).get(runId, project) as Row | undefined;
    if (processInstance) return this.cancelProcessInstance(String(processInstance.id), project);

    return this.transaction(() => {
      const run = this.db.prepare("SELECT id, status FROM runs WHERE id = ? AND project_id = ?")
        .get(runId, project) as Row | undefined;
      if (!run) return false;
      if (!["queued", "running", "waiting_approval"].includes(String(run.status))) return true;
      const timestamp = nowIso();
      const activeLeases = this.db.prepare(`
        SELECT lease_id FROM stages WHERE run_id = ? AND status = 'running' AND lease_id IS NOT NULL
      `).all(runId) as Row[];
      this.db.prepare(`
        UPDATE stages
        SET status = 'cancelled', node_id = NULL, lease_id = NULL, lease_expires_at = NULL,
            completed_at = COALESCE(completed_at, ?), updated_at = ?
        WHERE run_id = ? AND status IN ('pending', 'queued', 'running', 'waiting_approval')
      `).run(timestamp, timestamp, runId);
      this.db.prepare(`
        UPDATE mcp_tool_calls
        SET status = 'expired', error = 'Run отменён до approval', completed_at = ?, updated_at = ?
        WHERE run_id = ? AND status = 'waiting_approval'
      `).run(timestamp, timestamp, runId);
      this.db.prepare(`
        UPDATE runs SET status = 'cancelled', completed_at = ?, updated_at = ?
        WHERE id = ? AND project_id = ?
      `).run(timestamp, timestamp, runId, project);
      this.addEvent(runId, null, null, "warn", "run.cancelled", "Запуск остановлен", {
        source: "external_or_operator",
      });
      for (const lease of activeLeases) {
        if (typeof lease.lease_id === "string") this.telemetry.endStage(lease.lease_id, { status: "cancelled" });
      }
      this.telemetry.endRun(runId, { status: "cancelled" });
      return true;
    });
  }

  createRun(
    input: CreateRunInput,
    projectId = "default",
    traceparent: string | null = null,
  ): { id: string; status: string } {
    const project = this.requireProject(projectId);
    const name = input.name.trim();
    const runInput = input.input.trim();
    if (!name || !runInput) throw new Error("Название и входные данные обязательны");
    if (name.length > 120) throw new Error("Название запуска: максимум 120 символов");
    if (runInput.length > 100_000) throw new Error("Входные данные запуска: максимум 100000 символов");
    checkStoredText(runInput, "Входные данные запуска");

    const requestedAgentIds = input.agentIds?.length ? input.agentIds : ["collector", "analyst", "editor"];
    const knownAgents = this.knownAgentIds(project);
    if (requestedAgentIds.some((id) => !knownAgents.has(id))) {
      throw new Error("Цепочка содержит неизвестного агента");
    }
    const selectedAgentRows = new Map(this.effectiveAgentRows(project)
      .map((row) => [String(row.id), row]));

    const runId = randomUUID();
    const timestamp = nowIso();
    const mode = input.executionMode ?? "sequential";
    const priority = clampInteger(input.priority, 0, 100, 50);
    const approvalRequired = input.approvalRequired ?? true;
    const resultDestination = normalizeResultDestination(input.resultDestination);
    const artifactPath = resultDestination === "artifacts" ? normalizeArtifactPath(input.artifactPath) : "";
    const knowledgeCollectionIds = this.requireKnowledgeCollectionIds(project, input.knowledgeCollectionIds);
    const initiallyAwaitingApproval = approvalRequired && requestedAgentIds.length === 1;
    const initialRunStatus = initiallyAwaitingApproval ? "waiting_approval" : "queued";
    const runTrace = this.telemetry.startRun({ runId, projectId: project, traceparent });
    if (this.transactionDepth > 0) this.transactionProcessSpans.add(runId);

    try {
      this.transaction(() => {
        const placement = this.assertProjectQueueCapacity(project);
        this.db
          .prepare(`
            INSERT INTO runs(
              id, name, input, status, execution_mode, priority, approval_required,
              result_destination, artifact_path, project_id, trace_id, root_span_id,
              knowledge_collection_ids_json, queue_name, region, residency_domain, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            runId,
            name,
            runInput,
            initialRunStatus,
            mode,
            priority,
            approvalRequired ? 1 : 0,
            resultDestination,
            artifactPath,
            project,
            runTrace.traceId,
            runTrace.spanId,
            JSON.stringify(knowledgeCollectionIds),
            String(placement.queue_name),
            String(placement.home_region),
            String(placement.residency_domain),
            timestamp,
            timestamp,
          );

        this.runIdentityGuard?.bindRun(runId, project);
        const refs = requestedAgentIds.map(id => selectedAgentRows.get(id)?.model).filter(isBinding);
        if (refs.length && knowledgeCollectionIds.length) throw new Error("Для RAG используйте worker с embeddings");
        this.modelConnections.approve(project,runId,refs,input.publicModelContext);
        const insertStage = this.db.prepare(`
          INSERT INTO stages(
            id, run_id, agent_id, position, status, requires_approval,
            agent_snapshot_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        requestedAgentIds.forEach((agentId, index) => {
          const isLast = index === requestedAgentIds.length - 1;
          const agentRow = selectedAgentRows.get(agentId);
          if (!agentRow) throw new Error("Не удалось зафиксировать конфигурацию агента");
          insertStage.run(
            randomUUID(),
            runId,
            agentId,
            index,
            index === 0 ? (initiallyAwaitingApproval ? "waiting_approval" : "queued") : "pending",
            approvalRequired && isLast ? 1 : 0,
            JSON.stringify(this.captureAgentSnapshot(agentRow, "run_creation", project, timestamp)),
            timestamp,
            timestamp,
          );
        });

        this.addEvent(runId, null, null, "info", "run.created", "Запуск добавлен в очередь", {
          executionMode: mode,
          priority,
          resultDestination,
          artifactPath: artifactPath || null,
          traceId: runTrace.traceId,
          externalTraceparent: traceparent,
          knowledgeCollectionIds,
        });
        if (initiallyAwaitingApproval) {
          const firstStage = this.db
            .prepare("SELECT id FROM stages WHERE run_id = ? AND position = 0")
            .get(runId) as Row;
          this.addEvent(runId, String(firstStage.id), null, "warn", "approval.requested", "Единственный этап ожидает подтверждения", {
            position: 0,
          });
        }
      });
    } catch (error) {
      this.transactionProcessSpans.delete(runId);
      this.telemetry.endRun(runId, { status: "failed", errorType: error instanceof Error ? error.name : "Error" });
      throw error;
    }

    return { id: runId, status: initialRunStatus };
  }

  issueEdgeEnrollmentChallenge(input: {
    name: string;
    platform: EdgePlatform;
    applicationId: string;
  }): EdgeEnrollmentChallenge {
    const name = requiredAgentText(input.name, "Имя edge-узла", 120);
    const applicationId = requiredAgentText(input.applicationId, "Application ID", 255);
    if (input.platform !== "android" && input.platform !== "ios") throw new Error("Неизвестная edge-платформа");
    this.cleanupEdgeEnrollmentChallenges();
    const id = randomUUID();
    const challenge = createToken(32);
    const timestamp = nowIso();
    const expiresAt = futureIso(this.edgeChallengeTtlSeconds);
    this.db.prepare(`
      INSERT INTO edge_enrollment_challenges(
        id, platform, application_id, node_name, challenge_hash, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, 'issued', ?, ?)
    `).run(id, input.platform, applicationId, name, hashToken(challenge), expiresAt, timestamp);
    this.addEvent(null, null, null, "info", "edge.enrollment.challenge_issued", "Выдан одноразовый edge enrollment challenge", {
      challengeId: id,
      platform: input.platform,
      applicationId,
      nodeName: name,
      expiresAt,
    });
    return { schemaVersion: 1, id, challenge, expiresAt, platform: input.platform, applicationId };
  }

  claimEdgeEnrollmentChallenge(input: {
    id: string;
    challenge: string;
    name: string;
    platform: EdgePlatform;
    applicationId: string;
  }): {
    id: string;
    challenge: string;
    challengeSha256: string;
    platform: EdgePlatform;
    applicationId: string;
    nodeName: string;
    expiresAt: string;
  } | null {
    const timestamp = nowIso();
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT * FROM edge_enrollment_challenges
        WHERE id = ? AND status = 'issued' AND expires_at > ?
      `).get(input.id, timestamp) as Row | undefined;
      if (!row
        || !tokensEqual(hashToken(input.challenge), String(row.challenge_hash))
        || String(row.node_name) !== input.name.trim()
        || String(row.platform) !== input.platform
        || String(row.application_id) !== input.applicationId) return null;
      const claimed = this.db.prepare(`
        UPDATE edge_enrollment_challenges SET status = 'claimed', consumed_at = ?
        WHERE id = ? AND status = 'issued'
      `).run(timestamp, input.id);
      if (claimed.changes !== 1) return null;
      return {
        id: String(row.id),
        challenge: input.challenge,
        challengeSha256: hashToken(input.challenge),
        platform: String(row.platform) as EdgePlatform,
        applicationId: String(row.application_id),
        nodeName: String(row.node_name),
        expiresAt: String(row.expires_at),
      };
    });
  }

  finishEdgeEnrollmentChallenge(id: string, accepted: boolean, failureReason?: string): void {
    const normalizedReason = failureReason?.replace(/[\r\n\0]/g, " ").slice(0, 500) || null;
    this.db.prepare(`
      UPDATE edge_enrollment_challenges
      SET status = ?, failure_reason = ?
      WHERE id = ? AND status = 'claimed'
    `).run(accepted ? "accepted" : "rejected", normalizedReason, id);
  }

  registerEdgeNode(
    registration: EdgeWorkerRegistration,
    verdict: EdgeAttestationVerdict,
  ): { id: string; token: string } {
    const name = requiredAgentText(registration.name, "Имя edge-узла", 120);
    if (name === EXECUTOR) throw new Error("Зарезервированное имя узла");
    if (registration.platform !== verdict.platform
      || registration.attestation.provider !== verdict.provider
      || registration.attestation.keyId !== verdict.keyId
      || registration.attestation.applicationId !== verdict.applicationId) {
      throw new Error("Регистрация edge-узла не соответствует attestation verdict");
    }
    const existingByKey = this.db.prepare(`
      SELECT id, name, credential_state FROM nodes WHERE attestation_provider = ? AND attestation_key_id = ?
    `).get(verdict.provider, verdict.keyId) as Row | undefined;
    if (existingByKey && String(existingByKey.credential_state ?? "active") !== "active") {
      throw new Error("Отозванный attestation key нельзя использовать повторно");
    }
    const existingByName = this.db.prepare("SELECT id, trust_kind FROM nodes WHERE name = ?").get(name) as Row | undefined;
    if (existingByName && (!existingByKey || String(existingByName.id) !== String(existingByKey.id))) {
      throw new Error("Имя узла уже занято другим worker");
    }
    const id = existingByKey ? String(existingByKey.id) : randomUUID();
    const token = createToken();
    const tokenHash = hashToken(token);
    const timestamp = nowIso();
    const maxConcurrency = clampInteger(registration.maxConcurrency, 1, 4, 1);
    const models = [...new Set(registration.models.map((model) => model.trim()).filter(Boolean))];
    const modelProfiles = normalizeModelProfiles(registration.modelProfiles, models);
    const embeddingModels: string[] = [];
    const region = fleetIdentifier(registration.region, "Worker region", this.region);
    const residencyDomain = fleetIdentifier(registration.residencyDomain, "Worker residencyDomain", this.residencyDomain);
    if (region !== this.region || residencyDomain !== this.residencyDomain) {
      throw new Error(`Edge worker должен регистрироваться в своей HA-cell ${this.region}/${this.residencyDomain}`);
    }
    const labels = {
      ...(registration.labels ?? {}),
      edge: "native",
      attestation: verdict.provider,
    };
    const claims = {
      schemaVersion: verdict.schemaVersion,
      environment: verdict.environment,
      hardwareBacked: verdict.hardwareBacked,
      verdicts: verdict.verdicts,
      issuedAt: verdict.issuedAt,
      expiresAt: verdict.expiresAt,
      challengeSha256: verdict.challengeSha256,
    };
    this.db.prepare(`
      INSERT INTO nodes(
        id, name, platform, architecture, endpoint, models_json, model_profiles_json,
        labels_json, agent_runtimes_json, agent_runtime_profiles_json, embedding_models_json,
        cpu_cores, memory_mb, vram_mb, gpu, max_concurrency, token_hash,
        trust_kind, attestation_provider, attestation_key_id, attestation_application_id,
        attestation_claims_json, attested_at, credential_state, wipe_generation,
        wipe_requested_at, wipe_reason, wipe_acknowledged_at, revoked_at,
        status, metrics_json, region, residency_domain, last_seen, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '["single"]', '["tool_loop_v1"]', ?, ?, ?, ?, ?, ?, ?,
        'hardware_attested', ?, ?, ?, ?, ?, 'active', 0, NULL, NULL, NULL, NULL,
        'online', '{}', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        platform = excluded.platform,
        architecture = excluded.architecture,
        endpoint = excluded.endpoint,
        models_json = excluded.models_json,
        model_profiles_json = excluded.model_profiles_json,
        labels_json = excluded.labels_json,
        agent_runtimes_json = '["single"]',
        agent_runtime_profiles_json = '["tool_loop_v1"]',
        embedding_models_json = excluded.embedding_models_json,
        cpu_cores = excluded.cpu_cores,
        memory_mb = excluded.memory_mb,
        vram_mb = excluded.vram_mb,
        gpu = excluded.gpu,
        max_concurrency = excluded.max_concurrency,
        token_hash = excluded.token_hash,
        trust_kind = 'hardware_attested',
        attestation_provider = excluded.attestation_provider,
        attestation_key_id = excluded.attestation_key_id,
        attestation_application_id = excluded.attestation_application_id,
        attestation_claims_json = excluded.attestation_claims_json,
        attested_at = excluded.attested_at,
        credential_state = 'active',
        wipe_generation = 0,
        wipe_requested_at = NULL,
        wipe_reason = NULL,
        wipe_acknowledged_at = NULL,
        revoked_at = NULL,
        status = 'online',
        metrics_json = '{}',
        region = excluded.region,
        residency_domain = excluded.residency_domain,
        last_seen = excluded.last_seen,
        updated_at = excluded.updated_at
    `).run(
      id,
      name,
      registration.platform,
      registration.architecture ?? "",
      registration.endpoint ?? "",
      JSON.stringify(models),
      JSON.stringify(modelProfiles),
      JSON.stringify(labels),
      JSON.stringify(embeddingModels),
      clampInteger(registration.cpuCores, 1, 64, 1),
      clampInteger(registration.memoryMb, 0, 1_048_576, 0),
      clampInteger(registration.vramMb, 0, 1_048_576, 0),
      registration.gpu ?? "",
      maxConcurrency,
      tokenHash,
      verdict.provider,
      verdict.keyId,
      verdict.applicationId,
      JSON.stringify(claims),
      verdict.issuedAt,
      region,
      residencyDomain,
      timestamp,
      timestamp,
      timestamp,
    );
    this.pruneNodeBenchmarks(id, models);
    this.addEvent(null, null, id, "info", "edge.node.attested", `Edge-узел ${name} прошёл аппаратную attestation`, {
      platform: registration.platform,
      provider: verdict.provider,
      applicationId: verdict.applicationId,
      environment: verdict.environment,
      verdicts: verdict.verdicts,
      models,
      maxConcurrency,
      region,
      residencyDomain,
    });
    return { id, token };
  }

  registerNode(registration: WorkerRegistration): { id: string; token: string; attestationExpiresAt?: string } {
    return this.transaction(() => this.registerNodeLocked(registration));
  }

  private registerNodeLocked(registration: WorkerRegistration) {
    const name = registration.name.trim();
    if (name === EXECUTOR) throw new Error("Зарезервированное имя узла");
    if (!name) throw new Error("Имя узла обязательно");

    const token = createToken();
    const tokenHash = hashToken(token);
    const existing = this.db.prepare(`SELECT id, endpoint, trust_kind, rollout_ring FROM nodes WHERE name = ?
      ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE" : ""}`).get(name) as Row | undefined;
    if (existing?.trust_kind === "hardware_attested") {
      throw new Error("Hardware-attested edge-узел нельзя перерегистрировать shared enrollment token");
    }
    const id = existing ? String(existing.id) : randomUUID();
    const timestamp = nowIso();
    const maxConcurrency = clampInteger(registration.maxConcurrency, 1, 32, 1);
    const models = [...new Set(registration.models.map((model) => model.trim()).filter(Boolean))];
    const modelProfiles = normalizeModelProfiles(registration.modelProfiles, models);
    const agentRuntimes = normalizeAgentRuntimes(registration.agentRuntimes);
    const agentRuntimeProfiles = normalizeAgentRuntimeProfiles(registration.agentRuntimeProfiles);
    const embeddingModels = normalizeEmbeddingModels(registration.embeddingModels);
    const region = fleetIdentifier(registration.region, "Worker region", this.region);
    const residencyDomain = fleetIdentifier(registration.residencyDomain, "Worker residencyDomain", this.residencyDomain);
    if (region !== this.region || residencyDomain !== this.residencyDomain) {
      throw new Error(`Worker должен регистрироваться в своей HA-cell ${this.region}/${this.residencyDomain}`);
    }
    const release = this.verifyWorkerReleaseIdentity(registration.release, registration.platform);
    const rolloutRing = typeof existing?.rollout_ring === "string" ? existing.rollout_ring : "stable";
    const runtimeAttestation = this.consumeWorkerRuntimeAttestation(
      registration.runtimeChallengeId,
      registration.runtimeAttestation,
      registration,
      release,
    );

    this.db
      .prepare(`
        INSERT INTO nodes(
          id, name, platform, architecture, endpoint, models_json, model_profiles_json,
          labels_json, agent_runtimes_json, agent_runtime_profiles_json, embedding_models_json,
          cpu_cores, memory_mb, vram_mb, gpu,
          max_concurrency, token_hash, trust_kind, status,
          metrics_json, region, residency_domain,
          release_id, release_digest, release_key_id, release_signature, release_verified, rollout_ring,
          runtime_attestation_provider, runtime_attestation_key_id, runtime_workload_identity,
          runtime_attestation_claims_json, runtime_attested_at, runtime_attestation_expires_at,
          runtime_provenance_sha256, runtime_attestation_verified,
          last_seen, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          platform = excluded.platform,
          architecture = excluded.architecture,
          endpoint = excluded.endpoint,
          models_json = excluded.models_json,
          model_profiles_json = excluded.model_profiles_json,
          labels_json = excluded.labels_json,
          agent_runtimes_json = excluded.agent_runtimes_json,
          agent_runtime_profiles_json = excluded.agent_runtime_profiles_json,
          embedding_models_json = excluded.embedding_models_json,
          cpu_cores = excluded.cpu_cores,
          memory_mb = excluded.memory_mb,
          vram_mb = excluded.vram_mb,
          gpu = excluded.gpu,
          max_concurrency = excluded.max_concurrency,
          token_hash = excluded.token_hash,
          trust_kind = excluded.trust_kind,
          region = excluded.region,
          residency_domain = excluded.residency_domain,
          release_id = excluded.release_id,
          release_digest = excluded.release_digest,
          release_key_id = excluded.release_key_id,
          release_signature = excluded.release_signature,
          release_verified = excluded.release_verified,
          rollout_ring = excluded.rollout_ring,
          runtime_attestation_provider = excluded.runtime_attestation_provider,
          runtime_attestation_key_id = excluded.runtime_attestation_key_id,
          runtime_workload_identity = excluded.runtime_workload_identity,
          runtime_attestation_claims_json = excluded.runtime_attestation_claims_json,
          runtime_attested_at = excluded.runtime_attested_at,
          runtime_attestation_expires_at = excluded.runtime_attestation_expires_at,
          runtime_provenance_sha256 = excluded.runtime_provenance_sha256,
          runtime_attestation_verified = excluded.runtime_attestation_verified,
          status = 'online',
          last_seen = excluded.last_seen,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        name,
        registration.platform,
        registration.architecture ?? "",
        registration.endpoint ?? "",
        JSON.stringify(models),
        JSON.stringify(modelProfiles),
        JSON.stringify(registration.labels ?? {}),
        JSON.stringify(agentRuntimes),
        JSON.stringify(agentRuntimeProfiles),
        JSON.stringify(embeddingModels),
        clampInteger(registration.cpuCores, 1, 512, 1),
        clampInteger(registration.memoryMb, 0, 16_777_216, 0),
        clampInteger(registration.vramMb, 0, 16_777_216, 0),
        registration.gpu ?? "",
        maxConcurrency,
        tokenHash,
        runtimeAttestation ? "runtime_attested" : "shared_token",
        region,
        residencyDomain,
        release?.id ?? null,
        release?.artifact_digest ?? null,
        release?.key_id ?? null,
        release?.signature ?? null,
        release ? 1 : 0,
        rolloutRing,
        runtimeAttestation?.provider ?? null,
        runtimeAttestation?.keyId ?? null,
        runtimeAttestation?.workloadIdentity ?? null,
        runtimeAttestation?.claimsJson ?? "{}",
        runtimeAttestation?.attestedAt ?? null,
        runtimeAttestation?.expiresAt ?? null,
        runtimeAttestation?.provenanceSha256 ?? null,
        runtimeAttestation ? 1 : 0,
        timestamp,
        timestamp,
        timestamp,
      );
    if (existing && existing.endpoint !== (registration.endpoint ?? "")) this.dataPolicies.invalidateNode(id);
    this.pruneNodeBenchmarks(id, models);

    this.addEvent(null, null, id, "info", "node.registered", `Узел ${name} зарегистрирован`, {
      models,
      modelProfiles: modelProfiles.length,
      maxConcurrency,
      agentRuntimes,
      agentRuntimeProfiles,
      embeddingModels,
      region,
      residencyDomain,
      releaseId: release?.id ?? null,
      releaseVerified: Boolean(release),
      provenanceSha256: typeof release?.provenance_sha256 === "string" ? release.provenance_sha256 : null,
      runtimeAttestationProvider: runtimeAttestation?.provider ?? null,
      runtimeAttestationKeyId: runtimeAttestation?.keyId ?? null,
      runtimeAttestationExpiresAt: runtimeAttestation?.expiresAt ?? null,
      rolloutRing,
    });
    return { id, token, ...(runtimeAttestation ? { attestationExpiresAt: runtimeAttestation.expiresAt } : {}) };
  }

  refreshWorkerRuntimeAttestation(
    nodeId: string,
    challengeId: string,
    envelope: WorkerRuntimeAttestationEnvelope,
  ): { attestationExpiresAt: string } {
    const node = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as Row | undefined;
    if (!node || node.trust_kind !== "runtime_attested") {
      throw new Error("Runtime-attested worker не найден");
    }
    const releaseIdentity: WorkerReleaseIdentity = {
      releaseId: String(node.release_id ?? ""),
      artifactDigest: String(node.release_digest ?? ""),
      keyId: String(node.release_key_id ?? ""),
      signature: String(node.release_signature ?? ""),
    };
    const registration: WorkerRegistration = {
      enrollmentToken: "",
      name: String(node.name),
      platform: String(node.platform),
      architecture: String(node.architecture || "unknown"),
      models: [],
      region: String(node.region),
      residencyDomain: String(node.residency_domain),
      release: releaseIdentity,
      runtimeChallengeId: challengeId,
      runtimeAttestation: envelope,
    };
    const release = this.verifyWorkerReleaseIdentity(releaseIdentity, registration.platform);
    const attestation = this.consumeWorkerRuntimeAttestation(challengeId, envelope, registration, release);
    if (!attestation) throw new Error("Runtime attestation refresh не содержит evidence");
    const timestamp = nowIso();
    const updated = this.db.prepare(`
      UPDATE nodes SET runtime_attestation_provider = ?, runtime_attestation_key_id = ?,
        runtime_workload_identity = ?, runtime_attestation_claims_json = ?,
        runtime_attested_at = ?, runtime_attestation_expires_at = ?, runtime_provenance_sha256 = ?,
        runtime_attestation_verified = 1, updated_at = ?
      WHERE id = ? AND trust_kind = 'runtime_attested' AND credential_state = 'active'
    `).run(
      attestation.provider,
      attestation.keyId,
      attestation.workloadIdentity,
      attestation.claimsJson,
      attestation.attestedAt,
      attestation.expiresAt,
      attestation.provenanceSha256,
      timestamp,
      nodeId,
    );
    if (updated.changes !== 1) throw new Error("Runtime attestation refresh потерял worker credential race");
    this.addEvent(null, null, nodeId, "info", "fleet.worker_attestation.refreshed", "Runtime attestation worker обновлена", {
      provider: attestation.provider,
      keyId: attestation.keyId,
      provenanceSha256: attestation.provenanceSha256,
      runtimeAttestationExpiresAt: attestation.expiresAt,
    });
    return { attestationExpiresAt: attestation.expiresAt };
  }

  authenticateNode(token: string, allowWipeControl = false): Row | null {
    const row = this.db.prepare("SELECT * FROM nodes WHERE token_hash = ?").get(hashToken(token)) as Row | undefined;
    if (!row || row.id === EXECUTOR) return null;
    if (!this.workerStoredReleaseFresh(row) || !this.workerRuntimeAttestationFresh(row)) return null;
    const state = String(row.credential_state ?? "active");
    if (state === "active" || (allowWipeControl && state === "wipe_pending")) return row;
    return null;
  }

  edgeControl(nodeId: string): EdgeControlCommand {
    const row = this.db.prepare(`
      SELECT trust_kind, credential_state, wipe_generation, wipe_requested_at, wipe_reason
      FROM nodes WHERE id = ?
    `).get(nodeId) as Row | undefined;
    if (!row || row.trust_kind !== "hardware_attested") throw new Error("Edge-узел не найден");
    if (row.credential_state === "wipe_pending") {
      return {
        schemaVersion: 1,
        action: "wipe",
        generation: Number(row.wipe_generation),
        requestedAt: typeof row.wipe_requested_at === "string" ? row.wipe_requested_at : null,
        reason: typeof row.wipe_reason === "string" ? row.wipe_reason : null,
      };
    }
    return { schemaVersion: 1, action: "none", generation: Number(row.wipe_generation), requestedAt: null, reason: null };
  }

  requestEdgeRemoteWipe(nodeId: string, reason: string, actor: string): EdgeControlCommand {
    const normalizedReason = requiredAgentText(reason, "Причина remote wipe", 500);
    const timestamp = nowIso();
    const command = this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as Row | undefined;
      if (!row || row.trust_kind !== "hardware_attested") throw new Error("Hardware-attested edge-узел не найден");
      if (row.credential_state === "wiped" || row.credential_state === "revoked") {
        throw new Error("Credentials узла уже отозваны");
      }
      if (row.credential_state !== "wipe_pending") {
        this.db.prepare(`
          UPDATE nodes SET credential_state = 'wipe_pending', status = 'offline',
            wipe_generation = wipe_generation + 1, wipe_requested_at = ?, wipe_reason = ?, updated_at = ?
          WHERE id = ? AND credential_state = 'active'
        `).run(timestamp, normalizedReason, timestamp, nodeId);
        this.db.prepare(`
          UPDATE stages SET lease_expires_at = ? WHERE node_id = ? AND status = 'running'
        `).run("1970-01-01T00:00:00.000Z", nodeId);
        this.db.prepare(`
          UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE node_id = ? AND status = 'running'
        `).run("1970-01-01T00:00:00.000Z", nodeId);
      }
      const current = this.db.prepare(`
        SELECT wipe_generation, wipe_requested_at, wipe_reason FROM nodes WHERE id = ?
      `).get(nodeId) as Row;
      this.addEvent(null, null, nodeId, "warn", "edge.wipe.requested", "Remote wipe credentials edge-узла запрошен", {
        actor,
        generation: Number(current.wipe_generation),
        reason: String(current.wipe_reason),
      });
      return {
        schemaVersion: 1 as const,
        action: "wipe" as const,
        generation: Number(current.wipe_generation),
        requestedAt: String(current.wipe_requested_at),
        reason: String(current.wipe_reason),
      };
    });
    this.cleanupExpiredKnowledgeLeases();
    this.cleanupExpiredLeases();
    return command;
  }

  acknowledgeEdgeRemoteWipe(
    nodeId: string,
    acknowledgement: { generation: number; credentialsDeleted: boolean; localDataDeleted: boolean },
  ): EdgeControlCommand {
    if (!Number.isInteger(acknowledgement.generation) || acknowledgement.generation < 1) {
      throw new Error("Некорректное поколение remote wipe");
    }
    if (acknowledgement.credentialsDeleted !== true) {
      throw new Error("Устройство не подтвердило удаление credentials");
    }
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as Row | undefined;
      if (!row || row.trust_kind !== "hardware_attested" || row.credential_state !== "wipe_pending") {
        throw new Error("Ожидающая remote wipe команда не найдена");
      }
      if (Number(row.wipe_generation) !== acknowledgement.generation) {
        throw new Error("Поколение remote wipe устарело");
      }
      const timestamp = nowIso();
      this.db.prepare(`
        UPDATE nodes SET token_hash = ?, credential_state = 'wiped', status = 'offline',
          wipe_acknowledged_at = ?, revoked_at = ?, updated_at = ?
        WHERE id = ? AND credential_state = 'wipe_pending'
      `).run(hashToken(createToken()), timestamp, timestamp, timestamp, nodeId);
      this.addEvent(null, null, nodeId, "warn", "edge.wipe.acknowledged", "Edge-узел подтвердил удаление credentials", {
        generation: acknowledgement.generation,
        credentialsDeleted: true,
        localDataDeleted: acknowledgement.localDataDeleted === true,
      });
      return {
        schemaVersion: 1,
        action: "none",
        generation: acknowledgement.generation,
        requestedAt: null,
        reason: null,
      };
    });
  }

  heartbeatNode(nodeId: string, metrics: WorkerMetrics, capabilities?: WorkerCapabilities): void {
    if (!capabilities) return this.updateNodeHeartbeat(nodeId, metrics);
    // Endpoint updates and permission invalidation must succeed or roll back together.
    this.transaction(() => this.updateNodeHeartbeat(nodeId, metrics, capabilities));
  }

  private updateNodeHeartbeat(nodeId: string, metrics: WorkerMetrics, capabilities?: WorkerCapabilities): void {
    const timestamp = nowIso();
    const credential = this.db.prepare(`SELECT credential_state FROM nodes WHERE id = ?
      ${capabilities && this.stateStoreDriver === "postgresql" ? "FOR UPDATE" : ""}`).get(nodeId) as Row | undefined;
    if (!credential) throw new Error("Узел не найден");
    if (String(credential.credential_state ?? "active") !== "active") {
      this.db.prepare(`
        UPDATE nodes SET status = 'offline', metrics_json = ?, last_seen = ?, updated_at = ? WHERE id = ?
      `).run(JSON.stringify(metrics ?? {}), timestamp, timestamp, nodeId);
      return;
    }
    if (capabilities) {
      const models = [...new Set(capabilities.models.map((model) => model.trim()).filter(Boolean))];
      const current = this.db.prepare(`
        SELECT endpoint, model_profiles_json, vram_mb, embedding_models_json, agent_runtime_profiles_json,
          labels_json, trust_kind, attestation_provider, platform, region, residency_domain,
          release_id, release_digest, release_key_id, release_signature, release_verified
        FROM nodes WHERE id = ?
      `).get(nodeId) as Row | undefined;
      const modelProfiles = capabilities.modelProfiles === undefined
        ? normalizeModelProfiles(parseJson<unknown>(current?.model_profiles_json, []), models)
        : normalizeModelProfiles(capabilities.modelProfiles, models);
      const vramMb = capabilities.vramMb === undefined
        ? Number(current?.vram_mb ?? 0)
        : clampInteger(capabilities.vramMb, 0, 16_777_216, 0);
      const hardwareAttested = current?.trust_kind === "hardware_attested";
      const agentRuntimes = hardwareAttested ? ["single"] as AgentRuntime[] : normalizeAgentRuntimes(capabilities.agentRuntimes);
      const agentRuntimeProfiles = capabilities.agentRuntimeProfiles === undefined
        ? normalizeAgentRuntimeProfiles(parseJson<unknown>(current?.agent_runtime_profiles_json, ["tool_loop_v1"]))
        : normalizeAgentRuntimeProfiles(capabilities.agentRuntimeProfiles);
      const embeddingModels = hardwareAttested ? [] : capabilities.embeddingModels === undefined
        ? normalizeEmbeddingModels(parseJson<unknown>(current?.embedding_models_json, []))
        : normalizeEmbeddingModels(capabilities.embeddingModels);
      const labels = hardwareAttested ? {
        ...(capabilities.labels ?? {}),
        edge: "native",
        attestation: String(current?.attestation_provider ?? "hardware"),
      } : capabilities.labels ?? {};
      const region = fleetIdentifier(capabilities.region, "Worker region", String(current?.region ?? this.region));
      const residencyDomain = fleetIdentifier(
        capabilities.residencyDomain,
        "Worker residencyDomain",
        String(current?.residency_domain ?? this.residencyDomain),
      );
      if (region !== this.region || residencyDomain !== this.residencyDomain) {
        throw new Error("Worker heartbeat пытается сменить regional residency boundary");
      }
      const release = capabilities.release
        ? this.verifyWorkerReleaseIdentity(capabilities.release, String(current?.platform ?? "linux"))
        : null;
      if (this.requireSignedWorkerReleases
        && !hardwareAttested
        && !release
        && Number(current?.release_verified ?? 0) !== 1) {
        throw new Error("Worker heartbeat не содержит verified signed release identity");
      }
      this.db
        .prepare(`
          UPDATE nodes SET
            status = 'online',
            metrics_json = ?,
            endpoint = COALESCE(?, endpoint),
            models_json = ?,
            model_profiles_json = ?,
            labels_json = ?,
            agent_runtimes_json = ?,
            agent_runtime_profiles_json = ?,
            embedding_models_json = ?,
            vram_mb = ?,
            max_concurrency = ?,
            region = ?,
            residency_domain = ?,
            release_id = ?,
            release_digest = ?,
            release_key_id = ?,
            release_signature = ?,
            release_verified = ?,
            last_seen = ?,
            updated_at = ?
          WHERE id = ?
        `)
        .run(
          JSON.stringify(metrics ?? {}),
          capabilities.endpoint ?? null,
          JSON.stringify(models),
          JSON.stringify(modelProfiles),
          JSON.stringify(labels),
          JSON.stringify(agentRuntimes),
          JSON.stringify(hardwareAttested ? ["tool_loop_v1"] : agentRuntimeProfiles),
          JSON.stringify(embeddingModels),
          vramMb,
          clampInteger(capabilities.maxConcurrency, 1, hardwareAttested ? 4 : 32, 1),
          region,
          residencyDomain,
          release?.id ?? current?.release_id ?? null,
          release?.artifact_digest ?? current?.release_digest ?? null,
          release?.key_id ?? current?.release_key_id ?? null,
          release?.signature ?? current?.release_signature ?? null,
          release ? 1 : Number(current?.release_verified ?? 0),
          timestamp,
          timestamp,
          nodeId,
        );
      if (capabilities.endpoint !== undefined && current?.endpoint !== capabilities.endpoint) this.dataPolicies.invalidateNode(nodeId);
      this.pruneNodeBenchmarks(nodeId, models);
      return;
    }
    this.db
      .prepare("UPDATE nodes SET status = 'online', metrics_json = ?, last_seen = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(metrics ?? {}), timestamp, timestamp, nodeId);
  }

  private availableRoutingNodes(verifiedNodeIds?: ReadonlySet<string>): RoutingNode[] {
    const rows = this.db.prepare(`
      SELECT n.*,
        (SELECT COUNT(*) FROM stages s WHERE s.node_id = n.id AND s.status = 'running')
        + (SELECT COUNT(*) FROM knowledge_embedding_jobs j WHERE j.node_id = n.id AND j.status = 'running') AS used_concurrency
      FROM nodes n WHERE n.status = 'online' AND n.region = ? AND n.residency_domain = ?
        ${this.requireSignedWorkerReleases ? "AND (n.release_verified = 1 OR n.trust_kind = 'hardware_attested')" : ""}
        ${this.requireWorkerRuntimeAttestation
          ? "AND (n.trust_kind = 'hardware_attested' OR n.runtime_attestation_verified = 1)"
          : ""}
    `).all(this.region, this.residencyDomain) as Row[];
    return rows.flatMap((row): RoutingNode[] => {
      if (verifiedNodeIds ? !verifiedNodeIds.has(String(row.id))
        : !this.workerStoredReleaseFresh(row) || !this.workerRuntimeAttestationFresh(row)) return [];
      const ageMs = Date.now() - new Date(String(row.last_seen)).getTime();
      const freeSlots = Number(row.max_concurrency) - Number(row.used_concurrency);
      if (!Number.isFinite(ageMs) || ageMs > 90_000 || freeSlots <= 0 || String(row.id).startsWith("demo-")) return [];
      const models = parseJson<string[]>(row.models_json, []);
      return [{
        row,
        models,
        modelProfiles: normalizeModelProfiles(parseJson<unknown>(row.model_profiles_json, []), models),
        benchmarks: this.modelBenchmarks(String(row.id)),
        runtimes: new Set(normalizeAgentRuntimes(parseJson<unknown>(row.agent_runtimes_json, ["single"]))),
        runtimeProfiles: new Set(normalizeAgentRuntimeProfiles(
          parseJson<unknown>(row.agent_runtime_profiles_json, ["tool_loop_v1"]),
        )),
        metrics: parseJson<WorkerMetrics>(row.metrics_json, {}),
        freeSlots,
      }];
    });
  }

  private routeAgentStage(
    candidate: Row,
    snapshot: AgentExecutionSnapshot,
    pollingNodeId: string,
    policy: ModelRouterPolicy,
    nodes: RoutingNode[],
    requiresTools: boolean,
  ): ModelRoutingDecision | null {
    const protectedState = candidate.run_id ? this.dataPolicies.get(String(candidate.run_id)) : null;
    const classifying = parseJson<Record<string, unknown>>(candidate.activity_json, {}).dataPhase === "classify";
    const protectedEmbeddingModels = parseJson<string[]>(candidate.knowledge_collection_ids_json, [])
      .filter(id => this.dataPolicies.collectionProtected(id))
      .map(id => String(this.db.prepare("SELECT embedding_model FROM knowledge_collections WHERE id = ?").get(id)?.embedding_model));
    const options: RoutingOption[] = [];
    for (const node of nodes) {
      if (!protectedState && protectedEmbeddingModels.length && (parseJson<Record<string, string>>(node.row.labels_json, {}).dataPolicy !== "sensitive-v1"
        || protectedEmbeddingModels.some(model => !parseJson<string[]>(node.row.embedding_models_json, []).includes(model) || !this.dataPolicies.internal(String(node.row.id), model)))) continue;
      if (protectedState) {
        const labels = parseJson<Record<string, string>>(node.row.labels_json, {});
        if (labels.dataPolicy !== "sensitive-v1" || snapshot.runtime !== "single") continue;
        if (classifying) {
          const ids = parseJson<string[]>(candidate.knowledge_collection_ids_json, []);
          const embeddingModels = parseJson<string[]>(node.row.embedding_models_json, []);
          if (ids.some(id => {
            const collection = this.db.prepare("SELECT embedding_model FROM knowledge_collections WHERE id = ?").get(id) as Row | undefined;
            return !collection || !embeddingModels.includes(String(collection.embedding_model)) || !this.dataPolicies.internal(String(node.row.id), String(collection.embedding_model));
          })) continue;
        }
      }
      if (!node.runtimes.has(snapshot.runtime)) continue;
      if (snapshot.runtime === "langgraph" && !node.runtimeProfiles.has(snapshot.runtimeConfig.profile)) continue;
      const pinnedModels = pinnedAgentModels(snapshot);
      if (node.models.length > 0 && pinnedModels.some((model) => !node.models.includes(model))) continue;
      const temperature = node.metrics.temperatureC;
      if (policy.maxTemperatureC > 0 && temperature !== undefined && temperature > policy.maxTemperatureC) continue;
      if (node.metrics.onBattery
        && node.metrics.batteryPercent !== undefined
        && node.metrics.batteryPercent < policy.minBatteryPercent) continue;

      const modelNames = snapshot.model
        ? (node.models.length === 0 || node.models.includes(snapshot.model) ? [snapshot.model] : [])
        : (node.models.length > 0 ? node.models : [null]);
      for (const model of modelNames) {
        if (protectedState && !this.dataPolicies.allowed(String(node.row.id), model, protectedState, classifying)) continue;
        const profile = model === null
          ? null
          : node.modelProfiles.find((candidateProfile) => candidateProfile.name === model) ?? null;
        if (policy.enabled && !profile && !policy.allowUnknownProfiles) continue;
        const capabilities = profile?.capabilities ?? [];
        const toolsKnown = capabilities.length > 0;
        const supportsTools = capabilities.some((capability) =>
          ["tools", "tool", "tool-calling", "function-calling", "function_calling"].includes(capability));
        if (requiresTools && ((toolsKnown && !supportsTools) || (!toolsKnown && !policy.allowUnknownProfiles))) continue;
        if (policy.enabled && policy.minContextTokens > 0) {
          if (profile?.contextWindow === undefined && !policy.allowUnknownProfiles) continue;
          if (profile?.contextWindow !== undefined && profile.contextWindow < policy.minContextTokens) continue;
        }
        if (policy.enabled && policy.minQualityScore > 0) {
          if (profile?.qualityScore === undefined && !policy.allowUnknownProfiles) continue;
          if (profile?.qualityScore !== undefined && profile.qualityScore < policy.minQualityScore) continue;
        }
        const storedBenchmark = model === null ? null : node.benchmarks.get(model) ?? null;
        const benchmark = storedBenchmark
          && Date.now() - new Date(storedBenchmark.lastObservedAt).getTime() <= 30 * 86_400_000
          ? storedBenchmark
          : null;
        const footprint = profile?.parameterCount ?? profile?.sizeBytes ?? Number.POSITIVE_INFINITY;
        const health = node.freeSlots * 100
          - (node.metrics.cpuPercent ?? 50)
          - (node.metrics.memoryPercent ?? 50)
          - Math.max(0, (node.metrics.temperatureC ?? 60) - 60) * 2;
        options.push({
          node,
          model,
          profile,
          benchmark,
          footprint,
          health,
          uncertain: !profile
            || (requiresTools && !toolsKnown)
            || (policy.minContextTokens > 0 && profile.contextWindow === undefined)
            || (policy.minQualityScore > 0 && profile.qualityScore === undefined),
        });
      }
    }
    if (options.length === 0) return null;

    const descendingOptional = (left: number | undefined, right: number | undefined): number =>
      (right ?? Number.NEGATIVE_INFINITY) - (left ?? Number.NEGATIVE_INFINITY);
    const ascendingOptional = (left: number | null | undefined, right: number | null | undefined): number =>
      (left ?? Number.POSITIVE_INFINITY) - (right ?? Number.POSITIVE_INFINITY);
    const compare = (left: RoutingOption, right: RoutingOption): number => {
      let difference = 0;
      if (policy.strategy === "performance") {
        difference = descendingOptional(left.benchmark?.tokensPerSecond, right.benchmark?.tokensPerSecond)
          || descendingOptional(left.profile?.qualityScore, right.profile?.qualityScore)
          || right.health - left.health
          || left.footprint - right.footprint;
      } else if (policy.strategy === "efficiency") {
        difference = ascendingOptional(left.benchmark?.joulesPer1kTokens, right.benchmark?.joulesPer1kTokens)
          || left.footprint - right.footprint
          || right.health - left.health
          || descendingOptional(left.benchmark?.tokensPerSecond, right.benchmark?.tokensPerSecond);
      } else {
        difference = left.footprint - right.footprint
          || descendingOptional(left.benchmark?.tokensPerSecond, right.benchmark?.tokensPerSecond)
          || descendingOptional(left.profile?.qualityScore, right.profile?.qualityScore)
          || right.health - left.health;
      }
      return difference
        || String(left.model ?? "").localeCompare(String(right.model ?? ""))
        || String(left.node.row.name).localeCompare(String(right.node.row.name))
        || String(left.node.row.id).localeCompare(String(right.node.row.id));
    };
    if (policy.enabled) options.sort(compare);

    const previous = Number(candidate.attempt) > 0
      ? parseJson<ModelRoutingDecision | null>(candidate.routing_json, null)
      : null;
    const alternatives = previous
      ? options.filter((option) =>
        String(option.node.row.id) !== previous.nodeId || option.model !== previous.selectedModel)
      : options;
    const selected = alternatives[0] ?? options[0];
    if (!selected || String(selected.node.row.id) !== pollingNodeId) return null;

    const reasons = [
      snapshot.model
        ? `Соблюдён model pin: ${snapshot.model}`
        : policy.strategy === "performance"
          ? "Выбрана максимальная наблюдаемая производительность"
          : policy.strategy === "efficiency"
            ? "Выбрана минимальная наблюдаемая энергоёмкость и footprint"
            : "Выбрана минимальная модель, прошедшая ограничения policy",
      `На узле свободно ${selected.node.freeSlots} из ${Number(selected.node.row.max_concurrency)} слотов`,
    ];
    if (selected.benchmark) {
      reasons.push(`EWMA ${selected.benchmark.tokensPerSecond.toFixed(2)} ток/с по ${selected.benchmark.samples} запуск(ам)`);
    } else {
      reasons.push("Пассивный benchmark ещё не накоплен");
    }
    if (selected.uncertain) reasons.push("Часть capabilities неизвестна; разрешён compatibility fallback");
    if (previous && alternatives.length > 0) reasons.push("После неуспешной попытки выбрана следующая альтернатива");

    const verdict = protectedState ? this.dataPolicies.effectiveVerdict(protectedState) : null;
    return {
      ...(protectedState ? { dataPolicy: { version: 1 as const, phase: classifying ? "classify" as const : "answer" as const,
        categories: verdict?.categories ?? [], uncertain: classifying || verdict?.uncertain === true,
        cloudAllowed: !classifying && verdict?.cloudAllowed === true, contextSha256: protectedState.contextSha256,
        endpoint: modelEndpoint(String(selected.node.row.endpoint)), reasons: classifying ? ["internal_classification_required"] : verdict?.reasons ?? [],
      } } : {}),
      schemaVersion: 1,
      selectedAt: nowIso(),
      strategy: policy.strategy,
      requestedModel: snapshot.model,
      selectedModel: selected.model,
      nodeId: String(selected.node.row.id),
      nodeName: String(selected.node.row.name),
      alternativesConsidered: options.length,
      fallbackFrom: previous && alternatives.length > 0
        ? { nodeId: previous.nodeId, model: previous.selectedModel }
        : null,
      reasons,
      signals: {
        freeSlots: selected.node.freeSlots,
        cpuPercent: selected.node.metrics.cpuPercent ?? null,
        memoryPercent: selected.node.metrics.memoryPercent ?? null,
        temperatureC: selected.node.metrics.temperatureC ?? null,
        batteryPercent: selected.node.metrics.batteryPercent ?? null,
        onBattery: selected.node.metrics.onBattery ?? false,
        contextWindow: selected.profile?.contextWindow ?? null,
        qualityScore: selected.profile?.qualityScore ?? null,
        sizeBytes: selected.profile?.sizeBytes ?? null,
        parameterCount: selected.profile?.parameterCount ?? null,
        tokensPerSecond: selected.benchmark?.tokensPerSecond ?? null,
        joulesPer1kTokens: selected.benchmark?.joulesPer1kTokens ?? null,
        benchmarkSamples: selected.benchmark?.samples ?? 0,
        profileKnown: selected.profile !== null,
      },
    };
  }

  getDataPolicySettings(): { enabled: boolean } {
    return { enabled: this.getSetting("protected_requests_enabled") === "true" };
  }

  setDataPolicySettings(enabled: boolean, actor: string): { enabled: boolean } {
    if (typeof enabled !== "boolean") throw new Error("enabled должен быть boolean");
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO settings(key, value, updated_at) VALUES ('protected_requests_enabled', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(String(enabled), nowIso());
      this.addEvent(null, null, null, "info", "data.policy.activation", "Изменён приём защищённых запросов", { enabled, actor });
      return this.getDataPolicySettings();
    });
  }

  setModelDataPolicy(nodeId: string, input: Parameters<DataPolicyStore["setModel"]>[1], actor: string) {
    return this.transaction(() => {
      if (this.stateStoreDriver === "postgresql") this.db.prepare("SELECT id FROM nodes WHERE id = ? FOR UPDATE").get(nodeId);
      const policy = this.dataPolicies.setModel(nodeId, input, actor);
      this.addEvent(null, null, nodeId, "info", "data.model.policy", "Изменён допуск модели", {
        model: policy.model, zone: policy.zone, categories: policy.allowedCategories, actor,
      });
      return policy;
    });
  }

  protectKnowledgeCollection(id: string, projectId: string, actor: string) {
    return this.transaction(() => {
      // Lease admission locks the same project row. This prevents an unprotected
      // indexing lease from racing activation between the running-job check and reset.
      if (this.stateStoreDriver === "postgresql") this.db.prepare("SELECT id FROM projects WHERE id = ? FOR UPDATE").get(projectId);
      if (this.stateStoreDriver === "postgresql") {
        this.db.prepare("SELECT id FROM knowledge_collections WHERE id = ? AND project_id = ? FOR NO KEY UPDATE").get(id, projectId);
      }
      if (this.knowledgeCollectionUsedByActiveRun(projectId, id)) throw new Error("Коллекция используется активным запуском");
      this.dataPolicies.protectCollection(id, projectId, actor);
      this.addEvent(null, null, null, "info", "data.collection.protected", "Включена защищённая индексация", { projectId, collectionId: id, actor });
      return { protected: true };
    });
  }

  setDocumentPublication(id: string, projectId: string, isPublic: boolean, actor: string, revisionSha256?: string) {
    return this.transaction(() => {
      this.dataPolicies.publishDocument(id, projectId, isPublic, actor, revisionSha256);
      this.addEvent(null, null, null, "info", "data.document.publication", "Изменена публичность документа", { projectId, documentId: id, isPublic, actor });
      return this.dataPolicies.publication(id, projectId);
    });
  }

  prepareDataContext(nodeId: string, leaseId: string) {
    return this.transaction(() => this.dataPolicies.prepare(nodeId, leaseId));
  }

  authorizeDataCall(nodeId: string, leaseId: string, input: { model: string; endpoint: string; kind: "model" | "embedding"; contextSha256?: string }) {
    return this.transaction(() => {
      if (!input || !["model", "embedding"].includes(input.kind)) throw new Error("Неверный тип защищённого вызова");
      const node = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as Row | undefined;
      if (!node || node.status !== "online" || node.credential_state !== "active"
        || parseJson<Record<string, string>>(node.labels_json, {}).dataPolicy !== "sensitive-v1"
        || modelEndpoint(input.endpoint) !== modelEndpoint(node.endpoint)) throw new Error("Endpoint или допуск worker изменился");
      const stage = this.db.prepare(`SELECT s.*, r.knowledge_collection_ids_json FROM stages s JOIN runs r ON r.id = s.run_id
        WHERE s.node_id = ? AND s.lease_id = ? AND s.status = 'running' AND s.lease_expires_at > ?`)
        .get(nodeId, leaseId, nowIso()) as Row | undefined;
      if (!stage && input.kind === "embedding") {
        const job = this.db.prepare(`SELECT j.collection_id, c.embedding_model FROM knowledge_embedding_jobs j
          JOIN knowledge_collections c ON c.id = j.collection_id WHERE j.node_id = ? AND j.lease_id = ?
          AND j.status = 'running' AND j.lease_expires_at > ?`).get(nodeId, leaseId, nowIso()) as Row | undefined;
        if (!job || !this.dataPolicies.collectionProtected(String(job.collection_id)) || job.embedding_model !== input.model
          || !this.dataPolicies.internal(nodeId, input.model)) throw new Error("Внутренний embedding-вызов не разрешён");
        return { allowed: true };
      }
      if (!stage) throw new Error("Активная защищённая аренда не найдена");
      const state = this.dataPolicies.get(String(stage.run_id));
      if (!state && input.kind === "embedding") {
        const ids = parseJson<string[]>(stage.knowledge_collection_ids_json, []);
        const protectedIds = ids.filter(id => this.dataPolicies.collectionProtected(id));
        if (!protectedIds.some(id => this.db.prepare("SELECT embedding_model FROM knowledge_collections WHERE id = ?").get(id)?.embedding_model === input.model)
          || !this.dataPolicies.internal(nodeId, input.model)) throw new Error("Query embeddings требуют внутреннего допуска");
        return { allowed: true };
      }
      if (!state) throw new Error("Защищённый контекст отсутствует");
      const classifying = parseJson<Record<string, unknown>>(stage.activity_json, {}).dataPhase === "classify";
      if (input.kind === "embedding") {
        const ids = parseJson<string[]>(stage.knowledge_collection_ids_json, []);
        const compatible = ids.some(id => this.db.prepare("SELECT embedding_model FROM knowledge_collections WHERE id = ?").get(id)?.embedding_model === input.model);
        if (!classifying || !compatible || !this.dataPolicies.internal(nodeId, input.model)) throw new Error("Query embeddings разрешены только при внутренней подготовке");
      } else {
        const selected = parseJson<ModelRoutingDecision | null>(stage.routing_json, null)?.selectedModel;
        if (selected !== input.model || !this.dataPolicies.allowed(nodeId, input.model, state, classifying)
          || !state.contextSha256 || input.contextSha256 !== state.contextSha256
          || (classifying && state.preparedLeaseId !== leaseId)) throw new Error("Модель или контекст не прошли проверку допуска");
      }
      return { allowed: true };
    });
  }

  // Inspect the main model only. SQLite LIKE is case-insensitive and also
  // matches unrelated text in a snapshot. Both schedulers must agree with isBinding.
  private serverModelPredicate(): string {
    const model = this.stateStoreDriver === "postgresql"
      ? "(CAST(NULLIF(s.agent_snapshot_json, '') AS json) ->> 'model')"
      : "json_extract(NULLIF(s.agent_snapshot_json, ''), '$.model')";
    return `substr(COALESCE(${model}, ''), 1, 11) = 'connection:'`;
  }

  leaseServerModel(): LeasePayload | null {
    if (!this.db.prepare(`SELECT id FROM stages s WHERE status='queued' AND stage_kind='agent'
      AND ${this.serverModelPredicate()} LIMIT 1`).get()) return null;
    const stamp = nowIso();
    // A non-enrollable, offline node preserves stage foreign keys without entering fleet routing.
    this.db.prepare(`INSERT INTO nodes(id,name,platform,token_hash,trust_kind,status,last_seen,created_at,updated_at)
      VALUES (?,?,'coordinator',?,'server','offline',?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(EXECUTOR, EXECUTOR, randomUUID(), stamp, stamp, stamp);
    return this.claimStage(EXECUTOR, "coordinator", true);
  }

  leaseNext(nodeId: string, workerVersion = "unknown", mcpEnabled = true): LeasePayload | null {
    if (nodeId === EXECUTOR) return null;
    return this.claimStage(nodeId, workerVersion, false, mcpEnabled);
  }

  // Only the pinned, unprotected v1 graph provides this exact prefix. Mark
  // bytes that already exist in the stage input, never forward another copy
  // of user data or infer boundaries from a delimiter inside the question.
  private reportQuestion(candidate: Row, snapshot: AgentExecutionSnapshot, knowledge: LeasePayload["knowledge"],
    context: Row[], history: LeasePayload["context"]) {
    const node = candidate.process_node_id;
    if ((node !== "analyst" && node !== "reviewer") || snapshot.runtime !== "single"
      || knowledge.groups.length !== 1 || knowledge.groups[0]!.collectionIds.length !== 1
      || typeof candidate.run_input !== "string" || !candidate.run_input.trim()
      || typeof candidate.stage_input !== "string") return;
    const pack = this.getProcessPackInstallation("internal-report", String(candidate.project_id), 1);
    if (!pack || pack.packId !== "internal-report" || pack.version !== 1 || pack.processId !== candidate.instance_process_id
      || pack.processVersion !== Number(candidate.instance_process_version) || pack.agentIds?.[node] !== snapshot.id
      || pack.model !== snapshot.model || pack.knowledgeCollectionIds?.length !== 1
      || pack.knowledgeCollectionIds[0] !== knowledge.groups[0]!.collectionIds[0]) return;
    const manifest = getInternalReportPack();
    const role = manifest.roles.find(item => item.id === node);
    if (pack.manifestSha256 !== manifest.manifestSha256 || knowledge.groups[0]!.embeddingModel !== manifest.defaults.embeddingModel
      || !role || role.responsibility !== snapshot.role || role.systemPrompt !== snapshot.systemPrompt
      || canonicalJson(parseJson(candidate.process_graph_json, null)) !== canonicalJson(internalReportGraph(pack.agentIds, pack.knowledgeCollectionIds, 1))) return;
    const prefix = `${role.responsibility}\nИсходный вопрос:\n${candidate.run_input}\nПредыдущий результат:\n`;
    if (!candidate.stage_input.startsWith(prefix)) return;
    knowledge.reportQuestion = {profile: "internal-report.v1", bytes: Buffer.byteLength(candidate.run_input), sha256: sha256Text(candidate.run_input)};

    // A report can also contain exact copies of the question and previous
    // agent replies in the earlier transform nodes. Only attest the complete,
    // linear history of this token, never a partial or re-ordered sequence.
    const index = manifest.roles.indexOf(role);
    if (index < 1 || context.length !== 2 * index + 1 || context.length !== Number(candidate.position)) return;
    for (const [position, entry] of context.entries()) {
      const step = manifest.roles[Math.floor(position / 2)]!;
      if (entry.process_token_id !== candidate.process_token_id || Number(entry.position) !== position) return;
      if (position % 2 === 0) {
        const previous = position === 0 ? "" : context[position - 1]!.output;
        const expected = `${step.responsibility}\nИсходный вопрос:\n${candidate.run_input}\nПредыдущий результат:\n${previous}`;
        if (entry.stage_kind !== "transform" || entry.process_node_id !== `${step.id}-input` || entry.output !== expected) return;
      } else if (entry.stage_kind !== "agent" || entry.process_node_id !== step.id
        || entry.agent_id !== pack.agentIds[step.id] || typeof entry.output !== "string" || !entry.output) return;
    }
    knowledge.reportHistorySha256 = sha256Text(JSON.stringify(history.map(item => [item.agentName, item.output])));
  }

  private claimStage(nodeId: string, workerVersion: string, serverModel: boolean, mcpEnabled = false): LeasePayload | null {
    this.enforceRunIdentities();
    let startedLeaseId: string | null = null;
    try {
      return this.transaction(() => {
      this.completeAutomaticWaitStages();
      this.cleanupExpiredLeases();
      const slot = this.schedulingNode(nodeId);
      if (!slot) return null;
      const {node, schedulerMode} = slot;
      if (!serverModel && (String(node.credential_state ?? "active") !== "active" || node.status !== "online"
        || !Number.isFinite(Date.parse(String(node.last_seen))) || Date.now() - Date.parse(String(node.last_seen)) > 90_000
        || !this.workerStoredReleaseFresh(node) || !this.workerRuntimeAttestationFresh(node))) return null;

      const models = new Set(parseJson<string[]>(node.models_json, []));
      const agentRuntimes = new Set(
        normalizeAgentRuntimes(parseJson<unknown>(node.agent_runtimes_json, ["single"])),
      );
      const agentRuntimeProfiles = new Set(
        normalizeAgentRuntimeProfiles(parseJson<unknown>(node.agent_runtime_profiles_json, ["tool_loop_v1"])),
      );
      const candidates = this.db
        .prepare(`
          SELECT
            s.id AS stage_id,
            s.position,
            s.attempt,
            s.max_attempts,
            s.process_node_id,
            s.process_token_id,
            s.stage_kind,
            s.stage_input,
            s.activity_json,
            s.agent_snapshot_json,
            s.routing_json,
            a.id AS agent_id,
            a.name AS agent_name,
            a.role AS agent_role,
            a.system_prompt,
            a.model,
            a.runtime AS agent_runtime,
            a.runtime_config_json,
            r.id AS run_id,
            r.name AS run_name,
            r.input AS run_input,
            r.replay_of_run_id,
            pi.id AS lease_instance_id,
            pi.graph_json AS process_graph_json,
            pi.process_id AS instance_process_id,
            pi.process_version AS instance_process_version,
            protected.run_id AS protected_run_id,
            r.project_id,
            r.result_destination,
            r.artifact_path
            ,r.trace_id
            ,r.root_span_id
            ,r.knowledge_collection_ids_json
            ,p.allowed_regions_json
            ,p.home_region
            ,p.residency_domain
            ,p.queue_name AS project_queue_name
            ,p.max_running_tasks
          FROM stages s
          JOIN runs r ON r.id = s.run_id
          LEFT JOIN process_instances pi ON pi.run_id = r.id
          JOIN agents a ON a.id = s.agent_id
          JOIN projects p ON p.id = r.project_id
          LEFT JOIN request_data_runs protected ON protected.run_id = r.id
          WHERE s.status = 'queued'
            AND s.stage_kind IN ('agent', 'http', 'compensation')
            AND ${serverModel ? "" : "NOT"} (${this.serverModelPredicate()})
            AND (s.available_at IS NULL OR s.available_at <= ?)
            AND r.status IN ('queued', 'running', 'compensating')
            AND r.queue_name = p.queue_name
            AND r.region = p.home_region
            AND r.residency_domain = p.residency_domain
            AND p.home_region = ?
            AND p.residency_domain = ?
            AND ${PROJECT_HAS_CAPACITY}
            AND (s.process_node_id IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM stages previous
              WHERE previous.run_id = s.run_id
                AND previous.position < s.position
                AND previous.status <> 'completed'
            ))
          ORDER BY r.priority DESC, r.created_at ASC, s.position ASC
          LIMIT 100
          ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF p, s SKIP LOCKED" : ""}
        `)
        .all(nowIso(), this.region, this.residencyDomain) as Row[];

      // READ COMMITTED takes a snapshot before LockRows. A competing lease
      // may commit after that snapshot but before we lock its project. Query
      // all locked projects again in one statement while we still own p.
      let availableProjects: Set<string> | undefined;
      if (this.stateStoreDriver === "postgresql" && candidates.length) {
        const projects = [...new Set(candidates.map(row => String(row.project_id)))];
        const available = this.db.prepare(`SELECT p.id FROM projects p
          WHERE p.id IN (${projects.map(() => "?").join(",")}) AND ${PROJECT_HAS_CAPACITY}`).all(...projects);
        availableProjects = new Set(available.map(row => String(row.id)));
      }
      const modelRouterPolicy = this.getModelRouterPolicy();
      const routingNodes = modelRouterPolicy.enabled || candidates.some(row => row.protected_run_id) ? this.availableRoutingNodes().filter(item =>
        String(item.row.credential_state ?? "active") === "active"
        && (schedulerMode !== "auto" || acceptsAutomaticWork(item.metrics))) : [];
      // A preferred node that cannot accept the stage would prevent every
      // other worker from claiming it. Check rollout once per project per poll.
      const eligibleByProject = new Map<string, RoutingNode[]>();
      let selectedRouting: ModelRoutingDecision | null = null;
      let selectedMcpTools: McpLeaseCandidate[] = [];
      const hardwareAttestedEdge = node.trust_kind === "hardware_attested";
      const nodeRegion = String(node.region ?? this.region);
      const candidate = candidates.find((row) => {
        if (availableProjects && !availableProjects.has(String(row.project_id))) return false;
        const binding = parseAgentSnapshot(row.agent_snapshot_json);
        const requiredTools = parseJson<ProcessGraph>(row.process_graph_json, { nodes: [], edges: [] })?.requiredTools ?? [];
        if (serverModel) return row.stage_kind === "agent" && !row.protected_run_id && isBinding(binding?.model)
          && !requiredTools.length
          && parseJson<string[]>(row.allowed_regions_json, []).includes(this.region);
        if (binding && pinnedAgentModels(binding).some(isBinding)) return false;
        const protectedState = row.protected_run_id ? this.dataPolicies.get(String(row.run_id)) : null;
        const dataPhase = parseJson<Record<string, unknown>>(row.activity_json, {}).dataPhase;
        if (protectedState) {
          this.dataPolicies.block(String(row.run_id), dataPhase === "classify"
            ? "Ожидание внутреннего классификатора и embeddings со всеми пятью допусками"
            : this.dataPolicies.effectiveVerdict(protectedState)?.cloudAllowed
              ? "Ожидание доступной модели с подтверждённым допуском для публичного контекста"
              : "Ожидание модели, допущенной ко всем категориям запроса; облачный fallback запрещён");
          if (parseJson<Record<string, string>>(node.labels_json, {}).dataPolicy !== "sensitive-v1") return false;
          try { this.dataPolicies.assertCollections(parseJson<string[]>(row.knowledge_collection_ids_json, []), String(row.project_id)); }
          catch { this.dataPolicies.block(String(row.run_id), "Защищённые источники не готовы или изменились"); return false; }
        }
        const protectedCollections = parseJson<string[]>(row.knowledge_collection_ids_json, []).filter(id => this.dataPolicies.collectionProtected(id));
        const needsQuery = !protectedState || dataPhase !== "answer";
        if (protectedCollections.length && needsQuery) {
          const embeddings = parseJson<string[]>(node.embedding_models_json, []);
          if (parseJson<Record<string, string>>(node.labels_json, {}).dataPolicy !== "sensitive-v1" || protectedCollections.some(id => {
            const model = String(this.db.prepare("SELECT embedding_model FROM knowledge_collections WHERE id = ?").get(id)?.embedding_model);
            return !embeddings.includes(model) || !this.dataPolicies.internal(nodeId, model);
          })) return false;
        }
        if (!parseJson<string[]>(row.allowed_regions_json, []).includes(nodeRegion)) return false;
        const ids = row.stage_kind === "agent" ? normalizeKnowledgeCollectionIds(parseJson<unknown>(row.knowledge_collection_ids_json, [])) : [];
        if (hardwareAttestedEdge && (row.stage_kind !== "agent" || ids.length > 0)) return false;
        const knowledge = this.scenarioKnowledge(String(row.project_id), ids);
        if (knowledge.some(collection => Number(collection.extraction_review) > 0)) return false;
        if (!this.workerEligibleForRollout(node, String(row.project_id))) return false;
        if (row.process_graph_json) {
          if (this.scenarioTools(requiredTools, String(row.project_id), mcpEnabled).blockers.length) return false;
          if (needsQuery && knowledge.some(collection => !Number(collection.documents) || !Number(collection.chunks)
            || Number(collection.unready) > 0 || Number(collection.embedded) !== Number(collection.chunks))) return false;
        }
        if (row.stage_kind !== "agent") return true;
        if (needsQuery && (knowledge.length !== ids.length || !supportsQueryEmbeddings(node, knowledge))) return false;
        const snapshot = parseAgentSnapshot(row.agent_snapshot_json)
          ?? agentSnapshot({
            id: row.agent_id,
            name: row.agent_name,
            role: row.agent_role,
            system_prompt: row.system_prompt,
            model: row.model,
            runtime: row.agent_runtime,
            runtime_config_json: row.runtime_config_json,
          }, "migration_backfill");
        const requestedModel = snapshot.model;
        if (protectedState && requestedModel && !routingNodes.some(item => item.models.includes(requestedModel)
          && this.dataPolicies.allowed(String(item.row.id), requestedModel, protectedState, dataPhase === "classify"))) {
          this.dataPolicies.block(String(row.run_id), `Закреплённая модель «${requestedModel}»: нет развёртывания с требуемыми допусками`);
        }
        const requestedRuntime = snapshot.runtime;
        const requiredModels = pinnedAgentModels(snapshot);
        const modelCompatible = models.size === 0 || requiredModels.every((model) => models.has(model));
        const profileCompatible = requestedRuntime !== "langgraph"
          || agentRuntimeProfiles.has(snapshot.runtimeConfig.profile);
        if (!modelCompatible || !agentRuntimes.has(requestedRuntime) || !profileCompatible) return false;
        selectedMcpTools = protectedState || !mcpEnabled ? [] : this.processMcpTools(String(row.project_id), row.process_graph_json);
        if (requiredTools.some(name => !selectedMcpTools.some(tool => tool.publicName === name))) return false;
        if (hardwareAttestedEdge && selectedMcpTools.length > 0) return false;
        if (!modelRouterPolicy.enabled && !protectedState) return true;
        const project = String(row.project_id);
        let eligible = eligibleByProject.get(project);
        if (!eligible) {
          eligible = routingNodes.filter(item => item.row.id === nodeId || this.workerEligibleForRollout(item.row, project));
          eligibleByProject.set(project, eligible);
        }
        const compatible = eligible.filter(item => {
          if (item.row.trust_kind === "hardware_attested" && (ids.length > 0 || selectedMcpTools.length > 0)) return false;
          if (!modelRouterPolicy.enabled && item.row.id !== nodeId) return false;
          return !needsQuery || supportsQueryEmbeddings(item.row, knowledge);
        });
        const routing = this.routeAgentStage(
          row,
          snapshot,
          nodeId,
          modelRouterPolicy,
          compatible,
          selectedMcpTools.length > 0,
        );
        if (!routing) return false;
        selectedRouting = routing;
        return true;
      });
      if (!candidate) return null;
      const processGraph = candidate.lease_instance_id
        ? parseJson<ProcessGraph>(candidate.process_graph_json, {nodes: [], edges: []}) : null;
      if (processGraph && candidate.stage_kind !== "compensation") {
        const problem = this.storedContractFailure(String(candidate.run_id), processGraph, String(candidate.run_input));
        if (problem) {
          this.failProcessInstance(String(candidate.lease_instance_id), String(candidate.run_id), problem);
          return null;
        }
      }
      this.restoreReplayContract(candidate, String(candidate.stage_id));
      const sanitization = this.processSanitizationState(String(candidate.run_id));
      if (sanitization) candidate.run_input = sanitization.sanitizedInput;
      const routingDecision = selectedRouting as ModelRoutingDecision | null;
      const protectedState = candidate.protected_run_id ? this.dataPolicies.get(String(candidate.run_id)) : null;
      const dataPhase = parseJson<Record<string, unknown>>(candidate.activity_json, {}).dataPhase === "classify" ? "classify" : "answer";
      if (protectedState) this.dataPolicies.block(String(candidate.run_id), null);
      const candidateSnapshot = parseAgentSnapshot(candidate.agent_snapshot_json)
        ?? agentSnapshot({
          id: candidate.agent_id,
          name: candidate.agent_name,
          role: candidate.agent_role,
          system_prompt: candidate.system_prompt,
          model: candidate.model,
          runtime: candidate.agent_runtime,
          runtime_config_json: candidate.runtime_config_json,
        }, "migration_backfill");
      if (serverModel || candidate.stage_kind !== "agent" || protectedState || !mcpEnabled) selectedMcpTools = [];
      const selectedModel = routingDecision?.selectedModel ?? candidateSnapshot.model;
      let knowledge = this.leaseKnowledgeContext(
        String(candidate.project_id),
        candidateSnapshot.id,
        parseJson<unknown>(candidate.knowledge_collection_ids_json, []),
        !serverModel && !protectedState && !selectedMcpTools.length && reportMemoryTarget(node.endpoint) ? String(candidate.run_id) : null,
      );

      if (knowledge.groups.some(group => group.collectionIds.some(id => this.dataPolicies.collectionProtected(id)))) knowledge.embeddingProtection = { version: 1, endpoint: modelEndpoint(String(node.endpoint)), models: knowledge.groups.filter(group => group.collectionIds.some(id => this.dataPolicies.collectionProtected(id))).map(group => group.embeddingModel) };
      if (protectedState) knowledge = dataPhase === "classify"
        ? { groups: knowledge.groups, embeddingProtection: knowledge.embeddingProtection, memory: [] }
        : { groups: [], memory: [] };
      const dataPolicy: ProtectedLease | undefined = protectedState ? {
        version: 1, phase: dataPhase, endpoint: modelEndpoint(String(node.endpoint)), model: selectedModel!,
        ...(dataPhase === "answer" ? { messages: protectedState.messages, contextSha256: protectedState.contextSha256!,
          verdict: this.dataPolicies.effectiveVerdict(protectedState)! } : {}),
      } : undefined;
      const leaseId = randomUUID();
      const timestamp = nowIso();
      const expiresAt = futureIso(this.leaseTtlSeconds);
      const result = this.db
        .prepare(`
          UPDATE stages
          SET status = 'running', node_id = ?, lease_id = ?, lease_expires_at = ?,
              attempt = attempt + 1, max_attempts = ${serverModel ? "1" : "max_attempts"},
              started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE id = ? AND status = 'queued'
        `)
        .run(nodeId, leaseId, expiresAt, timestamp, timestamp, String(candidate.stage_id));
      if (result.changes !== 1) return null;

      const activeStatus = candidate.stage_kind === "compensation" ? "compensating" : "running";
      this.db.prepare("UPDATE runs SET status = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?")
        .run(activeStatus, timestamp, timestamp, String(candidate.run_id));
      this.db.prepare(`
        UPDATE process_instances
        SET status = ?, started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE run_id = ?
      `).run(activeStatus, timestamp, timestamp, String(candidate.run_id));
      this.addEvent(
        String(candidate.run_id),
        String(candidate.stage_id),
        nodeId,
        "info",
        "stage.started",
        `${candidateSnapshot.name} запущен на узле ${String(node.name)}`,
        {
          leaseId,
          runtime: candidateSnapshot.runtime,
          runtimeProfile: candidateSnapshot.runtimeConfig.profile,
          specialistDefinitionVersions: candidateSnapshot.specialists.map((specialist) => ({
            id: specialist.id,
            definitionVersion: specialist.definitionVersion,
          })),
          requestedModel: candidateSnapshot.model,
          selectedModel,
          routing: routingDecision,
        },
      );
      if (knowledge.memoryLimited) {
        this.addEvent(String(candidate.run_id), String(candidate.stage_id), nodeId, "warn", "memory.limited",
          "На этап передана только часть подходящих записей памяти. Проверьте важные условия в самом задании.",
          { kind: "knowledge", attempt: Number(candidate.attempt) + 1, selected: knowledge.memory.length });
      }
      if (routingDecision) {
        this.addEvent(
          String(candidate.run_id),
          String(candidate.stage_id),
          nodeId,
          "info",
          "routing.selected",
          `Model Router выбрал ${selectedModel ?? "fallback worker model"} на ${String(node.name)}`,
          protectedState ? { model: selectedModel, ...routingDecision.dataPolicy } : routingDecision as unknown as Record<string, unknown>,
        );
      }

      const context = this.db
        .prepare(`
          SELECT a.name AS fallback_agent_name, s.agent_snapshot_json, s.output,
                 s.stage_kind, s.process_token_id, s.position, s.process_node_id, s.agent_id
          FROM stages s
          JOIN agents a ON a.id = s.agent_id
          WHERE s.run_id = ? AND s.position < ? AND s.status = 'completed'
          ORDER BY s.position
        `)
        .all(String(candidate.run_id), Number(candidate.position)) as Row[];
      const contextSnapshot = (protectedState || sanitization ? [] : context).map((row) => ({
        agentName: parseAgentSnapshot(row.agent_snapshot_json)?.name ?? String(row.fallback_agent_name),
        output: String(row.output ?? ""),
      }));
      // Only the immediately preceding transform of this token can alias the
      // next stage's input. Preserve history for the prompt and for auditing.
      const previous = context.at(-1);
      if (knowledge.groups.length && !knowledge.embeddingProtection && !dataPolicy && !sanitization
        && candidate.stage_kind === "agent" && candidate.process_node_id && candidate.process_token_id
        && typeof candidate.stage_input === "string" && candidate.stage_input.length > 0
        && previous?.stage_kind === "transform" && previous.process_token_id === candidate.process_token_id
        && Number(previous.position) + 1 === Number(candidate.position) && previous.output === candidate.stage_input) {
        knowledge.inputFromLastTransform = true;
        if (!serverModel && !selectedMcpTools.length) this.reportQuestion(candidate, candidateSnapshot, knowledge, context, contextSnapshot);
      }
      const rawActivity = parseJson<Record<string, unknown>>(candidate.activity_json, {});
      let decisionShadow: DecisionShadowLease | undefined;
      if (candidate.stage_kind === "agent" && rawActivity.decisionShadowConfig && !rawActivity.decisionShadowObservation) {
        const labels = parseJson<Record<string, string>>(node.labels_json, {});
        let unavailable: string | null = !this.decisionShadowEnabled ? "disabled" : null;
        if (!unavailable) {
          try {
            const config = normalizeDecisionShadowConfig(rawActivity.decisionShadowConfig);
            if (!supportsDecisionShadow(labels.decisionShadow, config)) {
              unavailable = "unsupported_worker";
            } else {
              const nextShadow = createDecisionShadowLease(config, String(candidate.stage_id),
                typeof candidate.stage_input === "string" ? candidate.stage_input : String(candidate.run_input));
              const history = assignmentHistory(rawActivity.decisionShadowAssignmentHistory)
                ?? newAssignmentHistory(Number(candidate.attempt) === 0 ? "complete" : "legacy_gap");
              const assignmentId = randomUUID(); const stageAttempt = Number(candidate.attempt) + 1;
              const negotiated = labels.decisionCallerAccounting === DECISION_CALLER_ACCOUNTING;
              const updated = appendShadowAssignment(history, assignmentId, stageAttempt, nextShadow);
              const accounting = appendCallerAssignment(callerAccounting(rawActivity.decisionShadowCallerAccounting)
                ?? newCallerAccounting(Number(candidate.attempt) === 0 ? "complete" : "legacy_gap"), assignmentId, stageAttempt, negotiated);
              if (negotiated) { nextShadow.callerAccountingVersion = DECISION_CALLER_ACCOUNTING; nextShadow.assignmentId = assignmentId; }
              rawActivity.decisionShadowAssignmentHistory = updated;
              rawActivity.decisionShadowCallerAccounting = accounting;
              rawActivity.decisionShadowLease = nextShadow;
              decisionShadow = nextShadow;
            }
          } catch {
            unavailable = "invalid_input";
          }
        }
        if (unavailable) {
          rawActivity.decisionShadowObservation = unavailableDecision(unavailable);
          this.addDecisionShadowEvent(String(candidate.run_id), String(candidate.stage_id), nodeId,
            rawActivity.decisionShadowObservation as DecisionShadowObservation);
        }
        this.db.prepare("UPDATE stages SET activity_json = ? WHERE id = ?")
          .run(JSON.stringify(rawActivity), String(candidate.stage_id));
      }
      let activity: LeasePayload["activity"];
      if (candidate.stage_kind === "http" || candidate.stage_kind === "compensation") {
        const request = rawActivity.request && typeof rawActivity.request === "object"
          ? rawActivity.request as Record<string, unknown>
          : {};
        const headers = request.headers && typeof request.headers === "object" && !Array.isArray(request.headers)
          ? Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, String(value)]))
          : {};
        const credentialId = typeof rawActivity.credentialId === "string" ? rawActivity.credentialId : "";
        const idempotencyHeader = typeof rawActivity.idempotencyHeader === "string"
          && /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,80}$/.test(rawActivity.idempotencyHeader)
          ? rawActivity.idempotencyHeader
          : "";
        if (credentialId) {
          const credential = this.httpCredentialData(credentialId, String(candidate.project_id));
          if (!credential) throw new Error("Credentials HTTP-шага не найдены");
          if (credential.type === "http_header") {
            headers[credential.data.headerName!] = credential.data.headerValue!;
          } else if (credential.type === "api_key") {
            headers.Authorization = `Bearer ${credential.data.apiKey!}`;
          }
        }
        if (idempotencyHeader && typeof candidate.idempotency_key === "string") {
          // Credentials may be rotated after publication; they must never erase the persisted retry key.
          headers[idempotencyHeader] = candidate.idempotency_key;
        }
        activity = {
          kind: "http",
          request: {
            method: String(request.method ?? "GET") as HttpMethod,
            url: String(request.url ?? ""),
            headers,
            body: typeof request.body === "string" ? request.body : null,
            timeoutSeconds: clampInteger(Number(request.timeoutSeconds), 1, 120, 30),
            maxResponseBytes: 2_000_000,
          },
        };
      }
      this.addEvent(
        String(candidate.run_id),
        String(candidate.stage_id),
        nodeId,
        "info",
        "trace.input",
        "Подготовлены входные данные этапа",
        {
          kind: "input",
          attempt: Number(candidate.attempt) + 1,
          position: Number(candidate.position),
          run: {
            name: String(candidate.run_name),
            input: typeof candidate.stage_input === "string" ? candidate.stage_input : String(candidate.run_input),
          },
          agent: {
            id: candidateSnapshot.id,
            name: candidateSnapshot.name,
            role: candidateSnapshot.role,
            systemPrompt: candidateSnapshot.systemPrompt,
            requestedModel: candidateSnapshot.model,
            selectedModel,
            runtime: candidateSnapshot.runtime,
            runtimeConfig: candidateSnapshot.runtimeConfig,
            specialists: candidateSnapshot.specialists.map((specialist) => ({
              id: specialist.id,
              name: specialist.name,
              model: specialist.model,
              promptVersion: specialist.promptVersion,
              definitionVersion: specialist.definitionVersion,
            })),
            promptVersion: candidateSnapshot.promptVersion,
            definitionVersion: candidateSnapshot.definitionVersion,
          },
          context: contextSnapshot,
          knowledge: {
            collectionIds: knowledge.groups.flatMap((group) => group.collectionIds),
            ...(knowledge.inputFromLastTransform ? { inputFromLastTransform: true } : {}),
            memoryIds: knowledge.memory.map((entry) => entry.id),
          },
        },
      );

      const stageTrace = this.telemetry.startStage({
        leaseId,
        runId: String(candidate.run_id),
        stageId: String(candidate.stage_id),
        traceId: String(candidate.trace_id),
        parentSpanId: String(candidate.root_span_id),
        agentName: protectedState ? "protected-agent" : candidateSnapshot.name,
        agentId: candidateSnapshot.id,
        model: selectedModel,
        runtime: candidateSnapshot.runtime,
        runtimeProfile: candidateSnapshot.runtimeConfig.profile,
        specialistCount: candidateSnapshot.specialists.length,
        attempt: Number(candidate.attempt) + 1,
        nodeId,
      });
      startedLeaseId = leaseId;
      this.db.prepare(`
        UPDATE stages SET lease_traceparent = ?, mcp_lease_json = ?, worker_snapshot_json = ?, routing_json = ? WHERE id = ?
      `).run(
        stageTrace.traceparent,
        selectedMcpTools.length || (processGraph && canOfferMcp(processGraph) && !serverModel && !protectedState && candidate.stage_kind === "agent")
          ? JSON.stringify(mcpLeaseBinding(leaseId, selectedMcpTools)) : null,
        JSON.stringify({
          schemaVersion: 2,
          capturedAt: timestamp,
          nodeId,
          nodeName: String(node.name),
          workerVersion: workerVersion.slice(0, 80),
          models: [...models],
          agentRuntimes: [...agentRuntimes],
          agentRuntimeProfiles: [...agentRuntimeProfiles],
          embeddingModels: normalizeEmbeddingModels(parseJson<unknown>(node.embedding_models_json, [])),
          labels: parseJson<Record<string, string>>(node.labels_json, {}),
          memoryMb: Number(node.memory_mb),
          vramMb: Number(node.vram_mb),
          modelProfiles: normalizeModelProfiles(parseJson<unknown>(node.model_profiles_json, []), [...models]),
          routing: routingDecision,
        }),
        routingDecision ? JSON.stringify(routingDecision) : null,
        String(candidate.stage_id),
      );

      return {
        leaseId,
        expiresAt,
        traceContext: {
          traceId: stageTrace.traceId,
          traceparent: stageTrace.traceparent,
        },
        run: {
          id: String(candidate.run_id),
          name: String(candidate.run_name),
          input: typeof candidate.stage_input === "string" ? candidate.stage_input : String(candidate.run_input),
          resultDestination: normalizeResultDestination(candidate.result_destination),
          artifactPath: typeof candidate.artifact_path === "string" && candidate.artifact_path
            ? candidate.artifact_path
            : null,
        },
        stage: {
          id: String(candidate.stage_id),
          position: Number(candidate.position),
          attempt: Number(candidate.attempt) + 1,
          processNodeId: typeof candidate.process_node_id === "string" ? candidate.process_node_id : null,
        },
        agent: {
          id: candidateSnapshot.id,
          name: candidateSnapshot.name,
          role: candidateSnapshot.role,
          systemPrompt: candidateSnapshot.systemPrompt,
          model: selectedModel,
          runtime: candidateSnapshot.runtime,
          runtimeConfig: candidateSnapshot.runtimeConfig,
          specialists: candidateSnapshot.specialists,
          promptVersion: candidateSnapshot.promptVersion,
          definitionVersion: candidateSnapshot.definitionVersion,
        },
        context: contextSnapshot,
        routing: routingDecision,
        mcpTools: selectedMcpTools.map(({ contractSha256: _internal, ...tool }) => tool),
        knowledge,
        ...(dataPolicy ? { dataPolicy } : {}),
        ...(activity ? { activity } : {}),
        ...(decisionShadow ? { decisionShadow } : {}),
      };
      });
    } catch (error) {
      if (startedLeaseId) {
        this.telemetry.endStage(startedLeaseId, {
          status: "failed",
          errorType: error instanceof Error ? error.name : "LeaseDispatchError",
        });
      }
      throw error;
    }
  }

  private addDecisionShadowEvent(runId: string, stageId: string, nodeId: string, observation: DecisionShadowObservation): void {
    this.addEvent(runId, stageId, nodeId, "info", "decision.shadow", "Сохранено shadow-наблюдение; основной маршрут сохранён", {
      mode: "shadow", fallback: "primary", status: observation.status, reason: observation.reason,
      ...(observation.result ? { inputSha256: observation.result.inputSha256,
        selectedOptionId: observation.result.selectedOptionId, durationMs: observation.result.durationMs } : {}),
    });
  }

  private replayDecisionShadow(instanceId: string, runId: string, node: ProcessGraphNode,
    stageId: string, state: string | null): Record<string, unknown> {
    if (!node.config.decisionShadow) return {};
    const config = node.config.decisionShadow;
    const activity: Record<string, unknown> = { decisionShadowConfig: config,
      decisionShadowAssignmentHistory: newAssignmentHistory(), decisionShadowCallerAccounting: newCallerAccounting() };
    const instance = this.db.prepare("SELECT replay_mode, replay_of_instance_id FROM process_instances WHERE id = ?")
      .get(instanceId) as Row;
    if (instance.replay_mode !== "safe") return activity;
    activity.decisionShadowAssignmentHistory = newAssignmentHistory("replay");
    activity.decisionShadowCallerAccounting = newCallerAccounting("replay");
    const visit = Number((this.db.prepare("SELECT COUNT(*) AS count FROM stages WHERE run_id = ? AND process_node_id = ?")
      .get(runId, node.id) as Row).count);
    const source = this.db.prepare(`
      SELECT s.id, s.activity_json FROM stages s JOIN process_instances pi ON pi.run_id = s.run_id
      WHERE pi.id = ? AND s.process_node_id = ? AND s.status = 'completed'
      ORDER BY s.position LIMIT 1 OFFSET ?
    `).get(String(instance.replay_of_instance_id), node.id, visit) as Row | undefined;
    try {
      const runInput = (this.db.prepare("SELECT input FROM runs WHERE id = ?").get(runId) as Row).input;
      const lease = createDecisionShadowLease(config, stageId, state ?? String(runInput));
      activity.decisionShadowLease = lease;
      const previous = parseJson<Record<string, unknown>>(source?.activity_json, {});
      const previousLease = previous.decisionShadowLease as DecisionShadowLease | undefined;
      if (source && previous.decisionShadowObservation && previousLease?.inputSha256 === lease.inputSha256
          && previousLease?.profileSha256 === lease.profileSha256) {
        activity.decisionShadowObservation = {
          ...previous.decisionShadowObservation as DecisionShadowObservation, reusedFromStageId: String(source.id),
        };
      } else {
        activity.decisionShadowObservation = unavailableDecision("safe_replay_unavailable");
      }
    } catch {
      activity.decisionShadowObservation = unavailableDecision("safe_replay_unavailable");
    }
    return activity;
  }

  beginDecisionShadow(nodeId: string, leaseId: string, raw: unknown) {
    return this.transaction(() => {
      const stage = this.db.prepare(`
        SELECT s.id, s.activity_json, s.attempt, s.lease_expires_at FROM stages s JOIN runs r ON r.id = s.run_id
        WHERE s.node_id = ? AND s.lease_id = ? AND s.status = 'running' AND s.lease_expires_at > ? AND r.status = 'running'
        ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF s" : ""}
      `).get(nodeId, leaseId, nowIso()) as Row | undefined;
      if (!stage) throw new Error("Активная аренда не найдена");
      const expiresAt = Date.parse(String(stage.lease_expires_at));
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error("Активная аренда не найдена");
      const activity = parseJson<Record<string, unknown>>(stage.activity_json, {});
      const lease = activity.decisionShadowLease as DecisionShadowLease | undefined;
      if (lease?.callerAccountingVersion !== DECISION_CALLER_ACCOUNTING || activity.decisionShadowObservation) {
        throw new Error("Caller accounting was not negotiated for an active shadow call");
      }
      const begun = beginCallerIntent(callerAccounting(activity.decisionShadowCallerAccounting), Number(stage.attempt), raw);
      activity.decisionShadowCallerAccounting = begun.history;
      this.db.prepare("UPDATE stages SET activity_json = ? WHERE id = ?").run(JSON.stringify(activity), String(stage.id));
      if (expiresAt <= Date.now()) throw new Error("Активная аренда не найдена");
      return begun.receipt;
    });
  }

  recordDecisionShadow(nodeId: string, leaseId: string, raw: unknown): DecisionShadowObservation {
    return this.transaction(() => {
      const stage = this.db.prepare(`
        SELECT s.id, s.run_id, s.activity_json, s.attempt, s.lease_expires_at FROM stages s JOIN runs r ON r.id = s.run_id
        WHERE s.node_id = ? AND s.lease_id = ? AND s.status = 'running' AND s.lease_expires_at > ?
          AND r.status = 'running'
        ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF s" : ""}
      `).get(nodeId, leaseId, nowIso()) as Row | undefined;
      if (!stage) throw new Error("Активная аренда не найдена");
      // The query's timestamp may predate a row-lock wait, including on retries.
      const leaseExpiresAt = Date.parse(String(stage.lease_expires_at));
      if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Date.now()) throw new Error("Активная аренда не найдена");
      const activity = parseJson<Record<string, unknown>>(stage.activity_json, {});
      if (activity.decisionShadowObservation) return activity.decisionShadowObservation as DecisionShadowObservation;
      if (!activity.decisionShadowLease || !activity.decisionShadowConfig) throw new Error("Shadow-проверка не назначена");
      const config = normalizeDecisionShadowConfig(activity.decisionShadowConfig);
      const observation = validateDecisionShadowResult(raw, activity.decisionShadowLease as DecisionShadowLease, config.profileJson);
      activity.decisionShadowObservation = observation;
      const history = recordAssignmentObservation(assignmentHistory(activity.decisionShadowAssignmentHistory), Number(stage.attempt), observation);
      if (history) activity.decisionShadowAssignmentHistory = history;
      const accounting = recordCallerReturn(callerAccounting(activity.decisionShadowCallerAccounting), Number(stage.attempt), observation);
      if (accounting) activity.decisionShadowCallerAccounting = accounting;
      this.db.prepare("UPDATE stages SET activity_json = ? WHERE id = ?").run(JSON.stringify(activity), String(stage.id));
      this.addDecisionShadowEvent(String(stage.run_id), String(stage.id), nodeId, observation);
      // Roll back both writes if persistence outlasted ownership, before COMMIT.
      if (leaseExpiresAt <= Date.now()) throw new Error("Активная аренда не найдена");
      return observation;
    });
  }

  renewLease(nodeId: string, leaseId: string): boolean {
    return this.renewWorkerLease("stages", nodeId, leaseId);
  }

  private renewWorkerLease(table: "stages" | "knowledge_embedding_jobs", nodeId: string, leaseId: string): boolean {
    if (table === "stages") this.enforceRunIdentities();
    const expiredDuringWrite = new Error("Аренда истекла во время продления");
    try {
      return this.transaction(() => {
        const lease = this.db.prepare(`
          SELECT id, lease_expires_at FROM ${table}
          WHERE node_id = ? AND lease_id = ? AND status = 'running'
          ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE" : ""}
        `).get(nodeId, leaseId) as Row | undefined;
        const expiresAt = unexpiredLeaseDeadline(lease);
        if (expiresAt === null) return false;
        const result = this.db.prepare(`
          UPDATE ${table} SET lease_expires_at = ?, updated_at = ?
          WHERE node_id = ? AND lease_id = ? AND status = 'running'
        `).run(futureIso(this.leaseTtlSeconds), nowIso(), nodeId, leaseId);
        // A table lock can delay UPDATE after the ownership row was acquired.
        // Rejecting must roll the written deadline back before returning false.
        if (expiresAt <= Date.now()) throw expiredDuringWrite;
        return result.changes === 1;
      });
    } catch (error) {
      // Nested callers must propagate to the transaction that owns rollback.
      if (error === expiredDuringWrite && this.transactionDepth === 0) return false;
      throw error;
    }
  }

  appendLeaseEvent(
    nodeId: string,
    leaseId: string,
    level: string,
    message: string,
    data: Record<string, unknown> | null,
  ): EventRecord {
    const stage = this.db
      .prepare("SELECT id, run_id FROM stages WHERE node_id = ? AND lease_id = ? AND status = 'running'")
      .get(nodeId, leaseId) as Row | undefined;
    if (!stage) throw new Error("Активная аренда не найдена");
    return this.addEvent(
      String(stage.run_id),
      String(stage.id),
      nodeId,
      level,
      "worker.log",
      message.slice(0, 4_000),
      data,
    );
  }

  private resultKnowledgeSources(runId: string, projectId: string, validatingStageId?: string) {
    const history = this.getRunKnowledgeSources(runId, projectId) ?? [];
    if (!history.length) return [];
    const stages = this.db.prepare(`SELECT id, attempt FROM stages WHERE run_id = ?
      AND (status = 'completed' OR (id = ? AND status = 'running'))`).all(runId, validatingStageId ?? null);
    return sourcesForAttempts(history, stages.map(stage => ({ id: String(stage.id), attempt: Number(stage.attempt) })));
  }

  private businessOutputContext(runId: string, projectId: string, validatingStageId?: string) {
    const currentSource = this.db.prepare(`
      SELECT k.char_start, k.char_end, k.ordinal, d.id, d.content_sha256, d.original_sha256, d.extraction_state,
        d.extraction_report_json, d.extraction_review_json, d.extraction_revision
      FROM knowledge_chunks k JOIN knowledge_documents d ON d.id = k.document_id
      JOIN knowledge_collections c ON c.id = k.collection_id
      WHERE c.project_id = ? AND c.id = ? AND d.id = ? AND k.id = ?
        AND d.content_sha256 = ? AND k.content_sha256 = ?
        AND (d.original_sha256 IS NULL OR (d.status = 'ready' AND d.extraction_state IN ('scope_recorded', 'accepted_text')))
    `);
    const sources = this.resultKnowledgeSources(runId, projectId, validatingStageId).filter((source) => {
      const row = currentSource.get(projectId, source.provenance.collectionId, source.provenance.documentId, source.provenance.chunkId,
        source.provenance.documentSha256, source.provenance.chunkSha256) as Row | undefined;
      if (!row) return false;
      const p = source.provenance;
      if ((p.originalSha256 ?? null) !== row.original_sha256) return false;
      if ((p.extraction?.profile === "csv-values.v1" || p.extraction?.profile === "xlsx-values.v1")
        && (p.charStart !== Number(row.char_start) || p.charEnd !== Number(row.char_end) || p.chunkOrdinal !== Number(row.ordinal))) return false;
      if (!row.original_sha256) return true;
      try { return JSON.stringify(source.provenance.extraction) === JSON.stringify(this.knowledgeExtractionProvenance(row)); }
      catch { return false; }
    });
    const run = this.db.prepare(`SELECT r.input, r.knowledge_collection_ids_json, pi.graph_json FROM runs r
      JOIN process_instances pi ON pi.run_id = r.id WHERE r.id = ? AND r.project_id = ?`).get(runId, projectId) as Row | undefined;
    const contract = run && (JSON.parse(String(run.graph_json)) as ProcessGraph).nodes.find(node => node.type === "start")?.config.inputContract;
    return { sources, context: {
      ...reportEvidenceContext(contract, String(run?.input ?? ""), sources, sheet => tableDocuments(this.db, projectId,
        normalizeKnowledgeCollectionIds(parseJson(run?.knowledge_collection_ids_json, [])), sheet, row => this.knowledgeExtractionProvenance(row))),
      sourceMarkers: new Set(sources.map(source => source.marker)),
      artifactSha256: (id: string) => {
        if (!this.db.prepare("SELECT id FROM artifacts WHERE id = ? AND run_id = ?").get(id, runId)) return null;
        return String(this.getArtifactDownload(id, projectId)?.artifact.sha256 ?? "");
      },
    } };
  }

  completeLease(
    nodeId: string,
    leaseId: string,
    output: string,
    workerArtifacts: WorkerArtifactInput[] = [],
    executionMetrics: WorkerExecutionMetrics = {},
  ): { runCompleted: boolean; processInstanceId: string | null } {
    this.enforceRunIdentities();
    const metrics = normalizeExecutionMetrics(executionMetrics);
    let completedRunId: string | null = null;
    let outputRejected = false;
    const result = this.transaction(() => {
      const stage = this.db
        .prepare(`
          SELECT s.*, r.project_id, r.replay_of_run_id, r.result_destination, r.artifact_path, a.name AS agent_name
          FROM stages s
          JOIN runs r ON r.id = s.run_id
          JOIN agents a ON a.id = s.agent_id
          WHERE s.node_id = ? AND s.lease_id = ? AND s.status = 'running'
          ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF s" : ""}
        `)
        .get(nodeId, leaseId) as Row | undefined;
      // Admit the terminal transition under the row lock, before artifacts or state writes.
      assertUnexpiredStageLease(stage);
      if (output.length > 900_000) throw new Error("Результат этапа превышает лимит 900000 символов");
      const executingMcpCalls = Number((this.db.prepare(`
        SELECT COUNT(*) AS count FROM mcp_tool_calls
        WHERE lease_id = ? AND status = 'executing'
      `).get(leaseId) as Row).count);
      if (executingMcpCalls > 0) {
        throw new Error("Нельзя завершить аренду, пока MCP-вызов ещё выполняется");
      }
      this.expireWaitingMcpCallsForLease(leaseId, "Lease завершён до получения approval");
      const contractInstance = this.db.prepare(`
        SELECT pi.id, pi.graph_json, pi.loop_counts_json, r.input
        FROM process_instances pi JOIN runs r ON r.id = pi.run_id WHERE pi.run_id = ?
      `).get(String(stage.run_id)) as Row | undefined;
      const graph = contractInstance ? parseJson<ProcessGraph>(contractInstance.graph_json, {nodes: [], edges: []}) : undefined;
      const contractNode = graph?.nodes.find(node => node.id === stage.process_node_id);
      const problem = contractInstance && graph
        ? this.storedContractFailure(String(stage.run_id), graph, String(contractInstance.input)) : null;
      if (contractInstance && problem && stage.stage_kind !== "compensation") {
        // An older coordinator may already have dispatched this HTTP request. Preserve
        // its configured undo operation, but never publish artifacts or take the next edge.
        if (stage.stage_kind === "http" && contractNode?.type === "http") {
          this.armProcessCompensation(contractInstance, stage, contractNode, output);
        }
        this.failProcessInstance(String(contractInstance.id), String(stage.run_id), problem);
        outputRejected = true;
        completedRunId = String(stage.run_id);
        const parent = this.db.prepare("SELECT parent_instance_id FROM process_subprocess_links WHERE child_instance_id = ?")
          .get(String(contractInstance.id)) as Row | undefined;
        return {runCompleted: false, processInstanceId: String(parent?.parent_instance_id ?? contractInstance.id)};
      }
      this.restoreReplayContract(stage, String(stage.id));
      const shadowActivity = parseJson<Record<string, unknown>>(stage.activity_json, {});
      if (shadowActivity.dataPhase === "classify") {
        const verdict = this.dataPolicies.completeClassification(String(stage.run_id), leaseId, output);
        output = JSON.stringify(verdict);
        workerArtifacts = [];
        this.addEvent(String(stage.run_id), String(stage.id), nodeId, "info", "data.classified", "Контекст проверен", { ...verdict, contextSha256: this.dataPolicies.get(String(stage.run_id))!.contextSha256 });
      }
      if (shadowActivity.decisionShadowLease && !shadowActivity.decisionShadowObservation) {
        shadowActivity.decisionShadowObservation = unavailableDecision("missing_result");
        const history = recordAssignmentObservation(assignmentHistory(shadowActivity.decisionShadowAssignmentHistory),
          Number(stage.attempt), shadowActivity.decisionShadowObservation as DecisionShadowObservation);
        if (history) shadowActivity.decisionShadowAssignmentHistory = history;
        this.db.prepare("UPDATE stages SET activity_json = ? WHERE id = ?").run(JSON.stringify(shadowActivity), String(stage.id));
        this.addDecisionShadowEvent(String(stage.run_id), String(stage.id), nodeId,
          shadowActivity.decisionShadowObservation as DecisionShadowObservation);
      }
      completedRunId = String(stage.run_id);
      const snapshot = parseAgentSnapshot(stage.agent_snapshot_json);
      if (snapshot) stage.agent_name = snapshot.name;
      const timestamp = nowIso();

      const selectedOutputContract = contractNode?.config.outputContract
        ?? (shadowActivity.businessOutputContract as { id?: unknown } | undefined)?.id;
      if (selectedOutputContract !== undefined) {
        let receipt;
        try {
          normalizeBusinessOutputContract(selectedOutputContract);
          const projectId = String(stage.project_id);
          receipt = validateBusinessReportOutput(output, this.businessOutputContext(String(stage.run_id), projectId, String(stage.id)).context);
          const pinnedContract = shadowActivity.businessOutputContract as { schemaSha256?: string } | undefined;
          if (pinnedContract && pinnedContract.schemaSha256 !== receipt.schemaSha256) {
            // A different schema cannot attest to specific fields or cells.
            const { contract, schemaSha256, outputSha256, factualClaims } = receipt;
            receipt = { contract, schemaSha256, outputSha256, factualClaims, status: "invalid", codes: ["schema_revision_mismatch"] };
          }
        } catch {
          receipt = { status: "invalid", codes: ["validator_unavailable"] };
        }
        this.addEvent(String(stage.run_id), String(stage.id), nodeId,
          receipt.status === "validated" ? "info" : "warn", "business.output.validated",
          receipt.status === "validated" ? "Структура, ссылки и расчёты проверены; утверждения требуют решения человека"
            : "Бизнес-результат требует исправления или ручной проверки", { ...receipt });
        if (receipt.status !== "validated") {
          outputRejected = true;
          this.db.prepare(`UPDATE stages SET status = 'failed', output = ?, metrics_json = ?, lease_expires_at = NULL,
            completed_at = ?, updated_at = ? WHERE id = ?`)
            .run(output, JSON.stringify(metrics), timestamp, timestamp, String(stage.id));
          const [code] = receipt.codes;
          const message = code && reportEvidenceErrors[code];
          const failure = message ? `${message} (${code})`
            : `Контракт бизнес-результата: ${receipt.codes.join(", ")}. Требуется ручная проверка.`;
          if (!contractInstance) {
            this.db.prepare("UPDATE runs SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ?")
              .run(timestamp, timestamp, String(stage.run_id));
            this.addEvent(String(stage.run_id), String(stage.id), nodeId, "error", "stage.failed", failure, null);
            return { runCompleted: false, processInstanceId: null };
          }
          this.failProcessInstance(String(contractInstance.id), String(stage.run_id), failure);
          const parent = this.db.prepare("SELECT parent_instance_id FROM process_subprocess_links WHERE child_instance_id = ?")
            .get(String(contractInstance!.id)) as Row | undefined;
          return { runCompleted: false, processInstanceId: String(parent?.parent_instance_id ?? contractInstance!.id) };
        }
      }

      this.db
        .prepare(`
          UPDATE stages
          SET status = 'completed', output = ?, lease_expires_at = NULL,
              metrics_json = ?, completed_at = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(output, JSON.stringify(metrics), timestamp, timestamp, String(stage.id));
      const routing = parseJson<ModelRoutingDecision | null>(stage.routing_json, null);
      const benchmarkModel = metrics.model ?? routing?.selectedModel ?? null;
      if (benchmarkModel) this.recordModelBenchmark(nodeId, benchmarkModel, metrics, timestamp);
      let storedArtifacts = 0;
      const artifactDestination = normalizeResultDestination(stage.result_destination) === "artifacts";
      const a2aFileOutput = Boolean(this.db.prepare(`
        SELECT t.id FROM a2a_tasks t JOIN a2a_endpoints e ON e.id = t.endpoint_id
        WHERE t.run_id = ? AND e.file_artifacts_enabled = 1 LIMIT 1
      `).get(String(stage.run_id)));
      if (!problem && artifactDestination) {
        this.persistStageOutputArtifact(stage, output);
        storedArtifacts += 1;
      }
      if (!problem && (artifactDestination || a2aFileOutput)) {
        storedArtifacts += this.persistWorkerArtifacts(stage, workerArtifacts);
      }
      this.addEvent(String(stage.run_id), String(stage.id), nodeId, "info", "stage.completed", "Этап завершён", {
        kind: "output",
        characters: output.length,
        storedArtifacts,
        metrics,
      });

      if (stage.stage_kind === "compensation") {
        const compensation = this.db.prepare(`
          SELECT instance_id FROM process_compensations WHERE compensation_stage_id = ?
        `).get(String(stage.id)) as Row | undefined;
        this.completeCompensation(stage, output);
        return {
          runCompleted: false,
          processInstanceId: compensation ? String(compensation.instance_id) : null,
        };
      }

      const processInstance = this.db
        .prepare("SELECT id, graph_json, loop_counts_json FROM process_instances WHERE run_id = ?")
        .get(String(stage.run_id)) as Row | undefined;
      if (processInstance) {
        const graph = parseJson<ProcessGraph>(processInstance.graph_json, { nodes: [], edges: [] });
        const processNodeId = typeof stage.process_node_id === "string" ? stage.process_node_id : "";
        const processNode = graph.nodes.find((node) => node.id === processNodeId);
        this.db
          .prepare("UPDATE process_instances SET last_output = ?, updated_at = ? WHERE id = ?")
          .run(output, timestamp, String(processInstance.id));
        if (!processNode || !["agent", "data_classification", "http"].includes(processNode.type)) {
          this.failProcessInstance(
            String(processInstance.id),
            String(stage.run_id),
            "Не удалось сопоставить завершённый lease с шагом процесса",
          );
          return { runCompleted: false, processInstanceId: String(processInstance.id) };
        }
        if (processNode.type === "http") {
          this.armProcessCompensation(processInstance, stage, processNode, output);
        }
        const nextEdge = outgoingEdge(graph, processNode.id, "default");
        if (!nextEdge) {
          this.failProcessInstance(
            String(processInstance.id),
            String(stage.run_id),
            `У шага «${processNode.name}» отсутствует следующий переход`,
          );
          return { runCompleted: false, processInstanceId: String(processInstance.id) };
        }
        const tokenId = typeof stage.process_token_id === "string" ? stage.process_token_id : "";
        if (!tokenId) {
          this.failProcessInstance(String(processInstance.id), String(stage.run_id), "У process stage отсутствует execution token");
          return { runCompleted: false, processInstanceId: String(processInstance.id) };
        }
        const processCompleted = this.advanceProcessToken(String(processInstance.id), tokenId, nextEdge.target, output);
        this.syncProcessAggregateStatus(String(processInstance.id));
        const parentLink = this.db.prepare(`
          SELECT parent_instance_id FROM process_subprocess_links WHERE child_instance_id = ?
        `).get(String(processInstance.id)) as Row | undefined;
        return {
          runCompleted: processCompleted,
          processInstanceId: parentLink ? String(parentLink.parent_instance_id) : String(processInstance.id),
        };
      }

      const next = this.db
        .prepare("SELECT * FROM stages WHERE run_id = ? AND position > ? ORDER BY position LIMIT 1")
        .get(String(stage.run_id), Number(stage.position)) as Row | undefined;
      if (!next) {
        this.db
          .prepare("UPDATE runs SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?")
          .run(timestamp, timestamp, String(stage.run_id));
        if (normalizeResultDestination(stage.result_destination) === "artifacts") {
          this.persistFinalResultArtifact(stage, output);
        }
        this.addEvent(String(stage.run_id), null, nodeId, "info", "run.completed", "Цепочка агентов завершена", null);
        return { runCompleted: true, processInstanceId: null };
      }

      if (Number(next.requires_approval) === 1) {
        this.db
          .prepare("UPDATE stages SET status = 'waiting_approval', updated_at = ? WHERE id = ?")
          .run(timestamp, String(next.id));
        this.db
          .prepare("UPDATE runs SET status = 'waiting_approval', updated_at = ? WHERE id = ?")
          .run(timestamp, String(stage.run_id));
        this.addEvent(
          String(stage.run_id),
          String(next.id),
          null,
          "warn",
          "approval.requested",
          "Следующий этап ожидает подтверждения",
          { position: next.position },
        );
      } else {
        this.db.prepare("UPDATE stages SET status = 'queued', updated_at = ? WHERE id = ?").run(timestamp, String(next.id));
        this.db.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?").run(timestamp, String(stage.run_id));
      }
      return { runCompleted: false, processInstanceId: null };
    });
    const spanAttributes: Record<string, string | number | boolean> = {
      "agat.output.characters": output.length,
    };
    if (metrics.durationMs !== undefined) spanAttributes["agat.stage.duration_ms"] = metrics.durationMs;
    if (metrics.modelCalls !== undefined) spanAttributes["agat.model.calls"] = metrics.modelCalls;
    if (metrics.toolCalls !== undefined) spanAttributes["agat.tool.calls"] = metrics.toolCalls;
    if (metrics.inputTokens !== undefined) spanAttributes["gen_ai.usage.input_tokens"] = metrics.inputTokens;
    if (metrics.outputTokens !== undefined) spanAttributes["gen_ai.usage.output_tokens"] = metrics.outputTokens;
    if (metrics.model) spanAttributes["gen_ai.response.model"] = metrics.model;
    this.telemetry.endStage(leaseId, { status: outputRejected ? "failed" : "completed", attributes: spanAttributes });
    if (completedRunId) {
      const terminal = this.db.prepare("SELECT status FROM runs WHERE id = ?").get(completedRunId) as Row | undefined;
      if (terminal?.status === "completed") this.telemetry.endRun(completedRunId, { status: "completed" });
      else if (terminal?.status === "failed") this.telemetry.endRun(completedRunId, { status: "failed", errorType: "ProcessFailed" });
      else if (terminal?.status === "cancelled") this.telemetry.endRun(completedRunId, { status: "cancelled" });
    }
    return result;
  }

  failLease(nodeId: string, leaseId: string, errorMessage: string, contextLimit?: ContextLimit): { retrying: boolean; processInstanceId: string | null } {
    let failedRunId: string | null = null;
    const result = this.transaction(() => {
      const stage = this.db
        .prepare(`
          SELECT * FROM stages WHERE node_id = ? AND lease_id = ? AND status = 'running'
          ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE" : ""}
        `)
        .get(nodeId, leaseId) as Row | undefined;
      // A prior owner must not clear a replacement lease while this request waits.
      assertUnexpiredStageLease(stage);
      failedRunId = String(stage.run_id);
      if (contextLimit !== undefined) {
        if (!isContextLimit(contextLimit)) throw new Error("Неизвестный лимит контекста");
        errorMessage = contextLimitHints[contextLimit];
      }
      if (this.dataPolicies.get(failedRunId)) errorMessage = "Защищённый этап не выполнен; содержимое ошибки скрыто";
      const processInstance = this.db.prepare("SELECT id FROM process_instances WHERE run_id = ?")
        .get(String(stage.run_id)) as Row | undefined;
      this.expireWaitingMcpCallsForLease(leaseId, "Worker завершил lease с ошибкой");
      const sideEffectGuard = this.leaseHasUncertainMcpSideEffects(leaseId);
      const retrying = !contextLimit && Number(stage.attempt) < Number(stage.max_attempts) && !sideEffectGuard;
      const timestamp = nowIso();

      this.db
        .prepare(`
          UPDATE stages
          SET status = ?, node_id = NULL, lease_id = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ?
        `)
        .run(retrying ? "queued" : "failed", timestamp, String(stage.id));
      if (retrying) {
        const retryStatus = stage.stage_kind === "compensation" ? "compensating" : "queued";
        this.db.prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?")
          .run(retryStatus, timestamp, String(stage.run_id));
        this.db.prepare("UPDATE process_instances SET status = ?, updated_at = ? WHERE run_id = ?")
          .run(retryStatus, timestamp, String(stage.run_id));
      } else {
        if (stage.stage_kind === "compensation" && processInstance) {
          this.db.prepare(`
            UPDATE process_compensations
            SET status = 'failed', error = ?, completed_at = ?
            WHERE compensation_stage_id = ?
          `).run(errorMessage.slice(0, 4_000), timestamp, String(stage.id));
          this.db.prepare(`
            UPDATE process_instances SET compensation_error = ?, status = 'compensating', updated_at = ? WHERE id = ?
          `).run(errorMessage.slice(0, 4_000), timestamp, String(processInstance.id));
          this.db.prepare(`UPDATE runs SET status = 'compensating', updated_at = ? WHERE id = ?`)
            .run(timestamp, String(stage.run_id));
          this.queueNextCompensation(String(processInstance.id), String(stage.run_id));
        } else if (processInstance) {
          this.triggerProcessFailure(String(processInstance.id), String(stage.run_id), errorMessage, "failed");
        } else {
          this.db.prepare("UPDATE runs SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ?")
            .run(timestamp, timestamp, String(stage.run_id));
        }
      }
      this.addEvent(
        String(stage.run_id),
        String(stage.id),
        nodeId,
        "error",
        retrying ? "stage.retrying" : "stage.failed",
        errorMessage.slice(0, 4_000),
        { attempt: stage.attempt, maxAttempts: stage.max_attempts, sideEffectGuard, ...(contextLimit && { contextLimit }) },
      );
      const parentLink = processInstance ? this.db.prepare(`
        SELECT parent_instance_id FROM process_subprocess_links WHERE child_instance_id = ?
      `).get(String(processInstance.id)) as Row | undefined : undefined;
      return {
        retrying,
        processInstanceId: parentLink
          ? String(parentLink.parent_instance_id)
          : processInstance ? String(processInstance.id) : null,
      };
    });
    this.telemetry.endStage(leaseId, {
      status: "failed",
      errorType: errorMessage.split(":", 1)[0]?.slice(0, 120) || "WorkerError",
    });
    if (!result.retrying && failedRunId) {
      const run = this.db.prepare(`SELECT status FROM runs WHERE id = ?`).get(failedRunId) as Row | undefined;
      if (run?.status === "failed" || run?.status === "cancelled") {
        this.telemetry.endRun(failedRunId, {
          status: String(run.status) as "failed" | "cancelled",
          errorType: errorMessage.split(":", 1)[0]?.slice(0, 120) || "WorkerError",
        });
      }
    }
    return result;
  }

  decideApproval(stageId: string, approved: boolean, projectId = "default", formData?: unknown): string | null {
    const project = this.requireProject(projectId);
    return this.transaction(() => {
      const stage = this.db
        .prepare(`
          SELECT s.*, r.input AS run_input FROM stages s JOIN runs r ON r.id = s.run_id
          WHERE s.id = ? AND s.status = 'waiting_approval' AND r.project_id = ?
          ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF s" : ""}
        `)
        .get(stageId, project) as Row | undefined;
      if (!stage) throw new ApprovalConflict("Запрос подтверждения не найден");
      const processInstance = this.db.prepare("SELECT id, graph_json, loop_counts_json FROM process_instances WHERE run_id = ?")
        .get(String(stage.run_id)) as Row | undefined;
      const timestamp = nowIso();
      if (approved) {
        const activity = parseJson<{ form?: ProcessApprovalForm; formData?: unknown }>(stage.activity_json, {});
        const values = validateProcessFormData(activity.form, formData);
        const output = activity.form
          ? processFormOutput(typeof stage.stage_input === "string" ? stage.stage_input : String(stage.run_input), values)
          : typeof stage.stage_input === "string" ? stage.stage_input : null;
        if (activity.form) {
          this.db.prepare("UPDATE stages SET activity_json = ? WHERE id = ?")
            .run(JSON.stringify({ ...activity, formData: values }), stageId);
        }
        if (stage.stage_kind === "approval") {
          this.db.prepare(`
            UPDATE stages
            SET status = 'completed', output = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ?
            WHERE id = ?
          `).run(output ?? "", timestamp, timestamp, timestamp, String(stage.id));
          this.db.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?").run(timestamp, String(stage.run_id));
          this.addEvent(String(stage.run_id), stageId, null, "info", "approval.approved", "Действие разрешено оператором", {
            processNodeId: stage.process_node_id,
            stageKind: "approval",
            ...(activity.form ? { formData: values } : {}),
          });
          if (!processInstance || typeof stage.process_node_id !== "string") {
            return processInstance ? String(processInstance.id) : null;
          }
          const graph = parseJson<ProcessGraph>(processInstance.graph_json, { nodes: [], edges: [] });
          const edge = outgoingEdge(graph, stage.process_node_id, "default");
          if (!edge) {
            this.failProcessInstance(String(processInstance.id), String(stage.run_id), "После подтверждения отсутствует переход");
            return String(processInstance.id);
          }
          const tokenId = typeof stage.process_token_id === "string" ? stage.process_token_id : "";
          if (!tokenId) {
            this.failProcessInstance(String(processInstance.id), String(stage.run_id), "У approval stage отсутствует execution token");
            return String(processInstance.id);
          }
          this.advanceProcessToken(
            String(processInstance.id),
            tokenId,
            edge.target,
            output,
          );
          this.syncProcessAggregateStatus(String(processInstance.id));
          return String(processInstance.id);
        }
        if (activity.form) {
          this.db.prepare("UPDATE stages SET stage_input = ? WHERE id = ?").run(output, stageId);
        }
        this.db.prepare("UPDATE stages SET status = 'queued', updated_at = ? WHERE id = ?").run(timestamp, String(stage.id));
        this.db.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?").run(timestamp, String(stage.run_id));
        this.db
          .prepare("UPDATE process_instances SET status = 'queued', updated_at = ? WHERE run_id = ?")
          .run(timestamp, String(stage.run_id));
        this.addEvent(String(stage.run_id), stageId, null, "info", "approval.approved", "Действие разрешено оператором", activity.form ? { formData: values } : null);
        if (processInstance) this.syncProcessAggregateStatus(String(processInstance.id));
      } else {
        this.db.prepare("UPDATE stages SET status = 'cancelled', updated_at = ? WHERE id = ?").run(timestamp, String(stage.id));
        this.addEvent(String(stage.run_id), stageId, null, "warn", "approval.rejected", "Действие отклонено оператором", null);
        if (processInstance) {
          this.triggerProcessFailure(String(processInstance.id), String(stage.run_id), "Действие отклонено оператором", "cancelled");
        } else {
          this.db.prepare("UPDATE runs SET status = 'cancelled', completed_at = ?, updated_at = ? WHERE id = ?")
            .run(timestamp, timestamp, String(stage.run_id));
          this.telemetry.endRun(String(stage.run_id), { status: "cancelled" });
        }
      }
      return processInstance ? String(processInstance.id) : null;
    });
  }

  getOverview(projectId = "default"): Record<string, unknown> {
    const project = this.requireProject(projectId);
    this.completeAutomaticWaitStages();
    this.cleanupExpiredLeases();
    this.cleanupExpiredMcpCalls();
    const schedulerMode = this.getSetting("scheduler_mode") ?? "sequential";
    const globalMaxConcurrency = Number(this.getSetting("global_max_concurrency") ?? "1");
    const modelRouterPolicy = this.getModelRouterPolicy();
    const nodes = (this.db
      .prepare(`
        SELECT n.*,
          (SELECT COUNT(*) FROM stages s WHERE s.node_id = n.id AND s.status = 'running')
          + (SELECT COUNT(*) FROM knowledge_embedding_jobs j WHERE j.node_id = n.id AND j.status = 'running') AS used_concurrency
        FROM nodes n WHERE n.trust_kind <> 'server'
        ORDER BY CASE n.status WHEN 'online' THEN 0 WHEN 'sleeping' THEN 1 ELSE 2 END, n.created_at, n.id
      `)
      .all() as Row[]).map((row) => this.nodeDto(row));

    const runRows = this.db
      .prepare(`
        SELECT * FROM runs
        WHERE project_id = ?
        ORDER BY
          CASE status
            WHEN 'running' THEN 0
            WHEN 'compensating' THEN 1
            WHEN 'queued' THEN 2
            WHEN 'waiting_approval' THEN 3
            WHEN 'waiting_external' THEN 4
            ELSE 5
          END,
          created_at DESC
        LIMIT 100
      `)
      .all(project) as Row[];
    const runs = runRows.map((run) => this.runDto(run));
    const events = (this.db.prepare(`
      SELECT e.* FROM events e
      LEFT JOIN runs r ON r.id = e.run_id
      WHERE e.project_id IN ('global', ?)
      ORDER BY e.id DESC LIMIT 80
    `).all(project) as Row[])
      .reverse()
      .map((row) => this.eventDto(row));
    const approvals = this.db
      .prepare(`
        SELECT s.id AS stage_id, s.run_id, s.stage_kind, s.activity_json, s.stage_input,
          r.name AS run_name, a.name AS agent_name, r.input
        FROM stages s
        JOIN runs r ON r.id = s.run_id
        JOIN agents a ON a.id = s.agent_id
        WHERE s.status = 'waiting_approval' AND r.project_id = ?
        ORDER BY r.updated_at ASC
      `)
      .all(project) as Row[];
    const mcpApprovals = this.db.prepare(`
      SELECT id, run_id, stage_id, server_name, public_name, risk, risk_tier,
        policy, required_approvals, policy_version, policy_sha256, policy_rule_id,
        policy_reason, arguments_summary_json, preview_diff_json, created_at, expires_at
      FROM mcp_tool_calls
      WHERE project_id = ? AND status = 'waiting_approval' AND expires_at > ?
        AND EXISTS (
          SELECT 1 FROM stages s WHERE s.id = mcp_tool_calls.stage_id AND s.status = 'running'
            AND s.node_id = mcp_tool_calls.node_id AND s.lease_id = mcp_tool_calls.lease_id AND s.lease_expires_at > ?
        )
      ORDER BY created_at ASC
    `).all(project, nowIso(), nowIso()) as Row[];
    const agents = this.listAgents(project);
    const credentials = this.listCredentials(project);
    const processes = this.listProcesses(project);
    const processInstances = this.listProcessInstances(100, project);
    const knowledge = this.knowledgeOverview(project);
    const models = [
      ...new Set([
        ...nodes.flatMap((node) => node.models as string[]),
        ...agents.flatMap((agent) => typeof agent.model === "string" ? [agent.model] : []),
      ]),
    ];
    const onlineModels = [
      ...new Set(
        nodes
          .filter((node) => node.status === "online")
          .flatMap((node) => node.models as string[]),
      ),
    ];
    const runCounts = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total_runs,
          SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_runs,
          SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS active_runs,
          SUM(CASE WHEN status = 'waiting_approval' THEN 1 ELSE 0 END) AS waiting_approvals,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_runs,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_runs
        FROM runs
        WHERE project_id = ?
      `)
      .get(project) as Row;
    const activeLeases = Number((this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM stages WHERE status = 'running')
        + (SELECT COUNT(*) FROM knowledge_embedding_jobs WHERE status = 'running') AS count
    `).get() as Row).count);
    const onlineNodes = nodes.filter((node) => node.status === "online");
    const onlineProfiles = onlineNodes.flatMap((node) => node.modelProfiles as Array<Record<string, unknown>>);
    const benchmarkTimestamps = onlineProfiles
      .map((profile) => (profile.benchmark as Record<string, unknown> | null)?.lastObservedAt)
      .filter((value): value is string => typeof value === "string");
    const agentsById = new Map(agents.map((agent) => [String(agent.id), agent]));
    const readyAgents = agents.filter((agent) => {
      const runtimeConfig = normalizeAgentRuntimeConfig(agent.runtimeConfig);
      const specialistModels = runtimeConfig.profile === "specialist_team_v1"
        ? runtimeConfig.specialistAgentIds.map((id) => agentsById.get(id)?.model)
        : [];
      const requestedModels = [agent.model, ...specialistModels]
        .filter((model): model is string => typeof model === "string" && model.length > 0);
      const requestedRuntime = normalizeAgentRuntime(agent.runtime);
      return onlineNodes.some((node) => {
        const advertisedModels = node.models as string[];
        const advertisedRuntimes = normalizeAgentRuntimes(node.agentRuntimes);
        const advertisedProfiles = normalizeAgentRuntimeProfiles(node.agentRuntimeProfiles);
        const modelCompatible = advertisedModels.length === 0
          || requestedModels.every((model) => advertisedModels.includes(model));
        const profileCompatible = requestedRuntime !== "langgraph"
          || advertisedProfiles.includes(runtimeConfig.profile);
        return modelCompatible && advertisedRuntimes.includes(requestedRuntime) && profileCompatible;
      });
    }).length;

    return {
      generatedAt: nowIso(),
      modelConnections: this.modelConnections.list(project).map(({reference,name,provider,model,enabled,local,revision,recipient}) =>
        ({reference,name,provider,model,enabled,local,revision,recipient})),
      project: this.listProjects().find((candidate) => candidate.id === project) ?? null,
      scheduler: {
        mode: schedulerMode,
        globalMaxConcurrency,
        activeLeases,
      },
      modelRouter: {
        policy: modelRouterPolicy,
        profiledModels: onlineProfiles.filter((profile) => profile.profileKnown === true).length,
        benchmarkedModels: onlineProfiles.filter((profile) => profile.benchmark !== null).length,
        lastBenchmarkAt: benchmarkTimestamps.sort().at(-1) ?? null,
      },
      counts: {
        queued: Number(runCounts.queued_runs),
        activeRuns: Number(runCounts.active_runs),
        waitingApprovals: Number(runCounts.waiting_approvals) + mcpApprovals.length,
        completedRuns: Number(runCounts.completed_runs),
        failedRuns: Number(runCounts.failed_runs),
        totalRuns: Number(runCounts.total_runs),
        agents: agents.length,
        readyAgents,
        nodes: nodes.length,
        onlineNodes: onlineNodes.length,
        models: onlineModels.length,
        totalModels: models.length,
        processes: processes.length,
        publishedProcesses: processes.filter((process) => Number(process.publishedVersion) > 0).length,
        activeProcessInstances: processInstances.filter((instance) =>
          ["queued", "running", "waiting_approval"].includes(String(instance.status)),
        ).length,
      },
      agents,
      credentials,
      processes,
      processInstances,
      runs,
      nodes,
      models,
      approvals: [
        ...approvals.map((row) => {
          const activity = parseJson<{ form?: ProcessApprovalForm; mode?: string; message?: string }>(row.activity_json, {});
          return {
            kind: "stage",
            expiresAt: null,
            stageId: row.stage_id,
            runId: row.run_id,
            runName: row.run_name,
            agentName: row.stage_kind === "approval" ? "Ручное подтверждение" : row.agent_name,
            // A configured instruction can contain conditions for the decision.
            // Only the fallback preview of arbitrary run input is abbreviated.
            summary: row.stage_kind === "approval" && activity.message
              ? String(activity.message).slice(0, 2_000)
              : String(row.input).slice(0, 180),
            ...(activity.form ? { form: activity.form } : {}),
            ...(activity.mode ? { mode: activity.mode } : {}),
            input: row.stage_input ?? row.input,
          };
        }),
        ...mcpApprovals.map((row) => {
          const approvers = (this.db.prepare(`
            SELECT actor_display FROM mcp_tool_call_approvals
            WHERE call_id = ? AND decision = 'approve' ORDER BY created_at, actor_subject
          `).all(String(row.id)) as Row[]).map((approval) => String(approval.actor_display));
          return this.mcpApprovalDto(row, approvers);
        }),
      ],
      mcp: {
        servers: this.listMcpServers(project),
        recentCalls: this.listRecentMcpToolCalls(project, 100),
        policy: this.getMcpPolicySnapshot(project),
      },
      knowledge,
      events,
    };
  }

  getRun(runId: string, projectId = "default"): Record<string, unknown> | null {
    const run = this.db.prepare("SELECT * FROM runs WHERE id = ? AND project_id = ?").get(runId, normalizeProjectId(projectId)) as Row | undefined;
    return run ? this.runDto(run) : null;
  }

  getRunTrace(runId: string, projectId = "default"): Record<string, unknown> | null {
    const project = normalizeProjectId(projectId);
    const run = this.db.prepare("SELECT * FROM runs WHERE id = ? AND project_id = ?").get(runId, project) as Row | undefined;
    if (!run) return null;
    const eventRows = this.db
      .prepare("SELECT * FROM events WHERE run_id = ? ORDER BY id ASC LIMIT 10001")
      .all(runId) as Row[];
    const truncated = eventRows.length > 10_000;
    const events = eventRows.slice(0, 10_000).map((row) => this.eventDto(row));
    const artifacts = this.listRunArtifacts(runId);
    const goldenEvaluation = this.goldenEvaluationForRun(runId, project);
    const decisionStageRows = this.db.prepare("SELECT id, status, attempt, lease_id, lease_expires_at, activity_json FROM stages WHERE run_id = ? ORDER BY position")
      .all(runId) as Row[];
    const traceObservedAt = Date.now();
    const decisionStages = decisionStageRows.map(stage => ({ stage,
        activeLease: Boolean(stage.lease_id) && Date.parse(String(stage.lease_expires_at ?? "")) > traceObservedAt,
        activity: parseJson<Record<string, unknown>>(stage.activity_json, {}) }));
    return {
      run: this.runDto(run),
      events,
      artifacts,
      manifest: this.executionManifest(run),
      ...decisionTraceInventory(decisionStages),
      comparison: typeof run.evaluation_group_id === "string" && !goldenEvaluation
        ? this.evaluationComparison(run.evaluation_group_id, project)
        : null,
      goldenEvaluation,
      truncated,
      tracePolicy: {
        rawReasoningStored: false,
        observableProgressStored: true,
        exactInputsStored: true,
        exactOutputsStored: true,
        toolArguments: "redacted",
      },
    };
  }

  private goldenEvaluationForRun(runId: string, projectId: string): Record<string, unknown> | null {
    const link = this.db.prepare(`
      SELECT i.id AS item_id, i.experiment_id, i.run_id, i.judge_run_id
      FROM eval_experiment_items i
      JOIN eval_experiments e ON e.id = i.experiment_id
      WHERE e.project_id = ? AND (i.run_id = ? OR i.judge_run_id = ?)
      LIMIT 1
    `).get(projectId, runId, runId) as Row | undefined;
    if (!link) return null;
    this.refreshEvalExperiment(String(link.experiment_id), projectId);
    const experiment = this.db.prepare("SELECT * FROM eval_experiments WHERE id = ?")
      .get(String(link.experiment_id)) as Row;
    const state = this.evalExperimentState(experiment, false);
    const item = (state.items as Array<Record<string, unknown>>)
      .find((candidate) => candidate.id === link.item_id) ?? null;
    return {
      experimentId: String(link.experiment_id),
      experimentName: String(experiment.name),
      itemId: String(link.item_id),
      runKind: link.judge_run_id === runId ? "model_judge" : "candidate",
      datasetId: String(experiment.dataset_id),
      datasetVersion: Number(experiment.dataset_version),
      promptId: String(experiment.prompt_id),
      promptVersion: Number(experiment.prompt_version),
      minQualityScore: Number(experiment.min_quality_score),
      qualityScore: item?.qualityScore ?? null,
      qualitySource: item?.qualitySource ?? null,
      gates: state.gates,
    };
  }

  // Older replays copied the system prompt but dropped the validation descriptor.
  // Match the original stage by project, agent and position. Never infer a
  // contract from text or copy tool calls, shadow state or an earlier verdict.
  private replayContract(stage: Row, parent: unknown, project: string) {
    const descriptor = (json: unknown) => parseJson<Record<string, unknown>>(json, {})?.businessOutputContract;
    const direct = descriptor(stage.activity_json);
    if (direct || typeof parent !== "string") return direct;
    const origin = this.db.prepare(`
      WITH RECURSIVE prior(id, parent_id) AS (
        SELECT id, replay_of_run_id FROM runs WHERE id = ? AND project_id = ?
        UNION
        SELECT r.id, r.replay_of_run_id FROM runs r JOIN prior p ON p.parent_id = r.id WHERE r.project_id = ?
      )
      SELECT s.activity_json FROM prior p JOIN stages s ON s.run_id = p.id
      WHERE p.parent_id IS NULL AND s.agent_id = ? AND s.position = ?
    `).get(parent, project, project, String(stage.agent_id), Number(stage.position)) as Row | undefined;
    return descriptor(origin?.activity_json);
  }

  private restoreReplayContract(stage: Row, stageId: string): void {
    if (typeof stage.replay_of_run_id !== "string") return;
    const activity = parseJson<Record<string, unknown>>(stage.activity_json, {});
    if (activity?.businessOutputContract) return;
    const contract = this.replayContract(stage, stage.replay_of_run_id, String(stage.project_id));
    if (!contract) return;
    stage.activity_json = JSON.stringify({...activity, businessOutputContract: contract});
    this.db.prepare("UPDATE stages SET activity_json = ? WHERE id = ?").run(String(stage.activity_json), stageId);
  }

  replayRun(
    runId: string,
    input: ReplayRunInput,
    projectId = "default",
  ): { evaluationGroupId: string; runs: Array<{ id: string; status: string; variantName: string }> } | null {
    const project = this.requireProject(projectId);
    const source = this.db.prepare("SELECT * FROM runs WHERE id = ? AND project_id = ?").get(runId, project) as Row | undefined;
    if (!source) return null;
    if (!["completed", "failed", "cancelled"].includes(String(source.status))) {
      throw new Error("Replay доступен только для завершённого запуска");
    }
    const processInstance = this.db.prepare("SELECT id FROM process_instances WHERE run_id = ?").get(runId) as Row | undefined;
    if (processInstance) {
      throw new Error("Replay процесса отключён: он может повторить HTTP или другой внешний side effect");
    }
    const sourceStages = this.db.prepare(`
      SELECT s.*, a.name AS fallback_name, a.role AS fallback_role,
        a.system_prompt, a.model, a.runtime, a.runtime_config_json
      FROM stages s JOIN agents a ON a.id = s.agent_id
      WHERE s.run_id = ? ORDER BY s.position
    `).all(runId) as Row[];
    if (sourceStages.length === 0 || sourceStages.some((stage) => stage.stage_kind !== "agent")) {
      throw new Error("Replay разрешён только для запусков, состоящих из агентных этапов");
    }
    const snapshots = sourceStages.map((stage) => {
      const snapshot = parseAgentSnapshot(stage.agent_snapshot_json);
      if (!snapshot) throw new Error("Execution manifest запуска неполон; безопасный replay невозможен");
      return snapshot;
    });
    const contracts = sourceStages.map(stage => this.replayContract(stage, source.replay_of_run_id, project));
    const knownAgentIds = new Set(snapshots.map((snapshot) => snapshot.id));
    const hasKnowledge = parseJson<string[]>(source.knowledge_collection_ids_json, []).length > 0;
    const rawVariants = input.variants ?? [{ name: "Повтор" }];
    if (!Array.isArray(rawVariants) || rawVariants.length < 1 || rawVariants.length > 2) {
      throw new Error("За один replay можно создать одну или две версии");
    }
    const variants = rawVariants.map((variant, index) => {
      if (!variant || typeof variant !== "object") throw new Error("Некорректная версия replay");
      const name = typeof variant.name === "string" ? variant.name.trim() : "";
      if (!name || name.length > 60) throw new Error(`Название версии ${index + 1}: от 1 до 60 символов`);
      const overrides: Record<string, string | null> = {};
      if (variant.modelOverrides !== undefined) {
        if (!variant.modelOverrides || typeof variant.modelOverrides !== "object" || Array.isArray(variant.modelOverrides)) {
          throw new Error(`modelOverrides версии «${name}» должен быть объектом`);
        }
        for (const [agentId, rawModel] of Object.entries(variant.modelOverrides)) {
          if (!knownAgentIds.has(agentId)) throw new Error(`Версия «${name}» содержит неизвестного агента ${agentId}`);
          if (rawModel === null) overrides[agentId] = null;
          else if (typeof rawModel === "string" && rawModel.trim() && rawModel.trim().length <= 200) {
            overrides[agentId] = rawModel.trim();
          } else {
            throw new Error(`Некорректная модель агента ${agentId} в версии «${name}»`);
          }
        }
      }
      const models = snapshots.map((snapshot) => this.localExecutionModel(
        project,
        Object.hasOwn(overrides, snapshot.id) ? overrides[snapshot.id]! : snapshot.model,
        snapshot.runtime,
        hasKnowledge,
      ).execution);
      if (models.some((model, index) => contracts[index] && isBinding(model))) throw new IncompatibleServerModel(SERVER_REPORT_CONSTRAINT);
      return { name, modelOverrides: overrides, models };
    });
    if (new Set(variants.map((variant) => variant.name.toLocaleLowerCase("ru"))).size !== variants.length) {
      throw new Error("Названия версий replay должны различаться");
    }

    const evaluationGroupId = typeof source.evaluation_group_id === "string"
      ? source.evaluation_group_id
      : randomUUID();
    const timestamp = nowIso();
    const created: Array<{ id: string; status: string; variantName: string }> = [];
    const startedRunIds: string[] = [];
    try {
      this.transaction(() => {
        const placement = this.assertProjectQueueCapacity(project, variants.length);
        this.db.prepare("UPDATE runs SET evaluation_group_id = ?, updated_at = ? WHERE id = ?")
          .run(evaluationGroupId, timestamp, runId);
        if (typeof source.replay_of_run_id === "string") {
          this.db.prepare("UPDATE runs SET evaluation_group_id = ?, updated_at = ? WHERE id = ? AND project_id = ?")
            .run(evaluationGroupId, timestamp, source.replay_of_run_id, project);
        }
        const insertRun = this.db.prepare(`
          INSERT INTO runs(
            id, name, input, status, execution_mode, priority, approval_required,
            result_destination, artifact_path, project_id, trace_id, root_span_id,
            replay_of_run_id, evaluation_group_id, variant_name, knowledge_collection_ids_json,
            queue_name, region, residency_domain, created_at, updated_at
          ) VALUES (?, ?, ?, 'queued', ?, ?, 0, 'history', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertStage = this.db.prepare(`
          INSERT INTO stages(
            id, run_id, agent_id, position, status, requires_approval,
            agent_snapshot_json, activity_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
        `);
        for (const variant of variants) {
          const replayId = randomUUID();
          const runName = `${String(source.name)} · ${variant.name}`.slice(0, 120);
          const runTrace = this.telemetry.startRun({
            runId: replayId,
            projectId: project,
            replayOfRunId: runId,
            evaluationGroupId,
          });
          startedRunIds.push(replayId);
          insertRun.run(
            replayId,
            runName,
            String(source.input),
            String(source.execution_mode),
            Number(source.priority),
            project,
            runTrace.traceId,
            runTrace.spanId,
            runId,
            evaluationGroupId,
            variant.name,
            typeof source.knowledge_collection_ids_json === "string" ? source.knowledge_collection_ids_json : "[]",
            String(placement.queue_name),
            String(placement.home_region),
            String(placement.residency_domain),
            timestamp,
            timestamp,
          );
          this.runIdentityGuard?.bindRun(replayId, project);
          snapshots.forEach((snapshot, index) => {
            const replaySnapshot = deriveAgentSnapshot(snapshot, "replay", timestamp, variant.models[index]);
            insertStage.run(
              randomUUID(),
              replayId,
              snapshot.id,
              index,
              index === 0 ? "queued" : "pending",
              JSON.stringify(replaySnapshot),
              contracts[index] ? JSON.stringify({businessOutputContract: contracts[index]}) : null,
              timestamp,
              timestamp,
            );
          });
          this.addEvent(replayId, null, null, "info", "run.replayed", "Создан воспроизводимый replay запуска", {
            sourceRunId: runId,
            evaluationGroupId,
            variantName: variant.name,
            modelOverrides: variant.modelOverrides,
            traceId: runTrace.traceId,
          });
          created.push({ id: replayId, status: "queued", variantName: variant.name });
        }
      });
    } catch (error) {
      for (const replayId of startedRunIds) {
        this.telemetry.endRun(replayId, { status: "failed", errorType: error instanceof Error ? error.name : "Error" });
      }
      throw error;
    }
    this.addEvent(runId, null, null, "info", "evaluation.replay.created", "Создана группа сравнения replay", {
      evaluationGroupId,
      candidateRunIds: created.map((run) => run.id),
    });
    return { evaluationGroupId, runs: created };
  }

  private executionManifest(run: Row): Record<string, unknown> {
    const stages = (this.db.prepare(`
      SELECT s.*, a.name AS fallback_name, a.role AS fallback_role,
        a.system_prompt, a.model, a.runtime, a.runtime_config_json
      FROM stages s JOIN agents a ON a.id = s.agent_id
      WHERE s.run_id = ? ORDER BY s.position
    `).all(String(run.id)) as Row[]).map((stage) => {
      const snapshot = parseAgentSnapshot(stage.agent_snapshot_json)
        ?? agentSnapshot({
          id: stage.agent_id,
          name: stage.fallback_name,
          role: stage.fallback_role,
          system_prompt: stage.system_prompt,
          model: stage.model,
          runtime: stage.runtime,
          runtime_config_json: stage.runtime_config_json,
        }, "migration_backfill", String(stage.created_at));
      const worker = parseJson<Record<string, unknown> | null>(stage.worker_snapshot_json, null);
      const metrics = normalizeExecutionMetrics(parseJson<Record<string, unknown>>(stage.metrics_json, {}));
      const routing = parseJson<ModelRoutingDecision | null>(stage.routing_json, null);
      const activity = parseJson<Record<string, unknown>>(stage.activity_json, {});
      const shadowLease = activity.decisionShadowLease as DecisionShadowLease | undefined;
      return {
        stageId: stage.id,
        position: Number(stage.position),
        kind: stage.stage_kind,
        processNodeId: typeof stage.process_node_id === "string" ? stage.process_node_id : null,
        stageInputSha256: typeof stage.stage_input === "string" ? sha256Text(stage.stage_input) : null,
        agent: snapshot,
        worker,
        routing,
        metrics,
        ...(activity.businessOutputContract ? { businessOutputContract: activity.businessOutputContract } : {}),
        ...(activity.decisionShadowConfig ? { decisionShadow: {
          profileSha256: shadowLease?.profileSha256 ?? null,
          inputSha256: shadowLease?.inputSha256 ?? null,
          observation: activity.decisionShadowObservation ?? null,
        } } : {}),
      };
    });
    const base = {
      schemaVersion: 3,
      runId: String(run.id),
      traceId: String(run.trace_id),
      sourceRunId: typeof run.replay_of_run_id === "string" ? run.replay_of_run_id : null,
      inputSha256: sha256Text(String(run.input)),
      executionMode: String(run.execution_mode),
      knowledgeCollectionIds: normalizeKnowledgeCollectionIds(
        parseJson<unknown>(run.knowledge_collection_ids_json, []),
      ),
      createdAt: String(run.created_at),
      stages,
      guarantees: {
        promptAndAgentConfigImmutable: true,
        secretsIncluded: false,
        externalToolResultsDeterministic: false,
        processSideEffectsReplayable: false,
      },
    };
    return { ...base, manifestSha256: sha256Text(JSON.stringify(base)) };
  }

  private evaluationComparison(evaluationGroupId: string, projectId: string): Record<string, unknown> {
    const rows = this.db.prepare(`
      SELECT * FROM runs WHERE evaluation_group_id = ? AND project_id = ? ORDER BY created_at ASC
    `).all(evaluationGroupId, projectId) as Row[];
    const summaries = rows.map((row) => {
      const stages = this.db.prepare(`
        SELECT metrics_json, output FROM stages WHERE run_id = ? ORDER BY position
      `).all(String(row.id)) as Row[];
      const totals = stages.reduce((result, stage) => {
        const metrics = normalizeExecutionMetrics(parseJson<Record<string, unknown>>(stage.metrics_json, {}));
        result.durationMs += metrics.durationMs ?? 0;
        result.modelCalls += metrics.modelCalls ?? 0;
        result.inputTokens += metrics.inputTokens ?? 0;
        result.outputTokens += metrics.outputTokens ?? 0;
        result.toolCalls += metrics.toolCalls ?? 0;
        result.hasTokens ||= metrics.inputTokens !== undefined || metrics.outputTokens !== undefined;
        return result;
      }, { durationMs: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0, hasTokens: false });
      const finalOutput = [...stages].reverse().find((stage) => typeof stage.output === "string" && stage.output)?.output;
      const wallDurationMs = typeof row.started_at === "string" && typeof row.completed_at === "string"
        ? Math.max(0, new Date(row.completed_at).getTime() - new Date(row.started_at).getTime())
        : null;
      return {
        runId: String(row.id),
        sourceRunId: typeof row.replay_of_run_id === "string" ? row.replay_of_run_id : null,
        variantName: typeof row.variant_name === "string" && row.variant_name ? row.variant_name : "Оригинал",
        status: String(row.status),
        wallDurationMs,
        stageDurationMs: totals.durationMs || null,
        modelCalls: totals.modelCalls,
        inputTokens: totals.hasTokens ? totals.inputTokens : null,
        outputTokens: totals.hasTokens ? totals.outputTokens : null,
        toolCalls: totals.toolCalls,
        outputCharacters: typeof finalOutput === "string" ? finalOutput.length : 0,
        outputSha256: typeof finalOutput === "string" ? sha256Text(finalOutput) : null,
      };
    });
    const baseline = summaries.find((summary) => summary.sourceRunId === null) ?? summaries[0] ?? null;
    const baselineLatencyMs = baseline?.stageDurationMs ?? baseline?.wallDurationMs ?? null;
    return {
      evaluationGroupId,
      baselineRunId: baseline?.runId ?? null,
      runs: summaries.map((summary) => ({
        ...summary,
        gates: summary.runId === baseline?.runId ? null : {
          completion: summary.status === "completed" ? "pass" : summary.status === "failed" ? "fail" : "pending",
          latency: baselineLatencyMs !== null && (summary.stageDurationMs ?? summary.wallDurationMs) !== null
            ? ((summary.stageDurationMs ?? summary.wallDurationMs)! <= baselineLatencyMs * 1.25 ? "pass" : "fail")
            : "pending",
          tokenBudget: baseline?.outputTokens !== null && baseline?.outputTokens !== undefined
            && summary.outputTokens !== null
            ? (summary.outputTokens <= Math.max(1, baseline.outputTokens) * 1.25 ? "pass" : "fail")
            : "pending",
          quality: "not_evaluated",
        },
      })),
      gatePolicy: {
        latencyMetric: "stage_duration_then_wall",
        latencyRatioMax: 1.25,
        outputTokenRatioMax: 1.25,
        quality: "manual_or_golden_dataset_required",
      },
    };
  }

  listRunArtifacts(runId: string): Array<Record<string, unknown>> {
    return (this.db
      .prepare(`SELECT ${ARTIFACT_METADATA_FIELDS.join(", ")} FROM artifacts WHERE run_id = ? ORDER BY created_at ASC, name ASC`)
      .all(runId) as Row[]).map((row) => this.artifactDto(row));
  }

  getRunArtifacts(runId: string, projectId = "default") {
    if (!this.db.prepare("SELECT id FROM runs WHERE id = ? AND project_id = ?").get(runId, normalizeProjectId(projectId))) return null;
    return { artifacts: this.listRunArtifacts(runId) };
  }

  private legacyBusinessReportReceipt(row: Row): Record<string, unknown> | null {
    if (row.kind !== "process_artifact" || !String(row.media_type).startsWith("text/markdown") || !row.stage_id || row.source_artifact_id) return null;
    const stage = this.db.prepare(`SELECT s.output, s.process_node_id, pi.graph_json FROM stages s
      JOIN process_instances pi ON pi.run_id = s.run_id WHERE s.id = ? AND s.run_id = ? AND s.stage_kind = 'artifact' AND s.status = 'completed'`)
      .get(String(row.stage_id), String(row.run_id)) as Row | undefined;
    if (!stage || sha256Text(String(stage.output)) !== row.sha256) return null;
    const graph = parseJson<ProcessGraph>(stage.graph_json, { nodes: [], edges: [] });
    if (!graph.nodes.some(node => node.id === stage.process_node_id && node.type === "artifact" && node.config.reportFormat === "business-report-markdown.v1")) return null;
    const candidates = (this.db.prepare("SELECT data_json FROM events WHERE run_id = ? AND type = 'business.report.rendered' ORDER BY id LIMIT 201")
      .all(String(row.run_id)) as Row[]);
    if (candidates.length > 200) return null;
    const receipts = candidates.map(event => parseJson<Record<string, unknown>>(event.data_json, {})).filter(receipt => this.validBusinessReportReceipt(receipt, row));
    return receipts.length && new Set(receipts.map(receipt => receipt.inputSha256)).size === 1 ? receipts[0]! : null;
  }

  private validBusinessReportReceipt(receipt: Record<string, unknown>, row: Row): boolean {
    return receipt.format === "business-report-markdown.v1" && receipt.contract === "business-report.v1" && receipt.contentSha256 === row.sha256
      && receipt.sizeBytes === Number(row.size_bytes) && typeof receipt.inputSha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.inputSha256)
      && typeof receipt.schemaSha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.schemaSha256);
  }

  private businessReportArtifactSource(artifactId: string, projectId: string, lock = false): Row | undefined {
    const row = this.db.prepare(`SELECT ${ARTIFACT_METADATA_FIELDS.map(field => `a.${field}`).join(", ")}, r.status AS run_status, r.artifact_path
      FROM artifacts a JOIN runs r ON r.id = a.run_id WHERE a.id = ? AND r.project_id = ? AND a.project_id = ?
      ${lock && this.stateStoreDriver === "postgresql" ? "FOR UPDATE OF a" : ""}`).get(artifactId, projectId, projectId) as Row | undefined;
    if (!row) return undefined;
    if (row.run_status !== "completed" || row.storage_state !== "ready" || row.deleted_at || row.kind !== "process_artifact" || !row.stage_id) {
      throw new BusinessReportOfficeError("report_not_ready", "Действие доступно для сохранённого проверенного отчёта завершённого запуска", 409);
    }
    const receipt = parseJson<Record<string, unknown> | null>(row.rendering_json, null) ?? this.legacyBusinessReportReceipt(row);
    if (!receipt || !this.validBusinessReportReceipt(receipt, row)) throw new BusinessReportOfficeError("receipt_unavailable", "Для файла нет сохранённой квитанции проверки. Доступен исходный файл.", 409);
    return { ...row, rendering_json: JSON.stringify(receipt) };
  }

  private businessReportDecisionDto(row: Row) {
    return { id: String(row.id), profile: BUSINESS_REPORT_DECISION_PROFILE, artifactId: String(row.artifact_id), sourceSha256: String(row.artifact_sha256),
      runId: String(row.run_id), revision: Number(row.revision), decision: String(row.decision), reason: String(row.reason),
      actor: String(row.actor_id), binding: parseJson<Record<string, unknown>>(row.binding_json, {}),
      reworkTaskId: row.rework_task_id ? String(row.rework_task_id) : null, createdAt: String(row.created_at) };
  }

  getBusinessReportDecisions(artifactId: string, projectId = "default", beforeRevision: number | null = null) {
    const project = this.requireProject(projectId);
    const source = this.db.prepare(`SELECT a.sha256, a.storage_state, a.deleted_at FROM artifacts a JOIN runs r ON r.id = a.run_id
      WHERE a.id = ? AND a.project_id = ? AND r.project_id = ?`).get(artifactId, project, project) as Row | undefined;
    if (!source) return null;
    if (beforeRevision !== null && (!Number.isInteger(beforeRevision) || beforeRevision < 1 || beforeRevision > BUSINESS_REPORT_DECISION_LIMIT + 1)) {
      throw new BusinessReportDecisionError("invalid_cursor", "Некорректная ревизия истории");
    }
    const snapshot = this.db.prepare(`WITH latest AS (
        SELECT MAX(revision) AS current_revision FROM business_report_decisions WHERE artifact_id = ? AND project_id = ?
      ), page AS (
        SELECT * FROM business_report_decisions WHERE artifact_id = ? AND project_id = ? AND revision < ? ORDER BY revision DESC LIMIT 51
      ) SELECT p.*, t.id AS rework_task_id, l.current_revision FROM latest l LEFT JOIN page p ON 1 = 1
      LEFT JOIN business_report_rework_tasks t ON t.decision_id = p.id AND t.project_id = p.project_id ORDER BY p.revision DESC`)
      .all(artifactId, project, artifactId, project, beforeRevision ?? BUSINESS_REPORT_DECISION_LIMIT + 1) as Row[];
    const revision = Number(snapshot[0]?.current_revision ?? 0);
    // Stored human decisions remain readable after file retention removes bytes.
    // A fresh/unreviewed resource still needs the canonical validation receipt.
    if (!revision) this.businessReportArtifactSource(artifactId, project);
    const rows = snapshot.filter(row => row.id !== null && row.id !== undefined);
    return { artifactId, sourceSha256: String(source.sha256), sourceReady: source.storage_state === "ready" && !source.deleted_at, revision,
      decisions: rows.slice(0, 50).map(row => this.businessReportDecisionDto(row)),
      nextBeforeRevision: rows.length > 50 ? Number(rows[49]!.revision) : null };
  }

  getBusinessReportReworkTask(taskId: string, projectId = "default") {
    const project = this.requireProject(projectId);
    const row = this.db.prepare(`SELECT d.*, t.id AS task_id, a.storage_state, a.deleted_at, a.sha256 AS current_sha256
      FROM business_report_rework_tasks t JOIN business_report_decisions d ON d.id = t.decision_id
      JOIN artifacts a ON a.id = d.artifact_id JOIN runs r ON r.id = d.run_id
      WHERE t.id = ? AND t.project_id = ? AND d.project_id = ? AND r.project_id = ?`)
      .get(taskId, project, project, project) as Row | undefined;
    if (!row) return null;
    const latest = this.db.prepare("SELECT MAX(revision) AS revision FROM business_report_decisions WHERE artifact_id = ? AND project_id = ?")
      .get(String(row.artifact_id), project) as Row;
    return { id: String(row.task_id), kind: "business_report_rework", execution: "manual", title: "Исправить отчёт",
      state: Number(row.revision) === Number(latest.revision) ? "open" : "superseded", decisionId: String(row.id),
      artifactId: String(row.artifact_id), sourceSha256: String(row.artifact_sha256), runId: String(row.run_id),
      sourceAvailable: row.storage_state === "ready" && !row.deleted_at && row.current_sha256 === row.artifact_sha256,
      reason: String(row.reason), requestedBy: String(row.actor_id), binding: parseJson<Record<string, unknown>>(row.binding_json, {}), createdAt: String(row.created_at) };
  }

  recordBusinessReportDecision(artifactId: string, raw: unknown, projectId = "default", actor = "system") {
    const project = this.requireProject(projectId), input = normalizeBusinessReportDecision(raw), actorSha256 = sha256Text(actor);
    const before = this.businessReportArtifactSource(artifactId, project);
    if (!before) return null;
    if (before.sha256 !== input.expectedSha256) throw new BusinessReportDecisionError("source_changed", "Версия отчёта изменилась. Обновите результат", 409);
    // Verify bytes before taking write locks. Recheck the authoritative source
    // and review revision inside the commit, without network I/O under a lock.
    try {
      if (!this.getArtifactDownload(artifactId, project)) throw new Error("Source unavailable");
    } catch { throw new BusinessReportDecisionError("source_unavailable", "Исходный файл недоступен или не прошёл проверку целостности", 503); }
    return this.transaction(() => {
      // Request IDs share an actor/project namespace even across artifacts.
      if (this.stateStoreDriver === "postgresql") this.db.prepare("SELECT id FROM projects WHERE id = ? FOR NO KEY UPDATE").get(project);
      const source = this.businessReportArtifactSource(artifactId, project, true);
      if (!source) return null;
      const prior = this.db.prepare(`SELECT d.*, t.id AS rework_task_id FROM business_report_decisions d
        LEFT JOIN business_report_rework_tasks t ON t.decision_id = d.id AND t.project_id = d.project_id
        WHERE d.project_id = ? AND d.actor_sha256 = ? AND d.request_id = ?`).get(project, actorSha256, input.requestId) as Row | undefined;
      if (prior) {
        if (prior.artifact_id !== artifactId || prior.request_sha256 !== input.requestSha256) {
          throw new BusinessReportDecisionError("idempotency_conflict", "Этот request ID уже использован для другого решения", 409);
        }
        return { decision: this.businessReportDecisionDto(prior), reworkTask: prior.rework_task_id ? this.getBusinessReportReworkTask(String(prior.rework_task_id), project) : null, created: false };
      }
      if (source.sha256 !== input.expectedSha256) throw new BusinessReportDecisionError("source_changed", "Версия отчёта изменилась. Обновите результат", 409);
      const current = this.db.prepare("SELECT MAX(revision) AS revision FROM business_report_decisions WHERE artifact_id = ? AND project_id = ?")
        .get(artifactId, project) as Row;
      const revision = Number(current.revision ?? 0);
      if (input.expectedRevision !== revision) throw new BusinessReportDecisionError("decision_changed", "У отчёта уже есть новое решение. Прочитайте историю перед сохранением", 409);
      if (revision >= BUSINESS_REPORT_DECISION_LIMIT) throw new BusinessReportDecisionError("history_limit", "Достигнут предел истории решений для этого файла", 409);
      const instance = this.db.prepare("SELECT id, process_id, process_version, graph_json FROM process_instances WHERE run_id = ?")
        .get(String(source.run_id)) as Row | undefined;
      if (!instance) throw new BusinessReportDecisionError("binding_unavailable", "Не найдена сохранённая версия процесса отчёта", 409);
      const receipt = parseJson<Record<string, unknown>>(source.rendering_json, {});
      const binding = { artifactId, sourceSha256: input.expectedSha256, runId: String(source.run_id), stageId: String(source.stage_id),
        processInstanceId: String(instance.id), processId: String(instance.process_id), processVersion: Number(instance.process_version),
        graphSha256: sha256Text(String(instance.graph_json)), inputSha256: receipt.inputSha256, schemaSha256: receipt.schemaSha256 };
      const id = randomUUID(), taskId = input.decision === "rework_requested" ? randomUUID() : null, timestamp = nowIso();
      this.db.prepare(`INSERT INTO business_report_decisions(id, project_id, run_id, artifact_id, artifact_sha256, revision,
        request_id, actor_sha256, request_sha256, actor_id, decision, reason, binding_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, project, String(source.run_id), artifactId, input.expectedSha256, revision + 1, input.requestId, actorSha256, input.requestSha256,
          actor.slice(0, 200), input.decision, input.reason, JSON.stringify(binding), timestamp);
      if (taskId) this.db.prepare("INSERT INTO business_report_rework_tasks(id, project_id, decision_id, created_at) VALUES (?, ?, ?, ?)").run(taskId, project, id, timestamp);
      reportDecided(this, project, { runId: binding.runId, artifactId, decisionId: id, revision: revision + 1,
        decision: input.decision }, timestamp);
      this.db.prepare("UPDATE artifacts SET rendering_json = ? WHERE id = ? AND rendering_json IS NULL").run(String(source.rendering_json), artifactId);
      this.addEvent(String(source.run_id), String(source.stage_id), null, "info", "business.report.decision.recorded", "Сохранено решение о версии отчёта", {
        projectId: project, decisionId: id, artifactId, sourceSha256: input.expectedSha256, revision: revision + 1, decision: input.decision,
        processId: binding.processId, processVersion: binding.processVersion, graphSha256: binding.graphSha256, actorSha256, reworkTaskId: taskId,
      });
      const saved = this.db.prepare("SELECT * FROM business_report_decisions WHERE id = ? AND project_id = ?").get(id, project) as Row;
      return { decision: this.businessReportDecisionDto({ ...saved, rework_task_id: taskId }),
        reworkTask: taskId ? this.getBusinessReportReworkTask(taskId, project) : null, created: true };
    });
  }

  prepareBusinessReportEvalCandidate(artifactId: string, raw: unknown, projectId = "default"): BusinessReportEvalCandidate | null {
    const project = this.requireProject(projectId), input = normalizeReportEvalRequest(raw);
    const source = this.businessReportArtifactSource(artifactId, project);
    if (!source) return null;
    if (source.sha256 !== input.expectedSha256) throw new BusinessReportEvalError("source_changed", "Версия отчёта изменилась. Обновите результат", 409);
    const latest = () => this.db.prepare(`SELECT * FROM business_report_decisions WHERE artifact_id = ? AND project_id = ? ORDER BY revision DESC LIMIT 1`).get(artifactId, project) as Row | undefined;
    const decision = latest();
    if (!decision || Number(decision.revision) !== input.expectedRevision) throw new BusinessReportEvalError("decision_changed", "Прочитайте актуальное решение перед передачей примера", 409);
    const report = this.db.prepare(`SELECT s.stage_input, s.output, s.position, pi.id AS instance_id, pi.process_id, pi.process_version, pi.graph_json,
        r.input AS run_input, r.knowledge_collection_ids_json FROM stages s JOIN runs r ON r.id = s.run_id
        JOIN process_instances pi ON pi.run_id = r.id WHERE s.id = ? AND s.run_id = ? AND r.project_id = ?
        AND s.stage_kind = 'artifact' AND s.status = 'completed'`).get(String(source.stage_id), String(source.run_id), project) as Row | undefined;
    const receipt = parseJson<Record<string, unknown>>(source.rendering_json, {});
    const binding = parseJson<Record<string, unknown>>(decision.binding_json, {});
    if (!report || typeof report.stage_input !== "string" || sha256Text(report.stage_input) !== receipt.inputSha256
      || typeof report.output !== "string" || sha256Text(report.output) !== source.sha256
      || binding.artifactId !== artifactId || binding.sourceSha256 !== source.sha256 || binding.runId !== source.run_id || binding.stageId !== source.stage_id
      || binding.processInstanceId !== report.instance_id || binding.processId !== report.process_id || binding.processVersion !== Number(report.process_version)
      || binding.graphSha256 !== sha256Text(String(report.graph_json)) || binding.inputSha256 !== receipt.inputSha256 || binding.schemaSha256 !== receipt.schemaSha256) {
      throw new BusinessReportEvalError("context_unavailable", "Не удалось подтвердить сохранённый вход и выход отчёта", 409);
    }
    // A formatter is not the model under evaluation. Locate a unique preceding
    // agent that actually produced the exact validated JSON, never the Markdown.
    const agents = this.db.prepare(`SELECT id, stage_input, output, agent_snapshot_json, activity_json FROM stages
      WHERE run_id = ? AND stage_kind = 'agent' AND status = 'completed' AND output = ? AND position < ? ORDER BY position DESC LIMIT 2`)
      .all(String(source.run_id), report.stage_input, Number(report.position)) as Row[];
    const stage = agents.length === 1 ? agents[0] : undefined;
    const snapshot = stage ? parseAgentSnapshot(stage.agent_snapshot_json) : null;
    const activity = stage ? parseJson<Record<string, unknown>>(stage.activity_json, {}) : {};
    const contract = activity.businessOutputContract as { id?: unknown; schemaSha256?: unknown } | undefined;
    if (!stage || !snapshot || snapshot.source === "migration_backfill" || snapshot.promptVersion !== sha256Text(snapshot.systemPrompt)
      || !/^[a-f0-9]{64}$/.test(snapshot.definitionVersion) || contract?.id !== "business-report.v1" || contract.schemaSha256 !== receipt.schemaSha256) {
      throw new BusinessReportEvalError("context_unavailable", "Нужен однозначный агентный этап с сохранённым контрактом; соберите пример вручную", 409);
    }
    const exampleInput = typeof stage.stage_input === "string" ? stage.stage_input : String(report.run_input);
    const observedOutput = String(stage.output);
    if (!exampleInput.trim() || exampleInput.length > 100_000 || observedOutput.length > 100_000) throw new BusinessReportEvalError("example_too_large", "Вход или результат превышает лимит Golden eval; подготовьте отдельный пример без автоматического усечения", 409);
    const collectionIds = this.requireKnowledgeCollectionIds(project, parseJson<unknown>(report.knowledge_collection_ids_json, []));
    let chunkCount = 0, documentCount = 0;
    for (const collectionId of collectionIds) {
      const sizes = this.db.prepare(`SELECT COUNT(DISTINCT d.id) AS documents, COUNT(c.id) AS chunks FROM knowledge_documents d
        LEFT JOIN knowledge_chunks c ON c.document_id = d.id WHERE d.collection_id = ?`).get(collectionId) as Row;
      documentCount += Number(sizes.documents); chunkCount += Number(sizes.chunks);
      if (documentCount > 1000 || chunkCount > 10_000) throw new BusinessReportEvalError("context_too_large", "Корпус слишком велик для передачи примера; подготовьте отдельный evaluation dataset", 409);
    }
    const knowledge = this.evalKnowledgeSnapshot(project, collectionIds);
    const currentKnowledgeSnapshot = { schemaVersion: knowledge.schemaVersion, collectionIds, missingCollectionIds: knowledge.missingCollectionIds, fingerprint: knowledge.fingerprint };
    if (Number(source.size_bytes) > 800_000) throw new BusinessReportEvalError("source_too_large", "Отчёт превышает лимит передачи примера", 409);
    try {
      if (!this.getArtifactDownload(artifactId, project)) throw new Error("Source unavailable");
    } catch { throw new BusinessReportEvalError("source_unavailable", "Не удалось проверить исходный файл в Artifact Store", 503); }
    const finalSource = this.businessReportArtifactSource(artifactId, project), finalDecision = latest();
    if (!finalSource || finalSource.sha256 !== source.sha256 || finalDecision?.id !== decision.id) throw new BusinessReportEvalError("decision_changed", "Результат или решение изменились во время подготовки; перечитайте историю", 409);
    const packet: Omit<BusinessReportEvalCandidate, "contentSha256"> = {
      profile: BUSINESS_REPORT_EVAL_PROFILE, purpose: "development", holdoutEligible: false, referenceReviewRequired: true,
      replay: { automatic: false, scope: "single_agent", context: "requires_review" },
      source: { projectId: project, artifactId, sourceSha256: input.expectedSha256, runId: String(source.run_id), reportStageId: String(source.stage_id),
        processInstanceId: String(report.instance_id), processId: String(report.process_id), processVersion: Number(report.process_version), graphSha256: sha256Text(String(report.graph_json)),
        decisionId: String(decision.id), decisionRevision: Number(decision.revision), decision: String(decision.decision) as "accepted" | "rework_requested", reason: String(decision.reason),
        agentStageId: String(stage.id), agentId: snapshot.id, promptSha256: snapshot.promptVersion, definitionSha256: snapshot.definitionVersion,
        requestedModel: snapshot.model, runtime: snapshot.runtime, runtimeProfile: snapshot.runtimeConfig.profile,
        inputSha256: sha256Text(exampleInput), observedOutputSha256: sha256Text(observedOutput), schemaSha256: String(receipt.schemaSha256) },
      example: { name: "Пример из проверенного отчёта", input: exampleInput, referenceOutput: "", requiredTerms: [], forbiddenTerms: [], knowledgeCollectionIds: collectionIds },
      observedOutput, currentKnowledgeSnapshot,
    };
    return { ...packet, contentSha256: sha256Text(JSON.stringify(packet)) };
  }

  createBusinessReportEvalDataset(artifactId: string, raw: unknown, projectId = "default", actor = "system"): BusinessReportEvalImportReceipt | null {
    const project = this.requireProject(projectId), input = normalizeReportEvalImport(raw), rubric = normalizeEvalRubric(input.rubric);
    const datasetId = reportEvalDatasetId(project, actor, input.requestId), actorSha256 = sha256Text(actor);
    const requestSha256 = sha256Text(JSON.stringify({ profile: BUSINESS_REPORT_EVAL_IMPORT_PROFILE, artifactId, ...input, rubric }));
    const cached = (): BusinessReportEvalImportReceipt | null => {
      const row = this.db.prepare(`SELECT v.knowledge_snapshot_json, v.content_sha256 FROM eval_datasets d
        JOIN eval_dataset_versions v ON v.dataset_id = d.id AND v.version = 1 WHERE d.id = ? AND d.project_id = ?`).get(datasetId, project) as Row | undefined;
      if (!row) return null;
      const metadata = parseJson<Record<string, unknown>>(row.knowledge_snapshot_json, {}).reportImport as Record<string, unknown> | undefined;
      if (metadata?.profile !== BUSINESS_REPORT_EVAL_IMPORT_PROFILE || metadata.actorSha256 !== actorSha256 || metadata.requestSha256 !== requestSha256) {
        throw new BusinessReportEvalError("idempotency_conflict", "Этот request ID уже использован для другого примера", 409);
      }
      return { datasetId, datasetVersion: 1, datasetContentSha256: String(row.content_sha256), candidateSha256: String(metadata.candidateSha256), created: false };
    };
    const prior = cached(); if (prior) return prior;
    const candidate = this.prepareBusinessReportEvalCandidate(artifactId, { expectedSha256: input.expectedSha256, expectedRevision: input.expectedRevision }, project);
    if (!candidate) return null;
    if (candidate.contentSha256 !== input.expectedCandidateSha256) throw new BusinessReportEvalError("candidate_changed", "Контекст примера изменился. Подготовьте и проверьте его заново", 409);
    const referenceValidation = validateBusinessReportOutput(input.referenceOutput, this.businessOutputContext(candidate.source.runId, project).context);
    if (referenceValidation.schemaSha256 !== candidate.source.schemaSha256) throw new BusinessReportEvalError("schema_changed", "Контракт reference изменился; подготовьте пример для актуального профиля вручную", 409);
    if (referenceValidation.status === "invalid") {
      const code = referenceValidation.codes[0];
      const message = code === "calculation_mismatch" || code === "undefined_calculation" ? "Проверьте расчёты в эталонном JSON"
        : code && reportEvidenceErrors[code] ? reportEvidenceErrors[code]!
        : code === "source_out_of_scope" || code === "artifact_unavailable_or_mismatched" ? "Проверьте ссылки эталона на доступные источники этого запуска"
          : "Проверьте структуру эталонного JSON по контракту business-report.v1";
      throw new BusinessReportEvalError("invalid_reference", message);
    }
    if (rubric.some(criterion => criterion.weight <= 0)) throw new BusinessReportEvalError("invalid_rubric", "Вес критерия должен оставаться положительным после округления");
    const normalized = this.normalizeEvalDatasetVersion(project, input.description, "Development пример из отчёта; reference и rubric проверены человеком", rubric,
      [{ ...candidate.example, referenceOutput: input.referenceOutput }]);
    // The existing experiment executor accepts the stored example verbatim.
    // Preserve a process-stage input even when it has significant outer whitespace.
    normalized.examples[0]!.input = candidate.example.input;
    if (normalized.knowledgeSnapshot.fingerprint !== candidate.currentKnowledgeSnapshot.fingerprint) throw new BusinessReportEvalError("candidate_changed", "Корпус изменился во время подготовки примера", 409);
    const { reason: _reason, ...origin } = candidate.source;
    const reportImport = { profile: BUSINESS_REPORT_EVAL_IMPORT_PROFILE, purpose: "development", holdoutEligible: false, reviewConfirmed: true,
      requestSha256, actorSha256, candidateSha256: candidate.contentSha256, source: origin,
      referenceSha256: sha256Text(input.referenceOutput), referenceValidation };
    normalized.knowledgeSnapshot = { ...normalized.knowledgeSnapshot, reportImport };
    normalized.contentSha256 = sha256Text(JSON.stringify({ description: normalized.description, rubric: normalized.rubric,
      examples: normalized.examples.map(({ id: _id, ...example }) => example), knowledgeFingerprint: normalized.knowledgeSnapshot.fingerprint, reportImport }));
    // All Artifact Store I/O and corpus fingerprint work is complete before the
    // shared project -> artifact lock order used by report decision writers.
    return this.transaction(() => {
      const projectRow = this.db.prepare(`SELECT id FROM projects WHERE id = ?${this.stateStoreDriver === "postgresql" ? " FOR NO KEY UPDATE" : ""}`).get(project);
      if (!projectRow) throw new BusinessReportEvalError("source_changed", "Проект недоступен", 409);
      const existing = cached(); if (existing) return existing;
      const source = this.businessReportArtifactSource(artifactId, project, true);
      const latest = this.db.prepare("SELECT id FROM business_report_decisions WHERE artifact_id = ? AND project_id = ? ORDER BY revision DESC LIMIT 1").get(artifactId, project) as Row | undefined;
      if (!source || source.sha256 !== input.expectedSha256 || latest?.id !== candidate.source.decisionId) throw new BusinessReportEvalError("decision_changed", "Отчёт или решение изменились перед фиксацией примера", 409);
      const timestamp = nowIso();
      try {
        this.db.prepare(`INSERT INTO eval_datasets(id, project_id, name, description, current_version, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?)`).run(datasetId, project, input.name, input.description, timestamp, timestamp);
      } catch (error) {
        if (error instanceof Error && /unique|duplicate key/i.test(error.message)) throw new BusinessReportEvalError("dataset_name_conflict", "Dataset с таким названием уже существует. Выберите другое название", 409);
        throw error;
      }
      this.insertEvalDatasetVersion(datasetId, 1, normalized, actor, timestamp);
      this.addEvent(String(source.run_id), String(source.stage_id), null, "info", "business.report.eval.dataset.created", "Сохранён development пример отчёта", {
        projectId: project, datasetId, datasetVersion: 1, datasetContentSha256: normalized.contentSha256, candidateSha256: candidate.contentSha256,
        artifactId, sourceSha256: input.expectedSha256, decisionId: candidate.source.decisionId, decisionRevision: candidate.source.decisionRevision,
        agentStageId: candidate.source.agentStageId, inputSha256: candidate.source.inputSha256, referenceSha256: reportImport.referenceSha256, actorSha256,
      });
      return { datasetId, datasetVersion: 1, datasetContentSha256: normalized.contentSha256, candidateSha256: candidate.contentSha256, created: true };
    });
  }

  async exportBusinessReportArtifact(artifactId: string, input: { format: unknown; expectedSha256: unknown; origin: unknown }, projectId = "default", actor = "system") {
    const project = this.requireProject(projectId);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["format", "expectedSha256", "origin"].includes(key))) throw new BusinessReportOfficeError("invalid_request", "Нужны формат, текущий SHA-256 и адрес АГАТ");
    const format = normalizeOfficeFormat(input.format), origin = normalizeOfficeOrigin(input.origin);
    if (typeof input.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedSha256)) throw new BusinessReportOfficeError("invalid_hash", "Нужен текущий SHA-256 исходного отчёта");
    const source = this.businessReportArtifactSource(artifactId, project);
    if (!source) return null;
    if (source.sha256 !== input.expectedSha256) throw new BusinessReportOfficeError("source_changed", "Исходный отчёт изменился. Обновите список артефактов", 409);
    const exportKey = sha256Text(JSON.stringify({ artifactId, sha256: source.sha256, format, origin, renderer: BUSINESS_REPORT_OFFICE_RENDERER_SHA256 }));
    const cached = () => this.db.prepare(`SELECT ${ARTIFACT_METADATA_FIELDS.join(", ")} FROM artifacts WHERE export_key = ? AND project_id = ?`).get(exportKey, project) as Row | undefined;
    const available = (row: Row) => {
      if (row.storage_state !== "ready" || row.deleted_at || !this.getArtifactDownload(String(row.id), project)) throw new BusinessReportOfficeError("export_unavailable", "Сохранённый экспорт недоступен. Проверьте Artifact Store", 503);
      return { artifact: this.artifactDto(row), created: false };
    };
    const existing = cached(); if (existing) return available(existing);
    const download = this.getArtifactDownload(artifactId, project);
    if (!download) throw new BusinessReportOfficeError("source_unavailable", "Исходный отчёт недоступен в Artifact Store", 503);
    if (Number(source.size_bytes) > 800_000) throw new BusinessReportOfficeError("source_too_large", "Исходный отчёт превышает лимит экспорта");
    const markdown = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(download.filePath));
    const rendered = await renderBusinessReportOffice({ format, markdown, canonicalSha256: input.expectedSha256, canonicalArtifactId: artifactId, origin, createdAt: String(source.created_at) });
    return this.transaction(() => {
      const current = this.businessReportArtifactSource(artifactId, project, true);
      if (!current || current.sha256 !== input.expectedSha256) throw new BusinessReportOfficeError("source_changed", "Исходный отчёт изменился во время экспорта", 409);
      const prior = cached(); if (prior) return available(prior);
      // Preserve an exact historical receipt recovered from the original stage and audit event.
      this.db.prepare("UPDATE artifacts SET rendering_json = ? WHERE id = ? AND rendering_json IS NULL").run(String(current.rendering_json), artifactId);
      const name = safeArtifactName(String(source.name).replace(/\.md$/i, "") + `.${format}`);
      const metadata = { profile: BUSINESS_REPORT_OFFICE_PROFILE, format, rendererSha256: BUSINESS_REPORT_OFFICE_RENDERER_SHA256,
        sourceArtifactId: artifactId, sourceSha256: input.expectedSha256, documentSha256: rendered.documentSha256, origin };
      const artifact = this.persistArtifact({ id: String(source.stage_id), run_id: String(source.run_id), artifact_path: source.artifact_path ?? null }, name, "business_report_export",
        format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document", rendered.bytes,
        path.posix.join("exports", artifactId, exportKey, name), metadata, artifactId, exportKey);
      this.addEvent(String(source.run_id), String(source.stage_id), null, "info", "business.report.exported", "Подготовлен файл из сохранённого проверенного отчёта", {
        artifactId: artifact.id, sourceArtifactId: artifactId, sourceSha256: input.expectedSha256, format, rendererSha256: BUSINESS_REPORT_OFFICE_RENDERER_SHA256,
        documentSha256: rendered.documentSha256, sha256: artifact.sha256, sizeBytes: artifact.sizeBytes, actor: actor.slice(0, 200),
      });
      return { artifact, created: true };
    });
  }

  // The PostgreSQL bridge serializes BYTEA as base64. Keep each response
  // below its 1 MiB minimum buffer, even for a batch of large artifacts.
  private postgresArtifactPayload(row: Row, projectId: string): Buffer {
    const chunkSize = 512 * 1024;
    const size = Number(row.size_bytes);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Некорректный размер артефакта");
    const read = this.db.prepare(`
      SELECT substr(a.content_blob, ?, ?) AS chunk FROM artifacts a JOIN runs r ON r.id = a.run_id
      WHERE a.id = ? AND r.project_id = ? AND a.storage_backend = 'postgresql'
        AND a.storage_state = 'ready' AND a.sha256 = ? AND a.size_bytes = ?
    `);
    const chunks: Uint8Array[] = [];
    let offset = 0;
    do {
      const chunk = read.get(offset + 1, chunkSize, String(row.id), projectId, String(row.sha256), size)?.chunk;
      if (!(chunk instanceof Uint8Array) || chunk.byteLength !== Math.min(chunkSize, size - offset)) {
        throw new Error("PostgreSQL artifact payload отсутствует или изменился");
      }
      chunks.push(chunk);
      offset += chunk.byteLength;
    } while (offset < size);
    return Buffer.concat(chunks);
  }

  getArtifactDownload(artifactId: string, projectId = "default"): { artifact: Record<string, unknown>; filePath: string } | null {
    const row = this.db.prepare(`
      SELECT ${ARTIFACT_METADATA_FIELDS.map(field => `a.${field}`).join(", ")},
             a.object_bucket, a.object_key, a.object_version_id, r.project_id AS run_project_id
      FROM artifacts a JOIN runs r ON r.id = a.run_id
      WHERE a.id = ? AND r.project_id = ?
    `).get(artifactId, normalizeProjectId(projectId)) as Row | undefined;
    if (!row || row.storage_state !== "ready") return null;
    const storageBackend = String(row.storage_backend ?? "filesystem");
    if (!(["filesystem", "postgresql", "s3"] as const).includes(storageBackend as "filesystem" | "postgresql" | "s3")) {
      throw new Error("Artifact metadata содержит неизвестный storage backend");
    }
    const relativePath = String(row.relative_path);
    const segments = relativePath.split("/");
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error("В метаданных артефакта сохранён небезопасный путь");
    }
    const candidate = path.resolve(this.artifactsDir, ...segments);
    const rootPrefix = `${path.resolve(this.artifactsDir)}${path.sep}`;
    if (!candidate.startsWith(rootPrefix)) throw new Error("Путь артефакта вышел за пределы хранилища");
    const remoteAuthority = storageBackend !== "filesystem";
    if (!fs.existsSync(this.artifactsDir)) {
      if (remoteAuthority) fs.mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });
      else throw new Error("Хранилище артефактов недоступно");
    }
    const rootStatus = fs.lstatSync(this.artifactsDir);
    if (rootStatus.isSymbolicLink() || !rootStatus.isDirectory()) {
      throw new Error("Хранилище артефактов недоступно");
    }
    let current = this.artifactsDir;
    for (const segment of segments.slice(0, -1)) {
      current = path.join(current, segment);
      if (!fs.existsSync(current)) {
        if (remoteAuthority) fs.mkdirSync(current, { mode: 0o700 });
        else throw new Error("Файл артефакта не найден");
      }
      const status = fs.lstatSync(current);
      if (status.isSymbolicLink() || !status.isDirectory()) {
        throw new Error("Путь артефакта содержит небезопасный объект");
      }
    }
    const expectedSize = Number(row.size_bytes);
    const expectedSha256 = String(row.sha256);
    if (fs.existsSync(candidate)) {
      const status = fs.lstatSync(candidate);
      if (status.isSymbolicLink() || !status.isFile()) throw new Error("Артефакт не является обычным файлом");
      const cached = fs.readFileSync(candidate);
      const cacheValid = cached.byteLength === expectedSize
        && createHash("sha256").update(cached).digest("hex") === expectedSha256;
      if (cacheValid) return { artifact: this.artifactDto(row), filePath: candidate };
      if (!remoteAuthority) throw new Error("Filesystem artifact не совпадает с metadata hash/size");
      fs.rmSync(candidate, { force: true });
    }
    let bytes: Buffer;
    if (storageBackend === "postgresql") {
      bytes = this.postgresArtifactPayload(row, String(row.run_project_id));
    } else if (storageBackend === "s3") {
      if (!this.artifactObjectStore) throw new Error("S3 Artifact Store недоступен");
      if (row.object_bucket !== this.artifactObjectBucket || typeof row.object_key !== "string") {
        throw new Error("S3 artifact metadata не совпадает с configured bucket");
      }
      const object = this.artifactObjectStore.get(
        row.object_key,
        typeof row.object_version_id === "string" ? row.object_version_id : null,
      );
      if (object.metadata.sha256 !== expectedSha256 || object.metadata.sizeBytes !== expectedSize) {
        throw new Error("S3 artifact object не совпадает с database metadata");
      }
      bytes = object.body;
    } else {
      throw new Error("Filesystem artifact отсутствует");
    }
    if (bytes.byteLength !== expectedSize || createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
      throw new Error(`${storageBackend} artifact payload не совпадает с metadata hash/size`);
    }
    const temporary = `${candidate}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, candidate);
    } finally {
      if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
    }
    return { artifact: this.artifactDto(row), filePath: candidate };
  }

  setArtifactRetention(
    artifactId: string,
    projectId: string,
    retentionUntil: string,
    legalHold: boolean,
    actor: string,
  ): Record<string, unknown> {
    const normalizedProject = normalizeProjectId(projectId);
    const normalizedActor = requiredAgentText(actor, "Artifact retention actor", 200);
    const retentionTimestamp = new Date(retentionUntil);
    if (!Number.isFinite(retentionTimestamp.getTime()) || retentionTimestamp.getTime() <= Date.now()) {
      throw new Error("Artifact retentionUntil должен быть будущим ISO timestamp");
    }
    const normalizedRetention = retentionTimestamp.toISOString();
    const row = this.db.prepare(`
      SELECT a.* FROM artifacts a JOIN runs r ON r.id = a.run_id
      WHERE a.id = ? AND r.project_id = ? AND a.storage_backend = 's3' AND a.storage_state = 'ready'
    `).get(artifactId, normalizedProject) as Row | undefined;
    if (!row) throw new Error("Активный S3 artifact не найден");
    if (!this.artifactObjectStore || row.object_bucket !== this.artifactObjectBucket || typeof row.object_key !== "string") {
      throw new Error("S3 Artifact Store или object metadata недоступны");
    }
    if (this.artifactObjectLockMode !== "none") {
      const protectedObject = this.artifactObjectStore.setProtection(
        row.object_key,
        typeof row.object_version_id === "string" ? row.object_version_id : null,
        normalizedRetention,
        legalHold,
      );
      if (!protectedObject.retentionUntil || Date.parse(protectedObject.retentionUntil) < retentionTimestamp.getTime()
        || protectedObject.legalHold !== legalHold) {
        throw new Error("S3 Object Lock не подтвердил retention/legal hold");
      }
    }
    this.transaction(() => {
      const updated = this.db.prepare(`
        UPDATE artifacts SET retention_until = ?, legal_hold = ?, last_storage_error = NULL
        WHERE id = ? AND storage_state = 'ready'
      `).run(normalizedRetention, legalHold ? 1 : 0, artifactId);
      if (Number(updated.changes) !== 1) throw new Error("Artifact retention state изменился конкурентно");
      this.addEvent(String(row.run_id), row.stage_id == null ? null : String(row.stage_id), null, "info", "artifact.retention.updated", "Обновлена политика хранения артефакта", {
        kind: "artifact",
        artifactId,
        retentionUntil: normalizedRetention,
        legalHold,
        actor: normalizedActor,
        protection: this.artifactObjectLockMode === "none" ? "application" : "s3_object_lock",
      });
    });
    return this.artifactDto(this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(artifactId) as Row);
  }

  inspectArtifactBucket(): Record<string, unknown> {
    if (this.artifactStoreDriver !== "s3" || !this.artifactObjectStore) throw new Error("S3 Artifact Store не настроен");
    return this.artifactObjectStore.inspectBucket() as unknown as Record<string, unknown>;
  }

  configureArtifactBucketLifecycle(noncurrentExpirationDays: number, abortMultipartDays: number): Record<string, unknown> {
    if (this.artifactStoreDriver !== "s3" || !this.artifactObjectStore) throw new Error("S3 Artifact Store не настроен");
    return this.artifactObjectStore.configureLifecycle(
      noncurrentExpirationDays,
      abortMultipartDays,
    ) as unknown as Record<string, unknown>;
  }

  migratePostgresArtifactsToS3(limit = 20): { selected: number; migrated: number; bytes: number } {
    if (this.artifactStoreDriver !== "s3" || !this.artifactObjectStore) throw new Error("S3 Artifact Store не настроен");
    const boundedLimit = clampInteger(limit, 1, 200, 20);
    const rows = this.db.prepare(`
      SELECT a.id, a.run_id, a.stage_id, a.sha256, a.size_bytes, a.created_at, a.media_type,
             r.project_id, r.residency_domain FROM artifacts a
      JOIN runs r ON r.id = a.run_id
      WHERE a.storage_backend = 'postgresql' AND a.storage_state = 'ready' AND a.content_blob IS NOT NULL
      ORDER BY a.created_at, a.id LIMIT ?
    `).all(boundedLimit) as Row[];
    let migrated = 0;
    let bytes = 0;
    for (const row of rows) {
      const payload = this.postgresArtifactPayload(row, String(row.project_id));
      const sha256 = String(row.sha256);
      if (payload.byteLength !== Number(row.size_bytes) || createHash("sha256").update(payload).digest("hex") !== sha256) {
        throw new Error(`Artifact ${row.id} не прошёл hash/size reconciliation`);
      }
      const objectKey = artifactObjectKey(
        this.artifactObjectPrefix,
        String(row.residency_domain),
        sha256Text(String(row.project_id)),
        String(row.id),
        sha256,
      );
      const originalExpiry = Date.parse(String(row.created_at)) + this.artifactRetentionDays * 86_400_000;
      const retentionUntil = new Date(originalExpiry > Date.now()
        ? originalExpiry
        : Date.now() + this.artifactRetentionDays * 86_400_000).toISOString();
      const stored = this.artifactObjectStore.put({
        key: objectKey,
        body: payload,
        mediaType: String(row.media_type),
        sha256,
        projectHash: sha256Text(String(row.project_id)),
        ...(this.artifactObjectLockMode === "none" ? {} : { retentionUntil }),
      });
      this.transaction(() => {
        const updated = this.db.prepare(`
          UPDATE artifacts SET
            storage_backend = 's3', object_bucket = ?, object_key = ?, object_version_id = ?,
            retention_until = ?, content_blob = NULL, last_storage_error = NULL
          WHERE id = ? AND storage_backend = 'postgresql' AND storage_state = 'ready'
            AND sha256 = ? AND size_bytes = ? AND content_blob IS NOT NULL
        `).run(
          this.artifactObjectBucket, objectKey, stored.versionId, retentionUntil,
          String(row.id), sha256, payload.byteLength,
        );
        if (Number(updated.changes) !== 1) throw new Error(`Artifact ${row.id} изменился конкурентно`);
        this.addEvent(String(row.run_id), row.stage_id == null ? null : String(row.stage_id), null, "info", "artifact.storage.migrated", "Artifact перенесён из PostgreSQL BYTEA в S3-compatible store", {
          kind: "artifact",
          artifactId: row.id,
          sha256,
          sizeBytes: payload.byteLength,
          retentionUntil,
        });
      });
      migrated += 1;
      bytes += payload.byteLength;
    }
    return { selected: rows.length, migrated, bytes };
  }

  reconcileArtifactObjects(
    graceSeconds = 86_400,
    apply = false,
    maximum = 10_000,
  ): {
    scannedObjects: number;
    scannedRows: number;
    orphanObjectKeySha256: string[];
    missingObjectArtifactIds: string[];
    deletedOrphans: number;
    quarantinedRows: number;
  } {
    if (this.artifactStoreDriver !== "s3" || !this.artifactObjectStore) throw new Error("S3 Artifact Store не настроен");
    const boundedGrace = clampInteger(graceSeconds, 300, 2_592_000, 86_400);
    const boundedMaximum = clampInteger(maximum, 1, 99_999, 10_000);
    const objects = this.artifactObjectStore.list(`${this.artifactObjectPrefix}/objects/`, boundedMaximum + 1);
    if (objects.length > boundedMaximum) throw new Error("S3 reconcile scan truncated; уменьшите scope или увеличьте bounded maximum");
    const rows = this.db.prepare(`
      SELECT id, object_key, object_version_id, sha256, size_bytes, storage_state
      FROM artifacts WHERE storage_backend = 's3' AND storage_state <> 'deleted'
      ORDER BY id LIMIT ?
    `).all(boundedMaximum + 1) as Row[];
    if (rows.length > boundedMaximum) throw new Error("Artifact metadata reconcile scan truncated");
    const authoritative = new Map(rows
      .filter((row) => typeof row.object_key === "string")
      .map((row) => [String(row.object_key), row]));
    const cutoff = Date.now() - boundedGrace * 1_000;
    const orphans = objects.filter((object) => !authoritative.has(object.key)
      && typeof object.lastModified === "string" && Date.parse(object.lastModified) <= cutoff);
    const missing: Row[] = [];
    for (const row of rows) {
      if (typeof row.object_key !== "string") {
        missing.push(row);
        continue;
      }
      try {
        const object = this.artifactObjectStore.head(
          row.object_key,
          typeof row.object_version_id === "string" ? row.object_version_id : null,
        );
        if (object.sha256 !== row.sha256 || object.sizeBytes !== Number(row.size_bytes)) missing.push(row);
      } catch (error) {
        const statusCode = Number((error as { statusCode?: unknown })?.statusCode ?? 0);
        const code = String((error as { code?: unknown })?.code ?? "");
        if (statusCode === 404 || ["NoSuchKey", "NoSuchVersion", "NotFound"].includes(code)) missing.push(row);
        else throw error;
      }
    }
    let deletedOrphans = 0;
    let quarantinedRows = 0;
    const missingActive = missing.filter((row) => row.storage_state !== "delete_pending");
    if (apply) {
      for (const orphan of orphans) {
        const current = this.artifactObjectStore.head(orphan.key);
        this.artifactObjectStore.delete(orphan.key, current.versionId);
        deletedOrphans += 1;
      }
      for (const row of missingActive) {
        const updated = this.db.prepare(`
          UPDATE artifacts SET storage_state = 'missing', last_storage_error = ?
          WHERE id = ? AND storage_backend = 's3' AND storage_state <> 'deleted'
        `).run("Object missing or hash/size mismatch during reconciliation", String(row.id));
        quarantinedRows += Number(updated.changes);
      }
    }
    return {
      scannedObjects: objects.length,
      scannedRows: rows.length,
      orphanObjectKeySha256: orphans.map((object) => sha256Text(object.key)).sort(),
      missingObjectArtifactIds: missingActive.map((row) => String(row.id)).sort(),
      deletedOrphans,
      quarantinedRows,
    };
  }

  runArtifactLifecycle(limit = 50): { staged: number; delivered: number; retried: number; dead: number } {
    if (this.artifactStoreDriver !== "s3" || !this.artifactObjectStore) {
      return { staged: 0, delivered: 0, retried: 0, dead: 0 };
    }
    const boundedLimit = clampInteger(limit, 1, 500, 50);
    const timestamp = nowIso();
    const candidates = this.db.prepare(`
      SELECT a.id, a.object_bucket, a.object_key, a.object_version_id, r.project_id
      FROM artifacts a JOIN runs r ON r.id = a.run_id
      WHERE a.storage_backend = 's3' AND a.storage_state = 'ready'
        AND a.legal_hold = 0 AND a.retention_until IS NOT NULL AND a.retention_until <= ?
      ORDER BY a.retention_until, a.id LIMIT ?
    `).all(timestamp, boundedLimit) as Row[];
    let staged = 0;
    this.transaction(() => {
      for (const candidate of candidates) {
        if (typeof candidate.object_bucket !== "string" || typeof candidate.object_key !== "string") continue;
        const dedupeKey = `${candidate.id}:${candidate.object_version_id ?? "current"}`;
        const updated = this.db.prepare(`
          UPDATE artifacts SET storage_state = 'delete_pending', last_storage_error = NULL
          WHERE id = ? AND storage_state = 'ready' AND legal_hold = 0 AND retention_until <= ?
        `).run(String(candidate.id), timestamp);
        if (Number(updated.changes) !== 1) continue;
        const inserted = this.db.prepare(`
          INSERT INTO artifact_storage_outbox(
            id, dedupe_key, artifact_id, project_id, operation,
            object_bucket, object_key, object_version_id,
            status, attempts, available_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'delete', ?, ?, ?, 'pending', 0, ?, ?, ?)
          ON CONFLICT(dedupe_key) DO NOTHING
        `).run(
          randomUUID(), dedupeKey, String(candidate.id), String(candidate.project_id),
          candidate.object_bucket, candidate.object_key,
          candidate.object_version_id == null ? null : String(candidate.object_version_id),
          timestamp, timestamp, timestamp,
        );
        if (Number(inserted.changes) !== 1) {
          throw new Error(`Artifact ${candidate.id} delete intent уже существует`);
        }
        staged += 1;
      }
    });

    const lockExpiresAt = new Date(Date.now() + 60_000).toISOString();
    const claimed = this.db.prepare(`
      WITH claim AS (
        SELECT id FROM artifact_storage_outbox
        WHERE (status = 'pending' AND available_at <= ?)
          OR (status = 'delivering' AND lock_expires_at IS NOT NULL AND lock_expires_at <= ?)
        ORDER BY available_at, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT ?
      )
      UPDATE artifact_storage_outbox AS outbox SET
        status = 'delivering', attempts = outbox.attempts + 1,
        locked_by = ?, lock_expires_at = ?, updated_at = ?
      FROM claim WHERE outbox.id = claim.id
      RETURNING outbox.*
    `).all(timestamp, timestamp, boundedLimit, this.coordinatorInstanceId, lockExpiresAt, timestamp) as Row[];
    let delivered = 0;
    let retried = 0;
    let dead = 0;
    for (const item of claimed) {
      try {
        if (item.operation !== "delete" || item.object_bucket !== this.artifactObjectBucket || typeof item.object_key !== "string") {
          throw new Error("Artifact outbox command не соответствует configured S3 bucket");
        }
        this.artifactObjectStore.delete(
          item.object_key,
          typeof item.object_version_id === "string" ? item.object_version_id : null,
        );
        const completedAt = nowIso();
        this.transaction(() => {
          const completed = this.db.prepare(`
            UPDATE artifact_storage_outbox SET
              status = 'delivered', delivered_at = ?, locked_by = NULL,
              lock_expires_at = NULL, last_error = NULL, updated_at = ?
            WHERE id = ? AND status = 'delivering' AND locked_by = ?
          `).run(completedAt, completedAt, String(item.id), this.coordinatorInstanceId);
          if (Number(completed.changes) !== 1) {
            throw new Error(`Artifact outbox ${item.id} lease потерян после object delete`);
          }
          if (typeof item.artifact_id === "string") {
            const artifact = this.db.prepare("SELECT run_id, stage_id FROM artifacts WHERE id = ?")
              .get(item.artifact_id) as Row | undefined;
            this.db.prepare(`
              UPDATE artifacts SET storage_state = 'deleted', deleted_at = ?, content_blob = NULL,
                last_storage_error = NULL
              WHERE id = ? AND storage_state = 'delete_pending'
            `).run(completedAt, item.artifact_id);
            if (artifact) {
              this.addEvent(String(artifact.run_id), artifact.stage_id == null ? null : String(artifact.stage_id), null, "info", "artifact.deleted", "Истёкший артефакт удалён из object store", {
                kind: "artifact",
                artifactId: item.artifact_id,
                outboxId: item.id,
              });
            }
          }
        });
        delivered += 1;
      } catch (error) {
        const attempts = Number(item.attempts ?? 1);
        const terminal = attempts >= 10;
        const failure = (error instanceof Error ? error.message : "S3 delete failed").slice(0, 1_000);
        const retryAt = new Date(Date.now() + Math.min(3_600, 2 ** Math.min(attempts, 12)) * 1_000).toISOString();
        this.transaction(() => {
          this.db.prepare(`
            UPDATE artifact_storage_outbox SET status = ?, available_at = ?, locked_by = NULL,
              lock_expires_at = NULL, last_error = ?, updated_at = ?
            WHERE id = ? AND status = 'delivering' AND locked_by = ?
          `).run(terminal ? "dead" : "pending", retryAt, failure, nowIso(), String(item.id), this.coordinatorInstanceId);
          if (terminal && typeof item.artifact_id === "string") {
            this.db.prepare(`
              UPDATE artifacts SET storage_state = 'delete_failed', last_storage_error = ?
              WHERE id = ? AND storage_state = 'delete_pending'
            `).run(failure, item.artifact_id);
          }
        });
        if (terminal) dead += 1;
        else retried += 1;
      }
    }
    return { staged, delivered, retried, dead };
  }

  listApprovalHistory(projectId: string, params: URLSearchParams) {
    return approvalHistory(this.db, this.requireProject(projectId), params, this.credentialsKey);
  }

  listEvents(afterId = 0, limit = 200, projectId = "default"): EventRecord[] {
    return (this.db
      .prepare(`
        SELECT e.* FROM events e LEFT JOIN runs r ON r.id = e.run_id
        WHERE e.id > ? AND e.project_id IN ('global', ?)
        ORDER BY e.id ASC LIMIT ?
      `)
      .all(afterId, normalizeProjectId(projectId), clampInteger(limit, 1, 1_000, 200)) as Row[]).map((row) => this.eventDto(row));
  }

  listIdentityAudit(afterId = 0, limit = 200): EventRecord[] {
    return this.db.prepare("SELECT * FROM events WHERE type LIKE 'identity.%' AND id > ? ORDER BY id LIMIT ?")
      .all(afterId, clampInteger(limit, 1, 1000, 200)).map(row => this.eventDto(row as Row));
  }

  claimAuditExportBatch(limit = 100): Array<Record<string, unknown>> {
    const batchSize = clampInteger(limit, 1, 500, 100);
    const timestamp = nowIso();
    const lockExpiresAt = new Date(Date.now() + 60_000).toISOString();
    return this.transaction(() => {
      this.db.prepare(`
        UPDATE audit_export_outbox SET status = 'pending', locked_by = NULL, lock_expires_at = NULL,
          last_error = COALESCE(last_error, 'Exporter lease expired'), updated_at = ?
        WHERE status = 'delivering' AND lock_expires_at IS NOT NULL AND lock_expires_at < ?
      `).run(timestamp, timestamp);
      let claimed: Row[];
      if (this.stateStoreDriver === "postgresql") {
        claimed = this.db.prepare(`
          WITH candidates AS (
            SELECT event_id FROM audit_export_outbox
            WHERE status = 'pending' AND available_at <= ?
            ORDER BY event_id
            LIMIT ?
            FOR UPDATE SKIP LOCKED
          )
          UPDATE audit_export_outbox AS outbox SET
            status = 'delivering', attempts = outbox.attempts + 1,
            locked_by = ?, lock_expires_at = ?, updated_at = ?
          FROM candidates
          WHERE outbox.event_id = candidates.event_id
          RETURNING outbox.event_id
        `).all(timestamp, batchSize, this.coordinatorInstanceId, lockExpiresAt, timestamp) as Row[];
      } else {
        claimed = this.db.prepare(`
          SELECT event_id FROM audit_export_outbox
          WHERE status = 'pending' AND available_at <= ?
          ORDER BY event_id LIMIT ?
        `).all(timestamp, batchSize) as Row[];
        const claim = this.db.prepare(`
          UPDATE audit_export_outbox SET
            status = 'delivering', attempts = attempts + 1,
            locked_by = ?, lock_expires_at = ?, updated_at = ?
          WHERE event_id = ? AND status = 'pending'
        `);
        claimed = claimed.filter((row) => claim.run(
          this.coordinatorInstanceId,
          lockExpiresAt,
          timestamp,
          row.event_id ?? 0,
        ).changes === 1);
      }
      if (claimed.length === 0) return [];
      const placeholders = claimed.map(() => "?").join(", ");
      const rows = this.db.prepare(`
        SELECT e.*, o.attempts FROM events e
        JOIN audit_export_outbox o ON o.event_id = e.id
        WHERE e.id IN (${placeholders}) AND o.locked_by = ? AND o.status = 'delivering'
        ORDER BY e.id
      `).all(...claimed.map((row) => row.event_id ?? 0), this.coordinatorInstanceId) as Row[];
      return rows.map((row) => this.siemAuditEventDto(row));
    });
  }

  completeAuditExport(
    eventIds: number[],
    errorMessage: string | null,
    outcome: { reasonCode?: string; responseSha256?: string | null; terminal?: boolean } = {},
  ): void {
    const ids = [...new Set(eventIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (ids.length === 0) return;
    const timestamp = nowIso();
    const placeholders = ids.map(() => "?").join(", ");
    const responseSha256 = typeof outcome.responseSha256 === "string"
      && /^[0-9a-f]{64}$/.test(outcome.responseSha256)
      ? outcome.responseSha256
      : null;
    if (!errorMessage) {
      this.db.prepare(`
        UPDATE audit_export_outbox SET status = 'delivered', delivered_at = ?,
          locked_by = NULL, lock_expires_at = NULL, last_error = NULL,
          last_failure_code = NULL, last_response_sha256 = ?, dead_at = NULL, updated_at = ?
        WHERE event_id IN (${placeholders}) AND status = 'delivering' AND locked_by = ?
      `).run(timestamp, responseSha256, timestamp, ...ids, this.coordinatorInstanceId);
      return;
    }
    const reasonCode = typeof outcome.reasonCode === "string"
      && /^[a-z][a-z0-9_]{0,62}$/.test(outcome.reasonCode)
      ? outcome.reasonCode
      : "export_error";
    const failure = errorMessage.slice(0, 2_000);
    const failureSha256 = sha256Text(errorMessage);
    const rows = this.db.prepare(`
      SELECT e.*, o.event_id, o.attempts FROM audit_export_outbox o
      JOIN events e ON e.id = o.event_id
      WHERE o.event_id IN (${placeholders}) AND o.status = 'delivering' AND o.locked_by = ?
    `).all(...ids, this.coordinatorInstanceId) as Row[];
    const retry = this.db.prepare(`
      UPDATE audit_export_outbox SET status = 'pending', available_at = ?,
        locked_by = NULL, lock_expires_at = NULL, last_error = ?,
        last_failure_code = ?, last_response_sha256 = ?, updated_at = ?
      WHERE event_id = ? AND status = 'delivering' AND locked_by = ?
    `);
    const dead = this.db.prepare(`
      UPDATE audit_export_outbox SET status = 'dead', available_at = ?,
        locked_by = NULL, lock_expires_at = NULL, last_error = ?,
        last_failure_code = ?, last_response_sha256 = ?, dead_at = ?, updated_at = ?
      WHERE event_id = ? AND status = 'delivering' AND locked_by = ?
    `);
    this.transaction(() => {
      for (const row of rows) {
        const attempts = Number(row.attempts);
        const terminal = outcome.terminal === true || attempts >= this.siemMaxAttempts;
        if (!terminal) {
          const backoffSeconds = Math.min(900, 2 ** Math.min(9, attempts));
          const retried = retry.run(
            new Date(Date.now() + backoffSeconds * 1_000).toISOString(),
            failure,
            reasonCode,
            responseSha256,
            timestamp,
            row.event_id ?? 0,
            this.coordinatorInstanceId,
          );
          if (retried.changes !== 1) throw new Error("SIEM retry потерял delivery lease race");
          continue;
        }
        const payload = canonicalJson(this.siemAuditEventDto(row));
        const retainedUntil = new Date(
          Date.now() + this.siemDlqRetentionDays * 24 * 60 * 60 * 1_000,
        ).toISOString();
        this.db.prepare(`
          INSERT INTO audit_export_dead_letters(
            event_id, project_id, payload_json, payload_sha256, attempts,
            reason_code, error_sha256, response_sha256, status,
            first_dead_at, last_dead_at, retained_until, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)
          ON CONFLICT(event_id) DO UPDATE SET
            project_id = excluded.project_id,
            payload_json = excluded.payload_json,
            payload_sha256 = excluded.payload_sha256,
            attempts = excluded.attempts,
            reason_code = excluded.reason_code,
            error_sha256 = excluded.error_sha256,
            response_sha256 = excluded.response_sha256,
            status = 'open',
            last_dead_at = excluded.last_dead_at,
            retained_until = excluded.retained_until,
            resolved_at = NULL,
            resolved_by = NULL,
            resolution_reason_sha256 = NULL,
            updated_at = excluded.updated_at
        `).run(
          row.event_id ?? 0,
          row.project_id ?? "global",
          payload,
          sha256Text(payload),
          attempts,
          reasonCode,
          failureSha256,
          responseSha256,
          timestamp,
          timestamp,
          retainedUntil,
          timestamp,
        );
        const markedDead = dead.run(
          timestamp,
          failure,
          reasonCode,
          responseSha256,
          timestamp,
          timestamp,
          row.event_id ?? 0,
          this.coordinatorInstanceId,
        );
        if (markedDead.changes !== 1) throw new Error("SIEM DLQ transition потерял delivery lease race");
      }
    });
  }

  listAuditExportDeadLetters(projectId?: string, limit = 100): Array<Record<string, unknown>> {
    const params: SqlScalar[] = [];
    const projectFilter = projectId ? " WHERE project_id = ?" : "";
    if (projectId) params.push(normalizeProjectId(projectId));
    params.push(clampInteger(limit, 1, 500, 100));
    return (this.db.prepare(`
      SELECT * FROM audit_export_dead_letters${projectFilter}
      ORDER BY last_dead_at DESC, event_id DESC LIMIT ?
    `).all(...params) as Row[]).map((row) => ({
      eventId: Number(row.event_id),
      projectId: String(row.project_id),
      payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
      payloadSha256: String(row.payload_sha256),
      attempts: Number(row.attempts),
      reasonCode: String(row.reason_code),
      errorSha256: typeof row.error_sha256 === "string" ? row.error_sha256 : null,
      responseSha256: typeof row.response_sha256 === "string" ? row.response_sha256 : null,
      status: String(row.status),
      firstDeadAt: String(row.first_dead_at),
      lastDeadAt: String(row.last_dead_at),
      retainedUntil: String(row.retained_until),
      replayCount: Number(row.replay_count),
      lastReplayedAt: typeof row.last_replayed_at === "string" ? row.last_replayed_at : null,
      resolvedAt: typeof row.resolved_at === "string" ? row.resolved_at : null,
    }));
  }

  replayAuditExportDeadLetter(eventId: number, actor: string, reason: string): boolean {
    if (!Number.isSafeInteger(eventId) || eventId < 1) throw new Error("Некорректный SIEM event ID");
    const normalizedActor = requiredAgentText(actor, "SIEM replay actor", 200);
    const normalizedReason = requiredAgentText(reason, "SIEM replay reason", 500);
    const timestamp = nowIso();
    return this.transaction(() => {
      const letter = this.db.prepare(`
        SELECT * FROM audit_export_dead_letters WHERE event_id = ? AND status = 'open'
      `).get(eventId) as Row | undefined;
      if (!letter) return false;
      const outbox = this.db.prepare(`
        UPDATE audit_export_outbox SET status = 'pending', attempts = 0, available_at = ?,
          locked_by = NULL, lock_expires_at = NULL, last_error = NULL,
          last_failure_code = NULL, last_response_sha256 = NULL, dead_at = NULL, updated_at = ?
        WHERE event_id = ? AND status = 'dead'
      `).run(timestamp, timestamp, eventId);
      if (outbox.changes !== 1) throw new Error("SIEM dead-letter/outbox state расходится");
      this.db.prepare(`
        UPDATE audit_export_dead_letters SET status = 'replayed', replay_count = replay_count + 1,
          last_replayed_at = ?, last_replayed_by = ?, retained_until = ?, updated_at = ?
        WHERE event_id = ? AND status = 'open'
      `).run(
        timestamp,
        normalizedActor,
        new Date(Date.now() + this.siemDlqRetentionDays * 24 * 60 * 60 * 1_000).toISOString(),
        timestamp,
        eventId,
      );
      this.addEvent(null, null, null, "warn", "siem.dead_letter.replayed", "SIEM dead-letter возвращён в delivery queue", {
        actor: normalizedActor,
        eventId,
        reason: normalizedReason,
        projectId: String(letter.project_id),
      });
      return true;
    });
  }

  resolveAuditExportDeadLetter(eventId: number, actor: string, reason: string): boolean {
    if (!Number.isSafeInteger(eventId) || eventId < 1) throw new Error("Некорректный SIEM event ID");
    const normalizedActor = requiredAgentText(actor, "SIEM resolve actor", 200);
    const normalizedReason = requiredAgentText(reason, "SIEM resolve reason", 500);
    const timestamp = nowIso();
    return this.transaction(() => {
      const result = this.db.prepare(`
        UPDATE audit_export_dead_letters SET status = 'resolved', resolved_at = ?, resolved_by = ?,
          resolution_reason_sha256 = ?, retained_until = ?, updated_at = ?
        WHERE event_id = ? AND status = 'open'
      `).run(
        timestamp,
        normalizedActor,
        sha256Text(normalizedReason),
        new Date(Date.now() + this.siemDlqRetentionDays * 24 * 60 * 60 * 1_000).toISOString(),
        timestamp,
        eventId,
      );
      if (result.changes !== 1) return false;
      this.addEvent(null, null, null, "warn", "siem.dead_letter.resolved", "SIEM dead-letter закрыт оператором", {
        actor: normalizedActor,
        eventId,
        reason: normalizedReason,
      });
      return true;
    });
  }

  runAuditExportRetention(limit = 1_000): {
    deliveredPurged: number;
    deadLettersPurged: number;
    ranAt: string;
  } {
    const batchSize = clampInteger(limit, 1, 10_000, 1_000);
    const timestamp = nowIso();
    const deliveredCutoff = new Date(
      Date.now() - this.siemDeliveredRetentionDays * 24 * 60 * 60 * 1_000,
    ).toISOString();
    return this.transaction(() => {
      const delivered = this.db.prepare(`
        DELETE FROM audit_export_outbox WHERE event_id IN (
          SELECT event_id FROM audit_export_outbox
          WHERE status = 'delivered' AND delivered_at < ?
            AND NOT EXISTS (
              SELECT 1 FROM audit_export_dead_letters d
              WHERE d.event_id = audit_export_outbox.event_id
            )
          ORDER BY delivered_at, event_id LIMIT ?
        )
      `).run(deliveredCutoff, batchSize);
      const candidates = this.db.prepare(`
        SELECT d.event_id FROM audit_export_dead_letters d
        JOIN audit_export_outbox o ON o.event_id = d.event_id
        WHERE d.retained_until <= ? AND (
          (d.status = 'resolved' AND o.status = 'dead')
          OR (d.status = 'replayed' AND o.status = 'delivered')
        )
        ORDER BY d.retained_until, d.event_id LIMIT ?
      `).all(timestamp, batchSize) as Row[];
      if (candidates.length > 0) {
        const placeholders = candidates.map(() => "?").join(", ");
        const ids = candidates.map((row) => row.event_id ?? 0);
        this.db.prepare(`DELETE FROM audit_export_outbox WHERE event_id IN (${placeholders})`).run(...ids);
        this.db.prepare(`DELETE FROM audit_export_dead_letters WHERE event_id IN (${placeholders})`).run(...ids);
      }
      this.db.prepare(`
        UPDATE audit_export_retention_state SET
          delivered_retention_days = ?, dlq_retention_days = ?, last_run_at = ?,
          delivered_purged = ?, dead_letters_purged = ?, updated_at = ?
        WHERE id = 'current'
      `).run(
        this.siemDeliveredRetentionDays,
        this.siemDlqRetentionDays,
        timestamp,
        Number(delivered.changes),
        candidates.length,
        timestamp,
      );
      return { deliveredPurged: Number(delivered.changes), deadLettersPurged: candidates.length, ranAt: timestamp };
    });
  }

  auditExportStatus(projectId?: string): Record<string, unknown> {
    const params: SqlScalar[] = [];
    const projectFilter = projectId ? " WHERE project_id = ?" : "";
    if (projectId) params.push(normalizeProjectId(projectId));
    const counts = this.db.prepare(`
      SELECT status, COUNT(*) AS count, MIN(available_at) AS oldest_at
      FROM audit_export_outbox${projectFilter}
      GROUP BY status
    `).all(...params) as Row[];
    const byStatus = Object.fromEntries(counts.map((row) => [String(row.status), Number(row.count)]));
    const oldestPending = counts
      .filter((row) => row.status === "pending" || row.status === "delivering")
      .map((row) => typeof row.oldest_at === "string" ? row.oldest_at : null)
      .filter((value): value is string => Boolean(value))
      .sort()[0] ?? null;
    return {
      pending: byStatus.pending ?? 0,
      delivering: byStatus.delivering ?? 0,
      delivered: byStatus.delivered ?? 0,
      dead: byStatus.dead ?? 0,
      oldestPendingAt: oldestPending,
      deadLetters: Number((this.db.prepare(`
        SELECT COUNT(*) AS count FROM audit_export_dead_letters
        ${projectId ? "WHERE project_id = ? AND status = 'open'" : "WHERE status = 'open'"}
      `).get(...(projectId ? [normalizeProjectId(projectId)] : [])) as Row | undefined)?.count ?? 0),
      retention: (() => {
        const row = this.db.prepare("SELECT * FROM audit_export_retention_state WHERE id = 'current'").get() as Row | undefined;
        return row ? {
          deliveredDays: Number(row.delivered_retention_days),
          dlqDays: Number(row.dlq_retention_days),
          lastRunAt: typeof row.last_run_at === "string" ? row.last_run_at : null,
        } : null;
      })(),
    };
  }

  private siemAuditEventDto(row: Row): Record<string, unknown> {
    const rawData = parseJson<Record<string, unknown>>(row.data_json, {});
    const allowedKeys = new Set([
      "actor", "decision", "risk", "riskTier", "policyVersion", "policySha256",
      "releaseId", "version", "artifactDigest", "manifestSha256", "keyId", "region",
      "residencyDomain", "queueName", "projectId", "provider", "environment", "generation",
      "status", "ring", "percentage", "revision", "provenanceSha256", "provenanceVerified",
      "runtimeAttestationProvider", "runtimeAttestationKeyId", "runtimeAttestationExpiresAt",
      "eventId", "reasonCode",
    ]);
    const metadata: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(rawData)) {
      if (!allowedKeys.has(key)) continue;
      if (typeof value === "string") metadata[key] = value.slice(0, 500);
      else if (typeof value === "number" || typeof value === "boolean" || value === null) metadata[key] = value;
    }
    return {
      schemaVersion: 1,
      id: Number(row.id),
      idempotencyKey: `agat-audit-${Number(row.id)}`,
      projectId: String(row.project_id),
      occurredAt: String(row.created_at),
      level: String(row.level),
      type: String(row.type),
      message: "Agat audit event",
      messageSha256: sha256Text(String(row.message)),
      runId: typeof row.run_id === "string" ? row.run_id : null,
      stageId: typeof row.stage_id === "string" ? row.stage_id : null,
      nodeId: typeof row.node_id === "string" ? row.node_id : null,
      metadata,
      reasonSha256: typeof rawData.reason === "string" ? sha256Text(rawData.reason) : null,
      dataSha256: typeof row.data_json === "string" ? sha256Text(row.data_json) : null,
      exportAttempt: Number(row.attempts ?? 1),
    };
  }

  recordPlatformEvent(
    type: string,
    message: string,
    data: Record<string, unknown> | null = null,
    level = "info",
  ): EventRecord {
    return this.addEvent(null, null, null, level, type, message, data);
  }

  markWorkerPoolOffline(poolId: string): number {
    const rows = this.db.prepare("SELECT id, labels_json FROM nodes").all() as Row[];
    const matchingIds = rows
      .filter((row) => parseJson<Record<string, string>>(row.labels_json, {}).pool === poolId)
      .map((row) => String(row.id));
    if (matchingIds.length === 0) return 0;
    const timestamp = nowIso();
    const update = this.db.prepare("UPDATE nodes SET status = 'offline', updated_at = ? WHERE id = ?");
    for (const id of matchingIds) update.run(timestamp, id);
    return matchingIds.length;
  }

  deleteWorkerPoolNodes(poolId: string): number {
    const matchingIds = this.managedWorkerNodeIds((labels) => labels.pool === poolId);
    if (matchingIds.length === 0) return 0;
    const remove = this.db.prepare("DELETE FROM nodes WHERE id = ?");
    for (const id of matchingIds) remove.run(id);
    return matchingIds.length;
  }

  reconcileWorkerPoolNodes(activePoolIds: Set<string>): number {
    const staleIds = this.managedWorkerNodeIds((labels) => {
      const poolId = labels.pool;
      return typeof poolId === "string" && !activePoolIds.has(poolId);
    });
    if (staleIds.length === 0) return 0;
    const remove = this.db.prepare("DELETE FROM nodes WHERE id = ?");
    for (const id of staleIds) remove.run(id);
    return staleIds.length;
  }

  private managedWorkerNodeIds(predicate: (labels: Record<string, string>) => boolean): string[] {
    const rows = this.db.prepare("SELECT id, labels_json FROM nodes").all() as Row[];
    return rows.flatMap((row) => {
      const labels = parseJson<Record<string, string>>(row.labels_json, {});
      return labels.managed === "local-launcher" && predicate(labels) ? [String(row.id)] : [];
    });
  }

  private expireProcessSignals(instanceId?: string): void {
    const parameters: SqlScalar[] = [nowIso()];
    const instanceFilter = instanceId ? "AND psw.instance_id = ?" : "";
    if (instanceId) parameters.push(instanceId);
    const expired = this.db.prepare(`
      SELECT psw.*, s.run_id FROM process_signal_waits psw
      JOIN stages s ON s.id = psw.stage_id
      WHERE psw.status = 'waiting' AND psw.expires_at IS NOT NULL AND psw.expires_at <= ?
        ${instanceFilter}
      ORDER BY psw.expires_at
    `).all(...parameters) as Row[];
    for (const wait of expired) {
      const timestamp = nowIso();
      this.db.prepare(`UPDATE process_signal_waits SET status = 'expired', completed_at = ? WHERE id = ? AND status = 'waiting'`)
        .run(timestamp, String(wait.id));
      this.db.prepare(`UPDATE stages SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'waiting_external'`)
        .run(timestamp, timestamp, String(wait.stage_id));
      this.triggerProcessFailure(
        String(wait.instance_id),
        String(wait.run_id),
        `Истёк срок ожидания signal «${String(wait.signal_name)}»`,
        "failed",
      );
    }
  }

  private completeAutomaticWaitStages(): void {
    this.completeDueWaitStages(undefined, this.temporalProcesses ? "non-temporal" : undefined);
    this.expireProcessSignals();
  }

  private completeDueWaitStages(instanceId?: string, runtime?: "database" | "temporal" | "embedded" | "non-temporal"): void {
    const filters: string[] = [];
    const parameters: SqlScalar[] = [nowIso()];
    if (instanceId) {
      filters.push("pi.id = ?");
      parameters.push(instanceId);
    }
    if (runtime) {
      if (runtime === "non-temporal") filters.push("pi.runtime <> 'temporal'");
      else {
        filters.push("pi.runtime = ?");
        parameters.push(runtime);
      }
    }
    const due = this.db.prepare(`
      SELECT s.*, pi.id AS instance_id, pi.graph_json
      FROM stages s
      JOIN process_instances pi ON pi.run_id = s.run_id
      JOIN runs r ON r.id = s.run_id
      WHERE s.stage_kind = 'wait' AND s.status = 'queued' AND s.available_at <= ?
        AND r.status IN ('queued', 'running')
        ${filters.length ? `AND ${filters.join(" AND ")}` : ""}
      ORDER BY s.available_at ASC
      LIMIT 100
    `).all(...parameters) as Row[];
    for (const stage of due) {
      const timestamp = nowIso();
      const result = this.db.prepare(`
        UPDATE stages
        SET status = 'completed', output = ?, started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'queued'
      `).run(stage.stage_input ?? "", timestamp, timestamp, timestamp, String(stage.id));
      if (Number(result.changes) !== 1) continue;
      this.db.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?").run(timestamp, String(stage.run_id));
      this.addEvent(String(stage.run_id), String(stage.id), null, "info", "process.wait.completed", "Ожидание завершено", {
        processNodeId: stage.process_node_id,
        availableAt: stage.available_at,
      });
      if (typeof stage.process_node_id !== "string") continue;
      const graph = parseJson<ProcessGraph>(stage.graph_json, { nodes: [], edges: [] });
      const edge = outgoingEdge(graph, stage.process_node_id, "default");
      if (!edge) {
        this.failProcessInstance(String(stage.instance_id), String(stage.run_id), "После ожидания отсутствует переход");
        continue;
      }
      if (typeof stage.process_token_id !== "string") {
        this.failProcessInstance(String(stage.instance_id), String(stage.run_id), "У wait stage отсутствует execution token");
        continue;
      }
      this.advanceProcessToken(String(stage.instance_id), stage.process_token_id, edge.target, typeof stage.stage_input === "string" ? stage.stage_input : null);
      this.syncProcessAggregateStatus(String(stage.instance_id));
    }
  }

  private durableProcessState(instanceId: string, projectId: string): DurableProcessState | null {
    const row = this.db.prepare(`
      SELECT pi.id, pi.graph_json, pi.current_node_id, pi.run_id, pi.status, pi.transition_count, pi.updated_at
      FROM process_instances pi
      JOIN processes p ON p.id = pi.process_id
      WHERE pi.id = ? AND p.project_id = ?
    `).get(instanceId, projectId) as Row | undefined;
    if (!row) return null;
    const graph = parseJson<ProcessGraph>(row.graph_json, { nodes: [], edges: [] });
    const currentNodeId = typeof row.current_node_id === "string" ? row.current_node_id : null;
    const currentNode = currentNodeId ? graph.nodes.find((node) => node.id === currentNodeId) ?? null : null;
    const waitingStage = this.db.prepare(`
      SELECT available_at FROM stages
      WHERE run_id = ? AND process_node_id = ?
        AND ((stage_kind = 'wait' AND status = 'queued') OR (stage_kind = 'signal' AND status = 'waiting_external'))
      ORDER BY position DESC LIMIT 1
    `).get(String(row.run_id), currentNodeId ?? "") as Row | undefined;
    const activeTokens = this.db.prepare(`
      SELECT current_node_id FROM process_tokens
      WHERE instance_id = ? AND status IN ('active', 'forked', 'waiting_join') AND current_node_id IS NOT NULL
      ORDER BY created_at
    `).all(instanceId) as Row[];
    const pendingSignals = this.db.prepare(`
      SELECT signal_name FROM process_signal_waits
      WHERE instance_id = ? AND status = 'waiting'
      ORDER BY created_at
    `).all(instanceId) as Row[];
    return {
      instanceId: String(row.id),
      status: String(row.status) as DurableProcessState["status"],
      currentNodeId,
      currentNodeType: currentNode?.type ?? null,
      waitUntil: typeof waitingStage?.available_at === "string" ? waitingStage.available_at : null,
      transitionCount: Number(row.transition_count),
      activeNodeIds: [...new Set(activeTokens.map((token) => String(token.current_node_id)))],
      pendingSignalNames: [...new Set(pendingSignals.map((signal) => String(signal.signal_name)))],
      updatedAt: String(row.updated_at),
    };
  }

  private cleanupExpiredLeases(): void {
    // Claim only currently expired, unlocked rows. Keep state transitions and
    // their events atomic, including maintenance outside a dispatch transaction.
    this.transaction(() => {
      const expired = this.db
        .prepare(`
          SELECT id, run_id, node_id, lease_id, attempt, max_attempts, stage_kind
          FROM stages WHERE status = 'running' AND lease_expires_at <= ?
          ${this.stateStoreDriver === "postgresql" ? "FOR UPDATE SKIP LOCKED" : ""}
        `)
        .all(nowIso()) as Row[];
      if (expired.length === 0) return;

      const timestamp = nowIso();
      for (const stage of expired) {
        const sideEffectGuard = typeof stage.lease_id === "string"
          ? this.leaseHasUncertainMcpSideEffects(stage.lease_id)
          : false;
        const retrying = Number(stage.attempt) < Number(stage.max_attempts) && !sideEffectGuard;
        const processInstance = this.db.prepare("SELECT id FROM process_instances WHERE run_id = ?")
          .get(String(stage.run_id)) as Row | undefined;
        if (typeof stage.lease_id === "string") {
          this.telemetry.endStage(stage.lease_id, { status: "failed", errorType: "LeaseExpired" });
        }
        if (retrying) {
          this.db.prepare(`
            UPDATE stages
            SET status = 'queued', node_id = NULL, lease_id = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(timestamp, String(stage.id));
          const retryStatus = stage.stage_kind === "compensation" ? "compensating" : "queued";
          this.db.prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?")
            .run(retryStatus, timestamp, String(stage.run_id));
          this.db.prepare("UPDATE process_instances SET status = ?, updated_at = ? WHERE run_id = ?")
            .run(retryStatus, timestamp, String(stage.run_id));
        } else {
          this.db.prepare(`
            UPDATE stages
            SET status = 'failed', node_id = NULL, lease_id = NULL, lease_expires_at = NULL,
                completed_at = ?, updated_at = ?
            WHERE id = ?
          `).run(timestamp, timestamp, String(stage.id));
          if (stage.stage_kind === "compensation" && processInstance) {
            this.db.prepare(`
              UPDATE process_compensations
              SET status = 'failed', error = 'LeaseExpired', completed_at = ?
              WHERE compensation_stage_id = ?
            `).run(timestamp, String(stage.id));
            this.db.prepare(`
              UPDATE process_instances
              SET compensation_error = 'LeaseExpired', status = 'compensating', updated_at = ?
              WHERE id = ?
            `).run(timestamp, String(processInstance.id));
            this.db.prepare("UPDATE runs SET status = 'compensating', updated_at = ? WHERE id = ?")
              .run(timestamp, String(stage.run_id));
            this.queueNextCompensation(String(processInstance.id), String(stage.run_id));
          } else if (processInstance) {
            this.triggerProcessFailure(String(processInstance.id), String(stage.run_id), "LeaseExpired", "failed");
          } else {
            this.db.prepare("UPDATE runs SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ?")
              .run(timestamp, timestamp, String(stage.run_id));
            this.telemetry.endRun(String(stage.run_id), { status: "failed", errorType: "LeaseExpired" });
          }
        }
        this.addEvent(
          String(stage.run_id),
          String(stage.id),
          typeof stage.node_id === "string" ? stage.node_id : null,
          "warn",
          retrying ? "lease.expired" : "stage.failed",
          retrying
            ? "Аренда истекла, этап возвращён в очередь"
            : sideEffectGuard
              ? "Аренда истекла после рискованного MCP-вызова; повтор заблокирован"
              : "Аренда истекла, попытки этапа исчерпаны",
          { attempt: Number(stage.attempt), maxAttempts: Number(stage.max_attempts), retrying, sideEffectGuard },
        );
      }
    });
  }

  private leaseHasUncertainMcpSideEffects(leaseId: string): boolean {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM mcp_tool_calls
      WHERE lease_id = ? AND risk <> 'read'
        AND (status IN ('executing', 'completed', 'failed') OR (status = 'expired' AND started_at IS NOT NULL))
    `).get(leaseId) as Row;
    return Number(row.count) > 0;
  }

  private expireWaitingMcpCallsForLease(leaseId: string, reason: string): void {
    const rows = this.db.prepare(`
      SELECT id, run_id, stage_id, node_id, public_name FROM mcp_tool_calls
      WHERE lease_id = ? AND status = 'waiting_approval'
    `).all(leaseId) as Row[];
    if (rows.length === 0) return;
    const timestamp = nowIso();
    for (const call of rows) {
      const changed = this.db.prepare(`
        UPDATE mcp_tool_calls SET status = 'expired', error = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'waiting_approval'
      `).run(reason.slice(0, 4_000), timestamp, timestamp, String(call.id));
      if (Number(changed.changes) !== 1) continue;
      this.addEvent(
        String(call.run_id),
        String(call.stage_id),
        typeof call.node_id === "string" ? call.node_id : null,
        "warn",
        "mcp.call.cancelled",
        `Ожидающий MCP-вызов ${String(call.public_name)} отменён вместе с lease`,
        { callId: call.id, tool: call.public_name },
      );
    }
  }

  private cleanupExpiredMcpCalls(target?: Row): void {
    this.transaction(() => {
      // Batch maintenance runs after cleanupExpiredLeases. A still-running stage
      // may be locked by a timely renewal and must not expire from a stale read.
      // A worker poll can arrive before maintenance. Wait for that lease first.
      if (target && this.stateStoreDriver === "postgresql") {
        this.db.prepare("SELECT id FROM stages WHERE id = ? FOR UPDATE").get(String(target.stage_id));
      }
      const timestamp = nowIso();
      // A single conditional transition also rechecks the predicate when
      // another replica has already claimed, cancelled or completed the call.
      for (const status of ["waiting_approval", "executing"]) {
        const wasExecuting = status === "executing";
        const error = wasExecuting
          ? "Lease или execution window истёк; результат upstream неизвестен"
          : "Lease или approval истёк";
        const expired = this.db.prepare(`
          UPDATE mcp_tool_calls SET status = 'expired', error = ?, completed_at = ?, updated_at = ?
          WHERE status = ? ${target ? "AND id = ?" : ""} AND (expires_at <= ? OR NOT EXISTS (
            SELECT 1 FROM stages s
            WHERE s.id = mcp_tool_calls.stage_id AND s.lease_id = mcp_tool_calls.lease_id
              AND s.node_id = mcp_tool_calls.node_id AND s.status = 'running'
              ${target ? "AND s.lease_expires_at > ?" : ""}
          ))
          RETURNING id, run_id, stage_id, node_id, public_name
        `).all(error, timestamp, timestamp, status, ...(target ? [String(target.id), timestamp, timestamp] : [timestamp])) as Row[];
        for (const call of expired) {
          this.addEvent(
            String(call.run_id),
            String(call.stage_id),
            typeof call.node_id === "string" ? call.node_id : null,
            wasExecuting ? "error" : "warn",
            wasExecuting ? "mcp.call.outcome_unknown" : "mcp.call.expired",
            wasExecuting
              ? `Окно MCP-вызова ${String(call.public_name)} истекло; результат upstream неизвестен`
              : `MCP-вызов ${String(call.public_name)} истёк и не будет выполнен`,
            { callId: call.id, tool: call.public_name, outcomeUnknown: wasExecuting },
          );
        }
      }
    });
  }

  private runDto(run: Row): Record<string, unknown> {
    const stages = (this.db
      .prepare(`
        SELECT
          s.id, s.position, s.status, s.node_id, s.attempt, s.max_attempts,
          s.requires_approval, s.started_at, s.completed_at, s.output, s.process_node_id,
          s.stage_kind, s.stage_input, s.agent_snapshot_json, s.metrics_json,
          s.lease_traceparent, s.worker_snapshot_json, s.routing_json,
          a.id AS agent_id, a.name AS agent_name, a.role AS agent_role,
          a.system_prompt, a.model, a.runtime, a.runtime_config_json,
          n.name AS node_name
        FROM stages s
        JOIN agents a ON a.id = s.agent_id
        LEFT JOIN nodes n ON n.id = s.node_id
        WHERE s.run_id = ?
        ORDER BY s.position
      `)
      .all(String(run.id)) as Row[]).map((stage) => {
        const snapshot = parseAgentSnapshot(stage.agent_snapshot_json)
          ?? agentSnapshot({
            id: stage.agent_id,
            name: stage.agent_name,
            role: stage.agent_role,
            system_prompt: stage.system_prompt,
            model: stage.model,
            runtime: stage.runtime,
            runtime_config_json: stage.runtime_config_json,
          }, "migration_backfill");
        return {
          id: stage.id,
          position: stage.position,
          status: stage.status,
          nodeId: stage.node_id,
          nodeName: stage.node_name,
          attempt: stage.attempt,
          maxAttempts: stage.max_attempts,
          requiresApproval: Number(stage.requires_approval) === 1,
          startedAt: stage.started_at,
          completedAt: stage.completed_at,
          output: stage.output,
          processNodeId: stage.process_node_id,
          kind: stage.stage_kind,
          input: stage.stage_input,
          traceparent: typeof stage.lease_traceparent === "string" ? stage.lease_traceparent : null,
          metrics: normalizeExecutionMetrics(parseJson<Record<string, unknown>>(stage.metrics_json, {})),
          worker: parseJson<Record<string, unknown> | null>(stage.worker_snapshot_json, null),
          routing: parseJson<ModelRoutingDecision | null>(stage.routing_json, null),
          agent: {
            id: snapshot.id,
            name: snapshot.name,
            role: snapshot.role,
            model: snapshot.model,
            runtime: snapshot.runtime,
            runtimeConfig: snapshot.runtimeConfig,
            promptVersion: snapshot.promptVersion,
            definitionVersion: snapshot.definitionVersion,
          },
        };
      });

    const processInstance = this.db
      .prepare(`
        SELECT pi.id, pi.process_id, pi.process_version, p.name AS process_name
        FROM process_instances pi
        JOIN processes p ON p.id = pi.process_id
        WHERE pi.run_id = ?
      `)
      .get(String(run.id)) as Row | undefined;

    return {
      dataPolicy: this.dataPolicies.summary(String(run.id)),
      id: run.id,
      name: run.name,
      input: run.input,
      status: run.status,
      executionMode: run.execution_mode,
      priority: run.priority,
      approvalRequired: Number(run.approval_required) === 1,
      resultDestination: normalizeResultDestination(run.result_destination),
      artifactPath: typeof run.artifact_path === "string" && run.artifact_path ? run.artifact_path : null,
      artifactBasePath: normalizeResultDestination(run.result_destination) === "artifacts"
        ? this.artifactRunBase(String(run.id), run.artifact_path)
        : null,
      traceId: run.trace_id,
      replayOfRunId: typeof run.replay_of_run_id === "string" ? run.replay_of_run_id : null,
      evaluationGroupId: typeof run.evaluation_group_id === "string" ? run.evaluation_group_id : null,
      variantName: typeof run.variant_name === "string" && run.variant_name ? run.variant_name : null,
      knowledgeCollectionIds: normalizeKnowledgeCollectionIds(
        parseJson<unknown>(run.knowledge_collection_ids_json, []),
      ),
      createdAt: run.created_at,
      updatedAt: run.updated_at,
      startedAt: run.started_at,
      completedAt: run.completed_at,
      process: processInstance ? {
        instanceId: processInstance.id,
        processId: processInstance.process_id,
        name: processInstance.process_name,
        version: processInstance.process_version,
      } : null,
      stages,
    };
  }

  private knownAgentIds(projectId = "default"): Set<string> {
    return new Set((this.db
      .prepare(`
        SELECT id FROM agents
        WHERE id <> '__agat_eval_judge__'
          AND (is_builtin = 1 OR project_id = ?)
      `)
      .all(normalizeProjectId(projectId)) as Row[]).map((row) => String(row.id)));
  }

  private effectiveAgentRows(projectId: string): Row[] {
    const project = normalizeProjectId(projectId);
    this.ensurePromptRegistry(project);
    const rows = this.db.prepare(`
      SELECT a.*,
        CASE WHEN pr.id IS NOT NULL THEN pv.content ELSE a.system_prompt END AS effective_system_prompt,
        CASE WHEN pr.id IS NOT NULL THEN pr.active_model ELSE a.model END AS effective_model,
        pr.id AS registry_prompt_id,
        pr.active_version AS registry_prompt_version
      FROM agents a
      LEFT JOIN prompt_registry pr ON pr.project_id = ? AND pr.agent_id = a.id
      LEFT JOIN prompt_versions pv ON pv.prompt_id = pr.id AND pv.version = pr.active_version
      WHERE a.is_builtin = 1 OR a.project_id = ?
    `).all(project, project) as Row[];
    return rows.map((row) => ({
      ...row,
      system_prompt: row.effective_system_prompt ?? row.system_prompt ?? "",
      model: row.effective_model ?? null,
    }));
  }

  private effectiveAgentRow(agentId: string, projectId: string): Row | null {
    return this.effectiveAgentRows(projectId).find((row) => row.id === agentId) ?? null;
  }

  private validateSpecialistTeamConfig(
    config: AgentRuntimeConfig,
    projectId: string,
    teamAgentId?: string,
  ): void {
    if (config.profile !== "specialist_team_v1") return;
    if (teamAgentId && config.specialistAgentIds.includes(teamAgentId)) {
      throw new Error("Команда не может включать саму себя");
    }
    const rows = new Map(this.effectiveAgentRows(projectId).map((row) => [String(row.id), row]));
    for (const specialistId of config.specialistAgentIds) {
      const specialist = rows.get(specialistId);
      if (!specialist || specialistId === "__agat_eval_judge__" || specialistId === "__agat_system__") {
        throw new Error(`Специалист ${specialistId} не найден в проекте`);
      }
      if (isBinding(specialist.model)) throw new Error("Специалистам требуется модель worker");
      const specialistConfig = normalizeAgentRuntimeConfig(
        parseJson<Record<string, unknown>>(specialist.runtime_config_json, {}),
      );
      if (specialistConfig.profile !== "tool_loop_v1") {
        throw new Error("Вложенные specialist teams запрещены");
      }
    }
    if (teamAgentId && this.usedAsSpecialist(rows.values(), teamAgentId)) {
      throw new Error("Агент уже используется как specialist и не может стать вложенной командой");
    }
  }

  private usedAsSpecialist(agents: Iterable<Row>, agentId: string): boolean {
    for (const candidate of agents) {
      if (String(candidate.id) === agentId) continue;
      const candidateConfig = normalizeAgentRuntimeConfig(
        parseJson<Record<string, unknown>>(candidate.runtime_config_json, {}),
      );
      if (candidateConfig.profile === "specialist_team_v1"
        && candidateConfig.specialistAgentIds.includes(agentId)) return true;
    }
    return false;
  }

  private captureAgentSnapshot(
    row: Record<string, unknown>,
    source: AgentExecutionSnapshot["source"],
    projectId: string,
    capturedAt = nowIso(),
    modelOverride?: string | null,
  ): AgentExecutionSnapshot {
    const runtimeConfig = normalizeAgentRuntimeConfig(
      parseJson<Record<string, unknown>>(row.runtime_config_json, {}),
    );
    const specialists = runtimeConfig.profile === "specialist_team_v1"
      ? (() => {
        const rows = new Map(this.effectiveAgentRows(projectId).map((candidate) => [String(candidate.id), candidate]));
        return runtimeConfig.specialistAgentIds.map((specialistId) => {
          const specialist = rows.get(specialistId);
          if (!specialist) throw new Error(`Специалист ${specialistId} не найден в проекте`);
          return specialistExecutionSnapshot(specialist);
        });
      })()
      : [];
    if (specialists.some(s => isBinding(s.model))) throw new Error("Специалистам требуется модель worker");
    const model = modelOverride === undefined ? row.model : modelOverride;
    if (isBinding(model)) {
      if (normalizeAgentRuntime(row.runtime) !== "single") throw new Error("Серверное подключение требует single");
      modelOverride = pinned(this.modelConnections.resolve(projectId, model));
    }
    return agentSnapshot(row, source, capturedAt, modelOverride, specialists);
  }

  private pinSubprocessVersions(processId: string, graph: ProcessGraph, projectId: string): ProcessGraph {
    const pinned = structuredClone(graph);
    for (const node of pinned.nodes) {
      if (node.type !== "subprocess") continue;
      const targetId = node.config.subprocessProcessId;
      if (!targetId) throw new Error(`Шаг ${node.name}: subprocess не выбран`);
      if (targetId === processId) throw new Error(`Шаг ${node.name}: процесс не может вызвать сам себя`);
      const target = this.db.prepare(`
        SELECT id, published_version FROM processes WHERE id = ? AND project_id = ?
      `).get(targetId, projectId) as Row | undefined;
      if (!target || Number(target.published_version) < 1) {
        throw new Error(`Шаг ${node.name}: subprocess не найден или не опубликован`);
      }
      const version = node.config.subprocessVersion ?? Number(target.published_version);
      const versionRow = this.db.prepare(`
        SELECT graph_json FROM process_versions WHERE process_id = ? AND version = ?
      `).get(targetId, version) as Row | undefined;
      if (!versionRow) throw new Error(`Шаг ${node.name}: версия subprocess ${version} не найдена`);
      if (parseJson<ProcessGraph>(versionRow.graph_json, { nodes: [], edges: [] }).dataPolicy) throw new Error("Защищённый процесс v1 запускается отдельно, без subprocess");
      node.config.subprocessVersion = version;
    }

    const visit = (candidateProcessId: string, candidateGraph: ProcessGraph, stack: string[], depth: number): void => {
      if (depth > 8) throw new Error("Глубина вложенности subprocess превышает 8");
      for (const node of candidateGraph.nodes) {
        if (node.type !== "subprocess" || !node.config.subprocessProcessId) continue;
        const targetId = node.config.subprocessProcessId;
        if (stack.includes(targetId)) {
          throw new Error(`Обнаружен цикл subprocess: ${[...stack, targetId].join(" → ")}`);
        }
        const target = this.db.prepare(`
          SELECT published_version FROM processes WHERE id = ? AND project_id = ?
        `).get(targetId, projectId) as Row | undefined;
        const version = node.config.subprocessVersion ?? Number(target?.published_version ?? 0);
        const row = this.db.prepare(`
          SELECT graph_json FROM process_versions WHERE process_id = ? AND version = ?
        `).get(targetId, version) as Row | undefined;
        if (!row) throw new Error(`Subprocess ${targetId} v${version} не найден`);
        visit(targetId, parseJson<ProcessGraph>(row.graph_json, { nodes: [], edges: [] }), [...stack, targetId], depth + 1);
      }
    };
    visit(processId, pinned, [processId], 0);
    return pinned;
  }

  private processDto(row: Row): Record<string, unknown> {
    const versions = this.db
      .prepare(`
        SELECT version, published_at
        FROM process_versions
        WHERE process_id = ?
        ORDER BY version DESC
      `)
      .all(String(row.id)) as Row[];
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      isTemplate: Number(row.is_template) === 1,
      status: row.status,
      draftGraph: parseJson<ProcessGraph>(row.draft_graph_json, { nodes: [], edges: [] }),
      draftRevision: processDraftRevision(row),
      publishedVersion: Number(row.published_version),
      hasUnpublishedChanges: Number(row.has_unpublished_changes) === 1,
      versions: versions.map((version) => ({
        version: Number(version.version),
        publishedAt: version.published_at,
      })),
      totalInstances: Number(row.total_instances ?? 0),
      activeInstances: Number(row.active_instances ?? 0),
      lastStartedAt: row.last_started_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      publishedAt: row.published_at,
    };
  }

  private processInstanceDto(row: Row): Record<string, unknown> {
    const graph = parseJson<ProcessGraph>(row.graph_json, { nodes: [], edges: [] });
    const currentNode = graph.nodes.find((node) => node.id === row.current_node_id) ?? null;
    const rawLoopCounts = parseJson<Record<string, unknown>>(row.loop_counts_json, {});
    const loopCounts = Object.fromEntries(
      Object.entries(rawLoopCounts)
        .filter(([, value]) => typeof value === "number" && Number.isInteger(value) && value >= 0)
        .map(([key, value]) => [key, Number(value)]),
    );
    const mostAdvancedLoop = Object.entries(loopCounts).sort((left, right) => right[1] - left[1])[0];
    const loopNode = mostAdvancedLoop
      ? graph.nodes.find((node) => node.id === mostAdvancedLoop[0] && node.type === "loop")
      : null;
    const activeNodeIds = [...new Set((this.db.prepare(`
      SELECT current_node_id FROM process_tokens
      WHERE instance_id = ? AND status IN ('active', 'forked', 'waiting_join') AND current_node_id IS NOT NULL
      ORDER BY created_at
    `).all(String(row.id)) as Row[]).map((token) => String(token.current_node_id)))];
    const pendingSignals = (this.db.prepare(`
      SELECT signal_name, correlation_key, expires_at FROM process_signal_waits
      WHERE instance_id = ? AND status = 'waiting' ORDER BY created_at
    `).all(String(row.id)) as Row[]).map((signal) => ({
      name: signal.signal_name,
      correlationKey: signal.correlation_key,
      expiresAt: signal.expires_at,
    }));
    const compensations = (this.db.prepare(`
      SELECT source_node_id, sequence, status, error FROM process_compensations
      WHERE instance_id = ? ORDER BY sequence DESC
    `).all(String(row.id)) as Row[]).map((compensation) => ({
      processNodeId: compensation.source_node_id,
      sequence: Number(compensation.sequence),
      status: compensation.status,
      error: compensation.error,
    }));
    const embeddedSubprocesses = (this.db.prepare(`
      SELECT child.id, child.process_id, child.process_version, child.status,
             child.runtime, psl.status AS link_status, psl.created_at, psl.completed_at
      FROM process_subprocess_links psl
      JOIN process_instances child ON child.id = psl.child_instance_id
      WHERE psl.parent_instance_id = ?
      ORDER BY psl.created_at, child.id
    `).all(String(row.id)) as Row[]).map((child) => ({
      id: child.id,
      processId: child.process_id,
      processVersion: Number(child.process_version),
      status: child.status,
      runtime: child.runtime,
      linkStatus: child.link_status,
      createdAt: child.created_at,
      completedAt: child.completed_at,
    }));
    return {
      id: row.id,
      processId: row.process_id,
      processName: row.process_name,
      processVersion: Number(row.process_version),
      runId: row.run_id,
      runName: row.run_name,
      input: row.run_input,
      status: row.status,
      currentNode: currentNode ? {
        id: currentNode.id,
        type: currentNode.type,
        name: currentNode.name,
      } : null,
      activeNodes: activeNodeIds.flatMap((nodeId) => {
        const node = graph.nodes.find((candidate) => candidate.id === nodeId);
        return node ? [{ id: node.id, type: node.type, name: node.name }] : [];
      }),
      pendingSignals,
      compensations,
      embeddedSubprocesses,
      loopCounts,
      currentIteration: mostAdvancedLoop?.[1] ?? 0,
      maxIterations: loopNode?.config.maxIterations ?? null,
      transitionCount: Number(row.transition_count),
      error: row.error,
      runtime: row.runtime === "temporal" ? "temporal" : row.runtime === "embedded" ? "embedded" : "database",
      workflowId: typeof row.workflow_id === "string" ? row.workflow_id : null,
      replayOfInstanceId: typeof row.replay_of_instance_id === "string" ? row.replay_of_instance_id : null,
      replayMode: row.replay_mode === "safe" ? "safe" : "live",
      compensationError: typeof row.compensation_error === "string" ? row.compensation_error : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
    };
  }

  private safeReplayNodeOutput(
    instance: Row,
    currentRunId: string,
    processNodeId: string,
  ): { output: string; sourceStageId: string } | null {
    if (instance.replay_mode !== "safe" || typeof instance.replay_of_instance_id !== "string") return null;
    const source = this.db.prepare(`SELECT run_id FROM process_instances WHERE id = ?`)
      .get(instance.replay_of_instance_id) as Row | undefined;
    if (!source) throw new Error("Исходный экземпляр safe replay не найден");
    const visit = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM stages WHERE run_id = ? AND process_node_id = ?
    `).get(currentRunId, processNodeId) as Row).count);
    const stage = this.db.prepare(`
      SELECT id, output FROM stages
      WHERE run_id = ? AND process_node_id = ? AND status = 'completed'
      ORDER BY position ASC LIMIT 1 OFFSET ?
    `).get(String(source.run_id), processNodeId, visit) as Row | undefined;
    if (!stage || typeof stage.output !== "string") {
      throw new Error(`Safe replay не нашёл записанный результат side effect ${processNodeId}, visit ${visit + 1}`);
    }
    return { output: stage.output, sourceStageId: String(stage.id) };
  }

  private advanceProcessInstance(instanceId: string, initialNodeId: string, lastOutput: string | null): boolean {
    const existing = this.db.prepare(`
      SELECT id FROM process_tokens
      WHERE instance_id = ? AND parent_token_id IS NULL
      ORDER BY created_at LIMIT 1
    `).get(instanceId) as Row | undefined;
    const tokenId = existing ? String(existing.id) : randomUUID();
    if (!existing) {
      const timestamp = nowIso();
      this.db.prepare(`
        INSERT INTO process_tokens(
          id, instance_id, parent_token_id, fork_node_id, branch_edge_id,
          current_node_id, last_output, status, created_at, updated_at
        ) VALUES (?, ?, NULL, NULL, NULL, ?, ?, 'active', ?, ?)
      `).run(tokenId, instanceId, initialNodeId, lastOutput, timestamp, timestamp);
    }
    return this.advanceProcessToken(instanceId, tokenId, initialNodeId, lastOutput);
  }

  private processSanitizationState(runId: string): { sanitizedInput: string } | null {
    const stage = this.db.prepare(`SELECT activity_json FROM stages
      WHERE run_id = ? AND stage_kind = 'data_sanitization' AND status = 'completed'
      ORDER BY position DESC LIMIT 1`).get(runId) as Row | undefined;
    if (!stage) return null;
    const activity = parseJson<{ sanitizedInput?: unknown }>(stage.activity_json, {});
    // Missing metadata must never restore the original input on recovery.
    return { sanitizedInput: typeof activity.sanitizedInput === "string" ? activity.sanitizedInput : "" };
  }

  private preparedProcessFiles(instance: Row): PreparedSanitizationFiles | undefined {
    if (!instance.has_prepared_files) return undefined;
    // Base64 can exceed the PostgreSQL response budget even for one file.
    // substr counts Unicode characters, not UTF-16 code units. Leave headroom
    // for UTF-8 and JSON escaping when the bridge encodes the selected text.
    const characters = this.db instanceof PostgresDatabaseSync
      ? Math.floor(this.db.responseBytes / 8) : 4 * 1024 * 1024;
    const read = this.db.prepare("SELECT substr(sanitization_files_json, ?, ?) AS part FROM process_instances WHERE id = ?");
    const pieces: string[] = [];
    for (let start = 1; ; start += characters) {
      const part = read.get(start, characters, String(instance.id))?.part;
      if (typeof part !== "string") throw new Error("Подготовленные файлы процесса недоступны");
      pieces.push(part);
      if (part.length < characters) break;
    }
    const files = JSON.parse(pieces.join("")) as PreparedSanitizationFiles;
    if (!files?.artifact?.contentBase64) throw new Error("Подготовленные файлы процесса повреждены");
    return files;
  }

  // A rolling upgrade can leave requests queued, leased or waiting for a decision.
  // Old coordinators also accepted duplicate keys in structured answers. Only
  // completed contract steps are JSON here. Ordinary drafts must stay text.
  private storedContractFailure(runId: string, graph: ProcessGraph, input: string): string | null {
    const contract = graph.nodes.find(node => node.type === "start")?.config.inputContract;
    if (contract !== undefined) {
      try { validateBusinessReportInput(input, contract); }
      catch (error) {
        const reason = error instanceof BusinessInputValidationError ? error.message : "Контракт входных данных: validator_unavailable";
        return reason + ". Проверьте запрос и создайте новый запуск.";
      }
    }
    const nodes = graph.nodes.filter(node => node.config.outputContract).map(node => node.id);
    if (!nodes.length) return null;
    // Positions are unique within a run. Fetch only one bounded report at a time
    // so an otherwise valid chain cannot exceed the PostgreSQL response budget.
    const next = this.db.prepare(`
      SELECT position, CASE WHEN status = 'completed' THEN output END AS output, status
      FROM stages WHERE run_id = ? AND position > ? AND stage_kind = 'agent'
        AND (status = 'completed' OR (status = 'failed' AND output IS NOT NULL))
        AND process_node_id IN (${nodes.map(() => "?").join(",")})
      ORDER BY position LIMIT 1
    `);
    let after = -1;
    for (;;) {
      const row = next.get(runId, after, ...nodes) as Row | undefined;
      if (!row) return null;
      // A failed contract step can still have an outstanding HTTP compensation.
      if (row.status === "failed") return "Проверка бизнес-результата не пройдена.";
      try { parseStrictJsonText(typeof row.output === "string" ? row.output : ""); }
      catch { return "Контракт бизнес-результата: invalid_json. Проверьте ответ и создайте новый запуск."; }
      after = Number(row.position);
    }
  }

  private advanceProcessToken(
    instanceId: string,
    tokenId: string,
    initialNodeId: string,
    lastOutput: string | null,
  ): boolean {
    const instance = this.db.prepare(`
      SELECT id, run_id, status, graph_json, loop_counts_json, transition_count, replay_mode, replay_of_instance_id,
             sanitization_files_json IS NOT NULL AS has_prepared_files
      FROM process_instances WHERE id = ?
    `).get(instanceId) as Row | undefined;
    if (!instance) throw new Error("Экземпляр процесса не найден");
    const token = this.db.prepare("SELECT * FROM process_tokens WHERE id = ? AND instance_id = ?")
      .get(tokenId, instanceId) as Row | undefined;
    if (!token) throw new Error("Execution token процесса не найден");
    // An earlier parallel branch can stop this instance and cancel the siblings
    // that the fork has already enumerated. Never reactivate one of those tokens.
    if (token.status !== "active" || ["failed", "cancelled", "completed", "compensating"].includes(String(instance.status))) return false;
    const graph = parseJson<ProcessGraph>(instance.graph_json, { nodes: [], edges: [] });
    const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
    const loopCounts = parseJson<Record<string, number>>(instance.loop_counts_json, {});
    const runId = String(instance.run_id);
    const run = this.db.prepare("SELECT input, artifact_path, result_destination FROM runs WHERE id = ?").get(runId) as Row;
    const problem = this.storedContractFailure(runId, graph, String(run.input));
    if (problem) {
      this.failProcessInstance(instanceId, runId, problem);
      return false;
    }
    const expressionContext = () => ({
      input: this.processSanitizationState(runId)?.sanitizedInput ?? String(run.input),
      lastOutput,
      loopCounts,
    });
    let currentNodeId = initialNodeId;
    let transitionCount = Number(instance.transition_count);
    while (true) {
      transitionCount += 1;
      if (transitionCount > 1_000) {
        this.failProcessInstance(instanceId, runId, "Превышен общий лимит переходов процесса (1000)");
        return false;
      }
      const node = nodesById.get(currentNodeId);
      if (!node) {
        this.failProcessInstance(instanceId, runId, `Шаг ${currentNodeId} не найден в снимке процесса`);
        return false;
      }

      this.db
        .prepare(`
          UPDATE process_instances
          SET current_node_id = ?, last_output = ?, loop_counts_json = ?,
              transition_count = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(node.id, lastOutput, JSON.stringify(loopCounts), transitionCount, nowIso(), instanceId);
      this.db.prepare(`
        UPDATE process_tokens SET current_node_id = ?, last_output = ?, status = 'active', updated_at = ? WHERE id = ?
      `).run(node.id, lastOutput, nowIso(), tokenId);
      this.addEvent(runId, null, null, "debug", "process.node.entered", `Переход к шагу «${node.name}»`, {
        processInstanceId: instanceId,
        processNodeId: node.id,
        processNodeType: node.type,
        transitionCount,
      });

      if (node.type === "agent" || node.type === "data_classification") {
        // A null stage input means "use the run input" and is part of the
        // trace contract. Only materialize a fallback after sanitization.
        const stageInput = lastOutput ?? this.processSanitizationState(runId)?.sanitizedInput ?? null;
        this.queueProcessAgent(instanceId, tokenId, runId, node, stageInput, loopCounts, transitionCount);
        return false;
      }
      if (node.type === "data_sanitization") {
        try {
          const files = this.preparedProcessFiles(instance);
          if (files && (files.nodeId !== node.id || files.inputSha256 !== fileInputSha256(String(run.input)) || files.settingsSha256 !== fileSettingsSha256(node.config.sanitization))) {
            throw new SanitizationInputError("Подготовленные файлы не соответствуют шагу санитизации");
          }
          const result = files ?? sanitizeProcessData(node.config.sanitization, expressionContext().input, lastOutput);
          this.recordInternalStage(runId, tokenId, node, "data_sanitization", null, result.output, undefined,
            { sanitizedInput: result.sanitizedInput, sanitization: files ? { ...result.report, fileCount: files.artifact.fileCount,
              outputName: files.artifact.name, outputMediaType: files.artifact.mediaType } : result.report });
          lastOutput = result.output;
        } catch (error) {
          const message = error instanceof SanitizationInputError ? error.message : "Не удалось выполнить санитизацию данных";
          this.recordInternalStage(runId, tokenId, node, "data_sanitization", null, "", message);
          this.failProcessInstance(instanceId, runId, message);
          return false;
        }
      }
      if (node.type === "http") {
        const replay = this.safeReplayNodeOutput(instance, runId, node.id);
        if (replay) {
          this.recordInternalStage(runId, tokenId, node, "http", lastOutput, replay.output);
          lastOutput = replay.output;
          this.addEvent(runId, null, null, "info", "process.replay.side_effect_reused", `Replay переиспользовал результат «${node.name}»`, {
            processInstanceId: instanceId,
            processNodeId: node.id,
            sourceStageId: replay.sourceStageId,
          });
        } else {
          this.queueProcessHttp(instanceId, tokenId, runId, node, lastOutput, loopCounts, transitionCount, expressionContext());
          return false;
        }
      }
      if (node.type === "wait") {
        this.queueProcessWait(instanceId, tokenId, runId, node, lastOutput, loopCounts, transitionCount);
        return false;
      }
      if (node.type === "approval") {
        this.queueProcessApproval(instanceId, tokenId, runId, node, lastOutput, loopCounts, transitionCount);
        return false;
      }
      if (node.type === "signal") {
        this.queueProcessSignal(instanceId, tokenId, runId, node, lastOutput, loopCounts, transitionCount, expressionContext());
        return false;
      }
      if (node.type === "subprocess") {
        const replay = this.safeReplayNodeOutput(instance, runId, node.id);
        if (replay) {
          this.recordInternalStage(runId, tokenId, node, "subprocess", lastOutput, replay.output);
          lastOutput = replay.output;
          this.addEvent(runId, null, null, "info", "process.replay.side_effect_reused", `Replay переиспользовал subprocess «${node.name}»`, {
            processInstanceId: instanceId,
            processNodeId: node.id,
            sourceStageId: replay.sourceStageId,
          });
        } else {
          this.queueProcessSubprocess(instanceId, tokenId, runId, node, lastOutput, loopCounts, transitionCount, expressionContext());
          return false;
        }
      }
      if (node.type === "transform") {
        const output = renderProcessTemplate(node.config.template ?? "", expressionContext());
        this.recordInternalStage(runId, tokenId, node, "transform", lastOutput, output);
        lastOutput = output;
        this.addEvent(runId, null, null, "info", "process.transform.completed", `Преобразование «${node.name}» выполнено`, {
          processInstanceId: instanceId,
          processNodeId: node.id,
          outputCharacters: output.length,
        });
      }
      if (node.type === "artifact") {
        const files = this.preparedProcessFiles(instance);
        if (files) {
          if (!this.processSanitizationState(runId) || lastOutput !== files.output) throw new Error("Нельзя сохранить файлы без проверенного очищенного результата");
          const stage = this.recordInternalStage(runId, tokenId, node, "artifact", lastOutput, lastOutput ?? "");
          const position = String(Number(stage.position) + 1).padStart(2, "0");
          this.persistArtifact(stage, files.artifact.name, files.artifact.fileCount > 1 ? "sanitized_archive" : "sanitized_file", files.artifact.mediaType,
            Buffer.from(files.artifact.contentBase64, "base64"), path.posix.join("artifacts", `${position}-${files.artifact.name}`));
          this.addEvent(runId, String(stage.id), null, "info", "process.files.completed", "Очищенные файлы сохранены в исходных форматах", { fileCount: files.artifact.fileCount, name: files.artifact.name });
        } else {
          const name = safeArtifactName(renderProcessTemplate(node.config.artifactName ?? "artifact.txt", expressionContext()));
          let content = renderProcessTemplate(node.config.artifactContent ?? "", expressionContext());
          let renderingMetadata: Record<string, unknown> | null = null;
          if (node.config.reportFormat) {
            try {
              normalizeBusinessReportFormat(node.config.reportFormat);
              const projectId = String((this.db.prepare("SELECT project_id FROM runs WHERE id = ?").get(runId) as Row).project_id);
              const { sources, context } = this.businessOutputContext(runId, projectId);
              const rendered = renderValidatedBusinessReport(content, sources, context);
              content = rendered.content;
              renderingMetadata = rendered.receipt;
              this.addEvent(runId, null, null, "info", "business.report.rendered", "Подготовлен Markdown из проверенного JSON", rendered.receipt);
            } catch (error) {
              const known = error instanceof BusinessReportRenderingError;
              this.addEvent(runId, null, null, "warn", "business.report.rejected", "Сохранение отчёта остановлено проверкой", {
                format: node.config.reportFormat, code: known ? error.code : "renderer_unavailable", reasons: known ? error.reasons : [],
              });
              const reason = known && error.reasons[0];
              const guidance = reason && reportEvidenceErrors[reason];
              this.failProcessInstance(instanceId, runId, guidance || (known ? error.message
                : "Не удалось проверить и сохранить бизнес-отчёт. Проверьте доступность валидатора и источников."));
              return false;
            }
          }
          const mediaType = node.config.artifactMediaType && /^[\w.+-]+\/[\w.+-]+(?:;\s*charset=[\w-]+)?$/i.test(node.config.artifactMediaType)
            ? node.config.artifactMediaType
            : "text/plain; charset=utf-8";
          const stage = this.recordInternalStage(runId, tokenId, node, "artifact", lastOutput, node.config.reportFormat ? content : lastOutput ?? "");
          const position = String(Number(stage.position) + 1).padStart(2, "0");
          this.persistArtifact(stage, name, "process_artifact", mediaType, content, path.posix.join("artifacts", `${position}-${name}`), renderingMetadata);
          this.addEvent(runId, String(stage.id), null, "info", "process.artifact.completed", `Артефакт «${name}» сохранён`, {
            processInstanceId: instanceId,
            processNodeId: node.id,
            sizeBytes: Buffer.byteLength(content, "utf8"),
          });
        }
      }
      if (node.type === "parallel_fork") {
        const branches = outgoingEdges(graph, node.id);
        const join = graph.nodes.find((candidate) =>
          candidate.type === "parallel_join" && candidate.config.forkId === node.id
        );
        if (!join || branches.length < 2) {
          this.failProcessInstance(instanceId, runId, `Fork «${node.name}» не имеет корректного парного join`);
          return false;
        }
        const timestamp = nowIso();
        this.db.prepare(`UPDATE process_tokens SET status = 'forked', updated_at = ? WHERE id = ?`)
          .run(timestamp, tokenId);
        const children = branches.map((edge) => ({ edge, tokenId: randomUUID() }));
        const insertToken = this.db.prepare(`
          INSERT INTO process_tokens(
            id, instance_id, parent_token_id, fork_node_id, branch_edge_id,
            current_node_id, last_output, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `);
        for (const child of children) {
          insertToken.run(
            child.tokenId,
            instanceId,
            tokenId,
            node.id,
            child.edge.id,
            child.edge.target,
            lastOutput,
            timestamp,
            timestamp,
          );
        }
        this.addEvent(runId, null, null, "info", "process.parallel.forked", `Fork «${node.name}» запустил ${children.length} ветки`, {
          processInstanceId: instanceId,
          processNodeId: node.id,
          joinNodeId: join.id,
          tokenId,
          branches: children.map((child) => ({ edgeId: child.edge.id, tokenId: child.tokenId, target: child.edge.target })),
        });
        let completed = false;
        for (const child of children) {
          completed = this.advanceProcessToken(instanceId, child.tokenId, child.edge.target, lastOutput) || completed;
        }
        this.syncProcessAggregateStatus(instanceId);
        return completed;
      }
      if (node.type === "parallel_join") {
        const currentToken = this.db.prepare(`SELECT * FROM process_tokens WHERE id = ?`).get(tokenId) as Row;
        const forkId = String(currentToken.fork_node_id ?? "");
        const parentTokenId = typeof currentToken.parent_token_id === "string" ? currentToken.parent_token_id : "";
        if (!forkId || !parentTokenId || forkId !== node.config.forkId) {
          this.failProcessInstance(instanceId, runId, `Join «${node.name}» получил ветку от другого fork`);
          return false;
        }
        const timestamp = nowIso();
        this.db.prepare(`
          INSERT INTO process_join_arrivals(
            instance_id, join_node_id, token_id, fork_node_id, branch_edge_id, output, arrived_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(instance_id, join_node_id, token_id) DO NOTHING
        `).run(instanceId, node.id, tokenId, forkId, String(currentToken.branch_edge_id), lastOutput, timestamp);
        this.db.prepare(`UPDATE process_tokens SET status = 'waiting_join', current_node_id = ?, last_output = ?, updated_at = ? WHERE id = ?`)
          .run(node.id, lastOutput, timestamp, tokenId);
        const expectedEdges = outgoingEdges(graph, forkId);
        const arrivals = this.db.prepare(`
          SELECT pja.* FROM process_join_arrivals pja
          JOIN process_tokens pt ON pt.id = pja.token_id
          WHERE pja.instance_id = ? AND pja.join_node_id = ? AND pja.fork_node_id = ?
            AND pt.parent_token_id = ? AND pt.status = 'waiting_join'
        `).all(instanceId, node.id, forkId, parentTokenId) as Row[];
        this.addEvent(runId, null, null, "info", "process.parallel.arrived", `Ветка достигла join «${node.name}»`, {
          processInstanceId: instanceId,
          processNodeId: node.id,
          forkNodeId: forkId,
          tokenId,
          arrived: arrivals.length,
          expected: expectedEdges.length,
        });
        if (arrivals.length < expectedEdges.length) {
          this.syncProcessAggregateStatus(instanceId);
          return false;
        }
        const arrivalsByEdge = new Map(arrivals.map((arrival) => [String(arrival.branch_edge_id), arrival]));
        const mergedOutput = JSON.stringify(expectedEdges.map((edge) => ({
          branch: edge.id,
          output: String(arrivalsByEdge.get(edge.id)?.output ?? "").slice(0, 100_000),
        })));
        this.db.prepare(`
          UPDATE process_tokens SET status = 'merged', updated_at = ?
          WHERE instance_id = ? AND parent_token_id = ? AND fork_node_id = ?
        `).run(timestamp, instanceId, parentTokenId, forkId);
        this.db.prepare(`
          UPDATE process_tokens
          SET status = 'active', current_node_id = ?, last_output = ?, updated_at = ?
          WHERE id = ?
        `).run(node.id, mergedOutput, timestamp, parentTokenId);
        this.db.prepare(`UPDATE process_instances SET last_output = ?, updated_at = ? WHERE id = ?`)
          .run(mergedOutput, timestamp, instanceId);
        this.addEvent(runId, null, null, "info", "process.parallel.joined", `Join «${node.name}» объединил ${arrivals.length} ветки`, {
          processInstanceId: instanceId,
          processNodeId: node.id,
          forkNodeId: forkId,
          parentTokenId,
          outputs: arrivals.length,
        });
        const next = outgoingEdge(graph, node.id, "default");
        if (!next) {
          this.failProcessInstance(instanceId, runId, `После join «${node.name}» отсутствует переход`);
          return false;
        }
        return this.advanceProcessToken(instanceId, parentTokenId, next.target, mergedOutput);
      }
      if (node.type === "end") {
        const timestamp = nowIso();
        this.db.prepare(`UPDATE process_tokens SET status = 'completed', current_node_id = ?, last_output = ?, updated_at = ? WHERE id = ?`)
          .run(node.id, lastOutput, timestamp, tokenId);
        const otherActive = Number((this.db.prepare(`
          SELECT COUNT(*) AS count FROM process_tokens
          WHERE instance_id = ? AND id <> ? AND status IN ('active', 'forked', 'waiting_join')
        `).get(instanceId, tokenId) as Row).count);
        if (otherActive > 0) {
          this.syncProcessAggregateStatus(instanceId);
          return false;
        }
        this.db
          .prepare(`
            UPDATE process_instances
            SET status = 'completed', current_node_id = ?, last_output = ?,
                loop_counts_json = ?, transition_count = ?, completed_at = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(node.id, lastOutput, JSON.stringify(loopCounts), transitionCount, timestamp, timestamp, instanceId);
        this.db
          .prepare("UPDATE runs SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?")
          .run(timestamp, timestamp, runId);
        if (normalizeResultDestination(run.result_destination) === "artifacts") {
          const finalStage = this.db.prepare(`SELECT s.*, r.artifact_path FROM stages s JOIN runs r ON r.id = s.run_id
            WHERE s.run_id = ? AND s.status = 'completed' ORDER BY s.position DESC LIMIT 1`).get(runId) as Row | undefined;
          if (finalStage) this.persistFinalResultArtifact(finalStage, lastOutput ?? "");
        }
        this.addEvent(runId, null, null, "info", "process.instance.completed", "Процесс завершён", {
          processInstanceId: instanceId,
          processNodeId: node.id,
          loopCounts,
        });
        this.addEvent(runId, null, null, "info", "run.completed", "Цепочка процесса завершена", null);
        this.db.prepare(`
          UPDATE process_compensations SET status = 'skipped', completed_at = ?
          WHERE instance_id = ? AND status = 'armed'
        `).run(timestamp, instanceId);
        this.telemetry.endRun(runId, { status: "completed" });
        this.completeParentSubprocess(instanceId);
        return true;
      }

      let branch: "default" | "true" | "false" | "repeat" | "exit" = "default";
      if (node.type === "condition") {
        const result = evaluateProcessCondition(node.config.condition!, lastOutput);
        branch = result ? "true" : "false";
        this.addEvent(runId, null, null, "info", "process.condition.evaluated", `Условие «${node.name}»: ${result ? "да" : "нет"}`, {
          processInstanceId: instanceId,
          processNodeId: node.id,
          branch,
          operator: node.config.condition!.operator,
        });
      }
      if (node.type === "loop") {
        const conditionMatched = evaluateProcessCondition(node.config.condition!, lastOutput);
        const previousCount = Number(loopCounts[node.id] ?? 0);
        const maxIterations = node.config.maxIterations ?? 3;
        const shouldRepeat = conditionMatched && previousCount < maxIterations;
        if (shouldRepeat) loopCounts[node.id] = previousCount + 1;
        branch = shouldRepeat ? "repeat" : "exit";
        this.addEvent(runId, null, null, "info", "process.loop.evaluated", shouldRepeat
          ? `Цикл «${node.name}»: итерация ${previousCount + 1} из ${maxIterations}`
          : `Цикл «${node.name}»: выход`, {
          processInstanceId: instanceId,
          processNodeId: node.id,
          branch,
          iteration: Number(loopCounts[node.id] ?? 0),
          maxIterations,
          conditionMatched,
          limitReached: conditionMatched && previousCount >= maxIterations,
        });
      }

      const edge = outgoingEdge(graph, node.id, branch);
      if (!edge) {
        this.failProcessInstance(instanceId, runId, `Для ветки ${branch} шага «${node.name}» отсутствует переход`);
        return false;
      }
      this.addEvent(runId, null, null, "debug", "process.transition", `${node.name} → ${nodesById.get(edge.target)?.name ?? edge.target}`, {
        processInstanceId: instanceId,
        sourceProcessNodeId: node.id,
        targetProcessNodeId: edge.target,
        branch,
      });
      currentNodeId = edge.target;
    }
  }

  private queueProcessAgent(
    instanceId: string,
    tokenId: string,
    runId: string,
    node: ProcessGraphNode,
    lastOutput: string | null,
    loopCounts: Record<string, number>,
    transitionCount: number,
  ): void {
    const agentId = node.config.agentId;
    const projectId = String((this.db.prepare("SELECT project_id FROM runs WHERE id = ?").get(runId) as Row).project_id);
    if (!agentId || !this.knownAgentIds(projectId).has(agentId)) {
      this.failProcessInstance(instanceId, runId, `Агент шага «${node.name}» не найден`);
      return;
    }
    const agentRow = this.effectiveAgentRow(agentId, projectId) ?? undefined;
    if (!agentRow) {
      this.failProcessInstance(instanceId, runId, `Агент шага «${node.name}» не найден`);
      return;
    }
    const position = Number(
      (this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM stages WHERE run_id = ?").get(runId) as Row)
        .position,
    );
    const timestamp = nowIso();
    const requiresApproval = node.config.approvalRequired === true;
    const status = requiresApproval ? "waiting_approval" : "queued";
    const stageId = randomUUID();
    const protectedRun = this.dataPolicies.get(runId);
    const effectiveAgent = processAgentForNode(agentRow, node);
    let snapshot: AgentExecutionSnapshot;
    try {
      snapshot = node.type === "agent" && protectedRun ? protectedRun.target
        : this.captureAgentSnapshot(effectiveAgent, "process_queue", projectId, timestamp);
    } catch (error) {
      // A disabled model at the NEXT step must not roll back the previous
      // worker's completed output and schedule its side effects a second time.
      if (!isBinding(effectiveAgent.model) || !(error instanceof Error) || "code" in error) throw error;
      this.failProcessInstance(instanceId, runId, `Подключение модели шага «${node.name}» недоступно. Проверьте версию и доступ.`);
      return;
    }
    if (isBinding(snapshot.model) && (protectedRun || node.config.outputContract)) {
      this.failProcessInstance(instanceId, runId, protectedRun
        ? "Серверное подключение несовместимо с sensitive-v1" : SERVER_REPORT_CONSTRAINT);
      return;
    }
    this.db
      .prepare(`
        INSERT INTO stages(
          id, run_id, agent_id, position, status, requires_approval,
          process_node_id, process_token_id, stage_kind, stage_input, agent_snapshot_json, activity_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, ?, ?)
      `)
      .run(
        stageId,
        runId,
        agentId,
        position,
        status,
        requiresApproval ? 1 : 0,
        node.id,
        tokenId,
        lastOutput,
        JSON.stringify(snapshot),
        JSON.stringify({
          ...(protectedRun ? { dataPhase: node.type === "data_classification" ? "classify" : "answer" } : {}),
          ...(requiresApproval && node.config.approvalForm ? { form: node.config.approvalForm } : {}),
          ...(node.config.outputContract ? { businessOutputContract: businessOutputContractDescriptor(node.config.outputContract) } : {}),
          ...this.replayDecisionShadow(instanceId, runId, node, stageId, lastOutput),
        }),
        timestamp,
        timestamp,
      );
    this.db
      .prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?")
      .run(status === "queued" ? "queued" : "waiting_approval", timestamp, runId);
    this.db
      .prepare(`
        UPDATE process_instances
        SET status = ?, current_node_id = ?, last_output = ?, loop_counts_json = ?,
            transition_count = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(status, node.id, lastOutput, JSON.stringify(loopCounts), transitionCount, timestamp, instanceId);
    this.addEvent(runId, stageId, null, "info", "process.agent.queued", `Шаг «${node.name}» добавлен в очередь`, {
      processInstanceId: instanceId,
      processNodeId: node.id,
      agentId,
      position,
    });
    if (requiresApproval) {
      this.addEvent(runId, stageId, null, "warn", "approval.requested", `Шаг «${node.name}» ожидает подтверждения`, {
        processInstanceId: instanceId,
        processNodeId: node.id,
        position,
      });
    }
  }

  private nextStagePosition(runId: string): number {
    return Number(
      (this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM stages WHERE run_id = ?").get(runId) as Row)
        .position,
    );
  }

  private recordInternalStage(
    runId: string,
    tokenId: string,
    node: ProcessGraphNode,
    kind: "transform" | "artifact" | "http" | "subprocess" | "data_sanitization",
    input: string | null,
    output: string,
    failure?: string,
    activity?: Record<string, unknown>,
  ): Row {
    const position = this.nextStagePosition(runId);
    const timestamp = nowIso();
    const stageId = randomUUID();
    this.db.prepare(`
      INSERT INTO stages(
        id, run_id, agent_id, position, status, output, requires_approval,
        process_node_id, process_token_id, stage_kind, stage_input, created_at, updated_at, started_at, completed_at, activity_json
      ) VALUES (?, ?, '__agat_system__', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(stageId, runId, position, failure ? "failed" : "completed", output, node.id, tokenId, kind, input,
      timestamp, timestamp, timestamp, timestamp, failure ? JSON.stringify({ error: failure }) : activity ? JSON.stringify(activity) : null);
    this.addEvent(runId, stageId, null, failure ? "error" : "info", failure ? "stage.failed" : "stage.completed", `Шаг «${node.name}»: ${failure ? "ошибка" : "завершён"}`, {
      kind: "output",
      processNodeId: node.id,
      stageKind: kind,
      outputCharacters: output.length,
      ...(failure ? { error: failure } : {}),
      ...(activity?.sanitization ? { sanitization: activity.sanitization } : {}),
    });
    return {
      id: stageId,
      run_id: runId,
      position,
      artifact_path: (this.db.prepare("SELECT artifact_path FROM runs WHERE id = ?").get(runId) as Row).artifact_path ?? "",
    };
  }

  private queueProcessHttp(
    instanceId: string,
    tokenId: string,
    runId: string,
    node: ProcessGraphNode,
    lastOutput: string | null,
    loopCounts: Record<string, number>,
    transitionCount: number,
    context: { input: string; lastOutput: string | null; loopCounts: Record<string, number> },
  ): void {
    const projectId = String((this.db.prepare("SELECT project_id FROM runs WHERE id = ?").get(runId) as Row).project_id);
    if (node.config.credentialId) {
      try {
        if (!this.httpCredentialData(node.config.credentialId, projectId)) {
          this.failProcessInstance(instanceId, runId, `Credentials шага «${node.name}» не найдены`);
          return;
        }
      } catch (error) {
        this.failProcessInstance(instanceId, runId, error instanceof Error ? error.message : `Credentials шага «${node.name}» недоступны`);
        return;
      }
    }
    if (node.config.compensation?.credentialId) {
      try {
        if (!this.httpCredentialData(node.config.compensation.credentialId, projectId)) {
          this.failProcessInstance(instanceId, runId, `Compensation credentials шага «${node.name}» не найдены`);
          return;
        }
      } catch (error) {
        this.failProcessInstance(instanceId, runId, error instanceof Error ? error.message : `Compensation credentials шага «${node.name}» недоступны`);
        return;
      }
    }
    const position = this.nextStagePosition(runId);
    const visit = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM stages WHERE run_id = ? AND process_node_id = ?
    `).get(runId, node.id) as Row).count) + 1;
    const idempotencyKey = `agat-${createHash("sha256").update(`${instanceId}:${node.id}:${visit}`).digest("hex")}`;
    const headers = Object.fromEntries(Object.entries(node.config.headers ?? {}).map(([name, value]) => [
      name,
      renderProcessTemplate(value, context),
    ]));
    if ((node.config.method ?? "GET") !== "GET") {
      headers[node.config.idempotencyHeader ?? "Idempotency-Key"] = idempotencyKey;
    }
    const activity = {
      credentialId: node.config.credentialId ?? "",
      idempotencyHeader: (node.config.method ?? "GET") === "GET"
        ? ""
        : node.config.idempotencyHeader ?? "Idempotency-Key",
      request: {
        method: node.config.method ?? "GET",
        url: renderProcessTemplate(node.config.url ?? "", context),
        headers,
        body: ["GET", "DELETE"].includes(node.config.method ?? "GET")
          ? null
          : renderProcessTemplate(node.config.body ?? "", context),
        timeoutSeconds: node.config.timeoutSeconds ?? 30,
      },
    };
    const timestamp = nowIso();
    const stageId = randomUUID();
    this.db.prepare(`
      INSERT INTO stages(
        id, run_id, agent_id, position, status, requires_approval, process_node_id,
        process_token_id, stage_kind, stage_input, activity_json, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, '__agat_system__', ?, 'queued', 0, ?, ?, 'http', ?, ?, ?, ?, ?)
    `).run(stageId, runId, position, node.id, tokenId, lastOutput, JSON.stringify(activity), idempotencyKey, timestamp, timestamp);
    this.setProcessWaitingState(instanceId, runId, "queued", node.id, lastOutput, loopCounts, transitionCount, timestamp);
    this.addEvent(runId, stageId, null, "info", "process.http.queued", `HTTP-шаг «${node.name}» добавлен в очередь`, {
      processInstanceId: instanceId,
      processNodeId: node.id,
      method: activity.request.method,
      urlHost: this.safeUrlHost(activity.request.url),
    });
  }

  private armProcessCompensation(
    instance: Row,
    stage: Row,
    node: ProcessGraphNode,
    output: string,
  ): void {
    const compensation = node.config.compensation;
    if (!compensation) return;
    const run = this.db.prepare("SELECT input FROM runs WHERE id = ?").get(String(stage.run_id)) as Row;
    const context = {
      input: this.processSanitizationState(String(stage.run_id))?.sanitizedInput ?? String(run.input),
      lastOutput: output,
      loopCounts: parseJson<Record<string, number>>(instance.loop_counts_json, {}),
    };
    const sourceKey = typeof stage.idempotency_key === "string" && stage.idempotency_key
      ? stage.idempotency_key
      : `agat-${createHash("sha256").update(`${String(instance.id)}:${node.id}:${String(stage.id)}`).digest("hex")}`;
    const compensationKey = `${sourceKey}-compensate`;
    const headers = Object.fromEntries(Object.entries(compensation.headers).map(([name, value]) => [
      name,
      renderProcessTemplate(value, context),
    ]));
    headers[node.config.idempotencyHeader ?? "Idempotency-Key"] = compensationKey;
    const activity = {
      credentialId: compensation.credentialId ?? "",
      idempotencyHeader: node.config.idempotencyHeader ?? "Idempotency-Key",
      request: {
        method: compensation.method,
        url: renderProcessTemplate(compensation.url, context),
        headers,
        body: ["GET", "DELETE"].includes(compensation.method)
          ? null
          : renderProcessTemplate(compensation.body, context),
        timeoutSeconds: compensation.timeoutSeconds,
      },
    };
    const timestamp = nowIso();
    this.db.prepare(`
      INSERT INTO process_compensations(
        id, instance_id, source_node_id, source_stage_id, sequence, status,
        idempotency_key, activity_json, created_at
      ) VALUES (?, ?, ?, ?, ?, 'armed', ?, ?, ?)
    `).run(
      randomUUID(),
      String(instance.id),
      node.id,
      String(stage.id),
      Number(stage.position),
      compensationKey,
      JSON.stringify(activity),
      timestamp,
    );
    this.addEvent(String(stage.run_id), String(stage.id), null, "info", "process.compensation.armed", `Зарегистрирована compensation шага «${node.name}»`, {
      processInstanceId: instance.id,
      processNodeId: node.id,
      idempotencyKey: compensationKey,
    });
  }

  private queueProcessWait(
    instanceId: string,
    tokenId: string,
    runId: string,
    node: ProcessGraphNode,
    lastOutput: string | null,
    loopCounts: Record<string, number>,
    transitionCount: number,
  ): void {
    const position = this.nextStagePosition(runId);
    const timestamp = nowIso();
    const availableAt = new Date(Date.now() + (node.config.waitSeconds ?? 60) * 1_000).toISOString();
    const stageId = randomUUID();
    this.db.prepare(`
      INSERT INTO stages(
        id, run_id, agent_id, position, status, requires_approval, process_node_id,
        process_token_id, stage_kind, stage_input, available_at, created_at, updated_at
      ) VALUES (?, ?, '__agat_system__', ?, 'queued', 0, ?, ?, 'wait', ?, ?, ?, ?)
    `).run(stageId, runId, position, node.id, tokenId, lastOutput, availableAt, timestamp, timestamp);
    this.setProcessWaitingState(instanceId, runId, "queued", node.id, lastOutput, loopCounts, transitionCount, timestamp);
    this.addEvent(runId, stageId, null, "info", "process.wait.started", `Ожидание «${node.name}» до ${availableAt}`, {
      processInstanceId: instanceId,
      processNodeId: node.id,
      availableAt,
      waitSeconds: node.config.waitSeconds ?? 60,
    });
  }

  private queueProcessApproval(
    instanceId: string,
    tokenId: string,
    runId: string,
    node: ProcessGraphNode,
    lastOutput: string | null,
    loopCounts: Record<string, number>,
    transitionCount: number,
  ): void {
    const position = this.nextStagePosition(runId);
    const timestamp = nowIso();
    const stageId = randomUUID();
    this.db.prepare(`
      INSERT INTO stages(
        id, run_id, agent_id, position, status, requires_approval, process_node_id,
        process_token_id, stage_kind, stage_input, activity_json, created_at, updated_at
      ) VALUES (?, ?, '__agat_system__', ?, 'waiting_approval', 1, ?, ?, 'approval', ?, ?, ?, ?)
    `).run(
      stageId,
      runId,
      position,
      node.id,
      tokenId,
      lastOutput,
      JSON.stringify({ message: node.config.approvalMessage ?? "", form: node.config.approvalForm, mode: node.config.approvalMode ?? "approval" }),
      timestamp,
      timestamp,
    );
    this.setProcessWaitingState(instanceId, runId, "waiting_approval", node.id, lastOutput, loopCounts, transitionCount, timestamp);
    this.addEvent(runId, stageId, null, "warn", "approval.requested", node.config.approvalMessage || `Шаг «${node.name}» ожидает подтверждения`, {
      processInstanceId: instanceId,
      processNodeId: node.id,
      position,
      stageKind: "approval",
    });
  }

  private queueProcessSignal(
    instanceId: string,
    tokenId: string,
    runId: string,
    node: ProcessGraphNode,
    lastOutput: string | null,
    loopCounts: Record<string, number>,
    transitionCount: number,
    context: { input: string; lastOutput: string | null; loopCounts: Record<string, number> },
  ): void {
    const run = this.db.prepare(`SELECT project_id FROM runs WHERE id = ?`).get(runId) as Row;
    const instance = this.db.prepare(`SELECT process_id FROM process_instances WHERE id = ?`).get(instanceId) as Row;
    const position = this.nextStagePosition(runId);
    const timestamp = nowIso();
    const stageId = randomUUID();
    const waitId = randomUUID();
    const correlationKey = renderProcessTemplate(node.config.signalCorrelationKey ?? "", context).slice(0, 1_000);
    const timeout = node.config.signalTimeoutSeconds ?? 0;
    const expiresAt = timeout > 0 ? new Date(Date.now() + timeout * 1_000).toISOString() : null;
    this.db.prepare(`
      INSERT INTO stages(
        id, run_id, agent_id, position, status, requires_approval, process_node_id,
        process_token_id, stage_kind, stage_input, available_at, created_at, updated_at
      ) VALUES (?, ?, '__agat_system__', ?, 'waiting_external', 0, ?, ?, 'signal', ?, ?, ?, ?)
    `).run(stageId, runId, position, node.id, tokenId, lastOutput, expiresAt, timestamp, timestamp);
    this.db.prepare(`
      INSERT INTO process_signal_waits(
        id, instance_id, stage_id, process_id, project_id, signal_name,
        correlation_key, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)
    `).run(
      waitId,
      instanceId,
      stageId,
      String(instance.process_id),
      String(run.project_id),
      node.config.signalName ?? "",
      correlationKey,
      expiresAt,
      timestamp,
    );
    this.setProcessWaitingState(instanceId, runId, "waiting_external", node.id, lastOutput, loopCounts, transitionCount, timestamp);
    this.addEvent(runId, stageId, null, "info", "process.signal.waiting", `Ожидание внешнего signal «${node.config.signalName}»`, {
      processInstanceId: instanceId,
      processNodeId: node.id,
      signalName: node.config.signalName,
      correlationKey: correlationKey || null,
      expiresAt,
    });
  }

  private deliverProcessSignalLocked(input: {
    processId: string;
    projectId: string;
    signalName: string;
    instanceId?: string;
    correlationKey?: string;
    payload: unknown;
  }): { delivered: boolean; instanceIds: string[] } {
    const conditions = [
      "psw.process_id = ?",
      "psw.project_id = ?",
      "psw.signal_name = ?",
      "psw.status = 'waiting'",
      "s.status = 'waiting_external'",
      "pi.status IN ('queued', 'running', 'waiting_approval', 'waiting_external')",
      "(psw.expires_at IS NULL OR psw.expires_at > ?)",
    ];
    const parameters: SqlScalar[] = [input.processId, input.projectId, input.signalName, nowIso()];
    if (input.instanceId) {
      conditions.push("psw.instance_id = ?");
      parameters.push(input.instanceId);
    }
    if (input.correlationKey !== undefined) {
      conditions.push("psw.correlation_key = ?");
      parameters.push(input.correlationKey.slice(0, 1_000));
    }
    const wait = this.db.prepare(`
      SELECT psw.*, s.run_id, s.process_node_id, s.process_token_id
      FROM process_signal_waits psw
      JOIN stages s ON s.id = psw.stage_id
      JOIN process_instances pi ON pi.id = psw.instance_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY psw.created_at ASC
      LIMIT 1
    `).get(...parameters) as Row | undefined;
    if (!wait) return { delivered: false, instanceIds: [] };
    const payload = typeof input.payload === "string" ? input.payload : JSON.stringify(input.payload ?? null);
    if (payload.length > 900_000) throw new Error("Signal payload превышает 900000 символов");
    const timestamp = nowIso();
    this.db.prepare(`UPDATE process_signal_waits SET status = 'delivered', payload = ?, completed_at = ? WHERE id = ?`)
      .run(payload, timestamp, String(wait.id));
    this.db.prepare(`
      UPDATE stages SET status = 'completed', output = ?, started_at = COALESCE(started_at, ?),
        completed_at = ?, updated_at = ? WHERE id = ?
    `).run(payload, timestamp, timestamp, timestamp, String(wait.stage_id));
    this.db.prepare(`UPDATE process_instances SET last_output = ?, updated_at = ? WHERE id = ?`)
      .run(payload, timestamp, String(wait.instance_id));
    this.addEvent(String(wait.run_id), String(wait.stage_id), null, "info", "process.signal.received", `Получен signal «${input.signalName}»`, {
      processInstanceId: wait.instance_id,
      processNodeId: wait.process_node_id,
      correlationKey: wait.correlation_key || null,
      payloadCharacters: payload.length,
    });
    const instance = this.db.prepare(`SELECT graph_json FROM process_instances WHERE id = ?`).get(String(wait.instance_id)) as Row;
    const graph = parseJson<ProcessGraph>(instance.graph_json, { nodes: [], edges: [] });
    const edge = outgoingEdge(graph, String(wait.process_node_id), "default");
    if (!edge) {
      this.triggerProcessFailure(String(wait.instance_id), String(wait.run_id), "После внешнего signal отсутствует переход", "failed");
    } else {
      this.advanceProcessToken(String(wait.instance_id), String(wait.process_token_id), edge.target, payload);
      this.syncProcessAggregateStatus(String(wait.instance_id));
    }
    return { delivered: true, instanceIds: [String(wait.instance_id)] };
  }

  private queueProcessSubprocess(
    instanceId: string,
    tokenId: string,
    runId: string,
    node: ProcessGraphNode,
    lastOutput: string | null,
    loopCounts: Record<string, number>,
    transitionCount: number,
    context: { input: string; lastOutput: string | null; loopCounts: Record<string, number> },
  ): void {
    const parentRun = this.db.prepare(`
      SELECT project_id, priority, result_destination, artifact_path, knowledge_collection_ids_json
      FROM runs WHERE id = ?
    `).get(runId) as Row;
    const childProcessId = node.config.subprocessProcessId;
    const childVersion = node.config.subprocessVersion;
    if (!childProcessId || !childVersion) {
      this.triggerProcessFailure(instanceId, runId, `Шаг «${node.name}»: subprocess version не закреплена`, "failed");
      return;
    }
    const position = this.nextStagePosition(runId);
    const timestamp = nowIso();
    const stageId = randomUUID();
    const childInput = renderProcessTemplate(node.config.subprocessInputTemplate ?? "{{ lastOutput }}", context);
    if (!childInput.trim() || childInput.trim().length > 100_000) {
      this.triggerProcessFailure(
        instanceId,
        runId,
        `Шаг «${node.name}»: вход subprocess должен содержать от 1 до 100000 символов`,
        "failed",
      );
      return;
    }
    this.db.prepare(`
      INSERT INTO stages(
        id, run_id, agent_id, position, status, requires_approval, process_node_id,
        process_token_id, stage_kind, stage_input, created_at, updated_at
      ) VALUES (?, ?, '__agat_system__', ?, 'waiting_external', 0, ?, ?, 'subprocess', ?, ?, ?)
    `).run(stageId, runId, position, node.id, tokenId, lastOutput, timestamp, timestamp);
    this.setProcessWaitingState(instanceId, runId, "waiting_external", node.id, lastOutput, loopCounts, transitionCount, timestamp);
    let child: Record<string, unknown> | null;
    try {
      child = this.startProcessLocked(
        childProcessId,
        {
          input: childInput.trim(),
          priority: Number(parentRun.priority),
          resultDestination: normalizeResultDestination(parentRun.result_destination),
          artifactPath: String(parentRun.artifact_path ?? ""),
          knowledgeCollectionIds: parseJson<string[]>(parentRun.knowledge_collection_ids_json, []),
        },
        String(parentRun.project_id),
        {
          knowledgeCollectionIds: parseJson<string[]>(parentRun.knowledge_collection_ids_json, []),
          version: childVersion,
          runtime: "embedded",
          parentRunId: runId,
        },
      );
    } catch (error) {
      if (!(error instanceof BusinessInputValidationError || error instanceof IncompatibleServerModel)) throw error;
      this.triggerProcessFailure(instanceId, runId, error.message, "failed");
      return;
    }
    if (!child) {
      this.triggerProcessFailure(instanceId, runId, `Subprocess ${childProcessId} v${childVersion} не найден`, "failed");
      return;
    }
    this.db.prepare(`
      INSERT INTO process_subprocess_links(
        id, parent_instance_id, parent_stage_id, parent_token_id, child_instance_id, status, created_at
      ) VALUES (?, ?, ?, ?, ?, 'running', ?)
    `).run(randomUUID(), instanceId, stageId, tokenId, String(child.id), timestamp);
    this.addEvent(runId, stageId, null, "info", "process.subprocess.started", `Запущен subprocess «${node.name}»`, {
      processInstanceId: instanceId,
      processNodeId: node.id,
      childInstanceId: child.id,
      childProcessId,
      childVersion,
    });
    if (["completed", "failed", "cancelled"].includes(String(child.status))) {
      this.completeParentSubprocess(String(child.id));
    }
  }

  private setProcessWaitingState(
    instanceId: string,
    runId: string,
    status: "queued" | "waiting_approval" | "waiting_external",
    nodeId: string,
    lastOutput: string | null,
    loopCounts: Record<string, number>,
    transitionCount: number,
    timestamp: string,
  ): void {
    this.db.prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?").run(status, timestamp, runId);
    this.db.prepare(`
      UPDATE process_instances
      SET status = ?, current_node_id = ?, last_output = ?, loop_counts_json = ?, transition_count = ?, updated_at = ?
      WHERE id = ?
    `).run(status, nodeId, lastOutput, JSON.stringify(loopCounts), transitionCount, timestamp, instanceId);
  }

  private syncProcessAggregateStatus(instanceId: string): void {
    const instance = this.db.prepare(`SELECT run_id, status FROM process_instances WHERE id = ?`).get(instanceId) as Row | undefined;
    if (!instance || ["completed", "failed", "cancelled", "compensating"].includes(String(instance.status))) return;
    const stages = this.db.prepare(`
      SELECT status, COUNT(*) AS count FROM stages
      WHERE run_id = ? AND status IN ('running', 'queued', 'waiting_approval', 'waiting_external')
      GROUP BY status
    `).all(String(instance.run_id)) as Row[];
    const counts = new Map(stages.map((row) => [String(row.status), Number(row.count)]));
    const tokenCount = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM process_tokens
      WHERE instance_id = ? AND status IN ('active', 'forked', 'waiting_join')
    `).get(instanceId) as Row).count);
    const status = (counts.get("running") ?? 0) > 0 ? "running"
      : (counts.get("queued") ?? 0) > 0 ? "queued"
        : (counts.get("waiting_approval") ?? 0) > 0 ? "waiting_approval"
          : (counts.get("waiting_external") ?? 0) > 0 ? "waiting_external"
            : tokenCount > 0 ? "running"
              : String(instance.status);
    const timestamp = nowIso();
    this.db.prepare(`UPDATE runs SET status = ?, updated_at = ? WHERE id = ?`)
      .run(status, timestamp, String(instance.run_id));
    this.db.prepare(`UPDATE process_instances SET status = ?, updated_at = ? WHERE id = ?`)
      .run(status, timestamp, instanceId);
  }

  private safeUrlHost(value: string): string {
    try {
      return new URL(value).hostname.slice(0, 253);
    } catch {
      return "";
    }
  }

  private completeParentSubprocess(childInstanceId: string): string | null {
    const link = this.db.prepare(`
      SELECT psl.*, s.run_id, s.process_node_id, s.process_token_id,
             child.status AS child_status, child.last_output AS child_output, child.error AS child_error,
             parent.graph_json AS parent_graph_json, parent.status AS parent_status
      FROM process_subprocess_links psl
      JOIN stages s ON s.id = psl.parent_stage_id
      JOIN process_instances child ON child.id = psl.child_instance_id
      JOIN process_instances parent ON parent.id = psl.parent_instance_id
      WHERE psl.child_instance_id = ? AND psl.status = 'running'
    `).get(childInstanceId) as Row | undefined;
    if (!link || !["completed", "failed", "cancelled"].includes(String(link.child_status))) return null;
    const timestamp = nowIso();
    if (["completed", "failed", "cancelled", "compensating"].includes(String(link.parent_status))) {
      this.db.prepare(`UPDATE process_subprocess_links SET status = 'cancelled', completed_at = ? WHERE id = ?`)
        .run(timestamp, String(link.id));
      return String(link.parent_instance_id);
    }
    if (link.child_status === "completed") {
      const output = String(link.child_output ?? "");
      this.db.prepare(`
        UPDATE stages SET status = 'completed', output = ?, started_at = COALESCE(started_at, ?),
          completed_at = ?, updated_at = ? WHERE id = ?
      `).run(output, timestamp, timestamp, timestamp, String(link.parent_stage_id));
      this.db.prepare(`UPDATE process_subprocess_links SET status = 'completed', completed_at = ? WHERE id = ?`)
        .run(timestamp, String(link.id));
      const graph = parseJson<ProcessGraph>(link.parent_graph_json, { nodes: [], edges: [] });
      const edge = outgoingEdge(graph, String(link.process_node_id), "default");
      this.addEvent(String(link.run_id), String(link.parent_stage_id), null, "info", "process.subprocess.completed", "Subprocess завершён", {
        parentInstanceId: link.parent_instance_id,
        childInstanceId,
        outputCharacters: output.length,
      });
      if (!edge) {
        this.triggerProcessFailure(String(link.parent_instance_id), String(link.run_id), "После subprocess отсутствует переход", "failed");
      } else {
        this.advanceProcessToken(
          String(link.parent_instance_id),
          String(link.process_token_id),
          edge.target,
          output,
        );
        this.syncProcessAggregateStatus(String(link.parent_instance_id));
      }
    } else {
      this.db.prepare(`UPDATE process_subprocess_links SET status = ?, completed_at = ? WHERE id = ?`)
        .run(String(link.child_status), timestamp, String(link.id));
      this.db.prepare(`UPDATE stages SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ?`)
        .run(timestamp, timestamp, String(link.parent_stage_id));
      this.triggerProcessFailure(
        String(link.parent_instance_id),
        String(link.run_id),
        `Subprocess завершился со статусом ${String(link.child_status)}: ${String(link.child_error ?? "")}`.slice(0, 4_000),
        "failed",
      );
    }
    return String(link.parent_instance_id);
  }

  private triggerProcessFailure(
    instanceId: string,
    runId: string,
    message: string,
    terminalStatus: "failed" | "cancelled",
  ): void {
    const instance = this.db.prepare(`SELECT status FROM process_instances WHERE id = ?`).get(instanceId) as Row | undefined;
    if (!instance || ["completed", "failed", "cancelled", "compensating"].includes(String(instance.status))) return;
    const timestamp = nowIso();
    this.quiesceProcessExecution(instanceId, message, timestamp);
    const armed = Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM process_compensations WHERE instance_id = ? AND status = 'armed'
    `).get(instanceId) as Row).count);
    if (armed > 0) {
      this.db.prepare(`
        UPDATE stages SET status = 'cancelled', node_id = NULL, lease_id = NULL, lease_expires_at = NULL,
          completed_at = COALESCE(completed_at, ?), updated_at = ?
        WHERE run_id = ? AND status IN ('pending', 'queued', 'running', 'waiting_approval', 'waiting_external')
      `).run(timestamp, timestamp, runId);
      this.db.prepare(`
        UPDATE process_instances
        SET status = 'compensating', terminal_status_after_compensation = ?, error = ?, updated_at = ?
        WHERE id = ?
      `).run(terminalStatus, message.slice(0, 4_000), timestamp, instanceId);
      this.db.prepare(`UPDATE runs SET status = 'compensating', updated_at = ? WHERE id = ?`)
        .run(timestamp, runId);
      this.addEvent(runId, null, null, "warn", "process.compensation.started", `Запущена compensation: ${message}`.slice(0, 4_000), {
        processInstanceId: instanceId,
        terminalStatus,
        armed,
      });
      this.queueNextCompensation(instanceId, runId);
      return;
    }
    this.finalizeProcessTerminal(instanceId, runId, terminalStatus, message);
  }

  private quiesceProcessExecution(instanceId: string, reason: string, timestamp: string): void {
    this.db.prepare(`
      UPDATE process_signal_waits
      SET status = 'cancelled', completed_at = ?
      WHERE instance_id = ? AND status = 'waiting'
    `).run(timestamp, instanceId);
    this.db.prepare(`
      UPDATE process_tokens SET status = 'cancelled', updated_at = ?
      WHERE instance_id = ? AND status IN ('active', 'forked', 'waiting_join')
    `).run(timestamp, instanceId);

    const children = this.db.prepare(`
      SELECT psl.id, psl.parent_stage_id, psl.child_instance_id,
             s.run_id AS parent_run_id, child.run_id AS child_run_id, child.status AS child_status
      FROM process_subprocess_links psl
      JOIN stages s ON s.id = psl.parent_stage_id
      JOIN process_instances child ON child.id = psl.child_instance_id
      WHERE psl.parent_instance_id = ? AND psl.status = 'running'
      ORDER BY psl.created_at, psl.id
    `).all(instanceId) as Row[];
    for (const child of children) {
      const detached = this.db.prepare(`
        UPDATE process_subprocess_links SET status = 'cancelled', completed_at = ?
        WHERE id = ? AND status = 'running'
      `).run(timestamp, String(child.id));
      if (Number(detached.changes) !== 1) continue;
      this.addEvent(
        String(child.parent_run_id),
        String(child.parent_stage_id),
        null,
        "warn",
        "process.subprocess.cancelled",
        "Subprocess остановлен вместе с родительским процессом",
        {
          parentInstanceId: instanceId,
          childInstanceId: child.child_instance_id,
          reason: reason.slice(0, 1_000),
        },
      );
      if (["queued", "running", "waiting_approval", "waiting_external"].includes(String(child.child_status))) {
        this.triggerProcessFailure(
          String(child.child_instance_id),
          String(child.child_run_id),
          `Родительский subprocess остановлен: ${reason}`.slice(0, 4_000),
          "cancelled",
        );
      }
    }
  }

  private queueNextCompensation(instanceId: string, runId: string): void {
    const compensation = this.db.prepare(`
      SELECT * FROM process_compensations
      WHERE instance_id = ? AND status = 'armed'
      ORDER BY sequence DESC, created_at DESC
      LIMIT 1
    `).get(instanceId) as Row | undefined;
    if (!compensation) {
      const instance = this.db.prepare(`
        SELECT terminal_status_after_compensation, error, compensation_error
        FROM process_instances WHERE id = ?
      `).get(instanceId) as Row;
      const status = instance.terminal_status_after_compensation === "cancelled" ? "cancelled" : "failed";
      const suffix = instance.compensation_error ? `; compensation: ${String(instance.compensation_error)}` : "";
      this.finalizeProcessTerminal(instanceId, runId, status, `${String(instance.error ?? "Процесс остановлен")}${suffix}`);
      return;
    }
    const stageId = randomUUID();
    const timestamp = nowIso();
    const position = this.nextStagePosition(runId);
    this.db.prepare(`
      INSERT INTO stages(
        id, run_id, agent_id, position, status, requires_approval, process_node_id,
        stage_kind, stage_input, activity_json, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, '__agat_system__', ?, 'queued', 0, ?, 'compensation', NULL, ?, ?, ?, ?)
    `).run(
      stageId,
      runId,
      position,
      String(compensation.source_node_id),
      String(compensation.activity_json),
      String(compensation.idempotency_key),
      timestamp,
      timestamp,
    );
    this.db.prepare(`
      UPDATE process_compensations SET status = 'queued', compensation_stage_id = ? WHERE id = ?
    `).run(stageId, String(compensation.id));
    this.addEvent(runId, stageId, null, "warn", "process.compensation.queued", "Compensation добавлена в очередь", {
      processInstanceId: instanceId,
      processNodeId: compensation.source_node_id,
      idempotencyKey: compensation.idempotency_key,
    });
  }

  private completeCompensation(stage: Row, output: string): void {
    const compensation = this.db.prepare(`
      SELECT pc.*, pi.run_id FROM process_compensations pc
      JOIN process_instances pi ON pi.id = pc.instance_id
      WHERE pc.compensation_stage_id = ?
    `).get(String(stage.id)) as Row | undefined;
    if (!compensation) throw new Error("Compensation record не найден");
    const timestamp = nowIso();
    this.db.prepare(`
      UPDATE process_compensations SET status = 'completed', completed_at = ? WHERE id = ?
    `).run(timestamp, String(compensation.id));
    this.addEvent(String(stage.run_id), String(stage.id), null, "info", "process.compensation.completed", "Compensation завершена", {
      processInstanceId: compensation.instance_id,
      processNodeId: compensation.source_node_id,
      outputCharacters: output.length,
    });
    this.queueNextCompensation(String(compensation.instance_id), String(stage.run_id));
  }

  private finalizeProcessTerminal(
    instanceId: string,
    runId: string,
    status: "failed" | "cancelled",
    message: string,
  ): void {
    const timestamp = nowIso();
    this.db.prepare(`
      UPDATE stages
      SET status = CASE WHEN status = 'completed' THEN status ELSE ? END,
          completed_at = CASE WHEN status = 'completed' THEN completed_at ELSE COALESCE(completed_at, ?) END,
          updated_at = ?
      WHERE run_id = ? AND status IN ('pending', 'queued', 'running', 'waiting_approval', 'waiting_external')
    `).run(status === "cancelled" ? "cancelled" : "failed", timestamp, timestamp, runId);
    this.db.prepare(`UPDATE runs SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
      .run(status, timestamp, timestamp, runId);
    this.db.prepare(`
      UPDATE process_instances
      SET status = ?, error = ?, completed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(status, message.slice(0, 4_000), timestamp, timestamp, instanceId);
    this.addEvent(runId, null, null, status === "failed" ? "error" : "warn", `process.instance.${status}`, message.slice(0, 4_000), {
      processInstanceId: instanceId,
    });
    this.telemetry.endRun(runId, { status, ...(status === "failed" ? { errorType: "ProcessFailed" } : {}) });
    this.completeParentSubprocess(instanceId);
  }

  private failProcessInstance(instanceId: string, runId: string, message: string): void {
    this.triggerProcessFailure(instanceId, runId, message, "failed");
  }

  private artifactRunBase(runId: string, configuredPath: unknown): string {
    const prefix = typeof configuredPath === "string" && configuredPath ? configuredPath : "runs";
    return path.posix.join(prefix, runId);
  }

  private persistStageOutputArtifact(stage: Row, output: string): void {
    const position = String(Number(stage.position) + 1).padStart(2, "0");
    const agentSlug = safeArtifactSlug(stage.agent_name);
    this.persistArtifact(
      stage,
      `${position}-${agentSlug}.md`,
      "stage_output",
      "text/markdown; charset=utf-8",
      output,
      path.posix.join("stages", `${position}-${agentSlug}.md`),
    );
  }

  private persistFinalResultArtifact(stage: Row, output: string): void {
    const project = this.db.prepare("SELECT project_id FROM runs WHERE id = ?").get(String(stage.run_id)) as Row;
    this.persistArtifact(
      stage,
      "result.md",
      "result",
      "text/markdown; charset=utf-8",
      this.processSanitizationState(String(stage.run_id)) ? output
        : appendKnowledgeSources(output, this.resultKnowledgeSources(String(stage.run_id), String(project.project_id))),
      "result.md",
    );
  }

  private persistWorkerArtifacts(stage: Row, artifacts: WorkerArtifactInput[]): number {
    if (!Array.isArray(artifacts)) throw new Error("artifacts должен быть массивом");
    if (artifacts.length > 8) throw new Error("За один этап можно сохранить не более 8 артефактов");
    let totalBytes = 0;
    const decoded: Buffer[] = [];
    for (const artifact of artifacts) {
      if (!artifact || typeof artifact !== "object" || typeof artifact.content !== "string") {
        throw new Error("Содержимое артефакта должно быть строкой");
      }
      if (artifact.encoding !== undefined && artifact.encoding !== "utf8" && artifact.encoding !== "base64") {
        throw new Error("encoding артефакта должен быть utf8 или base64");
      }
      let bytes: Buffer;
      if (artifact.encoding === "base64") {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(artifact.content)) {
          throw new Error("Binary artifact должен содержать canonical base64");
        }
        bytes = Buffer.from(artifact.content, "base64");
        if (bytes.toString("base64") !== artifact.content) throw new Error("Binary artifact повреждён");
      } else {
        bytes = Buffer.from(artifact.content, "utf8");
      }
      decoded.push(bytes);
      totalBytes += bytes.byteLength;
    }
    if (totalBytes > 800_000) throw new Error("Суммарный размер артефактов этапа превышает 800000 байт");

    for (let index = 0; index < artifacts.length; index += 1) {
      const artifact = artifacts[index]!;
      const name = safeArtifactName(artifact.name);
      const mediaType = typeof artifact.mediaType === "string"
        && /^[\w.+-]+\/[\w.+-]+(?:;\s*charset=[\w-]+)?$/i.test(artifact.mediaType)
        ? artifact.mediaType.slice(0, 120)
        : "text/plain; charset=utf-8";
      const storageName = `${randomUUID().slice(0, 8)}-${name}`;
      this.persistArtifact(
        stage,
        name,
        "agent_artifact",
        mediaType,
        decoded[index]!,
        path.posix.join("artifacts", storageName),
      );
    }
    return artifacts.length;
  }

  private persistArtifact(
    stage: Row,
    name: string,
    kind: string,
    mediaType: string,
    content: string | Buffer,
    pathWithinRun: string,
    renderingMetadata: Record<string, unknown> | null = null,
    sourceArtifactId: string | null = null,
    exportKey: string | null = null,
  ): Record<string, unknown> {
    const artifactId = randomUUID();
    const relativePath = path.posix.join(
      this.artifactRunBase(String(stage.run_id), stage.artifact_path),
      pathWithinRun,
    );
    const segments = relativePath.split("/");
    const filename = segments.pop();
    if (!filename || segments.some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error("Не удалось сформировать безопасный путь артефакта");
    }
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const createdAt = nowIso();
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const artifactRun = this.db.prepare("SELECT project_id, residency_domain FROM runs WHERE id = ?")
      .get(String(stage.run_id)) as Row | undefined;
    if (!artifactRun) throw new Error("Run артефакта не найден");
    let contentBlob: Buffer | null = this.artifactStoreDriver === "postgresql" ? buffer : null;
    let objectBucket: string | null = null;
    let objectKey: string | null = null;
    let objectVersionId: string | null = null;
    let retentionUntil: string | null = null;
    let filePath: string | null = null;

    if (this.artifactStoreDriver === "s3") {
      if (!this.artifactObjectStore) throw new Error("S3 Artifact Store недоступен");
      objectKey = artifactObjectKey(
        this.artifactObjectPrefix,
        String(artifactRun.residency_domain),
        sha256Text(String(artifactRun.project_id)),
        artifactId,
        sha256,
      );
      retentionUntil = new Date(Date.parse(createdAt) + this.artifactRetentionDays * 86_400_000).toISOString();
      const stored = this.artifactObjectStore.put({
        key: objectKey,
        body: buffer,
        mediaType,
        sha256,
        projectHash: sha256Text(String(artifactRun.project_id)),
        ...(this.artifactObjectLockMode === "none" ? {} : { retentionUntil }),
      });
      objectBucket = this.artifactObjectBucket;
      objectVersionId = stored.versionId;
      contentBlob = null;
    } else {
      fs.mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });
      const rootStatus = fs.lstatSync(this.artifactsDir);
      if (rootStatus.isSymbolicLink() || !rootStatus.isDirectory()) {
        throw new Error("Корневой каталог артефактов небезопасен");
      }
      let directory = this.artifactsDir;
      for (const segment of segments) {
        directory = path.join(directory, segment);
        if (fs.existsSync(directory)) {
          const status = fs.lstatSync(directory);
          if (status.isSymbolicLink() || !status.isDirectory()) {
            throw new Error("Путь артефакта пересекает небезопасный объект файловой системы");
          }
        } else {
          fs.mkdirSync(directory, { mode: 0o700 });
        }
      }
      filePath = path.join(directory, filename);
      const rootPrefix = `${path.resolve(this.artifactsDir)}${path.sep}`;
      if (!path.resolve(filePath).startsWith(rootPrefix)) throw new Error("Путь артефакта вышел за пределы хранилища");
      const temporaryPath = path.join(directory, `.${filename}.${artifactId}.tmp`);
      try {
        fs.writeFileSync(temporaryPath, buffer, { flag: "wx", mode: 0o600 });
        fs.linkSync(temporaryPath, filePath);
      } finally {
        if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
      }
    }

    try {
      this.transaction(() => {
        this.db.prepare(`
            INSERT INTO artifacts(
              id, run_id, stage_id, name, kind, media_type, relative_path,
              size_bytes, sha256, content_blob, storage_backend, storage_state,
              object_bucket, object_key, object_version_id, retention_until,
              legal_hold, deleted_at, last_storage_error, project_id, created_at, rendering_json, source_artifact_id, export_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?, ?)
          `).run(
            artifactId,
            String(stage.run_id),
            stage.id === null || stage.id === undefined ? null : String(stage.id),
            name,
            kind,
            mediaType,
            relativePath,
            buffer.byteLength,
            sha256,
            contentBlob,
            this.artifactStoreDriver,
            objectBucket,
            objectKey,
            objectVersionId,
            retentionUntil,
            String(artifactRun.project_id),
            createdAt,
            renderingMetadata ? JSON.stringify(renderingMetadata) : null,
            sourceArtifactId,
            exportKey,
          );
        this.addEvent(
          String(stage.run_id),
          stage.id === null || stage.id === undefined ? null : String(stage.id),
          null,
          "info",
          "artifact.created",
          `Сохранён артефакт «${name}»`,
          {
            kind: "artifact",
            artifactId,
            artifactKind: kind,
            name,
            mediaType,
            relativePath,
            sizeBytes: buffer.byteLength,
            sha256,
            storageBackend: this.artifactStoreDriver,
            retentionUntil,
          },
        );
      });
    } catch (error) {
      if (filePath && fs.existsSync(filePath)) {
        const status = fs.lstatSync(filePath);
        if (status.isFile() && !status.isSymbolicLink()) fs.rmSync(filePath);
      }
      throw error;
    }
    return this.artifactDto({ id: artifactId, run_id: String(stage.run_id), stage_id: stage.id ?? null, name, kind, media_type: mediaType, relative_path: relativePath,
      size_bytes: buffer.byteLength, sha256, storage_backend: this.artifactStoreDriver, storage_state: "ready", retention_until: retentionUntil,
      created_at: createdAt, rendering_json: renderingMetadata ? JSON.stringify(renderingMetadata) : null, source_artifact_id: sourceArtifactId });
  }

  private nodeDto(row: Row): Record<string, unknown> {
    const lastSeen = new Date(String(row.last_seen)).getTime();
    const ageSeconds = Math.max(0, (Date.now() - lastSeen) / 1_000);
    let status = String(row.status);
    const credentialState = String(row.credential_state ?? "active");
    if (credentialState !== "active") status = "offline";
    if (!String(row.id).startsWith("demo-") && ageSeconds > 90) status = ageSeconds > 300 ? "offline" : "sleeping";
    if (credentialState !== "active") status = "offline";

    const models = parseJson<string[]>(row.models_json, []);
    const reportedProfiles = normalizeModelProfiles(
      parseJson<unknown>(row.model_profiles_json, []),
      models,
    );
    const reportedByName = new Map(reportedProfiles.map((profile) => [profile.name, profile]));
    const benchmarks = this.modelBenchmarks(String(row.id));
    const modelProfiles = models.map((name) => {
      const reported = reportedByName.get(name);
      return {
        ...(reported ?? { name, provider: "openai-compatible" }),
        profileKnown: Boolean(reported),
        benchmark: benchmarks.get(name) ?? null,
      };
    });

    return {
      id: row.id,
      name: row.name,
      platform: row.platform,
      architecture: row.architecture,
      endpoint: row.endpoint,
      models,
      modelProfiles,
      modelDataPolicies: [...new Set([...models, ...parseJson<string[]>(row.embedding_models_json, [])])].map(model => this.dataPolicies.model(String(row.id), model)).filter(Boolean),
      labels: parseJson<Record<string, string>>(row.labels_json, {}),
      agentRuntimes: normalizeAgentRuntimes(
        parseJson<unknown>(row.agent_runtimes_json, ["single"]),
      ),
      agentRuntimeProfiles: normalizeAgentRuntimeProfiles(
        parseJson<unknown>(row.agent_runtime_profiles_json, ["tool_loop_v1"]),
      ),
      embeddingModels: normalizeEmbeddingModels(parseJson<unknown>(row.embedding_models_json, [])),
      cpuCores: row.cpu_cores,
      memoryMb: row.memory_mb,
      vramMb: row.vram_mb,
      gpu: row.gpu,
      maxConcurrency: row.max_concurrency,
      usedConcurrency: row.used_concurrency,
      region: String(row.region ?? this.region),
      residencyDomain: String(row.residency_domain ?? this.residencyDomain),
      release: {
        id: typeof row.release_id === "string" ? row.release_id : null,
        artifactDigest: typeof row.release_digest === "string" ? row.release_digest : null,
        keyId: typeof row.release_key_id === "string" ? row.release_key_id : null,
        verified: Number(row.release_verified ?? 0) === 1,
        provenanceSha256: typeof row.runtime_provenance_sha256 === "string"
          ? row.runtime_provenance_sha256
          : null,
        rolloutRing: String(row.rollout_ring ?? "stable"),
      },
      trustKind: String(row.trust_kind ?? "shared_token"),
      credentialState,
      attestation: row.trust_kind === "hardware_attested" ? {
        provider: typeof row.attestation_provider === "string" ? row.attestation_provider : null,
        applicationId: typeof row.attestation_application_id === "string" ? row.attestation_application_id : null,
        attestedAt: typeof row.attested_at === "string" ? row.attested_at : null,
        environment: parseJson<Record<string, unknown>>(row.attestation_claims_json, {}).environment ?? null,
        hardwareBacked: parseJson<Record<string, unknown>>(row.attestation_claims_json, {}).hardwareBacked === true,
      } : null,
      runtimeAttestation: row.trust_kind === "runtime_attested" ? {
        provider: typeof row.runtime_attestation_provider === "string" ? row.runtime_attestation_provider : null,
        keyId: typeof row.runtime_attestation_key_id === "string" ? row.runtime_attestation_key_id : null,
        workloadIdentity: typeof row.runtime_workload_identity === "string" ? row.runtime_workload_identity : null,
        attestedAt: typeof row.runtime_attested_at === "string" ? row.runtime_attested_at : null,
        expiresAt: typeof row.runtime_attestation_expires_at === "string" ? row.runtime_attestation_expires_at : null,
        verified: Number(row.runtime_attestation_verified ?? 0) === 1
          && typeof row.runtime_attestation_expires_at === "string"
          && row.runtime_attestation_expires_at > nowIso(),
        hardwareBacked: parseJson<Record<string, unknown>>(row.runtime_attestation_claims_json, {}).hardwareBacked === true,
      } : null,
      wipe: {
        generation: Number(row.wipe_generation ?? 0),
        requestedAt: typeof row.wipe_requested_at === "string" ? row.wipe_requested_at : null,
        reason: typeof row.wipe_reason === "string" ? row.wipe_reason : null,
        acknowledgedAt: typeof row.wipe_acknowledged_at === "string" ? row.wipe_acknowledged_at : null,
        revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
      },
      status,
      metrics: parseJson<WorkerMetrics>(row.metrics_json, {}),
      lastSeen: row.last_seen,
    };
  }

  private modelBenchmarks(nodeId: string): Map<string, StoredModelBenchmark> {
    const rows = this.db.prepare(`
      SELECT model, samples, output_tokens, model_duration_ms, ewma_tokens_per_second,
        ewma_joules_per_1k_tokens, last_observed_at
      FROM model_benchmarks WHERE node_id = ?
    `).all(nodeId) as Row[];
    return new Map(rows.map((row) => [String(row.model), {
      samples: Number(row.samples),
      outputTokens: Number(row.output_tokens),
      modelDurationMs: Number(row.model_duration_ms),
      tokensPerSecond: Math.round(Number(row.ewma_tokens_per_second) * 100) / 100,
      joulesPer1kTokens: row.ewma_joules_per_1k_tokens === null
        ? null
        : Math.round(Number(row.ewma_joules_per_1k_tokens) * 100) / 100,
      lastObservedAt: String(row.last_observed_at),
    }]));
  }

  private recordModelBenchmark(
    nodeId: string,
    model: string,
    metrics: WorkerExecutionMetrics,
    observedAt: string,
  ): void {
    const outputTokens = metrics.outputTokens ?? 0;
    const modelDurationMs = metrics.modelDurationMs ?? 0;
    if (outputTokens <= 0 || modelDurationMs <= 0) return;
    const tokensPerSecond = Math.min(1_000_000, outputTokens / (modelDurationMs / 1_000));
    const joulesPer1kTokens = metrics.energyJoules !== undefined
      ? Math.min(1_000_000_000, metrics.energyJoules / outputTokens * 1_000)
      : null;
    this.db.prepare(`
      INSERT INTO model_benchmarks(
        node_id, model, samples, output_tokens, model_duration_ms,
        ewma_tokens_per_second, ewma_joules_per_1k_tokens, last_observed_at
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id, model) DO UPDATE SET
        samples = model_benchmarks.samples + 1,
        output_tokens = model_benchmarks.output_tokens + excluded.output_tokens,
        model_duration_ms = model_benchmarks.model_duration_ms + excluded.model_duration_ms,
        ewma_tokens_per_second = model_benchmarks.ewma_tokens_per_second * 0.7
          + excluded.ewma_tokens_per_second * 0.3,
        ewma_joules_per_1k_tokens = CASE
          WHEN excluded.ewma_joules_per_1k_tokens IS NULL THEN model_benchmarks.ewma_joules_per_1k_tokens
          WHEN model_benchmarks.ewma_joules_per_1k_tokens IS NULL THEN excluded.ewma_joules_per_1k_tokens
          ELSE model_benchmarks.ewma_joules_per_1k_tokens * 0.7
            + excluded.ewma_joules_per_1k_tokens * 0.3
        END,
        last_observed_at = excluded.last_observed_at
    `).run(
      nodeId,
      model.slice(0, 200),
      outputTokens,
      modelDurationMs,
      tokensPerSecond,
      joulesPer1kTokens,
      observedAt,
    );
  }

  private pruneNodeBenchmarks(nodeId: string, models: string[]): void {
    if (models.length === 0) {
      this.db.prepare("DELETE FROM model_benchmarks WHERE node_id = ?").run(nodeId);
      return;
    }
    const placeholders = models.map(() => "?").join(", ");
    this.db.prepare(`DELETE FROM model_benchmarks WHERE node_id = ? AND model NOT IN (${placeholders})`)
      .run(nodeId, ...models);
  }

  private artifactDto(row: Row): Record<string, unknown> {
    return {
      id: row.id,
      runId: row.run_id,
      stageId: row.stage_id,
      name: row.name,
      kind: row.kind,
      mediaType: row.media_type,
      relativePath: row.relative_path,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      storageBackend: row.storage_backend ?? "filesystem",
      storageState: row.storage_state ?? "ready",
      retentionUntil: row.retention_until ?? null,
      legalHold: Number(row.legal_hold ?? 0) === 1,
      deletedAt: row.deleted_at ?? null,
      createdAt: row.created_at,
      rendering: parseJson<Record<string, unknown> | null>(row.rendering_json, null) ?? this.legacyBusinessReportReceipt(row),
      sourceArtifactId: row.source_artifact_id ?? null,
    };
  }

  private eventDto(row: Row): EventRecord {
    return {
      id: Number(row.id),
      runId: typeof row.run_id === "string" ? row.run_id : null,
      stageId: typeof row.stage_id === "string" ? row.stage_id : null,
      nodeId: typeof row.node_id === "string" ? row.node_id : null,
      level: String(row.level),
      type: String(row.type),
      message: String(row.message),
      data: parseJson<Record<string, unknown> | null>(row.data_json, null),
      createdAt: String(row.created_at),
    };
  }

  private addEvent(
    runId: string | null,
    stageId: string | null,
    nodeId: string | null,
    level: string,
    type: string,
    message: string,
    data: Record<string, unknown> | null,
  ): EventRecord {
    // Route and redact the event without reading the prompt or the stored context.
    const run = runId ? this.db.prepare(`SELECT r.project_id, p.run_id AS protected_run_id
      FROM runs r LEFT JOIN request_data_runs p ON p.run_id = r.id WHERE r.id = ?`).get(runId) : undefined;
    if (runId && run && ["process.instance.completed", "process.instance.failed", "process.instance.cancelled", "run.cancelled"].includes(type)) {
      reportCompleted(this, String(run.project_id), runId);
    }
    if (data?.dataPolicy === "sensitive-v1" || run?.protected_run_id || (typeof data?.collectionId === "string" && this.dataPolicies.collectionProtected(data.collectionId))) {
      message = `Защищённая обработка: ${type}`;
      const allowed = new Set(["projectId", "collectionId", "documentId", "retrievalId", "querySha256", "endpoint", "kind", "phase", "attempt", "model", "provider", "status", "categories", "uncertain", "cloudAllowed", "reasons", "contextSha256", "processInstanceId", "processNodeId", "processVersion", "position", "storedArtifacts", "characters"]);
      // Only this coordinator-generated event carries a configuration
      // digest. Keep all prompt, tool and process metadata redacted.
      if (type === "process.scenario.started") {
        if (typeof data?.fingerprint === "string" && /^[a-f0-9]{64}$/.test(data.fingerprint)) allowed.add("fingerprint");
        if (data?.runtime === "database" || data?.runtime === "temporal") allowed.add("runtime");
      }
      if ((type === "stage.failed" && isContextLimit(data?.contextLimit)) ||
          (type === "knowledge.embedding.failed" && data?.contextLimit === "embedding_input")) {
        allowed.add("contextLimit");
      }
      data = Object.fromEntries(Object.entries(data ?? {}).filter(([key, value]) => allowed.has(key)
        && (typeof value === "number" || typeof value === "boolean" ||
          (typeof value === "string" && /^[a-zA-Z0-9_.:/-]{0,160}$/.test(value)) ||
          (Array.isArray(value) && value.every(v => typeof v === "string" && /^[a-z_]{1,80}$/.test(v))))));
    }
    const actor = identityAudit(currentLocalIdentity());
    const initiator = runId ? this.runIdentityGuard?.runAudit(runId) : undefined;
    if (actor || initiator) data = { ...data, ...(actor ? { identityActor: actor } : {}), ...(initiator ? { initiator } : {}) };
    const createdAt = nowIso();
    let projectId = "global";
    if (runId) {
      if (typeof run?.project_id === "string") projectId = run.project_id;
    } else if (typeof data?.projectId === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(data.projectId)) {
      projectId = data.projectId;
    } else if (typeof data?.processId === "string") {
      const process = this.db.prepare("SELECT project_id FROM processes WHERE id = ?").get(data.processId) as Row | undefined;
      if (typeof process?.project_id === "string") projectId = process.project_id;
    } else if (typeof data?.agentId === "string") {
      const agent = this.db.prepare("SELECT project_id FROM agents WHERE id = ?").get(data.agentId) as Row | undefined;
      if (typeof agent?.project_id === "string" && agent.project_id !== "__system__") projectId = agent.project_id;
    } else if (typeof data?.credentialId === "string") {
      const credential = this.db.prepare("SELECT project_id FROM credentials WHERE id = ?").get(data.credentialId) as Row | undefined;
      if (typeof credential?.project_id === "string") projectId = credential.project_id;
    }
    if (!runId && type.startsWith("identity.") && !data?.projectId) projectId = "__identity__";
    const result = this.db
      .prepare(`
        INSERT INTO events(run_id, stage_id, node_id, level, type, message, data_json, project_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id
      `)
      .get(runId, stageId, nodeId, level, type, message, data ? JSON.stringify(data) : null, projectId, createdAt) as Row;
    return {
      id: Number(result.id),
      runId,
      stageId,
      nodeId,
      level,
      type,
      message,
      data,
      createdAt,
    };
  }

  atomic<T>(callback: () => T): T { return this.transaction(callback); }

  // On PostgreSQL the server keeps a stable snapshot without locking all
  // document rows while the coordinator is assembling a multi-query response.
  private readSnapshot<T>(label: string, read: () => T): T {
    if (this.transactionDepth > 0) throw new Error(label + " requires a separate read snapshot");
    this.db.exec(this.db.dialect === "postgresql" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
    this.transactionDepth = 1;
    try {
      const result = read();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* Preserve the snapshot/COMMIT failure; never emit its result. */ }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  private transaction<T>(callback: () => T): T {
    if (this.transactionDepth > 0) return callback();
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    this.transactionProcessSpans.clear();
    try {
      const result = callback();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      for (const runId of this.transactionProcessSpans) {
        this.telemetry.endRun(runId, { status: "failed", errorType: error instanceof Error ? error.name : "Error" });
      }
      try { this.db.exec("ROLLBACK"); }
      catch (rollbackError) {
        // A failed COMMIT may already have released a broken connection. Its
        // unknown outcome must survive the now-impossible rollback attempt.
        if (!(error instanceof Error && "code" in error && error.code === "AGAT_COMMIT_UNKNOWN")) throw rollbackError;
      }
      throw error;
    } finally {
      this.transactionProcessSpans.clear();
      this.transactionDepth = 0;
    }
  }
}
