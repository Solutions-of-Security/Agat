import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { A2A_PROTOCOL_VERSION, validateA2AOutboundResponse } from "./a2a.js";
import { discoverA2ARemote, invokeA2ARemote, type A2AOutboundPolicy } from "./a2a-transport.js";
import type { AgatStore } from "./database.js";
import type { PreparedMessage } from "./data-policy.js";
import type { Answer } from "./model-providers.js";
import type { A2ARemoteConnection } from "./types.js";

interface DraftBinding {
  model: string;
  endpoint: string;
  upstream: string;
  priceMicros: number;
}
type DraftLease = { run: { id: string }; stage: { id: string } };
type Fields = Record<string, unknown>;

export function requireA2AAgent(store: AgatStore, project: string, c: DraftBinding): A2ARemoteConnection {
  const remote = store.getA2ARemoteConnection(c.model, project, true);
  if (!remote || !remote.enabled || remote.projectId !== project || remote.interfaceUrl !== c.endpoint ||
      remote.tenant === "." || remote.tenant === ".." ||
      remote.protocolVersion !== A2A_PROTOCOL_VERSION || !/^[a-f0-9]{64}$/.test(c.upstream) ||
      remote.cardSha256 !== c.upstream || !remote.skillId || remote.allowFileArtifacts ||
      !remote.inputModes.includes("text/plain") || !remote.outputModes.includes("text/plain") ||
      !["none", "bearer"].includes(remote.authMode) ||
      !Number.isSafeInteger(c.priceMicros) || c.priceMicros <= 0 ||
      new URL(remote.agentCardUrl).origin !== new URL(remote.interfaceUrl).origin) {
    throw new Error("Подключение A2A требует активный текстовый skill, закреплённую Agent Card и договорную цену");
  }
  return remote;
}

function draftText(response: Fields): string {
  const task = response.task as Fields | undefined;
  const artifacts = task?.artifacts as Fields[] | undefined;
  const message = (response.message ?? (task?.status as Fields | undefined)?.message) as Fields | undefined;
  const sources = artifacts?.length ? artifacts : message ? [message] : [];
  const text = sources.flatMap((source) => (source.parts as Fields[]).map((part) => {
    if (typeof part.text !== "string") throw new Error("Нет текстового результата A2A");
    return part.text;
  })).join("\n");
  if (!text.trim() || text.length > 900_000) throw new Error("Нет полного текстового результата A2A");
  return text;
}

/** One paid send per stage. The server executor owns the lease, budget and data approval. */
export async function dispatchA2A(
  store: AgatStore, project: string, c: DraftBinding, lease: DraftLease, messages: PreparedMessage[],
  beforeSend: () => void, signal: AbortSignal, policy: A2AOutboundPolicy,
): Promise<Answer> {
  const remote = requireA2AAgent(store, project, c);
  const auth = store.getA2ARemoteAuth(remote.id, project);
  if (!auth || auth.mode !== remote.authMode || auth.mode === "oauth2_token_exchange") {
    throw new Error("Подключение A2A не допускает делегирование токена пользователя");
  }
  const current = () => {
    signal.throwIfAborted();
    const live = requireA2AAgent(store, project, c);
    if (live.updatedAt !== remote.updatedAt || live.skillId !== remote.skillId ||
        live.authMode !== auth.mode || store.getA2ARemoteAuth(remote.id, project)?.bearerToken !== auth.bearerToken) {
      throw new Error("Подключение A2A изменилось");
    }
  };
  const card = await discoverA2ARemote(remote.agentCardUrl, remote.skillId, policy, { beforeSend: current, signal });
  if (card.cardSha256 !== c.upstream || card.skillId !== remote.skillId || card.interfaceUrl !== c.endpoint ||
      card.tenant !== remote.tenant) throw new Error("Подключение A2A изменило Agent Card или skill");
  const messageId = "agat-draft-" + createHash("sha256").update(JSON.stringify([project, lease.run.id, lease.stage.id])).digest("hex");
  const text = JSON.stringify({ operation: "draft-only", skillId: remote.skillId, messages });
  if (!messages.length || text.length > 100_000) throw new Error("Контекст A2A не укладывается в лимит");
  const contextId = randomUUID();
  const request = {
    message: { role: "ROLE_USER", messageId, contextId, parts: [{ text, mediaType: "text/plain" }] },
    configuration: { acceptedOutputModes: ["text/plain"], historyLength: 0, returnImmediately: true },
    metadata: { skillId: remote.skillId, contract: "agat.text-draft.v1", maxCostMicros: c.priceMicros },
  };
  let localId = "";
  // Reserve immediately before the POST, after DNS validation. A crash after
  // this commit leaves an explicit unknown outcome, never a resubmission.
  const reserve = () => {
    current();
    beforeSend();
    const reserved = store.atomic(() => store.recordA2AOutboundTask(remote, request, {},
      { subject: "agat:server-models", display: "Agat A2A draft" }, false,
      { runId: lease.run.id, stageId: lease.stage.id }));
    localId = String(reserved.id);
  };
  const check = () => { current(); beforeSend(); };
  let response = await invokeA2ARemote(remote, auth, null, "message:send", request, policy, { beforeSend: reserve, signal });
  let taskId: string | null = null;
  let previous = "AGAT_OUTCOME_UNKNOWN";
  for (let attempt = 0; ; attempt++) {
    check();
    validateA2AOutboundResponse(response, { ...remote, inputModes: ["text/plain"], outputModes: ["text/plain"], allowFileArtifacts: false });
    if (auth.bearerToken && JSON.stringify(response).includes(auth.bearerToken)) throw new Error("Провайдер A2A вернул ключ");
    const task = response.task as Fields | undefined;
    const receivedId = task ? String(task.id) : null;
    const message = (task ? (task.status as Fields).message : response.message) as Fields | undefined;
    if ((receivedId && !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,199}$/.test(receivedId)) ||
        (taskId && taskId !== receivedId) || (task && task.contextId !== contextId) ||
        (message && (message.contextId !== contextId || message.taskId !== undefined && message.taskId !== receivedId))) {
      throw new Error("Провайдер A2A вернул чужую задачу или контекст");
    }
    taskId = receivedId;
    const state = task ? String((task.status as Fields).state) : "TASK_STATE_COMPLETED";
    const answer = state === "TASK_STATE_COMPLETED" ? draftText(response) : null;
    if (auth.bearerToken && answer?.includes(auth.bearerToken)) throw new Error("Провайдер A2A вернул ключ");
    store.saveA2ADraftResult(remote, localId, taskId, contextId, state, response, previous);
    if (answer !== null) {
      return { text: answer, model: remote.skillId, provider: "a2a", requestId: localId, costMicros: c.priceMicros };
    }
    if (!taskId || !["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"].includes(state)) {
      throw new Error("Провайдер A2A не завершил черновик");
    }
    if (attempt >= 30) throw new Error("Таймаут A2A, проверьте исходящую задачу без повторной отправки");
    previous = state;
    await wait(Math.min(2000, 200 * (2 ** attempt)), undefined, { signal });
    response = { task: await invokeA2ARemote(remote, auth, null, `tasks/${encodeURIComponent(taskId)}`, null, policy,
      { beforeSend: check, signal }) };
  }
}
