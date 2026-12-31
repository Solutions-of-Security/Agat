import assert from "node:assert/strict";
import { encodeMcpCatalog } from "../src/mcp-catalog.js";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";

import type { Tool } from "@modelcontextprotocol/client";

import { AuthenticationError } from "../src/auth.js";
import { AgatStore, McpCallConflict, POSTGRES_SCHEMA_VERSION } from "../src/database.js";
import {
  McpGateway,
  normalizeCatalogTools,
  publicMcpToolName,
  SdkMcpUpstreamClient,
  type McpCatalogResult,
  type McpServerConnection,
  type McpUpstreamClient,
} from "../src/mcp.js";
import { encryptCredential } from "../src/credentials.js";
import { MCP_START_DENIED, McpStartLimitExceeded, mcpStartLimit } from "../src/mcp-start-limit.js";
import { MCP_DATA_DENIED } from "../src/mcp-http-arguments.js";
import { setProjectPolicy, TransferPolicyError } from "../src/project-transfer-policy.js";
import { CoordinatorTelemetry } from "../src/telemetry.js";
import { KubernetesSandboxExecutor, type SandboxExecution, type SandboxExecutor } from "../src/sandbox.js";
import { KubernetesApiError, type KubernetesTransport } from "../src/local-workers.js";

const stores: AgatStore[] = [];
const temporaryFiles: string[] = [];
let restoreFetch: (() => void) | null = null;

afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
  while (stores.length) stores.pop()?.close();
  while (temporaryFiles.length) fs.rmSync(temporaryFiles.pop()!, { force: true });
});

class FakeMcpUpstream implements McpUpstreamClient {
  calls: Array<{ serverId: string; tool: string; arguments: Record<string, unknown> }> = [];
  tools: Tool[] = [];
  beforeCall: (() => void) | null = null;

  async listTools(server: McpServerConnection): Promise<McpCatalogResult> {
    return {
      tools: normalizeCatalogTools(server.namespace, this.tools),
      ttlMs: 60_000,
      cacheScope: "private",
    };
  }

  async callTool(
    server: McpServerConnection,
    tool: { name: string },
    argumentsValue: Record<string, unknown>,
    assertAllowed?: () => void,
  ): Promise<unknown> {
    this.beforeCall?.();
    assertAllowed?.();
    this.calls.push({ serverId: server.id, tool: tool.name, arguments: argumentsValue });
    return { resultType: "complete", content: [{ type: "text", text: `ok:${tool.name}` }] };
  }
}

function setup(mcpToolStartsPerMinute?: number) {
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "mcp-test-key", mcpToolStartsPerMinute });
  stores.push(store);
  const upstream = new FakeMcpUpstream();
  const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
  const gateway = new McpGateway(store, telemetry, {
    enabled: true,
    requestTimeoutSeconds: 10,
    maxResponseBytes: 1_000_000,
    approvalTtlSeconds: 300,
  }, upstream);
  return { store, upstream, gateway };
}

function addWorkerAndLease(store: AgatStore, projectId = "default", mcpEnabled = true) {
  const nodeId = store.registerNode({
    enrollmentToken: "unused",
    name: `mcp-worker-${projectId}`,
    platform: "test",
    models: ["test-model"],
  }).id;
  store.createRun({
    name: "MCP run",
    input: "Use a governed tool",
    approvalRequired: false,
    agentIds: ["collector"],
  }, projectId);
  const lease = store.leaseNext(nodeId, "test", mcpEnabled);
  assert.ok(lease);
  return { nodeId, lease };
}

function readTool(name = "find_customer"): Tool {
  return {
    name,
    description: "Find a customer",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
  };
}

describe("MCP gateway and risk policy", () => {
  it("validates the MCP start budget without accepting fractional, missing or unlimited values", () => {
    assert.equal(mcpStartLimit(), 60);
    assert.equal(mcpStartLimit(" 002 "), 2);
    assert.equal(mcpStartLimit(2_147_483_647), 2_147_483_647);
    for (const input of ["", " ", "1.5", "1e2", "0", "-3", null, 0, -1, 0.5, NaN, Infinity, 2_147_483_648]) {
      assert.throws(() => mcpStartLimit(input), /AGAT_MCP_TOOL_STARTS_PER_MINUTE/);
    }
  });

  it("shares start slots across tools and final votes, preserving replays and the original approval window", async t => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    const { store, upstream, gateway } = setup(1);
    upstream.tools = [readTool(), readTool("more"), {
      name: "delete_customer", inputSchema: {type: "object"}, annotations: {destructiveHint: true},
    }];
    for (const namespace of ["crm", "other"]) {
      const server = await gateway.createServer({
        name: namespace, namespace, endpoint: "https://" + namespace + ".invalid/mcp",
        defaultPolicy: "auto", trustAnnotations: true,
      }, "default");
      store.saveMcpCatalog(String(server.id), normalizeCatalogTools(namespace, upstream.tools), 600_000, "private");
    }
    const { nodeId, lease } = addWorkerAndLease(store);
    store.db.prepare("UPDATE stages SET lease_expires_at=? WHERE lease_id=?")
      .run(new Date(now + 600_000).toISOString(), lease.leaseId);
    const invoke = (clientCallId: string, publicName = "crm__find_customer", id = "S") =>
      gateway.callLeaseTool({nodeId, leaseId: lease.leaseId, publicName, clientCallId, arguments: {id}});
    const ask = await invoke("ask", "crm__delete_customer");
    assert.equal(ask.status, "waiting_approval");
    const vote = (name: string, record?: () => void) => gateway.decideCall(ask.callId, "approve", "default", name, record);
    assert.equal((await vote("one")).approvalCount, 1);
    const first = await invoke("first");
    assert.equal(first.status, "completed");
    assert.deepEqual((await invoke("first")).result, first.result);
    await assert.rejects(invoke("first", "crm__find_customer", "other"), McpCallConflict);
    const limited = await invoke("second", "crm__more");
    assert.equal(limited.status, "rejected");
    assert.equal(limited.error, MCP_START_DENIED);
    assert.equal(store.db.prepare("SELECT started_at FROM mcp_tool_calls WHERE id = ?").get(limited.callId)?.started_at, null);
    assert.equal(store.db.prepare("SELECT id FROM events WHERE type = 'mcp.call.rate_limited'").all().length, 1);
    assert.equal((await invoke("third", "other__find_customer")).status, "completed");
    let recorded = 0;
    const finish = () => vote("two", () => { recorded++; });
    for (const wait of [60, 1]) {
      if (wait === 1) t.mock.timers.tick(59_999);
      await assert.rejects(finish(), (e: unknown) => e instanceof McpStartLimitExceeded && e.retryAfterSeconds === wait);
      const pending = gateway.getLeaseCall(nodeId, lease.leaseId, ask.callId)!;
      assert.equal(pending.status, "waiting_approval");
      assert.equal(pending.expiresAt, ask.expiresAt);
      assert.deepEqual(pending.approvers, ["one"]);
      assert.equal(recorded, 0);
      assert.equal(upstream.calls.length, 2);
    }
    t.mock.timers.tick(1);
    assert.equal((await invoke("second", "crm__more")).callId, limited.callId);
    assert.equal((await invoke("second", "crm__more")).error, MCP_START_DENIED);
    assert.equal((await finish()).status, "completed");
    assert.equal(recorded, 1);
    assert.equal((await invoke("after")).error, MCP_START_DENIED);
    assert.deepEqual(upstream.calls.map(call => call.tool), ["find_customer", "find_customer", "delete_customer"]);
  });

  it("retains failed starts after a restart and uses the newest timestamps when the limit falls", async t => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    const path = "/tmp/agat-mcp-starts-" + crypto.randomUUID() + ".db";
    temporaryFiles.push(path);
    const open = (mcpToolStartsPerMinute: number) => {
      const db = new AgatStore(path, { seedDemo: false, credentialsKey: "test", mcpToolStartsPerMinute });
      stores.push(db);
      return db;
    };
    const store = open(3);
    const server = store.createMcpServer({
      namespace: "crm", name: "CRM", endpoint: "https://crm.invalid/mcp", trustAnnotations: true, defaultPolicy: "auto",
    }, "default");
    store.saveMcpCatalog(String(server.id), normalizeCatalogTools("crm", [readTool()]), 600_000, "private");
    const { nodeId, lease } = addWorkerAndLease(store);
    store.db.prepare("UPDATE stages SET lease_expires_at=? WHERE lease_id=?")
      .run(new Date(now + 600_000).toISOString(), lease.leaseId);
    const start = (db: AgatStore) => db.beginMcpToolCall({
      nodeId, leaseId: lease.leaseId, publicName: "crm__find_customer", clientCallId: crypto.randomUUID(),
      arguments: { id: "fixture" }, approvalTtlSeconds: 300, executionTtlSeconds: 120,
    })!;
    for (let i = 0; i < 3; i++) {
      const result = start(store);
      assert.ok(result.execution);
      store.failMcpToolCall(result.call.callId, "failed");
      t.mock.timers.tick(10_000);
    }
    // Simulate a populated database admitted before the optional index.
    store.db.exec("DROP INDEX idx_mcp_calls_starts");
    stores.pop()!.close();
    const reopened = open(2);
    assert.equal(reopened.db.prepare("SELECT partial FROM pragma_index_list('mcp_tool_calls') WHERE name='idx_mcp_calls_starts'")
      .get()?.partial, 1);
    assert.equal(start(reopened).call.error, MCP_START_DENIED);
    t.mock.timers.tick(39_999);
    assert.equal(start(reopened).call.error, MCP_START_DENIED);
    t.mock.timers.tick(1);
    assert.ok(start(reopened).execution);
    assert.equal(start(reopened).call.error, MCP_START_DENIED);
  });

  it("preserves published MCP identifiers across normalization and length boundaries", () => {
    for (const [name, expected] of [
      ["report_1", "report_1"],
      ["--", "--"],
      ["_get__user_", "get__user_1823fea4"],
      ["__one.. two__three__", "one_two__three_d36a765a"],
      ["__", "tool_9911f4d2"],
      ["запись", "tool_7422f459"],
      ["a".repeat(59), "a".repeat(59)],
      ["a".repeat(60), "a".repeat(49) + "_11ee3912"],
    ] as const) {
      assert.equal(publicMcpToolName("crm", name), "crm__" + expected);
    }
  });

  it("checks the whole adapter binding on install, publication, lease issuance and reuse", async () => {
    const { store, gateway, upstream } = setup();
    const input = { name: "Test", namespace: "inventory", endpoint: "https://tools.invalid", defaultPolicy: "auto" as const,
      trustAnnotations: true, connectorVersion: "agat.mcp.v1" };
    assert.throws(() => store.createMcpServer({ ...input, connectorVersion: "future" }), /контракт/);
    assert.deepEqual(store.listMcpServers(), []);
    upstream.tools = [readTool(), readTool("more")];
    const server = await gateway.createServer(input, "default");
    const id = String(server.id);
    assert.deepEqual(server.connector, {
      rateLimit: { scope: "project-server", windowSeconds: 60, starts: 60 },
      version: "agat.mcp.v1", adapter: "http", protocol: "2026-07-28", healthCheck: "tools-list",
      invocation: "direct", idempotency: "lease-and-client-call-id", scopes: "project-and-tool-policy",
      cancelPendingApproval: true, timeoutOutcome: "unknown", automaticCallRetry: false,
      credentials: "coordinator-headers", isolation: "remote", cancelRunning: "unsupported",
    });
    const before = store.getMcpServerConnection(id)!;
    const tools = before.catalog;
    const original = tools[0]!;
    const { nodeId, lease } = addWorkerAndLease(store);
    const allowed = () => store.resolveMcpLeaseTool(nodeId, lease.leaseId, original.publicName);
    assert.ok(allowed());
    assert.equal(lease.mcpTools.length, 2);
    assert.throws(() => store.updateMcpServer(id, { connectorVersion: "other", enabled: false }), /контракт/);
    for (const invalid of [[original, { ...tools[1]!, publicName: "another__more" }],
      [original, original], [{ ...original, verifiedStdioProfile: "b".repeat(64) }]]) {
      assert.throws(() => store.saveMcpCatalog(id, invalid, 60000, "private", before), /контракт/);
      assert.deepEqual(store.getMcpServerConnection(id)!.catalog, tools);
    }
    const raw = encodeMcpCatalog(tools);
    for (const [protocol, catalog] of [
      ["old", raw],
      ["2026-07-28", raw.replace('"inventory__more"', '"another__more"')],
      ["2026-07-28", raw.replace('"agat.mcp.v1"', '"unknown"')],
      ["2026-07-28", encodeMcpCatalog([original, original])],
    ] as const) {
      store.db.prepare("UPDATE mcp_servers SET protocol_version = ?, catalog_json = ? WHERE id = ?").run(protocol, catalog, id);
      assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
      assert.deepEqual(store.listMcpServers()[0]!.tools, []);
      assert.equal(allowed(), null);
      assert.ok(store.listMcpServers()[0]!.lastError);
    }
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?")
      .run(raw.replaceAll('"connectorVersion":"agat.mcp.v1",', ""), id);
    assert.ok(allowed());
    assert.deepEqual(upstream.calls, []);
    store.updateMcpServer(id, { namespace: "new_name" });
    assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
    await gateway.syncServer(id);
    assert.equal(store.getMcpServerConnection(id)!.catalog[0]!.publicName, "new_name__find_customer");
    assert.equal(allowed(), null);
  });

  it("advances past a full refresh page of incompatible bindings without contacting them", async () => {
    const { store, upstream, gateway } = setup();
    for (let i = 0; i < 11; i++) {
      store.createMcpServer({ name: "Remote" + i, namespace: "remote" + i, endpoint: "https://service.invalid" });
    }
    const stale = store.dueMcpServerIds(10);
    assert.equal(stale.length, 10);
    const id = store.dueMcpServerIds(11)[10]!;
    for (const entry of stale) {
      store.db.prepare("UPDATE mcp_servers SET protocol_version = 'future' WHERE id = ?").run(entry);
    }
    const requested: string[] = [];
    const list = upstream.listTools.bind(upstream);
    upstream.tools = [readTool()];
    upstream.listTools = async server => {
      requested.push(server.id);
      return list(server);
    };
    await gateway.refreshDueServers();
    assert.deepEqual(requested, []);
    assert.equal(store.dueMcpServerIds()[0], id);
    await gateway.refreshDueServers();
    assert.deepEqual(requested, [id]);
    assert.equal(store.getMcpServerConnection(id)!.catalog.length, 1);
  });

  it("continues refreshing after a full page of unavailable credentials without sending anonymous requests", async () => {
    const { store, upstream, gateway } = setup();
    const brokenScope = String(store.createCredential({ name: "A", type: "api_key", data: { apiKey: "fixture" } }).id);
    const brokenKey = String(store.createCredential({ name: "B", type: "api_key", data: { apiKey: "fixture" } }).id);
    const entries = Array.from({ length: 11 }, (_, i) => String(store.createMcpServer({
      name: "Remote" + i, namespace: "remote" + i, endpoint: "https://service.invalid",
    }).id));
    const stale = store.dueMcpServerIds(10);
    const healthy = entries.find(id => !stale.includes(id))!;
    for (const [index, id] of stale.entries()) {
      store.db.prepare("UPDATE mcp_servers SET credential_id = ? WHERE id = ?").run(index % 2 ? brokenScope : brokenKey, id);
    }
    store.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?").run('{"kind":"project","kind":"project"}', brokenScope);
    store.db.prepare("UPDATE credentials SET secret_blob = ? WHERE id = ?").run("invalid-envelope", brokenKey);
    const requests: string[] = [];
    const list = upstream.listTools.bind(upstream);
    upstream.tools = [readTool()];
    upstream.listTools = async server => {
      requests.push(server.id);
      return list(server);
    };
    await gateway.refreshDueServers();
    assert.deepEqual(requests, []);
    assert.equal(store.dueMcpServerIds()[0], healthy);
    for (const id of stale) {
      assert.match(String(store.db.prepare("SELECT last_error FROM mcp_servers WHERE id = ?").get(id)!.last_error), /Реквизиты MCP недоступны/);
    }
    await gateway.refreshDueServers();
    assert.deepEqual(requests, [healthy]);
    assert.equal(store.getMcpServerConnection(healthy)!.catalog.length, 1);
  });

  it("finishes admitted HTTP operations and skips the remaining catalog refresh batch on shutdown", async () => {
    const { gateway, store, upstream } = setup();
    upstream.tools = [readTool()];
    const servers: string[] = [];
    for (const namespace of ["a_tools", "b_tools"]) {
      servers.push(String((await gateway.createServer({ namespace, name: namespace, endpoint: "https://tools.invalid",
        defaultPolicy: "approval" }, "default")).id));
    }
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "a_tools__find_customer",
      arguments: { id: "1" }, clientCallId: "one" });
    const seen: string[] = [];
    store.dueMcpServerIds = () => servers;
    const list = upstream.listTools.bind(upstream);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    upstream.listTools = async server => {
      seen.push(server.id);
      await barrier;
      return list(server);
    };
    const refreshing = gateway.refreshDueServers();
    const call = gateway.decideCall(pending.callId, "approve", "default", "operator");
    let closed = false;
    const stopping = gateway.shutdown().then(() => { closed = true; });
    assert.equal((await call).status, "completed");
    assert.equal(upstream.calls.length, 1);
    assert.equal(closed, false);
    release();
    await stopping;
    await refreshing;
    await gateway.refreshDueServers();
    assert.deepEqual(seen, [servers[0]]);
    assert.equal(closed, true);
    assert.equal(store.getMcpServerConnection(servers[0]!)?.catalogFailed, false);
  });

  it("clearing an unexpected local profile cannot restore HTTP tools from an incompatible cache", async () => {
    for (const column of ["sandbox_summary_json", "sandbox_blob"]) {
      const { store, gateway, upstream } = setup();
      upstream.tools = [readTool()];
      const id = String((await gateway.createServer({ name: "Remote", namespace: "remote",
        endpoint: "https://tools.invalid", defaultPolicy: "approval" }, "default")).id);
      const { nodeId, lease } = addWorkerAndLease(store);
      const active = () => store.resolveMcpLeaseTool(nodeId, lease.leaseId, "remote__find_customer");
      assert.ok(active());
      store.db.prepare(`UPDATE mcp_servers SET ${column} = '{}' WHERE id = ?`).run(id);
      assert.equal(active(), null);
      assert.deepEqual(store.updateMcpServer(id, { name: "Renamed" })!.tools, []);
      assert.equal(active(), null);
      assert.equal(store.listMcpServers()[0]!.lastSyncAt, null);
      await gateway.syncServer(id);
      assert.ok(active());
      assert.deepEqual(upstream.calls, []);
    }
  });

  it("retains healthy HTTP, WASI and ordinary container catalogs across a disable and re-enable", async () => {
    for (const transport of ["http", "wasi", "container"] as const) {
      const { gateway, upstream, store } = setup();
      upstream.tools = [readTool()];
      const tool = { name: "find_customer", inputSchema: { type: "object" } };
      const sandbox = transport === "http" ? undefined : { tool, ...(transport === "wasi"
        ? { moduleBase64: "AGFzbQEAAAA=" } : { image: "example.invalid/tool@sha256:" + "a".repeat(64), command: ["/tool"] }) };
      const id = String(store.createMcpServer({ name: "CRM", namespace: "crm", transport, sandbox,
        endpoint: "https://crm.invalid", defaultPolicy: "approval" }).id);
      if (transport === "http") await gateway.syncServer(id);
      const original = store.getMcpServerConnection(id)!.catalog;
      assert.equal(original.length, 1);
      gateway.updateServer(id, { enabled: false }, "default");
      gateway.updateServer(id, { enabled: true }, "default");
      assert.deepEqual(store.getMcpServerConnection(id)!.catalog, original);
    }
  });

  it("does not restore a quarantined protocol on rename, re-enable or partial edits", async () => {
    for (const transport of ["http", "wasi", "container"] as const) {
      const { store, gateway, upstream } = setup();
      upstream.tools = [readTool()];
      const tool = { name: "find_customer", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
      const sandbox = transport === "http" ? undefined : { tool, ...(transport === "wasi"
        ? { moduleBase64: "AGFzbQEAAAA=" } : { image: "example.invalid/app@sha256:" + "a".repeat(64), command: ["/app"] }) };
      const id = String(store.createMcpServer({ name: "CRM", namespace: "crm", transport, sandbox,
        endpoint: "https://crm.invalid", defaultPolicy: "approval" }).id);
      if (transport === "http") await gateway.syncServer(id);
      const { nodeId, lease } = addWorkerAndLease(store);
      const publicName = "crm__find_customer";
      const waiting = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName, clientCallId: "review", arguments: { id: "4" } });
      assert.equal(waiting.status, "waiting_approval");
      store.db.prepare("UPDATE mcp_servers SET protocol_version = 'future' WHERE id = ?").run(id);
      if (transport === "http") await assert.rejects(gateway.syncServer(id), /контракт/);
      for (const patch of [{ name: "Other" }, { enabled: false }, { enabled: true }]) {
        assert.deepEqual(store.updateMcpServer(id, patch)!.tools, []);
        assert.equal(store.resolveMcpLeaseTool(nodeId, lease.leaseId, publicName), null);
      }
      await assert.rejects(gateway.decideCall(waiting.callId, "approve", "default", "operator"));
      assert.deepEqual(upstream.calls, []);
      if (sandbox) {
        assert.throws(() => store.updateMcpServer(id, { namespace: "other" }), /подтвердите/);
        assert.throws(() => store.updateMcpServer(id, { sandbox: { timeoutSeconds: 17 } as typeof sandbox }), /подтвердите/);
        assert.ok(store.listMcpServers()[0]!.requiresToolReview);
        store.updateMcpServer(id, { sandbox, confirmToolDefinition: true });
      } else {
        await gateway.syncServer(id);
      }
      assert.equal(store.getMcpServerConnection(id)!.catalog.length, 1);
    }
  });

  it("uses the updated row for catalog audit when removal follows the write", () => {
    const { store } = setup();
    store.createProject({ id: "team", name: "Team" });
    for (const success of [false, true]) {
      const id = String(store.createMcpServer({ name: "Fixture", namespace: "test", defaultPolicy: "approval",
        endpoint: "https://example.invalid/mcp" }, "team").id);
      const server = store.getMcpServerConnection(id, "team")!;
      store.db.exec(`CREATE TRIGGER remove_catalog AFTER UPDATE OF last_error ON mcp_servers
        BEGIN DELETE FROM mcp_servers WHERE id = NEW.id; END;`);
      if (success) store.saveMcpCatalog(id, normalizeCatalogTools("test", [readTool()]), 60_000, "private", server);
      else store.saveMcpCatalogError(id, "fixture", server);
      store.db.exec("DROP TRIGGER remove_catalog");
      assert.equal(store.getMcpServerConnection(id), null);
      const event = success ? "mcp.catalog.synced" : "mcp.catalog.failed";
      const audit = (project: string) => store.listEvents(0, 200, project).filter(e => e.type === event && e.data?.serverId === id);
      assert.deepEqual(audit("team").map(e => e.data?.projectId), ["team"]);
      assert.deepEqual(audit("global"), []);
    }
  });

  it("requires the same sealed module, summary and settings before listing, saving and granting", () => {
    const { store } = setup();
    const create = (name: string) => String(store.createMcpServer({ name, namespace: name, transport: "wasi",
      defaultPolicy: "approval", sandbox: { moduleBase64: "AGFzbQEAAAA=", tool: { name, inputSchema: { type: "object" } } } }).id);
    const id = create("first");
    const sibling = create("other");
    const original = store.getMcpServerConnection(id)!;
    const { moduleBase64, ...incomplete } = original.sandbox!;
    assert.ok(moduleBase64);
    const wrong = String(store.db.prepare("SELECT sandbox_blob FROM mcp_servers WHERE id=?").get(sibling)!.sandbox_blob);
    for (const blob of [wrong, null, "damaged", encryptCredential({payload:JSON.stringify(incomplete)}, "mcp-test-key")]) {
      store.db.prepare("UPDATE mcp_servers SET sandbox_blob = ? WHERE id = ?").run(blob, id);
      assert.ok(store.getMcpServerConnection(id)!.catalogIssue);
      assert.throws(() => store.saveMcpCatalog(id, original.catalog, 60000, "private"), /контракт/);
      assert.deepEqual(store.listMcpServers().find(item=>item.id===id)!.tools, []);
      assert.equal(store.listMcpServers().find(item=>item.id===sibling)!.requiresToolReview, false);
    }
    assert.deepEqual(addWorkerAndLease(store).lease.mcpTools.map(tool=>tool.name), ["other"]);
    assert.equal(store.updateMcpServer(id,{enabled:false})!.enabled,false);
  });

  it("rejects a cache that changes the isolated effect or disagrees with the active profile", () => {
    for (const transport of ["wasi", "container"] as const) {
      const { store } = setup();
      const sandbox = { tool: { name: "edit", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
        ...(transport === "wasi" ? { moduleBase64: "AGFzbQEAAAA=" }
          : { image: "example.invalid/editor@sha256:" + "c".repeat(64), command: ["/opt/edit"] }) };
      const server = store.createMcpServer({ name: "Edit", namespace: "edit", transport, sandbox, defaultPolicy: "auto" });
      const id = String(server.id);
      const adapter = server.connector as Record<string, unknown>;
      assert.equal(adapter.adapter, transport);
      assert.equal(adapter.healthCheck, "profile");
      assert.equal(adapter.credentials, "job-secret");
      assert.equal(adapter.cancelRunning, transport === "container" ? "request-stop" : "unsupported");
      const [tool] = server.tools as Array<{ effect: string; risk: string }>;
      assert.equal(tool!.effect, "write");
      assert.equal(tool!.risk, "destructive");
      const connection = store.getMcpServerConnection(id)!;
      store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?")
        .run(encodeMcpCatalog(connection.catalog).replace("complete.v2","complete.v3"),id);
      assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
      const forged = [{ ...connection.catalog[0]!, annotations: { readOnlyHint: true } }];
      assert.throws(() => store.saveMcpCatalog(id, forged, 60000, "private", connection), /контракт/);
      store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(encodeMcpCatalog(forged), id);
      assert.deepEqual(store.listMcpServers()[0]!.tools, []);
      assert.ok(store.getMcpServerConnection(id)!.catalogIssue);
      assert.deepEqual(addWorkerAndLease(store).lease.mcpTools, []);
      assert.throws(() => store.updateMcpServer(id, { namespace: "changed" }), /подтвердите/);
      assert.throws(() => store.updateMcpServer(id, { sandbox: { timeoutSeconds: 31 } as typeof sandbox }), /подтвердите/);
      const restored = store.updateMcpServer(id, { sandbox, confirmToolDefinition: true, trustAnnotations: false })!;
      assert.equal((restored.tools as Array<{ effect: string }>)[0]!.effect, "unknown");
      const row = store.db.prepare("SELECT sandbox_summary_json FROM mcp_servers WHERE id = ?").get(id)!;
      const summary = JSON.parse(String(row.sandbox_summary_json));
      summary.timeoutSeconds++;
      store.db.prepare("UPDATE mcp_servers SET sandbox_summary_json = ? WHERE id = ?").run(JSON.stringify(summary), id);
      assert.deepEqual(store.listMcpServers()[0]!.tools, []);
      assert.equal(store.listMcpServers()[0]!.connector, null);
      assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
    }
  });

  it("reads a legacy emergency reason without accepting a missing or ambiguous HTTP decision",async () => {
    const {store,gateway,upstream}=setup();
    upstream.tools=[readTool()];
    const id=String(store.createMcpServer({name:"Legacy",namespace:"legacy",endpoint:"https://legacy.invalid"}).id);
    const update = store.db.prepare("UPDATE settings SET value=? WHERE key='mcp_emergency_deny'");
    const old = {enabled:false,reason:"x".repeat(499)+"\ud83d",actor:"a".repeat(199)+"\ud83d"};
    update.run(JSON.stringify(old));
    assert.ok(await gateway.syncServer(id,"default"));
    const connection = store.getMcpServerConnection(id)!;
    for (const value of ['{"enabled":true,"enabled":false}','{}','{"enabled":0}',JSON.stringify({...old,enabled:true})]) {
      update.run(value);
      let sent=false;
      assert.throws(()=>store.withMcpHttp(connection,0,()=>{sent=true;}));
      assert.equal(sent,false);
    }
  });

  it("keeps scheduled catalogs out of blocked projects and rejects stale pages and results", async () => {
    const { store, gateway, upstream } = setup();
    const policy = (enabled:boolean,revision:number) =>
      setProjectPolicy(store,"default","mcp","owner",{enabled,revision});
    const options = {name:"Contacts",namespace:"contacts",endpoint:"https://contacts.invalid",
      trustAnnotations:true,defaultPolicy:"auto" as const};
    upstream.tools=[readTool()];
    const id = String((await gateway.createServer(options,"default")).id);
    const first = store.getMcpServerConnection(id)!;
    const inFlight = gateway.syncServer(id,"default");
    policy(false,0);
    await assert.rejects(inFlight,/запрещена/);
    assert.equal(store.getMcpServerConnection(id)?.updatedAt,first.updatedAt);
    assert.equal(store.getMcpServerConnection(id)?.catalogFailed,false);
    const original = upstream.listTools.bind(upstream);
    let reads = 0;
    upstream.listTools = async server => { reads++; return original(server); };
    store.createProject({id:"another",name:"Another"});
    const other = String(store.createMcpServer(options,"another").id);
    const blocked = await gateway.createServer({...options,namespace:"another",name:"Denied"},"default");
    await assert.rejects(gateway.syncServer(String(blocked.id),"default"),/запрещена/);
    store.db.exec("UPDATE mcp_servers SET catalog_expires_at='2000-01-01T00:00:00.000Z'");
    assert.deepEqual(store.dueMcpServerIds(1),[other]);
    await gateway.refreshDueServers();
    assert.equal(reads,1);
    assert.deepEqual(store.dueMcpServerIds(),[]);
    assert.equal(store.getMcpServerConnection(other,"default"),null);
    assert.equal(store.getMcpServerConnection(other,"another")!.catalog.length,1);
    assert.equal(addWorkerAndLease(store).lease.mcpTools.length,0);
    policy(true,1);
    const obsolete = gateway.syncServer(id,"default");
    policy(false,2);
    policy(true,3);
    await assert.rejects(obsolete,/изменилось/);
    assert.equal(store.getMcpServerConnection(id)?.catalogFailed,false);
    await gateway.syncServer(id,"default");
    assert.equal(reads,3);
  });

  it("revokes both issued HTTP tools and outstanding votes even after the project is re-enabled",async () => {
    const {store,upstream,gateway}=setup();
    upstream.tools=[readTool()];
    const server = await gateway.createServer({name:"Customer",namespace:"crm",endpoint:"https://crm.invalid",
      defaultPolicy:"approval",trustAnnotations:true},"default");
    const request = ({nodeId,lease}: ReturnType<typeof addWorkerAndLease>,id:string) => ({
      nodeId,leaseId:lease.leaseId,publicName:"crm__find_customer",clientCallId:id,arguments:{id:"30"},
    });
    const old = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool(request(old,"pending"));
    assert.equal(pending.status,"waiting_approval");
    setProjectPolicy(store,"default","mcp","owner",{enabled:false,revision:0});
    assert.equal(store.resolveMcpLeaseTool(old.nodeId,old.lease.leaseId,"crm__find_customer"),null);
    setProjectPolicy(store,"default","mcp","owner",{enabled:true,revision:1});
    assert.equal(store.resolveMcpLeaseTool(old.nodeId,old.lease.leaseId,"crm__find_customer"),null);
    const outcome = await gateway.decideCall(pending.callId,"approve","default","operator");
    assert.equal(outcome.status,"rejected");
    assert.equal(upstream.calls.length,0);
    assert.equal(store.getMcpServerConnection(String(server.id))!.enabled,true);
    store.cancelRun(old.lease.run.id,"default");
    const fresh = addWorkerAndLease(store);
    assert.equal(fresh.lease.mcpTools.length,1);
    const again = await gateway.callLeaseTool(request(fresh,"fresh"));
    assert.equal(again.status,"waiting_approval");
    assert.equal((await gateway.decideCall(again.callId,"approve","default","operator")).status,"completed");
    assert.equal(upstream.calls.length,1);
  });

  it("guards every SDK request, including discovery, a second tools/list page and tools/call",async () => {
    const {store}=setup();
    const telemetry = new CoordinatorTelemetry({enabled:false,serviceName:"test",exporterEndpoint:""});
    const gateway = new McpGateway(store,telemetry,{enabled:true,requestTimeoutSeconds:5,
      maxResponseBytes:100_000,approvalTtlSeconds:60});
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch=original; };
    const seen:string[] = [];
    let stopAt = "tools/list";
    let refresh: (()=>void) | undefined;
    const policy = (enabled:boolean,revision:number) =>
      setProjectPolicy(store,"default","mcp","owner",{enabled,revision});
    globalThis.fetch = (async (_input:RequestInfo|URL,init?: RequestInit) => {
      const {method,id}=JSON.parse(String(init?.body)) as {method:string;id:string};
      seen.push(method);
      const result = method === "server/discover" ? {
        resultType:"complete",ttlMs:60_000,cacheScope:"private",supportedVersions:["2026-07-28"],
        capabilities:{tools:{}},_meta:{"io.modelcontextprotocol/serverInfo":{name:"peer",version:"1.0.0"}},
      } : method === "tools/call" ? {resultType:"complete",content:[{type:"text",text:"ok"}]}
        : {resultType:"complete",ttlMs:45_000,cacheScope:"private",tools:[readTool()],...(method===stopAt && {nextCursor:"next"})};
      if (method==="server/discover" && refresh) {
        await Promise.resolve();
        refresh();
      }
      if (method===stopAt) {
        // Change the permission after the transport has taken ownership.
        await Promise.resolve();
        policy(false,method==="tools/list" ? 0 : 2);
      }
      return Response.json({jsonrpc:"2.0",id,result});
    }) as typeof fetch;
    const id=String(store.createMcpServer({name:"External",namespace:"external",endpoint:"https://peer.invalid",
      trustAnnotations:true,defaultPolicy:"auto"},"default").id);
    await assert.rejects(gateway.syncServer(id,"default"),/запрещена/);
    assert.deepEqual(seen,["server/discover","tools/list"]);
    assert.equal(store.getMcpServerConnection(id)!.catalog.length,0);
    await assert.rejects(gateway.syncServer(id,"default"),/запрещена/);
    assert.equal(seen.length,2);
    policy(true,1);
    stopAt="";
    await gateway.syncServer(id,"default");
    assert.deepEqual(seen.slice(2),["server/discover","tools/list"]);
    const {nodeId,lease}=addWorkerAndLease(store);
    const current = store.getMcpServerConnection(id)!;
    refresh = () => store.saveMcpCatalog(id,current.catalog,60_000,"private",current);
    const unchanged = await gateway.callLeaseTool({nodeId,leaseId:lease.leaseId,publicName:"external__find_customer",
      clientCallId:"refresh",arguments:{id:"0"}});
    assert.equal(unchanged.status,"completed");
    assert.notEqual(store.getMcpServerConnection(id)!.updatedAt,current.updatedAt);
    assert.deepEqual(seen.slice(4),["server/discover","tools/call"]);
    refresh=undefined;
    stopAt="server/discover";
    const attempt = await gateway.callLeaseTool({nodeId,leaseId:lease.leaseId,publicName:"external__find_customer",
      clientCallId:"once",arguments:{id:"1"}});
    assert.notEqual(attempt.status,"completed");
    assert.deepEqual(seen.slice(6),["server/discover"]);
  });

  it("migrates legacy MCP calls to risk-tier policy snapshots", () => {
    const dbPath = `/tmp/agat-mcp-policy-migration-${Date.now()}-${Math.random().toString(16).slice(2)}.db`;
    temporaryFiles.push(dbPath);
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE mcp_tool_calls (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        risk TEXT NOT NULL,
        policy TEXT NOT NULL
      );
      INSERT INTO mcp_tool_calls(
        id, project_id, lease_id, status, expires_at, created_at, risk, policy
      ) VALUES (
        'legacy-call', 'default', 'legacy-lease', 'completed',
        '2026-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z',
        'destructive', 'allow'
      );
      PRAGMA user_version = 13;
    `);
    legacy.close();

    const migrated = new AgatStore(dbPath, { seedDemo: false, credentialsKey: "migration-key" });
    stores.push(migrated);
    const row = migrated.db.prepare(`
      SELECT risk_tier, legacy_policy, required_approvals, policy_version,
        policy_sha256, policy_rule_id, policy_reason, preview_diff_json
      FROM mcp_tool_calls WHERE id = 'legacy-call'
    `).get() as Record<string, unknown>;
    assert.deepEqual({ ...row }, {
      risk_tier: "critical",
      legacy_policy: "allow",
      required_approvals: 2,
      policy_version: 0,
      policy_sha256: "",
      policy_rule_id: null,
      policy_reason: "",
      preview_diff_json: "[]",
    });
    const version = migrated.db.prepare("PRAGMA user_version").get() as { user_version: number };
    assert.equal(version.user_version, POSTGRES_SCHEMA_VERSION);
    // Some archives have a server binding but no timestamp for starts.
    migrated.db.exec("ALTER TABLE mcp_tool_calls ADD COLUMN server_id TEXT");
    stores.pop()!.close();
    const bound = new AgatStore(dbPath, { seedDemo: false, credentialsKey: "migration-key" });
    stores.push(bound);
    const indexes = bound.db.prepare("PRAGMA index_list(mcp_tool_calls)").all().map(row => row.name);
    assert.ok(indexes.includes("idx_mcp_calls_history"));
    assert.ok(!indexes.includes("idx_mcp_calls_starts"));
    assert.equal(bound.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = 'legacy-call'").get()?.status, "completed");
  });

  it("upgrades a v41 database without minting permissions for in-flight attempts", async () => {
    const path = `/tmp/agat-mcp-upgrade-${Date.now()}-${Math.random().toString(16).slice(2)}.db`;
    temporaryFiles.push(path);
    const open = () => new AgatStore(path, { seedDemo: false, credentialsKey: "test-only" });
    const source = open();
    const id = String(source.createMcpServer({
      name: "CRM", namespace: "crm", endpoint: "https://crm.invalid", defaultPolicy: "approval",
    }).id);
    source.saveMcpCatalog(id, normalizeCatalogTools("crm", [readTool()]), 600_000, "private");
    const { nodeId, lease } = addWorkerAndLease(source);
    source.close();
    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE stages DROP COLUMN mcp_lease_json; PRAGMA user_version = 41;");
    old.close();
    const migrated = open();
    stores.push(migrated);
    assert.equal(migrated.db.prepare("PRAGMA user_version").get()?.user_version, POSTGRES_SCHEMA_VERSION);
    assert.equal(migrated.db.prepare("SELECT mcp_lease_json FROM stages WHERE lease_id = ?").get(lease.leaseId)?.mcp_lease_json, null);
    assert.equal(migrated.resolveMcpLeaseTool(nodeId, lease.leaseId, "crm__find_customer"), null);
    migrated.completeLease(nodeId, lease.leaseId, "done");
    const fresh = addWorkerAndLease(migrated);
    assert.ok(migrated.resolveMcpLeaseTool(fresh.nodeId, fresh.lease.leaseId, "crm__find_customer"));
  });

  it("rejects endpoint secrets and transport-owned credential headers", async () => {
    const { store, gateway } = setup();
    await assert.rejects(
      gateway.createServer({
        name: "Unsafe endpoint",
        namespace: "unsafe",
        endpoint: "https://mcp.example.test/mcp?auth_token=secret",
      }, "default"),
      /Секреты MCP нельзя передавать/,
    );
    assert.throws(() => store.createCredential({
      name: "Header override",
      type: "http_header",
      data: { headerName: "Mcp-Protocol-Version", headerValue: "legacy" },
    }), /зарезервирован транспортом/);
  });

  it("uses the pinned 2026 Streamable HTTP wire contract through the official SDK", async (t) => {
    const pages: Record<string, unknown>[] = [];
    let resumed: Response | undefined;
    let duplicateDiscovery = false;
    let discoveryPadding: number | undefined;
    const requests: Array<{ method: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    restoreFetch = () => {
      globalThis.fetch = originalFetch;
    };
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      requests.push({ method: init?.method ?? "", headers, body });
      if (init?.method === "GET" && resumed) {
        assert.equal(headers["last-event-id"], "first");
        const response = resumed;
        resumed = undefined;
        return response;
      }
      const method = String(body.method ?? "");
      let result: Record<string, unknown>;
      if (method === "server/discover") {
        if (duplicateDiscovery) {
          const raw = JSON.stringify({jsonrpc:"2.0",id:body.id,result:{}}).replace('"result":{}','"result":{},"result":{}');
          return new Response("data: "+raw+"\n\n",{headers:{"content-type":"text/event-stream"}});
        }
        result = {
          resultType: "complete",
          ttlMs: 60_000,
          cacheScope: "private",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "test-mcp", version: "1.0.0" } },
        };
      } else if (method === "tools/list") {
        result = {
          resultType: "complete",
          ttlMs: 45_000,
          cacheScope: "private",
          tools: [readTool("echo")],
          ...pages.shift(),
        };
      } else if (method === "tools/call") {
        result = {
          resultType: "complete",
          content: [{ type: "text", text: "sdk-ok" }],
        };
      } else {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not found" } }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }
      if (result.wireType) {
        const {wireType, repeated, resume, ...page} = result;
        let raw = JSON.stringify({jsonrpc:"2.0",id:body.id,result:page});
        if (repeated) {
          raw = raw.replace('"readOnlyHint":true', '"\\u0072eadOnlyHint":"PRIVATE","readOnlyHint":true');
          assert.match(raw,/PRIVATE/);
        }
        if (wireType==="text/event-stream") {
          raw = ": ignored\r\nid: page\r\ndata:\r\n\r\nevent: message\r\ndata: "
            +raw.replace(',"result":',',\r\ndata: "result":')+"\r\n\r\n";
        }
        // Exercise splitting in the middle of a key, a CRLF and a Unicode scalar.
        const bytes = Buffer.from("\ufeff"+raw);
        const stream = new ReadableStream<Uint8Array>({start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        }});
        if (resume) {
          resumed = new Response(stream,resume as ResponseInit);
          return new Response("retry: 2\nid: first\ndata:\n\n",{headers:{"content-type":"text/event-stream"}});
        }
        return new Response(stream,{headers:{"content-type":String(wireType)+"; charset=utf-8"}});
      }
      if (method === "server/discover" && discoveryPadding !== undefined) {
        const resumedData = "data: "+JSON.stringify({jsonrpc:"2.0",id:body.id,result})+"\n\n";
        resumed = new Response(Buffer.from(resumedData));
        return new Response(":"+"p".repeat(discoveryPadding)+"\nretry: 2\nid: first\ndata:\n\n",
          {headers:{"content-type":"text/event-stream"}});
      }
      if (result.invalidErrorBytes) {
        return new Response(Buffer.concat([Buffer.from("PRIVATE:"),Buffer.from([0xff])]),
          {status:400,headers:{"content-type":"text/plain"}});
      }
      if (result.invalidUtf8) {
        const bodyBytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
        bodyBytes[bodyBytes.indexOf("Find a customer")] = 0xff;
        return new Response(bodyBytes, { headers: { "content-type": "application/json" } });
      }
      if (result.invalidate) {
        delete result.invalidate;
        const stream = [{ jsonrpc: "2.0", method: "notifications/tools/list_changed" },
          { jsonrpc: "2.0", id: body.id, result }].map(data => "event: message\ndata: " + JSON.stringify(data) + "\n\n").join("");
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const connection: McpServerConnection = {
      id: "sdk-server",
      projectId: "default",
      name: "SDK server",
      namespace: "sdk",
      endpoint: "http://mcp-sdk.test/mcp",
      credentialId: "sdk-credential",
      transport: "http",
      sandbox: null,
      credential: { type: "api_key", data: { apiKey: "sdk-secret" },
        scope: { kind: "project", serverNamespaces: [], toolPatterns: [],
          risks: ["read", "write", "destructive", "unknown"], allowCatalog: true, expiresAt: null } },
      enabled: true,
      trustAnnotations: true,
      allowInsecureHttp: true,
      defaultPolicy: "auto",
      catalogTtlSeconds: 300,
      catalog: [],
    };
    const sdk = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 5, maxResponseBytes: 100_000 });

    const catalog = await sdk.listTools(connection);
    assert.equal(catalog.tools[0]?.publicName, "sdk__echo");
    const count = requests.length;
    await assert.rejects(sdk.callTool(connection, catalog.tools[0]!, { id: "sdk-secret" }), TransferPolicyError);
    assert.equal(requests.length, count);
    const args = { id:"42" };
    const call = sdk.callTool(connection, catalog.tools[0]!, args);
    args.id = "sdk-secret";
    const result = await call;
    assert.doesNotMatch(JSON.stringify(requests.at(-1)?.body), /sdk-secret/);
    assert.equal(result.content[0]?.type, "text");
    assert.deepEqual(requests.map((entry) => entry.body.method), [
      "server/discover",
      "tools/list",
      "server/discover",
      "tools/call",
    ]);
    assert.ok(requests.every((entry) => entry.headers.authorization === "Bearer sdk-secret"));
    assert.ok(requests.every((entry) => entry.headers["mcp-protocol-version"] === "2026-07-28"));
    assert.deepEqual(requests.map((entry) => entry.headers["mcp-method"]), [
      "server/discover",
      "tools/list",
      "server/discover",
      "tools/call",
    ]);
    assert.equal(requests.at(-1)?.headers["mcp-name"], "echo");
    pages.push({ nextCursor: "more", cacheScope: "public", ttlMs: 600_000 },
      { tools: [readTool("second")], cacheScope: "private", ttlMs: 30_000 });
    const paged = await sdk.listTools(connection);
    assert.deepEqual(paged.tools.map(t => t.name), ["echo", "second"]);
    assert.equal(paged.cacheScope, "private");
    assert.equal(paged.ttlMs, 30_000);
    pages.push({ nextCursor: "next" }, { tools: [readTool("second")], invalidate: true });
    await assert.rejects(sdk.listTools(connection), /изменился/);
    for (const taskSupport of ["forbidden","optional"] as const) {
      pages.push({tools:[{...readTool("direct"),execution:{taskSupport}}]});
      const direct = (await sdk.listTools(connection)).tools[0]!;
      assert.equal(direct.name,"direct");
      await sdk.callTool(connection,direct,{id:"42"});
      assert.equal(requests.at(-1)?.body.method,"tools/call");
    }
    pages.push({nextCursor:"more"},{tools:[{...readTool("async"),execution:{taskSupport:"required"}}]});
    const beforeAsync = requests.length;
    await assert.rejects(sdk.listTools(connection),/режим задач/);
    assert.deepEqual(requests.slice(beforeAsync).map(r=>r.body.method),["server/discover","tools/list","tools/list"]);
    pages.push({wireType:"text/event-stream",resume:{},tools:[
      {...readTool("job"),execution:{taskSupport:"required"}}]});
    await assert.rejects(sdk.listTools(connection),/режим задач/);
    const incompatible = {...catalog.tools[0]!,execution:{taskSupport:"required"}};
    const beforeCall = requests.length;
    await assert.rejects(sdk.callTool(connection,incompatible,{id:"42"}),/режим задач/);
    assert.equal(requests.length,beforeCall);
    for (const wireType of ["application/json","text/event-stream"]) {
      const tools = [{...readTool("unicode"),description:"Поиск 🔍"}];
      pages.push({wireType,tools});
      assert.equal((await sdk.listTools(connection)).tools[0].description,"Поиск 🔍");
      const count = requests.length;
      pages.push({nextCursor:"after-first"},{wireType,repeated:true,tools});
      await assert.rejects(sdk.listTools(connection),error =>
        error instanceof Error && /JSON каталога MCP/.test(error.message) && !error.message.includes("PRIVATE"));
      assert.deepEqual(requests.slice(count).map(r=>r.body.method),["server/discover","tools/list","tools/list"]);
    }
    for (const resume of [{}, {headers:{"content-type":"text/plain"}},
      {status:202,headers:{"content-type":"text/event-stream"}}]) {
      const page = {wireType:"text/event-stream",resume};
      pages.push(page);
      assert.equal((await sdk.listTools(connection)).tools[0].name,"echo");
      const count = requests.length;
      pages.push({...page,repeated:true});
      await assert.rejects(sdk.listTools(connection),/JSON каталога MCP/);
      assert.deepEqual(requests.slice(count).map(r=>r.body.method ?? r.method),["server/discover","tools/list","GET"]);
    }
    pages.push({invalidErrorBytes:true});
    await assert.rejects(sdk.listTools(connection),error => error instanceof Error
      && /UTF-8/.test(error.message) && !error.message.includes("PRIVATE"));
    pages.push({ invalidUtf8: true });
    await assert.rejects(sdk.listTools(connection), /utf-8|encoded|response/i);
    for (const cursors of [["a", "a"], ["a", "b", "a"]]) {
      const last = { tools: [readTool("last")] };
      pages.push(...cursors.map((nextCursor, i) => ({ nextCursor, tools: [readTool("page" + i)] })), last);
      await assert.rejects(sdk.listTools(connection), /неполный каталог/);
      assert.deepEqual(pages, [last], "a repeated cursor must stop pagination before another request");
      pages.length = 0;
    }
    const warnings = t.mock.method(console, "warn", () => {});
    const header = { type: "string", "x-mcp-header": "Request-Id" };
    for (const inputSchema of [
      { type: "object", properties: { id: { type: "string", "x-mcp-header": "PRIVATE header" } } },
      { type: "object", properties: { id: header, amount: { type: "number", "x-mcp-header": "Amount" } } },
    ]) {
      for (const options of [{}, { wireType: "text/event-stream" }, { wireType: "text/event-stream", resume: {} }]) {
        pages.push({ tools: [readTool("ok"), { ...readTool("PRIVATE_name"), inputSchema }], ...options });
        await assert.rejects(sdk.listTools(connection), error => error instanceof Error
          && /x-mcp-header/.test(error.message) && !error.message.includes("PRIVATE"));
        assert.equal(warnings.mock.callCount(), 0);
      }
      const beforeInvalidCall = requests.length;
      await assert.rejects(sdk.callTool(connection, { ...catalog.tools[0]!, inputSchema }, { id: "1", amount: 1.5 }),
        /x-mcp-header/);
      assert.equal(requests.length, beforeInvalidCall);
    }
    const fields = { type: "object", properties: { id: header } };
    const supported = { type: "object", properties: {
      nested: fields, flag: { type: "boolean", "x-mcp-header": "Flag" },
      count: { type: "integer", "x-mcp-header": "Count" }, price: { type: "number" },
    }, examples: [{ "x-mcp-header": "data, not a declaration" }] };
    pages.push({ tools: [{ ...readTool("first"), inputSchema: supported },{ ...readTool("second"), inputSchema: fields }] });
    const verified = await sdk.listTools(connection);
    assert.equal(verified.tools.length, 2);
    await sdk.callTool(connection, verified.tools[0], { nested: { id: "42" }, flag: true, count: 2, price: 1.5 });
    assert.equal(requests.at(-1)?.headers["mcp-param-request-id"], "42");
    assert.equal(requests.at(-1)?.headers["mcp-param-flag"], "true");
    assert.equal(requests.at(-1)?.headers["mcp-param-count"], "2");
    assert.equal(requests.at(-1)?.headers["mcp-param-price"], undefined);
    assert.equal(warnings.mock.callCount(), 0);
    warnings.mock.restore();
    pages.push({ nextCursor: "page", tools: [{ ...readTool(), description: "x".repeat(700) }] },
      { tools: [{ ...readTool("second"), description: "z".repeat(700) }] });
    const small = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 5, maxResponseBytes: 1_500 });
    await assert.rejects(small.listTools(connection), /лимит|response/i);
    for (const resume of [{}, {headers:{"content-length":"1600"}}]) {
      const before = requests.length;
      pages.push({wireType:"text/event-stream",resume,tools:[{...readTool(),description:"y".repeat(1_600)}]});
      await assert.rejects(small.listTools(connection), /лимит/);
      assert.deepEqual(requests.slice(before).map(r=>r.body.method ?? r.method),["server/discover","tools/list","GET"]);
    }
    const capped = new SdkMcpUpstreamClient({requestTimeoutSeconds:5,maxResponseBytes:640});
    discoveryPadding = 0;
    pages.push({tools:[{...readTool(),description:"x".repeat(200)}]});
    assert.equal((await capped.listTools(connection)).tools.length,1);
    discoveryPadding = 500;
    const beforeLargeProbe = requests.length;
    await assert.rejects(capped.listTools(connection),/лимит/);
    assert.deepEqual(requests.slice(beforeLargeProbe).map(r=>r.body.method ?? r.method),["server/discover","GET"]);
    discoveryPadding = undefined;
    const beforeProbe = requests.length;
    duplicateDiscovery = true;
    await assert.rejects(sdk.listTools(connection),/JSON каталога MCP/);
    assert.deepEqual(requests.slice(beforeProbe).map(r=>r.body.method),["server/discover"]);
  });

  it("rejects invalid HTTP parameter header declarations in the original tool and stored catalog", () => {
    const { store } = setup();
    const id = String(store.createMcpServer({ name: "HTTP", namespace: "headers", endpoint: "https://service.invalid" }).id);
    const tool = readTool();
    const entry = JSON.parse(encodeMcpCatalog(normalizeCatalogTools("headers", [tool])))[0];
    const header = { type: "string", "x-mcp-header": "Record-Id" };
    const nested = { type: "object", properties: { value: header } };
    const invalid = [
      { type: "object", "x-mcp-header": "Root" },
      { type: "object", properties: { first: nested, second: { ...header, "x-mcp-header": "record-ID" } } },
      ...[null, true, "", "x:y", "field\n", "моё", "a b", []].map(value => ({
        type: "object", properties: { id: { ...header, "x-mcp-header": value } },
      })),
      ...["number", "array", "object", ["string", "null"], undefined].map(type => ({
        type: "object", properties: { id: { ...header, type } },
      })),
      ...["items", "contains", "additionalProperties", "unevaluatedProperties", "unevaluatedItems",
        "propertyNames", "not", "if", "then", "else"].map(key => ({ type: "object", [key]: nested })),
      ...["prefixItems", "oneOf", "anyOf", "allOf"].map(key => ({ type: "object", [key]: [nested] })),
      ...["patternProperties", "dependentSchemas", "$defs", "definitions"].map(key => ({
        type: "object", [key]: { hidden: nested },
      })),
    ];
    for (const inputSchema of invalid) {
      assert.throws(() => normalizeCatalogTools("headers", [{ ...tool, inputSchema } as Tool]), /x-mcp-header/);
      store.db.prepare("UPDATE mcp_servers SET catalog_json=? WHERE id=?")
        .run(JSON.stringify([{ ...entry, inputSchema }]), id);
      assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
      assert.match(String(store.listMcpServers()[0].lastError), /обновите каталог/);
    }
  });

  it("keeps HTTP catalog failures local across discovery, list, stored errors and recovery", async () => {
    const { store } = setup();
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const gateway = new McpGateway(store, telemetry, {
      enabled: true, requestTimeoutSeconds: 3, maxResponseBytes: 100_000, approvalTtlSeconds: 300,
    });
    const id = String(store.createMcpServer({ name: "Service", namespace: "local", endpoint: "https://service.invalid",
      defaultPolicy: "auto", trustAnnotations: true }).id);
    const saved = () => store.db.prepare("SELECT last_error FROM mcp_servers WHERE id=?").get(id)!.last_error;
    const privateText = "PRIVATE upstream details";
    let failing = "";
    let response = "";
    const methods: string[] = [];
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = original; };
    globalThis.fetch = async (_url, init) => {
      const { method, id } = JSON.parse(String(init?.body));
      methods.push(method);
      if (method === failing) {
        if (response === "http") return new Response(privateText, { status: 502, statusText: privateText });
        if (response === "fetch") throw new Error(privateText);
        const frame = JSON.stringify({ jsonrpc: "2.0", id, error: {
          code: -32603, message: privateText, data: { detail: privateText },
        } });
        return response === "sse"
          ? new Response("data: " + frame + "\n\n", { headers: { "content-type": "text/event-stream" } })
          : new Response(frame, { headers: { "content-type": "application/json" } });
      }
      const result = method === "server/discover"
        ? { resultType: "complete", ttlMs: 60_000, cacheScope: "private", supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "local", version: "1" } } }
        : { resultType: "complete", ttlMs: 60_000, cacheScope: "private", tools: [readTool()] };
      return Response.json({ jsonrpc: "2.0", id, result });
    };
    await gateway.syncServer(id);
    const { nodeId, lease } = addWorkerAndLease(store);
    const tool = () => store.resolveMcpLeaseTool(nodeId, lease.leaseId, "local__find_customer");
    assert.ok(tool());
    store.db.prepare("UPDATE mcp_servers SET last_error=? WHERE id=?").run(privateText, id);
    assert.equal(store.listMcpServers()[0].lastError, "Ошибка синхронизации MCP");
    assert.equal(tool(), null);
    for (const operation of ["server/discover", "tools/list"]) {
      for (response of ["http", "json", "sse", "fetch"]) {
        methods.length = 0;
        failing = operation;
        const expected = operation === "server/discover"
          ? "Не удалось согласовать протокол с HTTP-сервером MCP"
          : "Не удалось получить список инструментов HTTP-сервера MCP";
        await assert.rejects(gateway.syncServer(id), error => error instanceof Error &&
          error.message === expected && error.cause === undefined);
        assert.ok(methods.includes(operation));
        assert.equal(saved(), expected);
        assert.equal(store.listMcpServers()[0].lastError, expected);
        assert.equal(tool(), null);
      }
    }
    const events = store.listEvents().filter(e => e.type === "mcp.catalog.failed");
    assert.equal(events.length, 8);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
    store.db.prepare("UPDATE events SET data_json=? WHERE id=?")
      .run(JSON.stringify({ serverId: id, error: privateText }), events[0].id);
    assert.deepEqual(store.listEvents().find(e => e.id === events[0].id)?.data,
      { serverId: id, error: "Ошибка синхронизации MCP" });
    failing = "";
    await gateway.syncServer(id);
    assert.equal(saved(), null);
    assert.ok(tool());
  });

  it("filters HTTP tool failures before tracing, journaling and replaying the lease response", async () => {
    const { store } = setup();
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const recorded: Error[] = [];
    telemetry.withMcpRequest = async (_input, execute) => {
      try { return await execute(); }
      catch (error) {
        assert.ok(error instanceof Error);
        recorded.push(error);
        throw error;
      }
    };
    const gateway = new McpGateway(store, telemetry, {
      enabled: true, requestTimeoutSeconds: 3, maxResponseBytes: 100_000, approvalTtlSeconds: 300,
    });
    const server = store.createMcpServer({ name: "Read", namespace: "local", endpoint: "https://service.invalid",
      defaultPolicy: "auto", trustAnnotations: true });
    store.saveMcpCatalog(String(server.id), normalizeCatalogTools("local", [readTool()]), 60_000, "private");
    const { nodeId, lease } = addWorkerAndLease(store);
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = original; };
    const content = "PRIVATE service detail";
    let response = "";
    let calls = 0;
    globalThis.fetch = async (_url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "server/discover" && response !== "discovery") {
        return Response.json({ jsonrpc: "2.0", id, result: {
          resultType: "complete", ttlMs: 60_000, cacheScope: "private", supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "local", version: "1" } },
        } });
      }
      calls++;
      if (response === "http") return new Response(content, { status: 503, statusText: content });
      if (response === "network") throw new Error(content);
      if (response === "result") return Response.json({ jsonrpc: "2.0", id, result: {
        resultType: "complete", isError: true, content: [{ type: "text", text: content }],
      } });
      const frame = { jsonrpc: "2.0", id, error: { code: -32603, message: content, data: { detail: content } } };
      return response === "sse"
        ? new Response("data: " + JSON.stringify(frame) + "\n\n", { headers: { "content-type": "text/event-stream" } })
        : Response.json(frame);
    };
    const invoke = () => gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "local__find_customer",
      clientCallId: "call-" + response, arguments: { id: "1" } });
    const generic = "Не удалось подтвердить результат HTTP-вызова MCP";
    for (response of ["discovery", "http", "network", "json", "sse"]) {
      const expected = response === "discovery" ? "Не удалось согласовать протокол с HTTP-сервером MCP" : generic;
      const result = await invoke();
      assert.equal(result.status, "failed");
      assert.equal(result.error, expected);
      assert.equal(recorded.at(-1)?.message, expected);
      assert.equal(recorded.at(-1)?.cause, undefined);
      const saved = store.db.prepare("SELECT error FROM mcp_tool_calls WHERE id=?").get(result.callId)!;
      assert.equal(saved.error, expected);
      assert.equal(store.listRecentMcpToolCalls().find(call => call.callId === result.callId)?.error, expected);
      const count = calls;
      assert.equal((await invoke()).error, expected);
      assert.equal(calls, count);
      store.db.prepare("UPDATE mcp_tool_calls SET error=? WHERE id=?").run(content, result.callId);
      assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, result.callId)?.error, generic);
      assert.equal((await invoke()).error, generic);
      assert.equal(calls, count);
    }
    assert.equal(recorded.length, 5);
    const events = store.db.prepare("SELECT id, data_json FROM events WHERE type='mcp.call.failed'").all();
    assert.equal(events.length, 5);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
    const legacy = JSON.parse(String(events[0].data_json));
    delete legacy.transport;
    legacy.error = content;
    store.db.prepare("UPDATE events SET data_json=? WHERE id=?").run(JSON.stringify(legacy), events[0].id);
    const visible = store.listEvents().find(e => e.id === events[0].id);
    assert.deepEqual(visible?.data, { ...legacy, error: generic });
    assert.doesNotMatch(JSON.stringify(store.listRecentMcpToolCalls()), /PRIVATE/);
    // A protocol result with isError is still an encrypted tool result.
    response = "result";
    const completed = await invoke();
    assert.equal(completed.status, "completed");
    assert.match(JSON.stringify(completed.result), /PRIVATE/);
    assert.doesNotMatch(JSON.stringify(store.listRecentMcpToolCalls()), /PRIVATE/);
    assert.doesNotMatch(JSON.stringify(store.listEvents()), /PRIVATE/);
  });

  it("does not pass a custom HTTP adapter's exception name, cause or message into telemetry", async () => {
    const { store, upstream } = setup();
    upstream.tools = [readTool()];
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const recorded: unknown[] = [];
    telemetry.withMcpRequest = async (_input, execute) => {
      try { return await execute(); }
      catch (error) {
        assert.ok(error instanceof Error);
        recorded.push([error.name, error.message, error.cause]);
        throw error;
      }
    };
    const gateway = new McpGateway(store, telemetry, {
      enabled: true, requestTimeoutSeconds: 3, maxResponseBytes: 100_000, approvalTtlSeconds: 300,
    }, upstream);
    await gateway.createServer({ name: "Read", namespace: "local", endpoint: "https://service.invalid",
      defaultPolicy: "approval", trustAnnotations: true }, "default");
    upstream.callTool = async () => {
      const error = new Error("PRIVATE\u0000message", { cause: "PRIVATE cause" });
      error.name = "PRIVATE Type";
      throw error;
    };
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "local__find_customer",
      clientCallId: "custom", arguments: { id: "1" } });
    assert.equal(pending.status, "waiting_approval");
    const failed = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "Не удалось подтвердить результат HTTP-вызова MCP");
    assert.deepEqual(recorded, [["Error", failed.error, undefined]]);
    assert.doesNotMatch(JSON.stringify(store.listEvents()), /PRIVATE/);
  });

  it("limits discovery, HTTP tool responses and resumed SSE by operation", { timeout: 10_000 }, async () => {
    const { store } = setup();
    const id = String(store.createMcpServer({ name: "Test", namespace: "test", endpoint: "https://service.invalid" }).id);
    const server = store.getMcpServerConnection(id)!;
    const [tool] = normalizeCatalogTools("test", [readTool()]);
    const sdk = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 3, maxResponseBytes: 640 });
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = original; };
    const methods: string[] = [];
    const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
    let response = "";
    let callId: unknown;
    let cancelled = 0;
    const stalled = () => new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled++; } }),
      { headers: { "content-length": "500", "content-type": "text/event-stream" } });
    globalThis.fetch = async (_url, init) => {
      if (init?.method === "GET") {
        methods.push("GET");
        if (response === "resume-length") return stalled();
        const frame = JSON.stringify({ jsonrpc: "2.0", id: callId, result: {
          resultType: "complete", content: [{ type: "text", text: "x".repeat(300) }],
        } });
        return sse("data: " + frame + "\n\n");
      }
      const { id, method } = JSON.parse(String(init?.body));
      methods.push(method);
      if (method === "server/discover" && response !== "discovery") {
        return Response.json({ jsonrpc: "2.0", id, result: {
          resultType: "complete", ttlMs: 60_000, cacheScope: "private", supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "local", version: "1" } },
        } });
      }
      callId = id;
      if (response === "catalog-page") {
        if (methods.length === 3) return stalled();
        return Response.json({ jsonrpc: "2.0", id, result: {
          resultType: "complete", cacheScope: "private", ttlMs: 60_000, nextCursor: "next", tools: [readTool()],
        } });
      }
      if (response.startsWith("resume") || response === "allowed") {
        return sse(":" + "x".repeat(response === "allowed" ? 20 : 350) + "\nretry: 2\nid: first\ndata:\n\n");
      }
      if (response === "http") return new Response("x".repeat(641), { status: 500 });
      if (response === "length") return new Response("x", { headers: { "content-length": "641" } });
      return sse("retry: 2\nid: first\ndata:\n\n:" + "x".repeat(641) + "\n\n");
    };
    for (response of ["discovery", "http", "length", "sse", "resume", "resume-length"]) {
      methods.length = 0;
      await assert.rejects(sdk.callTool(server, tool, { id: "42" }), /лимит размера/);
      assert.deepEqual(methods, response === "discovery" ? ["server/discover"]
        : response.startsWith("resume") ? ["server/discover", "tools/call", "GET"] : ["server/discover", "tools/call"]);
    }
    response = "catalog-page";
    methods.length = 0;
    await assert.rejects(sdk.listTools(server), /лимит размера/);
    assert.deepEqual(methods, ["server/discover", "tools/list", "tools/list"]);
    assert.equal(cancelled, 2);
    response = "allowed";
    methods.length = 0;
    const result = await sdk.callTool(server, tool, { id: "42" });
    assert.equal(result.content[0]?.text, "x".repeat(300));
    assert.deepEqual(methods, ["server/discover", "tools/call", "GET"]);
  });

  it("checks the common MCP deadline after permission checks and on every page", async t => {
    const { store } = setup();
    const id = String(store.createMcpServer({ name: "Clock", namespace: "clock", endpoint: "https://service.invalid" }).id);
    const server = store.getMcpServerConnection(id)!;
    const [tool] = normalizeCatalogTools("clock", [readTool()]);
    const sdk = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 2, maxResponseBytes: 65_536 });
    let now = 100;
    t.mock.method(performance, "now", () => now);
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = original; };
    const methods: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      methods.push(method);
      now += 800;
      const result = method === "server/discover"
        ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "clock", version: "1" } } }
        : { tools: [readTool("page" + methods.length)], nextCursor: String(methods.length) };
      return Response.json({ jsonrpc: "2.0", id, result: {
        resultType: "complete", ttlMs: 60_000, cacheScope: "private", ...result,
      } });
    };
    await assert.rejects(sdk.listTools(server), /Истекло время/);
    assert.deepEqual(methods, ["server/discover", "tools/list", "tools/list"]);
    methods.length = 0;
    await assert.rejects(sdk.callTool(server, tool, { id: "42" }, undefined, undefined, start => {
      now += 700;
      start();
    }), /Истекло время/);
    assert.deepEqual(methods, ["server/discover"]);
    methods.length = 0;
    const gateway = new McpGateway(store,
      new CoordinatorTelemetry({ enabled: false, serviceName: "clock", exporterEndpoint: "" }),
      { enabled: true, requestTimeoutSeconds: 2, maxResponseBytes: 65_536, approvalTtlSeconds: 60 });
    const check = store.withMcpHttp.bind(store);
    let delayFirstCheck = true;
    store.withMcpHttp = (...args) => {
      if (delayFirstCheck) {
        now += 2_001;
        delayFirstCheck = false;
      }
      return check(...args);
    };
    await assert.rejects(gateway.syncServer(id), /Истекло время/);
    assert.deepEqual(methods, []);
    store.updateMcpServer(id, { defaultPolicy: "auto", trustAnnotations: true });
    store.saveMcpCatalog(id, [tool], 60_000, "private");
    const { nodeId, lease } = addWorkerAndLease(store);
    delayFirstCheck = true;
    const refused = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "clock__find_customer",
      clientCallId: "delayed", arguments: { id: "42" } });
    assert.match(refused.error ?? "", /Истекло время/);
    assert.deepEqual(methods, []);
  });

  for (const [allowCatalog, final] of [[true, false], [false, false], [true, true], [false, true]] as const) {
    it(`rechecks the MCP credential at each catalog handoff (authenticated: ${allowCatalog}, final: ${final})`, async t => {
      const now = Date.now();
      t.mock.timers.enable({ apis: ["Date"], now });
      const { store } = setup();
      const credential = store.createCredential({ name: "Clock", type: "api_key", data: { apiKey: "local-clock" },
        scope: { kind: "mcp", serverNamespaces: ["clock"], allowCatalog,
          expiresAt: new Date(now + 100).toISOString() } });
      const id = String(store.createMcpServer({ name: "Clock", namespace: "clock", endpoint: "https://service.invalid",
        credentialId: String(credential.id), trustAnnotations: true }).id);
      const sdk = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 2, maxResponseBytes: 65_536 });
      const gateway = new McpGateway(store,
        new CoordinatorTelemetry({ enabled: false, serviceName: "clock", exporterEndpoint: "" }),
        { enabled: true, requestTimeoutSeconds: 2, maxResponseBytes: 65_536, approvalTtlSeconds: 60 }, sdk);
      const original = globalThis.fetch;
      restoreFetch = () => { globalThis.fetch = original; };
      const sent: string[] = [];
      globalThis.fetch = async (_url, init) => {
        const { id, method } = JSON.parse(String(init?.body));
        sent.push(method);
        assert.equal(new Headers(init?.headers).has("authorization"), allowCatalog);
        const result = method === "server/discover"
          ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "local", version: "1" } } }
          : { tools: [readTool("page")], ...(!final && { nextCursor: "next" }) };
        if (method === "tools/list") t.mock.timers.tick(100);
        return Response.json({ jsonrpc: "2.0", id, result: {
          resultType: "complete", ttlMs: 60_000, cacheScope: "private", ...result,
        } });
      };
      await assert.rejects(gateway.syncServer(id), /Scope credentials MCP истёк/);
      assert.deepEqual(sent, ["server/discover", "tools/list"]);
      const entry = store.listMcpServers()[0]!;
      assert.deepEqual(entry.tools, []);
      assert.match(String(entry.lastError), /Scope credentials MCP истёк/);
      assert.doesNotMatch(JSON.stringify(store.listEvents()), /local-clock/);
      await assert.rejects(gateway.syncServer(id), /Scope credentials MCP истёк/);
      assert.equal(sent.length, 2);
    });
  }

  it("checks the key after a delayed dispatch and before an SSE resumption GET", { timeout: 10_000 }, async t => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    const { store } = setup();
    const credential = store.createCredential({ name: "Read", type: "api_key", data: { apiKey: "local-read" },
      scope: { kind: "mcp", serverNamespaces: ["lookup"], risks: ["read", "write"],
        expiresAt: new Date(now + 1_000).toISOString() } });
    const id = String(store.createMcpServer({ name: "Lookup", namespace: "lookup", endpoint: "https://service.invalid",
      credentialId: String(credential.id), trustAnnotations: true, defaultPolicy: "approval" }).id);
    const connection = store.getMcpServerConnection(id)!;
    const [tool] = normalizeCatalogTools("lookup", [readTool()]);
    const sdk = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 2, maxResponseBytes: 65_536 });
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = original; };
    const methods: string[] = [];
    globalThis.fetch = async (_url, init) => {
      if (init?.method === "GET") {
        methods.push("GET");
        throw new Error("unexpected resume");
      }
      const { id, method } = JSON.parse(String(init?.body));
      methods.push(method);
      if (method === "server/discover") return Response.json({ jsonrpc: "2.0", id, result: {
        resultType: "complete", ttlMs: 60_000, cacheScope: "private", supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "local", version: "1" } },
      } });
      t.mock.timers.tick(1_000);
      return new Response("retry: 2\nid: first\ndata:\n\n", { headers: { "content-type": "text/event-stream" } });
    };
    await assert.rejects(sdk.callTool(connection, tool!, { id: "1" }, undefined, undefined, start => {
      t.mock.timers.tick(1_000);
      start();
    }), /Scope credentials MCP истёк/);
    assert.deepEqual(methods, []);
    t.mock.timers.setTime(now);
    await assert.rejects(sdk.callTool(connection, tool!, { id: "1" }), /Scope credentials MCP истёк/);
    assert.deepEqual(methods, ["server/discover", "tools/call"]);

    // The approved write has left the gateway before access expires. No
    // reconnect, second submission or automatic stage retry is safe.
    t.mock.timers.setTime(now);
    methods.length = 0;
    store.saveMcpCatalog(id, normalizeCatalogTools("lookup", [{
      name: "write", inputSchema: { type: "object" }, annotations: { idempotentHint: true },
    }]), 60_000, "private");
    const gateway = new McpGateway(store,
      new CoordinatorTelemetry({ enabled: false, serviceName: "clock", exporterEndpoint: "" }),
      { enabled: true, requestTimeoutSeconds: 2, maxResponseBytes: 65_536, approvalTtlSeconds: 60 }, sdk);
    const { nodeId, lease } = addWorkerAndLease(store);
    const request = { nodeId, leaseId: lease.leaseId, publicName: "lookup__write", clientCallId: "one", arguments: {} };
    const pending = await gateway.callLeaseTool(request);
    assert.equal(pending.status, "waiting_approval");
    const outcome = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.result, undefined);
    assert.equal((await gateway.callLeaseTool(request)).status, "failed");
    assert.deepEqual(methods, ["server/discover", "tools/call"]);
    assert.equal(store.listRunMcpActions(lease.run.id, "default")!.actions[0]!.outcome, "unknown");
    assert.equal(store.failLease(nodeId, lease.leaseId, "Lost observation").retrying, false);
  });

  it("stops after a local denial during discovery or resumption without retrying", { timeout: 5_000 }, async () => {
    const { store } = setup();
    const id = String(store.createMcpServer({ name: "Denied", namespace: "denied", endpoint: "https://service.invalid" }).id);
    const server = store.getMcpServerConnection(id)!;
    const [tool] = normalizeCatalogTools("denied", [readTool()]);
    const sdk = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 2, maxResponseBytes: 65_536 });
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = original; };
    const methods: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      methods.push(method);
      if (method === "server/discover") return Response.json({ jsonrpc: "2.0", id, result: {
        resultType: "complete", ttlMs: 60_000, cacheScope: "private", supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "local", version: "1" } },
      } });
      return new Response("retry: 2\nid: first\ndata:\n\n", { headers: { "content-type": "text/event-stream" } });
    };
    for (const denyAt of [1, 3]) {
      for (const catalog of [true, false]) {
        methods.length = 0;
        let checks = 0;
        const refusal = new TransferPolicyError("mcp", 403, "Передача данных серверам MCP по HTTP запрещена в этом проекте");
        const dispatch = (start: () => void) => {
          if (++checks >= denyAt) throw refusal;
          start();
        };
        await assert.rejects(catalog ? sdk.listTools(server, undefined, dispatch)
          : sdk.callTool(server, tool, { id: "42" }, undefined, undefined, dispatch), error => error === refusal);
        assert.equal(checks, denyAt);
        assert.deepEqual(methods, denyAt === 1 ? [] : ["server/discover", catalog ? "tools/list" : "tools/call"]);
      }
    }
  });

  it("aborts idle discovery and SSE reads at the MCP deadline", { timeout: 5_000 }, async () => {
    const { store } = setup();
    const id = String(store.createMcpServer({ name: "Idle", namespace: "idle", endpoint: "https://service.invalid" }).id);
    const server = store.getMcpServerConnection(id)!;
    const [tool] = normalizeCatalogTools("idle", [readTool()]);
    const sdk = new SdkMcpUpstreamClient({ requestTimeoutSeconds: 0.15, maxResponseBytes: 65_536 });
    const original = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = original; };
    let stall = "";
    let cancelled = 0;
    const methods: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      methods.push(method);
      if (method === stall) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from("retry: 2\nid: first\ndata:\n\n")); },
        cancel() { cancelled++; },
      }), { headers: { "content-type": "text/event-stream" } });
      return Response.json({ jsonrpc: "2.0", id, result: {
        resultType: "complete", ttlMs: 60_000, cacheScope: "private", supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "idle", version: "1" } },
      } });
    };
    for (stall of ["server/discover", "tools/list", "tools/call"]) {
      methods.length = 0;
      const pending = stall === "tools/list" ? sdk.listTools(server) : sdk.callTool(server, tool, { id: "42" });
      await assert.rejects(pending, /Истекло время/);
      assert.deepEqual(methods, stall === "server/discover" ? [stall] : ["server/discover", stall]);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, 3);
  });

  it("counts late SSE bytes from the prior catalog page even after the next response has opened", async () => {
    const { store } = setup();
    const id = String(store.createMcpServer({name:"Stream",namespace:"stream",endpoint:"https://stream.invalid"}).id);
    const server = store.getMcpServerConnection(id)!;
    const limit = 640;
    const sdk = new SdkMcpUpstreamClient({requestTimeoutSeconds:3,maxResponseBytes:limit});
    const originalFetch = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = originalFetch; };
    let first: ReadableStreamDefaultController<Uint8Array> | undefined;
    let pages = 0;
    let comment = Buffer.alloc(0);
    globalThis.fetch = (async (_input,init) => {
      const body = JSON.parse(String(init?.body));
      const frame = (fields:object) => JSON.stringify({jsonrpc:"2.0",id:body.id,result:{resultType:"complete",ttlMs:60_000,cacheScope:"private",...fields}});
      if (body.method === "server/discover") return new Response(frame({
        supportedVersions:["2026-07-28"],capabilities:{tools:{}},
        _meta:{"io.modelcontextprotocol/serverInfo":{name:"test-mcp",version:"1.0.0"}},
      }),{headers:{"content-type":"application/json"}});
      assert.equal(body.method,"tools/list");
      if (++pages === 1) {
        const bytes = Buffer.from("data: "+frame({tools:[readTool("first")],nextCursor:"more"})+"\n\n");
        comment = Buffer.from(":"+"x".repeat(limit-bytes.length-4)+"\n\n");
        return new Response(new ReadableStream<Uint8Array>({start(controller) {
          first = controller;
          controller.enqueue(bytes);
        }}),{headers:{"content-type":"text/event-stream"}});
      }
      assert.equal(pages,2);
      return new Response(new ReadableStream<Uint8Array>({async pull(controller) {
        first!.enqueue(comment);
        first!.close();
        await new Promise(resolve=>setImmediate(resolve));
        controller.enqueue(Buffer.from(frame({tools:[readTool("second")]})));
        controller.close();
      }},{highWaterMark:0}),{headers:{"content-type":"application/json"}});
    }) as typeof fetch;
    await assert.rejects(sdk.listTools(server),/лимит/);
    assert.equal(pages,2);
  });

  it("withdraws the entire lease catalog on a malformed output contract and only restores a successful sync", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const server = await gateway.createServer({ name: "Read", namespace: "crm", endpoint: "https://crm.invalid",
      defaultPolicy: "auto", trustAnnotations: true }, "default");
    const id = String(server.id);
    const { nodeId, lease } = addWorkerAndLease(store);
    const request = { nodeId, leaseId: lease.leaseId, publicName: "crm__find_customer",
      clientCallId: "no-partial", arguments: { id: "1" } };
    upstream.tools = [readTool(), { ...readTool("broken"), outputSchema: { type: "object",
      properties: { hidden: { minimum: "PRIVATE" } } } }];
    await assert.rejects(gateway.syncServer(id), /выходная схема/);
    const stored = store.listMcpServers()[0];
    assert.doesNotMatch(String(stored.lastError), /PRIVATE/);
    assert.deepEqual(stored.tools, server.tools);
    await assert.rejects(gateway.callLeaseTool(request), /не разрешён/);
    assert.equal(upstream.calls.length, 0);
    upstream.tools = [readTool()];
    assert.equal((await gateway.syncServer(id))!.lastError, null);
    assert.equal((await gateway.callLeaseTool(request)).status, "completed");
    assert.equal(upstream.calls.length, 1);
  });

  it("preserves complete catalog text at the UTF-16 limit and rejects malformed tools as a whole", () => {
    const description = "д".repeat(7_998) + "🧩";
    const valid = { ...readTool(), title: "з".repeat(200), description };
    assert.equal(normalizeCatalogTools("crm", [valid])[0].description, description);
    for (const $schema of ["https://json-schema.org/draft/2020-12/schema#", "http://json-schema.org/draft-07/schema#",
      "https://json-schema.org/draft-07/schema", "https://json-schema.org/draft/2019-09/schema"]) {
      const inputSchema = { ...valid.inputSchema, $schema };
      assert.deepEqual(normalizeCatalogTools("crm", [{ ...valid, inputSchema }])[0].inputSchema, inputSchema);
    }
    const bad = [
      { description: description + "!" }, { description: "broken\ud800" }, { description: {} },
      { name: " " }, { name: "read\0item" }, { name: "x".repeat(257) }, { title: "t".repeat(201) },
      ...[null, [], {}, { type: "string" }, { type: "object", properties: [] },
        { type: "object", properties: { id: 2 } }, { type: "object", additionalProperties: "no" },
        { type: "object", properties: { id: { description: "broken\udfff" } } },
        { type: "object", required: ["x", "x"] }].map((inputSchema) => ({ inputSchema })),
      { annotations: [] }, { outputSchema: 2 },
    ];
    for (const change of bad) {
      assert.throws(() => normalizeCatalogTools("crm", [valid, { ...readTool("other"), ...change } as Tool]));
    }
    assert.throws(() => normalizeCatalogTools("crm", [valid, valid]), /повторяющееся/);
  });

  it("withholds stale tools after invalid refresh, then restores the entire catalog", async () => {
    const { store, upstream, gateway } = setup();
    const tail = "д".repeat(7_992) + " КОНЕЦ!!";
    assert.equal(tail.length, 8_000);
    upstream.tools = [{ ...readTool(), description: tail }];
    const server = await gateway.createServer({ name: "CRM", namespace: "crm", endpoint: "https://crm.invalid",
      defaultPolicy: "auto", trustAnnotations: true }, "default");
    const id = String(server.id);
    const { nodeId, lease } = addWorkerAndLease(store);
    assert.equal(lease.mcpTools[0].description, tail);
    assert.equal(JSON.stringify(lease.mcpTools).includes("catalogFormat"), false);
    assert.equal(store.dueMcpServerIds().includes(id), false);
    upstream.tools = [readTool("changed"), { ...readTool(), description: tail + "PRIVATE" }];
    await assert.rejects(gateway.syncServer(id), /8000/);
    const snapshot = store.listMcpServers()[0];
    assert.doesNotMatch(String(snapshot.lastError), /PRIVATE/);
    assert.deepEqual(snapshot.tools, server.tools);
    const request = { nodeId, leaseId: lease.leaseId, publicName: "crm__find_customer", clientCallId: "retry", arguments: { id: "1" } };
    await assert.rejects(gateway.callLeaseTool(request), /не разрешён/);
    assert.equal(upstream.calls.length, 0);
    upstream.tools = [{ ...readTool(), description: tail }];
    assert.equal((await gateway.syncServer(id))!.lastError, null);
    assert.equal((await gateway.callLeaseTool(request)).status, "completed");
    assert.equal(upstream.calls.length, 1);
  });

  it("refreshes a v1 catalog and keeps a required task from reaching an existing lease", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const server = await gateway.createServer({name:"Tasks",namespace:"tasks",endpoint:"https://tasks.invalid",
      defaultPolicy:"auto",trustAnnotations:true},"default");
    const id = String(server.id);
    const { nodeId, lease } = addWorkerAndLease(store);
    const call = {nodeId,leaseId:lease.leaseId,publicName:"tasks__find_customer",
      clientCallId:"direct-only",arguments:{id:"1"}};
    const legacy = normalizeCatalogTools("tasks",upstream.tools).map(tool=>({catalogFormat:"complete.v1",...tool}));
    store.db.prepare("UPDATE mcp_servers SET catalog_json=? WHERE id=?").run(JSON.stringify(legacy),id);
    assert.ok(store.dueMcpServerIds().includes(id));
    assert.deepEqual(store.listMcpServers()[0].tools,[]);
    await assert.rejects(gateway.callLeaseTool(call),/не разрешён/);
    upstream.tools = [readTool(),{...readTool("background"),execution:{taskSupport:"required"}}];
    await assert.rejects(gateway.syncServer(id),/режим задач/);
    await assert.rejects(gateway.callLeaseTool(call),/не разрешён/);
    assert.equal(upstream.calls.length,0);
    upstream.tools = [{...readTool(),execution:{taskSupport:"optional"}}];
    await gateway.syncServer(id);
    assert.equal(store.dueMcpServerIds().includes(id),false);
    assert.equal((await gateway.callLeaseTool(call)).status,"completed");
    assert.equal(upstream.calls.length,1);
  });

  it("refreshes unmarked HTTP caches before expiry and refuses stale concurrent refresh results", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const server = await gateway.createServer({ name: "Legacy", namespace: "legacy", endpoint: "https://crm.invalid",
      defaultPolicy: "auto", trustAnnotations: true }, "default");
    const id = String(server.id);
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?")
      .run(encodeMcpCatalog(normalizeCatalogTools("legacy", upstream.tools))
        .replace('"name":"find_customer"', '"name":"bad\\u0000name"'), id);
    assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?")
      .run(JSON.stringify(normalizeCatalogTools("legacy", upstream.tools)), id);
    assert.deepEqual(store.dueMcpServerIds(), [id]);
    assert.deepEqual(store.listMcpServers()[0].tools, []);
    assert.match(String(store.listMcpServers()[0].lastError), /обновите каталог/);
    const { lease } = addWorkerAndLease(store);
    assert.equal(lease.mcpTools.length, 0);
    const obsolete = gateway.syncServer(id);
    store.updateMcpServer(id, { endpoint: "https://replacement.invalid" });
    upstream.tools = [readTool("new_search")];
    await assert.rejects(obsolete, /изменён/);
    assert.equal(store.listMcpServers()[0].lastError, null);
    assert.deepEqual(store.listMcpServers()[0].tools, []);
    await gateway.syncServer(id);
    assert.deepEqual(store.dueMcpServerIds(), []);
    assert.deepEqual(store.getMcpServerConnection(id)!.catalog.map(({ name }) => name), ["new_search"]);
  });

  it("keeps an inherited expiry until the editor explicitly clears it", t => {
    const now = Date.parse("2032-02-29T08:59:59Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const { store } = setup();
    const key = { name: "Clock", type: "api_key" as const, data: { apiKey: "local" } };
    const id = String(store.createCredential({ ...key,
      scope: { kind: "mcp", serverNamespaces: ["time"], risks: ["read"],
        expiresAt: "2032-02-29T12:00:00+03:00", allowCatalog: false } }).id);
    const scope = () => store.listCredentials()[0]!.scope as { expiresAt: string | null; risks: string[]; allowCatalog: boolean };
    t.mock.timers.tick(1_000);
    store.updateCredential(id, key);
    assert.equal(scope().expiresAt, "2032-02-29T09:00:00.000Z");
    store.updateCredential(id, { ...key, scope: { kind: "mcp", toolPatterns: ["time"] } });
    assert.equal(scope().expiresAt, "2032-02-29T09:00:00.000Z");
    store.updateCredential(id, { ...key, scope: { kind: "mcp", expiresAt: null } });
    assert.equal(scope().expiresAt, null);
    assert.deepEqual(scope().risks, ["read"]);
    assert.equal(scope().allowCatalog, false);
  });

  it("rolls back a nested credential edit and catalog invalidation after an audit error", async () => {
    const { store, gateway, upstream } = setup();
    upstream.tools = [readTool()];
    const key = { name: "Contacts", type: "api_key" as const, data: { apiKey: "fixture" } };
    const credentialId = String(store.createCredential(key).id);
    const id = String((await gateway.createServer({ name: "Contacts", namespace: "contacts",
      endpoint: "https://contacts.invalid", credentialId }, "default")).id);
    const prior = store.getMcpServerConnection(id)!;
    assert.equal(prior.catalog.length, 1);
    store.db.exec(`CREATE TRIGGER stop_audit BEFORE INSERT ON events WHEN NEW.type = 'credential.updated'
      BEGIN SELECT RAISE(ABORT, 'synthetic audit error'); END`);
    assert.throws(() => store.atomic(() => {
      assert.throws(() => store.updateCredential(credentialId, { ...key, data: { apiKey: "replacement" } }),
        /synthetic audit error/);
    }), /synthetic audit error/);
    assert.deepEqual(store.getMcpServerConnection(id), prior);
  });

  it("requires a fresh HTTP catalog and lease after repairing a credential", async () => {
    const { store, gateway, upstream } = setup();
    upstream.tools = [readTool()];
    const key = { name: "Contacts", type: "api_key" as const, data: { apiKey: "test-key" },
      scope: { kind: "mcp" as const, serverNamespaces: ["crm"], risks: ["read" as const],
        allowCatalog: true, toolPatterns: ["find*"], expiresAt: null } };
    const credentialId = String(store.createCredential(key).id);
    const server = await gateway.createServer({ name: "Contacts", namespace: "crm", endpoint: "https://crm.invalid",
      defaultPolicy: "auto", trustAnnotations: true, credentialId }, "default");
    const id = String(server.id);
    for (const column of ["scope_json", "secret_blob"]) {
      const { nodeId, lease } = addWorkerAndLease(store);
      assert.ok(store.resolveMcpLeaseTool(nodeId, lease.leaseId, "crm__find_customer"));
      const prior = store.getMcpServerConnection(id)!;
      const expectedUpdatedAt = String(prior.credential!.updatedAt);
      store.db.prepare(`UPDATE credentials SET ${column} = ? WHERE id = ?`).run("damaged", credentialId);
      assert.equal(store.getMcpServerConnection(id)!.credentialUnavailable, true);
      assert.throws(() => store.updateCredential(credentialId, key), /Реквизиты изменились/);
      store.updateCredential(credentialId, { ...key, expectedUpdatedAt });
      assert.throws(() => store.saveMcpCatalog(id, prior.catalog, 60_000, "private", prior), /изменён/);
      assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
      assert.ok(store.dueMcpServerIds().includes(id));
      await gateway.syncServer(id);
      assert.equal(store.getMcpServerConnection(id)!.catalog.length, 1);
      assert.equal(store.resolveMcpLeaseTool(nodeId, lease.leaseId, "crm__find_customer"), null);
      store.cancelRun(lease.run.id);
    }
    assert.equal(addWorkerAndLease(store).lease.mcpTools[0]?.publicName, "crm__find_customer");
  });

  it("invalidates a catalog and in-flight sync on credential rotation but preserves it on rename", async () => {
    const { store, gateway, upstream } = setup();
    upstream.tools = [readTool()];
    const original = { name: "CRM", type: "api_key" as const, data: { apiKey: "test-value" } };
    const credentialId = String(store.createCredential(original).id);
    const id = String((await gateway.createServer({ name: "Remote", namespace: "crm", endpoint: "https://crm.invalid",
      defaultPolicy: "auto", trustAnnotations: true, credentialId }, "default")).id);
    const { lease, nodeId } = addWorkerAndLease(store);
    assert.equal(lease.mcpTools.length, 1);
    store.updateCredential(credentialId, { ...original, name: "Renamed" });
    assert.equal(store.getMcpServerConnection(id)!.catalog.length, 1);
    const pending = gateway.syncServer(id);
    store.updateCredential(credentialId, { ...original, data: { apiKey: "changed" } });
    await assert.rejects(pending, /изменён/);
    assert.deepEqual(store.getMcpServerConnection(id)!.catalog, []);
    assert.equal(store.resolveMcpLeaseTool(nodeId, lease.leaseId, "crm__find_customer"), null);
    assert.equal(store.listMcpServers()[0].lastError, null);
    await gateway.syncServer(id);
    assert.equal(store.getMcpServerConnection(id)!.catalog.length, 1);
    assert.equal(store.resolveMcpLeaseTool(nodeId, lease.leaseId, "crm__find_customer"), null,
      "an earlier lease cannot borrow the replacement credential");
  });

  it("rejects a call if the catalog fails between policy lookup and reading the connection", async () => {
    const { store, gateway, upstream } = setup();
    upstream.tools = [readTool()];
    const id = String((await gateway.createServer({ name: "Remote", namespace: "crm", endpoint: "https://crm.invalid",
      defaultPolicy: "auto", trustAnnotations: true }, "default")).id);
    const { nodeId, lease } = addWorkerAndLease(store);
    const list = store.listMcpServers.bind(store);
    store.listMcpServers = (project) => {
      const old = list(project);
      store.listMcpServers = list;
      store.saveMcpCatalogError(id, "Unavailable", store.getMcpServerConnection(id)!);
      return old;
    };
    await assert.rejects(gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "crm__find_customer",
      clientCallId: "race", arguments: { id: "42" } }), /не разрешён/);
    assert.equal(upstream.calls.length, 0);
  });

  it("keeps pending discoveries and settings distinct from retries and expiring cache metadata", () => {
    const { store } = setup();
    const servers = Array.from({ length: 12 }, (_, index) => store.createMcpServer({
      name: "Tools " + index, namespace: "t" + index, endpoint: "https://crm.invalid", catalogTtlSeconds: 600,
    }));
    const first = store.dueMcpServerIds();
    assert.equal(first.length, 10);
    for (const id of first) store.saveMcpCatalogError(id, "", store.getMcpServerConnection(id)!);
    assert.ok(store.dueMcpServerIds().slice(0, 2).every(id => !first.includes(id)));
    const id = first[0];
    const connection = () => store.getMcpServerConnection(id)!;
    const settings = String(servers.find(server => server.id === id)!.settingsRevision);
    assert.ok(store.listMcpServers().find(server => server.id === id)!.lastError);
    const tools = normalizeCatalogTools(connection().namespace, [readTool()]);
    store.saveMcpCatalog(id, tools, 45_000, "private", connection());
    assert.equal(connection().catalogTtlSeconds, 600);
    assert.equal(connection().settingsRevision, settings);
    assert.ok(!store.dueMcpServerIds(20).includes(id));
    const before = connection();
    store.saveMcpCatalogError(id, "Incomplete", before);
    assert.ok(store.dueMcpServerIds(20).includes(id));
    const failure = connection();
    store.setMcpToolPolicy(id, "find_customer", "approval");
    assert.ok(connection().updatedAt! > failure.updatedAt!);
    assert.throws(() => store.saveMcpCatalog(id, tools, 45_000, "private", before), /изменён/);
    assert.ok(connection().catalogFailed);
    store.updateMcpServer(id, { expectedSettingsRevision: settings, name: "Latest" });
    assert.throws(() => store.updateMcpServer(id, { expectedSettingsRevision: settings, name: "Older" }), /изменились/);
    assert.equal(connection().name, "Latest");
  });

  it("requires resubmission of an old sandbox description at the former clipping boundary", async () => {
    const { store, gateway } = setup();
    const tool = { name: "read", inputSchema: { type: "object" }, description: "я".repeat(7_999) + "!" };
    const sandbox = { tool, moduleBase64: "AGFzbQEAAAA=" };
    const input = { name: "Local", namespace: "local", transport: "wasi" as const, defaultPolicy: "approval" as const, sandbox };
    assert.throws(() => store.createMcpServer({ ...input, sandbox: { ...sandbox, tool: { ...tool, description: tool.description + "!" } } }), /8000/);
    assert.throws(() => store.createMcpServer({ ...input, sandbox: { ...sandbox, tool: { ...tool, inputSchema: {} } } }), /схема/);
    const server = store.createMcpServer(input);
    const id = String(server.id);
    const catalog = store.getMcpServerConnection(id)!.catalog;
    assert.equal(catalog[0].description, tool.description);
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(JSON.stringify(catalog), id);
    await assert.rejects(gateway.syncServer(id), /заново/);
    assert.deepEqual(store.updateMcpServer(id, { enabled: false })!.tools, []);
    assert.deepEqual(store.updateMcpServer(id, { enabled: true })!.tools, []);
    assert.throws(() => store.updateMcpServer(id, { sandbox }), /подтвердите/);
    assert.equal(store.updateMcpServer(id, { sandbox, confirmToolDefinition: true })!.lastError, null);
    assert.equal(store.getMcpServerConnection(id)!.catalog[0].description, tool.description);
  });

  it("binds the model-visible tool and endpoint to one lease, without exposing internal bindings", async () => {
    const { store, upstream, gateway } = setup();
    const tool = readTool();
    upstream.tools = [tool];
    const id = String((await gateway.createServer({
      name: "CRM", namespace: "crm", endpoint: "https://old.invalid", trustAnnotations: true, defaultPolicy: "approval",
    }, "default")).id);
    const { nodeId, lease } = addWorkerAndLease(store);
    const request = { nodeId, leaseId: lease.leaseId, publicName: "crm__find_customer", clientCallId: "review", arguments: { id: "1" } };
    const current = () => store.resolveMcpLeaseTool(nodeId, lease.leaseId, request.publicName);
    const { runId } = current()!;
    for (const value of [lease, store.getRun(runId), store.getRunTrace(runId)]) {
      assert.doesNotMatch(JSON.stringify(value), /contractSha256|mcpLease|old\.invalid/);
    }
    const snapshot = JSON.parse(String(store.db.prepare("SELECT mcp_lease_json FROM stages WHERE lease_id = ?")
      .get(lease.leaseId)!.mcp_lease_json));
    assert.equal(snapshot.leaseId, lease.leaseId);
    assert.match(snapshot.contracts[request.publicName].contractSha256, /^[a-f0-9]{64}$/);
    const pending = await gateway.callLeaseTool(request);
    store.updateMcpServer(id, { name: "Renamed" });
    upstream.tools = [{ ...tool, inputSchema: { required: ["id"], type: "object", properties: { id: { type: "string" } } } },
      readTool("added")];
    await gateway.syncServer(id);
    assert.ok(current(), "object key order, display name and unrelated tools are immaterial");
    for (const change of [{ description: "new meaning" }, { title: "new title" }, { inputSchema: { type: "object" as const } },
      { outputSchema: { type: "object" as const } }, { annotations: { readOnlyHint: true, idempotentHint: true } }]) {
      upstream.tools = [{ ...tool, ...change }];
      await gateway.syncServer(id);
      assert.equal(current(), null);
    }
    store.updateMcpServer(id, { endpoint: "https://replacement.invalid" });
    upstream.tools = [tool, readTool("added")];
    await gateway.syncServer(id);
    assert.equal(current(), null);
    await assert.rejects(gateway.callLeaseTool(request), /не разрешён/);
    await assert.rejects(gateway.callLeaseTool({ ...request, clientCallId: "another" }), /не разрешён/);
    await assert.rejects(gateway.callLeaseTool({ ...request, publicName: "crm__added", clientCallId: "added" }), /не разрешён/);
    const decision = await gateway.decideCall(pending.callId, "approve", "default", "first");
    assert.equal(decision.status, "rejected");
    assert.equal(decision.approvalCount, 0);
    assert.equal(upstream.calls.length, 0);
    store.completeLease(nodeId, lease.leaseId, "done");
    const fresh = addWorkerAndLease(store);
    assert.ok(store.resolveMcpLeaseTool(fresh.nodeId, fresh.lease.leaseId, request.publicName));
    assert.equal(fresh.lease.mcpTools.length, 2);
    store.db.prepare("UPDATE stages SET mcp_lease_json = ? WHERE lease_id = ?")
      .run(JSON.stringify(snapshot), fresh.lease.leaseId);
    assert.equal(store.resolveMcpLeaseTool(fresh.nodeId, fresh.lease.leaseId, request.publicName), null);
    store.db.prepare("UPDATE stages SET mcp_lease_json = NULL WHERE lease_id = ?").run(fresh.lease.leaseId);
    assert.equal(store.resolveMcpLeaseTool(fresh.nodeId, fresh.lease.leaseId, request.publicName), null);
  });

  it("cannot add tools to a disabled, denied or initially empty lease", async () => {
    for (const reason of ["disabled", "denied", "empty"]) {
      const { store, gateway, upstream } = setup();
      upstream.tools = reason === "empty" ? [] : [readTool()];
      const id = String((await gateway.createServer({ name: "CRM", namespace: "crm", endpoint: "https://crm.invalid",
        defaultPolicy: reason === "denied" ? "deny" : "auto", trustAnnotations: true }, "default")).id);
      const { nodeId, lease } = addWorkerAndLease(store, "default", reason !== "disabled");
      assert.deepEqual(lease.mcpTools, []);
      upstream.tools = [readTool()];
      await gateway.syncServer(id);
      store.setMcpToolPolicy(id, "find_customer", "allow");
      await assert.rejects(gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "crm__find_customer",
        clientCallId: reason, arguments: { id: "x" } }), /не разрешён/);
      assert.equal(upstream.calls.length, 0);
    }
  });

  it("keeps the approval floor when the server policy is relaxed after lease issuance", async () => {
    const { store, gateway, upstream } = setup();
    upstream.tools = [readTool()];
    const server = await gateway.createServer({ name: "CRM", namespace: "crm", endpoint: "https://crm.invalid",
      defaultPolicy: "approval", trustAnnotations: true }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    store.setMcpToolPolicy(String(server.id), "find_customer", "allow");
    const call = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "crm__find_customer",
      clientCallId: "keep", arguments: { id: "1" } });
    assert.equal(call.status, "waiting_approval");
    assert.equal(call.requiredApprovals, 1);
    assert.equal(upstream.calls.length, 0);
    assert.equal((await gateway.decideCall(call.callId, "approve", "default", "first")).status, "completed");
  });

  it("does not choose an ambiguous public name by server display order", async () => {
    const { store, upstream, gateway } = setup();
    for (const [namespace, name] of [["a", "b__c"], ["a__b", "c"]]) {
      upstream.tools = [readTool(name)];
      await gateway.createServer({ name: namespace, namespace, endpoint: "https://crm.invalid",
        trustAnnotations: true, defaultPolicy: "auto" }, "default");
    }
    for (const server of store.listMcpServers()) {
      const [tool] = server.tools as { policy: string; requiredApprovals: number; decision: { approvals: number } }[];
      assert.equal(tool.policy, "deny");
      assert.equal(tool.requiredApprovals, 0);
      assert.equal(tool.decision.approvals, 0);
    }
    const { lease } = addWorkerAndLease(store);
    assert.deepEqual(lease.mcpTools, []);
  });

  it("syncs a deterministic catalog and auto-runs only trusted read tools", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool("z_tool"), readTool("a_tool")];
    const server = await gateway.createServer({
      name: "CRM",
      namespace: "crm",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      trustAnnotations: true,
      defaultPolicy: "auto",
    }, "default");

    assert.deepEqual(
      (server.tools as Array<{ publicName: string }>).map((tool) => tool.publicName),
      ["crm__a_tool", "crm__z_tool"],
    );
    const { nodeId, lease } = addWorkerAndLease(store);
    assert.deepEqual(lease.mcpTools.map((tool) => tool.publicName), ["crm__a_tool", "crm__z_tool"]);
    assert.equal(lease.mcpTools[0]?.risk, "read");
    assert.equal(lease.mcpTools[0]?.policy, "allow");

    const request = {
      nodeId, leaseId: lease.leaseId, publicName: "crm__a_tool", clientCallId: "model-call-1",
      arguments: { id: "42", fields: [{ offset: -0, name: "x" }, null, false] },
    };
    const result = await gateway.callLeaseTool(request);
    assert.equal(result.status, "completed");
    assert.equal(upstream.calls.length, 1);
    const duplicate = await gateway.callLeaseTool({
      ...request, traceparent: "second-trace",
      arguments: { fields: [{ name: "x", offset: 0 }, null, false], id: "42" },
    });
    assert.equal(duplicate.status, "completed");
    assert.equal(duplicate.callId, result.callId);
    assert.deepEqual(duplicate.result, result.result);
    for (const change of [
      { arguments: { ...request.arguments, id: "changed" } }, { publicName: "crm__z_tool" },
      { arguments: { ...request.arguments, fields: [null, false, { offset: 0, name: "x" }] } },
      { arguments: { id: 42, fields: request.arguments.fields } }, { arguments: { id: "42" } },
    ]) await assert.rejects(gateway.callLeaseTool({ ...request, ...change }), McpCallConflict);
    await assert.rejects(gateway.callLeaseTool({ ...request, nodeId: "other" }), /не разрешён/);
    store.completeLease(nodeId, lease.leaseId, "done");
    await assert.rejects(gateway.callLeaseTool(request), /не разрешён/);
    assert.equal(upstream.calls.length, 1, "lease/client call id must prevent duplicate execution");
  });

  it("rejects ambiguous call ids and non-JSON values without reserving the id", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({ name: "Keys", namespace: "keys", endpoint: "https://crm.invalid",
      trustAnnotations: true, defaultPolicy: "auto" }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const request = { nodeId, leaseId: lease.leaseId, publicName: "keys__find_customer", clientCallId: "🔍".repeat(100),
      arguments: { id: "17" } };
    for (const clientCallId of ["", "\n", " \t", "x".repeat(201), "a\0b", "x\ud800"]) {
      await assert.rejects(gateway.callLeaseTool({ ...request, clientCallId }), /clientCallId/);
    }
    for (const invalid of [null, [], { id: "\ud800" }, { ["\udfff"]: 1 }, { a: [undefined] }, { id: 2 ** 54 },
      { fields: { nested: [NaN] } }, { value: Infinity }]) {
      await assert.rejects(gateway.callLeaseTool({ ...request, arguments: invalid as Record<string, unknown> }), /arguments/);
    }
    assert.equal(store.db.prepare("SELECT * FROM mcp_tool_calls").all().length, 0);
    assert.equal((await gateway.callLeaseTool(request)).status, "completed");
    assert.equal(upstream.calls.length, 1);
  });

  it("compares every level of deep MCP arguments, including JSON keys present on Object.prototype", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({ name: "Deep", namespace: "deep", endpoint: "https://crm.invalid",
      defaultPolicy: "approval" }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const invoke = (value: string) => gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName: "deep__find_customer", clientCallId: "nested",
      arguments: { id: "42", v: JSON.parse("[".repeat(1500) + value + "]".repeat(1500)) },
    });
    const first = await invoke('{"__proto__":1,"constructor":[]}');
    assert.equal(first.status, "waiting_approval");
    assert.equal((await invoke('{"constructor":[],"__proto__":1}')).callId, first.callId);
    await assert.rejects(invoke('{"__proto__":2,"constructor":[]}'), McpCallConflict);
    await assert.rejects(invoke('{"name":1,"constructor":[]}'), McpCallConflict);
    await assert.rejects(invoke('{"__proto__":1,"constructor":{}}'), McpCallConflict);
    assert.equal(store.db.prepare("SELECT id FROM mcp_tool_calls").all().length, 1);
  });

  it("blocks sensitive HTTP arguments before automatic execution or recording a request for approval", async () => {
    for (const trustAnnotations of [true, false]) {
      const {store, upstream, gateway} = setup();
      upstream.tools = [readTool()];
      const key = "test-connection-value";
      const credentialId = String(store.createCredential({name:"CRM", type:"api_key", data:{apiKey:key}}).id);
      await gateway.createServer({name:"CRM", namespace:"crm", endpoint:"https://crm.invalid",
        trustAnnotations, credentialId, defaultPolicy:"auto"}, "default");
      const {nodeId, lease} = addWorkerAndLease(store);
      const request = {nodeId, leaseId:lease.leaseId, publicName:"crm__find_customer", clientCallId:"request"};
      for (const args of [{id:key}, {id:"person@example.test"}, {id:"42", fields:[{apiToken:"sample"}]}]) {
        await assert.rejects(gateway.callLeaseTool({...request, arguments:args}),
          error => error instanceof TransferPolicyError && error.status === 403 && error.message === MCP_DATA_DENIED);
      }
      assert.deepEqual(upstream.calls, []);
      assert.equal(store.db.prepare("SELECT id FROM mcp_tool_calls").all().length, 0);
      assert.equal(store.db.prepare("SELECT id FROM events WHERE type LIKE 'mcp.approval.%'").all().length, 0);
      const accepted = await gateway.callLeaseTool({...request, arguments:{id:"42"}});
      assert.equal(accepted.status, trustAnnotations ? "completed" : "waiting_approval");
    }
  });

  it("rechecks the execution arguments at the gateway even with a custom upstream", async () => {
    const {store, upstream, gateway} = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({name:"CRM", namespace:"crm", endpoint:"https://crm.invalid",
      trustAnnotations:true, defaultPolicy:"auto"}, "default");
    const {nodeId, lease} = addWorkerAndLease(store);
    const begin = store.beginMcpToolCall.bind(store);
    store.beginMcpToolCall = input => {
      const admission = begin(input);
      assert.ok(admission?.execution);
      admission.execution.arguments = {id:"user@example.test"};
      return admission;
    };
    const result = await gateway.callLeaseTool({nodeId, leaseId:lease.leaseId,
      publicName:"crm__find_customer", clientCallId:"handoff", arguments:{id:"42"}});
    assert.equal(result.status, "failed");
    assert.equal(result.error, MCP_DATA_DENIED);
    assert.deepEqual(upstream.calls, []);
    assert.doesNotMatch(JSON.stringify(store.db.prepare("SELECT * FROM events").all()), /user@example/);
  });

  it("does not approve an old HTTP payload that is no longer permitted", async () => {
    const {store, upstream, gateway} = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({name:"CRM", namespace:"crm", endpoint:"https://crm.invalid",
      trustAnnotations:false, defaultPolicy:"auto"}, "default");
    const {nodeId, lease} = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({nodeId, leaseId:lease.leaseId,
      publicName:"crm__find_customer", clientCallId:"old-call", arguments:{id:"42"}});
    assert.equal(pending.status, "waiting_approval");
    // Reproduce a pending row written before the argument check was introduced.
    const payload = JSON.stringify({id:"42", to:"user@example.test"});
    store.db.prepare("UPDATE mcp_tool_calls SET arguments_blob=? WHERE id=?")
      .run(encryptCredential({payload}, "mcp-test-key"), pending.callId);
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result?.status, "rejected");
    assert.equal(result?.error, MCP_DATA_DENIED);
    assert.deepEqual(upstream.calls, []);
    assert.equal(store.db.prepare("SELECT call_id FROM mcp_tool_call_approvals").all().length, 0);
    const events = store.db.prepare("SELECT * FROM events WHERE type='mcp.call.data_blocked'").all();
    assert.equal(events.length, 1);
    assert.doesNotMatch(JSON.stringify(events), /user@example/);
  });

  it("treats untrusted annotations as unknown and executes only after operator approval", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Untrusted CRM",
      namespace: "untrusted",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      trustAnnotations: false,
      defaultPolicy: "auto",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    assert.equal(lease.mcpTools[0]?.risk, "unknown");
    assert.equal(lease.mcpTools[0]?.policy, "approval");

    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "untrusted__find_customer",
      clientCallId: "approval-call",
      arguments: { id: "customer-7", pageToken: "must-not-leak" },
    });
    assert.equal(pending.status, "waiting_approval");
    assert.equal(upstream.calls.length, 0);
    const request = {
      nodeId, leaseId: lease.leaseId, publicName: "untrusted__find_customer", clientCallId: "approval-call",
      arguments: { pageToken: "must-not-leak", id: "customer-7" },
    };
    const replay = await gateway.callLeaseTool(request);
    assert.equal(replay.callId, pending.callId);
    assert.equal(replay.expiresAt, pending.expiresAt);
    await assert.rejects(gateway.callLeaseTool({ ...request, arguments: { id: "customer-7", pageToken: "new-secret" } }),
      error => error instanceof McpCallConflict && !/customer|new-secret|must-not-leak/.test(error.message));
    assert.equal(store.db.prepare("SELECT * FROM events WHERE type = 'mcp.approval.requested'").all().length, 1);
    const overview = store.getOverview();
    const approval = (overview.approvals as Array<Record<string, unknown>>).find((item) => item.kind === "mcp_tool");
    assert.ok(approval);
    assert.equal(JSON.stringify(approval).includes("must-not-leak"), false);

    const completed = await gateway.decideCall(pending.callId, "approve", "default", "operator@example.test");
    assert.equal(completed.status, "completed");
    assert.equal(upstream.calls.length, 1);
    assert.deepEqual(upstream.calls[0]?.arguments, { id: "customer-7", pageToken: "must-not-leak" });
    const stored = store.db.prepare("SELECT arguments_blob, arguments_summary_json, result_blob FROM mcp_tool_calls WHERE id = ?")
      .get(pending.callId) as { arguments_blob: string; arguments_summary_json: string; result_blob: string };
    assert.equal(stored.arguments_blob.includes("must-not-leak"), false);
    assert.equal(stored.result_blob.includes("ok:find_customer"), false);
    assert.equal(stored.arguments_summary_json.includes("must-not-leak"), false);
    assert.equal(stored.arguments_summary_json.includes("[redacted]"), true);
  });

  it("guards removal against a concurrent rule edit without treating discovery as an edit", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const server = await gateway.createServer({ name: "Review", namespace: "review", endpoint: "https://tools.invalid" }, "default");
    const id = String(server.id);
    const revision = () => String(store.listMcpServers()[0]!.removalRevision);
    const before = revision();
    store.setMcpToolPolicy(id, "find_customer", "deny");
    assert.throws(() => gateway.deleteServer(id, "default", before), /изменились/);
    const after = revision();
    assert.notEqual(after, before);
    upstream.tools = [readTool("replacement")];
    await gateway.syncServer(id, "default");
    assert.equal(revision(), after);
    assert.throws(() => gateway.deleteServer(id, "default", before), /изменились/);
    assert.equal(gateway.deleteServer(id, "default", after), true);
  });

  it("removes unused servers and disables used ones without altering prior calls or reuse of a lease", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const input = { name: "Service", namespace: "service", endpoint: "https://mcp.invalid", defaultPolicy: "approval" as const };
    store.createProject({ id: "other", name: "Other" });
    const unused = await gateway.createServer(input, "other");
    assert.equal(gateway.deleteServer(String(unused.id), "default"), false);
    assert.equal(gateway.deleteServer(String(unused.id), "other"), true);
    assert.equal(store.getMcpServerConnection(String(unused.id), "other"), null);
    const server = await gateway.createServer(input, "default");
    const id = String(server.id);
    const { nodeId, lease } = addWorkerAndLease(store);
    const request = { nodeId, leaseId: lease.leaseId, publicName: "service__find_customer",
      clientCallId: "approval", arguments: { id: "7" } };
    const pending = await gateway.callLeaseTool(request);
    assert.equal(gateway.deleteServer(id, "other"), false);
    assert.throws(() => gateway.deleteServer(id, "default"), /активными/);
    assert.equal(store.getMcpServerConnection(id)?.enabled, true);
    await gateway.decideCall(pending.callId, "reject", "default", "operator");
    const readCall = () => store.db.prepare("SELECT * FROM mcp_tool_calls WHERE id=?").get(pending.callId);
    const before = readCall();
    assert.equal(before?.status, "rejected");
    const updated = store.updateMcpServer(id, { name: "Renamed" })!;
    assert.throws(() => gateway.deleteServer(id, "default", String(server.removalRevision)), /изменились/);
    assert.equal(store.getMcpServerConnection(id)?.enabled, true);
    const previous = store.getMcpServerConnection(id)!;
    const revision = String(updated.removalRevision);
    store.db.exec(`CREATE TRIGGER fail_retirement BEFORE INSERT ON events WHEN NEW.type='mcp.server.disabled'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    assert.throws(() => gateway.deleteServer(id, "default", revision), /audit unavailable/);
    assert.equal(store.getMcpServerConnection(id)?.enabled, true);
    store.db.exec("DROP TRIGGER fail_retirement");
    assert.equal(gateway.deleteServer(id, "default", revision, "tester"), true);
    const disabled = store.getMcpServerConnection(id)!;
    assert.equal(disabled.enabled, false);
    assert.notEqual(disabled.settingsRevision, updated.settingsRevision);
    assert.notEqual(store.listMcpServers()[0]!.removalRevision, revision);
    assert.ok(disabled.updatedAt! > previous.updatedAt!);
    assert.equal(gateway.deleteServer(id, "default"), true);
    assert.deepEqual(store.getMcpServerConnection(id), disabled);
    assert.deepEqual(readCall(), before);
    const events = store.db.prepare("SELECT data_json FROM events WHERE type='mcp.server.disabled' AND project_id='default'").all();
    assert.deepEqual(events.map(r=>JSON.parse(String(r.data_json))),[{
      projectId:"default",serverId:id,actor:"tester",enabled:false,updatedAt:disabled.updatedAt,settingsRevision:disabled.settingsRevision,
    }]);
    await assert.rejects(gateway.callLeaseTool({ ...request, clientCallId: "late" }), /не разрешён/);
    assert.equal(upstream.calls.length, 0);
    assert.equal(store.db.prepare("SELECT id FROM mcp_tool_calls WHERE server_id=?").all(id).length, 1);
  });

  it("rejects an approval without contacting the upstream", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Approval CRM",
      namespace: "approval",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      defaultPolicy: "approval",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "approval__find_customer",
      clientCallId: "reject-call",
      arguments: { id: "7" },
    });

    const rejected = await gateway.decideCall(pending.callId, "reject", "default", "operator");
    assert.equal(rejected.status, "rejected");
    assert.equal(upstream.calls.length, 0);
    assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, pending.callId)?.status, "rejected");
  });

  it("rejects both decisions after a deadline or lost lease and records expiration once", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Expiry", namespace: "expiry", endpoint: "https://mcp.test/mcp", defaultPolicy: "approval",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    for (const cause of ["deadline", "lease"]) {
      const call = await gateway.callLeaseTool({
        nodeId, leaseId: lease.leaseId, publicName: "expiry__find_customer", clientCallId: cause, arguments: { id: "1" },
      });
      assert.equal(call.status, "waiting_approval");
      assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, call.callId)?.expiresAt, call.expiresAt);
      const requested = store.db.prepare("SELECT data_json FROM events WHERE type = 'mcp.approval.requested' ORDER BY id DESC LIMIT 1").get();
      assert.equal(JSON.parse(String(requested?.data_json)).expiresAt, call.expiresAt);
      const past = new Date(Date.now() - 5_000).toISOString();
      if (cause === "deadline") store.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?").run(past, call.callId);
      else store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(past, lease.leaseId);
      for (const decision of ["approve", "reject"] as const) {
        await assert.rejects(gateway.decideCall(call.callId, decision, "default", "late"), /истёк/);
      }
      if (cause === "deadline") {
        const replay = await gateway.callLeaseTool({
          nodeId, leaseId: lease.leaseId, publicName: "expiry__find_customer", clientCallId: cause, arguments: { id: "1" },
        });
        assert.equal(replay.status, "expired");
      }
      assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, call.callId)?.status, "expired");
      for (let i = 0; i < 2; i++) assert.deepEqual(store.getOverview().approvals, []);
    }
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_call_approvals").get()?.n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'mcp.call.expired'").get()?.n, 2);
    assert.equal(upstream.calls.length, 0);
  });

  it("rolls back a final vote when audit reaches the original deadline", async context => {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({ name: "Late", namespace: "late", endpoint: "https://mcp.test/mcp",
      defaultPolicy: "approval" }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const call = await gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName: "late__find_customer", clientCallId: "deadline", arguments: { id: "1" },
    });
    const expires = Date.now() + 100;
    store.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?").run(new Date(expires).toISOString(), call.callId);
    await assert.rejects(gateway.decideCall(call.callId, "approve", "default", "a", (_, snapshot) => {
      assert.equal(snapshot.expiresAt, new Date(expires).toISOString());
      store.recordPlatformEvent("approval.decision.recorded", "synthetic", { projectId: "default" });
      context.mock.timers.tick(100);
    }), /истёк/);
    assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, call.callId)?.status, "expired");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'approval.decision.recorded'").get()?.n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_call_approvals").get()?.n, 0);
    assert.equal(upstream.calls.length, 0);
  });

  it("audits the effective policy and blocks a change of tool risk without creating a vote", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const server = await gateway.createServer({ name: "Policy", namespace: "vote", endpoint: "https://mcp.test/mcp",
      trustAnnotations: true, defaultPolicy: "approval" }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const call = await gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName: "vote__find_customer", clientCallId: "policy", arguments: { id: "1" },
    });
    assert.equal(call.requiredApprovals, 1);
    const candidate = {
      ...store.getMcpPolicySnapshot("default").document,
      name: "four-eyes",
      rules: [{ id: "review_lookup", description: "Policy test",
        match: { serverNamespaces: ["vote"], toolPatterns: ["find_*"], risks: ["read"] },
        decision: { tier: "critical", effect: "approval", approvals: 2 } }],
    };
    const preview = store.previewMcpPolicy(candidate, "default");
    const policy = store.activateMcpPolicy(candidate, preview.baseSha256, "default", { subject: "d", display: "Designer" });
    const entries: Record<string, unknown>[] = [];
    const record = (_: unknown, snapshot: Record<string, unknown>) => { entries.push(snapshot); };
    const result = await gateway.decideCall(call.callId, "approve", "default", "first", record);
    assert.equal(result.status, "waiting_approval");
    assert.equal(entries[0]?.policySha256, policy.sha256);
    assert.equal(entries[0]?.riskTier, "critical");
    assert.match(String(entries[0]?.summary), /1\/2/);
    assert.equal(entries[0]?.expiresAt, call.expiresAt);
    store.saveMcpCatalog(String(server.id), normalizeCatalogTools("vote", [{ ...readTool(), annotations: {} }]), 60_000, "private");
    const changed = await gateway.decideCall(call.callId, "approve", "default", "second", record);
    assert.equal(changed.status, "rejected");
    assert.equal(entries.length, 1);
    assert.equal(upstream.calls.length, 0);
  });

  it("rolls back failed audit writes before execution and commits only the winning decision", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Audit", namespace: "audit", endpoint: "https://mcp.test/mcp", defaultPolicy: "approval",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const call = await gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName: "audit__find_customer", clientCallId: "audit-1", arguments: { id: "1" },
    });
    for (const decision of ["approve", "reject"] as const) {
      await assert.rejects(gateway.decideCall(call.callId, decision, "default", "first", () => {
        throw new Error("Audit failed");
      }), /Audit failed/);
      assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, call.callId)?.status, "waiting_approval");
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_call_approvals").get()?.n, 0);
    }
    assert.equal(upstream.calls.length, 0);
    const audit: string[] = [];
    const results = await Promise.allSettled((["approve", "reject"] as const).map(decision =>
      gateway.decideCall(call.callId, decision, "default", decision, () => {
        assert.equal(upstream.calls.length, 0);
        audit.push(decision);
      })));
    assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected"]);
    assert.deepEqual(audit, ["approve"]);
    assert.equal(upstream.calls.length, 1);
    assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, call.callId)?.expiresAt, undefined);
  });

  it("cancels an orphaned approval and prevents any later operator execution", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Cancelable CRM",
      namespace: "cancelable",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      defaultPolicy: "approval",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "cancelable__find_customer",
      clientCallId: "cancel-call",
      arguments: { id: "7" },
    });

    const cancelled = gateway.cancelLeaseCall(nodeId, lease.leaseId, pending.callId);
    assert.equal(cancelled?.status, "expired");
    await assert.rejects(
      gateway.decideCall(pending.callId, "approve", "default", "late-operator"),
      /не найден, истёк/,
    );
    assert.equal(upstream.calls.length, 0);
  });

  it("will not complete a lease while an approved MCP call is still executing", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Running CRM",
      namespace: "running",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      defaultPolicy: "approval",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "running__find_customer",
      clientCallId: "running-call",
      arguments: { id: "7" },
    });
    const execution = store.approveMcpToolCall(pending.callId, "default", "operator", 90);
    assert.ok(execution);
    assert.throws(
      () => store.completeLease(nodeId, lease.leaseId, "premature"),
      /MCP-вызов ещё выполняется/,
    );
    store.failMcpToolCall(pending.callId, "test cleanup");
    assert.doesNotThrow(() => store.completeLease(nodeId, lease.leaseId, "safe"));
  });

  it("keeps servers project-scoped and never exposes upstream credentials in a lease", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    store.createProject({ id: "team-b", name: "Team B" });
    const credential = store.createCredential({
      name: "MCP bearer",
      type: "api_key",
      data: { apiKey: "top-secret-mcp-key" },
    });
    await gateway.createServer({
      name: "Private CRM",
      namespace: "private_crm",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      credentialId: String(credential.id),
      trustAnnotations: true,
      defaultPolicy: "auto",
    }, "default");

    assert.equal(gateway.listServers("team-b").length, 0);
    const { lease } = addWorkerAndLease(store);
    assert.equal(JSON.stringify(lease).includes("top-secret-mcp-key"), false);
    assert.equal(JSON.stringify(gateway.listServers("default")).includes("top-secret-mcp-key"), false);
    assert.throws(() => store.deleteCredential(String(credential.id)), /MCP-сервером/);
  });

  it("checks the lease again after catalog reads before contacting the upstream", async context => {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({ name: "Read", namespace: "timing", endpoint: "https://mcp.test/mcp",
      defaultPolicy: "approval" }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName: "timing__find_customer", clientCallId: "lease", arguments: { id: "1" },
    });
    upstream.beforeCall = () => {
      store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
        .run(new Date(Date.now() + 100).toISOString(), lease.leaseId);
      const list = store.listMcpServers.bind(store);
      context.mock.method(store, "listMcpServers", (project: string) => {
        context.mock.timers.tick(101);
        return list(project);
      });
    };
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, "expired");
    assert.equal(upstream.calls.length, 0);
  });

  it("does not retry an expired execution with unknown side effects", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [{ name: "update", description: "Update", inputSchema: { type: "object" } }];
    await gateway.createServer({
      name: "Unknown", namespace: "unknown", endpoint: "https://mcp.test/mcp", defaultPolicy: "approval",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName: "unknown__update", clientCallId: "timed-out", arguments: {},
    });
    upstream.beforeCall = () => {
      store.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 5_000).toISOString(), pending.callId);
    };
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, "expired");
    assert.equal(upstream.calls.length, 0);
    assert.equal(store.failLease(nodeId, lease.leaseId, "Lost execution window").retrying, false);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'mcp.call.outcome_unknown'").get()?.n, 1);
  });

  for (const scenario of ["slow audit", "retired worker"] as const) {
    it(`keeps an unknown MCP outcome after a ${scenario}`, async t => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const { store, gateway, upstream } = setup();
      upstream.tools = [{ name: "write", inputSchema: { type: "object" } }];
      await gateway.createServer({ name: "Storage", namespace: "storage", endpoint: "https://service.invalid",
        defaultPolicy: "approval" }, "default");
      const { nodeId, lease } = addWorkerAndLease(store);
      const callId = store.beginMcpToolCall({ nodeId, leaseId: lease.leaseId, publicName: "storage__write",
        clientCallId: "present", arguments: {}, approvalTtlSeconds: 180, executionTtlSeconds: 90 })!.call.callId;
      assert.ok(store.approveMcpToolCall(callId, "default", "operator", 90)?.execution);
      if (scenario === "retired worker") {
        store.db.prepare("UPDATE nodes SET labels_json = ? WHERE id = ?")
          .run(JSON.stringify({ managed: "local-launcher", pool: "gone" }), nodeId);
        assert.equal(store.cancelRun(lease.run.id, "default"), true);
        assert.equal(store.deleteWorkerPoolNodes("gone"), 1);
      } else {
        const { DatabaseSync } = await import("node:sqlite");
        assert.ok(store.db instanceof DatabaseSync);
        store.db.function("advance_mcp_time", () => {
          t.mock.timers.tick(90_000);
          return 1;
        });
        store.db.exec(`CREATE TRIGGER slow_audit AFTER INSERT ON events WHEN NEW.type = 'mcp.call.completed'
          BEGIN SELECT advance_mcp_time(); END`);
      }
      assert.throws(() => store.completeMcpToolCall(callId, { content: [] }), /Активный/);
      const row = store.db.prepare("SELECT status, result_blob FROM mcp_tool_calls WHERE id = ?").get(callId)!;
      assert.equal(row.status, "expired");
      assert.equal(row.result_blob, null);
      const audit = store.db.prepare("SELECT type, node_id FROM events WHERE run_id = ? AND type IN ('mcp.call.outcome_unknown', 'mcp.call.completed')")
        .all(lease.run.id);
      assert.equal(audit.length, 1);
      assert.equal(audit[0]!.type, "mcp.call.outcome_unknown");
      assert.equal(audit[0]!.node_id, scenario === "retired worker" ? null : nodeId);
    });
  }

  for (const field of ["execution", "lease", "invalid", "reassigned"] as const) {
    for (const reply of ["completed", "failed"] as const) {
      it(`expires a late MCP ${reply} reply without a worker poll (${field})`, async () => {
        const { store, upstream, gateway } = setup();
        upstream.tools = [{ name: "save", inputSchema: { type: "object" } }];
        await gateway.createServer({ name: "Remote", namespace: "remote", endpoint: "https://test.invalid",
          defaultPolicy: "approval" }, "default");
        const { nodeId, lease } = addWorkerAndLease(store);
        const pending = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "remote__save",
          clientCallId: "late", arguments: {} });
        const getCall = store.getMcpToolCallForLease.bind(store);
        let stateBeforeRead: unknown;
        store.getMcpToolCallForLease = (...args) => {
          stateBeforeRead ??= store.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(pending.callId)?.status;
          return getCall(...args);
        };
        const send = upstream.callTool.bind(upstream);
        upstream.callTool = async (...args) => {
          const result = await send(...args);
          const deadline = new Date(Date.now() - 100).toISOString();
          if (field === "lease") {
            store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(deadline, lease.leaseId);
          } else if (field === "reassigned") {
            store.db.prepare("UPDATE stages SET lease_id = ? WHERE lease_id = ?").run("reassigned-" + lease.leaseId, lease.leaseId);
          } else {
            store.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?")
              .run(field === "invalid" ? "unknown" : deadline, pending.callId);
          }
          if (reply === "failed") throw new Error("late upstream details");
          return result;
        };
        const result = await gateway.decideCall(pending.callId, "approve", "default", "reviewer");
        assert.equal(stateBeforeRead, "expired");
        assert.equal(result.status, "expired");
        assert.equal(result.result, undefined);
        assert.equal(upstream.calls.length, 1);
        const row = store.db.prepare("SELECT status, result_blob, result_sha256, result_bytes FROM mcp_tool_calls WHERE id=?")
          .get(pending.callId)!;
        assert.equal(row.status, "expired");
        assert.equal(row.result_blob, null);
        assert.equal(row.result_sha256, null);
        assert.equal(row.result_bytes, null);
        assert.throws(() => store.completeMcpToolCall(pending.callId, { text: "late retry" }), /Активный/);
        store.failMcpToolCall(pending.callId, "late retry");
        assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, pending.callId)?.status, "expired");
        const events = store.listEvents().filter(e => e.data?.callId === pending.callId);
        assert.equal(events.filter(e => e.type === "mcp.call.outcome_unknown").length, 1);
        assert.ok(!events.some(e => e.type === "mcp.call.completed" || e.type === "mcp.call.failed"));
        assert.doesNotMatch(JSON.stringify([result, events]), /late upstream details|ok:save|late retry/);
        assert.equal(store.listRunMcpActions(lease.run.id, "default")!.actions[0]!.outcome, "unknown");
        if (field === "execution") assert.equal(store.failLease(nodeId, lease.leaseId, "lost response").retrying, false);
      });
    }
  }

  it("shows possible MCP writes per run without exposing arguments, results or other projects", async () => {
    const {store, upstream, gateway} = setup();
    upstream.tools = [readTool("read"), {name: "send", description: "Write", inputSchema: {type: "object", properties: {}}}];
    await gateway.createServer({name: "Send", namespace: "crm", endpoint: "https://mcp.example/mcp",
      defaultPolicy: "auto", trustAnnotations: true}, "default");
    const {nodeId, lease} = addWorkerAndLease(store);
    const runId = lease.run.id;
    const start = (id: string, tool = "send") => store.beginMcpToolCall({nodeId, leaseId: lease.leaseId, publicName: "crm__" + tool,
      clientCallId: id, arguments: {note: "sensitive-argument"}, approvalTtlSeconds: 180, executionTtlSeconds: 90})!.call.callId;
    const list = () => store.listRunMcpActions(runId, "default")!;
    const record = (key: string) => store.reconcileMcpCall(key, "default", {subject: "op", display: "OP"},
      {runId, outcome: "not_applied", evidence: "system_owner"});
    const waiting = start("waiting");
    const denied = start("denied");
    store.rejectMcpToolCall(denied, "default", "operator");
    const read = start("read", "read");
    store.completeMcpToolCall(read, {text: "sensitive-read"});
    assert.deepEqual(list(), {actions: [], nextBefore: null});
    const launch = (id: string) => {
      const key = start(id);
      assert.ok(store.approveMcpToolCall(key, "default", "operator", 90)?.execution);
      return key;
    };
    const sent = launch("sent");
    assert.equal(list().actions[0]!.outcome, "executing");
    store.completeMcpToolCall(sent, {text: "sensitive-result"});
    const lost = launch("lost");
    store.failMcpToolCall(lost, "sensitive-error");
    const expired = launch("expired");
    const blocked = launch("blocked");
    store.db.prepare("UPDATE mcp_tool_calls SET status = 'expired' WHERE id IN (?, ?)").run(waiting, expired);
    store.db.prepare("UPDATE mcp_tool_calls SET status = 'rejected' WHERE id = ?").run(blocked);
    assert.throws(() => record(sent), /после окончания/);
    const result = list();
    assert.deepEqual(Object.fromEntries(result.actions.map(entry => [entry.callId, entry.outcome])),
      {[sent]: "response_received", [lost]: "unknown", [expired]: "unknown"});
    assert.equal(result.actions[0]!.stageId, lease.stage.id);
    assert.equal(result.actions[0]!.publicName, "crm__send");
    assert.ok(result.actions.every(item => !("sandboxCleanup" in item)));
    assert.ok(result.actions.every(item => item.startedAt));
    assert.doesNotMatch(JSON.stringify(result), /sensitive|mcp.example|argument|operator|result|error/);
    store.createProject({id: "team-b", name: "Team B"});
    assert.equal(store.listRunMcpActions(runId, "team-b"), null);
    const other = store.createRun({name: "Separate", input: "Test", agentIds: ["collector"], approvalRequired: false});
    assert.deepEqual(store.listRunMcpActions(other.id, "default"), {actions: [], nextBefore: null});
    assert.equal(store.listRunMcpActions(other.id, "default", lost), null);
    const ids = [sent, lost, expired];
    for (let i=0; i<21; i++) {
      const id = launch("more" + i);
      store.failMcpToolCall(id, "Timeout");
      ids.push(id);
    }
    const late = start("delayed");
    store.db.prepare("UPDATE mcp_tool_calls SET created_at = ? WHERE id = ?").run("2025-01-01T00:00:00.000Z", late);
    store.db.prepare("UPDATE mcp_tool_calls SET started_at = ? WHERE run_id = ? AND started_at IS NOT NULL")
      .run("2026-01-02T00:00:00.000Z", runId);
    assert.ok(store.approveMcpToolCall(late, "default", "operator", 90)?.execution);
    store.db.prepare("UPDATE mcp_tool_calls SET started_at = ? WHERE id = ?").run("2026-01-02T00:00:01.000Z", late);
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT id, stage_id, public_name, status, started_at
      FROM mcp_tool_calls WHERE project_id = ? AND run_id = ? AND risk <> 'read' AND started_at IS NOT NULL
      AND status IN ('executing', 'completed', 'failed', 'expired') AND (started_at, id) < (?, ?)
      ORDER BY started_at DESC, id DESC LIMIT 21`).all("default", runId, "2027-01-01", sent);
    assert.match(JSON.stringify(plan), /idx_mcp_actions_run/);
    assert.doesNotMatch(JSON.stringify(plan), /TEMP B-TREE/);
    const page = list();
    assert.equal(page.actions.length, 20);
    assert.equal(page.nextBefore, page.actions.at(-1)!.callId);
    const rest = store.listRunMcpActions(runId, "default", page.nextBefore!)!;
    assert.equal(rest.nextBefore, null);
    assert.deepEqual([...page.actions, ...rest.actions].map(item => item.callId), [late, ...ids.sort().reverse()]);
    store.cancelRun(runId);
    for (const key of [late, waiting, denied, blocked, read]) assert.throws(() => record(key), /после окончания/);
    for (const key of [sent, lost, expired]) assert.equal(record(key)?.outcome, "not_applied");
    assert.equal(store.listEvents().filter(e => e.type === "mcp.call.reconciled").length, 3);
  });

  it("never reissues a write to an agent replay after a timeout, including a comparison and replay of the replay", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool("status"), {name: "send", description: "Write", inputSchema: {type: "object", properties: {}}}];
    await gateway.createServer({
      name: "Sender", namespace: "sender", endpoint: "https://mcp.example/mcp", defaultPolicy: "auto", trustAnnotations: true,
    }, "default");
    const call = upstream.callTool.bind(upstream);
    upstream.callTool = async (...args) => {
      const result = await call(...args);
      if (args[1].name === "send") throw new Error("Response timed out after delivery");
      return result;
    };
    const {nodeId, lease} = addWorkerAndLease(store);
    const send = (id: string) => gateway.callLeaseTool({nodeId, leaseId: id, publicName: "sender__send", clientCallId: "send", arguments: {}});
    const attempted = await send(lease.leaseId);
    assert.equal(attempted.status, "waiting_approval");
    assert.equal((await gateway.decideCall(attempted.callId, "approve", "default", "operator")).status, "failed");
    assert.equal(store.failLease(nodeId, lease.leaseId, "Timeout after sending").retrying, false);
    const history = store.listRunMcpActions(lease.run.id, "default")!;
    assert.deepEqual(history.actions.map(item => [item.callId, item.outcome]), [[attempted.callId, "unknown"]]);
    const observation = {runId: lease.run.id, outcome: "applied", evidence: "target_log"};
    const actor = {subject: "operator-17", display: "Д".repeat(199) + "🎨"};
    const confirm = (input: unknown, current = actor, project = "default") =>
      store.reconcileMcpCall(attempted.callId, project, current, input);
    assert.equal(confirm(observation, actor, "other-team"), null);
    for (const invalid of [null, [], {}, {...observation, runId: "x"}, {...observation, reason: "private"},
      {...observation, evidence: "missing"}, {...observation, outcome: "guess"}]) {
      assert.throws(() => confirm(invalid), /сверки|Укажите запуск/);
    }
    for (const bad of ["", "\u0000", "\ud801", "\n"]) {
      assert.throws(() => confirm(observation, {...actor, subject: bad}), /учётную запись/);
      assert.throws(() => confirm(observation, {...actor, display: bad}), /учётную запись/);
    }
    const verified = confirm(observation, {...actor, display: " ".repeat(200) + actor.display + " extra"})!;
    assert.equal(verified.actor, actor.display);
    assert.equal(verified.evidence, "target_log");
    assert.equal(verified.outcome, "applied");
    assert.deepEqual(confirm(observation, {...actor, display: "Новое имя"}), verified);
    assert.throws(() => confirm({...observation, outcome: "not_applied"}), /уже сохранён/);
    assert.throws(() => confirm({...observation, evidence: "system_owner"}), /уже сохранён/);
    assert.throws(() => confirm(observation, {...actor, subject: "someone-else"}), /уже сохранён/);
    const action = store.listRunMcpActions(lease.run.id, "default")!.actions[0]!;
    assert.equal(action.outcome, "unknown");
    assert.deepEqual(action.receipt, verified);
    const evidence = store.listEvents().filter(event => event.type === "mcp.call.reconciled");
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]?.runId, lease.run.id);
    assert.equal(evidence[0]?.stageId, lease.stage.id);
    assert.equal(evidence[0]?.data?.actorSubject, actor.subject);
    assert.equal(evidence[0]?.data?.callId, attempted.callId);
    assert.doesNotMatch(JSON.stringify(evidence), /timed out|mcp.example|arguments/);
    assert.equal(store.getRun(lease.run.id)?.status, "failed");
    const batch = store.replayRun(lease.run.id, {variants: [{name: "A"}, {name: "B"}]})!;
    const checkReplay = async () => {
      const retry = store.leaseNext(nodeId, "test", true)!;
      assert.ok(retry);
      assert.deepEqual(retry.mcpTools.map(t => t.publicName), ["sender__status"]);
      assert.equal(store.resolveMcpLeaseTool(nodeId, retry.leaseId, "sender__send"), null);
      await assert.rejects(send(retry.leaseId), /не разрешён/);
      const read = await gateway.callLeaseTool({
        nodeId, leaseId: retry.leaseId, publicName: "sender__status", clientCallId: "read", arguments: {},
      });
      assert.equal(read.status, "completed");
      store.completeLease(nodeId, retry.leaseId, "Read only");
      return retry.run.id;
    };
    const a = await checkReplay(), b = await checkReplay();
    assert.deepEqual([a, b].sort(), batch.runs.map(r => r.id).sort());
    const next = store.replayRun(a, {variants: [{name: "C"}]})!;
    const c = await checkReplay();
    assert.equal(c, next.runs[0]!.id);
    assert.equal(store.getRun(a)?.replayOfRunId, lease.run.id);
    assert.equal(store.getRun(c)?.replayOfRunId, a);
    const audit = store.listEvents().filter(event => event.type === "run.replayed");
    assert.deepEqual(audit.map(event => event.runId).sort(), [a, b, c].sort());
    for (const event of audit) {
      assert.equal(event.data?.sourceRunId, event.runId === c ? a : lease.run.id);
      assert.equal(event.data?.mcpAccess, "read_only");
    }
    assert.equal(upstream.calls.filter(item => item.tool === "send").length, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_calls WHERE risk <> 'read'").get()?.n, 1);
  });

  it("revokes old replay grants at admission and before an outstanding approval", async () => {
    const {store, upstream, gateway} = setup();
    upstream.tools = [
      {name: "write", inputSchema: {type: "object"}, annotations: {idempotentHint: true}},
      {name: "remove", inputSchema: {type: "object"}, annotations: {destructiveHint: true, readOnlyHint: true}},
      {name: "unknown", inputSchema: {type: "object"}},
    ];
    await gateway.createServer({name: "Former", namespace: "old", endpoint: "https://mcp.example/mcp",
      defaultPolicy: "auto", trustAnnotations: true}, "default");
    const source = store.createRun({name: "Original", agentIds: ["collector"], input: "Task", approvalRequired: false});
    store.cancelRun(source.id);
    const {nodeId, lease} = addWorkerAndLease(store);
    const tools = lease.mcpTools.map(tool => tool.publicName);
    assert.deepEqual(tools.sort(), ["old__remove", "old__unknown", "old__write"]);
    const start = (publicName: string) => gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName, clientCallId: publicName, arguments: {},
    });
    const pending = await start("old__write");
    assert.equal(pending.status, "waiting_approval");
    // Model an in-flight replay issued before the read-only rule.
    store.db.prepare("UPDATE runs SET replay_of_run_id = ? WHERE id = ?").run(source.id, lease.run.id);
    for (const tool of tools) {
      assert.equal(store.resolveMcpLeaseTool(nodeId, lease.leaseId, tool), null);
      await assert.rejects(start(tool), /не разрешён/);
    }
    const decided = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(decided.status, "rejected");
    assert.match(decided.error!, /повторе доступны только инструменты MCP для чтения/);
    const events = store.listEvents().filter(event => event.data?.callId === pending.callId);
    assert.equal(events.filter(event => event.type === "mcp.call.replay_blocked").length, 1);
    assert.ok(!events.some(event => event.type === "mcp.call.profile_changed"));
    assert.equal(upstream.calls.length, 0);
  });

  it("blocks a write from an old replay lease at final admission without recording a profile change", async () => {
    const {store, upstream, gateway} = setup();
    upstream.tools = [{name: "write", inputSchema: {type: "object"}, annotations: {idempotentHint: true}}];
    await gateway.createServer({name: "Former", namespace: "old", endpoint: "https://mcp.example/mcp",
      defaultPolicy: "auto", trustAnnotations: true}, "default");
    const source = store.createRun({name: "Original", agentIds: ["collector"], input: "Task", approvalRequired: false});
    store.cancelRun(source.id);
    const {nodeId, lease} = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId, leaseId: lease.leaseId, publicName: "old__write", clientCallId: "old", arguments: {},
    });
    // The earlier admission succeeded on the previous version.
    upstream.beforeCall = () => {
      store.db.prepare("UPDATE runs SET replay_of_run_id = ? WHERE id = ?").run(source.id, lease.run.id);
    };
    const decided = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.notEqual(decided.status, "completed");
    assert.equal(upstream.calls.length, 0);
    const blocked = store.listEvents().find(e => e.type === "mcp.call.execution_blocked" && e.data?.callId === pending.callId);
    assert.match(String(blocked?.data?.reason), /повторе доступны только инструменты MCP для чтения/);
  });

  for (const transport of ["wasi", "container"] as const) {
    for (const stop of [false, true]) for (const when of ["before", "submitted", "log", "cleanup"] as const) {
      it(`tracks uncertain ${transport} writes only after submission (${stop ? "shutdown" : "revocation"} point: ${when})`, async () => {
        const { store } = setup();
        const tool = { name: "persist", inputSchema: { type: "object" }, annotations: { idempotentHint: true } };
        const sandbox = { tool, ...(transport === "container" ? {
          image: "example.invalid/app@sha256:" + "a".repeat(64), command: ["/opt/tool"],
        } : { moduleBase64: "AGFzbQEAAAA=" }) };
        const id = String(store.createMcpServer({ name: "Local", namespace: "local", transport, sandbox, defaultPolicy: "approval" }).id);
        const requests: string[] = [];
        const revoke = (): void => {
          if (stop) void gateway.shutdown();
          else store.updateMcpServer(id, { enabled: false });
        };
        const api: KubernetesTransport = {
          async request<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
            requests.push(method + " " + path);
            if (method === "POST" && path.endsWith("/networkpolicies") && when === "before") revoke();
            if (method === "POST" && path.endsWith("/jobs") && when === "submitted") revoke();
            if (method === "POST") return { metadata: { ...(body?.metadata as object), uid: path.split("/").at(-1) } } as T;
            if (method === "GET" && path.includes("/jobs/")) {
              const name = path.split("/").at(-1);
              if (requests.some(r => r.startsWith("DELETE"))) {
                throw new KubernetesApiError(404, { kind: "Status", code: 404, reason: "NotFound", details: { group: "batch", kind: "jobs", name } });
              }
              return { metadata: { name, namespace: "isolated", uid: "jobs" }, status: { succeeded: 1, conditions: [{ type: "Complete", status: "True" }] } } as T;
            }
            if (method === "GET" && path.includes("/pods?")) {
              const job = requests.find(r => r.startsWith("GET") && r.includes("/jobs/"))?.split("/").at(-1);
              return { kind: "PodList", metadata: { resourceVersion: "3" }, items: requests.some(r => r.startsWith("DELETE"))
                ? [] : [{ metadata: { name: "task", uid: "task-uid", namespace: "isolated",
                  ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", controller: true, name: job, uid: "jobs" }] },
                  status: { phase: "Succeeded", containerStatuses: [{ name: "tool", restartCount: 0, state: { terminated: { exitCode: 0 } } }] } }] } as T;
            }
            if (method === "GET" && path.includes("/log?")) {
              if (when === "log") revoke();
              return { content: [{ type: "text", text: "private late reply" }] } as T;
            }
            if (method === "DELETE" && path.includes("/secrets/") && when === "cleanup") {
              revoke();
              throw new Error("private cleanup failure");
            }
            return {} as T;
          },
        };
        const executor = new KubernetesSandboxExecutor({ enabled: true, namespace: "isolated", wasiImage: "test",
          runtimeClass: "gvisor", networkPolicyEnforced: true }, api, async () => undefined);
        const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
        const gateway = new McpGateway(store, telemetry, {
          enabled: true, requestTimeoutSeconds: 10, maxResponseBytes: 100000, approvalTtlSeconds: 300,
        }, undefined, executor);
        const { nodeId, lease } = addWorkerAndLease(store);
        const request = { nodeId, leaseId: lease.leaseId, publicName: "local__persist", clientCallId: "one", arguments: {} };
        const pending = await gateway.callLeaseTool(request);
        assert.equal(pending.status, "waiting_approval");
        const result = await gateway.decideCall(pending.callId, "approve", "default", "reviewer");
        if (stop) {
          await gateway.shutdown();
          assert.equal(gateway.sandboxSnapshot()?.available, false);
          assert.match(result.error ?? "", when === "before" ? /до отправки/ : /неизвестен/);
        }
        const sent = when !== "before";
        assert.equal(requests.filter(r => r.startsWith("POST") && r.endsWith("/jobs")).length, sent ? 1 : 0);
        assert.equal(requests.filter(r => r.startsWith("DELETE")).length, sent ? 3 : 2);
        assert.equal(result.status, sent ? "failed" : "rejected");
        assert.equal(store.getMcpToolCallForLease(nodeId, lease.leaseId, pending.callId)?.status, result.status);
        assert.equal(store.db.prepare("SELECT result_blob FROM mcp_tool_calls WHERE id = ?").get(pending.callId)!.result_blob, null);
        const events = store.listEvents().filter(e => e.data?.callId === pending.callId);
        assert.doesNotMatch(JSON.stringify([result, events]), /private late reply|private cleanup failure/);
        const reports = events.filter(e => e.type === "mcp.sandbox.cleanup");
        assert.equal(reports.length, 1);
        const report = reports[0]!;
        assert.equal(report.runId, lease.run.id);
        assert.equal(report.level, when === "cleanup" ? "warn" : "info");
        assert.equal(report.data?.transport, transport);
        assert.equal(report.data?.job, sent ? "stopped" : "not_submitted");
        assert.equal(report.data?.secret, when === "cleanup" ? "unconfirmed" : "delete_requested");
        assert.equal(report.data?.networkPolicy, "delete_requested");
        assert.equal(report.data?.status, when === "cleanup" ? "review" : "requested");
        assert.equal(events.filter(e => e.type === "mcp.call.failed").length, sent ? 1 : 0);
        assert.equal(events.filter(e => e.type === "mcp.call.execution_blocked").length, sent ? 0 : 1);
        const actions = store.listRunMcpActions(lease.run.id, "default")!.actions;
        assert.deepEqual(actions.map(action => [action.callId, action.outcome]), sent ? [[pending.callId, "unknown"]] : []);
        if (sent) {
          assert.match(result.error ?? "", /неизвестен/);
          assert.equal(store.failLease(nodeId, lease.leaseId, "worker stopped").retrying, false);
        }
      });
    }
  }

  for (const mode of ["legacy", "regress", "before", "after"] as const) {
    it(`preserves the dispatch boundary for isolated execution checks (${mode})`, async () => {
      const { store } = setup();
      const id = String(store.createMcpServer({
        name: "Local", namespace: "local", transport: "wasi", defaultPolicy: "approval",
        sandbox: { moduleBase64: "AGFzbQEAAAA=", tool: { name: "store", inputSchema: { type: "object" } } },
      }).id);
      let rejectedDuringRequest = false;
      let diagnosis: string | null = null;
      const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
      telemetry.withMcpRequest = async (_input, execute) => {
        try { return await execute(); }
        catch (error) {
          rejectedDuringRequest = true;
          diagnosis = error instanceof Error ? error.message : null;
          throw error;
        }
      };
      const sandbox: SandboxExecutor = {
        snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "test",
          wasiImage: "fixture", runtimeClass: "gvisor", networkPolicyEnforced: true }),
        async execute(input) {
          if (mode === "regress") input.assertAllowed("submitted");
          if (mode === "legacy" || mode === "regress") {
            store.updateMcpServer(id, { enabled: false });
            if (mode === "legacy") input.assertAllowed();
            else input.assertAllowed("before-submit");
          } else {
            store.setRunIdentityGuard({
              bindRun() {}, runAudit() { return undefined; },
              assertRunAllowed() { throw new AuthenticationError(403, "private identity details"); },
            });
            if (mode === "before") input.assertAllowed("before-submit");
          }
          return { content: [{ type: "text", text: "late reply" }] };
        },
      };
      const gateway = new McpGateway(store, telemetry, {
        enabled: true, requestTimeoutSeconds: 10, maxResponseBytes: 100000, approvalTtlSeconds: 300,
      }, undefined, sandbox);
      const { nodeId, lease } = addWorkerAndLease(store);
      const pending = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "local__store",
        clientCallId: "guard", arguments: {} });
      const result = await gateway.decideCall(pending.callId, "approve", "default", "reviewer");
      store.setRunIdentityGuard(undefined);
      assert.equal(rejectedDuringRequest, true);
      assert.match(diagnosis ?? "", mode === "before" ? /до отправки задания/ : /неизвестен/);
      assert.equal(result.status, mode === "before" ? "rejected" : "failed");
      assert.doesNotMatch(JSON.stringify([result, store.listEvents()]), /private identity details|late reply/);
      const actions = store.listRunMcpActions(lease.run.id, "default")!.actions;
      assert.deepEqual(actions.map(a => a.outcome), mode === "before" ? [] : ["unknown"]);
    });
  }

  it("disables stage retry after a non-read MCP call with an uncertain side effect", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [{
      name: "send_message",
      description: "Send message",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    }];
    const server = await gateway.createServer({
      name: "Messenger",
      namespace: "msg",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      defaultPolicy: "deny",
    }, "default");
    gateway.setToolPolicy(String(server.id), "send_message", "allow", "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "msg__send_message",
      clientCallId: "write-call",
      arguments: { text: "hello" },
    });
    assert.equal(pending.status, "waiting_approval");
    const called = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(called.status, "completed");

    const failed = store.failLease(nodeId, lease.leaseId, "model failed after tool call");
    assert.equal(failed.retrying, false);
    assert.equal(store.getRun(lease.run.id)?.status, "failed");
  });

  it("requires two distinct identities for destructive side effects and stores a redacted preview diff", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [{
      name: "delete_customer",
      description: "Delete customer",
      inputSchema: { type: "object", properties: {} },
      annotations: { destructiveHint: true },
    }];
    await gateway.createServer({
      name: "Critical CRM",
      namespace: "critical",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      trustAnnotations: true,
      defaultPolicy: "auto",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "critical__delete_customer",
      clientCallId: "critical-call",
      arguments: {
        before: { status: "active", pageToken: "before-secret" },
        after: { status: "deleted", pageToken: "after-secret" },
      },
    });
    assert.equal(pending.status, "waiting_approval");
    assert.equal(pending.requiredApprovals, 2);

    const first = await gateway.decideCall(pending.callId, "approve", "default", {
      subject: "oidc-subject-a",
      display: "operator-a",
    });
    assert.equal(first.status, "waiting_approval");
    assert.equal(first.approvalCount, 1);
    assert.equal(first.expiresAt, pending.expiresAt);
    await assert.rejects(gateway.decideCall(pending.callId, "reject", "default", {
      subject: "oidc-subject-a", display: "renamed-operator",
    }), /нужен другой approver/);
    assert.equal(upstream.calls.length, 0);
    await assert.rejects(
      gateway.decideCall(pending.callId, "approve", "default", {
        subject: "oidc-subject-a",
        display: "operator-a-renamed",
      }),
      /нужен другой approver/,
    );

    const completed = await gateway.decideCall(pending.callId, "approve", "default", {
      subject: "oidc-subject-b",
      display: "operator-b",
    });
    assert.equal(completed.status, "completed");
    assert.equal(upstream.calls.length, 1);
    const recent = store.listRecentMcpToolCalls("default");
    const call = recent.find((item) => item.callId === pending.callId)!;
    assert.equal(call.riskTier, "critical");
    assert.equal(call.requiredApprovals, 2);
    assert.deepEqual(call.approvers, ["operator-a", "operator-b"]);
    assert.equal(JSON.stringify(call.previewDiff).includes("secret"), false);
    assert.match(JSON.stringify(call.previewDiff), /replace/);
  });

  it("previews and activates immutable project policy versions with optimistic concurrency", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Policy CRM",
      namespace: "policycrm",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      trustAnnotations: true,
      defaultPolicy: "auto",
    }, "default");
    const current = store.getMcpPolicySnapshot("default");
    const candidate = {
      ...current.document,
      name: "deny-customer-lookup",
      rules: [{
        id: "deny_customer_lookup",
        description: "Policy test",
        match: { serverNamespaces: ["policycrm"], toolPatterns: ["find_*"] , risks: ["read"] },
        decision: { tier: "high", effect: "deny", approvals: 0 },
      }],
    };
    const preview = store.previewMcpPolicy(candidate, "default");
    assert.equal(preview.changed, true);
    assert.equal(preview.summary.toolsChanged, 1);
    assert.equal(preview.summary.newlyDenied, 1);
    assert.throws(() => store.activateMcpPolicy(candidate, "stale", "default", {
      subject: "designer-subject",
      display: "designer",
    }), /preview повторно/);
    const activated = store.activateMcpPolicy(candidate, preview.baseSha256, "default", {
      subject: "designer-subject",
      display: "designer",
    });
    assert.equal(activated.version, 1);
    assert.equal(activated.sha256, preview.candidateSha256);
    const server = gateway.listServers("default")[0] as { tools: Array<{ policy: string; policyVersion: number }> };
    assert.equal(server.tools[0]?.policy, "deny");
    assert.equal(server.tools[0]?.policyVersion, 1);
  });

  it("keeps MCP emergency deny available after a managed worker disappears", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const project = "default";
    store.updateScheduler("parallel", 2);
    await gateway.createServer({ name: "Retired", namespace: "retired", endpoint: "https://retired.invalid/mcp",
      defaultPolicy: "approval" }, project);
    const { nodeId, lease } = addWorkerAndLease(store);
    const call = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName: "retired__find_customer",
      clientCallId: "pending", arguments: { id: "7" } });
    const agent = store.createAgent({ name: "Other", role: "Test", systemPrompt: "Fixture", model: "other-model" });
    const worker = store.registerNode({ name: "other", enrollmentToken: "unused", platform: "test", models: ["other-model"] });
    store.createRun({ name: "Other", input: "Synthetic", approvalRequired: false, agentIds: [String(agent.id)] });
    const other = store.leaseNext(worker.id);
    assert.ok(other);
    const active = await gateway.callLeaseTool({ nodeId: worker.id, leaseId: other.leaseId,
      publicName: "retired__find_customer", clientCallId: "active", arguments: { id: "9" } });
    assert.equal(active.status, "waiting_approval");
    store.db.prepare("UPDATE nodes SET labels_json = ? WHERE id = ?")
      .run(JSON.stringify({ managed: "local-launcher", pool: project }), nodeId);
    store.db.prepare("UPDATE stages SET lease_expires_at = ?, max_attempts = 3 WHERE lease_id = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), lease.leaseId);
    assert.equal(store.markWorkerPoolOffline(project), 1);
    // A scheduler poll releases the expired lease before the next MCP maintenance pass.
    assert.equal(store.leaseNext(nodeId), null);
    assert.equal(store.db.prepare("SELECT status FROM stages WHERE id = ?").get(lease.stage.id)?.status, "queued");
    assert.equal(store.deleteWorkerPoolNodes(project), 1);
    const status = () => store.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(call.callId)?.status;
    assert.equal(status(), "waiting_approval");
    const state = store.setMcpEmergencyDeny(true, project, { subject: "admin", display: "Administrator" });
    assert.equal(state.enabled, true);
    assert.equal(state.pendingCallsDenied, 2);
    assert.equal(status(), "rejected");
    assert.equal(store.db.prepare("SELECT node_id FROM mcp_tool_calls WHERE id = ?").get(call.callId)?.node_id, nodeId);
    assert.equal(gateway.getLeaseCall(worker.id, other.leaseId, active.callId)?.status, "rejected");
    const otherEvent = store.db.prepare("SELECT node_id FROM events WHERE run_id = ? AND type = 'mcp.call.emergency_denied'")
      .get(other.run.id);
    assert.equal(otherEvent?.node_id, worker.id);
    const events = store.db.prepare(`SELECT node_id, stage_id, data_json FROM events
      WHERE project_id = ? AND run_id = ? AND type = 'mcp.call.emergency_denied'`).all(project, lease.run.id);
    assert.deepEqual(events.map(row => [row.node_id, row.stage_id, JSON.parse(String(row.data_json)).callId]),
      [[null, lease.stage.id, call.callId]]);
  });

  it("binds an MCP release to one emergency command even for identical reasons and timestamps", t => {
    const { store } = setup();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const actor = { subject: "admin", display: "Administrator" };
    const initial = store.getMcpEmergencyDenyState();
    assert.ok(initial.revision);
    assert.match(initial.revision, /^[a-f0-9]{64}$/);
    const one = store.setMcpEmergencyDeny(true, "Pause", actor, initial.revision);
    assert.ok(one.revision);
    const off = store.setMcpEmergencyDeny(false, "Ready", actor, one.revision);
    assert.ok(off.revision);
    const two = store.setMcpEmergencyDeny(true, "Pause", actor, off.revision);
    assert.ok(two.revision);
    assert.notEqual(one.revision, two.revision);
    assert.deepEqual({ ...one, revision: two.revision }, two);
    const events = () => store.db.prepare("SELECT id FROM events WHERE type LIKE 'mcp.emergency_deny.%' ORDER BY id").all();
    const before = events();
    assert.equal(before.length, 3);
    const stale = one.revision, initialVersion = initial.revision;
    assert.throws(() => store.setMcpEmergencyDeny(false, "Ready", actor, stale), /Запрет MCP изменился/);
    assert.throws(() => store.setMcpEmergencyDeny(true, "Pause", actor, initialVersion), /Запрет MCP изменился/);
    assert.deepEqual(events(), before);
    assert.deepEqual(store.getMcpEmergencyDenyState(), two);
    assert.equal(store.setMcpEmergencyDeny(false, "Ready", actor, two.revision).enabled, false);
    assert.equal(events().length, 4);
  });

  it("central emergency deny rejects pending and stale-lease calls without contacting upstream", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Emergency CRM",
      namespace: "emergency",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      defaultPolicy: "approval",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "emergency__find_customer",
      clientCallId: "pending-before-kill",
      arguments: { id: "7" },
    });
    assert.equal(pending.status, "waiting_approval");
    const state = store.setMcpEmergencyDeny(true, "credential compromise", {
      subject: "admin-subject",
      display: "admin",
    });
    assert.equal(state.enabled, true);
    assert.equal(state.pendingCallsDenied, 1);
    assert.equal(gateway.getLeaseCall(nodeId, lease.leaseId, pending.callId)?.status, "rejected");

    const blocked = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "emergency__find_customer",
      clientCallId: "stale-lease-after-kill",
      arguments: { id: "8" },
    });
    assert.equal(blocked.status, "rejected");
    assert.match(blocked.error ?? "", /emergency-deny/);
    assert.equal(upstream.calls.length, 0);
  });

  it("rechecks emergency deny in the final preflight immediately before the upstream tool call", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    await gateway.createServer({
      name: "Preflight CRM",
      namespace: "preflight",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      trustAnnotations: true,
      defaultPolicy: "auto",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    upstream.beforeCall = () => {
      store.setMcpEmergencyDeny(true, "race before tools/call", {
        subject: "admin-subject",
        display: "admin",
      });
    };
    const blocked = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "preflight__find_customer",
      clientCallId: "preflight-kill",
      arguments: { id: "9" },
    });
    assert.equal(blocked.status, "rejected");
    assert.match(blocked.error ?? "", /emergency-deny/);
    assert.equal(upstream.calls.length, 0);
  });

  it("enforces MCP credential scopes at binding and before an upstream call", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool(), {
      name: "delete_customer",
      inputSchema: { type: "object", properties: {} },
      annotations: { destructiveHint: true },
    }];
    const credential = store.createCredential({
      name: "Scoped CRM token",
      type: "api_key",
      data: { apiKey: "scoped-secret" },
      scope: {
        kind: "mcp",
        serverNamespaces: ["scopedcrm"],
        toolPatterns: ["find_*"],
        risks: ["read"],
        allowCatalog: true,
        expiresAt: null,
      },
    });
    await assert.rejects(gateway.createServer({
      name: "Wrong namespace",
      namespace: "wrong",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      credentialId: String(credential.id),
    }, "default"), /Scope credentials не разрешает/);
    await gateway.createServer({
      name: "Scoped CRM",
      namespace: "scopedcrm",
      endpoint: "http://mcp.internal/mcp",
      allowInsecureHttp: true,
      credentialId: String(credential.id),
      trustAnnotations: true,
      defaultPolicy: "auto",
    }, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    const allowed = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "scopedcrm__find_customer",
      clientCallId: "scoped-read",
      arguments: { id: "1" },
    });
    assert.equal(allowed.status, "completed");
    assert.equal(upstream.calls.length, 1);

    const server = gateway.listServers("default")[0]!;
    gateway.setToolPolicy(String(server.id), "delete_customer", "allow", "default");
    const tools = gateway.listServers("default")[0]!.tools as { name: string; policy: string; requiredApprovals: number }[];
    const denied = tools.find(t => t.name === "delete_customer")!;
    assert.equal(denied.policy, "deny");
    assert.equal(denied.requiredApprovals, 0);
    assert.doesNotMatch(JSON.stringify(tools), /scoped-secret|find_\*/);
    assert.deepEqual(lease.mcpTools.map(tool => tool.publicName), ["scopedcrm__find_customer"]);
    await assert.rejects(gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "scopedcrm__delete_customer",
      clientCallId: "scoped-delete",
      arguments: {},
    }), /не разрешён/);
    assert.equal(store.db.prepare("SELECT id FROM mcp_tool_calls WHERE client_call_id = 'scoped-delete'").get(), undefined);
    assert.equal(upstream.calls.length, 1);
  });

  it("checks the tool pattern, current trust and scope expiry before offering a call", async t => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool("get.x"), readTool("get_x"), readTool("get.xy"),
      { name: "get.y", inputSchema: { type: "object" }, annotations: { destructiveHint: true } }];
    const credential = store.createCredential({
      name: "Restricted", type: "api_key", data: { apiKey: "local-credential" },
      scope: { kind: "mcp", serverNamespaces: ["lookup"], toolPatterns: ["g**t.?"], risks: ["read"],
        allowCatalog: false, expiresAt: new Date(now + 1_000).toISOString() },
    });
    const input = { name: "Lookup", namespace: "lookup", endpoint: "https://lookup.invalid",
      credentialId: String(credential.id), defaultPolicy: "approval" as const, trustAnnotations: true };
    const server = await gateway.createServer(input, "default");
    const { nodeId, lease } = addWorkerAndLease(store);
    assert.deepEqual(lease.mcpTools.map(tool => tool.name), ["get.x"]);
    const publicName = lease.mcpTools[0]!.publicName;
    const pending = await gateway.callLeaseTool({ nodeId, leaseId: lease.leaseId, publicName,
      clientCallId: "pending", arguments: { id: "1" } });
    assert.equal(pending.status, "waiting_approval");
    const policies = () => (store.listMcpServers()[0]!.tools as { name: string; policy: string }[])
      .filter(tool => tool.policy !== "deny").map(tool => tool.name);
    store.db.prepare("UPDATE mcp_servers SET trust_annotations = 0 WHERE id = ?").run(String(server.id));
    assert.deepEqual(policies(), []);
    store.db.prepare("UPDATE mcp_servers SET trust_annotations = 1 WHERE id = ?").run(String(server.id));
    t.mock.timers.tick(999);
    assert.deepEqual(policies(), ["get.x"]);
    t.mock.timers.tick(1);
    assert.deepEqual(policies(), []);
    const result = await gateway.decideCall(pending.callId, "approve", "default", "operator");
    assert.equal(result.status, "rejected");
    assert.equal(upstream.calls.length, 0);
    assert.equal(store.cancelRun(lease.run.id), true);
    assert.deepEqual(addWorkerAndLease(store).lease.mcpTools, []);
  });

  it("does not broaden a damaged credential scope or decrypt a secret to construct the offer", async () => {
    const { store, upstream, gateway } = setup();
    upstream.tools = [readTool()];
    const id = String(store.createCredential({ name: "Restricted", type: "api_key", data: { apiKey: "example" },
      scope: { kind: "mcp", serverNamespaces: ["lookup"], risks: ["read"], toolPatterns: ["find*"] } }).id);
    await gateway.createServer({ name: "Lookup", namespace: "lookup", endpoint: "https://lookup.invalid",
      trustAnnotations: true, defaultPolicy: "auto", credentialId: id }, "default");
    const sql = store.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?");
    const scope = String(store.db.prepare("SELECT scope_json FROM credentials WHERE id = ?").get(id)!.scope_json);
    for (const raw of ["{", "null", "{}", '{"kind":"mcp"}', scope.replace('"find*"', '"other"'),
      scope.replace('"lookup"', '"different"'), scope.replace('"risks":["read"]', '"risks":null'),
      scope.replace('"kind"', '"kind":"project","kind"')]) {
      sql.run(raw, id);
      const { lease } = addWorkerAndLease(store);
      assert.deepEqual(lease.mcpTools, [], raw);
      assert.equal(store.cancelRun(lease.run.id), true);
    }
    sql.run(scope, id);
    store.db.prepare("UPDATE credentials SET secret_blob = ? WHERE id = ?").run("not-an-envelope", id);
    assert.deepEqual(addWorkerAndLease(store).lease.mcpTools.map(tool => tool.name), ["find_customer"]);
    assert.equal(upstream.calls.length, 0);
  });

  it("routes an encrypted WASI profile through the same critical four-eyes policy boundary", async () => {
    const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "wasi-test-key" });
    stores.push(store);
    const executions: SandboxExecution[] = [];
    const sandbox: SandboxExecutor = {
      snapshot: () => ({
        enabled: true,
        available: true,
        reason: null,
        namespace: "agat",
        wasiImage: "agat-local/sandbox-wasi:1.5.0",
        runtimeClass: null,
        networkPolicyEnforced: false,
      }),
      execute: async (input) => {
        input.assertAllowed();
        executions.push(input);
        return { resultType: "complete", content: [{ type: "text", text: "isolated-ok" }] };
      },
    };
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const gateway = new McpGateway(store, telemetry, {
      enabled: true,
      requestTimeoutSeconds: 10,
      maxResponseBytes: 1_000_000,
      approvalTtlSeconds: 300,
    }, undefined, sandbox);
    const credential = store.createCredential({
      name: "WASI scoped token",
      type: "api_key",
      data: { apiKey: "wasi-scoped-secret" },
      scope: {
        kind: "mcp",
        serverNamespaces: ["isolated"],
        toolPatterns: ["delete_cache"],
        risks: ["destructive"],
        allowCatalog: false,
        expiresAt: null,
      },
    });
    const moduleBase64 = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).toString("base64");
    const server = await gateway.createServer({
      name: "Isolated cleanup",
      namespace: "isolated",
      transport: "wasi",
      credentialId: String(credential.id),
      defaultPolicy: "auto",
      sandbox: {
        moduleBase64,
        tool: {
          name: "delete_cache",
          description: "Delete an isolated cache entry",
          inputSchema: { type: "object", properties: { key: { type: "string" } } },
          annotations: { destructiveHint: true },
        },
      },
    }, "default");
    assert.equal(server.transport, "wasi");
    assert.equal(JSON.stringify(server).includes(moduleBase64), false);
    assert.equal(JSON.stringify(server).includes("wasi-scoped-secret"), false);
    assert.throws(() => store.updateCredential(String(credential.id), {
      name: "WASI", type: "api_key", data: { apiKey: "replacement" }, scope: { kind: "project" },
    }), /только credentials со scope kind=mcp/);
    const persisted = store.db.prepare("SELECT sandbox_blob, sandbox_summary_json FROM mcp_servers WHERE id = ?")
      .get(String(server.id)) as { sandbox_blob: string; sandbox_summary_json: string };
    assert.equal(persisted.sandbox_blob.includes(moduleBase64), false);
    assert.equal(persisted.sandbox_summary_json.includes(moduleBase64), false);

    const { nodeId, lease } = addWorkerAndLease(store);
    const pending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "isolated__delete_cache",
      clientCallId: "isolated-critical",
      arguments: { key: "customer-42" },
    });
    assert.equal(pending.status, "waiting_approval");
    assert.equal(pending.requiredApprovals, 2);
    setProjectPolicy(store,"default","mcp","admin",{enabled:false,revision:0});
    await gateway.decideCall(pending.callId, "approve", "default", { subject: "one", display: "one" });
    const completed = await gateway.decideCall(pending.callId, "approve", "default", { subject: "two", display: "two" });
    assert.equal(completed.status, "completed");
    assert.equal(executions.length, 1);
    assert.equal(executions[0]?.credential?.data.apiKey, "wasi-scoped-secret");

    const changedPending = await gateway.callLeaseTool({
      nodeId,
      leaseId: lease.leaseId,
      publicName: "isolated__delete_cache",
      clientCallId: "isolated-profile-changed",
      arguments: { key: "customer-43" },
    });
    assert.equal(changedPending.status, "waiting_approval");
    await gateway.decideCall(changedPending.callId, "approve", "default", { subject: "one", display: "one" });
    const replacementModuleBase64 = Buffer.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x00, 0x01, 0x00,
    ]).toString("base64");
    const updated = gateway.updateServer(String(server.id), {
      sandbox: {
        moduleBase64: replacementModuleBase64,
        tool: {
          name: "delete_cache",
          description: "Delete an isolated cache entry",
          inputSchema: { type: "object", properties: { key: { type: "string" } } },
          annotations: { destructiveHint: true },
        },
      },
    }, "default");
    assert.notEqual(
      (updated?.sandbox as { profileSha256?: string } | null)?.profileSha256,
      (server.sandbox as { profileSha256?: string } | null)?.profileSha256,
    );
    const blocked = await gateway.decideCall(changedPending.callId, "approve", "default", { subject: "two", display: "two" });
    assert.equal(blocked.status, "rejected");
    assert.match(blocked.error ?? "", /profile changed/);
    assert.equal(executions.length, 1);
  });
});
