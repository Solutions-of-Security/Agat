import { expect, test } from "@playwright/test";
import http from "node:http";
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
  let base, store, server;
  const peer = http.createServer(async (req,res) => {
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
    await expect(receipt.getByRole("link")).toHaveAttribute("href","#runs/"+id);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await panel.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
    await panel.screenshot({path:info.outputPath(statusOnly?"a2a-unknown.png":"a2a-draft.png"),scale:"css"});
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
