import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { installLite, loopbackClient } from "../lite-install-fixture.js";

const model = "qwen3:8b";
const digest = "500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41";
const systemPrompt = "Return the value after Desk= on its own. Do not include the label, punctuation or explanations. /no_think";
const cases = [
  { project: "alpha", input: "Rack=RX10 Desk=GT74 Group=OP99 /no_think", expected: "GT74" },
  { project: "beta", input: "Group=BY91 Desk=MK29 Rack=PA45 /no_think", expected: "MK29" },
] as const;

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

async function verifyRuntime(port: number, loaded: boolean) {
  const get = loopbackClient(port);
  async function info(path: string) {
    const result = await get("/api/" + path);
    assert.equal(result.status, 200, path);
    return result.json();
  }
  assert.ok((await info("status")).cloud?.disabled === true, "An offline Ollama instance is required");
  assert.ok((await info("version")).version === "0.40.22", "Unexpected Ollama version");
  for (const source of loaded ? ["tags", "ps"] : ["tags"]) {
    const models = (await info(source)).models;
    assert.ok(Array.isArray(models));
    const matching = models.filter(item => item?.name === model);
    assert.ok(matching.length === 1 && matching[0].digest === digest, "Expected the pinned local Qwen model");
  }
}

test("two lite operators extract separate codes with the pinned offline model", { timeout: 510000 }, async t => {
  const value = process.env.AGAT_TEST_LITE_OLLAMA_PORT;
  assert.ok(value && /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535,
    "Set AGAT_TEST_LITE_OLLAMA_PORT to the isolated Ollama port on 127.0.0.1");
  const port = Number(value);
  await verifyRuntime(port, false);
  const lite = await installLite(480000);
  t.after(() => lite.dispose());
  const owner = lite.bootstrap();
  await lite.start();
  const admin = await lite.login(owner);
  const deployment = await admin("/deployment");
  assert.equal(deployment.profile, "lite");
  assert.equal(deployment.ready, true);
  const operators = [];
  for (const item of cases) {
    operators.push({ ...item, ...await lite.operator(admin, item.project, model, systemPrompt) });
  }
  assert.notEqual(operators[0]!.subject, operators[1]!.subject);
  const seen = new Map<string, string>();
  let correct = 0;
  for (let repeat = 1; repeat <= 3; ++repeat) {
    for (const { user, project, subject, agentId, readRun, input, expected } of operators) {
      await verifyRuntime(port, false);
      const start = performance.now();
      const run = await user("/runs", { name: `Extraction ${repeat}`, input, agentIds: [agentId],
        approvalRequired: false });
      assert.ok(typeof run.id === "string" && run.id && !seen.has(run.id));
      seen.set(run.id, project);
      await lite.worker(model, port);
      const trace = await user(`/runs/${run.id}/trace`);
      const elapsedMs = Math.round(performance.now() - start);
      await verifyRuntime(port, true);
      const result = readRun(run.id);
      const created = trace.events.find((event: { type: string }) => event.type === "run.created");
      assert.equal(created?.data?.identityActor?.subject, subject);
      assert.equal(trace.run.id, run.id);
      assert.equal(result.id, run.id);
      assert.equal(result.status, "completed");
      assert.equal(trace.run.status, "completed");
      assert.equal(trace.run.stages.length, 1);
      const stage = trace.run.stages[0];
      assert.equal(stage.status, "completed");
      assert.equal(stage.attempt, 1);
      assert.ok(typeof stage.output === "string" && stage.output === result.stages[0].output);
      const metrics = stage.metrics;
      assert.equal(metrics.model, model);
      assert.equal(metrics.modelCalls, 1);
      assert.equal(metrics.toolCalls, 0);
      const { modelDurationMs, inputTokens, outputTokens } = metrics;
      assert.ok([modelDurationMs, inputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n > 0));
      const { manifestSha256: manifest, ...base } = trace.manifest;
      assert.equal(manifest, sha256(JSON.stringify(base)));
      assert.equal(base.runId, run.id);
      assert.equal(base.traceId, trace.run.traceId);
      assert.equal(base.inputSha256, sha256(input));
      assert.equal(base.stages.length, 1);
      const snapshot = base.stages[0];
      assert.equal(snapshot.stageId, stage.id);
      assert.equal(snapshot.agent.id, agentId);
      assert.equal(snapshot.agent.model, model);
      assert.equal(snapshot.agent.promptVersion, sha256(systemPrompt));
      assert.deepEqual(snapshot.metrics, metrics);
      assert.ok(cases.every(item => item.project === project || !JSON.stringify(trace).includes(item.expected)));
      const match = stage.output.trim() === expected;
      t.diagnostic(JSON.stringify({ project, repeat, match, elapsedMs, modelDurationMs, inputTokens, outputTokens, manifest }));
      if (match) correct++;
    }
  }
  assert.equal(seen.size, 6);
  for (const { project, user } of operators) {
    const other = cases.find(item => item.project !== project)!;
    const history = await user("/overview");
    const ownIds = [...seen].filter(([, owner]) => owner === project).map(([id]) => id);
    assert.deepEqual(history.runs.map((run: { id: string }) => run.id).sort(), ownIds.sort());
    assert.ok(!JSON.stringify(history).includes(other.expected));
    for (const [id, owner] of seen) {
      if (owner === project) continue;
      const hidden = await user(`/runs/${id}/trace`, undefined, 404);
      const forbidden = await user(`/runs/${id}`, undefined, 403, owner);
      assert.ok(!JSON.stringify([hidden, forbidden]).includes(other.expected));
    }
  }
  assert.equal(correct, seen.size);
});
