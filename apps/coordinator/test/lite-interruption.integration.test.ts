import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { close, installLite, listen, readModelMarker } from "./lite-install-fixture.js";

const model = "interruption-model";
const input = "interrupted-request";
const output = "replacement-result";
const ttl = 5;
const enabled = process.env.AGAT_TEST_LITE_INSTALL === "1";

type Event = { type: string; stageId: string | null; data?: { attempt?: number; retrying?: boolean; leaseId?: string } };

test("built lite recovers an interrupted Python model call after offline lease expiration",
  { skip: !enabled, timeout: 210000 }, async t => {
    const lite = await installLite(180000, [input, output]);
    t.after(() => lite.dispose());
    const interrupt = new AbortController();
    const calls: string[] = [];
    const upstream = createServer(async (request, response) => {
      try {
        calls.push(await readModelMarker(request, model, [input]));
        if (calls.length === 1) {
          // The request reached the model. No provider response or worker error can schedule a retry.
          interrupt.abort();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: output } }],
          usage: { prompt_tokens: 16, completion_tokens: 4, total_tokens: 20 },
        }));
      } catch {
        calls.push("unexpected");
        response.writeHead(400).end();
      }
    });
    const port = await listen(upstream);
    t.after(() => {
      const closing = close(upstream);
      upstream.closeAllConnections();
      return closing;
    });

    const owner = lite.bootstrap();
    await lite.start({ leaseTtlSeconds: ttl });
    const { user, agentId } = await lite.operator(await lite.login(owner), "alpha", model, "Handle the task");
    const run = await user("/runs", { name: "Interruption", input, agentIds: [agentId], approvalRequired: false });
    assert.equal(run.status, "queued");
    const path = "/runs/" + run.id + "/trace";
    const initial = await user(path);
    assert.equal(initial.run.stages.length, 1);
    const stageId = initial.run.stages[0].id;
    assert.ok(typeof stageId === "string" && stageId);
    const transitions = (events: Event[]) => events.filter(e => e.stageId === stageId &&
      ["stage.started", "lease.expired", "stage.retrying", "stage.completed", "stage.failed"].includes(e.type))
      .map(e => e.type);

    const beforeClaim = Date.now();
    await lite.worker(model, port, interrupt.signal);
    const stoppedWorker = Date.now();
    assert.deepEqual(calls, [input]);
    const lost = await user(path);
    assert.equal(lost.run.status, "running");
    assert.equal(lost.run.stages[0].status, "running");
    assert.equal(lost.run.stages[0].attempt, 1);
    assert.equal(lost.run.stages[0].output, null);
    assert.deepEqual(transitions(lost.events), ["stage.started"]);

    await lite.stop();
    // Confirm the same lease was active at shutdown and expired while offline.
    const saved = lite.offlineLease(run.id, stageId);
    assert.ok(saved.deadline >= beforeClaim + ttl * 1000 && saved.deadline <= stoppedWorker + ttl * 1000);
    assert.ok(saved.deadline > Date.now());
    assert.ok(lost.events.find((event: Event) => event.type === "stage.started")?.data?.leaseId === saved.leaseId);
    await wait(saved.deadline - Date.now() + 100);
    assert.ok(Date.now() > saved.deadline);
    const expired = lite.offlineLease(run.id, stageId);
    assert.ok(expired.leaseId === saved.leaseId && expired.deadline === saved.deadline);
    await lite.start();
    // Startup readiness can precede the first maintenance tick. Do not start a
    // replacement worker (which could itself trigger cleanup) until it requeues.
    const deadline = performance.now() + 10_000;
    let recovered = await user(path);
    while (recovered.run.status === "running" && performance.now() < deadline) {
      await wait(200);
      recovered = await user(path);
    }
    assert.equal(recovered.run.status, "queued");
    assert.equal(recovered.run.stages[0].status, "queued");
    assert.equal(recovered.run.stages[0].attempt, 1);
    assert.equal(recovered.run.stages[0].nodeId, null);
    assert.equal(recovered.run.stages[0].output, null);
    assert.deepEqual(transitions(recovered.events), ["stage.started", "lease.expired"]);
    const expiry = recovered.events.find((event: Event) => event.type === "lease.expired");
    assert.equal(expiry.data.attempt, 1);
    assert.equal(expiry.data.retrying, true);

    await lite.worker(model, port);
    async function verifyResult() {
      const history = await user("/overview");
      assert.deepEqual(history.runs.map((item: { id: string }) => item.id), [run.id]);
      const trace = await user(path);
      assert.equal(trace.run.id, run.id);
      assert.equal(trace.run.status, "completed");
      assert.equal(trace.run.stages.length, 1);
      const [stage] = trace.run.stages;
      assert.equal(stage.id, stageId);
      assert.equal(stage.status, "completed");
      assert.equal(stage.attempt, 2);
      assert.ok(stage.output === output, "Missing replacement result");
      assert.deepEqual(transitions(trace.events), ["stage.started", "lease.expired", "stage.started", "stage.completed"]);
      const leases = trace.events.filter((e: Event) => e.type === "stage.started").map((e: Event) => e.data?.leaseId);
      assert.ok(leases.length === 2 && leases[0] === saved.leaseId &&
        typeof leases[1] === "string" && leases[1] && leases[1] !== leases[0], "Expected a new lease");
      assert.equal(trace.events.filter((event: Event) => event.type === "run.completed").length, 1);
      assert.deepEqual(calls, [input, input]);
    }
    await verifyResult();
    await lite.stop();
    await lite.start();
    await verifyResult();
  });
