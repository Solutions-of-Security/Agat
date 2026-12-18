import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { AgatStore } from "../../src/database.js";
import { normalizeCatalogTools } from "../../src/mcp.js";
import type { CheckpointCapability } from "../../src/stage-checkpoints.js";
import type { LeasePayload, ProcessGraph } from "../../src/types.js";

export const recovery = {version: 1, fallbackModel: "local", maxToolRounds: 6, teamAssignments: 1} as const;

export function setupIntent(store: AgatStore, profile: "tools" | "team" | "plain" = "plain", model = "local") {
  const name = "Intent-" + randomUUID().slice(0, 8);
  const info = {name, role: "Analyst", systemPrompt: "Read confirmed evidence.", model,
    runtime: "langgraph", runtimeConfig: {profile: "tool_loop_v1", maxIterations: 3}} as const;
  const member = String(store.createAgent(info).id);
  const agentId = profile === "team" ? String(store.createAgent({...info, name: name + "-team", runtimeConfig: {
    profile: "specialist_team_v1", maxIterations: 3, maxHandoffs: 2, stateSchema: "specialist_team_state_v1",
    specialistAgentIds: [member, String(store.createAgent({...info, name: name + "-review"}).id)],
  }}).id) : member;
  const node = store.registerNode({name, platform: "test", models: [model], agentRuntimes: ["single", "langgraph"],
    agentRuntimeProfiles: ["tool_loop_v1", "specialist_team_v1"], enrollmentToken: "unused"});
  let serverId = "";
  if (profile === "tools") {
    serverId = String(store.createMcpServer({name: "CRM", namespace: "crm", endpoint: "https://private.invalid",
      defaultPolicy: "auto", trustAnnotations: true}).id);
    store.saveMcpCatalog(serverId, normalizeCatalogTools("crm", [
      {name: "read", annotations: {readOnlyHint: true}, inputSchema: {type: "object"}},
      {name: "send", inputSchema: {type: "object"}},
    ]), 600_000, "private");
  }
  const graph: ProcessGraph = {
    nodes: [
      {id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
      {id: "work", name: "Work", type: "agent", position: {x: 200, y: 0}, config: {agentId}},
      {id: "end", name: "End", type: "end", position: {x: 400, y: 0}, config: {}},
    ],
    edges: [{id: "first", source: "start", target: "work", branch: "default"},
      {id: "last", source: "work", target: "end", branch: "default"}],
  };
  const processId = String(store.createProcess({name, graph}).id);
  store.publishProcess(processId);
  const instance = store.startProcess(processId, {input: "inspect", version: 1, resultDestination: "history"})!;
  const instanceId = String(instance.id), runId = String(instance.runId);
  const view = () => store.getProcessIntent(instanceId)!;
  const claim = (capability: CheckpointCapability | null = recovery) =>
    store.leaseNext(node.id, "test", true, undefined, capability ?? undefined)!;
  const save = (lease: LeasePayload, operation: object, revision = lease.checkpoint!.revision + 1) =>
    store.saveCheckpoint(node.id, lease.leaseId, {version: 1, binding: lease.checkpoint!.binding, revision,
      operationId: lease.stage.id + "/" + revision, operation});
  const call = (lease: LeasePayload, tool: string, clientCallId = tool) =>
    store.beginMcpToolCall({nodeId: node.id, leaseId: lease.leaseId, publicName: "crm__" + tool,
      clientCallId, arguments: {id: "private-argument"}, approvalTtlSeconds: 180, executionTtlSeconds: 90});
  return {store, processId, instanceId, runId, node, member, serverId, claim, view, save, call};
}

export function localIntent(t: TestContext, profile?: Parameters<typeof setupIntent>[1]) {
  const store = new AgatStore(":memory:", {seedDemo: false});
  t.after(() => store.close());
  return setupIntent(store, profile);
}
