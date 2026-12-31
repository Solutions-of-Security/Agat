import { expect, test } from "@playwright/test";

const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const nextPost = (page, suffix) =>
  page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url().endsWith("/api/v1/" + suffix),
  );
const newRun = (request, name) =>
  request.post("/api/v1/runs", {
    data: { name, input: "Тест очереди", agentIds: ["collector"], approvalRequired: true },
  });

async function createIsolatedProject(page, name) {
  await page.goto("/#overview");
  await button(page, "Поиск и действия").click();
  const search = page.getByRole("combobox", { name: "Найти в проекте" });
  await search.fill("Создать проект");
  await search.press("Enter");
  const project = page.getByRole("dialog", { name: "Новый проект" });
  await project.getByLabel("Название", { exact: true }).fill(name);
  const response = nextPost(page, "projects");
  await button(project, "Создать").click();
  const createdProject = await response;
  expect(createdProject.ok(), await createdProject.text()).toBe(true);
  const { id } = await createdProject.json();
  await expect(page.getByLabel("Активный проект")).toHaveValue(id);
}

async function fits(page, locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  expect(box.width).toBeGreaterThan(235);
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

test("one-field launch keeps approvals, supports copying and persists the result", async ({
  page,
  context,
  request,
}, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/#overview");
  const input = page.getByRole("textbox", { name: "Задача и входные данные" });
  const privateInput = "Служебное задание " + info.project.name;
  await input.fill(privateInput);
  const submit = button(page, "Запустить");
  await expect(submit).toBeEnabled();
  const created = nextPost(page, "runs");
  await submit.click();
  const res = await created;
  expect(res.ok()).toBe(true);
  const { id } = await res.json();
  const payload = res.request().postDataJSON();
  expect(payload).toMatchObject({
    input: privateInput,
    approvalRequired: true,
    resultDestination: "history",
    priority: 50,
  });
  expect(payload.name).not.toContain("Служебное");
  await expect(page).toHaveURL(new RegExp("#runs/" + id + "$"));
  await fits(page, page.locator(".run-detail"));
  const approve = button(page, "Разрешить продолжение");
  await expect(approve).toBeVisible();
  expect((await (await request.get("/api/v1/runs/" + id)).json()).status).toBe("waiting_approval");
  await approve.click();
  const result = page.locator("#run-result > pre");
  await expect(result).toContainText("Тестовый результат");
  const expected = await result.innerText();
  await fits(page, page.locator("#run-result"));
  expect((await result.boundingBox()).y).toBeLessThan((await page.locator(".stage-rail").boundingBox()).y);
  await button(page.locator("#run-result"), "Скопировать").click();
  await expect(button(page, "Скопировано")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  await page.reload();
  await expect(result).toHaveText(expected);
  await fits(page, page.locator(".run-detail"));
});

test("task and chosen agent survive navigation, validation, settings, and a rejected request", async ({ page }) => {
  await page.goto("/#overview");
  await button(page, "Поставить задачу агенту Аналитик").click();
  const input = page.getByRole("textbox", { name: "Задача и входные данные" });
  await expect(input).toBeFocused();
  await input.fill("   ");
  await expect(button(page, "Запустить")).toBeDisabled();
  await input.fill("Черновик без сохранения на диск");
  await button(page, "Настройки").click();
  const settings = page.getByRole("dialog", { name: "Новый запуск" });
  await expect(settings.getByLabel("Выбранная цепочка агентов")).toContainText("Аналитик");
  await button(settings, "Назад").click();
  await expect(settings.getByRole("textbox", { name: "Задача и входные данные" })).toHaveValue(
    "Черновик без сохранения на диск",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^В очереди/ }).click();
  await expect(page).toHaveURL(/#runs\?status=queued$/);
  await expect(page.getByRole("tab", { name: "Активные" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".queue-status-filter")).toContainText("В очереди");
  await page.getByRole("tab", { name: "Все", exact: true }).click();
  await expect(page).toHaveURL(/#runs$/);
  await page.getByRole("searchbox", { name: "Поиск запусков" }).fill("Неизвестный ID000");
  await expect(page.getByText("Запусков по этому запросу нет.")).toBeVisible();
  await expect(page.locator(".run-detail")).toHaveCount(0);
  await button(page, "Обзор").click();
  await expect(input).toHaveValue("Черновик без сохранения на диск");
  await expect(page.getByLabel("Агент для задачи")).toHaveValue("analyst");
  await page.route(
    "**/api/v1/runs",
    (route) => route.fulfill({ status: 422, json: { error: "Недостаточно ресурсов" } }),
    { times: 1 },
  );
  await input.press("Control+Enter");
  await expect(page.locator(".quick-task [role=alert]")).toHaveText("Недостаточно ресурсов");
  await expect(input).toHaveValue("Черновик без сохранения на диск");
  await expect(button(page, "Запустить")).toBeEnabled();
});

test("keyboard search, exact approval identity, explicit rejection, and resolved history", async ({
  page,
  request,
}, info) => {
  const name = "Запрос сверки " + info.project.name;
  const created = await newRun(request, name);
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  await page.goto("/#approvals/" + id + "/stage%3Amissing");
  await expect(page.getByText("Запрос недоступен")).toBeVisible();
  await expect(button(page, "Разрешить продолжение")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  const search = page.getByRole("combobox", { name: "Найти в проекте" });
  await expect(search).toBeFocused();
  await search.fill("сверки " + info.project.name + " согласование");
  await expect(page.getByRole("listbox", { name: "Результаты поиска" }).getByRole("option")).toHaveCount(1);
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp("#approvals/" + id + "/stage%3A(?!missing)"));
  await expect(page.locator("#approval-detail-title")).toContainText(name);
  await button(page, "Отклонить").click();
  await button(page, "Подтвердить отклонение").click();
  await expect(page.getByText("Укажите причину отклонения")).toBeVisible();
  await page.getByLabel(/Причина отклонения/).fill("Данных недостаточно");
  await button(page, "Подтвердить отклонение").click();
  await expect(page.locator(".approval-resolution")).toContainText("Данных недостаточно");
  await page.reload();
  await expect(page.locator(".approval-resolution")).toContainText("Отклонено");
  await button(page, "Открыть запуск").click();
  await expect(page).toHaveURL(new RegExp("#runs/" + id + "$"));
});

test("project ID is suggested, unique and editable, and drafts remain project scoped", async ({ page }, info) => {
  await page.goto("/#overview");
  const input = page.getByRole("textbox", { name: "Задача и входные данные" });
  await input.fill("Текст из первого проекта");
  await page.keyboard.press("Control+k");
  const search = page.getByRole("combobox", { name: "Найти в проекте" });
  await search.fill("Создать проект");
  await search.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Новый проект" });
  await dialog.getByLabel("Название", { exact: true }).fill("Служба поддержки " + info.project.name);
  const slug = dialog.getByLabel("ID проекта");
  await expect(slug).toHaveValue("sluzhba-podderzhki-" + info.project.name);
  await slug.fill("default");
  await expect(button(dialog, "Создать")).toBeDisabled();
  await button(dialog, "Подставить из названия").click();
  const created = nextPost(page, "projects");
  await button(dialog, "Создать").click();
  const res = await created;
  expect(res.ok()).toBe(true);
  const { id } = await res.json();
  await expect(page.getByLabel("Активный проект")).toHaveValue(id);
  await expect(input).toHaveValue("");
  await page.getByLabel("Активный проект").selectOption("default");
  await expect(page.getByLabel("Активный проект")).toHaveValue("default");
  await expect(input).toHaveValue("");
  const posted = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/projects")) posted.push(r.postDataJSON());
  });
  await page.keyboard.press("Control+k");
  await search.fill("Создать проект");
  await search.press("Enter");
  await dialog.getByLabel("Название", { exact: true }).fill("Служба поддержки " + info.project.name);
  await expect(dialog.getByRole("status")).toContainText("уже существует");
  await expect(button(dialog, "Создать")).toBeDisabled();
  await button(dialog, "Открыть проект").click();
  await expect(page.getByLabel("Активный проект")).toHaveValue(id);
  await page.keyboard.press("Control+k");
  await search.fill("Основной проект");
  await expect(page.getByRole("option").filter({ hasText: "Сменить проект" })).toHaveCount(1);
  await search.press("Enter");
  await expect(page.getByLabel("Активный проект")).toHaveValue("default");
  expect(posted).toHaveLength(0);
});

test("read-only users see results and cannot open creation actions from search", async ({ page }) => {
  await page.route("**/api/v1/auth/me", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), roles: ["viewer"] } });
  });
  await page.goto("/#agents");
  await expect(page).toHaveURL(/#overview$/);
  await expect(page.getByRole("heading", { name: "Обзор" })).toBeVisible();
  await expect(page.locator(".quick-task")).toHaveCount(0);
  await button(page, "Поиск и действия").click();
  const dialog = page.getByRole("dialog", { name: "Поиск и действия" });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("option").filter({ hasText: /Новый запуск|Создать проект|Новый агент|Администрирование/ }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(button(page, "Поиск и действия")).toBeFocused();
});

test("agent creation continues into a task without reselecting the agent", async ({ page }, info) => {
  await page.goto("/#agents");
  await button(page, "Новый агент").click();
  const name = "Помощник отдела " + info.project.name;
  const agent = page.getByRole("dialog", { name: "Новый агент" });
  await agent.getByLabel("Имя агента", { exact: true }).fill(name);
  await agent.getByLabel("Роль", { exact: true }).fill("Анализирует данные");
  await agent.getByLabel("Инструкция агента", { exact: true }).fill("Составь список из трёх выводов.");
  await button(agent, "Создать и перейти к задаче").click();
  const run = page.getByRole("dialog", { name: "Новый запуск" });
  await expect(run.getByLabel("Агент", { exact: true }).locator("option:checked")).toHaveText(name);
  await expect(run.getByRole("textbox", { name: "Задача и входные данные" })).toBeFocused();
});

test("a new collection opens upload, indexes locally and carries over into a task", async ({ page, request }, info) => {
  await expect
    .poll(async () =>
      (await (await request.get("/api/v1/overview")).json()).nodes.some(
        (node) => node.status === "online" && node.embeddingModels.includes("smoke-embedding"),
      ),
    )
    .toBe(true);
  await page.goto("/#knowledge");
  await button(page, "Коллекция").click();
  const form = page.locator("form.knowledge-form");
  const name = "Инструкции отдела " + info.project.name;
  await form.getByLabel("Название", { exact: true }).fill(name);
  await expect(form.getByLabel("Модель для поиска")).toHaveValue("smoke-embedding");
  const created = nextPost(page, "knowledge/collections");
  await button(form, "Создать коллекцию").click();
  const response = await created;
  expect(response.ok()).toBe(true);
  const collection = await response.json();
  const card = page.locator("#knowledge-" + collection.id);
  const upload = card.locator(".knowledge-ingest");
  await fits(page, upload);
  const content = "В тестовом отделе приём заявок открыт до пятницы.";
  await upload.getByRole("textbox", { name: "Текст", exact: true }).fill(content);
  const file = upload.getByLabel("Выбрать файл", { exact: true });
  const index = button(upload, "Загрузить и индексировать");
  await file.setInputFiles({ name: "пустой.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) });
  await expect(upload.getByRole("alert")).toContainText("Выбранный файл пуст");
  await expect(index).toBeDisabled();
  await button(upload, "Вернуться к тексту").click();
  await expect(upload.getByRole("textbox", { name: "Текст", exact: true })).toHaveValue(content);
  await file.setInputFiles({ name: "пустой.txt", mimeType: "text/plain", buffer: Buffer.from("Другие данные") });
  await expect(upload.getByLabel("Название документа")).toHaveValue("пустой.txt");
  await expect(upload.getByRole("textbox", { name: "Текст", exact: true })).toHaveValue("Другие данные");
  await button(upload, "Убрать файл").click();
  await expect(upload.getByRole("textbox", { name: "Текст", exact: true })).toHaveValue(content);
  await expect(upload.getByLabel("Название документа")).toHaveValue("");
  const added = nextPost(page, "knowledge/collections/" + collection.id + "/documents");
  await index.click();
  const document = await added;
  expect(document.ok()).toBe(true);
  expect(document.request().postDataJSON().name).toContain(name);
  const preview = page.getByRole("region", { name: "Предпросмотр документа" });
  await expect(preview).toContainText(content);
  await expect(card).toContainText("Готов");
  await expect(preview.getByRole("combobox")).toHaveCount(0);
  await button(preview, "Задать вопрос по коллекции").click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск" });
  await expect(dialog).toContainText(name);
  await dialog.getByRole("textbox", { name: "Задача и входные данные" }).fill("До какого дня принимают заявки?");
  const submitted = nextPost(page, "runs");
  await button(dialog, "Запустить").click();
  const res = await submitted;
  expect(res.ok()).toBe(true);
  expect(res.request().postDataJSON().knowledgeCollectionIds).toEqual([collection.id]);
  await button(page, "Разрешить продолжение").click();
  await expect(page.locator("#run-result > pre")).toContainText("Тестовый результат");
  await fits(page, page.locator(".run-detail"));
});

test("change a knowledge source in the task form and submit only the chosen collection", async ({ page, request }, info) => {
  const collections = [];
  for (const title of ["Отдел продаж", "Техническая поддержка"]) {
    const name = `${title} ${info.project.name} ${info.repeatEachIndex}`;
    const created = await request.post("/api/v1/knowledge/collections", { data: { name, embeddingModel: "smoke-embedding" } });
    expect(created.ok(), await created.text()).toBe(true);
    const { id } = await created.json();
    const added = await request.post("/api/v1/knowledge/collections/" + id + "/documents", {
      data: { name: "Контакты", content: title + " принимает обращения в будни." },
    });
    expect(added.ok(), await added.text()).toBe(true);
    collections.push({ id, name });
  }
  const [initial, replacement] = collections;
  await page.goto("/#knowledge");
  const card = page.locator("#knowledge-" + initial.id);
  await expect(page.locator("#knowledge-" + replacement.id)).toContainText("Готов");
  await button(card, "Запуск с коллекцией").click();
  const dialog = page.getByRole("dialog", { name: "Новый запуск" });
  const task = dialog.getByRole("textbox", { name: "Задача и входные данные" });
  await task.fill("В какие дни принимают обращения?");
  const sources = dialog.locator(".run-wizard__knowledge");
  await expect(sources.locator("summary")).toContainText(initial.name);
  await sources.locator("summary").click();
  const firstSource = sources.locator("label").filter({ hasText: initial.name });
  const secondSource = sources.locator("label").filter({ hasText: replacement.name });
  await expect(firstSource.getByRole("checkbox")).toBeChecked();
  await firstSource.click();
  await secondSource.click();
  await expect(sources.locator("summary")).toContainText(replacement.name);
  await expect(sources.locator("summary")).not.toContainText(initial.name);
  await expect(task).toHaveValue("В какие дни принимают обращения?");
  await fits(page, dialog);
  const submitted = nextPost(page, "runs");
  await button(dialog, "Запустить").click();
  const res = await submitted;
  expect(res.ok(), await res.text()).toBe(true);
  expect(res.request().postDataJSON().knowledgeCollectionIds).toEqual([replacement.id]);
  await button(page, "Разрешить продолжение").click();
  await expect(page.locator("#run-result > pre")).toContainText("Тестовый результат");
  const source = page.locator("#run-result .knowledge-source").first();
  await expect(source).toContainText(replacement.name);
  const resultURL = page.url();
  await source.locator("summary").press("Enter");
  await expect(source.locator("blockquote")).toContainText("Техническая поддержка");
  await expect(page).toHaveURL(resultURL);
  const link = source.getByRole("link", { name: /Контакты/ });
  expect((await link.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await link.press("Enter");
  const preview = page.getByRole("region", { name: "Предпросмотр документа" });
  await expect(preview.locator("mark")).toContainText("Техническая поддержка");
  await expect(preview.locator("mark")).toBeInViewport();
  await page.reload();
  await expect(preview.locator("mark")).toContainText("Техническая поддержка");
  await preview.getByRole("link", { name: "Вернуться к запуску" }).click();
  await expect(page).toHaveURL(resultURL);
  await expect(page.locator("#run-result .knowledge-source").first()).toContainText(replacement.name);
});

test("quality flow starts from a dataset, uses its selection and opens the created evaluation", async ({
  page,
}, info) => {
  const name = "Тест ответа " + info.project.name;
  await page.goto("/#evals");
  await expect(page.locator(".evals-tabs")).toBeVisible();
  if (await button(page, "Создать набор примеров").isVisible()) {
    await button(page, "Создать набор примеров").click();
  } else {
    await page.getByRole("tab", { name: /^Наборы/ }).click();
    await button(page, "Новый набор примеров").click();
  }
  const datasetDialog = page.getByRole("dialog", { name: "Новый набор примеров" });
  await fits(page, datasetDialog.locator(".eval-modal__surface"));
  await datasetDialog.getByLabel("Название", { exact: true }).fill(name);
  await datasetDialog.getByLabel("Запрос к агенту · пример 1").fill("Кратко опиши действия отдела.");
  await datasetDialog.getByLabel("Обязательные фразы через запятую").fill("результат");
  const created = nextPost(page, "evals/datasets");
  await button(datasetDialog, "Сохранить набор").click();
  const response = await created;
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await button(page, "Новая проверка").click();
  const run = page.getByRole("dialog", { name: "Новая проверка" });
  await expect(run.getByLabel("Набор примеров")).toHaveValue(id);
  await expect(run.getByLabel("Название")).toHaveValue(new RegExp("^" + name));
  const launched = nextPost(page, "evals/experiments");
  await button(run, "Запустить проверку").click();
  const experiment = await launched;
  expect(experiment.ok(), await experiment.text()).toBe(true);
  const saved = await experiment.json();
  await expect(page.locator(".eval-detail__head h2")).toHaveText(saved.name);
  await expect(page.locator(".eval-item")).toContainText("Тестовый результат");
  await fits(page, page.locator(".eval-detail"));
});

test("a linked run outside the latest page can be opened and retried without acting on another run", async ({
  page,
  request,
}, info) => {
  const name = "Отчёт вне очереди " + info.project.name;
  const response = await newRun(request, name);
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  await page.route("**/api/v1/overview", async (route) => {
    const original = await route.fetch();
    const json = await original.json();
    json.runs = json.runs.filter((run) => run.id !== id);
    await route.fulfill({ response: original, json });
  });
  let unavailable = true;
  await page.route("**/api/v1/runs/" + id, async (route) => {
    if (unavailable) await route.fulfill({ status: 404, json: { error: "Не найден" } });
    else await route.continue();
  });
  await page.goto("/#runs/" + id);
  const detail = page.locator(".run-lookup");
  await expect(detail.getByRole("alert")).toContainText("Проверьте ссылку и выбранный проект");
  await expect(page.locator("#active-run-title")).toHaveCount(0);
  await expect(page.locator("#active-run .run-detail__header, #active-run .run-summary, #run-result")).toHaveCount(0);
  await expect(button(page, "Разрешить продолжение")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp("#runs/" + id + "$"));
  unavailable = false;
  await button(detail, "Повторить").click();
  await expect(page.locator("#active-run-title")).toHaveText(name);
  await expect(button(page, "Разрешить продолжение")).toBeVisible();
  await page.reload();
  await expect(page.locator("#active-run-title")).toHaveText(name);
  await page.goto("/#runs/missing-link");
  await expect(detail.getByRole("alert")).toBeVisible();
  await expect(button(page, "Разрешить продолжение")).toHaveCount(0);
  await expect(page).toHaveURL(/#runs\/missing-link$/);
  await page.unrouteAll({ behavior: "wait" });
});

async function openNewProcess(page) {
  await page.keyboard.press("Control+k");
  const search = page.getByRole("combobox", { name: "Найти в проекте" });
  await expect(search).toBeFocused();
  await search.fill("Новый процесс");
  await search.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Новый процесс" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("process creation reuses drafts, restores direct links and opens the selected catalog process", async ({
  page,
}, info) => {
  await page.goto("/#overview");
  await expect(page.getByRole("heading", { name: "Обзор", exact: true })).toBeVisible();
  let dialog = await openNewProcess(page);
  await button(dialog, "Базовая схема").click();
  const title = dialog.getByLabel("Название", { exact: true });
  await expect(title).toHaveValue(/^Новый процесс/);
  const name = "Заявки в отдел " + info.project.name;
  await title.fill(name);
  await button(dialog, "Каталог").click();
  await expect(dialog.getByLabel("Поиск шаблона")).toBeVisible();
  await button(dialog, "Базовая схема").click();
  await expect(title).toHaveValue(name);
  const firstResponse = nextPost(page, "processes");
  await button(dialog, "Создать процесс").click();
  const first = await firstResponse;
  expect(first.ok()).toBe(true);
  const { id } = await first.json();
  const processURL = new RegExp("#processes\\?processId=" + id + "$");
  await expect(page).toHaveURL(processURL);
  const selected = page.locator(".process-title-input");
  await expect(selected).toHaveValue(name);
  await page.reload();
  await expect(selected).toHaveValue(name);
  await expect(page.locator(".process-page")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("process-created.png") });

  dialog = await openNewProcess(page);
  await button(dialog, "Каталог").click();
  const cards = dialog.locator(".process-template-card");
  await cards.first().click();
  const chosen = await dialog
    .getByRole("region", { name: "Выбранный шаблон" })
    .getByRole("heading")
    .first()
    .innerText();
  const suggestion = await dialog.getByLabel("Название", { exact: true }).inputValue();
  expect(suggestion).toContain(chosen.slice(0, 70));
  const secondResponse = nextPost(page, "processes");
  await button(dialog, "Создать процесс").click();
  const second = await secondResponse;
  expect(second.ok()).toBe(true);
  expect(second.request().postDataJSON().catalogTemplateId).toBeTruthy();
  const catalogProcess = await second.json();
  await expect(page).toHaveURL(new RegExp("#processes\\?processId=" + catalogProcess.id + "$"));
  await expect(selected).toHaveValue(suggestion);
  await page.goBack();
  await expect(page).toHaveURL(processURL);
  await expect(selected).toHaveValue(name);
  await page.goForward();
  await expect(selected).toHaveValue(suggestion);
});

test("branch labels stay clear of process cards at phone, tablet and desktop widths", async ({ page, request, isMobile }, info) => {
  const name = `Подписи ${info.project.name} ${info.repeatEachIndex}`;
  const response = await request.post("/api/v1/processes", { data: { name } });
  expect(response.ok(), await response.text()).toBe(true);
  const { id, draftGraph } = await response.json();
  const widths = isMobile ? [320, 360, 390, 768] : [1024, 1200, 1280, 1440];
  for (const width of widths) {
    await page.goto("about:blank");
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#processes?processId=" + id);
    await expect(button(page, "Список")).toHaveAttribute("aria-pressed", String(width < 1200));
    await button(page, "Граф").click();
    const labels = page.locator(".process-edge-controls > span");
    await expect(page.locator(".react-flow__node")).toHaveCount(draftGraph.nodes.length);
    await expect(labels).toHaveCount(4);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const collisions = () => page.locator(".process-edge-controls > *").evaluateAll((controls) => {
      const cards = Array.from(document.querySelectorAll(".react-flow__node"), (el) => el.getBoundingClientRect());
      return controls.filter((control) => {
        const r = control.getBoundingClientRect();
        return cards.some((card) =>
          Math.min(card.right, r.right) - Math.max(card.left, r.left) > 1 &&
          Math.min(card.bottom, r.bottom) - Math.max(card.top, r.top) > 1);
      }).map((control) => [control.parentElement.dataset.branch, control.tagName]);
    });
    expect(await collisions(), "Перекрытие на ширине " + width).toEqual([]);
    if (width <= 760) {
      const pane = await page.locator(".react-flow__pane").boundingBox();
      // A real drag changes clipped branch summaries into touch targets.
      const session = await page.context().newCDPSession(page);
      const touch = (type, y) => session.send("Input.dispatchTouchEvent", {
        type, touchPoints: y ? [{ x: pane.x + pane.width - 20, y }] : [],
      });
      try {
        await touch("touchStart", pane.y + 365);
        for (let i = 1; i <= 14; i++) await touch("touchMove", pane.y + 365 - i * 22);
        await touch("touchEnd");
      } finally {
        await session.detach();
      }
      await expect(page.locator('.process-edge-controls[data-branch="repeat"] > button')).toBeInViewport();
      expect(await collisions(), "Перекрытие после прокрутки на ширине " + width).toEqual([]);
    }
  }
});

test("opening a draft is read-only, and list insertion, undo, branches and autosave survive a reload", async ({
  page,
  request,
}, info) => {
  const response = await request.post("/api/v1/processes", { data: { name: "Редактор " + info.project.name } });
  expect(response.ok()).toBe(true);
  const { id, draftGraph } = await response.json();
  const saved = () => request.get("/api/v1/processes/" + id).then((r) => r.json());
  const entries = [];
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("request", (r) => {
    if (r.method() === "PATCH" && r.url().endsWith("/api/v1/processes/" + id)) entries.push(r.postDataJSON());
  });
  await page.goto("/#processes?processId=" + id);
  await expect(page.locator(".process-title-input")).toHaveValue("Редактор " + info.project.name);
  const listButton = button(page, "Список");
  await expect(listButton).toHaveAttribute("aria-pressed", String(page.viewportSize().width < 1200));
  await listButton.click();
  await expect(page.locator(".step-list li")).toHaveCount(draftGraph.nodes.length);
  const afterStart = button(page, "Вставить шаг после «Старт»");
  await afterStart.click();
  const picker = page.getByRole("dialog", { name: "Добавление шага" });
  await expect(picker.getByLabel("Поиск шага")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(afterStart).toBeFocused();
  await page.getByRole("tab", { name: "Триггеры", exact: true }).click();
  await expect(page.getByText(/подключить Temporal/)).toBeVisible();
  await expect(button(page, "Сохранить расписание")).toHaveCount(0);
  await page.getByRole("tab", { name: "Версии", exact: true }).click();
  await expect(page.getByText(/Пока есть только черновик/)).toBeVisible();
  await page.getByRole("tab", { name: "Схема", exact: true }).click();
  await expect(page.locator(".process-draft-state")).not.toHaveClass(/is-dirty/);
  expect(entries).toHaveLength(0);
  await afterStart.click();
  await picker.getByLabel("Поиск шага").fill("ожидание таймер");
  await picker.getByLabel("Поиск шага").press("Enter");
  const inspector = page.locator(".process-inspector");
  await expect(inspector.getByRole("heading", { name: "Ожидание" })).toBeVisible();
  await expect(inspector.getByLabel("Следующий шаг")).toHaveValue(
    draftGraph.edges.find((e) => e.source === draftGraph.nodes.find((n) => n.type === "start").id).target,
  );
  await button(inspector, "Закрыть настройки").click();
  await expect(page.locator(".step-list li")).toHaveCount(draftGraph.nodes.length + 1);
  await button(page, "Отменить изменение").click();
  await expect(page.locator(".step-list li")).toHaveCount(draftGraph.nodes.length);
  await button(page, "Повторить изменение").click();
  await expect(page.locator(".step-list li")).toHaveCount(draftGraph.nodes.length + 1);
  await button(page, "Условие: Нужна доработка?").click();
  const branch = inspector.getByLabel("Если нет");
  const lastId = draftGraph.nodes.find((n) => n.type === "end").id;
  await expect(branch).toHaveValue(lastId);
  await expect(inspector.getByLabel("Если да")).not.toHaveValue(lastId);
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
  await expect.poll(async () => (await saved()).draftGraph.nodes.length).toBe(draftGraph.nodes.length + 1);
  const persisted = (await saved()).draftGraph;
  const start = persisted.nodes.find((node) => node.type === "start");
  const inserted = persisted.nodes.find((node) => node.type === "wait");
  expect(persisted.edges.find((edge) => edge.source === start.id).target).toBe(inserted.id);
  expect(persisted.edges.find((edge) => edge.source === inserted.id).target).toBe(
    draftGraph.edges.find((edge) => edge.source === start.id).target,
  );
  expect(persisted.edges).toHaveLength(draftGraph.edges.length + 1);
  await page.reload();
  await button(page, "Список").click();
  await expect(page.locator(".step-list li").nth(1)).toContainText("Ожидание");
  expect(consoleErrors).toEqual([]);
});

test("notifications open the exact request and clear it after a decision without losing history", async ({
  page,
  request,
}, info) => {
  const name = "Запрос из уведомления " + info.project.name;
  const created = await newRun(request, name);
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  const { stages } = await (await request.get("/api/v1/runs/" + id)).json();
  const target = "#approvals/" + id + "/stage%3A" + stages[0].id;
  await page.goto("/#overview");
  const bell = page.getByRole("button", { name: /^(Открыть уведомления|Уведомления,)/ });
  await bell.click();
  const drawer = page.getByRole("dialog", { name: "Уведомления" });
  await fits(page, drawer);
  const message = drawer.locator(".notification-item").filter({ hasText: name });
  await expect(message).toHaveCount(1);
  await button(drawer, "Прочитать всё").click();
  await expect(drawer.getByText("Новых уведомлений нет")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bell).toBeFocused();
  await page.reload();
  await bell.click();
  await expect(message).not.toHaveClass(/is-unread/);
  await message.click();
  await expect(page).toHaveURL(new RegExp(target + "$"));
  await button(page, "Разрешить продолжение").click();
  await expect(page.locator(".approval-detail__heading").getByText("Согласовано", { exact: true })).toBeVisible();
  await bell.click();
  await expect(drawer).toBeVisible();
  await expect(message).toHaveCount(0);
  await button(drawer, "Все согласования").click();
  await expect(page).toHaveURL(/#approvals$/);
  await page.goto("/" + target);
  await expect(page.locator(".approval-detail__heading").getByText("Согласовано", { exact: true })).toBeVisible();
  await expect(button(page, "Разрешить продолжение")).toHaveCount(0);
});

test("the common add button connects a step automatically and the user can override the insertion point", async ({
  page,
  request,
}, info) => {
  const node = (id, type, x, config = {}) => ({ id, type, name: id, position: { x, y: 120 }, config });
  const created = await request.post("/api/v1/processes", {
    data: {
      name: "Вставка шага " + info.project.name,
      graph: {
        nodes: [
          node("start", "start", 0),
          node("input", "transform", 320, { template: "{{ input }}" }),
          node("end", "end", 640),
        ],
        edges: [
          { id: "left", source: "start", target: "input", branch: "default" },
          { id: "right", source: "input", target: "end", branch: "default" },
        ],
      },
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = await created.json();
  await page.goto("/#processes?processId=" + id);
  const adding = button(page, "Добавить шаг");
  await adding.click();
  const position = page.getByRole("combobox", { name: "Место вставки" });
  await expect(position).toHaveValue("right");
  await position.selectOption({ label: "Отдельный шаг без связей" });
  await expect(position).toHaveValue("");
  await position.selectOption("left");
  const search = page.getByRole("textbox", { name: /^Поиск шаг(а|ов)$/ });
  await search.fill("таймер");
  await search.press("Enter");
  const inspector = page.getByRole("region", { name: "Настройки шага" });
  await expect(inspector.getByLabel("Следующий шаг")).toHaveValue("input");
  await button(inspector, "Закрыть настройки").click();
  await button(page, "Список").click();
  await adding.click();
  await expect(position).toHaveValue("right");
  await search.fill("таймер");
  await search.press("Enter");
  await expect(inspector.getByLabel("Следующий шаг")).toHaveValue("end");
  await button(inspector, "Закрыть настройки").click();
  await expect(page.locator(".step-list li")).toHaveCount(5);
  await expect(page.locator(".step-list")).not.toContainText("Нет пути от старта");
  await button(page, "Обзор").click();
  await expect(page).toHaveURL(/#overview$/);
  const graph = (await (await request.get("/api/v1/processes/" + id)).json()).draftGraph;
  const next = (source) => graph.edges.find((e) => e.source === source)?.target;
  expect(next(next("start"))).toEqual("input");
  expect(next(next("input"))).toEqual("end");
  expect(graph.nodes.filter((n) => n.type === "wait")).toHaveLength(2);
});

test("a missing process link never opens an unrelated editor and an obsolete step never blocks mobile controls", async ({
  page,
  request,
}, info) => {
  const response = await request.post("/api/v1/processes", {
    data: { name: "Доступный процесс " + info.project.name },
  });
  const { id } = await response.json();
  await page.goto("/#processes?processId=unknown");
  await expect(page.getByRole("heading", { name: "Процесс недоступен" })).toBeVisible();
  await expect(page.locator(".process-title-input")).toHaveCount(0);
  await button(page, "К процессам").click();
  await expect(page.getByRole("region", { name: "Библиотека процессов" })).toBeVisible();
  await button(page, "Закрыть панель").click();
  await page.goto("/#processes?processId=" + id + "&nodeId=obsolete");
  await expect(page.locator(".process-title-input")).toHaveValue("Доступный процесс " + info.project.name);
  await expect(page.getByText(/Шаг из ссылки не найден/)).toBeVisible();
  await button(page, "Список").click();
  await button(page, "Вставить шаг после «Старт»").click();
  await expect(page.getByRole("dialog", { name: "Добавление шага" })).toBeVisible();
});

test("agent versions carry into a first dataset and check, with separate confirmation before promotion", async ({
  page,
}, info) => {
  const userErrors = [];
  page.on("pageerror", (error) => userErrors.push(error.message));
  await createIsolatedProject(page, `Оценка ${info.project.name} ${info.repeatEachIndex}`);
  await page.goto("/#agents");
  await page.getByRole("link", { name: "Версии и проверки агента Аналитик" }).click();
  await expect(page).toHaveURL(/#evals\?agentId=analyst$/);
  await expect(page.getByRole("tab", { name: /^Инструкции/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#quality-instruction")).toHaveText("Аналитик");
  await button(page, "Новая версия").click();
  const version = page.getByRole("dialog", { name: "Новая версия · Аналитик" });
  await version
    .getByRole("textbox", { name: "Инструкция", exact: true })
    .fill("Выделяй из отзывов три вывода и приводи подтверждающие цитаты.");
  const create = page.waitForResponse((res) => res.request().method() === "POST" && res.url().endsWith("/versions"));
  await button(version, "Сохранить и проверить").click();
  const saved = await create;
  expect(saved.ok(), await saved.text()).toBe(true);
  const instruction = await saved.json();
  expect(instruction.activeVersion).toBe(1);
  const dataset = page.getByRole("dialog", { name: "Новый набор примеров" });
  await expect(dataset.getByLabel("Название", { exact: true })).toHaveValue("Примеры для «Аналитик»");
  await dataset.getByLabel("Запрос к агенту · пример 1").fill("Кратко опиши идеи отдела.");
  await dataset.getByLabel("Обязательные фразы через запятую").fill("результат");
  await expect(dataset.getByLabel("Запрос к агенту · пример 1")).toHaveValue("Кратко опиши идеи отдела.");
  await expect(dataset.getByLabel("Обязательные фразы через запятую")).toHaveValue("результат");
  const postDataset = nextPost(page, "evals/datasets");
  await button(dataset, "Сохранить и продолжить").click();
  const examples = (await postDataset).request().postDataJSON().examples;
  expect(examples[0]).toMatchObject({ input: "Кратко опиши идеи отдела.", requiredTerms: ["результат"] });
  const check = page.getByRole("dialog", { name: "Новая проверка" });
  await expect(check.getByLabel("Версия инструкции")).toHaveValue(instruction.id + ":2");
  await expect(check.getByRole("combobox", { name: "Агент", exact: true })).toHaveValue("analyst");
  await expect(check.getByLabel("Название", { exact: true })).toHaveValue(/v2$/);
  await check.getByRole("combobox", { name: "Агент", exact: true }).selectOption("collector");
  await expect(check.getByText(/Это сравнение/)).toBeVisible();
  await check.getByRole("combobox", { name: "Агент", exact: true }).selectOption("analyst");
  await expect(check.getByText(/Это сравнение/)).toHaveCount(0);
  const launch = nextPost(page, "evals/experiments");
  await button(check, "Запустить проверку").click();
  const result = await launch;
  expect(result.ok(), await result.text()).toBe(true);
  expect(result.request().postDataJSON()).toMatchObject({
    promptId: instruction.id,
    agentId: "analyst",
    promptVersion: 2,
  });
  const published = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/promote")) published.push(r.postDataJSON());
  });
  const release = button(page.locator(".eval-detail"), "Активировать версию");
  await expect(release).toBeVisible();
  await fits(page, page.locator(".eval-detail"));
  await release.click();
  const confirm = page.getByRole("dialog", { name: "Активировать версию инструкции?" });
  await fits(page, confirm);
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  expect(published).toHaveLength(0);
  await release.click();
  await fits(page, confirm);
  await button(confirm, "Активировать версию").click();
  await expect(page.locator(".registry-versions > .is-active pre")).toContainText("подтверждающие цитаты");
  expect(published).toEqual([{ version: 2, model: null, experimentId: (await result.json()).id }]);
  await page.reload();
  await expect(page.locator(".registry-versions > .is-active pre")).toContainText("подтверждающие цитаты");
  expect(userErrors).toEqual([]);
});

test("a dataset keeps optional fields, generated rule IDs, and the intended example after deletion", async ({
  page,
  request,
}, info) => {
  await page.goto("/#evals");
  await page.getByRole("tab", { name: /^Наборы/ }).click();
  await button(page, "Новый набор примеров").click();
  const form = page.getByRole("dialog", { name: "Новый набор примеров" });
  await expect(form.getByLabel("Запрос к агенту · пример 1")).toBeFocused();
  await expect(form.getByLabel("Название", { exact: true })).toHaveValue(/^Набор примеров /);
  const title = `Состав примеров ${info.project.name} ${info.repeatEachIndex}`;
  await form.getByLabel("Название", { exact: true }).fill(title);
  await form.getByLabel("Запрос к агенту · пример 1").fill("Удаляемый запрос");
  await button(form, "Добавить пример").click();
  await expect(form.getByLabel("Запрос к агенту · пример 2")).toBeFocused();
  await form.getByLabel("Запрос к агенту · пример 2").fill("Что произошло?");
  const example = form.getByRole("article", { name: "Пример 2" });
  await example.getByText(/^Эталон, название/).click();
  await example.getByLabel("Эталонный ответ").fill("Описание события");
  await example.getByLabel("Название примера").fill("Факты");
  await example.getByLabel("Обязательные фразы через запятую").fill("событие, участники");
  await button(form, "Удалить пример 1").click();
  await expect(form.getByLabel("Запрос к агенту · пример 1")).toHaveValue("Что произошло?");
  await button(form, "Описание и критерии").click();
  await form.getByLabel("Описание", { exact: true }).fill("Набор для подготовки сводки");
  await button(form, "Критерий").click();
  await form.getByLabel("Название критерия").fill("Полнота");
  await button(form, "Критерий").click();
  await form.getByLabel("Название критерия").last().fill("Точность");
  await button(form, "Удалить критерий").first().click();
  await button(form, "Критерий").click();
  await form.getByLabel("Название критерия").last().fill("Проверяемость");
  await form.getByRole("button", { name: /^Описание и критерии/ }).click();
  const post = nextPost(page, "evals/datasets");
  await button(form, "Сохранить набор").click();
  const response = await post;
  expect(response.ok(), await response.text()).toBe(true);
  const { id } = await response.json();
  const saved = (await (await request.get("/api/v1/evals")).json()).datasets.find((d) => d.id === id);
  expect(saved.description).toBe("Набор для подготовки сводки");
  const version = saved.versions[0];
  expect(version.examples).toHaveLength(1);
  expect(version.examples[0]).toMatchObject({
    name: "Факты",
    input: "Что произошло?",
    referenceOutput: "Описание события",
    requiredTerms: ["событие", "участники"],
  });
  expect(version.rubric.map((criterion) => criterion.label)).toEqual(["Точность", "Проверяемость"]);
  expect(new Set(version.rubric.map((criterion) => criterion.id)).size).toBe(2);
});

test("task dialog validates the keyboard shortcut and retries without losing the selected agent", async ({ page }) => {
  await page.goto("/#runs");
  await button(page, "Новый запуск").click();
  const form = page.getByRole("dialog", { name: "Новый запуск" });
  const input = form.getByRole("textbox", { name: "Задача и входные данные" });
  await expect(input).toBeFocused();
  await expect(form.getByLabel("Шаги создания запуска")).toHaveCount(0);
  await input.press("Control+Enter");
  await expect(form.getByRole("alert")).toHaveText("Опишите задачу и ожидаемый результат.");
  await input.fill("а".repeat(100_001));
  await expect(form.getByRole("alert")).toHaveText("Сократите задачу до 100 000 символов.");
  await expect(button(form, "Запустить")).toBeDisabled();
  const agent = form.getByLabel("Агент", { exact: true });
  await agent.selectOption("analyst");
  const task = "Запиши три вывода для ежемесячного отчёта.";
  await input.fill(task);
  const payloads = [];
  await page.route("**/api/v1/runs", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    payloads.push(route.request().postDataJSON());
    if (payloads.length === 1) return route.fulfill({ status: 422, json: { error: "Узел занят" } });
    return route.continue();
  });
  await input.press("Meta+Enter");
  await expect(form.getByRole("alert")).toHaveText("Узел занят");
  await expect(input).toHaveValue(task);
  await expect(agent).toHaveValue("analyst");
  await input.press("Control+Enter");
  await expect(form).not.toBeVisible();
  await expect(button(page, "Разрешить продолжение")).toBeVisible();
  expect(payloads).toHaveLength(2);
  expect(payloads[0]).toEqual(payloads[1]);
  expect(payloads[1]).toMatchObject({
    input: task,
    agentIds: ["analyst"],
    approvalRequired: true,
    resultDestination: "history",
  });
  expect(payloads[1].name).not.toContain(task);
});

test("agent templates expose a fitting action, support search and open an installed agent without a duplicate", async ({
  page,
}, info) => {
  await createIsolatedProject(page, `Шаблоны ${info.project.name} ${info.repeatEachIndex}`);
  await page.goto("/#agents");
  await page.getByRole("tab", { name: "Шаблоны агентов" }).click();
  const search = page.getByRole("searchbox", { name: "Найти шаблон агента" });
  const filter = page.getByRole("combobox", { name: "Шаблоны по состоянию или приоритету" });
  const name = "Корпоративный исследователь";
  const agent = page.getByRole("article", { name });
  const install = button(agent, "Настроить и установить");
  await expect(install).toBeInViewport({ ratio: 1 });
  await filter.selectOption("P2");
  await expect(page.locator(".template-row")).toHaveCount(2);
  await search.fill("цитаты сопоставление");
  await button(page, "Сбросить фильтры").click();
  await expect(search).toHaveValue("");
  await search.fill("цитаты сопоставление");
  await expect(page.locator(".template-row")).toHaveCount(1);
  await agent.getByText("Возможности и требования").click();
  await expect(agent).toContainText("Коллекция знаний");
  await fits(page, agent);
  await install.click();
  const form = page.getByRole("dialog", { name: "Установить шаблон" });
  await expect(form.getByLabel("Имя агента")).toHaveValue(name);
  await expect(form.getByLabel("Инструкция агента", { exact: true })).toHaveValue(/Ты — корпоративный исследователь/);
  const agentRequests = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/agents")) agentRequests.push(r.postDataJSON());
  });
  await button(form, "Создать и перейти к задаче").click();
  const run = page.getByRole("dialog", { name: "Новый запуск" });
  await expect(run.getByLabel("Агент", { exact: true }).locator("option:checked")).toHaveText(name);
  await page.keyboard.press("Escape");
  await filter.selectOption("installed");
  await expect(page.locator(".template-row")).toHaveCount(1);
  await expect(install).toHaveCount(0);
  await button(agent, "Запустить").click();
  await expect(run.getByLabel("Агент", { exact: true }).locator("option:checked")).toHaveText(name);
  expect(agentRequests).toHaveLength(1);
});

test("approval filters identify their scope and reset directly to the queue without deciding", async ({
  page, request, isMobile,
}, info) => {
  const name = "Проверка публикации " + info.project.name;
  const created = await newRun(request, name);
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  const status = async () => (await (await request.get("/api/v1/runs/" + id)).json()).status;
  await expect.poll(status).toBe("waiting_approval");
  await page.goto("/#approvals");
  const filters = page.getByRole("region", { name: "Фильтры согласований" });
  const queue = page.locator(".approval-queue");
  const entry = queue.locator(".approval-queue__item").filter({ hasText: name });
  await expect(entry).toHaveCount(1);
  if (isMobile) await button(page, "Фильтры").click();
  await expect(filters.locator("select option:checked")).toHaveText([
    "Любой риск", "Любой тип", "Любой срок", "Ожидают",
  ]);
  await filters.getByRole("searchbox").fill(name);
  await filters.getByRole("combobox", { name: "Тип", exact: true }).selectOption("stage");
  await filters.getByRole("combobox", { name: "Риск", exact: true }).selectOption("standard");
  await expect(entry).toHaveCount(1);
  await filters.getByRole("combobox", { name: "Риск", exact: true }).selectOption("high");
  await expect(queue.getByText("Нет подходящих запросов")).toBeVisible();
  if (isMobile) await button(page, "Скрыть фильтры").click();
  await button(queue, "Сбросить фильтры").click();
  await expect(queue.getByRole("heading", { name: "Очередь согласований" })).toBeFocused();
  await expect(entry).toHaveCount(1);
  await entry.click();
  const detail = page.locator(".approval-detail");
  await expect(detail.locator("h2")).toContainText(name);
  await expect(detail.locator(".approval-explanation")).toContainText("Проверьте, можно ли передать");
  if (!isMobile) {
    for (const [width, height] of [[1024, 840], [1366, 768]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0, 0); });
      await expect(detail.getByText("Что важно учесть")).toBeInViewport({ ratio: 1 });
      await expect(button(detail, "Разрешить продолжение")).toBeInViewport({ ratio: 1 });
    }
  }
  expect(await status()).toBe("waiting_approval");
});
