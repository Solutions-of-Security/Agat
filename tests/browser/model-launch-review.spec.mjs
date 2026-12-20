import { expect, test } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";

const button = (root, name) => root.getByRole("button", {name, exact:true});
const consent = root => root.getByLabel("Разрешаю передачу публичного контекста");
const check = root => button(root, "Проверить передачу");
const review = root => root.getByRole("region", {name:"Передача внешней модели"});
const task = "Сверь итоги за март.";
const prompt = "Проверь числа и напиши краткий ответ.";
const name = "Сверка итогов";
const endpoint = "https://provider.invalid/v1";

function editor(store) {
  // Keep the queue intact. The browser never needs to call a real model.
  store.leaseServerModel = () => null;
  const model = store.modelConnections.create("default", {name:"Редакция", provider:"openai-compatible",
    endpoint, model:"draft", apiKey:"synthetic-browser-token", inputMicros:1, outputMicros:2, budgetMicros:1000}, "admin");
  return store.createAgent({name, model:model.reference, role:"Редактор", systemPrompt:prompt});
}

async function wizard(page, origin) {
  await page.goto(origin + "/#agents");
  await button(page, "Запустить агента " + name).click();
  const run = page.getByRole("dialog", {name:"Новый запуск"});
  await run.getByLabel("Название запуска", {exact:true}).fill(name);
  await run.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill(task);
  await button(run, "Далее: цепочка").click();
  await button(run, "Далее: проверка").click();
  return run;
}

async function preview(page, dialog, path) {
  const url = new URL(path + "/model-review", page.url()).href;
  // Chromium can discard a no-store body before a later response.json() call.
  // Read the real server response once, then pass it to the page unchanged.
  let request, modelReviewSha256;
  await page.route(url, async route => {
    request = route.request();
    const result = await route.fetch({maxRedirects:0, maxRetries:0});
    if (result.ok()) modelReviewSha256 = (await result.json()).reviewSha256;
    await route.fulfill({response:result});
  }, {times:1});
  const waiting = page.waitForResponse(r => r.request() === request && r.request().method() === "POST");
  await check(dialog).click();
  const response = await waiting;
  expect(response.status()).toBe(200);
  expect(modelReviewSha256).toMatch(/^[a-f0-9]{64}$/);
  await expect(review(dialog)).toContainText(prompt);
  await expect(review(dialog)).toContainText(endpoint);
  await expect(review(dialog)).toContainText(task);
  await expect(consent(dialog)).not.toBeChecked();
  return {request:response.request().postDataJSON(), modelReviewSha256};
}

async function launch(page, dialog, submit, path, expected) {
  const waiting = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "POST");
  await submit.click();
  const response = await waiting;
  expect(response.request().postDataJSON()).toEqual(expected);
  expect(response.ok()).toBe(true);
  await expect(dialog).not.toBeVisible();
}

test("a chain sends only the reviewed input and discards consent on edits or navigation", async ({page}, info) => {
  await withRemote(async ({store, origin}) => {
    editor(store);
    const run = await wizard(page, origin);
    const path = "/api/v1/runs";
    const submit = button(run, "Запустить");
    await expect(submit).toBeDisabled();
    await expect(consent(run)).toHaveCount(0);
    await run.locator("form").evaluate(form => form.requestSubmit());
    await preview(page, run, path);
    await expect(submit).toBeDisabled();
    await consent(run).check();
    await expect(submit).toBeEnabled();
    await expect(review(run)).not.toContainText("synthetic-browser-token");
    expect(await review(run).evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({path:info.outputPath("launch-review.png"), animations:"disabled", scale:"css"});
    await run.locator(".run-wizard__advanced summary").click();
    await run.getByRole("spinbutton").fill("51");
    await expect(consent(run)).toHaveCount(0);
    await expect(submit).toBeDisabled();
    await preview(page, run, path);
    await consent(run).check();
    await button(run, "Назад").click();
    await button(run, "Далее: проверка").click();
    await expect(consent(run)).toHaveCount(0);
    const expected = await preview(page, run, path);
    expect(expected.request.priority).toBe(51);
    expect(store.db.prepare("SELECT count(*) AS n FROM runs").get().n).toBe(0);
    await consent(run).check();
    await launch(page, run, submit, path, expected);
    expect(store.db.prepare("SELECT count(*) AS n FROM runs").get().n).toBe(1);
    expect(store.modelConnections.summary("default").calls).toEqual([]);
  });
});

test("a process previews extracted file text and requires a fresh review after replacement", async ({page}, info) => {
  await withRemote(async ({store, origin}) => {
    const agent = editor(store);
    const position = {x:0, y:0};
    const nodes = [{id:"start", type:"start", name:"Начало", position, config:{}},
      {id:"agent", type:"agent", name, position, config:{agentId:agent.id}},
      {id:"end", type:"end", name:"Конец", position, config:{}}];
    const edges = [{id:"a", source:"start", target:"agent", branch:"default"},
      {id:"b", source:"agent", target:"end", branch:"default"}];
    const {id} = store.createProcess({name, graph:{nodes, edges}});
    store.publishProcess(id);
    const path = "/api/v1/processes/" + id + "/start";
    await page.goto(origin + "/#processes?processId=" + id);
    await button(page, "Запустить процесс").click();
    const dialog = page.getByRole("dialog", {name:"Запустить процесс"});
    const submit = button(dialog, "Поставить в очередь");
    await dialog.getByLabel("Способ запуска").selectOption("queue");
    const input = dialog.locator("textarea[name=input]");
    await input.fill(task);
    const file = (text) => dialog.locator('input[type="file"]').setInputFiles({
      name:"march.txt", mimeType:"text/plain", buffer:Buffer.from(text),
    });
    await file("Итого 40");
    await expect(dialog.getByText("march.txt", {exact:true})).toBeVisible();
    await preview(page, dialog, path);
    await expect(review(dialog)).toContainText("Итого 40");
    await consent(dialog).check();
    await input.fill(task + " Проверь расчёт.");
    await expect(consent(dialog)).toHaveCount(0);
    await expect(submit).toBeDisabled();
    await preview(page, dialog, path);
    await consent(dialog).check();
    await dialog.getByRole("button", {name:/Удалить.*march.txt/}).click();
    await expect(consent(dialog)).toHaveCount(0);
    await file("Итого 41");
    await expect(dialog.getByText("march.txt", {exact:true})).toBeVisible();
    const expected = await preview(page, dialog, path);
    await expect(review(dialog)).toContainText("Итого 41");
    await expect(review(dialog)).not.toContainText("Итого 40");
    await expect(review(dialog)).toContainText("Проверь расчёт.");
    expect(expected.request.version).toBe(1);
    expect(expected.request.files[0].contentBase64).toBe(Buffer.from("Итого 41").toString("base64"));
    await consent(dialog).check();
    expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({path:info.outputPath("process-launch.png"), animations:"disabled", scale:"css"});
    await launch(page, dialog, submit, path, expected);
    expect(store.modelConnections.summary("default").calls).toEqual([]);
  });
});

test("the launch dialog rejects changed previews and ignores responses after leaving the step", async ({page}) => {
  await withRemote(async ({store, origin}) => {
    editor(store);
    const run = await wizard(page, origin);
    const path = "**/api/v1/runs/model-review";
    for (const change of [
      body => { body.recipients[0].systemPrompt = "Заменено"; },
      body => { body.requestSha256 = "a".repeat(64); },
      body => { body.projectId = "other"; },
    ]) {
      await page.route(path, async route => {
        const response = await route.fetch();
        const body = await response.json();
        change(body);
        await route.fulfill({response, json:body});
      }, {times:1});
      await check(run).click();
      await expect(review(run).getByRole("alert")).toContainText("Не удалось проверить");
      await expect(consent(run)).toHaveCount(0);
      await expect(button(run, "Запустить")).toBeDisabled();
    }
    await page.route(path, route => route.fulfill({status:502, json:{error:" "}}), {times:1});
    await check(run).click();
    await expect(review(run).getByRole("alert")).toHaveText("Не удалось проверить передачу.");
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    const done = Promise.withResolvers();
    await page.route(path, async route => {
      const response = await route.fetch();
      arrived.resolve();
      await release.promise;
      try { await route.fulfill({response}); } finally { done.resolve(); }
    }, {times:1});
    await check(run).click();
    await arrived.promise;
    try {
      await button(run, "Назад").click();
      await button(run, "Далее: проверка").click();
    } finally { release.resolve(); }
    await done.promise;
    await expect(consent(run)).toHaveCount(0);
    await expect(check(run)).toBeEnabled();
    expect(store.db.prepare("SELECT count(*) AS n FROM runs").get().n).toBe(0);
  });
});

test("changing the active project closes the reviewed chain without sending its data", async ({page}) => {
  await withRemote(async ({store, origin}) => {
    editor(store);
    store.createProject({id:"other", name:"Другой проект"});
    const run = await wizard(page, origin);
    await preview(page, run, "/api/v1/runs");
    await consent(run).check();
    await page.getByLabel("Активный проект").selectOption("other", {force:true});
    await expect(run).not.toBeVisible();
    await expect(page.getByRole("region", {name:"Передача внешней модели"})).toHaveCount(0);
    expect(store.db.prepare("SELECT count(*) AS n FROM runs").get().n).toBe(0);
  });
});
