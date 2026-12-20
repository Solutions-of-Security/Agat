import { test, expect } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";
import { withForms } from "./local-forms.mjs";
import { setModelPolicy } from "../../apps/coordinator/dist/model-transfer-policy.js";
import { openRouterEndpoints } from "../../apps/coordinator/dist/openrouter-endpoints.js";
import { modelCatalog } from "../../apps/coordinator/dist/model-providers.js";

const model="org/writer";
const endpoint="https://openrouter.ai/api/v1";
const synthetic="synthetic-catalog-key";
const button=(root,name)=>root.getByRole("button",{name,exact:true});

async function withCatalog(page,run) {
  await withRemote(async ({origin,store})=>{
    const registry=store.modelConnections;
    const config={name:"Редактор отчёта",provider:"openrouter",model,endpoint,upstream:"vendor",
      contextWindow:16384,maxTokens:512,inputMicros:2,outputMicros:8,budgetMicros:5000,apiKey:synthetic};
    const saved=registry.create("default",config,"admin");
    const before=registry.summary("default");
    const item={id:model,context_length:8192,top_provider:{context_length:4096,max_completion_tokens:1024},
      architecture:{input_modalities:["text"]},endpoints:["/api/v1/chat/completions"],
      supported_parameters:["tools","response_format"],pricing:{prompt:"0.000000000000012300",
        completion:"5e-6",request:"0.0025",input_cache_read:"0",overrides:[{}]}};
    const calls=[];
    let respond=()=>({revision:1,...modelCatalog(config,{data:[item]})});
    // A local catalog snapshot replaces all provider I/O. Keep the route,
    // authentication, registry refresh, response headers and UI intact.
    registry.catalogSnapshot=async (project,id,revision)=>{
      calls.push({project,id,revision});
      return respond();
    };
    const errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.goto(origin+"/#models");
    const row=page.locator(".connection-row").filter({hasText:config.name});
    const result=row.getByRole("region",{name:"Проверка модели "+model,exact:true});
    const check=button(row,"Проверить");
    await expect(check).toBeEnabled();
    expect(calls).toEqual([]);
    await run({row,result,registry,before,saved,calls,check,config,item,set:fn=>{respond=fn;}});
    expect(await page.locator("body").innerText()).not.toContain(synthetic);
    expect(errors).toEqual([]);
  },{modelEndpoints:[endpoint]});
}

test("OpenRouter catalog separates model capabilities, limits and exact reference prices from saved fees",async ({page},info)=>{
  await withCatalog(page,async ({row,result,registry,before,saved,calls,check})=>{
    await check.click();
    await expect(result).toContainText("Модель найдена в каталоге");
    expect(calls).toEqual([{project:"default",id:saved.id,revision:1}]);
    await expect(result).toContainText(/Окно модели\s*8\s192/);
    await expect(result).toContainText(/Окно ведущего поставщика\s*4\s096/);
    await expect(result).toContainText("Окно в настройках больше");
    await expect(result).toContainText(/Вызов инструментов\s*Да/);
    await expect(result).toContainText(/Ответ по схеме\s*Нет/);
    await expect(result).toContainText(/Вывод текста\s*Нет данных/);
    await expect(result).toContainText(/Миллион входных токенов\s*0,0000000123 \$/);
    await expect(result).toContainText(/Миллион токенов ответа\s*5 \$/);
    await expect(result).toContainText(/За запрос\s*0,0025 \$/);
    await expect(result).toContainText(/Особые условия\s*Да/);
    await result.locator("summary").click();
    await expect(result).toContainText(/Чтение из кеша\s*0 \$/);
    await expect(result).toContainText(/Запись в кеш\s*Нет данных/);
    expect(await result.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    expect(registry.summary("default")).toEqual(before);
    await result.screenshot({path:info.outputPath("model-catalog.png"),animations:"disabled",scale:"css"});
    await button(row,"Скрыть результат").click();
    await expect(result).toHaveCount(0);
  });
});

test("checking again clears old prices on a partial list, a stale success and a stale failure",async ({page})=>{
  await withCatalog(page,async ({result,registry,saved,check,set,config,item})=>{
    await check.click();
    await expect(result).toContainText("Справочные цены");
    set(()=>({revision:1,...modelCatalog(config,{data:[],has_more:true})}));
    await check.click();
    await expect(result).toContainText("Неполный список");
    await expect(result).not.toContainText("Справочные цены");
    set(()=>({revision:2,...modelCatalog(config,{data:[item]})}));
    await check.click();
    await expect(result).toHaveCount(0);
    await expect(page.getByText(/Не удалось подтвердить ответ каталога/)).toBeVisible();
    for (const revision of [1,2]) {
      set(()=>{
        registry.update("default",saved.id,{revision,apiKey:"synthetic-next-key-"+revision},"admin");
        if (revision===2) throw new Error("Провайдер HTTP 401 — неверный ключ");
        return {revision,...modelCatalog(config,{data:[item]})};
      });
      await check.click();
      await expect(page.getByText("Настройки изменились. Проверьте подключение заново.")).toBeVisible();
      await expect(check).toBeEnabled();
      await expect(result).toHaveCount(0);
      await expect(page.getByText(/неверный ключ/i)).toHaveCount(0);
    }
  });
});

test("denied external model transfer keeps the admin's local models and open editor available",async ({page})=>{
  await withRemote(async ({store,origin})=>{
    const registry=store.modelConnections;
    registry.create("default",{name:"Закрытая модель",provider:"openrouter",model,endpoint,upstream:"vendor",
      inputMicros:1,outputMicros:2,budgetMicros:1000,apiKey:synthetic},"admin");
    registry.create("default",{name:"Локальная модель",provider:"ollama",model:"writer",endpoint:"http://127.0.0.1:11434"},"admin");
    setModelPolicy(store,"default","admin",{enabled:false,revision:0});
    await page.goto(origin+"/#models");
    const local=page.locator(".connection-row").filter({hasText:"Локальная модель"});
    await button(local,"Настроить лимиты").click();
    await button(page.locator(".connection-row").filter({hasText:"Закрытая модель"}),"Проверить").click();
    await expect(page.getByText("Передача данных внешним моделям запрещена в этом проекте.")).toBeVisible();
    await expect(local.getByRole("form")).toBeVisible();
    await expect(button(local,"Проверить")).toBeEnabled();
  },{modelEndpoints:[endpoint,"http://127.0.0.1:11434"]});
});

test("a login in a second tab invalidates a pending catalog even with identical project and version",async ({page})=>{
  await withForms(page,async ({users,login,origin,store})=>{
    const roles=["admin"], projectIds=["default"];
    const admin=users.createPrincipal({username:"catalog-admin",kind:"user",roles,projectIds});
    const key=users.issueCredential(admin.subject,{label:"Catalog",purpose:"personal",application:"browser",
      roles,projectIds,scopes:["read","admin","credentials"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    const registry=store.modelConnections;
    const local="http://127.0.0.1:11434";
    registry.allowlist.push(local);
    registry.create("default",{name:"Локальный редактор",provider:"ollama",model:"writer",endpoint:local},"admin");
    let finish;
    registry.catalogSnapshot=()=>new Promise(resolve=>{
      finish=()=>resolve({revision:1,observedAt:new Date().toISOString(),partial:false,
        models:[{id:"writer",tools:false,structured:false}]});
    });
    await page.goto(origin);
    await login(key.token);
    await page.goto(origin+"/#models");
    const row=page.locator(".connection-row").filter({hasText:"Локальный редактор"});
    await button(row,"Проверить").click();
    await expect.poll(()=>!!finish).toBe(true);
    const next=await page.context().request.post(origin+"/api/v1/auth/local/login",{
      data:{token:key.token},headers:{origin},
    });
    expect(next.status()).toBe(200);
    finish();
    const refresh=button(page.locator(".model-connections"),"Обновить страницу");
    await expect(refresh).toBeVisible();
    await expect(page.getByText("Модель найдена в каталоге провайдера.")).toHaveCount(0);
    await expect(row).toHaveCount(0);
    await refresh.click();
    await expect(button(row,"Проверить")).toBeEnabled();
    await expect(page.getByText("Модель найдена в каталоге провайдера.")).toHaveCount(0);
  });
});

test("provider route inspection keeps prices, capabilities and limits separate without changing routing",async ({page},info)=>{
  await withCatalog(page,async ({row,result,registry,before,config,saved,calls,check})=>{
    const viewed=[];
    const list=[{tag:"vendor/europe",context_length:4096,max_prompt_tokens:3072,max_completion_tokens:256,
      status:-1,service_tier:"priority",model_id:"org/writer-2026-01-01",supported_parameters:["tools","tool_choice"],
      pricing:{prompt:"2e-7",completion:"0.000001",request:"0.02",overrides:[]}},
      {tag:"vendor",context_length:16384,max_completion_tokens:1024,status:0,service_tier:null,
        pricing:{prompt:"1e-6"},supported_parameters:["structured_outputs","response_format"]},
      {tag:"vendor2",model_id:"org/ignored"}];
    registry.endpointSnapshot=async (project,id,revision)=>{
      viewed.push({project,id,revision});
      return {revision,...openRouterEndpoints(config,{data:{id:model,endpoints:list,
        architecture:{input_modalities:["text"],output_modalities:["text"]}}})};
    };
    const panel=row.getByRole("region",{name:"Маршруты модели "+model});
    const inspect=button(row,"Маршруты поставщика");
    await check.click();
    await expect(result).toBeVisible();
    expect(viewed).toEqual([]);
    await inspect.click();
    await expect(result).toHaveCount(0);
    const choice=panel.getByLabel("Маршрут для просмотра");
    const value=label=>panel.locator("dl > div").filter({has:page.getByText(label,{exact:true})}).locator("dd");
    await expect(choice).toHaveValue("vendor");
    await expect(value("Ответ по JSON-схеме")).toHaveText("Часть маршрутов");
    await expect(value("Выбор конкретной функции")).toHaveText("Часть маршрутов");
    await expect(value("Вход")).toHaveText("Нет данных");
    await expect(value("Ответ")).toHaveText(/1\s024/);
    await expect(choice.locator("option")).toHaveCount(2);
    await expect(panel).not.toContainText("vendor2");
    await expect(panel).toContainText(/Ответ по схеме\s*Да/);
    await expect(panel).toContainText(/Миллион входных токенов\s*1 \$/);
    await expect(panel).not.toContainText("меньше заданного");
    await expect(value("Вход за миллион токенов")).toHaveText("Не выше 2 $");
    await expect(value("Ответ за миллион токенов")).toHaveText("Нет цены · лимит 8 $");
    await expect(value("Плата за запрос")).toHaveText("Нет цены · лимит 0 $");
    await expect(panel).not.toContainText("может исключить этот маршрут");
    const status=await panel.getByRole("status",{name:"Сравнение цен маршрута"}).elementHandle();
    const other=panel.getByText("Другие ставки за миллион токенов",{exact:true});
    await other.click();
    await expect(value("Рассуждение")).toBeVisible();
    await choice.selectOption("vendor/europe");
    await expect(value("Рассуждение")).toBeHidden();
    expect(await status.evaluate(el=>el.isConnected && el.textContent.includes("Выше 0 $"))).toBe(true);
    await expect(value("Ответ по JSON-схеме")).toHaveText("Часть маршрутов");
    await expect(value("Вход")).toHaveText(/3\s072/);
    await expect(value("Ответ")).toHaveText("256");
    await expect(panel).toContainText(/Ответ по схеме\s*Нет/);
    await expect(panel).toContainText("org/writer-2026-01-01");
    await expect(panel).toContainText(/Миллион входных токенов\s*0,2 \$/);
    await expect(panel).toContainText(/За запрос\s*0,02 \$/);
    await expect(panel).toContainText(/Код состояния\s*-1/);
    await expect(value("Ответ за миллион токенов")).toHaveText("Не выше 8 $");
    await expect(value("Плата за запрос")).toHaveText("Выше 0 $");
    await expect(panel).toContainText("может исключить этот маршрут");
    await expect(panel).toContainText("Особые условия и другие ставки");
    await expect(panel).toContainText("Окно маршрута меньше заданного");
    await expect(panel).toContainText("Лимит ответа ниже заданного");
    expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await expect.poll(()=>page.locator(".skip-link").evaluate(el=>el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(0);
    // A clip above a scrolled viewport can include fixed elements that
    // are actually outside the visible area. Keep the tested width.
    const size=page.viewportSize();
    const box=await panel.boundingBox();
    const resized=box.height+200>size.height;
    if (resized) {
      await page.setViewportSize({...size,height:Math.ceil(box.height)+200});
    }
    await panel.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
    await expect.poll(()=>panel.evaluate(el=>{
      const box=el.getBoundingClientRect();
      const heading=el.querySelector(".model-catalog__heading strong");
      const text=heading.getClientRects()[0];
      return el.contains(document.elementFromPoint(box.left+16,box.top+12)) &&
        heading.contains(document.elementFromPoint(text.left+text.width/2,text.top+text.height/2));
    })).toBe(true);
    await panel.screenshot({path:info.outputPath("provider-routes.png"),animations:"disabled",scale:"css"});
    if (resized) await page.setViewportSize(size);
    await choice.selectOption("vendor");
    await expect(value("Вход")).toHaveText("Нет данных");
    await expect(value("Ответ")).toHaveText(/1\s024/);
    await expect(panel).not.toContainText("Лимит ответа ниже заданного");
    await expect(panel).not.toContainText("может исключить этот маршрут");
    await expect(value("Плата за запрос")).toHaveText("Нет цены · лимит 0 $");
    expect(viewed).toEqual([{project:"default",id:saved.id,revision:1}]);
    expect(calls).toHaveLength(1);
    expect(registry.summary("default")).toEqual(before);
    await check.click();
    await expect(result).toBeVisible();
    await expect(panel).toHaveCount(0);
  });
});

test("provider checks clear old results on empty, unrelated and late catalogs",async ({page})=>{
  await withCatalog(page,async ({row,registry,config,saved})=>{
    const base={revision:1,...openRouterEndpoints(config,{data:{id:model,endpoints:[{tag:"vendor/us"}]}})};
    const inspect=button(row,"Маршруты поставщика");
    const panel=row.getByRole("region",{name:"Маршруты модели "+model});
    registry.endpointSnapshot=async ()=>base;
    await inspect.click();
    await expect(panel).toContainText("vendor/us");
    await expect(panel).toContainText(/Выбор конкретной функции\s*Недостаточно данных/);
    registry.endpointSnapshot=async ()=>({revision:1,...openRouterEndpoints(config,{data:{id:model,
      architecture:{input_modalities:["text"],output_modalities:["text"]},
      endpoints:[{tag:"vendor",supported_parameters:["structured_outputs","response_format","tools"]}]}})});
    await inspect.click();
    await expect(panel).toContainText(/Ответ по JSON-схеме\s*Все маршруты/);
    await expect(panel).toContainText(/Выбор конкретной функции\s*Ни один маршрут/);
    registry.endpointSnapshot=async ()=>({...base,partial:true,routes:[]});
    await inspect.click();
    await expect(panel).toContainText("маршруты не найдены");
    await expect(panel).toContainText("Неполный список");
    await expect(panel.getByRole("combobox")).toHaveCount(0);
    registry.endpointSnapshot=async ()=>({...base,upstream:"other"});
    await inspect.click();
    await expect(page.getByText(/Не удалось подтвердить ответ каталога/)).toBeVisible();
    await expect(panel).toHaveCount(0);
    registry.endpointSnapshot=async ()=>{
      registry.update("default",saved.id,{revision:1,enabled:false},"admin");
      return base;
    };
    await inspect.click();
    await expect(page.getByText("Настройки изменились. Проверьте подключение заново.")).toBeVisible();
    await expect(panel).toHaveCount(0);
    await expect(inspect).toBeDisabled();
  });
});

test("route prices stay exact and disappear if a refreshed tariff disagrees with the selected connection",async ({page})=>{
  await withCatalog(page,async ({row,registry,config,saved,before})=>{
    const panel=row.getByRole("region",{name:"Маршруты модели "+model});
    const inspect=button(row,"Маршруты поставщика");
    const list=[{tag:"vendor",pricing:{prompt:"2.00000000000000001e-6",completion:"8e-6",request:"0",overrides:[{}]}}];
    registry.endpointSnapshot=async ()=>({revision:1,...openRouterEndpoints(config,{data:{id:model,endpoints:list}})});
    await inspect.click();
    const comparison=panel.getByRole("status",{name:"Сравнение цен маршрута"});
    await expect(comparison).toContainText("Выше 2 $");
    await expect(comparison).toContainText("Не выше 8 $");
    await expect(comparison).toContainText("Не выше 0 $");
    await expect(panel).toContainText(/Особые условия\s*Да/);
    await page.route("**/api/v1/model-connections",async route=>{
      const response=await route.fetch();
      const json=await response.json();
      delete json.connections.find(c=>c.id===saved.id).outputMicros;
      return route.fulfill({response,json});
    });
    await inspect.click();
    await expect(page.getByText("Настройки изменились. Проверьте подключение заново.")).toBeVisible();
    await expect(panel).toHaveCount(0);
    await inspect.click();
    await expect(comparison).toContainText("Выше 2 $");
    await expect(comparison).toContainText("Предел не задан");
    await expect(comparison).toContainText("Агат не отправит запрос генерации");
    await expect(comparison).not.toContainText("может исключить этот маршрут");
    expect(registry.summary("default")).toEqual(before);
  });
});

async function newFormat(page,name) {
  const panel=page.getByRole("region",{name:"Подключения проекта"});
  await button(panel,"Добавить подключение").click();
  const form=panel.getByRole("form",{name:"Новое подключение"});
  await form.getByLabel("Провайдер").selectOption("openrouter");
  await form.getByLabel("Название подключения").fill(name);
  await form.getByLabel("Идентификатор модели").fill(model);
  await form.getByLabel("Поставщик OpenRouter").fill("vendor");
  await form.getByLabel("Вход, $ за миллион токенов").fill("2");
  await form.getByLabel("Ответ, $ за миллион токенов").fill("8");
  await form.getByLabel("Лимит подключения").fill("5");
  return {form,choice:form.getByLabel("Формат ответа"),save:button(form,"Сохранить подключение")};
}

for (const format of ["json_schema","answer_tool",""]) test("save and verify an OpenRouter answer format "+(format||"plain"),async ({page},info)=>{
  await withCatalog(page,async ({registry,calls})=>{
    const name="Сводка за день";
    const {form,choice,save}=await newFormat(page,name);
    await expect(choice).toHaveValue("");
    await choice.selectOption("answer_tool");
    await form.getByLabel("Провайдер").selectOption("ollama");
    await expect(choice).toHaveCount(0);
    await form.getByLabel("Провайдер").selectOption("openrouter");
    await expect(choice).toHaveValue("");
    await form.getByLabel("Поставщик OpenRouter").fill("vendor");
    await form.getByLabel("Вход, $ за миллион токенов").fill("2");
    await form.getByLabel("Ответ, $ за миллион токенов").fill("8");
    await form.getByLabel("Лимит подключения").fill("5");
    await choice.selectOption(format);
    if (format==="answer_tool") {
      await expect(choice).toHaveAccessibleDescription(/возвращает только текст и не выполняет действий/);
      expect(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      const size=page.viewportSize();
      const box=await form.boundingBox();
      if (box.height>size.height) {
        await page.setViewportSize({...size,height:Math.ceil(box.height)+160});
        await form.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
      }
      await form.screenshot({path:info.outputPath("answer-format.png"),animations:"disabled",scale:"css"});
      if (box.height>size.height) await page.setViewportSize(size);
    }
    await form.getByLabel("Ключ API").fill(synthetic);
    await save.click();
    await expect(page.getByText(/Подключение добавлено/)).toBeVisible();
    await expect(form).toHaveCount(0);
    const row=page.locator(".connection-row").filter({hasText:name});
    await expect(row).toContainText("Формат · "+(format==="answer_tool"?"Функция return_answer":format?"JSON-схема":"Обычный текст"));
    const stored=registry.summary("default").connections.filter(c=>c.name===name);
    expect(stored).toHaveLength(1);
    expect(stored[0].answerFormat).toBe(format||undefined);
    expect(calls).toEqual([]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  });
});

test("losing server support does not silently change a draft to plain text",async ({page})=>{
  await withCatalog(page,async ({registry})=>{
    const {choice,save}=await newFormat(page,"Смена формата");
    await choice.selectOption("json_schema");
    const summary=registry.summary.bind(registry);
    registry.summary=(...args)=>({...summary(...args),openRouterFormats:undefined});
    const history=page.locator(".connection-history");
    await history.locator("summary").click();
    await button(history,"Обновить журнал").click();
    await expect(choice).toHaveAccessibleDescription(/Формат больше недоступен/);
    await expect(choice).toHaveValue("json_schema");
    await expect(save).toBeDisabled();
    await choice.selectOption("");
    await expect(choice).toHaveCount(0);
    await expect(save).toBeEnabled();
  });
});

for (const format of ["json_schema",""]) for (const stale of ["create","refresh"]) {
  test("a conflicting format on "+stale+" does not confirm creation of "+(format||"plain text"),async ({page})=>{
    await withCatalog(page,async ({registry})=>{
      const name="Проверка формата";
      const {form,choice,save}=await newFormat(page,name);
      const create=registry.create.bind(registry);
      const summary=registry.summary.bind(registry);
      const mismatch=value=>value.name===name ? {...value,answerFormat:format?undefined:"answer_tool"} : value;
      if (stale==="create") registry.create=(...args)=>mismatch(create(...args));
      else registry.summary=(...args)=>{
        const result=summary(...args);
        return {...result,connections:result.connections.map(mismatch)};
      };
      await choice.selectOption("json_schema");
      if (!format) await choice.selectOption("");
      await form.getByLabel("Ключ API").fill(synthetic);
      await save.click();
      await expect(page.getByText(/Сервер не подтвердил выбранный формат/)).toBeVisible();
      await expect(page.getByText(/Подключение добавлено/)).toHaveCount(0);
      await expect(form).toHaveCount(0);
      expect(summary("default").connections.filter(c=>c.name===name)).toHaveLength(1);
    });
  });
}

for (const mismatch of [false,true]) test("a repeated registry read still checks the chosen format, mismatch="+mismatch,async ({page})=>{
  await withCatalog(page,async ({registry})=>{
    const name="Проверка после сбоя";
    const {form,choice,save}=await newFormat(page,name);
    let posts=0, reads=0;
    await page.route("**/api/v1/model-connections",async route=>{
      if (route.request().method()==="POST") { posts++;return route.continue(); }
      if (!posts) return route.continue();
      if (++reads===1) return route.fulfill({status:503,json:{error:"Unavailable"}});
      if (!mismatch) return route.continue();
      const response=await route.fetch();
      const json=await response.json();
      json.connections.find(c=>c.name===name).answerFormat="answer_tool";
      return route.fulfill({response,json});
    });
    await choice.selectOption("json_schema");
    await form.getByLabel("Ключ API").fill(synthetic);
    await save.click();
    await expect(form).toHaveCount(0);
    await expect(page.getByText(/Подключение добавлено/)).toHaveCount(0);
    await button(page,"Повторить загрузку").click();
    if (mismatch) {
      await expect(page.getByText(/Сервер не подтвердил выбранный формат/)).toBeVisible();
      await expect(page.getByText(/Подключение добавлено/)).toHaveCount(0);
    } else await expect(page.getByText("Подключение добавлено. Формат · JSON-схема")).toBeVisible();
    expect(posts).toBe(1);
    expect(registry.summary("default").connections.filter(c=>c.name===name)).toHaveLength(1);
  });
});

for (const issue of ["prior","status","empty","unavailable"]) test("creation requires a new connection and a complete response, case "+issue,async ({page})=>{
  await withCatalog(page,async ({registry,saved})=>{
    const {form,save}=await newFormat(page,issue==="prior"?saved.name:"Нет подтверждения");
    const create=registry.create.bind(registry);
    let posts=0;
    if (issue==="prior") registry.create=()=>saved;
    await page.route("**/api/v1/model-connections",async route=>{
      if (route.request().method()!=="POST") return route.continue();
      posts++;
      if (issue==="unavailable") return route.fulfill({status:503,json:{error:"Unavailable"}});
      const response=await route.fetch();
      expect(response.status()).toBe(201);
      if (issue==="empty") return route.fulfill({status:204});
      return route.fulfill({response,status:issue==="status"?200:201});
    });
    await form.getByLabel("Ключ API").fill(synthetic);
    await save.click();
    await expect(page.getByText(/Сервер не подтвердил выбранный формат/)).toBeVisible();
    await expect(page.getByText(/Подключение добавлено/)).toHaveCount(0);
    await expect(form).toHaveCount(0);
    expect(posts).toBe(1);
    if (issue==="unavailable") {
      await expect(page.getByText(/Проверьте, появилось ли подключение в списке/)).toBeVisible();
      expect(registry.summary("default").connections).toHaveLength(1);
    }
    registry.create=create;
  });
});
