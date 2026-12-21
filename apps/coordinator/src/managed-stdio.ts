import { bridgeCatalogText, isolatedCallText, sandboxText } from "./sandbox-messages.js";
import { Ajv } from "ajv";
import { createHash } from "node:crypto";
import { parseStrictJsonText } from "./strict-json.js";
import {
  currentWorkspaceReport, matchesEditedSize, validWorkspacePreview, validWorkspaceSnapshot, workspaceProfile,
} from "./workspace-snapshot.js";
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

function serverDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function hasStdioProbe(profile: Pick<McpSandboxProfile, "profileSha256" | "tool">,
  tool: McpCatalogTool): tool is McpCatalogTool & { verifiedStdioServer: string; verifiedStdioRevision: string } {
  return tool.name === profile.tool.name && serverDigest(tool.verifiedStdioProfile)
    && tool.verifiedStdioProfile === profile.profileSha256 && serverDigest(tool.verifiedStdioServer)
    && typeof tool.verifiedStdioRevision === "string"
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(tool.verifiedStdioRevision);
}

function workspace(profile: McpSandboxProfile): boolean {
  return JSON.stringify(profile.command) === JSON.stringify(WORKSPACE);
}

function checkout(profile: McpSandboxProfile) {
  return workspaceProfile(profile.image ?? "", profile.tool.name, profile.tool.inputSchema);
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
  const contract = profile.tool.inputSchema.$id;
  const declaresGit = typeof contract === "string" && contract.startsWith("urn:agat:git-workspace:");
  if ((declaresGit && !workspace(profile))
    || (workspace(profile) && Object.hasOwn(profile.tool.inputSchema, "$id") && !checkout(profile))) {
    throw new Error(isolatedCallText.input);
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
    const source = checkout(profile)?.key;
    if (!source) continue;
    const key = JSON.stringify([source, tool.verifiedStdioServer]);
    const names = sources.get(key) ?? new Set<string>();
    names.add(profile.tool.name);
    sources.set(key, names);
  }
  return { stdio, workspace: [...sources.values()].some(names => ["inspect", "diff", "verify"].every(name => names.has(name))) };
}

export class StdioIdentityMismatch extends Error {
  constructor() { super(isolatedCallText.identity); }
}

type BridgeOperation = { mode: "catalog" } | { mode: "call"; args: Record<string, unknown>; serverSha256: string };

export async function executeBridge(
  sandbox: SandboxExecutor,
  profile: McpSandboxProfile,
  callId: string,
  operation: BridgeOperation,
  assertAllowed: McpExecutionCheck,
  maxResponseBytes: number,
  onCleanup?: SandboxExecution["onCleanup"],
): Promise<{ serverSha256: string; result: Record<string, unknown> | null }> {
  const state = sandbox.snapshot();
  if (!state.available || !state.networkPolicyEnforced) throw new Error(sandboxText.stdioUnavailable);
  assertAllowed("before-submit");
  const validate = validateBridge(profile, null);
  if (operation.mode === "call" && !validate(operation.args)) throw new Error(isolatedCallText.input);
  if (operation.mode === "call" && !serverDigest(operation.serverSha256)) throw new Error(isolatedCallText.context);
  const result = await sandbox.execute({
    transport: "container", profile, callId, maxResponseBytes, credential: null, assertAllowed, onCleanup,
    arguments: {
      mode: operation.mode, profile: profile.profileSha256, tool: profile.tool,
      timeoutSeconds: profile.timeoutSeconds, ...(operation.mode === "call" ? { arguments: operation.args, serverSha256: operation.serverSha256 } : {}),
    },
  });
  const reply = result && typeof result === "object" ? result as Record<string, unknown> : null;
  const changed = operation.mode === "call" && reply !== null &&
    (reply.serverSha256 !== operation.serverSha256 || reply.serverChanged === true);
  try {
    assertAllowed("submitted");
  } catch (error) {
    // Cancellation can race with cleanup. Still notify the store of a
    // verified negative response, without accepting data from that job.
    if (!changed) throw error;
  }
  if (changed) throw new StdioIdentityMismatch();
  if (!reply) throw new Error(sandboxText.noReply);
  const { serverSha256, ...record } = reply;
  if (operation.mode === "catalog") {
    if (record.protocolVersion !== STDIO_PROTOCOL || record.profile !== profile.profileSha256 || record.verified !== true) {
      throw new Error(bridgeCatalogText.protocol);
    }
    if (record.directCall !== true) {
      throw new Error(bridgeCatalogText.directCall);
    }
    if (!serverDigest(serverSha256)) throw new Error(bridgeCatalogText.identity);
    return { serverSha256, result: null };
  }
  if (typeof record.isError !== "boolean" || !Array.isArray(record.content) || record.content.length === 0 ||
      !record.content.every((item) => item?.type === "text" && typeof item.text === "string")) {
    throw new Error(isolatedCallText.response);
  }
  const name = profile.tool.name;
  if (workspace(profile) && (name === "inspect" || name === "diff") && !workspaceRefusal(record)) {
    const bound = checkout(profile);
    const data = workspaceData(record);
    if (!bound || record.isError || !validWorkspacePreview(data, name, operation.args, bound.version, bound.withManifest)) {
      throw new Error(isolatedCallText.preview);
    }
    if (name === "diff") checkEdits(data, operation.args);
  } else if (isWorkspaceVerifier(profile)) {
    const receipt = checkedWorkspaceEvidence(record, operation.args);
    if (receipt && checkout(profile)?.withManifest && !currentWorkspaceReport(receipt)) {
      throw new Error(isolatedCallText.receipt);
    }
  }
  // Keep the transport binding outside the model-visible result and historical receipts.
  return { serverSha256: operation.serverSha256, result: record };
}

// Only one text block can be checked against the pinned Git workspace.
// A second result channel must not accompany the checked response.
function workspaceText(result: unknown) {
  const record = result as { isError?: unknown; content?: Array<{ type?: unknown; text?: unknown }> } | null;
  const first = record?.content?.[0];
  if (!record || typeof record.isError !== "boolean" || Object.keys(record).length !== 2
    || !Array.isArray(record.content) || record.content.length !== 1 || first?.type !== "text"
    || typeof first.text !== "string" || Object.keys(first).length !== 2) return null;
  return { text: first.text, isError: record.isError };
}

// Both generations of the pinned runner return a fixed plain-text refusal before a report exists.
// A failing test still has a structured receipt and must pass every check.
function workspaceRefusal(result: unknown): boolean {
  const first = workspaceText(result);
  return first?.isError === true && (first.text === "Workspace operation rejected. Check base, editable paths, hashes and limits."
      || first.text === "Workspace operation rejected. Check base, snapshotSha256, editable paths, hashes and limits.");
}

export function checkedWorkspaceEvidence(result: unknown, args: unknown) {
  if (workspaceRefusal(result)) return null;
  const data = workspaceEvidence(result);
  if (!data || !args || typeof args !== "object") throw new Error(isolatedCallText.receipt);
  checkEdits(data, args);
  return data;
}

function checkEdits(data: Record<string, unknown>, args: object) {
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
}

function workspaceData(result: unknown): Record<string, unknown> | null {
  const first = workspaceText(result);
  if (!first) return null;
  try { return parseStrictJsonText(first.text, "round-trip") as Record<string, unknown>; } catch { return null; }
}

export function workspaceEvidence(result: unknown): Record<string, unknown> | null {
  const record = result as { isError?: boolean };
  const data = workspaceData(result);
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
