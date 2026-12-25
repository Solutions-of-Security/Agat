import { expect, test } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";
import { withForms } from "./local-forms.mjs";

const path = "/api/v1/connections/push-policy";
const title = "Уведомления A2A";
const button = (root,name) => root.getByRole("button",{name,exact:true});
async function open(page) {
  await button(page,title).click();
  return page.getByRole("dialog",{name:title});
}
function endpoint(store) {
  return store.createA2AEndpoint({name:"Сверка статусов",agentId:"collector",pushNotificationsEnabled:true});
}

test("suspend notifications independently, retaining endpoint configuration and direct access",async ({page,request},info) => {
  await withRemote(async ({origin,store}) => {
    const created = endpoint(store);
    const writes = [];
    page.on("request",r => {
      if (r.method()==="PUT" && r.url().includes("/connections/")) writes.push([r.url(),r.postDataJSON()]);
    });
    await page.goto(origin+"/#a2a");
    const entry = page.locator(".a2a-endpoint").filter({hasText:"Сверка статусов"});
    await expect(entry).toContainText("Уведомления разрешены для новых подписок");
    const allowed = async () => {
      const card = await request.get(origin+"/a2a/v1/endpoints/"+created.endpoint.id+"/agent-card.json");
      return (await card.json()).capabilities.pushNotifications;
    };
    expect(await allowed()).toBe(true);
    const box = await open(page);
    await expect(box).toContainText("Проект default");
    await expect(box).toContainText("идентификаторы задачи и контекста");
    const block = button(box,"Запретить передачу");
    await block.press("Enter");
    await expect(button(box,"Отмена")).toBeFocused();
    await expect(box).toContainText("Старые подписки после запрета не возобновятся");
    expect(await box.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await page.screenshot({path:info.outputPath("push-permission.png"),animations:"disabled"});
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Передача запрещена");
    await expect(box).toContainText("Версия 1");
    await page.keyboard.press("Escape");
    await expect(button(page,title)).toBeFocused();
    await expect(button(page,"Invoke")).toBeEnabled();
    await expect(button(page,"Подключить внешнего")).toBeEnabled();
    await expect(entry).toContainText("Уведомления запрещены в проекте");
    expect(await allowed()).toBe(false);
    await expect(page.getByText(/Приём подписок и отправка/)).toBeVisible();
    for (const locator of [button(page,title),entry.locator(".a2a-endpoint__notice")]) {
      expect(await locator.evaluate(node=>{
        const bounds=node.getBoundingClientRect();
        return bounds.left>=-1 && bounds.right<=innerWidth+1 && node.scrollWidth<=node.clientWidth+1;
      })).toBe(true);
    }
    await page.screenshot({path:info.outputPath("push-denied.png"),animations:"disabled"});
    await button(entry,"Настроить подключение").click();
    const editor = page.getByRole("dialog",{name:"Настройки входящих задач"});
    const option = editor.getByRole("checkbox",{name:/Push-уведомления/});
    await expect(option).toBeChecked();
    await expect(editor).toContainText("Запрещены в проекте");
    await button(editor,"Сохранить").click();
    await expect(editor).toHaveCount(0);
    expect(store.getA2AEndpointConnection(created.endpoint.id,"default").pushNotificationsEnabled).toBe(true);
    expect(await allowed()).toBe(false);
    await open(page);
    await button(box,"Разрешить передачу").click();
    await expect(box).toContainText("потребуется новая подписка");
    await button(box,"Подтвердить разрешение").click();
    await expect(box).toContainText("Версия 2");
    await page.keyboard.press("Escape");
    await expect(entry).toContainText("Уведомления разрешены для новых подписок");
    expect(await allowed()).toBe(true);
    expect(writes).toEqual([[origin+path,{enabled:false,revision:0}],[origin+path,{enabled:true,revision:1}]]);
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
  });
});

test("an old snapshot cannot undo a confirmed notification veto or grant access on another project",async ({page}) => {
  await withRemote(async ({origin,store}) => {
    endpoint(store);
    let other = false;
    await page.route(origin+"/api/v1/a2a",async route=>{
      const response = await route.fetch();
      const data = await response.json();
      if (other) data.pushAccess.projectId = "other";
      else if (data.pushAccess.revision > 0) {
        data.remotes[0].name="Обновлённая карточка";
        data.pushAccess.enabled=true;
        data.pushAccess.revision=0;
        data.enabled=false;
        data.endpoints=[];
        data.counts.endpoints=0;
      }
      await route.fulfill({response,json:data});
    });
    await page.goto(origin+"/#a2a");
    await expect(page.locator(".a2a-endpoint__notice")).toContainText("Уведомления разрешены");
    const box = await open(page);
    await button(box,"Запретить передачу").click();
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Передача запрещена");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("region",{name:"Outbound A2A peers"})).toContainText("Обновлённая карточка");
    await expect(page.locator(".a2a-endpoint__notice")).toContainText("Уведомления запрещены");
    await expect(page.getByText(/Adapter отключён/)).toHaveCount(0);
    await expect(button(page,"Invoke")).toBeEnabled();
    other=true;
    await page.reload();
    await expect(page.getByText("Не удалось подтвердить проект A2A")).toBeVisible();
    await expect(page.getByText("Сверка статусов")).toHaveCount(0);
    await expect(button(page,"Подключить внешнего")).toBeDisabled();
  });
});

for (const mode of ["absent","invalid","storage"]) test("unverified notifications leave direct access independent: "+mode,async ({page}) => {
  await withRemote(async ({origin,store}) => {
    endpoint(store);
    if (mode === "storage") store.db.prepare("UPDATE projects SET a2a_push_revision=1 WHERE id=?").run("default");
    else await page.route(origin+"/api/v1/a2a",async route=>{
      const response = await route.fetch();
      const data = await response.json();
      if (mode === "invalid") data.pushAccess.revision=1;
      else delete data.pushAccess;
      await route.fulfill({response,json:data});
    });
    await page.goto(origin+"/#a2a");
    await expect(page.locator(".a2a-endpoint__notice")).toContainText("не подтверждено");
    await expect(button(page,"Invoke")).toBeEnabled();
  });
});

for (const role of ["admin","operator"]) test("notification permission actions respect the read-only "+role,async ({page}) => {
  await withForms(page,async ({users,login,origin}) => {
    const roles=[role],projectIds=["default"];
    const reader=users.createPrincipal({username:"push-reader",kind:"user",roles,projectIds});
    const key=users.issueCredential(reader.subject,{label:"Read only",purpose:"personal",application:"browser",
      roles,projectIds,scopes:["read"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    const calls=[];
    page.on("request",r=>{if (r.url()===origin+path) calls.push(r.method());});
    await page.goto(origin);
    await login(key.token);
    await page.goto(origin+"/#a2a");
    await expect(page.getByRole("heading",{name:"Обмен A2A",exact:true})).toBeVisible();
    if (role==="admin") {
      const box=await open(page);
      await expect(box).toContainText("Доступно только чтение");
      await expect(button(box,"Запретить передачу")).toHaveCount(0);
      expect(calls).toEqual(["GET"]);
    } else {
      await expect(button(page,title)).toHaveCount(0);
      expect(calls).toEqual([]);
    }
  });
});

test("local identities keep inbound delivery offline even when the adapter and project permit it",async ({page,request})=>{
  await withForms(page,async ({store,origin,users,login})=>{
    const created = endpoint(store);
    const roles = ["admin"], projectIds = ["default"];
    const admin = users.createPrincipal({username:"local-admin-check",kind:"user",roles,projectIds});
    const key = users.issueCredential(admin.subject,{label:"Local",purpose:"personal",application:"browser",
      roles,projectIds,scopes:["read","design"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    const card = await request.get(origin+"/a2a/v1/endpoints/"+created.endpoint.id+"/agent-card.json");
    expect(card.status()).toBe(503);
    expect(await card.text()).toContain("IDENTITY_BINDING_REQUIRED");
    await page.goto(origin);
    await login(key.token);
    await page.goto(origin+"/#a2a");
    await expect(page.locator(".a2a-endpoint__notice")).toContainText("В профиле local");
    await expect(page.getByText("Уведомления разрешены для новых подписок")).toHaveCount(0);
    await button(page,"Настроить подключение").click();
    await expect(page.getByRole("dialog")).toContainText("В профиле local уведомления недоступны");
    await expect(page.getByRole("dialog")).toContainText("Приём задач недоступен. Настройка сохранится.");
    for (const url of ["/api/v1/a2a",path]) {
      const response = await page.request.get(origin+url,{headers:{"x-agat-csrf-token":"stale","x-agat-project-id":"default"}});
      expect(response.status()).toBe(403);
    }
  },{a2aEnabled:true});
});

test("a forbidden refresh discards notification confirmation and the previous registry",async ({page}) => {
  await withRemote(async ({origin,store}) => {
    endpoint(store);
    await page.clock.install();
    await page.goto(origin+"/#a2a");
    const box = await open(page);
    await button(box,"Запретить передачу").click();
    await expect(button(box,"Подтвердить запрет")).toBeVisible();
    await page.route(origin+"/api/v1/a2a",route=>route.fulfill({status:403,json:{error:"Нет доступа"}}));
    await page.clock.fastForward(11000);
    await expect(box).toHaveCount(0);
    await expect(page.locator(".a2a-endpoint__notice")).toHaveCount(0);
    await expect(button(page,title)).toHaveCount(0);
    await expect(button(page,"Подключить внешнего")).toBeDisabled();
  });
});
