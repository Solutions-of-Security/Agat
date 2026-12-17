import { test, expect } from "@playwright/test";

test("deployment permissions, document publication and protected start are explicit", async ({ page, request }, testInfo) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await expect.poll(async () => (await (await request.get("/api/v1/overview")).json()).nodes.some(n => n.name === "browser-smoke")).toBe(true);
  await page.goto("/#models");
  const policies = page.getByRole("region", { name: "Допуски к данным" });
  const deployment = policies.getByRole("form", { name: "Допуски smoke-model на browser-smoke" });
  await expect(deployment).toBeVisible();
  await deployment.getByLabel("Контур развёртывания").selectOption("internal");
  await deployment.getByLabel("Персональные", { exact: true }).check();
  await deployment.getByRole("button", { name: "Сохранить допуски" }).click();
  await expect.poll(async () => (await (await request.get("/api/v1/overview")).json()).nodes.find(n => n.name === "browser-smoke")?.modelDataPolicies?.[0]?.allowedCategories).toEqual(["personal"]);
  await policies.getByLabel("Разрешить новые запуски «Обработки запросов»").check();
  await expect.poll(async () => (await (await request.get("/api/v1/settings/data-policy")).json()).enabled).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("data-permissions.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

  const suffix = testInfo.project.name;
  const createdCollection = await request.post("/api/v1/knowledge/collections", { data: { name: `Public ${suffix}`, embeddingModel: "missing-embedding", chunkSize: 400, chunkOverlap: 40, topK: 3 } });
  expect(createdCollection.ok()).toBe(true); const collection = await createdCollection.json();
  const createdDocument = await request.post(`/api/v1/knowledge/collections/${collection.id}/documents`, { data: { name: `Радуга ${suffix}`, mediaType: "text/plain", content: "Радуга возникает при преломлении света в каплях воды." } });
  expect(createdDocument.ok(), await createdDocument.text()).toBe(true);
  await page.goto("/#knowledge");
  const card = page.locator(`#knowledge-${collection.id}`);
  const activate = card.getByRole("button", { name: "Включить защищённую индексацию" });
  await activate.click();
  const warning = page.getByRole("dialog", { name: "Включить защищённую индексацию?" });
  await expect(warning).toContainText("Старые векторы будут удалены");
  await warning.getByRole("button", { name: "Отмена" }).click();
  await expect(activate).toBeVisible();
  await activate.click();
  await warning.getByRole("button", { name: "Включить и переиндексировать" }).click();
  await expect(card).toContainText("Защищённая индексация · только внутренние модели");
  const publication = card.getByLabel("Подтверждаю публичность этой версии документа");
  const version = await createdDocument.json();
  expect(version.publication.revisionSha256).toMatch(/^[a-f0-9]{64}$/);
  const marking = page.waitForRequest(req => req.method() === "PUT" && req.url().endsWith(`/documents/${version.id}/publication`));
  await publication.check(); await expect(publication).toBeChecked();
  expect((await marking).postDataJSON()).toEqual({ isPublic: true, revisionSha256: version.publication.revisionSha256 });
  await expect(card).toContainText("Отметил:");
  await page.screenshot({ path: testInfo.outputPath("document-publication.png"), fullPage: true });

  const createdAgent = await request.post("/api/v1/agents", { data: { name: `Protected ${suffix}`, role: "Ответ", systemPrompt: "Отвечай на вопрос.", model: "smoke-model" } });
  const agent = await createdAgent.json();
  const createdProcess = await request.post("/api/v1/processes", { data: { name: `Обработка запросов ${suffix}`, catalogTemplateId: "request-processing", catalogTemplateVersion: 1, templateBindings: { classifier: agent.id, responder: agent.id } } });
  expect(createdProcess.ok(), await createdProcess.text()).toBe(true); const process = await createdProcess.json();
  const processPublication = await request.post(`/api/v1/processes/${process.id}/publish`);
  expect(processPublication.ok(), await processPublication.text()).toBe(true);
  const published = await processPublication.json();
  expect(published.publishedVersion).toBe(1);
  // A hash change would reuse an overview fetched between create and publish.
  // Open the editor from a fresh document after the external setup is complete.
  await page.goto("about:blank");
  const snapshot = page.waitForResponse(r => r.url().endsWith("/api/v1/overview") && r.ok());
  await page.goto(`/#processes?processId=${process.id}`);
  const current = (await (await snapshot).json()).processes.find(item => item.id === process.id);
  expect(current).toMatchObject({ publishedVersion: 1, draftRevision: published.draftRevision });
  await expect(page.getByLabel("Название процесса", { exact: true })).toHaveValue(process.name);
  await expect(page.locator(".process-draft-conflict")).toHaveCount(0);
  const start = page.getByRole("button", { name: "Запустить процесс", exact: true });
  await expect(start).toBeEnabled();
  await start.click();
  const dialog = page.getByRole("dialog", { name: "Запустить процесс", exact: true });
  await dialog.getByPlaceholder("Задача, исходные данные, ограничения и критерии результата").fill("Объясни радугу");
  await expect(dialog.getByLabel("Подтверждаю, что запрос и содержимое файлов общедоступны")).not.toBeChecked();
  await dialog.getByLabel("Подтверждаю, что запрос и содержимое файлов общедоступны").check();
  const confirmed = dialog.getByLabel("Подтверждаю, что запрос и содержимое файлов общедоступны");
  await dialog.getByLabel("Медицинские", { exact: true }).check();
  await dialog.locator("textarea[name=input]").fill("Кратко объясни радугу");
  await expect(confirmed).not.toBeChecked();
  await confirmed.check();
  await dialog.locator("input[type=file]").setInputFiles({ name: "example.txt", mimeType: "text/plain", buffer: Buffer.from("Synthetic") });
  const remove = dialog.getByRole("button", { name: "Удалить файл example.txt" });
  await expect(remove).toBeVisible();
  await expect(confirmed).not.toBeChecked();
  await confirmed.check();
  await remove.click();
  await expect(confirmed).not.toBeChecked();
  await expect(dialog.getByLabel("Медицинские", { exact: true })).toBeChecked();
  await confirmed.check();
  await dialog.getByLabel("Способ запуска").selectOption("queue");
  await expect(dialog.getByRole("button", { name: "Поставить в очередь", exact: true })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("protected-start.png"), fullPage: true });
  const sent = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/processes/${process.id}/start`));
  await dialog.getByRole("button", { name: "Поставить в очередь", exact: true }).click();
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  const payload = response.request().postDataJSON(); expect(payload.inputIsPublic).toBe(true); expect(payload.dataCategories).toEqual(["medical"]);
  const instance = await response.json();
  const run = await (await request.get(`/api/v1/runs/${instance.runId}`)).json();
  expect(run.dataPolicy.version).toBe(1); expect(run.status).toBe("queued");
  await page.goto(`/#runs/${instance.runId}`);
  await expect(page.getByRole("region", { name: "Решение о защите данных" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("protected-queued.png"), fullPage: true });
  // Rendering fixture only: no classifier or provider is invoked by this part.
  await page.route("**/api/v1/overview", async route => {
    const original = await route.fetch();
    const overview = await original.json();
    const displayed = overview.runs.find(item => item.id === instance.runId);
    displayed.dataPolicy = { version: 1, contextSha256: "a".repeat(64), blockReason: null,
      verdict: { categories: ["medical"], uncertain: false, cloudAllowed: false, reasons: ["classifier_detection"] } };
    displayed.stages[0].routing = { selectedModel: "fixture-internal-answer", nodeName: "fixture-internal-node",
      dataPolicy: { version: 1, phase: "answer", categories: ["medical"], uncertain: false, cloudAllowed: false,
        contextSha256: "a".repeat(64), endpoint: "http://fixture.invalid/v1", reasons: ["classifier_detection"] } };
    await route.fulfill({ response: original, json: overview });
  });
  await page.reload();
  const decision = page.getByRole("region", { name: "Решение о защите данных" });
  await expect(decision).toContainText("Только внутренняя обработка");
  await expect(decision).toContainText("Категории: Медицинские");
  await expect(decision).toContainText("Модель ответа: fixture-internal-answer");
  await page.screenshot({ path: testInfo.outputPath("protected-routed-fixture.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  // A live overview refresh may still be reading the fixture response during teardown.
  await page.unrouteAll({ behavior: "wait" });
  expect(errors).toEqual([]);
});

test("plain starts omit policy fields and protection in an unpublished draft blocks the editor", async ({ page, request }, testInfo) => {
  const suffix = testInfo.project.name;
  const agent = await (await request.post("/api/v1/agents", { data: {
    name: `Pinned ${suffix}`, role: "Ответ", systemPrompt: "Ответь кратко.", model: "smoke-model",
  } })).json();
  const template = await (await request.post("/api/v1/processes", { data: {
    name: `Шаблон ${suffix}`, catalogTemplateId: "request-processing", catalogTemplateVersion: 1,
    templateBindings: { classifier: agent.id, responder: agent.id },
  } })).json();
  const graph = template.draftGraph;
  const plain = {
    nodes: graph.nodes.filter(node => node.type !== "data_classification"),
    edges: [{ id: "go", source: "start", target: "respond", branch: "default" }, graph.edges[2]],
  };
  const process = await (await request.post("/api/v1/processes", { data: { name: `Версии ${suffix}`, graph: plain } })).json();
  expect((await request.post(`/api/v1/processes/${process.id}/publish`)).ok()).toBe(true);
  await page.goto(`/#processes?processId=${process.id}`);
  await expect(page.getByLabel("Название процесса", { exact: true })).toHaveValue(process.name);
  await page.getByRole("button", { name: "Запустить процесс", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Запустить процесс", exact: true });
  await expect(dialog.getByLabel("Медицинские", { exact: true })).toBeHidden();
  await dialog.getByPlaceholder("Задача, исходные данные, ограничения и критерии результата").fill("Открытый пример");
  await dialog.getByLabel("Способ запуска").selectOption("queue");
  const sent = page.waitForResponse(response => response.url().endsWith(`/processes/${process.id}/start`));
  await dialog.getByRole("button", { name: "Поставить в очередь", exact: true }).click();
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  const payload = response.request().postDataJSON();
  expect(payload.version).toBe(1);
  expect(payload).not.toHaveProperty("inputIsPublic");
  expect(payload).not.toHaveProperty("dataCategories");

  const changed = await request.patch(`/api/v1/processes/${process.id}`, { data: { name: process.name, graph } });
  expect(changed.ok(), await changed.text()).toBe(true);

  await page.goto(`/#processes?processId=${process.id}`);
  await page.reload();
  await expect(page.getByLabel("Название процесса", { exact: true })).toHaveValue(process.name);
  await expect(page.getByRole("button", { name: "Запустить процесс", exact: true })).toBeDisabled();
});
