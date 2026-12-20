import { expect, test } from "@playwright/test";
import { normalizeCatalogTools } from "../../apps/coordinator/dist/mcp.js";
import { withCatalog } from "./mcp-fixture.mjs";

const decision = /\/mcp\/tool-calls\/[^/]+\/decision$/;
const button = (root, name) => root.getByRole("button", { name, exact: true });

async function withFullWindow(run) {
  const calls = [];
  const upstream = {
    async callTool(_server, tool, _args, check) {
      check?.();
      calls.push(tool.name);
      return { resultType: "complete", content: [{ type: "text", text: "ok" }] };
    },
  };
  return withCatalog(async ({ store, origin, gateway }) => {
    const server = store.createMcpServer({
      name: "Учёт", namespace: "books", endpoint: "https://books.invalid/mcp",
      trustAnnotations: true, defaultPolicy: "auto",
    });
    const tools = ["find", "review"].map(name => ({
      name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true },
    }));
    store.saveMcpCatalog(server.id, normalizeCatalogTools("books", tools), 600_000, "private");
    store.setMcpToolPolicy(server.id, "review", "approval");
    const nodeId = store.registerNode({ enrollmentToken: "unused", name: "worker", platform: "test", models: ["test-model"] }).id;
    store.createRun({ name: "Проверка", input: "Проверить сведения", approvalRequired: false, agentIds: ["collector"] });
    const { leaseId } = store.leaseNext(nodeId, "test", true);
    store.db.prepare("UPDATE stages SET lease_expires_at=? WHERE lease_id=?")
      .run(new Date(Date.now()+600_000).toISOString(), leaseId);
    const start = tool => gateway.callLeaseTool({
      nodeId, leaseId, publicName: "books__" + tool, clientCallId: tool, arguments: {},
    });
    const first = await start("find");
    expect(first.status).toBe("completed");
    const ask = await start("review");
    expect(ask.status).toBe("waiting_approval");
    await run({ store, origin, calls, ask, first, pending: () => gateway.getLeaseCall(nodeId, leaseId, ask.callId) });
  }, { upstream, mcpToolStartsPerMinute: 1 });
}

test("MCP shows the shared limit and waits for another explicit vote without losing the draft", async ({page}, info) => {
  await withFullWindow(async ({store, origin, calls, ask, first, pending}) => {
    await page.clock.install();
    const writes = [];
    page.on("request", request => {
      if (request.method() === "POST" && decision.test(request.url())) writes.push(request.postDataJSON());
    });
    await page.goto(origin + "/#tools");
    const limit = page.locator(".mcp-server__limit");
    await expect(limit).toContainText("Лимит запусков за 60 с — 1");
    await expect(limit).toContainText("всех инструментов этого сервера");
    await limit.scrollIntoViewIfNeeded();
    expect(await limit.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await limit.locator("..").screenshot({path: info.outputPath("mcp-limit-card.png")});
    await page.goto(origin + "/#approvals");
    const main = page.locator("main#approvals");
    await main.locator(".approval-queue__item").click();
    const form = main.locator(".approval-decision");
    const approve = button(form,"Разрешить вызов");
    const comment = form.getByLabel(/Комментарий к решению/);
    await comment.fill("Повторно проверено");
    const limited = page.waitForResponse(r => decision.test(r.url()) && r.status() === 429);
    await approve.click();
    expect((await limited).headers()["retry-after"]).toMatch(/^\d+$/);
    const notice = form.getByRole("status");
    await expect(notice).toContainText("Голос не сохранён");
    await expect(notice).toContainText("вручную");
    await expect(approve).toBeDisabled();
    await expect(comment).toHaveValue("Повторно проверено");
    await expect(page.getByText(/Голос не сохранён/)).toHaveCount(1);
    expect(pending()).toMatchObject({ status: "waiting_approval", approvalCount: 0, expiresAt: ask.expiresAt });
    expect(calls).toEqual(["find"]);
    await expect(notice).toBeFocused();
    await expect(notice).toBeInViewport({ratio: 0.99});
    await expect.poll(() => notice.evaluate(node => {
      const {left, right, bottom} = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint((left + right) / 2, bottom - 3));
    })).toBe(true);
    await form.screenshot({path: info.outputPath("mcp-limit-vote.png")});
    await form.evaluate(node => node.requestSubmit());
    await button(form,"Отклонить").click();
    await expect(button(form,"Подтвердить отклонение")).toBeEnabled();
    await button(form,"Отмена").click();
    await expect(approve).toBeDisabled();
    store.db.prepare("UPDATE mcp_tool_calls SET started_at=? WHERE id=?")
      .run(new Date(Date.now()-65_000).toISOString(), first.callId);
    await comment.focus();
    await page.clock.fastForward(61_000);
    await expect(comment).toBeFocused();
    await expect(approve).toBeEnabled();
    await expect(notice).toContainText("подтвердите решение ещё раз");
    await expect(comment).toHaveValue("Повторно проверено");
    expect(writes).toHaveLength(1);
    expect(calls).toEqual(["find"]);
    await approve.press("Enter");
    await expect(main.locator(".approval-resolution--approved")).toBeVisible();
    expect(writes).toEqual(Array(2).fill({decision: "approve", comment: "Повторно проверено"}));
    expect(calls).toEqual(["find", "review"]);
    expect(pending()).toMatchObject({status: "completed", approvalCount: 1});
  });
});

test("a deadline inside the wait allows rejection, never a delayed approval", async ({ page }) => {
  await withFullWindow(async ({ store, origin, calls, ask, pending }) => {
    await page.clock.install();
    store.db.prepare("UPDATE mcp_tool_calls SET expires_at=? WHERE id=?")
      .run(new Date(Date.now()+40_000).toISOString(), ask.callId);
    const sent = [];
    page.on("request", req => {
      if (req.method() === "POST" && decision.test(req.url())) sent.push(req.postDataJSON().decision);
    });
    await page.goto(origin + "/#approvals");
    const main = page.locator("main#approvals");
    await main.locator(".approval-queue__item").click();
    const form = main.locator(".approval-decision");
    await button(form,"Разрешить вызов").click();
    await expect(form.getByRole("status")).toContainText("К моменту повтора срок согласования истечёт");
    await expect(button(form,"Разрешить вызов")).toBeDisabled();
    await button(form,"Отклонить").click();
    await form.getByLabel(/Причина отклонения/).fill("Нет времени на повтор");
    await button(form,"Подтвердить отклонение").click();
    await expect(main.locator(".approval-resolution--rejected")).toBeVisible();
    await page.clock.fastForward(70_000);
    expect(sent).toEqual(["approve","reject"]);
    expect(pending().status).toBe("rejected");
    expect(calls).toEqual(["find"]);
  });
});

test("unknown limits and unrelated rate errors do not imply that a vote was rolled back", async ({page}) => {
  await withFullWindow(async ({origin, calls}) => {
    let value;
    await page.route("**/api/v1/overview", async route => {
      const response = await route.fetch();
      const body = await response.json();
      body.mcp.servers[0].connector = value;
      return route.fulfill({response,json:body});
    });
    await page.goto(origin + "/#tools");
    const card = page.locator(".mcp-server");
    await expect(card).toContainText("Учёт");
    await expect(card.locator(".mcp-server__limit")).toHaveCount(0);
    value = {rateLimit:{starts:3,windowSeconds:3600,scope:"project-server"}};
    await page.reload();
    await expect(card).toContainText("Учёт");
    await expect(card.locator(".mcp-server__limit")).toHaveCount(0);
    let attempt = 0;
    await page.route(decision, route => route.fulfill({status:429, headers:{"Retry-After":"5"}, json: ++attempt === 1 ?
      {code:"OTHER",error:"Другая пауза"} :
      {code:"MCP_START_LIMIT",error:"Unexpected message",retryAfterSeconds:"not a number"}}));
    await page.clock.install();
    await page.goto(origin + "/#approvals");
    const main = page.locator("main#approvals");
    await main.locator(".approval-queue__item").click();
    const form = main.locator(".approval-decision");
    const approve = button(form,"Разрешить вызов");
    await approve.click();
    await expect(form.getByRole("alert")).toContainText("Другая пауза");
    await expect(form.getByText(/Голос не сохранён/)).toHaveCount(0);
    await approve.click();
    await expect(form.getByRole("status")).toContainText("вручную");
    await expect(page.getByText(/Unexpected message/)).toHaveCount(0);
    await expect(approve).toBeDisabled();
    await page.clock.fastForward(6000);
    await expect(approve).toBeEnabled();
    expect(attempt).toBe(2);
    expect(calls).toEqual(["find"]);
  });
});

test("a later expiry disables both actions and sharing without waiting for another overview", async ({page}) => {
  await withFullWindow(async ({origin, store, ask, calls}) => {
    const serverTime = Date.now();
    // Move the browser an hour ahead. Only the server's Date can align
    // the returned delay, deadline label, link and buttons here.
    await page.clock.install({time:new Date(serverTime + 3_600_000)});
    store.db.prepare("UPDATE mcp_tool_calls SET expires_at=? WHERE id=?")
      .run(new Date(serverTime+45_000).toISOString(), ask.callId);
    let writes = 0;
    await page.route(decision, route => {
      writes++;
      return route.fulfill({status:429,headers: {date: new Date(serverTime).toUTCString()},
        json:{code:"MCP_START_LIMIT",retryAfterSeconds:5}});
    });
    await page.goto(origin + "/#approvals");
    const main = page.locator("main#approvals");
    await main.locator(".approval-queue__item").click();
    const approve = button(main,"Разрешить вызов");
    const share = button(main,"Скопировать ссылку на запрос");
    await approve.click();
    await expect(approve).toBeDisabled();
    await expect(share).toBeVisible();
    await expect(main.locator(".approval-context")).not.toContainText(/истёк/i);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    // The deadline must close the form while polling is still waiting.
    await page.route("**/api/v1/overview", async route => {
      await held;
      await route.continue();
    });
    try {
      await page.clock.fastForward(6000);
      await expect(approve).toBeEnabled();
      await button(main,"Отклонить").click();
      await expect(button(main,"Подтвердить отклонение")).toBeVisible();
      await page.clock.fastForward(46_000);
      await expect(main.getByText("Срок согласования истёк. Голос не сохранён.")).toBeVisible();
      await expect(share).toHaveCount(0);
      await expect(main.locator("form.approval-decision")).toHaveCount(0);
    } finally { release(); }
    expect(writes).toBe(1);
    expect(calls).toEqual(["find"]);
  });
});

test("a limited implicit selection survives a higher priority request, then clears on explicit navigation", async ({page}) => {
  await page.setViewportSize({width:1440,height:900});
  await withFullWindow(async ({origin, store, ask, calls}) => {
    let urgent = false;
    const urgentId = "43d60730-9b24-4d71-8142-0c51153ca45b";
    await page.route("**/api/v1/overview", async route => {
      const response = await route.fetch();
      const body = await response.json();
      if (urgent) body.approvals.unshift({...body.approvals[0],callId:urgentId,
        risk:"destructive",riskTier:"critical",toolName:"books__urgent"});
      return route.fulfill({response,json:body});
    });
    await page.goto(origin + "/#approvals");
    const main = page.locator("main#approvals");
    const selected = main.locator(".approval-queue__item.is-selected");
    const comment = main.getByLabel(/Комментарий к решению/);
    await expect(selected).toHaveAttribute("data-approval-id","mcp:"+ask.callId);
    await comment.fill("Только для первого запроса");
    await button(main,"Разрешить вызов").click();
    await expect(main.locator(".approval-decision__limit")).toBeVisible();
    urgent = true;
    store.recordPlatformEvent("test.overview","Обновление",{projectId:"default"});
    const first = main.locator(".approval-queue__item").first();
    await expect(first).toHaveAttribute("data-approval-id","mcp:"+urgentId);
    await expect(selected).toHaveAttribute("data-approval-id","mcp:"+ask.callId);
    await expect(comment).toHaveValue("Только для первого запроса");
    await expect(button(main,"Разрешить вызов")).toBeDisabled();
    await first.click();
    await expect(selected).toHaveAttribute("data-approval-id","mcp:"+urgentId);
    await expect(main.locator(".approval-decision__limit")).toHaveCount(0);
    await expect(comment).toHaveValue("");
    expect(calls).toEqual(["find"]);
  });
});
