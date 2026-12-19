import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { withRemote } from "./remote-fixture.mjs";

async function open(page,origin) {
  await page.goto(origin+"/#models");
  await page.getByRole("button",{name:"Все подключения",exact:true}).click();
  return page.getByRole("dialog",{name:"Все подключения"});
}

async function select(box,name) {
  await box.getByRole("list",{name:"Подключения"}).getByRole("button",{name}).click();
  return box.getByRole("region",{name:"Проверка настроек"});
}

test("an explicit local check can detect a changed version or removal without probing a peer", async ({page})=>{
  await withRemote(async ({store,remote,origin})=>{
    const requests=[];
    page.on("request",r=>{
      if (r.url().includes(".invalid/") || r.url().includes("/api/v1/connections/")) requests.push([r.method(),r.url()]);
    });
    const box=await open(page,origin);
    const check=await select(box,remote.name);
    await expect(check).toContainText("Доступность сервиса и действие ключей не проверяются");
    expect(requests).toEqual([]);
    const button=check.getByRole("button");
    await button.press("Enter");
    await expect(check.getByRole("status")).toContainText("В проверенных настройках препятствий нет");
    await expect(check.locator("time")).toHaveCount(1);
    expect(requests).toEqual([["GET",origin+"/api/v1/connections/a2a/"+remote.id+"/status"]]);
    store.updateA2ARemote(remote.id,{enabled:false});
    await button.click();
    await expect(check.getByRole("status")).toContainText("Данные подключения изменились");
    await expect(check).not.toContainText("препятствий нет");
    await box.getByRole("button",{name:"Обновить список"}).click();
    const reopened=await select(box,remote.name);
    await reopened.getByRole("button").click();
    await expect(reopened.getByRole("status")).toContainText("Подключение отключено");
    expect(store.deleteA2ARemote(remote.id,"default")).toBe(true);
    await reopened.getByRole("button").click();
    await expect(box.getByRole("alert")).toContainText("Подключение больше недоступно");
    await expect(box).not.toContainText(remote.name);
  });
});

test("a retired model and an unavailable tool channel report distinct local states", async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const model=store.modelConnections.create("default",{provider:"openai-compatible",name:"Черновик",
      endpoint:"https://provider.invalid/v1",model:"brief",apiKey:"test-only-key",inputMicros:2,outputMicros:1,budgetMicros:4000},"owner");
    store.modelConnections.retire("default",model.id,1,"admin");
    const tool=store.createMcpServer({name:"Справочник",namespace:"catalog",endpoint:"https://tools.invalid"});
    const box=await open(page,origin);
    for (const [name,message] of [[model.name,"Модель в архиве"],[tool.name,"Канал отключён на координаторе"]]) {
      const check=await select(box,name);
      await check.getByRole("button").click();
      await expect(check.getByRole("status")).toContainText(message);
      await expect(check).not.toContainText(/test-only-key|invalid|secret/);
      await box.getByRole("button",{name:"К списку"}).click();
    }
  });
});

test("the catalog check shows its age and expiration without displaying server content", async ({page},info)=>{
  await withRemote(async ({store,origin})=>{
    const tool=store.createMcpServer({name:"Архив отчётов",namespace:"reports",endpoint:"https://tools.invalid"});
    const path="/api/v1/connections/mcp/"+tool.id+"/status";
    const at=minutes=>new Date(Date.parse(tool.updatedAt)+minutes*60_000).toISOString();
    await page.route(origin+path,route=>route.fulfill({headers:{"content-location":path},json:{
      kind:"mcp",id:tool.id,revision:tool.settingsRevision,updatedAt:tool.updatedAt,
      checkedAt:at(65),scope:"local",code:"catalog-expired",
      lastSyncAt:at(0),catalogExpiresAt:at(60),
    }}));
    await page.route(origin+"/api/v1/connections",async route=>{
      const response=await route.fetch();
      const data=await response.json();
      await route.fulfill({response,json:{...data,items:data.items.map(row=>({...row,channelEnabled:true}))}});
    });
    const box=await open(page,origin);
    const check=await select(box,tool.name);
    await check.getByRole("button").click();
    await expect(check.getByRole("status")).toContainText("Срок действия каталога истёк");
    await expect(check.locator("time")).toHaveCount(3);
    await expect(check.getByRole("status")).toHaveAttribute("data-state","attention");
    await expect(check).not.toContainText(/\.invalid|secret/);
    const panel=box.getByRole("region",{name:tool.name});
    await check.locator("time").last().scrollIntoViewIfNeeded();
    expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await box.locator(".eval-modal__surface").screenshot({path:info.outputPath("connection-status.png"),scale:"css"});
    // Discovery can update the catalog timestamp without changing operator settings.
    await page.route(origin+path,route=>route.fulfill({headers:{"content-location":path},json:{
      kind:"mcp",id:tool.id,revision:tool.settingsRevision,updatedAt:at(70),checkedAt:at(75),
      scope:"local",code:"configured",lastSyncAt:at(70),catalogExpiresAt:at(130),
    }}));
    await check.getByRole("button").click();
    await expect(check.getByRole("status")).toContainText("Данные подключения изменились");
    await expect(check).not.toContainText(/препятствий нет|каталога истёк/);
  });
});

test("a response for another record, a partial body or an old server cannot imply success", async ({page})=>{
  await withRemote(async ({remote,origin})=>{
    const path="/api/v1/connections/a2a/"+remote.id+"/status";
    const json={id:remote.id,kind:"a2a",checkedAt:new Date().toISOString(),updatedAt:remote.updatedAt,
      scope:"local",code:"configured",revision:remote.updatedAt};
    let calls=0;
    await page.route(origin+path,route=>{
      const headers={"content-location":path};
      switch (++calls) {
        case 1: return route.fulfill({json});
        case 2: return route.fulfill({headers,json:{...json,id:randomUUID()}});
        case 3: return route.fulfill({headers,status:206,json});
        case 4: return route.fulfill({headers,json:{...json,code:"private details"}});
        case 5: return route.continue();
        default: return route.fulfill({status:403,json:{error:"rights"}});
      }
    });
    const box=await open(page,origin);
    const check=await select(box,remote.name);
    for(let i=0;i<4;i++) {
      await check.getByRole("button").click();
      await expect(check.getByRole("status")).toContainText("Не удалось проверить");
      await expect(check).not.toContainText(/препятствий нет|private details/);
    }
    await check.getByRole("button").click();
    await expect(check).toContainText("препятствий нет");
    await check.getByRole("button").click();
    await expect(box.getByRole("alert")).toContainText("права администратора");
    await expect(box).not.toContainText(/препятствий нет|Проверка отчётов/);
    expect(calls).toBe(6);
  });
});

test("a slow check cannot repopulate a closed connection in a different project", async ({page})=>{
  await withRemote(async ({store,remote,origin})=>{
    store.createProject({id:"other",name:"Другой проект"});
    store.createMcpServer({name:"План встреч",namespace:"agenda",endpoint:"https://tools.invalid"},"other");
    const path="/api/v1/connections/a2a/"+remote.id+"/status";
    let start,finish,release,calls=0;
    const sent=new Promise(resolve=>{start=resolve;});
    const done=new Promise(resolve=>{finish=resolve;});
    const wait=new Promise(resolve=>{release=resolve;});
    await page.route(origin+path,async route=>{
      calls++;
      const response=await route.fetch();
      start();
      await wait;
      try { await route.fulfill({response}); } catch { /* cancelled request */ }
      finally { finish(); }
    });
    const box=await open(page,origin);
    const check=await select(box,remote.name);
    const button=check.getByRole("button");
    await button.click();
    await sent;
    await expect(check.getByRole("status")).toContainText("Проверяем");
    await expect(button).toBeDisabled();
    await page.getByLabel("Активный проект").selectOption("other",{force:true});
    await expect(box).toHaveCount(0);
    await page.getByRole("button",{name:"Все подключения",exact:true}).click();
    await expect(box).toContainText("План встреч");
    release();
    await done;
    await expect(box).not.toContainText(/препятствий нет|Проверка отчётов/);
    expect(calls).toBe(1);
  });
});

test("a cancelled status check cannot close the history tab on a late denial", async ({page})=>{
  await withRemote(async ({origin,remote})=>{
    const path="/api/v1/connections/a2a/"+remote.id+"/status";
    let release, finish;
    const wait=new Promise(resolve=>{release=resolve;});
    const done=new Promise(resolve=>{finish=resolve;});
    await page.route(origin+path,async route=>{
      await wait;
      try { await route.fulfill({status:403,json:{error:"old check"}}); } catch { /* abort raced the response */ }
      finally { finish(); }
    });
    const box=await open(page,origin);
    const check=await select(box,remote.name);
    const request=page.waitForRequest(origin+path);
    await check.getByRole("button").click();
    await request;
    const cancelled=page.waitForEvent("requestfailed",r=>r.url()===origin+path);
    await box.getByRole("button",{name:"История",exact:true}).click();
    const history=box.getByRole("region",{name:"История вызовов"});
    await expect(history).toContainText("Вызовов пока нет");
    release();
    await Promise.all([done,cancelled]);
    await history.getByRole("button",{name:"Обновить раздел"}).click();
    await expect(history).toContainText("Вызовов пока нет");
    await expect(box.getByRole("alert")).toHaveCount(0);
    await expect(box).toContainText(remote.name);
  });
});
