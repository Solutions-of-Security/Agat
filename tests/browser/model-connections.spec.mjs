import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";

test("project admin adds a provider, verifies the catalog and runs an agent without a model worker",async ({page,request},testInfo)=>{
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("console",m=>{if(m.type()==="error")errors.push(m.text());});
  await page.goto("/#models");
  await expect(page).toHaveTitle(/АГАТ|Agat/i);
  const region=page.getByRole("region",{name:"Подключения проекта"});
  const name="Ollama "+testInfo.project.name;
  await region.getByRole("button",{name:"Добавить подключение"}).click();
  const form=region.getByRole("form",{name:"Новое подключение"});
  await form.getByLabel("Провайдер").selectOption("openrouter");
  await expect(form).toContainText("AGAT_MODEL_ENDPOINTS");
  await form.getByLabel("Провайдер").selectOption("a2a");
  await expect(form.getByLabel("Окно контекста, токенов")).toHaveCount(0);
  await form.getByLabel("Провайдер").selectOption("ollama");
  await form.getByLabel("Название подключения").fill(name);
  await form.getByLabel("Идентификатор модели").fill("smoke-server-model");
  const windowSize=form.getByLabel("Окно контекста, токенов");
  const limit=form.getByLabel("Лимит токенов ответа");
  await expect(windowSize).toHaveValue("16384");
  await expect(limit).toHaveValue("1024");
  await windowSize.fill("8192");
  await limit.fill("8192");
  await expect(limit).toHaveAttribute("aria-invalid","true");
  await form.getByRole("button",{name:"Сохранить подключение"}).click();
  await expect(form).toContainText("Лимит ответа должен быть меньше окна контекста");
  expect(await form.evaluate(form=>form.checkValidity())).toBe(false);
  await limit.fill("2048");
  await expect(form).toContainText(/останется 6\s144 токенов/);
  await form.getByRole("button",{name:"Сохранить подключение"}).click();
  const row=region.locator(".connection-row").filter({has:page.getByText(name,{exact:true})});
  await expect(row).toContainText(/Окно 8\s192 · лимит ответа 2\s048 токенов/);
  await row.getByRole("button",{name:"Проверить"}).click();
  await expect(region).toContainText("Модель найдена в каталоге");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await page.screenshot({path:testInfo.outputPath("model-connections.png")});
  const model=(await (await request.get("/api/v1/overview")).json()).modelConnections.find(c=>c.name===name);
  await page.goto("/#agents");
  await page.getByRole("button",{name:"Новый агент",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Новый агент"});
  const agentName="Серверный ответ "+testInfo.project.name;
  await dialog.getByLabel("Имя агента",{exact:true}).fill(agentName);
  await dialog.getByLabel("Роль",{exact:true}).fill("Редактор");
  await dialog.getByLabel("Инструкция агента",{exact:true}).fill("Составь краткий ответ");
  await dialog.getByLabel("Подключение модели").selectOption(model.reference);
  await dialog.getByRole("button",{name:"Создать агента",exact:true}).click();
  await page.getByRole("button",{name:"Запустить агента "+agentName,exact:true}).click();
  const run=page.getByRole("dialog",{name:"Новый запуск"});
  await run.getByLabel("Название запуска",{exact:true}).fill(agentName);
  await run.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill("Сколько будет дважды два?");
  await expect(run.getByLabel("Название запуска",{exact:true})).toHaveValue(agentName);
  await expect(run.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения")).toHaveValue("Сколько будет дважды два?");
  await run.getByRole("button",{name:"Далее: цепочка"}).click();
  await run.getByRole("button",{name:"Далее: проверка"}).click();
  await run.locator("summary").filter({hasText:"Расширенные настройки"}).click();
  await run.getByLabel("Подтверждать финальный этап").uncheck();
  const created=page.waitForResponse(r=>r.url().endsWith("/api/v1/runs") && r.request().method()==="POST");
  await run.getByRole("button",{name:"Запустить",exact:true}).click();
  const result=await created;
  expect(result.ok(),await result.text()).toBe(true);
  const {id}=await result.json();
  await expect.poll(async()=>JSON.stringify(await (await request.get("/api/v1/runs/"+id)).json())).toContain("server-model-answer");
  await page.goto("/#models");
  const history=region.locator(".connection-history");
  await history.locator("summary").click();
  const receipt=history.locator(".connection-call").filter({has:page.locator('a[href="#runs/'+id+'"]')});
  await expect(receipt).toContainText(name+" · версия 1");
  await expect(receipt).toContainText("Вход 59 · ответ 17");
  await expect(receipt).toContainText(/Окно 8\s192 · лимит ответа 2\s048/);
  await expect(receipt).toContainText("Локальный вызов");
  await expect(history).not.toContainText("server-model-answer");
  await history.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
  await history.screenshot({path:testInfo.outputPath("model-usage.png"), scale:"css"});
  await receipt.getByRole("link",{name:"К запуску"}).click();
  await expect(page).toHaveURL(new RegExp("#runs/"+id+"$"));
  await expect(page.getByText("server-model-answer",{exact:false}).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("changing the recipient revision during submit does not transfer consent", async ({page, request}, testInfo) => {
  const name = "Внешний редактор " + testInfo.project.name;
  const response = await request.post("/api/v1/model-connections", { data: {
    name, provider:"openai-compatible", model:"draft", endpoint:"https://provider.invalid/v1",
    apiKey:"synthetic-browser-token", inputMicros:1, outputMicros:2, budgetMicros:1000
  } });
  expect(response.ok(), await response.text()).toBe(true);
  const model = await response.json();
  const agent = await request.post("/api/v1/agents", { data: {
    name, model:model.reference, role:"Редактор", systemPrompt:"Ответь кратко"
  } });
  expect(agent.ok(), await agent.text()).toBe(true);
  await page.goto("/#agents");
  await page.getByRole("button",{name:"Запустить агента "+name,exact:true}).click();
  const run = page.getByRole("dialog",{name:"Новый запуск"});
  await run.getByLabel("Название запуска",{exact:true}).fill(name);
  await run.getByPlaceholder("Опишите ожидаемый результат, источники данных и ограничения").fill("Публичный текст");
  await run.getByRole("button",{name:"Далее: цепочка"}).click();
  await run.getByRole("button",{name:"Далее: проверка"}).click();
  const launch = run.getByRole("button",{name:"Запустить",exact:true});
  await expect(launch).toBeDisabled();
  await expect(run).toContainText("provider.invalid");
  await run.getByRole("button",{name:"Проверить передачу", exact:true}).click();
  await run.getByLabel("Разрешаю передачу публичного контекста").check();
  await expect(launch).toBeEnabled();
  await page.route("**/api/v1/runs", async route => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON().request.publicModelContext).toEqual([model.reference + ":1"]);
      const change = await request.patch("/api/v1/model-connections/"+model.id, { data:{revision:1, budgetMicros:2000} });
      expect(change.ok()).toBe(true);
    }
    await route.continue();
  });
  const submitted = page.waitForResponse(r => r.url().endsWith("/api/v1/runs") && r.request().method()==="POST");
  await launch.click();
  const result = await submitted;
  expect(result.ok()).toBe(false);
  expect(await result.text()).toContain("получателей");
  await expect(run).toBeVisible();
});

test("two editors keep their drafts bound to the original model revision", async ({page, context, request}, info) => {
  const path = "/api/v1/model-connections";
  const name = "Сводка " + info.project.name + "д".repeat(43);
  const response = await request.post(path, { data: {
    name, provider:"openai-compatible", model:"m".repeat(115), endpoint:"https://provider.invalid/v1",
    apiKey:"synthetic-operator-key", inputMicros:1, outputMicros:2, budgetMicros:10000
  } });
  expect(response.ok(), await response.text()).toBe(true);
  const model = await response.json();
  const workerModel = "long-" + "w".repeat(74) + info.project.name;
  const worker = await request.post("/api/v1/agents", { data: {
    name:"Локальный " + info.project.name, model:workerModel, role:"Редактор", systemPrompt:"Ответь кратко"
  } });
  expect(worker.ok(), await worker.text()).toBe(true);
  const other = await context.newPage();
  const region = page.getByRole("region",{name:"Подключения проекта"});
  const rowFor = p => p.locator(".connection-row").filter({has:p.getByText(name,{exact:true})});
  const row = rowFor(page);
  const edit = row.getByRole("form",{name:"Лимиты модели "+name});
  const answer = edit.getByLabel("Лимит токенов ответа");
  for (const p of [page, other]) {
    await p.goto("/#models");
    await rowFor(p).getByRole("button",{name:"Настроить лимиты"}).click();
  }
  await answer.fill("3000");
  await rowFor(other).getByLabel("Окно контекста, токенов").fill("65536");
  await rowFor(other).getByRole("button",{name:"Сохранить параметры"}).click();
  await expect(rowFor(other)).toContainText("версия 2");
  await other.close();
  if (info.project.name === "mobile-chromium") {
    await page.route("**"+path, route=>route.fulfill({status:503, json:{error:"unavailable"}}), {times:1});
  }
  const conflict = page.waitForResponse(r => r.url().endsWith(path+"/"+model.id) && r.request().method()==="PATCH");
  await edit.getByRole("button",{name:"Сохранить параметры"}).click();
  const stale = await conflict;
  expect(stale.status()).toBe(409);
  expect(await stale.text()).toContain("MODEL_REVISION_CONFLICT");
  if (info.project.name === "mobile-chromium") {
    await expect(region.getByRole("alert")).toContainText("Не удалось получить текущую версию");
    await expect(edit.getByRole("button",{name:"Сохранить параметры"})).toBeDisabled();
    await expect(answer).toHaveValue("3000");
    await region.getByRole("button",{name:"Повторить загрузку"}).click();
  }
  await expect(edit.getByRole("alert")).toContainText("Сейчас действует версия 2");
  await expect(answer).toHaveValue("3000");
  await expect(edit.getByRole("button",{name:"Сохранить параметры"})).toHaveCount(0);
  const inventory = page.getByRole("region",{name:"Инвентарь моделей"});
  await expect(inventory).toContainText(workerModel);
  await expect(inventory).not.toContainText("connection:");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth<=innerWidth+1 ? [] :
    [...document.querySelectorAll("body *")].filter(e=>e.getBoundingClientRect().right>innerWidth+1)
      .map(e=>[e.tagName,e.className,e.getBoundingClientRect().right]).slice(0,20));
  expect(overflow).toEqual([]);
  await row.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
  await row.screenshot({path:info.outputPath("model-limits.png"), scale:"css"});
  await edit.getByRole("button",{name:"Загрузить версию 2"}).click();
  await expect(answer).toHaveValue("1024");
  await expect(edit.getByLabel("Окно контекста, токенов")).toHaveValue("65536");
  await answer.fill("3000");
  await edit.getByRole("button",{name:"Сохранить параметры"}).click();
  await expect(row).toContainText(/версия 3.*Окно 65\s536 · лимит ответа 3\s000/);
  await row.getByRole("button",{name:"Сменить ключ"}).click();
  const key = row.getByLabel("Новый ключ API");
  await key.fill("discard-me-on-reload");
  const change = await request.patch(path+"/"+model.id, { data:{revision:3, enabled:false} });
  expect(change.ok()).toBe(true);
  await region.locator(".connection-history summary").click();
  const refresh = region.getByRole("button",{name:"Обновить журнал"});
  await refresh.click();
  await expect(row.getByRole("alert")).toContainText("Сейчас действует версия 4");
  await expect(key).toHaveValue("discard-me-on-reload");
  await row.getByRole("button",{name:"Загрузить версию 4"}).click();
  await expect(key).toHaveValue("");
  await page.route("**"+path, route=>route.fulfill({status:503, json:{error:"temporary"}}), {times:1});
  await refresh.click();
  await expect(region.getByRole("alert")).toContainText("Не удалось получить свежие данные");
  await expect(region).not.toContainText("Журнал вызовов обновлён");
  await refresh.click();
  await expect(region.getByRole("status")).toContainText("Журнал вызовов обновлён");
  const stored = await (await request.get(path)).json();
  expect(stored.connections.find(c=>c.id===model.id)).toMatchObject({revision:4, maxTokens:3000, contextWindow:65536, enabled:false});
  expect(JSON.stringify(stored)).not.toMatch(/synthetic-operator-key|discard-me-on-reload/);
});

test("truncated generation shows a failed receipt without returning partial text", async ({page,request},info) => {
  const path = "/api/v1/model-connections";
  const name = "Ограниченный ответ "+info.project.name;
  const registry = await (await request.get(path)).json();
  const endpoint = registry.endpoints.find(url=>new URL(url).hostname==="127.0.0.1");
  const response = await request.post(path, { data: {
    name, provider:"ollama", model:"smoke-server-model", endpoint, maxTokens:1
  } });
  expect(response.ok(), await response.text()).toBe(true);
  const model = await response.json();
  const agent = await request.post("/api/v1/agents", { data:{
    name, model:model.reference, role:"Редактор", systemPrompt:"Ответь кратко"
  } });
  expect(agent.ok(), await agent.text()).toBe(true);
  const run = await request.post("/api/v1/runs", { data:{
    name, input:"Сверь число 8", agentIds:[(await agent.json()).id], approvalRequired:false
  } });
  expect(run.ok(), await run.text()).toBe(true);
  const {id} = await run.json();
  await expect.poll(async()=> (await (await request.get(path)).json()).calls
    .find(call=>call.run_id===id)?.details.contextLimit).toBe("model_output");
  await page.goto("/#models");
  const history = page.locator(".connection-history");
  await history.locator("summary").click();
  const receipt = history.locator(".connection-call").filter({has:page.locator('a[href="#runs/'+id+'"]')});
  await expect(receipt).toContainText("Исчерпан лимит ответа");
  await expect(receipt).toContainText("Вход 59 · ответ 1");
  await expect(receipt.locator(".connection-call__receipt")).toHaveCount(0);
  await expect(receipt).toContainText("Ошибка");
  await expect(receipt).not.toContainText("резерв");
  await expect(history).not.toContainText(/unfinished-smoke-answer|Сверь число/);
  expect(await (await request.get("/api/v1/runs/"+id)).text()).not.toContain("unfinished-smoke-answer");
  await receipt.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));
  await receipt.screenshot({path:info.outputPath("model-stop.png"),scale:"css"});

  // Some compatible APIs only return total_tokens, including zero. Keep the real run link.
  const current = await (await request.get(path)).json();
  const call = current.calls.find(call=>call.run_id===id);
  delete call.details.inputTokens;
  delete call.details.outputTokens;
  call.details.totalTokens = info.project.name === "chromium" ? 60 : 0;
  await page.route("**"+path, route=>route.fulfill({json:current}), {times:1});
  await history.getByRole("button",{name:"Обновить журнал"}).click();
  await expect(receipt).toContainText("Всего "+call.details.totalTokens+" токенов");
  await expect(receipt).not.toContainText("Нет данных о токенах");
});

test("refresh does not change the selected external agent or move the draft to a different project", async ({page,request},info) => {
  const path = "/api/v1/model-connections";
  const project = "models-"+info.project.name;
  const fresh = await request.post("/api/v1/projects",{data:{id:project,name:"Новый проект "+info.project.name}});
  expect(fresh.ok(),await fresh.text()).toBe(true);
  const first = {id:"first",name:"Первый",skill:"Обзор",skillId:"draft",tenant:null,endpoint:"https://first.invalid/v1",cardSha256:"a".repeat(64)};
  const second = {id:"second",name:"Второй",skill:"Отчёт",skillId:"report",tenant:null,endpoint:"https://second.invalid/v1",cardSha256:"b".repeat(64)};
  const registry = await (await request.get(path)).json();
  registry.remotes=[first,second];
  registry.calls=["unknown","failed_unknown","failed_settled","blocked"].map((status,i)=>({
    status, id:"event-"+i, connection_id:"archived", run_id:"run-"+i, revision:2, charged_micros:i===3?0:123456,
    created_at:"2026-12-16T12:00:00.000Z",details:{model:"Внешняя модель"}
  }));
  const writes = [];
  await page.route("**"+path, async route=>{
    if(route.request().method()!=="GET") {
      writes.push(route.request().method());
      return route.fulfill({status:400,json:{error:"Unexpected submission"}});
    }
    if(route.request().headers()["x-agat-project-id"]===project) return route.continue();
    return route.fulfill({json:registry});
  });
  await page.goto("/#models");
  const region = page.getByRole("region",{name:"Подключения проекта"});
  await region.getByRole("button",{name:"Добавить подключение"}).click();
  const form = region.getByRole("form",{name:"Новое подключение"});
  await form.getByLabel("Провайдер").selectOption("a2a");
  const target = form.getByLabel("Внешний агент и навык");
  await expect(target).toHaveValue("");
  await target.selectOption({index:1});
  await form.getByLabel("Название подключения").fill("Сводка");
  await form.getByLabel("Цена черновика").fill("0.15");
  await form.getByLabel("Лимит подключения").fill("5");
  const save = form.getByRole("button",{name:"Сохранить подключение"});
  await expect(save).toBeEnabled();
  const history = region.locator(".connection-history");
  await history.locator("summary").click();
  const receipts = history.locator(".connection-call");
  await expect(receipts.nth(0)).toContainText(/Стоимость неизвестна.*Резерв 0,123456/);
  await expect(receipts.nth(1)).toContainText(/Ошибка, стоимость неизвестна.*Резерв 0,123456/);
  await expect(receipts.nth(2)).toContainText(/Ошибка, расход учтён.*0,123456/);
  await expect(receipts.nth(2)).not.toContainText("Резерв");
  await expect(receipts.nth(3)).toContainText("Отправка отменена");
  const refresh = history.getByRole("button",{name:"Обновить журнал"});
  registry.remotes=[second,first];
  await refresh.click();
  await expect(target.locator("option").nth(1)).toContainText("Второй");
  await expect(target.locator("option:checked")).toContainText("Первый");
  registry.remotes=[second,{...first,cardSha256:"c".repeat(64)}];
  await refresh.click();
  await expect(target).toHaveValue("");
  await expect(form.getByRole("alert")).toContainText("Получатель изменился");
  await expect(save).toBeDisabled();
  await target.selectOption({index:2});
  await expect(save).toBeEnabled();
  registry.remotes=[second];
  await refresh.click();
  await expect(target).toHaveValue("");
  await expect(save).toBeDisabled();
  await expect(form.getByLabel("Цена черновика")).toHaveValue("0.15");
  registry.remotes=[second,{...first,cardSha256:"c".repeat(64)}];
  await refresh.click();
  await expect(target.locator("option")).toHaveCount(3);
  await expect(target).toHaveValue("");
  await expect(save).toBeDisabled();
  await form.getByLabel("Провайдер").selectOption("openai-compatible");
  const url = form.getByLabel("Разрешённый адрес");
  const cloud = "https://provider.invalid/v1";
  const local = registry.endpoints.find(s=>s.startsWith("http:"));
  await url.selectOption(cloud);
  await form.getByLabel("Ключ API").fill("temporary-local-draft");
  registry.endpoints=[cloud,local];
  await refresh.click();
  await expect(url.locator("option").first()).toHaveJSProperty("value",cloud);
  await expect(url).toHaveValue(cloud);
  await expect(form.getByLabel("Ключ API")).toHaveValue("temporary-local-draft");
  registry.endpoints=[local];
  await refresh.click();
  await expect(url).toHaveValue("");
  await expect(save).toBeDisabled();
  await expect(form.getByLabel("Ключ API")).toHaveValue("");
  registry.endpoints=[cloud,local];
  await refresh.click();
  await expect(url.locator("option")).toHaveCount(3);
  await expect(url).toHaveValue("");
  await expect(save).toBeDisabled();
  await page.getByLabel("Активный проект").selectOption(project);
  await expect(form).toHaveCount(0);
  await history.locator("summary").click();
  await expect(history).toContainText("Страница 1 · вызовов 0");
  await expect(history).toContainText("Вызовов пока нет.");
  await expect(region).not.toContainText("Внешняя модель");
  expect(writes).toEqual([]);
});

test("a project admin can find older holds without losing the full run and project charges", async ({page},info)=>{
  const endpoint="/api/v1/model-connections";
  const connection={id:"8b73a593-91c3-44a0-8581-7e0a7c8fe346",name:"Сводки",provider:"openrouter",model:"editor",
    endpoint:"https://openrouter.ai/api/v1",enabled:true,revision:3,local:false,hasKey:true,maxTokens:1024,
    contextWindow:8192,inputMicros:1,outputMicros:2,budgetMicros:5000000};
  const amounts={spentMicros:2475000,confirmedMicros:1750000,heldMicros:725000};
  const runSpend={spentMicros:1875000,confirmedMicros:1750000,heldMicros:125000};
  const pending={id:"35d1dadf-30b2-4a05-b227-0024887e19e5",status:"unknown",connection_id:connection.id,revision:2,
    created_at:"2026-12-17T12:00:00.000Z",run_id:"run-1",charged_micros:125000,runSpend,details:{}};
  const paid={...pending,id:"e93489a4-fa0d-4452-a420-3959b1dccf43",status:"failed_settled",charged_micros:1750000,
    details:{reconciliation:{source:"tokens",inputTokens:7500,outputTokens:500,recordedAt:"2026-12-18T12:00:00.000Z",
      reservedMicros:1500000}}};
  const older={...pending,id:"fbd57556-74d8-485c-a502-68e4196c0676",status:"failed_unknown",run_id:"run-2",
    created_at:"2026-12-11T12:00:00.000Z",charged_micros:600000,runSpend:{spentMicros:600000,heldMicros:600000,confirmedMicros:0}};
  // A local stage still shares the limit with paid stages in its run.
  const mixed={...pending,id:"48467bdb-bad0-4777-93b6-84f4c88a6bb4",charged_micros:0,status:"settled",
    connection_id:"offline",details:{model:"Локальный этап",reservation:{kind:"local",reservedMicros:0}}};
  const requests=[];
  let fail=false;
  let large=false, stale=false;
  await page.route("**"+endpoint+"*",async route=>{
    const req=route.request(), url=new URL(req.url());
    expect(req.method()).toBe("GET");
    const held=url.searchParams.get("calls")==="held", before=url.searchParams.get("before");
    requests.push(url.search);
    if(fail) return route.fulfill({status:503,json:{error:"Сбой чтения"}});
    if(stale) return route.fulfill({json:{...amounts,budgetMicros:10000000,runMicros:2000000,
      connections:[],endpoints:[],remotes:[],calls:[paid]}});
    const totals=large ? {confirmedMicros:"9007199254740993",spentMicros:"9007199255465993",heldMicros:725000}:amounts;
    await route.fulfill({json:{...totals,budgetMicros:10000000,runMicros:2000000,connections:[{...connection,...totals}],
      endpoints:[connection.endpoint],remotes:[],callFilter:held?"held":"all",
      nextBefore:before?null:pending.id,calls:before?[older]:held?[pending]:[paid,mixed,pending]}});
  });
  await page.goto("/#models");
  const region=page.getByRole("region",{name:"Подключения проекта"});
  const total=region.locator(".model-spend");
  await expect(total).toContainText(/Занято из лимита.*2,475.*из 10,00.*Подтверждено.*1,75.*В резерве.*0,725/);
  const sizes=await total.evaluate(el=>["dd","dd span"].map(selector=>parseFloat(getComputedStyle(el.querySelector(selector)).fontSize)));
  expect(sizes[0]).toBeGreaterThan(sizes[1]);
  expect(sizes[0]).toBeGreaterThanOrEqual(16);
  await expect(region.locator(".connection-row")).toContainText(/Подтверждено 1,75.*в резерве 0,725/);
  const history=region.locator(".connection-history");
  await history.locator("summary").click();
  const calls=history.locator(".connection-call");
  await expect(calls).toHaveCount(3);
  await expect(calls.first()).toContainText(/Сверх резерва 0,25.*Сверено.*по токенам.*Вход 7\s500 · ответ 500/);
  await expect(calls.nth(1)).toContainText(/Локальный вызов.*Весь запуск.*1,875.*в резерве 0,125/);
  await expect(calls.last()).toContainText(/Весь запуск.*1,875.*Подтверждено 1,75.*в резерве 0,125/);
  if (info.project.name==="mobile-chromium") {
    await total.screenshot({path:info.outputPath("model-ledger.png"),scale:"css"});
    await calls.first().evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
    await calls.first().screenshot({path:info.outputPath("model-confirmed.png"),scale:"css"});
  } else {
    await region.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
    await region.screenshot({path:info.outputPath("model-ledger.png"),scale:"css"});
  }
  const toggle=history.getByRole("checkbox",{name:"Только с резервом"});
  const earlier=history.getByRole("button",{name:"Ранее"});
  const recent=history.getByRole("button",{name:"Новее"});
  stale=true;
  await earlier.click();
  await expect(history).toContainText("Данные могли измениться");
  await expect(history).toContainText("Страница 1");
  await expect(calls).toHaveCount(3);
  stale=false;
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(history).not.toContainText("Данные могли измениться");
  await expect(calls).toHaveCount(1);
  await expect(calls).toContainText("Резерв 0,125");
  await expect(total).toContainText("2,475");
  await expect(recent).toBeDisabled();
  fail=true;
  await earlier.click();
  await expect(history).toContainText("Данные могли измениться");
  await expect(history).toContainText("Страница 1");
  await expect(calls).toContainText("Резерв 0,125");
  await expect(region.getByRole("button",{name:"Отключить"})).toBeDisabled();
  fail=false;
  await earlier.click();
  await expect(history).toContainText("Страница 2");
  await expect(earlier).toBeDisabled();
  await expect(calls).toContainText("Резерв 0,60");
  await expect(calls.getByRole("link",{name:"К запуску run-2",exact:true})).toHaveAttribute("href","#runs/run-2");
  await expect(history).not.toContainText("Данные могли измениться");
  await history.screenshot({path:info.outputPath("model-held.png"),scale:"css"});
  const refresh=history.getByRole("button",{name:"Обновить журнал"});
  await refresh.click();
  await expect(recent).toBeEnabled();
  expect(requests.slice(-3)).toEqual(Array(3).fill("?calls=held&before="+pending.id));
  await recent.click();
  await expect(history).toContainText("Страница 1");
  await expect(toggle).toBeChecked();
  await expect(calls).toContainText("Резерв 0,125");
  await toggle.click();
  await expect(calls).toHaveCount(3);
  expect(requests.at(-1)).toBe("");
  large=true;
  await refresh.click();
  await expect(total).toContainText(/9\s007\s199\s254,740993/);
  await expect(region).toContainText(/Лимит проекта превышен на 9\s007\s199\s245,465993/);
  expect(await region.evaluate(el=>el.scrollWidth <= el.clientWidth+1)).toBe(true);
});

test("a project admin previews the reservation and confirms the exact tariff revision",async ({page,request},info)=>{
  const path="/api/v1/model-connections", name="Условия "+info.project.name;
  const created=await request.post(path,{data:{name,provider:"openai-compatible",model:"draft",
    endpoint:"https://provider.invalid/v1",apiKey:"synthetic-rate-fixture",inputMicros:1,outputMicros:2,
    contextWindow:4096,maxTokens:256,budgetMicros:200000}});
  expect(created.ok(),await created.text()).toBe(true);
  const model=await created.json();
  const url=path+"/"+model.id;
  const changes=[];
  page.on("request",req=>{
    if (req.method()==="PATCH" && req.url().endsWith(url)) changes.push(req.postDataJSON());
  });
  await page.goto("/#models");
  const region=page.getByRole("region",{name:"Подключения проекта"});
  const row=region.locator(".connection-row").filter({has:page.getByText(name,{exact:true})});
  await row.getByRole("button",{name:"Тариф и бюджет"}).click();
  const form=row.getByRole("form",{name:"Тариф и бюджет "+name});
  const input=form.getByLabel("Вход,");
  const output=form.getByLabel("Ответ,");
  const budget=form.getByLabel("Лимит подключения");
  const confirm=form.getByRole("checkbox");
  const save=form.getByRole("button",{name:"Сохранить условия"});
  await expect(form).toContainText("Резерв на один вызов 0,004608");
  await expect(confirm).toBeDisabled();
  await input.fill("2.5");
  await expect(confirm).toBeDisabled();
  await input.fill("3");
  await expect(form).toContainText("Резерв на один вызов 0,0128");
  await confirm.check();
  await budget.fill("0,000001");
  await expect(form).toContainText("недостаточно лимита");
  await expect(confirm).not.toBeChecked();
  await expect(save).toBeDisabled();
  await budget.fill("2.00");
  await confirm.check();
  const changed=await request.patch(url,{data:{revision:1,inputMicros:10,outputMicros:15}});
  expect(changed.status()).toBe(200);
  await save.click();
  await expect(form).toContainText("Сейчас действует версия 2");
  await expect(input).toHaveValue("3");
  await expect(input).toBeDisabled();
  await expect(save).toHaveCount(0);
  await form.getByRole("button",{name:"Загрузить версию 2"}).click();
  await expect(confirm).not.toBeChecked();
  await expect(input).toHaveValue("10");
  await expect(output).toHaveValue("15");
  await expect(budget).toHaveValue("0,2");
  await output.fill("25");
  await budget.fill("1,200001");
  await expect(form).toContainText("Резерв на один вызов 0,04736");
  await expect(form).toContainText("Предыдущие вызовы сохранят исходный тариф");
  await confirm.check();
  await form.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
  await form.screenshot({path:info.outputPath("model-tariff.png"),scale:"css"});
  await save.click();
  await expect(form).toHaveCount(0);
  await expect(row).toContainText("версия 3");
  await expect(row).toContainText("вход 10 $ · ответ 25 $");
  expect(changes).toEqual([{revision:1,inputMicros:3,outputMicros:2,budgetMicros:2000000},
    {revision:2,inputMicros:10,outputMicros:25,budgetMicros:1200001}]);
  const registry=await (await request.get(path)).json();
  expect(registry.connections.find(c=>c.id===model.id)).toMatchObject({
    inputMicros:10,outputMicros:25,budgetMicros:1200001,hasKey:true,revision:3});
  expect(registry.audit.filter(entry=>entry.target===model.id && entry.action==="tariff")).toHaveLength(2);
  // Commit the edit, then deliberately lose the response before the browser sees it.
  await row.getByRole("button",{name:"Тариф и бюджет"}).click();
  await output.fill("30");
  await confirm.check();
  await page.route("**"+url,async route=>{
    const result=await route.fetch();
    expect(result.status()).toBe(200);
    await route.fulfill({status:503,json:{error:"Ответ потерян"}});
  },{times:1});
  await save.click();
  await expect(region).toContainText("Не удалось подтвердить изменение");
  await expect(save).toBeDisabled();
  await expect(confirm).toHaveCount(0);
  await region.getByRole("button",{name:"Повторить загрузку"}).click();
  await expect(form).toContainText("Сейчас действует версия 4");
  await form.getByRole("button",{name:"Загрузить версию 4"}).click();
  await expect(output).toHaveValue("30");
  await expect(confirm).not.toBeChecked();
  expect(changes).toHaveLength(3);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

async function openStatement(page,{interrupted=false,serverTools,costMicros=55,provider="openrouter",details={}}) {
  const path="/api/v1/model-connections";
  const call={id:"93ee39f9-b92e-4100-b6ad-b8fc90d59ccc",run_id:"6aef5de2-c7d4-4ef8-94d3-f1457b72faaf",
    connection_id:"d824cb55-7b48-40af-a8f8-068284505a43",revision:3,status:"failed_unknown",charged_micros:2748,
    created_at:"2026-12-01T00:00:00.000Z",details:{...(!interrupted && {inputTokens:10,totalTokens:15,requestId:"old-call"}),
      ...details,
      ...(serverTools && {serverTools,outputTokens:5,answerFormat:"answer_tool",
        ...serverTools==="reported" ? {actualModel:"org/resolved:fast",actualProvider:"Vendor EU",
          providerFailure:{httpStatus:429,kind:"rate_limit",message:"internal note"}}
          : {providerFailure:{code:402,kind:"in_flight"},requestId:"a".repeat(200)}}),
      budget:{contextWindow:1024,maxTokens:100,estimatedInputTokens:700,requestBytes:156},
      reservation:{kind:"tokens",inputMicros:2,outputMicros:7,inputLimit:1024,outputLimit:100,reservedMicros:2748}}};
  const writes=[];
  let paid=false;
  const identifier="Local reference for the first attempt";
  const digest=createHash("sha256").update(identifier,"utf8").digest("hex"),recordedAt="2026-12-18T12:00:00.000Z";
  await page.route("**"+path+"*",route=>{
    const totals=paid?{confirmedMicros:costMicros,heldMicros:0,spentMicros:costMicros}:{confirmedMicros:0,heldMicros:2748,spentMicros:2748};
    const connection={id:call.connection_id,name:"Обзор",provider,model:"writer",revision:5,
      ...(provider==="openrouter" && {answerFormat:"json_schema"}),
      enabled:false,local:false,contextWindow:1024,maxTokens:100,inputMicros:100,outputMicros:200,budgetMicros:500000,...totals};
    const result=paid ? {...call,status:"failed_settled",charged_micros:costMicros,details:{...call.details,
      reconciliation:{recordedAt,receiptSha256:digest,reservedMicros:2748,
        ...(serverTools ? {source:"amount"} : {source:"tokens",inputTokens:10,outputTokens:5}),
        priorStatus:interrupted?"reserved":"failed_unknown"}}}:interrupted?{...call,status:"reserved",interrupted}:call;
    return route.fulfill({json:{...totals,budgetMicros:1000000,runMicros:300000,connections:[connection],endpoints:[],
      remotes:[],calls:[{...result,runSpend:totals}],callFilter:"all",nextBefore:null}});
  });
  await page.route("**/api/v1/model-calls/"+call.id+"/settlement",route=>{
    expect(route.request().method()).toBe("PUT");
    writes.push(route.request().postDataJSON());
    if (!interrupted && !serverTools && writes.length===1) return route.fulfill({status:503,json:{error:"Сверьте журнал"}});
    paid=true;
    return route.fulfill({json:{id:call.id,chargedMicros:costMicros,status:"failed_settled",recordedAt,replayed:false}});
  });
  await page.goto("/#models");
  const history=page.locator(".connection-history");
  await history.locator("summary").click();
  const edit=history.getByRole("button",{name:"Сверить расход "+call.id});
  await edit.click();
  const form=history.getByRole("form",{name:"Сверка расхода "+call.id});
  return {call,history,edit,form,writes,digest,identifier};
}

for (const serverTools of ["reported","unverified"]) test("settle the entire invoice for "+serverTools+" server tools",async ({page},info)=>{
  const costMicros=serverTools==="reported"?4321:0;
  const {call,history,edit,form,writes,digest}=await openStatement(page,{serverTools,costMicros});
  const warning=serverTools==="reported"?"Поставщик сообщил о запросе или выполнении серверных инструментов"
    :"Не удалось проверить сведения о серверных инструментах";
  await expect(history.getByText(warning)).toBeVisible();
  await expect(history).toContainText("Вход 10 · ответ 5");
  await expect(history).toContainText("Формат · Функция return_answer");
  const fields=history.locator(".connection-call__receipt dd");
  const expected=serverTools==="reported" ? ["org/resolved:fast","Vendor EU","old-call"]
    : ["Нет данных","Нет данных","a".repeat(200)];
  await expect(fields).toHaveText(expected);
  const diagnosis=serverTools==="reported" ? "HTTP 429 · лимит запросов"
    : "Код поставщика 402 · лимит расходов на незавершённые запросы";
  await expect(history.getByText(diagnosis)).toBeVisible();
  await expect(history).not.toContainText("internal note");
  expect(await history.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await expect(form.getByLabel("Способ сверки")).toHaveCount(0);
  await expect(form.getByLabel(/Входных токенов|Токенов ответа/)).toHaveCount(0);
  await expect(form.getByLabel("Подтверждённый расход")).toHaveAccessibleDescription(/Сверьте полную сумму за вызов/);
  await form.getByLabel("Данные строки счёта").selectOption("hash");
  await form.getByLabel("SHA-256 строки счёта").fill(digest);
  await form.getByLabel("Подтверждённый расход").fill(costMicros?"0,004321":"0");
  const submit=form.getByRole("button",{name:"Подтвердить расход"});
  await expect(submit).toBeDisabled();
  if (costMicros) {
    await expect(form).toContainText("Сверх резерва");
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await expect.poll(()=>page.locator(".skip-link").evaluate(el=>el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(0);
    // A clip above a scrolled viewport can include fixed elements that
    // are actually outside the visible area. Keep the tested width.
    const size=page.viewportSize();
    const box=await history.boundingBox();
    const expand=box.height+300>size.height;
    if (expand) await page.setViewportSize({...size,height:Math.ceil(box.height)+300});
    await history.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
    const heading=history.locator("summary");
    await expect.poll(()=>heading.evaluate(el=>{
      const rect=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.left+12,rect.top+rect.height/2));
    })).toBe(true);
    await history.screenshot({path:info.outputPath("tool-receipt.png"),animations:"disabled",scale:"css"});
    if (expand) await page.setViewportSize(size);
  } else await expect(form.getByRole("checkbox")).toHaveAccessibleName(/нулевой расход/);
  await form.getByRole("checkbox").check();
  await submit.click();
  await expect(form).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  await expect(history.getByText(warning)).toBeVisible();
  await expect(history).toContainText("по сумме");
  await expect(fields).toHaveText(expected);
  await expect(history.getByText(diagnosis)).toBeVisible();
  await expect(history).toContainText("Ошибка, расход учтён");
  expect(writes).toEqual([{revision:3,connectionId:call.connection_id,runId:call.run_id,reservedMicros:2748,
    costMicros,receiptSha256:digest}]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

for (const interrupted of [false,true]) test("a late token statement uses the original tariff after "+
  (interrupted?"interruption":"a failed generation"),async ({page},info)=>{
  const {call,history,edit,form,writes,digest,identifier}=await openStatement(page,{interrupted});
  await expect(history).toContainText("Формат · Обычный текст");
  if (!interrupted) {
    const line=form.getByLabel("Идентификатор строки счёта");
    await line.fill(identifier);
    await form.getByLabel("Подтверждённый расход").fill("0,000055");
    await form.getByRole("checkbox").check();
    await form.getByRole("button",{name:"Подтвердить расход"}).click();
    await expect(history).toContainText("Данные могли измениться");
    await expect(line).toBeDisabled();
    await expect(line).toHaveValue("");
    await expect(form.getByRole("button",{name:"Подтвердить расход"})).toBeDisabled();
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes)).not.toContain(identifier);
    expect(writes[0].receiptSha256).toBe(digest);
    await history.getByRole("button",{name:"Обновить журнал"}).click();
    await expect(form).toHaveCount(0);
    await edit.click();
  }
  await form.getByLabel("Данные строки счёта").selectOption("hash");
  await form.getByLabel("SHA-256 строки счёта").fill(digest);
  await form.getByLabel("Способ сверки").selectOption("tokens");
  const input=form.getByLabel("Входных токенов"), output=form.getByLabel("Токенов ответа");
  if (interrupted) {
    await expect(input).toHaveValue("");
    await expect(output).toHaveValue("");
    await input.fill("0");
    await expect(form.getByRole("checkbox")).toBeDisabled();
    await output.fill("0");
    await form.getByLabel("Поставщик подтвердил отсутствие начисления").check();
    await input.fill("10");
    await expect(form.getByRole("checkbox")).not.toBeChecked();
    await expect(form.getByRole("button",{name:"Подтвердить расход"})).toBeDisabled();
  } else {
    await expect(input).toHaveValue("10");
    await expect(input).not.toBeEditable();
    await output.fill("6");
    await expect(form.getByRole("checkbox")).toBeDisabled();
  }
  await output.fill("5");
  await expect(form).toContainText("вход 2 $ · ответ 7 $");
  await expect(form).toContainText("заменится на 0,000055");
  if (interrupted) await expect(form.getByRole("checkbox")).toHaveAccessibleName("Поставщик подтвердил итоговые счётчики этого вызова");
  await form.getByRole("checkbox").check();
  await form.getByRole("button",{name:"Подтвердить расход"}).click();
  await expect(form).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  await expect(history).toContainText(interrupted?"Этап прерван, расход учтён":"Ошибка, расход учтён");
  await expect(history).toContainText(/0,000055.*по токенам.*Вход 10 · ответ 5/);
  expect(writes).toHaveLength(interrupted?1:2);
  expect(writes.slice(-1)).toEqual([{revision:3,connectionId:call.connection_id,runId:call.run_id,reservedMicros:2748,
    inputTokens:10,outputTokens:5,receiptSha256:digest,...(interrupted && {interrupted:true})}]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await history.screenshot({path:info.outputPath(interrupted?"model-token-interrupted.png":"model-token-receipt.png"),scale:"css"});
});

test("a reserved call requires server proof of interruption and the final statement",async ({page},info)=>{
  const path="/api/v1/model-connections";
  const call={id:"f43db72c-7466-43db-a556-0423947281bd",run_id:"093e262e-2bad-43bb-90a5-b90b67b8d836",
    connection_id:"136d0e6e-36ef-4c58-a970-977cd5ab20fc",revision:2,status:"reserved",charged_micros:200,
    created_at:"2026-12-01T00:00:00.000Z",details:{skillId:"Подготовить текст",model:"Черновик",
      reservation:{kind:"fixed",reservedMicros:200},requestId:"outbound-draft-42"}};
  const digest="d".repeat(64),recordedAt="2026-12-18T12:00:00.000Z";
  let eligible=false,paid=false;
  const writes=[];
  await page.route("**"+path+"*",route=>{
    const totals={confirmedMicros:0,heldMicros:paid?0:200,spentMicros:paid?0:200};
    const connection={id:call.connection_id,name:"Редакция",provider:"a2a",model:"draft",revision:2,
      enabled:false,local:false,priceMicros:200,budgetMicros:500000,...totals};
    const item=paid ? {...call,status:"failed_settled",charged_micros:0,details:{...call.details,
      reconciliation:{recordedAt,receiptSha256:digest,reservedMicros:200,source:"amount",priorStatus:"reserved"}}}
      : {...call,...(eligible && {interrupted:true})};
    return route.fulfill({json:{...totals,budgetMicros:1000000,runMicros:300000,connections:[connection],endpoints:[],
      remotes:[],calls:[{...item,runSpend:totals}],callFilter:"all",nextBefore:null}});
  });
  await page.route("**/api/v1/model-calls/"+call.id+"/settlement",route=>{
    expect(route.request().method()).toBe("PUT");
    writes.push(route.request().postDataJSON());
    paid=true;
    return route.fulfill({json:{id:call.id,chargedMicros:0,status:"failed_settled",recordedAt,replayed:false}});
  });
  await page.goto("/#models");
  const history=page.locator(".connection-history");
  await history.locator("summary").click();
  const edit=history.getByRole("button",{name:"Сверить расход "+call.id});
  await expect(history).toContainText("Средства зарезервированы");
  await expect(history).toContainText("Навык Подготовить текст");
  await expect(history).toContainText("Исходящий вызов outbound-draft-42");
  await expect(history.getByRole("link",{name:/Сверить вызов/})).toHaveCount(0);
  await expect(history.locator(".connection-call__receipt")).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  eligible=true;
  await history.getByRole("button",{name:"Обновить журнал"}).click();
  await expect(history).toContainText("Этап прерван, расход неизвестен");
  await edit.click();
  const form=history.getByRole("form",{name:"Сверка расхода "+call.id});
  await expect(form).toContainText("Поставщик мог выполнить запрос");
  await expect(form).toContainText(call.details.requestId);
  await form.getByLabel("Данные строки счёта").selectOption("hash");
  await form.getByLabel("SHA-256 строки счёта").fill(digest);
  const cost=form.getByLabel("Подтверждённый расход");
  const confirm=form.getByRole("button",{name:"Подтвердить расход"});
  await cost.fill("0.0002");
  await form.getByLabel("Поставщик подтвердил итоговую сумму").check();
  await cost.fill("0");
  await expect(confirm).toBeDisabled();
  const zero=form.getByLabel("Поставщик подтвердил отсутствие начисления");
  await expect(zero).not.toBeChecked();
  expect(writes).toHaveLength(0);
  await zero.check();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await history.screenshot({path:info.outputPath("model-interrupted.png"),scale:"css"});
  await confirm.click();
  await expect(form).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  await expect(history).toContainText("Этап прерван, расход учтён");
  await expect(history).toContainText("Исходящий вызов "+call.details.requestId);
  expect(writes).toEqual([{revision:2,connectionId:call.connection_id,runId:call.run_id,reservedMicros:200,
    costMicros:0,interrupted:true,receiptSha256:digest}]);
});

for (const requestId of [{value:"unconfirmed"},"<invalid>"]) {
  test("remote Ollama rejects a malformed request ID in the journal and form, type "+typeof requestId,async ({page})=>{
    const {history,form}=await openStatement(page,{provider:"ollama",details:{provider:"ollama",actualModel:"remote:8b",requestId}});
    await expect(history.locator(".connection-call__receipt dd")).toHaveText(["remote:8b","Нет данных","Нет данных"]);
    await expect(form).toBeVisible();
    await expect(form.getByLabel("Подтверждённый расход")).toBeEnabled();
    await expect(history).not.toContainText(/unconfirmed|invalid|Формат ·/);
  });
}
