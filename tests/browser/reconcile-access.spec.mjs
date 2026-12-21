import {expect} from "@playwright/test";
import {routedTest as test} from "./isolated-coordinator.mjs";
import {possibleWrites} from "./mcp-attempts.mjs";

test("reauthentication during a reconciliation preserves the pending form until confirmation", async ({page, recovery}) => {
  const {store, base, adminToken} = recovery;
  const {source, ids: [callId]} = possibleWrites(store, 1);
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  await page.goto(base + "/#runs/" + source.id);
  await list.getByRole("button", {name: /Сверить результат/}).click();
  await list.getByLabel("Результат в целевой системе").selectOption("applied");
  await list.getByLabel("Основание").selectOption("target_log");
  await page.evaluate(() => localStorage.removeItem("agat.admin-token.v1"));
  const path = "/mcp/tool-calls/" + callId + "/reconcile";
  let complete;
  const gate = new Promise(resolve => { complete = resolve; });
  let accepted = 0;
  await page.route("**" + path, async route => {
    if (!route.request().headers()["x-agat-admin-token"]) return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    accepted++;
    await gate;
    await route.fulfill({response}).catch(() => {});
  });
  await list.getByRole("button", {name: "Сохранить сверку"}).click();
  const login = page.locator(".admin-token-dialog[open]");
  await login.getByLabel("Admin token").fill(adminToken);
  await login.getByRole("button", {name: "Продолжить"}).click();
  try {
    await expect.poll(() => accepted, {timeout: 3500}).toBe(1);
    await expect(list.getByRole("button", {name: "Сохраняем…"})).toBeDisabled({timeout: 2000});
  } finally { complete(); }
  await expect(list.locator(".run-mcp__receipt")).toContainText("Запись подтверждена", {timeout: 3000});
  expect(accepted).toBe(1);
  expect(store.listEvents().filter(event => event.type === "mcp.call.reconciled")).toHaveLength(1);
});

async function submit(row) {
  await row.getByRole("button", {name: /Сверить результат/}).click();
  await row.getByLabel("Результат в целевой системе").selectOption("applied");
  await row.getByLabel("Основание").selectOption("target_log");
  await row.getByRole("button", {name: "Сохранить сверку"}).click();
}

test("a save cannot lose its pending receipt to another row, refresh or pagination", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {source} = possibleWrites(store, 22);
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  await page.goto(base + "/#runs/" + source.id);
  const rows = list.locator("li");
  const refresh = list.getByRole("button", {name: "Обновить статусы"});
  const next = list.getByRole("button", {name: "Более ранние действия"});
  const previous = list.getByRole("button", {name: "Предыдущие действия"});
  const retry = list.getByRole("button", {name: "Проверить запись"});
  let writes = 0;
  const gate = Promise.withResolvers();
  await page.route("**/mcp/tool-calls/*/reconcile", async route => {
    if (++writes === 1) return route.fulfill({status: 409, json: {}});
    await gate.promise;
    await route.continue();
  });
  try {
    await submit(rows.first());
    await expect.poll(() => writes).toBe(1);
    await expect(rows.first()).toContainText("Статус изменился");
    await expect(retry).toBeEnabled();
    expect(store.listEvents().filter(event => event.type === "mcp.call.reconciled")).toHaveLength(0);
    await submit(rows.nth(1));
    await expect.poll(() => writes).toBe(2);
    await expect(refresh).toBeDisabled({timeout: 1500});
    await expect(next).toBeDisabled();
    await expect(retry).toBeDisabled();
    await expect(rows.nth(1)).toContainText("Сохраняем…");
  } finally { gate.resolve(); }
  await expect(rows.nth(1)).toContainText("Запись подтверждена");
  await expect(refresh).toBeEnabled();
  await expect(retry).toBeEnabled();
  await next.click();
  await expect(previous).toBeEnabled();
  await expect(rows).toHaveCount(2);
  await submit(rows.first());
  await expect(rows.first()).toContainText("Запись подтверждена");
  await previous.click();
  await expect(rows.nth(1)).toContainText("Запись подтверждена");
  expect(writes).toBe(3);
  expect(store.listEvents().filter(event => event.type === "mcp.call.reconciled")).toHaveLength(2);
});

test("malformed or mismatched receipts never confirm a positive or negative outcome", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {source} = possibleWrites(store, 7);
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  const rows = list.locator("li");
  const valid = {actor: "Оператор", evidence: "target_log", outcome: "applied", recordedAt: new Date().toISOString()};
  const bad = [{}, {...valid, outcome: "unknown"}, {...valid, actor: "   "}, {...valid, recordedAt: "invalid"},
    {...valid, evidence: "missing"}, {...valid, outcome: "not_applied"}, {...valid, evidence: "system_owner"}];
  let index = 0;
  await page.route("**/mcp/tool-calls/*/reconcile", route => route.fulfill({status: 200, json: bad[index++]}));
  await page.goto(base + "/#runs/" + source.id);
  for (let i = 0; i < bad.length; i++) {
    await submit(rows.nth(i));
    await expect(rows.nth(i)).toContainText("Сохранение не подтверждено", {timeout: 2000});
    await expect(list.locator(".run-mcp__receipt")).toHaveCount(0);
  }
  await page.route("**/runs/*/mcp-actions", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.actions[0].receipt = bad[1];
    await route.fulfill({response, json});
  }, {times: 1});
  await rows.first().getByRole("button", {name: "Проверить запись"}).click();
  await expect(list).toContainText("Не удалось проверить внешние действия");
  await expect(list.locator(".run-mcp__receipt")).toHaveCount(0);
  const reload = list.getByRole("button", {name: "Повторить проверку"});
  for (const actions of ["unexpected", [{callId: "missing-stage"}]]) {
    await page.route("**/runs/*/mcp-actions", route => route.fulfill({json: {actions, nextBefore: null}}), {times: 1});
    const read = page.waitForResponse(r => r.url().endsWith("/mcp-actions"));
    await reload.click();
    await read;
    await expect(list.getByRole("alert")).toContainText("Не удалось проверить внешние действия");
  }
  await reload.click();
  await expect(rows).toHaveCount(bad.length);
  expect(index).toBe(bad.length);
  expect(store.listEvents().some(event => event.type === "mcp.call.reconciled")).toBe(false);
});

test("extra HTTP fields cannot hide a valid MCP call or its reconciliation", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {source, ids: [id]} = possibleWrites(store, 1);
  await page.route("**/runs/*/mcp-actions", async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.actions[0], {method: "injected-method", key: "injected-key"});
    await route.fulfill({response, json});
  });
  await page.goto(base + "/#runs/" + source.id);
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  await expect(list).toContainText(id);
  await expect(list).not.toContainText("injected-");
  await expect(list.getByRole("button", {name: /Сверить результат/})).toBeVisible();
  await expect(list.getByRole("button", {name: /Копировать ключ/})).toHaveCount(0);
});

test("isolated MCP cleanup stays independent of the receipt and updates without another call", async ({ page, recovery }, info) => {
  const { store, base } = recovery;
  const model = "audit-test";
  store.createMcpServer({ name: "Сборка", namespace: "build", transport: "container", defaultPolicy: "approval",
    sandbox: { image: "example.invalid/build@sha256:" + "a".repeat(64), command: ["/opt/tool"],
      tool: { name: "verify", inputSchema: { type: "object" } } } });
  const agent = store.createAgent({ name: "Проверка изменений", role: "Проверка", model, systemPrompt: "Synthetic" });
  const node = store.registerNode({ name: "fixture", platform: "test", models: [model] });
  const run = store.createRun({ name: "Проверка сборки", input: "Fixture", agentIds: [agent.id], approvalRequired: false });
  const lease = store.leaseNext(node.id);
  const create = (key, completed) => {
    const { callId } = store.beginMcpToolCall({ nodeId: node.id, leaseId: lease.leaseId, publicName: "build__verify",
      clientCallId: key, arguments: {}, approvalTtlSeconds: 120, executionTtlSeconds: 60 }).call;
    expect(store.approveMcpToolCall(callId, "default", "operator", 90).execution).toBeTruthy();
    if (completed) store.completeMcpToolCall(callId, { message: "PRIVATE result" });
    else store.failMcpToolCall(callId, "PRIVATE details");
    return callId;
  };
  const stopped = { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" };
  const accepted = create("request", false);
  store.recordMcpSandboxCleanup(accepted, stopped);
  const none = create("none", false);
  store.recordMcpSandboxCleanup(none, { job: "not_submitted", secret: "not_submitted", networkPolicy: "not_submitted" });
  const unclear = create("unknown", false);
  store.recordMcpSandboxCleanup(unclear, { job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
  const missing = create("missing", true);
  expect(store.failLease(node.id, lease.leaseId, "Interrupted").retrying).toBe(false);
  await page.goto(base + "/#runs/" + run.id);
  const list = page.getByRole("region", { name: "Внешние действия MCP" });
  const row = id => list.getByRole("listitem").filter({ hasText: id });
  await expect(row(missing)).toContainText("Ответ получен");
  await expect(row(missing)).toContainText("Нет отчёта об очистке");
  await expect(row(unclear)).toContainText("Проверьте очистку среды");
  await expect(row(none)).toContainText("создание ресурсов не начиналось");
  await expect(row(accepted)).toContainText("Удаление ресурсов запрошено");
  await expect(row(accepted)).toContainText("Исход неизвестен");
  await expect(list).not.toContainText(/PRIVATE|delete_requested|unconfirmed|sandboxCleanup/);
  expect(await list.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  for (const id of [accepted, none, unclear, missing]) {
    const note = row(id).locator(".run-mcp__cleanup");
    await note.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(note).toBeInViewport({ ratio: 0.99 });
    expect(await note.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    })).toBe(true);
  }
  await page.screenshot({ path: info.outputPath("cleanup.png"), animations: "disabled", scale: "css" });
  await submit(row(unclear));
  await expect(row(unclear)).toContainText("Запись подтверждена");
  await expect(row(unclear)).toContainText("Проверьте очистку среды");
  store.recordMcpSandboxCleanup(missing, stopped);
  await list.getByRole("button", { name: "Обновить статусы" }).click();
  await expect(row(missing)).toContainText("Удаление ресурсов запрошено");
  await expect(row(missing)).toContainText("Ответ получен");
  await expect(row(unclear)).toContainText("Запись подтверждена");
  expect(store.listRunMcpActions(run.id, "default").actions).toHaveLength(4);
});

test("unknown cleanup metadata cannot confirm removal or hide the original MCP action", async ({ page, recovery }) => {
  const { store, base } = recovery;
  const { source, ids } = possibleWrites(store, 6);
  await page.route("**/runs/*/mcp-actions", async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const item of json.actions) {
      const index = ids.indexOf(item.callId);
      if (index === 0) continue; // legacy or HTTP
      item.sandboxCleanup = [null, "not_started", "PRIVATE", { job: "stopped" }, "pending", "pending"][index];
      if (index === 4) item.outcome = "executing";
    }
    await route.fulfill({ response, json });
  });
  await page.goto(base + "/#runs/" + source.id);
  const list = page.getByRole("region", { name: "Внешние действия MCP" });
  const row = index => list.getByRole("listitem").filter({ hasText: ids[index] });
  await expect(row(0)).toBeVisible();
  await expect(row(0).locator(".run-mcp__cleanup")).toHaveCount(0);
  await expect(row(4)).toContainText("Ожидается отчёт об очистке");
  for (const index of [1, 2, 3, 5]) {
    await expect(row(index)).toContainText("Проверьте очистку среды");
    await expect(row(index).getByRole("button", { name: /Сверить результат/ })).toBeVisible();
  }
  await expect(list).not.toContainText(/PRIVATE|stopped|создание ресурсов не начиналось|Удаление ресурсов запрошено/);
});
