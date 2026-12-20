import type {Agent, CreateEvalExperimentRequest, GoldenDataset, ModelConnection} from "../types";

export function localEvalModels(connections: readonly ModelConnection[] = []) {
  return connections.filter(c => c.local === true && c.enabled === true &&
    /^connection:[^:\s]+$/.test(c.reference) && Number.isSafeInteger(c.revision) && c.revision > 0
  ).map(c => ({
    reference: c.reference,
    pin: c.reference + ":" + c.revision,
    name: c.name,
    model: c.model,
    revision: c.revision,
  }));
}

export type EvalModels = ReturnType<typeof localEvalModels>;

// Resolve the active alias only when the user opens the form or chooses
// a prompt. A refresh must never advance an existing draft to another revision.
export function initialEvalModel(model: string | null | undefined, choices: EvalModels) {
  return choices.find(c => c.reference === model)?.pin ?? model ?? null;
}

export function evalModelChoice(model: string | null, choices: EvalModels, unavailable = "") {
  const value = model?.trim() ?? "";
  const bound = value.startsWith("connection:");
  const selected = bound ? choices.find(c => c.pin === value) : undefined;
  const error = !bound ? "" : unavailable || (selected ? "" :
    "Подключение недоступно для оценки или его версия изменилась. Выберите модель заново.");
  return {bound, selected, error, unavailable, choices};
}

export function candidateChoice(draft: CreateEvalExperimentRequest, choices: EvalModels,
                                agents: readonly Agent[], datasets: readonly GoldenDataset[]) {
  const agent = agents.find(a => a.id === draft.agentId);
  const version = datasets.find(d => d.id === draft.datasetId)?.versions.find(v => v.version === draft.datasetVersion);
  const unavailable = !agent || !version ? "Сначала выберите агента и набор примеров."
    : agent.runtime !== "single" ? "Для этого агента выберите модель воркера."
    : version.knowledgeSnapshot.collectionIds?.length ? "Для набора с базой знаний нужна модель воркера."
    : "";
  return evalModelChoice(draft.model, choices, unavailable);
}

export function modelAfterPromptChange(
  draft: Pick<CreateEvalExperimentRequest, "model" | "promptId">,
  prompt: {id: string; activeModel: string | null},
  choices: EvalModels,
  edited: boolean,
) {
  if (edited || draft.promptId === prompt.id || draft.model?.trim().startsWith("connection:")) return draft.model;
  return initialEvalModel(prompt.activeModel, choices);
}
