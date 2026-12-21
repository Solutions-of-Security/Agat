export type SchedulerMode = "sequential" | "parallel" | "auto";
export type ResultDestination = "history" | "artifacts";
export type AgentRuntime = "single" | "langgraph";

export interface ToolLoopAgentRuntimeConfig {
  profile: "tool_loop_v1";
  maxIterations: number;
}

export interface SpecialistTeamAgentRuntimeConfig {
  profile: "specialist_team_v1";
  maxIterations: number;
  maxHandoffs: number;
  stateSchema: "specialist_team_state_v1";
  specialistAgentIds: string[];
}

export type AgentRuntimeConfig = ToolLoopAgentRuntimeConfig | SpecialistTeamAgentRuntimeConfig;

export interface SpecialistExecutionSnapshot {
  schemaVersion: 1;
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  model: string | null;
  runtimeConfig: ToolLoopAgentRuntimeConfig;
  promptVersion: string;
  definitionVersion: string;
  registryPromptId: string | null;
  registryPromptVersion: number | null;
}
export type RunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_external"
  | "compensating"
  | "completed"
  | "failed"
  | "cancelled";
export type StageStatus =
  | "pending"
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_external"
  | "completed"
  | "failed"
  | "cancelled";
export type ProcessNodeType =
  | "start"
  | "data_classification"
  | "data_sanitization"
  | "agent"
  | "http"
  | "transform"
  | "wait"
  | "approval"
  | "artifact"
  | "condition"
  | "loop"
  | "parallel_fork"
  | "parallel_join"
  | "signal"
  | "subprocess"
  | "end";
export type ProcessBranch = "default" | "true" | "false" | "repeat" | "exit";
export type ProcessConditionOperator = "always" | "contains" | "not_contains" | "equals" | "not_equals";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ProcessCondition {
  source: "last_output" | "json";
  path?: string;
  operator: ProcessConditionOperator;
  value: string;
  caseSensitive: boolean;
}

export type ProcessFormFieldType = "text" | "textarea" | "number" | "date" | "select" | "checkbox" | "url" | "file";
export type ProcessFormFileFormat = "txt" | "md" | "csv" | "tsv" | "json" | "pdf" | "docx";
export type ProcessFormData = Record<string, string | number | boolean>;

export interface ProcessFormField {
  id: string;
  label: string;
  type: ProcessFormFieldType;
  format?: ProcessFormFileFormat;
  required: boolean;
  placeholder?: string;
  options?: string[];
}

export interface ProcessApprovalForm {
  title: string;
  description: string;
  fields: ProcessFormField[];
}

export interface ProcessStartForm extends ProcessApprovalForm {
  resultExample?: string;
}

export interface ProcessCompensationConfig {
  url: string;
  method: HttpMethod;
  headers: Record<string, string>;
  body: string;
  credentialId?: string;
  timeoutSeconds: number;
}

export interface DecisionShadowConfig {
  mode: "shadow";
  profileJson: string;
  timeoutMs: number;
  question: string;
  kind: "choice" | "boolean" | "score";
  options: Array<{ id: string; description: string; abstain: boolean; value?: boolean | number }>;
}

export interface ProcessSanitizationConfig {
  source: "input" | "last_output";
  format: "text" | "json" | "csv" | "tsv";
  personal: boolean;
  commercial: boolean;
  personalDictionary: string;
  commercialDictionary: string;
}

export interface ProcessGraphNode {
  id: string;
  type: ProcessNodeType;
  name: string;
  position: { x: number; y: number };
  config: {
    agentId?: string;
    decisionShadow?: DecisionShadowConfig;
    approvalRequired?: boolean;
    condition?: ProcessCondition;
    maxIterations?: number;
    inputContract?: string;
    inputTemplate?: string;
    inputForm?: ProcessStartForm;
    sanitization?: ProcessSanitizationConfig;
    template?: string;
    url?: string;
    method?: HttpMethod;
    headers?: Record<string, string>;
    body?: string;
    credentialId?: string;
    timeoutSeconds?: number;
    waitSeconds?: number;
    approvalMessage?: string;
    approvalMode?: "approval" | "input";
    approvalForm?: ProcessApprovalForm;
    artifactName?: string;
    artifactMediaType?: string;
    artifactContent?: string;
    reportFormat?: "business-report-markdown.v1";
    forkId?: string;
    signalName?: string;
    signalCorrelationKey?: string;
    signalTimeoutSeconds?: number;
    subprocessProcessId?: string;
    subprocessVersion?: number;
    subprocessInputTemplate?: string;
    idempotencyHeader?: string;
    compensation?: ProcessCompensationConfig;
  };
}

export interface ProcessGraphEdge {
  id: string;
  source: string;
  target: string;
  branch: ProcessBranch;
}

export interface ProcessGraph {
  dataPolicy?: "sensitive-v1";
  nodes: ProcessGraphNode[];
  edges: ProcessGraphEdge[];
  requiredTools?: string[];
  requiredKnowledgeCollectionIds?: string[];
  mcpToolAllowlist?: string[];
  allowPartialStart?: boolean;
}

export interface Stage {
  id: string;
  position: number;
  status: StageStatus;
  nodeId: string | null;
  nodeName: string | null;
  attempt: number;
  maxAttempts: number;
  requiresApproval: boolean;
  startedAt: string | null;
  completedAt: string | null;
  output: string | null;
  processNodeId: string | null;
  processNodeName?: string;
  kind: "agent" | "http" | "data_sanitization" | "transform" | "wait" | "approval" | "artifact" | "signal" | "subprocess" | "compensation";
  input: string | null;
  traceparent: string | null;
  metrics: WorkerExecutionMetrics;
  worker: Record<string, unknown> | null;
  routing: ModelRoutingDecision | null;
  agent: {
    id: string;
    name: string;
    role: string;
    model: string | null;
    runtime: AgentRuntime;
    runtimeConfig: AgentRuntimeConfig;
    specialists: SpecialistExecutionSnapshot[];
    promptVersion: string;
    definitionVersion: string;
    registryPromptId: string | null;
    registryPromptVersion: number | null;
  };
}

export interface WorkerExecutionMetrics {
  durationMs?: number;
  modelDurationMs?: number;
  modelCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  toolCalls?: number;
  model?: string;
  provider?: string;
  toolSchemaVersion?: string;
  energyJoules?: number;
}

export type ModelRouterStrategy = "balanced" | "performance" | "efficiency";

export interface ModelRouterPolicy {
  enabled: boolean;
  strategy: ModelRouterStrategy;
  minContextTokens: number;
  minQualityScore: number;
  minBatteryPercent: number;
  maxTemperatureC: number;
  allowUnknownProfiles: boolean;
}

export interface ModelBenchmark {
  samples: number;
  outputTokens: number;
  modelDurationMs: number;
  tokensPerSecond: number;
  joulesPer1kTokens: number | null;
  lastObservedAt: string;
}

export interface NodeModelProfile {
  name: string;
  provider?: string;
  contextWindow?: number;
  sizeBytes?: number;
  parameterCount?: number;
  parameterSize?: string;
  quantization?: string;
  capabilities?: string[];
  qualityScore?: number;
  discoveredAt?: string;
  profileKnown: boolean;
  benchmark: ModelBenchmark | null;
}

export interface ModelRoutingDecision {
  dataPolicy?: {
    version: 1; phase: "classify" | "answer"; categories: DataCategory[];
    uncertain: boolean; cloudAllowed: boolean; contextSha256: string | null;
    endpoint: string; reasons: string[];
  };
  schemaVersion: 1;
  selectedAt: string;
  strategy: ModelRouterStrategy;
  requestedModel: string | null;
  selectedModel: string | null;
  nodeId: string;
  nodeName: string;
  alternativesConsidered: number;
  fallbackFrom: { nodeId: string; model: string | null } | null;
  reasons: string[];
  signals: {
    freeSlots: number;
    cpuPercent: number | null;
    memoryPercent: number | null;
    temperatureC: number | null;
    batteryPercent: number | null;
    onBattery: boolean;
    contextWindow: number | null;
    qualityScore: number | null;
    sizeBytes: number | null;
    parameterCount: number | null;
    tokensPerSecond: number | null;
    joulesPer1kTokens: number | null;
    benchmarkSamples: number;
    profileKnown: boolean;
  };
}

export type DataCategory = "personal" | "commercial" | "medical" | "important" | "secret";
export interface ModelDataPolicy {
  nodeId: string; model: string; endpoint: string; zone: "internal" | "cloud" | "unclassified";
  allowedCategories: DataCategory[]; updatedBy: string; updatedAt: string;
}
export interface RequestDataPolicy {
  version: number; contextSha256: string | null; blockReason: string | null;
  verdict: { categories: DataCategory[]; uncertain: boolean; cloudAllowed: boolean; reasons: string[] } | null;
}
export type QueueHint = {
  stageId: string;
  reason: "worker_unavailable" | "worker_busy" | "scheduler_capacity" | "runtime_missing" | "model_missing" | "embeddings_missing";
};

export interface Run {
  queueHint?: QueueHint;
  stopReason?: "authorization_lost";
  dataPolicy?: RequestDataPolicy | null;
  id: string;
  name: string;
  input: string;
  status: RunStatus;
  executionMode: SchedulerMode;
  priority: number;
  approvalRequired: boolean;
  resultDestination: ResultDestination;
  artifactPath: string | null;
  artifactBasePath: string | null;
  traceId: string;
  replayOfRunId: string | null;
  evaluationGroupId: string | null;
  variantName: string | null;
  knowledgeCollectionIds: string[];
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  process: {
    instanceId: string;
    processId: string;
    name: string;
    version: number;
    result?: {source: "instance"; text?: string};
  } | null;
  stages: Stage[];
}

export interface NodeMetrics {
  cpuPercent?: number;
  memoryPercent?: number;
  gpuPercent?: number;
  batteryPercent?: number;
  onBattery?: boolean;
  temperatureC?: number;
  vramUsedMb?: number;
  powerWatts?: number;
}

export interface ComputeNode {
  modelDataPolicies?: ModelDataPolicy[];
  id: string;
  name: string;
  platform: string;
  architecture: string;
  endpoint: string;
  models: string[];
  embeddingModels: string[];
  modelProfiles: NodeModelProfile[];
  labels: Record<string, string>;
  agentRuntimes: AgentRuntime[];
  agentRuntimeProfiles: Array<"tool_loop_v1" | "specialist_team_v1">;
  cpuCores: number;
  memoryMb: number;
  vramMb: number;
  gpu: string;
  maxConcurrency: number;
  usedConcurrency: number;
  region: string;
  residencyDomain: string;
  release: {
    id: string | null;
    artifactDigest: string | null;
    keyId: string | null;
    verified: boolean;
    provenanceSha256: string | null;
    rolloutRing: string;
  };
  trustKind: "shared_token" | "runtime_attested" | "hardware_attested";
  credentialState: "active" | "wipe_pending" | "wiped" | "revoked";
  attestation: {
    provider: "play_integrity" | "app_attest" | null;
    applicationId: string | null;
    attestedAt: string | null;
    environment: "development" | "production" | null;
    hardwareBacked: boolean;
  } | null;
  runtimeAttestation: {
    provider: string | null;
    keyId: string | null;
    workloadIdentity: string | null;
    attestedAt: string | null;
    expiresAt: string | null;
    verified: boolean;
    hardwareBacked: boolean;
  } | null;
  wipe: {
    generation: number;
    requestedAt: string | null;
    reason: string | null;
    acknowledgedAt: string | null;
    revokedAt: string | null;
  };
  status: "online" | "sleeping" | "offline";
  metrics: NodeMetrics;
  lastSeen: string;
}

export interface EdgeControlCommand {
  schemaVersion: 1;
  action: "none" | "wipe";
  generation: number;
  requestedAt: string | null;
  reason: string | null;
}

export interface KnowledgeCollection {
  dataProtected?: boolean;
  id: string;
  name: string;
  description: string;
  embeddingModel: string;
  chunkSize: number;
  chunkOverlap: number;
  topK: number;
  documentCount: number;
  readyDocuments: number;
  failedDocuments?: number;
  attentionDocuments?: number;
  indexingDocuments?: number;
  documentsUpdatedAt?: string | null;
  publicationsUpdatedAt?: string | null;
  chunkCount: number;
  embeddedChunks: number;
  pendingJobs: number;
  embeddingWorkers: number;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeDocument {
  publication?: { revisionSha256: string; isPublic: boolean; updatedBy: string | null; updatedAt: string | null };
  id: string;
  collectionId: string;
  collectionName: string | null;
  embeddingModel: string | null;
  name: string;
  sourceUri: string | null;
  mediaType: string;
  contentSha256: string;
  status: "pending" | "indexing" | "ready" | "failed" | "review_required";
  extraction?: {
    state: string; revision: string | null; reportSha256: string | null;
    report: { schemaVersion: "document-extraction.v1"; profile: string; textCharacters: number; totalPages: number | null;
      emptyPages: number[]; omittedParts: string[]; features: string[]; reviewRequired: boolean; fidelity: "not_assessed" } | null;
    review: { actor: string; reviewedAt: string; decision: "use_extracted_text_only"; reason: string } | null;
  };
  error: string | null;
  parseError?: string | null;
  originalSha256?: string | null;
  hasOriginal?: boolean;
  pageCount?: number;
  chunkCount: number;
  embeddedCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeDocumentPreview extends KnowledgeDocument {
  content: string;
  pages: Array<{ pageNumber: number; charStart: number; charEnd: number }>;
  chunks: Array<{ id: string; ordinal: number; content: string; charStart: number; charEnd: number;
    pageNumber: number | null; contentSha256: string }>;
}

export interface KnowledgeSource {
  retrievalId: string;
  stageAttempt?: number;
  stageId: string;
  createdAt: string;
  marker: string;
  excerpt: string;
  content?: string;
  provenance: {
    projectId: string; collectionId: string; collectionName: string;
    documentId: string; documentName: string; documentSha256: string;
    sourceUri: string | null; originalSha256?: string | null;
    chunkId: string; chunkOrdinal: number; charStart: number; charEnd: number; chunkSha256: string;
    pageNumber?: number | null;
    extraction?: { profile: string; reportSha256: string; extractionRevision: string; reviewSha256: string | null;
      decision: "use_extracted_text_only" | null; emptyPageCount: number | null; omittedPartsCount: number | null; features: string[]; fidelity: "not_assessed" };
  };
}

export interface MemoryEntry {
  lifecycle: {
    lineageId: string;
    version: number;
    status: "active";
    owner: {kind: "project"; id: string};
    scope: {kind: "project"} | {kind: "agent"; agentId: string}
      | {kind: "report-claim"; agentId: string; processId: string; processVersion: number};
    purpose: "reference" | "task-context" | "internal-report";
    writer: string;
    source: "manual" | "correction" | "report-claim.v1" | "legacy";
    retention: {rule: "until-removed"} | {rule: "deadline"; expiresAt: string};
  };
  provenance?: {
    profile: "report-claim.v1";
    runId: string;
    claimId: string;
    revision: number;
    citations: Array<{marker: string; documentId: string; chunkId: string}>;
  };
  id: string;
  kind: "working" | "episodic";
  content: string;
  contentSha256: string;
  agentId: string | null;
  agentName: string | null;
  expiresAt: string | null;
  explicitlySaved: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeOverview {
  memoryRevision?: string;
  collections: KnowledgeCollection[];
  counts: {
    collections: number;
    documents: number;
    readyDocuments: number;
    chunks: number;
    embeddedChunks: number;
    pendingJobs: number;
    activeMemory: number;
  };
}

export interface KnowledgeSnapshot extends KnowledgeOverview {
  documents: KnowledgeDocument[];
  memory: MemoryEntry[];
}

export interface CreateKnowledgeCollectionRequest {
  name: string;
  description?: string;
  embeddingModel: string;
  chunkSize?: number;
  chunkOverlap?: number;
  topK?: number;
}

export interface IngestKnowledgeDocumentRequest {
  name: string;
  sourceUri?: string;
  mediaType?: string;
  content: string;
}

export interface UploadKnowledgeDocumentRequest {
  name: string;
  sourceUri?: string;
  mediaType: string;
  contentBase64: string;
}

export type SaveMemoryRequest = {
  content: string;
  agentId?: string | null;
} & ({kind: "working"; ttlSeconds?: number} | {kind: "episodic"; ttlSeconds?: never});

export interface LocalModelInfo {
  name: string;
  sizeBytes: number | null;
  modifiedAt: string | null;
}

export type LocalWorkerPoolStatus = "starting" | "ready" | "degraded" | "stopped";

export interface LocalWorkerPool {
  id: string;
  name: string;
  model: string;
  workers: number;
  desiredWorkers: number;
  readyWorkers: number;
  concurrency: number;
  webEnabled: boolean;
  status: LocalWorkerPoolStatus;
  createdAt: string;
  workerNames: string[];
}

export interface LocalWorkerLauncherSnapshot {
  available: boolean;
  reason: string | null;
  runtime: "docker-desktop-kubernetes";
  workerImage: string;
  modelBaseUrl: string;
  maxWorkersPerLaunch: number;
  defaultWebEnabled: boolean;
  models: LocalModelInfo[];
  modelDiscoveryError: string | null;
  pools: LocalWorkerPool[];
}

export interface LaunchLocalWorkersRequest {
  name: string;
  model: string;
  workers: number;
  concurrency: number;
  webEnabled: boolean;
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  model: string | null;
  registryPromptId: string | null;
  registryPromptVersion: number | null;
  runtime: AgentRuntime;
  runtimeConfig: AgentRuntimeConfig;
  isBuiltIn: boolean;
  createdAt: string;
  updatedAt: string;
  totalRuns: number;
  activeRuns: number;
  lastRunAt: string | null;
}

export type CredentialType = "http_header" | "api_key";

export interface CredentialScope {
  kind: "project" | "mcp";
  serverNamespaces: string[];
  toolPatterns: string[];
  risks: McpToolRisk[];
  allowCatalog: boolean;
  expiresAt: string | null;
}

export interface CredentialSummary {
  id: string;
  name: string;
  type: CredentialType;
  fields: string[];
  scope: CredentialScope;
  invalidScope?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AgatRole = "admin" | "designer" | "operator" | "viewer" | "auditor";

export interface AuthUser {
  subject: string;
  username: string;
  email: string | null;
  roles: AgatRole[];
  projectIds: string[];
  activeProjectId: string;
  local: boolean;
  authenticationMode?: "legacy" | "local" | "oidc";
  principalKind?: "user" | "service";
  globalProjectAccess?: boolean;
  scopes?: string[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  processCount: number;
  agentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectFleetPolicy {
  homeRegion: string;
  allowedRegions: string[];
  residencyDomain: string;
  queueName: string;
  maxQueuedTasks: number;
  maxRunningTasks: number;
  revision: number;
}

export interface FleetQueueStat {
  queueName: string;
  region: string;
  status: RunStatus;
  count: number;
}

export interface CoordinatorReplica {
  instanceId: string;
  region: string;
  residencyDomain: string;
  stateStoreDriver: "sqlite" | "postgresql";
  status: "ready" | "stale";
  startedAt: string;
  lastSeen: string;
}

export interface WorkerRelease {
  id: string;
  version: string;
  artifactDigest: string;
  manifest: Record<string, unknown>;
  manifestSha256: string;
  keyId: string;
  signature: string;
  provenance: Record<string, unknown> | null;
  provenanceSha256: string | null;
  provenanceKeyId: string | null;
  provenanceVerified: boolean;
  status: "active" | "revoked";
  createdBy: string;
  issuedAt: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRollout {
  id: string;
  projectId: string;
  releaseId: string;
  version: string;
  artifactDigest: string;
  fallbackReleaseId: string | null;
  fallbackVersion: string | null;
  fallbackArtifactDigest: string | null;
  region: string;
  ring: string;
  percentage: number;
  revision: number;
  status: "active";
  updatedAt: string;
}

export interface FleetSnapshot {
  generatedAt: string;
  cell: {
    instanceId: string;
    region: string;
    residencyDomain: string;
    stateStoreDriver: "sqlite" | "postgresql";
    haReady: boolean;
  };
  projectId: string;
  policy: ProjectFleetPolicy;
  queues: FleetQueueStat[];
  replicas: CoordinatorReplica[];
  releases: WorkerRelease[];
  rollouts: WorkerRollout[];
  auditExport: {
    pending: number;
    delivering: number;
    delivered: number;
    dead: number;
    deadLetters: number;
    oldestPendingAt: string | null;
    retention: {
      deliveredDays: number;
      dlqDays: number;
      lastRunAt: string | null;
    } | null;
  };
}

export interface RegisterWorkerReleaseRequest {
  manifest: {
    schemaVersion: 1;
    releaseId: string;
    version: string;
    artifactDigest: string;
    platforms: string[];
    issuedAt: string;
    expiresAt?: string | null;
    metadata?: Record<string, string>;
  };
  keyId: string;
  signature: string;
  provenance?: {
    statement: {
      schemaVersion: 1;
      policyId: string;
      subjectDigest: string;
      ociRepository: string;
      predicateType: "https://slsa.dev/provenance/v1";
      builderId: string;
      buildType: string;
      sourceRepository: string;
      sourceCommit: string;
      sigstoreBundleSha256: string;
      verifiedAt: string;
      expiresAt: string;
    };
    keyId: string;
    signature: string;
  };
}

export interface CreateCredentialRequest {
  name: string;
  type: CredentialType;
  data: Record<string, string>;
  scope: CredentialScope;
}

export interface ProcessDefinition {
  id: string;
  name: string;
  description: string;
  isTemplate: boolean;
  status: "draft" | "published";
  draftGraph: ProcessGraph;
  draftRevision: string;
  publishedVersion: number;
  publishedForm?: {name: string; title: string};
  hasUnpublishedChanges: boolean;
  versions: Array<{ version: number; publishedAt: string }>;
  totalInstances: number;
  activeInstances: number;
  lastStartedAt: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface ProcessInstance {
  id: string;
  processId: string;
  processName: string;
  processVersion: number;
  runId: string;
  runName: string;
  input: string;
  status: RunStatus;
  currentNode: {
    id: string;
    type: ProcessNodeType;
    name: string;
  } | null;
  activeNodes: Array<{ id: string; type: ProcessNodeType; name: string }>;
  pendingSignals: Array<{ name: string; correlationKey: string | null; expiresAt: string | null }>;
  compensations: Array<{ processNodeId: string; sequence: number; status: string; error: string | null }>;
  embeddedSubprocesses: Array<{
    id: string;
    processId: string;
    processVersion: number;
    status: RunStatus;
    runtime: "embedded";
    linkStatus: string;
    createdAt: string;
    completedAt: string | null;
  }>;
  loopCounts: Record<string, number>;
  currentIteration: number;
  maxIterations: number | null;
  transitionCount: number;
  runtime: "database" | "temporal" | "embedded";
  workflowId: string | null;
  replayOfInstanceId: string | null;
  replayMode: "safe" | "live";
  compensationError: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface StageApproval {
  kind: "stage";
  modelReviewRequired?: boolean;
  stageId: string;
  runId: string;
  runName: string;
  agentName: string;
  summary: string;
  form?: ProcessApprovalForm;
  mode?: "approval" | "input";
  input?: string;
}

export interface McpToolApproval {
  kind: "mcp_tool";
  callId: string;
  stageId: string;
  runId: string;
  runName: string;
  agentName: string;
  summary: string;
  toolName: string;
  risk: McpToolRisk;
  riskTier: McpRiskTier;
  policy: McpToolPolicy;
  requiredApprovals: number;
  approvalCount: number;
  approvers: string[];
  policyVersion: number;
  policySha256: string;
  policyRuleId: string | null;
  policyReason: string;
  arguments: Record<string, unknown>;
  previewDiff: Array<Record<string, unknown>>;
  createdAt: string;
  expiresAt?: string | null;
}

export type Approval = StageApproval | McpToolApproval;

export type ApprovalDecision = "approve" | "reject";

export type ApprovalDecisionResult = "waiting_approval" | "recorded" | "blocked";

export interface ApprovalDecisionInput {
  decision: ApprovalDecision;
  modelConfirmation?: import("./lib/modelReview").ConfirmModelReview;
  comment?: string;
  reason?: string;
  formData?: ProcessFormData;
}

export type McpDefaultPolicy = "deny" | "approval" | "auto";
export type McpToolPolicy = "allow" | "approval" | "deny";
export type McpToolRisk = "read" | "write" | "destructive" | "unknown";
export type McpRiskTier = "low" | "elevated" | "high" | "critical";
export type McpPolicyEffect = "allow" | "approval" | "deny";

export interface McpRiskDecision {
  tier: McpRiskTier;
  effect: McpPolicyEffect;
  approvals: 0 | 1 | 2;
}

export interface McpPolicyRule {
  id: string;
  description: string;
  match: {
    serverNamespaces: string[];
    toolPatterns: string[];
    risks: McpToolRisk[];
  };
  decision: McpRiskDecision;
}

export interface McpPolicyDocument {
  schemaVersion: 1;
  name: string;
  defaults: Record<McpToolRisk, McpRiskDecision>;
  rules: McpPolicyRule[];
}

export interface McpPolicyDecision extends McpRiskDecision {
  legacyPolicy: McpToolPolicy;
  ruleId: string | null;
  reason: string;
  policyVersion: number;
  policySha256: string;
}

export interface McpEmergencyDenyState {
  revision: string | null;
  enabled: boolean;
  reason: string;
  actor: string | null;
  changedAt: string | null;
  pendingCallsDenied: number;
  executingCalls: number;
}

export interface McpPolicySnapshot {
  version: number;
  sha256: string;
  document: McpPolicyDocument;
  actor: string;
  createdAt: string;
  emergencyDeny: McpEmergencyDenyState;
}

export interface McpPolicyPreview {
  baseVersion: number;
  baseSha256: string;
  candidateSha256: string;
  document: McpPolicyDocument;
  changed: boolean;
  summary: {
    toolsEvaluated: number;
    toolsChanged: number;
    newlyAllowed: number;
    newlyDenied: number;
    approvalsIncreased: number;
    approvalsDecreased: number;
  };
  changes: Array<{
    serverId: string;
    serverName: string;
    namespace: string;
    toolName: string;
    publicName: string;
    risk: McpToolRisk;
    before: McpPolicyDecision;
    after: McpPolicyDecision;
  }>;
}
export type McpToolCallStatus = "waiting_approval" | "executing" | "completed" | "failed" | "rejected" | "expired";
export type McpTransport = "http" | "wasi" | "container";

export interface McpSandboxEgressRule {
  ip: string;
  port: number;
}

export interface McpSandboxProfile {
  tool: {
    name: string;
    title?: string | null;
    description?: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: Record<string, unknown> | null;
    annotations?: Record<string, unknown> | null;
  };
  moduleBase64?: string | null;
  moduleSha256?: string | null;
  image?: string | null;
  command?: string[];
  timeoutSeconds?: number;
  cpuMillis?: number;
  memoryMiB?: number;
  egress?: McpSandboxEgressRule[];
  profileSha256?: string;
}

export interface McpTool {
  nameConflict?: boolean;
  name: string;
  publicName: string;
  title: string | null;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: Record<string, unknown> | null;
  risk: McpToolRisk;
  riskTier: McpRiskTier;
  legacyPolicy: McpToolPolicy;
  policy: McpToolPolicy;
  policyOverride: McpToolPolicy | null;
  decision: McpPolicyDecision;
  requiredApprovals: number;
  policyVersion: number;
  policySha256: string;
  policyReason: string;
}

export interface McpServer {
  connector?: { rateLimit?: { scope: string; windowSeconds: number; starts: number } } | null;
  settingsRevision?: string;
  removalRevision?: string;
  managedStdio?: boolean;
  requiresToolReview?: boolean;
  id: string;
  name: string;
  namespace: string;
  transport: McpTransport;
  endpoint: string;
  sandbox: (Omit<McpSandboxProfile, "moduleBase64"> & { moduleBase64?: never }) | null;
  credentialId: string | null;
  hasCredential: boolean;
  enabled: boolean;
  trustAnnotations: boolean;
  allowInsecureHttp: boolean;
  protocolVersion: string;
  defaultPolicy: McpDefaultPolicy;
  catalogTtlSeconds: number;
  catalogScope: "public" | "private";
  catalogExpiresAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  tools: McpTool[];
  totalCalls: number;
  waitingCalls: number;
  createdAt: string;
  updatedAt: string;
}

export interface McpToolCall {
  callId: string;
  runId: string;
  stageId: string;
  serverId: string;
  serverName: string;
  transport: McpTransport;
  sandboxProfileSha256: string | null;
  toolName: string;
  publicName: string;
  risk: McpToolRisk;
  riskTier: McpRiskTier;
  legacyPolicy: McpToolPolicy;
  policy: McpToolPolicy;
  requiredApprovals: number;
  approvalCount: number;
  approvers: string[];
  policyVersion: number;
  policySha256: string;
  policyRuleId: string | null;
  policyReason: string;
  status: McpToolCallStatus;
  arguments: Record<string, unknown>;
  previewDiff: Array<Record<string, unknown>>;
  resultSha256: string | null;
  resultBytes: number | null;
  error: string | null;
  decisionActor: string | null;
  decisionAt: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface McpOverview {
  httpAccess?: { projectId: string; enabled: boolean; revision: number };
  enabled: boolean;
  sandbox: {
    enabled: boolean;
    available: boolean;
    reason: string | null;
    namespace: string;
    wasiImage: string;
    runtimeClass: string | null;
    networkPolicyEnforced: boolean;
  } | null;
  servers: McpServer[];
  recentCalls: McpToolCall[];
  policy: McpPolicySnapshot;
}

export interface SaveMcpServerRequest {
  expectedPolicyRevision?: number;
  expectedSettingsRevision?: string;
  confirmToolDefinition?: boolean;
  name: string;
  namespace: string;
  transport: McpTransport;
  endpoint?: string;
  sandbox?: McpSandboxProfile | null;
  credentialId: string | null;
  enabled: boolean;
  trustAnnotations: boolean;
  allowInsecureHttp: boolean;
  defaultPolicy: McpDefaultPolicy;
  catalogTtlSeconds: number;
}

export interface AgatEvent {
  id: number;
  runId: string | null;
  stageId: string | null;
  nodeId: string | null;
  level: "debug" | "info" | "warn" | "error" | string;
  type: string;
  message: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

export interface Artifact {
  id: string;
  runId: string;
  stageId: string | null;
  name: string;
  kind: "result" | "stage_output" | "agent_artifact" | string;
  mediaType: string;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  rendering?: { format?: string; profile?: string; contentSha256?: string; sourceArtifactId?: string; sourceSha256?: string;
    documentSha256?: string; rendererSha256?: string; origin?: string } | null;
  sourceArtifactId?: string | null;
  storageState?: string;
  deletedAt?: string | null;
}

export type ReportDecisionKind = "accepted" | "rework_requested";
export interface ReportDecisionBinding {
  artifactId: string; sourceSha256: string; runId: string; stageId: string;
  processInstanceId: string; processId: string; processVersion: number;
  graphSha256: string; inputSha256: string; schemaSha256: string;
}
export interface ReportDecisionRecord {
  factCheck?: import("../../coordinator/src/report-fact-check").ReportFactCheck;
  id: string; profile: "business-report-decision.v1"; artifactId: string; sourceSha256: string;
  runId: string; revision: number; decision: ReportDecisionKind; reason: string; actor: string;
  binding: ReportDecisionBinding; reworkTaskId: string | null; createdAt: string;
}
export interface ReportDecisionHistory {
  artifactId: string; sourceSha256: string; sourceReady: boolean; revision: number;
  decisions: ReportDecisionRecord[]; nextBeforeRevision: number | null;
}
export interface ReportReworkTask {
  factCheck?: import("../../coordinator/src/report-fact-check").ReportFactCheck;
  id: string; kind: "business_report_rework"; execution: "manual"; title: string;
  state: "open" | "superseded"; decisionId: string; artifactId: string; sourceSha256: string;
  runId: string; sourceAvailable: boolean; reason: string; requestedBy: string;
  binding: ReportDecisionBinding; createdAt: string;
}
export interface RecordReportDecisionRequest {
  factCheck?: import("../../coordinator/src/report-fact-check").ReportFactCheck;
  requestId: string; expectedSha256: string; expectedRevision: number; decision: ReportDecisionKind; reason: string;
}
export interface RecordReportDecisionResponse {
  decision: ReportDecisionRecord; reworkTask: ReportReworkTask | null; created: boolean;
}

export interface ReportEvalCandidateSource extends Omit<ReportDecisionBinding, "stageId"> {
  projectId: string; reportStageId: string; decisionId: string; decisionRevision: number;
  decision: ReportDecisionKind; reason: string; agentStageId: string; agentId: string;
  promptSha256: string; definitionSha256: string; requestedModel: string | null;
  runtime: string; runtimeProfile: string; observedOutputSha256: string;
}
export interface ReportEvalCandidate {
  profile: "business-report-eval-candidate.v1"; purpose: "development"; holdoutEligible: false; referenceReviewRequired: true;
  replay: { automatic: false; scope: "single_agent"; context: "requires_review" };
  source: ReportEvalCandidateSource;
  example: { name: string; input: string; referenceOutput: ""; requiredTerms: string[]; forbiddenTerms: string[]; knowledgeCollectionIds: string[] };
  observedOutput: string;
  currentKnowledgeSnapshot: { schemaVersion: number; collectionIds: string[]; missingCollectionIds: string[]; fingerprint: string };
  contentSha256: string;
}
export interface ReportEvalImportRequest {
  requestId: string; expectedSha256: string; expectedRevision: number; expectedCandidateSha256: string;
  name: string; description: string; referenceOutput: string; rubric: EvalRubricCriterion[]; reviewConfirmed: true;
}
export interface ReportEvalImportReceipt {
  datasetId: string; datasetVersion: 1; datasetContentSha256: string; candidateSha256: string; created: boolean;
}
export interface ReportEvalImportLineage {
  profile: "business-report-eval-import.v1"; purpose: "development"; holdoutEligible: false; reviewConfirmed: true;
  source: Omit<ReportEvalCandidateSource, "reason">; candidateSha256: string; referenceSha256: string;
  actorSha256: string; requestSha256: string;
}

export interface RunDecisionObservation {
  stageId: string;
  profileSha256: string | null;
  inputSha256?: string | null;
  callerTimeoutMs?: number | null;
  context?: {
    kind: "choice" | "boolean" | "score";
    question: string;
    options: Array<{ id: string; description: string; abstain: boolean; value?: boolean | number }>;
  } | null;
  observation: {
    mode: "shadow";
    fallback: "primary";
    status: "ok" | "abstain" | "error" | "unavailable";
    reason: string;
    reusedFromStageId?: string;
    callerTiming?: { schemaVersion: "agat.decision.caller-timing.v1"; clock: "monotonic";
      boundary: "local_http_call"; durationMs: number };
    result?: {
      value?: string | boolean | number | null;
      selectedOptionId?: string | null;
      selectedProbability?: number;
      margin?: number;
      durationMs?: number;
      inputSha256?: string;
      runtimeVersion?: string;
      model?: { repository?: string; revision?: string };
      calibration?: { status?: string; temperature?: number };
      policy?: { minProbability?: number; minMargin?: number };
      distribution?: Array<{ id: string; probability: number; logit: number }>;
    };
  };
}

export type { ActionReceipt, ActionReconciliation } from "../../coordinator/src/action-reconciliation";

export interface RunHttpAction {
  receipt: import("../../coordinator/src/action-reconciliation").ActionReceipt | null;
  stageId: string;
  kind: "http" | "compensation";
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" | null;
  key: string | null;
  attempts: number;
  startedAt: string | null;
  outcome: "executing" | "retry_pending" | "response_received" | "unknown";
}

export interface RunHttpPage {
  actions: RunHttpAction[];
  nextBefore: string | null;
}

export interface RunMcpAction {
  sandboxCleanup?: "pending" | "missing" | "review" | "not_started" | "requested";
  receipt: import("../../coordinator/src/action-reconciliation").ActionReceipt | null;
  callId: string;
  stageId: string;
  publicName: string;
  startedAt: string;
  outcome: "executing" | "response_received" | "unknown";
}

export interface RunMcpPage {
  actions: RunMcpAction[];
  nextBefore: string | null;
}

export interface RunTrace {
  run: Run;
  events: AgatEvent[];
  artifacts: Artifact[];
  manifest: ExecutionManifest;
  comparison: EvaluationComparison | null;
  goldenEvaluation: {
    experimentId: string;
    experimentName: string;
    itemId: string;
    runKind: "candidate" | "model_judge";
    datasetId: string;
    datasetVersion: number;
    promptId: string;
    promptVersion: number;
    minQualityScore: number;
    qualityScore: number | null;
    qualitySource: "deterministic" | "human" | "model_judge" | null;
    gates: GoldenEvalGates;
  } | null;
  decisionObservations?: RunDecisionObservation[];
  decisionCallerAccounting?: {
    schemaVersion: "agat.decision.caller-inventory.v1";
    scope: "caller_operation_intents";
    stages: Array<{ stageId: string; coverage: "complete" | "legacy_gap" | "replay";
      assignments: Array<{ assignmentId: string; stageAttempt: number; negotiated: boolean; intent: boolean;
        returned: { callerTiming: NonNullable<RunDecisionObservation["observation"]["callerTiming"]>;
          status: RunDecisionObservation["observation"]["status"]; reason: string } | null;
        outcome: "returned" | "unnegotiated" | "no_intent_recorded" | "intent_pending" | "return_missing" | "data_gap" }> }>;
  };
  decisionAssignmentHistory?: {
    schemaVersion: "agat.decision.shadow-assignment-inventory.v1";
    scope: "coordinator_shadow_assignments";
    stages: Array<{ stageId: string; coverage: "complete" | "legacy_gap" | "replay";
      assignments: Array<{ assignmentId: string; stageAttempt: number; profileSha256: string; inputSha256: string;
        callerTimeoutMs: number; observation: RunDecisionObservation["observation"] | null;
        outcome: "recorded" | "pending" | "ended_without_observation" }> }>;
  };
  decisionStageInventory?: {
    schemaVersion: "agat.decision.shadow-stage-inventory.v1";
    scope: "stored_shadow_stages";
    stages: Array<{ stageId: string; stageStatus: StageStatus; assigned: boolean;
      observationRecorded: boolean; profileSha256: string | null; inputSha256: string | null; callerTimeoutMs: number | null }>;
  };
  truncated: boolean;
  tracePolicy: {
    rawReasoningStored: false;
    observableProgressStored: boolean;
    exactInputsStored: boolean;
    exactOutputsStored: boolean;
    toolArguments: "redacted" | "full";
  };
}

export interface ExecutionManifest {
  schemaVersion: 3;
  runId: string;
  traceId: string;
  sourceRunId: string | null;
  inputSha256: string;
  executionMode: SchedulerMode;
  knowledgeCollectionIds: string[];
  createdAt: string;
  stages: Array<{
    stageId: string;
    position: number;
    kind: Stage["kind"];
    processNodeId: string | null;
    stageInputSha256: string | null;
    serverModel?: NonNullable<ReturnType<typeof import("../../coordinator/src/model-manifest").manifestModel>>;
    agent: {
      schemaVersion: 3;
      capturedAt: string;
      source: "run_creation" | "process_queue" | "migration_backfill" | "replay" | "evaluation" | "model_judge";
      id: string;
      name: string;
      role: string;
      systemPrompt: string;
      model: string | null;
      runtime: AgentRuntime;
      runtimeConfig: AgentRuntimeConfig;
      specialists: SpecialistExecutionSnapshot[];
      promptVersion: string;
      definitionVersion: string;
      registryPromptId: string | null;
      registryPromptVersion: number | null;
    };
    worker: Record<string, unknown> | null;
    routing: ModelRoutingDecision | null;
    metrics: WorkerExecutionMetrics;
  }>;
  guarantees: {
    promptAndAgentConfigImmutable: boolean;
    secretsIncluded: boolean;
    externalToolResultsDeterministic: boolean;
    processSideEffectsReplayable: boolean;
  };
  manifestSha256: string;
}

export type EvaluationGate = "pass" | "fail" | "pending" | "not_evaluated";

export interface EvaluationComparison {
  evaluationGroupId: string;
  baselineRunId: string | null;
  runs: Array<{
    runId: string;
    sourceRunId: string | null;
    variantName: string;
    status: RunStatus;
    wallDurationMs: number | null;
    stageDurationMs: number | null;
    modelCalls: number;
    inputTokens: number | null;
    outputTokens: number | null;
    toolCalls: number;
    outputCharacters: number;
    outputSha256: string | null;
    gates: null | {
      completion: EvaluationGate;
      latency: EvaluationGate;
      tokenBudget: EvaluationGate;
      quality: EvaluationGate;
    };
  }>;
  gatePolicy: {
    latencyMetric: string;
    latencyRatioMax: number;
    outputTokenRatioMax: number;
    quality: string;
  };
}

export interface ReplayRunRequest {
  variants: Array<{
    name: string;
    modelOverrides?: Record<string, string | null>;
  }>;
}

export interface ReplayRunResponse {
  evaluationGroupId: string;
  runs: Array<{ id: string; status: RunStatus; variantName: string }>;
}

export type GoldenEvalGate = "pass" | "fail" | "pending";

export interface GoldenEvalGates {
  completion: GoldenEvalGate;
  quality: GoldenEvalGate;
  knowledge: GoldenEvalGate;
  overall: GoldenEvalGate;
}

export interface PromptRegistryVersion {
  version: number;
  content: string;
  contentSha256: string;
  changeNote: string;
  createdBy: string;
  createdAt: string;
  active: boolean;
}

export interface PromptRegistryEntry {
  id: string;
  name: string;
  description: string;
  agentId: string | null;
  agentName: string | null;
  agentBuiltIn: boolean;
  activeVersion: number;
  activeModel: string | null;
  versions: PromptRegistryVersion[];
  createdAt: string;
  updatedAt: string;
}

export interface EvalRubricCriterion {
  id: string;
  label: string;
  description: string;
  weight: number;
}

export interface GoldenEvalExample {
  id: string;
  position: number;
  name: string;
  input: string;
  referenceOutput: string;
  requiredTerms: string[];
  forbiddenTerms: string[];
  knowledgeCollectionIds: string[];
}

export interface GoldenDatasetVersion {
  version: number;
  description: string;
  changeNote: string;
  rubric: EvalRubricCriterion[];
  knowledgeSnapshot: {
    schemaVersion?: number;
    collectionIds?: string[];
    missingCollectionIds?: string[];
    fingerprint?: string;
    reportImport?: ReportEvalImportLineage;
  };
  contentSha256: string;
  createdBy: string;
  createdAt: string;
  examples: GoldenEvalExample[];
  active: boolean;
}

export interface GoldenDataset {
  id: string;
  name: string;
  description: string;
  currentVersion: number;
  versions: GoldenDatasetVersion[];
  createdAt: string;
  updatedAt: string;
}

export interface GoldenEvalReview {
  id: string;
  kind: "human" | "model_judge";
  reviewer: string;
  model: string | null;
  scores: Record<string, number>;
  overallScore: number;
  rationale: string;
  rawOutputSha256: string | null;
  runId: string | null;
  createdAt: string;
}

export interface GoldenEvalItem {
  id: string;
  exampleId: string;
  position: number;
  name: string;
  input?: string;
  referenceOutput?: string;
  requiredTerms: string[];
  forbiddenTerms: string[];
  knowledgeCollectionIds: string[];
  runId: string;
  runStatus: RunStatus;
  runStartedAt: string | null;
  runCompletedAt: string | null;
  output?: string;
  outputCharacters: number;
  outputTruncated?: boolean;
  outputSha256: string | null;
  metrics: WorkerExecutionMetrics;
  deterministicScore: number | null;
  deterministicDetails: Array<{ kind: string; term: string; pass: boolean }>;
  judgeRunId: string | null;
  judgeStatus: RunStatus | null;
  judgeError: string | null;
  candidateError?: string;
  humanScore: number | null;
  judgeScore: number | null;
  qualityScore: number | null;
  qualitySource: "deterministic" | "human" | "model_judge" | null;
  reviews?: GoldenEvalReview[];
}

export interface GoldenEvalExperiment {
  staleCandidate?: boolean;
  staleJudge?: boolean;
  id: string;
  name: string;
  status: "queued" | "running" | "scoring" | "completed" | "failed";
  datasetId: string;
  datasetName: string;
  datasetVersion: number;
  agentId: string;
  agentName: string;
  promptId: string;
  promptName: string;
  promptVersion: number;
  model: string | null;
  minQualityScore: number;
  knowledgeSnapshot: { collectionIds?: string[]; fingerprint?: string };
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  items: GoldenEvalItem[];
  qualityScore: number | null;
  gates: GoldenEvalGates;
  knowledgeDrift: boolean;
  currentKnowledgeFingerprint: string;
  counts: {
    total: number;
    queued: number;
    running: number;
    completed: number;
    failed: number;
    scored: number;
    humanReviewed: number;
    judgeReviewed: number;
  };
}

export interface EvalSnapshot {
  generatedAt: string;
  prompts: PromptRegistryEntry[];
  datasets: GoldenDataset[];
  experiments: GoldenEvalExperiment[];
  counts: {
    prompts: number;
    promptVersions: number;
    datasets: number;
    datasetVersions: number;
    experiments: number;
    passingExperiments: number;
  };
}

export interface CreateGoldenDatasetRequest {
  name: string;
  description: string;
  changeNote?: string;
  rubric: Array<Partial<EvalRubricCriterion> & Pick<EvalRubricCriterion, "label">>;
  examples: Array<{
    name?: string;
    input: string;
    referenceOutput?: string;
    requiredTerms?: string[];
    forbiddenTerms?: string[];
    knowledgeCollectionIds?: string[];
  }>;
}

export interface CreateEvalExperimentRequest {
  name: string;
  datasetId: string;
  datasetVersion: number;
  agentId: string;
  promptId: string;
  promptVersion: number;
  model: string | null;
  minQualityScore: number;
}

export type OpenRouterFormat = "json_schema" | "answer_tool";
export interface ModelConnection {
  recipient: string;
  consentReference?: string;
  reference: string; name: string; provider: string; model: string; enabled: boolean; local: boolean; revision: number;
}
export interface ModelSpend {
  spentMicros: number|string;
  confirmedMicros?: number|string;
  heldMicros?: number|string;
}

export interface ModelCallSummary {
  runSpend?: ModelSpend;
  interrupted?: true;
  id: string;
  connection_id: string;
  run_id: string;
  revision: number;
  status: "reserved" | "blocked" | "settled" | "unknown" | "failed_settled" | "failed_unknown";
  charged_micros: number;
  created_at: string;
  details: {
    model?: string;
    provider?: string;
    actualModel?: string;
    skillId?: string;
    actualProvider?: string;
    requestId?: string;
    providerFailure?: import("../../coordinator/src/model-provider-error").ProviderFailure;
    serverTools?: "reported" | "unverified";
    answerFormat?: OpenRouterFormat;
    reservation?: {kind:"local"|"fixed"; reservedMicros:number} | {
      kind:"tokens"; reservedMicros:number; inputMicros:number; outputMicros:number;
      inputLimit:number; outputLimit:number;
    };
    reconciliation?: {
      source:"tokens"|"amount"; reservedMicros:number; recordedAt:string;
      priorStatus?:"reserved"|"unknown"|"failed_unknown";
      inputTokens?:number; outputTokens?:number; receiptSha256:string;
    };
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    contextLimit?: string;
    budget?: { contextWindow: number; maxTokens: number; estimatedInputTokens: number; requestBytes: number };
  };
}
export type ModelArchiveChange = { restore: false } | { restore: true; apiKey?: string };
export type ModelBudget = {budgetRevision:number; budgetMicros:number; runMicros:number};

export interface ModelRegistry extends ModelSpend {
  openRouterFormats?: OpenRouterFormat[];
  calls: ModelCallSummary[];
  callFilter?: "all"|"held";
  nextBefore?: string|null;
  remotes: Array<{id:string;name:string;skill:string;skillId:string;tenant:string|null;endpoint:string;cardSha256:string}>;
  endpoints: string[]; budgetMicros: number; runMicros: number; budgetRevision?: number;
  connections: Array<ModelConnection & ModelSpend & {
    id: string; endpoint: string; upstream?: string; hasKey: boolean; budgetMicros: number;
    answerFormat?: OpenRouterFormat;
    archive?: {at:string; requiresKey:boolean};
    skillId?: string; tenant?: string | null; priceMicros?: number;
    inputMicros?: number; outputMicros?: number;
    contextWindow?: number; maxTokens: number;
  }>;
}
export interface Overview {
  oidcAccess?: Pick<AuthUser, "subject" | "roles" | "projectIds" | "globalProjectAccess">;
  localAccess?: Pick<AuthUser, "subject" | "roles" | "scopes" | "projectIds" | "globalProjectAccess">;
  reportPack?: import("./processPacks").ProcessPackInstallation | null;
  reportExampleEventId?: number;
  reportExampleAllowed?: boolean;
  reportUsageEnabled?: boolean;
  reportOpeningEnabled?: boolean;
  modelConnections?: ModelConnection[];
  deployment?: import("../../coordinator/src/deployment-contract").DeploymentSnapshot;
  hasRunSubscriptions?: boolean;
  generatedAt: string;
  project: ProjectSummary | null;
  processRuntime: {
    mode: "database" | "temporal";
    connected: boolean;
    namespace: string | null;
    taskQueue: string | null;
  };
  scheduler: {
    mode: SchedulerMode;
    globalMaxConcurrency: number;
    activeLeases: number;
  };
  modelRouter: {
    policy: ModelRouterPolicy;
    profiledModels: number;
    benchmarkedModels: number;
    lastBenchmarkAt: string | null;
  };
  counts: {
    queued: number;
    activeRuns: number;
    waitingApprovals: number;
    completedRuns: number;
    failedRuns: number;
    totalRuns: number;
    agents: number;
    readyAgents: number;
    nodes: number;
    onlineNodes: number;
    models: number;
    totalModels: number;
    processes: number;
    publishedProcesses: number;
    activeProcessInstances: number;
  };
  agents: Agent[];
  credentials: CredentialSummary[];
  processes: ProcessDefinition[];
  processInstances: ProcessInstance[];
  linkedInstance?: ProcessInstance | null;
  runs: Run[];
  nodes: ComputeNode[];
  models: string[];
  approvals: Approval[];
  mcp: McpOverview;
  knowledge: KnowledgeOverview;
  events: AgatEvent[];
}

export interface CreateRunRequest {
  publicModelContext?: string[];
  name: string;
  input: string;
  executionMode: SchedulerMode;
  priority: number;
  approvalRequired: boolean;
  agentIds: string[];
  resultDestination: ResultDestination;
  artifactPath: string;
  knowledgeCollectionIds: string[];
}

export interface CreateAgentRequest {
  name: string;
  role: string;
  systemPrompt: string;
  model: string | null;
  runtime: AgentRuntime;
  runtimeConfig: AgentRuntimeConfig;
}

export interface CreateProcessRequest {
  name: string;
  description: string;
  graph?: ProcessGraph;
  templateId?: string;
  catalogTemplateId?: string;
  catalogTemplateVersion?: number;
  templateBindings?: Record<string, string>;
  isTemplate?: boolean;
}

export interface ProcessTemplateCatalog {
  version: number;
  categories: Array<{
    id: string;
    name: string;
    description: string;
    inclusion: string;
    requirements: string[];
    metrics: string[];
  }>;
  templates: Array<{
    id: string;
    version: number;
    categoryId: string;
    name: string;
    description: string;
    priority: "P0" | "P1" | "P2";
    roadmapId: string;
    ownerRole: string;
    trigger: string;
    inputs: string[];
    inputExample: string;
    outcome: string;
    boundary: string;
    requirements: string[];
    acceptance: string[];
    exceptions: string[];
    roles: Array<{ id: string; name: string; responsibility: string }>;
    stages: Array<{ id: string; name: string; roleId?: string; instruction: string }>;
    graph: ProcessGraph;
  }>;
}

export interface UpdateProcessRequest {
  expectedDraftRevision: string;
  name: string;
  description: string;
  graph: ProcessGraph;
  isTemplate?: boolean;
}

export interface ProcessInputFile { fieldId?: string; name: string; contentBase64: string }

export interface StartProcessRequest {
  publicModelContext?: string[];
  inputIsPublic?: boolean;
  dataCategories?: DataCategory[];
  input: string;
  files?: ProcessInputFile[];
  version?: number;
  startMode?: "queue" | "now";
  priority: number;
  resultDestination: ResultDestination;
  artifactPath: string;
  startNodeId?: string;
  knowledgeCollectionIds?: string[];
}

export interface TestProcessNodeResult {
  kind: "queued" | "evaluated" | "passthrough";
  runId: string | null;
  status: string;
  output: string;
  branch: ProcessBranch | null;
}

export interface ProcessVersionDocument {
  processId: string;
  version: number | "draft";
  name: string;
  description: string;
  graph: ProcessGraph;
  publishedAt: string | null;
}

export interface ProcessVersionDiff {
  processId: string;
  from: number | "draft";
  to: number | "draft";
  summary: {
    addedNodes: number;
    removedNodes: number;
    changedNodes: number;
    addedEdges: number;
    removedEdges: number;
    metadataChanged: boolean;
  };
  entries: Array<{
    kind: "node_added" | "node_removed" | "node_changed" | "edge_added" | "edge_removed" | "metadata_changed";
    id: string;
    before: unknown;
    after: unknown;
  }>;
}

export interface ScheduleDelivery {
  started: number;
  skippedOverlap: number;
  missedWindow: number;
  latest: { scheduledAt: string; startedAt: string;
    status: "running" | "completed" | "failed" | "cancelled" | "terminated" | "continued" | "timed_out" | "paused" | "unknown" } | null;
}

export interface ProcessSchedule {
  delivery?: ScheduleDelivery;
  lastVerified?: {runId: string; completedAt: string; version: number} | null;
  /** Opaque concurrency token. A missing token means a pre-upgrade coordinator. */
  editVersion?: string;
  scheduleId: string;
  processId: string;
  projectId: string;
  input: string;
  kind: "interval" | "cron" | "calendar";
  everySeconds: number;
  cronExpression: string;
  calendar: Record<string, unknown> | null;
  timezone: string;
  priority: number;
  paused: boolean;
  knowledgeCollectionIds: string[];
  nextActionTimes: string[];
  recentWorkflowIds: string[];
}

export interface SaveProcessScheduleRequest {
  input: string;
  kind: ProcessSchedule["kind"];
  everySeconds?: number;
  cronExpression?: string;
  calendar?: Record<string, unknown>;
  timezone?: string;
  priority: number;
  paused: boolean;
  knowledgeCollectionIds: string[];
}

export type ProcessWebhookReceipt = {
  kind: "start" | "signal";
  acceptedAt: string;
} & (
  | { outcome: "unmatched" | "unavailable" }
  | { outcome: "matched"; runId: string; version: number; status: RunStatus;
      runtime: "database" | "temporal" | "embedded"; temporalObserved: boolean }
);

export interface ProcessWebhook {
  id: string;
  processId: string;
  name: string;
  kind: "start" | "signal";
  signalName: string | null;
  defaultInput: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface ProcessWebhookSecret extends ProcessWebhook {
  token: string;
}

export type A2AInputMode = string;
export type A2ARemoteAuthMode = "none" | "bearer" | "oauth2_token_exchange";

export type A2ATaskState =
  | "TASK_STATE_UNSPECIFIED"
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_AUTH_REQUIRED";

export interface A2AEndpoint {
  id: string;
  projectId: string;
  agentId: string;
  agentName: string;
  agentRole: string;
  name: string;
  description: string;
  version: string;
  skillId: string;
  skillName: string;
  skillDescription: string;
  tags: string[];
  examples: string[];
  inputModes: A2AInputMode[];
  outputModes: string[];
  knowledgeCollectionIds: string[];
  approvalRequired: boolean;
  streamingEnabled: boolean;
  pushNotificationsEnabled: boolean;
  fileArtifactsEnabled: boolean;
  enabled: boolean;
  priority: number;
  maxInputCharacters: number;
  maxActiveTasks: number;
  maxFileBytes: number;
  maxFiles: number;
  tokenSuffix: string;
  tokenRotatedAt: string;
  createdAt: string;
  updatedAt: string;
  totalTasks: number;
  activeTasks: number;
  lastTaskAt: string | null;
  agentCardUrl?: string;
  interfaceUrl?: string;
}

export interface A2ATaskSummary {
  id: string;
  endpointId: string;
  endpointName: string;
  agentId: string;
  runId: string;
  contextId: string;
  clientMessageId: string;
  state: A2ATaskState;
  traceId: string;
  hasExternalTraceparent: boolean;
  protocolVersion: string;
  adapterVersion: string;
  createdAt: string;
  updatedAt: string;
}

export interface A2ASnapshot {
  directAccess: { projectId: string; enabled: boolean; revision: number };
  pushAccess?: { projectId: string; enabled: boolean; revision: number };
  ingress?: "active" | "local" | "disabled";
  enabled: boolean;
  outboundEnabled: boolean;
  loopbackOutboundAllowed: boolean;
  publicBaseUrl: string;
  protocolVersion: string;
  adapterVersion: string;
  endpoints: A2AEndpoint[];
  tasks: A2ATaskSummary[];
  remotes: A2ARemote[];
  outboundTasks: A2AOutboundTaskSummary[];
  counts: {
    endpoints: number;
    enabledEndpoints: number;
    tasks: number;
    activeTasks: number;
    completedTasks: number;
    failedTasks: number;
    remotes: number;
    enabledRemotes: number;
    outboundTasks: number;
  };
}

export interface SaveA2AEndpointRequest {
  agentId: string;
  name?: string;
  description?: string;
  version?: string;
  skillId?: string;
  skillName?: string;
  skillDescription?: string;
  tags?: string[];
  examples?: string[];
  inputModes?: A2AInputMode[];
  outputModes?: string[];
  knowledgeCollectionIds?: string[];
  approvalRequired?: boolean;
  streamingEnabled?: boolean;
  pushNotificationsEnabled?: boolean;
  fileArtifactsEnabled?: boolean;
  enabled?: boolean;
  priority?: number;
  maxInputCharacters?: number;
  maxActiveTasks?: number;
  maxFileBytes?: number;
  maxFiles?: number;
}

export interface A2AEndpointSecret {
  endpoint: A2AEndpoint;
  accessToken: string;
}

export interface A2ARemote {
  id: string;
  projectId: string;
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
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
  };
  authMode: A2ARemoteAuthMode;
  authSuffix: string;
  tokenEndpointOrigin: string | null;
  enabled: boolean;
  allowFileArtifacts: boolean;
  maxResponseBytes: number;
  totalTasks: number;
  lastTaskAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface A2AOutboundTaskSummary {
  id: string;
  remoteId: string;
  remoteName: string;
  remoteTaskId: string | null;
  contextId: string;
  clientMessageId: string;
  state: A2ATaskState | "AGAT_OUTCOME_UNKNOWN" | "AGAT_NOT_SENT";
  traceId: string;
  delegated: boolean;
  actor: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveA2ARemoteRequest {
  expectedPolicyRevision?: number;
  agentCardUrl: string;
  name?: string;
  skillId?: string;
  enabled?: boolean;
  allowFileArtifacts?: boolean;
  maxResponseBytes?: number;
  auth: {
    mode: A2ARemoteAuthMode;
    bearerToken?: string;
    tokenUrl?: string;
    audience?: string;
    scopes?: string[];
    clientId?: string;
    clientSecret?: string;
  };
}

export interface UpdateA2ARemoteRequest {
  expectedUpdatedAt?: string;
  name?: string;
  enabled?: boolean;
  allowFileArtifacts?: boolean;
  maxResponseBytes?: number;
  auth?: SaveA2ARemoteRequest["auth"];
}

export interface InvokeA2ARemoteRequest {
  expectedPolicyRevision: number;
  expectedUpdatedAt: string;
  message: {
    messageId: string;
    contextId: string;
    role: "ROLE_USER";
    parts: Array<{ text: string; mediaType: "text/plain" }>;
  };
  configuration: {
    acceptedOutputModes: string[];
    historyLength: number;
    returnImmediately: boolean;
  };
}

export interface A2AOutboundInvocationResponse {
  outboundTask: A2AOutboundTaskSummary;
  response: Record<string, unknown>;
}

export type ViewId = "overview" | "runs" | "approvals" | "agents" | "processes" | "knowledge" | "evals" | "tools" | "a2a" | "nodes" | "models" | "fleet";
