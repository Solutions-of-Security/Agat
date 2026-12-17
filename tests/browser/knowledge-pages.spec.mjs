import {expect} from "@playwright/test";
import {test} from "./isolated-coordinator.mjs";
import {pdfFile} from "../../apps/coordinator/test/knowledge-file-fixtures.ts";

// Millisecond ties fall back to a random document ID. Keep the archived item strictly older.
function archive(store, documentId) {
  store.db.prepare("UPDATE knowledge_documents SET created_at = ? WHERE id = ?")
    .run("2025-01-01T00:00:00.000Z", documentId);
}

test("the recovery link can reach a failed document older than the project overview and retry it", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const model = "old-source";
  const node = store.registerNode({name: "source worker", platform: "test", models: [model], embeddingModels: [model]});
  const old = store.createKnowledgeCollection({name: "Архив", embeddingModel: model});
  const doc = store.ingestKnowledgeDocument(old.id, {name: "Ранний документ", content: "Contents never in list payload."});
  const job = store.leaseKnowledgeEmbedding(node.id);
  store.failKnowledgeEmbedding(node.id, job.leaseId, "test", "embedding_input");
  archive(store, doc.id);
  const other = store.createKnowledgeCollection({name: "Новые материалы", embeddingModel: "other"});
  store.atomic(() => {
    for (let i = 0; i < 500; i++) store.ingestKnowledgeDocument(other.id, {name: "File " + i, content: "Source " + i});
  });
  const {documents} = store.getKnowledgeSnapshot();
  expect(documents).toHaveLength(500);
  expect(documents.some(item => item.id === doc.id)).toBe(false);
  const collection = page.locator("#knowledge-" + old.id);
  const filter = collection.getByRole("button", {name: "Ошибки и проверка · 1"});
  const retry = collection.getByRole("button", {name: "Переиндексировать Ранний документ", exact: true});
  await page.goto(base + "/#knowledge?collectionId=" + old.id);
  await expect(collection).toContainText("В обзоре показано 0 из 1");
  await expect(collection).not.toContainText("Документов пока нет");
  await expect(retry).toHaveCount(0);
  await page.route("**/collections/" + old.id + "/documents?view=attention", route => route.fulfill({
    status: 503, json: {error: "Internal database message"},
  }), {times: 1});
  await filter.click();
  await expect(collection.getByRole("alert")).toContainText("Не удалось загрузить документы коллекции");
  await expect(collection).not.toContainText("Internal database message");
  await collection.getByRole("button", {name: "Повторить загрузку"}).click();
  await expect(retry).toBeEnabled();
  const reason = collection.locator(".knowledge-document").getByRole("alert");
  expect(await reason.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(14);
  expect(await reason.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  await expect(collection).not.toContainText("Contents never");
  await expect(collection).not.toContainText("File 0");
  const controls = collection.getByRole("group", {name: "Документы коллекции Архив"});
  await controls.scrollIntoViewIfNeeded();
  expect(await controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({path: info.outputPath("archived.png")});
  const reindex = page.waitForResponse(response => response.url().endsWith("/documents/" + doc.id + "/reindex"));
  const refresh = Promise.withResolvers();
  await page.route("**/collections/" + old.id + "/documents?view=attention", async route => {
    await refresh.promise;
    await route.continue();
  });
  try {
    await retry.click();
    expect((await reindex).ok()).toBe(true);
    await expect(collection.getByRole("button", {name: "Ошибки и проверка · 0"})).toBeEnabled();
    await expect(retry).toBeDisabled();
    await expect(collection.getByText("Обновляем список документов…")).toBeVisible();
  } finally { refresh.resolve(); }
  await expect(collection).toContainText("Документов с ошибками или ожидающих проверки нет");
  await collection.getByRole("button", {name: "Все документы"}).click();
  await expect(retry).toBeVisible();
  await expect(collection.getByText("В очереди", {exact: true})).toBeVisible();
  const leased = store.leaseKnowledgeEmbedding(node.id);
  expect(leased.document.id).toBe(doc.id);
  await expect(collection.getByText("Индексируется", {exact: true})).toBeVisible();
  expect(store.failKnowledgeEmbedding(node.id, leased.leaseId, "Временная ошибка модели").retrying).toBe(true);
  await expect(collection.getByText("В очереди", {exact: true})).toBeVisible();
  await expect(reason).toHaveText("Временная ошибка модели");
  await retry.focus();
  let requests = 0;
  page.on("request", req => { if (req.url().includes("/collections/" + old.id + "/documents?view=")) requests++; });
  const neighbor = store.createKnowledgeCollection({name: "Параллельная загрузка", embeddingModel: "other"});
  await expect(page.locator("#knowledge-" + neighbor.id)).toBeVisible();
  await expect(retry).toBeFocused();
  expect(requests).toBe(0);
});

test("an old response cannot replace a different filter or the next page", async ({page, recovery}) => {
  const {store, base} = recovery;
  const docs = store.createKnowledgeCollection({name: "Страницы", embeddingModel: "fixture"});
  const ids = store.atomic(() => Array.from({length: 51}, (_, i) =>
    store.ingestKnowledgeDocument(docs.id, {name: "Материал " + i, content: "Text " + i}).id));
  store.db.prepare("UPDATE knowledge_documents SET created_at = ?, status = 'failed' WHERE collection_id = ?")
    .run("2026-01-01T00:00:00.000Z", docs.id);
  store.ingestKnowledgeDocument(docs.id, {name: "Обычный", content: "Normal"});
  const collection = page.locator("#knowledge-" + docs.id);
  await page.goto(base + "/#knowledge");
  await collection.getByRole("button", {name: "Ошибки и проверка · 51"}).click();
  await expect(collection.locator(".knowledge-document")).toHaveCount(50);
  await expect(collection).not.toContainText("Обычный");
  await collection.getByRole("button", {name: "Далее", exact: true}).click();
  await expect(collection.locator(".knowledge-document")).toHaveCount(1);
  const last = "Материал " + ids.indexOf([...ids].sort()[0]);
  await expect(collection.getByRole("link", {name: last, exact: true})).toBeVisible();
  await collection.getByRole("button", {name: "Назад", exact: true}).click();
  await expect(collection.locator(".knowledge-document")).toHaveCount(50);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  await page.route("**/collections/" + docs.id + "/documents?view=attention&cursor=*", async route => {
    try {
      const response = await route.fetch();
      await hold;
      await route.fulfill({response});
    } finally { finish(); }
  }, {times: 1});
  try {
    const requested = page.waitForRequest(req => req.url().includes("view=attention&cursor="));
    await collection.getByRole("button", {name: "Далее", exact: true}).click();
    await requested;
    await collection.getByRole("button", {name: "Все документы"}).click();
    await expect(collection.getByRole("link", {name: "Обычный"})).toBeVisible();
  } finally { release(); }
  await done;
  await expect(collection.getByRole("link", {name: "Обычный"})).toBeVisible();
  await expect(collection.locator(".knowledge-document")).toHaveCount(50);
});

test("a slow archived PDF preview survives changes in another collection", async ({page, recovery}) => {
  const {store, base} = recovery;
  const old = store.createKnowledgeCollection({name: "Ранее загруженные", embeddingModel: "old"});
  const pdf = await store.uploadKnowledgeDocument(old.id, {
    name: "Old.pdf", mediaType: "application/pdf", contentBase64: pdfFile(["Review", "", "Total"]).toString("base64"),
  });
  archive(store, pdf.id);
  const current = store.createKnowledgeCollection({name: "Действующие", embeddingModel: "new"});
  store.atomic(() => {
    for (let i = 0; i < 500; i++) store.ingestKnowledgeDocument(current.id, {name: "New " + i, content: "Data " + i});
  });
  expect(store.getKnowledgeSnapshot().documents.some(row => row.id === pdf.id)).toBe(false);
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();
  let loads = 0;
  await page.route("**/knowledge/documents/" + pdf.id, async route => {
    loads++;
    started.resolve();
    await hold.promise;
    await route.continue();
  });
  try {
    await page.goto(base + "/#knowledge?projectId=default&documentId=" + pdf.id);
    await started.promise;
    const other = store.createKnowledgeCollection({name: "Ещё одна коллекция", embeddingModel: "new"});
    await expect(page.locator("#knowledge-" + other.id)).toBeVisible();
  } finally { hold.resolve(); }
  const reason = page.getByRole("textbox", {name: "Причина использования этого текста"});
  await reason.fill("Проверка архивного источника");
  const last = store.createKnowledgeCollection({name: "Последняя коллекция", embeddingModel: "new"});
  await expect(page.locator("#knowledge-" + last.id)).toBeVisible();
  await expect(reason).toBeFocused();
  await expect(reason).toHaveValue("Проверка архивного источника");
  expect(loads).toBe(1);
  const check = page.getByRole("region", {name: "Полнота извлечения"}).getByRole("checkbox");
  await check.check();
  const confirm = page.getByRole("button", {name: "Подтвердить текст и индексировать"});
  await expect(confirm).toBeEnabled();
  await page.route("**/knowledge/documents/" + pdf.id, route => route.fulfill({
    status: 503, json: {error: "Предпросмотр временно недоступен"},
  }), {times: 1});
  store.ingestKnowledgeDocument(old.id, {name: "В той же коллекции", content: "Report"});
  const refresh = page.getByRole("button", {name: "Обновить предпросмотр"});
  await expect(refresh).toBeVisible();
  await expect(confirm).toBeDisabled();
  await expect(reason).toHaveValue("Проверка архивного источника");
  await refresh.click();
  await expect(confirm).toBeEnabled();
  await expect(check).toBeChecked();
  await expect(reason).toHaveValue("Проверка архивного источника");
});

test("a committed retry stays blocked across a cancelled knowledge refresh and an unavailable snapshot", async ({page, recovery}) => {
  const {store, base} = recovery;
  const node = store.registerNode({name: "Failure", platform: "test", models: ["held"], embeddingModels: ["held"]});
  const docs = store.createKnowledgeCollection({name: "Старая ошибка", embeddingModel: "held"});
  const doc = store.ingestKnowledgeDocument(docs.id, {name: "Реестр", content: "Data"});
  store.failKnowledgeEmbedding(node.id, store.leaseKnowledgeEmbedding(node.id).leaseId, "test", "embedding_input");
  await page.goto(base + "/#knowledge");
  const collection = page.locator("#knowledge-" + docs.id);
  await collection.getByRole("button", {name: "Ошибки и проверка · 1"}).click();
  const retry = collection.getByRole("button", {name: "Переиндексировать Реестр"});
  await expect(retry).toBeEnabled();
  const hold = Promise.withResolvers();
  let snapshots = 0;
  let committed = 0;
  page.on("request", request => { if (request.url().endsWith("/documents/" + doc.id + "/reindex")) committed++; });
  await page.route("**/api/v1/knowledge", async route => {
    snapshots++;
    await hold.promise;
    await route.fulfill({status: 503, json: {error: "Снимок недоступен"}});
  });
  try {
    await retry.click();
    await expect.poll(() => snapshots).toBeGreaterThanOrEqual(2);
    await expect(retry).toBeDisabled();
  } finally { hold.resolve(); }
  await expect(page.getByText("Снимок недоступен", {exact: true})).toBeVisible();
  await expect(retry).toBeDisabled();
  await page.unroute("**/api/v1/knowledge");
  await page.getByRole("button", {name: "Повторить обновление списка"}).click();
  await expect(collection).toContainText("Документов с ошибками или ожидающих проверки нет");
  expect(committed).toBe(1);
});
