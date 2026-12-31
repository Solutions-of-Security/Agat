import { expect } from "@playwright/test";
import { test } from "./isolated-coordinator.mjs";

test("a new indexing worker is reflected in a pending collection without a document change", async ({ page, recovery }) => {
  const { store, base } = recovery;
  const name = "Ожидает модель";
  const model = "project-embed";
  const collection = store.createKnowledgeCollection({ name, embeddingModel: model });
  store.ingestKnowledgeDocument(collection.id, { name: "Материалы", content: "План за июль" });
  const article = page.locator("article.knowledge-collection").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const status = article.locator(".knowledge-worker-state");
  await page.goto(base + "/#knowledge");
  await expect(article.getByText("В очереди", { exact: true })).toBeVisible();
  await expect(status).not.toHaveClass(/is-online/);
  const hint = article.getByText(/Задания сохранены/);
  await expect(hint).toContainText(model);
  await article.getByRole("button", { name: "Документ", exact: true }).click();
  const draft = article.getByLabel("Название документа", { exact: true });
  await draft.fill("Пока не отправлено");
  const node = store.registerNode({ name: "available", platform: "test", models: ["local"], enrollmentToken: "fixture", embeddingModels: [model] });
  await expect(page.locator(".knowledge-locality strong")).toContainText("1", { timeout: 22_000 });
  await expect(status).toHaveClass(/is-online/);
  await expect(status).toContainText("Узлов с моделью · 1");
  await expect(hint).toHaveCount(0);
  await expect(draft).toHaveValue("Пока не отправлено");
  // No document counters change. An unrelated registration refreshes the
  // overview, but cannot keep the old model online.
  store.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(node.id);
  store.registerNode({ name: "another", platform: "test", models: ["local"], enrollmentToken: "other", embeddingModels: ["other"] });
  await expect(status).toContainText("Нет узла с моделью", { timeout: 22_000 });
  await expect(hint).toContainText(model);
  await expect(draft).toHaveValue("Пока не отправлено");
  expect(await article.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(article.getByText("В очереди", { exact: true })).toBeVisible();
});

test("224 of 225 indexed chunks cannot show 100 percent before the final batch", async ({ page, recovery }, info) => {
  const { store, base } = recovery;
  const model = "batch-".repeat(18);
  const node = store.registerNode({ name: "indexer", platform: "test", models: ["local"], embeddingModels: [model] });
  const collection = store.createKnowledgeCollection({ name: "Индекс".repeat(14), embeddingModel: model, chunkSize: 400, chunkOverlap: 0 });
  const doc = store.ingestKnowledgeDocument(collection.id, { name: "Контрольный текст", content: "a".repeat(400 * 225) });
  expect(doc.chunkCount).toBe(225);
  function batch(job = store.leaseKnowledgeEmbedding(node.id)) {
    return store.completeKnowledgeEmbedding(node.id, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
  }
  for (let n = 0; n < 7; n++) expect(batch().completed).toBe(false);
  store.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(node.id);
  await page.goto(base + "/#knowledge");
  const article = page.locator("article.knowledge-collection");
  await expect(article.getByText("В очереди", { exact: true })).toBeVisible();
  await expect(article.getByText(/Задания сохранены/)).toContainText(model);
  store.heartbeatNode(node.id, {});
  const last = store.leaseKnowledgeEmbedding(node.id);
  await expect(article.getByText("Индексируется", { exact: true })).toBeVisible({ timeout: 22_000 });
  const progress = article.locator(".knowledge-progress");
  await expect(progress).toHaveText("В индексе 224 из 225 · 99%");
  await expect(article.getByText("Готов", { exact: true })).toHaveCount(0);
  const checkLayout = async () => {
    const clipped = await page.locator(".knowledge-page__actions button, .knowledge-document__status, .knowledge-document .data-policy-publication").evaluateAll(items =>
      items.filter(item => item.scrollWidth > item.clientWidth + 1 || item.scrollHeight > item.clientHeight + 1)
        .map(item => item.textContent)
    );
    expect(clipped).toEqual([]);
    const row = article.locator(".knowledge-document");
    const remove = row.getByRole("button", { name: "Удалить документ Контрольный текст" });
    const reindex = row.getByRole("button", { name: "Переиндексировать Контрольный текст" });
    await expect(remove).toBeVisible();
    await expect(reindex).toBeVisible();
    expect(await article.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const bounds = await row.boundingBox();
    const trash = await remove.boundingBox();
    const action = await reindex.boundingBox();
    expect(trash.width).toBeGreaterThanOrEqual(44);
    expect(trash.x + trash.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    expect(action.x + action.width <= trash.x || action.y >= trash.y + trash.height).toBe(true);
  };
  await checkLayout();
  const viewport = page.viewportSize();
  if (!info.project.use.isMobile) {
    for (const width of [1024, 1001, 820, 768, 761, 601, 540, 360, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await checkLayout();
    }
    await page.setViewportSize(viewport);
  }
  expect(batch(last).completed).toBe(true);
  await expect(progress).toHaveText("В индексе 225 из 225 · 100%", { timeout: 22_000 });
  await expect(article.getByText("Готов", { exact: true })).toBeVisible();
  await checkLayout();
  await page.screenshot({ path: info.outputPath("indexed.png"), scale: "css" });
});

test("failed final snapshot recovers on a fresh overview without a second document change", async ({ page, recovery }) => {
  const { store, base } = recovery;
  const model = "test-model";
  const collection = store.createKnowledgeCollection({ name: "Связь", embeddingModel: model });
  store.ingestKnowledgeDocument(collection.id, { name: "Заключение", content: "текст" });
  const article = page.locator("article.knowledge-collection");
  await page.goto(base + "/#knowledge");
  await expect(article.getByText("В очереди", { exact: true })).toBeVisible();
  await article.getByRole("button", { name: "Документ", exact: true }).click();
  const draft = article.getByLabel("Название документа", { exact: true });
  await draft.fill("Незаконченный ввод");
  let fail = true;
  await page.route("**/api/v1/knowledge", route => fail
    ? route.fulfill({ status: 503, json: { error: "Нет ответа" } }) : route.continue());
  const node = store.registerNode({ name: "last", platform: "test", models: ["local"], embeddingModels: [model] });
  const job = store.leaseKnowledgeEmbedding(node.id);
  expect(store.completeKnowledgeEmbedding(node.id, job.leaseId,
    job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] }))).completed).toBe(true);
  store.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(node.id);
  await expect(page.getByText(/Сведения о документах могут быть устаревшими/)).toBeVisible({ timeout: 22_000 });
  await expect(article.getByRole("button", { name: "Переиндексировать Заключение" })).toBeDisabled();
  await expect(article.getByText(/Задания сохранены/)).toHaveCount(0);
  await expect(article.getByRole("button", { name: "Загрузить и индексировать" })).toBeDisabled();
  fail = false;
  store.registerNode({ name: "new", platform: "test", models: ["local"], embeddingModels: ["unrelated"] });
  await expect(article.getByText("Готов", { exact: true })).toBeVisible({ timeout: 22_000 });
  await expect(article.locator(".knowledge-progress")).toHaveText("В индексе 1 из 1 · 100%");
  await expect(draft).toHaveValue("Незаконченный ввод");
  await expect(article.getByRole("button", { name: "Переиндексировать Заключение" })).toBeEnabled();
  await expect(article.getByText(/Задания сохранены/)).toHaveCount(0);
});
