import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer, type IncomingMessage} from "node:http";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";
import {Client, Connection} from "@temporalio/client";
import {Worker} from "@temporalio/worker";
import {loadConfig} from "../src/config.js";
import {AgatStore} from "../src/database.js";
import {createProcessRuntime} from "../src/process-runtime.js";
import {createCoordinatorServer} from "../src/server.js";
import type {ScenarioPreflight} from "../src/scenario-preflight.js";
import {cleanEnv, close, eventually, listen, processChild, root, within} from "./helpers/temporal.js";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const model = "qwen3:8b", name = "audit__lookup";
const systemPrompt = "Use the audit__lookup tool exactly once with no arguments. Return only the receipt code from the tool, verbatim. /no_think";
const input = "Retrieve the current receipt code using audit__lookup. Respond with that code only. /no_think";

async function jsonBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_048_576) throw new Error("unexpected request size");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function fixture(ollama: string) {
  const errors: string[] = [], methods: string[] = [];
  const results: Array<{resultType: string; content: Array<{type: string; text: string}>}> = [];
  const chats: Array<{tools: string[]; supplied: boolean; requested: boolean; returned: boolean}> = [];
  let requestedId: string | undefined;
  const mcp = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/mcp");
      const {method, id, params} = await jsonBody(req);
      methods.push(method);
      let result;
      switch (method) {
        case "server/discover":
          result = {resultType: "complete", ttlMs: 600_000, cacheScope: "private",
            supportedVersions: ["2026-07-28"], capabilities: {tools: {}},
            _meta: {"io.modelcontextprotocol/serverInfo": {name: "audit", version: "1.0.0"}}};
          break;
        case "tools/list":
          result = {resultType: "complete", ttlMs: 600_000, cacheScope: "private", tools: [
            {name: "lookup", description: "Get the current receipt code. Takes no arguments.",
              inputSchema: {type: "object", properties: {}, additionalProperties: false},
              annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: false}},
          ]};
          break;
        case "tools/call":
          assert.equal(chats.length, 1);
          assert.ok(chats[0]?.requested && requestedId && !results.length);
          assert.equal(params.name, "lookup");
          assert.deepEqual(params.arguments, {});
          result = {resultType: "complete", content: [{type: "text", text: randomBytes(12).toString("hex")}]};
          results.push(result);
          break;
        default: throw new Error("unexpected MCP method");
      }
      res.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify({jsonrpc: "2.0", id, result}));
    } catch {
      errors.push("MCP request");
      res.writeHead(400).end();
    }
  });
  // Forward only the intended inference route, keeping headers and model traffic local.
  const proxy = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      const data = await jsonBody(req);
      assert.equal(data.model, model);
      const code = results[0]?.content[0]?.text;
      const tools = (data.tools ?? []).map((tool: {function: {name: string}}) => tool.function.name);
      const replies = data.messages.filter((m: {role: string}) => m.role === "tool");
      const supplied = !!code && !!requestedId && replies.length === 1 &&
        replies[0].tool_call_id === requestedId && replies[0].content.includes(code);
      const response = await fetch(ollama + "/v1/chat/completions", {
        redirect: "error", signal: AbortSignal.timeout(90_000), method: "POST",
        headers: {"content-type": "application/json"}, body: JSON.stringify(data),
      });
      assert.equal(response.status, 200);
      const body = await response.text();
      const completion = JSON.parse(body);
      assert.equal(completion.model, model);
      assert.equal(completion.choices.length, 1);
      const message = completion.choices[0].message;
      const requested = message.tool_calls?.length === 1 && message.tool_calls[0].function.name === name;
      if (requested) {
        requestedId = message.tool_calls[0].id;
        assert.ok(typeof requestedId === "string" && requestedId.length > 0);
      }
      chats.push({tools, supplied, requested, returned: !!code && !message.tool_calls?.length && message.content.trim() === code});
      res.writeHead(200, {"content-type": "application/json"}).end(body);
    } catch {
      errors.push("model request");
      res.writeHead(502).end();
    }
  });
  return {mcp, proxy, errors, methods, results, chats};
}

test("a local Qwen3 worker consumes a live MCP receipt inside a Temporal execution",
  {timeout: 210_000}, async (t) => {
    const address = process.env.AGAT_TEST_TEMPORAL_ADDRESS;
    const port = process.env.AGAT_TEST_REPORT_OLLAMA_PORT;
    assert.ok(address && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address));
    assert.ok(port && /^[1-9]\d{0,4}$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535, "Set AGAT_TEST_REPORT_OLLAMA_PORT");
    const ollama = "http://127.0.0.1:" + port;
    const digest = async (endpoint: "tags" | "ps") => {
      const res = await fetch(ollama + "/api/" + endpoint, {redirect: "error", signal: AbortSignal.timeout(5000)});
      assert.equal(res.status, 200);
      const row = (await res.json()).models.find((m: {name: string}) => m.name === model);
      assert.ok(row && /^[a-f0-9]{64}$/.test(row.digest), "Qwen3 digest unavailable");
      return String(row.digest);
    };
    const modelDigest = await digest("tags");
    const taskQueue = "audit-" + randomUUID();
    const config = {
      ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, authMode: "legacy" as const,
      deploymentProfile: "single-user" as const, adminToken: randomUUID(), enrollmentToken: randomUUID(), oidcEnabled: false,
      sandboxEnabled: false, mcpEnabled: true, a2aEnabled: false, localWorkerLauncherEnabled: false,
      temporalEnabled: true, temporalAddress: address, temporalTaskQueue: taskQueue, temporalNamespace: "default",
      temporalInternalToken: randomUUID(), temporalTarget: "local" as const, temporalTls: false, temporalApiKey: "",
    };
    const runtime = await createProcessRuntime(config);
    const store = new AgatStore(":memory:", {seedDemo: false, temporalProcesses: true, credentialsKey: randomUUID()});
    const server = createCoordinatorServer(config, store, undefined, runtime);
    const probe = fixture(ollama);
    const children: ReturnType<typeof processChild>[] = [];
    let connection: Connection | undefined, temporary: string | undefined;
    try {
      temporary = await mkdtemp(path.join(tmpdir(), "agat-temporal-tool-"));
      const base = await listen(server);
      const mcp = await listen(probe.mcp), proxy = await listen(probe.proxy);
      const env = {...cleanEnv(), NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
        AGAT_OTEL_ENABLED: "false", OTEL_SDK_DISABLED: "true"};
      const worker = processChild(process.execPath, ["apps/temporal-worker/dist/worker.js"], {
        ...env, AGAT_TEMPORAL_ADDRESS: address, AGAT_TEMPORAL_NAMESPACE: config.temporalNamespace,
        AGAT_TEMPORAL_TASK_QUEUE: taskQueue, AGAT_TEMPORAL_INTERNAL_TOKEN: config.temporalInternalToken,
        AGAT_COORDINATOR_INTERNAL_URL: base, AGAT_TEMPORAL_METRICS_ADDRESS: "127.0.0.1:0",
        AGAT_TEMPORAL_WORKER_ID: taskQueue,
      });
      children.push(worker);
      await worker.ready(/Temporal worker слушает/);
      connection = await Connection.connect({address, connectTimeout: 5_000});
      const client = new Client({connection, namespace: config.temporalNamespace});
      const post = async (url: string, body: object, status: number) => {
        const response = await fetch(base + "/api/v1/" + url, {
          method: "POST", redirect: "error", body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
          headers: {"content-type": "application/json", "x-agat-admin-token": config.adminToken},
        });
        assert.equal(response.status, status, url);
        return response.json();
      };
      store.updateModelRouterPolicy({enabled: false});
      const registered = await post("mcp/servers", {name: "Receipt", namespace: "audit", endpoint: mcp + "/mcp",
        enabled: true, allowInsecureHttp: true, trustAnnotations: true, defaultPolicy: "auto"}, 201);
      assert.deepEqual(probe.methods, ["server/discover", "tools/list"]);
      const agent = store.createAgent({name: "Auditor", role: "Audit", model, systemPrompt});
      const definition = store.createProcess({name: "Check receipt", graph: {
        requiredTools: [name], mcpToolAllowlist: [name],
        nodes: [
          {id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
          {id: "work", name: "Check", type: "agent", position: {x: 200, y: 0}, config: {agentId: String(agent.id)}},
          {id: "end", name: "End", type: "end", position: {x: 400, y: 0}, config: {}},
        ],
        edges: [{id: "first", source: "start", target: "work", branch: "default"},
          {id: "last", source: "work", target: "end", branch: "default"}],
      }});
      store.publishProcess(String(definition.id));
      const route = "processes/" + definition.id;
      const preflight = (): Promise<ScenarioPreflight> => post(route + "/preflight", {version: 1}, 200);
      const python = processChild("python3", ["workers/agat_worker.py", "--coordinator", base,
        "--enrollment-token", config.enrollmentToken, "--credentials", path.join(temporary, "worker.json"),
        "--name", "local-tool-worker", "--models", model, "--model-url", proxy + "/v1", "--model-api-key", "",
        "--model-discovery", "off", "--model-profiles-json", JSON.stringify({[model]: {contextWindow: 16_384, maxOutputTokens: 2048}}),
        "--no-web", "--poll-interval", "0.2", "--concurrency", "1"], {...env, AGAT_EMBEDDING_IDLE_TIMEOUT: "0"});
      children.push(python);
      await eventually(async () => {
        assert.equal(python.child.exitCode, null, "Python worker stopped");
        const ready = await preflight();
        assert.equal(ready.scenarioVerified, false);
        return ready.runnableNow;
      }, "worker or catalog unavailable", 25_000);
      const instance = await post(route + "/start", {input, version: 1}, 201);
      assert.equal(store.getProcessInstance(instance.id)?.runtime, "temporal");
      const workflowId = "agat-process-" + instance.id, handle = client.workflow.getHandle(workflowId);
      const execution = (await handle.describe()).runId;
      const terminal = await within(handle.result(), "process did not terminate", 140_000);
      assert.equal((terminal as {status: string}).status, "completed");
      assert.equal((await handle.describe()).status.name, "COMPLETED");
      assert.equal((await handle.describe()).runId, execution);
      assert.deepEqual(probe.errors, []);
      assert.equal(probe.results.length, 1);
      assert.equal(probe.methods.filter(method => method === "tools/call").length, 1);
      assert.equal(probe.chats.length, 2);
      assert.deepEqual(probe.chats[0], {tools: [name], supplied: false, requested: true, returned: false});
      assert.equal(probe.chats[1]?.supplied, true);
      assert.equal(probe.chats[1]?.returned, true);
      assert.equal(await digest("ps"), modelDigest);
      assert.equal(await digest("tags"), modelDigest);
      const run = store.getRun(instance.runId)!;
      const stages = run.stages as Array<{id: string; status: string; processNodeId: string; attempt: number;
        agent: {id: string; model: string}; output: string}>;
      assert.equal(stages.length, 1);
      const stage = stages[0]!;
      assert.equal(stage.agent.id, agent.id);
      assert.equal(stage.agent.model, model);
      assert.equal(stage.status, "completed");
      assert.equal(stage.processNodeId, "work");
      assert.equal(stage.attempt, 1);
      assert.ok(stage.output.trim() === probe.results[0]!.content[0]!.text, "unexpected receipt in the final answer");
      const calls = store.listRecentMcpToolCalls();
      assert.equal(calls.length, 1);
      const call = calls[0]!;
      assert.equal(call.runId, instance.runId);
      assert.equal(call.stageId, stage.id);
      assert.equal(call.serverId, registered.id);
      assert.equal(call.publicName, name);
      assert.equal(call.status, "completed");
      assert.equal(call.risk, "read");
      assert.equal(call.requiredApprovals, 0);
      // The MCP client strips the wire-only resultType before the gateway hashes the result.
      const decoded = JSON.stringify({content: probe.results[0]!.content});
      assert.equal(call.resultBytes, Buffer.byteLength(decoded));
      assert.equal(call.resultSha256, sha(decoded));
      const evidence = await preflight();
      assert.equal(evidence.scenarioVerified, true);
      assert.equal(evidence.verification?.runId, instance.runId);
      assert.equal(evidence.verification?.instanceId, instance.id);
      const observed = store.listEvents(0, 1000).filter(e => e.runId === instance.runId && e.type === "process.scenario.temporal_observed");
      assert.equal(observed.length, 1);
      const history = await handle.fetchHistory();
      const codePath = path.join(root, "apps/temporal-worker/dist/workflow-bundle.js");
      await Worker.runReplayHistory({workflowBundle: {codePath}}, history, workflowId);
      store.setMcpToolPolicy(registered.id, "lookup", "deny");
      const denied = await preflight();
      const rejection = await post(route + "/start", {input, version: 1}, 409);
      for (const decision of [denied, rejection.preflight as ScenarioPreflight]) {
        assert.equal(decision.scenarioVerified, false);
        assert.equal(decision.verification, null);
        assert.notEqual(decision.fingerprint, evidence.fingerprint);
        assert.equal(decision.fingerprint, denied.fingerprint);
        assert.equal(decision.queueable, false);
        assert.ok(decision.blockers.some(item => item.code === "tool_denied:" + name));
      }
      assert.equal(store.listProcessInstances().length, 1);
      assert.equal(probe.results.length, 1);
      assert.equal(probe.chats.length, 2);
      assert.deepEqual(probe.errors, []);
      assert.equal(store.listRecentMcpToolCalls().length, 1);
      t.diagnostic(JSON.stringify({recordedAt: new Date().toISOString(), model, modelDigest,
        testSha256: sha(await readFile(new URL(import.meta.url))), workerSha256: sha(await readFile(path.join(root, "workers/agat_worker.py"))),
        inputSha256: sha(JSON.stringify({systemPrompt, input})),
        workflowBundleSha256: sha(await readFile(codePath)), historyEvents: history.events!.length, replay: true,
        tool: name, calls: calls.length, resultSha256: call.resultSha256, outputSha256: sha(stage.output),
        modelRequests: probe.chats.length, attempt: stage.attempt, scenarioVerified: true, deniedAfterChange: true}));
    } catch (error) {
      t.diagnostic(JSON.stringify({errors: probe.errors, methods: probe.methods, chats: probe.chats,
        tools: store.listRecentMcpToolCalls().map(c => c.status), processes: store.listProcessInstances().map(i => i.status)}));
      throw error;
    } finally {
      try {
        await Promise.all(children.map(child => child.stop()));
        await Promise.all([connection?.close(), close(server), close(probe.mcp), close(probe.proxy), runtime.close()]);
      } finally {
        store.close();
        if (temporary) await rm(temporary, {recursive: true, force: true});
      }
    }
  });
