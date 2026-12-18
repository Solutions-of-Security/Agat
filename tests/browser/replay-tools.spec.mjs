import { expect } from "@playwright/test";
import { test } from "./isolated-coordinator.mjs";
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
