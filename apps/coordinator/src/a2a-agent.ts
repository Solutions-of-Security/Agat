import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { A2A_PROTOCOL_VERSION, validateA2AOutboundResponse } from "./a2a.js";
import { discoverA2ARemote, invokeA2ARemote, type A2AOutboundPolicy } from "./a2a-transport.js";
import { acceptDelegation, delegationDigest, issueDelegation, textDraft } from "./delegation.js";
import type { AgatStore } from "./database.js";
import type { PreparedMessage } from "./data-policy.js";
import { ModelContextError } from "./model-context.js";
import type { Answer } from "./model-providers.js";
import type { A2ARemoteConnection } from "./types.js";

interface DraftBinding {
  model: string;
  endpoint: string;
  upstream: string;
  priceMicros: number;
  skillId?: string;
  tenant?: string | null;
}
type DraftLease = { leaseId: string; run: { id: string }; stage: { id: string; attempt: number } };
type Fields = Record<string, unknown>;

type DraftPeer = Pick<A2ARemoteConnection, "projectId"|"agentCardUrl"|"interfaceUrl"|"cardSha256"|"skillId"|
  "tenant"|"protocolVersion"|"enabled"|"allowFileArtifacts"|"inputModes"|"outputModes"|"authMode">;

export function supportsDraft(remote: DraftPeer): boolean {
  return remote.enabled && !remote.allowFileArtifacts && remote.tenant !== "." && remote.tenant !== ".." &&
    remote.protocolVersion === A2A_PROTOCOL_VERSION && /^[a-f0-9]{64}$/.test(remote.cardSha256) &&
    !!remote.skillId && remote.skillId.trim() === remote.skillId &&
    remote.inputModes.includes("text/plain") && remote.outputModes.includes("text/plain") &&
    ["none", "bearer"].includes(remote.authMode) &&
    URL.canParse(remote.agentCardUrl) && URL.canParse(remote.interfaceUrl) &&
    new URL(remote.agentCardUrl).origin === new URL(remote.interfaceUrl).origin;
}

export function matchesDraft(remote: DraftPeer, project: string, c: DraftBinding): boolean {
  return supportsDraft(remote) && remote.projectId === project && remote.interfaceUrl === c.endpoint &&
    remote.cardSha256 === c.upstream && (c.skillId === undefined || remote.skillId === c.skillId) &&
    (c.tenant === undefined || remote.tenant === c.tenant) &&
    Number.isSafeInteger(c.priceMicros) && c.priceMicros > 0;
}

export function requireA2AAgent(store: AgatStore, project: string, c: DraftBinding): A2ARemoteConnection {
  const remote = store.getA2ARemoteConnection(c.model, project, true, "draft");
  if (!remote || !matchesDraft(remote,project,c)) {
    throw new Error("Подключение A2A требует активный текстовый skill, закреплённую Agent Card и договорную цену");
  }
  return remote;
}

interface PreparedDraft {
  readonly skillId: string;
  readonly text: string;
}

export function prepareA2ADraft(skillId: string | undefined, messages: PreparedMessage[]): PreparedDraft {
  if (!skillId || !messages.length || messages.some(m => /[\u0000\uD800-\uDFFF]/u.test(m.content))) {
    throw new ModelContextError("a2a_input");
  }
  // Limit the exact text/plain part, including JSON escaping, before reserving
  // any project budget or contacting the peer for its Agent Card.
  const text = JSON.stringify({ operation: "draft-only", skillId, messages });
  if (text.length > 100_000) throw new ModelContextError("a2a_input");
  return { skillId, text };
}

function invalidDraft(): never {
  throw new ModelContextError("a2a_output");
}

function verifyTextMetadata(source: Fields, text?: string) {
  if (Object.hasOwn(source, "error")) invalidDraft();
  if (source.metadata === undefined) return;
  if (!source.metadata || typeof source.metadata !== "object" || Array.isArray(source.metadata)) invalidDraft();
  const meta = source.metadata as Fields;
  if ((meta.truncated !== undefined && meta.truncated !== false) ||
      (meta.partial !== undefined && meta.partial !== false) ||
      (meta.complete !== undefined && meta.complete !== true)) invalidDraft();
  if (text === undefined) return;
  if ((meta.bytes !== undefined && meta.bytes !== Buffer.byteLength(text)) ||
      (meta.sha256 !== undefined && meta.sha256 !== createHash("sha256").update(text).digest("hex"))) invalidDraft();
}

// A status message describes the task. Only the direct message or one
// completed artifact is the deliverable in the Agat draft contract.
function draftText(response: Fields): string {
  const task = response.task as Fields | undefined;
  const artifacts = task?.artifacts as Fields[] | undefined;
  if (task && artifacts?.length !== 1) invalidDraft();
  verifyTextMetadata(response);
  if (task) {
    verifyTextMetadata(task);
    verifyTextMetadata(task.status as Fields);
  }
  const source = task ? artifacts![0]! : response.message as Fields;
  const text = (source.parts as Fields[]).map(part => {
    if (typeof part.text !== "string" || part.text.includes("\0") ||
        (part.mediaType !== undefined && (typeof part.mediaType !== "string" || part.mediaType.toLowerCase() !== "text/plain"))) {
      invalidDraft();
    }
    verifyTextMetadata(part, part.text);
    return part.text;
  }).join("\n");
  if (!text.trim() || text.length > 900_000) invalidDraft();
  verifyTextMetadata(source, text);
  return text;
}

export function checkedDraftResponse(response: Fields, remote: A2ARemoteConnection, taskId: string | null,
  contextId: string, bearerToken?: string) {
  validateA2AOutboundResponse(response, { ...remote, inputModes: ["text/plain"], outputModes: ["text/plain"], allowFileArtifacts: false });
  if (bearerToken && JSON.stringify(response).includes(bearerToken)) throw new Error("Провайдер A2A вернул ключ");
  const task = response.task as Fields | undefined;
  if (Object.hasOwn(response, "error") || (task && Object.hasOwn(task,"error"))) invalidDraft();
  const receivedId = task ? String(task.id) : null;
  const message = (task ? (task.status as Fields).message : response.message) as Fields | undefined;
  if ((receivedId && !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,199}$/.test(receivedId)) ||
      (taskId && taskId !== receivedId) || (task && task.contextId !== contextId) ||
      (message && (message.contextId !== contextId || message.taskId !== undefined && message.taskId !== receivedId))) {
    throw new Error("Провайдер A2A вернул чужую задачу или контекст");
  }
  if (task?.history !== undefined && (!Array.isArray(task.history) || task.history.length)) invalidDraft();
  const state = task ? String((task.status as Fields).state) : "TASK_STATE_COMPLETED";
  const answer = state === "TASK_STATE_COMPLETED" ? draftText(response) : null;
  if (bearerToken && answer?.includes(bearerToken)) throw new Error("Провайдер A2A вернул ключ");
  return {receivedId, state, answer};
}

/** One paid send per stage. The server executor owns the lease, budget and data approval. */
export async function dispatchA2A(
  store: AgatStore, project: string, c: DraftBinding, lease: DraftLease, draft: PreparedDraft,
  beforeSend: () => void, signal: AbortSignal, policy: A2AOutboundPolicy,
  reserveDraft: (register: () => string) => string,
  sending?: () => void,
  handoff: (start: () => void) => void = start => start(),
): Promise<Answer> {
  const remote = requireA2AAgent(store, project, c);
  if (draft.skillId !== remote.skillId) throw new Error("Подключение A2A изменило навык");
  const now = Date.now();
  const assignment = issueDelegation({
    profile: "agat.text-draft.v1", projectId: project, runId: lease.run.id, stageId: lease.stage.id,
    binding: delegationDigest(JSON.stringify([remote.id, remote.updatedAt, c.upstream, remote.skillId, remote.tenant])),
    deadlineMs: now + 90_000, maxHandoffs: 1, maxCostMicros: c.priceMicros, maxTokens: null,
    memberIds: [remote.id], sourceRefs: [], artifactRefs: [],
  }, [], {
    memberId: remote.id, goal: draft.text, attempt: lease.stage.attempt, inputSha256: delegationDigest(draft.text),
    reservedMicros: c.priceMicros, reservedTokens: null,
  }, now);
  const auth = store.getA2ARemoteAuth(remote.id, project);
  if (!auth || auth.mode !== remote.authMode || auth.mode === "oauth2_token_exchange") {
    throw new Error("Подключение A2A не допускает делегирование токена пользователя");
  }
  const check = () => {
    signal.throwIfAborted();
    const live = requireA2AAgent(store, project, c);
    if (live.updatedAt !== remote.updatedAt || live.skillId !== remote.skillId ||
        live.authMode !== auth.mode || store.getA2ARemoteAuth(remote.id, project)?.bearerToken !== auth.bearerToken) {
      throw new Error("Подключение A2A изменилось");
    }
    // Reading the current credentials can wait on the database. Validate
    // the active lease, consent and hold after the last of those reads.
    beforeSend();
    signal.throwIfAborted();
    if (Date.now() >= assignment.deadlineMs) invalidDraft();
  };
  const dispatch = (start: () => void) => handoff(() => {
    signal.throwIfAborted();
    if (Date.now() >= assignment.deadlineMs) invalidDraft();
    start();
  });
  const card = await discoverA2ARemote(remote.agentCardUrl, remote.skillId, policy, { beforeSend: check, signal, dispatch });
  if (card.cardSha256 !== c.upstream || card.skillId !== remote.skillId || card.interfaceUrl !== c.endpoint ||
      !card.inputModes.includes("text/plain") || !card.outputModes.includes("text/plain") ||
      card.tenant !== remote.tenant) throw new Error("Подключение A2A изменило Agent Card или skill");
  const messageId = "agat-draft-" + createHash("sha256").update(JSON.stringify([project, lease.run.id, lease.stage.id])).digest("hex");
  const contextId = randomUUID();
  const request = {
    message: { role: "ROLE_USER", messageId, contextId, parts: [{ text: draft.text, mediaType: "text/plain" }] },
    configuration: { acceptedOutputModes: ["text/plain"], historyLength: 0, returnImmediately: true },
    metadata: { skillId: remote.skillId, contract: "agat.text-draft.v1", maxCostMicros: c.priceMicros },
  };
  let localId = "";
  // Reserve immediately before the POST, after DNS validation. A crash after
  // this commit leaves an explicit unknown outcome, never a resubmission.
  const reserve = () => {
    check();
    localId = reserveDraft(() => String(store.recordA2AOutboundTask(remote, request, {},
      { subject: "agat:server-models", display: "Agat A2A draft" }, false,
      { runId: lease.run.id, stageId: lease.stage.id, assignment }).id));
    // The reservation can wait behind another transaction. Check live
    // authority and the wall clock again just before handing off to HTTP.
    check();
  };
  let response = await invokeA2ARemote(remote, auth, null, "message:send", request, policy, {
    beforeSend: reserve, signal, dispatch, onRequestCreated:sending,
  });
  let taskId: string | null = null;
  let previous = "AGAT_OUTCOME_UNKNOWN";
  for (let attempt = 0; ; attempt++) {
    check();
    const {receivedId, state, answer} = checkedDraftResponse(response, remote, taskId, contextId, auth.bearerToken);
    taskId = receivedId;
    // Normalize only the validated deliverable. A peer's metadata cannot
    // upgrade the result to a verified claim, authorize tools or set a fee.
    const pending = state === "TASK_STATE_SUBMITTED" || state === "TASK_STATE_WORKING";
    const disposition = state === "TASK_STATE_FAILED" ? "failed" : state === "TASK_STATE_CANCELED" ? "cancelled"
      : state === "TASK_STATE_REJECTED" ? "rejected" : "incomplete";
    const receipt = pending ? undefined : acceptDelegation(assignment, answer !== null
      ? textDraft(assignment, answer, c.priceMicros)
      : {...textDraft(assignment, "", null), status: disposition, text: null, limitations: [state]},
    Date.now()).receipt;
    store.saveA2ADraftResult(remote, localId, taskId, contextId, state, response, previous,
      {leaseId: lease.leaseId, assignment, receipt, check});
    if (answer !== null) {
      return { text: answer, model: remote.skillId, provider: "a2a", requestId: localId, costMicros: c.priceMicros };
    }
    if (!taskId || !pending) {
      throw new Error("Провайдер A2A не завершил черновик");
    }
    if (attempt >= 30) throw new Error("Таймаут A2A, проверьте исходящую задачу без повторной отправки");
    previous = state;
    await wait(Math.min(2000, 200 * (2 ** attempt)), undefined, { signal });
    response = { task: await invokeA2ARemote(remote, auth, null, `tasks/${encodeURIComponent(taskId)}`, null, policy,
      { beforeSend: check, signal, dispatch, omitTaskHistory: true }) };
  }
}
