import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { chromium } from "playwright";
import { build } from "vite";
import { localOllama } from "./ollama-run-runtime.mjs";

const port = Number(process.env.AGAT_TEST_REPORT_OLLAMA_PORT ?? "11434");
const chatModel = process.env.AGAT_E2E_CHAT_MODEL || "qwen3:8b";
const embeddingModel = process.env.AGAT_E2E_EMBEDDING_MODEL || "embeddinggemma:latest";
const executablePath = process.env.AGAT_BROWSER_PATH;
const evidence = process.env.AGAT_RUN_UI_SCREENSHOTS;
const recovery = process.argv.includes("--recovery");
const nativeEmbeddings = process.argv.includes("--native-embeddings");
const sessionEmbeddings = process.argv.includes("--session-embeddings");
if (recovery && process.platform === "win32") throw new Error("Worker loss requires the Unix helper parent guard");

// This standalone process must not inherit a deployment, provider credentials or telemetry.
for (const key of Object.keys(process.env)) {
  if (/^(AGAT_|OTEL_|OPENAI_|OLLAMA_|HTTPS?_PROXY$|ALL_PROXY$)/i.test(key)) delete process.env[key];
}
// Node may have initialized its proxy dispatcher before this module was evaluated.
process.env.NO_PROXY = process.env.no_proxy = "*";
const { AgatStore } = await import("../../apps/coordinator/src/database.ts");
const { loadConfig } = await import("../../apps/coordinator/src/config.ts");
const { createCoordinatorServer } = await import("../../apps/coordinator/src/server.ts");
const root = mkdtempSync(path.join(tmpdir(), "agat-ollama-ui-"));
const webDistPath = path.join(root, "web");
const adminToken = randomUUID(), enrollmentToken = randomUUID();
const store = new AgatStore(path.join(root, "data.sqlite"), {
  seedDemo: false, artifactsDir: path.join(root, "artifacts"),
  // The real worker renews every 45 seconds. Leave headroom for live model calls.
  leaseTtlSeconds: recovery ? 65 : 180,
});
const server = createCoordinatorServer({
  ...loadConfig(), host: "127.0.0.1", port: 0, authMode: "legacy", serveWeb: true, webDistPath,
  adminToken, enrollmentToken, oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false,
  localWorkerLauncherEnabled: false,
}, store);
let browser, base, ollama;
const sha = data => createHash("sha256").update(data).digest("hex");

async function request(resource, data) {
  const response = await fetch(base + "/api/v1" + resource, {
    method: data ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "X-Agat-Admin-Token": adminToken, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  });
  assert.ok(response.ok, resource + " returned " + response.status);
  return response;
}

async function api(resource, data) {
  return (await request(resource, data)).json();
}

async function work(stopWhenHeld, profile, embeddingProfile) {
  const args = ["workers/agat_worker.py", "--coordinator", base, "--name", "ollama-browser",
    "--credentials", path.join(root, "worker.json"),
    "--model-url", ollama.endpoint, "--models", chatModel, "--embedding-models", embeddingModel,
    "--model-discovery", "off", "--poll-interval", "0.2", "--no-web", "--once"];
  if (profile) args.push("--model-profiles-json", JSON.stringify({ [chatModel]: profile }));
  if (sessionEmbeddings) args.push("--embedding-transport", "session");
  if (nativeEmbeddings || embeddingProfile) {
    args.push("--embedding-profiles-json", JSON.stringify({
      [embeddingModel]: nativeEmbeddings ? { contextWindow: 2048, ...embeddingProfile, api: "ollama" } : embeddingProfile,
    }));
  }
  const pending = promisify(execFile)("python3", args, {
    timeout: 180_000, killSignal: "SIGKILL",
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, PYTHONDONTWRITEBYTECODE: "1",
      NO_PROXY: "*", AGAT_ENROLLMENT_TOKEN: enrollmentToken },
  });
  if (stopWhenHeld) {
    const request = await Promise.race([stopWhenHeld, pending.then(() => null, () => null)]);
    assert.ok(request, "Worker exited without reaching the controlled generation request");
    // Only the disposable worker started above is terminated. The helper owns
    // the connection. Its close proves that the blocked request was abandoned.
    assert.ok(pending.child.kill("SIGKILL"));
    await assert.rejects(pending, { signal: "SIGKILL" });
    await expect.poll(() => Promise.race([request.closed.then(() => true), delay(100, false)]),
      { timeout: 10_000, message: "Worker's HTTP helper did not disconnect" }).toBe(true);
    return;
  }
  try {
    await pending;
  } catch (error) {
    throw new Error(`One-shot worker failed (${error.code ?? error.signal}). Check model readiness and stage state.`);
  }
}

async function screenshot(page, name) {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, name + ".png"), scale: "css" });
}

const collectionName = "Регламент тестового терминала";
const docName = "terminal.md";
const documentCode = String(randomInt(10000, 100000));
const documentText = "В тестовой зоне терминал Агат-9 открывают по контрольному коду " + documentCode + ". Код действует только в учебном примере.";
const question = "По регламенту назови контрольный код терминала Агат-9. Укажи цифры и ссылку на фрагмент в квадратных скобках.";
const first = "Поиск по регламенту", second = "Ответ оператору";
const embeddingRequest = { model: embeddingModel, path: nativeEmbeddings ? "/api/embed" : "/v1/embeddings", status: 200 };
const generationRequest = { model: chatModel, path: "/v1/chat/completions", status: 200 };

async function prepare() {
  store.updateModelRouterPolicy({ enabled: false });
  const agents = [];
  for (const name of [first, second]) {
    const agent = await api("/agents", { name, role: "Проверка учебного регламента", model: chatModel,
      systemPrompt: "Отвечай по-русски только по источникам Knowledge. Напиши одну короткую строку с кодом из документа и точным маркером [K…] из источника. Не выдумывай код. /no_think" });
    agents.push(agent.id);
  }
  const collection = await api("/knowledge/collections", { name: collectionName, embeddingModel, chunkSize: 400, chunkOverlap: 40, topK: 3 });
  const document = await api(`/knowledge/collections/${collection.id}/documents`, {
    name: docName, sourceUri: "agat://e2e/terminal", mediaType: "text/markdown", content: documentText,
  });
  await work();
  const indexed = (await api("/knowledge/export")).collections.find(item => item.id === collection.id).documents[0];
  assert.equal(indexed.status, "ready");
  assert.equal(indexed.chunks.length, 1);
  const dimensions = indexed.chunks[0].embeddingDimensions;
  assert.ok(dimensions > 0);
  console.log("Indexed", docName, dimensions);
  return { agents, collectionId: collection.id, documentId: document.id, dimensions };
}

function button(scope, name) {
  return scope.getByRole("button", { name, exact: true });
}

async function launch(page, profile, setup, input = question) {
  await page.goto(base + "/#agents");
  await button(page, "Запустить агента " + first).click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск" });
  await dialog.getByLabel("Название запуска", { exact: true }).fill("Регламент " + profile);
  await dialog.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill(input);
  await button(dialog, "Далее: цепочка").click();
  await button(dialog.getByRole("listitem").filter({ hasText: second }), "Добавить").click();
  const chain = dialog.getByLabel("Выбранная цепочка агентов");
  await expect(chain.getByRole("listitem")).toHaveCount(2);
  await dialog.locator("summary").filter({ hasText: "Подключить знания" }).click();
  await dialog.locator("label").filter({ hasText: collectionName }).click();
  await button(dialog, "Далее: проверка").click();
  await dialog.locator("label").filter({ hasText: "Журнал + Artifact Store" }).click();
  await expect(dialog).toContainText(collectionName);
  await expect(dialog.locator(".run-wizard__summary")).toContainText(first + " → " + second);
  const clipped = await dialog.locator(".run-wizard__choice-grid label").evaluateAll(labels => labels.filter(label => {
    const outer = label.getBoundingClientRect();
    const inner = label.querySelector("span").getBoundingClientRect();
    return inner.left < outer.left || inner.right > outer.right || outer.height < 44;
  }).map(label => label.textContent));
  assert.deepEqual(clipped, []);
  await screenshot(page, profile + "-wizard");
  const created = page.waitForResponse(r => r.url() === base + "/api/v1/runs" && r.request().method() === "POST");
  await button(dialog, "Запустить").click();
  const response = await created;
  expect(response.ok()).toBe(true);
  const body = response.request().postDataJSON();
  assert.deepEqual(body.agentIds, setup.agents);
  assert.deepEqual(body.knowledgeCollectionIds, [setup.collectionId]);
  assert.equal(body.approvalRequired, true);
  assert.equal(body.resultDestination, "artifacts");
  assert.equal(body.input, input);
  const { id } = await response.json();
  await expect(page).toHaveURL(base + "/#runs/" + id);
  return id;
}

async function exerciseNativeRefusal() {
  const collection = await api("/knowledge/collections", { name: "Отказ модели", embeddingModel });
  const doc = await api(`/knowledge/collections/${collection.id}/documents`, {
    name: "Короткий документ", mediaType: "text/plain", content: "Имитация отказа после успешной проверки длины.",
  });
  const before = ollama.calls.length;
  ollama.injectOnce(embeddingRequest.path, "limit");
  await work();
  assert.deepEqual(ollama.calls.slice(before), [{ ...embeddingRequest, status: 400, injected: "limit" }]);
  const saved = await api("/knowledge/documents/" + doc.id);
  assert.equal(saved.status, "failed");
  assert.match(saved.error, /окно модели эмбеддингов/);
  const events = store.listEvents(0, 100).filter(event => event.data?.documentId === doc.id);
  assert.equal(events.some(event => event.type === "knowledge.embedding.retrying"), false);
  assert.equal(events.filter(event => event.type === "knowledge.embedding.failed" && event.data.contextLimit === "embedding_input").length, 1);
  console.log("Injected native refusal verified with one HTTP request");
}

async function exerciseDefaultChunks() {
  if (embeddingModel.split("/").at(-1).split(":")[0].toLowerCase() !== "embeddinggemma") return;
  const collection = await api("/knowledge/collections", { name: "Границы Unicode", embeddingModel });
  assert.equal(collection.chunkSize, 1200);
  const content = "漢".repeat(679) + "🙂" + "я".repeat(519) + "字".repeat(680);
  const doc = await api(`/knowledge/collections/${collection.id}/documents`, {
    name: "Проверка позиций", mediaType: "text/plain", content,
  });
  const before = ollama.calls.length;
  await work();
  const saved = await api("/knowledge/documents/" + doc.id);
  assert.equal(saved.status, "ready");
  assert.equal(saved.content, content);
  assert.equal(saved.chunks.length, 3);
  assert.equal(saved.chunks[0].charEnd, 679);
  for (const chunk of saved.chunks) {
    assert.ok(Buffer.byteLength(chunk.content) <= 2040);
    assert.equal(chunk.content, content.slice(chunk.charStart, chunk.charEnd));
    assert.equal(chunk.content, Buffer.from(chunk.content).toString());
    assert.equal(chunk.contentSha256, sha(chunk.content));
  }
  assert.deepEqual(ollama.calls.slice(before), [embeddingRequest]);
  console.log("Indexed Unicode with exact boundaries", saved.chunks.length);
}

async function exerciseEmbeddingLimit() {
  const collection = await api("/knowledge/collections", { name: "Граница индексации", embeddingModel, chunkSize: 1200, chunkOverlap: 0 });
  const doc = await api(`/knowledge/collections/${collection.id}/documents`, {
    name: "Длинный фрагмент", mediaType: "text/plain", content: "я".repeat(1200),
  });
  const before = ollama.calls.length;
  await work(undefined, undefined, { contextWindow: 1024 });
  const saved = await api("/knowledge/documents/" + doc.id);
  assert.equal(saved.status, "failed");
  assert.match(saved.error, /окно модели эмбеддингов/);
  assert.equal(ollama.calls.length, before);
  const events = store.listEvents(0, 100).filter(event => event.data?.documentId === doc.id);
  assert.equal(events.some(event => event.type === "knowledge.embedding.retrying"), false);
  assert.equal(events.filter(event => event.type === "knowledge.embedding.failed" && event.data.contextLimit === "embedding_input").length, 1);
  console.log("Index input rejected before sending the first batch");
}

async function exerciseContextLimit(page, profile, setup, code, reason, budget) {
  const name = profile + "-" + code;
  const limitedEmbedding = code === "embedding_input";
  const input = limitedEmbedding ? "тест ".repeat(3_000) + "35673312" : budget ? question : "слово ".repeat(8_333) + "конец";
  const id = await launch(page, name, setup, input);
  const start = ollama.calls.length;
  const generation = ollama.generations.length;
  await work(undefined, budget, limitedEmbedding ? { contextWindow: 2048 } : undefined);
  const limitedOutput = code === "model_output";
  assert.deepEqual(ollama.calls.slice(start), limitedOutput ? [embeddingRequest, generationRequest] : budget ? [embeddingRequest] : []);
  assert.deepEqual(ollama.generations.slice(generation), limitedOutput ? [{ reserve: 1, finish: "length" }] : []);
  const url = "/runs/" + id;
  const state = await api(url);
  assert.equal(state.status, "failed");
  assert.equal(state.stages[0].maxAttempts, 3);
  assert.deepEqual(state.stages.map(stage => stage.attempt), [1, 0]);
  const trace = await api(url + "/trace");
  assert.equal(trace.events.some(event => event.type === "stage.retrying"), false);
  assert.equal(trace.events.filter(event => event.type === "knowledge.retrieved").length, budget ? 1 : 0);
  assert.ok(state.stages.every(stage => !stage.output));
  const failures = trace.events.filter(event => event.type === "stage.failed");
  assert.deepEqual(failures.map(event => event.data.contextLimit), [code]);
  assert.equal(failures[0].message.includes("слово"), false);
  assert.equal((await api(url + "/artifacts")).artifacts.length, 0);
  const detail = page.locator("#active-run");
  await expect(detail.locator(".run-summary--failed")).toContainText(reason, { timeout: 15_000 });
  await expect(detail.locator("#run-result").getByRole("alert")).toContainText(reason);
  await expect(detail.getByLabel(/Комментарий к решению/)).toHaveCount(0);
  await screenshot(page, name);
  console.log(name, "verified one failed attempt, no output or approval");
}

async function exerciseFailure(page, profile, setup, failed) {
  const embedding = failed === embeddingRequest;
  const name = profile + (embedding ? "-embedding" : "-generation");
  const id = await launch(page, name, setup);
  const url = "/runs/" + id;
  const detail = page.locator("#active-run");
  const result = detail.locator("#run-result");
  const reason = embedding ? "Не удалось построить вектор для поиска по знаниям" : "Модель не смогла подготовить ответ";
  const initial = await api(url);
  const attempts = initial.stages[0].maxAttempts;
  assert.equal(attempts, 3);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const start = ollama.calls.length;
    ollama.injectOnce(failed.path, "reject");
    await work();
    const state = await api(url);
    assert.deepEqual(ollama.calls.slice(start), [
      ...(embedding ? [] : [embeddingRequest]), { ...failed, status: 503, injected: "reject" },
    ]);
    const terminal = attempt === attempts;
    assert.equal(state.status, terminal ? "failed" : "queued");
    assert.equal(state.stages[0].status, state.status);
    assert.equal(state.stages[0].attempt, attempt);
    assert.equal(state.stages[1].attempt, 0);
    assert.ok(state.stages.every(stage => !stage.output));
    const summary = detail.locator(".run-summary");
    await expect(summary).toContainText(reason, { timeout: 15_000 });
    if (terminal) await expect(summary).toHaveClass(/run-summary--failed/, { timeout: 15_000 });
    if (!terminal) {
      await expect(summary).toContainText(`Следующая попытка ${attempt + 1} из ${attempts}`, { timeout: 15_000 });
      await expect(summary.getByRole("button", { name: "Повторить" })).toHaveCount(0);
    }
    await expect(detail.getByLabel(/Комментарий к решению/)).toHaveCount(0);
    await expect(result.getByRole("button", { name: /Скачать/ })).toHaveCount(0);
  }
  const trace = await api(url + "/trace");
  assert.equal(trace.events.filter(e => e.type === "stage.retrying").length, attempts - 1);
  assert.equal(trace.events.filter(e => e.type === "stage.failed").length, 1);
  assert.equal(trace.events.filter(e => e.type === "knowledge.retrieved").length, embedding ? 0 : attempts);
  assert.equal(JSON.stringify(trace).includes("private-provider-body"), false);
  assert.equal((await api(url + "/artifacts")).artifacts.length, 0);
  await expect(result.getByRole("alert")).toContainText(reason + " (HTTP 503)", { timeout: 15_000 });
  await expect(result).toContainText("Итог не создан.");
  await expect(result).not.toContainText("Появится");
  await expect(detail.locator(".stage-rail")).toContainText("Не запускался");
  await expect(result.getByRole("region", { name: "История поиска" })).toHaveCount(embedding ? 0 : 1);
  const metric = detail.locator(".run-summary__metrics dd").first();
  await expect(metric).toHaveText(first);
  assert.ok(await metric.evaluate(element => element.scrollWidth <= element.clientWidth));
  await expect(button(detail, "Повторить")).toBeEnabled();
  await expect(detail).not.toContainText("private-provider-body");
  await result.scrollIntoViewIfNeeded();
  await screenshot(page, name + "-failure");
  await ollama.checkModels();
  console.log(name, "verified", attempts, "attempts with injected HTTP 503, no approval or output");
}

async function exercise(page, profile, setup, loseWorker = false) {
  const id = await launch(page, profile, setup);
  const url = "/runs/" + id;
  const detail = page.locator("#active-run");
  const result = detail.locator("#run-result");
  const start = ollama.calls.length;
  console.log(profile, "queued");
  await work();
  const review = await api(url);
  assert.equal(review.status, "waiting_approval");
  assert.equal(review.stages[0].status, "completed");
  assert.ok(review.stages[0].output.includes(documentCode));
  assert.equal(review.stages[1].status, "waiting_approval");
  assert.equal(review.stages[1].attempt, 0);
  assert.equal((await api(url + "/artifacts")).artifacts.some(a => a.kind === "result"), false);
  assert.deepEqual(ollama.calls.slice(start), [embeddingRequest, generationRequest]);
  const preview = result.locator(":scope > pre");
  await expect(preview).toBeVisible({ timeout: 15_000 });
  await expect(preview).toHaveText(review.stages[0].output);
  const previous = detail.locator(".approval-form-input").filter({ hasText: first });
  await previous.locator("summary").click();
  await expect(previous.locator("pre")).toBeVisible();
  await expect(previous.locator("pre")).toHaveText(review.stages[0].output);
  await previous.scrollIntoViewIfNeeded();
  await screenshot(page, profile + "-input");
  const comment = "Код сверен с учебным регламентом";
  await detail.getByLabel(/Комментарий к решению/).fill(comment);
  const approve = button(detail, "Разрешить продолжение");
  await approve.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
  await expect(approve).toBeInViewport({ ratio: 0.98 });
  await expect(detail.getByLabel(/Комментарий к решению/)).toBeInViewport();
  await screenshot(page, profile + "-approval");
  const approval = page.waitForResponse(r => r.url().endsWith("/approvals/" + review.stages[1].id) && r.request().method() === "POST");
  await approve.click();
  const accepted = await approval;
  assert.ok(accepted.ok());
  assert.equal(accepted.request().postDataJSON().comment, comment);
  assert.equal((await api(url)).stages[1].status, "queued");
  const decisions = await api("/approvals/history?status=approved&q=" + encodeURIComponent(review.stages[1].id));
  assert.equal(decisions.items.length, 1);
  assert.equal(decisions.items[0].runId, id);
  assert.equal(decisions.items[0].comment, comment);
  console.log(profile, "approved");
  let deadline;
  if (loseWorker) {
    await work(ollama.injectOnce(generationRequest.path, "hold"));
    const interrupted = await api(url);
    assert.equal(interrupted.status, "running");
    assert.equal(interrupted.stages[1].attempt, 1);
    assert.equal(interrupted.stages[1].status, "running");
    assert.equal(interrupted.stages[1].output, null);
    const lease = store.db.prepare("SELECT lease_expires_at FROM stages WHERE id = ? AND run_id = ?")
      .get(review.stages[1].id, id);
    deadline = Date.parse(lease.lease_expires_at);
    assert.ok(deadline > Date.now(), "Worker was not interrupted during an active lease");
    assert.equal((await api(url + "/artifacts")).artifacts.filter(a => a.kind === "result").length, 0);
    console.log(profile, "disconnected, waiting for the real lease deadline");
    await expect.poll(async () => {
      store.maintenanceTick();
      return (await api(url)).status;
    }, { timeout: 85_000, intervals: [500, 1000] }).toBe("queued");
    await expect(detail.locator(".run-summary")).toContainText("Исполнитель не продлил срок работы", { timeout: 15_000 });
    await expect(result).toContainText("Промежуточный ответ");
    await expect(button(result, "Скачать")).toHaveCount(0);
    const partialEvent = page.waitForEvent("download");
    await button(result, "Скачать ответ этапа").click();
    const partial = await partialEvent;
    assert.equal(partial.suggestedFilename(), "stage-output.md");
    const partialText = await readFile(await partial.path(), "utf8");
    assert.ok(partialText.startsWith(review.stages[0].output));
    assert.match(partialText, /\[K1 · /);
    assert.doesNotMatch(partialText, /\[K2 · /, "First answer must not claim sources from a later attempt");
    const technical = detail.locator("details.run-technical");
    await technical.locator(":scope > summary").click();
    await technical.getByRole("tab", { name: "Вход и результат" }).click();
    const io = technical.locator(".io-download");
    await expect(io).toContainText("Промежуточный ответ");
    const otherDownload = page.waitForEvent("download");
    await button(io, "Скачать ответ этапа").click();
    const otherFile = await otherDownload;
    assert.equal(otherFile.suggestedFilename(), "stage-output.md");
    assert.equal(await readFile(await otherFile.path(), "utf8"), partialText);
    await technical.locator(":scope > summary").click();
    await detail.locator(".run-summary").scrollIntoViewIfNeeded();
    await screenshot(page, profile + "-requeued");
    const retry = await api(url);
    assert.equal(retry.stages[1].status, "queued");
    assert.equal(retry.stages[1].attempt, 1);
    assert.equal(retry.stages[0].output, review.stages[0].output);
    assert.equal((await api(url + "/artifacts")).artifacts.filter(a => a.kind === "result").length, 0);
  }
  await work();
  const completed = await api(url);
  assert.equal(completed.status, "completed");
  const answer = completed.stages[1].output;
  assert.ok(answer.includes(documentCode), "Answer did not use the indexed code");
  assert.equal(completed.stages[0].output, review.stages[0].output);
  assert.deepEqual(completed.stages.map(stage => stage.agent.id), setup.agents);
  assert.deepEqual(completed.stages.map(stage => stage.attempt), [1, loseWorker ? 2 : 1]);
  assert.deepEqual(ollama.calls.slice(start), [embeddingRequest, generationRequest,
    ...(loseWorker ? [embeddingRequest, { ...generationRequest, status: null, injected: "hold" }] : []),
    embeddingRequest, generationRequest]);
  const trace = await api(url + "/trace");
  const expired = trace.events.filter(event => event.type === "lease.expired");
  assert.equal(expired.length, loseWorker ? 1 : 0);
  if (loseWorker) {
    assert.equal(expired[0].stageId, review.stages[1].id);
    assert.equal(expired[0].data.retrying, true);
    assert.ok(Date.parse(expired[0].createdAt) >= deadline, "Requeued before the lease deadline");
  }
  const finalDecisions = await api("/approvals/history?status=approved&q=" + encodeURIComponent(review.stages[1].id));
  assert.deepEqual(finalDecisions.items, decisions.items);
  assert.deepEqual(completed.stages.map(stage => stage.id), review.stages.map(stage => stage.id));
  const received = trace.events.filter(event => event.type === "trace.input" && event.stageId === completed.stages[1].id);
  assert.deepEqual(received.map(event => event.data.attempt), loseWorker ? [1, 2] : [1]);
  for (const event of received) {
    assert.deepEqual(event.data.context, [{ agentName: first, output: review.stages[0].output }]);
  }
  const reads = trace.events.filter(event => event.type === "knowledge.retrieved");
  assert.equal(reads.length, loseWorker ? 3 : 2);
  for (const stage of completed.stages) {
    assert.equal(stage.nodeName, "ollama-browser");
    assert.ok(stage.metrics.modelCalls > 0 && stage.metrics.inputTokens > 0 && stage.metrics.outputTokens > 0);
    const { queries, hits } = reads.findLast(event => event.stageId === stage.id).data;
    assert.equal(queries[0].dimensions, setup.dimensions);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].provenance.documentId, setup.documentId);
    assert.equal(hits[0].provenance.documentSha256, sha(documentText));
    assert.equal(hits[0].provenance.chunkSha256, sha(hits[0].content));
    assert.ok(hits[0].content.includes(documentCode));
  }
  const sources = store.getRunKnowledgeSources(id);
  assert.equal(sources.length, reads.length);
  assert.equal(new Set(sources.map(source => source.marker)).size, sources.length);
  const sourceAttempts = sources.map(source => [source.marker, source.stageAttempt]).sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(sourceAttempts, loseWorker ? [["K1", 1], ["K2", 1], ["K3", 2]] : [["K1", 1], ["K2", 1]]);
  for (const event of reads) assert.equal(event.data.stageAttempt, event.data.hits[0].stageAttempt);
  const markers = [...answer.matchAll(/\[K\d+(?:[ \t]*[,/][ \t]*K\d+)*\]/g)].flatMap(match => match[0].match(/K\d+/g));
  assert.ok(markers.length && markers.every(marker => sources.some(source => source.marker === marker
    && completed.stages.some(stage => stage.id === source.stageId && stage.attempt === source.stageAttempt))),
    "Result must cite indexed sources only");
  const marker = markers[0];
  await expect(detail.locator(".run-summary")).toContainText("Заверш", { timeout: 15_000 });
  await page.reload();
  await expect(preview).toBeVisible({ timeout: 15_000 });
  await expect(preview).toHaveText(answer);
  assert.ok(await preview.evaluate(element => parseFloat(getComputedStyle(element).fontSize) >= 14));
  const links = preview.getByRole("link");
  await expect(links).toHaveCount(markers.length);
  const link = links.first();
  await expect(link).toBeVisible({ timeout: 15_000 });
  await expect(result).toContainText(documentCode);
  const href = await link.getAttribute("href");
  assert.ok(href.startsWith("#knowledge?"));
  const params = new URLSearchParams(href.split("?")[1]);
  const provenance = sources.find(source => source.marker === marker).provenance;
  assert.equal(params.get("documentId"), setup.documentId);
  assert.equal(params.get("chunkId"), provenance.chunkId);
  assert.equal(params.get("sha256"), provenance.documentSha256);
  const event = page.waitForEvent("download");
  await button(result, "Скачать").click();
  const download = await event;
  assert.equal(download.suggestedFilename(), "result.md");
  const markdown = await readFile(await download.path(), "utf8");
  assert.ok(markdown.startsWith(answer));
  assert.ok(markdown.includes(href));
  const artifacts = (await api(url + "/artifacts")).artifacts;
  assert.equal(artifacts.filter(a => a.kind === "stage_output").length, 2);
  const finals = artifacts.filter(a => a.kind === "result");
  assert.equal(finals.length, 1);
  async function readArtifact(artifact) {
    const bytes = Buffer.from(await (await request("/artifacts/" + artifact.id + "/download")).arrayBuffer());
    assert.equal(bytes.length, artifact.sizeBytes);
    assert.equal(sha(bytes), artifact.sha256);
    return bytes.toString("utf8");
  }
  for (const stage of completed.stages) {
    const file = artifacts.find(a => a.stageId === stage.id && a.kind === "stage_output");
    assert.equal(await readArtifact(file), stage.output);
  }
  const stored = await readArtifact(finals[0]);
  assert.ok(stored.includes(answer));
  assert.ok(stored.includes(docName));
  if (loseWorker) {
    const history = result.getByRole("region", { name: "История поиска" });
    await expect(history.locator("summary")).toHaveCount(3);
    await expect(history.locator("summary").filter({ hasText: "[K2]" })).toContainText("Попытка 1");
    await expect(history.locator("summary").filter({ hasText: "[K3]" })).toContainText("Попытка 2");
    for (const file of [stored, markdown]) {
      assert.match(file, /\[K1 · /);
      assert.doesNotMatch(file, /\[K2 · /, "A lost attempt must not supply evidence to either download");
      assert.match(file, /\[K3 · /);
    }
  }
  await result.scrollIntoViewIfNeeded();
  await screenshot(page, profile + "-result");
  await link.click();
  await expect(page).toHaveURL(base + "/" + href);
  const document = page.getByRole("region", { name: "Предпросмотр документа" });
  await expect(document.locator("mark")).toBeVisible();
  await expect(document.locator("mark")).toHaveText(documentText);
  await expect(document.getByRole("alert")).toHaveCount(0);
  await screenshot(page, profile + "-source");
  await page.goBack();
  await expect(page).toHaveURL(base + "/#runs/" + id);
  await expect(result).toContainText(documentCode);
  await expect(preview).toHaveText(answer);
  await ollama.checkModels();
  console.log(profile, "verified", id, "retrievals", reads.length, "source", marker, "artifacts", artifacts.length);
}

try {
  await build({ root: path.resolve("apps/web"), logLevel: "error", build: { outDir: webDistPath, emptyOutDir: true } });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + server.address().port;
  ollama = await localOllama({ port, chatModel, embeddingModel, nativeEmbeddings });
  const setup = await prepare();
  if (recovery) await exerciseEmbeddingLimit();
  assert.deepEqual(ollama.calls, [embeddingRequest]);
  if (recovery) await exerciseDefaultChunks();
  if (recovery && nativeEmbeddings) await exerciseNativeRefusal();
  browser = await chromium.launch({ headless: true, executablePath, args: ["--no-proxy-server"] });
  for (const [profile, width, height] of [["desktop", 1440, 1000], ["mobile", 390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true, serviceWorkers: "block" });
    const errors = [];
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === base) return route.continue();
      errors.push("Unexpected external browser request");
      return route.abort();
    });
    await context.addInitScript(({ token, base }) => {
      if (location.origin === base) localStorage.setItem("agat.admin-token.v1", token);
    }, { token: adminToken, base });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    try {
      if (recovery) {
        await exerciseContextLimit(page, profile, setup, "retrieval_query", "Запрос поиска с результатами предыдущих этапов превысил 50 000 символов");
        await exerciseContextLimit(page, profile, setup, "embedding_input", "не помещается в окно модели эмбеддингов");
        await exerciseContextLimit(page, profile, setup, "model_input", "не помещаются вместе с резервом для ответа",
          { contextWindow: 1024, maxOutputTokens: 256 });
        await exerciseContextLimit(page, profile, setup, "model_output", "Ответ исчерпал лимит генерации",
          { contextWindow: 8192, maxOutputTokens: 1 });
        await exerciseFailure(page, profile, setup, embeddingRequest);
        await exerciseFailure(page, profile, setup, generationRequest);
        if (profile === "mobile") await exercise(page, profile + "-recovery", setup, true);
      } else {
        await exercise(page, profile, setup);
      }
      assert.deepEqual(errors, []);
    } catch (error) {
      await screenshot(page, profile + "-failed").catch(() => {});
      throw error;
    } finally { await context.close(); }
  }
} finally {
  await ollama?.close();
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  store.close();
  rmSync(root, { recursive: true, force: true });
}
