import { test, expect } from "@playwright/test";

async function project(request, id, name) {
  const created = await request.post("/api/v1/projects", { data: { id, name: `${name} · ${id}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const agent = await request.post("/api/v1/agents", {
    headers: { "x-agat-project-id": id },
    data: { name, role: "Редактор", systemPrompt: "Проверь текст", model: "smoke-model" },
  });
  expect(agent.ok(), await agent.text()).toBe(true);
}

function monitor(page) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (["error", "warning"].includes(message.type())) errors.push(message.text()); });
  return errors;
}

test("switching projects in a second tab leaves writes and reloads in the first tab scoped to its selection", async ({ page, context, request }, info) => {
  const second = await context.newPage();
  const errors = [monitor(page), monitor(second)];
  const id = `tabs-${info.project.name}-${info.repeatEachIndex}`;
  const firstId = `first-${id}`;
  await project(request, firstId, "Первая вкладка");
  await project(request, id, "Проект редакции");
  await page.goto("/#agents");
  await expect(page).toHaveURL(/#agents$/);
  await expect(page).toHaveTitle(/АГАТ|Agat/i);
  await page.getByLabel("Активный проект").selectOption(firstId);
  await expect(page.getByRole("heading", { name: "Первая вкладка", exact: true })).toBeVisible();
  await second.goto("/#agents");
  await second.getByLabel("Активный проект").selectOption(id);
  const projectAgent = second.getByRole("heading", { name: "Проект редакции", exact: true });
  await expect(projectAgent).toBeVisible();
  await page.bringToFront();
  await expect(page.getByLabel("Активный проект")).toHaveValue(firstId);
  await page.getByRole("button", { name: "Новый агент", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Новый агент" });
  const name = `Помощник первой вкладки ${info.project.name} ${info.repeatEachIndex}`;
  await dialog.getByLabel("Имя агента", { exact: true }).fill(name);
  await dialog.getByLabel("Роль", { exact: true }).fill("Автор");
  await dialog.getByLabel("Инструкция агента", { exact: true }).fill("Напиши краткое резюме");
  const posted = page.waitForRequest(req => req.url().endsWith("/api/v1/agents") && req.method() === "POST");
  await dialog.getByRole("button", { name: "Создать агента" }).click();
  expect((await posted).headers()["x-agat-project-id"]).toBe(firstId);
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Активный проект")).toHaveValue(firstId);
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await second.reload();
  await expect(second.getByLabel("Активный проект")).toHaveValue(id);
  await expect(projectAgent).toBeVisible();
  await expect(second.getByRole("heading", { name })).toHaveCount(0);
  await expect(second.locator("vite-error-overlay")).toHaveCount(0);
  expect(await second.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors.flat()).toEqual([]);
  await second.screenshot({ path: info.outputPath("project-selection.png") });
});

test("a late overview cannot replace the selected project and live events follow the selection", async ({ page, request }, info) => {
  const errors = monitor(page);
  const id = `switch-${info.project.name}-${info.repeatEachIndex}`;
  const firstId = `initial-${id}`;
  await project(request, firstId, "Исходный проект");
  await page.addInitScript(selected => localStorage.setItem("agat.project-id.v1", selected), firstId);
  const name = "Агент нового проекта";
  await project(request, id, name);
  const streams = [];
  let reads = 0;
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  page.on("request", req => {
    if (req.url().endsWith("/api/v1/events")) streams.push(req.headers()["x-agat-project-id"]);
  });
  await page.route("**/api/v1/overview", async route => {
    if (route.request().headers()["x-agat-project-id"] !== firstId || ++reads !== 2) return route.continue();
    const response = await route.fetch();
    pending.resolve(route.request());
    await release.promise;
    await route.fulfill({ response });
  });
  await page.goto("/#agents");
  await expect(page.getByLabel("Активный проект")).toHaveValue(firstId);
  // The first project's agent.created event triggers a background refresh.
  const previous = await pending.promise;
  const finished = page.waitForEvent("requestfinished", req => req === previous);
  await page.getByLabel("Активный проект").selectOption(id);
  const current = page.getByRole("heading", { name, exact: true });
  await expect(current).toBeVisible();
  release.resolve();
  await finished;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(current).toBeVisible({ timeout: 1500 });
  await expect(page.getByLabel("Активный проект")).toHaveValue(id);
  await expect.poll(() => streams.at(-1), { timeout: 3000 }).toBe(id);
  expect(errors).toEqual([]);
});
