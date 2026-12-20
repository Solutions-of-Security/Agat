import { readFile } from "node:fs/promises";
import { parseModelJournalQuery } from "./model-journal-query.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { OPERATIONS, operationRequest, type Operation } from "./operations.js";

export class AgatApiError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) { super(message); }
}

export interface AgatClientOptions {
  url?: string;
  projectId?: string;
  accessToken?: string;
  accessTokenFile?: string;
  adminToken?: string;
  adminTokenFile?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetcher?: typeof fetch;
}

export interface Capabilities {
  schemaVersion: 1;
  subject: string;
  projectId: string;
  roles: string[];
  operations: Operation[];
}

async function credential(value: string | undefined, filename: string | undefined): Promise<string | undefined> {
  if (value && filename) throw new AgatApiError("CONFIG", "Use either a token or a token file");
  let result: string | undefined;
  try { result = filename ? (await readFile(filename, "utf8")).trim() : value?.trim(); }
  catch { throw new AgatApiError("CONFIG", "Cannot read the configured token file"); }
  if (filename && !result) throw new AgatApiError("CONFIG", "Token file is empty");
  if (result && (result.length > 32_000 || /[\s\x00-\x1f\x7f]/.test(result))) {
    throw new AgatApiError("CONFIG", "Invalid token format");
  }
  return result;
}

export class AgatApiClient {
  private readonly base: URL;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly fetcher: typeof fetch;
  readonly projectId: string;
  private readonly validator = new AjvJsonSchemaValidator();

  constructor(private readonly options: AgatClientOptions = {}) {
    try { this.base = new URL(options.url || "http://127.0.0.1:8787"); }
    catch { throw new AgatApiError("CONFIG", "Invalid Agat URL"); }
    const local = new Set(["localhost", "127.0.0.1", "[::1]"]).has(this.base.hostname);
    if (this.base.protocol !== "https:" && !(local && this.base.protocol === "http:")) {
      throw new AgatApiError("CONFIG", "Remote Agat URLs must use HTTPS");
    }
    if (this.base.username || this.base.password || this.base.search || this.base.hash) {
      throw new AgatApiError("CONFIG", "Agat URL cannot contain credentials, query parameters or a fragment");
    }
    this.projectId = options.projectId || "default";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(this.projectId)) throw new AgatApiError("CONFIG", "Invalid project ID");
    if ((options.accessToken || options.accessTokenFile) && (options.adminToken || options.adminTokenFile)) {
      throw new AgatApiError("CONFIG", "Bearer and legacy admin credentials cannot be combined");
    }
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 8_388_608;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 300_000) {
      throw new AgatApiError("CONFIG", "Timeout must be between 100 and 300000 milliseconds");
    }
    if (!Number.isInteger(this.maxResponseBytes) || this.maxResponseBytes < 1 || this.maxResponseBytes > 64 * 1024 * 1024) {
      throw new AgatApiError("CONFIG", "Invalid response size limit");
    }
    this.fetcher = options.fetcher ?? fetch;
  }

  async request(method: string, apiPath: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) throw new AgatApiError("USAGE", "Unsupported HTTP method");
    // Never forward credentials to an absolute URL, a worker API, or an internal
    // endpoint. Query parameters are supported; encoded path traversal is not.
    let decoded: string;
    try { decoded = decodeURIComponent(apiPath.split("?", 1)[0]!); }
    catch { throw new AgatApiError("USAGE", "Invalid API path encoding"); }
    const connection = /^\/model-connections\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(\/catalog(?:\/endpoints)?)?(?:\?revision=([1-9]\d{0,15}))?$/.exec(apiPath);
    const modelPath = (apiPath === "/model-connections" && (method === "GET" || method === "POST"))
      || (method === "GET" && apiPath.startsWith("/model-connections?")
        && parseModelJournalQuery(new URL(apiPath,this.base).searchParams) !== null)
      || (apiPath === "/model-budgets" && method === "PUT")
      || (method === "PUT" && /^\/model-calls\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/settlement$/.test(apiPath))
      || (connection !== null && (connection[2] === undefined || Number.isSafeInteger(Number(connection[2])))
        && (connection[1]!=="/catalog/endpoints" || connection[2]!==undefined)
        && (connection[1] ? method === "POST"
          : connection[2] ? method === "DELETE" && body === undefined : method === "PATCH"));
    const reportPath = /^\/(?:artifacts\/[^/]+\/(?:decisions|export|eval-candidate|eval-dataset)|report-rework-tasks\/[^/]+)$/.test(decoded);
    if (!apiPath.startsWith("/") || apiPath.startsWith("//") || /[\\#\x00-\x20\x7f]/.test(apiPath)
      || decoded.includes("\\") || decoded.includes("%") || decoded.split("/").some((part) => part === "." || part === "..")
      || (!modelPath && !reportPath && !/^\/(?:auth\/(?:me|config)|capabilities|openapi\.json|health|deployment|projects|overview|agents|runs|processes|process-templates|process-instances|process-packs|approvals|knowledge|fleet|credentials|mcp|a2a|local-workers|settings|evals|local-decisions|nodes|data)(?:\/|\?|$)/.test(apiPath))) {
      throw new AgatApiError("USAGE", "Use a dashboard API path relative to /api/v1");
    }
    if (method === "GET" && body !== undefined) throw new AgatApiError("USAGE", "GET requests cannot have a body");
    const token = await credential(this.options.accessToken, this.options.accessTokenFile);
    const admin = await credential(this.options.adminToken, this.options.adminTokenFile);
    const headers: Record<string, string> = { accept: "application/json", "x-agat-project-id": this.projectId };
    if (token) headers.authorization = `Bearer ${token}`;
    if (admin) headers["x-agat-admin-token"] = admin;
    if (body !== undefined) headers["content-type"] = "application/json";
    const url = new URL(`${this.base.pathname.replace(/\/+$/, "")}/api/v1${apiPath}`, this.base.origin);
    if (url.origin !== this.base.origin) throw new AgatApiError("CONFIG", "API request must stay on the configured Agat origin");
    try {
      const response = await this.fetcher(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs) });
      if (response.status === 204) return { ok: true };
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.length;
            if (size > this.maxResponseBytes) {
              await reader.cancel();
              throw new AgatApiError("RESPONSE_TOO_LARGE", "Agat response exceeded the size limit; check task status before retrying a mutation", response.status);
            }
            chunks.push(chunk.value);
          }
        } finally { reader.releaseLock(); }
      }
      let payload: unknown;
      try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch {
        // Reverse proxies can reject credentials before the JSON API sees a request.
        if (response.status !== 401 && response.status !== 403) {
          throw new AgatApiError("INVALID_RESPONSE", "Agat returned a non-JSON response", response.status);
        }
      }
      if (!response.ok) {
        const detail = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
        let message = typeof detail.error === "string" ? detail.error : `Agat returned HTTP ${response.status}`;
        // Include enough lookahead to redact a credential that straddles the display limit.
        const apiKey = modelPath && body && typeof body === "object" && "apiKey" in body ? body.apiKey : undefined;
        const secrets = [token, admin, typeof apiKey === "string" ? apiKey.trim() : undefined]
          .filter((s): s is string => typeof s === "string" && s.length > 0)
          .sort((a, b) => b.length - a.length);
        for (const secret of secrets) message = message.slice(0, 2_000 + secret.length).replaceAll(secret, "[redacted]");
        message = message.slice(0, 2_000);
        const code = response.status === 401 ? "UNAUTHENTICATED" : response.status === 403 ? "FORBIDDEN"
          : response.status === 409 && detail.code === "PROCESS_DRAFT_CONFLICT" ? "PROCESS_DRAFT_CONFLICT" : "HTTP_ERROR";
        throw new AgatApiError(code, message, response.status);
      }
      return payload;
    } catch (error) {
      if (error instanceof AgatApiError) throw error;
      if (signal?.aborted) throw new AgatApiError("CANCELLED", "Agat request cancelled; an accepted task may still be running");
      // Do not echo fetch errors: they may contain a URL or credential headers.
      throw new AgatApiError("TRANSPORT", "Agat request failed or timed out; check task status before retrying a mutation");
    }
  }

  async capabilities(signal?: AbortSignal): Promise<Capabilities> {
    const payload = await this.request("GET", "/capabilities", undefined, signal) as Capabilities;
    if (!payload || payload.schemaVersion !== 1 || payload.projectId !== this.projectId || !Array.isArray(payload.operations)
      || !payload.operations.every((item) => item && typeof item === "object" && typeof item.name === "string")) {
      throw new AgatApiError("INVALID_RESPONSE", "Agat returned incompatible capabilities");
    }
    return payload;
  }

  async call(name: string, input: unknown = {}, signal?: AbortSignal): Promise<unknown> {
    const item = OPERATIONS.find((operation) => operation.name === name);
    if (!item) throw new AgatApiError("USAGE", `Unknown operation: ${name}`);
    const draftWrite = name === "processes.update" || name === "processes.publish";
    if (draftWrite) {
      // Snapshot the reviewed graph and its guard together before capability discovery yields.
      try { input = structuredClone(input); }
      catch { throw new AgatApiError("USAGE", "Process draft arguments must be JSON data"); }
    }
    const valid = this.validator.getValidator(item.inputSchema as JsonSchemaType)(input);
    if (!valid.valid) throw new AgatApiError("USAGE", "Invalid operation arguments; inspect the inputSchema in agat capabilities");
    let request: ReturnType<typeof operationRequest>;
    try { request = operationRequest(item, input); }
    catch (error) { throw new AgatApiError("USAGE", error instanceof Error ? error.message : "Invalid operation arguments"); }
    const guarded = draftWrite && request.body !== undefined && Object.hasOwn(request.body, "expectedDraftRevision");
    // A caller may have read an absent revision from a legacy response. Never serialize this as an unguarded write.
    if (guarded && request.body?.expectedDraftRevision === undefined) {
      throw new AgatApiError("USAGE", "A supplied draft revision must have a value");
    }
    const capabilities = await this.capabilities(signal);
    const advertised = capabilities.operations.find((operation) => operation.name === name);
    if (!advertised) {
      throw new AgatApiError("FORBIDDEN", "Operation is not allowed for the authenticated role", 403);
    }
    if (guarded) {
      // Older coordinators accept the same operation but can silently ignore a revision.
      const body = advertised.inputSchema?.properties?.body as { properties?: { expectedDraftRevision?: { type?: string } } } | undefined;
      if (body?.properties?.expectedDraftRevision?.type !== "string") {
        throw new AgatApiError("UNSUPPORTED_OPERATION", "Upgrade all Agat coordinators before using draft revision checks");
      }
    }
    // Backend authorization remains mandatory even after capability discovery.
    return this.request(item.method, request.path, request.body, signal);
  }
}
