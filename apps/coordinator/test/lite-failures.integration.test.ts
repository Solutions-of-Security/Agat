import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { close, installLite, listen, readModelMarker } from "./lite-install-fixture.js";

const enabled = process.env.AGAT_TEST_LITE_INSTALL === "1";
const model = "recovery-model";
const inputs = ["before-cancel", "before-revoke", "retry-input", "during-cancel"] as const;
const errorDetail = "synthetic-provider-detail";
type Event = { type: string; message: string; data?: { sourceRunId?: string } };

function assertNoResult(run: {
  status: string; stages: { status: string; attempt: number; maxAttempts: number; nodeId: string | null; output: string | null }[];
}, status: "queued" | "cancelled" | "failed", attempt: number) {
  assert.equal(run.status, status);
  assert.equal(run.stages.length, 1);
  const stage = run.stages[0]!;
  assert.equal(stage.status, status);
  assert.equal(stage.attempt, attempt);
  assert.equal(stage.maxAttempts, 3);
  assert.equal(stage.nodeId, null);
  assert.ok(stage.output === null);
}

test("built lite preserves retries, cancellation and credential revocation across coordinator restarts",
  { skip: !enabled, timeout: 450000 }, async t => {
    const lite = await installLite(420000, [errorDetail]);
    t.after(() => lite.dispose());
    const calls: string[] = [];
    let available = false;
    let cancel: (() => Promise<void>) | undefined;
    let cancelled = false;
    const upstream = createServer(async (request, response) => {
      try {
        const marker = await readModelMarker(request, model, inputs);
        calls.push(marker);
        if (!available) {
          response.writeHead(503, { "content-type": "application/json" }).end(
            JSON.stringify({ error: { message: errorDetail + " synthetic-model-key" } }));
          return;
        }
        if (marker === "during-cancel") {
          assert.ok(cancel);
          await cancel();
          cancelled = true;
        }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          model, choices: [{ finish_reason: "stop", message: {
            role: "assistant", content: cancelled ? "late-output" : "recovered-output",
          } }], usage: { prompt_tokens: 16, completion_tokens: 4, total_tokens: 20 },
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
    await lite.start();
    const admin = await lite.login(owner);
    const alpha = await lite.operator(admin, "alpha", model, "Handle the task");
    const beta = await lite.operator(admin, "beta", model, "Handle the task");
    async function submit(operator: typeof alpha, input: typeof inputs[number]) {
      const run = await operator.user("/runs", { name: "Recovery", input, agentIds: [operator.agentId],
        approvalRequired: false });
      assert.equal(run.status, "queued");
      assert.ok(typeof run.id === "string" && run.id);
      return "/runs/" + run.id;
    }

    const before = await submit(alpha, "before-cancel");
    await alpha.user(before + "/cancel", {}, 204);
    const revoked = await submit(beta, "before-revoke");
    await admin("/auth/credentials/" + beta.credentialId + "/revoke", {}, 204);
    async function checkStopped() {
      await beta.user("/overview", undefined, 401);
      await beta.expectRevoked();
      for (const [project, path] of [["alpha", before], ["beta", revoked]] as const) {
        const trace = await admin(path + "/trace", undefined, 200, project);
        assertNoResult(trace.run, "cancelled", 0);
        assert.equal(trace.run.stopReason, project === "beta" ? "authorization_lost" : undefined);
        assert.equal(trace.events.some((item: Event) => item.type === "identity.run.blocked"), project === "beta");
      }
    }
    await checkStopped();
    const path = await submit(alpha, "retry-input");
    const { user } = alpha;
    for (let attempt = 1; attempt <= 3; ++attempt) {
      await lite.worker(model, port);
      assert.deepEqual(calls, Array(attempt).fill("retry-input"));
      const trace = await user(path + "/trace");
      assertNoResult(trace.run, attempt === 3 ? "failed" : "queued", attempt);
      const errors = trace.events.filter((item: Event) => ["stage.retrying", "stage.failed"].includes(item.type));
      assert.equal(errors.length, attempt);
      assert.equal(errors.at(-1).type, attempt === 3 ? "stage.failed" : "stage.retrying");
      assert.ok(errors.every((event: Event) => event.message.includes("HTTP 503")));
      const wire = JSON.stringify(trace);
      assert.ok(!wire.includes(errorDetail) && !wire.includes("synthetic-model-key"), "Model error leaked into trace");
      if (attempt === 1) {
        await lite.stop();
        await lite.start();
        await checkStopped();
      }
    }

    available = true;
    const prior = await user(path);
    const replay = await user(path + "/replay", {});
    assert.equal(replay.runs.length, 1);
    const id = replay.runs[0].id;
    assert.notEqual(id, prior.id);
    await lite.worker(model, port);
    const trace = await user(`/runs/${id}/trace`);
    assert.equal(trace.run.status, "completed");
    assert.ok(prior.input === "retry-input" && trace.run.input === prior.input, "Replay input missing or changed");
    assert.equal(trace.manifest.sourceRunId, prior.id);
    assert.ok(trace.run.stages[0].output === "recovered-output", "Missing replay result");
    assert.equal(trace.run.stages[0].attempt, 1);
    assert.equal(trace.events.find((item: Event) => item.type === "run.replayed")?.data?.sourceRunId, prior.id);
    assertNoResult(await user(path), "failed", 3);

    const during = await submit(alpha, "during-cancel");
    cancel = async () => { await user(during + "/cancel", {}, 204); };
    await lite.worker(model, port);
    assert.ok(cancelled, "Cancellation must commit before the model reply");
    async function checkLateReply() {
      const ended = await user(during + "/trace");
      assertNoResult(ended.run, "cancelled", 1);
      assert.equal(ended.run.stopReason, undefined);
      assert.equal(ended.events.at(-1)?.type, "run.cancelled");
      assert.ok(!JSON.stringify(ended).includes("late-output"));
    }
    await checkLateReply();
    await lite.stop();
    await lite.start();
    await checkLateReply();
    assert.deepEqual(calls, ["retry-input", "retry-input", "retry-input", "retry-input", "during-cancel"]);
    await checkStopped();
  });
