import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { localOllama } from "../../docs/tests/ollama-run-runtime.mjs";

process.env.NO_PROXY = process.env.no_proxy = "*";
const post = model => ({ method: "POST", body: JSON.stringify({ model, input: ["synthetic"] }), redirect: "error" });

test("Ollama UI fixture refuses remote models, changed weights, forwarded credentials and redirects", { timeout: 15_000 }, async t => {
  const mode = { current: "local" };
  const calls = [];
  const http = createServer(async (request, response) => {
    let data = "";
    for await (const part of request) data += part;
    const body = data && JSON.parse(data);
    calls.push({ path: request.url, authorization: request.headers.authorization, body });
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/tags") {
      return response.end(JSON.stringify({ models: ["chat", "embed"].map(name => ({
        name, digest: (mode.current === "changed" ? "b" : "a").repeat(64),
        remote_model: mode.current === "cloud-tag" ? "remote" : undefined,
      })) }));
    }
    if (request.url === "/api/show") return response.end(JSON.stringify({
      capabilities: [body.model === "chat" || mode.current === "wrong-engine" ? "completion" : "embedding"],
      remote_host: mode.current === "cloud-show" ? "https://example.invalid" : undefined,
    }));
    if (request.url === "/v1/chat/completions") return response.writeHead(307, { location: "/do-not-follow" }).end();
    response.end("{}");
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => new Promise(resolve => http.close(resolve)));
  const start = async () => {
    const local = await localOllama({ port: http.address().port, chatModel: "chat", embeddingModel: "embed" });
    t.after(() => local.close());
    return local;
  };
  for (const value of ["cloud-tag", "cloud-show", "wrong-engine"]) {
    mode.current = value;
    await assert.rejects(start(), /local .* model is required/);
  }
  mode.current = "local";
  const local = await start();
  const endpoint = local.endpoint;
  const marker = calls.length;
  assert.equal((await fetch(endpoint + "/embeddings", post("chat"))).status, 400);
  assert.equal((await fetch(endpoint + "/unexpected", post("embed"))).status, 404);
  assert.equal((await fetch(endpoint + "/embeddings")).status, 404);
  assert.equal(calls.length, marker);
  assert.throws(() => local.injectOnce("/unexpected", "hold"));
  const refused = local.injectOnce("/v1/embeddings", "reject");
  assert.equal((await fetch(endpoint + "/embeddings", post("embed"))).status, 503);
  await (await refused).closed;
  const held = local.injectOnce("/v1/chat/completions", "hold");
  assert.throws(() => local.injectOnce("/v1/embeddings", "reject"));
  const controller = new AbortController();
  const waiting = fetch(endpoint + "/chat/completions", { ...post("chat"), signal: controller.signal });
  const { closed } = await held;
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  await closed;
  assert.equal(calls.length, marker);
  assert.deepEqual(local.calls.map(call => call.injected), ["reject", "hold"]);
  assert.equal((await fetch(endpoint + "/embeddings", {
    ...post("embed"), headers: { authorization: "Bearer test-only" },
  })).status, 200);
  assert.equal(calls.at(-1).authorization, undefined);
  assert.equal((await fetch(endpoint + "/chat/completions", post("chat"))).status, 502);
  assert.equal(calls.some(item => item.path === "/do-not-follow"), false);
  mode.current = "changed";
  await assert.rejects(local.checkModels(), /changed during the test/);
});
