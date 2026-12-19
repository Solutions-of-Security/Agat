import { test, expect } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";
import { withForms } from "./local-forms.mjs";

const directory = page => page.getByRole("dialog",{name:"Все подключения"});
const open = page => page.getByRole("button",{name:"Все подключения",exact:true});
const addModel = (store,name) => store.modelConnections.create("default",{
  provider:"openai-compatible",name,endpoint:"https://provider.invalid/v1",model:"summary/v3",
  upstream:"fixture",apiKey:"unlisted-secret-value",inputMicros:2,outputMicros:3,budgetMicros:4000,
},"admin");

test("the administrator reads the three connection types without contacting a peer", async ({page},info) => {
  await withRemote(async ({store,remote,origin}) => {
    const model = addModel(store,"Сводка за день");
    const second = addModel(store,"Архив заявок");
    store.modelConnections.update("default",second.id,{revision:1,enabled:false},"admin");
    const mcp = store.createMcpServer({name:"База документов",namespace:"docs",endpoint:"https://tool.invalid/data"});
    store.createProject({id:"another",name:"Другой проект"});
    store.createMcpServer({name:"Иной проект",namespace:"other",endpoint:"https://other.invalid"},"another");
    const requests = [];
    page.on("request",r=>{
      if (r.url().includes("/api/v1/connections") || r.url().includes(".invalid/")) requests.push([r.method(),r.url()]);
    });
    await page.goto(origin+"/#models");
    const dialog = directory(page);
    await expect(open(page)).toBeVisible();
    expect(requests).toEqual([]);
    await open(page).click();
    const list = dialog.getByRole("list",{name:"Подключения"});
    await expect(list.getByRole("listitem")).toHaveCount(4);
    await expect(list).not.toContainText(/Иной проект|\.invalid|unlisted-secret/);
    const row = name => list.getByRole("button",{name});
    await expect(row("Сводка за день")).toContainText("Включено");
    await expect(row("Архив заявок")).toContainText("Отключено");
    await expect(row("База документов")).toContainText("Канал закрыт");
    const surface = dialog.locator(".eval-modal__surface");
    expect(await surface.evaluate(el => el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await surface.screenshot({path:info.outputPath("connections.png"),scale:"css"});
    for (const item of [model,remote,mcp]) {
      await row(item.name).focus();
      await page.keyboard.press("Enter");
      const back = dialog.getByRole("button",{name:"К списку"});
      await expect(back).toBeFocused();
      const details = dialog.getByRole("region",{name:item.name});
      await expect(details).toContainText(item.id);
      await expect(details).not.toContainText(/\.invalid|unlisted-secret/);
      expect(await details.evaluate(el => el.scrollWidth<=el.clientWidth+1)).toBe(true);
      if (item===mcp) {
        await expect(details).toContainText(/[a-f0-9]{64}/);
        await surface.screenshot({path:info.outputPath("connection-details.png"),scale:"css"});
      }
      await back.click();
      await expect(row(item.name)).toBeFocused();
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(open(page)).toBeFocused();
    expect(requests).toEqual([["GET",origin+"/api/v1/connections"]]);
  });
});

test("pages are scoped to the filter, reload starts at the beginning and stale responses are ignored", async ({page}) => {
  await withRemote(async ({store,remote,origin}) => {
    for(let i=0;i<31;i++) addModel(store,"Версия "+i);
    const root = origin+"/api/v1/connections";
    let started, release, finished;
    const ended = new Promise(resolve => {finished=resolve;});
    const waiting = new Promise(resolve => {started = resolve;});
    const pending = new Promise(resolve => {release = resolve;});
    await page.route(root+"?kind=model",async route=>{
      const response = await route.fetch();
      started();
      await pending;
      try { await route.fulfill({response}); } catch { /* switching filters cancels the read */ }
      finally { finished(); }
    });
    await page.goto(origin+"/#models");
    await open(page).click();
    const dialog = directory(page);
    const button = name => dialog.getByRole("button",{name,exact:true});
    const rows = dialog.getByRole("listitem");
    await expect(rows).toHaveCount(30);
    const first = await rows.allTextContents();
    await button("Далее").click();
    await expect(rows).toHaveCount(2);
    expect(first).not.toContain(await rows.first().textContent());
    await expect(rows.last()).toContainText(remote.name);
    await expect(button("Далее")).toBeDisabled();
    await button("Назад").click();
    await expect(rows).toHaveText(first);
    await button("Далее").click();
    await expect(rows).toHaveCount(2);
    await button("Обновить список").click();
    await expect(rows).toHaveText(first);
    await button("Модели").click();
    await waiting;
    await button("Агенты A2A").click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(remote.name);
    release();
    await ended;
    await expect(button("Агенты A2A")).toHaveAttribute("aria-pressed","true");
    await expect(rows).toHaveCount(1);
    await button("Серверы MCP").click();
    await expect(dialog).toContainText("пока нет подключений этого вида");
    await expect(button("Назад")).toBeDisabled();
  });
});

test("a foreign page, an inconsistent cursor and a lost admin role clear the list", async ({page}) => {
  await withRemote(async ({origin}) => {
    let state = 0;
    const root = origin+"/api/v1/connections";
    const valid = await (await page.request.get(root)).json();
    const item = valid.items[0];
    await page.route(root+"**",async route => {
      if (++state===1) return route.fulfill({json:valid});
      if (state===2) return route.fulfill({json:{items:[{...item,name:"непроверенная запись"}],next:null}});
      if (state===3) return route.fulfill({json:{items:[item],next:"a2a."+item.id}});
      if (state===4) return route.fulfill({status:403,json:{error:"untrusted detail"}});
      await route.fulfill({json:valid});
    });
    await page.goto(origin+"/#models");
    await open(page).click();
    const dialog = directory(page);
    await expect(dialog).toContainText(item.name);
    await dialog.getByRole("button",{name:"Модели",exact:true}).click();
    await expect(dialog.getByRole("alert")).toContainText("Не удалось проверить");
    await expect(dialog).not.toContainText("непроверенная запись");
    await dialog.getByRole("button",{name:"Все",exact:true}).click();
    await expect(dialog.getByRole("alert")).toContainText("Не удалось проверить");
    await dialog.getByRole("button",{name:"Повторить"}).click();
    await expect(dialog.getByRole("alert")).toContainText("права администратора");
    await expect(dialog.getByRole("listitem")).toHaveCount(0);
    await expect(dialog).not.toContainText("untrusted detail");
    await dialog.getByRole("button",{name:"Повторить"}).click();
    await expect(dialog).toContainText(item.name);
  });
});

test("changing the active project drops an open directory and ignores its late page", async ({page}) => {
  await withRemote(async ({store,remote,origin}) => {
    store.createProject({id:"other",name:"Отдельный проект"});
    const second = store.createMcpServer({name:"Архив проекта",namespace:"archive",endpoint:"https://tools.invalid"},"other");
    let release, ready, finished;
    const result = new Promise(resolve=>{release=resolve;});
    const waiting = new Promise(resolve=>{ready=resolve;});
    const ended = new Promise(resolve=>{finished=resolve;});
    const requests = [];
    await page.route(origin+"/api/v1/connections**", async route => {
      const project = route.request().headers()["x-agat-project-id"];
      requests.push(project);
      if (project !== "default") return route.continue();
      const response = await route.fetch();
      ready();
      await result;
      try { await route.fulfill({response}); } catch { /* a project change aborts this read */ }
      finally { finished(); }
    });
    await page.goto(origin+"/#models");
    await open(page).click();
    await waiting;
    const dialog = directory(page);
    await expect(dialog).toContainText("Загружаем");
    await page.getByLabel("Активный проект").selectOption("other",{force:true});
    await expect(dialog).toHaveCount(0);
    await open(page).click();
    await expect(dialog).toContainText(second.name);
    release();
    await ended;
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    await expect(dialog).not.toContainText(remote.name);
    expect(requests).toEqual(["default","other"]);
  });
});

test("a keyboard user can read the full settings revision on a short viewport", async ({page}) => {
  await withRemote(async ({store,origin}) => {
    await page.setViewportSize({width:340,height:560});
    const mcp = store.createMcpServer({name:"Документы",namespace:"docs",endpoint:"https://tools.invalid"});
    await page.goto(origin+"/#models");
    await open(page).click();
    const dialog = directory(page);
    await dialog.getByRole("button",{name:/Документы/}).click();
    await expect(dialog.getByRole("button",{name:"К списку"})).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button",{name:"Обновить список"})).toBeFocused();
    await page.keyboard.press("Tab");
    const pane = dialog.getByRole("region",{name:mcp.name});
    await expect(pane).toBeFocused();
    const revision = pane.locator("code").filter({hasText:/^[a-f0-9]{64}$/});
    await expect(revision).not.toBeInViewport({ratio:1});
    await page.keyboard.press("End");
    await expect(revision).toBeInViewport({ratio:1});
  });
});

test("a repeated full page is rejected even if its cursor matches the last item", async ({page}) => {
  await withRemote(async ({store,origin}) => {
    for(let i=0;i<31;i++) addModel(store,"Модель "+i);
    const root = origin+"/api/v1/connections";
    const first = await (await page.request.get(root)).json();
    expect(first.items).toHaveLength(30);
    expect(first.next).toBe("model."+first.items.at(-1).id);
    await page.route(root+"?after=*", route=>route.fulfill({json:first}));
    await page.goto(origin+"/#models");
    await open(page).click();
    const dialog = directory(page);
    await expect(dialog.getByRole("listitem")).toHaveCount(30);
    await dialog.getByRole("button",{name:"Далее"}).click();
    await expect(dialog.getByRole("alert")).toContainText("Не удалось проверить");
    await expect(dialog.getByRole("listitem")).toHaveCount(0);
    await dialog.getByRole("button",{name:"Назад"}).click();
    await expect(dialog.getByRole("listitem")).toHaveCount(30);
  });
});

test("a project administrator with read scope sees the directory without management controls", async ({page}) => {
  await withForms(page, async ({store,users,login,origin}) => {
    const roles=["admin"], projectIds=["default"];
    const owner=users.createPrincipal({username:"directory-reader",kind:"user",roles,projectIds});
    const key=users.issueCredential(owner.subject,{label:"Read only",purpose:"personal",application:"browser",
      roles,projectIds,scopes:["read"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    store.createMcpServer({name:"Библиотека",namespace:"archive",endpoint:"https://tools.invalid"});
    const calls=[];
    page.on("request", req=>{
      if (req.url().startsWith(origin+"/api/v1/connections") || req.url().startsWith(origin+"/api/v1/model-connections"))
        calls.push([req.method(),new URL(req.url()).pathname]);
    });
    await page.goto(origin);
    await login(key.token);
    await page.goto(origin+"/#models");
    await open(page).click();
    await expect(directory(page)).toContainText("Библиотека");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button",{name:"Добавить подключение"})).toHaveCount(0);
    expect(calls).toEqual([["GET","/api/v1/connections"]]);
  });
});
