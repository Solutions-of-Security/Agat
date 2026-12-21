import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { parseStrictJson, parseStrictJsonText } from "../../apps/coordinator/src/strict-json.js";
import { models, study } from "./report-profile-study.js";
import { fields } from "./report-trial-checks.js";

export const localVersion = "0.40.22";
const model = models[0];
type Row = Record<string, unknown>;
type Endpoint = "status" | "version" | "tags" | "ps" | "generate" | "chat";

function object(value: unknown): asserts value is Row {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Invalid local response");
}

// The runtime emits unsigned integer counters and tool indexes. The model
// may still supply a fractional or negative argument. Preserve its value for
// scoring without accepting a rounded value in the journal or the envelope.
function toolResponse(bytes: Uint8Array) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value = parseStrictJsonText(source, "round-trip");
  const invalid = new WeakSet<object>();
  const envelope = JSON.parse(source, function (this: object, key: string, item: unknown, token?: { source?: string }) {
    // Revivers visit children first. Propagate a non-integer to the root
    // unless it belongs to an arguments subtree.
    if (key !== "arguments" && (typeof item === "number"
      ? !Number.isSafeInteger(item) || item < 0 || token?.source !== String(item)
      : item !== null && typeof item === "object" && invalid.has(item))) invalid.add(this);
    return item;
  });
  assert.ok(!invalid.has(envelope), "Expected an unsigned integer");
  return value;
}

// The experiment accepts only a numeric loopback port. Do not forward proxy
// settings or ambient credentials and do not follow redirects.
function localApi(port: number, tools: boolean) {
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
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        assert.ok(size <= 256 * 1024, "Excessive local response");
        chunks.push(chunk);
      }
      assert.ok(response.complete && !signal.aborted, "Incomplete local response");
      const bytes = Buffer.concat(chunks);
      const value = path === "chat" && tools ? toolResponse(bytes)
        : parseStrictJson(bytes, path === "chat" ? "unsigned-integer" : "round-trip");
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
  if (loaded) assert.ok(selected[0].context_length === study.contextWindow, "Unexpected active context");
}

// A failed or unfinished request cannot be followed by another generation.
// The caller records dispatch after prepare(), and the measured reply before
// confirm(). A change in resident model invalidates the series, not its cost.
export function offlineOllama(port: number, mode: "text" | "tools" = "text") {
  const api = localApi(port, mode === "tools");
  async function verify(loaded: boolean) {
    const { cloud } = await api("status");
    object(cloud);
    assert.ok(cloud.disabled === true, "An offline runtime is required");
    assert.ok((await api("version")).version === localVersion, "Unexpected runtime version");
    verifyModel(await api("tags"), false);
    if (loaded) verifyModel(await api("ps"), true);
  }
  let phase: "cold" | "idle" | "ready" | "reply" | "busy" = "cold";
  async function prepare() {
    assert.ok(phase === "cold" || phase === "idle", "Unfinished local generation");
    const warm = phase === "idle";
    phase = "busy";
    if (!warm) {
      await verify(false);
      const load = await api("generate", JSON.stringify({ model: model.name, prompt: "", stream: false, keep_alive: "30m" }),
        AbortSignal.timeout(120_000));
      fields(load, ["model", "response", "done", "done_reason"], ["created_at"]);
      assert.ok(load.model === model.name && load.done === true && load.done_reason === "load" &&
        load.response === "", "Unexpected generation during model loading");
    }
    await verify(true);
    phase = "ready";
  }
  async function chat(body: string, signal: AbortSignal) {
    assert.ok(phase === "ready", "Unverified local generation");
    phase = "busy";
    const payload = parseStrictJsonText(body, "round-trip");
    object(payload);
    const options = payload.options;
    object(options);
    assert.ok(payload.model === model.name && payload.think === false && payload.stream === false &&
      options.num_ctx === study.contextWindow && Array.isArray(payload.messages), "Unexpected local model request");
    const data = await api("chat", body, signal);
    fields(data, ["model", "message", "done", "done_reason", "prompt_eval_count", "prompt_eval_cached_count", "eval_count"],
      ["created_at", "total_duration", "load_duration", "prompt_eval_duration", "eval_duration"]);
    assert.ok(data.model === model.name && data.done === true &&
      (data.done_reason === "stop" || data.done_reason === "length"), "Missing final local result");
    const message = data.message;
    object(message);
    fields(message, ["role", "content"], ["tool_calls"]);
    assert.ok(message.role === "assistant" && typeof message.content === "string", "Invalid assistant reply");
    const { prompt_eval_count: inputTokens, prompt_eval_cached_count: cachedTokens, eval_count: outputTokens } = data;
    assert.ok(typeof inputTokens === "number" && typeof cachedTokens === "number" && typeof outputTokens === "number",
      "Missing local usage");
    phase = "reply";
    return { message, finish: data.done_reason, inputTokens, cachedTokens, outputTokens } as const;
  }
  async function confirm() {
    assert.ok(phase === "reply", "Missing local generation");
    phase = "busy";
    await verify(true);
    phase = "idle";
  }
  return { prepare, chat, confirm };
}
