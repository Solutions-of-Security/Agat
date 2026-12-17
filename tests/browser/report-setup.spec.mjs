import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

async function mockClipboard(page) {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {configurable: true, value: {
    writeText: async text => {
      if (!window.allowCopy) throw new Error("clipboard unavailable");
      window.copied = text;
    },
  }}));
}

test("report setup starts in an empty project and offers a safe example and a manual handoff", async ({page, request}, info) => {
  const id = "setup-" + info.project.name + "-" + info.repeatEachIndex;
  const name = "Тестовый проект " + id;
  expect((await request.post("/api/v1/projects", {data: {id, name}})).ok()).toBeTruthy();
  await mockClipboard(page);
  await page.goto("/#runs");
  await page.getByLabel("Активный проект").selectOption(id);
  const open = page.getByRole("button", {name: "Отчёты", exact: true});
  await open.click();
  const dialog = page.getByRole("dialog", {name: "Отчёты по документам", exact: true});
  await expect(dialog.getByRole("heading", {name: "Документы", exact: true})).toBeVisible();
  await expect(dialog.locator('[aria-current="step"]')).toContainText("Создайте коллекцию");
  const fits = async () => {
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  };
  await fits();
  await page.screenshot({path: info.outputPath("setup.png")});
  await dialog.getByText("Попробовать на учебной таблице", {exact: true}).click();
  await expect(dialog.getByText("Используйте отдельный учебный проект.", {exact: true})).toBeVisible();
  await expect(dialog.getByText(/нельзя сменить модель или набор коллекций/)).toBeVisible();
  await expect(dialog.getByText(/Переключить на v4/)).toBeVisible();
  const download = page.waitForEvent("download");
  await dialog.getByRole("link", {name: "Скачать пример CSV", exact: true}).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("requests.csv");
  expect(createHash("sha256").update(readFileSync(await file.path())).digest("hex"))
    .toBe("2103514f153f878c21412f9572d05d30e954053a777cdad5dee1e5ad31718c38");
  await expect(dialog.getByText(/Ожидается рост на 25/)).toBeVisible();
  await fits();
  await dialog.getByText("Передать вопрос администратору", {exact: true}).click();
  const note = dialog.getByLabel("Описание для администратора");
  expect(await note.inputValue()).not.toContain(id);
  expect(await note.inputValue()).not.toContain(name);
  await dialog.getByRole("button", {name: "Скопировать описание"}).click();
  await expect(note).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Скопируйте выделенный текст вручную.");
  await fits();
  await page.screenshot({path: info.outputPath("handoff.png")});
  expect(await note.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true);
  await page.evaluate(() => { window.allowCopy = true; });
  await dialog.getByRole("button", {name: "Скопировать описание"}).click();
  await expect(dialog.getByRole("status")).toHaveText("Текст скопирован.");
  expect(await page.evaluate(() => window.copied)).toBe(await note.inputValue());
  await dialog.getByRole("link", {name: "Открыть знания"}).click();
  await expect(page).toHaveURL(/#knowledge$/);
  await expect(page.getByRole("button", {name: "Коллекция", exact: true})).toBeVisible();
  await page.goto("/#runs");
  await open.click();
  await dialog.getByRole("link", {name: "Выбрать пакет"}).click();
  await expect(page).toHaveURL(/#processes\?packId=internal-report$/);
  const installer = page.getByRole("dialog", {name: "Новый процесс"});
  await installer.getByLabel("Версия пакета").selectOption("4");
  await expect(installer.getByText(/После установки v4 модель и набор коллекций этой версии изменить нельзя/)).toBeVisible();
  await installer.getByText("Передать вопрос администратору").click();
  const settings = installer.getByLabel("Описание для администратора");
  await expect(settings).toHaveValue(/от 1 до 20/);
  await expect(settings).not.toHaveValue(/имя локальной модели/);
  await installer.getByLabel("Локальная модель автора отчёта").clear();
  await expect(settings).toHaveValue(/имя локальной модели/);
  await expect(settings).toHaveValue(/от 1 до 20/);
  await installer.getByRole("button", {name: "Закрыть", exact: true}).click();
  await expect(page).toHaveURL(/#processes$/);
  await page.reload();
  await expect(page.getByRole("heading", {name: "Процессы", level: 1})).toBeVisible();
  await expect(installer).toHaveCount(0);
  for (const path of ["#/processes", "#processes/"]) {
    await page.goto("/" + path + "?packId=internal-report&tab=readiness");
    await expect(installer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(installer).toHaveCount(0);
    expect(new URL(page.url()).hash).toBe(path + "?tab=readiness");
  }
});

test("installed reports hand off the current preflight without copying diagnostics or losing the draft", async ({page, request}, info) => {
  const id = "help-" + info.project.name + "-" + info.repeatEachIndex;
  expect((await request.post("/api/v1/projects", {data: {id, name: id}})).ok()).toBeTruthy();
  const headers = {"x-agat-project-id": id};
  const catalog = await (await request.get("/api/v1/process-packs", {headers})).json();
  const pack = catalog.releases.find(item => item.version === 4);
  const collection = await (await request.post("/api/v1/knowledge/collections", {headers,
    data: {name: "Private fixture", embeddingModel: "embeddinggemma"}})).json();
  const install = await request.post("/api/v1/process-packs/internal-report/install", {headers,
    data: {version: 4, model: "qwen3:8b", manifestSha256: pack.manifestSha256, knowledgeCollectionIds: [collection.id]}});
  expect(install.ok()).toBeTruthy();
  const installed = await install.json();
  expect(installed.preflight.blockers.some(b => b.category === "knowledge")).toBe(true);
  await mockClipboard(page);
  await page.goto("/#runs");
  await page.getByLabel("Активный проект").selectOption(id);
  await page.getByRole("button", {name: "Отчёты", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Отчёты по документам"});
  const panel = dialog.getByRole("region", {name: "Готовность сценария"});
  const question = dialog.getByLabel("Вопрос для отчёта");
  await expect(panel.getByText(/Private fixture.*нет индексированных/)).toBeVisible();
  await question.fill("Private question");
  const recovery = panel.getByRole("link", {name: "Добавить документы"});
  await expect(recovery).toHaveAttribute("href", "#knowledge?collectionId=" + encodeURIComponent(collection.id));
  const confirmation = page.getByRole("dialog", {name: "Перейти без сохранения задания?"});
  await recovery.click();
  await expect(confirmation).toContainText("Введённые поля не сохранятся.");
  await confirmation.getByRole("button", {name: "Остаться в форме"}).click();
  await expect(confirmation).not.toBeVisible();
  await expect(question).toHaveValue("Private question");
  await expect(page).toHaveURL(/#runs$/);
  const help = panel.getByText("Передать вопрос администратору", {exact: true});
  const note = panel.getByLabel("Описание для администратора");
  const copy = panel.getByRole("button", {name: "Скопировать описание"});
  const refresh = panel.getByRole("button", {name: "Проверить снова"});
  await help.click();
  await expect(note).toHaveValue(/доступность выбранных коллекций/);
  await expect(note).toHaveValue(/Можно поставить отчёт в очередь/);
  for (const token of [collection.id, id, "Private", "qwen3", "http", "#knowledge"]) expect(await note.inputValue()).not.toContain(token);
  await copy.click();
  await expect(note).toBeFocused();
  expect(await note.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true);
  await page.evaluate(() => { window.allowCopy = true; });
  await copy.click();
  await expect(panel.getByText("Текст скопирован.")).toBeVisible();
  expect(await page.evaluate(() => window.copied)).toBe(await note.inputValue());
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await note.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("help.png")});

  // Delay the next check and fail it. No stale explanation or copied status
  // should be shown while waiting, or after a later healthy response.
  const preflight = "**/api/v1/process-packs/internal-report/preflight";
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  await page.route(preflight, async route => {
    await gate;
    await route.fulfill({status: 503, json: {error: "Private error", message: "Private error"}});
  }, {times: 1});
  try {
    await refresh.click();
    await expect(panel.getByText("Проверяем сценарий…")).toBeVisible();
    await expect(help).toHaveCount(0);
    await expect(question).toBeDisabled();
  } finally { unblock(); }
  await expect(panel.getByRole("alert")).toBeVisible();
  await help.click();
  await expect(note).toHaveValue(/Не удалось подтвердить готовность/);
  await expect(note).not.toHaveValue(/выбранных коллекций|Private|503|http/);
  await expect(panel.getByText("Текст скопирован.")).toHaveCount(0);
  await copy.click();
  await expect.poll(() => page.evaluate(() => window.copied)).toBe(await note.inputValue());
  await page.route(preflight, async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.preflight, {runnableNow: true, queueable: true, blockers: []});
    await route.fulfill({response, json});
  }, {times: 1});
  await refresh.click();
  await expect(panel.getByText("Блокирующих причин сейчас нет.")).toBeVisible();
  await expect(help).toHaveCount(0);
  await expect(question).toBeEnabled();
  await expect(question).toHaveValue("Private question");
  await refresh.click();
  await recovery.click();
  await confirmation.getByRole("button", {name: "Перейти без сохранения"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#knowledge\?collectionId=/);

  await page.goto("/#processes?packId=internal-report");
  const installer = page.getByRole("dialog", {name: "Новый процесс"});
  const task = installer.getByLabel("Вопрос для отчёта");
  await task.fill("Draft in the installer");
  await installer.getByText(/История установок/).click();
  const history = installer.getByRole("link", {name: /Версия процесса v/});
  const open = installer.getByRole("link", {name: "Открыть процесс"});
  for (const link of [history, open]) {
    await link.click();
    await confirmation.getByRole("button", {name: "Остаться в форме"}).click();
    await expect(task).toHaveValue("Draft in the installer");
  }
  await history.click();
  await confirmation.getByRole("button", {name: "Перейти без сохранения"}).click();
  await expect(installer).toHaveCount(0);
  await expect(page).toHaveURL(/#processes\?processId=.+&tab=versions/);
});
