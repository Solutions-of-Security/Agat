import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp, rm} from "node:fs/promises";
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
import type {LeasePayload} from "../src/types.js";
import {allowOriginalWrite, checkGuidedPrompt, guidance, intervention} from "./helpers/temporal-intent.js";
import {cleanEnv, close, eventually, listen, processChild, root, within} from "./helpers/temporal.js";

const address = process.env.AGAT_TEST_TEMPORAL_ADDRESS;
const model = "checkpoint-fixture", name = "audit__lookup";
const evidence = "only the first worker saw this receipt";
const outcome = "answer confirmed";
const boundaries = ["read", "handoff", "assign", "result", "finish", "before-write", "after-write", "intent"] as const;
type Boundary = typeof boundaries[number];
const assignments = (boundary: Boundary) => boundary === "assign" || boundary === "result";
const team = (boundary: Boundary) => boundary === "handoff" || assignments(boundary);
const writing = (boundary: Boundary) => boundary === "before-write" || boundary === "after-write" || boundary === "intent";

async function body(req: IncomingMessage) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw;
}

function fixture(boundary: Boundary, firstMember: string) {
  const errors: string[] = [];
  const calls: string[] = [];
  const methods: string[] = [];
  const effects: string[] = [];
  let dropReceipt: (() => void) | undefined;
  const mcp = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/mcp");
      const {method, id, params} = JSON.parse(await body(req));
      methods.push(method);
      let result;
      if (method === "server/discover") {
        result = {resultType: "complete", ttlMs: 600_000, cacheScope: "private",
          supportedVersions: ["2026-07-28"], capabilities: {tools: {}},
          _meta: {"io.modelcontextprotocol/serverInfo": {name: "audit", version: "1.0.0"}}};
      } else if (method === "tools/list") {
        result = {resultType: "complete", ttlMs: 600_000, cacheScope: "private", tools: [
          {name: "lookup", description: "Find a receipt", inputSchema: {type: "object", properties: {id: {type: "string"}}},
            annotations: {readOnlyHint: true, idempotentHint: true, openWorldHint: false}},
          ...(writing(boundary) ? [{name: "send", description: "Write a fixture entry",
            inputSchema: {type: "object", properties: {id: {type: "string"}}}}] : []),
        ]};
      } else {
        assert.equal(method, "tools/call");
        assert.deepEqual(params.arguments, {id: "42"});
        if (params.name === "send") {
          // Deliberately non-idempotent. Every delivery reaches the ledger.
          assert.ok(writing(boundary));
          effects.push(params.arguments.id);
          if (boundary === "after-write") {
            dropReceipt = () => res.destroy();
            return;
          }
          result = {resultType: "complete", content: [{type: "text", text: "entry confirmed"}]};
        } else {
          assert.equal(params.name, "lookup");
          result = {resultType: "complete", content: [{type: "text", text: evidence}]};
        }
      }
      res.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify({jsonrpc: "2.0", id, result}));
    } catch (error) {
      errors.push("MCP " + String(error));
      res.writeHead(400).end();
    }
  });
  const inference = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      const request = JSON.parse(await body(req));
      assert.equal(request.model, model);
      const prompt = JSON.stringify(request.messages);
      if (boundary === "intent" && calls.length) checkGuidedPrompt(request.messages);
      let reply: object = {content: outcome};
      if ((boundary === "read" || writing(boundary)) && !calls.length) {
        assert.equal(request.tools.length, writing(boundary) ? 2 : 1);
        assert.ok(request.tools.some((tool: {function: {name: string}}) => tool.function.name === name));
        calls.push("choose");
        reply = {content: "private intermediate", tool_calls: [{id: "read-1", type: "function",
          function: {name, arguments: JSON.stringify({id: "42"})}}]};
      } else if (writing(boundary) && !prompt.includes("entry confirmed")) {
        assert.ok(prompt.includes(evidence));
        calls.push("send");
        reply = {content: "", tool_calls: [{id: "send-2", type: "function",
          function: {name: "audit__send", arguments: JSON.stringify({id: "42"})}}]};
      } else if (team(boundary) && !calls.length) {
        calls.push("supervisor");
        reply = {content: JSON.stringify({action: "delegate", specialistId: firstMember, task: "Report facts"})};
      } else if (team(boundary) && calls.length === 1) {
        calls.push("member");
        assert.ok(prompt.includes("Report facts"));
        reply = {content: evidence};
      } else {
        calls.push("final");
        assert.equal(request.tools, undefined, "tool/handoff budget cannot reset");
        assert.ok(!prompt.includes("private intermediate"));
        if (boundary !== "finish") assert.ok(prompt.includes(evidence));
        if (boundary === "read") {
          const message = request.messages.find((m: {role: string}) => m.role === "tool");
          assert.equal(message.tool_call_id, "read-1");
        }
      }
      res.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify({
        choices: [{message: {role: "assistant", ...reply}, finish_reason: "tool_calls" in reply ? "tool_calls" : "stop"}],
        usage: {prompt_tokens: 120, completion_tokens: 30},
      }));
    } catch (error) {
      errors.push("model " + String(error)); res.writeHead(400).end();
    }
  });
  return {mcp, inference, errors, calls, methods, effects, drop: () => dropReceipt?.()};
}

// Hold the checkpoint confirmation or the first pending approval. The
// worker is killed before receiving it or taking another step.
function interrupt(base: string, boundary: Boundary) {
  const leases: LeasePayload[] = [];
  const approvals: string[] = [];
  const receipts: Array<{revision: number; operationId: string; assignment?: {
    taskId: string; taskSha256: string; attempt: number; slot: number; deadlineMs: number; reservedTokens: number;
  }}> = [];
  let held = false, released = false;
  const errors: string[] = [];
  // Only addresses registered by the harness or returned by our local
  // coordinator can be contacted. Incoming URLs are lookup keys only.
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const routes: {method: "GET" | "POST"; path: string; target: URL}[] = [];
  function register(method: "GET" | "POST", path: string) {
    const target = new URL(path, base);
    assert.equal(target.origin, base);
    routes.push({method, path, target});
  }
  for (const path of ["register", "heartbeat", "lease", "knowledge/lease"]) {
    register("POST", "/api/v1/workers/" + path);
  }
  const findRoute = (method?: string, path?: string) =>
    routes.find(item => item.method === method && item.path === path);
  const proxy = createServer(async (req, res) => {
    const route = findRoute(req.method, req.url);
    if (!route) { res.writeHead(404).end(); return; }
    try {
      const headers = new Headers({"content-type": "application/json"});
      if (req.headers.authorization) headers.set("authorization", req.headers.authorization);
      const raw = await body(req);
      const response = await fetch(route.target, {method: route.method, headers, body: raw || undefined,
        redirect: "error", signal: AbortSignal.timeout(10_000)});
      const data = Buffer.from(await response.arrayBuffer());
      if (route.path === "/api/v1/workers/lease" && response.status === 200) {
        const granted = JSON.parse(data.toString("utf8")) as LeasePayload;
        assert.match(granted.leaseId, /^[a-zA-Z0-9_-]+$/);
        leases.push(granted);
        for (const suffix of ["checkpoint", "renew", "events", "complete", "fail", "mcp/tools/call"]) {
          register("POST", "/api/v1/leases/" + granted.leaseId + "/" + suffix);
        }
      }
      if (route.path.endsWith("/checkpoint")) {
        assert.equal(response.status, 200, "checkpoint request");
        receipts.push(JSON.parse(data.toString("utf8")));
      }
      if (route.path.endsWith("/mcp/tools/call") && response.status === 202) {
        const pending = JSON.parse(data.toString("utf8"));
        assert.equal(pending.status, "waiting_approval");
        assert.match(pending.callId, /^[a-zA-Z0-9_-]+$/);
        approvals.push(pending.callId);
        const prefix = route.path.slice(0, -"tools/call".length);
        register("GET", prefix + "tool-calls/" + pending.callId);
      }
      const stopAt = boundary === "intent" ? "read" : boundary;
      if (!held && (writing(stopAt) ? approvals.length > 0
          : route.path.endsWith("/checkpoint") && JSON.parse(raw).operation.kind === stopAt)) {
        held = true;
        res.on("close", () => { released = true; });
        return;
      }
      res.writeHead(response.status, {"content-type": "application/json"}).end(data);
    } catch (error) {
      errors.push("worker " + String(error)); res.writeHead(502).end();
    }
  });
  return {proxy, leases, approvals, receipts, errors, held: () => held, released: () => released};
}

for (const boundary of boundaries) {
  test("Temporal LangGraph recovery at " + boundary + " after worker loss",
    {skip: !address, timeout: 90_000}, async t => {
      const taskQueue = "checkpoint-" + randomUUID();
      const writes = writing(boundary);
      const config = {
        ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, authMode: "legacy" as const,
        deploymentProfile: "single-user" as const, adminToken: randomUUID(), enrollmentToken: randomUUID(),
        oidcEnabled: false, sandboxEnabled: false, mcpEnabled: true, a2aEnabled: false, localWorkerLauncherEnabled: false,
        temporalEnabled: true, temporalAddress: address!, temporalTaskQueue: taskQueue, temporalNamespace: "default",
        temporalInternalToken: randomUUID(), temporalTarget: "local" as const, temporalTls: false, temporalApiKey: "",
      };
      let runtime = await createProcessRuntime(config);
      const temporary = await mkdtemp(path.join(tmpdir(), "agat-temporal-progress-"));
      const credentialsKey = randomUUID();
      const open = () => new AgatStore(path.join(temporary, "state.sqlite"), {seedDemo: false, temporalProcesses: true,
        credentialsKey, leaseTtlSeconds: 10, artifactsDir: path.join(temporary, "artifacts")});
      let store = open();
      let storeOpen = true, runtimeOpen = true;
      let server = createCoordinatorServer(config, store, undefined, runtime);
      const base = await listen(server);
      const forwarding = interrupt(base, boundary);
      const children: ReturnType<typeof processChild>[] = [];
      const definition = {name: "Reader", role: "Audit", model, systemPrompt: "Report the evidence", runtime: "langgraph",
        runtimeConfig: {profile: "tool_loop_v1", maxIterations: writes ? 2 : 1}} as const;
      const firstMember = String(store.createAgent(definition).id);
      const probe = fixture(boundary, firstMember);
      let connection: Connection | undefined;
      try {
        const workerBase = await listen(forwarding.proxy);
        for (const [method, suffix] of [["GET", "workers/lease"], ["POST", "workers/lease?extra=1"],
          ["POST", "leases/missing/checkpoint"], ["GET", "health"]] as const) {
          const rejected = await fetch(workerBase + "/api/v1/" + suffix, {method, redirect: "error"});
          assert.equal(rejected.status, 404);
        }
        const mcp = await listen(probe.mcp), inference = await listen(probe.inference);
        const env = {...cleanEnv(), NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
          AGAT_OTEL_ENABLED: "false", OTEL_SDK_DISABLED: "true"};
        const temporal = processChild(process.execPath, ["apps/temporal-worker/dist/worker.js"], {
          ...env, AGAT_TEMPORAL_ADDRESS: address, AGAT_TEMPORAL_NAMESPACE: config.temporalNamespace,
          AGAT_TEMPORAL_TASK_QUEUE: taskQueue, AGAT_TEMPORAL_INTERNAL_TOKEN: config.temporalInternalToken,
          AGAT_COORDINATOR_INTERNAL_URL: base, AGAT_TEMPORAL_METRICS_ADDRESS: "127.0.0.1:0",
          AGAT_TEMPORAL_WORKER_ID: taskQueue,
        });
        children.push(temporal);
        await temporal.ready(/Temporal worker слушает/);
        connection = await Connection.connect({address, connectTimeout: 5000});
        const client = new Client({connection, namespace: config.temporalNamespace});
        const post = async (route: string, payload: object, expected: number) => {
          const response = await fetch(base + "/api/v1/" + route, {
            method: "POST", redirect: "error", body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000),
            headers: {"content-type": "application/json", "x-agat-admin-token": config.adminToken},
          });
          assert.equal(response.status, expected, route);
          return response.json();
        };
        if (boundary === "read" || writes) {
          await post("mcp/servers", {name: "Receipt", namespace: "audit", endpoint: mcp + "/mcp",
            enabled: true, allowInsecureHttp: true, trustAnnotations: true, defaultPolicy: "auto"}, 201);
        }
        if (boundary === "intent") allowOriginalWrite(store);
        const agentId = team(boundary) ? String(store.createAgent({...definition, name: "Supervisor",
          runtimeConfig: {profile: "specialist_team_v1", maxIterations: 1, maxHandoffs: 1, stateSchema: "specialist_team_state_v1",
            specialistAgentIds: [firstMember, String(store.createAgent({...definition, name: "Second"}).id)]}}).id) : firstMember;
        const tools = writes ? [name, "audit__send"] : boundary === "read" ? [name] : [];
        const processId = store.createProcess({name: "Check progress", graph: {
          requiredTools: tools, mcpToolAllowlist: tools, nodes: [
            {id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
            {id: "work", name: "Check", type: "agent", position: {x: 200, y: 0}, config: {agentId}},
            {id: "end", name: "End", type: "end", position: {x: 400, y: 0}, config: {}},
          ],
          edges: [{id: "first", source: "start", target: "work", branch: "default"},
            {id: "last", source: "work", target: "end", branch: "default"}],
        }}).id;
        store.publishProcess(String(processId));
        const route = "processes/" + processId;
        const startWorker = (id: string) => {
          const child = processChild("python3", ["workers/agat_worker.py", "--coordinator", workerBase,
            "--enrollment-token", config.enrollmentToken, "--credentials", path.join(temporary, id + ".json"),
            "--name", id, "--models", model, "--model-url", inference + "/v1", "--model-api-key", "",
            "--model-discovery", "off", "--model-profiles-json", JSON.stringify({[model]: {contextWindow: 16_384,
              maxOutputTokens: 2048, supportsTools: true}}), "--no-web", "--poll-interval", "0.2",
            "--concurrency", "1"], {...env, AGAT_EMBEDDING_IDLE_TIMEOUT: "0",
              AGAT_TEAM_ASSIGNMENTS: String(assignments(boundary))});
          children.push(child);
          return child;
        };
        const first = startWorker("before");
        await eventually(async () => {
          assert.equal(first.child.exitCode, null, "Worker exited before lease");
          return (await post(route + "/preflight", {version: 1}, 200)).runnableNow;
        }, "Worker or catalog unavailable");
        const instance = await post(route + "/start", {input: "Check facts", version: 1}, 201);
        assert.equal(store.getProcessInstance(instance.id)?.runtime, "temporal");
        const workflowId = "agat-process-" + instance.id;
        const handle = client.workflow.getHandle(workflowId), execution = (await handle.client.withDeadline(Date.now() + 5000, () => handle.describe())).runId;
        await eventually(() => {
          assert.deepEqual([...probe.errors, ...forwarding.errors], []);
          return forwarding.held();
        }, "No confirmed checkpoint");
        const before = forwarding.leases[0]!;
        const stage = before.stage.id;
        const owner = store.db.prepare("SELECT node_id FROM stages WHERE id = ? AND lease_id = ?").get(stage, before.leaseId)?.node_id;
        assert.ok(owner);
        const decision = (id: string, status = 200) => post("mcp/tool-calls/" + id + "/decision", {decision: "approve"}, status);
        const operator = boundary === "intent" ? intervention(instance.id, stage, handle, runtime, post) : null;
        if (operator) {
          assert.equal(before.mcpTools.find(tool => tool.publicName === "audit__send")?.policy, "allow");
          await operator.pauseAndAsk();
          assert.equal(store.renewLease(String(owner), before.leaseId), false);
          assert.deepEqual(probe.effects, []);
        } else if (writes) {
          assert.equal(forwarding.approvals.length, 1);
          assert.deepEqual(probe.effects, []);
        }
        // Let the recipient commit while the worker is blocked. Even if
        // the response vanishes after the kill, there must be no redelivery.
        const lost = boundary === "after-write"
          ? decision(forwarding.approvals[0]!).then(response => ({response}), error => ({error})) : null;
        try {
          if (lost) await eventually(() => probe.effects.length === 1, "The receiver did not commit", 5000);
          assert.deepEqual(await first.stop("SIGKILL"), {code: null, signal: "SIGKILL"});
        } finally {
          probe.drop();
        }
        if (lost) {
          const vote = await lost;
          if ("error" in vote) throw vote.error;
          assert.equal(vote.response.status, "failed");
        }
        await eventually(forwarding.released, "Transport helper survived its worker", 4000);
        const saved = boundary === "result" ? 2 : 1;
        const assignment = forwarding.receipts[0]?.assignment;
        if (assignments(boundary)) {
          assert.ok(assignment && before.checkpoint?.team);
          assert.equal(assignment.reservedTokens, before.checkpoint.team.tokenWindow);
          assert.equal(assignment.deadlineMs, before.checkpoint.team.deadlineMs);
          assert.equal(assignment.slot, 1);
          assert.equal(assignment.attempt, 1);
          assert.match(assignment.taskId, /^[a-f0-9]{64}$/);
          assert.match(assignment.taskSha256, /^[a-f0-9]{64}$/);
        } else {
          assert.equal(assignment, undefined);
          assert.equal(before.checkpoint?.team, undefined);
        }
        assert.deepEqual(forwarding.receipts, [
          {version: 1, revision: 1, operationId: stage + "/1", ...(assignment && {assignment})},
          ...(saved === 2 ? [{version: 1, revision: 2, operationId: stage + "/2"}] : []),
        ]);
        assert.equal(store.db.prepare("SELECT revision FROM stage_checkpoints WHERE stage_id = ?").get(stage)?.revision, saved);
        if (boundary === "finish" || operator) {
          await close(server);
          store.close();
          storeOpen = false;
          store = open();
          storeOpen = true;
          if (operator) {
            await runtime.close();
            runtimeOpen = false;
            runtime = await createProcessRuntime(config);
            runtimeOpen = true;
          }
          server = createCoordinatorServer(config, store, undefined, runtime);
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(Number(new URL(base).port), "127.0.0.1", resolve);
          });
        }
        if (operator) await operator.afterRestart(store, runtime);
        const second = startWorker("after");
        if (operator) {
          await eventually(() => {
            assert.deepEqual([...probe.errors, ...forwarding.errors], []);
            return forwarding.approvals.length === 1;
          }, "Changed guidance did not require approval", 25_000);
          assert.deepEqual(probe.effects, []);
          const next = forwarding.leases[1]!;
          assert.deepEqual(next.intent, {version: 1, revision: 6, guidance});
          assert.equal(next.mcpTools.find(tool => tool.publicName === "audit__send")?.policy, "approval");
          await operator.whileApproving(store);
          assert.deepEqual(probe.effects, []);
          assert.equal((await decision(forwarding.approvals[0]!)).status, "completed");
        }
        if (boundary === "before-write") {
          await eventually(() => {
            assert.deepEqual([...probe.errors, ...forwarding.errors], []);
            return forwarding.approvals.length === 2;
          }, "Fresh approval was not requested", 25_000);
          const [stale, current] = forwarding.approvals;
          assert.notEqual(stale, current);
          await decision(stale!, 404);
          assert.deepEqual(probe.effects, []);
          assert.equal((await decision(current!)).status, "completed");
        }
        const result = await within(handle.result(), "Process did not terminate", 45_000);
        const blocked = boundary === "after-write" || boundary === "assign";
        assert.equal((result as {status: string}).status, blocked ? "failed" : "completed");
        assert.equal((await handle.client.withDeadline(Date.now() + 5000, () => handle.describe())).runId, execution);
        assert.equal(second.child.exitCode, null);
        assert.deepEqual([...probe.errors, ...forwarding.errors], []);
        assert.equal(forwarding.leases.length, blocked ? 1 : 2);
        const terminal = store.db.prepare("SELECT worker_snapshot_json, output, status, attempt FROM stages WHERE id = ?").get(stage)!;
        assert.equal(terminal.status, blocked ? "failed" : "completed");
        assert.equal(terminal.attempt, blocked ? 1 : 2);
        if (!blocked) {
          const next = forwarding.leases[1]!;
          assert.notEqual(next.leaseId, before.leaseId);
          assert.equal(next.stage.id, stage);
          assert.equal(next.stage.attempt, 2);
          assert.equal(next.checkpoint?.operations[0]?.kind, writes ? "read" : team(boundary) ? "handoff" : boundary);
          assert.equal(next.checkpoint?.revision, saved);
          assert.deepEqual(next.checkpoint?.team, before.checkpoint?.team);
          assert.equal(next.checkpoint?.binding, before.checkpoint?.binding);
          assert.equal(terminal.output, outcome);
          const replacement = JSON.parse(String(terminal.worker_snapshot_json));
          assert.ok(replacement.nodeId);
          assert.equal(replacement.nodeName, "after");
          assert.notEqual(replacement.nodeId, owner);
        }
        const failures = store.db.prepare("SELECT type, data_json FROM events WHERE type IN ('lease.expired', 'stage.failed') AND stage_id = ?")
          .all(stage);
        if (operator) {
          assert.deepEqual(failures, [], "explicit pause must not spend an expiry retry");
          const intent = store.db.prepare("SELECT data_json FROM events WHERE type = 'stage.intent' AND stage_id = ?").all(stage);
          assert.equal(intent.length, 1);
          assert.equal(JSON.parse(String(intent[0]!.data_json)).revision, 6);
        } else {
          assert.equal(failures.length, 1);
          assert.equal(failures[0]!.type, blocked ? "stage.failed" : "lease.expired");
          const failure = JSON.parse(String(failures[0]!.data_json));
          assert.equal(failure.sideEffectGuard, boundary === "after-write");
          assert.equal(failure.interruptedAssignment, boundary === "assign" ? true : undefined);
        }
        if (assignments(boundary)) {
          const receipts = store.db.prepare("SELECT data_json FROM events WHERE type = 'stage.checkpoint' AND stage_id = ?")
            .all(stage).map(row => JSON.parse(String(row.data_json)));
          assert.doesNotMatch(JSON.stringify(receipts), /Report facts/);
          const result = receipts.find(r => r.kind === "result")?.result;
          if (boundary === "assign") assert.equal(result, undefined);
          else {
            assert.equal(result.taskId, assignment!.taskId);
            assert.equal(result.taskSha256, assignment!.taskSha256);
            assert.deepEqual(result.usage, {tokens: 150, costMicros: null});
          }
        }
        assert.equal(store.db.prepare("SELECT 1 FROM stage_checkpoints WHERE stage_id = ?").get(stage), undefined);
        assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'stage.resumed' AND stage_id = ?")
          .get(stage)?.n, blocked ? 0 : 1);
        if (writes) {
          assert.deepEqual(probe.effects, ["42"]);
          const actions = store.listRunMcpActions(instance.runId, "default")!.actions;
          assert.equal(actions.length, 1);
          assert.equal(actions[0]!.callId, forwarding.approvals.at(-1));
          assert.equal(actions[0]!.outcome, blocked ? "unknown" : "response_received");
          if (blocked) {
            const endpoint = "mcp/tool-calls/" + actions[0]!.callId + "/reconcile";
            const decision = {runId: instance.runId, outcome: "applied", evidence: "target_log"};
            const receipt = await post(endpoint, decision, 200);
            assert.equal(receipt.outcome, "applied");
            assert.deepEqual(await post(endpoint, decision, 200), receipt);
            assert.equal(store.getRun(instance.runId)?.status, "failed");
          }
        }
        const expected = {
          assign: ["supervisor"], result: ["supervisor", "member", "final"],
          handoff: ["supervisor", "member", "final"], read: ["choose", "final"], finish: ["final"],
          intent: ["choose", "send", "final"],
          "before-write": ["choose", "send", "send", "final"], "after-write": ["choose", "send"],
        };
        assert.deepEqual(probe.calls, expected[boundary]);
        assert.equal(probe.methods.filter(method => method === "tools/call").length, writes ? 2 : boundary === "read" ? 1 : 0);
        const revisions = boundary === "finish" || blocked ? [1] : boundary === "result" ? [1, 2, 3] : [1, 2];
        assert.deepEqual(forwarding.receipts.map(r => r.operationId), revisions.map(n => stage + "/" + n));
        const history = await handle.client.withDeadline(Date.now() + 10_000, () => handle.fetchHistory());
        operator?.verify(history);
        const codePath = path.join(root, "apps/temporal-worker/dist/workflow-bundle.js");
        const observed = () => JSON.stringify([probe.calls, probe.methods, probe.effects, forwarding.receipts,
          store.getRunTrace(instance.runId)]);
        const snapshot = observed();
        await Worker.runReplayHistory({workflowBundle: {codePath}}, history, workflowId);
        assert.equal(observed(), snapshot);
        assert.equal(store.listProcessInstances().length, 1);
        t.diagnostic(`${boundary}: two worker processes, ${probe.calls.length} model requests, ${probe.effects.length} deliveries, one workflow replayed`);
      } catch (error) {
        t.diagnostic(JSON.stringify({errors: [...probe.errors, ...forwarding.errors], calls: probe.calls, methods: probe.methods,
          leases: forwarding.leases.map(l => [l.stage.attempt, l.checkpoint?.revision]), receipts: forwarding.receipts.length,
          stages: storeOpen ? store.db.prepare("SELECT status, attempt FROM stages").all() : []}));
        throw error;
      } finally {
        try {
          await Promise.all(children.map(child => child.stop()));
          await Promise.all([connection?.close(), close(server), close(forwarding.proxy), close(probe.inference), close(probe.mcp), runtimeOpen ? runtime.close() : undefined]);
        } finally {
          try {
            if (storeOpen) store.close();
          } finally {
            await rm(temporary, {recursive: true, force: true});
          }
        }
      }
    });
}
