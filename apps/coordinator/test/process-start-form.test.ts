import assert from "node:assert/strict";
import {acceptedLink, rejectedLinks} from "../../../tests/fixtures/form-links.mjs";
import { test } from "node:test";
import { AgatStore } from "../src/database.js";
import { normalizeProcessGraph } from "../src/process-engine.js";
import { exportProcessBpmn, importProcessBpmn } from "../src/process-bpmn.js";
import { createCoordinatorServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import type { ProcessGraph, ProcessStartForm } from "../src/types.js";

const form: ProcessStartForm = {
  title: "Проверка заявки", description: "Заполните заявку",
  resultExample: "Проверено 7 строк",
  fields: [
    { id: "name", type: "text", label: "Заявка", required: true },
    { id: "details", type: "textarea", label: "Пояснения", required: false },
    { id: "count", type: "number", label: "Строк", required: true },
    { id: "asOf", type: "date", label: "Дата", required: true },
    { id: "kind", type: "select", label: "Вид", required: true, options: ["План", "Факт"] },
    { id: "approved", type: "checkbox", label: "Проверено", required: true },
    { id: "source", type: "url", label: "Источник", required: false },
  ],
};

const answers = { name: "А", count: 0, asOf: "2028-02-29", kind: "Факт", approved: true };
const input = JSON.stringify(answers);
function graph(): ProcessGraph {
  return { nodes: [
    { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {inputForm: structuredClone(form)} },
    { id: "step", name: "Check", type: "agent", position: { x: 200, y: 0 }, config: {agentId: "collector"} },
    { id: "end", name: "End", type: "end", position: { x: 400, y: 0 }, config: {} },
  ], edges: [{ id: "e1", source: "start", target: "step", branch: "default" },
    { id: "e2", source: "step", target: "end", branch: "default" }] };
}

function setup(temporalProcesses = false) {
  const store = new AgatStore(":memory:", { seedDemo: false, temporalProcesses });
  store.updateModelRouterPolicy({enabled: false});
  const id = String(store.createProcess({name: "Проверка", graph: graph()}).id);
  store.publishProcess(id);
  const worker = store.registerNode({name: "form-worker", platform: "test", models: ["test-model"]}).id;
  return {store, id, worker};
}

test("a start form belongs to exactly one input mode and survives BPMN export", () => {
  const normalize = (g: ProcessGraph) => normalizeProcessGraph(g, new Set(["collector"]));
  const definition = normalize(graph());
  const imported = importProcessBpmn(exportProcessBpmn({ processId: "check", name: "Проверка", version: 1, graph: definition }));
  assert.deepEqual(normalize(imported.graph).nodes[0]!.config.inputForm, definition.nodes[0]!.config.inputForm);
  for (const change of [{inputTemplate: "start"}, {inputContract: "report-request.v1"},
    {inputForm: {...form, fields: []}}, {inputForm: {...form, resultExample: "x".repeat(2001)}},
    {inputForm: {...form, resultExample: "x\0y"}},
    {inputForm: {...form, fields: [{...form.fields[4], options: ["\ud800"]}]}},
    {inputForm: {...form, fields: [{...form.fields[4], options: ["a\0b"]}]}},
    {inputForm: {...form, fields: [form.fields[0], form.fields[0]]}}]) {
    const wrong = graph();
    Object.assign(wrong.nodes[0]!.config, change);
    assert.throws(() => normalize(wrong));
  }
  const wrong = graph();
  wrong.nodes[1]!.config.inputForm = form;
  assert.throws(() => normalize(wrong), /стартовом/);
  assert.throws(() => normalize({...graph(), dataPolicy: "sensitive-v1"}), /Форма запуска/);
});

test("the published form rejects bad fields, partial starts and ambiguous JSON before writes", () => {
  const {store, id} = setup();
  try {
    for (const data of ["not json", "[]", "null", "{}", input.replace('"count":0', '"count":0,"co\\u0075nt":1'),
      input.replace('"count":0', '"count":1e500'), input.replace('"name":"А"', '"name":"\\ud800"'),
      ...[{ name: "  " }, { name: "a\0b" }, { count: "7" }, { count: 9007199254740992 }, { kind: "Иное" },
        { asOf: "2027-02-29" }, { approved: false }, { details: [] }, { extraneous: "redacted" },
        { details: "x".repeat(10001) }].map(patch => JSON.stringify({...answers, ...patch}))]) {
      assert.throws(() => store.startProcess(id, {input: data}), Error, data.slice(0, 64));
    }
    const node = graph().nodes[0]!;
    assert.throws(() => store.testProcessNode({input: "{}", node}), /Заявка/);
    assert.equal(store.testProcessNode({input, node}).output, input);
    assert.throws(() => store.startProcess(id, {input, startNodeId: "step"}), /полного запуска/);
    assert.equal(store.listProcessInstances().length, 0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 0);
    const run = store.startProcess(id, {input: JSON.stringify({details: " ", ...answers}, null, 2)})!;
    assert.equal(store.getRun(String(run.runId))!.input, input);
  } finally { store.close(); }
});

test("HTTPS form answers are validated as data without resolving or changing the address", () => {
  const {store, id, worker} = setup();
  try {
    const submit = (source: unknown) => store.startProcess(id, {input: JSON.stringify({...answers, source})});
    for (const address of rejectedLinks) assert.throws(() => submit(address), /HTTPS/);
    assert.throws(() => submit(8), /строка/);
    assert.throws(() => submit("https://example.org/".padEnd(10_001, "x")), /10000/);
    assert.equal(store.listProcessInstances().length, 0);
    const source = acceptedLink;
    const started = submit(source)!;
    assert.equal(JSON.parse(store.getRun(String(started.runId))!.input).source, source);
    const lease = store.leaseNext(worker)!;
    store.completeLease(worker, lease.leaseId, "verified");
    const replay = store.replayProcessInstance(String(started.id), {mode: "safe"});
    assert.equal(JSON.parse(store.getRun(String(replay!.runId))!.input).source, source);
  } finally { store.close(); }
});

test("the picker describes only a published form, never a draft or a regular process mentioning inputForm", () => {
  const store = new AgatStore(":memory:", {seedDemo: false});
  try {
    const doc = store.createProcess({name: "Форма", graph: graph()});
    const id = String(doc.id);
    assert.ok(!Object.hasOwn(doc, "publishedForm"));
    store.publishProcess(id);
    const next = graph();
    next.nodes[0]!.config = {inputTemplate: "inputForm"};
    store.updateProcess(id, {name: "Новый черновик", graph: next});
    assert.deepEqual(store.getProcess(id)?.publishedForm, {name: "Форма", title: form.title});
    assert.equal(store.getProcess(id, "elsewhere"), null);
    store.publishProcess(id);
    store.updateProcess(id, {name: "Только в черновике", graph: graph()});
    const current = store.listProcesses().find(row => row.id === id)!;
    assert.equal(current.publishedVersion, 2);
    assert.ok(!Object.hasOwn(current, "publishedForm"));
    assert.equal(JSON.stringify(current.versions).includes("inputForm"), false);
  } finally {
    store.close();
  }
});

test("a pinned form survives a newer publication, repeat and queued input checks", () => {
  const {store, id, worker} = setup();
  try {
    const next = graph();
    delete next.nodes[0]!.config.inputForm;
    store.updateProcess(id, {name: "Черновик", graph: next});
    assert.throws(() => store.startProcess(id, {input: "ordinary"}), /JSON/);
    store.publishProcess(id);
    const run = store.startProcess(id, {input, version: 1})!;
    assert.throws(() => store.startProcess(id, {input: "ordinary", version: 1}), /JSON/);
    const lease = store.leaseNext(worker)!;
    assert.equal(lease.run.input, input);
    store.completeLease(worker, lease.leaseId, "checked");
    const replay = store.replayProcessInstance(String(run.id), {mode: "safe"})!;
    assert.equal(replay.processVersion, 1);
    const corrupt = (runId: unknown) => store.db.prepare("UPDATE runs SET input = '{}' WHERE id = ?").run(String(runId));
    corrupt(run.runId);
    assert.throws(() => store.replayProcessInstance(String(run.id), {mode: "safe"}), /Заявка/);
    corrupt(replay.runId);
    assert.equal(store.leaseNext(worker), null);
    assert.equal(store.getRun(String(replay.runId))!.status, "failed");
    assert.equal(store.startProcess(id, {input: "ordinary"})!.processVersion, 2);
  } finally { store.close(); }
});

test("a child form rejects bad parent output without creating an orphan", () => {
  const {store, id} = setup();
  try {
    const parent = graph();
    delete parent.nodes[0]!.config.inputForm;
    const child = parent.nodes[1]!;
    child.type = "subprocess";
    child.config = {subprocessProcessId: id, subprocessVersion: 1, subprocessInputTemplate: "bad JSON"};
    const pid = String(store.createProcess({name: "Заявки", graph: parent}).id);
    store.publishProcess(pid);
    const run = store.startProcess(pid, {input: "ordinary"})!;
    assert.equal(run.status, "failed");
    assert.match(String(run.error), /Форма запуска/);
    assert.equal(store.listProcessInstances().length, 1);
  } finally { store.close(); }
});

test("API enforces the published form, rejects attachments before parsing and redacts unknown keys", async () => {
  const {store, id} = setup();
  store.createProject({id: "other", name: "Other"});
  const origin = "https://agat.example";
  const users = new LocalIdentityProvider(store.db, origin);
  users.bootstrap("owner");
  const operator = users.createPrincipal({username: "operator", kind: "user", roles: ["operator"], projectIds: ["default", "other"]});
  const issue = (scopes: ("read" | "run")[]) => users.issueCredential(operator.subject, {label: "Check", purpose: "personal",
    application: "browser", roles: ["operator"], scopes, projectIds: ["default", "other"],
    expiresAt: new Date(Date.now() + 3600000).toISOString()}).token;
  const read = issue(["read"]);
  const execute = issue(["read", "run"]);
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    authMode: "local", deploymentProfile: "lite", localAuthOrigin: origin, allowedOrigins: [origin], temporalEnabled: false,
    adminToken: "", oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/api/v1/processes/${id}/start`;
    const headers = (token: string, project = "default") => ({
      "content-type": "application/json", authorization: "Bearer " + token, "x-agat-project-id": project,
    });
    const post = (fields: object, token = execute, project = "default") => fetch(url, {method: "POST",
      headers: headers(token, project), body: JSON.stringify({input, version: 1, ...fields})});
    assert.equal((await post({}, "wrong")).status, 401);
    assert.equal((await post({}, read)).status, 403);
    assert.equal((await post({}, execute, "other")).status, 404);
    const version = url.replace(/start$/, "versions/1");
    assert.equal((await fetch(version, {headers: headers(read)})).status, 200);
    assert.equal((await fetch(version, {headers: headers(read, "other")})).status, 404);
    const duplicate = await fetch(url, {method: "POST", headers: headers(execute),
      body: `{"input":"first","input":${JSON.stringify(input)},"version":1}`});
    assert.equal(duplicate.status, 400);
    const invalid = await post({input: JSON.stringify({...answers, secretKey: "private-value"})});
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(await invalid.text(), /secretKey|private-value/);
    const link = await post({input: JSON.stringify({...answers, source: "https://me:private-value@example.org"})});
    assert.equal(link.status, 400);
    const message = await link.text();
    assert.match(message, /HTTPS/);
    assert.doesNotMatch(message, /private-value|example.org/);
    const file = await post({files: [{name: "bad.pdf", contentBase64: "???"}]});
    assert.equal(file.status, 400);
    assert.match(await file.text(), /не принимает вложения/);
    const unpublished = await post({version: 2, files: [{name: "answers.json", contentBase64: Buffer.from(input).toString("base64")}]});
    assert.equal(unpublished.status, 400);
    assert.match(await unpublished.text(), /опубликованную версию/);
    const unavailable = await post({version: 2, input: "ordinary text"});
    assert.equal(unavailable.status, 409);
    const body = await unavailable.json() as {preflight: {blockers: Array<{code: string}>}};
    assert.ok(body.preflight.blockers.some(item => item.code === "version_unavailable"));
    assert.equal(store.listProcessInstances().length, 0);
    assert.equal((await post({})).status, 201);
    assert.equal(store.listProcessInstances().length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("the first transform sees checked fields as data, including zero, without evaluating text", () => {
  const {store, id} = setup();
  try {
    const transform = graph();
    transform.nodes[1]!.type = "transform";
    transform.nodes[1]!.config = {template: "{{ json.name }} · {{ json.count }} · {{ json.details }}"};
    store.updateProcess(id, {name: "Разбор заявки", graph: transform});
    store.publishProcess(id);
    const run = store.startProcess(id, {input: JSON.stringify({...answers, details: "{{ input }}"})})!;
    assert.equal(run.status, "completed");
    const stages = store.getRun(String(run.runId))!.stages as Array<{output: string}>;
    assert.equal(stages[0]!.output, "А · 0 · {{ input }}");
  } finally { store.close(); }
});

test("delivery rejects duplicate keys before wrapping a form or committing a receipt", async () => {
  const {store, id} = setup(true);
  const hook = store.createProcessWebhook(id, {name: "Submit", kind: "start"});
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    authMode: "legacy", oidcEnabled: false, temporalEnabled: true, temporalInternalToken: "test-schedule",
    mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    const webhook = (body: string) => fetch(base + "/process-webhooks/" + hook.id, {method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer " + hook.token, "idempotency-key": "form-1"}, body});
    const scheduled = (body: string) => fetch(base + "/internal/processes/" + id + "/scheduled-start", {method: "POST",
      headers: {"content-type": "application/json", "x-agat-temporal-token": "test-schedule",
        "idempotency-key": "agat-scheduled-v1:" + "a".repeat(64)}, body});
    const ambiguous = input.replace('"count":0', '"count":"wrong","co\\u0075nt":0');
    assert.equal((await webhook(`{"input":${ambiguous}}`)).status, 400);
    assert.equal((await scheduled(`{"projectId":"default","input":"bad","input":${JSON.stringify(input)}}`)).status, 400);
    assert.equal((await webhook('{"input":{}}')).status, 400);
    assert.equal((await scheduled(JSON.stringify({projectId: "default", input: "{}"}))).status, 400);
    assert.equal(store.listProcessInstances().length, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM process_scheduled_start_receipts").get()!.n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM process_webhook_receipts").get()!.n, 0);
    assert.equal((await webhook(JSON.stringify({input: answers}))).status, 201);
    assert.equal((await webhook(JSON.stringify({input: answers}))).status, 200);
    assert.equal((await scheduled(JSON.stringify({projectId: "default", input}))).status, 201);
    assert.equal(store.listProcessInstances().length, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("a non-storable child input fails once without rolling back its completed parent step", () => {
  const {store, id, worker} = setup();
  try {
    const parent = graph();
    delete parent.nodes[0]!.config.inputForm;
    parent.nodes.push({id: "child", name: "Child", type: "subprocess", position: {x: 300, y: 0},
      config: {subprocessProcessId: id, subprocessVersion: 1, subprocessInputTemplate: "{{ json.data }}"}});
    parent.edges[1]!.target = "child";
    parent.edges.push({id: "e3", source: "child", target: "end", branch: "default"});
    const pid = String(store.createProcess({name: "Parent", graph: parent}).id);
    store.publishProcess(pid);
    const run = store.startProcess(pid, {input: "Parent request"})!;
    const lease = store.leaseNext(worker)!;
    store.completeLease(worker, lease.leaseId, JSON.stringify({data: "bad\0data"}));
    assert.equal(store.getProcessInstance(String(run.id))!.status, "failed");
    assert.equal(store.db.prepare("SELECT status FROM stages WHERE id = ?").get(lease.stage.id)?.status, "completed");
    assert.equal(store.leaseNext(worker), null);
    assert.equal(store.listProcessInstances().length, 1);
  } finally { store.close(); }
});
