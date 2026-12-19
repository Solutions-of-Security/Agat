import {expect,test} from "@playwright/test";
import {withRemote} from "./remote-fixture.mjs";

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
    await run.getByLabel("Разрешаю передачу публичного контекста").check();
    const submitted = [];
    await page.route("**/api/v1/runs",async route => {
      if (route.request().method()==="POST") {
        submitted.push(route.request().postDataJSON().publicModelContext);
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
