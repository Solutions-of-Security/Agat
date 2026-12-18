import { expect } from "@playwright/test";

const recovery = {version: 1, maxToolRounds: 3, fallbackModel: "local", processIntent: 1};
export function start(store, compatible = true) {
  const node = store.registerNode({name: "Локальный исполнитель", platform: "test", models: ["local"],
    agentRuntimes: ["single", "langgraph"], agentRuntimeProfiles: ["tool_loop_v1"]});
  const agent = store.createAgent({name: "Специалист по обращениям", role: "Анализ", model: "local", systemPrompt: "Составь сводку",
    runtime: "langgraph", runtimeConfig: {profile: "tool_loop_v1", maxIterations: 3}});
  const graph = {
    nodes: [
      {id: "start", type: "start", name: "Начало", position: {x: 0, y: 0}, config: {}},
      {id: "work", type: "agent", name: "Сводка обращений", position: {x: 200, y: 0}, config: {agentId: agent.id}},
      {id: "end", type: "end", name: "Конец", position: {x: 400, y: 0}, config: {}},
    ],
    edges: [{id: "one", source: "start", target: "work", branch: "default"},
      {id: "two", source: "work", target: "end", branch: "default"}],
  };
  const process = store.createProcess({name: "Разбор обращений", graph});
  store.publishProcess(process.id);
  const instance = store.startProcess(process.id, {input: "Составьте сводку обращений за квартал.", version: 1});
  const claim = () => store.leaseNext(node.id, "test", true, undefined, compatible ? recovery : undefined);
  const lease = claim();
  expect(lease.stage.attempt).toBe(1);
  return {instance, claim, lease, node, current: () => store.getProcessIntent(instance.id)};
}
