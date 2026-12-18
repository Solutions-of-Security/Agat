import { expect } from "@playwright/test";
import { routedTest, test } from "./isolated-coordinator.mjs";

function create(store, inputForm) {
  const node = (id, type, x, config = {}) => ({id, type, name: id, position: {x, y: 80}, config});
  const graph = {
    nodes: [node("start", "start", 0, {inputForm}), node("summary", "transform", 300, {template: "{{ json.source }}"}),
      node("end", "end", 600)],
    edges: [{id: "a", source: "start", target: "summary", branch: "default"},
      {id: "b", source: "summary", target: "end", branch: "default"}],
  };
  return store.createProcess({name: "Проверка выгрузки", graph}).id;
}

const upload = (name, content) => ({name, mimeType: "application/octet-stream", buffer: Buffer.from(content)});
const choose = async (page, dialog, label, file) => {
  const picker = page.waitForEvent("filechooser");
  await dialog.getByRole("button", {name: new RegExp("файл для поля «" + label + "»")}).click();
  const chooser = await picker;
  expect(chooser.isMultiple()).toBe(false);
  await chooser.setFiles(file);
};

test("author selects an input format and corrects an invalid document before the first run", async ({page, recovery}) => {
  const {store, base} = recovery;
  const id = create(store);
  await page.goto(base + "/#processes?processId=" + id + "&nodeId=start");
  const inspector = page.locator(".process-inspector");
  await inspector.getByRole("button", {name: "Добавить форму запуска"}).click();
  await inspector.getByLabel("Название поля 1").fill("Выгрузка");
  await inspector.getByLabel("Ключ поля 1").fill("source");
  const kind = inspector.getByLabel("Тип поля 1");
  const format = inspector.getByLabel("Формат файла 1");
  await kind.selectOption("file");
  await expect(format).toHaveValue("txt");
  await format.selectOption("csv");
  await kind.selectOption("text");
  await expect(format).toHaveCount(0);
  await kind.selectOption("file");
  await expect(format).toHaveValue("txt");
  await expect(format.locator("option")).toHaveText(["TXT", "MD", "CSV", "TSV", "JSON", "PDF", "DOCX"]);
  await format.selectOption("json");
  await inspector.getByLabel("Обязательное поле 1").check();
  await expect(inspector.getByRole("button", {name: "Тестировать шаг"})).toBeDisabled();
  await inspector.getByRole("button", {name: "Предпросмотр формы"}).click();
  const preview = page.getByRole("dialog", {name: "Предпросмотр формы"});
  await expect(preview.getByRole("button", {name: /Выбрать файл/})).toBeDisabled();
  await expect(preview.locator('input[type="file"]')).toHaveCount(0);
  await expect(preview).toContainText("JSON");
  await page.keyboard.press("Escape");
  await inspector.getByRole("button", {name: "Закрыть настройки", exact: true}).click();
  await page.getByRole("button", {name: "Опубликовать", exact: true}).click();
  await expect.poll(() => store.getProcess(id).publishedVersion).toBe(1);
  const start = store.getProcessVersion(id, 1).graph.nodes.find(node => node.id === "start");
  expect(start.config.inputForm.fields).toMatchObject([{type: "file", format: "json", id: "source", required: true}]);
  await page.reload();
  await page.getByRole("button", {name: "Запустить процесс", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
  const send = dialog.getByRole("button", {name: "Выполнить сейчас"});
  await expect(dialog.locator('input[type="file"]')).toHaveAttribute("accept", ".json");
  await expect(send).toBeDisabled();
  await choose(page, dialog, "Выгрузка", upload("broken.txt", "{}"));
  await expect(dialog.getByRole("alert")).toContainText("Выберите файл JSON");
  await expect(send).toBeDisabled();
  await choose(page, dialog, "Выгрузка", upload("empty.json", ""));
  await expect(dialog.getByRole("alert")).toContainText("непустой");
  await expect(send).toBeDisabled();
  await choose(page, dialog, "Выгрузка", upload("data.json", '{"rows":1,"rows":5}'));
  await send.click();
  await expect(dialog.getByRole("alert")).toContainText("проверьте содержимое файла JSON");
  expect(store.listProcessInstances()).toHaveLength(0);
  const answer = '{"rows":5}';
  await choose(page, dialog, "Выгрузка", upload("data.json", answer));
  await expect(send).toBeEnabled();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await send.click();
  await expect(dialog).toBeHidden();
  const runs = store.listProcessInstances();
  expect(runs).toHaveLength(1);
  const run = store.getRun(runs[0].runId);
  expect(JSON.parse(run.input)).toEqual({source: answer});
  expect(run.stages[0].output).toBe(answer);
});

test("files stay bound by key during replacement, removal, closing and late reads", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const id = create(store, {title: "Исходные файлы", description: "Сверьте заявки с реестром.", fields: [
    {id: "source", label: "Заявки", type: "file", format: "txt", required: true},
    {id: "registry", label: "Реестр", type: "file", format: "txt", required: false},
    {id: "message", label: "Комментарий", type: "text", required: false},
  ]});
  store.publishProcess(id);
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      if (this.name === "slow.txt") await new Promise(resolve => { window.releaseFile = () => resolve(); });
      const value = await read.call(this);
      if (this.name === "slow.txt") window.readComplete = true;
      return value;
    };
  });
  await page.goto(base + "/#processes?processId=" + id);
  const start = page.getByRole("button", {name: "Запустить процесс", exact: true});
  await start.click();
  const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
  const send = dialog.getByRole("button", {name: "Выполнить сейчас"});
  await choose(page, dialog, "Заявки", upload("long".repeat(48) + ".txt", "До закрытия"));
  await expect(send).toBeEnabled();
  await expect(dialog.locator(".process-form-filename").first()).toContainText("long");
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await dialog.getByRole("button", {name: "Закрыть", exact: true}).click();
  await start.click();
  await expect(dialog.getByRole("button", {name: /Выбрать файл для поля «Заявки»/})).toBeVisible();
  await expect(send).toBeDisabled();
  await choose(page, dialog, "Заявки", upload("slow.txt", "Устарело"));
  await expect(dialog.getByText("Читаем файлы…")).toBeVisible();
  await expect(send).toBeDisabled();
  await choose(page, dialog, "Заявки", upload("data.txt", "Первая версия"));
  await expect(send).toBeEnabled();
  await page.evaluate(() => window.releaseFile());
  await page.waitForFunction(() => window.readComplete);
  await expect(dialog.locator(".process-form-filename").first()).toHaveText("data.txt");
  await choose(page, dialog, "Реестр", upload("other.json", "{}"));
  await expect(dialog.getByRole("alert")).toContainText("Реестр");
  await expect(send).toBeDisabled();
  await dialog.getByRole("button", {name: "Убрать файл из поля «Реестр»"}).click();
  await expect(dialog.getByRole("button", {name: "Выбрать файл для поля «Реестр»"})).toBeFocused();
  await expect(send).toBeEnabled();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await choose(page, dialog, "Реестр", upload("data.txt", "Запись 55"));
  await expect(send).toBeEnabled();
  await dialog.getByRole("button", {name: "Убрать файл из поля «Заявки»"}).click();
  await expect(send).toBeDisabled();
  await choose(page, dialog, "Заявки", upload("data.txt", "Заявка 55"));
  await dialog.getByLabel("Комментарий").fill("Партия за май");
  await expect(send).toBeEnabled();
  expect(await dialog.getByRole("button", {name: "Убрать файл из поля «Реестр»"})
    .evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(14);
  await dialog.locator(".process-start-form").screenshot({path: info.outputPath("input-files.png"), scale: "css"});
  await send.click();
  await expect(dialog).toBeHidden();
  const [instance] = store.listProcessInstances();
  expect(JSON.parse(store.getRun(instance.runId).input)).toEqual({source: "Заявка 55", registry: "Запись 55", message: "Партия за май"});
  expect(errors).toEqual([]);
});

routedTest("an unavailable start response stays visible after editing a file", async ({page, recovery}) => {
  const {store, base} = recovery;
  const id = create(store, {title: "Файл", description: "", fields: [
    {id: "source", label: "Текст", type: "file", format: "txt", required: true},
  ]});
  store.publishProcess(id);
  let attempts = 0;
  await page.route("**/processes/" + id + "/start", route => route.fulfill({status: ++attempts === 1 ? 413 : 503, json: {error: ""}}));
  await page.goto(base + "/#processes?processId=" + id);
  await page.getByRole("button", {name: "Запустить процесс", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
  await choose(page, dialog, "Текст", upload("a.txt", "Версия 1"));
  await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
  await expect(dialog.getByRole("alert")).toContainText("HTTP 413");
  await choose(page, dialog, "Текст", upload("a.txt", "Версия 2"));
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
  await expect(dialog.getByRole("alert")).toContainText("HTTP 503");
  await choose(page, dialog, "Текст", upload("a.txt", "Версия 3"));
  await expect(dialog.getByRole("alert")).toContainText("проверьте очередь запусков");
  expect(attempts).toBe(2);
  expect(store.listProcessInstances()).toHaveLength(0);
});

test("an unreadable optional file blocks submission instead of silently dropping all chosen files", async ({page, recovery}) => {
  const {store, base} = recovery;
  const id = create(store, {title: "Вход", description: "", fields: [
    {id: "source", label: "Заявка", type: "text", required: true},
    {id: "one", label: "Список", type: "file", format: "txt", required: false},
    {id: "two", label: "Записка", type: "file", format: "txt", required: false},
  ]});
  store.publishProcess(id);
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      if (this.name === "empty-error.txt") throw new DOMException("", "NotReadableError");
      if (this.name === "short.txt") return new ArrayBuffer(1);
      return read.call(this);
    };
  });
  await page.goto(base + "/#processes?processId=" + id);
  await page.getByRole("button", {name: "Запустить процесс", exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
  const send = dialog.getByRole("button", {name: "Выполнить сейчас"});
  await dialog.getByLabel("Заявка").fill("Сверка");
  await choose(page, dialog, "Список", upload("list.txt", "Сохранить"));
  await expect(send).toBeEnabled();
  for (const name of ["empty-error.txt", "short.txt"]) {
    await choose(page, dialog, "Записка", upload(name, "Не терять"));
    await expect(dialog.getByRole("alert")).toContainText("Записка». Не удалось прочитать файл");
    await expect(dialog.getByRole("button", {name: "Заменить файл для поля «Записка»"}))
      .toHaveAccessibleDescription(/Записка». Не удалось прочитать файл/);
    await expect(send).toBeDisabled();
    await dialog.getByLabel("Заявка").press("Enter");
    await expect(dialog).toBeVisible();
    expect(store.listProcessInstances()).toHaveLength(0);
    await dialog.getByRole("button", {name: "Убрать файл из поля «Записка»"}).click();
    await expect(send).toBeEnabled();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  }
  await choose(page, dialog, "Записка", upload("note.txt", "Исправлено"));
  await send.click();
  await expect(dialog).toBeHidden();
  const [instance] = store.listProcessInstances();
  expect(JSON.parse(store.getRun(instance.runId).input)).toEqual({source: "Сверка", one: "Сохранить", two: "Исправлено"});
});
