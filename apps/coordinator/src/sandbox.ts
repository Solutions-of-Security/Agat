import { isolatedCallText, sandboxText } from "./sandbox-messages.js";
import { assertCatalogText, requireDirectExecution, toolAnnotations, toolDescription, toolInputSchema, toolOutputSchema } from "./mcp-catalog.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { BlockList, isIP } from "node:net";

import type { CoordinatorConfig } from "./config.js";
import {
  InClusterKubernetesTransport,
  KubernetesApiError,
  type KubernetesTransport,
} from "./local-workers.js";
import type {
  McpCatalogTool,
  McpSandboxEgressRule,
  McpSandboxProfile,
  McpSandboxProfileInput,
  McpSandboxSummary,
  McpTransport,
} from "./types.js";

const SERVICE_ACCOUNT_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const MAX_WASM_BYTES = 512 * 1024;
const MAX_INPUT_BYTES = 128 * 1024;
const MAX_SECRET_BYTES = 128 * 1024;
const MANAGED_LABEL = "sandbox.agat.dev/managed";
const CALL_LABEL = "sandbox.agat.dev/call";
const BLOCKED_SANDBOX_IPV4 = new BlockList();
const BLOCKED_SANDBOX_IPV6 = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["192.88.99.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  BLOCKED_SANDBOX_IPV4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["100::", 64],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["3ffe::", 16], ["3fff::", 20],
] as const) {
  BLOCKED_SANDBOX_IPV6.addSubnet(network, prefix, "ipv6");
}

type JsonObject = Record<string, unknown>;

export interface SandboxSnapshot {
  enabled: boolean;
  available: boolean;
  reason: string | null;
  namespace: string;
  wasiImage: string;
  runtimeClass: string | null;
  networkPolicyEnforced: boolean;
}

// Once a Job has been handed off, a new denial can stop observation
// but can no longer prove the tool did not run.
export type McpExecutionPhase = "before-submit" | "submitted";
export type McpExecutionCheck = (phase?: McpExecutionPhase) => void;

type ResourceCleanup = "not_submitted" | "delete_requested" | "unconfirmed";

export interface SandboxCleanup {
  job: "not_submitted" | "stopped" | "unconfirmed";
  secret: ResourceCleanup;
  networkPolicy: ResourceCleanup | "retained";
}

// A transport can report only the lifecycle facts, never a name, UID,
// response body or exception. Treat conflicting observations as unknown.
export function sandboxCleanup(report?: unknown): SandboxCleanup {
  try {
    if (report && typeof report === "object" && "job" in report && "secret" in report && "networkPolicy" in report) {
      const { job, secret, networkPolicy } = report;
      const deletion = (value: unknown) => value === "delete_requested" || value === "unconfirmed";
      if (job === "not_submitted" && networkPolicy === "not_submitted" && secret === "not_submitted") {
        return { job, secret, networkPolicy };
      }
      if (deletion(secret)) {
        if (job === "not_submitted" && (networkPolicy === "not_submitted" || deletion(networkPolicy))) {
          return { job, secret, networkPolicy };
        }
        if (job === "stopped" && deletion(networkPolicy)) return { job, secret, networkPolicy };
        if (job === "unconfirmed" && networkPolicy === "retained") return { job, secret, networkPolicy };
      }
    }
  } catch { /* invalid report */ }
  return { job: "unconfirmed", secret: "unconfirmed", networkPolicy: "unconfirmed" };
}

export interface SandboxExecution {
  callId: string;
  transport: Exclude<McpTransport, "http">;
  profile: McpSandboxProfile;
  arguments: Record<string, unknown>;
  credential: null | { type: string; data: Record<string, string> };
  maxResponseBytes: number;
  assertAllowed: McpExecutionCheck;
  onCleanup?: (report: SandboxCleanup) => void;
}

export interface SandboxExecutor {
  snapshot(): SandboxSnapshot;
  execute(input: SandboxExecution): Promise<unknown>;
}

export interface SandboxOptions {
  enabled: boolean;
  namespace: string;
  wasiImage: string;
  runtimeClass: string;
  networkPolicyEnforced: boolean;
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} обязателен`);
  const normalized = value.trim();
  if (normalized.length > maxLength || /[\r\n\0]/.test(normalized)) {
    throw new Error(`${field} содержит недопустимые символы или слишком длинное значение`);
  }
  return normalized;
}

function boundedInteger(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function plainObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} должен быть JSON-объектом`);
  assertCatalogText(value);
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, "utf8") > 64 * 1024) throw new Error(`${field} превышает 64 KiB`);
  return JSON.parse(encoded) as Record<string, unknown>;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeModule(value: unknown, current: McpSandboxProfile | undefined): { base64: string; sha256: string } {
  if ((value === undefined || value === null || value === "") && current?.moduleBase64 && current.moduleSha256) {
    return { base64: current.moduleBase64, sha256: current.moduleSha256 };
  }
  if (typeof value !== "string" || !value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error("WASI moduleBase64 должен содержать корректный base64");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < 8 || bytes.length > MAX_WASM_BYTES) {
    throw new Error(`WASI module должен иметь размер от 8 байт до ${MAX_WASM_BYTES} байт`);
  }
  if (!bytes.subarray(0, 8).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))) {
    throw new Error("WASI module не содержит WebAssembly magic/version 1");
  }
  const canonical = bytes.toString("base64");
  return { base64: canonical, sha256: sha256(bytes) };
}

export function isPublicSandboxIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !BLOCKED_SANDBOX_IPV4.check(ip, "ipv4");
  if (family === 6) {
    const firstHextet = Number.parseInt(ip.split(":", 1)[0] || "0", 16);
    const currentGlobalUnicast = firstHextet >= 0x2000 && firstHextet <= 0x3fff;
    return currentGlobalUnicast && !BLOCKED_SANDBOX_IPV6.check(ip, "ipv6");
  }
  return false;
}

function normalizeEgress(value: unknown): McpSandboxEgressRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw new Error("egress должен содержать не более 16 exact IP rules");
  const seen = new Set<string>();
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`egress[${index}] некорректен`);
    const entry = raw as Record<string, unknown>;
    const ip = requiredText(entry.ip, `egress[${index}].ip`, 45);
    if (!isPublicSandboxIp(ip)) throw new Error(`egress[${index}].ip должен быть публичным exact IP`);
    const port = typeof entry.port === "number" ? entry.port : Number(entry.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`egress[${index}].port должен быть целым числом от 1 до 65535`);
    }
    const key = `${ip}:${port}`;
    if (seen.has(key)) throw new Error(`Дублирующий egress rule ${key}`);
    seen.add(key);
    return { ip, port };
  }).sort((left, right) => left.ip.localeCompare(right.ip) || left.port - right.port);
}

function normalizedTool(raw: unknown): McpSandboxProfile["tool"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("sandbox.tool обязателен");
  const value = raw as Record<string, unknown>;
  requireDirectExecution(value);
  const name = requiredText(value.name, "sandbox.tool.name", 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
    throw new Error("sandbox.tool.name должен содержать только A-Z, a-z, 0-9, _ и -");
  }
  const description = toolDescription(value.description);
  const title = value.title === null || value.title === undefined || value.title === ""
    ? null
    : requiredText(value.title, "sandbox.tool.title", 200);
  const outputSchema = value.outputSchema === null || value.outputSchema === undefined
    ? null
    : toolOutputSchema(plainObject(value.outputSchema, "sandbox.tool.outputSchema"));
  const annotations = value.annotations === null || value.annotations === undefined
    ? null
    : toolAnnotations(plainObject(value.annotations, "sandbox.tool.annotations"));
  return {
    name,
    title,
    description,
    inputSchema: toolInputSchema(plainObject(value.inputSchema, "sandbox.tool.inputSchema")),
    outputSchema,
    annotations,
  };
}

export function normalizeSandboxProfile(
  transport: Exclude<McpTransport, "http">,
  input: McpSandboxProfileInput | null | undefined,
  current?: McpSandboxProfile,
): McpSandboxProfile {
  if (!input && current) return current;
  if (!input || typeof input !== "object") throw new Error("sandbox profile обязателен для изолированного MCP tool");
  const tool = normalizedTool(input.tool ?? current?.tool);
  const timeoutSeconds = boundedInteger(input.timeoutSeconds ?? current?.timeoutSeconds, 1, 120, 30);
  const cpuMillis = boundedInteger(input.cpuMillis ?? current?.cpuMillis, 25, 4_000, 500);
  const memoryMiB = boundedInteger(input.memoryMiB ?? current?.memoryMiB, 32, 2_048, 128);
  const egress = normalizeEgress(input.egress ?? current?.egress);
  let moduleBase64: string | null = null;
  let moduleSha256: string | null = null;
  let image: string | null = null;
  let command: string[] = [];
  if (transport === "wasi") {
    if (egress.length > 0) throw new Error("WASI profile не поддерживает сетевой egress");
    const module = normalizeModule(input.moduleBase64, current);
    moduleBase64 = module.base64;
    moduleSha256 = module.sha256;
  } else {
    image = requiredText(input.image ?? current?.image, "sandbox.image", 512);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:-]*@sha256:[a-f0-9]{64}$/.test(image)) {
      throw new Error("Container image должен быть закреплён полным @sha256 digest");
    }
    const rawCommand = input.command ?? current?.command;
    if (!Array.isArray(rawCommand) || rawCommand.length < 1 || rawCommand.length > 16) {
      throw new Error("sandbox.command должен содержать от 1 до 16 exec-аргументов без shell");
    }
    command = rawCommand.map((part, index) => requiredText(part, `sandbox.command[${index}]`, 512));
  }
  // Old profiles could have lost a suffix at this exact boundary, even with an empty catalog.
  const verified = tool.description?.length === 8_000 && (input.tool || current?.verifiedFullDescription)
    ? { verifiedFullDescription: true as const } : {};
  const summary = { ...verified, tool, moduleSha256, image, command, timeoutSeconds, cpuMillis, memoryMiB, egress };
  return { ...summary, moduleBase64, profileSha256: profileDigest(transport, summary) };
}

// Use the original field order to check stored summaries without unsealing
// a credential or loading the module while building the project catalog.
function profileDigest(transport: Exclude<McpTransport, "http">, profile: Omit<McpSandboxSummary, "profileSha256">) {
  const { verifiedFullDescription, tool, moduleSha256, image, command, timeoutSeconds, cpuMillis, memoryMiB, egress } = profile;
  return sha256(JSON.stringify({
    transport, verifiedFullDescription, tool, moduleSha256, image, command, timeoutSeconds, cpuMillis, memoryMiB, egress,
  }));
}

export function matchesSandboxProfile(transport: Exclude<McpTransport, "http">, profile: McpSandboxProfile): boolean {
  if (profileDigest(transport, profile) !== profile.profileSha256) return false;
  if (transport === "wasi") {
    if (!profile.moduleSha256 || profile.image !== null || profile.command.length || profile.egress.length) return false;
    return !!profile.moduleBase64 && normalizeModule(profile.moduleBase64, undefined).sha256 === profile.moduleSha256;
  }
  return !!profile.image && profile.command.length > 0 && profile.moduleSha256 === null && profile.moduleBase64 === null;
}

export function sandboxSummary(profile: McpSandboxProfile): McpSandboxSummary {
  const { moduleBase64: _moduleBase64, ...summary } = profile;
  return summary;
}

function resourceName(callId: string): string {
  const id = callId.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 20);
  if (!id) throw new Error("Некорректный sandbox call id");
  return `agat-tool-${id}`;
}

function callLabels(callId: string): Record<string, string> {
  return {
    "app.kubernetes.io/name": "agat",
    "app.kubernetes.io/component": "tool-sandbox",
    "app.kubernetes.io/managed-by": "agat-coordinator",
    [MANAGED_LABEL]: "true",
    [CALL_LABEL]: resourceName(callId).slice(-20),
  };
}

export function buildSandboxSecret(input: SandboxExecution, namespace: string): JsonObject {
  const inputJson = JSON.stringify(input.arguments);
  const credentialJson = JSON.stringify(input.credential ?? {});
  if (Buffer.byteLength(inputJson, "utf8") > MAX_INPUT_BYTES) throw new Error(sandboxText.argumentsLimit);
  if (Buffer.byteLength(credentialJson, "utf8") > MAX_SECRET_BYTES) throw new Error(sandboxText.credentialLimit);
  const data = {
    "input.json": Buffer.from(inputJson, "utf8").toString("base64"),
    "credential.json": Buffer.from(credentialJson, "utf8").toString("base64"),
    ...(input.transport === "wasi" && input.profile.moduleBase64
      ? { "module.wasm": input.profile.moduleBase64 }
      : {}),
  };
  if (Object.values(data).reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0) > 900 * 1024) {
    throw new Error(isolatedCallText.secret);
  }
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: resourceName(input.callId), namespace, labels: callLabels(input.callId) },
    immutable: true,
    type: "Opaque",
    data,
  };
}

export function buildSandboxNetworkPolicy(input: SandboxExecution, namespace: string): JsonObject {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: resourceName(input.callId), namespace, labels: callLabels(input.callId) },
    spec: {
      podSelector: { matchLabels: { [CALL_LABEL]: resourceName(input.callId).slice(-20) } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      egress: input.profile.egress.map((rule) => ({
        to: [{ ipBlock: { cidr: `${rule.ip}/${isIP(rule.ip) === 4 ? 32 : 128}` } }],
        ports: [{ protocol: "TCP", port: rule.port }],
      })),
    },
  };
}

export function buildSandboxJob(input: SandboxExecution, options: SandboxOptions): JsonObject {
  const name = resourceName(input.callId);
  const labels = callLabels(input.callId);
  const container = input.transport === "wasi"
    ? {
        name: "tool",
        image: options.wasiImage,
        imagePullPolicy: "IfNotPresent",
        env: [
          { name: "AGAT_WASM_MODULE", value: "/run/agat/module.wasm" },
          { name: "AGAT_TOOL_INPUT_FILE", value: "/run/agat/input.json" },
          { name: "AGAT_TOOL_CREDENTIAL_FILE", value: "/run/agat/credential.json" },
          { name: "AGAT_WASM_FUEL", value: String(Math.max(1_000_000, input.profile.cpuMillis * input.profile.timeoutSeconds * 10_000)) },
          { name: "AGAT_MAX_OUTPUT_BYTES", value: String(input.maxResponseBytes) },
        ],
      }
    : {
        name: "tool",
        image: input.profile.image,
        imagePullPolicy: "IfNotPresent",
        command: input.profile.command,
        env: [
          { name: "AGAT_TOOL_INPUT_FILE", value: "/run/agat/input.json" },
          { name: "AGAT_TOOL_CREDENTIAL_FILE", value: "/run/agat/credential.json" },
          { name: "AGAT_MAX_OUTPUT_BYTES", value: String(input.maxResponseBytes) },
        ],
      };
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name, namespace: options.namespace, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: input.profile.timeoutSeconds,
      ttlSecondsAfterFinished: 60,
      template: {
        metadata: { labels },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          restartPolicy: "Never",
          terminationGracePeriodSeconds: 1,
          ...(options.runtimeClass ? { runtimeClassName: options.runtimeClass } : {}),
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 65_532,
            runAsGroup: 65_532,
            fsGroup: 65_532,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [{
            ...container,
            resources: {
              requests: { cpu: `${Math.min(100, input.profile.cpuMillis)}m`, memory: `${Math.min(64, input.profile.memoryMiB)}Mi` },
              limits: { cpu: `${input.profile.cpuMillis}m`, memory: `${input.profile.memoryMiB}Mi` },
            },
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              capabilities: { drop: ["ALL"] },
            },
            volumeMounts: [
              { name: "invocation", mountPath: "/run/agat", readOnly: true },
              { name: "tmp", mountPath: "/tmp" },
            ],
          }],
          volumes: [
            { name: "invocation", secret: { secretName: name, defaultMode: 0o440 } },
            { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
          ],
        },
      },
    },
  };
}

interface ObjectIdentity {
  metadata?: { uid?: string; name?: string; namespace?: string };
}

function confirmedUid(result: ObjectIdentity, namespace: string, name: string): string {
  const metadata = result?.metadata;
  if (metadata?.namespace !== namespace || metadata.name !== name || typeof metadata.uid !== "string" || !metadata.uid.trim()) {
    throw new Error(sandboxText.identity);
  }
  return metadata.uid;
}

function deleteOptions(uid: string): JsonObject {
  return { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } };
}

function jobAbsent(error: unknown, name: string): boolean {
  return error instanceof KubernetesApiError && error.isNotFound("batch", "jobs", name);
}

interface JobStatus extends ObjectIdentity {
  status?: {
    succeeded?: number;
    failed?: number;
    active?: number;
    terminating?: number;
    conditions?: Array<{ type?: string; status?: string }>;
  };
}

interface SandboxPod {
  metadata?: {
    name?: string; uid?: string; namespace?: string;
    ownerReferences?: Array<{ controller?: boolean; apiVersion?: string; kind?: string; name?: string; uid?: string }>;
  };
  status?: {
    phase?: string;
    containerStatuses?: Array<{ name?: string; restartCount?: number; state?: { terminated?: { exitCode?: number } } }>;
  };
}

interface PodList {
  kind?: string;
  metadata?: { resourceVersion?: string; continue?: string; remainingItemCount?: number };
  items?: SandboxPod[];
}

function completeList(pods: PodList): SandboxPod[] {
  if (pods?.kind !== "PodList" || !Array.isArray(pods.items) || typeof pods.metadata?.resourceVersion !== "string"
    || !pods.metadata.resourceVersion || (pods.metadata.continue ?? "") !== "" || (pods.metadata.remainingItemCount ?? 0) !== 0) {
    throw new Error(sandboxText.incompleteList);
  }
  return pods.items;
}

function jobComplete(job: JobStatus, namespace: string, name: string, uid: string): boolean {
  if (confirmedUid(job, namespace, name) !== uid) throw new Error(sandboxText.replaced);
  const status = job.status;
  const conditions = status?.conditions?.filter(entry => entry.status === "True") ?? [];
  if ((status?.failed ?? 0) !== 0 || conditions.some(c => c.type === "Failed" || c.type === "FailureTarget")) {
    throw new Error(sandboxText.failed);
  }
  if (!conditions.some(c => c.type === "Complete")) return false;
  if (status?.succeeded !== 1 || (status.active ?? 0) !== 0 || (status.terminating ?? 0) !== 0) {
    throw new Error(sandboxText.ambiguous);
  }
  return true;
}

function resultPod(list: PodList, namespace: string, job: string, jobUid: string) {
  const items = completeList(list);
  const pod = items.length === 1 ? items[0] : undefined;
  const meta = pod?.metadata;
  const owners = meta?.ownerReferences?.filter(owner => owner.controller === true);
  const owner = owners?.length === 1 ? owners[0] : undefined;
  const tools = pod?.status?.containerStatuses?.filter(container => container.name === "tool");
  const tool = tools?.length === 1 ? tools[0] : undefined;
  if (meta?.namespace !== namespace || typeof meta.name !== "string" || !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(meta.name)
    || typeof meta.uid !== "string" || !meta.uid.trim() || owner?.apiVersion !== "batch/v1" || owner.kind !== "Job"
    || owner.name !== job || owner.uid !== jobUid || pod?.status?.phase !== "Succeeded"
    || tool?.restartCount !== 0 || tool.state?.terminated?.exitCode !== 0) {
    throw new Error(sandboxText.source);
  }
  return { name: meta.name, uid: meta.uid };
}

export class KubernetesSandboxExecutor implements SandboxExecutor {
  constructor(
    private readonly options: SandboxOptions,
    private readonly transport: KubernetesTransport,
    private readonly wait: (milliseconds: number) => Promise<void> = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    private readonly now: () => number = () => performance.now(),
  ) {}

  snapshot(): SandboxSnapshot {
    return {
      enabled: this.options.enabled,
      available: this.options.enabled,
      reason: this.options.enabled ? null : "Изолированное выполнение выключено",
      namespace: this.options.namespace,
      wasiImage: this.options.wasiImage,
      runtimeClass: this.options.runtimeClass || null,
      networkPolicyEnforced: this.options.networkPolicyEnforced,
    };
  }

  // Socket inactivity timeouts are insufficient for a slow response that
  // continues to deliver bytes. The same budget covers setup and all reads.
  private async request<T>(deadline: number, method: string, url: string, body?: JsonObject,
    hooks: { observe?: () => void; submitting?: () => void; remember?: (value: T) => void; maxLogBytes?: number } = {}): Promise<T> {
    const { observe, submitting, remember } = hooks;
    const start = this.now();
    const expires = Math.min(deadline, start + 8_000);
    const remaining = expires - start;
    if (remaining <= 0) throw new Error(sandboxText.deadline);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const stopped = new Promise<never>((_, reject) => {
      const cancel = (error: unknown) => {
        reject(error);
        controller.abort();
      };
      timer = setTimeout(() => cancel(new Error(sandboxText.apiTimeout)), Math.ceil(remaining));
      if (observe) {
        poll = setInterval(() => {
          try { observe(); } catch (error) { cancel(error); }
        }, 200);
      }
    });
    try {
      submitting?.();
      const response = this.transport.request<T>(method, url, body, undefined, controller.signal, hooks.maxLogBytes);
      const value = await Promise.race([response, stopped]);
      // A delayed event loop can deliver the response before an overdue
      // timer. Retain confirmed object IDs for cleanup only in that case.
      remember?.(value);
      if (this.now() >= expires) throw new Error(sandboxText.apiTimeout);
      return value;
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
    }
  }

  private async pause(deadline: number): Promise<void> {
    const remaining = deadline - this.now();
    if (remaining > 0) await this.wait(Math.min(200, remaining));
  }

  private async stopJob(jobUrl: string, podsUrl: string, name: string, uid: string): Promise<boolean> {
    const deadline = this.now() + 5_000;
    // A successful foreground DELETE only starts deletion. A Pod count alone
    // is also inconclusive while the Job can still create a replacement.
    try {
      await this.request(deadline, "DELETE", jobUrl, {
        ...deleteOptions(uid), propagationPolicy: "Foreground", gracePeriodSeconds: 0,
      });
    } catch (error) {
      if (!jobAbsent(error, name)) return false;
    }
    for (let attempt = 0; attempt < 25 && this.now() < deadline; attempt += 1) {
      try {
        const job = await this.request<JobStatus>(deadline, "GET", jobUrl);
        if (confirmedUid(job, this.options.namespace, name) !== uid) return false;
      } catch (error) {
        if (!jobAbsent(error, name)) return false;
        const pods = await this.request<PodList>(deadline, "GET", podsUrl);
        if (completeList(pods).length === 0 && this.now() < deadline) return true;
      }
      await this.pause(deadline);
    }
    return false;
  }

  async execute(input: SandboxExecution): Promise<unknown> {
    if (!this.options.enabled) throw new Error(sandboxText.disabled);
    if (input.transport === "container" && !this.options.networkPolicyEnforced) {
      throw new Error(sandboxText.enforcement);
    }
    const deadline = this.now() + (input.profile.timeoutSeconds + 5) * 1_000;
    input.assertAllowed("before-submit");
    const name = resourceName(input.callId);
    const namespace = encodeURIComponent(this.options.namespace);
    const secretPath = `/api/v1/namespaces/${namespace}/secrets`;
    const networkPolicyPath = `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;
    const jobPath = `/apis/batch/v1/namespaces/${namespace}/jobs`;
    const jobUrl = `${jobPath}/${encodeURIComponent(name)}`;
    const podsUrl = `/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`${CALL_LABEL}=${name.slice(-20)}`)}`;
    const installed: Partial<Record<"secret" | "policy" | "job", string>> = {};
    const attempted = new Set<keyof typeof installed>();
    const create = async (key: keyof typeof installed, path: string, spec: JsonObject) => {
      await this.request<ObjectIdentity>(deadline, "POST", path, spec, {
        submitting: () => { attempted.add(key); },
        remember: resource => { installed[key] = confirmedUid(resource, this.options.namespace, name); },
      });
    };
    try {
      await create("secret", secretPath, buildSandboxSecret(input, this.options.namespace));
      input.assertAllowed("before-submit");
      await create("policy", networkPolicyPath, buildSandboxNetworkPolicy(input, this.options.namespace));
      input.assertAllowed("before-submit");
      await create("job", jobPath, buildSandboxJob(input, this.options));
      const uid = installed.job!;
      const observe = () => {
        input.assertAllowed("submitted");
        if (this.now() >= deadline) throw new Error(sandboxText.deadline);
      };
      const read = async <T>(url: string, maxLogBytes?: number) => {
        observe();
        const response = await this.request<T>(deadline, "GET", url, undefined, { observe, maxLogBytes });
        observe();
        return response;
      };
      const complete = async () => jobComplete(await read<JobStatus>(jobUrl), this.options.namespace, name, uid);
      while (!await complete()) await this.pause(deadline);
      const source = async () => resultPod(await read<PodList>(podsUrl), this.options.namespace, name, uid);
      const pod = await source();
      const result = await read<unknown>(
        `/api/v1/namespaces/${namespace}/pods/${encodeURIComponent(pod.name)}/log?container=tool`, input.maxResponseBytes,
      );
      // The log endpoint addresses a Pod by name, not UID. Check both
      // identities again before accepting a result observed across the gap.
      const current = await source();
      if (current.name !== pod.name || current.uid !== pod.uid || !await complete()) {
        throw new Error(sandboxText.changed);
      }
      const encoded = JSON.stringify(result);
      if (encoded === undefined || Buffer.byteLength(encoded, "utf8") > input.maxResponseBytes) {
        throw new Error(sandboxText.outputLimit);
      }
      observe();
      return result;
    } finally {
      // A lost POST response is not permission to delete by name. Keep
      // the network boundary if submission or termination is uncertain.
      const { job: jobUid, secret: secretUid, policy: policyUid } = installed;
      const job = !attempted.has("job") ? "not_submitted"
        : jobUid && await this.stopJob(jobUrl, podsUrl, name, jobUid).catch(() => false) ? "stopped" : "unconfirmed";
      // Give cleanup its own finite budget even if the execution ran out of time.
      const cleanupDeadline = this.now() + 5_000;
      const remove = async (key: "secret" | "policy", path: string, uid?: string): Promise<ResourceCleanup> => {
        if (!uid) return attempted.has(key) ? "unconfirmed" : "not_submitted";
        try {
          await this.request(cleanupDeadline, "DELETE", `${path}/${encodeURIComponent(name)}`, deleteOptions(uid));
          return "delete_requested";
        } catch { return "unconfirmed"; }
      };
      const [secret, networkPolicy] = await Promise.all([
        remove("secret", secretPath, secretUid),
        job === "unconfirmed" ? "retained" as const : remove("policy", networkPolicyPath, policyUid),
      ]);
      try { input.onCleanup?.({ job, secret, networkPolicy }); }
      catch { console.warn("Не удалось передать состояние очистки sandbox"); }
    }
  }
}

class DisabledSandboxExecutor implements SandboxExecutor {
  constructor(private readonly options: SandboxOptions, private readonly reason: string) {}

  snapshot(): SandboxSnapshot {
    return {
      enabled: this.options.enabled,
      available: false,
      reason: this.reason,
      namespace: this.options.namespace,
      wasiImage: this.options.wasiImage,
      runtimeClass: this.options.runtimeClass || null,
      networkPolicyEnforced: this.options.networkPolicyEnforced,
    };
  }

  async execute(_input: SandboxExecution): Promise<unknown> {
    throw new Error(this.reason);
  }
}

export function createSandboxExecutor(config: CoordinatorConfig): SandboxExecutor {
  const options: SandboxOptions = {
    enabled: config.sandboxEnabled,
    namespace: config.sandboxNamespace,
    wasiImage: config.sandboxWasiImage,
    runtimeClass: config.sandboxRuntimeClass,
    networkPolicyEnforced: config.sandboxNetworkPolicyEnforced,
  };
  if (!config.sandboxEnabled) return new DisabledSandboxExecutor(options, sandboxText.disabled);
  if (!/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(options.namespace)) {
    return new DisabledSandboxExecutor(options, sandboxText.namespace);
  }
  if (!options.wasiImage) return new DisabledSandboxExecutor(options, sandboxText.image);
  if (options.runtimeClass && !/^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/.test(options.runtimeClass)) {
    return new DisabledSandboxExecutor(options, sandboxText.runtime);
  }
  if (!fs.existsSync(`${SERVICE_ACCOUNT_DIR}/token`) || !fs.existsSync(`${SERVICE_ACCOUNT_DIR}/ca.crt`)) {
    return new DisabledSandboxExecutor(options, sandboxText.account);
  }
  return new KubernetesSandboxExecutor(options, new InClusterKubernetesTransport());
}

export function sandboxCatalogTool(profile: McpSandboxSummary, publicName: string): McpCatalogTool {
  return {
    name: profile.tool.name,
    publicName,
    title: profile.tool.title ?? null,
    description: profile.tool.description ?? "",
    inputSchema: profile.tool.inputSchema,
    outputSchema: profile.tool.outputSchema ?? null,
    annotations: profile.tool.annotations ?? null,
  };
}
