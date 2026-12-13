import assert from "node:assert/strict";
import { checkedRun, traceArtifacts } from "./helpers/process-results.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareProcessStartInput } from "../src/process-input-files.js";
import { AgatStore } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { getProcessTemplateCatalog } from "../src/process-catalog.js";
import { docxFile, pdfFile } from "./knowledge-file-fixtures.js";

const file = (name: string, content: string | Buffer) => ({ name, contentBase64: Buffer.from(content).toString("base64") });

test("text-only input and a single structured file retain their content; batches use neutral labels", async () => {
  assert.deepEqual(await prepareProcessStartInput({ input: "Обычный текст", version: 1 }), { input: "Обычный текст", version: 1 });
  const json = '{"name":"Иванов Иван Иванович","amount":150000}';
  assert.deepEqual(await prepareProcessStartInput({ files: [file("private-company.json", json)] }), { input: json });
  const batch = await prepareProcessStartInput({ input: "Задача", files: [file("private-person.txt", "Первый"), file("private-company.md", "Второй")] });
  assert.equal(batch.input, "Задача\n\n--- Документ 001 ---\nПервый\n\n--- Документ 002 ---\nВторой");
  assert.doesNotMatch(batch.input, /private-person|private-company/);
  assert.equal("files" in batch, false);
});

test("PDF and DOCX are extracted completely; unreadable or partially extracted documents are rejected", async () => {
  assert.equal((await prepareProcessStartInput({ files: [file("source.pdf", pdfFile(["user@example.org 150 RUB"]))] })).input, "user@example.org 150 RUB");
  assert.equal((await prepareProcessStartInput({ files: [file("source.docx", docxFile('<w:p><w:r><w:t>Иванов Иван Иванович</w:t></w:r></w:p>'))] })).input, "Иванов Иван Иванович");
  await assert.rejects(prepareProcessStartInput({ files: [file("source.pdf", "not a PDF")] }), /не удалось извлечь/);
  await assert.rejects(prepareProcessStartInput({ files: [file("source.pdf", pdfFile([""]))] }), /не удалось извлечь/);
  await assert.rejects(prepareProcessStartInput({ files: [file("partial.docx", docxFile('<w:p><w:r><w:t>Текст</w:t><w:drawing/></w:r></w:p>'))] }), /не полностью/);
});

test("invalid types, unsupported files, corrupt encodings and all input limits fail before execution", async () => {
  for (const value of [null, [], { input: 5 }, { files: "bad" }, { files: [null] }, { files: [file("source.exe", "test")] },
    { files: [{ name: "source.txt", contentBase64: "%%%=" }] }, { files: [file("empty.txt", "")] },
    { files: [file("source.txt", Buffer.from([0xff]))] }, { files: [file("binary.txt", Buffer.from([0]))] },
    { files: Array.from({ length: 21 }, () => file("source.txt", "test")) },
    { files: [file("large.txt", Buffer.alloc(5 * 1024 * 1024 + 1, 65))] },
    { input: "x".repeat(99_999), files: [file("source.txt", "yy")] }]) {
    await assert.rejects(prepareProcessStartInput(value as never));
  }
  await assert.rejects(prepareProcessStartInput({}), /Добавьте текст/);
  await assert.rejects(prepareProcessStartInput({ files: [file("blank.txt", " \n ")] }), /не содержит текста/);
});

test("HTTP file-only and mixed starts sanitize uploaded contents and preserve auth, project scope and approval", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-input-files-"));
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: root });
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "input-files-test-only",
    oidcEnabled: false, mcpEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    const graph = getProcessTemplateCatalog().templates.find(template => template.id === "depersonalization")!.graph;
    graph.nodes.find(node => node.type === "data_sanitization")!.config.sanitization!.commercial = true;
    const definition = store.createProcess({ name: "File input", graph });
    store.publishProcess(String(definition.id));
    store.createProject({ id: "other", name: "Other" });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/api/v1/processes/${definition.id}/start`;
    const headers = { "content-type": "application/json", "x-agat-admin-token": "input-files-test-only" };
    const source = "Иванов Иван Иванович; user@example.org; ООО «Пример»; цена: 150 руб.";
    const request = (body: unknown, extra: Record<string, string> = headers) => fetch(url, { method: "POST", headers: extra, body: JSON.stringify(body) });
    assert.equal((await request({ files: [file("test.txt", source)], version: 1 }, { "content-type": "application/json" })).status, 401);
    assert.equal((await request({ files: [file("test.txt", source)], version: 1 }, { ...headers, "x-agat-project-id": "other" })).status, 404);
    assert.equal((await request({ files: [file("test.exe", source)], version: 1 })).status, 400);
    assert.equal(store.listProcessInstances().length, 0);
    for (const input of ["", "Объём: 12 документов"]) {
      const response = await request({ input, files: [file("Иванов-Пример.txt", source)], version: 1, startMode: "now", resultDestination: "artifacts" });
      assert.equal(response.status, 201, await response.clone().text());
      const instance = await response.json() as { id: string; runId: string };
      const run = checkedRun(store.getRun(instance.runId));
      assert.equal(run.status, "waiting_approval");
      assert.doesNotMatch(run.stages[0]!.output!, /Иванов|user@|Пример|150/);
      if (input) assert.match(run.stages[0]!.output!, /12 документов/);
      assert.equal(traceArtifacts(store.getRunTrace(instance.runId)).filter(item => item.kind === "result").length, 0);
      store.decideApproval(run.stages.find(stage => stage.kind === "approval")!.id, true);
      assert.equal(store.getRun(instance.runId)!.status, "completed");
      const artifact = traceArtifacts(store.getRunTrace(instance.runId)).find(item => item.kind === "sanitized_file")!;
      assert.equal(artifact.name, "document_001.txt");
      const content = fs.readFileSync(path.join(root, artifact.relativePath), "utf8");
      assert.ok(run.stages[0]!.output!.includes(content));
      assert.doesNotMatch(content, /Иванов|user@|Пример|150|Объём/);
    }

    // Publish a different configuration after file preparation and immediately
    // before the transactional start, without depending on OCR timings.
    const start = store.startProcess.bind(store);
    t.mock.method(store, "startProcess", (...args: Parameters<typeof start>) => {
      const changed = structuredClone(graph);
      changed.nodes.find(node => node.type === "data_sanitization")!.config.sanitization!.commercial = false;
      store.updateProcess(String(definition.id), { name: "File input", graph: changed });
      store.publishProcess(String(definition.id));
      return start(...args);
    }, { times: 1 });
    const response = await request({ files: [file("source.txt", source)], resultDestination: "artifacts" });
    assert.equal(response.status, 201, await response.clone().text());
    const instance = await response.json() as { processVersion: number; runId: string };
    assert.equal(store.getProcess(String(definition.id))!.publishedVersion, 2);
    assert.equal(instance.processVersion, 1);
    assert.equal(store.getRun(instance.runId)!.status, "waiting_approval");
    assert.equal((await request({ version: null, input: source })).status, 400);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
