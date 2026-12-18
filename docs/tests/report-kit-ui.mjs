// The browser is the sole writer of fixture users, data and report tasks.
// The synthetic accounts below never access an existing installation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { reportDocxText } from "./report-kit-docx.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { expect } from "@playwright/test";
import { kitRuntime } from "./report-kit-runtime.mjs";

const fromV1 = process.argv[3] === "--from-v1";
const changeExample = process.argv[3] === "--change-example";
const recoverEmpty = process.argv[3] === "--recover-empty";
const rework = process.argv[3] === "--rework";
const privateMarker = "QA-R17";
const privateReason = `Перепроверьте формулу и адреса ячеек. Служебная отметка ${privateMarker}.`;
const correctionInstruction = "Явно укажи формулу изменения и проверь адреса ячеек.";
const fillExample = rework || recoverEmpty || changeExample || process.argv[3] === "--fill-example";
const fromRuns = fromV1 || fillExample || process.argv[3] === "--from-runs";
const project = "fixture-report", title = "Учебный отдел", collection = "Учебные заявки";
const model = "qwen3:8b", embedding = "embeddinggemma";
const csv = "Отдел,Месяц,Заявки\nБухгалтерия,Январь,8\nПродажи,Январь,72\nИтого,Январь,80\n"
  + "Бухгалтерия,Февраль,10\nПродажи,Февраль,50\nИтого,Февраль,60\n";
const button = (root, name) => root.getByRole("button", {name, exact: true});
const field = (root, name) => root.getByLabel(name, {exact: true});
const region = (root, name) => root.getByRole("region", {name, exact: true});
const hash = value => createHash("sha256").update(value).digest("hex");
const started = performance.now();
const links = {};
let interrupted = false;
const times = {};
let phase = "initial";
let stoppedDraft;
function mark(step) {
  assert.ok(!interrupted, "Interrupted");
  phase = step;
  times[step] = Math.round(performance.now() - started);
  console.log(JSON.stringify({step, elapsedMs: times[step]}));
}

async function login(page, base, key, id) {
  await page.goto(base);
  await field(page, "Персональный ключ").fill(key);
  await button(page, "Войти").click();
  await expect(field(page, "Активный проект")).toHaveValue(id, {timeout: 15000});
}

async function grant(owner) {
  await field(owner, "Создать проект").click();
  const form = owner.getByRole("dialog", {name: "Новый проект"});
  await field(form, "Название").fill(title);
  await field(form, "ID проекта").fill(project);
  await button(form, "Создать").click();
  await expect(field(owner, "Активный проект")).toHaveValue(project);
  await expect(field(owner, "Активный проект").locator("option")).toHaveCount(2);
  await field(owner, "Открыть меню профиля").click();
  await button(owner, "Пользователи и доступ").click();
  const access = owner.getByRole("dialog", {name: "Пользователи и доступ"});
  await field(access, "Имя субъекта").fill("fixture-operator");
  await access.getByRole("combobox", {name: "Роль", exact: true}).selectOption("operator");
  await access.getByRole("listbox", {name: "Проекты субъекта", exact: true}).selectOption([project]);
  await button(access, "Создать субъекта").click();
  await expect(access.getByRole("combobox", {name: "Выбранный субъект", exact: true}).locator("option:checked")).toHaveText("fixture-operator");
  await field(access, "Название ключа").fill("Учебный вход");
  await button(access, "Выдать ключ").click();
  const token = await field(access, "Новый индивидуальный ключ").inputValue();
  assert.ok(token.startsWith("agat_personal_"));
  await button(access, "Скрыть ключ").click();
  await expect(field(access, "Новый индивидуальный ключ")).toHaveCount(0);
  await field(access, "Закрыть управление доступом").click();
  return token;
}

async function setup(page) {
  await button(page.getByRole("navigation", {name: "Основная навигация"}), "Запуски").click();
  await button(page, "Отчёты").click();
  const dialog = page.getByRole("dialog", {name: "Отчёты по документам", exact: true});
  await expect(dialog).toBeVisible();
  return dialog;
}

async function sample(owner, operator) {
  mark("handoff");
  const help = await setup(operator);
  await expect(help.getByRole("link")).toHaveCount(0);
  await expect(help.getByText("Попробовать на учебной таблице")).toHaveCount(0);
  await help.getByText("Передать вопрос администратору", {exact: true}).click();
  const message = field(help, "Описание для администратора");
  await expect(message).toHaveValue(/нет прав на настройку пакета/);
  for (const word of [project, title, "fixture-operator", "agat_personal_"]) {
    assert.equal((await message.inputValue()).includes(word), false);
  }
  await message.focus();
  mark("sample");
  const dialog = await setup(owner);
  await expect(dialog.locator('[aria-current="step"]')).toContainText("Создайте коллекцию");
  await dialog.getByText("Попробовать на учебной таблице", {exact: true}).click();
  await expect(dialog.getByText("Используйте отдельный учебный проект.", {exact: true})).toBeVisible();
  const [file] = await Promise.all([
    owner.waitForEvent("download"),
    dialog.getByRole("link", {name: "Скачать пример CSV", exact: true}).click(),
  ]);
  assert.equal(file.suggestedFilename(), "requests.csv");
  const input = readFileSync(await file.path());
  assert.ok(input.equals(Buffer.from(csv)));
  await dialog.getByRole("link", {name: "Открыть знания"}).click();
  return input;
}

async function prepare(owner, runtime, operator) {
  const input = fromRuns ? await sample(owner, operator) : Buffer.from(csv);
  mark("collection");
  if (!fromRuns) await owner.goto(runtime.origin + "/#knowledge");
  await button(owner, "Коллекция").click();
  const form = owner.locator("form.knowledge-form").filter({hasText: "Новая коллекция"});
  await field(form, "Название").fill(collection);
  await form.getByText("Настройки поиска", {exact: true}).click();
  await field(form, "Embedding-модель").fill(embedding);
  await button(form, "Создать коллекцию").click();
  if (!recoverEmpty) await uploadSource(owner, input);
  else await expect(owner.getByRole("heading", {name: collection})).toBeVisible();
  if (recoverEmpty) {
    const guide = await setup(owner);
    await guide.getByRole("link", {name: "Выбрать пакет"}).click();
  } else if (fromRuns) {
    mark("index");
    await owner.reload();
    const guide = await setup(owner);
    await expect(guide.locator('[aria-current="step"]')).toContainText("Пакет", {timeout: 45000});
    const note = field(operator, "Описание для администратора");
    await expect(note).toHaveValue(/Есть проиндексированная коллекция/, {timeout: 45000});
    await expect(note).toBeFocused();
    assert.equal((await note.inputValue()).includes(collection), false);
    await guide.getByRole("link", {name: "Выбрать пакет"}).click();
  } else {
    mark("install");
    await owner.goto(runtime.origin + "/#processes?packId=internal-report");
  }
  const dialog = owner.getByRole("dialog", {name: "Новый процесс"});
  if (fromV1) {
    mark("legacy");
    await field(dialog, "Версия пакета").selectOption("1");
    await button(dialog, "Установить пакет").click();
    await expect(dialog.getByText(/Активная версия пакета: v1/)).toBeVisible();
    await button(dialog, "Закрыть").click();
    await owner.reload();
    const guide = await setup(owner);
    await expect(guide.getByText(/Если активна учебная v1/)).toBeVisible();
    await guide.getByRole("link", {name: "Выбрать пакет"}).click();
    await expect(field(dialog, "Версия пакета")).toHaveValue("1");
  }
  await field(dialog, "Версия пакета").selectOption("4");
  if (fromRuns) await expect(dialog.getByText(/После установки v4 модель и набор коллекций/)).toBeVisible();
  await dialog.getByRole("checkbox", {name: new RegExp(collection)}).check();
  await field(dialog, "Локальная модель автора отчёта").fill(model);
  if (fromRuns) {
    await expect(button(dialog, "Установить пакет")).toBeEnabled();
    mark("install");
  }
  await button(dialog, "Установить пакет").click();
  if (fromRuns) {
    await expect(dialog.getByText(/Пакет установлен в текущем проекте/)).toBeVisible();
    mark("installed");
    if (fromV1) {
      await expect(dialog.getByText(/Активная версия пакета: v1/)).toBeVisible();
      await expect(field(operator, "Описание для администратора")).toBeVisible();
      await expect(button(dialog, "Переключить на v4")).toBeEnabled({timeout: 30000});
      mark("activate");
      await button(dialog, "Переключить на v4").click();
    }
  }
  await expect(dialog.getByText(/Активная версия пакета: v4/)).toBeVisible();
  if (fromRuns) mark("active");
  if (recoverEmpty) {
    assert.equal(runtime.observe(project, "health").ready, false);
    await expect(dialog.getByText("Передать вопрос администратору", {exact: true})).toBeVisible();
    await closeInstaller(dialog, operator);
    await recoverSources(owner, operator, runtime, input);
  }
  await expect.poll(() => runtime.observe(project, "health").ready, {timeout: 60000, intervals: [500, 1000, 2000]}).toBe(true);
  const health = runtime.observe(project, "health");
  assert.equal(health.ready, true);
  assert.ok(/^[0-9a-f]{64}$/.test(health.activeSha256));
  assert.equal(runtime.observe("default", "health").ready, false);
  if (fromRuns && !recoverEmpty) await closeInstaller(dialog, operator);
  return health.activeSha256;
}

async function closeInstaller(dialog, operator) {
  await button(dialog, "Закрыть").click();
  await expect(operator.getByRole("dialog", {name: "Отчёты по документам"})).toHaveCount(0, {timeout: 45000});
}

async function uploadSource(owner, input) {
  const card = owner.locator("article.knowledge-collection").filter({has: owner.getByRole("heading", {name: collection})});
  await button(card, "Документ").click();
  const upload = card.locator("form.knowledge-ingest");
  await upload.locator('input[type="file"]').setInputFiles({name: "requests.csv", mimeType: "text/csv", buffer: input});
  await button(upload, "Загрузить и разобрать").click();
  const preview = region(owner, "Предпросмотр документа");
  await expect(preview).toContainText('"CSV"!C5 [text] = "10"');
}

const fields = [
  ["Вопрос для отчёта", "Как изменилось число заявок в бухгалтерии с января по февраль?"],
  ["Столбец группы", "Отдел"], ["Группа", "Бухгалтерия"], ["Столбец периода", "Месяц"],
  ["Столбец показателя", "Заявки"], ["Первый период", "Январь"], ["Второй период", "Февраль"],
  ["Требования к отчёту", "Рассчитай изменение в процентах только для бухгалтерии.\nУкажи источники и пределы выводов"],
];

async function recoverSources(owner, operator, runtime, input) {
  mark("blocked");
  await button(operator, "Отчёты").click();
  const panel = region(operator, "Готовность сценария");
  await expect(panel.getByText(/нет индексированных документов/)).toBeVisible();
  const help = panel.getByText("Передать вопрос администратору", {exact: true});
  await help.click();
  const message = field(panel, "Описание для администратора");
  await expect(message).toHaveValue(/доступность выбранных коллекций/);
  await expect(message).toHaveValue(/Можно поставить отчёт в очередь/);
  for (const word of [project, title, collection, model, embedding, "fixture-operator", "agat_personal_", "#", "http"]) {
    assert.equal((await message.inputValue()).includes(word), false);
  }
  await expect(button(panel, "Скопировать ссылку администратору")).toHaveCount(0);
  const form = region(operator, "Задание для отчёта");
  await expect(panel.getByRole("link", {name: "Добавить документы"})).toHaveCount(0);
  for (const [label, value] of fields) await field(form, label).fill(value);
  await form.getByRole("combobox", {name: "Операция", exact: true}).selectOption("percent_change");
  await expect(button(form, "Запустить отчёт")).toBeDisabled();
  const mode = form.getByRole("combobox", {name: "Режим запуска отчёта", exact: true});
  await mode.selectOption("queue");
  await expect(button(form, "Поставить отчёт в очередь")).toBeEnabled();
  await mode.selectOption("now");
  await expect(button(form, "Запустить отчёт")).toBeDisabled();
  await expect(button(form, "Заполнить пример")).toHaveCount(0);
  await owner.goto(runtime.origin + "/#knowledge");
  mark("uploadAfterInstall");
  await uploadSource(owner, input);
  mark("index");
  await expect.poll(() => runtime.observe(project, "health").ready, {timeout: 60000, intervals: [500, 1000, 2000]}).toBe(true);
  await expect(region(operator, "Источники отчёта")).toContainText("Готово 1 из 1", {timeout: 30000});
  await button(panel, "Проверить снова").click();
  await expect(panel.getByText("Блокирующих причин сейчас нет.")).toBeVisible();
  await expect(help).toHaveCount(0);
  for (const [label, value] of fields) await expect(field(form, label)).toHaveValue(value);
  await expect(button(form, "Запустить отчёт")).toBeEnabled();
  await expect(button(form, "Заполнить пример")).toHaveCount(0);
  for (const [label] of fields) await field(form, label).clear();
  await expect(button(form, "Заполнить пример")).toBeEnabled();
  mark("recovered");
}

// Only the synthetic second document in this disposable profile is removed.
// The operator keeps the original form open while the owner changes the collection.
async function addControl(owner, runtime, name) {
  await owner.goto(runtime.origin + "/#knowledge");
  const card = owner.locator("article.knowledge-collection").filter({has: owner.getByRole("heading", {name: collection})});
  await button(card, "Документ").click();
  const upload = card.locator("form.knowledge-ingest");
  await upload.locator('input[type="file"]').setInputFiles({
    name, mimeType: "text/csv", buffer: Buffer.from(csv.replace(",10\n", ",11\n")),
  });
  await button(upload, "Загрузить и разобрать").click();
  const doc = card.locator(".knowledge-document").filter({has: owner.getByRole("link", {name, exact: true})});
  await expect(doc.locator(".knowledge-document__status")).toHaveText("Готов", {timeout: 45000});
  return async () => {
    await button(doc, "Удалить документ " + name).click();
    const confirm = owner.getByRole("dialog", {name: "Удалить документ?"});
    await expect(confirm).toContainText(name);
    await button(confirm, "Удалить документ").click();
    await expect(doc).toHaveCount(0);
  };
}

async function requestReport(page, runtime, intent, owner) {
  const repeat = intent !== "initial";
  const correcting = intent === "rework";
  mark(repeat ? intent : "request");
  if (repeat) await button(page, correcting ? "Подготовить исправление" : "Следующий отчёт").click();
  else if (!recoverEmpty) {
    if (!fromRuns) await page.goto(runtime.origin + "/#runs");
    await button(page, "Отчёты").click();
  }
  const form = region(page, "Задание для отчёта");
  let selectedSource;
  if (!repeat) {
    const sources = region(page, "Источники отчёта");
    await expect(sources).toContainText("Готово 1 из 1", {timeout: 30000});
    const toggle = sources.getByText(collection, {exact: true});
    await toggle.click();
    const link = sources.getByRole("link", {name: "requests.csv", exact: true});
    await expect(link).toBeVisible();
    await expect(sources.getByText("Готов", {exact: true})).toBeVisible();
    const href = await link.getAttribute("href");
    assert.ok(href.startsWith("#knowledge?"));
    selectedSource = new URLSearchParams(href.slice(11));
    assert.equal(selectedSource.get("projectId"), project);
    assert.ok(selectedSource.get("documentId"));
    assert.match(selectedSource.get("sha256"), /^[a-f0-9]{64}$/);
    await toggle.click();
    mark("sourceSelected");
  }
  const operation = form.getByRole("combobox", {name: "Операция", exact: true});
  const fill = button(form, "Заполнить пример");
  if (fillExample && !repeat) {
    const refresh = button(region(page, "Готовность сценария"), "Проверить снова");
    const warning = form.getByText(/Учебная таблица изменилась или недоступна/);
    await expect(fill).toBeEnabled();
    if (changeExample) {
      mark("changeBeforeFill");
      const undo = await addControl(owner, runtime, "before-fill.csv");
      await fill.click();
      await expect(warning).toBeVisible();
      await expect(field(form, "Вопрос для отчёта")).toHaveValue("");
      await undo();
      await refresh.click();
      await expect(fill).toBeEnabled();
    }
    mark("example");
    await fill.click();
    await expect(field(form, "Вопрос для отчёта")).toBeFocused();
    for (const [label, value] of fields) await expect(field(form, label)).toHaveValue(value);
    await expect(operation).toHaveValue("percent_change");
    await expect(fill).toHaveCount(0);
    if (changeExample) {
      mark("changeBeforeSubmit");
      const undo = await addControl(owner, runtime, "before-submit.csv");
      const launch = button(form, "Запустить отчёт");
      const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === "POST"
        && new URL(r.url()).pathname.endsWith("/report-tasks")), launch.click()]);
      assert.equal(response.status(), 409);
      assert.equal((await response.json()).code, "report_example_changed");
      await expect(warning).toBeVisible();
      await expect(launch).toBeDisabled();
      for (const [label, value] of fields) await expect(field(form, label)).toHaveValue(value);
      await undo();
      await refresh.click();
      await expect(launch).toBeEnabled({timeout: 30000});
      await expect(warning).toHaveCount(0);
    }
  } else {
    if (fillExample) await expect(fill).toHaveCount(0);
    for (const [label, value] of fields) {
      const input = field(form, label);
      if (correcting) await expect(input).toHaveValue("");
      await input.fill(correcting && label === "Требования к отчёту" ? value + "\n" + correctionInstruction : value);
    }
    await operation.selectOption("percent_change");
  }
  assert.equal(await field(form, "Лист").inputValue(), "CSV");
  const previous = page.url();
  await button(form, correcting ? "Запустить исправление" : "Запустить отчёт").click();
  await page.waitForURL(url => url.href !== previous && url.hash.startsWith("#runs/"));
  const run = new URL(page.url()).hash.split("/")[1];
  assert.match(run, /^[0-9a-f-]{36}$/);
  mark(correcting ? "reworkGeneration" : repeat ? "secondGeneration" : "generation");
  const deadline = Date.now() + 300000;
  let result;
  do {
    result = runtime.observe(project, "status", run);
    if (["failed", "cancelled", "waiting_approval", "completed"].includes(result.status)) break;
    await delay(1800);
  } while (Date.now() < deadline);
  if (result.status !== "waiting_approval") stoppedDraft = await runtime.stoppedDraft(project, run, result.status);
  assert.equal(result.status, "waiting_approval");
  assert.ok(result.approvalId && !result.artifactId);
  const draft = region(page, "Черновик отчёта");
  const comparison = region(draft, "Параметры сравнения");
  await expect(comparison.locator("code")).toHaveText(["C2", "C5"], {timeout: 20000});
  await expect(comparison.locator("tbody strong")).toHaveText(["8", "10"]);
  await expect(draft.getByText("(10 − 8) / |8| × 100 = 25 %", {exact: true})).toBeVisible();
  await expect(draft.locator("a[href^='#knowledge?']").first()).toBeVisible();
  links[run] = await draft.locator("a[href^='#knowledge?']").evaluateAll(nodes => nodes.map(a => a.getAttribute("href")));
  if (selectedSource) {
    assert.ok(links[run].length > 0);
    for (const href of links[run]) {
      const citation = new URLSearchParams(href.slice(11));
      for (const key of ["projectId", "documentId", "sha256"]) assert.equal(citation.get(key), selectedSource.get(key));
    }
    mark("sourceMatched");
  }
  mark(correcting ? "reworkDraft" : repeat ? "secondDraft" : "draft");
  return run;
}

async function exportText(bytes, format) {
  if (format === "docx") return reportDocxText(bytes);
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  const {getDocument} = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({data: Uint8Array.from(bytes), disableFontFace: true, useSystemFonts: false, stopAtErrors: true, verbosity: 0});
  try {
    const pdf = await task.promise;
    const text = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const data = await (await pdf.getPage(i)).getTextContent();
      text.push(data.items.map(item => "str" in item ? item.str : "").join(""));
    }
    return text.join("\n");
  } finally { await task.destroy(); }
}

async function confirmFixture(page, runtime, run, intent) {
  const correcting = intent === "rework";
  const requestChanges = rework && !correcting;
  // Synthetic decisions are made only after matching the fixture's
  // expected operands, source addresses and operation in the UI.
  mark(correcting ? "allowReworkSave" : "allowSave");
  await button(page, "Разрешить продолжение").click();
  await expect.poll(() => runtime.observe(project, "status", run).status, {timeout: 45000}).toBe("completed");
  const result = page.locator("#run-result");
  await button(result, "Форматированный").click({timeout: 30000});
  await expect(result.locator(".report-markdown table").first()).toBeVisible();
  const source = runtime.observe(project, "status", run);
  assert.ok(source.artifactId && source.revision === 0 && !source.decisionId);
  mark(correcting ? "reworkDownloads" : "downloads");
  const downloads = await downloadFiles(page, result, source);
  mark(correcting ? "acceptCorrection" : "decision");
  const review = region(page, "Решение о результате");
  await button(review, requestChanges ? "Нужны исправления" : "Принять отчёт").click();
  const form = review.getByRole("form", {name: requestChanges ? "Запрос исправлений" : "Принять отчёт", exact: true});
  if (requestChanges) {
    await expect(button(form, "Сохранить решение")).toBeDisabled();
    await field(form, "Комментарий (обязательно)").fill(privateReason);
  } else {
    await field(form, "Комментарий (необязательно)").fill("Автоматическая проверка на учебных данных.");
  }
  await button(form, "Сохранить решение").click();
  await expect(review.locator(requestChanges ? '[data-decision="rework_requested"]' : '[data-decision="accepted"]')).toBeVisible();
  const saved = runtime.observe(project, "status", run);
  assert.equal(saved.artifactId, source.artifactId);
  assert.equal(saved.sha256, source.sha256);
  assert.equal(saved.revision, 1);
  assert.ok(saved.decisionId);
  return {saved, downloads};
}

async function downloadFiles(page, result, source) {
  const office = result.getByRole("group", {name: "Экспорт сохранённого отчёта"});
  const [markdown] = await Promise.all([
    page.waitForEvent("download", {timeout: 30000}), button(office, "Скачать Markdown").click(),
  ]);
  const content = readFileSync(await markdown.path());
  assert.equal(markdown.suggestedFilename(), "internal-report.md");
  assert.equal(hash(content), source.sha256);
  const downloads = {md: hash(content)};
  for (const format of ["docx", "pdf"]) {
    const [file] = await Promise.all([
      page.waitForEvent("download", {timeout: 45000}), button(office, "Скачать " + format.toUpperCase()).click(),
    ]);
    assert.equal(file.suggestedFilename(), "internal-report." + format);
    const bytes = readFileSync(await file.path());
    downloads[format] = hash(bytes);
    const rendered = (await exportText(bytes, format)).replace(/\s/g, "");
    for (const term of ["Бухгалтерия", "Январь—C2=8", "Февраль—C5=10", "(10−8)/abs(8)×100,%25[K", source.sha256, source.artifactId]) {
      assert.ok(rendered.includes(term), "Invalid " + format + " evidence");
    }
  }
  return downloads;
}

async function verifyReworkTask(page, saved, downloads) {
  mark("reopenTask");
  const review = region(page, "Решение о результате");
  await expect(review.locator('[data-decision="rework_requested"]')).toBeVisible();
  await button(review, "Открыть задачу").click();
  const task = page.getByRole("dialog", {name: "Задача исправления", exact: true});
  await expect(task).toContainText("Требуется ручное исправление");
  await expect(task).toContainText(privateReason);
  const [file] = await Promise.all([
    page.waitForEvent("download", {timeout: 30000}), button(task, "Скачать исходный отчёт").click(),
  ]);
  assert.equal(file.suggestedFilename(), "internal-report.md");
  assert.equal(hash(readFileSync(await file.path())), saved.sha256);
  await page.keyboard.press("Escape");
  await expect(task).toBeHidden();
  assert.deepEqual(await downloadFiles(page, page.locator("#run-result"), saved), downloads);
}

async function revoke(owner, operator, key) {
  mark("revoke");
  await field(owner, "Открыть меню профиля").click();
  await button(owner, "Пользователи и доступ").click();
  const access = owner.getByRole("dialog", {name: "Пользователи и доступ"});
  await access.getByRole("combobox", {name: "Выбранный субъект", exact: true}).selectOption({label: "fixture-operator"});
  const entry = access.getByRole("listitem").filter({hasText: "Учебный вход"});
  await button(entry, "Отозвать ключ").click();
  await expect(entry).toContainText("отозван");
  await operator.reload();
  await expect(operator.getByRole("heading", {name: "Вход в Агат"})).toBeVisible();
  await field(operator, "Персональный ключ").fill(key);
  await button(operator, "Войти").click();
  await expect(operator.getByRole("alert")).toContainText("недействительны");
  await expect(field(operator, "Персональный ключ")).toHaveValue("");
}

async function main() {
  assert.equal(process.argv.length, fromRuns ? 4 : 3);
  const runtime = await kitRuntime(process.argv[2]);
  let browser, summary;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const stopOnSignal = () => {
    interrupted = true;
    void browser?.close().catch(() => {});
    void runtime.close().catch(() => {});
  };
  for (const name of signals) process.on(name, stopOnSignal);
  try {
    mark("preflight");
    const platform = runtime.diagnostics();
    mark("setup");
    await runtime.start(true);
    mark("login");
    browser = await chromium.launch({headless: true, executablePath: process.env.AGAT_BROWSER_PATH,
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, args: ["--no-proxy-server"]});
    assert.ok(!interrupted);
    const errors = [];
    const page = async () => {
      const context = await browser.newContext({viewport: {width: 1440, height: 1000}, acceptDownloads: true, serviceWorkers: "block"});
      context.setDefaultTimeout(15000);
      context.on("weberror", () => errors.push("page_error"));
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin === runtime.origin) return route.continue();
        errors.push("external");
        return route.abort();
      });
      return context.newPage();
    };
    const owner = await page();
    await login(owner, runtime.origin, runtime.ownerKey(), "default");
    mark("grant");
    const token = await grant(owner);
    mark("operator");
    const operator = await page();
    await login(operator, runtime.origin, token, project);
    await expect(field(operator, "Активный проект").locator("option")).toHaveText([title]);
    const pack = await prepare(owner, runtime, operator);
    if (!fromRuns) await operator.reload();
    const first = await requestReport(operator, runtime, "initial", owner);
    const {saved, downloads} = await confirmFixture(operator, runtime, first, "initial");
    mark("restart");
    await runtime.stop();
    await runtime.start();
    await operator.reload();
    await owner.goto(runtime.origin + "/#runs");
    await owner.reload();
    await expect(field(operator, "Активный проект")).toHaveValue(project);
    assert.deepEqual(runtime.observe(project, "status", first), saved);
    let correction;
    if (rework) {
      await verifyReworkTask(operator, saved, downloads);
      const run = await requestReport(operator, runtime, "rework");
      assert.notEqual(run, first);
      correction = {run, privateMarker, privateReason, correctionInstruction, ...await confirmFixture(operator, runtime, run, "rework")};
      assert.notEqual(correction.saved.artifactId, saved.artifactId);
      assert.notEqual(correction.saved.decisionId, saved.decisionId);
      assert.deepEqual(runtime.observe(project, "status", first), saved);
      mark("verifyOriginalAfterCorrection");
      await operator.goto(runtime.origin + "/#runs/" + first);
      const review = region(operator, "Решение о результате");
      await expect(review.locator('[data-decision="rework_requested"]')).toBeVisible();
      assert.deepEqual(await downloadFiles(operator, operator.locator("#run-result"), saved), downloads);
      await operator.goto(runtime.origin + "/#runs/" + run);
      await expect(review.locator('[data-decision="accepted"]')).toBeVisible();
      assert.deepEqual(await downloadFiles(operator, operator.locator("#run-result"), correction.saved), correction.downloads);
    }
    const next = await requestReport(operator, runtime, "repeat");
    assert.notEqual(next, correction?.run);
    assert.notEqual(next, first);
    await revoke(owner, operator, token);
    assert.deepEqual(runtime.observe(project, "status", first), saved);
    if (correction) assert.deepEqual(runtime.observe(project, "status", correction.run), correction.saved);
    const afterRevoke = runtime.observe(project, "status", next);
    assert.equal(afterRevoke.status, "cancelled");
    assert.ok(!afterRevoke.artifactId);
    await field(owner.getByRole("dialog", {name: "Пользователи и доступ"}), "Закрыть управление доступом").click();
    await expect(field(owner, "Активный проект")).toHaveValue(project);
    await owner.goto(runtime.origin + "/#runs/" + next);
    const stopped = owner.locator("#active-run .run-summary");
    await expect(stopped).toContainText("Полномочия на выполнение этого запуска больше не действуют");
    await expect(stopped).toContainText("Обратитесь к администратору проекта");
    await expect(stopped).not.toContainText("новый запуск от вашего имени");
    await expect(button(stopped, "Повторить")).toBeDisabled();
    await expect(stopped).toContainText("Повтор процесса из карточки запуска недоступен.");
    for (const tab of [operator, owner]) {
      assert.equal(await tab.evaluate(() => /agat_personal_/.test(JSON.stringify([localStorage, sessionStorage]))), false);
    }
    mark("metrics");
    const {scope, attempts, tasks, tasksWithRework, accepted, reviewed, cancelledAttempts} = runtime.observe(project, "metrics");
    assert.equal(scope, "report_tasks_only");
    assert.deepEqual({attempts, tasks, tasksWithRework, accepted, reviewed, cancelledAttempts}, {
      attempts: rework ? 3 : 2, tasks: 2, tasksWithRework: rework ? 1 : 0, accepted: 1, reviewed: 1, cancelledAttempts: 1,
    });
    mark("stored");
    await runtime.stop();
    const usage = runtime.verifyStored({project, first, next, saved, downloads, correction, pack, links, csvSha256: hash(csv), model, embedding});
    assert.deepEqual(errors, []);
    assert.deepEqual(runtime.diagnostics(), platform);
    summary = {revision: runtime.meta.revision, ...platform, chrome: browser.version(), pack, csvSha256: hash(csv),
      ...(fromRuns && {entry: "runs", initialVersion: fromV1 ? 1 : null}), ...(fillExample && {example: "requests-csv.v1"}),
      ...(correction && {correction: {priorDownloadsPreserved: true, downloads: correction.downloads,
        saved: correction.saved.sha256, sameTask: true, attempts, tasks, tasksWithRework, accepted, reviewed, cancelledAttempts}}),
      ...(recoverEmpty && {recovered: "empty-collection"}), ...(changeExample && {conflict: "report_example_changed"}), times, usage, downloads, saved: saved.sha256, revoked: afterRevoke.status, synthetic: true, humanReview: false};
  } finally {
    try {
      try { await browser?.close(); } finally { await runtime.close(); }
    } finally { for (const name of signals) process.off(name, stopOnSignal); }
  }
  assert.ok(!interrupted);
  console.log(JSON.stringify(summary));
}

main().catch(error => {
  console.error(JSON.stringify({failedStep: phase, stoppedDraft, type: error.name, site: error.stack?.split("\n").filter(l => l.includes("report-kit-")).map(l => l.match(/mjs:(\d+)/)?.[1])}));
  process.exitCode = interrupted ? 130 : 1;
});
