import {expect} from "@playwright/test";
import {normalizeCatalogTools} from "../../apps/coordinator/dist/mcp.js";

export function possibleWrites(store, count = 2) {
  const model = "external-test";
  const tool = "send" + "Q".repeat(50);
  const server = store.createMcpServer({name: "Доставка", namespace: "crm", endpoint: "https://crm.invalid/mcp",
    trustAnnotations: true, defaultPolicy: "auto"});
  store.saveMcpCatalog(server.id, normalizeCatalogTools("crm", [
    {name: tool, inputSchema: {type: "object"}, annotations: {idempotentHint: true}},
  ]), 600_000, "private");
  const node = store.registerNode({name: "fixture", platform: "test", models: [model]});
  const agent = store.createAgent({name: "Доставка письма", role: "Почта", model, systemPrompt: "Send"});
  const source = store.createRun({name: "Сверка доставки", input: "Письмо", agentIds: [agent.id], approvalRequired: false});
  const lease = store.leaseNext(node.id);
  const ids = [];
  for (let i = 0; i < count; i++) {
    const call = store.beginMcpToolCall({nodeId: node.id, leaseId: lease.leaseId, publicName: "crm__" + tool,
      clientCallId: "send-" + i, arguments: {note: "sensitive-argument"}, approvalTtlSeconds: 120, executionTtlSeconds: 60}).call;
    expect(store.approveMcpToolCall(call.callId, "default", "operator", 90).execution).toBeTruthy();
    ids.push(call.callId);
    if (i % 2) store.completeMcpToolCall(call.callId, {message: "sensitive-result"});
    else store.failMcpToolCall(call.callId, "sensitive-error");
  }
  expect(store.failLease(node.id, lease.leaseId, "Timeout").retrying).toBe(false);
  return {source, ids, tool: "crm__" + tool};
}
