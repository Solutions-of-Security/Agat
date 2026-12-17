import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const title = page => page.getByLabel("Название процесса", { exact: true });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const notice = page => page.locator(".process-draft-conflict");

async function fixture(request) {
  const name = "Совместная работа " + randomUUID().slice(0, 8);
  const graph = {
    nodes: [
      { id: "start", type: "start", name: "Вход", position: { x: 10, y: 80 }, config: {} },
      { id: "end", type: "end", name: "Итог", position: { x: 380, y: 80 }, config: {} },
    ],
    edges: [{ id: "finish", source: "start", target: "end", branch: "default" }],
  };
  const created = await request.post("/api/v1/processes", { data: { name, description: "Исходный текст", graph } });
  expect(created.ok(), await created.text()).toBe(true);
  const initial = await created.json();
  const url = "/api/v1/processes/" + initial.id;
  const read = async () => (await request.get(url)).json();
  const open = async page => {
    await page.goto("/#processes?processId=" + initial.id);
    await expect(title(page)).toHaveValue(name);
  };
  const update = async (doc, change) => {
    const response = await request.patch(url, { data: { name: doc.name, description: doc.description, graph: doc.draftGraph,
      expectedDraftRevision: doc.draftRevision, ...change } });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  return { initial, url, read, open, update, name };
}

test("two open editors keep the original draft across overview updates and recover from a stale save", async ({ page, context, request }, info) => {
  const { initial, url, read, open, update, name } = await fixture(request);
  const other = await context.newPage();
  await Promise.all([open(page), open(other)]);
  const writes = [];
  page.on("request", req => {
    if (req.method() === "PATCH" && req.url().endsWith(url)) writes.push(req.postDataJSON());
  });
  const remote = name + " другой вкладки";
  await title(other).fill(remote);
  await title(other).press("Control+s");
  await expect.poll(async () => (await read()).name).toBe(remote);
  const latest = await update(await read(), { description: "Описание на сервере", isTemplate: true,
    graph: { ...initial.draftGraph, allowPartialStart: true } });
  await expect(page.locator(".process-mobile-select option:checked")).toHaveText(remote);
  await expect(notice(page)).toContainText("другая версия", { timeout: 20_000 });
  await expect(title(page)).toHaveValue(name);
  const lost = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === "PATCH");
  await title(page).fill(name + " моя");
  const rejected = await lost;
  expect(rejected.status()).toBe(409);
  expect((await rejected.json()).code).toBe("PROCESS_DRAFT_CONFLICT");
  expect(writes[0]).toMatchObject({ expectedDraftRevision: initial.draftRevision, description: initial.description, isTemplate: false });
  expect(writes[0].graph.allowPartialStart).not.toBe(true);
  await expect(notice(page)).toContainText("Автосохранение остановлено");
  await expect(button(page, "Опубликовать")).toBeDisabled();
  await title(page).fill(name + " моя 2");
  await title(page).press("Control+s");
  await expect(title(page)).toHaveValue(name + " моя 2");
  await expect(notice(page).getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize().width);
  const actions = await notice(page).getByRole("button").evaluateAll(elements => elements.map(el => {
    const r = el.getBoundingClientRect();
    return r.height >= 44 && r.width >= 44 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }));
  expect(actions).toEqual([true, true]);
  await page.screenshot({ path: info.outputPath("draft-conflict.png"), scale: "css" });
  await button(page, "Загрузить свежую").click();
  const dialog = page.getByRole("dialog", { name: "Загрузить свежий черновик?" });
  await button(dialog, "Отмена").click();
  await expect(title(page)).toHaveValue(name + " моя 2");
  const download = page.waitForEvent("download");
  await button(page, "Скачать мою копию").click();
  const local = JSON.parse(await readFile(await (await download).path(), "utf8"));
  expect(local).toEqual({ name: name + " моя 2", description: initial.description, graph: initial.draftGraph, isTemplate: false });

  await page.route("**" + url, route => route.fulfill({ status: 503, json: { error: "Нет связи" } }), { times: 1 });
  await button(page, "Загрузить свежую").press("Enter");
  await button(dialog, "Заменить мою копию").press("Enter");
  await expect(notice(page)).toContainText("Нет связи");
  await expect(title(page)).toHaveValue(name + " моя 2");
  expect(writes).toHaveLength(1);
  expect(await read()).toEqual(latest);
  await button(page, "Загрузить свежую").press("Enter");
  await button(dialog, "Заменить мою копию").press("Enter");
  await expect(title(page)).toHaveValue(remote);
  await expect(notice(page)).toHaveCount(0);
  await title(page).fill(name + " после сверки");
  await title(page).press("Control+s");
  await expect.poll(async () => (await read()).name).toBe(name + " после сверки");
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ expectedDraftRevision: latest.draftRevision, isTemplate: true,
    description: latest.description, graph: { allowPartialStart: true } });
});

test("a change between saving and publishing cannot publish another user's work", async ({ page, request }) => {
  const { initial, name, url, open, update, read } = await fixture(request);
  await open(page);
  let protectedRevision;
  let own;
  const intercepted = page.waitForResponse(r => r.url().endsWith(url + "/publish"));
  await page.route("**" + url + "/publish", async route => {
    protectedRevision = route.request().postDataJSON().expectedDraftRevision;
    own = await read();
    await update(own, { name: name + " чужое" });
    await route.continue();
  }, { times: 1 });
  await title(page).fill(name + " своё");
  await button(page, "Опубликовать").click();
  expect((await intercepted).status()).toBe(409);
  expect(own.name).toBe(name + " своё");
  expect(protectedRevision).toBe(own.draftRevision);
  expect(protectedRevision).not.toBe(initial.draftRevision);
  await expect(notice(page)).toContainText("Автосохранение остановлено");
  await expect(title(page)).toHaveValue(own.name);
  await expect(button(page, "Опубликовать")).toBeDisabled();
  expect(await read()).toMatchObject({ name: name + " чужое", publishedVersion: 0, versions: [] });
  await button(page, "Загрузить свежую").click();
  await button(page.getByRole("dialog"), "Отмена").click();
  await expect(title(page)).toHaveValue(own.name);
  await button(page, "Загрузить свежую").click();
  await button(page.getByRole("dialog"), "Заменить мою копию").click();
  await expect(title(page)).toHaveValue(name + " чужое");
  await button(page, "Опубликовать").click();
  await expect.poll(async () => (await read()).publishedVersion).toBe(1);
  await title(page).fill(name + " согласованное");
  await button(page, "Новая версия").click();
  await expect.poll(async () => (await read()).publishedVersion).toBe(2);
  expect((await read()).name).toBe(name + " согласованное");
});

test("edits during a pending save are sent once against the last successful revision", async ({ page, request }) => {
  const { initial, name, url, open, read } = await fixture(request);
  await open(page);
  const writes = [];
  const gate = Promise.withResolvers();
  const held = Promise.withResolvers();
  await page.route("**" + url, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) {
      const response = await route.fetch();
      held.resolve(await response.json());
      await gate.promise;
      await route.fulfill({ response });
    } else await route.continue();
  });
  try {
    await title(page).fill(name + " A");
    await title(page).press("Control+s");
    const saved = await held.promise;
    expect(saved.name).toBe(name + " A");
    await title(page).fill(name + " Б");
    await title(page).press("Control+s");
    await title(page).press("Control+s");
    gate.resolve();
    await expect.poll(async () => (await read()).name).toBe(name + " Б");
    await expect(button(page, "Опубликовать")).toBeEnabled();
    await button(page, "Опубликовать").click();
    await expect.poll(async () => (await read()).publishedVersion).toBe(1);
    expect(writes.map(write => write.expectedDraftRevision)).toEqual([initial.draftRevision, saved.draftRevision]);
    await expect(notice(page)).toHaveCount(0);
  } finally { gate.resolve(); }
});

test("publication without local edits checks the loaded revision even after an unrelated refresh", async ({ page, request }) => {
  const { initial, name, url, open, read, update } = await fixture(request);
  await open(page);
  const remote = await update(initial, { name: name + " в новой вкладке" });
  await expect(notice(page)).toContainText("другая версия", { timeout: 20_000 });
  const sent = page.waitForResponse(r => r.url().endsWith(url + "/publish"));
  await button(page, "Опубликовать").click();
  const denied = await sent;
  expect(denied.status()).toBe(409);
  expect(denied.request().postDataJSON()).toEqual({ expectedDraftRevision: initial.draftRevision });
  expect(await read()).toEqual(remote);
  await expect(title(page)).toHaveValue(initial.name);
});

test("an older replica cannot turn a save into an unconditional publication or replace local edits", async ({ page, request }) => {
  const { name, url, open, read } = await fixture(request);
  await open(page);
  const writes = [];
  page.on("request", req => {
    if (req.url().includes(url) && ["PATCH", "POST"].includes(req.method())) writes.push(req.method());
  });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  await page.route("**" + url, async route => {
    const response = await route.fetch();
    const json = await response.json();
    delete json.draftRevision;
    started.resolve();
    await gate.promise;
    await route.fulfill({ response, json });
  }, { times: 1 });
  await title(page).fill(name + " правка");
  try {
    await button(page, "Опубликовать").click();
    await started.promise;
    await title(page).fill(name + " дополнительная правка");
    await title(page).press("Control+s");
  } finally { gate.resolve(); }
  await expect(notice(page)).toContainText("не поддерживает проверку");
  await expect(button(page, "Опубликовать")).toBeDisabled();
  expect((await read()).publishedVersion).toBe(0);
  await page.route("**" + url, async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.id = "different-process";
    await route.fulfill({ response, json });
  }, { times: 1 });
  await button(page, "Загрузить свежую").click();
  await button(page.getByRole("dialog"), "Заменить мою копию").click();
  await expect(notice(page)).toContainText("Не удалось проверить ревизию");
  await expect(title(page)).toHaveValue(name + " дополнительная правка");
  expect(writes).toEqual(["PATCH"]);
});

test("a save error provides a download and a cancellable exit, then retries against the original version", async ({ page, request }) => {
  const { name, url, read, open, initial } = await fixture(request);
  await open(page);
  await page.route("**" + url, route => route.fulfill({ status: 503, json: { error: "Запись недоступна" } }), { times: 1 });
  await title(page).fill(name + " офлайн");
  await title(page).press("Control+s");
  await expect(notice(page)).toContainText("Запись недоступна");
  await page.getByLabel("Открыть меню профиля").click();
  await button(page, "Выйти").click();
  await button(page.getByRole("dialog", { name: "Закрыть мою копию?" }), "Отмена").press("Enter");
  await expect(title(page)).toHaveValue(name + " офлайн");
  const download = page.waitForEvent("download");
  await button(page, "Скачать мою копию").click();
  expect(JSON.parse(await readFile(await (await download).path(), "utf8")).name).toBe(name + " офлайн");
  expect(await read()).toEqual(initial);
  const retry = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === "PATCH");
  await button(page, "Повторить сохранение").click();
  const response = await retry;
  expect(response.request().postDataJSON().expectedDraftRevision).toBe(initial.draftRevision);
  expect(response.ok()).toBe(true);
  await expect(notice(page)).toHaveCount(0);
  expect((await read()).name).toBe(name + " офлайн");
});

test("a delayed recovery never overwrites text entered after confirmation", async ({ page, request }) => {
  const { name, initial, url, open, read, update } = await fixture(request);
  await open(page);
  const remote = await update(initial, { name: name + " сервер" });
  await title(page).fill(name + " местный");
  await title(page).press("Control+s");
  await expect(notice(page)).toContainText("Автосохранение остановлено");
  const gate = Promise.withResolvers();
  const pending = Promise.withResolvers();
  await page.route("**" + url, async route => {
    const response = await route.fetch();
    pending.resolve();
    await gate.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await button(page, "Загрузить свежую").click();
    await button(page.getByRole("dialog"), "Заменить мою копию").click();
    await pending.promise;
    await title(page).fill(name + " пока шла загрузка");
  } finally { gate.resolve(); }
  await expect(notice(page)).toContainText("Во время загрузки вы изменили черновик");
  await expect(title(page)).toHaveValue(name + " пока шла загрузка");
  expect(await read()).toEqual(remote);
});

for (const feature of ["save", "publish"]) {
  test("a missing revision in the response to " + feature + " blocks further writes and guards the only copy", async ({ page, request }) => {
    const { url, name, open, read } = await fixture(request);
    await open(page);
    await page.route("**" + url + (feature === "save" ? "" : "/publish"), async route => {
      const response = await route.fetch();
      const json = await response.json();
      delete json.draftRevision;
      await route.fulfill({ response, json });
    }, { times: 1 });
    await title(page).fill(name + " пример");
    await button(page, "Опубликовать").click();
    await expect(notice(page)).toContainText("не поддерживает проверку");
    await expect(page.getByRole("button", { name: /^(Опубликовать|Новая версия)$/ })).toBeDisabled();
    await button(page, "Загрузить свежую").click();
    await button(page.getByRole("dialog"), "Отмена").click();
    await expect(title(page)).toHaveValue(name + " пример");
    expect((await read()).publishedVersion).toBe(feature === "save" ? 0 : 1);
  });
}

test("an incomplete recovery before a write conflict blocks all writes until a verified reload", async ({ page, request }) => {
  const { name, initial, url, open, update, read } = await fixture(request);
  await open(page);
  const remote = await update(initial, { name: name + " новое", description: "Новое описание" });
  await expect(notice(page)).toContainText("другая версия", { timeout: 20_000 });
  const writes = [];
  page.on("request", req => { if (req.url().includes(url) && req.method() !== "GET") writes.push(req.method()); });
  for (const damage of [doc => delete doc.draftRevision, doc => delete doc.description,
    doc => { doc.draftGraph.requiredTools = "broken"; }, doc => delete doc.draftGraph.nodes[0].config]) {
    const json = structuredClone(remote);
    damage(json);
    await page.route("**" + url, route => route.fulfill({ status: 200, json }), { times: 1 });
    const response = page.waitForResponse(r => r.url().endsWith(url));
    await button(page, "Загрузить свежую").click();
    await response;
    await expect(notice(page)).toContainText("Не удалось проверить ревизию");
    await expect(title(page)).toHaveValue(name);
    await expect(button(page, "Опубликовать")).toBeDisabled();
    await expect(title(page)).not.toBeEditable();
  }
  const downloaded = page.waitForEvent("download");
  await button(page, "Скачать мою копию").click();
  expect(JSON.parse(await readFile(await (await downloaded).path(), "utf8"))).toMatchObject({
    name, description: initial.description, graph: initial.draftGraph,
  });
  expect(writes).toEqual([]);
  await button(page, "Загрузить свежую").click();
  await expect(title(page)).toHaveValue(remote.name);
  await expect(title(page)).toBeEditable();
  await expect(notice(page)).toHaveCount(0);
  expect(await read()).toEqual(remote);
});

test("history traversal asks once for the conflicting copy and keeps the selected destination", async ({ request, page }) => {
  const { initial, name, open, update, read } = await fixture(request);
  await page.goto("/#overview");
  await expect(page.locator("main#overview")).toBeVisible();
  await open(page);
  const overview = await (await request.get("/api/v1/overview")).json();
  await page.route("**/api/v1/overview", route => route.fulfill({ json: overview }));
  const remote = await update(initial, { name: name + " чужое" });
  await title(page).fill(name + " своего окна");
  await title(page).press("Control+s");
  await expect(notice(page)).toContainText("Автосохранение остановлено");
  await page.goBack();
  const dialog = page.getByRole("dialog", { name: "Закрыть мою копию?" });
  await button(dialog, "Закрыть без сохранения").press("Enter");
  await expect(page.locator("main#overview")).toBeVisible();
  await expect(page).toHaveURL(/#overview$/);
  for (let i = 0; i < 2; i++) {
    if (i) {
      await page.goBack();
      await expect(page.locator("main#overview")).toBeVisible();
    }
    const reopened = page.waitForResponse(r => r.url().endsWith("/processes/" + initial.id) && r.request().method() === "GET");
    await page.goForward();
    expect((await reopened).ok()).toBe(true);
    await expect(title(page)).toHaveValue(remote.name);
  }
  await page.unrouteAll({ behavior: "wait" });
  expect(await read()).toEqual(remote);
});
