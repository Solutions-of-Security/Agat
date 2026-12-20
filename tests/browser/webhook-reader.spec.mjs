import { fixturePort } from "./fixture-port.mjs";
import {test, expect} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {loadConfig} from "../../apps/coordinator/dist/config.js";
import {AgatStore} from "../../apps/coordinator/dist/database.js";
import {LocalIdentityProvider} from "../../apps/coordinator/dist/local-identities.js";
import {scopesForRoles} from "../../apps/coordinator/dist/local-identity-contract.js";
import {createCoordinatorServer} from "../../apps/coordinator/dist/server.js";

test("a project reader finds a historical webhook without process editor access", async ({page}) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-hook-reader-"));
  const port = fixturePort();
  const origin = "http://127.0.0.1:" + port;
  const store = new AgatStore(":memory:", {seedDemo: false, credentialsKey: "fixture-only", artifactsDir: directory});
  const shutdown = new AbortController();
  let server;
  try {
    // Seed history before enabling local identities. Endpoint-token ingress
    // stays disabled in the local profile, including for this reader.
    const {id} = store.createProcess({name: "Входящий заказ", graph: {
      nodes: [{id: "start", type: "start", name: "Начало", position: {x: 0, y: 0}, config: {}},
        {id: "wait", type: "signal", name: "Ответ", position: {x: 100, y: 0},
          config: {signalName: "confirm", signalTimeoutSeconds: 60}},
        {id: "end", type: "end", name: "Конец", position: {x: 200, y: 0}, config: {}}],
      edges: [{id: "one", source: "start", target: "wait", branch: "default"},
        {id: "two", source: "wait", target: "end", branch: "default"}],
    }});
    store.publishProcess(id);
    const hook = store.createProcessWebhook(id, {name: "Приём заказа", kind: "start", defaultInput: "private default"});
    const {instance} = store.invokeProcessWebhook(hook.id, hook.token, {input: "Заказ 15"}, "sent");
    const delivered = store.deliverProcessSignal(id, "confirm", {instanceId: instance.id, payload: "Отправка согласована"});
    expect(delivered.delivered).toBe(true);
    const provider = new LocalIdentityProvider(store.db, origin);
    const owner = provider.bootstrap("receipt-owner");
    const principal = provider.createPrincipal({username: "receipt-viewer", kind: "user", roles: ["viewer"], projectIds: ["default"]});
    const key = provider.issueCredential(principal.subject, {label: "Fixture", purpose: "personal", application: "agat-web",
      roles: ["viewer"], scopes: scopesForRoles(["viewer"]), projectIds: ["default"],
      expiresAt: new Date(Date.now() + 3600000).toISOString()});
    server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
      localAuthOrigin: origin, serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)),
      adminToken: "", oidcEnabled: false, temporalEnabled: false, mcpEnabled: false, a2aEnabled: false,
      sandboxEnabled: false, localWorkerLauncherEnabled: false, allowedOrigins: [origin]},
      store, undefined, undefined, undefined, undefined, undefined, shutdown.signal);
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    await page.goto(origin + "/#processes");
    await page.getByLabel("Персональный ключ", {exact: true}).fill(key.token);
    await page.getByRole("button", {name: "Войти"}).click();
    await expect(page.locator("main#overview")).toBeVisible();
    await page.goto(origin + "/#runs");
    const open = page.getByRole("button", {name: "Найти событие"});
    const targets = page.waitForResponse(res => res.url().endsWith("/process-webhooks"));
    await open.click();
    expect(await (await targets).json()).toEqual({webhooks: [{id: hook.id, name: hook.name}]});
    const dialog = page.getByRole("dialog", {name: "Найти запуск по событию"});
    await dialog.getByLabel("Ключ события").fill("sent");
    await dialog.getByRole("button", {name: "Проверить событие"}).click();
    const result = dialog.getByRole("link", {name: "Открыть запуск"});
    await expect(result).toHaveAttribute("href", "#runs/" + instance.runId);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await result.click();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(origin + "/#runs/" + instance.runId);
    await expect(page.locator("#active-run #run-result")).toContainText("Отправка согласована");
    await page.goto(origin + "/#processes");
    await expect(page.locator("main#overview")).toBeVisible();

    await page.context().clearCookies();
    await page.reload();
    await page.getByLabel("Персональный ключ", {exact: true}).fill(owner.token);
    await page.getByRole("button", {name: "Войти"}).click();
    await expect(page.locator("main#overview")).toBeVisible();
    const scheduleUrl = "**/processes/" + id + "/schedule";
    let paused = false;
    await page.route(scheduleUrl, route => route.fulfill({json: {
      editVersion: "a".repeat(64), scheduleId: "legacy", processId: id, projectId: "default", input: "Сохранено",
      kind: "interval", everySeconds: 3600, timezone: "UTC", priority: 50, paused,
      knowledgeCollectionIds: [], nextActionTimes: ["2030-01-01T12:00:00Z"], recentWorkflowIds: [],
    }}));
    await page.goto(origin + "/#processes?processId=" + id + "&tab=triggers");
    const form = page.locator("form").filter({has: page.getByRole("heading", {name: "По расписанию"})});
    await expect(form).toContainText("нужна поддержка служебной учётной записи");
    await expect(form).toContainText("Правило сохранено");
    await expect(form).not.toContainText("Следующий запуск");
    await expect(form.getByRole("button", {name: "Сохранить расписание"})).toBeDisabled();
    await expect(form.getByRole("button", {name: "Запустить сейчас"})).toBeDisabled();
    await expect(form.getByRole("button", {name: "Удалить", exact: true})).toBeEnabled();
    await expect(page.getByText("Приём вебхуков отключён")).toBeVisible();
    await expect(page.getByText("1 настроено")).toBeVisible();
    await expect(page.getByText("Как подключить внешнюю систему")).toHaveCount(0);
    paused = true;
    await form.getByRole("button", {name: "Обновить статус"}).click();
    await expect(form.getByRole("region", {name: "Сохранённое расписание"})).toContainText("На паузе");
    await expect(form).not.toContainText("после снятия паузы");
    await form.getByRole("button", {name: "Удалить", exact: true}).click();
    const remove = page.getByRole("dialog", {name: "Удалить расписание?"});
    await expect(remove).toContainText("создать расписание заново нельзя");
    await remove.getByRole("button", {name: "Отмена"}).click();
    const setup = page.locator("form.process-webhook-form");
    await setup.getByLabel("Название").fill("Настройки для проверки");
    await setup.getByRole("button", {name: "Создать webhook"}).click();
    const notice = page.locator(".process-webhook-secret");
    await expect(notice.locator("small")).toHaveText("Приём событий останется отключён.");
    const token = notice.locator("code");
    const initial = await token.textContent();
    expect(Boolean(initial)).toBe(true);
    const created = page.locator(".process-webhook-list article").filter({hasText: "Настройки для проверки"});
    await created.getByTitle("Обновить токен").click();
    const rotate = page.getByRole("dialog", {name: "Ротировать token webhook?"});
    await expect(rotate).toContainText("Приём вебхуков останется отключён");
    const renewed = page.waitForResponse(r => r.url().endsWith("/rotate"));
    await rotate.getByRole("button", {name: "Ротировать token"}).click();
    expect((await renewed).ok()).toBe(true);
    await expect.poll(async () => {
      const current = await token.textContent();
      return Boolean(current) && current !== initial;
    }).toBe(true);
    await expect(notice.locator("small")).toHaveText("Приём событий останется отключён.");
    await page.unroute(scheduleUrl);
    await form.getByRole("button", {name: "Обновить статус"}).click();
    await expect(form).toContainText("В этой установке Temporal выключен");
    await expect(form).not.toContainText("попросите администратора подключить Temporal");
  } finally {
    await page.close();
    shutdown.abort();
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, {recursive: true, force: true});
  }
});
