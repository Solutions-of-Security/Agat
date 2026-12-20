import { bridgeCatalogText, isolatedCallText, sandboxText } from "./sandbox-messages.js";
import { Ajv } from "ajv";
import { createHash } from "node:crypto";
import { parseStrictJsonText } from "./strict-json.js";
import { matchesEditedSize, validWorkspaceSnapshot, workspaceProfileKey } from "./workspace-snapshot.js";
import { matchesWorkspacePatch } from "./workspace-patch.js";
import type { McpCatalogTool, McpSandboxProfile } from "./types.js";
import type { McpExecutionCheck, SandboxExecution, SandboxExecutor } from "./sandbox.js";

// This is an explicit, pinned OCI entrypoint. The coordinator never spawns
// a host process or forwards a caller-selected command to the bridge.
const ENTRY = "/opt/agat/stdio-bridge";
export const STDIO_PROTOCOL = "2025-11-25";
const WORKSPACE = [ENTRY, STDIO_PROTOCOL, "/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"];

export function isManagedStdio(profile?: Pick<McpSandboxProfile, "command"> | null): boolean {
  return profile?.command?.[0] === ENTRY;
}

export function hasStdioProbe(profile: Pick<McpSandboxProfile, "profileSha256" | "tool">, tool: McpCatalogTool): boolean {
  return tool.name === profile.tool.name && typeof tool.verifiedStdioProfile === "string" &&
    /^[a-f0-9]{64}$/.test(tool.verifiedStdioProfile) && tool.verifiedStdioProfile === profile.profileSha256;
}

function workspace(profile: McpSandboxProfile): boolean {
  return JSON.stringify(profile.command) === JSON.stringify(WORKSPACE);
}

export function isWorkspaceVerifier(profile?: McpSandboxProfile | null): profile is McpSandboxProfile {
  return !!profile && profile.tool.name === "verify" && workspace(profile);
}

export function validateBridge(profile: McpSandboxProfile, credentialId: string | null) {
  if (profile.command[1] !== STDIO_PROTOCOL || !profile.command[2]?.startsWith("/")) {
    throw new Error("MCP STDIO требует протокол 2025-11-25 и абсолютный путь к исполняемому файлу в образе");
  }
  if (credentialId || profile.egress.length || profile.tool.outputSchema) {
    throw new Error("MCP STDIO принимает только текстовый результат, без credentials и сетевого доступа");
  }
  // Only an installation admin can supply a schema. Validate the contract
  // before scheduling a Job. Do not echo the caller's data on errors.
  if (profile.tool.inputSchema.type !== "object") throw new Error("MCP STDIO требует object schema");
  return new Ajv({ strict: true, ownProperties: true }).compile(profile.tool.inputSchema);
}

export function managedTools(servers: Array<Record<string, unknown>>) {
  let stdio = false;
  const sources = new Map<string, Set<string>>();
  for (const server of servers) {
    const profile = server.sandbox as McpSandboxProfile | null;
    if (server.transport !== "container" || server.enabled !== true || server.lastError || server.requiresToolReview
      || !profile?.image || !isManagedStdio(profile) || !Array.isArray(server.tools) || server.tools.length !== 1) continue;
    const tool = server.tools[0] as McpCatalogTool & { policy: unknown };
    if (!tool || (tool.policy !== "approval" && tool.policy !== "allow") || !hasStdioProbe(profile, tool)) continue;
    stdio = true;
    if (!workspace(profile)) continue;
    const key = workspaceProfileKey(profile.image, profile.tool.name, profile.tool.inputSchema);
    if (!key) continue;
    const names = sources.get(key) ?? new Set<string>();
    names.add(profile.tool.name);
    sources.set(key, names);
  }
  return { stdio, workspace: [...sources.values()].some(names => ["inspect", "diff", "verify"].every(name => names.has(name))) };
}

type BridgeOperation = { mode: "catalog" } | { mode: "call"; args: Record<string, unknown> };

export async function executeBridge(
  sandbox: SandboxExecutor,
  profile: McpSandboxProfile,
  callId: string,
  operation: BridgeOperation,
  assertAllowed: McpExecutionCheck,
  maxResponseBytes: number,
  onCleanup?: SandboxExecution["onCleanup"],
): Promise<unknown> {
  const state = sandbox.snapshot();
  if (!state.available || !state.networkPolicyEnforced) throw new Error(sandboxText.stdioUnavailable);
  assertAllowed("before-submit");
  const validate = validateBridge(profile, null);
  if (operation.mode === "call" && !validate(operation.args)) throw new Error(isolatedCallText.input);
  const result = await sandbox.execute({
    transport: "container", profile, callId, maxResponseBytes, credential: null, assertAllowed, onCleanup,
    arguments: {
      mode: operation.mode, profile: profile.profileSha256, tool: profile.tool,
      timeoutSeconds: profile.timeoutSeconds, ...(operation.mode === "call" ? { arguments: operation.args } : {}),
    },
  });
  assertAllowed("submitted");
  if (!result || typeof result !== "object") throw new Error(sandboxText.noReply);
  const record = result as Record<string, unknown>;
  if (operation.mode === "catalog") {
    if (record.protocolVersion !== STDIO_PROTOCOL || record.profile !== profile.profileSha256 || record.verified !== true) {
      throw new Error(bridgeCatalogText.protocol);
    }
    if (record.directCall !== true) {
      throw new Error(bridgeCatalogText.directCall);
    }
    return result;
  }
  if (typeof record.isError !== "boolean" || !Array.isArray(record.content) || record.content.length === 0 ||
      !record.content.every((item) => item?.type === "text" && typeof item.text === "string")) {
    throw new Error(isolatedCallText.response);
  }
  if (isWorkspaceVerifier(profile)) checkedWorkspaceEvidence(record, operation.args);
  return result;
}

// Both generations of the pinned runner return a fixed plain-text refusal before a report exists.
// A failing test still has a structured receipt and must pass every check.
function workspaceRefusal(result: unknown): boolean {
  const record = result as { isError?: unknown; content?: Array<{ type?: unknown; text?: unknown }> } | null;
  const first = record?.content?.[0];
  return record?.isError === true && Array.isArray(record.content) && record.content.length === 1 && first?.type === "text"
    && (first.text === "Workspace operation rejected. Check base, editable paths, hashes and limits."
      || first.text === "Workspace operation rejected. Check base, snapshotSha256, editable paths, hashes and limits.");
}

export function checkedWorkspaceEvidence(result: unknown, args: unknown) {
  if (workspaceRefusal(result)) return null;
  const data = workspaceEvidence(result);
  if (!data || !args || typeof args !== "object") throw new Error(isolatedCallText.receipt);
  const { baseCommit, edits, snapshotSha256 } = args as Record<string, unknown>;
  const changes = data.changes as Record<string, { beforeSha256: string; afterSha256: string }>;
  if (data.baseCommit !== baseCommit || data.snapshotSha256 !== snapshotSha256 || !Array.isArray(edits) || !edits.length || edits.length > 8
    || edits.length !== Object.keys(changes).length || new Set(edits.map(e => e?.path)).size !== edits.length
    || !edits.every(edit => typeof edit?.text === "string" && typeof edit.path === "string"
      && Object.hasOwn(changes, edit.path) && typeof edit.beforeSha256 === "string" && /^[a-f0-9]{64}$/.test(edit.beforeSha256)
      && changes[edit.path]?.beforeSha256 === edit.beforeSha256
      && changes[edit.path]?.afterSha256 === createHash("sha256").update(edit.text).digest("hex"))
    || !matchesEditedSize(data, edits) || !matchesWorkspacePatch(data, edits)) {
    throw new Error(isolatedCallText.edits);
  }
  return data;
}

export function workspaceEvidence(result: unknown): Record<string, unknown> | null {
  const record = result as { isError?: boolean; content?: Array<{type?: string; text?: string}> } | null;
  const first = record?.content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string" || record?.content?.length !== 1) return null;
  let data: Record<string, unknown>;
  try { data = parseStrictJsonText(first.text, "round-trip") as Record<string, unknown>; } catch { return null; }
  if (data?.contract !== "agat.git-workspace.v1" || data.operation !== "verify" ||
      typeof data.baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.baseCommit) ||
      typeof data.patch !== "string" || !data.patch.startsWith("--- a/") ||
      createHash("sha256").update(data.patch).digest("hex") !== data.patchSha256 ||
      !data.changes || typeof data.changes !== "object" || Array.isArray(data.changes) ||
      !Array.isArray(data.command) || !data.command.length || !data.command.every(item => typeof item === "string") ||
      typeof data.stdout !== "string" || typeof data.stderr !== "string" ||
      !Number.isInteger(data.exitCode) || typeof data.timedOut !== "boolean" || typeof data.truncated !== "boolean" ||
      typeof data.passed !== "boolean" || record.isError !== !data.passed ||
      data.passed !== (data.exitCode === 0 && !data.timedOut && !data.truncated && data.invalidUtf8 !== true)
      || !validWorkspaceSnapshot(data)) return null;
  return data;
}
