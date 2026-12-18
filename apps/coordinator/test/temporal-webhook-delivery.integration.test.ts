import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createServer} from "node:http";
import path from "node:path";
import test from "node:test";
import {Worker} from "@temporalio/worker";
import {Client, Connection} from "@temporalio/client";
import {loadConfig} from "../src/config.js";
import {AgatStore} from "../src/database.js";
import {createProcessRuntime} from "../src/process-runtime.js";
import {createCoordinatorServer} from "../src/server.js";
import type {ProcessWebhookReceipt} from "../src/types.js";
import type {ScenarioPreflight} from "../src/scenario-preflight.js";
import {cleanEnv, close, eventually, listen, processChild, root, within} from "./helpers/temporal.js";

const address = process.env.AGAT_TEST_TEMPORAL_ADDRESS;

test("Temporal webhook keeps one run across a dropped start response, worker loss and signal retries",
  {skip: !address, timeout: 105_000}, async () => {
    const taskQueue = "webhook-" + randomUUID();
    const config = {
      ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, authMode: "legacy" as const,
      deploymentProfile: "single-user" as const, adminToken: "hook-admin", oidcEnabled: false,
      sandboxEnabled: false, mcpEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false,
      temporalEnabled: true, temporalAddress: address!, temporalTaskQueue: taskQueue, temporalNamespace: "default",
      temporalInternalToken: "hook-internal", temporalTarget: "local" as const, temporalTls: false, temporalApiKey: "",
    };
    const store = new AgatStore(":memory:", {seedDemo: false, temporalProcesses: true});
    const runtime = await createProcessRuntime(config);
    const server = createCoordinatorServer(config, store, undefined, runtime);
    const workers: ReturnType<typeof processChild>[] = [];
    let connection: Connection | undefined;
    try {
      const base = await listen(server);
      const startWorker = async () => {
        const worker = processChild(process.execPath, ["apps/temporal-worker/dist/worker.js"], {
          ...cleanEnv(), AGAT_TEMPORAL_ADDRESS: address!, AGAT_TEMPORAL_NAMESPACE: config.temporalNamespace,
          AGAT_TEMPORAL_TASK_QUEUE: taskQueue, AGAT_TEMPORAL_INTERNAL_TOKEN: config.temporalInternalToken,
          AGAT_COORDINATOR_INTERNAL_URL: base, AGAT_TEMPORAL_METRICS_ADDRESS: "127.0.0.1:0",
          AGAT_TEMPORAL_WORKER_ID: "webhook-" + workers.length,
        });
        workers.push(worker);
        await worker.ready(/Temporal worker слушает/);
        return worker;
      };
      connection = await Connection.connect({address, connectTimeout: 5_000});
      const client = new Client({connection, namespace: config.temporalNamespace});
      const firstWorker = await startWorker();
      const definition = store.createProcess({name: "Webhook recovery", graph: {
        nodes: [
          {id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
          {id: "wait", name: "Hold", type: "signal", position: {x: 100, y: 0},
            config: {signalName: "ready", signalCorrelationKey: "{{ input }}", signalTimeoutSeconds: 3600}},
          {id: "end", name: "End", type: "end", position: {x: 200, y: 0}, config: {}},
        ],
        edges: [{id: "a", source: "start", target: "wait", branch: "default"},
          {id: "b", source: "wait", target: "end", branch: "default"}],
      }});
      const id = String(definition.id);
      store.publishProcess(id);
      const start = store.createProcessWebhook(id, {kind: "start", name: "Start"});
      const resume = store.createProcessWebhook(id, {kind: "signal", name: "Ready", signalName: "ready"});
      const url = (hook: Record<string, unknown>) => base + "/api/v1/process-webhooks/" + hook.id;
      const key = "external-order-37";
      const send = (hook: Record<string, unknown>, body: object, target = url(hook)) => fetch(target, {
        method: "POST", signal: AbortSignal.timeout(10_000), body: JSON.stringify(body),
        headers: {authorization: "Bearer " + hook.token, "content-type": "application/json", "idempotency-key": key},
      });
      const lookup = async (hook: Record<string, unknown>) => {
        const res = await fetch(url(hook) + "/receipt", {signal: AbortSignal.timeout(5_000),
          headers: {"x-agat-admin-token": config.adminToken, "idempotency-key": key}});
        assert.equal(res.status, 200);
        const info = await res.json() as ProcessWebhookReceipt;
        assert.ok(info.outcome === "matched");
        return info;
      };
      const preflight = async () => {
        const res = await fetch(base + "/api/v1/processes/" + id + "/preflight", {
          method: "POST", signal: AbortSignal.timeout(5_000),
          headers: {"x-agat-admin-token": config.adminToken, "content-type": "application/json"},
          body: JSON.stringify({version: 1, trigger: {kind: "webhook", webhookId: start.id}}),
        });
        assert.equal(res.status, 200);
        return await res.json() as ScenarioPreflight;
      };

      // Drop only the downstream response, after the upstream committed both
      // the receipt and the Temporal start. The sender has no instance ID.
      const launch = {input: "order-37", priority: 80};
      let accepted = 0;
      const errors: unknown[] = [];
      const proxy = createServer(async (req, res) => {
        try {
          let body = "";
          for await (const part of req) body += part;
          assert.equal(req.method, "POST");
          const upstream = await fetch(url(start), {method: "POST", headers: {
            "content-type": "application/json", "idempotency-key": String(req.headers["idempotency-key"]),
            authorization: String(req.headers.authorization),
          }, body, signal: AbortSignal.timeout(8_000)});
          assert.equal(upstream.status, 201, await upstream.text());
          accepted++;
        } catch (error) { errors.push(error); }
        finally { res.destroy(); }
      });
      try {
        const relay = await listen(proxy);
        await assert.rejects(send(start, launch, relay), TypeError);
        assert.deepEqual(errors, []);
        assert.equal(accepted, 1);
      } finally { await close(proxy); }
      const waiting = await lookup(start);
      assert.equal(waiting.kind, "start");
      assert.equal(waiting.version, 1);
      assert.equal(waiting.status, "waiting_external");
      assert.equal(waiting.runtime, "temporal");
      assert.equal(waiting.temporalObserved, false);
      const instance = store.listProcessInstances()[0]!;
      assert.equal(waiting.runId, instance.runId);
      const workflowId = "agat-process-" + instance.id;
      const workflow = client.workflow.getHandle(workflowId);
      const execution = (await workflow.describe()).runId;
      await eventually(async () => (await workflow.fetchHistory()).events?.some(
        e => !!e.activityTaskCompletedEventAttributes) === true, "the first worker never completed a process tick");
      assert.deepEqual(await firstWorker.stop("SIGKILL"), {code: null, signal: "SIGKILL"});

      const replay = await send(start, launch);
      assert.equal(replay.status, 200);
      assert.equal((await replay.json() as {instance: {id: string}}).instance.id, instance.id);
      const message = {correlationKey: "order-37", payload: "approved"};
      for (const expected of [202, 200]) {
        const response = await send(resume, message);
        assert.equal(response.status, expected);
        const result = await response.json() as {duplicate: boolean; delivered: boolean; instanceIds: string[]};
        assert.equal(result.duplicate, expected === 200);
        assert.ok(result.delivered);
        assert.deepEqual(result.instanceIds, [instance.id]);
      }
      assert.deepEqual(await lookup(start), {...waiting, status: "completed"});
      const signalReceipt = await lookup(resume);
      assert.deepEqual(signalReceipt, {...waiting, kind: "signal", status: "completed", acceptedAt: signalReceipt.acceptedAt});
      assert.ok(Date.parse(signalReceipt.acceptedAt) >= Date.parse(waiting.acceptedAt));
      const pending = await preflight();
      assert.equal(pending.scenarioVerified, false);
      assert.equal(pending.verification, null);
      assert.equal((await workflow.describe()).status.name, "RUNNING");

      await startWorker();
      const terminal = await within(workflow.result(), "worker did not resume the original process", 40_000);
      assert.equal((terminal as {status: string}).status, "completed");
      assert.equal((await workflow.describe()).runId, execution);
      assert.equal((await workflow.describe()).status.name, "COMPLETED");
      assert.deepEqual(await lookup(start), {...waiting, status: "completed", temporalObserved: true});
      assert.deepEqual(await lookup(resume), {...signalReceipt, temporalObserved: true});
      const observed = await preflight();
      assert.equal(observed.scenarioVerified, true);
      assert.equal(observed.verification?.runId, waiting.runId);
      assert.equal((await send(start, launch)).status, 200);
      assert.equal((await workflow.describe()).runId, execution);
      assert.equal(store.listProcessInstances().length, 1);
      const events = store.listEvents(0, 1000).filter(e => e.runId === waiting.runId);
      for (const type of ["process.scenario.started", "process.signal.received", "process.instance.completed",
        "run.completed", "process.scenario.temporal_observed"]) {
        assert.equal(events.filter(e => e.type === type).length, 1, type);
      }
      const history = await workflow.fetchHistory();
      await Worker.runReplayHistory({
        workflowBundle: {codePath: path.join(root, "apps/temporal-worker/dist/workflow-bundle.js")},
      }, history, workflowId);
    } finally {
      try {
        await Promise.all(workers.map(worker => worker.stop()));
        await Promise.all([connection?.close(), close(server), runtime.close()]);
      } finally { store.close(); }
    }
  });
