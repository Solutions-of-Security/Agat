import {expect} from "@playwright/test";
import {test} from "./isolated-coordinator.mjs";

function unanswered(store) {
  const nodes = [
    ["start", "start", {}],
    ["order", "http", {method: "POST", url: "https://example.test/orders", headers: {}, body: "{}", timeoutSeconds: 10}],
    ["end", "end", {}],
  ].map(([id, type, config], i) => ({id, name: id, type, config, position: {x: i * 200, y: 0}}));
  const edges = nodes.slice(1).map(({id}, i) => ({id: "e-" + id, source: nodes[i].id, target: id, branch: "default"}));
  const process = store.createProcess({name: "Выгрузка", graph: {nodes, edges}});
  store.publishProcess(process.id);
  const worker = store.registerNode({name: "fixture", platform: "test", models: []});
  const source = store.startProcess(process.id, {input: "Новый заказ"});
  const first = store.leaseNext(worker.id);
  store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(first.leaseId);
  store.failLease(worker.id, first.leaseId, "Timeout: fixture-private-body");
  return {worker, process, source};
}

test("an unanswered HTTP step stops safe replay and links back to the original without dispatch", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {worker, process, source} = unanswered(store);
  const url = base + "/#processes?processId=" + process.id + "&tab=executions";
  await page.goto(url);
  const table = page.locator(".process-instances__table");
  const response = page.waitForResponse(r => r.url().endsWith("/" + source.id + "/replay"));
  await table.getByRole("button", {name: "Безопасно повторить экземпляр"}).click();
  const receipt = await response;
  expect(receipt.status()).toBe(201);
  const replay = await receipt.json();
  expect(replay).toMatchObject({replayMode: "safe", status: "failed", replayOfInstanceId: source.id});
  const note = table.getByRole("note");
  await expect(note).toContainText("Повторный запрос не отправлен");
  await expect(note).not.toContainText("fixture-private-body");
  const stop = table.locator("tbody").filter({has: page.getByRole("note")});
  const open = stop.getByRole("button", {name: "Открыть запуск", exact: true});
  await expect(open).toHaveAccessibleDescription(/Проверьте результат в целевой системе/);
  const original = note.getByRole("button", {name: "Открыть исходный запуск"});
  const labels = table.locator("tbody > tr:first-child td:first-child > button");
  await expect(labels).toHaveCount(2);
  await expect(labels.first()).toContainText(replay.id.slice(0, 6));
  await expect(labels.last()).toContainText(source.id.slice(0, 6));
  await expect.poll(() => original.evaluate(button => {
    const r = button.getBoundingClientRect();
    return r.height >= 44 && [r.top + 4, r.bottom - 4].every(y =>
      [r.left + 4, r.right - 4].every(x => button.contains(document.elementFromPoint(x, y))));
  }), {timeout: 2000}).toBe(true);
  await page.screenshot({path: info.outputPath("http-stop.png"), scale: "css"});
  expect(await table.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await open.click();
  await expect(page).toHaveURL(base + "/#runs/" + replay.runId);
  await expect(page.locator("#active-run")).toContainText("Повторный запрос не отправлен");
  await expect(page.getByRole("region", {name: "HTTP-запросы"})).toHaveCount(0);
  await page.goto(url);
  await original.click();
  await expect(page).toHaveURL(base + "/#runs/" + source.runId);
  await expect(page.locator(".run-summary")).toContainText("HTTP-шаг не дождался ответа");
  await expect(page.locator("#run-result")).toContainText("Сверьте результат в целевой системе");
  await expect(page.locator("#active-run")).not.toContainText("fixture-private-body");
  expect(store.leaseNext(worker.id)).toBeNull();
  const audit = store.listEvents().filter(e => e.type === "process.instance.replayed");
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({runId: replay.runId, data: {sourceRunId: source.runId,
    sourceInstanceId: source.id, replayInstanceId: replay.id, mode: "safe"}});
});

test("reports queued attempts and lost undo separately after a cancellation", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const path = "https://example.test/orders";
  const post = url => ({method: "POST", url, headers: {}, body: "{}", timeoutSeconds: 10});
  const nodes = [
    ["start", "start", {}], ["order", "http", {...post(path), compensation: post(path + "/undo")}],
    ["confirm", "http", post(path + "/confirm")], ["end", "end", {}],
  ].map(([id, type, config], i) => ({id, name: id, type, config, position: {x: i * 200, y: 0}}));
  const edges = nodes.slice(1).map(({id}, i) => ({id: "e-" + id, source: nodes[i].id, target: id, branch: "default"}));
  const process = store.createProcess({name: "Заказ и отмена", graph: {nodes, edges}});
  store.publishProcess(process.id);
  const worker = store.registerNode({name: "fixture", platform: "test", models: []}).id;
  const run = store.startProcess(process.id, {input: "Новый заказ"});
  const summary = page.locator(".run-summary");
  store.failLease(worker, store.leaseNext(worker).leaseId, "WebToolError: HTTP-шаг получил 503: private-reason");
  await page.goto(base + "/#runs/" + run.runId);
  await expect(summary).toContainText(/получил 503.*попытка 2 из 3/);
  await expect(summary).not.toContainText("private");
  store.completeLease(worker, store.leaseNext(worker).leaseId, "ok");
  expect(store.cancelProcessInstance(run.id)).toBe(true);
  const undo = store.leaseNext(worker);
  expect(undo.activity.request.url).toBe(path + "/undo");
  store.failLease(worker, undo.leaseId, "TimeoutError: private");
  await page.reload();
  await expect(summary).toContainText(/Обратная операция.*не дождался ответа.*попытка 2 из 3/);
  const expired = store.leaseNext(worker);
  store.db.prepare("UPDATE stages SET max_attempts = 2, lease_expires_at = ? WHERE lease_id = ?")
    .run("2000-01-01T00:00:00.000Z", expired.leaseId);
  expect(store.leaseNext(worker)).toBeNull();
  await page.reload();
  await expect(summary).toContainText(/Обратная операция.*Исполнитель.*целевой системе/);
  await expect(page.locator("#run-result [role=alert]")).toContainText(/Обратная операция.*целевой системе/);
  await expect(page.locator("#active-run")).not.toContainText("private");
  await page.screenshot({path: info.outputPath("http-undo.png"), scale: "css"});
  const http = page.getByRole("region", {name: "HTTP-запросы"});
  await expect(http.getByRole("listitem")).toHaveCount(2);
  const [undoRow, orderRow] = await http.getByRole("listitem").all();
  const key = undo.activity.request.headers["Idempotency-Key"];
  await expect(undoRow).toContainText(/Обратная операция POST.*Исход неизвестен.*Попыток 2/);
  await expect(undoRow.locator("code")).toHaveText(key);
  await expect(orderRow).toContainText(/Запрос POST.*Ответ получен.*Попыток 2/);
  await expect(orderRow.locator("code")).toHaveText(key.replace("-compensate", ""));
  await expect(http).not.toContainText(/example.test|private|orders|confirm/);
  await http.evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
  await expect.poll(() => http.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await http.screenshot({path: info.outputPath("http-keys.png"), scale: "css"});
  for (const omit of [1, 2]) {
    await page.route("**/runs/*/http-actions", async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.actions.splice(0, omit);
      await route.fulfill({response, json});
    }, {times: 1});
    await http.getByRole("button", {name: "Обновить статусы"}).click();
    await expect(http.getByRole("alert")).toBeVisible();
    await expect(http.locator("code")).toHaveCount(0);
    await http.getByRole("button", {name: "Повторить проверку"}).click();
    await expect(http.getByRole("listitem")).toHaveCount(2);
  }
  await undoRow.getByRole("button", {name: /Сверить результат/}).click();
  await expect(undoRow).toContainText("Сверяете обратную операцию");
  await undoRow.getByLabel("Результат в целевой системе").selectOption("not_applied");
  await undoRow.getByLabel("Основание").selectOption("system_owner");
  await undoRow.getByRole("button", {name: "Сохранить сверку"}).click();
  await expect(undoRow.locator(".run-mcp__receipt")).toBeFocused();
  await expect(undoRow).toContainText("операция не выполнена");
  await expect(orderRow.locator(".run-mcp__receipt")).toHaveCount(0);
  expect(store.getRun(run.runId).status).toBe("cancelled");
});

test("keeps the actual failed branch ahead of an interrupted HTTP request, including older records", async ({page, recovery}) => {
  const {store, base} = recovery;
  store.updateScheduler("parallel", 2);
  const worker = store.registerNode({name: "fixture", platform: "test", models: ["my-model"], maxConcurrency: 2}).id;
  const agent = store.createAgent({name: "Редактор заказов", role: "Проверка", systemPrompt: "Проверь", model: "my-model"});
  const nodes = [
    ["start", "start", {}], ["fork", "parallel_fork", {}],
    ["order", "http", {method: "POST", url: "https://example.test/orders", headers: {}, body: "{}"}],
    ["edit", "agent", {agentId: agent.id}], ["join", "parallel_join", {forkId: "fork"}], ["end", "end", {}],
  ].map(([id, type, config], i) => ({id, name: id, type, config, position: {x: i * 200, y: 0}}));
  const edges = [
    ["start", "fork"], ["fork", "order"], ["fork", "edit"], ["order", "join"], ["edit", "join"], ["join", "end"],
  ].map(([source, target], i) => ({id: "e-" + i, source, target, branch: "default"}));
  const process = store.createProcess({name: "Две ветки", graph: {nodes, edges}});
  store.publishProcess(process.id);
  const source = store.startProcess(process.id, {input: "Новый заказ"});
  const http = store.leaseNext(worker);
  const edit = store.leaseNext(worker);
  expect(http.stage.processNodeId).toBe("order");
  expect(edit.stage.processNodeId).toBe("edit");
  store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(edit.leaseId);
  store.failLease(worker, edit.leaseId, "Model endpoint returned HTTP 503: private");
  expect(store.getRun(source.runId).stages.find(s => s.id === http.stage.id).status).toBe("cancelled");
  // Earlier versions also marked interrupted siblings as failed.
  store.db.prepare("UPDATE stages SET status = 'failed' WHERE id = ?").run(http.stage.id);
  await page.goto(base + "/#runs/" + source.runId);
  const summary = page.locator(".run-summary");
  await expect(summary).toContainText(/Модель.*503/);
  await expect(summary).toContainText("Редактор заказов");
  await expect(page.locator("#run-result")).toContainText(/Модель.*503/);
  await expect(page.locator("#run-result")).not.toContainText("private");
  const parallel = store.startProcess(process.id, {input: "Повторный запрос"});
  store.leaseNext(worker);
  store.leaseNext(worker);
  store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE run_id = ?").run("2000-01-01T00:00:00.000Z", parallel.runId);
  // Keep the model running while the HTTP branch waits for a second attempt.
  store.db.prepare("UPDATE stages SET available_at = ? WHERE run_id = ? AND stage_kind = 'http'")
    .run("2099-01-01T00:00:00.000Z", parallel.runId);
  expect(store.leaseNext(worker).stage.processNodeId).toBe("edit");
  await page.goto(base + "/#runs/" + parallel.runId);
  await expect(summary).toContainText(/Этап «order». Исполнитель.*попытка 2 из 3/);
  await expect(summary.locator("dd").first()).toContainText("edit · Редактор заказов");
  store.cancelProcessInstance(parallel.id);
  const legacy = store.testProcessNode({input: "test", node: nodes[2]});
  store.db.prepare("UPDATE stages SET idempotency_key = NULL, attempt = 1 WHERE run_id = ?").run(legacy.runId);
  expect(store.leaseNext(worker)).toBeNull();
  await page.goto(base + "/#runs/" + legacy.runId);
  await expect(summary).toContainText("Нет сохранённого ключа повтора");
  await expect(page.locator("#run-result")).toContainText("Нет сохранённого ключа повтора");
});

test("an immediately stopped replay stays visible beyond the project window", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {source, process} = unanswered(store);
  for (let i = 0; i < 101; i++) store.startProcess(process.id, {input: "Очередь " + i});
  await page.goto(base + "/#runs/" + source.runId);
  await page.getByRole("link", {name: "Открыть выполнение для повтора"}).click();
  const view = page.locator(".process-executions-page");
  const response = page.waitForResponse(r => r.url().endsWith("/" + source.id + "/replay"));
  await view.getByRole("button", {name: "Безопасно повторить экземпляр"}).click();
  const replay = await (await response).json();
  expect(replay).toMatchObject({replayMode: "safe", status: "failed", replayOfInstanceId: source.id});
  expect(store.listProcessInstances().some(item => item.id === replay.id)).toBe(false);
  const receipt = view.getByRole("status");
  await expect(receipt).toContainText(replay.id);
  await expect(receipt).toContainText("Повторный запрос не отправлен");
  await expect(receipt).not.toContainText("fixture-private-body");
  await receipt.evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
  await page.screenshot({path: info.outputPath("stopped-window.png"), scale: "css"});
  await receipt.getByRole("button", {name: "Открыть повтор"}).click();
  await expect(page).toHaveURL(base + "/#runs/" + replay.runId);
  await expect(page.locator("#active-run")).toContainText("Повторный запрос не отправлен");
});
