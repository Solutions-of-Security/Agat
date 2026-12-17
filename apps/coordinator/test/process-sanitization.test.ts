import assert from "node:assert/strict";
import { checkedRun, traceArtifacts } from "./helpers/process-results.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { AgatStore } from "../src/database.js";
import { normalizeProcessDraftGraph, normalizeProcessGraph } from "../src/process-engine.js";
import { normalizeProcessSanitization, sanitizeProcessData } from "../src/process-sanitization.js";
import type { ProcessGraph, ProcessGraphNode, ProcessSanitizationConfig } from "../src/types.js";

const roots: string[] = [];
const stores = new Set<AgatStore>();
afterEach(() => { for (const store of stores) store.close(); stores.clear(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(durable = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-process-sanitization-")); roots.push(root);
  const db = durable ? path.join(root, "state.sqlite") : ":memory:";
  const options = { seedDemo: false, artifactsDir: path.join(root, "artifacts") };
  const store = new AgatStore(db, options); stores.add(store);
  const agent = store.createAgent({ name: "Processor", role: "process", systemPrompt: "Process input", model: "model" });
  const worker = store.registerNode({ enrollmentToken: "test", name: "worker", platform: "test", models: ["model"] }).id;
  return { store, agentId: String(agent.id), worker, db, options };
}
const config = (patch: Partial<ProcessSanitizationConfig> = {}): ProcessSanitizationConfig => ({ source: "input", format: "text", personal: true,
  commercial: true, personalDictionary: "Анна Петрова | Анне Петровой", commercialDictionary: "ООО «Пример» | Пример", ...patch });
const node = (id: string, type: ProcessGraphNode["type"], config: ProcessGraphNode["config"] = {}): ProcessGraphNode => ({ id, type, config, name: id, position: { x: 0, y: 0 } });
const clean = (id = "clean", patch: Partial<ProcessSanitizationConfig> = {}) => node(id, "data_sanitization", { sanitization: config(patch) });
function graph(...middle: ProcessGraphNode[]): ProcessGraph {
  const nodes = [node("start", "start"), ...middle, node("end", "end")];
  return { nodes, edges: nodes.slice(1).map((to, index) => ({ id: `edge-${index}`, source: nodes[index]!.id, target: to.id, branch: "default" })) };
}
function start(store: AgatStore, graph: ProcessGraph, input: string, extra = {}) {
  const process = store.createProcess({ name: "Sanitization", graph }); store.publishProcess(String(process.id));
  return store.startProcess(String(process.id), { input, ...extra })!;
}
const source = "Анна Петрова, user@example.org; ООО «Пример»; цена: 150 руб.";

test("validates process settings, allows incomplete drafts, and keeps modes independent", () => {
  const normalized = normalizeProcessGraph(graph(clean()), new Set());
  assert.deepEqual(normalized.nodes[1]!.config.sanitization, config());
  assert.equal(normalizeProcessSanitization(undefined).source, "input");
  for (const patch of [{ source: "bad" }, { format: "pdf" }, { format: ["json"] }, { personal: 1 }, { personalDictionary: 5 }]) {
    assert.throws(() => normalizeProcessSanitization({ ...config(), ...patch }));
  }
  const disabled = graph(clean("clean", { personal: false, commercial: false }));
  assert.doesNotThrow(() => normalizeProcessDraftGraph(disabled, new Set()));
  assert.throws(() => normalizeProcessGraph(disabled, new Set()), /Выберите/);
  assert.throws(() => normalizeProcessSanitization(config({ personalDictionary: "a" })), /2–200/);
  assert.throws(() => normalizeProcessSanitization(config({ personalDictionary: "A B | Alias1\nC D | Alias2\nAlias1 | Alias2" })), /пересекаются/);
  const personal = sanitizeProcessData(config({ commercial: false }), source + " password=synthetic-password", null).output;
  assert.doesNotMatch(personal, /Анна|user@|synthetic-password/); assert.match(personal, /Пример/); assert.match(personal, /SECRET_/);
  const commercial = sanitizeProcessData(config({ personal: false }), source, null).output;
  assert.match(commercial, /Анна Петрова/); assert.doesNotMatch(commercial, /Пример|150/);
});

test("JSON and CSV retain structure, aliases share markers across input and output, and limits fail closed", () => {
  const result = sanitizeProcessData(config({ source: "last_output", format: "json" }), 'Анна Петрова user@example.org',
    JSON.stringify({ name: "Анне Петровой", email: "user@example.org", amount: 100, count: 3 }));
  const output = JSON.parse(result.output);
  assert.equal(output.name, "PERSON_001"); assert.equal(output.email, "EMAIL_001"); assert.equal(output.count, 3); assert.match(output.amount, /^AMOUNT_/);
  assert.equal(result.sanitizedInput, "PERSON_001 EMAIL_001");
  assert.doesNotMatch(JSON.stringify(result.report), /Анна|Петров|user@/);
  assert.match(sanitizeProcessData(config({ format: "csv" }), 'email,name\nuser@example.org,Анна Петрова', null).output, /EMAIL_001,PERSON_001/);
  assert.throws(() => sanitizeProcessData(config({ format: "json" }), '{"email":', null), /JSON/);
  assert.throws(() => sanitizeProcessData(config({ source: "last_output" }), "input", null), /предыдущего шага/);
  assert.throws(() => sanitizeProcessData(config(), "x".repeat(100_001), null), /100000/);
  assert.throws(() => sanitizeProcessData(config(), Array.from({ length: 501 }, (_, i) => `user${i}@example.org`).join("\n"), null), /Слишком много/);
});

test("a first agent inherits the run input without duplicating the original in its trace", () => {
  const f = fixture();
  const instance = start(f.store, graph(node("agent", "agent", { agentId: f.agentId })), source);
  const lease = f.store.leaseNext(f.worker)!;
  assert.equal(lease.run.input, source);
  f.store.completeLease(f.worker, lease.leaseId, "done");
  const stage = checkedRun(f.store.getRunTrace(String(instance.runId))!.run).stages.find(item => item.processNodeId === "agent");
  assert.ok(stage);
  assert.equal(stage.input, null);
});

test("input sanitization removes raw history from leases, traces and template input after restart", () => {
  const f = fixture(true);
  const instance = start(f.store, graph(node("before", "transform", { template: "{{ input }}" }), clean(),
    node("echo", "transform", { template: "{{ input }}\n{{ lastOutput }}" }), node("agent", "agent", { agentId: f.agentId })), source);
  f.store.close(); stores.delete(f.store);
  const restored = new AgatStore(f.db, f.options); stores.add(restored);
  const lease = restored.leaseNext(f.worker)!; assert.ok(lease);
  assert.deepEqual(lease.context, []);
  assert.doesNotMatch(lease.run.input, /Анна|user@|Пример|150/); assert.match(lease.run.input, /PERSON_001/);
  const trace = restored.getRunTrace(String(instance.runId))!;
  const dispatched = (trace.events as Array<{ type: string; data: unknown }>).filter(event => event.type === "trace.input");
  assert.ok(dispatched.length); assert.doesNotMatch(JSON.stringify(dispatched), /Анна|user@|Пример/);
  assert.equal(restored.getRun(String(instance.runId))!.input, source, "source history is retained, not silently rewritten");
  restored.completeLease(f.worker, lease.leaseId, "done");
  assert.equal(restored.getRun(String(instance.runId))!.status, "completed");
});

test("a sanitized transform with a searchable collection never authorizes sharing its input", () => {
  const { store, agentId } = fixture();
  const embeddingModel = "test-embed";
  const collection = String(store.createKnowledgeCollection({ name: "context", embeddingModel }).id);
  const worker = store.registerNode({ enrollmentToken: "test", name: "indexed", platform: "test",
    models: ["model"], embeddingModels: [embeddingModel] }).id;
  store.ingestKnowledgeDocument(collection, { name: "test", content: "Public text" });
  const job = store.leaseKnowledgeEmbedding(worker)!;
  store.completeKnowledgeEmbedding(worker, job.leaseId, job.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
  const instance = start(store, graph(clean(), node("copy", "transform", { template: "{{ lastOutput }}" }),
    node("agent", "agent", {agentId})), source, { knowledgeCollectionIds: [collection] });
  const lease = store.leaseNext(worker)!;
  assert.equal(lease.run.id, instance.runId);
  assert.deepEqual(lease.knowledge.groups.map(g => g.collectionIds), [[collection]]);
  assert.match(lease.run.input, /PERSON_001/);
  assert.deepEqual(lease.context, []);
  assert.equal(lease.knowledge.inputFromLastTransform, undefined);
  const event = store.listEvents(0, 1000).find(e => e.runId === instance.runId && e.type === "trace.input");
  assert.ok(event?.data?.knowledge);
  assert.doesNotMatch(JSON.stringify(event.data), /inputFromLastTransform|Анна|user@|Пример/);
});

test("output sanitization feeds the next agent and cleans the original template input as well", () => {
  const f = fixture();
  const instance = start(f.store, graph(node("first", "agent", { agentId: f.agentId }), clean("clean", { source: "last_output", format: "json" }),
    node("echo", "transform", { template: "{{ input }}\n{{ lastOutput }}" }), node("next", "agent", { agentId: f.agentId })), source);
  const first = f.store.leaseNext(f.worker)!; f.store.completeLease(f.worker, first.leaseId, JSON.stringify({ email: "output@example.org", company: "ООО «Пример»" }));
  const next = f.store.leaseNext(f.worker)!;
  assert.equal(next.run.id, instance.runId); assert.deepEqual(next.context, []);
  assert.doesNotMatch(next.run.input, /Анна|user@|output@|Пример/);
  assert.match(next.run.input, /EMAIL_/); assert.match(next.run.input, /ORGANIZATION_/);
});

test("final result artifacts use the sanitized output for agent and entirely local processes", () => {
  for (const withAgent of [true, false]) {
    const f = fixture();
    const middle = withAgent ? [node("agent", "agent", { agentId: f.agentId }), clean("clean", { source: "last_output" })] : [clean()];
    const instance = start(f.store, graph(...middle), source, { resultDestination: "artifacts" });
    if (withAgent) { const lease = f.store.leaseNext(f.worker)!; f.store.completeLease(f.worker, lease.leaseId, source); }
    const trace = f.store.getRunTrace(String(instance.runId))!;
    const final = traceArtifacts(trace).filter(artifact => artifact.kind === "result"); assert.equal(final.length, 1);
    const content = fs.readFileSync(path.join(f.options.artifactsDir, final[0]!.relativePath), "utf8");
    assert.doesNotMatch(content, /Анна|user@|Пример|150/); assert.match(content, /PERSON_001/);
    assert.equal(f.store.getRun(String(instance.runId))!.status, "completed");
  }
});

test("HTTP templates and compensation use the sanitized input", () => {
  const f = fixture();
  start(f.store, graph(clean(), node("http", "http", {
    url: "https://service.invalid/action", method: "POST", body: "{{ input }} | {{ lastOutput }}",
    compensation: { url: "https://service.invalid/undo", method: "POST", body: "{{ input }}", headers: {}, timeoutSeconds: 30 },
  })), source);
  const lease = f.store.leaseNext(f.worker)!; assert.ok(lease);
  assert.doesNotMatch(lease.activity!.request.body ?? "", /Анна|user@|Пример/);
  assert.match(lease.activity!.request.body ?? "", /PERSON_001/);
  f.store.completeLease(f.worker, lease.leaseId, "done");
  const compensation = f.store.db.prepare("SELECT activity_json FROM process_compensations").get()!;
  assert.doesNotMatch(String(compensation.activity_json), /Анна|user@|Пример/);
  assert.match(String(compensation.activity_json), /PERSON_001/);
});

test("failed sanitation is visible and cannot queue downstream work or create a result artifact", () => {
  const f = fixture();
  const instance = start(f.store, graph(clean("clean", { format: "json" }), node("agent", "agent", { agentId: f.agentId })),
    '{"email":"user@example.org"', { resultDestination: "artifacts" });
  const run = f.store.getRun(String(instance.runId))!;
  assert.equal(run.status, "failed"); assert.equal(f.store.leaseNext(f.worker), null);
  const trace = f.store.getRunTrace(String(instance.runId))!;
  const { stages } = checkedRun(run);
  assert.equal(stages.length, 1); assert.equal(stages[0]!.status, "failed");
  assert.doesNotMatch(JSON.stringify(trace.events), /user@example/);
  assert.equal(traceArtifacts(trace).filter(artifact => artifact.kind === "result").length, 0);
});

test("sanitization after parallel join cleans all branch outputs without restoring prior context", () => {
  const f = fixture();
  const nodes = [node("start", "start"), node("fork", "parallel_fork"), clean("left"),
    node("right", "transform", { template: source }), node("join", "parallel_join", { forkId: "fork" }),
    clean("joined", { source: "last_output", format: "json" }), node("agent", "agent", { agentId: f.agentId }), node("end", "end")];
  const pairs = [["start", "fork"], ["fork", "left"], ["fork", "right"], ["left", "join"], ["right", "join"], ["join", "joined"], ["joined", "agent"], ["agent", "end"]];
  start(f.store, { nodes, edges: pairs.map(([source, target], i) => ({ id: `e${i}`, source: source!, target: target!, branch: "default" })) }, source);
  const lease = f.store.leaseNext(f.worker)!; assert.ok(lease); assert.deepEqual(lease.context, []);
  assert.equal(JSON.parse(lease.run.input).length, 2); assert.doesNotMatch(lease.run.input, /Анна|user@|Пример/);
});

test("settings survive publish, draft edits, cloning, version diffs and BPMN; node test is local", () => {
  const f = fixture(); const process = f.store.createProcess({ name: "Sanitization", isTemplate: true, graph: graph(clean()) }); const id = String(process.id);
  f.store.publishProcess(id);
  f.store.updateProcess(id, { name: "Sanitization", graph: graph(clean("clean", { personal: false })) });
  assert.equal((f.store.getProcessVersion(id, 1)!.graph as ProcessGraph).nodes[1]!.config.sanitization!.personal, true);
  assert.equal(f.store.diffProcessVersions(id, 1, "draft")!.summary.changedNodes, 1);
  const imported = f.store.importProcessBpmn(f.store.exportProcessBpmn(id, 1)!, { name: "Imported" });
  assert.deepEqual((imported.draftGraph as ProcessGraph).nodes[1]!.config.sanitization, config());
  const cloned = f.store.createProcess({ name: "Copy", templateId: id });
  assert.deepEqual((cloned.draftGraph as ProcessGraph).nodes[1]!.config.sanitization, config());
  const tested = f.store.testProcessNode({ node: clean("out", { source: "last_output" }), input: source });
  assert.equal(tested.kind, "evaluated"); assert.equal(tested.runId, null); assert.doesNotMatch(tested.output, /Анна|user@|Пример/);
  assert.equal(f.store.leaseNext(f.worker), null);
});
