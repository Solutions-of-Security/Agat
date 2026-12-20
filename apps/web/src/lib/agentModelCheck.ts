import type { Agent, CreateAgentRequest, ModelConnection } from "../types";
import { digest } from "./modelReview";

export type AgentDraft = { agent: CreateAgentRequest; revision: number; sample: string };
export type CheckedAgent = { draft: AgentDraft; checkSha256: string };

type Budget = {contextWindow: number; maxTokens: number; requestBytes: number; estimatedInputTokens: number};
export type AgentPreview = {
  projectId: string; reference: string; revision: number; provider: string; model: string; local: boolean;
  policyRevision: number | null; budgetRevision: number | null; peerRevision: string | null;
  answerFormat: "text" | "json_schema" | "answer_tool"; memory: "none" | "included" | "partial";
  budget: Budget | null; requestSha256: string; checkSha256: string;
};

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validBudget(b: Budget | null) {
  return b && positive(b.contextWindow) && positive(b.maxTokens) && positive(b.requestBytes)
    && positive(b.estimatedInputTokens) && b.requestBytes <= b.estimatedInputTokens
    && b.estimatedInputTokens + b.maxTokens <= b.contextWindow;
}

export async function verifyAgentPreview(raw: unknown, project: string, draft: AgentDraft, c: ModelConnection) {
  const invalid = () => new Error("Результат проверки не совпадает с настройками агента. Проверьте их ещё раз.");
  const result = raw as AgentPreview | null;
  if (!result || result.projectId !== project || !c.enabled || c.reference !== draft.agent.model
      || result.reference !== c.reference || result.provider !== c.provider || result.model !== c.model
      || !positive(result.revision) || result.revision !== draft.revision || result.revision !== c.revision
      || result.local !== c.local || !["none","included","partial"].includes(result.memory)
      || !["text","json_schema","answer_tool"].includes(result.answerFormat)
      || (c.provider !== "openrouter" && result.answerFormat !== "text")) throw invalid();
  if (c.local) {
    if (result.budgetRevision !== null || result.policyRevision !== null) throw invalid();
  } else {
    const policy = result.policyRevision;
    const consent = policy === 0 ? undefined : c.reference + ":" + c.revision + ":policy:" + policy;
    if (!(policy === 0 || positive(policy)) || consent !== c.consentReference
        || !positive(result.budgetRevision) || result.memory !== "none") throw invalid();
  }
  if (c.provider === "a2a") {
    if (c.local || result.budget !== null || typeof result.peerRevision !== "string" || !result.peerRevision) throw invalid();
  } else if (result.peerRevision !== null || !validBudget(result.budget)) throw invalid();
  const {checkSha256, ...details} = result;
  const [request, check] = await Promise.all([
    digest(JSON.stringify(draft)), digest(JSON.stringify(["agent-model-check-v1",details])),
  ]);
  if (request !== result.requestSha256 || check !== checkSha256) throw invalid();
  return result;
}

export function confirmAgentCreated(raw: unknown, {agent}: AgentDraft) {
  const saved = raw as Agent | null;
  return saved && typeof saved.id === "string" && saved.id.length > 0 && saved.isBuiltIn === false
    && saved.name === agent.name.trim() && saved.role === agent.role.trim()
    && saved.systemPrompt === agent.systemPrompt.trim() && saved.model === agent.model && saved.runtime === "single"
    && saved.runtimeConfig?.profile === "tool_loop_v1" && saved.runtimeConfig.maxIterations === agent.runtimeConfig.maxIterations;
}
