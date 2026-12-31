import { WorkerLauncherError } from "./local-workers.js";
import { bridgeCatalogText, isolatedCallText, sandboxText } from "./sandbox-messages.js";
import { randomUUID } from "node:crypto";
import { httpMcpEndpoint, MCP_CONNECTOR_VERSION, MCP_PROTOCOL_VERSION, publicMcpToolName, requireConnector } from "./mcp-connector.js";
import { adapterMessage, httpToolDiagnostic, McpDiagnosticError, sandboxCatalogDiagnostic, sandboxToolDiagnostic } from "./mcp-diagnostics.js";
import { assertCatalogText, assertToolName, checkHttpParameterHeaders, checkMcpCatalogStream, requireDirectExecution, toolAnnotations, toolDescription, toolInputSchema, toolOutputSchema } from "./mcp-catalog.js";
import { requireMcpHttpArguments } from "./mcp-http-arguments.js";
import { TransferPolicyError } from "./project-transfer-policy.js";
import { globMatches } from "./mcp-policy.js";
import { ApprovalConflict } from "./approval-decisions.js";
import { executeBridge, hasStdioProbe, isManagedStdio, STDIO_PROTOCOL, StdioIdentityMismatch, validateBridge } from "./managed-stdio.js";

import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type FetchLike,
  type Tool,
} from "@modelcontextprotocol/client";

import type { CoordinatorTelemetry } from "./telemetry.js";
import {
  normalizeSandboxProfile,
  sandboxCatalogTool,
  sandboxCleanup,
  type SandboxCleanup,
  type SandboxExecution,
  type McpExecutionCheck,
  type McpExecutionPhase,
  type SandboxExecutor,
  type SandboxSnapshot,
} from "./sandbox.js";
import type {
  CredentialScope,
  CreateMcpServerInput,
  McpCatalogTool,
  McpDefaultPolicy,
  McpPolicyDecision,
  McpToolCallResponse,
  McpToolPolicy,
  McpToolRisk,
  McpSandboxProfile,
  McpTransport,
  UpdateMcpServerInput,
} from "./types.js";

export { MCP_PROTOCOL_VERSION, publicMcpToolName };
const MCP_CLIENT_VERSION = "1.7.0";

// Preparation and failure recording may run after credentials expire.
// Neither can invoke a network callback.
export type McpHttpAction = "prepare" | { catalogError: string } | (() => void);

export interface McpGatewayOptions {
  enabled: boolean;
  requestTimeoutSeconds: number;
  maxResponseBytes: number;
  approvalTtlSeconds: number;
}

export interface McpServerConnection {
  id: string;
  projectId: string;
  name: string;
  namespace: string;
  transport: McpTransport;
  endpoint: string;
  sandbox: McpSandboxProfile | null;
  credentialId: string | null;
  credential: null | {
    type: string;
    updatedAt?: string;
    data: Record<string, string>;
    scope: CredentialScope;
  };
  enabled: boolean;
  trustAnnotations: boolean;
  allowInsecureHttp: boolean;
  defaultPolicy: McpDefaultPolicy;
  catalogTtlSeconds: number;
  catalog: McpCatalogTool[];
  catalogIssue?: string;
  invalidBinding?: boolean;
  credentialUnavailable?: boolean;
  settingsRevision?: string;
  updatedAt?: string;
  catalogFailed?: boolean;
}

export interface ResolvedMcpLeaseTool {
  nodeId: string;
  leaseId: string;
  runId: string;
  stageId: string;
  projectId: string;
  traceparent: string | null;
  server: McpServerConnection;
  tool: McpCatalogTool;
  publicName: string;
  risk: McpToolRisk;
  policy: McpToolPolicy;
  decision: McpPolicyDecision;
}

export interface StoredMcpCall {
  callId: string;
  expiresAt?: string;
  status: McpToolCallResponse["status"];
  result?: unknown;
  error?: string;
  requiredApprovals?: number;
  approvalCount?: number;
  approvers?: string[];
  isNew?: boolean;
}

export interface McpCallRequest {
  nodeId: string;
  leaseId: string;
  publicName: string;
  clientCallId: string;
  arguments: Record<string, unknown>;
  traceparent?: string | null;
}

// Snapshot exactly the JSON that will be encrypted and used for execution.
// JSON.stringify silently turns non-finite numbers into null and drops undefined.
function callArguments(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("arguments должен быть JSON-объектом");
  }
  try {
    return JSON.parse(JSON.stringify(value, (key, item: unknown) => {
      if (/[\uD800-\uDFFF]/u.test(key) || (typeof item === "string" && /[\uD800-\uDFFF]/u.test(item)) ||
          (typeof item === "number" && (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))) ||
          ["bigint", "undefined", "function", "symbol"].includes(typeof item)) throw new Error();
      return item;
    }));
  } catch {
    throw new Error("Некорректные arguments. Нужен JSON с корректным Unicode и конечными числами. Большие целые передайте строками.");
  }
}

export interface McpApprovalExecution extends ResolvedMcpLeaseTool {
  callId: string;
  arguments: Record<string, unknown>;
}

export interface McpApprovalResult {
  call: StoredMcpCall;
  execution: McpApprovalExecution | null;
}

export interface McpDecisionActor {
  subject: string;
  display: string;
}

export type RecordMcpDecision = (call: StoredMcpCall, snapshot: Record<string, unknown>) => void;

export interface McpCatalogCleanup {
  readonly projectId: string;
  readonly serverId: string;
  readonly probeId: string;
  readonly sandboxProfileSha256: string;
}

interface CatalogProbe {
  readonly id: string;
  readonly onCleanup: (report: SandboxCleanup) => void;
}

function cleanupAudit() {
  let cleanup: SandboxCleanup | undefined;
  return {
    observe(report: SandboxCleanup) {
      cleanup = sandboxCleanup(cleanup ? undefined : report);
    },
    record(submitted: boolean, blockedBeforeSubmit: boolean, write: (report: SandboxCleanup) => void) {
      if (!cleanup) return;
      const inconsistent = (submitted && cleanup.job === "not_submitted") ||
        (blockedBeforeSubmit && cleanup.job !== "not_submitted");
      try { write(inconsistent ? sandboxCleanup() : cleanup); }
      catch { console.warn("Не удалось записать состояние очистки sandbox"); }
    },
  };
}

export interface McpGatewayStore {
  getMcpPolicySnapshot(projectId: string): { emergencyDeny: { enabled: boolean } };
  listMcpServers(projectId: string): Array<Record<string, unknown>>;
  createMcpServer(input: CreateMcpServerInput, projectId: string, actor?: string): Record<string, unknown>;
  updateMcpServer(id: string, input: UpdateMcpServerInput, projectId: string, actor?: string): Record<string, unknown> | null;
  deleteMcpServer(id: string, projectId: string, expectedRevision?: string, actor?: string): boolean;
  setMcpToolPolicy(serverId: string, toolName: string, policy: McpToolPolicy, projectId: string, actor?: string): Record<string, unknown> | null;
  withMcpHttp(server: McpServerConnection, expected: number | undefined, action: McpHttpAction, callId?: string): number;
  dueMcpServerIds(limit?: number): string[];
  getMcpServerConnection(id: string, projectId?: string): McpServerConnection | null;
  saveMcpCatalog(id: string, tools: McpCatalogTool[], ttlMs: number, cacheScope: string, expected?: McpServerConnection): void;
  saveMcpCatalogError(id: string, message: string, expected?: McpServerConnection): void;
  revokeStdioProbe(id: string, project: string, revision: string, reason?: "interrupted"): void;
  recordMcpCatalogCleanup?(probe: McpCatalogCleanup, report: SandboxCleanup): void;
  beginMcpToolCall(input: McpCallRequest & {
    approvalTtlSeconds: number;
    executionTtlSeconds: number;
  }): McpApprovalResult | null;
  getMcpToolCallForLease(nodeId: string, leaseId: string, callId: string): StoredMcpCall | null;
  approveMcpToolCall(
    callId: string,
    projectId: string,
    actor: McpDecisionActor,
    executionTtlSeconds: number,
    recordDecision?: RecordMcpDecision,
  ): McpApprovalResult | null;
  rejectMcpToolCall(
    callId: string,
    projectId: string,
    actor: McpDecisionActor,
    recordDecision?: RecordMcpDecision,
  ): StoredMcpCall | null;
  cancelMcpToolCallForLease(nodeId: string, leaseId: string, callId: string): StoredMcpCall | null;
  completeMcpToolCall(callId: string, result: unknown, profile?: McpSandboxProfile | null): void;
  failMcpToolCall(callId: string, message: string, phase?: McpExecutionPhase): void;
  recordMcpSandboxCleanup?(callId: string, report: SandboxCleanup): void;
  assertMcpToolCallExecutable(callId: string, phase?: McpExecutionPhase): void;
}

export interface McpCatalogResult {
  tools: McpCatalogTool[];
  ttlMs: number;
  cacheScope: string;
}

type HttpDispatch = ((start: () => void) => void) & { readonly startedAt?: number };

export interface McpUpstreamClient {
  listTools(server: McpServerConnection, assertAllowed?: McpExecutionCheck,
    dispatch?: HttpDispatch, probe?: CatalogProbe): Promise<McpCatalogResult>;
  callTool(
    server: McpServerConnection,
    tool: McpCatalogTool,
    argumentsValue: Record<string, unknown>,
    assertAllowed?: McpExecutionCheck,
    callId?: string,
    dispatch?: HttpDispatch,
    onCleanup?: SandboxExecution["onCleanup"],
  ): Promise<unknown>;
}

export interface NormalizedMcpServerInput {
  name: string;
  namespace: string;
  transport: McpTransport;
  endpoint: string;
  sandbox: McpSandboxProfile | null;
  catalog: McpCatalogTool[];
  credentialId: string | null;
  enabled: boolean;
  trustAnnotations: boolean;
  allowInsecureHttp: boolean;
  defaultPolicy: McpDefaultPolicy;
  catalogTtlSeconds: number;
}

function boundedInteger(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.trunc(value)))
    : fallback;
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} обязателен`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${field}: максимум ${maxLength} символов`);
  return normalized;
}

export function normalizeMcpServerInput(
  input: CreateMcpServerInput,
  current?: McpServerConnection,
): NormalizedMcpServerInput {
  if (input.connectorVersion !== undefined && input.connectorVersion !== MCP_CONNECTOR_VERSION) {
    throw new McpDiagnosticError("connector");
  }
  const name = requiredText(input.name ?? current?.name, "Название MCP-сервера", 100);
  const namespace = requiredText(input.namespace ?? current?.namespace, "Namespace", 24).toLowerCase();
  if (!/^[a-z][a-z0-9_]{0,23}$/.test(namespace)) {
    throw new Error("Namespace должен начинаться с буквы и содержать только a-z, 0-9 и _");
  }
  const transport = input.transport ?? current?.transport ?? "http";
  if (!(transport === "http" || transport === "wasi" || transport === "container")) {
    throw new Error("Неизвестный transport MCP-сервера");
  }
  let sandbox: McpSandboxProfile | null = null;
  let endpoint: string;
  let catalog: McpCatalogTool[];
  let allowInsecureHttp: boolean;
  if (transport === "http") {
    const endpointValue = requiredText(input.endpoint ?? (current?.transport === "http" ? current.endpoint : undefined), "Endpoint", 2_000);
    allowInsecureHttp = input.allowInsecureHttp ?? (current?.transport === "http" ? current.allowInsecureHttp : false);
    endpoint = httpMcpEndpoint(endpointValue, allowInsecureHttp);
    catalog = current?.transport === "http" && current.namespace === namespace ? current.catalog : [];
  } else {
    sandbox = normalizeSandboxProfile(transport, input.sandbox, current?.transport === transport ? current.sandbox ?? undefined : undefined);
    endpoint = `sandbox://${transport}/${sandbox.profileSha256}`;
    allowInsecureHttp = false;
    catalog = [sandboxCatalogTool(sandbox, publicMcpToolName(namespace, sandbox.tool.name))];
  }
  const defaultPolicy = input.defaultPolicy ?? current?.defaultPolicy ?? "deny";
  if (!(["deny", "approval", "auto"] as const).includes(defaultPolicy)) {
    throw new Error("Неизвестная default policy MCP-сервера");
  }
  const credentialId = input.credentialId === undefined
    ? current?.credentialId ?? null
    : input.credentialId === null || input.credentialId === ""
      ? null
      : requiredText(input.credentialId, "Credentials", 100);
  if (sandbox && isManagedStdio(sandbox)) {
    validateBridge(sandbox, credentialId);
    // A disabled profile ends its verified generation. Also check the
    // previous state on re-enable: retained servers and older installations
    // may still have a catalog while disabled.
    catalog = current?.enabled && input.enabled !== false && current.sandbox?.profileSha256 === sandbox.profileSha256
      && current.namespace === namespace ? current.catalog : [];
  }
  // An operator may rename or disable a quarantined server before
  // restoring its definition. No tools can be republished by such edits.
  if (current?.catalogIssue && !input.sandbox && transport === current.transport) {
    catalog = [];
  } else {
    requireConnector({
      namespace, transport, endpoint, credentialId, sandbox, allowInsecureHttp,
      protocolVersion: isManagedStdio(sandbox) ? STDIO_PROTOCOL : MCP_PROTOCOL_VERSION,
    }, catalog);
  }
  return {
    name,
    namespace,
    transport,
    endpoint,
    sandbox,
    catalog,
    credentialId,
    enabled: input.enabled ?? current?.enabled ?? true,
    trustAnnotations: input.trustAnnotations ?? current?.trustAnnotations ?? transport !== "http",
    allowInsecureHttp,
    defaultPolicy,
    catalogTtlSeconds: boundedInteger(input.catalogTtlSeconds ?? current?.catalogTtlSeconds, 30, 86_400, 300),
  };
}

export function normalizeMcpServerPatch(
  input: UpdateMcpServerInput,
  current: McpServerConnection,
): ReturnType<typeof normalizeMcpServerInput> {
  return normalizeMcpServerInput({
    connectorVersion: input.connectorVersion,
    name: input.name ?? current.name,
    namespace: input.namespace ?? current.namespace,
    transport: input.transport ?? current.transport,
    endpoint: input.endpoint ?? (current.transport === "http" ? current.endpoint : undefined),
    sandbox: input.sandbox,
    credentialId: input.credentialId === undefined ? undefined : input.credentialId,
    enabled: input.enabled ?? current.enabled,
    trustAnnotations: input.trustAnnotations ?? current.trustAnnotations,
    allowInsecureHttp: input.allowInsecureHttp ?? current.allowInsecureHttp,
    defaultPolicy: input.defaultPolicy ?? current.defaultPolicy,
    catalogTtlSeconds: input.catalogTtlSeconds ?? current.catalogTtlSeconds,
  }, current);
}

export function mcpToolRisk(
  annotations: Record<string, unknown> | null,
  trustAnnotations: boolean,
): McpToolRisk {
  if (!trustAnnotations || !annotations) return "unknown";
  if (annotations.destructiveHint === true) return "destructive";
  if (annotations.readOnlyHint === true) return "read";
  if (annotations.idempotentHint === true) return "write";
  return "unknown";
}

export function effectiveMcpPolicy(
  defaultPolicy: McpDefaultPolicy,
  override: McpToolPolicy | null,
  risk: McpToolRisk,
): McpToolPolicy {
  if (override) return override;
  if (defaultPolicy === "deny") return "deny";
  if (defaultPolicy === "approval") return "approval";
  return risk === "read" ? "allow" : "approval";
}

export function normalizeCatalogTools(namespace: string, tools: readonly Tool[]): McpCatalogTool[] {
  const seenNames = new Set<string>();
  const seenPublicNames = new Set<string>();
  const normalized: McpCatalogTool[] = [];
  for (const raw of tools) {
    assertCatalogText(raw);
    assertToolName(raw?.name);
    requireDirectExecution(raw);
    checkHttpParameterHeaders(raw.inputSchema);
    if (seenNames.has(raw.name)) throw new McpDiagnosticError("duplicate");
    if (raw.title !== undefined && (typeof raw.title !== "string" || raw.title.length > 200)) {
      throw new McpDiagnosticError("longTitle");
    }
    const publicName = publicMcpToolName(namespace, raw.name);
    if (seenPublicNames.has(publicName)) throw new McpDiagnosticError("collision");
    seenNames.add(raw.name);
    seenPublicNames.add(publicName);
    normalized.push({
      name: raw.name,
      publicName,
      title: raw.title ?? null,
      description: toolDescription(raw.description),
      inputSchema: toolInputSchema(raw.inputSchema),
      outputSchema: raw.outputSchema === undefined ? null : toolOutputSchema(raw.outputSchema),
      annotations: raw.annotations === undefined ? null : toolAnnotations(raw.annotations),
    });
  }
  return normalized.sort((left, right) => left.publicName.localeCompare(right.publicName));
}

// Catalog offers must apply the same restrictions as the eventual dispatch.
// This check only needs scope metadata, never a decrypted credential.
export function mcpScopeRestriction(
  scope: CredentialScope,
  namespace: string,
  tool?: { name: string; risk: McpToolRisk },
): "scope" | "namespace" | "riskScope" | "toolScope" | null {
  if (scope.kind === "project") return null;
  if (scope.kind !== "mcp" || (scope.expiresAt !== null && !(Date.parse(scope.expiresAt) > Date.now()))) return "scope";
  if (!scope.serverNamespaces.includes(namespace)) return "namespace";
  if (tool && !scope.risks.includes(tool.risk)) return "riskScope";
  if (tool && !scope.toolPatterns.some(pattern => globMatches(pattern, tool.name))) return "toolScope";
  return null;
}

export function scopedMcpServerCredential(
  server: McpServerConnection,
  operation: "catalog" | "tool",
  tool?: McpCatalogTool,
): McpServerConnection {
  if (server.credentialUnavailable) throw new McpDiagnosticError("credentialUnavailable");
  if (!server.credential) return server;
  const scope = server.credential.scope;
  if (!scope || server.transport !== "http" && scope.kind !== "mcp") throw new McpDiagnosticError("credentials");
  if (operation === "tool" && !tool) throw new Error("Для проверки scope отсутствует MCP tool");
  const issue = mcpScopeRestriction(scope, server.namespace, operation === "tool" && tool
    ? { name: tool.name, risk: mcpToolRisk(tool.annotations, server.trustAnnotations) }
    : undefined);
  if (issue) throw new McpDiagnosticError(issue);
  if (operation === "catalog" && scope.kind === "mcp" && !scope.allowCatalog) return { ...server, credential: null };
  return server;
}

function credentialHeaders(server: McpServerConnection, operation: "catalog" | "tool", tool?: McpCatalogTool): HeadersInit {
  const scoped = scopedMcpServerCredential(server, operation, tool);
  if (!scoped.credential) return {};
  if (scoped.credential.type === "api_key") {
    const apiKey = scoped.credential.data.apiKey;
    if (!apiKey) throw new McpDiagnosticError("key");
    return { Authorization: `Bearer ${apiKey}` };
  }
  if (scoped.credential.type === "http_header") {
    const headerName = scoped.credential.data.headerName;
    const headerValue = scoped.credential.data.headerValue;
    if (!headerName || !headerValue) throw new McpDiagnosticError("header");
    if (isReservedMcpCredentialHeader(headerName)) {
      throw new McpDiagnosticError("reserved");
    }
    return { [headerName]: headerValue };
  }
  throw new McpDiagnosticError("credentials");
}

const RESERVED_MCP_HEADERS = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "host",
  "mcp-method",
  "mcp-name",
  "mcp-protocol-version",
  "mcp-session-id",
  "traceparent",
  "tracestate",
  "transfer-encoding",
  "x-mcp-header",
]);

export function isReservedMcpCredentialHeader(name: string): boolean {
  return RESERVED_MCP_HEADERS.has(name.toLowerCase());
}

function boundedFetch(maxResponseBytes: number, dispatch: HttpDispatch | undefined,
  stop: AbortController, checkDeadline: () => void, checkCredential: () => void, catalog: boolean): FetchLike {
  // Discovery has its own byte limit. The following operation shares one
  // limit across all pages and resumption GETs, including overlapping reads.
  const operation = { bytes: 0 };
  let phase = { bytes: 0 };
  return async (url, init) => {
    checkDeadline();
    const signal = init?.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal;
    const method = new Headers(init?.headers).get("mcp-method");
    if (method === "tools/list" || method === "tools/call") phase = operation;
    const counter = phase;
    // The SDK can issue discovery and several catalog requests for a single
    // operation. Check each handoff separately, before sending credentials.
    const response = await new Promise<Response>((resolve,reject) => {
      const start = () => {
        // The permission check may have waited for a concurrent edit.
        checkCredential();
        checkDeadline();
        signal.throwIfAborted();
        void fetch(url,{ ...init,signal,redirect:"error" }).then(resolve,reject);
      };
      try {
        if (dispatch) dispatch(start);
        else start();
      } catch (error) {
        // A local denial also ends SSE resumption. Otherwise the SDK
        // retries the GET until the deadline and hides the original cause.
        stop.abort(error instanceof McpDiagnosticError || error instanceof TransferPolicyError
          ? error : new McpDiagnosticError(catalog ? "sync" : "call"));
        throw error;
      }
    });
    // A resumption GET is parsed as SSE by the SDK for every successful
    // status, including 202, regardless of the response Content-Type.
    const resume = init?.method === "GET";
    const oversized = () => {
      const error = new McpDiagnosticError(catalog ? "oversized" : "callLimit");
      stop.abort(error);
      return error;
    };
    const contentLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
    if (contentLength > maxResponseBytes - counter.bytes) {
      const error = oversized();
      void response.body?.cancel().catch(() => undefined);
      throw error;
    }
    if (!response.body) return response;
    // Even when the SDK consumes an HTTP error as plain text, keep the
    // fatal UTF-8 check. Only parse payloads that it will treat as JSON/SSE.
    const contentType = !response.ok || (!resume && response.status === 202) ? null
      : resume ? "text/event-stream" : response.headers.get("content-type");
    const inspect = catalog ? checkMcpCatalogStream(contentType, stop) : null;
    const boundedBody = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        checkDeadline();
        counter.bytes += chunk.byteLength;
        if (counter.bytes > maxResponseBytes) throw oversized();
        inspect?.(chunk);
        controller.enqueue(chunk);
      },
      flush() { inspect?.(); },
    }), { signal });
    return new Response(boundedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

export class SdkMcpUpstreamClient implements McpUpstreamClient {
  constructor(
    private readonly options: Pick<McpGatewayOptions, "requestTimeoutSeconds" | "maxResponseBytes">,
    private readonly sandbox?: SandboxExecutor,
  ) {}

  private async useClient<T>(
    server: McpServerConnection,
    credentialOperation: "catalog" | "tool",
    tool: McpCatalogTool | undefined,
    dispatch: HttpDispatch | undefined,
    operation: (client: Client, verifyList: (count: number) => Pick<McpCatalogResult, "cacheScope" | "ttlMs">,
      signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const client = new Client({ name: "agat-mcp-gateway", version: MCP_CLIENT_VERSION }, {
      versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } },
      inputRequired: { autoFulfill: false },
      enforceStrictCapabilities: true,
    });
    // Fetch, discovery, paging, and SSE retries must all finish within
    // one deadline. The SDK's own request timers are per exchange.
    const catalog = credentialOperation === "catalog";
    const timeoutMs = this.options.requestTimeoutSeconds * 1_000;
    const until = (dispatch?.startedAt ?? performance.now()) + timeoutMs;
    const stop = new AbortController();
    const expire = () => stop.abort(new McpDiagnosticError("deadline"));
    const checkDeadline = () => {
      if (performance.now() >= until) expire();
      stop.signal.throwIfAborted();
    };
    const transport = new StreamableHTTPClientTransport(new URL(server.endpoint), {
      requestInit: { headers: credentialHeaders(server, credentialOperation, tool), redirect: "error" },
      fetch: boundedFetch(this.options.maxResponseBytes, dispatch, stop, checkDeadline,
        () => scopedMcpServerCredential(server, credentialOperation, tool), catalog),
    });
    // Inspect each page before the SDK aggregates tools. A cursor can repeat
    // even when the server returns different tools on each page.
    let entries = 0;
    let complete = false;
    let invalidated = false;
    let ttlMs = 86_400_000;
    let privateCatalog = false;
    if (catalog) {
      const seenCursors = new Set<string>();
      transport.onmessage = (message) => {
        if ("method" in message && message.method === "notifications/tools/list_changed") invalidated = true;
        if (!("result" in message) || !Array.isArray(message.result.tools)) return;
        const cursor = message.result.nextCursor;
        if (typeof cursor === "string") {
          if (seenCursors.has(cursor)) {
            stop.abort(new McpDiagnosticError("incomplete"));
            return;
          }
          seenCursors.add(cursor);
        }
        entries += message.result.tools.length;
        complete = cursor === undefined;
        ttlMs = Math.min(ttlMs, boundedInteger(message.result.ttlMs, 30_000, 86_400_000, server.catalogTtlSeconds * 1_000));
        privateCatalog ||= message.result.cacheScope !== "public";
      };
    }
    // During discovery the pinned SDK awaits transport.onclose and has
    // not yet installed the regular request cancellation handler.
    let connected = false;
    const closeProbe = () => { void transport.close().catch(() => undefined); };
    checkDeadline();
    const timer = setTimeout(expire, Math.max(0, until - performance.now()));
    stop.signal.addEventListener("abort", closeProbe, { once: true });
    try {
      try {
        await client.connect(transport, { timeout: timeoutMs, signal: stop.signal });
      } finally {
        stop.signal.removeEventListener("abort", closeProbe);
      }
      checkDeadline();
      connected = true;
      const result = await operation(client, (count) => {
        checkDeadline();
        if (invalidated) throw new McpDiagnosticError("changed");
        if (!complete || count !== entries) throw new McpDiagnosticError("incomplete");
        return { ttlMs, cacheScope: privateCatalog ? "private" : "public" };
      }, stop.signal);
      checkDeadline();
      return result;
    } catch (error) {
      checkDeadline();
      if (error instanceof McpDiagnosticError || error instanceof TransferPolicyError) throw error;
      if (!connected) throw new McpDiagnosticError("discover");
      throw new McpDiagnosticError(catalog ? "list" : "call");
    } finally {
      clearTimeout(timer);
      stop.abort();
      await client.close().catch(() => undefined);
    }
  }

  async listTools(server: McpServerConnection, assertAllowed?: McpExecutionCheck,
    dispatch?: HttpDispatch, probe?: CatalogProbe): Promise<McpCatalogResult> {
    if ((server.transport ?? "http") !== "http") {
      if (server.sandbox && isManagedStdio(server.sandbox)) {
        if (!this.sandbox || !assertAllowed) throw new Error(bridgeCatalogText.probe);
        if (server.credentialId || server.credential) throw new Error(bridgeCatalogText.credentials);
        const { serverSha256 } = await executeBridge(this.sandbox, server.sandbox, probe?.id ?? randomUUID(),
          { mode: "catalog" }, assertAllowed, this.options.maxResponseBytes, probe?.onCleanup);
        // An unchanged refresh preserves existing grants. A version change
        // followed by a rollback must never restore a previously issued one.
        const last = server.catalog[0];
        const revision = !server.catalogFailed && last && hasStdioProbe(server.sandbox, last)
          && last.verifiedStdioServer === serverSha256 ? last.verifiedStdioRevision : randomUUID();
        return {
          tools: [{
            ...sandboxCatalogTool(server.sandbox, publicMcpToolName(server.namespace, server.sandbox.tool.name)),
            verifiedStdioProfile: server.sandbox.profileSha256, verifiedStdioServer: serverSha256,
            verifiedStdioRevision: revision,
          }],
          ttlMs: 86_400_000, cacheScope: "private",
        };
      }
      if (!server.sandbox || server.catalog.length !== 1) throw new Error("Каталог isolated MCP tool повреждён");
      return { tools: server.catalog, ttlMs: 86_400_000, cacheScope: "private" };
    }
    return this.useClient(server, "catalog", undefined, dispatch, async (client, verifyList, signal) => {
      const result = await client.listTools(undefined, {
        cacheMode: "refresh", signal, timeout: this.options.requestTimeoutSeconds * 1_000,
      });
      return {
        ...verifyList(result.tools.length),
        tools: normalizeCatalogTools(server.namespace, result.tools),
      };
    });
  }

  async callTool(
    server: McpServerConnection,
    tool: McpCatalogTool,
    argumentsValue: Record<string, unknown>,
    assertAllowed?: McpExecutionCheck,
    callId?: string,
    dispatch?: HttpDispatch,
    onCleanup?: SandboxExecution["onCleanup"],
  ): Promise<CallToolResult> {
    requireDirectExecution(tool);
    if ((server.transport ?? "http") !== "http") {
      if (!this.sandbox) throw new Error(sandboxText.unconfigured);
      if (!server.sandbox || !callId) throw new Error("Sandbox execution context неполон");
      if (isManagedStdio(server.sandbox)) {
        if (!assertAllowed || server.credential || server.credentialId || !hasStdioProbe(server.sandbox, tool)) {
          throw new Error(isolatedCallText.context);
        }
        const { result } = await executeBridge(this.sandbox, server.sandbox, callId,
          { mode: "call", args: argumentsValue, serverSha256: tool.verifiedStdioServer },
          assertAllowed, this.options.maxResponseBytes, onCleanup);
        return result as CallToolResult;
      }
      return this.sandbox.execute({
        callId,
        transport: server.transport as Exclude<McpTransport, "http">,
        profile: server.sandbox,
        arguments: argumentsValue,
        credential: server.credential ? { type: server.credential.type, data: server.credential.data } : null,
        maxResponseBytes: this.options.maxResponseBytes,
        assertAllowed: assertAllowed ?? (() => undefined),
        onCleanup,
      }) as Promise<CallToolResult>;
    }
    checkHttpParameterHeaders(tool.inputSchema);
    // Keep the checked snapshot while the SDK negotiates the connection.
    const snapshot = callArguments(argumentsValue);
    requireMcpHttpArguments(server, snapshot);
    return this.useClient(server, "tool", tool, dispatch, (client, _verifyList, signal) => {
      assertAllowed?.();
      return client.callTool({
        name: tool.name,
        arguments: snapshot,
      }, {
        signal, timeout: this.options.requestTimeoutSeconds * 1_000,
        toolDefinition: {
          name: tool.name,
          ...(tool.title ? { title: tool.title } : {}),
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema as Tool["inputSchema"],
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        },
      });
    });
  }
}

interface McpSyncExpected {
  expectedPolicyRevision?: number;
  expectedSettingsRevision: string;
  expectedTransport?: "http" | "stdio";
}

const gatewayStopping = "Координатор останавливается. Новые операции MCP временно недоступны.";

export class McpGateway {
  private active = 0;
  private stopping?: Promise<void>;
  private drained?: () => void;

  // An HTTP connection can go away before its tool, cleanup or catalog
  // write finishes. Keep the store alive until the last admitted operation.
  shutdown(): Promise<void> {
    return this.stopping ??= new Promise<void>(resolve => {
      if (!this.active) resolve();
      else this.drained = resolve;
    });
  }

  private assertAccepting(): void {
    if (this.stopping) throw new WorkerLauncherError(503, gatewayStopping);
  }

  private async track<T>(start: () => Promise<T>): Promise<T> {
    this.assertAccepting();
    this.active++;
    try {
      return await start();
    } finally {
      this.active--;
      if (!this.active) this.drained?.();
    }
  }

  private readonly upstream: McpUpstreamClient;

  constructor(
    private readonly store: McpGatewayStore,
    private readonly telemetry: CoordinatorTelemetry,
    private readonly options: McpGatewayOptions,
    upstream?: McpUpstreamClient,
    private readonly sandbox?: SandboxExecutor,
  ) {
    this.upstream = upstream ?? new SdkMcpUpstreamClient(options, sandbox);
  }

  sandboxSnapshot(): SandboxSnapshot | null {
    const state = this.sandbox?.snapshot();
    return state && this.stopping ? { ...state, available: false, reason: gatewayStopping } : state ?? null;
  }

  listServers(projectId: string): Array<Record<string, unknown>> {
    this.assertAccepting();
    return this.store.listMcpServers(projectId);
  }

  async createServer(input: CreateMcpServerInput, projectId: string, actor?: string): Promise<Record<string, unknown>> {
    return this.track(async () => {
      if (!this.options.enabled) throw new Error("MCP gateway выключен");
      const created = this.store.createMcpServer(input, projectId, actor);
      await this.syncServer(String(created.id),projectId,{
        expectedSettingsRevision:String(created.settingsRevision),
        expectedPolicyRevision:created.transport === "http" ? input.expectedPolicyRevision : undefined,
      }).catch(() => undefined);
      return this.store.listMcpServers(projectId).find((server) => server.id === created.id) ?? created;
    });
  }

  updateServer(id: string, input: UpdateMcpServerInput, projectId: string, actor?: string): Record<string, unknown> | null {
    this.assertAccepting();
    if (!this.options.enabled) throw new Error("MCP gateway выключен");
    return this.store.updateMcpServer(id, input, projectId, actor);
  }

  deleteServer(id: string, projectId: string, expectedRevision?: string, actor?: string): boolean {
    this.assertAccepting();
    return this.store.deleteMcpServer(id, projectId, expectedRevision, actor);
  }

  setToolPolicy(serverId: string, toolName: string, policy: McpToolPolicy, projectId: string, actor?: string): Record<string, unknown> | null {
    this.assertAccepting();
    if (!(["allow", "approval", "deny"] as const).includes(policy)) throw new Error("Неизвестная policy инструмента");
    return this.store.setMcpToolPolicy(serverId, toolName, policy, projectId, actor);
  }

  private httpDispatch(server: McpServerConnection, startedAt: number, callId?: string, expected?: number) {
    if (server.transport !== "http") return undefined;
    const revision = this.store.withMcpHttp(server, expected, "prepare", callId);
    const dispatch: HttpDispatch = Object.assign((start: () => void) => {
      this.store.withMcpHttp(server, revision, start, callId);
    }, { startedAt });
    return { revision, dispatch };
  }

  syncServer(id: string, projectId?: string, expected?: McpSyncExpected,
    authorize?: (server: McpServerConnection) => void): Promise<Record<string, unknown> | null> {
    return this.track(() => this.syncCatalog(id, projectId, expected, authorize));
  }

  private async syncCatalog(id: string, projectId?: string, expected?: McpSyncExpected,
    authorize?: (server: McpServerConnection) => void): Promise<Record<string, unknown> | null> {
    if (!this.options.enabled) throw new Error("MCP gateway выключен");
    const startedAt = performance.now();
    const server = this.store.getMcpServerConnection(id, projectId);
    if (!server) return null;
    authorize?.(server);
    if (!server.enabled) throw new Error("MCP-сервер выключен");
    if (expected && (server.settingsRevision !== expected.expectedSettingsRevision ||
        (expected.expectedTransport === "http" && server.transport !== "http") ||
        (expected.expectedTransport === "stdio" && (server.transport === "http" || !isManagedStdio(server.sandbox))))) {
      throw new TransferPolicyError("mcp",409,"Настройки MCP изменились. Проверьте адрес сервера заново.");
    }
    if (server.transport === "http" && (server.invalidBinding || server.credentialUnavailable)) {
      // Record a local failure so a full page of bad settings cannot
      // monopolize refreshDueServers. Never contact this destination.
      const error = new McpDiagnosticError(server.credentialUnavailable ? "credentialUnavailable" : "connector");
      this.store.saveMcpCatalogError(id, error.message, server);
      throw error;
    }
    const http = this.httpDispatch(server, startedAt, undefined, expected?.expectedPolicyRevision);
    const dispatch = http?.dispatch;
    // Capture ownership before the probe. Settings and even the server can
    // disappear before the cluster returns its final cleanup response.
    const probe = server.transport === "container" && server.sandbox && isManagedStdio(server.sandbox)
      ? { projectId: server.projectId, serverId: server.id, probeId: randomUUID(),
        sandboxProfileSha256: server.sandbox.profileSha256 } : undefined;
    const cleanup = cleanupAudit();
    let submitted = false;
    let blockedBeforeSubmit = false;
    const interrupted = new WorkerLauncherError(503, bridgeCatalogText.interrupted);
    try {
      if (server.transport !== "http" && server.catalogIssue) throw new Error(server.catalogIssue);
      // A phase-less check from a legacy executor can follow submission,
      // exactly as for an isolated tool call.
      const assertCurrent: McpExecutionCheck = (phase = "submitted") => {
        if (dispatch) return dispatch(() => {});
        if (!isManagedStdio(server.sandbox)) return;
        submitted ||= phase === "submitted";
        if (this.stopping) {
          blockedBeforeSubmit ||= !submitted;
          throw interrupted;
        }
        const current = this.store.getMcpServerConnection(id, server.projectId);
        // A disable/re-enable can happen entirely between two polls, even
        // for an initial probe with no verified generation to compare.
        if (!current?.enabled || current.updatedAt !== server.updatedAt || current.namespace !== server.namespace ||
            current.sandbox?.profileSha256 !== server.sandbox?.profileSha256 ||
            this.store.getMcpPolicySnapshot(server.projectId).emergencyDeny.enabled) {
          blockedBeforeSubmit ||= !submitted;
          throw new Error(bridgeCatalogText.changed);
        }
      };
      const result = await this.upstream.listTools(scopedMcpServerCredential(server, "catalog"), assertCurrent, dispatch,
        probe ? { id: probe.probeId, onCleanup: cleanup.observe } : undefined);
      if (probe) submitted = true;
      const save = () => this.store.saveMcpCatalog(id,result.tools,result.ttlMs,result.cacheScope,server);
      if (dispatch) dispatch(save);
      else { assertCurrent(); save(); }
    } catch (cause) {
      // If no Job was sent there is no new observation. Once submitted,
      // an interrupted probe cannot rule out a change of implementation.
      if (cause === interrupted) {
        if (!submitted) throw interrupted;
        const revision = server.catalog[0]?.verifiedStdioRevision;
        if (revision) {
          // A concurrent rename changes updatedAt without changing the grant.
          this.store.revokeStdioProbe(id, server.projectId, revision, "interrupted");
          throw interrupted;
        }
      }
      let error: Error;
      if (server.transport === "http") {
        error = cause instanceof McpDiagnosticError || cause instanceof TransferPolicyError ? cause : new McpDiagnosticError("sync");
      } else {
        const diagnostic = sandboxCatalogDiagnostic(adapterMessage(cause));
        let status: number | undefined;
        try { if (cause instanceof WorkerLauncherError) status = cause.status; }
        catch { /* A custom adapter may not expose a readable status. */ }
        error = status === 502 || status === 503 ? new WorkerLauncherError(status, diagnostic) : new Error(diagnostic);
      }
      const current = this.store.getMcpServerConnection(id, server.projectId);
      if (current?.endpoint === server.endpoint && current.namespace === server.namespace) {
        const catalogError = error instanceof Error ? error.message : "Ошибка синхронизации MCP";
        if (http) this.store.withMcpHttp(server, http.revision, { catalogError });
        else this.store.saveMcpCatalogError(id, catalogError, server);
      }
      throw error;
    } finally {
      if (probe) cleanup.record(submitted, blockedBeforeSubmit, report => this.store.recordMcpCatalogCleanup?.(probe, report));
    }
    return this.store.listMcpServers(server.projectId).find((candidate) => candidate.id === id) ?? null;
  }

  async refreshDueServers(): Promise<void> {
    if (!this.options.enabled || this.stopping) return;
    for (const id of this.store.dueMcpServerIds(10)) {
      if (this.stopping) break;
      await this.syncServer(id).catch(() => undefined);
    }
  }

  async callLeaseTool(input: McpCallRequest): Promise<McpToolCallResponse> {
    return this.track(async () => {
      if (!this.options.enabled) throw new Error("MCP gateway выключен");
      if (typeof input.clientCallId !== "string" || !input.clientCallId.trim() || input.clientCallId.length > 200 ||
          /[\u0000\uD800-\uDFFF]/u.test(input.clientCallId)) throw new Error("Некорректный clientCallId");
      const start = this.store.beginMcpToolCall({
        ...input,
        arguments: callArguments(input.arguments),
        approvalTtlSeconds: this.options.approvalTtlSeconds,
        executionTtlSeconds: this.options.requestTimeoutSeconds + 30,
      });
      if (!start) throw new Error("MCP-инструмент не разрешён для этой аренды");
      return start.execution ? this.executeCall(start.execution) : start.call;
    });
  }

  getLeaseCall(nodeId: string, leaseId: string, callId: string): McpToolCallResponse | null {
    this.assertAccepting();
    return this.store.getMcpToolCallForLease(nodeId, leaseId, callId);
  }

  cancelLeaseCall(nodeId: string, leaseId: string, callId: string): McpToolCallResponse | null {
    this.assertAccepting();
    return this.store.cancelMcpToolCallForLease(nodeId, leaseId, callId);
  }

  async decideCall(
    callId: string,
    decision: "approve" | "reject",
    projectId: string,
    actorInput: McpDecisionActor | string,
    recordDecision?: RecordMcpDecision,
  ): Promise<McpToolCallResponse> {
    return this.track(async () => {
      const actor = typeof actorInput === "string"
        ? { subject: actorInput, display: actorInput }
        : actorInput;
      if (decision === "reject") {
        const call = this.store.rejectMcpToolCall(callId, projectId, actor, recordDecision);
        if (!call) throw new ApprovalConflict("MCP approval не найден, истёк или уже обработан");
        return call;
      }
      const approved = this.store.approveMcpToolCall(
        callId, projectId, actor, this.options.requestTimeoutSeconds + 30, recordDecision,
      );
      if (!approved) throw new ApprovalConflict("MCP approval не найден, истёк или уже обработан");
      if (!approved.execution) return approved.call;
      return this.executeCall(approved.execution);
    });
  }

  private async executeCall(execution: McpApprovalExecution): Promise<McpToolCallResponse> {
    const startedAt = performance.now();
    const cleanup = cleanupAudit();
    let submitted = false;
    let blockedBeforeSubmit = false;
    let stoppedBeforeSubmit = false;
    try {
      this.store.assertMcpToolCallExecutable(execution.callId);
      requireMcpHttpArguments(execution.server, execution.arguments);
      const dispatch = this.httpDispatch(execution.server, startedAt, execution.callId)?.dispatch;
      const scopedServer = scopedMcpServerCredential(execution.server, "tool", execution.tool);
      const isolated = execution.server.transport === "wasi" || execution.server.transport === "container";
      // Older sandbox implementations do not identify their checkpoint.
      // Treat a check from inside such an executor as possibly dispatched.
      const check: McpExecutionCheck = (phase = isolated ? "submitted" : "before-submit") => {
        submitted ||= phase === "submitted";
        try {
          if (isolated && this.stopping) {
            stoppedBeforeSubmit ||= !submitted;
            throw new Error(submitted ? isolatedCallText.interrupted : isolatedCallText.before);
          }
          this.store.assertMcpToolCallExecutable(execution.callId, submitted ? "submitted" : "before-submit");
        } catch (error) {
          blockedBeforeSubmit ||= isolated && !submitted;
          throw error;
        }
      };
      const result = await this.telemetry.withMcpRequest({
        serverName: execution.server.name,
        toolName: execution.publicName,
        callId: execution.callId,
        risk: execution.risk,
        transport: execution.server.transport,
        sandboxProfileSha256: execution.server.sandbox?.profileSha256 ?? null,
        riskTier: execution.decision.tier,
        requiredApprovals: execution.decision.approvals,
        policyVersion: execution.decision.policyVersion,
        policySha256: execution.decision.policySha256,
        traceparent: execution.traceparent,
      }, async () => {
        try {
          if (isolated && this.stopping) check("before-submit");
          const response = await this.upstream.callTool(
            scopedServer, execution.tool, execution.arguments,
            check, execution.callId, dispatch,
            isolated ? cleanup.observe : undefined,
          );
          // Reading logs and cleanup may outlive the last poll. Include
          // this check in the reported outcome of the adapter request.
          if (isolated) check("submitted");
          return response;
        } catch (error) {
          if (error instanceof StdioIdentityMismatch && execution.tool.verifiedStdioRevision) {
            this.store.revokeStdioProbe(execution.server.id, execution.projectId, execution.tool.verifiedStdioRevision);
          }
          // Never pass a remote exception name, cause or stack into telemetry.
          if (blockedBeforeSubmit && !submitted) throw new Error(isolatedCallText.before);
          const detail = adapterMessage(error);
          const diagnostic = detail === isolatedCallText.before ? null : detail;
          throw new Error(isolated ? sandboxToolDiagnostic(diagnostic) : httpToolDiagnostic(detail));
        }
      });
      if (isolated && this.stopping) check("submitted");
      this.store.completeMcpToolCall(execution.callId, result, execution.server.sandbox);
      return { callId: execution.callId, status: "completed", result };
    } catch (error) {
      const detail = adapterMessage(error);
      const message = (execution.server.transport ?? "http") === "http"
        ? httpToolDiagnostic(detail) : sandboxToolDiagnostic(detail);
      this.store.failMcpToolCall(execution.callId, message, stoppedBeforeSubmit && !submitted ? "before-submit" : "submitted");
      return this.store.getMcpToolCallForLease(execution.nodeId, execution.leaseId, execution.callId)
        ?? { callId: execution.callId, status: "failed", error: message };
    } finally {
      // Settle the tool first. Audit latency or a failed event insert must
      // never turn a completed write into a repeatable tool failure.
      cleanup.record(submitted, blockedBeforeSubmit, report => this.store.recordMcpSandboxCleanup?.(execution.callId, report));
    }
  }
}
