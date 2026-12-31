import { expect, test } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";
import { withForms } from "./local-forms.mjs";

const path = "/api/v1/connections/agent-policy";
const title = "Прямые обращения A2A";
const button = (root,name) => root.getByRole("button",{name,exact:true});
const open = async page => {
  await button(page,title).click();
  return page.getByRole("dialog",{name:title});
};
async function change(request,origin,enabled,revision) {
  const saved = await request.put(origin+path,{data:{enabled,revision}});
  expect(saved.status()).toBe(200);
}

test("the project can suspend direct agents independently and preserve local actions",async ({page},info) => {
  await withRemote(async ({origin,store}) => {
    const writes = [];
    page.on("request",r => {
      if (r.method()==="PUT" && r.url().includes("/connections/")) writes.push([r.url(),r.postDataJSON()]);
    });
    await page.goto(origin+"/#a2a");
    await expect(button(page,"Invoke")).toBeEnabled();
    await expect(button(page,title)).toBeVisible();
    for (const name of [title,"Подключить внешнего","Настроить своего"]) {
      expect(await button(page,name).evaluate(node=>{
        const bounds=node.getBoundingClientRect();
        const range=document.createRange();
        range.selectNodeContents(node);
        const content=range.getBoundingClientRect();
        return bounds.left>=0 && bounds.right<=innerWidth && content.left>=bounds.left-1 &&
          content.right<=bounds.right+1 && node.scrollWidth<=node.clientWidth+1;
      })).toBe(true);
    }
    const top = locator => locator.evaluate(node => node.getBoundingClientRect().top);
    expect(Math.abs(await top(button(page,"Настроить своего")) - await top(button(page,"Подключить внешнего")))).toBeLessThan(2);
    const box = await open(page);
    await expect(box).toContainText("Проект default");
    await expect(box).toContainText("Передача разрешена");
    await expect(box).toContainText("черновиков через модель");
    const block = button(box,"Запретить передачу");
    await block.press("Enter");
    await expect(button(box,"Отмена")).toBeFocused();
    await button(box,"Отмена").press("Enter");
    await expect(block).toBeFocused();
    expect(writes).toEqual([]);
    await block.click();
    await expect(box).toContainText("отменить их у агента");
    await expect(box).toContainText("Локальные записи вызовов");
    expect(await box.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
    await page.screenshot({path:info.outputPath("direct-permission.png"),animations:"disabled"});
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Передача запрещена");
    await expect(box).toContainText("Версия 1");
    await page.keyboard.press("Escape");
    await expect(button(page,title)).toBeFocused();
    await expect(button(page,"Invoke")).toBeDisabled();
    await expect(button(page,"Подключить внешнего")).toBeDisabled();
    await expect(button(page,"Выключить peer")).toBeEnabled();
    await expect(page.getByText(/В проекте запрещены прямые обращения/)).toBeVisible();
    await page.screenshot({path:info.outputPath("direct-denied.png"),animations:"disabled"});
    await open(page);
    await button(box,"Разрешить передачу").click();
    await button(box,"Подтвердить разрешение").click();
    await expect(box).toContainText("Версия 2");
    await page.keyboard.press("Escape");
    await expect(button(page,"Invoke")).toBeEnabled();
    await expect(button(page,"Подключить внешнего")).toBeEnabled();
    expect(writes).toEqual([[origin+path,{enabled:false,revision:0}],[origin+path,{enabled:true,revision:1}]]);
    expect(store.modelConnections.transferPolicy("default")).toEqual({enabled:true,configurable:true,revision:0});
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
  });
});

test("a stale message form cannot dispatch after a revoke and re-enable between polls",async ({page,request}) => {
  await withRemote(async ({origin,remote,store}) => {
    await page.goto(origin+"/#a2a");
    await button(page,"Invoke").click();
    const dialog = page.getByRole("dialog",{name:remote.name});
    await dialog.getByRole("textbox",{name:"Поручение"}).fill("Локальный пример");
    await button(dialog,"Проверить передачу").click();
    await expect(button(dialog,"Отправить")).toBeVisible();
    await change(request,origin,false,0);
    await change(request,origin,true,1);
    const response = page.waitForResponse(r=>r.url().endsWith("/message:send"));
    await button(dialog,"Отправить").click();
    const result = await response;
    expect(result.status()).toBe(409);
    expect(result.request().postDataJSON().request.expectedPolicyRevision).toBe(0);
    await expect(dialog).toContainText("Поручение не отправлено");
    await expect(dialog).not.toContainText("могло дойти");
    await expect(button(dialog,"Отправить")).toHaveCount(0);
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
  });
});

for (const action of ["Invoke","Подключить внешнего"]) test("an open "+action+" form becomes obsolete on refresh",async ({page,request}) => {
  await withRemote(async ({origin}) => {
    await page.clock.install();
    await page.goto(origin+"/#a2a");
    await button(page,action).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await change(request,origin,false,0);
    await change(request,origin,true,1);
    const updated = page.waitForResponse(r=>r.url()===origin+"/api/v1/a2a" && r.status()===200);
    await page.clock.fastForward(11000);
    await updated;
    await expect(dialog).toContainText("откройте форму заново");
    if (action === "Invoke") await expect(button(dialog,"Отправить")).toHaveCount(0);
    else await expect(button(dialog,"Discover и сохранить")).toBeDisabled();
    await page.keyboard.press("Escape");
    await button(page,action).click();
    await expect(dialog).not.toContainText("откройте форму заново");
  });
});

test("a permission change from another administrator wins over an open confirmation",async ({page,request}) => {
  await withRemote(async ({origin}) => {
    await page.goto(origin+"/#a2a");
    const box = await open(page);
    await button(box,"Запретить передачу").click();
    await change(request,origin,false,0);
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Настройку уже изменили");
    await button(box,"Обновить данные").click();
    await expect(box).toContainText("Передача запрещена");
    await expect(button(box,"Подтвердить разрешение")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(button(page,"Invoke")).toBeDisabled();
  });
});

test("a response for another channel or project cannot enable direct operations",async ({page}) => {
  await withRemote(async ({origin}) => {
    await page.route(origin+path,async route=>{
      const response=await route.fetch();
      await route.fulfill({response,headers:{...response.headers(),"content-location":"/api/v1/connections/model-policy"}});
    });
    await page.route(origin+"/api/v1/a2a",async route=>{
      const response=await route.fetch();
      const data=await response.json();
      data.directAccess.projectId="other";
      await route.fulfill({response,json:data});
    });
    await page.goto(origin+"/#a2a");
    await expect(page.getByText("Не удалось подтвердить проект A2A")).toBeVisible();
    await expect(button(page,"Подключить внешнего")).toBeDisabled();
    await expect(button(page,"Invoke")).toHaveCount(0);
    await expect(button(page,title)).toHaveCount(0);

    // Check a mismatched channel only after the registry itself is trusted.
    await page.unroute(origin+"/api/v1/a2a");
    await page.reload();
    await expect(button(page,"Invoke")).toBeEnabled();
    const box=await open(page);
    await expect(box).toContainText("Не удалось проверить разрешение");
    await expect(button(box,"Запретить передачу")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(button(page,"Invoke")).toBeDisabled();
  });
});

for (const role of ["admin","operator"]) test("direct permission actions respect the read-only "+role,async ({page}) => {
  await withForms(page,async ({users,login,origin}) => {
    const roles=[role],projectIds=["default"];
    const reader=users.createPrincipal({username:"agent-reader",kind:"user",roles,projectIds});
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

test("the server checks a registration version before contacting the card provider",async ({page,request}) => {
  await withRemote(async ({origin,store}) => {
    await page.goto(origin+"/#a2a");
    await button(page,"Подключить внешнего").click();
    const dialog=page.getByRole("dialog");
    await dialog.getByPlaceholder(/peer.example/).first().fill("https://card.invalid/test");
    await change(request,origin,false,0);
    await change(request,origin,true,1);
    const response = page.waitForResponse(r=>r.url()===origin+"/api/v1/a2a/remotes" && r.request().method()==="POST");
    await button(dialog,"Discover и сохранить").click();
    const result = await response;
    expect(result.request().postDataJSON().expectedPolicyRevision).toBe(0);
    expect(result.status()).toBe(409);
    await expect(dialog).toContainText("откройте форму заново");
    await expect(button(dialog,"Discover и сохранить")).toBeDisabled();
    expect(store.listA2ARemotes()).toHaveLength(1);
  });
});

test("a delayed registration stays with its dialog and a lost result cannot be resubmitted",async ({page}) => {
  await withRemote(async ({origin}) => {
    let release;
    const hold=new Promise(resolve=>{release=resolve;});
    let attempts=0;
    await page.route(origin+"/api/v1/a2a/remotes",async route=>{
      attempts++;
      await hold;
      await route.fulfill({status:201,json:{id:"unconfirmed",projectId:"other"}});
    });
    await page.goto(origin+"/#a2a");
    await button(page,"Подключить внешнего").click();
    const box=page.getByRole("dialog");
    const field=box.getByPlaceholder(/peer.example/).first();
    await field.fill("https://card.invalid/test");
    await button(box,"Discover и сохранить").click();
    try {
      await expect(button(box,"Отмена")).toBeDisabled();
      await expect(field).toBeDisabled();
      for (const key of ["Tab","Shift+Tab"]) {
        await page.keyboard.press(key);
        await expect(box).toBeFocused();
      }
      await page.keyboard.press("Escape");
      await expect(box).toBeVisible();
      await expect.poll(()=>attempts).toBe(1);
    } finally { release(); }
    await expect(box).toContainText("Перед повтором проверьте список агентов");
    await page.keyboard.press("Shift+Tab");
    await expect(button(box,"Отмена")).toBeFocused();
    await expect(button(box,"Discover и сохранить")).toBeDisabled();
    await button(box,"Отмена").click();
    await button(page,"Подключить внешнего").click();
    await expect(field).toHaveValue("");
    expect(attempts).toBe(1);
  });
});

test("a stale A2A snapshot cannot replace the agent list after permission changes",async ({page}) => {
  await withRemote(async ({origin,remote}) => {
    let sent=0;
    await page.route(origin+"/api/v1/a2a",async route=>{
      const response=await route.fetch();
      const data=await response.json();
      if (data.directAccess.revision > 0) {
        data.remotes=[];
        data.directAccess.revision=0;
        data.directAccess.enabled=true;
        sent++;
      }
      await route.fulfill({response,json:data});
    });
    await page.goto(origin+"/#a2a");
    await expect(button(page,"Invoke")).toBeEnabled();
    const box=await open(page);
    await button(box,"Запретить передачу").click();
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Версия 1");
    await expect.poll(()=>sent).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("region",{name:"Outbound A2A peers"})).toContainText(remote.name);
    await expect(button(page,"Invoke")).toBeDisabled();
  });
});
