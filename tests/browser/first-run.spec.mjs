import { test, expect } from "@playwright/test";

test("create an agent, launch a task and see the persisted result", async ({ page, request }, testInfo) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await expect.poll(async () => {
    const response = await request.get("/api/v1/overview");
    if (!response.ok()) return false;
    const overview = await response.json();
    return overview.nodes.some((node) => node.status === "online" && node.models.includes("smoke-model"));
  }).toBe(true);

  const name = `Первый помощник ${testInfo.project.name}`;
  const runName = `Первый результат ${testInfo.project.name}`;
  await page.goto("/#agents");
  await expect(page).toHaveTitle(/АГАТ|Agat/i);
  await expect(page.getByRole("heading", { name: "Агенты", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Новый агент", exact: true }).click();
  const agent = page.getByRole("dialog", { name: "Новый агент" });
  await agent.getByLabel("Имя агента", { exact: true }).fill(name);
  await agent.getByLabel("Роль", { exact: true }).fill("Кратко пересказывает входной текст");
  await agent.getByLabel("Инструкция агента", { exact: true }).fill("Перескажи входной текст в трёх пунктах, сохраняя факты.");
  await agent.getByPlaceholder("Автовыбор по доступному узлу").fill("smoke-model");
  await agent.getByRole("button", { name: "Создать агента", exact: true }).click();
  await expect(agent).not.toBeVisible();
  await page.getByRole("button", { name: `Запустить агента ${name}`, exact: true }).click();
  const run = page.getByRole("dialog", { name: "Новый запуск" });
  await run.getByLabel("Название запуска", { exact: true }).fill(runName);
  await run.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill("Команда обработала 12 заявок. Три требуют согласования, остальные завершены.");
  await run.getByRole("button", { name: "Далее: цепочка" }).click();
  await expect(run.getByLabel("Выбранная цепочка агентов")).toContainText(name);
  await run.getByRole("button", { name: "Далее: проверка" }).click();
  const created = page.waitForResponse((response) => response.url().endsWith("/api/v1/runs") && response.request().method() === "POST");
  await run.getByRole("button", { name: "Запустить", exact: true }).click();
  const response = await created;
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  await expect(page.getByRole("button", { name: "Разрешить продолжение", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Разрешить продолжение", exact: true }).click();
  await expect.poll(async () => (await (await request.get(`/api/v1/runs/${id}`)).json()).status).toBe("completed");
  await expect(page.getByText(`Тестовый результат этапа «${name}» для запуска «${runName}».`, { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText(`Тестовый результат этапа «${name}» для запуска «${runName}».`, { exact: true }).first()).toBeVisible();
  expect(errors).toEqual([]);
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("first-run.png"), fullPage: true });
});

test("wizard fits the agent chain and the decision shows the actual previous answer", async ({ page, request, isMobile }, info) => {
  const suffix = Math.random().toString(36).slice(2, 9);
  const names = ["Поиск по регламенту " + suffix, "Проверка ответа " + suffix];
  for (const name of names) {
    const response = await request.post("/api/v1/agents", { data: { name, role: "Проверка", model: "smoke-model", systemPrompt: "Назови факты." } });
    expect(response.ok(), await response.text()).toBe(true);
  }
  await page.goto("/#agents");
  await page.getByRole("button", { name: "Запустить агента " + names[0], exact: true }).click();
  const run = page.getByRole("dialog", { name: "Новый запуск" });
  const question = "Каково время восстановления по регламенту?";
  await run.getByLabel("Название запуска", { exact: true }).fill("Разбор " + suffix);
  await run.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill(question);
  await run.getByRole("button", { name: "Далее: цепочка" }).click();
  await run.getByRole("listitem").filter({ hasText: names[1] }).getByRole("button", { name: "Добавить", exact: true }).click();
  await run.getByRole("button", { name: "Далее: проверка" }).click();
  await expect(run.locator(".run-wizard__summary")).toContainText(names.join(" → "));
  for (const width of isMobile ? [320, 370, 390] : [768, 1280, 1440]) {
    await page.setViewportSize({ width, height: isMobile ? 844 : 1000 });
    const overflow = await run.evaluate(container => {
      const violations = [...container.querySelectorAll(".run-wizard__choice-grid label")].filter(label => {
        const text = label.querySelector("span");
        const inner = text.getBoundingClientRect(), outer = label.getBoundingClientRect();
        return inner.left < outer.left || inner.right > outer.right || outer.height < 44
          || text.scrollWidth > text.clientWidth + 1 || text.scrollHeight > text.clientHeight + 1;
      });
      const hidden = [...container.querySelectorAll(".run-wizard__summary strong")].filter(item => item.scrollWidth > item.clientWidth + 1);
      return [...violations, ...hidden].map(item => item.textContent);
    });
    expect(overflow, "visible at " + width).toEqual([]);
  }
  await page.screenshot({ path: info.outputPath("run-chain-wizard.png"), scale: "css" });
  const creation = page.waitForResponse(r => r.url().endsWith("/api/v1/runs") && r.request().method() === "POST");
  await run.getByRole("button", { name: "Запустить", exact: true }).click();
  const { id } = await (await creation).json();
  const panel = page.locator("#active-run");
  const answer = panel.locator(".approval-form-input").filter({ hasText: names[0] });
  await answer.locator("summary").click();
  const saved = await (await request.get("/api/v1/runs/" + id)).json();
  expect(saved.status).toBe("waiting_approval");
  expect(saved.stages[0].output).not.toBe(question);
  await expect(answer.locator("pre")).toHaveText(saved.stages[0].output);
  const task = panel.locator(".approval-form-input").filter({ hasText: "Исходная задача" });
  await task.locator("summary").click();
  await expect(task.locator("pre")).toHaveText(question);
  await page.screenshot({ path: info.outputPath("run-chain-approval.png"), scale: "css" });
  await panel.getByRole("button", { name: "Разрешить продолжение", exact: true }).click();
  await expect(panel.locator(".run-summary")).toContainText("Заверш");
  await expect(panel.locator("#run-result > pre")).toHaveCSS("font-size", "14px");
});
