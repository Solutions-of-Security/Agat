import {expect} from "@playwright/test";
import {routedTest, test} from "./isolated-coordinator.mjs";

function submittedOrder(store, size = 1) {
  const nodes = [["start", "start", {}], ...Array.from({length: size}, (_, i) => [
    "order" + i, "http", {method: "POST", url: "https://example.test/orders", headers: {"X-Private": "private-header"},
      body: "private-order", timeoutSeconds: 10},
  ]), ["end", "end", {}]].map(([id, type, config], i) => ({id, name: id, type, config, position: {x: i * 200, y: 0}}));
  const edges = nodes.slice(1).map(({id}, i) => ({id: "e-" + id, source: nodes[i].id, target: id, branch: "default"}));
  const process = store.createProcess({name: "Отправка заказов", graph: {nodes, edges}});
  store.publishProcess(process.id);
  const worker = store.registerNode({name: "fixture", platform: "test", models: []}).id;
  const {runId} = store.startProcess(process.id, {input: "Новый заказ"});
  const attempts = [];
  for (let i = 0; i < size; i++) {
    const lease = store.leaseNext(worker);
    attempts.push({id: lease.stage.id, key: lease.activity.request.headers["Idempotency-Key"]});
    if (i === size - 1) {
      store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(lease.leaseId);
      store.failLease(worker, lease.leaseId, "Timeout: private-ref");
    } else store.completeLease(worker, lease.leaseId, "private-response");
  }
  return {runId, attempts, worker};
}

test("HTTP attempts are scoped, paged and copyable without sending another request", async ({page, recovery}) => {
  const {store, base, adminToken} = recovery;
  const {runId, attempts, worker} = submittedOrder(store, 21);
  const url = base + "/api/v1/runs/" + runId + "/http-actions";
  const read = (suffix, project = "default") => page.request.get(url + suffix,
    {headers: {"x-agat-admin-token": adminToken, "x-agat-project-id": project}});
  expect((await page.request.get(url)).status()).toBe(401);
  expect((await read("?before=bad")).status()).toBe(400);
  expect((await read("?before=" + runId + "&before=" + runId)).status()).toBe(400);
  expect((await read("?before=" + runId)).status()).toBe(404);
  const unauthorized = await read("", "other");
  expect([403, 404]).toContain(unauthorized.status());
  expect(await unauthorized.text()).not.toContain("agat-");
  const response = await read("");
  expect(response.status()).toBe(200);
  expect(await response.text()).not.toMatch(/private|example.test|orders|credentials|headers/i);
  expect((await response.json()).nextBefore).toBe(attempts[1].id);
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {configurable: true, value: {
    writeText: async text => {window.lastCopied = text;},
  }}));
  await page.goto(base + "/#runs/" + runId);
  const list = page.getByRole("region", {name: "HTTP-запросы"});
  const rows = list.getByRole("listitem");
  await expect(rows).toHaveCount(20);
  await expect(rows.first()).toContainText("Исход неизвестен");
  await rows.first().getByRole("button", {name: /Копировать ключ/}).click();
  await expect(rows.first()).toContainText("Ключ скопирован");
  expect(await page.evaluate(() => window.lastCopied)).toBe(attempts[20].key);
  await list.getByRole("button", {name: "Более ранние действия"}).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator("code")).toHaveText(attempts[0].key);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {value: null}));
  await rows.first().getByRole("button", {name: /Копировать ключ/}).click();
  await expect(rows.first()).toContainText("Выделите ключ вручную");
  await list.getByRole("button", {name: "Предыдущие действия"}).click();
  await expect(rows).toHaveCount(20);
  expect(store.leaseNext(worker)).toBeNull();
});

routedTest("an invalid HTTP history does not offer keys or show untrusted text, and can be refreshed", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {runId, attempts, worker} = submittedOrder(store);
  await page.goto(base + "/#runs/" + runId);
  const list = page.getByRole("region", {name: "HTTP-запросы"});
  await expect(list.locator("code")).toHaveText(attempts[0].key);
  for (const tamper of [{key: "private-error"}, {kind: "compensation"}, {attempts: 4}, {stageId: runId}, {outcome: "response_received"}]) {
    await page.route("**/runs/*/http-actions", async route => {
      const response = await route.fetch();
      const json = await response.json();
      Object.assign(json.actions[0], tamper);
      await route.fulfill({response, json});
    }, {times: 1});
    await list.getByRole("button", {name: "Обновить статусы"}).click();
    await expect(list.getByRole("alert")).toBeVisible();
    await expect(list).not.toContainText("private");
    await expect(list.locator("code")).toHaveCount(0);
    await list.getByRole("button", {name: "Повторить проверку"}).click();
    await expect(list.locator("code")).toHaveText(attempts[0].key);
  }
  expect(store.leaseNext(worker)).toBeNull();
});

routedTest("a lost observation response is recovered by reading and never reissues HTTP", async ({page, recovery}, info) => {
  const {store, base, adminToken} = recovery;
  const {runId, attempts, worker} = submittedOrder(store, 2);
  const path = "/http-actions/" + attempts[1].id + "/reconcile";
  const data = {runId, outcome: "applied", evidence: "target_log"};
  const post = body => page.request.post(base + "/api/v1" + path, {headers: {"x-agat-admin-token": adminToken,
    "content-type": "application/json"}, data: body});
  expect((await post({...data, extra: "private"})).status()).toBe(400);
  const duplicate = '{"outcome":"not_applied","runId":' + JSON.stringify(data.runId)
    + ',"outcome":"applied","evidence":"target_log"}';
  expect(JSON.parse(duplicate)).toEqual(data);
  expect((await post(duplicate)).status()).toBe(400);
  expect((await post({...data, runId: attempts[0].id})).status()).toBe(404);
  const before = store.getRun(runId);
  let sends = 0;
  await page.route("**" + path, async route => {
    sends++;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort("failed");
  });
  await page.goto(base + "/#runs/" + runId);
  const list = page.getByRole("region", {name: "HTTP-запросы"});
  const row = list.getByRole("listitem").first();
  const check = row.getByRole("button", {name: /Сверить результат/});
  await check.click();
  const save = row.getByRole("button", {name: "Сохранить сверку"});
  await expect(save).toBeDisabled();
  await row.getByLabel("Результат в целевой системе").selectOption("applied");
  await expect(save).toBeDisabled();
  await row.getByLabel("Основание").selectOption("target_log");
  await save.click();
  await expect(row.getByRole("alert")).toContainText("Сохранение не подтверждено");
  await expect(save).toHaveCount(0);
  await row.getByRole("button", {name: "Проверить запись"}).click();
  await expect(row).toContainText("Ответ не сохранён");
  await expect(row).toContainText("Оператор подтвердил выполнение операции");
  await expect(row).toContainText("Журнал целевой системы");
  await expect(check).toHaveCount(0);
  await expect(list.getByRole("listitem").last().getByRole("button", {name: /Сверить результат/})).toHaveCount(1);
  await row.screenshot({path: info.outputPath("http-receipt.png"), scale: "css"});
  await page.reload();
  await expect(row).toContainText("Оператор подтвердил выполнение операции");
  expect(sends).toBe(1);
  expect((await post({...data, outcome: "not_applied"})).status()).toBe(409);
  expect((await post(data)).status()).toBe(200);
  expect(store.listEvents().filter(e => e.type === "http.action.reconciled")).toHaveLength(1);
  expect(store.getRun(runId)).toEqual(before);
  expect(store.leaseNext(worker)).toBeNull();
});

routedTest("a mismatched HTTP reconciliation receipt never changes the display to confirmed", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {runId, attempts} = submittedOrder(store);
  const stageId = attempts[0].id;
  const receipt = {outcome: "applied", evidence: "target_log", actor: "test", recordedAt: new Date().toISOString()};
  await page.goto(base + "/#runs/" + runId);
  const list = page.getByRole("region", {name: "HTTP-запросы"});
  for (const mismatch of [{stageId: runId}, {runId: stageId}, {receipt: {...receipt, outcome: "not_applied"}}, {receipt: null}]) {
    let intercepted = false;
    await page.route("**/http-actions/*/reconcile", async route => {
      await route.fulfill({json: {runId, stageId, receipt, ...mismatch}});
      intercepted = true;
    }, {times: 1});
    await list.getByRole("button", {name: /Сверить результат/}).click();
    await list.getByLabel("Результат в целевой системе").selectOption("applied");
    await list.getByLabel("Основание").selectOption("target_log");
    await list.getByRole("button", {name: "Сохранить сверку"}).click();
    await expect.poll(() => intercepted, {message: "The simulated receipt must reach the browser"}).toBe(true);
    await expect(list.getByRole("alert")).toContainText("Сохранение не подтверждено");
    await expect(list.locator(".run-mcp__receipt")).toHaveCount(0);
    await list.getByRole("button", {name: "Проверить запись"}).click();
  }
  await expect(list.getByRole("button", {name: /Сверить результат/})).toHaveCount(1);
  expect(store.listEvents().filter(e => e.type === "http.action.reconciled")).toHaveLength(0);
});

routedTest("partial or pending replies cannot confirm an HTTP observation or its status", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {runId, attempts} = submittedOrder(store);
  const stageId = attempts[0].id;
  const receipt = {outcome: "applied", evidence: "target_log", actor: "test", recordedAt: new Date().toISOString()};
  const list = page.getByRole("region", {name: "HTTP-запросы"});
  await page.goto(base + "/#runs/" + runId);
  for (const reply of [{status: 202}, {status: 206}, {status: 200, headers: {"content-range": "bytes 0-4/9"}}]) {
    await page.route("**/http-actions/*/reconcile", route => route.fulfill({json: {runId, stageId, receipt}, ...reply}), {times: 1});
    await list.getByRole("button", {name: /Сверить результат/}).click();
    await list.getByLabel("Результат в целевой системе").selectOption("applied");
    await list.getByLabel("Основание").selectOption("target_log");
    await list.getByRole("button", {name: "Сохранить сверку"}).click();
    await expect(list.getByRole("alert")).toContainText("Сохранение не подтверждено", {timeout: 2000});
    await expect(list.locator(".run-mcp__receipt")).toHaveCount(0);
    await page.route("**/runs/*/http-actions", async route => {
      const json = await (await route.fetch()).json();
      json.actions[0].receipt = receipt;
      await route.fulfill({json, ...reply});
    }, {times: 1});
    await list.getByRole("button", {name: "Проверить запись"}).click();
    await expect(list.getByRole("alert")).toContainText("Не удалось проверить внешние действия", {timeout: 2000});
    await expect(list.locator(".run-mcp__receipt")).toHaveCount(0);
    await list.getByRole("button", {name: "Повторить проверку"}).click();
  }
  await expect(list.getByRole("button", {name: /Сверить результат/})).toHaveCount(1);
  expect(store.listEvents().filter(e => e.type === "http.action.reconciled")).toHaveLength(0);
});

test("HTTP reconciliation persists once with an active service worker and no intercepted requests", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {runId, worker} = submittedOrder(store);
  const before = store.getRun(runId);
  await page.goto(base + "/#runs/" + runId);
  await page.waitForFunction(() => navigator.serviceWorker?.controller?.state === "activated");
  const list = page.getByRole("region", {name: "HTTP-запросы"});
  await list.getByRole("button", {name: /Сверить результат/}).click();
  await list.getByLabel("Результат в целевой системе").selectOption("applied");
  await list.getByLabel("Основание").selectOption("target_log");
  await list.getByRole("button", {name: "Сохранить сверку"}).click();
  const receipt = list.locator(".run-mcp__receipt");
  await expect(receipt).toContainText("Оператор подтвердил выполнение операции");
  await page.reload();
  await expect(receipt).toContainText("Оператор подтвердил выполнение операции");
  await expect(list.getByRole("button", {name: /Сверить результат/})).toHaveCount(0);
  expect(store.listEvents().filter(e => e.type === "http.action.reconciled")).toHaveLength(1);
  expect(store.getRun(runId)).toEqual(before);
  expect(store.leaseNext(worker)).toBeNull();
});
