import { expect } from "@playwright/test";
import { routedTest as test } from "./isolated-coordinator.mjs";

for (const path of ["approve", "reject", "moved"]) {
  test("the actual decision controls focus after a delayed overview: " + path, async ({page, recovery}) => {
    const {store, base, adminToken} = recovery;
    const source = store.createRun({name: "Проверка итогов", input: "Итоги", agentIds: ["collector"], approvalRequired: true});
    const url = base + "/api/v1/overview";
    const stale = await (await page.request.get(url, {headers: {"x-agat-admin-token": adminToken}})).json();
    const item = stale.approvals.find(item => item.runId === source.id);
    expect(item).toBeTruthy();
    if (path === "moved") await page.setViewportSize({width: 640, height: 500});
    await page.goto(base + "/#approvals");
    const main = page.locator("main#approvals");
    await main.locator(".approval-queue__item").click();
    const button = name => main.getByRole("button", {name, exact: true});
    if (path === "reject") {
      await button("Отклонить").click();
      await main.getByRole("textbox", {name: /Причина отклонения/}).fill("Расчёт неверен");
    }
    const submit = button(path === "reject" ? "Подтвердить отклонение" : "Разрешить продолжение");
    // The first refresh is older than the accepted decision. A later event delivers the outcome.
    let delayed = true;
    await page.route(url, route => delayed ? route.fulfill({json: stale}) : route.continue());
    let writes = 0;
    const isDecision = request => request.url().endsWith("/approvals/" + item.stageId) && request.method() === "POST";
    page.on("request", request => { if (isDecision(request)) writes++; });
    const saved = page.waitForResponse(r => isDecision(r.request()));
    await submit.press("Enter");
    expect((await saved).ok()).toBeTruthy();
    await expect(main.getByText("Решение сохранено.", {exact: false})).toBeVisible();
    await expect(button("Скопировать ссылку на запрос")).toHaveCount(0);
    await expect(submit).toHaveCount(0);
    await page.keyboard.press("Enter");
    const back = main.locator(".approval-detail__back");
    if (path === "moved") {
      await back.focus();
      await expect(back).toBeFocused();
    }
    await expect(main.locator(".approval-resolution")).toHaveCount(0);
    delayed = false;
    store.recordPlatformEvent("test.overview", "Обновление", {projectId: "default"});
    const result = main.locator(".approval-resolution--" + (path === "reject" ? "rejected" : "approved"));
    await expect(result).toBeVisible({timeout: 6000});
    await expect(path === "moved" ? back : result).toBeFocused({timeout: 1800});
    expect(writes).toBe(1);
    expect(store.listApprovalHistory("default", new URLSearchParams()).items).toHaveLength(1);
  });
}

test("the wide queue keeps its implicit selection when the event arrives before the POST reply", async ({page, recovery}) => {
  const {store, base} = recovery;
  await page.setViewportSize({width: 1440, height: 900});
  for (let i=0; i<2; i++) store.createRun({name: "Итог " + i, input: "Пример", agentIds: ["collector"], approvalRequired: true});
  await page.goto(base + "/#approvals");
  const main = page.locator("main#approvals");
  const current = main.locator(".approval-queue__item.is-selected");
  await expect(current).toHaveCount(1);
  const id = await current.getAttribute("data-approval-id");
  let done;
  const gate = new Promise(resolve => { done = resolve; });
  await page.route("**/api/v1/approvals/*", async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({response});
  });
  const button = main.getByRole("button", {name: "Разрешить продолжение", exact: true});
  const result = main.locator(".approval-resolution--approved");
  try {
    await button.press("Enter");
    await expect(result).toHaveAttribute("data-resolution", id, {timeout: 6500});
    await expect(button).toHaveCount(0);
  } finally { done(); }
  await expect(result).toBeFocused();
  await expect(current).toHaveAttribute("data-approval-id", id);
  await main.locator(".approval-queue__item--pending").click();
  await expect(result).toHaveCount(0);
  await expect(button).toBeEnabled();
});

for (const status of ["completed", "waiting_approval", "rejected", "expired"]) test("MCP focus follows the server response: " + status, async ({page, recovery}) => {
  const partial = status === "waiting_approval";
  const callId = "ef9114a9-bb26-47d2-8b64-a3bd458987ea";
  const {store, base, adminToken} = recovery;
  const run = store.createRun({name: "Запись", input: "Сумма", agentIds: ["collector"], approvalRequired: false});
  const baseView = await (await page.request.get(base + "/api/v1/overview", {headers: {"x-agat-admin-token": adminToken}})).json();
  const now = Date.now();
  if (status === "expired") await page.clock.install({time: new Date(now)});
  const action = {
    kind: "mcp_tool", callId, stageId: baseView.runs.find(item => item.id === run.id).stages[0].id, runId: run.id, runName: "MCP · finance",
    agentName: "finance.update", summary: "Обновить сумму", toolName: "finance.update",
    risk: "write", riskTier: "high", policy: "approval", requiredApprovals: partial ? 1 : 2,
    approvalCount: 0, approvers: [], policyVersion: 1, policySha256: "abc", policyReason: "Запись",
    arguments: {}, previewDiff: [], createdAt: new Date().toISOString(), expiresAt: new Date(now + (status === "expired" ? 10_000 : 60_000)).toISOString(),
  };
  let voted = false;
  let completed = false;
  await page.route("**/api/v1/overview", route => {
    const snapshot = {...action, requiredApprovals: 2, approvalCount: completed ? 2 : 1,
      approvers: completed ? ["first", "second"] : ["first"]};
    const event = {id: 9001, type: "approval.decision.recorded", runId: run.id, stageId: action.stageId,
      level: "info", message: "Согласовано", createdAt: new Date().toISOString(),
      data: {approvalId: "mcp:" + callId, callId, decision: "approve", actor: completed ? "second" : "first", snapshot}};
    return route.fulfill({json: {...baseView, approvals: completed ? [] : [voted ? snapshot : action],
      events: voted ? [...baseView.events, event] : baseView.events}});
  });
  await page.route("**/api/v1/mcp/tool-calls/" + callId + "/decision", route => {
    voted = status !== "rejected";
    completed = status === "completed";
    return route.fulfill({status: partial ? 202 : 200, json: {status}});
  });
  await page.goto(base + "/#approvals");
  const main = page.locator("main#approvals");
  await main.locator(".approval-queue__item").click();
  if (status === "expired") {
    const share = main.getByRole("button", {name: "Скопировать ссылку на запрос"});
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
      value: {writeText: async value => { window.saved = value; }}}));
    await share.click();
    const link = await page.evaluate(() => window.saved);
    expect(link).toBe(base + "/#approvals?requestId=mcp%3A" + callId + "&runId=" + run.id + "&projectId=default");
    await page.clock.fastForward(10_100);
    await expect(share).toHaveCount(0);
    await page.goto(link);
    await expect(page.getByRole("region", {name: "Проверка запроса"})).toContainText("Запрос недоступен");
    expect(voted).toBe(false);
    return;
  }
  const submit = main.locator(".approval-decision").getByRole("button", {name: "Разрешить вызов", exact: true});
  await submit.press("Enter");
  if (status === "rejected") {
    await expect(main.getByText(/Вызов отклонён при проверке/)).toBeVisible();
    await expect(main.getByText(/Решение сохранено|Ваш голос учтён/)).toHaveCount(0);
    await expect(submit).toHaveCount(0);
    return;
  }
  if (partial) {
    await expect(main.getByText(/Ваш голос учтён/)).toBeVisible();
    await expect(main.getByRole("button", {name: "Скопировать ссылку на запрос"})).toBeVisible();
    await expect(submit).toHaveCount(0);
    completed = true;
    store.recordPlatformEvent("test.overview", "Обновление", {projectId: "default"});
  }
  const result = main.locator(".approval-resolution--approved");
  await expect(result).toBeVisible({timeout: 6500});
  if (partial) await expect(result).not.toBeFocused();
  else await expect(result).toBeFocused();
});
