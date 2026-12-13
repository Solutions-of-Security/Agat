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
  await card.getByRole("button", { name: "Включить защищённую индексацию" }).click();
  await expect(card).toContainText("Защищённая индексация · только внутренние модели");
  const publication = card.getByLabel("Подтверждаю публичность этой версии документа");
  await publication.check(); await expect(publication).toBeChecked();
  await expect(card).toContainText("Отметил:");
  await page.screenshot({ path: testInfo.outputPath("document-publication.png"), fullPage: true });

  const createdAgent = await request.post("/api/v1/agents", { data: { name: `Protected ${suffix}`, role: "Ответ", systemPrompt: "Отвечай на вопрос.", model: "smoke-model" } });
  const agent = await createdAgent.json();
  const createdProcess = await request.post("/api/v1/processes", { data: { name: `Обработка запросов ${suffix}`, catalogTemplateId: "request-processing", catalogTemplateVersion: 1, templateBindings: { classifier: agent.id, responder: agent.id } } });
  expect(createdProcess.ok(), await createdProcess.text()).toBe(true); const process = await createdProcess.json();
  expect((await request.post(`/api/v1/processes/${process.id}/publish`)).ok()).toBe(true);
  await page.goto(`/#processes?processId=${process.id}`);
  await expect(page.getByLabel("Название процесса", { exact: true })).toHaveValue(process.name);
  await page.getByRole("button", { name: "Запустить процесс", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Запустить процесс", exact: true });
  await dialog.getByPlaceholder("Задача, исходные данные, ограничения и критерии результата").fill("Объясни радугу");
  await expect(dialog.getByLabel("Подтверждаю: текст запроса общедоступен")).not.toBeChecked();
  await dialog.getByLabel("Подтверждаю: текст запроса общедоступен").check();
  await dialog.getByLabel("Медицинские", { exact: true }).check();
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
  expect(errors).toEqual([]);
});
