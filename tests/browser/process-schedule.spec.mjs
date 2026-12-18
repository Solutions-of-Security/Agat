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

test("last verified result opens the right run despite a newer interrupted delivery", async ({page, recovery}) => {
  const {store} = recovery;
  const model = "schedule-local";
  const worker = store.registerNode({name: "fixture", platform: "test", models: [model]});
  const agent = store.createAgent({name: "Отчёт", model, role: "Ответы", systemPrompt: "Answer."});
  const run = store.createRun({name: "Сводка", input: "Отчёт", agentIds: [agent.id], approvalRequired: false});
  store.completeLease(worker.id, store.leaseNext(worker.id).leaseId, "Операции за январь");
  const {form, status} = await prepare(page, recovery, {
    delivery: {started: 3, skippedOverlap: 2, missedWindow: 1, latest: {
      scheduledAt: "2029-01-25T23:15:00Z", startedAt: "2029-01-25T23:15:09Z", status: "terminated",
    }},
    lastVerified: {runId: run.id, version: 1, completedAt: "2029-01-24T23:18:02Z"},
  });
  const history = status.getByRole("region", {name: "История расписания"});
  await expect(history).toContainText("Прервана");
  await expect(history).toContainText("26.01.2029");
  await expect(history).toContainText("02:15:09");
  await expect(history).toContainText("25.01.2029");
  await expect(history).toContainText("02:18:02");
  await expect(history).toContainText("Запусков · 3");
  await expect(history).toContainText("пересечения · 2");
  await expect(history).toContainText("срок запуска · 1");
  await expect(history).toContainText("ручные запуски");
  await expect(history).not.toContainText(run.id);
  await form.getByLabel("Сохранить на паузе").check();
  await expect(history).toContainText("02:18:02");
  expect(await status.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(history).toContainText("Источник отдельной доставки неизвестен");
  const link = history.getByRole("link", {name: "Открыть результат"});
  await link.click();
  await page.getByRole("button", {name: "Остаться"}).click();
  await expect(form.getByLabel("Сохранить на паузе")).toBeChecked();
  await form.getByLabel("Сохранить на паузе").uncheck();
  await link.click();
  await expect(page).toHaveURL(recovery.base + "/#runs/" + run.id);
  await expect(page.locator("#active-run #run-result")).toContainText("Операции за январь");
});

test("a completed delivery without proof, missing evidence and unavailable schedule stay distinct", async ({page, recovery}) => {
  const {form, state, status} = await prepare(page, recovery, {
    paused: true, timezone: "Private/Unknown", lastVerified: null,
    delivery: {started: 1, skippedOverlap: 0, missedWindow: 0, latest: {
      scheduledAt: "2029-01-25T23:15:00Z", startedAt: "2029-01-25T23:15:09Z", status: "completed",
    }},
  });
  const history = status.getByRole("region", {name: "История расписания"});
  const refresh = form.getByRole("button", {name: "Обновить статус"});
  await expect(history).toContainText("Завершена");
  await expect(history).toContainText("23:15:09");
  await expect(history).toContainText("(UTC)");
  await expect(history).toContainText("нет подтверждения");
  await expect(history.getByRole("link")).toHaveCount(0);
  delete state.schedule.lastVerified;
  state.schedule.delivery.latest.status = "DO_NOT_DISPLAY";
  await refresh.click();
  await expect(history).toContainText("Не удалось проверить результат");
  await expect(history).toContainText("Статус неизвестен");
  await expect(history).not.toContainText("DO_NOT_DISPLAY");
  state.schedule.delivery.latest = null;
  await refresh.click();
  await expect(history).toContainText("нет доставок");
  state.failure = true;
  await refresh.click();
  await expect(history).toHaveCount(0);
  expect(state.starts + state.writes).toBe(0);
});

test("a new publication hides stale proof without resetting a conflicting schedule draft", async ({page, recovery}) => {
  await page.clock.install();
  const {form, state, status} = await prepare(page, recovery, {
    delivery: {started: 1, skippedOverlap: 0, missedWindow: 0, latest: null},
    lastVerified: {version: 1, runId: "first", completedAt: "2029-01-24T23:18:02Z"},
  });
  const input = form.getByLabel("Вход процесса");
  const refresh = form.getByRole("button", {name: "Обновить статус"});
  const link = status.getByRole("link", {name: "Открыть результат"});
  await input.fill("Своя редакция");
  state.schedule.editVersion = "b".repeat(64);
  await refresh.click();
  await expect(form.getByRole("region", {name: "Сверка расписания"})).toBeVisible();
  await link.click();
  await page.getByRole("button", {name: "Остаться"}).click();
  await expect(input).toHaveValue("Своя редакция");
  await link.click();
  const confirm = page.getByRole("button", {name: "Перейти к результату"});
  await expect(confirm).toBeVisible();
  const id = state.schedule.processId;
  recovery.store.updateProcess(id, {name: "Проверка времени v2", graph: recovery.store.getProcess(id).draftGraph});
  expect(recovery.store.publishProcess(id).publishedVersion).toBe(2);
  await page.clock.fastForward(16_000);
  await expect(form).toContainText("Версия процесса изменилась");
  await confirm.click();
  await expect(input).toHaveValue("Своя редакция");
  await expect(link).toHaveCount(0);
  state.schedule.lastVerified = {version: 2, runId: "second", completedAt: "2029-01-25T23:18:02Z"};
  await refresh.click();
  await expect(link).toHaveAttribute("href", "#runs/second");
  await expect(input).toHaveValue("Своя редакция");
  await link.click();
  await page.getByRole("button", {name: "Перейти к результату"}).click();
  await expect(page).toHaveURL(recovery.base + "/#runs/second");
  expect(state.starts + state.writes).toBe(0);
});

for (const method of ["POST", "DELETE", "PUT"]) {
  test("disabled scheduler blocks stale controls and keeps drafts after " + method, async ({page, recovery}) => {
    const {form, state, status} = await prepare(page, recovery);
    const url = "**/processes/" + state.schedule.processId + "/schedule" + (method === "POST" ? "/trigger" : "");
    await page.route(url, route => route.request().method() !== method ? route.fallback()
      : route.fulfill({status: 503, json: {code: "schedule_temporal_disabled", error: "PRIVATE response"}}));
    const save = form.getByRole("button", {name: "Сохранить расписание"});
    const remove = form.getByRole("button", {name: "Удалить", exact: true});
    const trigger = form.getByRole("button", {name: "Запустить сейчас"});
    const input = form.getByLabel("Вход процесса");
    if (method === "PUT") {
      await input.fill("Мой черновик");
      await save.click();
    } else if (method === "DELETE") {
      await remove.click();
      await page.getByRole("button", {name: "Удалить расписание"}).click();
    } else await trigger.click();
    await expect(status).toContainText("Temporal выключен");
    await expect(status).not.toContainText("Следующий запуск");
    await expect(page.getByText("PRIVATE response", { exact: false })).toHaveCount(0);
    for (const action of [save, remove, trigger]) await expect(action).toBeDisabled();
    await form.getByRole("button", {name: "Обновить статус"}).click();
    await expect(status).toContainText("Следующий запуск");
    if (method === "PUT") await expect(input).toHaveValue("Мой черновик");
    else await expect(trigger).toBeEnabled();
    expect(state.writes + state.starts).toBe(0);
  });
}

for (const rejected of [true, false]) {
  test("trigger distinguishes " + (rejected ? "failed readiness" : "unknown outcome"), async ({page, recovery}) => {
    const {form, status, state} = await prepare(page, recovery);
    await page.route("**/processes/" + state.schedule.processId + "/schedule/trigger", route => route.fulfill({
      status: 503, json: {code: rejected ? "temporal_unavailable" : undefined, error: "PRIVATE response"},
    }));
    const trigger = form.getByRole("button", {name: "Запустить сейчас"});
    await trigger.click();
    const refused = "Запрос на запуск не отправлен";
    const ambiguous = "проверьте историю запусков";
    await expect(status).toContainText(rejected ? refused : ambiguous);
    await expect(status).not.toContainText(rejected ? ambiguous : refused);
    await expect(page.getByText("PRIVATE response", {exact: false})).toHaveCount(0);
    await expect(trigger).toBeDisabled();
    await form.getByRole("button", {name: "Обновить статус"}).click();
    await expect(trigger).toBeEnabled();
  });
}
