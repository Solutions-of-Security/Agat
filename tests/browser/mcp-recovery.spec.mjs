import { expect } from "@playwright/test";
import { test } from "./isolated-coordinator.mjs";
import { normalizeCatalogTools } from "../../apps/coordinator/dist/mcp.js";

test("repeated agent names identify distinct stages and the history only asks for a token on demand", async ({page, recovery}) => {
  const {store, base, adminToken} = recovery;
  const server = store.createMcpServer({name: "Delivery", namespace: "mail", endpoint: "https://mail.invalid/mcp",
    trustAnnotations: true, defaultPolicy: "auto"});
  store.saveMcpCatalog(server.id, normalizeCatalogTools("mail", [
    {name: "send", inputSchema: {type: "object"}, annotations: {idempotentHint: true}},
  ]), 600_000, "private");
  const node = store.registerNode({name: "fixture", platform: "test", models: ["test"]});
  const agent = store.createAgent({name: "Связь", role: "Почта", model: "test", systemPrompt: "Send"});
  const source = store.createRun({name: "Отправка", input: "Test", agentIds: [agent.id, agent.id], approvalRequired: false});
  for (let i=0; i<2; i++) {
    const lease = store.leaseNext(node.id);
    const call = store.beginMcpToolCall({nodeId: node.id, leaseId: lease.leaseId, publicName: "mail__send",
      clientCallId: "test", arguments: {}, approvalTtlSeconds: 180, executionTtlSeconds: 90}).call;
    store.approveMcpToolCall(call.callId, "default", "operator", 90);
    store.completeMcpToolCall(call.callId, {text: "OK"});
    store.completeLease(node.id, lease.leaseId, "OK");
  }
  await page.goto(base + "/#knowledge");
  await expect(page.locator(".knowledge-page")).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("agat.admin-token.v1"));
  const unauthorized = page.waitForResponse(r => r.url().endsWith("/" + source.id + "/mcp-actions") && r.status() === 401);
  await page.evaluate(id => { location.hash = "#runs/" + id; }, source.id);
  await unauthorized;
  const prompt = page.locator(".admin-token-dialog[open]");
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  await expect(list.getByRole("alert")).toContainText("доступ", {timeout: 3000});
  await expect(prompt).toHaveCount(0);
  await list.getByRole("button", {name: "Повторить проверку"}).click();
  await prompt.getByLabel("Admin token").fill(adminToken);
  await prompt.getByRole("button", {name: "Продолжить"}).click();
  await expect(prompt).toHaveCount(0);
  await expect(list.locator("li")).toHaveCount(2);
  await expect(page.getByText("Не удалось загрузить форматы отчёта.", {exact: false})).toHaveCount(0);
  for (let i=1; i<=2; i++) {
    const row = list.locator("li").filter({hasText: "Этап " + i + " · Связь"});
    await expect(row.locator("time")).toContainText("UTC");
  }
});

test("a late trace does not interrupt opening a run whose failure left the overview", async ({page, recovery}) => {
  const {store, base, adminToken} = recovery;
  const node = store.registerNode({name: "fixture", platform: "test", models: ["test"]});
  const agent = store.createAgent({name: "Доставка", role: "Почта", model: "test", systemPrompt: "Sample"});
  const create = name => store.createRun({name, input: "Example", agentIds: [agent.id], approvalRequired: false});
  const source = create("Сбой доставки");
  const job = store.leaseNext(node.id);
  store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE id = ?").run(job.stage.id);
  expect(store.failLease(node.id, job.leaseId, "Embedding endpoint returned HTTP 503").retrying).toBe(false);
  create("Другой запуск");
  const latest = store.leaseNext(node.id);
  for (let i=0; i<90; i++) store.appendLeaseEvent(node.id, latest.leaseId, "info", "Filler " + i, null);
  store.completeLease(node.id, latest.leaseId, "OK");
  await page.goto(base + "/#knowledge");
  await expect(page.locator(".knowledge-page")).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("agat.admin-token.v1"));
  const response = (name, status) => page.waitForResponse(r => r.url().endsWith("/" + source.id + "/" + name) && r.status() === status, {timeout: 7000});
  const loading = [response("mcp-actions", 401), response("trace", 401)];
  await page.evaluate(id => { location.hash = "#runs/" + id; }, source.id);
  await Promise.all(loading);
  const list = page.getByRole("region", {name: "Внешние действия MCP"});
  await expect(list.getByRole("alert")).toContainText("доступ");
  const prompt = page.locator(".admin-token-dialog[open]");
  await expect(prompt).toHaveCount(0, {timeout: 2000});
  const authorized = [response("mcp-actions", 200), response("trace", 200)];
  await list.getByRole("button", {name: "Повторить проверку"}).click();
  await prompt.getByLabel("Admin token").fill(adminToken);
  await prompt.getByRole("button", {name: "Продолжить"}).click();
  await Promise.all(authorized);
  await expect(list).toHaveCount(0);
  await expect(page.locator("#run-result")).toContainText("503");
});
