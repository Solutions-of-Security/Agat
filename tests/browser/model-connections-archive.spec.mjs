import { expect, test } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";

const create = store => store.modelConnections.create("default",{
  provider:"openai-compatible",name:"Обзор недели",endpoint:"https://provider.invalid/v1",
  model:"weekly-review",apiKey:"old-test-key",inputMicros:2,outputMicros:1,budgetMicros:1000,
},"owner");
const button = (view,name) => view.getByRole("button",{name,exact:true});
const panel = page => page.getByRole("region",{name:"Подключения проекта"});
const rowFor = (page,model) => panel(page).locator(".connection-row").filter({has:page.getByText(model.name,{exact:true})});
const confirmation = page => page.getByRole("dialog",{name:"Переместить подключение в архив?"});
const restore = row => button(row,"Восстановить и включить");
const edit = row => row.getByLabel("Ключ для восстановления");
const version = (row,n) => expect(row).toContainText("версия "+n);
const archive = async (page,row) => {
  await button(row,"В архив").click();
  await button(confirmation(page),"Переместить в архив").click();
};
const noOverflow = async target => expect(await target.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);

test("archiving removes a saved key, preserves assignments and requires explicit restoration",async ({page},info)=>{
  await withRemote(async ({store,origin})=>{
    const c=create(store);
    const agent=store.createAgent({name:"Редактор дайджеста",role:"Review",systemPrompt:"Check",model:c.reference});
    const read=()=>store.modelConnections.list("default")[0];
    const writes=[];
    page.on("request",request=>{
      if (request.url().includes("/model-connections/"+c.id)) {
        writes.push([request.method(),new URL(request.url()).search]);
        expect(request.url()).not.toContain("test-key");
      }
    });
    await page.goto(origin+"/#models");
    const row=rowFor(page,c);
    await button(row,"В архив").click();
    const dialog=confirmation(page);
    await expect(dialog).toContainText(c.name+" · версия 1");
    await expect(dialog).toContainText("удалит ключ");
    await expect(dialog).toContainText("поставщику");
    await noOverflow(dialog);
    await dialog.screenshot({path:info.outputPath("model-archive.png"),scale:"css"});
    await button(dialog,"Отмена").click();
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([]);
    expect(read().hasKey).toBe(true);
    await archive(page,row);
    await version(row,2);
    await expect(row).toContainText("в архиве");
    await expect(row.getByRole("button")).toHaveCount(1);
    expect(read()).toMatchObject({enabled:false,hasKey:false,archive:{requiresKey:true}});
    await button(panel(page),"Все подключения").click();
    const directory=page.getByRole("dialog",{name:"Все подключения"});
    const item=directory.getByRole("list",{name:"Подключения"}).getByRole("button",{name:c.name});
    await expect(item).toContainText("В архиве");
    await item.click();
    await expect(directory.locator("dd").filter({hasText:"В архиве"})).toHaveCount(1);
    await button(directory,"Назначения").click();
    await expect(directory.getByRole("region",{name:"Назначенные агенты"})).toContainText(agent.name);
    await button(directory,"Закрыть окно").click();
    await button(row,"Восстановить").click();
    await expect(row.getByRole("form")).toContainText("provider.invalid");
    await expect(edit(row)).toHaveAttribute("type","password");
    await expect(edit(row)).toHaveValue("");
    await expect(row).toContainText("новое согласие");
    await noOverflow(row);
    await row.screenshot({path:info.outputPath("model-restore.png"),scale:"css"});
    await edit(row).fill("short");
    await restore(row).click();
    await expect(edit(row)).toBeFocused();
    await button(row,"Отмена").click();
    await button(row,"Восстановить").click();
    await expect(edit(row)).toHaveValue("");
    await edit(row).fill("new-test-key");
    await restore(row).click();
    await version(row,3);
    await expect(row).toContainText("включено");
    await expect(edit(row)).toHaveCount(0);
    expect(writes).toEqual([["DELETE","?revision=1"],["PATCH",""]]);
    expect(read()).toMatchObject({enabled:true,hasKey:true,revision:3});
    expect(read().archive).toBeUndefined();
    expect(await page.content()).not.toMatch(/old-test-key|new-test-key/);
    expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toContain("new-test-key");
  });
});

test("a changed version and a lost archive response are reconciled without repeating the command",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const model=create(store);
    const row=rowFor(page,model);
    await page.goto(origin+"/#models");
    await button(row,"В архив").click();
    store.modelConnections.update("default",model.id,{revision:1,apiKey:"changed-test-key"},"another");
    await button(confirmation(page),"Переместить в архив").click();
    await version(row,2);
    await expect(panel(page)).toContainText("Версия подключения изменилась");
    expect(store.modelConnections.resolve("default",model.reference).hasKey).toBe(true);
    const writes=[];
    await page.route("**/model-connections/"+model.id+"*",async route=>{
      const method=route.request().method();
      writes.push(method);
      const response=await route.fetch();
      expect(response.status()).toBe(200);
      if (method==="DELETE") return route.abort("failed");
      // A response referring to a different item cannot confirm restoration.
      return route.fulfill({json:{...await response.json(),id:"different"}});
    });
    await archive(page,row);
    await version(row,3);
    await expect(panel(page)).toContainText("Изменение не подтверждено");
    await button(row,"Восстановить").click();
    await edit(row).fill("recovery-test-key");
    await restore(row).click();
    await version(row,4);
    await expect(row).toContainText("включено");
    await expect(panel(page)).toContainText("Изменение не подтверждено");
    await expect(edit(row)).toHaveCount(0);
    expect(writes).toEqual(["DELETE","PATCH"]);
    const audit=store.modelConnections.summary("default").audit;
    for (const action of ["retire","restore"]) expect(audit.filter(r=>r.action===action)).toHaveLength(1);
  });
});

test("a linked model leaves its peer intact and only restores while the registration is enabled",async ({page})=>{
  await withRemote(async ({store,origin,remote,endpoint})=>{
    const c=store.modelConnections.create("default",{provider:"a2a",name:"Внешняя проверка",model:remote.id,
      endpoint,upstream:"a".repeat(64),priceMicros:2,budgetMicros:200},"owner");
    store.modelConnections.update("default",c.id,{revision:1,enabled:false},"owner");
    await page.goto(origin+"/#models");
    const row=rowFor(page,c);
    await button(row,"В архив").click();
    await expect(confirmation(page)).toContainText("Регистрация агента A2A");
    await button(confirmation(page),"Переместить в архив").click();
    await version(row,3);
    expect(store.getA2ARemoteConnection(remote.id,"default").enabled).toBe(true);
    store.updateA2ARemote(remote.id,{enabled:false});
    await button(row,"Восстановить").click();
    await expect(edit(row)).toHaveCount(0);
    await restore(row).click();
    await expect(panel(page)).toContainText("Проверьте настройки");
    await version(row,3);
    store.updateA2ARemote(remote.id,{enabled:true});
    await button(row,"Восстановить").click();
    await restore(row).click();
    await version(row,4);
    expect(store.modelConnections.resolve("default",c.reference).model).toBe(remote.id);
  });
});

test("a failed read after archiving locks further edits until an explicit refresh",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const endpoint="http://127.0.0.1:11434";
    store.modelConnections.allowlist.push(endpoint);
    const c=store.modelConnections.create("default",{name:"Локальная модель",provider:"ollama",model:"local",endpoint},"owner");
    await page.goto(origin+"/#models");
    const row=rowFor(page,c);
    await version(row,1);
    const writes=[];
    page.on("request",r=>{ if (r.url().includes("/model-connections/"+c.id)) writes.push(r.method()); });
    await page.route("**/api/v1/model-connections",route=>route.abort("failed"),{times:1});
    await archive(page,row);
    await expect(button(panel(page),"Повторить загрузку")).toBeEnabled();
    await expect(button(row,"В архив")).toBeDisabled();
    expect(store.modelConnections.list("default")[0].archive.requiresKey).toBe(false);
    await button(panel(page),"Повторить загрузку").click();
    await version(row,2);
    await button(row,"Восстановить").click();
    await expect(edit(row)).toHaveCount(0);
    await restore(row).click();
    await version(row,3);
    expect(writes).toEqual(["DELETE","PATCH"]);
    expect(store.modelConnections.resolve("default",c.reference).hasKey).toBe(false);
  });
});

test("a stale read after a confirmed write cannot enable editing or announce success", async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const model=create(store);
    const row=rowFor(page,model);
    await page.goto(origin+"/#models");
    await version(row,1);
    const previous=await page.request.get(origin+"/api/v1/model-connections");
    await page.route("**/api/v1/model-connections",route=>route.fulfill({response:previous}),{times:2});
    await archive(page,row);
    await expect(panel(page)).toContainText("Список не подтверждает новую версию");
    await expect(panel(page)).not.toContainText("История и расходы сохранены");
    await button(panel(page),"Повторить загрузку").click();
    await expect(button(panel(page),"Повторить загрузку")).toBeEnabled();
    await expect(panel(page)).toContainText("Список не подтверждает новую версию");
    await expect(button(row,"В архив")).toBeDisabled();
    await button(panel(page),"Повторить загрузку").click();
    await version(row,2);
    await expect(button(row,"Восстановить")).toBeEnabled();
  });
});

test("changing project discards a pending restoration key",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    store.createProject({id:"next",name:"Соседний проект"});
    const c=create(store);
    store.modelConnections.retire("default",c.id,1,"owner");
    await page.goto(origin+"/#models");
    const row=rowFor(page,c);
    await button(row,"Восстановить").click();
    await edit(row).fill("unsaved-project-value");
    const select=page.getByLabel("Активный проект");
    await select.selectOption("next");
    await expect(row).toHaveCount(0);
    await select.selectOption("default");
    await button(row,"Восстановить").click();
    await expect(edit(row)).toHaveValue("");
    expect(store.modelConnections.list("default")[0].revision).toBe(2);
  });
});

for (const mode of ["conflict","lost","denied"]) {
  test("an archive write with a stale or forbidden response stays locked until verified, "+mode,async ({page})=>{
    await withRemote(async ({store,origin})=>{
      const model=create(store);
      const row=rowFor(page,model);
      await page.goto(origin+"/#models");
      await button(row,"В архив").click();
      const previous=await page.request.get(origin+"/api/v1/model-connections");
      let writes=0;
      if (mode==="conflict") store.modelConnections.update("default",model.id,{revision:1,enabled:false},"other");
      await page.route("**/api/v1/model-connections",route=>route.fulfill({response:previous}),{times:mode==="conflict"?2:1});
      await page.route("**/model-connections/"+model.id+"*",async route=>{
        writes++;
        if (mode==="denied") return route.fulfill({status:403,json:{error:"internal fixture"}});
        if (mode==="conflict") return route.continue();
        const response=await route.fetch();
        expect(response.status()).toBe(200);
        return route.abort("failed");
      });
      await button(confirmation(page),"Переместить в архив").click();
      const reload=button(panel(page),"Повторить загрузку");
      await expect(reload).toBeEnabled();
      if (mode==="denied") {
        await expect(row).toHaveCount(0);
        await expect(panel(page)).not.toContainText("internal fixture");
      } else {
        await expect(button(row,"В архив")).toBeDisabled();
        if (mode==="conflict") {
          await reload.click();
          await expect(reload).toBeEnabled();
          await expect(button(row,"В архив")).toBeDisabled();
        }
        await reload.click();
        await version(row,2);
        await expect(button(row,mode==="lost"?"Восстановить":"Включить")).toBeEnabled();
      }
      expect(writes).toBe(1);
    });
  });
}

test("the acknowledged revision also requires matching key and archive state",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const model=create(store);
    const row=rowFor(page,model);
    await page.goto(origin+"/#models");
    await version(row,1);
    const wrongRead=()=>page.route("**/api/v1/model-connections",async route=>{
      const fresh=await (await route.fetch()).json();
      const item=fresh.connections.find(c=>c.id===model.id);
      delete item.archive;
      item.hasKey=false;
      return route.fulfill({json:fresh});
    },{times:1});
    await wrongRead();
    await archive(page,row);
    const reload=button(panel(page),"Повторить загрузку");
    await expect(reload).toBeEnabled();
    await expect(button(row,"В архив")).toBeDisabled();
    await reload.click();
    await version(row,2);
    await button(row,"Восстановить").click();
    await edit(row).fill("restored-test-key");
    await wrongRead();
    await restore(row).click();
    await expect(reload).toBeEnabled();
    await expect(panel(page)).not.toContainText("Подключение восстановлено и включено");
    await expect(button(row,"Восстановить")).toBeDisabled();
    await reload.click();
    await version(row,3);
    expect(store.modelConnections.resolve("default",model.reference).hasKey).toBe(true);
  });
});

test("the delayed registry read for a write cannot repopulate the next project",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    store.createProject({id:"other",name:"Другой проект"});
    const c=create(store);
    const other=store.modelConnections.create("other",{name:"План отдела",provider:"openai-compatible",
      endpoint:"https://provider.invalid/v1",model:"planning",apiKey:"different-fixture",inputMicros:1,outputMicros:1,budgetMicros:100},"owner");
    // A real project.created notification schedules its own refresh. Isolate the read
    // triggered by the model change without disabling the initial project overview.
    await page.route("**/api/v1/events",route=>route.fulfill({status:200,contentType:"text/event-stream",body:": connected\n\n"}));
    await page.goto(origin+"/#models");
    const row=rowFor(page,c);
    await version(row,1);
    const overviews=[];
    page.on("request",req=>{
      if (new URL(req.url()).pathname==="/api/v1/overview" && req.headers()["x-agat-project-id"]==="other")
        overviews.push(req);
    });
    let release,started,delayed,count;
    const pause=new Promise(resolve=>{release=resolve;});
    const read=new Promise(resolve=>{started=resolve;});
    await page.route("**/api/v1/model-connections",async route=>{
      const response=await route.fetch();
      started();
      await pause;
      await route.fulfill({response});
    },{times:1});
    await archive(page,row);
    try {
      await read;
      await page.getByLabel("Активный проект").selectOption("other");
      await version(rowFor(page,other),1);
      await expect(row).toHaveCount(0);
      count=overviews.length;
      expect(count).toBeGreaterThan(0);
      delayed=page.waitForResponse(response=>new URL(response.url()).pathname==="/api/v1/model-connections"
        && response.request().headers()["x-agat-project-id"]==="default");
    } finally { release(); }
    expect(await (await delayed).finished()).toBeNull();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await button(rowFor(page,other),"В архив").click();
    await expect(confirmation(page)).toContainText(other.name);
    await button(confirmation(page),"Отмена").click();
    await expect(row).toHaveCount(0);
    expect(overviews).toHaveLength(count);
    expect(store.modelConnections.resolve("other",other.reference).revision).toBe(1);
    expect(store.modelConnections.list("default")[0].archive.requiresKey).toBe(true);
  });
});
