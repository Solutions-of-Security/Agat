import {expect} from "@playwright/test";
import {test, routedTest} from "./isolated-coordinator.mjs";

const panel = page => page.getByRole("region", {name: "Управляемая память"});
const button = (root, name) => root.getByRole("button", {name, exact: true});
const action = (root, name) => button(root, name).click();
async function capture(page, info, title) {
  const area = panel(page);
  await area.evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
  expect(await area.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await page.screenshot({path: info.outputPath(title + ".png"), scale: "css"});
}

test("save, correct, inspect history and withdraw a scoped note without losing the original deadline", async ({page, recovery}, info) => {
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  await expect(area).toBeVisible();
  await action(page, "Память");
  const form = page.locator(".knowledge-form").filter({hasText: "Новая запись памяти"});
  await form.getByLabel("Срок в секундах").fill("60");
  await form.getByLabel("Тип").selectOption("episodic");
  await expect(form.getByLabel("Срок в секундах")).toHaveCount(0);
  await form.getByLabel("Тип").selectOption("working");
  await expect(form.getByLabel("Срок в секундах")).toHaveValue("60");
  await form.getByLabel("Агент").selectOption("collector");
  await form.getByLabel("Срок в секундах").fill("3600");
  await form.getByLabel("Содержимое").fill("Согласовать остатки по четвергам");
  await action(form, "Сохранить запись");
  const card = area.getByRole("article");
  await expect(card).toContainText("Версия 1");
  const first = recovery.store.getKnowledgeSnapshot().memory[0];
  expect(first.agentId).toBe("collector");
  await action(card, "Исправить");
  await expect(button(card, "Сохранить исправление")).toBeDisabled();
  await card.getByLabel("Новый текст").fill("Согласовать остатки по пятницам");
  await expect(button(card, "Сохранить исправление")).toBeEnabled();
  await capture(page, info, "memory-edit");
  await action(card, "Сохранить исправление");
  await expect(card).toContainText("Версия 2");
  await expect(area).not.toContainText("по четвергам");
  const replacement = recovery.store.getKnowledgeSnapshot().memory[0];
  expect(replacement.expiresAt).toBe(first.expiresAt);
  expect(replacement.agentId).toBe(first.agentId);
  expect(replacement.id).not.toBe(first.id);
  await expect(button(area, "История")).toHaveCount(1);
  await action(card, "История");
  await expect(card.getByRole("listitem")).toContainText("Исправлена");
  await capture(page, info, "memory-history");
  await action(card, "Отозвать");
  await action(page.getByRole("dialog"), "Отозвать запись");
  await expect(area).toContainText("Запись отозвана");
  await expect(card).toHaveCount(0);
  await action(area, "История");
  await expect(area.getByRole("listitem")).toHaveCount(2);
  await expect(area).toContainText("Отозвана");
  await expect(area).not.toContainText("Согласовать остатки");
  await page.reload();
  await expect(area).toContainText("Активных записей пока нет.");
  expect(recovery.store.exportKnowledge().memory).toEqual([]);
  expect(errors).toEqual([]);
});

routedTest("a concurrent editor wins, a stale browser must review the new version and cannot overwrite it", async ({page, recovery}, info) => {
  const note = recovery.store.saveMemory({kind: "episodic", content: "Исходное значение"});
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page), card = area.getByRole("article");
  await action(card, "Исправить");
  await card.getByLabel("Новый текст").fill("Мой черновик");
  let calls = 0;
  await page.route("**/knowledge/memory/*/changes", async route => {
    calls++;
    recovery.store.changeMemory(note.id, {version: 1, action: "correct", expectedVersion: 1, content: "Правка второго редактора"}, "default", "internal");
    await route.continue();
  });
  await action(card, "Сохранить исправление");
  await expect(area.getByRole("alert")).toContainText("Сверьте текущую версию");
  await expect(card).toContainText("Правка второго редактора");
  await expect(area.getByLabel("Новый текст")).toHaveCount(0);
  await expect(area).not.toContainText("Мой черновик");
  expect(calls).toBe(1);
  await expect(button(area, "История")).toHaveCount(1);
  await capture(page, info, "memory-conflict");
  await action(card, "Удалить запись");
  await action(page.getByRole("dialog"), "Удалить запись");
  await expect(area).toContainText("Запись удалена");
  await expect(card).toHaveCount(0);
});

routedTest("a lost withdrawal acknowledgement never offers the previous text for another action", async ({page, recovery}) => {
  recovery.store.saveMemory({kind: "working", content: "Отозванное значение"});
  let offline = false;
  let writes = 0;
  await page.route("**/api/v1/knowledge", route => offline
    ? route.fulfill({status: 503, json: {error: "Обновление недоступно"}}) : route.continue());
  await page.route("**/knowledge/memory/*/changes", async route => {
    writes++;
    const reply = await route.fetch();
    expect(reply.status()).toBe(200);
    offline = true;
    await route.fulfill({status: 503, json: {error: "Подтверждение потеряно"}});
  });
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  await action(area.getByRole("article"), "Отозвать");
  await action(page.getByRole("dialog"), "Отозвать запись");
  await expect(area.getByRole("alert")).toContainText("Нет подтверждения");
  await expect(area).not.toContainText("Отозванное значение");
  await expect(area.getByRole("article")).toHaveCount(0);
  await action(area, "История");
  await expect(area.getByRole("listitem")).toContainText("Отозвана");
  expect(writes).toBe(1);
  expect(recovery.store.exportKnowledge().memory).toEqual([]);
});

test("the visible entry updates after a remote correction with the same count and history pages never reveal old text", async ({page, recovery}) => {
  const {store, base} = recovery;
  let id = store.saveMemory({kind: "episodic", content: "Черновик 1"}).id;
  const correct = (expectedVersion, content) => {
    id = store.changeMemory(id, {version: 1, action: "correct", expectedVersion, content}, "default", "internal").entry.id;
  };
  for (let i = 1; i < 52; i++) correct(i, "Черновик " + (i + 1));
  await page.goto(base + "/#knowledge");
  const card = panel(page).getByRole("article");
  await expect(card).toContainText("Черновик 52");
  correct(52, "Завершённая проверка");
  await expect(card).toContainText("Завершённая проверка");
  await action(card, "История");
  await expect(card.getByRole("listitem")).toHaveCount(50);
  await expect(card.getByRole("listitem").first()).toContainText("Версия 52");
  await expect(card).not.toContainText("Черновик");
  await action(card, "Раньше");
  await expect(card.getByRole("listitem")).toHaveCount(2);
  await expect(card.getByRole("listitem").last()).toContainText("Версия 1");
  await action(card, "Новее");
  await expect(card.getByRole("listitem")).toHaveCount(50);
  await expect(card).not.toContainText("Черновик");
});

routedTest("a report fact links to its source and a mismatched response cannot open an editor", async ({page, recovery}) => {
  const basis = recovery.store.saveMemory({kind: "working", content: "Проверенный показатель", agentId: "collector"});
  await page.route("**/api/v1/knowledge", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const id = "rf-example";
    const fact = {...basis, id, kind: "episodic",
      provenance: {profile: "report-claim.v1", runId: "sample", revision: 2, citations: [{marker: "K1"}]},
      lifecycle: {...basis.lifecycle, purpose: "internal-report", source: "report-claim.v1", lineageId: id,
        scope: {kind: "report-claim", agentId: "collector", processId: "report", processVersion: 1}}};
    const mismatched = {...basis, lifecycle: {...basis.lifecycle, owner: {kind: "project", id: "other"}}, content: "Чужой текст"};
    const missingWriter = {...basis, id: "bad", content: "Без автора", lifecycle: {...basis.lifecycle, lineageId: "bad", writer: null}};
    const missingSource = {...fact, id: "rf-bad", content: "Без источника", lifecycle: {...fact.lifecycle, lineageId: "rf-bad"},
      provenance: {...fact.provenance, citations: null}};
    await route.fulfill({response, json: {...data, memory: [fact, mismatched, missingWriter, missingSource]}});
  });
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  await expect(area.getByRole("link", {name: /Исходный отчёт/})).toHaveAttribute("href", "#runs/sample");
  await expect(area).toContainText("Для исправления нужен новый принятый отчёт.");
  await expect(area.getByRole("alert")).toHaveCount(3);
  await expect(area.getByRole("alert").first()).toContainText("Не удалось проверить версию");
  await expect(area).not.toContainText(/Без автора|Без источника/);
  await expect(button(area, "Исправить")).toHaveCount(0);
  await expect(button(area, "Отозвать")).toHaveCount(1);
  await expect(area).not.toContainText("Чужой текст");
});

routedTest("a remote revocation dismisses the stale confirmation and hides the text even if refresh fails", async ({page, recovery}) => {
  const note = recovery.store.saveMemory({kind: "working", content: "Закрытая запись"});
  let fail = false;
  let commands = 0;
  await page.route("**/api/v1/knowledge", route => fail
    ? route.fulfill({status: 503, json: {error: "Повторите позже"}}) : route.continue());
  page.on("request", request => { if (request.url().endsWith("/changes")) commands++; });
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  await action(area.getByRole("article"), "Отозвать");
  await expect(page.getByRole("dialog")).toContainText("Закрытая запись");
  fail = true;
  recovery.store.changeMemory(note.id, {version: 1, action: "revoke", expectedVersion: 1}, "default", "internal");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(area).toContainText("Записи скрыты");
  await expect(area).not.toContainText("Закрытая запись");
  await expect(button(area, "Исправить")).toHaveCount(0);
  fail = false;
  await action(area, "Обновить записи");
  await expect(area).toContainText("Активных записей пока нет.");
  expect(commands).toBe(0);
});

routedTest("the first read is not an empty list and a late response cannot read the new project", async ({page, recovery}) => {
  recovery.store.createProject({id: "other", name: "Другой проект"});
  recovery.store.saveMemory({kind: "working", content: "Первая компания"});
  recovery.store.saveMemory({kind: "working", content: "Вторая компания"}, "other");
  let start;
  const ready = new Promise(r => {start = r;});
  let release;
  const first = new Promise(r => {release = r;});
  let newReads = 0;
  await page.route("**/api/v1/knowledge", async route => {
    if (route.request().headers()["x-agat-project-id"] === "other") newReads++;
    else { start(); await first; }
    await route.continue();
  });
  let finish;
  const paused = new Promise(r => {finish = r;});
  let arrived;
  const sent = new Promise(r => {arrived = r;});
  await page.route("**/knowledge/memory/*/changes", async route => {
    arrived();
    await paused;
    await route.fulfill({status: 409, json: {error: "Ответ первого проекта", code: "MEMORY_VERSION_CONFLICT"}});
  });
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  await ready;
  await expect(area).toContainText("Обновляем список");
  await expect(area).not.toContainText("пока нет");
  release();
  await action(area.getByRole("article"), "Исправить");
  await area.getByLabel("Новый текст").fill("Только первый проект");
  await action(area, "Сохранить исправление");
  await sent;
  await page.getByLabel("Активный проект").selectOption("other");
  await expect(area).toContainText("Вторая компания");
  const before = newReads;
  const completed = page.waitForResponse(r => r.url().endsWith("/changes"));
  finish();
  await completed;
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  expect(newReads).toBe(before);
  await expect(area).toContainText("Вторая компания");
  await expect(area).not.toContainText(/первого проекта|Первая компания|Только первый/);
});

routedTest("a streamed change before the write acknowledgement keeps the matching snapshot visible", async ({page, recovery}) => {
  recovery.store.saveMemory({kind: "working", content: "Предыдущая версия"});
  let release;
  const pause = new Promise(r => {release = r;});
  await page.route("**/knowledge/memory/*/changes", async route => {
    const server = await route.fetch();
    expect(server.status()).toBe(200);
    await pause;
    await route.fulfill({response: server});
  });
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  await action(area, "Исправить");
  await area.getByLabel("Новый текст").fill("Посылка доставлена");
  await action(area, "Сохранить исправление");
  try {
    await expect(area.getByRole("article")).toContainText("Посылка доставлена");
  } finally { release(); }
  await expect(area).toContainText("Сохранена версия 2");
  await expect(button(area, "Исправить")).toBeEnabled();
  await expect(area.getByRole("article")).toContainText("Посылка доставлена");
});

routedTest("stale snapshots stay hidden while an unrelated entry keeps its local draft", async ({page, recovery}) => {
  const store = recovery.store;
  const b = store.saveMemory({kind: "episodic", content: "Запись Б"});
  const previous = store.getKnowledgeSnapshot();
  store.saveMemory({kind: "working", content: "Запись A"});
  let outdated = false;
  await page.route("**/api/v1/knowledge", route => outdated ? route.fulfill({json: previous}) : route.continue());
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  const card = area.getByRole("article").filter({hasText: "Запись A"});
  await action(card, "Исправить");
  await card.getByLabel("Новый текст").fill("Несохранённая правка A");
  outdated = true;
  store.changeMemory(b.id, {version: 1, action: "correct", expectedVersion: 1, content: "Новое значение Б"}, "default", "internal");
  await expect(area).toContainText("Записи скрыты");
  await expect(area).not.toContainText("Запись Б");
  await expect(area.getByRole("article")).toHaveCount(0);
  outdated = false;
  await action(area, "Обновить записи");
  await expect(area).toContainText("Новое значение Б");
  await expect(card.getByLabel("Новый текст")).toHaveValue("Несохранённая правка A");
  await action(card, "Сохранить исправление");
  await expect(area).toContainText("Сохранена версия 2");
});

for (const lost of [false, true]) {
  routedTest(`a stale 200 cannot restore a withdrawn entry after a ${lost ? "lost" : "successful"} response`, async ({page, recovery}) => {
    recovery.store.saveMemory({kind: "working", content: "Текст из старого снимка"});
    const previous = recovery.store.getKnowledgeSnapshot();
    const snapshot = recovery.store.getOverview();
    let stale = false;
    await page.route("**/api/v1/overview", route => stale ? route.fulfill({json: snapshot}) : route.continue());
    await page.route("**/api/v1/knowledge", route => stale ? route.fulfill({json: previous}) : route.continue());
    await page.route("**/knowledge/memory/*/changes", async route => {
      stale = true;
      const reply = await route.fetch();
      expect(reply.status()).toBe(200);
      if (lost) await route.fulfill({status: 503, json: {error: "Ответ утерян"}});
      else await route.fulfill({response: reply});
    });
    await page.goto(recovery.base + "/#knowledge");
    const area = panel(page);
    await action(area, "Отозвать");
    await action(page.getByRole("dialog"), "Отозвать запись");
    await expect(area).toContainText("Записи скрыты");
    await expect(area).not.toContainText("Текст из старого снимка");
    await action(area, "История");
    await expect(area.getByRole("listitem")).toContainText("Отозвана");
    stale = false;
    await action(area, "Обновить записи");
    await expect(area).toContainText("Активных записей пока нет.");
  });
}

routedTest("an unavailable changes endpoint cannot permanently hide a live entry or block document work", async ({page, recovery}) => {
  recovery.store.saveMemory({kind: "working", content: "Действующая версия"});
  let unavailable = true;
  await page.route("**/knowledge/memory/*/changes", route => route.fulfill({status: 404, json: {error: "Маршрут недоступен"}}));
  await page.route("**/knowledge/memory/*/history", route => unavailable
    ? route.fulfill({status: 503, json: {error: "Попробуйте позднее"}}) : route.continue());
  await page.goto(recovery.base + "/#knowledge");
  const area = panel(page);
  await action(area, "Исправить");
  await area.getByLabel("Новый текст").fill("Отклонённая правка");
  await action(area, "Сохранить исправление");
  await expect(area).toContainText("Записи скрыты");
  await expect(button(page, "Коллекция")).toBeEnabled();
  unavailable = false;
  await action(area, "Обновить записи");
  await expect(area.getByRole("article")).toContainText("Действующая версия");
  await expect(button(area, "Исправить")).toBeEnabled();
});
