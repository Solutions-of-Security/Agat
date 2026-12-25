import { expect, test } from "@playwright/test";
import { LocalIdentityProvider } from "../../apps/coordinator/dist/local-identities.js";
import { normalizeCatalogTools } from "../../apps/coordinator/dist/mcp.js";
import { setProjectPolicy } from "../../apps/coordinator/dist/project-transfer-policy.js";
import { withCatalog } from "./mcp-fixture.mjs";
import { withForms } from "./local-forms.mjs";

const button = (root,name) => root.getByRole("button",{name,exact:true});
const title = "MCP по HTTP";
const settings = {name:"Продажи",namespace:"sales",endpoint:"https://sales.invalid",defaultPolicy:"approval"};
const tools = normalizeCatalogTools("sales",[{name:"list",inputSchema:{type:"object"}}]);

async function open(page) {
  await button(page,title).click();
  return page.getByRole("dialog",{name:title});
}

test("block and restore HTTP tools without contacting the server until a versioned sync",async ({page},info) => {
  const calls=[];
  const upstream = {listTools:async server=>{
    calls.push(server.endpoint);
    return {tools,cacheScope:"private",ttlMs:60_000};
  }};
  await withCatalog(async ({origin,store})=>{
    const {id} = store.createMcpServer(settings);
    store.saveMcpCatalog(id,tools,60_000,"private");
    await page.goto(origin+"/#tools");
    const sync=button(page,"Синхронизировать");
    await expect(sync).toBeEnabled();
    const box=await open(page);
    await expect(box).toContainText("Проект default");
    await expect(box).toContainText("имя инструмента и аргументы");
    await button(box,"Запретить передачу").press("Enter");
    await expect(button(box,"Отмена")).toBeFocused();
    await expect(box).toContainText("Уже переданные данные");
    expect(await box.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await page.screenshot({path:info.outputPath("mcp-permission.png"),animations:"disabled"});
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Передача запрещена");
    await expect(box).toContainText("Версия 1");
    await page.keyboard.press("Escape");
    await expect(button(page,title)).toBeFocused();
    await expect(sync).toBeDisabled();
    await expect(page.locator(".mcp-health")).toHaveText("приостановлен");
    await expect(page.locator(".mcp-tool__decision")).toHaveText("приостановлено");
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("0");
    await expect(page.getByText(/Проект запретил MCP по HTTP/)).toBeVisible();
    for (const locator of [button(page,title),button(page.locator("#tools"),"Добавить сервер")]) {
      expect(await locator.evaluate(node=>{
        const bounds=node.getBoundingClientRect();
        return bounds.left>=-1 && bounds.right<=innerWidth+1 && node.scrollWidth<=node.clientWidth+1;
      })).toBe(true);
    }
    await page.screenshot({path:info.outputPath("mcp-denied.png"),animations:"disabled"});
    await button(page,"Настроить сервер").click();
    const editor=page.getByRole("dialog",{name:"Настройка MCP-сервера"});
    await expect(editor).toContainText("Сохранится только настройка");
    await button(editor,"Отмена").click();
    await button(await open(page),"Разрешить передачу").click();
    await expect(box).toContainText("автоматически обновить каталоги");
    await button(box,"Подтвердить разрешение").click();
    await expect(box).toContainText("Версия 2");
    await page.keyboard.press("Escape");
    await expect(sync).toBeEnabled();
    expect(calls).toEqual([]);
    const url=origin+"/api/v1/mcp/servers/"+id+"/sync";
    const expectedSettingsRevision=store.getMcpServerConnection(id).settingsRevision;
    const response=page.waitForResponse(r=>r.url()===url);
    await sync.click();
    const result=await response;
    expect(result.request().postDataJSON()).toEqual({expectedPolicyRevision:2,expectedSettingsRevision});
    expect(result.status()).toBe(200);
    expect(calls).toHaveLength(1);
    const status=async data=>(await page.request.post(url,{data})).status();
    expect(await status({expectedPolicyRevision:2})).toBe(400);
    expect(await status({expectedSettingsRevision})).toBe(400);
    expect(await status({expectedSettingsRevision,expectedPolicyRevision:0})).toBe(409);
    await page.route(url,async route=>{
      store.updateMcpServer(id,{endpoint:"https://changed.invalid"});
      await route.continue();
    },{times:1});
    const rejected=page.waitForResponse(r=>r.url()===url);
    await sync.click();
    expect((await rejected).status()).toBe(409);
    await expect(page.locator(".mcp-page__error")).toContainText("Синхронизация отклонена");
    await expect(page.locator(".mcp-server__head")).toContainText("changed.invalid");
    expect(await status({expectedSettingsRevision,expectedPolicyRevision:2})).toBe(409);
    const changed=store.getMcpServerConnection(id).settingsRevision;
    expect(await status({expectedSettingsRevision:changed,expectedTransport:"stdio"})).toBe(409);
    expect(calls).toHaveLength(1);
  },{upstream});
});

test("a new permission invalidates an open HTTP editor and prevents registration with a stale revision",async ({page})=>{
  const calls=[];
  await withCatalog(async ({origin,store})=>{
    const {id}=store.createMcpServer(settings);
    await page.goto(origin+"/#tools");
    await button(page,"Настроить сервер").click();
    const editor=page.getByRole("dialog",{name:"Настройка MCP-сервера"});
    await editor.getByRole("textbox",{name:"Название",exact:true}).fill("Правка");
    setProjectPolicy(store,"default","mcp","admin",{enabled:false,revision:0});
    setProjectPolicy(store,"default","mcp","admin",{enabled:true,revision:1});
    const url=origin+"/api/v1/mcp/servers";
    const response=page.waitForResponse(r=>r.url()===url+"/"+id && r.request().method()==="PATCH");
    await button(editor,"Сохранить").click();
    const patch=await response;
    expect(patch.request().postDataJSON().expectedPolicyRevision).toBe(0);
    expect(patch.status()).toBe(409);
    await expect(button(editor,"Сохранить")).toBeDisabled();
    await expect(editor).toContainText("Откройте форму заново");
    expect(store.getMcpServerConnection(id).name).toBe(settings.name);
    const data={...settings,namespace:"new",expectedPolicyRevision:0};
    expect((await page.request.post(url,{data})).status()).toBe(409);
    expect(store.listMcpServers()).toHaveLength(1);
    expect(calls).toEqual([]);
  },{upstream:{listTools:async server=>{calls.push(server.endpoint);throw new Error("unexpected request");}}});
});

for (const mode of ["missing","project","version","settings"]) test("withhold HTTP sync for "+mode+" overview",async ({page})=>{
  await withCatalog(async ({origin,store})=>{
    store.createMcpServer(settings);
    await page.route("**/api/v1/overview*",async route=>{
      const response=await route.fetch();
      const json=await response.json();
      if (mode==="missing") delete json.mcp.httpAccess;
      if (mode==="settings") delete json.mcp.servers[0].settingsRevision;
      if (mode==="project") json.mcp.httpAccess.projectId="other";
      if (mode==="version") json.mcp.httpAccess.revision=1;
      await route.fulfill({response,json});
    });
    await page.goto(origin+"/#tools");
    if (mode==="project") {
      await expect(page.getByText("Не удалось подтвердить проект.",{exact:false})).toBeVisible();
      await expect(page.locator(".mcp-server")).toHaveCount(0);
    } else {
      await expect(button(page,"Синхронизировать")).toBeDisabled();
      if (mode==="settings") {
        await button(page,"Настроить сервер").click();
        const editor=page.getByRole("dialog",{name:"Настройка MCP-сервера"});
        await expect(button(editor,"Сохранить")).toBeDisabled();
        await expect(editor).toContainText("подтвердить версию настроек");
      } else await expect(page.getByText(/Разрешение MCP по HTTP не подтверждено/)).toBeVisible();
    }
  });
});

test("a read-only administrator can check HTTP permission without editing it",async ({page})=>{
  await withForms(page,async ({users,login,origin})=>{
    const roles=["admin"],projectIds=["default"];
    const reader=users.createPrincipal({username:"mcp-reader",kind:"user",roles,projectIds});
    const key=users.issueCredential(reader.subject,{label:"Read only",purpose:"personal",application:"browser",
      roles,projectIds,scopes:["read"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    await page.goto(origin);
    await login(key.token);
    await page.goto(origin+"/#tools");
    const box=await open(page);
    await expect(box).toContainText("Доступно только чтение");
    await expect(button(box,"Запретить передачу")).toHaveCount(0);
  });
});

test("a recovery form pins the HTTP revision and a topbar request is consumed only once",async ({page})=>{
  await withCatalog(async ({origin})=>{
    await page.goto(origin+"/#tools?tool=reports__read");
    await button(page.locator("#mcp-missing-tool"),"Добавить сервер").click();
    const dialog=page.getByRole("dialog");
    await expect(button(dialog,"Сохранить")).toBeEnabled();
    await button(dialog,"Отмена").click();
    await button(page.getByRole("banner"),"Поиск и действия").click();
    await page.getByRole("combobox", {name:"Найти в проекте"}).fill("Новый MCP-сервер");
    await page.getByRole("option", {name:/Новый MCP-сервер/}).click();
    await expect(dialog).toBeVisible();
    await button(dialog,"Отмена").click();
    await page.goto(origin+"/#models");
    await expect(page.locator("#tools")).toHaveCount(0);
    await page.goto(origin+"/#tools");
    await expect(button(page,title)).toBeVisible();
    await expect(dialog).toHaveCount(0);
  });
});

test("explicit permission reload can prompt the local administrator without replaying a write",async ({page})=>{
  const adminToken="ephemeral-mcp-browser-test";
  await withCatalog(async ({origin})=>{
    const attempts=[];
    page.on("request",r=>{
      if (r.url().endsWith("/connections/mcp-policy")) attempts.push(r.method());
    });
    await page.goto(origin+"/#tools");
    const box=await open(page);
    await expect(box).toContainText("Подтвердите доступ");
    const prompt=page.locator(".admin-token-dialog[open]");
    await expect(prompt).toHaveCount(0);
    await button(box,"Обновить данные").click();
    await prompt.getByLabel("Admin token").fill(adminToken);
    await button(prompt,"Продолжить").click();
    await expect(box).toContainText("Передача разрешена");
    await button(box,"Запретить передачу").click();
    await page.route("**/connections/mcp-policy",async route=>{
      if (route.request().method()==="PUT") await route.fulfill({status:401,json:{error:"expired"}});
      else await route.continue();
    });
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Подтвердите доступ");
    await expect(prompt).toHaveCount(0);
    await button(box,"Обновить данные").click();
    await expect(box).toContainText("Передача разрешена");
    expect(attempts.filter(m=>m==="PUT")).toEqual(["PUT"]);
  },{adminToken});
});

test("older clients use the current project permission for an empty sync request",async ({request})=>{
  let contacts=0;
  const upstream={listTools:async ()=>{contacts++;return {tools,cacheScope:"private",ttlMs:60_000};}};
  await withCatalog(async ({origin,store})=>{
    const {id}=store.createMcpServer(settings);
    const sync=()=>request.post(origin+"/api/v1/mcp/servers/"+id+"/sync");
    expect((await sync()).status()).toBe(200);
    expect(contacts).toBe(1);
    setProjectPolicy(store,"default","mcp","admin",{enabled:false,revision:0});
    expect((await sync()).status()).toBe(403);
    const data={...settings,name:"Новая запись",namespace:"new",expectedPolicyRevision:1};
    const created=await request.post(origin+"/api/v1/mcp/servers",{data});
    expect(created.status()).toBe(201);
    expect(store.listMcpServers()).toHaveLength(2);
    expect(contacts).toBe(1);
  },{upstream});
});

test("emergency deny covers all projects and lifting it never resumes rejected calls", async ({ page }, info) => {
  const contacts = [];
  const upstream = { async callTool() { contacts.push("call"); throw new Error("Unexpected call"); } };
  await withCatalog(async ({ store, origin, gateway }) => {
    store.createProject({ id: "second", name: "Второй проект" });
    store.updateScheduler("parallel", 2);
    const projects = [];
    for (const project of ["default", "second"]) {
      const server = store.createMcpServer(settings, project);
      store.saveMcpCatalog(server.id, tools, 600_000, "private");
      const model = "model-" + project;
      const agent = store.createAgent({ name: project, role: "Test", systemPrompt: "Fixture", model }, project);
      const nodeId = store.registerNode({ name: project, enrollmentToken: "unused", platform: "test", models: [model] }).id;
      store.createRun({ name: project, input: "Проверить", approvalRequired: false, agentIds: [agent.id] }, project);
      const { leaseId } = store.leaseNext(nodeId, "test", true);
      const ask = clientCallId => gateway.callLeaseTool({
        nodeId, leaseId, publicName: "sales__list", clientCallId, arguments: {},
      });
      const pending = await ask("first");
      expect(pending.status).toBe("waiting_approval");
      projects.push({ ask, status: () => gateway.getLeaseCall(nodeId, leaseId, pending.callId).status });
    }

    const initialRevision = store.getMcpEmergencyDenyState().revision;
    const put = request => request.url().startsWith(origin + "/api/v1/mcp/emergency-deny") && request.method() === "PUT";
    const writes = [];
    page.on("request", request => { if (put(request)) writes.push(request.postDataJSON()); });
    await page.goto(origin + "/#tools");
    const enable = button(page, "Блокировать все вызовы");
    const disable = button(page, "Снять блокировку");
    const dialog = page.getByRole("dialog");
    const field = dialog.getByRole("textbox");
    const summary = page.locator(".mcp-summary strong");
    await expect(summary.nth(3)).toHaveText("1");
    await enable.click();
    await expect(dialog).toContainText("Все проекты этой установки");
    await expect(dialog).toContainText("ожидающие согласования");
    await expect(dialog).toContainText("задачи могут прерваться");
    await expect(dialog).toContainText("HTTP-запросы отозвать нельзя");
    await expect(dialog).toContainText("видна во всех проектах");
    await expect(field).toHaveValue("");
    await expect(dialog).toContainText("До 500 символов");
    await expect(dialog).toBeInViewport({ ratio: 0.98 });
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: info.outputPath("emergency.png"), animations: "disabled", scale: "css" });
    await field.fill("   ");
    const confirm = button(dialog, "Включить запрет");
    await confirm.click();
    await expect(dialog).toContainText("Укажите причину");
    const overLimit = "Я".repeat(499) + "😀";
    await field.fill(overLimit);
    await confirm.click();
    await expect(dialog).toContainText("Не больше 500 символов");
    await expect(field).toHaveValue(overLimit);
    await button(dialog, "Отмена").click();
    expect(writes).toEqual([]);
    expect(projects.map(x => x.status())).toEqual(["waiting_approval", "waiting_approval"]);

    const reason = "Проверка ".padEnd(500, "Я");
    await enable.click();
    await field.fill(reason);
    await confirm.click();
    const banner = page.locator(".mcp-banner--error").filter({ hasText: "во всех проектах" });
    await expect(banner).toContainText(reason);
    await expect(banner).toContainText("Отклонено при включении запрета — 2");
    await expect(banner).toContainText("Выполняется по данным страницы — 0");
    expect(await banner.evaluate(node => node.scrollWidth <= node.clientWidth + 1
      && node.getBoundingClientRect().right <= innerWidth + 1)).toBe(true);
    await expect(summary.nth(2)).toHaveText("0");
    await expect(summary.nth(3)).toHaveText("0");
    for (const project of projects) {
      expect(project.status()).toBe("rejected");
      expect(await project.ask("blocked")).toMatchObject({ status: "rejected", error: expect.stringContaining("emergency-deny") });
    }
    const denied = store.getMcpPolicySnapshot("second").emergencyDeny;
    expect(denied).toMatchObject({ enabled: true, reason, pendingCallsDenied: 2 });
    expect(denied.revision).not.toBe(initialRevision);
    await page.reload();
    await disable.click();
    await expect(dialog).toContainText(reason);
    await expect(dialog).toContainText("Все проекты этой установки");
    await expect(dialog).toContainText("не возобновятся");
    await expect(field).toHaveValue("");
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    const activeReason = dialog.locator(".action-dialog__subject strong");
    await expect(activeReason).toHaveText(reason);
    await expect(dialog.locator(".action-dialog__subject")).toBeFocused();
    await page.screenshot({ path: info.outputPath("release.png"), animations: "disabled", scale: "css" });
    await expect(activeReason).toBeInViewport({ ratio: 0.95, timeout: 2000 });
    await field.fill("Проверены правила");
    const release = button(dialog, "Снять запрет");
    await expect(release).toBeDisabled();
    await dialog.getByRole("checkbox", { name: /для всех проектов/ }).check();
    await release.click();
    await expect(enable).toBeVisible();
    await expect(banner).toHaveCount(0);
    await expect(summary.nth(2)).toHaveText("1");
    expect(writes).toEqual([
      { enabled: true, reason, expectedRevision: initialRevision },
      { enabled: false, reason: "Проверены правила", expectedRevision: denied.revision },
    ]);
    for (const project of projects) {
      expect(project.status()).toBe("rejected");
      expect((await project.ask("fresh")).status).toBe("waiting_approval");
    }
    expect(contacts).toEqual([]);
  }, { upstream });
});

test("an old MCP confirmation cannot lift a newer emergency switch from a second administrator", async ({ page, request }, info) => {
  await withCatalog(async ({ store, origin, owner }) => {
    const users = new LocalIdentityProvider(store.db, origin);
    const roles = ["admin"], projectIds = ["*"];
    const peer = users.createPrincipal({ username: "second-admin", kind: "user", roles, projectIds });
    const key = users.issueCredential(peer.subject, { label: "Fixture", purpose: "personal", application: "browser",
      roles, projectIds, scopes: ["read", "admin"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const url = origin + "/api/v1/mcp/emergency-deny";
    const login = async (client, token) => {
      const response = await client.post(origin + "/api/v1/auth/local/login", { headers: { origin }, data: { token } });
      expect(response.status()).toBe(200);
      const headers = { origin, "x-agat-project-id": "default", "x-agat-csrf-token": (await response.json()).csrfToken };
      return data => client.put(url, { headers, data });
    };
    const primary = await login(page.request, owner.token);
    const other = await login(request, key.token);
    const first = await primary({ enabled: true, reason: "Проверка отчётов" });
    expect(first.status()).toBe(200);
    const original = await first.json();
    await page.goto(origin + "/#tools");
    const writes = [];
    page.on("request", r => { if (r.method() === "PUT" && r.url().startsWith(url)) writes.push(r.postDataJSON()); });
    const disable = button(page, "Снять блокировку");
    const dialog = page.getByRole("dialog");
    const confirm = async reason => {
      await dialog.getByRole("checkbox").check();
      await dialog.getByRole("textbox").fill(reason);
      const result = page.waitForResponse(r => r.url() === url + "/release" && r.request().method() === "PUT");
      await button(dialog, "Снять запрет").click();
      return result;
    };
    await disable.click();
    await expect(dialog).toContainText(original.reason);
    const replacement = await other({ enabled: true, reason: "Проверка хранилища", expectedRevision: original.revision });
    expect(replacement.status()).toBe(200);
    const current = await replacement.json();
    expect(current.actor).not.toBe(original.actor);
    const stale = await confirm("Отчёты проверены");
    expect(stale.status()).toBe(409);
    expect((await stale.json()).code).toBe("MCP_EMERGENCY_CONFLICT");
    expect(store.getMcpEmergencyDenyState()).toMatchObject(current);
    await expect(page.locator(".mcp-page__error")).toContainText("Запрет MCP изменился");
    await expect(page.locator(".mcp-banner--error")).toContainText(current.reason);
    await disable.click();
    await expect(dialog.locator(".action-dialog__subject")).toBeFocused();
    await expect(dialog).toContainText(current.reason);
    await expect(dialog.getByRole("textbox")).toHaveValue("");
    await expect(dialog.getByRole("checkbox")).not.toBeChecked();
    await expect(button(dialog, "Снять запрет")).toBeDisabled();
    await page.screenshot({ path: info.outputPath("emergency-review.png"), animations: "disabled", scale: "css" });
    expect((await confirm("Обе проверки завершены")).status()).toBe(200);
    await expect(button(page, "Блокировать все вызовы")).toBeVisible();
    expect(writes).toEqual([
      { enabled: false, expectedRevision: original.revision, reason: "Отчёты проверены" },
      { enabled: false, expectedRevision: current.revision, reason: "Обе проверки завершены" },
    ]);
    expect(store.getMcpEmergencyDenyState().enabled).toBe(false);
  }, { local: true });
});

test("an unversioned MCP overview cannot authorize lifting the emergency switch", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const url = origin + "/api/v1/mcp/emergency-deny";
    const change = data => page.request.put(url, { data });
    const legacy = await change({ enabled: true, reason: "Ручная остановка" });
    expect(legacy.status()).toBe(200);
    const active = await legacy.json();
    expect((await change({ enabled: false, reason: "Вернуть доступ" })).status()).toBe(409);
    for (const expectedRevision of [null, 1, "", "x".repeat(64)]) {
      expect((await change({ enabled: false, reason: "Вернуть доступ", expectedRevision })).status()).toBe(400);
    }
    expect((await change({ enabled: false, reason: "Я".repeat(501), expectedRevision: active.revision })).status()).toBe(400);
    await page.route("**/api/v1/overview*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      delete json.mcp.policy.emergencyDeny.revision;
      await route.fulfill({ response, json });
    });
    await page.goto(origin + "/#tools");
    await expect(button(page, "Снять блокировку")).toBeDisabled();
    await expect(page.getByText(/Версия запрета не подтверждена/)).toBeVisible();
    expect(store.getMcpEmergencyDenyState()).toMatchObject(active);
  });
});

test("an ambiguous emergency record gives no release revision and can be stopped without one", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const base = origin + "/api/v1/mcp";
    const write = data => page.request.put(base + "/emergency-deny", { data });
    const server = store.createMcpServer(settings);
    store.saveMcpCatalog(server.id, tools, 600_000, "private");
    expect(store.listMcpServers()[0].tools[0].policy).toBe("approval");
    const corrupt = store.db.prepare("UPDATE settings SET value=? WHERE key='mcp_emergency_deny'");
    for (const raw of ["{", '{"enabled":"false"}', '{"enabled":true,"enabled":false}']) {
      const old = store.getMcpEmergencyDenyState();
      corrupt.run(raw);
      const result = await page.request.get(base + "/policy");
      if (result.ok()) {
        const state = (await result.json()).emergencyDeny;
        expect(state.enabled).toBe(true);
        expect(state.revision).toBeNull();
        expect(store.listMcpServers()[0].tools[0].policy).toBe("deny");
      } else {
        expect((await result.json()).error).toContain("подтвердить состояние");
      }
      const release = await write({ enabled: false, reason: "Пересмотр", expectedRevision: old.revision });
      expect([400, 409]).toContain(release.status());
      expect(store.getSetting("mcp_emergency_deny")).toBe(raw);
      const stopped = await write({ enabled: true, reason: "Проверить состояние" });
      expect(stopped.status()).toBe(200);
      expect(await stopped.json()).toMatchObject({ enabled: true, revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
  });
});

for (const status of [404, 307, 308]) test(`no fallback from the MCP release endpoint after HTTP ${status}`, async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const base = origin + "/api/v1/mcp/emergency-deny";
    const state = store.setMcpEmergencyDeny(true, "Проверка сети", { subject: "test", display: "Test" });
    expect((await page.request.put(base + "/release", { data: {
      enabled: true, expectedRevision: state.revision, reason: "Ошибка действия",
    } })).status()).toBe(400);
    const writes = [];
    page.on("request", req => { if (req.method() === "PUT" && req.url().startsWith(base)) writes.push(req.url()); });
    await page.route(base + "/release", route => route.fulfill(status === 404
      ? { status, json: { error: "Missing route" } }
      : { status, headers: { location: base } }));
    await page.goto(origin + "/#tools");
    await button(page, "Снять блокировку").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("textbox").fill("Проверено");
    await button(dialog, "Снять запрет").click();
    await expect(page.locator(".mcp-page__error")).toContainText(status === 404
      ? "Обновите все координаторы" : "Проверьте состояние запрета", { timeout: 5_000 });
    expect(writes).toEqual([base + "/release"]);
    expect(store.getMcpEmergencyDenyState()).toMatchObject(state);
  });
});

test("legacy MCP admin login prompts without replaying an emergency switch", async ({ page }) => {
  const adminToken = "ephemeral-mcp-test-only";
  await withCatalog(async ({ store, origin }) => {
    const base = origin + "/api/v1/mcp/emergency-deny";
    const attempts = [];
    page.on("response", response => {
      if (response.url() === base && response.request().method() === "PUT") attempts.push(response.status());
    });
    await page.goto(origin + "/#tools");
    const dialog = page.locator(".action-dialog[open]");
    const stop = async () => {
      await button(page, "Блокировать все вызовы").click();
      await expect(dialog.getByRole("textbox")).toHaveValue("");
      await dialog.getByRole("textbox").fill("Проверка среды");
      await button(dialog, "Включить запрет").click();
    };
    await stop();
    const prompt = page.locator(".admin-token-dialog[open]");
    await expect(prompt).toBeVisible({ timeout: 5_000 });
    await prompt.getByLabel("Admin token").fill(adminToken);
    await button(prompt, "Продолжить").click();
    await expect(page.locator(".mcp-page__error")).toContainText("подтвердите команду заново");
    expect(attempts).toEqual([401]);
    expect(store.getMcpEmergencyDenyState().enabled).toBe(false);
    await stop();
    await expect(button(page, "Снять блокировку")).toBeVisible();
    expect(attempts).toEqual([401, 200]);
    expect(store.getMcpEmergencyDenyState().enabled).toBe(true);
  }, { adminToken });
});
