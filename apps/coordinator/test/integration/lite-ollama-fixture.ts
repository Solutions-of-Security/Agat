import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type installLite, loopbackClient } from "../lite-install-fixture.js";

export const model = "qwen3:8b";
const digest = "500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41";

export function offlinePort() {
  const value = process.env.AGAT_TEST_LITE_OLLAMA_PORT;
  assert.ok(value && /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535,
    "Set AGAT_TEST_LITE_OLLAMA_PORT to the isolated Ollama port on 127.0.0.1");
  return Number(value);
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function verifyRuntime(port: number, loaded: boolean) {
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

export type LiteOperator = Awaited<ReturnType<Awaited<ReturnType<typeof installLite>>["operator"]>>;

export function verifyLocalRun(trace: Awaited<ReturnType<LiteOperator["user"]>>,
  { agentId, subject, readRun }: LiteOperator, runId: string, input: string, systemPrompt: string) {
  const result = readRun(runId);
  const created = trace.events.find((event: { type: string }) => event.type === "run.created");
  assert.equal(created?.data?.identityActor?.subject, subject);
  assert.equal(trace.run.id, runId);
  assert.equal(result.id, runId);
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
  assert.equal(base.runId, runId);
  assert.equal(base.traceId, trace.run.traceId);
  assert.equal(base.inputSha256, sha256(input));
  assert.equal(base.stages.length, 1);
  const snapshot = base.stages[0];
  assert.equal(snapshot.stageId, stage.id);
  assert.equal(snapshot.agent.id, agentId);
  assert.equal(snapshot.agent.model, model);
  assert.equal(snapshot.agent.promptVersion, sha256(systemPrompt));
  assert.deepEqual(snapshot.metrics, metrics);
  assert.ok(result.input === input && trace.run.input === input, "Unexpected run input");
  return { output: stage.output as string, modelDurationMs, inputTokens, outputTokens, manifest };
}
