import { fixturePort } from "./fixture-port.mjs";
import { expect } from "@playwright/test";
import { routedTest, test } from "./isolated-coordinator.mjs";
import { possibleWrites } from "./mcp-attempts.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";
import { LocalIdentityProvider } from "../../apps/coordinator/dist/local-identities.js";
import { normalizeCatalogTools } from "../../apps/coordinator/dist/mcp.js";

test.use({mcpEnabled: true});

test("the main replay action explains read access and starts a separate run", async ({page, recovery}) => {
  const {store, base} = recovery;
  const source = store.createRun({name: "Сверка отправки", input: "Ответ", agentIds: ["collector"], approvalRequired: false});
  store.cancelRun(source.id);
  await page.goto(base + "/#runs/" + source.id);
  const summary = page.locator("#active-run .run-summary");
  const repeat = summary.getByRole("button", {name: "Повторить", exact: true});
  await expect(repeat).toHaveAccessibleDescription("При повторе агенту доступны только инструменты MCP для чтения.");
  const created = page.waitForResponse(r => r.url().endsWith("/" + source.id + "/replay") && r.request().method() === "POST");
  await repeat.click();
  const result = await created;
  expect(result.status()).toBe(201);
  const retry = (await result.json()).runs[0].id;
  await expect(page).toHaveURL(base + "/#runs/" + retry);
  await expect(summary).toContainText("В очереди");
  await expect(summary.locator("#run-replay-policy")).toHaveCount(0);
  expect(store.getRun(retry).replayOfRunId).toBe(source.id);
  expect(store.getRun(source.id).status).toBe("cancelled");
});

test("safe process replay refuses a required write with an actionable reason and creates no task", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const tool = "W".repeat(58);
  const publicName = "crm__" + tool;
  const server = store.createMcpServer({name: "Записи", namespace: "crm", endpoint: "https://mcp.example/mcp",
    defaultPolicy: "auto", trustAnnotations: true});
  store.saveMcpCatalog(server.id, normalizeCatalogTools("crm", [
    {name: tool, inputSchema: {type: "object"}, annotations: {idempotentHint: true}},
  ]), 600_000, "private");
  const process = store.createProcess({name: "Отправка отчёта", graph: {
    nodes: [{id: "start", type: "start", name: "Начало", position: {x: 0, y: 0}, config: {}},
      {id: "work", type: "agent", name: "Отправка", position: {x: 200, y: 0}, config: {agentId: "collector"}},
      {id: "end", type: "end", name: "Конец", position: {x: 400, y: 0}, config: {}}],
    edges: [{id: "a", source: "start", target: "work", branch: "default"},
      {id: "b", source: "work", target: "end", branch: "default"}],
    requiredTools: [publicName],
  }});
  store.publishProcess(process.id);
  const source = store.startProcess(process.id, {input: "Проверка"});
  store.cancelProcessInstance(source.id);
  await page.goto(base + "/#processes?processId=" + process.id + "&tab=executions");
  const button = page.getByRole("button", {name: "Безопасно повторить экземпляр"});
  const open = page.getByRole("button", {name: "Открыть запуск", exact: true});
  const assess = async (action) => {
    await action.evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
    await expect.poll(() => action.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.width >= 44 && r.height >= 44 && [r.left + 6, r.right - 6].every(x =>
        [r.top + 6, r.bottom - 6].every(y => el.contains(document.elementFromPoint(x, y))));
    })).toBe(true);
  };
  await expect(button).toBeVisible();
  await assess(open);
  await assess(button);
  const table = page.locator(".process-executions-page .process-instances__table-wrap");
  await expect.poll(() => table.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(table.locator("td[data-label='Длительность']")).toBeVisible();
  await expect(table.locator(".run-status")).toHaveCSS("font-size", "12px");
  await table.screenshot({path: info.outputPath("replay-controls.png")});
  if (info.project.name === "chromium") {
    const previous = page.viewportSize();
    for (const width of [320, 360, 640, 760, 768, 980, 1024, 1100, 1180, 1280, 1440]) {
      await page.setViewportSize({width, height: 840});
      await assess(open);
      await assess(button);
      await expect.poll(() => table.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(table.locator("td[data-label='Длительность']")).toBeVisible();
    }
    await page.setViewportSize(previous);
  }
  const version = store.getProcess(process.id);
  store.updateProcess(process.id, {name: "Новая редакция", graph: version.draftGraph, expectedDraftRevision: version.draftRevision});
  await expect(page.locator(".process-draft-conflict")).toContainText("другая версия", {timeout: 20000});
  const response = page.waitForResponse(r => r.url().endsWith("/" + source.id + "/replay"));
  await button.click();
  expect((await response).status()).toBe(400);
  const alert = page.getByRole("alert").filter({hasText: "Безопасный повтор невозможен"});
  await expect(alert).toContainText(publicName, {timeout: 4000});
  await expect(page.locator(".process-draft-conflict")).toContainText("другая версия");
  await expect.poll(() => alert.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(alert).toContainText("Проверьте");
  await alert.scrollIntoViewIfNeeded();
  await expect(alert).toBeInViewport();
  await page.screenshot({path: info.outputPath("replay-denied.png")});
  expect(store.db.prepare("SELECT id FROM process_instances").all().map(row => row.id)).toEqual([source.id]);
  expect(store.db.prepare("SELECT id FROM runs").all().map(row => row.id)).toEqual([source.runId]);
  await open.click();
  await expect(page).toHaveURL(base + "/#runs/" + source.runId);
});

test("an instance in compensation only opens, while an active instance can still be stopped", async ({page, recovery}) => {
  const {base, store} = recovery;
  const request = path => ({method: "POST", url: "https://example.test/" + path, headers: {}, body: "{}", timeoutSeconds: 10});
  const nodes = [
    ["start", "start", {}],
    ["create", "http", {...request("create"), compensation: request("undo")}],
    ["next", "http", request("next")],
    ["end", "end", {}],
  ].map(([id, type, config], i) => ({id, name: id, type, config, position: {x: i * 200, y: 0}}));
  const edges = nodes.slice(1).map(({id}, i) => ({id: "e-" + id, source: nodes[i].id, target: id, branch: "default"}));
  const process = store.createProcess({name: "Возврат", graph: {nodes, edges}});
  store.publishProcess(process.id);
  const worker = store.registerNode({name: "fixture", platform: "test", models: []});
  const first = store.startProcess(process.id, {input: "Проверка"});
  store.completeLease(worker.id, store.leaseNext(worker.id).leaseId, "{}");
  const failed = store.leaseNext(worker.id);
  store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(failed.leaseId);
  store.failLease(worker.id, failed.leaseId, "Synthetic");
  expect(store.getProcessInstance(first.id).status).toBe("compensating");
  store.startProcess(process.id, {input: "Второй"});
  await page.goto(base + "/#processes?processId=" + process.id + "&tab=executions");
  const panel = page.locator(".process-executions-page");
  const compensating = panel.getByRole("row").filter({hasText: "Компенсация"});
  await expect(compensating.getByRole("button", {name: /повторить|Остановить/i})).toHaveCount(0);
  await expect(panel.getByRole("button", {name: /^Остановить/})).toHaveCount(1);
  await compensating.getByRole("button", {name: "Открыть запуск"}).click();
  await expect(page).toHaveURL(base + "/#runs/" + first.runId);
  expect(store.getProcessInstance(first.id).status).toBe("compensating");
});

routedTest("an operator can inspect uncertain and answered writes after a lost response and across pages", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {source, ids, tool} = possibleWrites(store, 22);
  const endpoint = "**/runs/" + source.id + "/mcp-actions";
  await page.route(endpoint, route => route.fulfill({status: 503, body: "{}"}), {times: 1});
  await page.goto(base + "/#runs/" + source.id);
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  await expect(list.getByRole("alert")).toContainText("сверьте записи");
  await list.getByRole("button", {name: "Повторить проверку"}).click();
  await expect(list.locator("li")).toHaveCount(20);
  await expect(list).toContainText("Исход неизвестен");
  await expect(list).toContainText("Ответ получен");
  await expect(list).toContainText("Доставка письма");
  await expect(list).toContainText(tool);
  await expect(list).not.toContainText("sensitive");
  await expect(list).not.toContainText("crm.invalid");
  const first = await list.locator("code").allTextContents();
  await page.evaluate(() => localStorage.removeItem("agat.admin-token.v1"));
  await list.getByRole("button", {name: "Более ранние действия"}).click();
  const login = page.locator(".admin-token-dialog[open]");
  const enter = async value => {
    await login.getByLabel("Admin token").fill(value);
    await login.getByRole("button", {name: "Продолжить"}).click();
    await expect(login).toHaveCount(0, {timeout: 3000});
  };
  await enter("intentionally-invalid-fixture");
  await expect(list.getByRole("alert")).toContainText("доступ");
  await expect(login).toHaveCount(0, {timeout: 3000});
  await list.getByRole("button", {name: "Повторить проверку"}).click();
  await enter(recovery.adminToken);
  await expect(list.locator("li")).toHaveCount(2);
  await expect(list).toContainText("Страница 2");
  const rest = await list.locator("code").allTextContents();
  expect([...first, ...rest].sort()).toEqual(ids.sort());
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({width, height: 820});
    await expect.poll(() => list.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    if (width === (info.project.name === "chromium" ? 1280 : 390)) await list.screenshot({path: info.outputPath("mcp-outcomes.png")});
  }
  await list.getByRole("button", {name: "Предыдущие действия"}).click();
  await expect(list.locator("li")).toHaveCount(20);
  expect(store.db.prepare("SELECT id FROM mcp_tool_calls").all()).toHaveLength(22);
  expect(store.db.prepare("SELECT id FROM runs").all()).toHaveLength(1);
});

test.describe("MCP history remains available after the gateway is turned off", () => {
  test.use({mcpEnabled: false});
  routedTest("requires project read access and discards an old response after navigation", async ({page, recovery}) => {
    const {store, base, adminToken} = recovery;
    const {source, ids} = possibleWrites(store);
    const other = store.createRun({name: "Другая задача", input: "Письмо", agentIds: ["collector"], approvalRequired: false});
    store.cancelRun(other.id);
    store.createProject({id: "other", name: "Other"});
    const path = "/api/v1/runs/" + source.id + "/mcp-actions";
    const headers = {"x-agat-admin-token": adminToken};
    expect((await page.request.get(base + path)).status()).toBe(401);
    expect((await page.request.get(base + path, {headers: {...headers, "x-agat-project-id": "other"}})).status()).toBe(404);
    expect((await page.request.get(base + path + "?before=x", {headers})).status()).toBe(400);
    expect((await page.request.get(base + path + "?before=" + ids.join("&before="), {headers})).status()).toBe(400);
    const response = await page.request.get(base + path, {headers});
    expect(response.status()).toBe(200);
    expect(await response.text()).not.toMatch(/sensitive|endpoint|arguments|statusCode/);
    const data = await response.json();
    expect(data.actions.map(a => a.callId).sort()).toEqual([...ids].sort());
    let resume;
    const paused = new Promise(resolve => { resume = resolve; });
    await page.route("**" + path, async route => {
      await paused;
      await route.fulfill({json: data}).catch(() => {});
    }, {times: 1});
    const started = page.waitForRequest(request => request.url().endsWith(path));
    await page.goto(base + "/#runs/" + source.id);
    await started;
    const done = page.waitForResponse(response => response.url().endsWith("/" + other.id + "/mcp-actions"));
    await page.goto(base + "/#runs/" + other.id);
    await done;
    resume();
    await expect(page.locator("#active-run")).toContainText(other.id);
    await expect(page.getByRole("region", {name: "Внешние действия MCP"})).toHaveCount(0);
    await page.goto(base + "/#runs/" + source.id);
    await expect(page.getByRole("region", {name: "Внешние действия MCP"})).toContainText(ids[0]);
  });
});

routedTest("manual reconciliation survives a lost reply and a conflicting decision without replaying the call", async ({page, recovery}, info) => {
  const {store, base, adminToken} = recovery;
  const {source, ids: [lost, answered]} = possibleWrites(store);
  const headers = {"x-agat-admin-token": adminToken, "content-type": "application/json"};
  const path = id => "/api/v1/mcp/tool-calls/" + id + "/reconcile";
  const payload = {runId: source.id, outcome: "applied", evidence: "target_log"};
  const decision = (id, data, options = {}) => page.request.post(base + path(id), {headers, data, ...options});
  expect((await decision(lost, payload, {headers: {}})).status()).toBe(401);
  expect((await decision(lost, {...payload, comment: "sensitive text"})).status()).toBe(400);
  const duplicate = '{"outcome":"not_applied","runId":' + JSON.stringify(payload.runId)
    + ',"outcome":"applied","evidence":"target_log"}';
  expect(JSON.parse(duplicate)).toEqual(payload);
  expect((await decision(lost, duplicate)).status()).toBe(400);
  expect((await decision(lost, {...payload, runId: answered})).status()).toBe(404);
  await page.goto(base + "/#runs/" + source.id);
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  const row = id => list.locator("li").filter({hasText: id});
  const launch = id => row(id).getByRole("button", {name: "Сверить результат вызова " + id});
  const submit = id => row(id).getByRole("button", {name: "Сохранить сверку"});
  const fill = async id => {
    await launch(id).click();
    await expect(submit(id)).toBeDisabled();
    await row(id).getByLabel("Результат в целевой системе").selectOption("applied");
    await expect(submit(id)).toBeDisabled();
    await row(id).getByLabel("Основание").selectOption("target_log");
    await expect(submit(id)).toBeEnabled();
  };
  await fill(lost);
  await row(lost).getByRole("button", {name: "Отложить"}).click();
  await expect(launch(lost)).toBeFocused();
  expect(store.listEvents().filter(e => e.type === "mcp.call.reconciled")).toHaveLength(0);
  await fill(lost);
  await expect.poll(() => list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const reachable = async () => expect.poll(() => row(lost).locator("form button").evaluateAll(buttons =>
    buttons.length === 2 && buttons.every(button => {
      const r = button.getBoundingClientRect();
      return r.width >= 44 && r.height >= 44 && [r.left + 3, r.right - 3].every(x =>
        [r.top + 3, r.bottom - 3].every(y => button.contains(document.elementFromPoint(x, y))));
    })), {timeout: 1800}).toBe(true);
  await reachable();
  await row(lost).screenshot({path: info.outputPath("reconcile-form.png"), scale: "css"});
  let writes = 0;
  await page.route("**" + path(lost), async route => {
    writes++;
    expect(route.request().postDataJSON()).toEqual(payload);
    const committed = await route.fetch();
    expect(committed.status()).toBe(200);
    await route.abort("failed");
  });
  await submit(lost).click();
  await expect(row(lost).getByRole("alert")).toContainText("не подтверждено");
  await expect(submit(lost)).toHaveCount(0);
  await row(lost).getByRole("button", {name: "Проверить запись"}).click();
  await expect(row(lost)).toContainText("Запись подтверждена");
  await expect(row(lost)).toContainText("Нет подтверждения инструмента");
  await expect(launch(lost)).toHaveCount(0);
  expect(writes).toBe(1);

  await fill(answered);
  const other = {...payload, outcome: "not_applied", evidence: "system_owner"};
  expect((await decision(answered, other)).status()).toBe(200);
  const conflict = page.waitForResponse(r => r.url().endsWith(path(answered)));
  await submit(answered).click();
  expect((await conflict).status()).toBe(409);
  await expect(row(answered).getByRole("alert")).toContainText("уже сохранена");
  await row(answered).getByRole("button", {name: "Проверить запись"}).click();
  await expect(row(answered)).toContainText("Подтверждено отсутствие записи");
  await expect(row(answered)).toContainText("Подтверждение владельца системы");
  await expect(row(answered)).toContainText("Ответ получен");
  await list.screenshot({path: info.outputPath("reconcile-status.png"), scale: "css"});
  await page.reload();
  await expect(list.locator(".run-mcp__receipt")).toHaveCount(2);
  await expect(list.getByRole("button", {name: /Сверить результат/})).toHaveCount(0);
  const audit = store.listEvents().filter(e => e.type === "mcp.call.reconciled");
  expect(audit).toHaveLength(2);
  expect(audit.map(event => event.data.callId).sort()).toEqual([answered, lost].sort());
  expect(JSON.stringify(audit)).not.toContain("sensitive");
  expect(store.db.prepare("SELECT id FROM runs").all()).toHaveLength(1);
  expect(store.db.prepare("SELECT id FROM mcp_tool_calls").all()).toHaveLength(2);
  expect(store.getRun(source.id).status).toBe("failed");
});

test("a confirmed receipt takes focus after one submission", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {source, ids: [callId]} = possibleWrites(store, 1);
  await page.goto(base + "/#runs/" + source.id);
  // Exercise the real API once the app's worker controls the page.
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  await list.getByRole("button", {name: /Сверить результат/}).click();
  const outcome = list.getByLabel("Результат в целевой системе");
  await expect(outcome).toBeFocused();
  await outcome.selectOption("not_applied");
  await list.getByLabel("Основание").selectOption("system_owner");
  await list.getByRole("button", {name: "Сохранить сверку"}).press("Enter");
  await expect(list.locator(".run-mcp__receipt")).toBeFocused();
  await expect(list.locator(".run-mcp__receipt")).toContainText("Подтверждено отсутствие записи");
  expect(store.listRunMcpActions(source.id, "default").actions[0]).toMatchObject({
    callId, receipt: {outcome: "not_applied", evidence: "system_owner"},
  });
  expect(store.listEvents().filter(event => event.type === "mcp.call.reconciled")).toHaveLength(1);
});

test("reconciliation uses a personal approval grant and persists independently of the current gateway", async ({page}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agat-reconcile-"));
  const port = fixturePort();
  const origin = "http://127.0.0.1:" + port;
  const open = () => new AgatStore(path.join(root, "history.db"), {
    seedDemo: false, credentialsKey: "synthetic-evidence-only", artifactsDir: path.join(root, "artifacts"),
  });
  const store = open();
  store.updateModelRouterPolicy({enabled: false});
  const stop = new AbortController();
  let server;
  try {
    const {source, ids: [callId]} = possibleWrites(store, 1);
    const {runId} = store.testProcessNode({input: "order", node: {id: "delivery", type: "http", name: "Доставка",
      position: {x: 1, y: 1}, config: {method: "POST", url: "https://example.test/orders", body: "{}", headers: {}}}});
    const worker = store.registerNode({name: "http-history", platform: "test", models: []}).id;
    const lease = store.leaseNext(worker);
    expect(lease.run.id).toBe(runId);
    store.cancelRun(runId);
    const users = new LocalIdentityProvider(store.db, origin);
    users.bootstrap("owner");
    const operator = users.createPrincipal({username: "checker", kind: "user", roles: ["operator"], projectIds: ["default"]});
    const token = scopes => users.issueCredential(operator.subject, {label: "Personal", purpose: "personal", application: "browser",
      roles: ["operator"], scopes, projectIds: ["default"], expiresAt: new Date(Date.now() + 3600000).toISOString()}).token;
    const read = token(["read", "run"]);
    const review = token(["read", "approve"]);
    server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
      localAuthOrigin: origin, allowedOrigins: [origin], adminToken: "", oidcEnabled: false, temporalEnabled: false,
      serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)),
      mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false,
    }, store, undefined, undefined, undefined, undefined, undefined, stop.signal);
    await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    const signin = async key => {
      await page.getByLabel("Персональный ключ", {exact: true}).fill(key);
      await page.getByRole("button", {name: "Войти", exact: true}).click();
      await expect(page.getByLabel("Активный проект")).toBeVisible();
      await page.goto(origin + "/#runs/" + source.id);
    };
    await page.goto(origin);
    await signin(read);
    const list = page.getByRole("region", {name: "Внешние действия MCP"});
    await expect(list).toContainText(callId);
    const button = list.getByRole("button", {name: /Сверить результат/});
    await expect(button).toHaveCount(0);
    const data = {runId: source.id, outcome: "applied", evidence: "system_owner"};
    const url = origin + "/api/v1/mcp/tool-calls/" + callId + "/reconcile";
    expect((await page.request.post(url, {headers: {authorization: "Bearer " + read}, data})).status()).toBe(403);
    const httpData = {runId, outcome: "not_applied", evidence: "target_log"};
    const actionUrl = origin + "/api/v1/http-actions/" + lease.stage.id + "/reconcile";
    await page.goto(origin + "/#runs/" + runId);
    const http = page.getByRole("region", {name: "HTTP-запросы"});
    await expect(http).toContainText("Исход неизвестен");
    await expect(http.getByRole("button", {name: /Сверить результат/})).toHaveCount(0);
    expect((await page.request.post(actionUrl, {headers: {authorization: "Bearer " + read}, data: httpData})).status()).toBe(403);
    await page.getByLabel("Открыть меню профиля").click();
    await page.getByRole("button", {name: "Выйти", exact: true}).click();
    await signin(review);
    await button.click();
    await list.getByLabel("Результат в целевой системе").selectOption("applied");
    await list.getByLabel("Основание").selectOption("system_owner");
    await list.getByRole("button", {name: "Сохранить сверку"}).click();
    await expect(list.locator(".run-mcp__receipt")).toContainText("checker");
    await page.goto(origin + "/#runs/" + runId);
    await http.getByRole("button", {name: /Сверить результат/}).click();
    await http.getByLabel("Результат в целевой системе").selectOption("not_applied");
    await http.getByLabel("Основание").selectOption("target_log");
    await http.getByRole("button", {name: "Сохранить сверку"}).click();
    await expect(http.locator(".run-mcp__receipt")).toContainText(/операция не выполнена.*checker/);
    await page.close();
    stop.abort();
    await new Promise(resolve => server.close(resolve));
    store.close();
    const recovered = open();
    try {
      const receipt = recovered.listRunMcpActions(source.id, "default").actions[0].receipt;
      expect(receipt).toMatchObject({outcome: "applied", evidence: "system_owner", actor: "checker"});
      expect(recovered.reconcileMcpCall(callId, "default", {subject: operator.subject, display: "checker"}, data)).toEqual(receipt);
      expect(recovered.listEvents().filter(e => e.type === "mcp.call.reconciled")).toHaveLength(1);
      const action = recovered.listRunHttpActions(runId, "default").actions[0];
      expect(action.outcome).toBe("unknown");
      expect(action.receipt).toMatchObject({outcome: "not_applied", evidence: "target_log", actor: "checker"});
      expect(recovered.reconcileHttpAction(lease.stage.id, "default", {subject: operator.subject, display: "checker"}, httpData)).toEqual(action.receipt);
      expect(recovered.listEvents().filter(e => e.type === "http.action.reconciled")).toHaveLength(1);
    } finally { recovered.close(); }
  } finally {
    if (!stop.signal.aborted) {
      await page.close();
      stop.abort();
      if (server?.listening) await new Promise(resolve => server.close(resolve));
      store.close();
    }
    await rm(root, {recursive: true, force: true});
  }
});
