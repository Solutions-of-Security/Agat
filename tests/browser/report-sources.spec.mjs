import { expect } from "@playwright/test";
import { getInternalReportPack } from "../../apps/coordinator/dist/process-packs.js";
import { pdfFile } from "../../apps/coordinator/test/knowledge-file-fixtures.ts";
import { test } from "./isolated-coordinator.mjs";

function install(store, collections) {
  const pack = getInternalReportPack(4);
  const { installation } = store.installProcessPack(pack.id, { version: pack.version, model: pack.defaults.model,
    manifestSha256: pack.manifestSha256, knowledgeCollectionIds: collections.map(c => c.id) });
  expect(installation.knowledgeCollectionIds.sort()).toEqual(collections.map(c => c.id).sort());
}

async function open(page, base) {
  await page.goto(base + "/#runs");
  await page.getByRole("button", { name: "Отчёты", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Отчёты по документам" });
  await expect(dialog.getByLabel("Вопрос для отчёта")).toBeVisible();
  return dialog;
}

test("report sources show only the installed collections and preserve an unsent task", async ({ page, recovery }, info) => {
  const { store, base } = recovery;
  const collection = store.createKnowledgeCollection({ name: "Сводка отдела", embeddingModel: "test-embed" });
  const same = store.ingestKnowledgeDocument(collection.id, { name: "Смены.txt", content: "Январь — первая смена" });
  const unrelated = store.createKnowledgeCollection({ name: "Соседний отдел", embeddingModel: "other" });
  store.ingestKnowledgeDocument(unrelated.id, { name: "Соседний файл", content: "Февраль — вторая смена" });
  install(store, [collection]);
  const paths = [];
  page.on("request", req => {
    const { pathname } = new URL(req.url());
    if (/\/collections\/[^/]+\/documents$|\/report-tasks$|\/instances$/.test(pathname)) paths.push(pathname);
  });
  const dialog = await open(page, base);
  const question = dialog.getByLabel("Вопрос для отчёта");
  await page.screenshot({ path: info.outputPath("sources-collapsed.png"), scale: "css" });
  await question.fill("Сколько смен?");
  const sources = dialog.getByRole("region", { name: "Источники отчёта" });
  await expect(sources).toContainText("Сводка отдела");
  await expect(sources).not.toContainText("Соседний");
  await expect(sources).toContainText("Готово 0 из 1");
  expect(paths).toEqual([]);
  await sources.getByText("Сводка отдела", { exact: true }).click();
  const link = sources.getByRole("link", { name: same.name, exact: true });
  const hash = "#knowledge?" + new URLSearchParams({ projectId: "default", documentId: same.id, sha256: same.contentSha256 });
  await expect(link).toHaveAttribute("href", hash);
  await expect(sources.getByText("В очереди", { exact: true })).toBeVisible();
  await expect(sources).not.toContainText("Январь");
  await expect(sources).not.toContainText("Соседний");
  await expect(sources.getByRole("button", { name: /Удалить|Переиндексировать/ })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("sources-open.png"), scale: "css" });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await link.click();
  await page.getByRole("button", { name: "Остаться в форме" }).click();
  await expect(question).toHaveValue("Сколько смен?");
  const node = store.registerNode({ name: "local", platform: "test", models: ["local"], embeddingModels: ["test-embed"] });
  const lease = store.leaseKnowledgeEmbedding(node.id);
  expect(store.completeKnowledgeEmbedding(node.id, lease.leaseId, lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1,0] }))).completed).toBe(true);
  await expect(sources).toContainText("Готово 1 из 1", { timeout: 22_000 });
  await expect(sources.getByText("Готов", { exact: true })).toBeVisible();
  const notice = dialog.getByText(/Сведения об источниках изменились/);
  await expect(notice).toBeVisible();
  await expect(dialog.getByLabel("Состояния сценария")).toHaveCount(0);
  await dialog.getByRole("region", { name: "Готовность сценария" }).getByRole("button", { name: "Проверить снова" }).click();
  await expect(notice).toHaveCount(0);
  await expect(dialog.getByLabel("Состояния сценария")).toBeVisible();
  await expect(question).toBeEnabled();
  await expect(question).toHaveValue("Сколько смен?");
  await link.click();
  await page.getByRole("button", { name: "Перейти без сохранения", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe(hash);
  await expect(page.locator(".knowledge-preview__text")).toContainText("Январь — первая смена");
  expect(paths.length).toBeGreaterThanOrEqual(2);
  expect(paths.every(path => path.endsWith("/collections/" + collection.id + "/documents"))).toBe(true);
});

test("the report can inspect an archived failure, retry a read and detect changed text", async ({ page, recovery }, info) => {
  const { store, base } = recovery;
  const name = "Архив".repeat(20);
  const collection = store.createKnowledgeCollection({ name, embeddingModel: "archive" });
  const other = store.createKnowledgeCollection({ name: "Справки", embeddingModel: "other" });
  const node = store.registerNode({ name: "archive", platform: "test", models: ["test"], embeddingModels: ["archive"] });
  const old = store.ingestKnowledgeDocument(collection.id, { name: "Смена".repeat(30), content: "Предыдущий месяц" });
  store.failKnowledgeEmbedding(node.id, store.leaseKnowledgeEmbedding(node.id).leaseId, "private diagnostic", "embedding_input");
  store.db.prepare("UPDATE knowledge_documents SET created_at = ? WHERE id = ?").run("2025-01-01T00:00:00.000Z", old.id);
  store.atomic(() => {
    for (let i = 1; i <= 50; i++) store.ingestKnowledgeDocument(collection.id, { name: "Июнь " + i, content: "Материал " + i });
  });
  install(store, [other, collection]);
  await page.route("**/collections/" + collection.id + "/documents?view=all", route => route.fulfill({
    status: 503, json: { error: "hidden details" },
  }), { times: 1 });
  const dialog = await open(page, base);
  const sources = dialog.getByRole("region", { name: "Источники отчёта" });
  await sources.getByText("Справки", { exact: true }).click();
  await expect(sources.getByText("Документов пока нет.")).toBeVisible();
  const archive = sources.locator("details").filter({ hasText: name });
  await archive.getByText(name, { exact: true }).click();
  await expect(archive.getByRole("alert")).toContainText("Не удалось загрузить документы коллекции");
  await expect(archive).not.toContainText("hidden details");
  await archive.getByRole("button", { name: "Повторить загрузку" }).click();
  await expect(archive.getByRole("link")).toHaveCount(50);
  const original = archive.getByRole("link", { name: old.name, exact: true });
  await expect(original).toHaveCount(0);
  await archive.getByRole("button", { name: "Далее" }).click();
  await expect(original).toBeVisible();
  await expect(archive.getByText("Ошибка", { exact: true })).toBeVisible();
  await expect(archive).not.toContainText("private diagnostic");
  await archive.getByRole("button", { name: "Ошибки и проверка · 1" }).click();
  await expect(original).toBeVisible();
  await expect(archive.getByRole("button", { name: "К обзору" })).toHaveCount(0);
  await expect(archive.getByRole("button", { name: "Назад" })).toHaveCount(0);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await original.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("sources-archive.png"), scale: "css" });
  await page.route("**/api/v1/knowledge/documents/" + old.id, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), contentSha256: "f".repeat(64) } });
  });
  await original.click();
  await expect(page.locator(".knowledge-preview")).toContainText("Текст документа изменился с момента открытия списка источников");
  await expect(page.locator(".knowledge-preview")).not.toContainText("после запуска");
});

test("a change of active pack hides the old sources but keeps the task and its launch mode", async ({ page, recovery }) => {
  const { store, base } = recovery;
  const collection = store.createKnowledgeCollection({ name: "Отдел", embeddingModel: "test" });
  const other = store.createKnowledgeCollection({ name: "Другой", embeddingModel: "other" });
  const original = store.ingestKnowledgeDocument(collection.id, { name: "Файл A", content: "21 час" });
  store.ingestKnowledgeDocument(other.id, { name: "Файл Б", content: "22 часа" });
  install(store, [collection]);
  const v4 = getInternalReportPack(4), v3 = getInternalReportPack(3);
  store.installProcessPack(v3.id, { version: 3, manifestSha256: v3.manifestSha256, model: v3.defaults.model, knowledgeCollectionIds: [other.id] });
  const dialog = await open(page, base);
  const mode = dialog.getByLabel("Режим запуска отчёта");
  await mode.selectOption("queue");
  const sources = dialog.getByRole("region", { name: "Источники отчёта" });
  await sources.getByText(collection.name, { exact: true }).click();
  await sources.getByRole("link", { name: original.name, exact: true }).click();
  await page.getByRole("button", { name: "Остаться в форме" }).click();
  await expect(mode).toHaveValue("queue");
  const question = dialog.getByLabel("Вопрос для отчёта");
  await question.fill("Сохранить введённое");
  store.activateProcessPack(v3.id, { version: 3, manifestSha256: v3.manifestSha256, expectedActiveManifestSha256: v4.manifestSha256 });
  await expect(dialog.getByText(/Активный пакет изменился/)).toBeVisible({ timeout: 22_000 });
  await expect(sources).toHaveCount(0);
  await expect(dialog.getByRole("region", { name: "Готовность сценария" })).toHaveCount(0);
  await expect(question).toHaveValue("Сохранить введённое");
  await expect(question).toBeDisabled();
  await expect(dialog.getByRole("button", { name: /Поставить отчёт в очередь/ })).toBeDisabled();
  store.ingestKnowledgeDocument(collection.id, { name: "Дополнение", content: "23 часа" });
  store.activateProcessPack(v4.id, { version: 4, manifestSha256: v4.manifestSha256, expectedActiveManifestSha256: v3.manifestSha256 });
  await expect(question).toBeEnabled({ timeout: 22_000 });
  await expect(question).toHaveValue("Сохранить введённое");
  await expect(mode).toHaveValue("queue");
  await expect(sources).toContainText(collection.name);
  await expect(sources).not.toContainText(other.name);
  await expect(sources).toContainText("Готово 0 из 2");
  await expect(dialog.getByLabel("Состояния сценария")).toBeVisible();
  store.deleteKnowledgeCollection(collection.id);
  await expect(dialog.getByText(/Часть коллекций недоступна/)).toBeVisible({ timeout: 22_000 });
  await expect(sources).toHaveCount(0);
  await expect(dialog.getByLabel("Состояния сценария")).toHaveCount(0);
  await expect(question).toBeDisabled();
});

test("rejecting an outdated queue submission shows the actual blockers from the server", async ({ page, recovery }) => {
  const { store, base } = recovery;
  const collection = store.createKnowledgeCollection({ name: "Документы", embeddingModel: "test" });
  const replacement = store.createKnowledgeCollection({ name: "Архив", embeddingModel: "test" });
  install(store, [collection]);
  const dialog = await open(page, base);
  const form = dialog.getByRole("region", { name: "Задание для отчёта" });
  await form.getByLabel("Вопрос для отчёта").fill("Как изменились заявки?");
  for (const value of ["CSV", "Месяц", "Отдел", "Бухгалтерия", "Январь", "Февраль", "Заявки"]) {
    await form.getByPlaceholder(value, { exact: true }).fill(value);
  }
  await form.getByLabel("Режим запуска отчёта").selectOption("queue");
  const queue = form.getByRole("button", { name: /Поставить отчёт в очередь/ });
  await expect(queue).toBeEnabled();
  const pdf = await store.uploadKnowledgeDocument(collection.id, {
    name: "Источник.pdf", mediaType: "application/pdf", contentBase64: pdfFile(["Review", "", "Total"]).toString("base64"),
  });
  expect(pdf.status).toBe("review_required");
  const readiness = dialog.getByRole("region", { name: "Готовность сценария" });
  await expect(readiness.getByText(/Сведения об источниках изменились/)).toBeVisible({ timeout: 22_000 });
  const response = page.waitForResponse(r => r.url().endsWith("/report-tasks"));
  await queue.click();
  const rejected = await response;
  expect(rejected.status()).toBe(409);
  const result = await rejected.json();
  await expect(readiness.getByLabel("Состояния сценария")).toBeVisible();
  await expect(readiness).toContainText(result.preflight.blockers.find(b => b.blocks === "queue").message);
  await expect(queue).toBeDisabled();
  await expect(form.getByLabel("Вопрос для отчёта")).toHaveValue("Как изменились заявки?");
  await expect(form.getByText(/Готовность изменилась/)).toBeVisible();
  const v4 = getInternalReportPack(4), v3 = getInternalReportPack(3);
  store.installProcessPack(v3.id, { version: 3, manifestSha256: v3.manifestSha256, model: v3.defaults.model, knowledgeCollectionIds: [replacement.id] });
  store.activateProcessPack(v3.id, { version: 3, manifestSha256: v3.manifestSha256, expectedActiveManifestSha256: v4.manifestSha256 });
  await expect(dialog.getByText(/Активный пакет изменился/)).toBeVisible({ timeout: 22_000 });
  await expect(readiness).toHaveCount(0);
  await expect(form.getByText(/Готовность изменилась/)).toHaveCount(0);
  await expect(form.getByLabel("Вопрос для отчёта")).toHaveValue("Как изменились заявки?");
  await expect(queue).toBeDisabled();
});
