import { expect } from "@playwright/test";
import { test } from "./isolated-coordinator.mjs";

test("author builds and previews an input form, publishes it and runs it without editing JSON", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const node = (id, type, x, config = {}) => ({id, type, name: id, position: {x, y: 150}, config});
  const graph = {
    nodes: [node("start", "start", 0), node("summary", "transform", 300, {template: "{{ json.request }} · {{ json.kind }}"}),
      node("end", "end", 600)],
    edges: [{id: "a", source: "start", target: "summary", branch: "default"},
      {id: "b", source: "summary", target: "end", branch: "default"}],
  };
  const {id} = store.createProcess({name: "Проверка заявки", graph});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base + "/#processes?processId=" + id + "&nodeId=start");
  const inspector = page.locator(".process-inspector");
  const template = inspector.getByLabel("Шаблон входных данных");
  const add = inspector.getByRole("button", {name: "Добавить форму запуска"});
  await template.fill("Текстовая инструкция");
  await expect(add).toHaveCount(0);
  await expect(template).toHaveValue("Текстовая инструкция");
  await template.fill("");
  await add.click();
  await expect(template).toHaveCount(0);
  await inspector.getByLabel("Заголовок формы").fill("Проверка данных");
  await inspector.getByLabel("Описание формы").fill("Укажите номер и вид заявки.");
  await inspector.getByLabel("Пример результата").fill("А · Факт");
  await inspector.getByLabel("Название поля 1").fill("Заявка");
  await inspector.getByLabel("Ключ поля 1").fill("request");
  await inspector.getByLabel("Обязательное поле 1").check();
  await expect(inspector.getByText("{{ json.request }}", {exact: true})).toBeVisible();
  await inspector.getByRole("button", {name: "Добавить поле", exact: true}).click();
  await inspector.getByLabel("Название поля 2").fill("Вид данных");
  await inspector.getByLabel("Ключ поля 2").fill("kind");
  await inspector.getByLabel("Тип поля 2").selectOption("select");
  await inspector.getByLabel("Варианты поля 2, по одному в строке").fill("План\nФакт");
  await inspector.getByLabel("Обязательное поле 2").check();
  await inspector.getByRole("button", {name: "Добавить поле", exact: true}).click();
  await inspector.getByLabel("Название поля 3").fill("Источник данных");
  await inspector.getByLabel("Ключ поля 3").fill("source");
  await inspector.getByLabel("Тип поля 3").selectOption("url");
  await inspector.getByLabel("Обязательное поле 3").check();
  const show = inspector.getByRole("button", {name: "Предпросмотр формы"});
  await show.click();
  const modal = page.getByRole("dialog", {name: "Предпросмотр формы"});
  const preview = modal.getByRole("group", {name: "Проверка данных"});
  await preview.getByLabel("Заявка").fill(" ");
  await expect(preview.getByRole("alert")).toContainText("обязательное поле");
  await preview.getByLabel("Заявка").fill("Только в предпросмотре");
  await expect(preview.getByRole("alert")).toHaveCount(0);
  await preview.getByLabel("Вид данных").selectOption("Факт");
  await preview.getByLabel("Источник данных").fill("example.org");
  await expect(preview.getByRole("alert")).toContainText("HTTPS");
  await preview.getByLabel("Источник данных").fill("https://example.org");
  await expect(preview.getByRole("alert")).toHaveCount(0);
  await expect(inspector.locator(".process-start-example")).toContainText("А · Факт");
  expect(await inspector.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(modal.getByRole("button", {name: "Вернуться к настройке"})).toBeInViewport();
  await modal.screenshot({path: info.outputPath("input-preview.png"), scale: "css"});
  await page.keyboard.press("Escape");
  await expect(show).toBeFocused();
  await show.press("Enter");
  await expect(preview.getByLabel("Заявка")).toHaveValue("");
  await modal.getByRole("button", {name: "Вернуться к настройке"}).click();
  await expect(show).toBeFocused();
  await inspector.getByRole("button", {name: "Закрыть настройки", exact: true}).click();
  await page.getByRole("button", {name: "Опубликовать", exact: true}).click();
  await expect.poll(() => store.getProcess(id).publishedVersion).toBe(1);
  const saved = store.getProcessVersion(id, 1).graph.nodes.find(node => node.id === "start").config;
  expect(saved.inputForm).toMatchObject({title: "Проверка данных", description: "Укажите номер и вид заявки.", resultExample: "А · Факт",
    fields: [{id: "request", type: "text", required: true}, {id: "kind", type: "select", options: ["План", "Факт"], required: true},
      {id: "source", type: "url", required: true}]});
  expect(saved.inputTemplate).toBeUndefined();
  expect(JSON.stringify(saved)).not.toContain("Только в предпросмотре");
  await page.goto(base + "/#processes?processId=" + id);
  await page.reload();
  await page.getByRole("button", {name: "Запустить процесс", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
  await expect(dialog.getByLabel("Заявка")).toHaveValue("");
  await dialog.getByLabel("Заявка").fill("А");
  await dialog.getByLabel("Вид данных").selectOption("Факт");
  const link = dialog.getByLabel("Источник данных");
  await expect(link).toHaveValue("");
  const maximum = "https://example.org/".padEnd(10_000, "x");
  const send = dialog.getByRole("button", {name: "Выполнить сейчас"});
  await link.focus();
  await page.keyboard.insertText(maximum);
  await expect(send).toBeEnabled();
  await page.keyboard.insertText("y");
  await expect(link).toHaveValue(maximum + "y");
  await expect(dialog.getByText("Максимум 10000 символов", {exact: true})).toBeVisible();
  await expect(send).toBeDisabled();
  await link.fill("");
  await page.keyboard.insertText("https://example.org/a\nb");
  await expect(link).toHaveValue("https://example.org/a\nb");
  await expect(send).toBeDisabled();
  await link.fill("http://example.org");
  await expect(dialog.getByRole("button", {name: "Выполнить сейчас"})).toBeDisabled();
  await expect(link).toHaveAttribute("aria-invalid", "true");
  const source = "HTTPS://пример.рф/Каталог/a%20b?ref=A+b@c#План";
  await link.fill(source);
  await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
  await expect(dialog).toBeHidden();
  const [run] = store.listProcessInstances();
  expect(JSON.parse(store.getRun(run.runId).input).source).toBe(source);
  expect(store.getRun(run.runId).stages[0].output).toBe("А · Факт");
  expect(errors).toEqual([]);
});

test("a long start form remains reachable by keyboard and disables partial launches", async ({page, recovery}) => {
  const {store, base} = recovery;
  const fields = Array.from({length: 20}, (_, index) => ({
    id: "key" + index, label: "Ответ " + (index + 1), type: "text", required: false,
  }));
  const graph = {
    nodes: [
      {id: "start", type: "start", name: "Старт", position: {x: 0, y: 0},
        config: {inputForm: {fields, title: "Анкета", resultExample: "Я".repeat(2000)}}},
      {id: "end", type: "end", name: "Конец", position: {x: 250, y: 0}, config: {}},
    ],
    edges: [{id: "a", source: "start", target: "end", branch: "default"}],
  };
  const {id} = store.createProcess({name: "Анкета", graph});
  store.publishProcess(id);
  await page.goto(base + "/#processes?processId=" + id + "&nodeId=start");
  const inspector = page.locator(".process-inspector");
  await expect(inspector.getByRole("button", {name: "Добавить поле", exact: true})).toBeDisabled();
  await inspector.getByRole("button", {name: "Предпросмотр формы"}).click();
  const modal = page.getByRole("dialog", {name: "Предпросмотр формы"});
  const last = modal.getByLabel("Ответ 20", {exact: true});
  await modal.getByLabel("Ответ 19", {exact: true}).focus();
  await page.keyboard.press("Tab");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ratio: 1});
  await page.keyboard.press("Tab");
  const back = modal.getByRole("button", {name: "Вернуться к настройке"});
  await expect(back).toBeFocused();
  await expect(back).toBeInViewport({ratio: 1});
  expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(modal).toBeHidden();
  await inspector.getByRole("tab", {name: "Тест", exact: true}).click();
  await inspector.getByLabel("Входные данные для проверки").fill("{}");
  await expect(inspector.getByRole("button", {name: "Запустить отсюда"})).toBeDisabled();
  expect(store.listProcessInstances()).toHaveLength(0);
});

test("the author can deliberately remove an incompatible template from an old protected draft", async ({page, recovery}) => {
  const {store, base} = recovery;
  const draft = store.createProcess({name: "Защищённый процесс", catalogTemplateId: "request-processing", catalogTemplateVersion: 1,
    templateBindings: {classifier: "collector", responder: "collector"}});
  const graph = draft.draftGraph;
  const start = graph.nodes.find(node => node.type === "start");
  start.config.inputTemplate = "Старая инструкция";
  store.updateProcess(draft.id, {name: draft.name, graph});
  await page.goto(base + "/#processes?processId=" + draft.id + "&nodeId=" + start.id);
  const inspector = page.locator(".process-inspector");
  await expect(inspector.getByLabel("Сохранённый шаблон")).toHaveValue("Старая инструкция");
  await expect(inspector.getByRole("button", {name: "Добавить форму запуска"})).toHaveCount(0);
  await expect(page.getByRole("button", {name: /Проверить схему: 1/})).toBeVisible();
  await inspector.getByRole("button", {name: "Удалить шаблон ввода"}).click();
  await expect(inspector.getByLabel("Сохранённый шаблон")).toHaveCount(0);
  await inspector.getByRole("button", {name: "Закрыть настройки"}).click();
  await page.getByRole("button", {name: "Опубликовать", exact: true}).click();
  await expect.poll(() => store.getProcess(draft.id).publishedVersion).toBe(1);
  expect(store.getProcessVersion(draft.id, 1).graph.nodes.find(n => n.type === "start").config.inputTemplate).toBeUndefined();
});
