import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { withRemote } from "./remote-fixture.mjs";

const open = async (page,origin,name) => {
  await page.goto(origin+"/#models");
  await page.getByRole("button",{name:"Все подключения",exact:true}).click();
  const box = page.getByRole("dialog",{name:"Все подключения"});
  await box.getByRole("list",{name:"Подключения"}).getByRole("button",{name}).click();
  return box;
};
const tab = (box,name) => box.getByRole("button",{name,exact:true}).click();
const localRun = store => store.createRun({name:"Заявка",input:"fixture",agentIds:["collector"]}).id;
const calls = box => box.getByRole("region",{name:"История вызовов"});

test("model assignments and calls retain the revision, cursor and only live project run links", async ({page},info) => {
  await withRemote(async ({store,origin}) => {
    const model=store.modelConnections.create("default",{provider:"openai-compatible",name:"Обзор недели",
      endpoint:"https://provider.invalid/v1",model:"brief",apiKey:"test-only-key",inputMicros:2,outputMicros:1,budgetMicros:4000},"admin");
    const agent = store.createAgent({name:"Составитель",role:"Отчёт",systemPrompt:"private instructions",model:model.reference});
    const run=localRun(store);
    store.createProject({id:"other",name:"Иной проект"});
    const other=store.createRun({name:"Другая заявка",input:"fixture",agentIds:["collector"]},"other").id;
    const insert=store.db.prepare(`INSERT INTO model_calls(id,project_id,connection_id,revision,run_id,stage_id,
      context_sha256,status,charged_micros,details_json,created_at)
      VALUES (?,'default',?,1,?,?,'digest',?,0,'{"unused":"private note"}','2026-01-01T00:00:00.000Z')`);
    const key=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
    for(let i=1;i<=32;i++) insert.run(key(i),model.id,i===1?other:run,key(i),i===1?"failed_unknown":"settled");
    store.modelConnections.update("default",model.id,{revision:1,enabled:false},"admin");
    const box=await open(page,origin,model.name);
    await tab(box,"Назначения");
    const assigned=box.getByRole("region",{name:"Назначенные агенты"});
    await expect(assigned).toContainText(agent.id);
    await expect(assigned).toContainText(agent.name);
    await expect(assigned).not.toContainText(/private|test-only-key/);
    await tab(box,"История");
    const log=calls(box);
    await expect(log.getByRole("listitem")).toHaveCount(30);
    await expect(log.getByRole("listitem").first()).toContainText(key(32));
    await tab(log,"Далее");
    await expect(log.getByRole("listitem")).toHaveCount(2);
    await expect(log).toContainText("Версия 1");
    await expect(log).toContainText(key(1));
    await expect(log).toContainText("Запуск недоступен");
    await expect(log).not.toContainText(other);
    await expect(log).not.toContainText(/private|test-only-key/);
    await expect(log.getByRole("link")).toHaveCount(1);
    await expect(log.getByRole("link")).toHaveAttribute("href","#runs/"+run);
    await tab(log,"Назад");
    await expect(log.getByRole("listitem")).toHaveCount(30);
    await tab(log,"Далее");
    await expect(log.getByRole("listitem")).toHaveCount(2);
    const panel=box.getByRole("region",{name:model.name});
    await panel.evaluate(el=>{el.scrollTop=0;});
    expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await box.locator(".eval-modal__surface").screenshot({path:info.outputPath("usage-history.png"),scale:"css"});
    await log.getByRole("link").click();
    await expect(box).toHaveCount(0);
    await expect(page).toHaveURL(origin+"/#runs/"+run);
  });
});

test("a disabled remote keeps its model binding and the local receipt for an unconfirmed send", async ({page}) => {
  await withRemote(async ({store,origin,remote,endpoint}) => {
    const binding=store.modelConnections.create("default",{provider:"a2a",name:"Проверка отклонений",model:remote.id,
      endpoint,upstream:"a".repeat(64),priceMicros:2,budgetMicros:200},"owner");
    store.modelConnections.update("default",binding.id,{revision:1,enabled:false},"owner");
    const messageId=randomUUID();
    const id=store.reserveDirectA2A(store.getA2ARemoteConnection(remote.id),
      {message:{messageId,role:"ROLE_USER",parts:[{text:"private body"}]}},{subject:"test",display:"Test"},false);
    store.updateA2ARemote(remote.id,{enabled:false});
    const box=await open(page,origin,remote.name);
    await tab(box,"Назначения");
    const bindings=box.getByRole("region",{name:"Подключения моделей"});
    await expect(bindings).toContainText(binding.id);
    await expect(bindings).toContainText("Отключено · Версия 2");
    await tab(box,"История");
    const log=calls(box);
    await expect(log).toContainText("Исход неизвестен");
    await expect(log).not.toContainText("private body");
    const link=log.getByRole("link",{name:"Сверить вызов "+id});
    await expect(link).toHaveAttribute("href","#a2a?outbound="+id);
    await link.click();
    await expect(page.getByRole("region",{name:"Сверка вызова"})).toContainText(messageId);
  });
});

test("a tool registration explains project policy and links the recorded call even with MCP off", async ({page}) => {
  await withRemote(async ({store,origin}) => {
    const server=store.createMcpServer({name:"Реестр отчётов",namespace:"reports",endpoint:"https://tools.invalid"});
    const id=randomUUID(), run=localRun(store), now=new Date().toISOString();
    store.db.prepare(`INSERT INTO mcp_tool_calls(id, project_id, run_id, stage_id, lease_id, node_id, client_call_id,
      server_id, server_name, tool_name, public_name, risk, policy, status, arguments_blob, expires_at, created_at, updated_at)
      VALUES (?, 'default', ?, 'stage', 'lease', 'node', 'client', ?, 'tools', 'private', 'private', 'low',
        'approval', 'rejected', 'private-body', ?, ?, ?)`).run(id,run,server.id,now,now,now);
    const box=await open(page,origin,server.name);
    await tab(box,"Назначения");
    await expect(box).toContainText("Доступ к инструментам регулирует политика проекта.");
    await tab(box,"История");
    await expect(calls(box)).toContainText(id);
    await expect(calls(box)).toContainText("Отклонён");
    await expect(calls(box)).not.toContainText("private");
    await expect(calls(box).getByRole("link")).toHaveAttribute("href","#runs/"+run);
  });
});

test("late, mismatched and partial usage responses cannot populate another tab or connection", async ({page}) => {
  await withRemote(async ({origin,remote}) => {
    const root="/api/v1/connections/a2a/"+remote.id+"/usage";
    const history=root+"?section=history";
    const bad={kind:"a2a",id:randomUUID(),createdAt:new Date().toISOString(),status:"TASK_STATE_COMPLETED"};
    let release, started, finished, attempt=0;
    const pending=new Promise(resolve=>{release=resolve;});
    const waiting=new Promise(resolve=>{started=resolve;});
    const ended=new Promise(resolve=>{finished=resolve;});
    await page.route(origin+history,async route=>{
      const req=++attempt;
      const headers={"content-location":history};
      const json={items:[bad],next:null};
      if (req===1) {
        started();
        await pending;
        try { await route.fulfill({headers,json}); } catch { /* cancelled read */ }
        finally { finished(); }
      } else if (req===2) await route.fulfill({headers:{"content-location":history.replace(remote.id,randomUUID())},json});
      else if (req===3) await route.fulfill({headers,status:206,json});
      else if (req===4) await route.fulfill({headers,json:{...json,items:[bad,bad]}});
      else if (req===5) await route.fulfill({headers,json:{...json,items:[{...bad,kind:"mcp",runId:randomUUID()}]}});
      else if (req===6) await route.continue();
      else await route.fulfill({status:403,body:"null",contentType:"application/json"});
    });
    const box=await open(page,origin,remote.name);
    await tab(box,"История");
    await waiting;
    await tab(box,"Назначения");
    await expect(box).toContainText("нет подключений моделей");
    release();
    await ended;
    await expect(box).not.toContainText(bad.id);
    await tab(box,"История");
    for(let i=2;i<=5;i++) {
      await expect(calls(box).getByRole("alert")).toContainText("Не удалось проверить");
      await expect(box).not.toContainText(bad.id);
      await expect(calls(box).getByRole("link")).toHaveCount(0);
      await tab(calls(box),"Повторить");
    }
    await expect(calls(box)).toContainText("Вызовов пока нет");
    await tab(calls(box),"Обновить раздел");
    await expect(box.getByRole("alert")).toContainText("права администратора");
    await expect(box).not.toContainText(bad.id);
    await expect(box).not.toContainText(remote.name);
    await expect(box.getByRole("listitem")).toHaveCount(0);
    expect(attempt).toBe(7);
  });
});

test("a broken continuation or an old server cannot replace the current connection history", async ({page}) => {
  await withRemote(async ({origin,remote}) => {
    const base="/api/v1/connections/a2a/"+remote.id+"/usage?section=history";
    const row=n=>({id:"00000000-0000-4000-8000-"+String(n).padStart(12,"0"),kind:"a2a",
      status:"TASK_STATE_COMPLETED",createdAt:"2026-12-06T00:00:00.000Z"});
    const first=Array.from({length:30},(_,i)=>row(32-i));
    const next=first.at(-1).id;
    let attempt=0;
    await page.route(origin+base+"**",async route=>{
      const path=route.request().url().slice(origin.length);
      const headers={"content-location":path};
      if (path===base) return route.fulfill({headers,json:{items:first,next}});
      expect(path).toBe(base+"&after="+next);
      switch (++attempt) {
        case 1: return route.fulfill({headers,json:{items:[{...row(25),createdAt:"2025-01-01T00:00:00.000Z"}],next:null}});
        case 2: return route.fulfill({headers,json:{items:[row(1),row(2)],next:null}});
        case 3: return route.fulfill({json:{items:[row(1)],next:null}});
        case 4: return route.fulfill({status:400,json:{error:"unknown cursor"}});
        default: return route.fulfill({headers,json:{items:[row(2),row(1)],next:null}});
      }
    });
    const box=await open(page,origin,remote.name);
    await tab(box,"История");
    const log=calls(box);
    for (let i=1;i<=4;i++) {
      await expect(log.getByRole("listitem")).toHaveCount(30);
      await tab(log,"Далее");
      await expect(log.getByRole("heading")).toBeFocused();
      await expect(log.getByRole("alert")).toContainText(i===4?"Вернитесь к первой странице":"Не удалось проверить");
      await expect(log.getByRole("link")).toHaveCount(0);
      await tab(log,"К первой странице");
    }
    await tab(log,"Далее");
    await expect(log.getByRole("listitem")).toHaveCount(2);
    await expect(log.getByRole("listitem").first()).toContainText(row(2).id);
    expect(attempt).toBe(5);
  });
});
