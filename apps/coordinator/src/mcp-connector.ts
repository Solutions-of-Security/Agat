import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { hasStdioProbe, isManagedStdio, STDIO_PROTOCOL } from "./managed-stdio.js";
import { checkHttpParameterHeaders, MCP_CONNECTOR_VERSION, readMcpCatalog } from "./mcp-catalog.js";
import { McpDiagnosticError } from "./mcp-diagnostics.js";
import { matchesSandboxProfile, sandboxCatalogTool } from "./sandbox.js";
import type { McpCatalogTool, McpSandboxProfile, McpToolRisk } from "./types.js";

export { MCP_CONNECTOR_VERSION } from "./mcp-catalog.js";
export const MCP_PROTOCOL_VERSION = "2026-07-28";

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

export function publicMcpToolName(namespace: string, upstreamName: string): string {
  const normalized = upstreamName.replace(/[^A-Za-z0-9_-]+/g, "_");
  // Scan each edge once. Internal underscores are part of the public name.
  let start = 0, end = normalized.length;
  while (start < end && normalized[start] === "_") start++;
  while (end > start && normalized[end - 1] === "_") end--;
  const safe = normalized.slice(start, end) || "tool";
  const prefix = `${namespace}__`;
  const unchanged = safe === upstreamName;
  if (unchanged && prefix.length + safe.length <= 64) return `${prefix}${safe}`;
  const room = Math.max(1, 64 - prefix.length - 10);
  return `${prefix}${safe.slice(0, room)}_${shortHash(upstreamName)}`;
}

// These capabilities belong to the installed adapter. Upstream metadata
// cannot grant access, request a different transport or change retry rules.
const shared = {
  version: MCP_CONNECTOR_VERSION,
  invocation: "direct",
  idempotency: "lease-and-client-call-id",
  scopes: "project-and-tool-policy",
  cancelPendingApproval: true,
  timeoutOutcome: "unknown",
  automaticCallRetry: false,
} as const;

const adapters = {
  http: { ...shared, adapter: "http", protocol: MCP_PROTOCOL_VERSION, healthCheck: "tools-list",
    credentials: "coordinator-headers", isolation: "remote", cancelRunning: "unsupported" },
  wasi: { ...shared, adapter: "wasi", protocol: MCP_PROTOCOL_VERSION, healthCheck: "profile",
    credentials: "job-secret", isolation: "wasi-preview1", cancelRunning: "unsupported" },
  container: { ...shared, adapter: "container", protocol: MCP_PROTOCOL_VERSION, healthCheck: "profile",
    credentials: "job-secret", isolation: "pinned-oci", cancelRunning: "request-stop" },
  stdio: { ...shared, adapter: "stdio", protocol: STDIO_PROTOCOL, healthCheck: "stdio-probe",
    credentials: "none", isolation: "pinned-oci", cancelRunning: "request-stop" },
} as const;

export function connectorEffect(risk: McpToolRisk) {
  return risk === "destructive" ? "write" : risk;
}

export function httpMcpEndpoint(endpointValue: string, allowInsecureHttp: boolean) {
  if (!endpointValue || endpointValue.length > 2_000) throw new Error("Некорректный URL MCP endpoint");
  let parsed: URL;
  try {
    parsed = new URL(endpointValue);
  } catch {
    throw new Error("Некорректный URL MCP endpoint");
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error("MCP endpoint должен быть HTTP(S) URL без credentials и fragment");
  }
  for (const key of parsed.searchParams.keys()) {
    if (/(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)/i.test(key)) {
      throw new Error("Секреты MCP нельзя передавать в query-параметрах endpoint");
    }
  }
  if (parsed.protocol === "http:" && !allowInsecureHttp) {
    throw new Error("Для HTTP endpoint нужно явно разрешить небезопасный транспорт");
  }
  return parsed.toString();
}

interface Binding {
  transport: unknown;
  namespace: string;
  protocolVersion: unknown;
  endpoint: string;
  allowInsecureHttp: boolean;
  credentialId: unknown;
  sandbox: McpSandboxProfile | null;
}

export function connectorFor(binding: Binding, tools: readonly McpCatalogTool[]) {
  const { transport, namespace, sandbox } = binding;
  if (!/^[a-z][a-z0-9_]{0,23}$/.test(namespace) ||
      (transport !== "http" && transport !== "wasi" && transport !== "container")) return null;
  const stdio = isManagedStdio(sandbox);
  const adapter = adapters[stdio ? "stdio" : transport];
  if (binding.protocolVersion !== adapter.protocol) return null;
  if (transport === "http") {
    if (sandbox) return null;
    try { httpMcpEndpoint(binding.endpoint, binding.allowInsecureHttp); } catch { return null; }
  } else {
    if (!sandbox || !matchesSandboxProfile(transport, sandbox) ||
        binding.endpoint !== "sandbox://" + transport + "/" + sandbox.profileSha256 || tools.length > 1) return null;
    if (stdio && (transport !== "container" || binding.credentialId || sandbox.egress.length ||
        sandbox.tool.outputSchema || sandbox.command[1] !== STDIO_PROTOCOL || !sandbox.command[2]?.startsWith("/"))) return null;
  }

  const names = new Set<string>();
  for (const tool of tools) {
    if (typeof tool.name !== "string" || tool.publicName !== publicMcpToolName(namespace, tool.name) ||
        names.has(tool.publicName)) return null;
    names.add(tool.publicName);
    if (stdio ? !hasStdioProbe(sandbox!, tool) : tool.verifiedStdioProfile !== undefined
      || tool.verifiedStdioServer !== undefined || tool.verifiedStdioRevision !== undefined) return null;
    if (sandbox) {
      const { verifiedStdioProfile: _probe, verifiedStdioServer: _implementation,
        verifiedStdioRevision: _revision, ...definition } = tool;
      if (!isDeepStrictEqual(definition, sandboxCatalogTool(sandbox, tool.publicName))) return null;
    } else {
      checkHttpParameterHeaders(tool.inputSchema);
    }
  }
  return adapter;
}

// Installation, catalog refresh and recovery use the same compatibility
// check. Reject the whole server rather than exposing a partially valid set.
export function requireConnector(binding: Binding, tools: readonly McpCatalogTool[]) {
  if (!connectorFor(binding, tools)) throw new McpDiagnosticError("connector");
}

export function storedBinding(row: Record<string, unknown>, sandbox: McpSandboxProfile | null): Binding {
  return {
    namespace: String(row.namespace), transport: row.transport, protocolVersion: row.protocol_version,
    endpoint: String(row.endpoint), credentialId: row.credential_id, sandbox,
    allowInsecureHttp: Number(row.allow_insecure_http) === 1,
  };
}

export function readConnector(row: Record<string, unknown>, sandbox: McpSandboxProfile | null, consistent = true) {
  const catalog = readMcpCatalog(row.catalog_json, row.transport, sandbox);
  let invalidBinding = !consistent;
  try {
    const binding = storedBinding(row, sandbox);
    const connector = consistent ? connectorFor(binding, catalog.tools) : null;
    if (connector) return { ...catalog, connector, invalidBinding: false };
    // Refresh may repair stale HTTP entries, never a wrong destination.
    invalidBinding ||= !connectorFor(binding, []);
  } catch {
    invalidBinding = true;
  }
  return { tools: [], connector: null, invalidBinding, issue: catalog.issue ?? new McpDiagnosticError("connector").message };
}
