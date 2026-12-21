import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AgatStore } from "../../apps/coordinator/src/database.js";
import { McpGateway, normalizeCatalogTools, type McpUpstreamClient } from "../../apps/coordinator/src/mcp.js";
import { CoordinatorTelemetry } from "../../apps/coordinator/src/telemetry.js";
import { parseStrictJsonText } from "../../apps/coordinator/src/strict-json.js";
import type { McpLeaseTool } from "../../apps/coordinator/src/types.js";

// Local synthetic records. Only the requested cell is returned to the worker.
// No HTTP transport or external MCP server is needed for the comparison.
const columns = [
  ["reserved", "Количество единиц в резерве."],
  ["rate", "Цена одной единицы в рублях."],
  ["advance", "Размер полученного аванса в рублях."],
  ["extra", "Дополнительное поступление в единицах."],
] as const;
const records = new Map([
  ["R01", [13, 7, 18, 25]], ["R02", [8, 12, 35, 22]],
  ["R03", [15, 9, 47, 28]], ["R04", [4, 6, 29, 14]],
  ["R05", [19, 8, 32, 31]], ["R06", [7, 15, 12, 34]],
  ["R07", [11, 13, 46, 18]], ["R08", [17, 14, 21, 39]],
]);
const tools = columns.map(([name, description]) => ({
  name, description, annotations: { readOnlyHint: true },
  inputSchema: { type: "object" as const, properties: { ref: { type: "string" as const } },
    required: ["ref"], additionalProperties: false },
}));
const root = fileURLToPath(new URL("../../", import.meta.url));
const selectTools = `
import json, sys
sys.path.insert(0, "workers")
from agat_worker import LocalModelClient
from scripts.lib.worker_context_skills import discover, select
lease, server, task, mode = json.load(sys.stdin)
index = discover(lease, server=server)
view = select(lease, index, task, server=server, on_demand=mode)
definitions = LocalModelClient._mcp_definitions({row["publicName"]: row for row in view.tools})
print(json.dumps({"instructions": view.instructions, "tools": definitions, "selected": view.tools}, ensure_ascii=False))
`;

export type LedgerDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

function selection(lease: { leaseId: string; mcpTools: McpLeaseTool[] }, server: string, task: string, mode: boolean) {
  const { leaseId, mcpTools } = lease;
  const raw = execFileSync("python3", ["-B", "-c", selectTools], {
    cwd: root, encoding: "utf8", input: JSON.stringify([{ leaseId, mcpTools }, server, task, mode]),
    timeout: 15_000, maxBuffer: 65_536,
  });
  const view = parseStrictJsonText(raw, "unsigned-integer") as {
    instructions: string; tools: LedgerDefinition[]; selected: McpLeaseTool[];
  };
  assert.ok(typeof view.instructions === "string" && Array.isArray(view.tools) && Array.isArray(view.selected));
  const names = new Set<string>();
  for (const row of view.selected) {
    assert.deepEqual(row, mcpTools.find(tool => tool.publicName === row.publicName));
    assert.ok(row.serverId === server && row.risk === "read" && row.policy === "allow" && row.requiredApprovals === 0);
    assert.ok(!names.has(row.publicName));
    names.add(row.publicName);
    const definition = view.tools.find(tool => tool.function.name === row.publicName);
    assert.equal(definition?.type, "function");
    assert.deepEqual(definition.function.parameters, row.inputSchema);
  }
  assert.equal(names.size, mode ? 1 : columns.length);
  assert.equal(view.tools.length, names.size);
  return { names, instructions: view.instructions, definitions: view.tools };
}

export async function openLedger(task: string, onDemand: boolean) {
  // Cover the cold start, inventory checks and both 90 s turns in this
  // in-memory fixture. The gateway still enforces expiration and revocation.
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: randomUUID(), leaseTtlSeconds: 600 });
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "context-test", exporterEndpoint: "" });
  let reads = 0;
  const upstream: McpUpstreamClient = {
    async listTools(server) {
      return { tools: normalizeCatalogTools(server.namespace, tools), ttlMs: 600_000, cacheScope: "private" };
    },
    async callTool(_server, tool, args, assertAllowed) {
      assertAllowed?.();
      const column = columns.findIndex(([name]) => name === tool.name);
      assert.ok(column >= 0 && typeof args.ref === "string" && Object.keys(args).length === 1);
      const value = records.get(args.ref)?.[column];
      assert.ok(value !== undefined, "Unknown local record");
      reads++;
      return { resultType: "complete", content: [{ type: "text", text: JSON.stringify({ ref: args.ref, value }) }] };
    },
  };
  try {
    const gateway = new McpGateway(store, telemetry, {
      enabled: true, requestTimeoutSeconds: 10, maxResponseBytes: 65_536, approvalTtlSeconds: 300,
    }, upstream);
    const server = await gateway.createServer({ name: "Ledger", namespace: "ledger", endpoint: "https://ledger.invalid",
      trustAnnotations: true, defaultPolicy: "auto" }, "default");
    const node = store.registerNode({ enrollmentToken: "unused", name: "context-test", platform: "test", models: ["test-model"] });
    store.createRun({ name: "Synthetic", input: "Synthetic", approvalRequired: false, agentIds: ["collector"] }, "default");
    const lease = store.leaseNext(node.id, "test", true);
    assert.ok(lease && lease.mcpTools.length === columns.length);
    const { names, instructions, definitions } = selection(lease, String(server.id), task, onDemand);
    return {
      instructions, definitions, reads: () => reads,
      revoke: () => store.setMcpEmergencyDeny(true, "Local check", { subject: "tester", display: "tester" }),
      close: () => store.close(),
      async read(publicName: string, ref: string, clientCallId: string) {
        assert.ok(names.has(publicName), "Tool not selected for this comparison");
        assert.ok(records.has(ref), "Unknown local record");
        const response = await gateway.callLeaseTool({ nodeId: node.id, leaseId: lease.leaseId,
          publicName, arguments: { ref }, clientCallId });
        assert.deepEqual(gateway.getLeaseCall(node.id, lease.leaseId, response.callId)?.status, response.status);
        return response;
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
