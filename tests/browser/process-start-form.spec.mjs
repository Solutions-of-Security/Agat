import { createHash } from "node:crypto";
import { launchReviewContent } from "../../apps/coordinator/dist/model-review-contract.js";
import { expect } from "@playwright/test";
import { routedTest, test } from "./isolated-coordinator.mjs";

function publish(store) {
  const form = {
    title: "Заявка на проверку", description: "Подготовим сводку за выбранный день.",
    resultExample: "Заявка А. Проверено 7 строк.\nПример <strong>не выполняется</strong>.",
    fields: [
      {id: "request", type: "text", label: "Номер заявки", required: true},
      {id: "kind", type: "select", label: "Набор данных", required: true, options: ["План", "Факт"]},
      {id: "rows", type: "number", label: "Строк", required: true},
      {id: "asOf", type: "date", label: "На дату", required: true},
      {id: "details", type: "textarea", label: "Пояснения", required: false},
      {id: "checked", type: "checkbox", label: "Источник проверен", required: true},
    ],
  };
  const node = (id, type, x, config = {}) => ({id, type, name: id, position: {x, y: 20}, config});
  const graph = {nodes: [node("start", "start", 0, {inputForm: form}),
    node("summary", "transform", 240, {template: "Заявка {{ json.request }} · {{ json.rows }}"}), node("end", "end", 480)],
    edges: [{id: "a", source: "start", target: "summary", branch: "default"},
      {id: "b", source: "summary", target: "end", branch: "default"}]};
  const {id} = store.createProcess({name: "Сводка по заявке", graph});
  store.publishProcess(id);
  return {id, graph};
}

async function open(page, base, id) {
  await page.goto(base + "/#processes?processId=" + id);
  await page.getByRole("button", {name: "Запустить процесс", exact: true}).click();
  return page.getByRole("dialog", {name: "Запустить процесс", exact: true});
}

test("launch from a published form checks typed fields and pins its result to the displayed version", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {id, graph} = publish(store);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const dialog = await open(page, base, id);
  const group = dialog.getByRole("group", {name: "Заявка на проверку"});
  const send = dialog.getByRole("button", {name: "Выполнить сейчас"});
  await expect(group).toBeVisible();
  await expect(dialog).toContainText("Сводка по заявке · версия 1");
  await expect(dialog.locator("textarea[name=input],input[type=file]")).toHaveCount(0);
  await expect(send).toBeDisabled();
  await group.getByLabel("Номер заявки").fill("  ");
  await expect(group.getByRole("alert")).toContainText("обязательное поле");
  await group.getByLabel("Номер заявки").fill("А");
  await group.getByLabel("Набор данных").selectOption("Факт");
  await group.getByLabel("Строк").fill("9007199254740993");
  await expect(group.getByRole("alert")).toContainText("целое число");
  await group.getByLabel("Строк").fill("0");
  await group.getByLabel("На дату").fill("2028-02-29");
  await group.getByLabel("Пояснения").fill("Есть вопросы");
  await expect(send).toBeDisabled();
  await group.getByLabel("Источник проверен").press("Space");
  await dialog.getByText("Пример результата", {exact: true}).click();
  await expect(dialog.getByText("Пример <strong>")).toBeVisible();
  await expect(dialog.locator(".process-start-example strong")).toHaveCount(0);
  await expect(send).toBeEnabled();
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await dialog.locator(".process-start-form").screenshot({path: info.outputPath("published-form.png"), scale: "css"});

  // A different operator publishes a free-text version while this form is open.
  graph.nodes[0].config = {inputTemplate: "Новая инструкция"};
  store.updateProcess(id, {name: "Новая версия", graph});
  store.publishProcess(id);
  const started = page.waitForResponse(r => r.url().endsWith("/processes/" + id + "/start") && r.request().method() === "POST");
  await send.click();
  const response = await started;
  expect(response.status()).toBe(201);
  const {runId} = await response.json();
  await expect(dialog).toBeHidden();
  expect(store.listProcessInstances()).toMatchObject([{processVersion: 1, status: "completed", runId}]);
  const run = store.getRun(runId);
  expect(JSON.parse(run.input)).toEqual({request: "А", kind: "Факт", rows: 0, asOf: "2028-02-29", details: "Есть вопросы", checked: true});
  expect(run.stages[0].output).toBe("Заявка А · 0");
  expect(errors).toEqual([]);
});

routedTest("mismatched input schemas cannot fall through to raw text and retry loads the pinned version", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {id} = publish(store);
  let requests = 0;
  await page.route("**/processes/" + id + "/versions/1", async route => {
    const response = await route.fetch();
    const version = await response.json();
    requests++;
    const start = version.graph.nodes[0];
    if (requests === 1) version.version = 2;
    if (requests === 2) start.config.inputForm.fields[0].type = "unsupported";
    if (requests === 3) version.graph.nodes = [];
    if (requests === 4) delete start.config;
    if (requests === 5) start.config.inputForm.title = {};
    if (requests === 6) start.config.inputForm.resultExample = {};
    if (requests === 7) version.graph.requiredKnowledgeCollectionIds = "oops";
    if (requests === 8) version.name = "Д".repeat(80);
    return route.fulfill({response, json: version});
  });
  const dialog = await open(page, base, id);
  const retry = dialog.getByRole("button", {name: "Повторить загрузку входных данных"});
  for (let count = 1; count <= 7; count++) {
    await expect(retry).toBeVisible();
    await expect.poll(() => requests).toBe(count);
    await expect(dialog.locator("textarea[name=input],input[type=file],input[name=input]")).toHaveCount(0);
    await expect(dialog.getByRole("button", {name: "Выполнить сейчас"})).toBeDisabled();
    await retry.click();
  }
  await expect(dialog.getByLabel("Номер заявки")).toBeVisible();
  await expect(dialog.getByRole("button", {name: "Выполнить сейчас"})).toBeDisabled();
  expect(requests).toBe(8);
  const close = dialog.getByRole("button", {name: "Закрыть", exact: true});
  await expect(close).toBeInViewport({ratio: 1});
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await close.click();
  await expect(dialog).toBeHidden();
  expect(store.listProcessInstances()).toHaveLength(0);
});

routedTest("only the selected version's readiness can show recipients and editing revokes consent", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {id} = publish(store);
  const requests = [];
  await page.route("**/processes/" + id + "/versions/1", async route => {
    const response = await route.fetch();
    const version = await response.json();
    version.graph.requiredKnowledgeCollectionIds = ["published-source"];
    version.graph.nodes.find(node => node.type === "start").config.inputForm.fields.push(
      {id: "table", label: "Таблица", type: "file", format: "csv", required: false});
    await route.fulfill({response, json: version});
  });
  await page.route("**/processes/" + id + "/preflight", async route => {
    const payload = route.request().postDataJSON();
    requests.push(payload);
    // The source and recipients are synthetic. No model or run is invoked.
    const response = await route.fetch({postData: {...payload, knowledgeCollectionIds: []}});
    const value = await response.json();
    if (requests.length === 1) value.version = 2;
    if (requests.length === 2) value.processId = "different";
    value.externalModels = [{reference: "sample", name: "Пример", recipient: "Приёмник"}];
    await route.fulfill({response, json: value});
  });
  const dialog = await open(page, base, id);
  await dialog.getByLabel("Номер заявки").fill("Заявка");
  await dialog.getByLabel("Набор данных").selectOption("План");
  await dialog.getByLabel("Строк").fill("1");
  await dialog.getByLabel("На дату").fill("2026-01-01");
  await dialog.getByLabel("Источник проверен").check();
  const submit = dialog.getByRole("button", {name: "Выполнить сейчас"});
  const consent = dialog.getByLabel("Разрешаю передачу публичного контекста");
  const check = dialog.getByRole("button", {name:"Проверить передачу", exact:true});
  const hash = text => createHash("sha256").update(text).digest("hex");
  await page.route("**/processes/" + id + "/start/model-review", async route => {
    // Keep the preview consistent with the synthetic recipient above.
    const request = route.request();
    const projectId = request.headers()["x-agat-project-id"];
    const preview = {projectId, processId:id, version:1, policyRevision:0,
      input:request.postDataJSON().input, requestSha256:hash(request.postData()), reviewId:hash("fixture"),
      recipients:[{agentId:"sample", agentName:"Пример", systemPrompt:"Проверить", recipient:"Приёмник",
        reference:"sample", endpoint:"https://provider.invalid/v1", provider:"openai-compatible", model:"test"}]};
    await route.fulfill({headers:{"content-location":new URL(request.url()).pathname, "x-agat-project-id":projectId},
      json:{...preview, reviewSha256:hash(launchReviewContent(preview))}});
  });
  for (const count of [1, 2]) {
    await expect.poll(() => requests.length).toBe(count);
    await expect(dialog.getByRole("alert")).toContainText("другому процессу или версии");
    await expect(submit).toBeDisabled();
    await expect(consent).toHaveCount(0);
    await expect(check).toHaveCount(0);
    await dialog.getByRole("button", {name: "Проверить снова", exact: true}).click();
  }
  await check.click();
  await consent.check();
  await expect(consent).toBeChecked();
  await dialog.getByLabel("Пояснения").fill("Другой ответ");
  await expect(consent).toHaveCount(0);
  const attachment = dialog.locator('input[type="file"]');
  for (const contents of ["a,b", "c,d"]) {
    await check.click();
    await consent.check();
    await attachment.setInputFiles({name: "table.csv", mimeType: "text/csv", buffer: Buffer.from(contents)});
    await expect(consent).toHaveCount(0);
    await expect(check).toBeEnabled();
  }
  await check.click();
  await consent.check();
  await dialog.getByRole("button", {name: "Убрать файл из поля «Таблица»"}).click();
  await expect(consent).toHaveCount(0);
  await expect(check).toBeEnabled();
  expect(requests).toHaveLength(3);
  for (const payload of requests) expect(payload).toMatchObject({version: 1, knowledgeCollectionIds: ["published-source"]});
  expect(store.listProcessInstances()).toHaveLength(0);
});
