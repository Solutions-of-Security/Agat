import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { parseStrictJson } from "./strict-json.js";

import {
  A2A_MEDIA_TYPE,
  A2A_PROTOCOL_VERSION,
} from "./a2a.js";
import type {
  A2ARemoteAuthMaterial,
  A2ARemoteConnection,
} from "./types.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
// A BlockList containing ::ffff:0:0/96 can also match native IPv4.
// Keep the mapped-address restriction scoped to IPv6.
const BLOCKED_IPV4 = new BlockList();
const BLOCKED_IPV6 = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED_IPV4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
] as const) {
  BLOCKED_IPV6.addSubnet(network, prefix, "ipv6");
}

export interface A2AOutboundPolicy {
  allowLoopback: boolean;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface A2ATransportResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  duplicateHeaders?: readonly string[];
  body: Buffer;
}

export interface DiscoveredA2ARemote {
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
  cardSha256: string;
}

export class A2ATransportError extends Error {
  constructor(
    message: string,
    readonly httpStatus = 502,
    readonly upstreamStatus: number | null = null,
  ) {
    super(message);
  }
}

function normalizedExternalUrl(value: string, label: string, allowQuery: boolean): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new A2ATransportError(`${label} должен быть абсолютным HTTP(S) URL`, 400);
  }
  if (!url.hostname || url.username || url.password || url.hash || (!allowQuery && url.search)) {
    throw new A2ATransportError(`${label} не должен содержать credentials, fragment${allowQuery ? "" : " или query"}`, 400);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(normalizedHostname(url)))) {
    throw new A2ATransportError(`${label} требует HTTPS; HTTP разрешён только для loopback`, 400);
  }
  return url;
}

function normalizedHostname(url: URL): string {
  return url.hostname.startsWith("[") && url.hostname.endsWith("]")
    ? url.hostname.slice(1, -1)
    : url.hostname;
}

function addressBlocked(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return BLOCKED_IPV4.check(address, "ipv4");
  if (family === 6) return BLOCKED_IPV6.check(address, "ipv6");
  return true;
}

function literalAddress(url: URL, policy: Pick<A2AOutboundPolicy,"allowLoopback">): {address:string;family:4|6} | null {
  const hostname = normalizedHostname(url);
  const directFamily = isIP(hostname);
  if (directFamily) {
    if (addressBlocked(hostname) && !(policy.allowLoopback && LOOPBACK_HOSTS.has(hostname))) {
      throw new A2ATransportError("Outbound A2A URL указывает на запрещённый сетевой диапазон", 400);
    }
    return { address: hostname, family: directFamily as 4 | 6 };
  }
  if (LOOPBACK_HOSTS.has(hostname)) {
    if (!policy.allowLoopback) throw new A2ATransportError("Loopback outbound A2A выключен policy", 400);
    return { address: "127.0.0.1", family: 4 };
  }
  return null;
}

// Only inspect the stored URL and local policy. Dispatch must still resolve
// the destination and check the actual addresses for every request.
export function checkStoredA2AUrl(value: string, allowLoopback: boolean) {
  const url = normalizedExternalUrl(value,"Outbound A2A URL",false);
  literalAddress(url,{allowLoopback});
}

async function pinnedAddress(url: URL, policy: A2AOutboundPolicy): Promise<{ address: string; family: 4 | 6 }> {
  const direct = literalAddress(url,policy);
  if (direct) return direct;
  const hostname = normalizedHostname(url);
  let addresses: Array<{ address: string; family: 4 | 6 }>;
  try {
    addresses = (await lookup(hostname, { all: true, verbatim: true }))
      .map((candidate) => ({
        address: candidate.address,
        family: candidate.family === 6 ? 6 as const : 4 as const,
      }));
  } catch {
    throw new A2ATransportError("Не удалось разрешить hostname outbound A2A", 502);
  }
  if (!addresses.length || addresses.some((candidate) => addressBlocked(candidate.address))) {
    throw new A2ATransportError("Outbound A2A hostname разрешается в запрещённый сетевой диапазон", 400);
  }
  const selected = addresses[0]!;
  return { address: selected.address, family: selected.family };
}

export async function validateA2AOutboundTarget(
  rawUrl: string,
  policy: A2AOutboundPolicy,
  allowQuery = false,
): Promise<void> {
  const url = normalizedExternalUrl(rawUrl, "Outbound A2A URL", allowQuery);
  await pinnedAddress(url, policy);
}

type HttpDispatch = (start: () => void) => void;

export async function a2aHttpRequest(
  rawUrl: string,
  input: {
    method: "GET" | "POST" | "DELETE";
    headers?: Record<string, string>;
    body?: Buffer | string;
    allowQuery?: boolean;
    omitTaskHistory?: boolean;
    beforeSend?: () => void;
    dispatch?: HttpDispatch;
    onRequestCreated?: () => void;
    signal?: AbortSignal;
  },
  policy: A2AOutboundPolicy,
): Promise<A2ATransportResponse> {
  const url = normalizedExternalUrl(rawUrl, "Outbound A2A URL", input.allowQuery === true);
  // Add this fixed A2A option only after rejecting queries in the supplied URL.
  if (input.omitTaskHistory) url.searchParams.set("historyLength", "0");
  const target = await pinnedAddress(url, policy);
  input.signal?.throwIfAborted();
  input.beforeSend?.();
  const hostname = normalizedHostname(url);
  const body = input.body === undefined
    ? null
    : typeof input.body === "string" ? Buffer.from(input.body, "utf8") : input.body;
  const requestHeaders: Record<string, string> = {
    accept: A2A_MEDIA_TYPE,
    host: url.host,
    ...input.headers,
  };
  if (body) requestHeaders["content-length"] = String(body.byteLength);
  const requestImpl = url.protocol === "https:" ? https.request : http.request;
  return new Promise<A2ATransportResponse>((resolve, reject) => {
    const start = () => {
      const request = requestImpl({
        signal: input.signal,
        protocol: url.protocol,
        hostname: target.address,
        family: target.family,
        port: url.port || undefined,
        method: input.method,
        path: `${url.pathname}${url.search}`,
        headers: requestHeaders,
        ...(url.protocol === "https:" ? { servername: hostname, rejectUnauthorized: true } : {}),
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const advertised = Number.parseInt(response.headers["content-length"] ?? "", 10);
        if (Number.isFinite(advertised) && advertised > policy.maxResponseBytes) {
          response.destroy();
          reject(new A2ATransportError("Ответ outbound A2A превышает policy размера"));
          return;
        }
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > policy.maxResponseBytes) {
            response.destroy(new A2ATransportError("Ответ outbound A2A превышает policy размера"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          // Node can silently keep just the first Retry-After or Content-Type.
          // Preserve duplicate field names independently of the merged values.
          const duplicateHeaders = Object.entries(response.headersDistinct ?? {})
            .filter(([, values]) => values && values.length > 1).map(([name]) => name);
          resolve({
            status: response.statusCode ?? 502,
            headers: response.headers,
            ...(duplicateHeaders.length && { duplicateHeaders }),
            body: Buffer.concat(chunks),
          });
        });
        response.on("error", (error) => reject(error instanceof A2ATransportError
          ? error
          : new A2ATransportError("Чтение ответа HTTP прервано")));
      });
      request.setTimeout(policy.timeoutMs, () => request.destroy(new A2ATransportError("Timeout outbound A2A")));
      request.on("error", (error) => reject(error instanceof A2ATransportError
        ? error
        : new A2ATransportError(`Transport outbound A2A недоступен: ${error.message}`)));
      // Header validation in the Node constructor may throw synchronously.
      // From the first write onwards the outcome may be unknown.
      input.onRequestCreated?.();
      if (body) request.write(body);
      request.end();
    };
    if (input.dispatch) input.dispatch(start);
    else start();
  });
}

export function isPartialResponse(response: A2ATransportResponse): boolean {
  return response.status === 206 || response.headers["content-range"] !== undefined;
}

function parseJsonObject(response: A2ATransportResponse, operation: string): Record<string, unknown> {
  if (isPartialResponse(response)) throw new A2ATransportError(`${operation} вернул только часть ответа`, 502, response.status);
  let payload: unknown;
  try {
    payload = parseStrictJson(response.body);
  } catch {
    throw new A2ATransportError(`${operation} вернул невалидный JSON`, 502, response.status);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new A2ATransportError(`${operation} вернул не JSON-объект`, 502, response.status);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new A2ATransportError(`${operation} вернул HTTP ${response.status}`, 502, response.status);
  }
  return payload as Record<string, unknown>;
}

function mediaTypeArray(value: unknown, fallback: string[] | null, field: string): string[] {
  if (value === undefined && fallback !== null) return fallback;
  if (!Array.isArray(value) || value.length > 64 || value.some((item) => typeof item !== "string" || !MEDIA_TYPE.test(item.trim().toLowerCase()))) {
    throw new A2ATransportError(`${field} в Agent Card содержит некорректный media type`, 400);
  }
  const result = (value as string[]).map((item) => item.trim().toLowerCase());
  return [...new Set(result)];
}

function cardIdentifier(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new A2ATransportError(`${field} в Agent Card некорректен`, 400);
  }
  return value.trim();
}

export async function discoverA2ARemote(
  agentCardUrl: string,
  skillId: string | undefined,
  policy: A2AOutboundPolicy,
  controls: { beforeSend?: () => void; beforeInterfaceLookup?: () => void; signal?: AbortSignal; dispatch?: HttpDispatch } = {},
): Promise<DiscoveredA2ARemote> {
  if (skillId !== undefined && (typeof skillId !== "string" || !skillId || skillId !== skillId.trim() || skillId.length > 200)) {
    throw new A2ATransportError("Укажите непустой идентификатор навыка A2A без пробелов по краям", 400);
  }
  const normalizedCardUrl = normalizedExternalUrl(agentCardUrl, "Agent Card URL", false).toString();
  const response = await a2aHttpRequest(normalizedCardUrl, {
    signal: controls.signal, beforeSend: controls.beforeSend, dispatch: controls.dispatch,
    method: "GET",
    headers: { accept: "application/json, application/a2a+json" },
  }, policy);
  const card = parseJsonObject(response, "Agent Card");
  const interfaces = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
  const selectedInterface = interfaces.find((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const value = candidate as Record<string, unknown>;
    return value.protocolBinding === "HTTP+JSON" && value.protocolVersion === A2A_PROTOCOL_VERSION;
  }) as Record<string, unknown> | undefined;
  if (!selectedInterface || typeof selectedInterface.url !== "string") {
    throw new A2ATransportError(`Agent Card не объявляет HTTP+JSON ${A2A_PROTOCOL_VERSION}`, 400);
  }
  const interfaceTarget = normalizedExternalUrl(selectedInterface.url, "A2A interface URL", false);
  controls.beforeInterfaceLookup?.();
  await pinnedAddress(interfaceTarget, policy);
  const interfaceUrl = interfaceTarget.toString().replace(/\/+$/, "");
  const skills = Array.isArray(card.skills) ? card.skills.filter((item): item is Record<string, unknown> => (
    Boolean(item) && typeof item === "object" && !Array.isArray(item)
  )) : [];
  if (Array.isArray(card.skills) && skills.length !== card.skills.length) {
    throw new A2ATransportError("Некорректный список навыков в Agent Card", 400);
  }
  const selectedSkill = skillId !== undefined
    ? skills.find((skill) => skill.id === skillId)
    : skills[0];
  if (!selectedSkill) {
    throw new A2ATransportError("Указанный A2A skill отсутствует в Agent Card", 400);
  }
  const discoveredSkillId = cardIdentifier(selectedSkill.id, "skills[].id", 200);
  if (selectedSkill.id !== discoveredSkillId || skills.some(other => other !== selectedSkill &&
      typeof other.id === "string" && other.id.trim() === discoveredSkillId)) {
    throw new A2ATransportError("Идентификатор выбранного навыка в Agent Card неоднозначен", 400);
  }
  const discoveredSkillName = cardIdentifier(selectedSkill.name, "skills[].name", 120);
  const tenant = selectedInterface.tenant === undefined || selectedInterface.tenant === ""
    ? null
    : cardIdentifier(selectedInterface.tenant, "supportedInterfaces[].tenant", 200);
  if (tenant !== null && (tenant !== selectedInterface.tenant || tenant === "." || tenant === "..")) {
    throw new A2ATransportError("Идентификатор tenant в Agent Card некорректен", 400);
  }
  const capabilities = card.capabilities && typeof card.capabilities === "object" && !Array.isArray(card.capabilities)
    ? card.capabilities as Record<string, unknown>
    : {};
  const defaultInputModes = mediaTypeArray(card.defaultInputModes, null, "defaultInputModes");
  const defaultOutputModes = mediaTypeArray(card.defaultOutputModes, null, "defaultOutputModes");
  return {
    name: typeof card.name === "string" && card.name.trim()
      ? cardIdentifier(card.name, "name", 120)
      : discoveredSkillName,
    description: typeof card.description === "string" ? card.description.trim().slice(0, 2_000) : "",
    agentCardUrl: normalizedCardUrl,
    interfaceUrl,
    protocolVersion: A2A_PROTOCOL_VERSION,
    tenant,
    skillId: discoveredSkillId,
    skillName: discoveredSkillName,
    inputModes: mediaTypeArray(selectedSkill.inputModes, defaultInputModes, "skills[].inputModes"),
    outputModes: mediaTypeArray(selectedSkill.outputModes, defaultOutputModes, "skills[].outputModes"),
    capabilities: {
      streaming: capabilities.streaming === true,
      pushNotifications: capabilities.pushNotifications === true,
    },
    cardSha256: createHash("sha256").update(response.body).digest("hex"),
  };
}

export async function outboundAuthorization(
  auth: A2ARemoteAuthMaterial,
  subjectToken: string | null,
  policy: A2AOutboundPolicy,
  beforeExchange?: () => void,
  dispatch?: HttpDispatch,
): Promise<string | null> {
  if (auth.mode === "none") return null;
  if (auth.mode === "bearer") {
    if (!auth.bearerToken) throw new A2ATransportError("Bearer credential outbound peer не настроен", 409);
    return `Bearer ${auth.bearerToken}`;
  }
  if (!subjectToken) throw new A2ATransportError("Delegated outbound вызов требует OIDC access token пользователя", 403);
  if (!auth.tokenUrl || !auth.clientId || !auth.clientSecret) {
    throw new A2ATransportError("OAuth token exchange outbound peer настроен неполностью", 409);
  }
  const parameters = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: subjectToken,
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
  });
  if (auth.audience) parameters.set("audience", auth.audience);
  if (auth.scopes?.length) parameters.set("scope", auth.scopes.join(" "));
  const clientCredential = Buffer.from(`${auth.clientId}:${auth.clientSecret}`, "utf8").toString("base64");
  const response = await a2aHttpRequest(auth.tokenUrl, {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: `Basic ${clientCredential}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    beforeSend: beforeExchange, dispatch,
    body: parameters.toString(),
  }, { ...policy, maxResponseBytes: Math.min(policy.maxResponseBytes, 262_144) });
  const token = parseJsonObject(response, "OAuth token exchange");
  if (typeof token.access_token !== "string" || !token.access_token || token.access_token.length > 32_000) {
    throw new A2ATransportError("OAuth token exchange не вернул bounded access_token", 502, response.status);
  }
  if (token.token_type !== undefined && (typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer")) {
    throw new A2ATransportError("OAuth token exchange вернул неподдерживаемый token_type", 502, response.status);
  }
  return `Bearer ${token.access_token}`;
}

// Use the same serialization for a direct message review and the HTTP body.
export function a2aRequestBody(remote: A2ARemoteConnection, body: Record<string, unknown>) {
  return JSON.stringify(remote.tenant ? { ...body, tenant: remote.tenant } : body);
}

export async function invokeA2ARemote(
  remote: A2ARemoteConnection,
  auth: A2ARemoteAuthMaterial,
  subjectToken: string | null,
  operation: "message:send" | `tasks/${string}` | `tasks/${string}:cancel`,
  body: Record<string, unknown> | null,
  policy: A2AOutboundPolicy,
  controls: { beforeSend?: () => void; beforeExchange?: () => void; afterExchange?: () => void;
    signal?: AbortSignal; omitTaskHistory?: boolean; dispatch?: HttpDispatch; onRequestCreated?: () => void } = {},
): Promise<Record<string, unknown>> {
  const authorization = await outboundAuthorization(auth, subjectToken, policy, controls.beforeExchange, controls.dispatch);
  if (auth.mode === "oauth2_token_exchange") controls.afterExchange?.();
  const tenantPrefix = remote.tenant ? `${encodeURIComponent(remote.tenant)}/` : "";
  const effectiveBody = body ? a2aRequestBody(remote,body) : null;
  const poll = operation.startsWith("tasks/") && !operation.endsWith(":cancel");
  const response = await a2aHttpRequest(`${remote.interfaceUrl}/${tenantPrefix}${operation}`, {
    omitTaskHistory: poll && controls.omitTaskHistory,
    signal: controls.signal, beforeSend: controls.beforeSend, dispatch: controls.dispatch,
    method: poll ? "GET" : "POST", onRequestCreated:controls.onRequestCreated,
    headers: {
      "a2a-version": A2A_PROTOCOL_VERSION,
      ...(effectiveBody ? { "content-type": A2A_MEDIA_TYPE } : {}),
      ...(authorization ? { authorization } : {}),
    },
    ...(effectiveBody ? { body: effectiveBody } : {}),
  }, { ...policy, maxResponseBytes: Math.min(policy.maxResponseBytes, remote.maxResponseBytes) });
  return parseJsonObject(response, `Outbound A2A ${operation}`);
}

export async function sendA2APush(
  url: string,
  authorization: string | null,
  payload: Record<string, unknown>,
  policy: A2AOutboundPolicy,
  guard: {
    check: () => void;
    verify: (url: string, authorization: string | null, body: string) => void;
    dispatch: (send: () => void) => void;
  },
): Promise<void> {
  guard.check();
  const body = JSON.stringify(payload);
  guard.verify(url, authorization, body);
  const response = await a2aHttpRequest(url, {
    method: "POST",
    dispatch: guard.dispatch,
    allowQuery: true,
    headers: {
      "content-type": A2A_MEDIA_TYPE,
      "a2a-version": A2A_PROTOCOL_VERSION,
      ...(authorization ? { authorization } : {}),
    },
    body,
  }, policy);
  if (response.status < 200 || response.status >= 300) {
    throw new A2ATransportError(`Push callback вернул HTTP ${response.status}`, 502, response.status);
  }
}
