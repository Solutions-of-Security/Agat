import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import dns from "node:dns/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import http from "node:http";
import test from "node:test";

import { AgatStore } from "../src/database.js";
import { checkGenerationUsage, generationBudget, ModelContextError, parseModelJson } from "../src/model-context.js";
import { runServerModel } from "../src/model-executor.js";
import { adapters, prepareGeneration, type ProviderConfig } from "../src/model-providers.js";
import { pinned } from "../src/model-connections.js";
import { setModelPolicy } from "../src/model-transfer-policy.js";

const limits = (limit: ModelContextError["limit"]) => (error: unknown) =>
  error instanceof ModelContextError && error.limit === limit;
const messages = [{ role: "system" as const, content: "Проверь сумму 🔍" }, { role: "user" as const, content: "123\n45" }];
const reply = { choices: [{ finish_reason: "stop", message: { content: "ok" } }] };

test("every provider measures the exact serialized bytes including policy, escaping and reply reserve", () => {
  for (const provider of ["openai-compatible", "openrouter", "anthropic", "ollama"] as const) {
    const config: ProviderConfig = { provider, model: "fixture", endpoint: "", upstream: "vendor",
      contextWindow: 4096, maxTokens: 512, inputMicros:2, outputMicros:7 };
    const { body, budget } = prepareGeneration(config, messages);
    assert.deepEqual(JSON.parse(body), adapters[provider].request(config, messages));
    assert.equal(budget.requestBytes, Buffer.byteLength(body));
    assert.ok(body.length < budget.requestBytes);
    const edge = Buffer.byteLength(body) + 512 + 32 + 512;
    assert.equal(budget.estimatedInputTokens + budget.maxTokens, edge);
    // The four-digit context length in the Ollama body stays the same size.
    assert.equal(prepareGeneration({ ...config, contextWindow: edge }, messages).budget.contextWindow, edge);
    assert.throws(() => prepareGeneration({ ...config, contextWindow: edge - 1 }, messages), limits("model_input"));
    assert.throws(() => prepareGeneration({ ...config, contextWindow: edge },
      [messages[0]!, { ...messages[1]!, content: "123\n45!" }]), limits("model_input"));
  }
});

test("the JSON receipt rejects invalid UTF-8 and duplicate or escaped aliases, while ignoring quoted syntax", () => {
  const parse = (s: string) => parseModelJson(Buffer.from(s));
  const valid = { one: [{ key: "string with : , \" { and \\ " }, { key: "OK" }], two: null };
  assert.deepEqual(parse(JSON.stringify(valid)), valid);
  for (const bad of ['{"x":', '{"k":1,"k":2}', '{"message":[{"usage":1,"\\u0075sage"\t:2}]}',
    '{"stop_reason":"max_tokens","stop_reason":"end_turn"}']) assert.throws(() => parse(bad), limits("incomplete_output"));
  assert.throws(() => parseModelJson(Buffer.from([34, 255, 34])), limits("incomplete_output"));
  assert.throws(() => parse('{"content":"\\udc00"}'), limits("incomplete_output"));
  assert.deepEqual(parse('{"content":"\\ud83d\\ude42"}'), { content:"🙂" });
});

test("text adapters require one complete answer with no mixed action or refusal", () => {
  const parse = adapters["openai-compatible"].parse;
  const choice = reply.choices[0]!;
  assert.equal(parse(reply).text, "ok");
  assert.equal(parse(reply).outputTokens, undefined);
  for (const change of [{ role: "user" }, { tool_calls: [{}] }, { refusal: "no" }, { function_call: {} },
    { content: "" }, { content: "\ud800" }]) {
    assert.throws(() => parse({ choices: [{ ...choice, message: { content: "ok", ...change } }] }), limits("incomplete_output"));
  }
  for (const choices of [[], [choice, choice], [{ ...choice, finish_reason: null }], [{ ...choice, delta: {} }]]) {
    assert.throws(() => parse({ choices }), limits("incomplete_output"));
  }
  for (const finish_reason of ["length", "max_tokens"]) {
    assert.throws(() => parse({ choices: [{ ...choice, finish_reason }] }), limits("model_output"));
  }
  const native = (fields: Record<string, unknown>) => adapters.openrouter.parse({ choices: [{ ...choice, ...fields }] });
  assert.equal(native({ native_finish_reason: "end_turn" }).text, "ok");
  assert.throws(() => native({ native_finish_reason: "length" }), limits("model_output"));
  assert.throws(() => native({ native_finish_reason: "MAX_TOKENS" }), limits("model_output"));
  assert.throws(() => native({ native_finish_reason: "tool_use" }), limits("incomplete_output"));
  assert.throws(() => native({ error: { code: 1 } }), limits("incomplete_output"));
  const ollama = { done: true, done_reason: "stop", message: choice.message };
  assert.equal(adapters.ollama.parse(ollama).text, "ok");
  assert.throws(() => adapters.ollama.parse({ ...ollama, done_reason: undefined }), limits("incomplete_output"));
  assert.throws(() => adapters.ollama.parse({ ...ollama, done_reason: "length" }), limits("model_output"));
  assert.throws(() => adapters.ollama.parse({ ...ollama, message: { content: "ok", tool_calls: [{}] } }), limits("incomplete_output"));
  const claude = { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] };
  assert.throws(() => adapters.anthropic.parse({ ...claude, content: [...claude.content, { type: "tool_use" }] }), limits("incomplete_output"));
  assert.throws(() => adapters.anthropic.parse({ ...claude, stop_reason: "max_tokens" }), limits("model_output"));
  for (const usage of [{ cache_read_input_tokens: 1025, output_tokens: 1 }, { cache_creation_input_tokens: 1 }]) {
    assert.throws(() => adapters.anthropic.parse({ ...claude, usage }), limits("incomplete_output"));
  }
  assert.equal(adapters.anthropic.parse({ ...claude, usage: {
    input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 5,
  } }).inputTokens, 9);
});

test("provider receipts round original decimal cost upward and require whole token counts",()=>{
  const raw=(usage:string,extra="")=>parseModelJson(Buffer.from(`{"usage":{${usage}}${extra}}`)) as Record<string,unknown>;
  const amount=(cost:string)=>adapters.openrouter.receipt(raw('"cost":'+cost)).costMicros;
  for (const [text,expected] of [
    ["0.0e+500",0],["1e-400",1],["9E-999999999999999999999",1],["123e-6",123],
    ["0.00012300000000000000001",124],["0.00012299999999999999999",123],
    ["9007199254.740991",Number.MAX_SAFE_INTEGER],["9007199254740990.1E-6",Number.MAX_SAFE_INTEGER],
    ["1."+"0".repeat(5000)+"1",1000001],
  ] as const) assert.equal(amount(text),expected,text);
  for (const cost of ["-0","-1e-400","9007199254.74099101","1e400","1e999999999999999999"]) {
    assert.throws(()=>amount(cost),limits("incomplete_output"),cost);
  }
  for (const count of ["1.00000000000000001","2.99999999999999999","1e-400","-1e-400","-0","9007199254740992"]) {
    for (const key of ["input_tokens","output_tokens","prompt_tokens","completion_tokens","total_tokens"]) {
      assert.throws(()=>adapters["openai-compatible"].receipt(raw(JSON.stringify(key)+":"+count)),limits("incomplete_output"));
    }
    for (const key of ["input_tokens","output_tokens","cache_creation_input_tokens","cache_read_input_tokens"]) {
      assert.throws(()=>adapters.anthropic.receipt(raw((key==="input_tokens"?"":'"input_tokens":3,')+'"'+key+'":'+count)),limits("incomplete_output"));
    }
    for (const key of ["prompt_eval_count","eval_count"]) {
      assert.throws(()=>adapters.ollama.receipt(raw("",',"'+key+'":'+count)),limits("incomplete_output"));
    }
  }
  const claude=adapters.anthropic.receipt(raw('"input_tokens":1.0,"cache_creation_input_tokens":10e-1,"cache_read_input_tokens":1.0,"output_tokens":10e-1'));
  assert.equal(claude.inputTokens,3);
  assert.equal(claude.outputTokens,1);
  const local=adapters.ollama.receipt(raw("",',"prompt_eval_count":10e-1,"eval_count":1.0'));
  assert.equal(local.inputTokens,1);
  assert.equal(local.outputTokens,1);
  const usage=raw('"cost":1e-400').usage as Record<string,unknown>;
  assert.equal(adapters.openrouter.receipt({usage:{...usage}}).costMicros,1);
  usage.cost=1;
  assert.equal(adapters.openrouter.receipt({usage}).costMicros,1_000_000);
  assert.throws(()=>adapters.openrouter.receipt({usage:{cost:{source:"1e-400"}}}),limits("incomplete_output"));
  const result=adapters.openrouter.receipt(raw('"prompt_tokens":1.0,"input_tokens":10e-1,"output_tokens":5e0,"total_tokens":0.6E1,'
    +'"\\u0063ost":0.0000010000000000000001',',"metadata":{"cost":-1,"total_tokens":1.1}'));
  assert.equal(result.inputTokens,1);
  assert.equal(result.outputTokens,5);
  assert.equal(result.totalTokens,6);
  assert.equal(result.costMicros,2);
  assert.throws(()=>adapters.openrouter.receipt(raw('"input_tokens":1,"prompt_tokens":1.0000000000000001')),limits("incomplete_output"));
  assert.throws(()=>adapters.openrouter.receipt(raw('"cost":0,"\\u0063ost":0.1')),limits("incomplete_output"));
});

test("receipt numbers are scoped to the root and usage, without walking unrelated arrays recursively",()=>{
  const parse=(text:string)=>parseModelJson(Buffer.from(text)) as Record<string,unknown>;
  const nested="[".repeat(5_000)+'{"cost":0,"eval_count":2}'+"]".repeat(5_000);
  const body=parse(`{"cost":7,"meta":${nested},"\\u0075sage":{"cost" : \n 1e-400 , "extra":{"cost":0}},
    "more":[{"cost":9}],"other":{"cost":3},"eval_count":5.00000000000000001}`);
  assert.equal(adapters.openrouter.receipt(body).costMicros,1);
  assert.throws(()=>adapters.ollama.receipt(body),limits("incomplete_output"));
  const catalogue=parseModelJson(Buffer.from(`{"models":[],"metadata":${nested}}`),false) as Record<string,unknown>;
  assert.deepEqual(catalogue.models,[]);
});

test("reported counts must agree with one another and fit both limits, missing counts remain unknown", () => {
  const budget = generationBudget("{}", 2, 80, 1024);
  const parse = (usage: unknown) => adapters.openrouter.parse({ ...reply, usage });
  for (const usage of [false, [], "1", { cost: -1 }, { cost: Infinity }, { prompt_tokens: -1 },
    { output_tokens: "10" }, { completion_tokens: 1.2 }, { completion_tokens: 2, output_tokens: 1 },
    { prompt_tokens: 1, input_tokens: 2 }, { completion_tokens: 2, total_tokens: 1 },
    { input_tokens: 3, output_tokens: 2, total_tokens: 4 }]) assert.throws(() => parse(usage), limits("incomplete_output"));
  assert.equal(parse({ prompt_tokens: 4 }).outputTokens, undefined);
  assert.equal(parse({ total_tokens: 7, output_tokens: 3 }).inputTokens, 4);
  assert.equal(parse({ total_tokens: 7, input_tokens: 4 }).outputTokens, 3);
  for (const [cost, micros] of [[0, 0], [0.01, 10000], [0.000123, 123], [0.0001231, 124], [1e-7, 1], [1.04e-5, 11]]) {
    assert.equal(parse({ cost }).costMicros, micros);
  }
  checkGenerationUsage(budget, parse({ prompt_tokens: 944, completion_tokens: 80, total_tokens: 1024 }));
  assert.throws(() => checkGenerationUsage(budget, parse({ input_tokens: 945 })), limits("model_input"));
  assert.throws(() => checkGenerationUsage(budget, parse({ output_tokens: 81 })), limits("model_output"));
  assert.throws(() => checkGenerationUsage(budget, parse({ total_tokens: 1025 })), limits("model_output"));
});

test("limits are pinned to a revision and existing connections get the conservative default without rewriting them", t => {
  const endpoint = "http://127.0.0.1:11434";
  const store = new AgatStore(":memory:", { seedDemo: false, modelEndpoints: [endpoint] });
  t.after(() => store.close());
  const input = { provider: "ollama", name: "Window", model: "alpha", endpoint };
  const registry = store.modelConnections;
  for (const invalid of [
    { contextWindow: null }, { contextWindow: "2000" }, { contextWindow: 1 }, { contextWindow: 2_000_001 },
    { contextWindow: 1024 }, { maxTokens: 0 }, { maxTokens: null }, { maxTokens: 1.2 }, { maxTokens: 32_769 },
  ]) assert.throws(() => registry.create("default", { ...input, ...invalid }, "owner"), /окно/);
  const c = registry.create("default", input, "owner");
  const raw = JSON.parse(String(store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(c.id)?.config_json));
  delete raw.contextWindow;
  store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(JSON.stringify(raw), c.id);
  const old = registry.resolve("default", pinned(c));
  assert.equal(old.contextWindow, 16_384);
  assert.equal(old.maxTokens, 1024);
  assert.doesNotMatch(String(store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(c.id)?.config_json), /contextWindow/);
  assert.throws(() => registry.update("default", c.id, { revision: 1, contextWindow: 1024 }, "owner"), /окно/);
  const updated = registry.update("default", c.id, { revision: 1, contextWindow: 32_768, maxTokens: 4096 }, "owner");
  assert.equal(updated.contextWindow, 32_768);
  assert.equal(updated.maxTokens, 4096);
  assert.equal(updated.revision, 2);
  assert.throws(() => registry.resolve("default", pinned(old)), /версия/);
  assert.throws(() => registry.update("default", c.id, { revision: 1, maxTokens: 42 }, "owner"), /версию/);
  assert.equal(registry.resolve("default", pinned(updated)).maxTokens, 4096);
});

test("an oversized paid request fails before reservation, transport or follow-up even with consent", async t => {
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "test-credentials-key-for-connection",
    modelEndpoints: ["https://openrouter.ai/api/v1"] });
  t.after(() => store.close());
  const registry = store.modelConnections;
  const c = registry.create("default", { name: "Cloud", provider: "openrouter", model: "vendor/fixture", upstream: "vendor",
    apiKey: "synthetic-key", budgetMicros: 1, contextWindow: 1024, maxTokens: 512, inputMicros: 1, outputMicros: 1 }, "owner");
  // A second independent gate guarantees no external send even if admission regresses.
  registry.limits("default", { budgetMicros: 0, runMicros: 0 }, "owner");
  const id = store.createAgent({ name: "Writer", role: "Test", model: c.reference, systemPrompt: "Reply" }).id;
  const run = store.createRun({ name: "Check", agentIds: [String(id)], input: "example".repeat(120),
    publicModelContext: [pinned(c)], approvalRequired: false });
  assert.equal((await runServerModel(store))?.reason, "lease.failed");
  const failure = (store.getRunTrace(run.id)!.events as Array<{type: string; data: Record<string, unknown>}>)
    .find(event => event.type === "stage.failed");
  assert.equal(failure?.data.contextLimit, "model_input");
  assert.equal(registry.summary("default").calls.length, 0);
  assert.equal(registry.summary("default").spentMicros, 0);
  assert.equal(store.leaseServerModel(), null);
});

test("a bad receipt terminates a stage after a single HTTP send and never feeds partial text to another stage", async t => {
  const bodies: Buffer[] = [];
  let next = Buffer.from("{}");
  let httpStatus = 200, range = false;
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(part);
    bodies.push(Buffer.concat(chunks));
    response.writeHead(httpStatus, { "content-type": "application/json", ...(range && {"content-range":"bytes 0-99/200"}) });
    response.end(next);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const endpoint = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const store = new AgatStore(":memory:", { seedDemo: false, modelEndpoints: [endpoint] });
  t.after(() => store.close());
  const registry = store.modelConnections;
  const c = registry.create("default", { name: "Loopback", endpoint, provider: "openai-compatible", model: "fixture",
    contextWindow: 4096, maxTokens: 200 }, "owner");
  const agentIds = ["Author", "Reviewer"].map(name => String(store.createAgent({
    name, role: name, systemPrompt: "Пиши кратко", model: c.reference,
  }).id));
  const privateText = "partial-do-not-use";
  const partial = { choices: [{ finish_reason: "stop", message: { content: privateText } }] };
  const cases = [
    ["model_output", JSON.stringify({ choices: [{ finish_reason: "length", message: { content: privateText } }] })],
    ["model_output", JSON.stringify({ ...partial, usage: { completion_tokens: 201 } })],
    ["model_input", JSON.stringify({ ...partial, usage: { prompt_tokens: 3897 } })],
    ["incomplete_output", JSON.stringify({ ...partial, usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 12 } })],
    ["incomplete_output", JSON.stringify(partial).replace('"stop"', '"length","finish_reason":"stop"')],
    ["incomplete_output", Buffer.from([0xff, 0x00])],
    ["incomplete_output", JSON.stringify(partial), 206, false],
    ["incomplete_output", JSON.stringify(partial), 200, true],
  ] as const;
  for (const [reason, invalid, status=200, partialRange=false] of cases) {
    httpStatus = status;
    range = partialRange;
    next = Buffer.from(invalid);
    const before = bodies.length;
    const run = store.createRun({ name: "Incomplete", agentIds, input: "Данные", approvalRequired: false });
    assert.equal((await runServerModel(store))?.reason, "lease.failed");
    assert.equal(await runServerModel(store), null);
    assert.equal(bodies.length, before + 1);
    const payload = bodies.at(-1)!;
    assert.equal(JSON.parse(payload.toString()).max_tokens, 200);
    const trace = store.getRunTrace(run.id)!;
    const failure = (trace.events as Array<{type: string; data: Record<string, unknown>}>).find(event => event.type === "stage.failed");
    assert.equal(failure?.data.contextLimit, reason);
    const call = registry.summary("default").calls.find(entry => entry.run_id === run.id)!;
    assert.equal(call.details.contextLimit, reason);
    assert.equal(call.details.budget.requestBytes, payload.byteLength);
    assert.equal(call.details.budget.estimatedInputTokens, payload.byteLength + 544);
    assert.equal(call.status, reason === "incomplete_output" ? "failed_unknown" : "failed_settled");
    assert.equal(call.charged_micros, 0);
    assert.doesNotMatch(JSON.stringify([trace, call]), new RegExp(privateText));
    assert.equal(store.db.prepare("SELECT id FROM stages WHERE run_id=? AND output IS NOT NULL").all(run.id).length, 0);
  }
});

test("a paid call reconciles a valid receipt once even on truncation and retains the reserve for uncertain spend", async t => {
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "test-credentials-key-for-connection",
    modelEndpoints: ["https://openrouter.ai/api/v1"] });
  const registry = store.modelConnections;
  const c = registry.create("default", { name: "Cloud", provider: "openrouter", model: "vendor/fixture", upstream: "vendor",
    apiKey: "synthetic-test-key", budgetMicros: 100_000, contextWindow: 4096, maxTokens: 128, inputMicros: 1, outputMicros: 1 }, "owner");
  registry.limits("default", { budgetMicros: 100_000, runMicros: 10_000 }, "owner");
  const agent = store.createAgent({ name: "Cloud", role: "Test", model: c.reference, systemPrompt: "Reply" });
  let sends = 0;
  let receipt: unknown;
  let statusCode = 200;
  let partial = false;
  let onLookup: (() => void) | undefined;
  const original = dns.lookup;
  const originalRequest = https.request;
  t.after(() => {
    https.request = originalRequest;
    dns.lookup = original;
    syncBuiltinESMExports();
    store.close();
  });
  // Exercise the production reservation, dispatch and status paths. Neither
  // lookup nor HTTPS goes to a live service. Do not change the transport policy.
  https.request = ((_options: unknown, callback: (response: EventEmitter) => void) => {
    sends++;
    return Object.assign(new EventEmitter(), {
      setTimeout() {}, write() {},
      end() {
        const response = Object.assign(new EventEmitter(), { statusCode, headers: partial ? {"content-range":"bytes 0-12/90"} : {} });
        callback(response);
        response.emit("data", Buffer.from(typeof receipt === "string" ? receipt : JSON.stringify(receipt)));
        response.emit("end");
      },
    });
  }) as typeof https.request;
  dns.lookup = (async () => {
    onLookup?.();
    return [{ address: "2001:4860:abcd::1", family: 6 }];
  }) as typeof dns.lookup;
  syncBuiltinESMExports();

  const run = () => store.createRun({ name: "Invoice", agentIds: [String(agent.id)], input: "example",
    publicModelContext: [pinned(c)], approvalRequired: false });
  const expectedReserve = 4096 + 128;
  const reservation = {kind:"tokens",reservedMicros:expectedReserve,inputLimit:4096,outputLimit:128,inputMicros:1,outputMicros:1};
  // A small prompt used to pass this limit. Refuse before opening a connection.
  registry.limits("default",{revision:1,budgetMicros:100_000,runMicros:expectedReserve-1},"owner");
  let lookups = 0;
  onLookup = () => { lookups++; };
  run();
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(lookups,0);
  assert.equal(sends,0);
  assert.deepEqual(registry.summary("default").calls,[]);
  registry.limits("default",{revision:2,budgetMicros:100_000,runMicros:expectedReserve},"owner");
  onLookup = () => {
    const pending = registry.summary("default").calls.filter(row=>row.status==="reserved");
    assert.equal(pending.length,1);
    assert.deepEqual(pending[0]!.details.reservation,reservation);
    assert.equal(pending[0]!.charged_micros,expectedReserve);
  };
  for (const [reason, output, cost, expectedStatus, charged, content = "result"] of [
    ["length", 128, 0.002, "failed_settled", 2000],
    ["stop", 129, 0.002, "failed_settled", 2000],
    ["length", 128, undefined, "failed_settled", 138],
    ["length", 128, 0.000123, "failed_settled", 123],
    ["stop", 80, 0.002, "settled", 2000],
    ["stop", 80, 0.006, "settled", 6000],
    ["stop", undefined, undefined, "unknown", expectedReserve],
    ["stop", 80, 0.002, "failed_settled", 2000, "result\0tail"],
    ["stop", undefined, undefined, "failed_unknown", expectedReserve, "result\0tail"],
    ["stop", -1, undefined, "failed_unknown", expectedReserve],
  ] as const) {
    const before = registry.summary("default").spentMicros;
    assert.ok(typeof before === "number");
    const count = sends;
    receipt = { id: "receipt-123", choices: [{ finish_reason: reason, message: { content } }],
      usage: output === undefined ? undefined : { prompt_tokens: 10, completion_tokens: output, total_tokens: 10 + output, cost } };
    const started = run();
    assert.equal((await runServerModel(store))?.reason, (expectedStatus === "settled" || expectedStatus === "unknown") ? "lease.completed" : "lease.failed");
    assert.equal(await runServerModel(store), null);
    assert.equal(sends, count + 1);
    const summary = registry.summary("default");
    assert.equal(summary.spentMicros, before + charged);
    const [call, extra] = summary.calls.filter(row => row.run_id === started.id);
    assert.equal(extra, undefined);
    assert.equal(call!.status, expectedStatus);
    assert.equal(call!.charged_micros, charged);
    assert.deepEqual(call!.details.reservation,reservation);
    if (output !== undefined && output > 0) {
      assert.equal(call!.details.requestId, "receipt-123");
      assert.equal(call!.details.outputTokens, output);
      assert.equal(call!.details.inputTokens, 10);
    }
    assert.doesNotMatch(JSON.stringify(call), /synthetic-test-key|example|result/);
  }
  for (const [http,usage,expected,charged] of [
    [200,'"cost":1e-400',"settled",1],
    [200,'"cost":0.00012300000000000000001',"settled",124],
    [200,'"prompt_tokens":1.00000000000000001,"completion_tokens":1',"failed_unknown",expectedReserve],
    [200,'"cost":-1e-400,"prompt_tokens":1,"completion_tokens":1',"failed_unknown",expectedReserve],
    [429,'"cost":0.00012300000000000000001',"failed_settled",124],
    [429,'"cost":-1e-400',"failed_unknown",expectedReserve],
    [200,'"cost":0.00001,"input_tokens":1.00000000000000001',"failed_unknown",expectedReserve],
    [429,'"cost":0.00001,"output_tokens":1e-400',"failed_unknown",expectedReserve],
  ] as const) {
    statusCode=http;
    receipt=`{"choices":[{"finish_reason":"stop","message":{"content":"result"}}],"usage":{${usage}}}`;
    const count=sends, before=registry.summary("default").spentMicros;
    assert.ok(typeof before==="number");
    const started=run();
    assert.equal((await runServerModel(store))?.reason,expected==="settled"?"lease.completed":"lease.failed");
    assert.equal(await runServerModel(store),null);
    const summary=registry.summary("default");
    const call=summary.calls.find(item=>item.run_id===started.id)!;
    assert.equal(call.status,expected);
    assert.equal(call.charged_micros,charged);
    assert.equal(summary.spentMicros,before+charged);
    assert.equal(sends,count+1);
  }
  statusCode = 400;
  const rejection = {id:"billable",error:{message:"private error text"},usage:{cost:0.006}};
  for (const [body, incomplete, known] of [
    [rejection,false,true],
    [rejection,true,false],
    ['{"id":"duplicate","usage":{"cost":0,"cost":1}}',false,false],
    [{...rejection,usage:{cost:-1}},false,false],
    [{...rejection,id:"synthetic-test-key"},false,false],
  ] as const) {
    partial = incomplete;
    receipt = body;
    const started = run();
    const before = registry.summary("default").spentMicros;
    assert.ok(typeof before === "number");
    assert.equal((await runServerModel(store))?.reason,"lease.failed");
    const summary = registry.summary("default");
    const call = summary.calls.find(item=>item.run_id===started.id)!;
    assert.equal(call.status,known ? "failed_settled" : "failed_unknown");
    assert.equal(call.charged_micros,known ? 6000 : expectedReserve);
    assert.equal(summary.spentMicros,before + (known ? 6000 : expectedReserve));
    assert.equal(call.details.requestId,known ? "billable" : undefined);
    assert.doesNotMatch(JSON.stringify(call),/private error text|synthetic-test-key/);
  }
  statusCode = 200;
  const withdrawn = run();
  const priorSends = sends;
  const priorSpend = registry.summary("default").spentMicros;
  onLookup = () => { store.db.prepare("DELETE FROM model_approvals WHERE run_id=?").run(withdrawn.id); };
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(sends,priorSends);
  const denied = registry.summary("default");
  assert.equal(denied.spentMicros,priorSpend);
  const stopped = denied.calls.find(item=>item.run_id===withdrawn.id)!;
  assert.equal(stopped.status,"blocked");
  assert.equal(stopped.charged_micros,0);
  const last = run();
  const count = sends;
  const before = registry.summary("default").spentMicros;
  onLookup = () => { registry.update("default", c.id, { revision: c.revision, contextWindow: 8192 }, "owner"); };
  assert.equal((await runServerModel(store))?.reason, "lease.failed");
  assert.equal(sends, count);
  const summary = registry.summary("default");
  assert.equal(summary.spentMicros, before);
  const blocked = summary.calls.find(row => row.run_id === last.id)!;
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.charged_micros, 0);
  assert.deepEqual(blocked.details.reservation,reservation);
  for (const original of summary.calls) assert.deepEqual(original.details.reservation,reservation);

  registry.limits("default",{revision:3,budgetMicros:100_000,runMicros:8192+128},"owner");
  const refreshed = registry.resolve("default",c.reference);
  const selected = store.createRun({name:"Revocation",agentIds:[String(agent.id)],input:"Public text",
    publicModelContext:[pinned(refreshed)],approvalRequired:false});
  onLookup = () => {
    setModelPolicy(store,"default","admin",{enabled:false,revision:0});
    setModelPolicy(store,"default","admin",{enabled:true,revision:1});
  };
  assert.equal((await runServerModel(store))?.reason,"lease.failed");
  assert.equal(sends,count);
  const after = registry.summary("default");
  assert.equal(after.spentMicros,before);
  assert.equal(after.calls.find(row=>row.run_id===selected.id)?.status,"blocked");
  onLookup = () => { setModelPolicy(store,"default","admin",{enabled:false,revision:2}); };
  await assert.rejects(registry.catalog("default",c.id));
  assert.equal(registry.transferPolicy("default").revision,3);
  assert.equal(sends,count);
});
