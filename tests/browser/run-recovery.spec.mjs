import { expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { getInternalReportPack } from "../../apps/coordinator/dist/process-packs.js";
import { test } from "./isolated-coordinator.mjs";

test("a failed run keeps the intermediate answer distinct even after its error leaves the overview", async ({ page, recovery }, info) => {
  const {store, base} = recovery;
  const model = "test-local";
  const worker = store.registerNode({ name: "fixture", platform: "test", models: [model] });
  const agents = ["Сбор данных", "Проверка итогового ответа", "Подготовка письма"]
    .map(name => store.createAgent({ name, model, role: "Ответы", systemPrompt: "Answer." }).id);
  const create = name => store.createRun({ name, input: "Проверка", agentIds: agents, approvalRequired: false });
  const run = create("Сбой генерации");
  function shiftOverview() {
    const other = store.createRun({ name: "Заполняем журнал", input: "Проверка", agentIds: [agents[0]], priority: 100, approvalRequired: false });
    const lease = store.leaseNext(worker.id);
    expect(lease.run.id).toBe(other.id);
    for (let i = 0; i < 90; i++) store.appendLeaseEvent(worker.id, lease.leaseId, "info", "Запись " + i, null);
    store.completeLease(worker.id, lease.leaseId, "Готово");
  }
  const saved = "Предварительные данные за сентябрь";
  store.completeLease(worker.id, store.leaseNext(worker.id).leaseId, saved);
  const fail = () => store.failLease(worker.id, store.leaseNext(worker.id).leaseId,
    "RuntimeError: Model endpoint returned HTTP 503: private-provider-body");
  expect(fail().retrying).toBe(true);
  shiftOverview();
  const url = base + "/#runs/" + run.id;
  await page.goto(url);
  const detail = page.locator("#active-run");
  const result = detail.locator("#run-result");
  const summary = detail.locator(".run-summary");
  await expect(summary).toContainText("Следующая попытка 2 из 3");
  await expect(summary).not.toContainText("private-provider-body");
  await expect(summary.getByRole("button", { name: "Повторить" })).toHaveCount(0);
  await expect(result).toContainText("Промежуточный ответ");
  expect(fail().retrying).toBe(true);
  expect(fail().retrying).toBe(false);
  shiftOverview();
  const trace = page.waitForResponse(response => response.url().endsWith("/runs/" + run.id + "/trace"));
  await page.reload();
  expect((await trace).ok()).toBe(true);
  await expect(detail.locator(".run-technical")).not.toHaveAttribute("open");
  await expect(result.getByRole("alert")).toContainText("Модель не смогла подготовить ответ (HTTP 503)");
  await expect(summary).not.toContainText("private-provider-body");
  await expect(result).not.toContainText("private-provider-body");
  await expect(result).toContainText("Итог не создан.");
  await expect(result.locator("pre")).toHaveText(saved);
  await expect(detail.locator(".stage-rail")).toContainText("Не запускался");
  await expect(summary.getByRole("button", { name: "Повторить" })).toBeEnabled();
  const metric = summary.locator("dd").first();
  expect(await metric.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  const downloaded = page.waitForEvent("download");
  await result.getByRole("button", { name: "Скачать ответ этапа" }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe("stage-output.md");
  expect(await readFile(await file.path(), "utf8")).toContain(saved);
  await result.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("run-recovery.png") });
  const technical = detail.locator(".run-technical");
  await technical.locator(":scope > summary").click();
  await technical.getByRole("tab", { name: "Вход и результат" }).click();
  const io = technical.locator(".io-panel");
  await expect(io).toContainText("Промежуточный ответ");
  await expect(io).not.toContainText("Финальный результат");
  await expect(io).not.toContainText("ещё не сформирован");
  await expect(io).toContainText("Не запускался");
  const other = page.waitForEvent("download");
  await io.getByRole("button", { name: "Скачать ответ этапа" }).click();
  const same = await other;
  expect(same.suggestedFilename()).toBe("stage-output.md");
  expect(await readFile(await same.path())).toEqual(await readFile(await file.path()));
  const empty = create("Пустой последний ответ");
  for (const output of [saved, "Ещё один ответ", ""]) store.completeLease(worker.id, store.leaseNext(worker.id).leaseId, output);
  await page.goto(base + "/#runs/" + empty.id);
  await expect(result).toContainText("Последний этап завершён без ответа.");
  await expect(result.getByRole("button", { name: /Скачать/ })).toHaveCount(0);
  await expect(result).not.toContainText("Ещё один ответ");
  const limited = create("Проверка объёма данных");
  expect(store.failLease(worker.id, store.leaseNext(worker.id).leaseId, "private-document", "retrieval_query").retrying).toBe(false);
  await page.goto(base + "/#runs/" + limited.id);
  await expect(summary).toContainText("Сократите задание или разбейте процесс на части.");
  await expect(summary).not.toContainText("Следующая попытка");
  await expect(result.getByRole("alert")).toContainText("50 000 символов");
  await expect(result.getByRole("button", { name: /Скачать/ })).toHaveCount(0);
  await expect(detail).not.toContainText("private-document");
  await summary.scrollIntoViewIfNeeded();
  expect(await summary.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("run-context-limit.png") });
});

test("failed indexing explains the existing wait, stops new queues and allows recovery after explicit cancellation", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const pack = getInternalReportPack(4);
  const worker = store.registerNode({name: "fixture", platform: "test", models: [pack.defaults.model], embeddingModels: ["fixture-embedding"]});
  const collection = store.createKnowledgeCollection({name: "Index fixture", embeddingModel: "fixture-embedding"});
  const doc = store.ingestKnowledgeDocument(collection.id, {name: "Source", content: "Учебные данные."});
  const options = {version: 4, manifestSha256: pack.manifestSha256, model: pack.defaults.model, knowledgeCollectionIds: [collection.id]};
  const installation = store.installProcessPack(pack.id, options).installation;
  const run = store.startProcess(installation.processId, {version: installation.processVersion, input: pack.sample.input,
    knowledgeCollectionIds: [collection.id], startMode: "queue"});
  // Even a request already in flight when indexing fails must not deliver
  // its updated collection before the form receives the refusal.
  const refresh = Promise.withResolvers();
  async function holdFailure(route) {
    const response = await route.fetch();
    const overview = await response.json();
    if (overview.knowledge.collections.some(c => c.id === collection.id && c.failedDocuments)) await refresh.promise;
    await route.fulfill({response});
  }
  await page.route("**/overview", holdFailure);
  const stale = await openReport();
  const question = stale.getByLabel("Вопрос для отчёта");
  await question.fill("Мой вопрос");
  for (const value of ["CSV", "Месяц", "Отдел", "Бухгалтерия", "Январь", "Февраль", "Заявки"]) {
    await stale.getByPlaceholder(value, {exact: true}).fill(value);
  }
  await stale.getByLabel("Режим запуска отчёта").selectOption("queue");
  const queue = stale.getByRole("button", {name: "Поставить отчёт в очередь"});
  await expect(queue).toBeEnabled();
  const updated = stale.getByRole("region", {name: "Готовность сценария"});
  const explain = updated.getByText("Передать вопрос администратору", {exact: true});
  const lastRefusal = updated.getByLabel("Описание для администратора");
  try {
    const job = store.leaseKnowledgeEmbedding(worker.id);
    expect(store.failKnowledgeEmbedding(worker.id, job.leaseId, "private-reason", "embedding_input")).toEqual({retrying: false});
    expect(store.leaseNext(worker.id)).toBeNull();
    const refusal = page.waitForResponse(response => response.url().endsWith("/report-tasks") && response.status() === 409);
    await queue.click();
    await refusal;
    await expect(updated.getByText(/индексация завершилась ошибкой.*активные запуски/)).toBeVisible();
    await expect(queue).toBeDisabled();
    await expect(question).toHaveValue("Мой вопрос");
    if (!info.project.use.isMobile) {
      await explain.click();
      await expect(lastRefusal).toHaveValue(/очередь недоступна/);
    }
  } finally { refresh.resolve(); }
  await expect(updated.getByRole("status").filter({hasText: /Сведения об источниках изменились/})).toBeVisible({timeout: 22_000});
  await page.unroute("**/overview", holdFailure);
  await expect(updated.getByLabel("Состояния сценария")).toHaveCount(0);
  if (info.project.use.isMobile) await explain.click();
  await expect(lastRefusal).toBeVisible();
  await expect(lastRefusal).toHaveValue(/При последней попытке.*очередь была недоступна/is);
  await expect(lastRefusal).not.toHaveValue(/Index fixture|private-reason|Можно поставить/);
  await expect(updated).toContainText(/индексация завершилась ошибкой.*активные запуски/);
  await expect(queue).toBeDisabled();
  await expect(question).toHaveValue("Мой вопрос");
  await lastRefusal.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("last-refusal.png"), scale: "css"});
  expect(await stale.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1)).toBe(true);
  await expect(stale.getByText(/Готовность изменилась/)).toBeVisible();
  const refreshButton = updated.getByRole("button", {name: "Проверить снова"});
  await page.route("**/process-packs/internal-report/preflight", route => route.fulfill({status: 503, json: {}}), {times: 1});
  await refreshButton.click();
  await expect(updated.getByRole("alert")).toContainText("Повторите проверку");
  await expect(stale.getByText(/Готовность изменилась/)).toHaveCount(0);
  await expect(question).toBeDisabled();
  await expect(question).toHaveValue("Мой вопрос");
  await refreshButton.click();
  await expect(updated.getByText(/индексация завершилась ошибкой/)).toBeVisible();
  await expect(stale.getByText(/Готовность изменилась/)).toHaveCount(0);
  await expect(updated.getByRole("status").filter({hasText: /Сведения об источниках изменились/})).toHaveCount(0);
  await expect(updated.getByLabel("Состояния сценария")).toBeVisible();
  await expect(lastRefusal).not.toHaveValue(/При последней попытке/);
  await expect(question).toHaveValue("Мой вопрос");
  await stale.getByRole("button", {name: "Закрыть", exact: true}).click();

  await page.goto(base + "/#runs/" + run.runId);
  const summary = page.getByRole("region", {name: "Текущее состояние запуска"});
  await expect(summary).toContainText("Подготовка документов завершилась ошибкой");
  await expect(summary).not.toContainText("планировщик освободит");
  await expect(summary).not.toContainText("private-reason");
  const source = summary.getByRole("link", {name: "Проверить документы с ошибкой"});
  await expect(source).toHaveAttribute("href", "#knowledge?collectionId=" + collection.id);
  await summary.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("index-failed.png")});
  expect(await summary.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

  async function openReport() {
    await page.goto(base + "/#runs");
    await page.getByRole("button", {name: "Отчёты", exact: true}).click();
    return page.getByRole("dialog", {name: "Отчёты по документам"});
  }
  const dialog = await openReport();
  const panel = dialog.getByRole("region", {name: "Готовность сценария"});
  await expect(panel.getByText(/индексация завершилась ошибкой.*активные запуски/)).toBeVisible();
  await panel.getByText("Передать вопрос администратору", {exact: true}).click();
  const note = panel.getByLabel("Описание для администратора");
  await expect(note).toHaveValue(/очередь недоступна/);
  await expect(note).toHaveValue(/Перед повтором проверьте/);
  await expect(note).not.toHaveValue(/Index fixture|private-reason|Можно поставить/);
  await dialog.getByRole("button", {name: "Закрыть", exact: true}).click();
  await page.goto(base + "/#runs/" + run.runId);
  const stop = summary.getByRole("button", {name: "Остановить", exact: true});
  await stop.click();
  const confirm = summary.getByRole("group", {name: "Подтверждение остановки запуска"});
  await confirm.getByRole("button", {name: "Остановить", exact: true}).click();
  await expect(summary.getByText("Отменён", {exact: true})).toBeVisible();
  await expect(source).toHaveCount(0);
  await openReport();
  await expect(panel.getByText(/индексация завершилась ошибкой/)).toBeVisible();
  await expect(panel).not.toContainText("активные запуски");
  await panel.getByRole("link", {name: "Проверить документы и повторить индексацию"}).click();
  const reindex = page.waitForResponse(response => response.url().endsWith("/documents/" + doc.id + "/reindex"));
  await page.getByRole("button", {name: "Переиндексировать Source", exact: true}).click();
  expect((await reindex).ok()).toBe(true);
  const next = store.leaseKnowledgeEmbedding(worker.id);
  store.completeKnowledgeEmbedding(worker.id, next.leaseId, next.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
  await openReport();
  await expect(panel.getByText("Блокирующих причин сейчас нет.")).toBeVisible();
  await expect(panel.getByText("Передать вопрос администратору")).toHaveCount(0);
});
