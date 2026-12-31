import type { CreateEvalExperimentRequest, GoldenDataset, GoldenEvalExperiment, PromptRegistryEntry } from "./types";

export function qualityRoute(agentId: string) {
  return "#evals?agentId=" + encodeURIComponent(agentId);
}

export function qualityDraft(
  dataset: GoldenDataset,
  prompt: PromptRegistryEntry,
  version: number,
  fallbackAgentId: string,
): CreateEvalExperimentRequest {
  const suffix = " · v" + version;
  return {
    name: (dataset.name + " · " + prompt.name).slice(0, 120 - suffix.length) + suffix,
    datasetId: dataset.id,
    datasetVersion: dataset.currentVersion,
    agentId: prompt.agentId ?? fallbackAgentId,
    promptId: prompt.id,
    promptVersion: version,
    model: prompt.activeModel,
    minQualityScore: 80,
  };
}

// Mirror the coordinator's promotion conditions. The coordinator always verifies them again.
export function canActivateResult(prompt: PromptRegistryEntry, check: GoldenEvalExperiment) {
  return (
    !check.staleCandidate && !check.staleJudge &&
    check.status === "completed" &&
    check.gates.overall === "pass" &&
    check.promptId === prompt.id &&
    (!prompt.agentId || check.agentId === prompt.agentId) &&
    (check.promptVersion !== prompt.activeVersion || check.model !== prompt.activeModel)
  );
}

export function passingVersions(prompts: PromptRegistryEntry[], checks: GoldenEvalExperiment[]) {
  const registry = new Map(prompts.map((prompt) => [prompt.id, prompt]));
  const result = new Map<string, GoldenEvalExperiment>();
  for (const check of checks) {
    const prompt = registry.get(check.promptId);
    if (!prompt || !canActivateResult(prompt, check)) continue;
    const key = check.promptId + ":" + check.promptVersion;
    const latest = result.get(key);
    if (!latest || latest.createdAt < check.createdAt) result.set(key, check);
  }
  return result;
}
