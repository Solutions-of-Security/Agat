import { expect, test } from "@playwright/test";

const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const field = (scope, name) => scope.getByLabel(name, { exact: true });
const select = (scope, name) => scope.getByRole("combobox", { name, exact: true });

async function inViewport(locator) {
  await expect(locator).toBeVisible();
  await expect
    .poll(() =>
      locator.evaluate((element) => {
        const r = element.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return (
          r.x >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1 && element.contains(hit)
        );
      }),
    )
    .toBe(true);
}

test("node and model filters recover from empty results, setup and policy stay opt-in", async ({ page }) => {
  await page.goto("/#nodes");
  const node = page.locator(".fleet-card").filter({ hasText: "browser-smoke" });
  await expect(node).toBeVisible();
  await expect(page.locator("#worker-setup")).toBeHidden();
  await page.getByRole("searchbox").fill("smoke-model");
  await expect(node).toBeVisible();
  await page.getByRole("button", { name: /^Офлайн/ }).click();
  await expect(node).toHaveCount(0);
  await button(page, "Сбросить фильтры").click();
  await expect(node).toBeVisible();
  await button(page, "Подключить узел").click();
  await expect(page.locator("#worker-setup")).toContainText("Подключить через терминал");
  await page.goto("/#models");
  const model = page.locator(".model-card").filter({ hasText: "smoke-model" });
  await expect(model).toBeVisible();
  await page.getByRole("searchbox").fill("browser-smoke");
  await expect(model).toBeVisible();
  await expect(page.locator("#model-router-policy")).toBeHidden();
  await button(page, "Правила выбора").click();
  const policy = page.locator("#model-router-policy");
  const context = field(policy, "Мин. контекст, токенов");
  const before = await context.inputValue();
  await context.fill("8096");
  await button(page, "Скрыть правила").click();
  await button(page, "Правила выбора").click();
  await expect(context).toHaveValue("8096");
  await button(policy, "Отменить").click();
  await expect(context).toHaveValue(before);
  await button(page, "Допуски к данным").click();
  await expect(page.locator("#data-policy-title")).toBeFocused();
});

test("fleet updates keep a draft and cannot silently supersede the recorded revision", async ({ page }) => {
  let revision = 0;
  await page.route("**/api/v1/fleet", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.policy.revision += revision;
    if (revision) json.policy.queueName = "remote-queue";
    await route.fulfill({ response, json });
  });
  await page.goto("/#fleet");
  await button(page, "Очередь и лимиты").click();
  const section = page.locator("#fleet-project-policy");
  await expect(section).toBeFocused();
  const queue = field(section, "Имя очереди");
  await queue.fill("local-draft");
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/v1/fleet"));
  await button(page, "Обновить").click();
  await refreshed;
  await expect(queue).toHaveValue("local-draft");
  await expect(button(section, "Сохранить настройки")).toBeEnabled();
  revision = 1;
  await button(page, "Обновить").click();
  await expect(section.getByRole("alert")).toContainText("Другой администратор");
  await expect(queue).toHaveValue("local-draft");
  await expect(button(section, "Сохранить настройки")).toBeDisabled();
  await button(section, "Загрузить новую версию").click();
  await expect(queue).toHaveValue("remote-queue");
});

test("auditor has no mutation actions even on credential deep links", async ({ page }) => {
  await page.route("**/api/v1/auth/me", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), roles: ["auditor"] } });
  });
  await page.goto("/#tools?credentials=sample");
  await expect(page.getByRole("heading", { name: "Инструменты MCP" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(button(page, "Секреты")).toHaveCount(0);
  await button(page, "Правила доступа").click();
  await expect(field(page, "Правила MCP в формате JSON")).toHaveAttribute("readonly", "");
  await expect(button(page, "Применить версию")).toHaveCount(0);
  await page.goto("/#nodes");
  await button(page, "Локальные пулы").click();
  await expect(button(page, "Подключить узел")).toHaveCount(0);
  await expect(page.locator("#worker-setup form")).toHaveCount(0);
  await page.goto("/#fleet");
  await expect(field(page, "Имя очереди")).toBeDisabled();
  await page.goto("/#a2a");
  await expect(page.getByRole("heading", { name: "Свои агенты" })).toBeVisible();
  await expect(button(page, "Настроить своего")).toHaveCount(0);
});

test("disabled MCP stays clear and saving a scoped test secret clears inputs and preserves local time", async ({
  page,
}, info) => {
  await page.goto("/#tools");
  await expect(page.getByText("Шлюз MCP отключён")).toBeVisible();
  await expect(button(page, "Добавить сервер")).toHaveCount(0);
  await expect(page.locator(".mcp-policy-editor")).toBeHidden();
  await button(page, "Секреты").click();
  const dialog = page.getByRole("dialog", { name: "Секреты проекта" });
  const name = "Тест интерфейса " + info.project.name;
  await field(dialog, "Название").fill(name);
  await field(dialog, "Секрет").fill("synthetic-local-ui-test");
  await select(dialog, "Область действия").selectOption("mcp");
  await dialog.getByLabel(/Префиксы MCP/).fill("demo");
  await dialog.getByLabel(/Действует до/).fill("2035-03-10T15:42");
  const save = button(dialog, "Создать");
  await save.scrollIntoViewIfNeeded();
  await inViewport(save);
  await save.click();
  await expect(dialog.getByRole("status")).toContainText("сохранён");
  await expect(field(dialog, "Секрет")).toHaveValue("");
  await page.keyboard.press("Escape");
  await button(page, "Секреты").click();
  await dialog.getByText(name, { exact: true }).click();
  await expect(field(dialog, "Новое значение")).toHaveValue("");
  await expect(dialog.getByLabel(/Действует до/)).toHaveValue("2035-03-10T15:42");
  await page.keyboard.press("Escape");
  await expect(button(page, "Секреты")).toBeFocused();
});

test("MCP editor supplies a valid namespace without ignoring manual overrides or sending calls", async ({ page }) => {
  await page.route("**/api/v1/overview", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.mcp.enabled = true;
    await route.fulfill({ response, json });
  });
  await page.goto("/#tools");
  await button(page, "Добавить сервер").click();
  const dialog = page.getByRole("dialog", { name: "Новый MCP-сервер" });
  const name = field(dialog, "Название");
  const prefix = dialog.getByLabel(/Префикс инструментов/);
  await name.fill("1 база знаний");
  await expect(prefix).toHaveValue("mcp_1_baza_znaniy");
  await prefix.fill("local_demo");
  await name.fill("Другое имя");
  await expect(prefix).toHaveValue("local_demo");
  await expect(select(dialog, "Доступ по умолчанию")).toHaveValue("deny");
  await page.keyboard.press("Escape");
  await button(page, "Блокировать все вызовы").click();
  const block = page.getByRole("dialog", { name: /во всех проектах/ });
  await expect(block.getByRole("textbox")).toHaveValue("");
  await button(block, "Отмена").click();
  await expect(block).toBeHidden();
});

test("A2A setup retains edits, keeps limits reachable, and shows a generated token once", async ({
  page,
  request,
}, info) => {
  const agentName = "Помощник " + info.project.name;
  const agent = await request.post("/api/v1/agents", {
    data: { name: agentName, role: "Помощь с текстом", systemPrompt: "Проверь текст.", model: "smoke-model" },
  });
  expect(agent.ok()).toBe(true);
  const { id } = await agent.json();
  await page.goto("/#a2a");
  await button(page, "Настроить своего").click();
  const dialog = page.getByRole("dialog", { name: "Приём задач для своего агента" });
  const name = "Тест приёма " + info.project.name;
  await field(dialog, "Название").fill(name);
  await select(dialog, "Агент").selectOption(id);
  await expect(field(dialog, "Название")).toHaveValue(name);
  await dialog.getByRole("checkbox", { name: /Включить подключение/ }).uncheck();
  await dialog.getByText("Данные, файлы и уведомления", { exact: true }).click();
  await dialog.getByRole("checkbox", { name: /Вложения/ }).check();
  await expect(dialog.getByLabel(/Входные форматы/)).toBeVisible();
  await dialog.getByRole("checkbox", { name: /Вложения/ }).uncheck();
  await expect(dialog.getByLabel(/Входные форматы/)).toHaveCount(0);
  await dialog.getByText("Приоритет и лимиты", { exact: true }).click();
  await field(dialog, "Лимит активных задач").fill("3");
  const save = button(dialog, "Создать и выдать токен");
  await inViewport(save);
  await save.click();
  const once = page.getByRole("dialog", { name: "Сохраните токен доступа" });
  await expect(once).toBeVisible();
  await expect(field(once, "Новый токен A2A")).toHaveAttribute("readonly", "");
  await button(once, "Токен сохранён").click();
  await expect(field(page, "Новый токен A2A")).toHaveCount(0);
  await page.reload();
  const connection = page.locator(".a2a-endpoint").filter({ hasText: name });
  await expect(connection).toContainText("Выключен");
  await expect(connection).toContainText(agentName);
  await expect(connection).toContainText("задач до 3");
  await expect(once).toHaveCount(0);
  await button(page, "Настроить своего").click();
  await expect(select(dialog, "Агент").locator(`option[value="${id}"]`)).toHaveCount(0);
});
