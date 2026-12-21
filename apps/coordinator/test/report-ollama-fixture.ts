import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { localVersion } from "../../../scripts/lib/offline-ollama.js";
import { models, study } from "../../../scripts/lib/report-profile-study.js";
import { privatePath } from "../../../scripts/lib/report-repair-journal.js";

const model = models[0];
export const refusal = JSON.stringify({ schemaVersion: "business-report.v1", status: "insufficient", summary: "Нет данных",
  claims: [], calculations: [], artifactRefs: [], limitations: ["Пропуск"] });

export function fresh(t: TestContext) {
  const name = "test-" + randomUUID() + ".jsonl";
  const path = privatePath(name);
  assert.ok(!existsSync(path));
  t.after(() => {
    // The target may already be gone when cleaning up the symlink test.
    if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  });
  return name;
}

export async function reportModel(t: TestContext, options: {
  rejectFirst?: "tools" | "oversize" | "counters";
  firstMalformed?: boolean; loseAtCheck?: number; dropAtCall?: number; limitAtCall?: number;
} = {}) {
  const counts = { checks: 0, calls: 0, requests: 0 };
  const server = createServer((req, res) => {
    counts.requests++;
    req.resume();
    let result: object;
    switch (req.url) {
      case "/api/status": result = { cloud: { disabled: true } }; break;
      case "/api/version": result = { version: localVersion }; break;
      case "/api/tags": result = { models: [model] }; break;
      case "/api/generate": result = { model: model.name, response: "", done: true, done_reason: "load" }; break;
      case "/api/ps": {
        counts.checks++;
        result = { models: counts.checks === options.loseAtCheck ? [] : [{ ...model, context_length: study.contextWindow }] };
        break;
      }
      case "/api/chat": {
        counts.calls++;
        if (counts.calls === options.dropAtCall) { res.destroy(); return; }
        const fault = counts.calls === 1 ? options.rejectFirst : undefined;
        const content = fault === "oversize" ? "x".repeat(65_537) : options.firstMalformed && counts.calls === 1 ? "{" : refusal;
        result = { model: model.name, message: { role: "assistant", content,
          ...(fault === "tools" ? { tool_calls: [] } : {}) }, done: true,
          done_reason: counts.calls === options.limitAtCall ? "length" : "stop",
          prompt_eval_count: 80, prompt_eval_cached_count: fault === "counters" ? 81 : 15, eval_count: 22 };
        break;
      }
      default: res.writeHead(400).end(); return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  const addr = server.listen(0, "127.0.0.1");
  await once(addr, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { port: address.port, counts };
}
