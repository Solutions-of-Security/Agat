import { expect, test } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";

const button=(page,name)=>page.getByRole("button",{name,exact:true});
const task="Сверь итоги за март.";
const prior="Отдел продаж выполнил 28 заявок.";
const prompt="Проверь числа и напиши краткий ответ.";
const endpoint="https://provider.invalid/v1";

async function withStage(page,form,check,{parallel=false,large=false,implicit=false}={}) {
  await withRemote(async ({store,origin})=>{
    // Hold the server queue after a decision. The HTTP send is covered by
    // the coordinator tests. No real provider is needed by this browser.
    store.leaseServerModel=()=>null;
    const model=store.modelConnections.create("default",{name:"Редакция",provider:"openai-compatible",
      endpoint,model:"draft",apiKey:"synthetic-browser-token",inputMicros:1,outputMicros:2,budgetMicros:1000},"admin");
    const editor=store.createAgent({name:"Сверка внешней моделью",model:model.reference,role:"Редактор",systemPrompt:prompt});
    const publicModelContext=[model.reference+":1"];
    let runId;
    if (form) {
      const position={x:0,y:0};
      const fields=large ? Array.from({length:10},(_,i)=>({id:"answer"+i,label:"Поле "+i,type:"text",required:true}))
        : [{id:"total",label:"Итог сверки",type:"text",required:true}];
      const nodes=[{id:"start",type:"start",name:"Начало",position,config:{}},
        {id:"agent",type:"agent",name:"Сверка",position,config:{agentId:editor.id,approvalRequired:true,
          approvalForm:{title:"Проверка итогов",description:"Укажите итог",fields}}},
        {id:"end",type:"end",name:"Конец",position,config:{}}];
      if (parallel) {
        nodes.splice(1,0,{id:"fork",type:"parallel_fork",name:"Разделение",position,config:{}},
          {id:"other",type:"agent",name:"Сбор",position,config:{agentId:"collector"}});
        nodes.splice(4,0,{id:"join",type:"parallel_join",name:"Слияние",position,config:{forkId:"fork"}});
      }
      const links=parallel ? ["start fork","fork other","fork agent","other join","agent join","join end"]
        : ["start agent","agent end"];
      const edges=links.map((link,i)=>{
        const [source,target]=link.split(" ");
        return {id:"e"+i,source,target,branch:"default"};
      });
      const {id}=store.createProcess({name:"Проверка данных",graph:{nodes,edges}});
      store.publishProcess(id);
      runId=store.startProcess(id,{input:task,publicModelContext}).runId;
    } else {
      runId=store.createRun({name:"Сводка за март",input:task,agentIds:["collector",editor.id],
        publicModelContext,approvalRequired:false}).id;
      const node=store.registerNode({name:"Рабочая станция",platform:"test",models:["test-model"]});
      store.completeLease(node.id,store.leaseNext(node.id).leaseId,prior);
    }
    const approval=store.getOverview().approvals.find(item=>item.runId===runId);
    expect(approval?.modelReviewRequired).toBe(true);
    const path=origin+"/api/v1/approvals/"+approval.stageId;
    const decisions=[];
    await page.route(path,async route=>{
      decisions.push(route.request().postDataJSON());
      await route.continue();
    });
    const open=async()=>{
      await page.goto(origin+(form?"/#runs/"+runId:"/#approvals"));
      const scope=form ? page.getByRole("region",{name:"Запрос на решение"}) : page.locator("main#approvals");
      if (!form && !implicit) await scope.locator(".approval-queue__item").click();
      const preview=button(scope,"Проверить передачу");
      await expect(preview).toBeEnabled();
      return {scope,preview,send:button(scope,"Разрешить передачу"),
        details:scope.getByRole("region",{name:"Данные внешней передачи"})};
    };
    await check({open,store,runId,path,decisions,approval});
    expect(store.modelConnections.summary("default").calls).toHaveLength(0);
  });
}

for (const form of [false,true]) test("only a confirmed "+(form?"form in run detail":"stage in the inbox")+" can release the reviewed data",async ({page},info)=>{
  await withStage(page,form,async ({open,store,runId,path,decisions})=>{
    const {scope,preview,send,details}=await open();
    await expect(send).toHaveCount(0);
    if (form) {
      await preview.click();
      await expect(scope.getByRole("alert").filter({hasText:"Проверьте поля"})).toBeVisible();
      await scope.getByRole("textbox",{name:/Итог сверки/}).fill("Первая версия");
    }
    await preview.dblclick();
    await expect(details).toBeVisible();
    await expect(details).toContainText(endpoint);
    await expect(details).toContainText(prompt);
    await expect(details).toContainText(task);
    if (form) {
      const input=scope.getByRole("textbox",{name:/Итог сверки/});
      await expect(input).toBeDisabled();
      await expect(details).toContainText("Первая версия");
      await button(scope,"Изменить ответы").click();
      await expect(send).toHaveCount(0);
      await input.fill("Заявок 28");
      await preview.click();
      await expect(details).toContainText("Заявок 28");
      await expect(details).not.toContainText("Первая версия");
    } else await expect(details).toContainText(prior);
    await scope.locator(".approval-decision").evaluate(form=>form.requestSubmit());
    await expect(send).toBeEnabled();
    expect(decisions).toEqual([]);
    expect(store.getRun(runId).status).toBe("waiting_approval");
    expect(await details.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await details.scrollIntoViewIfNeeded();
    await page.screenshot({path:info.outputPath(form?"model-form.png":"model-review.png"),animations:"disabled",scale:"css"});
    const response=page.waitForResponse(r=>r.url()===path);
    await send.click();
    expect((await response).status()).toBe(204);
    expect(decisions).toEqual([{request:{decision:"approve",...(form?{formData:{total:"Заявок 28"}}:{})},
      modelReviewSha256:expect.stringMatching(/^[0-9a-f]{64}$/)}]);
    await expect(send).toHaveCount(0);
    expect(store.getOverview().approvals.find(item=>item.runId===runId)).toBeUndefined();
  });
});

test("altered review details never enable dispatch and rejection remains possible",async ({page})=>{
  await withStage(page,false,async({open,path,store,runId,decisions})=>{
    const changes=[{endpoint:"https://other.invalid"},{historyCount:9},{runId:"another"},{reviewSha256:"0".repeat(64)},
      {messages:[{role:"system",content:prompt},{role:"user",content:"Текст подменён"}]}];
    await page.route(path+"/model-review",async route=>{
      const response=await route.fetch();
      await route.fulfill({response,json:{...await response.json(),...changes.shift()}});
    });
    const {scope,preview,send,details}=await open();
    while(changes.length) {
      const before=changes.length;
      await preview.click();
      await expect.poll(()=>changes.length).toBe(before-1);
      await expect(scope.getByRole("alert")).toContainText("Не удалось сверить");
      await expect(send).toHaveCount(0);
      await expect(details).toHaveCount(0);
    }
    expect(decisions).toEqual([]);
    await button(scope,"Отклонить").click();
    await scope.getByRole("textbox",{name:/Причина отклонения/}).fill("Не передавать");
    await button(scope,"Подтвердить отклонение").click();
    await expect.poll(()=>store.getRun(runId).status).toBe("cancelled");
    expect(decisions).toEqual([{decision:"reject",reason:"Не передавать"}]);
  });
});

test("a delayed preview is discarded when changing projects",async ({page})=>{
  await withStage(page,false,async ({open,path,store,decisions})=>{
    store.createProject({id:"next",name:"Другой проект"});
    const ready=Promise.withResolvers(), release=Promise.withResolvers(), done=Promise.withResolvers();
    await page.route(path+"/model-review",async route=>{
      const response=await route.fetch();
      ready.resolve();
      await release.promise;
      try { await route.fulfill({response}); } catch { /* left the previous project */ }
      finally { done.resolve(); }
    });
    const {preview,send,details}=await open();
    await preview.click();
    await ready.promise;
    try {
      await page.getByLabel("Активный проект").selectOption("next",{force:true});
      await expect(preview).toHaveCount(0);
    } finally { release.resolve(); }
    await done.promise;
    await expect(details).toHaveCount(0);
    await expect(send).toHaveCount(0);
    expect(decisions).toEqual([]);
  });
});

for (const lost of [false,true]) test("receipt after the event keeps the selected decision, lost="+lost,async ({page})=>{
  await page.setViewportSize({width:1440,height:900});
  await withStage(page,false,async ({open,path,store,approval})=>{
    const gate=Promise.withResolvers();
    await page.route(path,async route=>{
      const response=await route.fetch();
      store.recordPlatformEvent("test.overview","Обновление",{projectId:"default"});
      await gate.promise;
      if (lost) await route.abort();
      else await route.fulfill({response});
    });
    const {scope,preview,send}=await open();
    await preview.click();
    const receipt=scope.locator(".approval-resolution--approved");
    const failed=lost ? page.waitForEvent("requestfailed",{predicate:r=>r.url()===path}) : null;
    try {
      await send.press("Enter");
      await expect(receipt).toHaveAttribute("data-resolution","stage:"+approval.stageId,{timeout:7000});
    } finally { gate.resolve(); }
    if (failed) {
      await failed;
      await expect(scope.locator(".approval-queue__item.is-selected")).toHaveAttribute("data-approval-id","stage:"+approval.stageId);
      await expect(receipt).toBeVisible();
    } else await expect(receipt).toBeFocused();
    await expect(page.locator(".connection-toast")).toHaveCount(0);
  },{implicit:true});
});

test("a parallel result invalidates the preview and keeps the edited answer",async ({page})=>{
  await withStage(page,true,async ({open,store,decisions})=>{
    const {scope,preview,send,details}=await open();
    const input=scope.getByRole("textbox",{name:/Итог сверки/});
    await input.fill("Проверено");
    await preview.click();
    await expect(details).toContainText("Без предыдущих результатов");
    const node=store.registerNode({name:"Локальный сбор",platform:"test",models:["test-model"]});
    store.completeLease(node.id,store.leaseNext(node.id).leaseId,prior);
    store.recordPlatformEvent("test.overview","Обновление",{projectId:"default"});
    await expect(preview).toBeEnabled({timeout:6500});
    await expect(send).toHaveCount(0);
    await expect(input).toHaveValue("Проверено");
    await preview.click();
    await expect(details).toContainText(prior);
    expect(decisions).toEqual([]);
  },{parallel:true});
});

test("oversized answers are explained before sending a preview",async ({page})=>{
  await withStage(page,true,async ({open,path,decisions})=>{
    const {scope,preview,send}=await open();
    let requests=0;
    page.on("request",r=>{if (r.url()===path+"/model-review") requests++;});
    for (let i=0;i<10;i++) await scope.getByRole("textbox",{name:"Поле "+i}).fill("я".repeat(10000));
    await preview.click();
    await expect(scope.getByRole("alert")).toContainText("Сократите ответы");
    await expect(send).toHaveCount(0);
    expect(requests).toBe(0);
    expect(decisions).toEqual([]);
  },{large:true});
});

test("a late decision error stays out of the next project",async ({page})=>{
  await page.setViewportSize({width:1440,height:900});
  await withStage(page,false,async ({open,path,store})=>{
    store.createProject({id:"next",name:"Другой проект"});
    const other=store.createAgent({name:"Другой",role:"Сбор",model:"test-model",systemPrompt:"Собери число."},"next");
    store.createRun({name:"Второй",input:"Соберите итог",agentIds:[other.id],approvalRequired:true},"next");
    const ready=Promise.withResolvers(), release=Promise.withResolvers();
    await page.route(path,async route=>{
      ready.resolve();
      await release.promise;
      await route.fulfill({status:409,json:{error:"Решение уже принято в первом проекте"}});
    });
    const {preview,send,details}=await open();
    await preview.click();
    const receipt=page.waitForResponse(r=>r.url()===path);
    await send.click();
    await ready.promise;
    try {
      await page.getByLabel("Активный проект").selectOption("next",{force:true});
      await expect(details).toHaveCount(0);
      await expect(button(page,"Разрешить продолжение")).toBeEnabled();
    } finally { release.resolve(); }
    await (await receipt).finished();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    await expect(page.locator(".connection-toast")).toHaveCount(0);
    await expect(page.getByText(/Решение уже принято в первом проекте/)).toHaveCount(0);
  },{implicit:true});
});

test("a different run does not inherit a late error from the previous decision",async ({page})=>{
  await withStage(page,true,async ({open,path,store})=>{
    const next=store.createRun({name:"Другое задание",input:"Другая задача",agentIds:["collector"],approvalRequired:true});
    const ready=Promise.withResolvers(), release=Promise.withResolvers();
    await page.route(path,async route=>{
      ready.resolve();
      await release.promise;
      await route.fulfill({status:409,json:{error:"Предыдущий запрос недоступен"}});
    });
    const {scope,preview,send}=await open();
    await scope.getByRole("textbox",{name:/Итог сверки/}).fill("Готово");
    await preview.click();
    await send.click();
    await ready.promise;
    const action=button(scope,"Разрешить продолжение");
    try {
      await page.goto(new URL("/#runs/"+next.id,path).href);
      await expect(page.getByRole("heading",{name:"Другое задание",exact:true})).toBeVisible();
      await expect(scope.getByRole("textbox",{name:/Комментарий к решению/})).toBeVisible();
    } finally { release.resolve(); }
    await expect(action).toBeEnabled();
    await expect(page.locator(".connection-toast")).toHaveCount(0);
    await expect(scope.getByRole("alert")).toHaveCount(0);
  });
});
