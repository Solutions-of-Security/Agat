import assert from "node:assert/strict";
import {test} from "node:test";
import {loadConfig} from "../src/config.js";
import {AgatStore} from "../src/database.js";
import {LocalIdentityProvider} from "../src/local-identities.js";
import {normalizeProcessGraph} from "../src/process-engine.js";
import {normalizeProcessApprovalForm, processStartFormInput} from "../src/process-forms.js";
import {prepareProcessFormFiles, prepareProcessStartInput} from "../src/process-input-files.js";
import {createCoordinatorServer} from "../src/server.js";
import type {ProcessFormFileFormat, ProcessGraph, ProcessStartForm} from "../src/types.js";
import {docxFile, pdfFile} from "./knowledge-file-fixtures.js";

function upload(fieldId: string, content: string | Buffer, format = "txt") {
  return {fieldId, name: "private-name." + format, contentBase64: Buffer.from(content).toString("base64")};
}

const schema: ProcessStartForm = {
  title: "Сверка", description: "", fields: [
    {id: "note", type: "text", label: "Подпись", required: false},
    {id: "source", type: "file", label: "Выгрузка", format: "json", required: true},
    {id: "terms", type: "file", label: "Условия", format: "txt", required: false},
  ],
};

function graph(): ProcessGraph {
  return {nodes: [
    {id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {inputForm: structuredClone(schema)}},
    {id: "read", type: "transform", name: "Check", position: {x: 240, y: 0}, config: {template: "{{ json.source }}"}},
    {id: "end", type: "end", name: "End", position: {x: 460, y: 0}, config: {}},
  ], edges: [{id: "a", source: "start", target: "read", branch: "default"},
    {id: "b", source: "read", target: "end", branch: "default"}]};
}

test("only a start form can declare file fields with a known format", () => {
  assert.throws(() => normalizeProcessApprovalForm(schema), /тип/);
  for (const format of [undefined, "xml", ["json"], "PDF", 1]) {
    const proposed = graph();
    Object.assign(proposed.nodes[0]!.config.inputForm!.fields[1]!, {format});
    assert.throws(() => normalizeProcessGraph(proposed, new Set()), /формат/);
  }
  const normalized = normalizeProcessGraph(graph(), new Set());
  assert.equal(normalized.nodes[0]!.config.inputForm!.fields[1]!.format, "json");
  assert.throws(() => processStartFormInput(schema, '{"source":"{}"}'), /отдельно/);
  assert.throws(() => processStartFormInput(schema, "{}", new Map([["source", {format: "txt", text: "{}"}]])), /не соответствует/);
});

test("typed files retain extracted text, enforce formats and reject ambiguous answers", async () => {
  async function processFile(format: ProcessFormFileFormat, content: string | Buffer) {
    const form = structuredClone(schema);
    form.fields[1]!.format = format;
    const parsed = await prepareProcessFormFiles({files: [upload("source", content, format)]}, form);
    const validated = processStartFormInput(form, parsed.body.input, parsed.files);
    assert.equal(processStartFormInput(form, validated, "stored"), validated);
    return JSON.parse(validated).source;
  }
  for (const [format, source] of [
    ["txt", " Текст\r\n"], ["md", "# Тема"], ["json", '{"a": 1}'],
    ["csv", "Цена, руб.;Количество\n10;1"], ["csv", 'a,b\r\n"one\ntwo",2\n3,4\r5,6'],
    ["tsv", 'a\tb\n"1\n2"\t3\r\n4\t5'],
    ["csv", 'a;b\r\n1;"2;3"'], ["csv", 'a,b\n"1,2",3'], ["tsv", "a\tb\n1\t2"],
  ] as const) assert.equal(await processFile(format, source), source);
  assert.equal(await processFile("pdf", pdfFile(["Article 1"])), "Article 1");
  assert.equal(await processFile("docx", docxFile("<w:p><w:r><w:t>Статья 1</w:t></w:r></w:p>")), "Статья 1");
  assert.equal(await processFile("docx", docxFile("<w:p><w:r><w:t>Цена = <![CDATA[5000]]></w:t></w:r></w:p>")), "Цена = 5000");
  assert.equal(await processFile("docx", docxFile("<w:p><w:r><w:t>А</w:t><w:noBreakHyphen/><w:t>Б</w:t><w:softHyphen/><w:t>В</w:t></w:r></w:p>")), "А\u2011Б\u00adВ");
  await assert.rejects(processFile("docx", docxFile('<w:p><w:r><w:t>Цена = </w:t><w:sym w:font="Symbol" w:char="F031"/></w:r></w:p>')), /не полностью/);
  const alternate = docxFile(`<w:p><w:r><w:t>Сумма = </w:t></w:r>
    <mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
      <mc:Choice Requires="w14"><w:r><w:t>100</w:t></w:r></mc:Choice>
      <mc:Fallback><w:r><w:t>100</w:t></w:r></mc:Fallback>
    </mc:AlternateContent></w:p>`);
  await assert.rejects(processFile("docx", alternate), /не полностью/);
  for (const [format, source] of [
    ["txt", Buffer.concat([Buffer.from("\uFEFF"), pdfFile(["A small PDF"])])],
    ["md", Buffer.concat([Buffer.from("\uFEFF"), pdfFile(["A small PDF"])])],
    ["csv", "x,y\ta\n1,2\tb"], ["txt", Buffer.from([0xff])], ["txt", Buffer.from([65, 0])], ["txt", "%PDF-1.6"],
    ["md", " "], ["json", '{"k":1,"k":2}'], ["json", "{broken"], ["pdf", "text"], ["docx", "text"],
    ["csv", "X;Y\r\n1;2\n3"], ["csv", "X,Y\n1,2\r3"], ["tsv", "a\tb\r\n1\t2\n3"],
    ["csv", "a,b\n1"], ["csv", "a\tb"], ["csv", "text"], ["csv", 'a,b\n1,"2'], ["tsv", "a,b"],
    ["txt", "x".repeat(10_001)],
  ] as const) await assert.rejects(processFile(format, source));
  assert.throws(() => processStartFormInput(schema, JSON.stringify({source: "{}", terms: "\uFEFF%PDF-1.6"}), "stored"), /TXT/);
  assert.equal(await processFile("pdf", pdfFile(["%PDF- quoted as text"])), "%PDF- quoted as text");
  for (const extra of [
    '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>5000</m:t></m:r></m:oMath>',
    '<w:fldSimple w:instr="NUMPAGES"><w:r><w:t>2</w:t></w:r></w:fldSimple>',
    '<w:ins w:id="1"><w:r><w:t>1000</w:t></w:r></w:ins>',
  ]) {
    const doc = docxFile("<w:p><w:r><w:t>Цена = </w:t></w:r>" + extra + "</w:p>");
    await assert.rejects(processFile("docx", doc), /без формул/);
    const plain = await prepareProcessStartInput({files: [{name: "old.docx", contentBase64: doc.toString("base64")}]});
    assert.match(plain.input, /^Цена/);
  }
  const many: ProcessStartForm = {title: "", description: "", fields: Array.from({length: 11}, (_, i) =>
    ({id: "f" + i, type: "file", format: "txt", label: "Текст", required: true}))};
  await assert.rejects(prepareProcessFormFiles({files: many.fields.map(f => upload(f.id, "x".repeat(10_000)))}, many), /100000/);
  const escaped = await prepareProcessFormFiles({files: many.fields.map(f => upload(f.id, '"'.repeat(5_000)))}, many);
  assert.throws(() => processStartFormInput(many, escaped.body.input, escaped.files), /велики/);
  const pdf = upload("source", "bad", "pdf");
  const form = structuredClone(schema);
  form.fields[1]!.format = "pdf";
  await assert.rejects(prepareProcessFormFiles({files: [pdf, upload("terms", "{}", "json")]}, form), /формата TXT/);
});

test("only declared attachments of the pinned form can reach a run, and replay uses extracted values", async () => {
  const store = new AgatStore(":memory:", {seedDemo: false});
  store.createProject({id: "other", name: "Other"});
  const id = String(store.createProcess({name: "Приём файлов", graph: graph()}).id);
  store.publishProcess(id);
  const origin = "https://agat.example";
  const users = new LocalIdentityProvider(store.db, origin);
  users.bootstrap("owner");
  const user = users.createPrincipal({username: "operator", kind: "user", roles: ["operator"], projectIds: ["default", "other"]});
  const issue = (scopes: ("read" | "run")[]) => users.issueCredential(user.subject, {label: "Files", purpose: "personal",
    application: "browser", roles: ["operator"], scopes, projectIds: ["default", "other"],
    expiresAt: new Date(Date.now() + 3600000).toISOString()}).token;
  const read = issue(["read"]), run = issue(["read", "run"]);
  const server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    authMode: "local", deploymentProfile: "lite", localAuthOrigin: origin, allowedOrigins: [origin], temporalEnabled: false,
    adminToken: "", oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false}, store);
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/api/v1/processes/${id}/start`;
    const post = (fields: object, token = run, project = "default") => fetch(url, {method: "POST",
      headers: {"content-type": "application/json", authorization: "Bearer " + token, "x-agat-project-id": project},
      body: JSON.stringify({version: 1, ...fields})});
    const source = '{"rows":2}';
    const data = upload("source", source, "JSON");
    const terms = upload("terms", " Ставка 0\n");
    const fake = JSON.stringify({source});
    assert.equal((await post({files: [data]}, read)).status, 403);
    assert.equal((await post({files: [data]}, run, "other")).status, 404);
    for (const body of [
      {files: [terms]}, {files: [data, data]}, {files: [upload("source", source)]},
      {files: [{...data, fieldId: undefined}]}, {files: [{...data, name: "json"}]},
      {files: [{...data, fieldId: "note"}]}, {files: [{...data, fieldId: "private-value"}]},
      {files: [upload("source", '{"private-value":', "json")]}, {files: [data], input: fake},
      {files: [data], input: '{"terms": "injected"}'}, {files: [data], startNodeId: "read"},
      {files: [data], version: 2}, {files: [data], input: '{"note":"a","note":"b"}'},
      {input: fake, formFiles: "stored", replayOfInstanceId: "pretend"}, {input: "{}", files: []},
    ]) {
      const response = await post(body);
      const text = await response.text();
      assert.equal(response.status, 400, text);
      assert.doesNotMatch(text, /private-value|private-name|injected/);
    }
    assert.equal(store.listProcessInstances().length, 0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 0);
    const next = graph();
    next.nodes[0]!.config = {};
    store.updateProcess(id, {name: "Новое решение", graph: next});
    store.publishProcess(id);
    assert.equal((await post({version: 2, files: [data]})).status, 400);
    const response = await post({files: [terms, data], input: '{"note":"А"}'});
    assert.equal(response.status, 201);
    const {runId, id: instanceId, processVersion} = await response.json();
    assert.equal(processVersion, 1);
    const result = store.getRun(runId)!;
    assert.deepEqual(JSON.parse(result.input), {note: "А", source, terms: " Ставка 0\n"});
    assert.equal(result.stages[0]!.output, source);
    assert.doesNotMatch(JSON.stringify(result), /private-name|contentBase64/);
    const again = await fetch(`http://127.0.0.1:${address.port}/api/v1/process-instances/${instanceId}/replay`, {
      method: "POST", headers: {"content-type": "application/json", authorization: "Bearer " + run},
      body: JSON.stringify({mode: "safe"}),
    });
    const replay = await again.json();
    assert.equal(again.status, 201, JSON.stringify(replay));
    assert.equal(replay.processVersion, 1);
    assert.equal(store.getRun(String(replay.runId))!.input, result.input);
    const solo = await post({files: [data]});
    assert.equal(solo.status, 201);
    assert.deepEqual(JSON.parse(store.getRun((await solo.json()).runId)!.input), {source});
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test("the worker receives checked file contents and corrupt stored JSON cannot be leased or replayed", async () => {
  const store = new AgatStore(":memory:", {seedDemo: false});
  try {
    store.updateModelRouterPolicy({enabled: false});
    const live = graph();
    live.nodes[1]!.type = "agent";
    live.nodes[1]!.config = {agentId: "collector"};
    const id = String(store.createProcess({name: "Файлы в очереди", graph: live}).id);
    store.publishProcess(id);
    const worker = store.registerNode({name: "form-worker", platform: "test", models: ["test-model"]}).id;
    const source = '{"a":1}';
    const parsed = await prepareProcessFormFiles({files: [upload("source", source, "json")]}, schema);
    const start = () => store.startProcess(id, parsed.body, "default", undefined, undefined, parsed.files)!;
    const submitted = start();
    const lease = store.leaseNext(worker)!;
    assert.deepEqual(JSON.parse(lease.run.input), {source});
    store.completeLease(worker, lease.leaseId, "verified");
    const corrupt = (runId: unknown) => store.db.prepare("UPDATE runs SET input = ? WHERE id = ?")
      .run(JSON.stringify({source: '{"a":1,"a":0}'}), String(runId));
    corrupt(submitted.runId);
    assert.throws(() => store.replayProcessInstance(String(submitted.id), {mode: "safe"}), /JSON/);
    const second = start();
    corrupt(second.runId);
    assert.equal(store.leaseNext(worker), null);
    assert.equal(store.getRun(String(second.runId))!.status, "failed");
  } finally { store.close(); }
});
