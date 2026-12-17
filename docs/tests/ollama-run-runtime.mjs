import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

// Only installed local models are eligible. A tag can refer to cloud execution.
export async function localOllama({ port, chatModel, embeddingModel, nativeEmbeddings = false }) {
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, "Invalid local Ollama port");
  const origin = `http://127.0.0.1:${port}`;
  const post = body => ({ method: "POST", headers: { "Content-Type": "application/json" }, body });
  const call = (resource, options, timeout = 5000) => fetch(origin + resource, {
    ...options, redirect: "error", signal: AbortSignal.timeout(timeout),
  });

  const weights = new Map();
  async function checkModels() {
    const catalog = await call("/api/tags");
    assert.ok(catalog.ok, "Start a local Ollama instance before running this test");
    const { models } = await catalog.json();
    for (const [name, capability] of [[chatModel, "completion"], [embeddingModel, "embedding"]]) {
      const tag = models.find(model => model.name === name);
      assert.match(tag?.digest ?? "", /^[a-f0-9]{64}$/, `Install ${name} locally before running this test`);
      const response = await call("/api/show", post(JSON.stringify({ model: name })));
      assert.ok(response.ok);
      const show = await response.json();
      assert.ok(!tag.remote_host && !tag.remote_model && !show.remote_host && !show.remote_model
        && Array.isArray(show.capabilities) && show.capabilities.includes(capability), `A local ${capability} model is required`);
      if (!weights.has(name)) {
        weights.set(name, tag.digest);
        console.log("Model", name, tag.digest);
      }
      assert.equal(tag.digest, weights.get(name), "Ollama model changed during the test");
    }
  }
  await checkModels();

  // Observe actual calls. Do not forward arbitrary URLs, redirects, headers or credentials.
  const calls = [];
  const generations = [];
  const routes = new Map([[nativeEmbeddings ? "/api/embed" : "/v1/embeddings", embeddingModel],
    ["/v1/chat/completions", chatModel]]);
  let fault = null;
  function injectOnce(path, mode) {
    assert.ok(routes.has(path) && (["reject", "hold"].includes(mode) || (path === "/api/embed" && mode === "limit")) && !fault);
    const { promise, resolve } = Promise.withResolvers();
    fault = { path, mode, resolve };
    return promise;
  }
  const gateway = createServer(async (request, response) => {
    try {
      const model = routes.get(request.url);
      if (!model || request.method !== "POST") return response.writeHead(404).end();
      let raw = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > 1_000_000) return response.writeHead(413).end();
      }
      const payload = JSON.parse(raw);
      if (payload.model !== model) return response.writeHead(400).end();
      if (request.url === "/api/embed") {
        assert.equal(request.headers.authorization, undefined);
        assert.ok(Array.isArray(payload.input) && payload.input.length);
        assert.deepEqual(payload, { model, input: payload.input, truncate: false, options: { num_ctx: 2048 } });
      }
      if (fault?.path === request.url) {
        const { resolve, mode } = fault;
        fault = null;
        const closed = new Promise(done => response.once("close", () => done()));
        calls.push({ model, path: request.url, status: mode === "hold" ? null : mode === "limit" ? 400 : 503, injected: mode });
        resolve({ closed });
        if (mode === "hold") return;
        if (mode === "limit") return response.writeHead(400, { "Content-Type": "application/json" })
          .end(JSON.stringify({ error: "the input length exceeds the context length" }));
        return response.writeHead(503, { "Content-Type": "application/json" })
          .end(JSON.stringify({ error: "private-provider-body" }));
      }
      const result = await call(request.url, post(raw), 150_000);
      const body = await result.arrayBuffer();
      if (request.url === "/v1/chat/completions" && result.ok) {
        const answer = JSON.parse(Buffer.from(body).toString("utf8"));
        generations.push({ reserve: JSON.parse(raw).max_tokens, finish: answer.choices?.[0]?.finish_reason });
      }
      calls.push({ model, path: request.url, status: result.status });
      response.writeHead(result.status, { "Content-Type": "application/json" });
      response.end(Buffer.from(body));
    } catch {
      response.writeHead(502).end();
    }
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  return {
    endpoint: `http://127.0.0.1:${gateway.address().port}/v1`, calls, generations, checkModels, injectOnce,
    async close() {
      gateway.closeAllConnections();
      await new Promise(resolve => gateway.close(resolve));
    },
  };
}
