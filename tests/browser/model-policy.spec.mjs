import {expect,test} from "@playwright/test";
import {withRemote} from "./remote-fixture.mjs";
import {withForms} from "./local-forms.mjs";

test("the launch dialog binds consent to a project permission even after reopening", async ({page,request}) => {
  await withRemote(async ({origin,store}) => {
    const name = "Редактор проекта";
    const model = store.modelConnections.create("default",{
      name,provider:"openai-compatible",model:"draft",endpoint:"https://provider.invalid/v1",
      apiKey:"synthetic-browser-token",inputMicros:1,outputMicros:2,budgetMicros:1000,
    },"admin");
    store.createAgent({name,model:model.reference,role:"Редактор",systemPrompt:"Ответь кратко"});
    const policy = async (enabled,revision) => {
      const saved = await request.put(origin+"/api/v1/connections/model-policy",{data:{enabled,revision}});
      expect(saved.ok(),await saved.text()).toBe(true);
    };
    await policy(false,0);
    await policy(true,1);
    await page.goto(origin+"/#agents");
    await page.getByRole("button",{name:"Запустить агента "+name,exact:true}).click();
    const run = page.getByRole("dialog",{name:"Новый запуск"});
    await run.getByLabel("Название запуска",{exact:true}).fill(name);
    await run.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill("Публичный текст");
    await run.getByRole("button",{name:"Далее: цепочка"}).click();
    await run.getByRole("button",{name:"Далее: проверка"}).click();
    const launch = run.getByRole("button",{name:"Запустить",exact:true});
    await expect(launch).toBeDisabled();
    await run.getByRole("button",{name:"Проверить передачу", exact:true}).click();
    await run.getByLabel("Разрешаю передачу публичного контекста").check();
    const submitted = [];
    await page.route("**/api/v1/runs",async route => {
      if (route.request().method()==="POST") {
        submitted.push(route.request().postDataJSON().request.publicModelContext);
        await policy(false,2);
        await policy(true,3);
      }
      await route.continue();
    });
    const response = page.waitForResponse(r=>r.url().endsWith("/api/v1/runs") && r.request().method()==="POST");
    await launch.click();
    const result = await response;
    expect(result.ok()).toBe(false);
    expect(await result.text()).toContain("получателей");
    expect(submitted).toEqual([[model.reference+":1:policy:2"]]);
    await expect(run).toBeVisible();
    expect(store.db.prepare("SELECT count(*) AS n FROM runs").get().n).toBe(0);
    expect(store.modelConnections.summary("default").calls).toEqual([]);
  });
});

const path = "/api/v1/connections/model-policy";
const button = (root,name) => root.getByRole("button",{name,exact:true});
async function dialog(page,origin) {
  await page.goto(origin+"/#models");
  await button(page,"Внешние модели").click();
  return page.getByRole("dialog",{name:"Внешние модели"});
}

test("an admin reviews the project and confirms before blocking or allowing external models",async ({page},info)=>{
  await withRemote(async ({origin,store})=>{
    const writes=[];
    page.on("request",request=>{
      if (request.url()===origin+path && request.method()==="PUT") writes.push(request.postDataJSON());
    });
    const box=await dialog(page,origin);
    await expect(box).toContainText("Проект default");
    await expect(box).toContainText("Передача разрешена");
    const block=button(box,"Запретить передачу");
    await block.press("Enter");
    await expect(button(box,"Отмена")).toBeFocused();
    await button(box,"Отмена").press("Enter");
    await expect(block).toBeFocused();
    expect(writes).toEqual([]);
    await block.click();
    await expect(box).toContainText("Уже переданные данные останутся у получателя");
    await expect(box).toContainText("MCP");
    expect(await box.evaluate(node=>node.scrollWidth<=node.clientWidth &&
      Array.from(node.querySelectorAll("button")).every(b=>b.getBoundingClientRect().right<=innerWidth))).toBeTruthy();
    await page.screenshot({path:info.outputPath("model-permission.png"),animations:"disabled"});
    await button(box,"Подтвердить запрет").click();
    await expect(box).toContainText("Передача запрещена");
    await expect(box).toContainText("Версия 1");
    await expect(box).toContainText("Разрешение обновлено");
    expect(store.modelConnections.transferPolicy("default").enabled).toBe(false);
    await page.keyboard.press("Escape");
    await expect(box).toHaveCount(0);
    await expect(button(page,"Внешние модели")).toBeFocused();
    await button(page,"Внешние модели").click();
    await button(box,"Разрешить передачу").click();
    await expect(box).toContainText("Вызовы могут быть платными");
    await button(box,"Подтвердить разрешение").click();
    await expect(box).toContainText("Версия 2");
    await expect(box).toContainText("Передача разрешена");
    expect(writes).toEqual([{enabled:false,revision:0},{enabled:true,revision:1}]);
  });
});

for(const fault of ["conflict","lost","wrong project","old revision","partial","forbidden"]) {
  test("model permission requires a fresh read after "+fault,async ({page,request})=>{
    await withRemote(async ({origin,store})=>{
      let writes=0;
      await page.route(origin+path,async route=>{
        if(route.request().method()!=="PUT") return route.continue();
        writes++;
        if(fault==="forbidden") return route.fulfill({status:403,json:{error:"private denial"}});
        if(fault==="conflict") {
          const other=await request.put(origin+path,{data:{enabled:false,revision:0}});
          expect(other.ok()).toBe(true);
          return route.continue();
        }
        const response=await route.fetch();
        if(fault==="lost") return route.abort("failed");
        if(fault==="old revision") return route.fulfill({response,json:{enabled:true,revision:0,configurable:true}});
        return route.fulfill({response,headers:{...response.headers(),...(fault==="partial"
          ? {"content-range":"bytes 0-2/4"} : {"x-agat-project-id":"another"})}});
      });
      const box=await dialog(page,origin);
      await button(box,"Запретить передачу").click();
      await button(box,"Подтвердить запрет").click();
      await expect(box.getByRole("alert")).toContainText(fault==="forbidden" ? "права администратора"
        : fault==="conflict" ? "уже изменили" : "Не удалось подтвердить изменение");
      await expect(box).not.toContainText(/private denial|Передача разрешена|Передача запрещена|Разрешение обновлено/);
      await expect(button(box,"Подтвердить запрет")).toHaveCount(0);
      await button(box,"Обновить данные").click();
      await expect(box).toContainText(fault==="forbidden" ? "Передача разрешена" : "Передача запрещена");
      expect(writes).toBe(1);
      expect(store.modelConnections.transferPolicy("default").revision).toBe(fault==="forbidden"?0:1);
    });
  });
}

test("a late permission acknowledgement cannot affect the next project",async({page})=>{
  await withRemote(async ({store,origin})=>{
    store.createProject({id:"next",name:"Другой проект"});
    let release,started,finished;
    const delay=new Promise(resolve=>{release=resolve;});
    const sent=new Promise(resolve=>{started=resolve;});
    const done=new Promise(resolve=>{finished=resolve;});
    const writes=[];
    await page.route(origin+path,async route=>{
      if(route.request().method()!=="PUT") return route.continue();
      writes.push(route.request().headers()["x-agat-project-id"]);
      const response=await route.fetch();
      started();
      await delay;
      try { await route.fulfill({response}); } catch { /* project change aborts the request */ }
      finally { finished(); }
    });
    const box=await dialog(page,origin);
    await button(box,"Запретить передачу").click();
    await button(box,"Подтвердить запрет").click();
    await sent;
    await expect(button(box,"Сохраняем…")).toBeDisabled();
    await page.getByLabel("Активный проект").selectOption("next",{force:true});
    await expect(box).toHaveCount(0);
    await button(page,"Внешние модели").click();
    await expect(box).toContainText("Проект next");
    release();
    await done;
    await expect(box).toContainText("Передача разрешена");
    await expect(box).not.toContainText("Разрешение обновлено");
    expect(store.modelConnections.transferPolicy("default").enabled).toBe(false);
    expect(store.modelConnections.transferPolicy("next").enabled).toBe(true);
    expect(writes).toEqual(["default"]);
  });
});

test("a read-only administrator can check project permission without any write controls",async ({page})=>{
  await withForms(page,async ({users,login,origin})=>{
    const roles=["admin"],projectIds=["default"];
    const reader=users.createPrincipal({username:"permission-reader",kind:"user",roles,projectIds});
    const key=users.issueCredential(reader.subject,{label:"Read only",purpose:"personal",application:"browser",
      roles,projectIds,scopes:["read"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    const calls=[];
    page.on("request",r=>{if(r.url()===origin+path) calls.push(r.method());});
    await page.goto(origin);
    await login(key.token);
    const box=await dialog(page,origin);
    await expect(box).toContainText("Доступно только чтение");
    await expect(box).toContainText("Передача разрешена");
    await expect(button(box,"Запретить передачу")).toHaveCount(0);
    await expect(button(box,"Разрешить передачу")).toHaveCount(0);
    expect(calls).toEqual(["GET"]);
  });
});

test("a local status check explains a project refusal for a model",async ({page,request})=>{
  await withRemote(async ({origin,store})=>{
    store.modelConnections.create("default",{
      name:"Резюме",provider:"openai-compatible",model:"draft",endpoint:"https://provider.invalid/v1",
      apiKey:"synthetic-browser-token",inputMicros:1,outputMicros:2,budgetMicros:1000,
    },"admin");
    const result=await request.put(origin+path,{data:{enabled:false,revision:0}});
    expect(result.ok()).toBe(true);
    await page.goto(origin+"/#models");
    await button(page,"Все подключения").click();
    const box=page.getByRole("dialog",{name:"Все подключения"});
    await box.getByRole("list",{name:"Подключения"}).getByRole("button",{name:/Резюме/}).click();
    const status=box.getByRole("region",{name:"Проверка настроек"});
    await button(status,"Проверить").click();
    await expect(status).toContainText("В проекте запрещена передача внешним моделям");
    expect(store.modelConnections.summary("default").calls).toEqual([]);
  });
});

for (const conflict of [true,false]) {
  test("obsolete permission reads stay blocked after "+(conflict ? "a conflict" : "reopening"),async({page,request})=>{
    await withRemote(async ({origin})=>{
      let writes=0,stale=false;
      await page.route(origin+path,async route=>{
        if (route.request().method()==="PUT") {
          writes++;
          if (conflict) expect((await request.put(origin+path,{data:{enabled:false,revision:0}})).ok()).toBe(true);
          return route.continue();
        }
        if (!stale) return route.continue();
        return route.fulfill({response:await route.fetch(),json:{enabled:true,revision:0,configurable:true}});
      });
      const box=await dialog(page,origin);
      await button(box,"Запретить передачу").click();
      await button(box,"Подтвердить запрет").click();
      stale=true;
      if (conflict) {
        await expect(box.getByRole("alert")).toContainText("уже изменили");
        await button(box,"Обновить данные").click();
      } else {
        await expect(box).toContainText("Версия 1");
        await button(box,"Закрыть окно").click();
        await button(page,"Внешние модели").click();
      }
      await expect(box.getByRole("alert")).toContainText("Не удалось проверить");
      await expect(box).not.toContainText("Передача разрешена");
      await expect(button(box,"Запретить передачу")).toHaveCount(0);
      stale=false;
      await button(box,"Обновить данные").click();
      await expect(box).toContainText("Передача запрещена");
      expect(writes).toBe(1);
    });
  });
}

test("a double activation cannot confirm granting permission",async({page,request})=>{
  await withRemote(async ({origin,store})=>{
    expect((await request.put(origin+path,{data:{enabled:false,revision:0}})).ok()).toBe(true);
    const writes=[];
    page.on("request",r=>{ if (r.method()==="PUT" && r.url()===origin+path) writes.push(r.method()); });
    const box=await dialog(page,origin);
    const allow=button(box,"Разрешить передачу");
    await expect(allow).toBeVisible();
    const start=await allow.boundingBox();
    await allow.dblclick();
    if (await allow.isVisible()) await allow.click();
    await expect(button(box,"Подтвердить разрешение")).toBeVisible();
    const end=await button(box,"Подтвердить разрешение").boundingBox();
    const x=start.x+start.width/2, y=start.y+start.height/2;
    expect(x<end.x || x>end.x+end.width || y<end.y || y>end.y+end.height).toBeTruthy();
    expect(writes).toEqual([]);
    expect(store.modelConnections.transferPolicy("default").enabled).toBe(false);
  });
});
