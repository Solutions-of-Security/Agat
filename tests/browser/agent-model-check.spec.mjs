import { expect, test } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";

const endpoint = "https://provider.invalid/v1";
const local = "http://127.0.0.1:11434";
const name = "Редактор сводки";
const prompt = "Сократи текст до двух предложений. Сохрани все числа.";
const sample = "Проверены 12 заявок. Две возвращены автору.";
const preview = "/api/v1/agents/model-check";
const checked = "/api/v1/agents/checked";
const button = (root, label) => root.getByRole("button",{name:label,exact:true});

function external(store) {
  store.modelConnections.limits("default",{budgetMicros:100000,runMicros:50000},"admin");
  return store.modelConnections.create("default",{name:"Внешний редактор",provider:"openai-compatible",
    endpoint,model:"summary-text",apiKey:"synthetic-only-check-key",budgetMicros:100000,inputMicros:1,outputMicros:2},"admin");
}

async function open(page, reference) {
  await button(page,"Новый агент").click();
  const dialog = page.getByRole("dialog",{name:"Новый агент"});
  await dialog.getByLabel("Имя агента",{exact:true}).fill(name);
  await dialog.getByLabel("Роль",{exact:true}).fill("Редактор");
  await dialog.getByRole("textbox",{name:"Инструкция агента",exact:true}).fill(prompt);
  await dialog.getByLabel("Подключение модели").selectOption(reference);
  const panel = dialog.getByRole("region",{name:"Проверка настроек"});
  const example = panel.getByLabel(/Пример задания/);
  const create = button(dialog,"Создать агента");
  await expect(example).toHaveValue("");
  await expect(create).toBeEnabled();
  await example.fill(sample);
  await expect(create).toBeDisabled();
  return {dialog,panel,example,create,check:button(panel,"Проверить настройки")};
}

test("a checked agent uses the reviewed draft and does not start a run",async ({page},info)=>{
  await withRemote(async ({store,origin})=>{
    const c = external(store);
    const writes = [];
    page.on("request",r=>{
      const path = new URL(r.url()).pathname;
      if (path.startsWith("/api/v1/agents") && r.method()==="POST") writes.push([path,r.postDataJSON()]);
    });
    await page.goto(origin+"/#agents");
    const {dialog,panel,example,create,check} = await open(page,c.reference);
    await check.click();
    await expect(panel).toContainText("Настройки проверены");
    await expect(panel).toContainText(/summary-text.*версия подключения 1/);
    await expect(panel).toContainText(/Вход до .*токенов.*ответ до .*окно/);
    await expect(panel).toContainText("потребуется согласие");
    await expect(create).toBeEnabled();
    await expect.poll(()=>dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await dialog.evaluate(el=>el.scrollTop=el.scrollHeight);
    await page.screenshot({path:info.outputPath("agent-model-check.png"),scale:"css",animations:"disabled"});
    await example.fill("Сводка за май.");
    await expect(create).toBeDisabled();
    await expect(panel).not.toContainText("Настройки проверены");
    await example.fill(sample);
    await expect(create).toBeDisabled();
    await check.click();
    await expect(create).toBeEnabled();
    await dialog.getByRole("textbox",{name:"Инструкция агента",exact:true}).fill("Сверь все числа.");
    await expect(create).toBeDisabled();
    await check.click();
    await expect(create).toBeEnabled();
    expect(store.listAgents().some(a=>a.name===name)).toBe(false);
    const sent = page.waitForRequest("**"+checked);
    let release;
    const hold = new Promise(resolve=>{release=resolve;});
    await page.route("**"+checked,async route=>{await hold;await route.continue();},{times:1});
    await create.click();
    await sent;
    try {
      for (const label of ["Имя агента","Роль","Инструкция агента"]) {
        await expect(dialog.getByRole("textbox",{name:label,exact:true})).toBeDisabled();
      }
      await expect(dialog.getByLabel("Подключение модели")).toBeDisabled();
      await expect(example).toBeDisabled();
    } finally { release(); }
    await expect(dialog).not.toBeVisible();
    await expect(button(page,"Запустить агента "+name)).toBeVisible();
    expect(writes.map(([path])=>path)).toEqual([preview,preview,preview,checked]);
    expect(writes[3][1].draft).toEqual(writes[2][1]);
    expect(writes[3][1].checkSha256).toMatch(/^[a-f0-9]{64}$/);
    const saved = store.listAgents().find(a=>a.name===name);
    expect(saved.systemPrompt).toBe("Сверь все числа.");
    expect(saved.model).toBe(c.reference);
    expect(JSON.stringify(saved)).not.toContain(sample);
    expect(store.modelConnections.summary("default").calls).toEqual([]);
    expect(store.db.prepare("SELECT id FROM runs").all()).toEqual([]);
  });
});

test("changed limits reject the save without silently retrying an ordinary create",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const c = external(store);
    await page.goto(origin+"/#agents");
    const {dialog,panel,check,create} = await open(page,c.reference);
    await check.click();
    await expect(create).toBeEnabled();
    store.modelConnections.limits("default",{budgetMicros:110000,runMicros:50000,revision:1},"admin");
    await create.click();
    await expect(dialog.getByRole("alert")).toContainText("Повторите проверку");
    await expect(create).toBeDisabled();
    await expect(panel).not.toContainText("Настройки проверены");
    expect(store.listAgents().some(a=>a.name===name)).toBe(false);
    await check.click();
    await expect(create).toBeEnabled();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await create.click();
    await expect(dialog).not.toBeVisible();
    expect(store.listAgents().filter(a=>a.name===name)).toHaveLength(1);
  });
});

test("a stale response, wrong digest or incomplete result cannot enable a checked save",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const c = external(store);
    let previous;
    const responses = [body=>{previous=body;return {...body,checkSha256:"0".repeat(64)};},
      ()=>previous, body=>({...body,projectId:"another"}), body=>body];
    await page.route("**"+preview,async route=>{
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      const json = responses.shift()(await response.json());
      await route.fulfill({response,json,status:responses.length ? 200 : 206});
    });
    await page.goto(origin+"/#agents");
    const {example,check,create,panel} = await open(page,c.reference);
    for (let i=0;i<4;i++) {
      await example.fill(sample+" "+i);
      await expect(panel.locator(".form-error")).toHaveCount(0);
      await check.click();
      await expect(panel.locator(".form-error")).toBeVisible();
      await expect(create).toBeDisabled();
    }
    await button(panel,"Убрать пример").click();
    await expect(create).toBeEnabled();
    expect(store.listAgents().some(a=>a.name===name)).toBe(false);
  });
});

test("closing the dialog aborts an outstanding preview and clears the example",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const c = store.modelConnections.create("default",{name:"Локальная",provider:"ollama",endpoint:local,model:"draft"},"admin");
    store.saveMemory({kind:"episodic",content:"Внутреннее примечание"});
    await page.goto(origin+"/#agents");
    const first = await open(page,c.reference);
    let release, finish;
    const hold = new Promise(resolve=>{ release=resolve; });
    const done = new Promise(resolve=>{ finish=resolve; });
    await page.route("**"+preview,async route=>{
      await hold;
      try { await route.fulfill({status:403,json:{error:"Old draft"}}); }
      catch { /* The browser already dropped the response. */ }
      finally { finish(); }
    },{times:1});
    const sent = page.waitForRequest("**"+preview);
    await first.check.click();
    await sent;
    const cancelled = page.waitForEvent("requestfailed",r=>r.url()===origin+preview);
    try {
      await expect(first.panel.getByRole("status")).toContainText("Проверяем настройки");
      await button(first.dialog,"Отмена").click();
      await expect(first.dialog).not.toBeVisible();
    } finally { release(); }
    await Promise.all([done,cancelled]);
    const {panel,check,create} = await open(page,c.reference);
    await expect(panel).not.toContainText("Old draft");
    await check.click();
    await expect(panel).toContainText("Учтена общая память проекта.");
    await expect(panel).not.toContainText("Внутреннее примечание");
    await expect(create).toBeEnabled();
  },{modelEndpoints:[local]});
});

test("switching to an A2A draft checks the fixed-price peer again before saving",async ({page})=>{
  await withRemote(async ({store,origin,remote,endpoint})=>{
    const c = external(store);
    const peer = store.modelConnections.create("default",{provider:"a2a",name:"Проверка сводки",model:remote.id,
      endpoint,upstream:"a".repeat(64),priceMicros:2,budgetMicros:200},"owner");
    await page.goto(origin+"/#agents");
    const {panel,check,create,dialog} = await open(page,c.reference);
    await check.click();
    await expect(create).toBeEnabled();
    await dialog.getByLabel("Подключение модели").selectOption(peer.reference);
    await expect(create).toBeDisabled();
    await expect(panel).not.toContainText("Настройки проверены");
    await check.click();
    await expect(panel).toContainText("Цена за обращение фиксирована");
    await expect(panel).toContainText("Проверка сводки");
    await expect(panel).not.toContainText("токенов");
    await create.click();
    await expect(dialog).not.toBeVisible();
    expect(store.listAgents().find(a=>a.name===name).model).toBe(peer.reference);
    expect(store.modelConnections.summary("default").calls).toEqual([]);
  });
});
