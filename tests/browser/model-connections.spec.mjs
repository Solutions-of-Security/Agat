import { test, expect } from "@playwright/test";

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
  await form.getByLabel("Провайдер").selectOption("ollama");
  await form.getByLabel("Название подключения").fill(name);
  await form.getByLabel("Идентификатор модели").fill("smoke-server-model");
  await form.getByRole("button",{name:"Сохранить подключение"}).click();
  const row=region.locator(".connection-row").filter({has:page.getByText(name,{exact:true})});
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
  await run.getByLabel("Разрешаю передачу публичного контекста").check();
  await expect(launch).toBeEnabled();
  await page.route("**/api/v1/runs", async route => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON().publicModelContext).toEqual([model.reference + ":1"]);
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
