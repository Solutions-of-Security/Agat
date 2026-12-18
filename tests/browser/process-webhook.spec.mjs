import { expect } from "@playwright/test";
import { test } from "./isolated-coordinator.mjs";

async function sample(page, {store, base}) {
  const {id} = store.createProcess({name: "Сверка заказов", graph: {
    nodes: [
      {id: "start", type: "start", name: "Старт", position: {x: 0, y: 0}, config: {}},
      {id: "wait", type: "signal", name: "Подтверждение", position: {x: 120, y: 0},
        config: {signalName: "ready", signalCorrelationKey: "{{ input }}", signalTimeoutSeconds: 3600}},
      {id: "end", type: "end", name: "Конец", position: {x: 240, y: 0}, config: {}},
    ],
    edges: [{id: "one", source: "start", target: "wait", branch: "default"},
      {id: "two", source: "wait", target: "end", branch: "default"}],
  }});
  store.publishProcess(id);
  const start = store.createProcessWebhook(id, {name: "Запуск заказа", kind: "start"});
  const signal = store.createProcessWebhook(id, {name: "Ответ " + "внешней системы ".repeat(5), kind: "signal", signalName: "ready"});
  await page.goto(base + "/#processes?processId=" + id + "&tab=triggers");
  const panel = page.locator("details.process-webhook-lookup");
  const toggle = panel.getByText("Найти запуск по событию");
  await toggle.click();
  const hook = panel.getByLabel("Вебхук для поиска");
  const key = panel.getByLabel("Ключ события");
  const check = panel.getByRole("button", {name: "Проверить событие"});
  const result = panel.getByRole("status");
  const link = panel.getByRole("link", {name: "Открыть запуск"});
  await hook.selectOption(start.id);
  return {start, signal, hook, toggle, panel, key, check, result, link};
}

test("an external sender retries a start, delivers a signal and the operator finds that run", async ({page, request, recovery}) => {
  const {store, base} = recovery;
  const {start, signal, hook, panel, key, check, result, link} = await sample(page, recovery);
  const send = (target, event, data) => request.post(base + "/api/v1/process-webhooks/" + target.id, {
    headers: {Authorization: "Bearer " + target.token, "Idempotency-Key": event}, data,
  });
  const schedule = page.getByRole("region", {name: "Сохранённое расписание"});
  await expect(schedule).toContainText("Temporal выключен");
  await expect(schedule).toContainText("попросите администратора");
  await expect(schedule).toContainText("запустить воркер");
  await expect(page.getByRole("button", {name: "Сохранить расписание"})).toBeDisabled();
  const external = "external-34079";
  const launch = await send(start, external, {input: "private-order"});
  expect(launch.status()).toBe(201);
  const {instance} = await launch.json();
  const retry = await send(start, external, {input: "changed"});
  expect(retry.status()).toBe(200);
  expect((await retry.json()).instance.runId).toBe(instance.runId);
  await key.fill(" " + external + " ");
  const query = page.waitForRequest(req => req.url().endsWith("/receipt"));
  await check.click();
  const read = await query;
  expect(read.method()).toBe("GET");
  expect(read.headers()["idempotency-key"]).toBe(external);
  expect(read.url()).not.toContain(external);
  await expect(result).toContainText("Ждёт внешнего события");
  await expect(link).toHaveAttribute("href", "#runs/" + instance.runId);
  await expect(result).not.toContainText("private-order");
  await expect(result).not.toContainText(external);
  await hook.selectOption(signal.id);
  await expect(key).toHaveValue("");
  await expect(link).toHaveCount(0);
  await key.fill(external);
  await check.click();
  await expect(result).toContainText("Квитанция не найдена");
  const missed = await send(signal, "unmatched", {correlationKey: "different-order"});
  expect((await missed.json()).delivered).toBe(false);
  await key.fill("unmatched");
  await check.click();
  await expect(result).toContainText("Сигнал не доставлен");
  await expect(link).toHaveCount(0);
  const sent = await send(signal, external, {correlationKey: "private-order", payload: "private-confirmation"});
  expect(sent.status()).toBe(202);
  await key.fill(external);
  await check.click();
  await expect(result).toContainText("Сигнал доставлен");
  await expect(result).toContainText("Завершён");
  await expect(result).not.toContainText("private-confirmation");
  await expect(link).toHaveAttribute("href", "#runs/" + instance.runId);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  store.updateProcess(start.processId, {name: "Сверка v2", graph: store.getProcess(start.processId).draftGraph});
  expect(store.publishProcess(start.processId).publishedVersion).toBe(2);
  store.rotateProcessWebhook(start.id);
  await hook.selectOption(start.id);
  await key.fill(external);
  await check.click();
  await expect(result).toContainText("Создан запуск · версия 1");
  await expect(result).toContainText("Завершён");
  expect(store.listProcessInstances().length).toBe(1);
  expect(store.listEvents(0, 1000).filter(e => e.type === "process.signal.received")).toHaveLength(1);
  await link.click();
  await expect(page).toHaveURL(base + "/#runs/" + instance.runId);
  await expect(page.locator("#active-run #run-result")).toContainText("private-confirmation");
});

test("changing a key, closing the lookup and a lost response never expose an older receipt", async ({page, recovery}) => {
  const {start, toggle, key, check, result, link} = await sample(page, recovery);
  const path = "**/process-webhooks/" + start.id + "/receipt";
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route(path, async route => {
    const requested = route.request().headers()["idempotency-key"];
    if (requested === "old") await pending;
    if (requested === "down") return route.fulfill({status: 503, json: {error: "PRIVATE diagnostic"}});
    const json = {kind: "start", acceptedAt: new Date().toISOString(), outcome: "matched",
      runId: requested, version: 1, status: "completed", runtime: "temporal", temporalObserved: false};
    await route.fulfill({json});
  });
  await key.fill("old");
  const received = page.waitForRequest(req => req.url().endsWith("/receipt"));
  await check.click();
  await received;
  await key.fill("latest");
  await check.click();
  await expect(result).toContainText("Подтверждения от воркера Temporal пока нет");
  await expect(link).toHaveAttribute("href", "#runs/latest");
  const delivered = page.waitForResponse(res => res.request().headers()["idempotency-key"] === "old");
  release();
  await (await delivered).finished();
  await expect(link).toHaveAttribute("href", "#runs/latest");
  await key.fill("down");
  await check.click();
  await expect(result).toContainText("Не удалось проверить событие");
  await expect(result).not.toContainText("PRIVATE");
  await expect(link).toHaveCount(0);
  await key.fill("a".repeat(201));
  await check.click();
  await expect(result).toContainText("до 200 символов");
  await toggle.click();
  await expect(key).toHaveCount(0);
  await toggle.click();
  await expect(key).toHaveValue("");
  await expect(check).toBeDisabled();
  expect(recovery.store.listProcessInstances()).toHaveLength(0);
});

test("manual authentication does not use up the timeout of a new lookup attempt", async ({page, recovery}) => {
  await page.addInitScript(() => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    const timers = [];
    window.expireAttempts = () => timers.splice(0).forEach(timer => timer.abort());
    AbortSignal.timeout = ms => {
      if (ms !== 10_000) return original(ms);
      const timer = new AbortController();
      timers.push(timer);
      return timer.signal;
    };
  });
  const {start} = await sample(page, recovery);
  recovery.store.invokeProcessWebhook(start.id, start.token, {input: "order"}, "request-7");
  await page.goto(recovery.base + "/#runs");
  const forget = () => page.evaluate(() => localStorage.removeItem("agat.admin-token.v1"));
  const authenticate = async () => {
    const prompt = page.locator(".admin-token-dialog[open]");
    await expect(prompt).toBeVisible();
    await page.evaluate(() => window.expireAttempts());
    await prompt.getByLabel("Admin token").fill(recovery.adminToken);
    await prompt.getByRole("button", {name: "Продолжить"}).click();
    await expect(prompt).toHaveCount(0);
  };
  await forget();
  await page.getByRole("button", {name: "Найти событие"}).click();
  await authenticate();
  const dialog = page.getByRole("dialog", {name: "Найти запуск по событию"});
  await dialog.getByLabel("Вебхук для поиска").selectOption(start.id);
  await dialog.getByLabel("Ключ события").fill("request-7");
  await forget();
  await dialog.getByRole("button", {name: "Проверить событие"}).click();
  await authenticate();
  await expect(dialog.getByRole("status")).toContainText("Ждёт внешнего события");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
