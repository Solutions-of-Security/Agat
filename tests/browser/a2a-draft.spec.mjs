import { expect, test } from "@playwright/test";
import http from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";

for (const statusOnly of [false,true]) test(statusOnly
  ? "a status-only A2A result retains the reserve and displays the outbound id"
  : "the operator selects the exact A2A skill, confirms its recipient and sees one paid draft", async ({page,request},info) => {
  const directory = await mkdtemp(path.join(tmpdir(),"agat-a2a-browser-"));
  const port = Number(process.env.AGAT_LOCAL_SMOKE_PORT || "8797");
  const origin = "http://127.0.0.1:"+port;
  const shutdown = new AbortController();
  const sent = [];
  let peerRequests = 0;
  let base, store, server;
  const peer = http.createServer(async (req,res) => {
    peerRequests++;
    res.setHeader("content-type","application/json");
    if (req.url==="/card") {
      res.end(JSON.stringify({
        name:"Редакция",
        skills:[
          {id:"outline",name:"Черновик"}, {id:"abstract",name:"Черновик"},
          {id:"image",name:"Иллюстрация",outputModes:["image/png"]},
        ],
        supportedInterfaces:[{protocolBinding:"HTTP+JSON",protocolVersion:"1.0",tenant:"reports",url:base+"/a2a"}],
        defaultInputModes:["text/plain"], defaultOutputModes:["text/plain"],
      }));
    } else if (req.method==="POST" && req.url==="/a2a/reports/message:send") {
      let body="";
      for await (const part of req) body+=part;
      const payload = JSON.parse(body);
      sent.push(payload);
      const message={contextId:payload.message.contextId,messageId:"draft-response",
        role:"ROLE_AGENT",parts:[{text:statusOnly?"status-only-text":"Сводка за неделю"}]};
      res.end(JSON.stringify(statusOnly
        ? {task:{id:"completed",contextId:message.contextId,status:{state:"TASK_STATE_COMPLETED",message}}}
        : {message}));
    } else res.writeHead(404).end();
  });
  try {
    peer.listen(0,"127.0.0.1");
    await once(peer,"listening");
    base = "http://127.0.0.1:"+peer.address().port;
    store = new AgatStore(":memory:",{ seedDemo:false, artifactsDir:directory, credentialsKey:"test-local-only-a2a-browser",
      modelEndpoints:[base+"/a2a"], modelA2APolicy:{allowLoopback:true,timeoutMs:3000,maxResponseBytes:65536} });
    store.createProject({name:"Другой проект",id:"isolated"});
    server = createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port,authMode:"legacy",deploymentProfile:"single-user",
      adminToken:"",serveWeb:true,allowedOrigins:[origin],oidcEnabled:false,mcpEnabled:false,
      a2aEnabled:true,a2aOutboundEnabled:true,a2aAllowLoopbackOutbound:true,temporalEnabled:false,
      sandboxEnabled:false,localWorkerLauncherEnabled:false}, store,undefined,undefined,undefined,undefined,undefined,shutdown.signal);
    server.listen(port,"127.0.0.1");
    await once(server,"listening");
    const post = async (route,data) => {
      const response = await request.post(origin+"/api/v1/"+route,{data});
      expect(response.ok(),await response.text()).toBe(true);
      return response.json();
    };
    const remotes = {};
    for (const skillId of ["abstract","outline","image"]) {
      remotes[skillId] = await post("a2a/remotes",{agentCardUrl:base+"/card",skillId,auth:{mode:"none"},allowFileArtifacts:false});
    }
    const isolated = await request.post(origin+"/api/v1/a2a/remotes",{
      headers:{"x-agat-project-id":"isolated"},
      data:{name:"Второй поставщик",agentCardUrl:base+"/card",skillId:"abstract",auth:{mode:"none"},allowFileArtifacts:false},
    });
    expect(isolated.ok(),await isolated.text()).toBe(true);
    const isolatedRemote = store.getA2ARemoteConnection((await isolated.json()).id,"isolated");
    const otherTask = store.recordA2AOutboundTask(isolatedRemote,{message:{messageId:"different-project"}},
      {task:{id:"isolated-task",status:{state:"TASK_STATE_WORKING"}}},{subject:"fixture",display:"fixture"},false);
    store.modelConnections.limits("default",{budgetMicros:100000,runMicros:500},"test");
    await page.goto(origin+"/#models");
    const panel = page.getByRole("region",{name:"Подключения проекта"});
    await panel.getByRole("button",{name:"Добавить подключение"}).click();
    const form = panel.getByRole("form",{name:"Новое подключение"});
    await form.getByLabel("Провайдер").selectOption("a2a");
    const target = form.getByLabel("Внешний агент и навык");
    await expect(target).toHaveValue("");
    await expect(target.locator("option")).toHaveCount(3);
    await expect(target).not.toContainText("Иллюстрация");
    await target.selectOption({label:"Редакция · Черновик · abstract · reports · "+base+"/a2a"});
    await form.getByLabel("Название подключения").fill("Внешняя сводка");
    await form.getByLabel("Цена черновика").fill("0.0005");
    await form.getByLabel("Лимит подключения").fill("0.10");
    await expect(form.getByLabel("Лимит токенов ответа")).toHaveCount(0);
    const saved = page.waitForResponse(r=>r.url()===origin+"/api/v1/model-connections" && r.request().method()==="POST");
    await form.getByRole("button",{name:"Сохранить подключение"}).click();
    const result = await saved;
    expect(result.ok(),await result.text()).toBe(true);
    expect(result.request().postDataJSON()).toMatchObject({model:remotes.abstract.id,skillId:"abstract",tenant:"reports",priceMicros:500});
    const model = await result.json();
    await expect(panel).toContainText("Навык abstract · reports");
    await expect(panel.locator(".connection-row")).toContainText("Цена за черновик 0,0005");
    if (info.project.name === "mobile-chromium") {
      const legacy = JSON.parse(store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(model.id).config_json);
      delete legacy.skillId;
      delete legacy.tenant;
      store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(JSON.stringify(legacy),model.id);
      await page.reload();
      await expect(panel).toContainText("Навык abstract · reports");
    }
    await post("agents",{model:model.reference,name:"Редактор сводок",systemPrompt:"Пиши кратко",role:"Редактор"});
    await page.goto(origin+"/#agents");
    await page.reload();
    await page.getByRole("button",{name:"Запустить агента Редактор сводок",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:"Новый запуск"});
    await dialog.getByLabel("Название запуска",{exact:true}).fill("Отчёт");
    await dialog.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill("Составь краткую сводку");
    await dialog.getByRole("button",{name:"Далее: цепочка"}).click();
    await dialog.getByRole("button",{name:"Далее: проверка"}).click();
    await expect(dialog).toContainText("abstract · reports");
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await dialog.getByLabel("Разрешаю передачу публичного контекста").check();
    await dialog.locator("summary").filter({hasText:"Расширенные настройки"}).click();
    await dialog.getByLabel("Подтверждать финальный этап").uncheck();
    expect(sent).toEqual([]);
    const started = page.waitForResponse(r=>r.url()===origin+"/api/v1/runs" && r.request().method()==="POST");
    await dialog.getByRole("button",{name:"Запустить",exact:true}).click();
    const run = await started;
    expect(run.ok(),await run.text()).toBe(true);
    const {id} = await run.json();
    // The live server owns the queue. Wait for its executor rather than competing for the lease.
    await expect.poll(()=>store.db.prepare("SELECT status FROM runs WHERE id=?").get(id).status)
      .toBe(statusOnly?"failed":"completed");
    const response = await request.get(origin+"/api/v1/runs/"+id);
    expect(response.ok()).toBe(true);
    const detail = await response.text();
    expect(JSON.parse(detail).id).toBe(id);
    if (statusOnly) expect(detail).not.toContain("status-only-text");
    else expect(detail).toContain("Сводка за неделю");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({tenant:"reports",metadata:{skillId:"abstract",maxCostMicros:500}});
    expect(JSON.parse(sent[0].message.parts[0].text).skillId).toBe("abstract");
    await page.goto(origin+"/#models");
    await panel.locator(".connection-history summary").click();
    const receipt = panel.locator(".connection-call");
    const tasks = store.listRecentA2AOutboundTasks();
    expect(tasks).toHaveLength(1);
    await expect(receipt).toContainText("Исходящий вызов "+tasks[0].id);
    await expect(receipt).toContainText(statusOnly?"Ошибка, стоимость неизвестна":"Расход учтён");
    if (statusOnly) {
      await expect(receipt).toContainText("Черновик не подтверждён");
      expect(tasks[0].state).toBe("AGAT_OUTCOME_UNKNOWN");
    }
    await expect(receipt.locator("strong").last()).toHaveText(statusOnly?/^Резерв 0,0005\s?\$/:/^0,0005\s?\$/);
    await expect(receipt).not.toContainText(/лимит ответа|Нет данных о токенах/);
    await expect(receipt).toContainText("Цена за черновик 0,0005");
    await expect(receipt).toContainText("Навык abstract");
    await expect(receipt.getByRole("link",{name:"К запуску"})).toHaveAttribute("href","#runs/"+id);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await panel.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
    await receipt.screenshot({path:info.outputPath(statusOnly?"a2a-unknown.png":"a2a-draft.png"),scale:"css"});
    const previousRequests=peerRequests;
    await panel.getByRole("button",{name:"Тариф и бюджет"}).click();
    const tariff=panel.getByRole("form",{name:"Тариф и бюджет Внешняя сводка"});
    await expect(tariff.getByLabel("Вход,")).toHaveCount(0);
    const price=tariff.getByLabel("Цена черновика");
    await expect(price).toHaveValue("0,0005");
    await price.fill("0.0000001");
    await expect(tariff.getByRole("checkbox")).toBeDisabled();
    await price.fill("0,0007");
    await expect(tariff).toContainText("Резерв на один вызов 0,0007");
    await tariff.getByRole("checkbox").check();
    const changed=page.waitForResponse(r=>r.url()===origin+"/api/v1/model-connections/"+model.id && r.request().method()==="PATCH");
    await tariff.getByRole("button",{name:"Сохранить условия"}).click();
    const revision=await changed;
    expect(revision.status()).toBe(200);
    expect(revision.request().postDataJSON()).toEqual({revision:1,priceMicros:700});
    await expect(panel.locator(".connection-row")).toContainText("Цена за черновик 0,0007");
    await expect(receipt).toContainText("Цена за черновик 0,0005");
    expect(peerRequests).toBe(previousRequests);
    const settle=receipt.getByRole("button",{name:/^Сверить расход/});
    if (statusOnly) {
      const [held]=store.modelConnections.summary("default").calls;
      await settle.click();
      const account=receipt.getByRole("form",{name:"Сверка расхода "+held.id});
      await expect(account.getByLabel("Способ сверки")).toHaveCount(0);
      const unique="Редакция / тестовый счёт / строка 1";
      await account.getByLabel("Идентификатор строки счёта").fill(unique);
      const amount=account.getByLabel("Подтверждённый расход");
      const approve=account.getByRole("checkbox");
      const record=account.getByRole("button",{name:"Подтвердить расход"});
      await amount.fill("0");
      await expect(account).toContainText("Подтверждаю нулевой расход");
      await approve.check();
      await amount.fill("0.0000001");
      await expect(approve).not.toBeChecked();
      await expect(record).toBeDisabled();
      await amount.fill("0,0006");
      await expect(account).toContainText("Резерв 0,0005");
      await expect(account).toContainText("Сверх резерва 0,0001");
      await approve.check();
      await account.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
      await account.screenshot({path:info.outputPath("model-settlement.png"),scale:"css"});
      const target=origin+"/api/v1/model-calls/"+held.id+"/settlement";
      let attempts=0;
      page.on("request",req=>{if(req.url()===target && req.method()==="PUT") attempts++;});
      const lost=info.project.name==="mobile-chromium";
      if (lost) await page.route(target,async route=>{
        const result=await route.fetch();
        expect(result.status()).toBe(200);
        await route.fulfill({status:503,json:{error:"Ответ потерян"}});
      },{times:1});
      const applied=page.waitForResponse(r=>r.request().method()==="PUT" && r.url()===target);
      await record.click();
      const payment=await applied;
      expect(payment.status()).toBe(lost?503:200);
      expect(payment.request().postDataJSON()).toEqual({connectionId:model.id,runId:id,revision:1,reservedMicros:500,
        receiptSha256:createHash("sha256").update(unique,"utf8").digest("hex"),costMicros:600});
      if (lost) {
        await expect(panel).toContainText("Не удалось подтвердить изменение");
        await expect(record).toBeDisabled();
        await expect(account.getByLabel("Идентификатор строки счёта")).toHaveValue("");
        await panel.getByRole("button",{name:"Повторить загрузку"}).click();
      }
      await expect(account).toHaveCount(0);
      await expect(receipt).toContainText("Ошибка, расход учтён");
      await expect(receipt).toContainText("Сверх резерва 0,0001");
      await expect(receipt).toContainText("Цена за черновик 0,0005");
      await expect(receipt).toContainText("по сумме");
      expect(store.modelConnections.summary("default").heldMicros).toBe(0);
      expect(store.modelConnections.summary("default").confirmedMicros).toBe(600);
      expect(JSON.stringify(store.modelConnections.summary("default"))).not.toContain(unique);
      expect(store.getRun(id).status).toBe("failed");
      expect(attempts).toBe(1);
      expect(store.modelConnections.summary("default").audit.filter(item=>item.action==="reconcile")).toHaveLength(1);
      expect(peerRequests).toBe(previousRequests);
    }
    await expect(settle).toHaveCount(0);
    const task = tasks[0];
    const storedReceipt = store.getA2AOutboundTask(task.id);
    const before = peerRequests;
    if (statusOnly) {
      // A task older than the registry page must still resolve by exact ID.
      const remote = store.getA2ARemoteConnection(remotes.abstract.id, "default");
      store.atomic(()=>{
        for (let i=0; i<101; i++) store.recordA2AOutboundTask(remote,{message:{messageId:"recent-"+i}},
          {task:{id:"other-"+i,status:{state:"TASK_STATE_COMPLETED"}}}, {subject:"fixture",display:"fixture"},false);
      });
      expect(store.listRecentA2AOutboundTasks().some(row=>row.id===task.id)).toBe(false);
    }
    const link = receipt.getByRole("link",{name:"Сверить вызов"});
    const route = "#a2a?outbound="+task.id;
    await expect(link).toHaveAttribute("href",route);
    await link.click();
    const recorded = page.getByRole("region",{name:"Сверка вызова"});
    await expect(page.getByRole("heading",{name:"Исходящий вызов A2A"})).toBeFocused();
    for (const value of [task.id, task.traceId, task.clientMessageId, task.remoteId]) await expect(recorded).toContainText(value);
    await expect(recorded).toContainText(statusOnly?"Исход неизвестен":"Завершён");
    if (statusOnly) await expect(recorded).toContainText("До повторной отправки");
    await expect(recorded).not.toContainText(/status-only-text|Сводка за неделю|recent-/);
    await expect(page.locator(".a2a-outbound")).toHaveCount(0);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await recorded.screenshot({path:info.outputPath(statusOnly?"a2a-check-unknown.png":"a2a-check.png"),scale:"css"});
    await recorded.getByRole("button",{name:"Обновить запись"}).click();
    await expect(recorded).toContainText(task.clientMessageId);
    await page.getByRole("link",{name:"Все вызовы A2A"}).click();
    const list = page.getByRole("region",{name:"Последние исходящие вызовы A2A"});
    await expect(list.getByRole("link")).toHaveCount(statusOnly?100:1);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    if (statusOnly) {
      await list.getByRole("link").first().click();
      await expect(recorded).toContainText("other-");
      await expect(recorded).not.toContainText(task.clientMessageId);
      await page.goto(origin+"/"+route);
    } else {
      await list.getByRole("link",{name:"Сверить вызов "+task.id}).click();
    }
    await expect(recorded).toContainText(task.clientMessageId);
    await page.getByLabel("Активный проект").selectOption("isolated");
    await expect(recorded).toHaveCount(0);
    await expect(list.getByRole("link",{name:"Сверить вызов "+otherTask.id})).toHaveCount(1);
    await expect(list.getByRole("link")).toHaveCount(1);
    await expect(list.getByRole("link",{name:"Сверить вызов "+task.id})).toHaveCount(0);
    await page.goto(origin+"/"+route);
    await expect(recorded).toContainText("Вызов недоступен");
    await expect(recorded).not.toContainText(task.clientMessageId);
    expect(peerRequests).toBe(before);
    expect(store.getA2AOutboundTask(task.id)).toEqual(storedReceipt);
    expect(sent).toHaveLength(1);
  } finally {
    shutdown.abort();
    for (const instance of [server,peer]) if (instance?.listening) {
      instance.closeAllConnections();
      await new Promise(resolve=>instance.close(resolve));
    }
    store?.close();
    await rm(directory,{recursive:true,force:true});
  }
});

test("a local A2A receipt ignores late and mismatched replies, supports explicit retry and never replays the request", async ({page}) => {
  const first = "7479d8cb-82fe-43c7-93ee-d69ab04cb4f5";
  const second = "a402e9e4-9f9e-4f6e-94cd-f0ebe7aa7d2c";
  const url = id => "/#a2a?outbound=" + id;
  const make = id => ({
    id, remoteName:"Поставщик "+id, remoteId:first, traceId:"f".repeat(32), clientMessageId:"message-"+id,
    remoteTaskId:"remote-" + id, state:"TASK_STATE_WORKING", createdAt:"2026-10-28T11:10:20Z", updatedAt:"2026-10-28T11:15:33Z",
  });
  const observed = [];
  let reply = { json: make(second) };
  let finish;
  const delayed = new Promise(resolve => { finish = resolve; });
  await page.addInitScript(() => Object.defineProperty(navigator,"clipboard", {
    value:{writeText: async text => { window.copiedId = text; }},
  }));
  await page.route("**/api/v1/a2a/**", async route => {
    const {pathname} = new URL(route.request().url());
    observed.push([route.request().method(),pathname]);
    if (pathname.endsWith("/"+first)) {
      await delayed;
      await route.fulfill({json:make(first)}).catch(()=>{}); // aborted after navigation
    } else await route.fulfill(reply);
  });
  await page.goto(url(first));
  const region = page.getByRole("region",{name:"Сверка вызова"});
  const reload = region.getByRole("button",{name:"Обновить запись"});
  await expect.poll(()=>observed.length).toBeGreaterThan(0);
  await page.goto(url(second));
  await expect(region).toContainText("message-"+second);
  finish();
  await expect(region.locator("time").first()).toHaveAttribute("datetime",make(second).createdAt);
  await expect(region.locator("time").last()).toHaveAttribute("datetime",make(second).updatedAt);
  await region.getByRole("button",{name:"Скопировать ID сообщения"}).click();
  await expect(region).toContainText("Идентификатор сообщения скопирован");
  expect(await page.evaluate(()=>window.copiedId)).toBe("message-"+second);
  await expect(region).not.toContainText("message-"+first);

  for (const [next, notice] of [
    [{json:make(first)},"подтвердить запись"],
    [{json:{...make(second),state:["TASK_STATE_COMPLETED"]}},"подтвердить запись"],
    [{json:{...make(second),clientMessageId:" "}},"подтвердить запись"],
    [{json:{...make(second),remoteTaskId:""}},"подтвердить запись"],
    [{status:206,json:make(second)},"Попробуйте ещё раз"],
    [{headers:{"Content-Range":"bytes 0-99/100"},json:make(second)},"Попробуйте ещё раз"],
    [{status:403, json:{error:"private-error"}},"недоступен"],
    [{status:503, json:{error:"private-error"}},"Попробуйте ещё раз"],
  ]) {
    reply=next;
    await reload.click();
    await expect(region.getByRole("alert")).toContainText(notice);
    await expect(reload).toBeFocused();
    await expect(region).not.toContainText(/message-|remote-|private-error/);
  }
  reply={json:make(second)};
  await reload.click();
  await expect(region).toContainText("message-"+second);
  await expect(reload).toBeFocused();
  await expect(region.getByRole("status").filter({hasText:"Запись получена"})).toContainText("Выполняется");
  const count = observed.length;
  await page.goto(url(second)+"&outbound="+second);
  await expect(region.getByRole("alert")).toContainText("нет корректного идентификатора");
  await expect(region).not.toContainText("message-"+second);
  await expect(reload).toHaveCount(0);
  expect(observed).toHaveLength(count);
  expect(observed.every(([method,path])=>method==="GET" &&
    [first,second].some(id=>path==="/api/v1/a2a/outbound-tasks/"+id))).toBe(true);
});

test("opening the A2A form while its page loads works once and does not reopen it on return", async ({page}) => {
  await page.setViewportSize({width:1280,height:850});
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/assets/A2APage-*.js", async route => { await gate; await route.continue(); });
  try {
    await page.goto("/#a2a",{waitUntil:"domcontentloaded"});
    await expect(page.getByText("Загружаем A2A adapter")).toBeVisible();
    await page.getByRole("button",{name:"A2A endpoint",exact:true}).click();
  } finally {
    release();
  }
  const editor = page.getByRole("dialog",{name:"Новый A2A endpoint"});
  await expect(editor).toBeVisible();
  await editor.getByRole("button",{name:"Закрыть"}).click();
  await page.goto("/#a2a?outbound=invalid");
  await expect(page.getByRole("region",{name:"Сверка вызова"})).toContainText("нет корректного идентификатора");
  await page.getByRole("link",{name:"Все вызовы A2A"}).click();
  await expect(page.getByRole("heading",{name:"A2A adapter"})).toBeVisible();
  await expect(editor).toHaveCount(0);
});

async function withRemote(run) {
  const directory = await mkdtemp(path.join(tmpdir(),"agat-a2a-registration-"));
  const port = Number(process.env.AGAT_LOCAL_SMOKE_PORT || "8797");
  const origin = "http://127.0.0.1:" + port;
  const endpoint = "https://peer.invalid/agent";
  const store = new AgatStore(":memory:",{ seedDemo:false, artifactsDir:directory, credentialsKey:"test-local-only-a2a-browser",
    modelEndpoints:[endpoint], modelA2APolicy:{allowLoopback:false,timeoutMs:3000,maxResponseBytes:65536} });
  const shutdown = new AbortController();
  const server = createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port,authMode:"legacy",deploymentProfile:"single-user",
    adminToken:"",serveWeb:true,allowedOrigins:[origin],oidcEnabled:false,mcpEnabled:false,
    a2aEnabled:true,a2aOutboundEnabled:true,temporalEnabled:false,sandboxEnabled:false,localWorkerLauncherEnabled:false},
    store,undefined,undefined,undefined,undefined,undefined,shutdown.signal);
  try {
    const remote = store.createA2ARemote({agentCardUrl:"https://peer.invalid/card",auth:{mode:"none"}},{
      name:"Проверка отчётов",description:"Fixture",agentCardUrl:"https://peer.invalid/card",interfaceUrl:endpoint,
      protocolVersion:"1.0",tenant:null,skillId:"review",skillName:"Проверить",inputModes:["text/plain"],outputModes:["text/plain"],
      capabilities:{streaming:false,pushNotifications:false},cardSha256:"a".repeat(64),
    });
    server.listen(port,"127.0.0.1");
    await once(server,"listening");
    await run({store,remote,origin,endpoint});
  } finally {
    shutdown.abort();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive:true, force:true });
  }
}

test("a remote binding survives removal and an obsolete confirmation cannot disable a newer registration", async ({page},info) => {
  await withRemote(async ({store,remote,origin,endpoint}) => {
    const binding = store.modelConnections.create("default",{provider:"a2a",name:"Отчёты",model:remote.id,
      endpoint,upstream:"a".repeat(64),priceMicros:4,budgetMicros:400},"owner");
    await page.goto(origin+"/#a2a");
    const open = async () => {
      await page.getByRole("button",{name:"Удалить подключение A2A"}).click();
      const dialog = page.getByRole("dialog",{name:"Удалить подключение A2A?"});
      await expect(dialog).toContainText("История и настройки сохранятся");
      return dialog;
    };
    const confirm = async (dialog,status) => {
      const reply = page.waitForResponse(r => r.request().method()==="DELETE" && r.url().includes("/a2a/remotes/"+remote.id));
      await dialog.getByRole("button",{name:"Подтвердить удаление"}).click();
      expect((await reply).status()).toBe(status);
    };
    const dialog = await open();
    await dialog.screenshot({path:info.outputPath("remove-agent.png"),scale:"css"});
    store.updateA2ARemote(remote.id,{name:"Изменённая проверка"});
    await confirm(dialog,409);
    expect(store.getA2ARemoteConnection(remote.id).enabled).toBe(true);
    await page.reload();
    await confirm(await open(),204);
    await expect(page.getByRole("button",{name:"Включить peer"})).toBeVisible();
    expect(store.getA2ARemoteConnection(remote.id).enabled).toBe(false);
    expect(store.modelConnections.list("default").map(c=>c.id)).toContain(binding.id);
    await page.getByRole("button",{name:"Включить peer"}).click();
    await expect(page.getByRole("button",{name:"Выключить peer"})).toBeVisible();
    expect(store.modelConnections.resolve("default",binding.reference).model).toBe(remote.id);
  });
});

test("a lost browser reply recovers the local receipt without a second send", async ({page},info) => {
  await withRemote(async ({store,remote,origin}) => {
    const live = store.getA2ARemoteConnection(remote.id);
    const requests = [], receipts = [];
    const root = origin + "/api/v1/a2a/remotes/" + remote.id;
    await page.clock.install();
    await page.route(root + "/message:send",async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      const id = store.reserveDirectA2A(live,body,{subject:"fixture",display:"Operator"},false);
      receipts.push(id);
      if (requests.length === 1) return route.abort();
      const response = {message:{messageId:"reply",contextId:"answer",role:"ROLE_AGENT",parts:[{text:"Принято"}]}};
      const outboundTask = store.saveDirectA2AResult(live,id,response);
      await route.fulfill({json:{outboundTask,response}});
    });
    await page.goto(origin + "/#a2a");
    const open = page.getByRole("button",{name:"Invoke",exact:true});
    await open.click();
    const dialog = page.getByRole("dialog",{name:remote.name});
    const field = dialog.getByRole("textbox",{name:"Поручение"});
    const send = dialog.getByRole("button",{name:"Отправить"});
    const check = dialog.getByRole("button",{name:"Проверить запись"});
    await field.fill("Подготовить сводку");
    await send.click();
    await expect(dialog).toContainText("Исход неизвестен");
    expect(requests[0].expectedUpdatedAt).toBe(remote.updatedAt);
    await expect(dialog).toContainText(requests[0].message.messageId);
    await expect(send).toHaveCount(0);
    await expect(field).not.toBeEditable();
    const receipt = dialog.getByRole("link",{name:"Сверить вызов"});
    await expect(receipt).toHaveAttribute("href","#a2a?outbound="+receipts[0]);
    const updated = page.waitForResponse(r => r.url()===origin+"/api/v1/a2a" && r.status()===200);
    await page.clock.fastForward(11_000);
    await updated;
    await expect(dialog).toContainText("Сверьте результат");
    await check.click();
    await expect(dialog).toContainText("Исход неизвестен");
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await dialog.screenshot({path:info.outputPath("agent-recovery.png"),scale:"css"});
    await dialog.getByRole("button",{name:"Закрыть",exact:true}).click();
    await open.click();
    await expect(dialog).toContainText("Исход неизвестен");
    await expect(receipt).toHaveAttribute("href","#a2a?outbound="+receipts[0]);
    expect(requests).toHaveLength(1);
    await dialog.getByRole("button",{name:"Новое поручение"}).click();
    await expect(field).toHaveValue("");
    await expect(receipt).toHaveCount(0);
    await field.fill("Новое задание");
    await send.click();
    await expect(dialog.getByRole("textbox",{name:"Ответ агента"})).toHaveValue(/Принято/);
    expect(requests).toHaveLength(2);
    expect(requests[1].message.messageId).not.toBe(requests[0].message.messageId);
    await expect(receipt).toHaveAttribute("href","#a2a?outbound="+receipts[1]);
    await receipt.click();
    await expect(page.getByRole("region",{name:"Сверка вызова"})).toContainText(requests[1].message.messageId);
    expect(requests).toHaveLength(2);
  });
});

test("agent send hides mismatched replies and keeps only a confirmed local link", async ({page}) => {
  await withRemote(async ({store,remote,origin}) => {
    let sends=0, stale=true, target;
    const root = origin + "/api/v1/a2a/remotes/" + remote.id;
    await page.route(root+"/message:send", async route => {
      sends++;
      const body = route.request().postDataJSON();
      const id = store.reserveDirectA2A(store.getA2ARemoteConnection(remote.id),body,{subject:"fixture",display:"Operator"},false);
      target = store.getA2AOutboundTask(id);
      await route.fulfill({json:{outboundTask:{...target,clientMessageId:"wrong"},response:{text:"unrelated-private-body"}}});
    });
    await page.route(root+"/outbound-messages/*", async route => {
      expect(route.request().method()).toBe("GET");
      await route.fulfill({json:stale ? {...target,remoteId:"other"} : target});
    });
    await page.goto(origin+"/#a2a");
    await page.getByRole("button",{name:"Invoke",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:remote.name});
    await dialog.getByRole("textbox",{name:"Поручение"}).fill("Сводка");
    await dialog.getByRole("button",{name:"Отправить"}).click();
    await expect(dialog.getByRole("alert")).toContainText("Не удалось сверить");
    await expect(dialog.getByRole("link")).toHaveCount(0);
    await expect(dialog.getByRole("textbox",{name:"Ответ агента"})).toHaveCount(0);
    stale=false;
    await dialog.getByRole("button",{name:"Проверить запись"}).click();
    await expect(dialog.getByRole("link",{name:"Сверить вызов"})).toHaveAttribute("href","#a2a?outbound="+target.id);
    expect(sends).toBe(1);
  });
});

test("disabled agents keep a read-only entry to the last outbound message", async ({page},info) => {
  await withRemote(async ({store,remote,origin}) => {
    const root = origin + "/api/v1/a2a/remotes/" + remote.id;
    let sends = 0, id;
    await page.route(root+"/message:send", async route => {
      sends++;
      id = store.reserveDirectA2A(store.getA2ARemoteConnection(remote.id),route.request().postDataJSON(),
        {subject:"fixture",display:"Operator"},false);
      store.updateA2ARemote(remote.id,{enabled:false});
      await route.abort();
    });
    await page.goto(origin+"/#a2a");
    await page.getByRole("button",{name:"Invoke",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:remote.name});
    await dialog.getByRole("textbox",{name:"Поручение"}).fill("Проверить отчёт");
    await dialog.getByRole("button",{name:"Отправить"}).click();
    await expect(dialog).toContainText("Исход неизвестен");
    await expect(dialog).toContainText("Отправка недоступна");
    await dialog.getByRole("button",{name:"Закрыть",exact:true}).click();
    await page.getByRole("button",{name:"Сверить отправку",exact:true}).click();
    await expect(dialog).toContainText("Исход неизвестен");
    await expect(dialog.getByRole("link",{name:"Сверить вызов"})).toHaveAttribute("href","#a2a?outbound="+id);
    await expect(dialog.getByRole("button",{name:/Новое поручение|Отправить/})).toHaveCount(0);
    await dialog.getByRole("button",{name:"Проверить запись"}).click();
    await expect(dialog).toContainText("Исход неизвестен");
    await dialog.screenshot({path:info.outputPath("agent-readonly.png"),scale:"css"});
    expect(sends).toBe(1);
  });
});

test("a registration change before reservation asks to reopen without suggesting delivery", async ({page}) => {
  await withRemote(async ({store,remote,origin}) => {
    const root = origin + "/api/v1/a2a/remotes/" + remote.id;
    const calls = [];
    await page.route(root+"/**", async route => {
      const method = route.request().method();
      calls.push(method);
      if (method === "POST") store.updateA2ARemote(remote.id,{name:"Новый получатель"});
      await route.continue();
    });
    await page.goto(origin+"/#a2a");
    const open = page.getByRole("button",{name:"Invoke",exact:true});
    await open.click();
    const dialog = page.getByRole("dialog",{name:remote.name});
    const field = dialog.getByRole("textbox",{name:"Поручение"});
    await field.fill("Обзор");
    await dialog.getByRole("button",{name:"Отправить"}).click();
    await expect(dialog.getByRole("alert")).toContainText("Поручение не отправлено");
    await expect(field).toHaveValue("Обзор");
    await expect(dialog.getByRole("button",{name:/Новое поручение|Отправить|Проверить запись/})).toHaveCount(0);
    await dialog.getByRole("button",{name:"Закрыть",exact:true}).click();
    await expect(page.locator(".a2a-remote-list strong")).toContainText("Новый получатель");
    await open.click();
    await expect(page.getByRole("dialog",{name:"Новый получатель"}).getByRole("textbox",{name:"Поручение"})).toBeEditable();
    expect(calls).toEqual(["POST"]);
    expect(store.listRecentA2AOutboundTasks()).toEqual([]);
  });
});

test("a matching receipt does not attest a different task or message", async ({page}) => {
  await withRemote(async ({store,remote,origin}) => {
    const root = origin + "/api/v1/a2a/remotes/" + remote.id;
    const live = store.getA2ARemoteConnection(remote.id);
    const task = {id:"accepted",contextId:"context",status:{state:"TASK_STATE_SUBMITTED"}};
    const message = {messageId:"ok",contextId:"context",role:"ROLE_AGENT",parts:[{text:"wrong text"}]};
    const cases = [
      [{task},{}],
      [{task},{task:{...task,id:"wrong"}}],
      [{task},{task:{...task,status:{state:"TASK_STATE_COMPLETED"}}}],
      [{message},{message:{...message,contextId:"another"}}],
      [{message},{message,task}],
      [{task},{task}],
    ];
    let sends = 0, checks = 0, id;
    await page.route(root+"/message:send", async route => {
      const [saved,response] = cases[sends++];
      id = store.reserveDirectA2A(live,route.request().postDataJSON(),{subject:"fixture",display:"Operator"},false);
      const outboundTask = store.saveDirectA2AResult(live,id,saved);
      await route.fulfill({json:{outboundTask,response}});
    });
    await page.route(root+"/outbound-messages/*",async route => {
      checks++;
      await route.continue();
    });
    await page.goto(origin+"/#a2a");
    await page.getByRole("button",{name:"Invoke",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:remote.name});
    const answer = dialog.getByRole("textbox",{name:"Ответ агента"});
    for (let index = 0; index < cases.length; index++) {
      if (index) await dialog.getByRole("button",{name:"Новое поручение"}).click();
      await dialog.getByRole("textbox",{name:"Поручение"}).fill("Отчёт "+index);
      await dialog.getByRole("button",{name:"Отправить"}).click();
      const link = dialog.getByRole("link",{name:"Сверить вызов"});
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("href","#a2a?outbound="+id);
      if (index === cases.length-1) await expect(answer).toHaveValue(/accepted/);
      else await expect(answer).toHaveCount(0);
    }
    expect(sends).toBe(cases.length);
    expect(checks).toBe(cases.length-1);
  });
});
