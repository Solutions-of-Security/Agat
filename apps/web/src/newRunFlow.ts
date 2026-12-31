import type { Agent, CreateRunRequest, ResultDestination, SchedulerMode } from "./types";

export type RunPriorityPreset = "normal" | "high" | "urgent";

export const RUN_PRIORITY_VALUES: Record<RunPriorityPreset, number> = {
  normal: 50,
  high: 75,
  urgent: 100,
};

export type RunPreset = {
  agentIds?: string[];
  input?: string;
  knowledgeCollectionIds?: string[];
};

// Task input may contain private documents. Only the name is shown in shared lists.
export function suggestedRunName(agent: string, now: Date = new Date()): string {
  const stamp = new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(now);
  return `${agent.trim().slice(0, 96) || "Запуск"} · ${stamp}`;
}

export function quickRunRequest(agent: Pick<Agent, "id" | "name">, input: string): CreateRunRequest {
  return buildCreateRunRequest({
    name: suggestedRunName(agent.name),
    input,
    executionMode: "sequential",
    priority: RUN_PRIORITY_VALUES.normal,
    approvalRequired: true,
    agentIds: [agent.id],
    resultDestination: "history",
    artifactPath: "",
    knowledgeCollectionIds: [],
  });
}

export interface RunDraft {
  name: string;
  input: string;
  executionMode: SchedulerMode;
  priority: number;
  approvalRequired: boolean;
  agentIds: string[];
  resultDestination: ResultDestination;
  artifactPath: string;
  knowledgeCollectionIds: string[];
}

export function initialRunAgentIds(
  agents: Array<Pick<Agent, "id" | "isBuiltIn">>,
  requestedIds?: string[] | null,
): string[] {
  const available = new Set(agents.map((agent) => agent.id));
  const requested = [...new Set(requestedIds ?? [])].filter((id) => available.has(id));
  if (requested.length > 0) return requested;

  const firstAgent = agents.find((agent) => agent.isBuiltIn) ?? agents[0];
  return firstAgent ? [firstAgent.id] : [];
}

export function moveRunAgent(agentIds: string[], agentId: string, direction: -1 | 1): string[] {
  const currentIndex = agentIds.indexOf(agentId);
  const targetIndex = currentIndex + direction;
  if (currentIndex < 0 || targetIndex < 0 || targetIndex >= agentIds.length) return agentIds;

  const reordered = [...agentIds];
  [reordered[currentIndex], reordered[targetIndex]] = [reordered[targetIndex], reordered[currentIndex]];
  return reordered;
}

export function priorityPresetForValue(priority: number): RunPriorityPreset {
  if (priority <= 60) return "normal";
  if (priority <= 85) return "high";
  return "urgent";
}

export function normalizeRunPriority(priority: number): number {
  if (!Number.isFinite(priority)) return RUN_PRIORITY_VALUES.normal;
  return Math.min(100, Math.max(0, Math.round(priority)));
}

export function buildCreateRunRequest(draft: RunDraft): CreateRunRequest {
  return {
    name: draft.name.trim(),
    input: draft.input.trim(),
    executionMode: draft.executionMode,
    priority: normalizeRunPriority(draft.priority),
    approvalRequired: draft.approvalRequired,
    agentIds: [...draft.agentIds],
    resultDestination: draft.resultDestination,
    artifactPath: draft.resultDestination === "artifacts" ? draft.artifactPath.trim() : "",
    knowledgeCollectionIds: [...draft.knowledgeCollectionIds],
  };
}
