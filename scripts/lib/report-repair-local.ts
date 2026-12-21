import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { parseStrictJson } from "../../apps/coordinator/src/strict-json.js";
import { sha } from "./report-comparison-cases.js";
import { models } from "./report-profile-study.js";
import type { RepairCase } from "./report-repair-case.js";
import { compareSeries, repairLimits, timedMeasure, type Generation, type ObservedCall } from "./report-repair-trial.js";
import { fields } from "./report-trial-checks.js";

export const localVersion = "0.40.22";
const model = models[0];
type Row = Record<string, unknown>;
type Endpoint = "status" | "version" | "tags" | "ps" | "generate" | "chat";
export type RepairEvent =
  | Readonly<{ event: "dispatch"; id: string; trial: number; arm: Generation["arm"]; requestSha256: string }>
  | Readonly<{ event: "reply" } & ObservedCall>;

function object(value: unknown): asserts value is Row {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Invalid local response");
}

// The experiment accepts only a numeric loopback port. Do not forward proxy
// settings or ambient credentials and do not follow redirects.
function localApi(port: number) {
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, "Expected a local test port");
  return async (path: Endpoint, body?: string, signal = AbortSignal.timeout(10_000)) => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/" + path,
        agent: false, signal, method: body ? "POST" : "GET",
        headers: body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {},
      }, resolve);
      req.on("error", reject);
      req.end(body);
    });
    try {
      const types = response.headersDistinct["content-type"];
      assert.ok(response.statusCode === 200 && types?.length === 1 &&
        /^application\/json(?:;\s*charset=utf-8)?$/i.test(types[0]!), "Expected a single local JSON response");
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        assert.ok(bytes <= 256 * 1024, "Excessive local response");
        chunks.push(chunk);
      }
      assert.ok(response.complete && !signal.aborted, "Incomplete local response");
      const value = parseStrictJson(Buffer.concat(chunks), path === "chat" ? "unsigned-integer" : "round-trip");
      object(value);
      assert.ok(!Object.hasOwn(value, "error"), "Local model error");
      return value;
    } finally {
      response.destroy();
    }
  };
}

function verifyModel(data: Row, loaded: boolean) {
  assert.ok(Array.isArray(data.models), "Missing local model inventory");
  const selected = data.models.filter((row: unknown) => {
    object(row);
    return row.name === model.name;
  });
  assert.ok(selected.length === 1 && selected[0].digest === model.digest, "Unexpected model revision");
  if (loaded) assert.ok(selected[0].context_length === repairLimits.context, "Unexpected active context");
}

export async function* localComparisons(items: readonly RepairCase[], port: number,
  persist: (event: RepairEvent) => void | Promise<void>) {
  const api = localApi(port);
  async function verify(loaded: boolean) {
    const { cloud } = await api("status");
    object(cloud);
    assert.ok(cloud.disabled === true, "An offline runtime is required");
    assert.ok((await api("version")).version === localVersion, "Unexpected runtime version");
    verifyModel(await api("tags"), false);
    if (loaded) verifyModel(await api("ps"), true);
  }
  const measure = timedMeasure(async (body, signal) => {
    const data = await api("chat", body, signal);
    fields(data, ["model", "message", "done", "done_reason", "prompt_eval_count", "prompt_eval_cached_count", "eval_count"],
      ["created_at", "total_duration", "load_duration", "prompt_eval_duration", "eval_duration"]);
    assert.ok(data.model === model.name && data.done === true &&
      (data.done_reason === "stop" || data.done_reason === "length"), "Missing final local result");
    const message = data.message;
    object(message);
    fields(message, ["role", "content"]);
    assert.ok(message.role === "assistant" && typeof message.content === "string", "Invalid assistant reply");
    const { prompt_eval_count: inputTokens, prompt_eval_cached_count: cachedTokens, eval_count: outputTokens } = data;
    assert.ok(typeof inputTokens === "number" && typeof cachedTokens === "number" && typeof outputTokens === "number",
      "Missing local usage");
    return { text: message.content, finish: data.done_reason, inputTokens, cachedTokens, outputTokens };
  });
  let warm = false;
  yield* compareSeries(items, async generation => {
    if (!warm) {
      await verify(false);
      const load = await api("generate", JSON.stringify({ model: model.name, prompt: "", stream: false, keep_alive: "30m" }),
        AbortSignal.timeout(120_000));
      fields(load, ["model", "response", "done", "done_reason"], ["created_at"]);
      assert.ok(load.model === model.name && load.done === true && load.done_reason === "load" &&
        load.response === "", "Unexpected generation during model loading");
      warm = true;
    }
    await verify(true);
    const { id, trial, arm, body } = generation;
    await persist(Object.freeze({ event: "dispatch", id, trial, arm, requestSha256: sha(body) }));
    return measure(generation);
  }, async call => {
    // Preserve known expenditure even if the runtime has changed since dispatch.
    await persist(Object.freeze({ event: "reply", ...call }));
    await verify(true);
  });
}
