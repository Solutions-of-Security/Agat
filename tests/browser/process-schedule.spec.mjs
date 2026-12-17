import { expect } from "@playwright/test";
import { test } from "./isolated-coordinator.mjs";

// Deliberately different from both the runner and the schedule.
test.use({timezoneId: "America/Los_Angeles"});

async function prepare(page, {store, base}, fields = {}) {
  const {id} = store.createProcess({name: "Проверка времени", graph: {
    nodes: [{id: "start", name: "Старт", type: "start", position: {x: 0, y: 0}, config: {}},
      {id: "end", name: "Конец", type: "end", position: {x: 200, y: 0}, config: {}}],
    edges: [{id: "edge", source: "start", target: "end", branch: "default"}],
  }});
  store.publishProcess(id);
  const state = {
    schedule: {editVersion: "a".repeat(64), scheduleId: "fixture", processId: id, projectId: "default", input: "Сохранённое задание",
      kind: "calendar", calendar: {minute: 15, hour: 2}, timezone: "Europe/Minsk", priority: 50, paused: false,
      knowledgeCollectionIds: [], nextActionTimes: ["2030-01-25T23:15:00.000Z"], recentWorkflowIds: [], ...fields},
    reads: 0, writes: 0, starts: 0, failure: false, missing: false, attempts: [],
  };
  await page.route("**/processes/" + id + "/schedule*", route => {
    if (route.request().method() === "PUT") {
      const {expectedEditVersion, ...draft} = route.request().postDataJSON();
      state.attempts.push(expectedEditVersion);
      if (expectedEditVersion !== (state.missing ? null : state.schedule.editVersion)) {
        return route.fulfill({status: 409, json: {error: "stale schedule"}});
      }
      state.writes++;
      state.missing = false;
      Object.assign(state.schedule, draft, {editVersion: String(state.writes).padStart(64, "0")});
    } else state.reads++;
    if (state.missing) return route.fulfill({status: 404, json: {error: "deleted"}});
    return state.failure ? route.fulfill({status: 503, json: {error: "fixture unavailable"}})
      : route.fulfill({json: state.schedule});
  });
  await page.route("**/processes/" + id + "/schedule/trigger", route => {
    state.starts++;
    return route.fulfill({status: 202, json: state.schedule});
  });
  await page.goto(base + "/#processes?processId=" + id + "&tab=triggers");
  const form = page.locator("form").filter({has: page.getByRole("heading", {name: "По расписанию"})});
  await expect(form.getByLabel("Вход процесса")).toHaveValue("Сохранённое задание");
  return {form, state, status: form.getByRole("region", {name: "Сохранённое расписание"})};
}

for (const width of [1280, 390]) {
  test("saved schedule shows its own local date and pause state at " + width, async ({page, recovery}) => {
    await page.setViewportSize({width, height: 860});
    const {form, state, status} = await prepare(page, recovery);
    await expect(status).toContainText("26.01.2030");
    await expect(status).toContainText("02:15");
    await expect(status).toContainText("Europe/Minsk");
    await expect(status.locator("time")).toHaveAttribute("datetime", state.schedule.nextActionTimes[0]);
    const zone = form.getByLabel("Часовой пояс");
    await zone.fill("Asia/Tokyo");
    await expect(status).toContainText("Europe/Minsk");
    await expect(status).toContainText("02:15");
    await expect(form.getByRole("button", {name: "Запустить сейчас"})).toBeDisabled();
    await form.getByLabel("Сохранить на паузе").check();
    await form.getByRole("button", {name: "Сохранить расписание"}).click();
    await expect(status).toContainText("На паузе");
    await expect(status.locator("time")).toHaveCount(0);
    await expect(status).toContainText("Asia/Tokyo");
    await form.getByLabel("Сохранить на паузе").uncheck();
    await form.getByRole("button", {name: "Сохранить расписание"}).click();
    await expect(status).toContainText("08:15");
    expect(state.writes).toBe(2);
    expect(await status.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await form.getByRole("button", {name: "Запустить сейчас"}).click();
    await expect(form).toContainText("Запрос на запуск принят");
    expect(state.starts).toBe(1);
  });
}

test("a schedule refresh preserves a draft and distinguishes loss of service and missing dates", async ({page, recovery}) => {
  const {form, state, status} = await prepare(page, recovery, {nextActionTimes: []});
  await expect(status).toContainText("Следующая дата не назначена");
  const input = form.getByLabel("Вход процесса");
  await input.fill("Несохранённое задание");
  const refresh = form.getByRole("button", {name: "Обновить статус"});
  state.failure = true;
  await refresh.click();
  await expect(form).toContainText("Не удалось прочитать расписание");
  await expect(form.getByRole("button", {name: "Запустить сейчас"})).toBeDisabled();
  await expect(input).toHaveValue("Несохранённое задание");
  state.failure = false;
  state.schedule.nextActionTimes = ["2030-01-26T05:10:00Z"];
  await refresh.click();
  await expect(status).toContainText("08:10");
  await expect(input).toHaveValue("Несохранённое задание");
  await expect(form.getByRole("button", {name: "Запустить сейчас"})).toBeDisabled();
  expect(state.starts + state.writes).toBe(0);
});

test("an unrecognized zone falls back to labeled UTC and a stale date is not offered", async ({page, recovery}) => {
  const {form, state, status} = await prepare(page, recovery, {timezone: "Private/Old-Zone"});
  await expect(status).toContainText("25.01.2030");
  await expect(status).toContainText("23:15");
  await expect(status).toContainText("Время показано в UTC");
  const refresh = form.getByRole("button", {name: "Обновить статус"});
  state.schedule.nextActionTimes = ["not-an-instant"];
  await refresh.click();
  await expect(status).toContainText("некорректную дату");
  state.schedule.nextActionTimes = ["2020-01-01T12:00:00Z"];
  await refresh.click();
  await expect(status).toContainText("Время наступило");
  await expect(status).not.toContainText("Время показано в UTC");
  await expect(status.locator("time")).toHaveCount(0);
  expect(state.writes + state.starts).toBe(0);
});

test("trigger settings can load without webhooks and recover a failed first read", async ({page, recovery}) => {
  await page.route("**/processes/*/webhooks", route => route.fulfill({status: 503, json: {error: "offline"}}));
  const {form, state, status} = await prepare(page, recovery);
  await expect(status).toContainText("Europe/Minsk");
  state.failure = true;
  await page.reload();
  await expect(form).toContainText("Не удалось прочитать расписание");
  await expect(form.getByRole("button", {name: "Сохранить расписание"})).toBeDisabled();
  await expect(form.getByLabel("Вход процесса")).toBeDisabled();
  state.failure = false;
  await form.getByRole("button", {name: "Обновить статус"}).click();
  await expect(form.getByLabel("Вход процесса")).toHaveValue("Сохранённое задание");
  await expect(page.getByText("Не удалось загрузить вебхуки процесса.")).toBeVisible();
  await expect(page.getByText("0 подключено", {exact: true})).toHaveCount(0);
  await page.unroute("**/processes/*/webhooks");
  await page.getByRole("button", {name: "Обновить вебхуки"}).click();
  await expect(page.getByText("0 подключено", {exact: true})).toBeVisible();
  expect(state.writes + state.starts).toBe(0);
});

test("discarding a different rule restores saved schedule actions", async ({page, recovery}) => {
  const {form, state} = await prepare(page, recovery, {kind: "interval", everySeconds: 300, calendar: null});
  const kind = form.getByLabel("Периодичность");
  const start = form.getByRole("button", {name: "Запустить сейчас"});
  await kind.selectOption("cron");
  await form.getByLabel("Правило cron").fill("0 15 * * *");
  await expect(start).toBeDisabled();
  await kind.selectOption("interval");
  await expect(start).toBeEnabled();
  expect(state.writes + state.starts).toBe(0);
});

test("the next date expires without an automatic request or a user refresh", async ({page, recovery}) => {
  await page.clock.install({time: new Date("2030-01-25T23:14:25Z")});
  const {state, status} = await prepare(page, recovery);
  await expect(status.locator("time")).toBeVisible();
  const before = state.reads;
  await page.clock.fastForward(60_000);
  await expect(status).toContainText("Время наступило");
  await expect(status.locator("time")).toHaveCount(0);
  expect(state.reads).toBe(before);
  expect(state.starts).toBe(0);
});

test("a webhook request still in flight does not block the schedule", async ({page, recovery}) => {
  let pending;
  await page.route("**/processes/*/webhooks", route => { pending = route; });
  const {status} = await prepare(page, recovery);
  await expect(status).toContainText("Europe/Minsk");
  await expect(page.getByText("Загрузка…", {exact: true})).toBeVisible();
  await pending.fulfill({json: {webhooks: []}});
  await expect(page.getByText("0 подключено", {exact: true})).toBeVisible();
});

test("recheck after a missing schedule keeps the typed input", async ({page, recovery}) => {
  const {form, state} = await prepare(page, recovery);
  const read = form.getByRole("button", {name: "Обновить статус"});
  const url = "**/processes/" + state.schedule.processId + "/schedule";
  await page.route(url, route => route.fulfill({status: 404, json: {error: "absent"}}));
  await read.click();
  const input = form.getByLabel("Вход процесса");
  await expect(input).toHaveValue("");
  await input.fill("Новый текст");
  await page.unroute(url);
  await read.click();
  await expect(form).toContainText("02:15");
  await expect(input).toHaveValue("Новый текст");
  await expect(form.getByRole("button", {name: "Запустить сейчас"})).toBeDisabled();
  expect(state.writes + state.starts).toBe(0);
});

test("opening version history does not request triggers", async ({page, recovery}) => {
  const {state} = await prepare(page, recovery);
  const requests = [];
  page.on("request", req => {
    if (/\/(schedule|webhooks)$/.test(new URL(req.url()).pathname)) requests.push(req.url());
  });
  await page.goto(recovery.base + "/#processes?processId=" + state.schedule.processId + "&tab=versions");
  await page.reload();
  await expect(page.getByRole("heading", {name: "Изменения между версиями"})).toBeVisible();
  expect(requests).toHaveLength(0);
});

test("stale save requires explicit transfer and retains the newer rule, pause, priority and sources", async ({page, recovery}) => {
  const {form, state} = await prepare(page, recovery);
  const input = form.getByLabel("Вход процесса");
  const save = form.getByRole("button", {name: "Сохранить расписание"});
  await input.fill("Мой вопрос");
  Object.assign(state.schedule, {
    editVersion: "b".repeat(64), input: "Другой вопрос", paused: true, timezone: "UTC", priority: 84,
    knowledgeCollectionIds: ["new"], kind: "cron", cronExpression: "0 13 * * *",
  });
  await save.click();
  await expect(form).toContainText("Обновите статус и сверьте");
  await expect(save).toBeDisabled();
  await form.getByRole("button", {name: "Обновить статус"}).click();
  const comparison = form.getByRole("region", {name: "Сверка расписания"});
  await expect(comparison).toContainText("Другой вопрос");
  await expect(input).toHaveValue("Мой вопрос");
  await expect(save).toBeDisabled();
  await comparison.getByRole("button", {name: "Перенести мои правки"}).click();
  await expect(input).toHaveValue("Мой вопрос");
  await expect(form.getByLabel("Часовой пояс")).toHaveValue("UTC");
  await expect(form.getByLabel("Сохранить на паузе")).toBeChecked();
  await expect(form.getByLabel("Правило cron")).toHaveValue("0 13 * * *");
  expect(state.writes).toBe(0);
  await save.click();
  await expect(form.getByRole("button", {name: "Запустить сейчас"})).toBeEnabled();
  expect(state.attempts).toEqual(["a".repeat(64), "b".repeat(64)]);
  expect(state.schedule).toMatchObject({input: "Мой вопрос", priority: 84, paused: true, knowledgeCollectionIds: ["new"]});
});

test("refresh cannot silently recreate a deleted schedule or replace a new one", async ({page, recovery}) => {
  const {form, state} = await prepare(page, recovery);
  const save = form.getByRole("button", {name: "Сохранить расписание"});
  await form.getByLabel("Вход процесса").fill("Мой вопрос");
  state.missing = true;
  await form.getByRole("button", {name: "Обновить статус"}).click();
  await expect(save).toBeDisabled();
  await form.getByRole("button", {name: "Подготовить новое расписание"}).click();
  expect(state.writes).toBe(0);
  state.missing = false;
  await save.click();
  await expect(form).toContainText("Обновите статус и сверьте");
  expect(state.attempts).toEqual([null]);
  expect(state.writes).toBe(0);
  await form.getByRole("button", {name: "Обновить статус"}).click();
  await form.getByRole("button", {name: "Отменить мои правки"}).click();
  await page.getByRole("button", {name: "Отменить правки", exact: true}).click();
  await expect(form.getByLabel("Вход процесса")).toHaveValue("Сохранённое задание");
  expect(state.writes + state.starts).toBe(0);
});

test("a mixed deployment without an edit token cannot issue a blind overwrite", async ({page, recovery}) => {
  const {form, state} = await prepare(page, recovery, {editVersion: undefined});
  await expect(form).toContainText("Сервер не передал версию расписания");
  await expect(form.getByLabel("Вход процесса")).toBeDisabled();
  await expect(form.getByRole("button", {name: "Сохранить расписание"})).toBeDisabled();
  state.schedule.editVersion = "a".repeat(64);
  await form.getByRole("button", {name: "Обновить статус"}).click();
  await expect(form.getByLabel("Вход процесса")).toBeEnabled();
  expect(state.attempts).toHaveLength(0);
});

test("a lost write response blocks another submission until the operator checks status", async ({page, recovery}) => {
  const {form, state} = await prepare(page, recovery);
  const save = form.getByRole("button", {name: "Сохранить расписание"});
  const url = "**/processes/" + state.schedule.processId + "/schedule";
  await form.getByLabel("Вход процесса").fill("Новый вопрос");
  let attempts = 0;
  await page.route(url, async route => {
    if (route.request().method() !== "PUT") return route.fallback();
    attempts++;
    state.schedule.input = route.request().postDataJSON().input;
    state.schedule.editVersion = "c".repeat(64);
    await route.abort();
  });
  await save.click();
  await expect(form).toContainText("Не удалось подтвердить сохранение");
  await expect(save).toBeDisabled();
  await form.getByRole("button", {name: "Обновить статус"}).click();
  await expect(form.getByRole("region", {name: "Сверка расписания"})).toContainText("Новый вопрос");
  expect(attempts).toBe(1);
});
