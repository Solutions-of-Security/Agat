import { expect, test } from "@playwright/test";

test.use({ actionTimeout: 8_000, timezoneId: "America/Santiago", locale: "ru-RU" });

test("find an older decision, page through the journal and keep it scoped to the active project", async ({ page, request }, info) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const project = `history-${info.project.name}-${info.repeatEachIndex}`;
  const headers = { "x-agat-project-id": project };
  const created = await request.post("/api/v1/projects", { data: { id: project, name: `Редакция отчётов · ${info.project.name === "chromium" ? "Север" : "Юг"} ${info.repeatEachIndex + 1}` } });
  expect(created.ok(), await created.text()).toBe(true);
  async function post(path, data) {
    const response = await request.post("/api/v1" + path, { data, headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.status() === 204 ? null : response.json();
  }
  const agent = await post("/agents", { name: "Старший редактор", role: "Проверка", systemPrompt: "Проверь расчёт", model: "smoke-model" });
  let oldest;
  for (let i = 0; i < 27; i++) {
    const run = await post("/runs", { name: i === 0 ? "Сверка поставок" : `Расходы по отделу №${i}`,
      agentIds: [agent.id], input: "Проверить таблицу", approvalRequired: true });
    const pending = (await (await request.get("/api/v1/approvals", { headers })).json()).approvals;
    const item = pending.find(row => row.runId === run.id);
    if (i === 0) oldest = item;
    await post(`/approvals/${item.stageId}`, i === 25 ? { decision: "approve", comment: "Согласовано с отделом" }
      : { decision: "reject", reason: "В таблице нет итоговой строки", comment: "Добавьте расчёт и отправьте повторно." });
  }
  const waiting = await post("/runs", { name: "На согласовании", agentIds: [agent.id], input: "Данные", approvalRequired: true });
  await page.addInitScript(id => localStorage.setItem("agat.project-id.v1", id), project);
  await page.goto("/#approvals");
  await page.getByRole("link", { name: "Журнал решений" }).click();
  const journal = page.getByRole("region", { name: "История согласований" });
  const rows = journal.locator("summary");
  await expect(rows).toHaveCount(25);
  await expect(journal.getByText("Сверка поставок")).toHaveCount(0);
  await rows.first().click();
  await expect(journal.getByText("В таблице нет итоговой строки").first()).toBeVisible();
  await expect(journal.getByRole("button", { name: "Согласовать" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("approval-history.png") });
  await journal.getByRole("button", { name: "Показать более ранние" }).click();
  await expect(rows).toHaveCount(27);
  await expect(journal.getByText("Сверка поставок")).toHaveCount(1);
  await journal.getByLabel("Объект").fill(oldest.stageId);
  await journal.getByLabel("Статус").selectOption("rejected");
  await journal.getByRole("combobox", { name: "Тип", exact: true }).selectOption("stage");
  await journal.getByLabel("С даты").fill("2026-01-02");
  await journal.getByLabel("По (включительно)").fill("2026-01-01");
  const search = journal.getByRole("button", { name: "Найти" });
  await search.click();
  await expect(journal.getByRole("alert")).toContainText("Дата начала");
  const oldestDate = await journal.locator("time").last().getAttribute("datetime");
  // A clock change skips midnight on September 6. The 7th still starts at 00:00.
  await journal.getByLabel("С даты").fill("2026-09-06");
  await journal.getByLabel("По (включительно)").fill("2026-09-06");
  const period = page.waitForRequest(req => req.url().includes("/approvals/history?"));
  await search.click();
  const range = new URL((await period).url()).searchParams;
  expect(range.get("from")).toEqual("2026-09-06T04:00:00.000Z");
  expect(range.get("to")).toEqual("2026-09-07T03:00:00.000Z");
  const localDay = await page.evaluate(instant => {
    const now = new Date(instant);
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  }, oldestDate);
  await journal.getByLabel("С даты").fill(localDay);
  await journal.getByLabel("По (включительно)").fill(localDay);
  await search.click();
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expect(journal.getByText(oldest.runId, { exact: true })).toBeVisible();
  await expect(journal.getByText("Сверка поставок")).toBeVisible();
  await journal.getByLabel("Статус").selectOption("approved");
  await search.click();
  await expect(journal.getByText("По этим условиям решений нет")).toBeVisible();
  await journal.getByRole("button", { name: "Сбросить" }).click();
  await expect(rows).toHaveCount(25);
  await page.goto(`/#approvals/${waiting.id}`);
  await expect(journal).toHaveCount(0);
  const detail = page.locator(".approval-detail").filter({ hasText: "На согласовании" });
  await expect(detail).toBeVisible();
  await expect(page).toHaveURL(new RegExp("#approvals/" + waiting.id + "$"));
  await page.goBack();
  await expect(journal).toBeVisible();
  await page.getByRole("button", { name: "К очереди" }).click();
  await expect(page.getByRole("heading", { name: "Очередь согласований" })).toBeVisible();
  await page.getByRole("link", { name: "Журнал решений" }).click();
  await expect(rows).toHaveCount(25);
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/api/v1/approvals/history?cursor=*", async route => {
    const response = await route.fetch();
    pending.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await journal.getByRole("button", { name: "Показать более ранние" }).click();
  await pending.promise;
  await page.getByLabel("Активный проект").selectOption("default");
  await expect(page.getByLabel("Активный проект")).toHaveValue("default");
  await expect(journal).toHaveCount(0);
  release.resolve();
  await page.getByRole("link", { name: "Журнал решений" }).click();
  await expect(journal.getByRole("status")).toContainText("Показано записей");
  await expect(journal.getByText(/Расходы по отделу|Сверка поставок/)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("notification and old run links cannot confuse two approvals on the same run", async ({ page, isMobile }) => {
  // Exercise the legacy run-only route and an exact target that disappears on refresh.
  const runId = "overlapping-approvals";
  await page.clock.install();
  const approvals = ["Редактор", "Эксперт"].map((agentName, index) => ({
    runId, runName: "Два согласования", agentName, kind: "stage",
    stageId: "card/" + index, summary: "Проверить экземпляр " + index,
  }));
  await page.route("**/api/v1/overview", async route => {
    const response = await route.fetch();
    const overview = await response.json();
    await route.fulfill({ response, json: { ...overview, approvals, events: [], runs: [] } });
  });
  const nextOverview = async () => {
    const response = page.waitForResponse("**/api/v1/overview");
    await page.clock.fastForward(15_100);
    await response;
  };
  await page.goto("/#approvals/" + runId);
  const main = page.locator("main#approvals");
  await expect(main.locator(".approval-choose")).toBeVisible();
  await expect(main.locator(".approval-decision")).toHaveCount(0);
  const expert = approvals.pop();
  await nextOverview();
  await expect(main.locator(".approval-choose button")).toHaveCount(2);
  await expect(main.locator(".approval-decision")).toHaveCount(0);
  approvals.push(expert);
  await nextOverview();
  await expect(main.locator(".approval-choose button")).toHaveCount(3);
  await main.locator(".approval-choose button").filter({ hasText: "Редактор" }).press("Enter");
  await expect(page).toHaveURL(/#approvals\/overlapping-approvals\/stage%3Acard%2F0$/);
  await expect(main.locator(".approval-detail__header")).toContainText("Редактор");
  const focusTarget = main.locator(isMobile ? ".approval-detail__back" : "#approval-detail-title");
  await expect(focusTarget).toBeFocused();
  await page.locator(".topbar__notifications").press("Enter");
  await expect(page.locator(".notification-drawer button[data-autofocus]")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".topbar__notifications")).toBeFocused();
  // A keyboard user can select the desired item before the opening frame.
  // Hold that frame until focus has moved, then deliver it before Enter.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  await page.keyboard.press("Enter");
  const expertNotice = page.locator(".notification-item").filter({ hasText: "Эксперт" });
  await expertNotice.focus();
  await page.clock.runFor(48);
  await expect(expertNotice).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await page.clock.resume();
  await expect(page).toHaveURL(/#approvals\/overlapping-approvals\/stage%3Acard%2F1$/);
  await expect(main.locator(".approval-detail__header")).toContainText("Эксперт");
  await expect(main.locator(".approval-decision")).toBeVisible();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(focusTarget).toBeFocused();
  approvals.pop();
  await nextOverview();
  const missing = main.getByRole("heading", { name: "Согласование недоступно" });
  await expect(missing).toBeVisible();
  await expect(main.locator(".approval-decision")).toHaveCount(0);
  await page.reload();
  await expect(missing).toBeVisible();
  await page.goto("/#approvals/" + runId);
  await expect(main.locator(".approval-detail__header")).toContainText("Редактор");
  approvals.splice(0, 1, expert);
  await nextOverview();
  await expect(missing).toBeVisible();
  await expect(main.locator(".approval-decision")).toHaveCount(0);
});
