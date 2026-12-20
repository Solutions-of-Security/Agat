import { expect, test } from "@playwright/test";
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
    for (const locator of [button(page,title),button(page.locator("#tools"),"MCP-сервер")]) {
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

test("a recovery form pins the HTTP revision and a topbar request is consumed only once",async ({page},info)=>{
  await withCatalog(async ({origin})=>{
    await page.goto(origin+"/#tools?tool=reports__read");
    await button(page.locator("#mcp-missing-tool"),"Добавить сервер").click();
    const dialog=page.getByRole("dialog");
    await expect(button(dialog,"Сохранить")).toBeEnabled();
    await button(dialog,"Отмена").click();
    const action=button(page.getByRole("banner"),"MCP-сервер");
    if (info.project.name==="chromium") {
      await action.click();
      await expect(dialog).toBeVisible();
      await button(dialog,"Отмена").click();
      await page.goto(origin+"/#models");
      await expect(page.locator("#tools")).toHaveCount(0);
      await page.goto(origin+"/#tools");
      await expect(button(page,title)).toBeVisible();
      await expect(dialog).toHaveCount(0);
    }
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
