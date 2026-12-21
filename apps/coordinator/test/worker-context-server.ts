import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { localVersion } from "../../../scripts/lib/offline-ollama.js";
import { models, study } from "../../../scripts/lib/report-profile-study.js";
import { localContextComparisons, type ContextEvent } from "../../../scripts/lib/worker-context-local.js";

const model = models[0];
const selection = { role: "assistant", content: "", tool_calls: [
  { id: "demo", function: { index: 0, name: "ledger__reserved", arguments: { ref: "R01" } } },
] };
const answer = { role: "assistant", content: '{"ref":"R01","value":13,"result":69,"sources":["K1","K3"]}' };

export async function fixture(t: TestContext, fail: "none" | "missing" | "beforeRead" | "afterRead" | "revision" | "journal" | "argument" | "counter" | "index" = "none") {
  const requests: string[] = [];
  const events: ContextEvent[] = [];
  let checks = 0, generations = 0;
  const server = createServer((req, res) => {
    req.resume();
    const path = req.url!;
    requests.push(path);
    let result: object;
    switch (path) {
      case "/api/status": result = { cloud: { disabled: true } }; break;
      case "/api/version": result = { version: localVersion }; break;
      case "/api/tags": result = { models: [model] }; break;
      case "/api/generate": result = { model: model.name, response: "", done: true, done_reason: "load" }; break;
      case "/api/ps":
        checks++;
        const lost = fail === "beforeRead" && checks === 2 || fail === "afterRead" && checks === 3 ||
          fail === "revision" && checks === 4;
        result = { models: lost ? [] : [{ ...model, context_length: study.contextWindow }] };
        break;
      case "/api/chat":
        generations++;
        const message = fail === "argument" && generations <= 2
          ? { ...selection, tool_calls: [{ id: "demo", function: { index: 0, name: "ledger__reserved",
              arguments: generations === 1 ? { ref: "R01", extra: -1 } : { ref: 0.5 } } }] }
          : generations % 2 ? selection : answer;
        result = { model: model.name, message, done: true, done_reason: "stop",
          prompt_eval_count: 50, prompt_eval_cached_count: 10, eval_count: fail === "missing" && generations === 2 ? undefined : 15 };
        break;
      default: res.writeHead(404).end(); return;
    }
    let body = JSON.stringify(result);
    if (fail === "counter") body = body.replace('"eval_count":15', '"eval_count":15.0');
    if (fail === "index") body = body.replace('"index":0', '"index":-0');
    res.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const run = localContextComparisons(address.port, event => {
    if (fail === "journal" && event.event === "dispatch" && event.turn === "answer") throw new Error("cannot write");
    events.push(event);
    if (event.event === "reply") event.message.content = "mutated observer copy";
  });
  return { run, requests, events, port: address.port };
}
