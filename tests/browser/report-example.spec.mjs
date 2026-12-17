import {test, expect} from "@playwright/test";

async function observeUsage(page) {
  const starts = [];
  await page.route("**/api/v1/overview", async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({response, json: {...json, reportUsageEnabled: true}});
  });
  await page.route("**/api/v1/process-packs/internal-report/usage/start", route => {
    starts.push(route.request().postDataJSON());
    return route.fulfill({json: {recorded: true}});
  });
  return starts;
}

async function exampleForm(page, request, info, suffix) {
  const id = "example-" + info.project.name + "-" + info.repeatEachIndex + "-" + suffix;
  expect((await request.post("/api/v1/projects", {data: {id, name: id}})).ok()).toBeTruthy();
  const headers = {"x-agat-project-id": id};
  const catalog = await (await request.get("/api/v1/process-packs", {headers})).json();
  const pack = catalog.releases.find(item => item.version === 4);
  const collection = await (await request.post("/api/v1/knowledge/collections", {headers,
    data: {name: "Test fixture", embeddingModel: "embeddinggemma"}})).json();
  const installed = await request.post("/api/v1/process-packs/internal-report/install", {headers,
    data: {version: 4, model: "qwen3:8b", manifestSha256: pack.manifestSha256, knowledgeCollectionIds: [collection.id]}});
  expect(installed.ok()).toBeTruthy();

  // Model the two preflight responses independently of the embedding worker.
  // SQLite, HA and kit tests check the server's exact original-file predicate.
  let matches = true, runnable = true;
  const submissions = [], previews = [];
  await page.route("**/api/v1/process-packs/internal-report/preflight", async route => {
    previews.push(route.request().postDataJSON());
    const response = await route.fetch();
    const json = await response.json();
    if (matches) json.example = "requests-csv.v1";
    else delete json.example;
    Object.assign(json.preflight, {runnableNow: runnable, queueable: true, blockers: runnable ? [] : [
      {category: "model", blocks: "run", code: "offline", message: "Модель недоступна", recovery: {href: "#models", label: "Модели"}},
    ]});
    await route.fulfill({response, json});
  });
  page.on("request", req => {
    if (req.method() === "POST" && /\/processes\/[^/]+\/(report-tasks|instances)$/.test(new URL(req.url()).pathname)) submissions.push(req.postDataJSON());
  });
  await page.goto("/#runs");
  await page.getByLabel("Активный проект").selectOption(id);
  await page.getByRole("button", {name: "Отчёты", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Отчёты по документам"});
  const form = dialog.getByRole("region", {name: "Задание для отчёта"});
  const fill = form.getByRole("button", {name: "Заполнить пример"});
  const launch = form.getByRole("button", {name: "Запустить отчёт"});
  const question = form.getByLabel("Вопрос для отчёта");
  const sheet = form.getByLabel("Лист", {exact: true});
  const requirements = form.getByLabel("Требования к отчёту");
  const refresh = dialog.getByRole("region", {name: "Готовность сценария"}).getByRole("button", {name: "Проверить снова"});
  await expect(fill).toBeEnabled();
  await expect(launch).toBeDisabled();
  return {dialog, form, fill, launch, question, sheet, requirements, refresh, submissions, previews,
    change: () => { matches = false; }, offline: () => { runnable = false; }};
}

test("filling a report example is explicit, protects edits and blocks launch when the sample disappears", async ({page, request}, info) => {
  const {dialog, form, fill, launch, question, sheet, requirements, refresh, change, submissions} =
    await exampleForm(page, request, info, "edit");
  await question.fill("Мой вопрос");
  await expect(fill).toHaveCount(0);
  await question.clear();
  await sheet.fill("X");
  await expect(fill).toHaveCount(0);
  await sheet.fill("CSV");
  await requirements.fill("Не заменять");
  await expect(fill).toHaveCount(0);
  await requirements.clear();
  await fill.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("example.png")});
  await fill.click();
  await expect(question).toBeFocused();
  await expect(question).toHaveValue(/число заявок в бухгалтерии/);
  await expect(form.getByLabel("Группа", {exact: true})).toHaveValue("Бухгалтерия");
  await expect(launch).toBeEnabled();
  await expect(fill).toHaveCount(0);
  await question.fill("Изменённое задание");
  change();
  await refresh.click();
  await expect(form.getByRole("alert")).toContainText("Состав или готовность источников изменились");
  await expect(question).toHaveValue("Изменённое задание");
  await expect(launch).toBeDisabled();
  await expect(fill).toHaveCount(0);
  await expect.poll(() => dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await form.getByRole("button", {name: "Продолжить со своими данными"}).click();
  await expect(question).toHaveValue("Изменённое задание");
  await expect(launch).toBeEnabled();
  expect(submissions).toEqual([]);
});

test("one clean example click records one opt-in start and sends its UUID only on explicit launch", async ({page, request}, info) => {
  // Simulate opt-in for this test only. The actual POST goes to the coordinator
  // with an empty collection so the sample guard must reject this stale preview.
  const starts = await observeUsage(page);
  const {form, fill, launch, submissions, question} = await exampleForm(page, request, info, "usage");
  expect(starts).toHaveLength(0);
  await fill.click();
  await expect(question).toHaveValue(/число заявок в бухгалтерии/);
  await expect.poll(() => starts.length).toBe(1);
  expect(submissions).toHaveLength(0);
  expect(Object.keys(starts[0]).sort()).toEqual(["entryPoint", "manifestSha256", "requestId"]);
  expect(starts[0].entryPoint).toBe("process");
  const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === "POST"
    && new URL(r.url()).pathname.endsWith("/report-tasks")), launch.click()]);
  expect(response.status()).toBe(409);
  expect((await response.json()).code).toBe("report_example_changed");
  await expect(form.getByRole("alert")).toContainText("Нажмите «Проверить снова»");
  await expect(launch).toBeDisabled();
  await expect(question).toHaveValue(/число заявок в бухгалтерии/);
  expect(submissions).toHaveLength(1);
  expect(submissions[0].expectedExample).toBe("requests-csv.v1");
  expect(submissions[0].requestId).toBe(starts[0].requestId);
  expect(starts).toHaveLength(1);
});

test("filling uses the latest model availability for the form and the readiness panel", async ({page, request}, info) => {
  const {dialog, fill, offline, launch, question, submissions, form, previews} = await exampleForm(page, request, info, "offline");
  offline();
  await fill.click();
  await expect(question).toHaveValue(/число заявок в бухгалтерии/);
  await expect(dialog.getByText("Модель недоступна", {exact: true})).toBeVisible();
  await expect(launch).toBeDisabled();
  expect(previews.every(preview => !("usageRequestId" in preview))).toBe(true);
  await form.getByLabel("Режим запуска отчёта").selectOption("queue");
  await expect(form.getByRole("button", {name: "Поставить отчёт в очередь"})).toBeEnabled();
  expect(submissions).toHaveLength(0);
});

test("a blocked example preview continues the active observation without a second start", async ({page, request}, info) => {
  const starts = await observeUsage(page);
  const {dialog, form, fill, offline, previews, submissions, question} = await exampleForm(page, request, info, "observed");
  await form.getByLabel("Режим запуска отчёта").selectOption("queue");
  await expect.poll(() => starts.length).toBe(1);
  expect(previews.every(value => !("usageRequestId" in value))).toBe(true);
  const before = previews.length;
  offline();
  await fill.click();
  await expect(question).toHaveValue(/число заявок в бухгалтерии/);
  await expect(dialog.getByText("Модель недоступна", {exact: true})).toBeVisible();
  expect(previews.slice(before).map(value => value.usageRequestId)).toEqual([starts[0].requestId]);
  expect(starts).toHaveLength(1);
  expect(submissions).toHaveLength(0);
});

test("the pending UUID retains the example constraint after a lost POST and page reload", async ({page, request}, info) => {
  const {form, fill, launch, question, submissions} = await exampleForm(page, request, info, "retry");
  await page.route("**/api/v1/processes/*/report-tasks", route =>
    route.request().method() === "POST" ? route.abort("failed") : route.continue());
  await fill.click();
  await expect(launch).toBeEnabled();
  await launch.click();
  await expect(form.getByRole("button", {name: "Проверить отправку"})).toBeEnabled();
  expect(submissions).toHaveLength(1);
  const first = submissions[0];
  expect(first.expectedExample).toBe("requests-csv.v1");
  const saved = await page.evaluate(() => Object.entries(sessionStorage)
    .filter(([key]) => key.startsWith("agat.pending-report.")).map(([, value]) => value));
  expect(saved).toEqual([first.requestId + ":" + first.submissionId + ":requests-csv.v1"]);
  await page.reload();
  await page.getByRole("button", {name: "Отчёты", exact: true}).click();
  const restore = form.getByRole("button", {name: "Восстановить пример"});
  await expect(restore).toBeEnabled();
  await expect(question).toHaveValue("");
  await restore.click();
  await expect(question).toBeFocused();
  await expect(launch).toBeEnabled();
  expect(submissions).toHaveLength(1);
  await launch.click();
  await expect(form.getByRole("button", {name: "Проверить отправку"})).toBeEnabled();
  expect(submissions).toHaveLength(2);
  const second = submissions[1];
  expect(second.submissionId).not.toBe(first.submissionId);
  expect(second).toEqual({...first, submissionId: second.submissionId});
});
