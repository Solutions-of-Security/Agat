import type { A2ARemote, InvokeA2ARemoteRequest } from "../types";

export type DirectReview = {
  remoteId: string;
  request: InvokeA2ARemoteRequest;
  reviewSha256: string;
  byteLength: number;
  destination: string;
  checkContext: () => void;
};

// Agent Cards may advertise 64 formats. A message can request up to 16.
export function responseModes(remote: A2ARemote) {
  const valid = remote.outputModes.filter(mode => mode.length <= 200);
  if (valid.length <= 16) return valid;
  if (valid.includes("text/plain")) return ["text/plain", ...valid.filter(mode => mode !== "text/plain").slice(0, 15)];
  return valid.slice(0, 16);
}

export function directRequest(remote: A2ARemote, revision: number, text: string): InvokeA2ARemoteRequest {
  return {
    expectedUpdatedAt: remote.updatedAt, expectedPolicyRevision: revision,
    message: {
      messageId: crypto.randomUUID(), contextId: crypto.randomUUID(), role: "ROLE_USER",
      parts: [{ text: text.trim(), mediaType: "text/plain" }],
    },
    configuration: { acceptedOutputModes: responseModes(remote), historyLength: 1, returnImmediately: true },
  };
}

// Reproduce the UTF-8 JSON that the coordinator will hand to this agent.
// The approval fingerprint also includes the authenticated caller and card.
export async function checkedDirectReview(remote: A2ARemote, request: InvokeA2ARemoteRequest,
  data: unknown, checkContext: () => void): Promise<DirectReview> {
  const { message, configuration } = request;
  const bytes = new TextEncoder().encode(JSON.stringify({ message, configuration,
    ...(remote.tenant ? { tenant: remote.tenant } : {}) }));
  const sha = await crypto.subtle.digest("SHA-256", bytes);
  const bodySha256 = Array.from(new Uint8Array(sha), b => b.toString(16).padStart(2, "0")).join("");
  const fields = {
    projectId: remote.projectId, remoteId: remote.id, updatedAt: remote.updatedAt,
    policyRevision: request.expectedPolicyRevision, interfaceUrl: remote.interfaceUrl,
    tenant: remote.tenant, skillId: remote.skillId, authMode: remote.authMode,
    tokenEndpointOrigin: remote.tokenEndpointOrigin, messageId: message.messageId, contextId: message.contextId,
    partCount: 1, dataPartCount: 0, hasMetadata: false, byteLength: bytes.length, bodySha256,
  };
  const item = data as Record<string, unknown> | null;
  if (!item || Object.keys(item).length !== Object.keys(fields).length + 2
      || Object.entries(fields).some(([key, value]) => item[key] !== value)
      || !Array.isArray(item.files) || item.files.length || typeof item.reviewSha256 !== "string"
      || !/^[0-9a-f]{64}$/.test(item.reviewSha256)) throw new Error("Состав передачи не подтверждён");
  checkContext();
  const tenant = remote.tenant ? encodeURIComponent(remote.tenant) + "/" : "";
  return { remoteId: remote.id, request, reviewSha256: item.reviewSha256, byteLength: bytes.length,
    destination: remote.interfaceUrl + "/" + tenant + "message:send", checkContext };
}
