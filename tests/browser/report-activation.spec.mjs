import { expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { getInternalReportPack } from "../../apps/coordinator/dist/process-packs.js";
import { test } from "./isolated-coordinator.mjs";

async function prepare(page, {store, base}) {
  const v4 = getInternalReportPack(4), v1 = getInternalReportPack(1);
  const collection = store.createKnowledgeCollection({name: "Table", embeddingModel: "embeddinggemma"});
  const csv = await readFile(new URL("../../docs/examples/report-pilot-2026-12-13/departments.csv", import.meta.url));
  await store.uploadKnowledgeDocument(collection.id, {name: "sample.csv", mediaType: "text/csv", contentBase64: csv.toString("base64")});
  const node = store.registerNode({name: "local", platform: "test", models: [v4.defaults.model], embeddingModels: ["embeddinggemma"]});
  const lease = store.leaseKnowledgeEmbedding(node.id);
  store.completeKnowledgeEmbedding(node.id, lease.leaseId, lease.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
  const current = store.installProcessPack(v4.id, {version: 4, manifestSha256: v4.manifestSha256, model: v4.defaults.model,
    knowledgeCollectionIds: [collection.id]}).installation;
  store.installProcessPack(v1.id, {version: 1, manifestSha256: v1.manifestSha256, model: v1.defaults.model});
  const submissions = [];
  page.on("request", req => {
    if (req.method() === "POST" && /\/processes\/[^/]+\/(report-tasks|start)$/.test(new URL(req.url()).pathname)) {
      submissions.push({path: new URL(req.url()).pathname, body: req.postDataJSON()});
    }
  });
  await page.goto(base + "/#processes?packId=internal-report");
  const dialog = page.getByRole("dialog", {name: "Новый процесс"});
  const form = dialog.getByRole("region", {name: "Задание для отчёта"});
  const version = dialog.getByLabel("Версия пакета");
  const question = form.getByLabel("Вопрос для отчёта");
  const mode = form.getByLabel("Режим запуска отчёта");
  const queue = form.getByRole("button", {name: /Поставить отчёт в очередь/});
  const switchBack = dialog.getByRole("button", {name: "Переключить на v4"});
  const refresh = dialog.getByRole("region", {name: "Готовность сценария"}).getByRole("button", {name: "Проверить снова"});
  const deactivate = () => store.activateProcessPack(v1.id, {version: 1, manifestSha256: v1.manifestSha256,
    expectedActiveManifestSha256: v4.manifestSha256});
  await expect(form.getByRole("button", {name: "Заполнить пример"})).toBeEnabled();
  return {current, dialog, form, version, question, mode, queue, switchBack, refresh, submissions, deactivate};
}

test("the same report keeps its fields after external deactivation and local reactivation", async ({page, recovery}) => {
  const {current, form, question, mode, queue, refresh, switchBack, submissions, deactivate, version} = await prepare(page, recovery);
  await form.getByRole("button", {name: "Заполнить пример"}).click();
  await question.fill("Сравнить по двум месяцам");
  await form.getByLabel("Группа", {exact: true}).fill("Моя группа");
  await form.getByLabel("Требования к отчёту").fill("Не включать приложения");
  await mode.selectOption("queue");
  await expect(queue).toBeEnabled();
  deactivate();
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  await expect(question).toHaveValue("Сравнить по двум месяцам");
  await expect(queue).toBeDisabled();
  await expect(form).toContainText("Верните v4");
  await expect(form.getByRole("button", {name: "Продолжить со своими данными"})).toHaveCount(0);
  await switchBack.click();
  await expect(queue).toBeEnabled();
  await expect(question).toHaveValue("Сравнить по двум месяцам");
  await expect(form.getByLabel("Группа", {exact: true})).toHaveValue("Моя группа");
  await expect(form.getByLabel("Требования к отчёту")).toHaveValue("Не включать приложения");
  await expect(mode).toHaveValue("queue");
  await expect(version).toHaveValue("4");
  expect(submissions).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toMatch(/Сравнить по двум|Моя группа|Не включать/);
  await queue.click();
  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0].path).toBe("/api/v1/processes/" + current.processId + "/report-tasks");
  expect(submissions[0].body.expectedExample).toBe("requests-csv.v1");
  expect(submissions[0].body.input).toContain("Сравнить по двум");
});

test("changing the selected version requires consent to discard a different report draft", async ({page, recovery}) => {
  const {dialog, version, question, submissions} = await prepare(page, recovery);
  await question.fill("Сохранить в этой форме");
  await version.selectOption("1");
  const confirm = page.getByRole("dialog", {name: "Сменить версию и очистить поля?"});
  await confirm.getByRole("button", {name: "Остаться в форме"}).click();
  await expect(version).toHaveValue("4");
  await expect(question).toHaveValue("Сохранить в этой форме");
  await version.selectOption("1");
  await confirm.getByRole("button", {name: "Сменить версию"}).click();
  await expect(dialog.getByRole("heading", {name: "Учебный пример"})).toBeVisible();
  await expect(question).toHaveCount(0);
  await version.selectOption("4");
  await expect(question).toHaveValue("");
  expect(submissions).toEqual([]);
});

test("an unconfirmed sample keeps the same request across deactivation, reload and retry", async ({page, recovery}) => {
  const {form, version, mode, queue, question, switchBack, submissions, deactivate, current} = await prepare(page, recovery);
  await form.getByRole("button", {name: "Заполнить пример"}).click();
  await mode.selectOption("queue");
  await page.route("**/report-tasks", route => route.abort(), {times: 1});
  await queue.click();
  await expect(form.getByRole("button", {name: "Проверить отправку"})).toBeEnabled();
  expect(submissions).toHaveLength(1);
  deactivate();
  await page.reload();
  await expect(version).toHaveValue("1");
  const receipt = page.waitForResponse(response => response.url().endsWith("/requests/" + submissions[0].body.requestId));
  await version.selectOption("4");
  expect((await receipt).ok()).toBeTruthy();
  await expect(form).toContainText("Верните v4");
  await expect(question).toHaveValue("");
  await question.fill("Не отправлять как новую задачу");
  await mode.selectOption("queue");
  await expect(queue).toBeDisabled();
  await question.clear();
  await switchBack.click();
  await form.getByRole("button", {name: "Восстановить пример"}).click();
  await expect(queue).toBeEnabled();
  const response = page.waitForResponse(res => res.url().endsWith("/report-tasks"));
  await queue.click();
  expect((await response).status()).toBe(201);
  expect(submissions).toHaveLength(2);
  const [a, b] = submissions;
  expect(b.path).toBe("/api/v1/processes/" + current.processId + "/report-tasks");
  expect(b.body.requestId).toBe(a.body.requestId);
  expect(b.body.submissionId).not.toBe(a.body.submissionId);
  expect(b.body.expectedExample).toBe("requests-csv.v1");
  expect(b.body.input).toBe(a.body.input);
});

test("queued manual input cannot silently switch between pilot and history after a pack conflict", async ({page, recovery}) => {
  const {dialog, form, question, mode, queue, switchBack, submissions, deactivate} = await prepare(page, recovery);
  await question.fill("Мой отчёт");
  for (const value of ["CSV", "Месяц", "Отдел", "Бухгалтерия", "Январь", "Февраль", "Заявки"]) {
    await form.getByPlaceholder(value, {exact: true}).fill(value);
  }
  await mode.selectOption("queue");
  await expect(queue).toBeEnabled();
  deactivate();
  const response = page.waitForResponse(res => res.url().endsWith("/report-tasks"));
  await queue.click();
  expect((await response).status()).toBe(409);
  await expect(switchBack).toBeEnabled();
  await expect(question).toHaveValue("Мой отчёт");
  await expect(queue).toBeDisabled();
  await form.getByRole("button", {name: "Продолжить вне пилота"}).click();
  await expect(queue).toBeEnabled();
  await expect(queue).toHaveText(/вне пилота/);
  await switchBack.click();
  await expect(dialog.getByText(/Активная версия пакета: v4/)).toBeVisible();
  await expect(queue).toBeDisabled();
  await expect(question).toHaveValue("Мой отчёт");
  await form.getByRole("button", {name: "Продолжить в пилоте"}).click();
  await expect(queue).toBeEnabled();
  expect(submissions).toHaveLength(1);
});

test("the original receipt can still open after another version takes over while the POST is in flight", async ({page, recovery}) => {
  const {form, mode, queue, refresh, version, switchBack, submissions, deactivate} = await prepare(page, recovery);
  await form.getByRole("button", {name: "Заполнить пример"}).click();
  await mode.selectOption("queue");
  let resume;
  const hold = new Promise(resolve => { resume = resolve; });
  let receipt;
  await page.route("**/report-tasks", async route => {
    const result = await route.fetch();
    receipt = await result.json();
    await hold;
    await route.abort();
  }, {times: 1});
  try {
    await queue.click();
    await expect.poll(() => receipt?.runId).toBeTruthy();
    await expect(version).toBeDisabled();
    await expect(refresh).toBeDisabled();
    deactivate();
  } finally { resume(); }
  await expect(form.getByRole("button", {name: "Проверить отправку"})).toBeEnabled();
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  await form.getByRole("button", {name: "Проверить отправку"}).click();
  await form.getByRole("button", {name: "Открыть запуск"}).click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#runs/" + receipt.runId);
  expect(submissions).toHaveLength(1);
});

test("a delayed source refresh cannot replace a switched or submitted report", async ({page, recovery}) => {
  const {dialog, question, refresh, version, mode, queue, deactivate, switchBack, submissions} = await prepare(page, recovery);
  await question.fill("Вопрос до обновления");
  await mode.selectOption("queue");
  deactivate();
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  const reload = dialog.getByRole("button", {name: "Обновить список источников"});
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route("**/api/v1/knowledge", async route => {
    const response = await route.fetch();
    await hold;
    await route.fulfill({response});
  }, {times: 1});
  try {
    const requested = page.waitForRequest("**/api/v1/knowledge");
    await reload.click();
    await requested;
    await expect(version).toBeDisabled();
    await expect(reload).toBeDisabled();
    await expect(refresh).toBeDisabled();
    await expect(switchBack).toBeDisabled();
    await expect(queue).toBeDisabled();
  } finally { release(); }
  await expect(version).toBeEnabled();
  await expect(switchBack).toBeEnabled();
  await expect(question).toHaveValue("Вопрос до обновления");
  expect(submissions).toHaveLength(0);
});

test("a refused retry keeps the receipt of an earlier delivery that finishes late", async ({page, recovery}) => {
  const {form, refresh, queue, mode, submissions, deactivate, switchBack} = await prepare(page, recovery);
  await form.getByRole("button", {name: "Заполнить пример"}).click();
  await mode.selectOption("queue");
  let original;
  await page.route("**/report-tasks", async route => {
    original = route.request();
    await route.abort();
  }, {times: 1});
  const check = form.getByRole("button", {name: "Проверить отправку"});
  await queue.click();
  await check.click();
  await expect(queue).toBeEnabled();
  await page.route("**/report-tasks", route => route.fulfill({status: 429, json: {error: "Retry later"}}), {times: 1});
  await queue.click();
  await expect(check).toBeEnabled();
  const committed = await page.request.fetch(original);
  expect(committed.status()).toBe(201);
  const {runId} = await committed.json();
  deactivate();
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  await check.click();
  await form.getByRole("button", {name: "Открыть запуск"}).click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#runs/" + runId);
  expect(submissions).toHaveLength(2);
  expect(submissions[1].body.requestId).toBe(submissions[0].body.requestId);
});

async function observeUsage(page) {
  const starts = [], seen = [];
  await page.route("**/api/v1/process-packs", async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), usageEnabled: true}});
  });
  await page.route("**/api/v1/process-packs/internal-report/usage/start", route => {
    starts.push(route.request().postDataJSON());
    return route.fulfill({json: {recorded: true}});
  });
  await page.route("**/api/v1/process-packs/internal-report/preflight", async route => {
    seen.push(route.request().postDataJSON());
    await route.continue();
  });
  return {starts, seen};
}

test("explicitly continuing a draft in the pilot starts one observation before launch", async ({page, recovery}) => {
  const {starts, seen} = await observeUsage(page);
  const {form, question, mode, queue, refresh, switchBack, deactivate, submissions} = await prepare(page, recovery);
  deactivate();
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  await question.fill("Отчёт вне пилота");
  for (const value of ["CSV", "Месяц", "Отдел", "Бухгалтерия", "Январь", "Февраль", "Заявки"]) {
    await form.getByPlaceholder(value, {exact: true}).fill(value);
  }
  await mode.selectOption("queue");
  await switchBack.click();
  const confirm = form.getByRole("button", {name: "Продолжить в пилоте"});
  await expect(confirm).toBeEnabled();
  expect(starts).toHaveLength(0);
  const nodes = recovery.store.db.prepare("SELECT id FROM nodes").all();
  for (const node of nodes) recovery.store.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(node.id);
  const checked = page.waitForResponse("**/api/v1/process-packs/internal-report/preflight");
  await refresh.click();
  await checked;
  await confirm.click();
  await expect.poll(() => starts.length).toBe(1);
  await expect.poll(() => seen.some(value => value.usageRequestId === starts[0].requestId)).toBe(true);
  expect(submissions).toHaveLength(0);
  await queue.click();
  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0].body.requestId).toBe(starts[0].requestId);
  expect(starts).toHaveLength(1);
});

test("after a failed catalog reload the draft survives but the old readiness does not", async ({page, recovery}) => {
  const {dialog, form, question, mode, queue, refresh} = await prepare(page, recovery);
  await form.getByRole("button", {name: "Заполнить пример"}).click();
  await mode.selectOption("queue");
  await expect(queue).toBeEnabled();
  const before = await question.inputValue();
  await page.route("**/api/v1/knowledge", route => route.fulfill({status: 503, json: {error: "Catalog unavailable"}}), {times: 1});
  await dialog.getByRole("button", {name: "Обновить список источников"}).click();
  await expect(dialog.getByText(/Catalog unavailable/)).toBeVisible();
  await expect(queue).toBeDisabled();
  await expect(question).toHaveValue(before);
  await refresh.click();
  await expect(queue).toBeEnabled();
  await expect(question).toHaveValue(before);
});

test("a successful history run detaches its original observation and avoids tracking later readiness checks", async ({page, recovery}) => {
  const {starts, seen} = await observeUsage(page);
  const {form, question, mode, queue, refresh, switchBack, deactivate, submissions} = await prepare(page, recovery);
  await question.fill("Проверить только в истории");
  for (const value of ["CSV", "Месяц", "Отдел", "Бухгалтерия", "Январь", "Февраль", "Заявки"]) {
    await form.getByPlaceholder(value, {exact: true}).fill(value);
  }
  await mode.selectOption("queue");
  await expect.poll(() => starts.length).toBe(1);
  const observation = starts[0].requestId;
  const state = () => page.evaluate(() => JSON.stringify(sessionStorage));
  expect(await state()).toContain(observation);
  deactivate();
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  await form.getByRole("button", {name: "Продолжить вне пилота"}).click();
  const next = page.waitForResponse("**/api/v1/process-packs/internal-report/preflight");
  await refresh.click();
  await next;
  await expect(queue).toBeEnabled();
  expect(seen.at(-1).usageRequestId).toBeUndefined();
  await queue.click();
  await expect.poll(state).not.toContain(observation);
  expect(submissions).toHaveLength(1);
  expect(submissions[0].path).toMatch(/\/start$/);
  expect(starts).toHaveLength(1);
});

test("after two lost replies only an acknowledged delivery from this form can open an earlier run", async ({page, recovery}) => {
  const {form, version, mode, queue, question, submissions, deactivate} = await prepare(page, recovery);
  await form.getByRole("button", {name: "Заполнить пример"}).click();
  await mode.selectOption("queue");
  let original;
  await page.route("**/report-tasks", async route => {
    original ??= route.request();
    await route.abort();
  }, {times: 2});
  const check = form.getByRole("button", {name: "Проверить отправку"});
  await queue.click();
  await check.click();
  await expect(queue).toBeEnabled();
  await question.fill("Текст второй отправки");
  await queue.click();
  await expect(form.getByText(/Нет подтверждения отправки/)).toBeVisible();
  expect(submissions).toHaveLength(2);
  const [a, b] = submissions;
  expect(b.body.requestId).toBe(a.body.requestId);
  expect(b.body.submissionId).not.toBe(a.body.submissionId);
  expect(b.body).not.toHaveProperty("prior");
  const committed = await page.request.fetch(original);
  expect(committed.status()).toBe(201);
  const {runId} = await committed.json();
  deactivate();
  // Another tab knows the request UUID but its delivery is unrelated.
  await page.route("**/report-tasks/requests/*", async route => {
    const response = await route.fetch();
    const {receipt} = await response.json();
    await route.fulfill({response, json: {receipt: {...receipt, submissionId: "494509c8-85ad-4520-b285-3cecb09ab45e"}}});
  }, {times: 1});
  await page.reload();
  await expect(version).toHaveValue("1");
  await version.selectOption("4");
  await expect(form.getByText(/Квитанция относится к другой отправке/)).toBeVisible();
  const open = form.getByRole("button", {name: "Открыть запуск"});
  await expect(open).toHaveCount(0);
  await check.click();
  await expect(form.getByText(/подтвердил более раннюю отправку/)).toBeVisible();
  await open.click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#runs/" + runId);
  expect(submissions).toHaveLength(2);
});

test("a delayed pack selection cannot override a round trip in another tab", async ({page, recovery}, info) => {
  const {store} = recovery;
  const {dialog, question, refresh, switchBack, deactivate} = await prepare(page, recovery);
  const v1 = getInternalReportPack(1);
  const writes = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith("/process-packs/internal-report/activate")) writes.push(req.postDataJSON());
  });
  await question.fill("Сравнить месяцы без приложений");
  deactivate();
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  const other = await page.context().newPage();
  try {
    await other.goto(recovery.base + "/#processes?packId=internal-report");
    const menu = other.getByRole("dialog", {name: "Новый процесс"}).getByLabel("Версия пакета");
    await expect(menu).toHaveValue("1");
    await menu.selectOption("4");
    const activate = other.getByRole("button", {name: "Переключить на v4"});
    await activate.click();
    await expect(activate).toHaveCount(0);
    await menu.selectOption("1");
    const rollback = other.getByRole("button", {name: "Вернуться к v1"});
    await rollback.click();
    await expect(rollback).toHaveCount(0);
  } finally { await other.close(); }
  const refused = page.waitForResponse(r => r.url().endsWith("/process-packs/internal-report/activate"));
  await switchBack.click();
  expect((await refused).status()).toBe(409);
  await expect(dialog.getByText("Активную версию уже переключали. Проверьте состав пакета ещё раз. Нажмите «Проверить снова».", {exact: true})).toBeVisible();
  await expect(question).toHaveValue("Сравнить месяцы без приложений");
  await expect(switchBack).toBeDisabled();
  expect(store.getProcessPackInstallation(v1.id).version).toBe(1);
  expect(writes).toHaveLength(1);
  expect(writes[0].expectedActiveRevision).toMatch(/^[0-9a-f]{64}$/);
  expect(writes[0].expectedDefinitionSha256).toMatch(/^[0-9a-f]{64}$/);
  await dialog.getByText(/Активную версию уже переключали/).scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("switch-conflict.png")});
  await refresh.click();
  await expect(switchBack).toBeEnabled();
  await switchBack.click();
  await expect(switchBack).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(writes[1].expectedActiveRevision).not.toBe(writes[0].expectedActiveRevision);
  expect(writes[1].expectedDefinitionSha256).toBe(writes[0].expectedDefinitionSha256);
  expect(store.getProcessPackInstallation(v1.id).version).toBe(4);
  await expect(question).toHaveValue("Сравнить месяцы без приложений");
});

test("an incomplete pack preview cannot silently fall back to an unchecked switch", async ({page, recovery}) => {
  const {dialog, refresh, switchBack, deactivate} = await prepare(page, recovery);
  deactivate();
  const endpoint = "**/api/v1/process-packs/internal-report/preflight";
  for (const field of ["activeRevision", "manifestSha256", "definitionSha256"]) {
    await page.route(endpoint, async route => {
      const response = await route.fetch();
      const json = await response.json();
      if (field === "activeRevision") delete json.activeRevision;
      if (field === "manifestSha256") delete json.activeInstallation.manifestSha256;
      if (field === "definitionSha256") delete json.installedDefinition.definitionSha256;
      await route.fulfill({ response, json });
    });
    await refresh.click();
    await expect(dialog.getByText(/Не удалось подтвердить состав/)).toBeVisible();
    await expect(switchBack).toBeDisabled();
    await page.unroute(endpoint);
    await refresh.click();
    await expect(switchBack).toBeEnabled();
  }
});
