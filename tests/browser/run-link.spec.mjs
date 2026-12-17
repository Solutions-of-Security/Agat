import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

async function create(request) {
  const name = "Проверка ссылки " + randomUUID().slice(0, 8);
  const response = await request.post("/api/v1/runs", { data: { name, input: "Сверить учебное число",
    agentIds: ["collector"], approvalRequired: false } });
  expect(response.ok(), await response.text()).toBe(true);
  const { id } = await response.json();
  await expect.poll(async () => (await (await request.get("/api/v1/runs/" + id)).json()).status).toBe("completed");
  return { id, name };
}

async function omitFromList(page, ...ids) {
  await page.route("**/api/v1/overview", async route => {
    const response = await route.fetch();
    const overview = await response.json();
    overview.runs = overview.runs.filter(run => !ids.includes(run.id));
    overview.events = overview.events.filter(event => !ids.includes(event.runId));
    await route.fulfill({ response, json: overview });
  });
}

test("a run link resolves the exact run even when it has not reached the overview", async ({ request, page }) => {
  const old = await create(request);
  await page.goto("/#runs/" + old.id);
  const title = page.locator("#active-run-title");
  await expect(title).toHaveText(old.name);
  await page.goto("/#overview");
  await expect(page.locator("main#overview")).toBeVisible();
  const run = await create(request);
  await omitFromList(page, run.id);
  // Force a real overview response that does not contain the target before following the link.
  await page.reload();
  await expect(page.locator("main#overview")).toBeVisible();
  await page.goto("/#runs/" + run.id);
  await expect(title).toHaveText(run.name, { timeout: 6000 });
  await expect(page).toHaveURL(new RegExp("#runs/" + run.id + "$"));
  await expect(page.locator("#active-run .run-detail__header")).toContainText(run.id);
  await page.reload();
  await expect(title).toHaveText(run.name);
  await expect(page).toHaveURL(new RegExp("#runs/" + run.id + "$"));
  await page.unrouteAll({ behavior: "wait" });
});

test("unavailable run links never select a neighbour and a transient failure is retryable", async ({ page, request }) => {
  const run = await create(request);
  const id = randomUUID();
  await page.goto("/#runs/" + id);
  const region = page.locator("#active-run");
  await expect(region).toContainText("Запуск недоступен");
  await expect(region).not.toContainText(run.name);
  expect(await region.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page).toHaveURL(new RegExp("#runs/" + id + "$"));
  await region.getByRole("button", { name: "Все запуски", exact: true }).click();
  await expect(page).toHaveURL(/#runs$/);
  await omitFromList(page, run.id);
  await page.route("**/api/v1/runs/" + run.id, route => route.fulfill({ status: 503, json: { error: "Offline" } }), { times: 1 });
  await page.reload();
  await expect(page.locator("main#runs")).toBeVisible();
  await page.goto("/#runs/" + run.id);
  await expect(region).toContainText("Не удалось загрузить запуск");
  await region.getByRole("button", { name: "Повторить", exact: true }).click();
  await expect(region.locator("#active-run-title")).toHaveText(run.name);
  await page.unrouteAll({ behavior: "wait" });
});

test("a late run response cannot replace another link", async ({ request, page }) => {
  const first = await create(request), second = await create(request);
  await omitFromList(page, first.id, second.id);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  await page.route("**/api/v1/runs/" + first.id, async route => {
    const response = await route.fetch();
    started.resolve();
    await gate.promise;
    await route.fulfill({ response });
  });
  try {
    await page.goto("/#runs/" + first.id);
    await started.promise;
    await expect(page.locator("#active-run")).toContainText("Загружаем запуск");
    const secondRequest = page.waitForResponse(response => response.url().endsWith("/runs/" + second.id));
    await page.goto("/#runs/" + second.id);
    expect((await secondRequest).ok()).toBe(true);
    await expect(page.locator("#active-run-title")).toHaveText(second.name);
  } finally { gate.resolve(); }
  await page.unrouteAll({ behavior: "wait" });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(page.locator("#active-run-title")).toHaveText(second.name);
  await expect(page).toHaveURL(new RegExp("#runs/" + second.id + "$"));
});

async function waitingForReview(request) {
  const response = await request.post("/api/v1/processes", { data: { name: "Обработка " + randomUUID().slice(0, 8),
    catalogTemplateId: "depersonalization", catalogTemplateVersion: 5, templateBindings: {} } });
  expect(response.ok(), await response.text()).toBe(true);
  const process = await response.json();
  const url = "/api/v1/processes/" + process.id;
  const published = await request.post(url + "/publish");
  expect(published.ok(), await published.text()).toBe(true);
  const files = [{ name: "sample.txt", contentBase64: Buffer.from("Синтетический адрес contact@example.org и 12 документов").toString("base64") }];
  const started = await request.post(url + "/start", { data: { files, version: 1, startMode: "now", resultDestination: "artifacts" } });
  expect(started.ok(), await started.text()).toBe(true);
  const { runId } = await started.json();
  const run = await (await request.get("/api/v1/runs/" + runId)).json();
  expect(run.status).toBe("waiting_approval");
  return run;
}

test("cancelling a linked run refreshes it immediately after closing technical details", async ({ request, page }) => {
  const pending = await request.post("/api/v1/runs", { data: { name: "Проверить отмену " + randomUUID().slice(0, 8),
    agentIds: ["collector"], input: "Испытание", approvalRequired: true } });
  expect(pending.ok(), await pending.text()).toBe(true);
  const run = await pending.json();
  await omitFromList(page, run.id);
  await page.goto("/#runs/" + run.id);
  const region = page.locator("#active-run");
  const technical = region.locator("details.run-technical");
  const trace = page.waitForResponse(r => r.url().endsWith("/runs/" + run.id + "/trace"));
  await technical.locator(":scope > summary").click();
  expect((await trace).ok()).toBe(true);
  await expect(technical.locator(".trace-entry").first()).toBeVisible();
  await technical.locator(":scope > summary").click();
  await expect(technical).not.toHaveAttribute("open");
  await region.getByRole("button", { name: "Остановить", exact: true }).click();
  await region.getByRole("group", { name: "Подтверждение остановки запуска" }).getByRole("button", { name: "Остановить" }).click();
  await expect(region.locator(".run-summary")).toContainText("Отменён", { timeout: 6000 });
  await expect(region.getByRole("button", { name: "Остановить", exact: true })).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
});

test("a linked file result downloads the original approved artifact after all its events leave the overview", async ({ request, page }) => {
  const run = await waitingForReview(request);
  const approval = run.stages.find(stage => stage.kind === "approval");
  const accepted = await request.post("/api/v1/approvals/" + approval.id, { data: { decision: "approve" } });
  expect(accepted.ok(), await accepted.text()).toBe(true);
  const artifacts = (await (await request.get("/api/v1/runs/" + run.id + "/artifacts")).json()).artifacts;
  const file = artifacts.find(a => a.kind === "sanitized_file");
  const content = await (await request.get("/api/v1/artifacts/" + file.id + "/download")).body();
  expect(content.toString()).not.toContain("contact@example.org");
  expect(content.toString()).toContain("12 документов");
  await omitFromList(page, run.id);
  await page.goto("/#runs/" + run.id);
  const event = page.waitForEvent("download");
  await page.locator("#run-result").getByRole("button", { name: "Скачать очищенный файл", exact: true }).click();
  const download = await event;
  expect(download.suggestedFilename()).toBe("document_001.txt");
  expect(await readFile(await download.path())).toEqual(content);
  await page.unrouteAll({ behavior: "wait" });
});

test("a transient refresh preserves the decision comment, and lost access removes the linked result", async ({ request, page }) => {
  const run = await waitingForReview(request);
  await omitFromList(page, run.id);
  await page.clock.install();
  await page.goto("/#runs/" + run.id);
  const region = page.locator("#active-run");
  const comment = region.getByLabel(/Комментарий к решению/);
  await comment.fill("Пересчитать за сентябрь");
  const path = "**/api/v1/runs/" + run.id;
  await page.route(path, route => route.fulfill({ status: 503, json: { error: "Unavailable" } }), { times: 1 });
  await page.clock.fastForward(16_000);
  await expect(region).toContainText("Не удалось обновить статус");
  await expect(comment).toHaveValue("Пересчитать за сентябрь");
  await expect(region.getByRole("button", { name: "Остановить", exact: true })).toBeDisabled();
  await page.clock.fastForward(16_000);
  await expect(region).not.toContainText("Не удалось обновить статус");
  await expect(comment).toHaveValue("Пересчитать за сентябрь");
  await page.route(path, route => route.fulfill({ status: 403, json: { error: "Forbidden" } }), { times: 1 });
  await page.clock.fastForward(16_000);
  await expect(region).toContainText("Запуск недоступен");
  await expect(comment).toHaveCount(0);
  await expect(region).not.toContainText(run.name);
  await page.unrouteAll({ behavior: "wait" });
});

test("finishing cancellation of one run leaves another open decision intact", async ({ page, request }) => {
  const first = await waitingForReview(request), second = await waitingForReview(request);
  await omitFromList(page, first.id, second.id);
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  let reads = 0;
  page.on("request", req => { if (req.url().endsWith("/runs/" + second.id)) reads++; });
  await page.route("**/api/v1/runs/" + first.id + "/cancel", async route => {
    started.resolve();
    await release.promise;
    await route.continue();
  });
  const region = page.locator("#active-run");
  const cancel = region.getByRole("button", { name: "Остановить", exact: true });
  const comment = region.getByLabel(/Комментарий к решению/);
  try {
    await page.goto("/#runs/" + first.id);
    await cancel.click();
    await region.getByRole("group", { name: "Подтверждение остановки запуска" }).getByRole("button", { name: "Остановить" }).click();
    await started.promise;
    await page.goto("/#runs/" + second.id);
    await expect(region.locator(".run-detail__header")).toContainText(second.id);
    await comment.fill("Проверить вторую задачу");
    await expect(cancel).toBeDisabled();
  } finally { release.resolve(); }
  await expect(cancel).toBeEnabled();
  await expect(comment).toHaveValue("Проверить вторую задачу");
  expect(reads).toBe(1);
  expect((await (await request.get("/api/v1/runs/" + first.id)).json()).status).toBe("cancelled");
  await page.unrouteAll({ behavior: "wait" });
});

test("an open decision survives moving outside the latest overview window", async ({ page, request }) => {
  const run = await waitingForReview(request);
  await page.clock.install();
  await page.goto("/#runs/" + run.id);
  const region = page.locator("#active-run");
  const comment = region.getByLabel(/Комментарий к решению/);
  await comment.fill("Черновик до обновления");
  await omitFromList(page, run.id);
  const held = Promise.withResolvers(), gate = Promise.withResolvers();
  await page.route("**/api/v1/runs/" + run.id, async route => {
    held.resolve();
    await gate.promise;
    await route.continue();
  });
  try {
    await page.clock.fastForward(16_000);
    await held.promise;
    await expect(comment).toHaveValue("Черновик до обновления");
    await expect(region.getByRole("button", { name: "Остановить", exact: true })).toBeDisabled();
  } finally { gate.resolve(); }
  await expect(region.getByRole("button", { name: "Остановить", exact: true })).toBeEnabled();
  await expect(comment).toHaveValue("Черновик до обновления");
  await page.unrouteAll({ behavior: "wait" });
});
