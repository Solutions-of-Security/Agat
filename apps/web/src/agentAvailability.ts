import type { Agent, ComputeNode, ModelConnection } from "./types";

// Match the coordinator's readiness rule, including models used by specialists.
export function agentAvailability(agents: Agent[], nodes: ComputeNode[], connections: ModelConnection[] = []): Map<string, number> {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const active = new Set(connections.filter((connection) => connection.enabled).map((connection) => connection.reference));
  const online = nodes.filter((node) => node.status === "online");
  return new Map(
    agents.map((agent) => {
      if (agent.model?.startsWith("connection:")) return [agent.id, Number(active.has(agent.model))];
      const members =
        agent.runtimeConfig.profile === "specialist_team_v1"
          ? agent.runtimeConfig.specialistAgentIds.map((id) => byId.get(id)?.model)
          : [];
      const models = [agent.model, ...members].filter((model): model is string => Boolean(model));
      const matches = online.filter(
        (node) =>
          node.agentRuntimes.includes(agent.runtime) &&
          (agent.runtime !== "langgraph" || node.agentRuntimeProfiles.includes(agent.runtimeConfig.profile)) &&
          (!node.models.length || models.every((model) => node.models.includes(model))),
      );
      return [agent.id, matches.length];
    }),
  );
}

export function defaultAgent(agents: Agent[], availability: Map<string, number>) {
  const ready = agents.filter((agent) => availability.get(agent.id));
  const candidates = ready.length ? ready : agents;
  return candidates.find((agent) => agent.isBuiltIn) ?? candidates[0];
}
