import {expect,test} from "@playwright/test";
import {withEvalModels} from "./eval-model-fixture.mjs";

const button=(root,name)=>root.getByRole("button",{name,exact:true}).first();
const name="Проверка сводки";
const path="/api/v1/evals/experiments";
const posted=(page,suffix="")=>page.waitForResponse(r=>r.request().method()==="POST" && r.url().endsWith(path+suffix));

async function open(page,origin,writer,prompt) {
  await page.goto(origin+"/#evals");
  await button(page,"Новый эксперимент").click();
  const dialog=page.getByRole("dialog",{name:"Новый эксперимент"});
  await dialog.getByLabel("Название",{exact:true}).fill(name);
  // Built-in prompts may share a timestamp with the newly created one.
  await dialog.getByRole("combobox",{name:"Версия инструкции"}).selectOption(prompt.id+":1");
  const field=dialog.getByRole("combobox",{name:"Источник ответа",exact:true});
  await expect(field).toHaveValue(writer.reference+":"+writer.revision);
  await expect(dialog).toContainText("Локально · writer · версия "+writer.revision);
  return {dialog,field,submit:button(dialog,"Запустить эксперимент")};
}

test("choosing a local candidate and a separate judge sends their pinned versions",async ({page},info)=>{
  await withEvalModels(async ({store,origin,writer,judge,prompt,complete,calls,connect})=>{
    const disabled=connect("Выключенное подключение","legacy");
    store.modelConnections.update("default",disabled.id,{revision:1,enabled:false},"admin");
    store.modelConnections.limits("default",{budgetMicros:100000,runMicros:50000},"admin");
    store.modelConnections.create("default",{name:"Внешняя проверка",provider:"openai-compatible",
      endpoint:"https://provider.invalid/v1",model:"remote",apiKey:"synthetic-only",budgetMicros:100000,inputMicros:1,outputMicros:2},"admin");
    const {dialog,field,submit}=await open(page,origin,writer,prompt);
    await expect(field.locator("option")).toHaveCount(3);
    await expect(field).not.toContainText("Внешняя проверка");
    await expect(field).not.toContainText("Выключенное подключение");
    await field.selectOption("");
    await expect(dialog.getByLabel("Модель",{exact:true})).toHaveValue("");
    await field.selectOption(writer.reference+":1");
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await page.screenshot({path:info.outputPath("eval-local-candidate.png"),scale:"css"});
    const response=posted(page);
    await submit.click();
    const created=await response;
    expect(created.request().postDataJSON().model).toBe(writer.reference+":1");
    expect(created.status()).toBe(201);
    const trial=await created.json();
    expect(trial.model).toBe(writer.reference);
    await expect(dialog).toHaveCount(0);
    await complete();
    await page.reload();
    const source=page.getByRole("combobox",{name:"Источник оценки",exact:true});
    await expect(source.locator("option")).toHaveCount(3);
    await source.selectOption(judge.reference+":1");
    await expect(page.locator(".eval-judge-bar")).toContainText("Локально · judge · версия 1");
    await source.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
    expect(await source.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1)).toBe(true);
    await page.screenshot({path:info.outputPath("eval-local-judge.png"),scale:"css"});
    const judgment=posted(page,"/"+trial.id+"/judge");
    await button(page,"Запустить судью").click();
    const accepted=await judgment;
    expect(accepted.request().postDataJSON().model).toBe(judge.reference+":1");
    expect(accepted.ok()).toBe(true);
    await complete();
    expect(store.getEvalExperiment(trial.id).qualityScore).toBe(93);
    expect(calls).toEqual(["writer","judge"]);
  });
});

test("a candidate rotation after selection cannot silently change the model",async ({page})=>{
  await withEvalModels(async ({store,origin,writer,prompt,calls})=>{
    const {submit,dialog}=await open(page,origin,writer,prompt);
    await page.route("**"+path,async route=>{
      store.modelConnections.update("default",writer.id,{revision:1,enabled:true},"admin");
      await route.continue();
    },{times:1});
    const response=posted(page);
    await submit.click();
    const rejected=await response;
    expect(rejected.request().postDataJSON().model).toBe(writer.reference+":1");
    expect(rejected.ok()).toBe(false);
    await expect(dialog.getByRole("alert").first()).toBeVisible();
    expect(store.db.prepare("SELECT id FROM eval_experiments").all()).toHaveLength(0);
    expect(calls).toEqual([]);
  });
});

test("a judge rotation between selection and POST leaves the answer unjudged",async ({page})=>{
  await withEvalModels(async ({store,origin,writer,judge,agent,prompt,dataset,complete,calls})=>{
    const trial=store.createEvalExperiment({name,agentId:agent.id,promptId:prompt.id,promptVersion:1,
      datasetId:dataset.id,model:writer.reference});
    await complete();
    await page.goto(origin+"/#evals");
    const source=page.getByRole("combobox",{name:"Источник оценки",exact:true});
    await source.selectOption(judge.reference+":1");
    const suffix="/"+trial.id+"/judge";
    await page.route("**"+path+suffix,async route=>{
      store.modelConnections.update("default",judge.id,{revision:1,enabled:true},"admin");
      await route.continue();
    },{times:1});
    const response=posted(page,suffix);
    await button(page,"Запустить судью").click();
    const rejected=await response;
    expect(rejected.request().postDataJSON().model).toBe(judge.reference+":1");
    expect(rejected.ok()).toBe(false);
    await expect(page.locator(".evals-error")).toBeVisible();
    expect(store.getEvalExperiment(trial.id).items[0].judgeRunId).toBeNull();
    expect(calls).toEqual(["writer"]);
  });
});

test("changing only the prompt keeps the chosen source and model",async ({page})=>{
  await withEvalModels(async ({store,origin,writer,judge,prompt,calls})=>{
    store.createPromptVersion(prompt.id,{content:"Проверьте каждый ряд."});
    const {dialog,field}=await open(page,origin,writer,prompt);
    const version=dialog.getByRole("combobox",{name:"Версия инструкции"});
    await field.selectOption(judge.reference+":1");
    await version.selectOption(prompt.id+":2");
    await expect(field).toHaveValue(judge.reference+":1");
    await field.selectOption("");
    const worker=dialog.getByLabel("Модель",{exact:true});
    await worker.fill("worker-test");
    await version.selectOption(prompt.id+":1");
    await expect(worker).toHaveValue("worker-test");
    expect(calls).toEqual([]);
  });
});

test("a background refresh cannot advance a draft connection or its dataset label",async ({page})=>{
  await withEvalModels(async ({store,origin,writer,prompt,dataset,agent,calls})=>{
    await page.clock.install();
    store.createPromptVersion(prompt.id,{content:"Проверьте каждый ряд."});
    store.createEvalExperiment({name:"Фоновый запуск",agentId:agent.id,promptId:prompt.id,
      promptVersion:1,datasetId:dataset.id,model:writer.reference});
    const {dialog,field,submit}=await open(page,origin,writer,prompt);
    store.createEvalDatasetVersion(dataset.id,{examples:[{input:"Сколько рядов?",requiredTerms:["3"]}]});
    const reloaded=page.waitForResponse(r=>r.url().endsWith("/api/v1/evals") && r.status()===200);
    await page.clock.fastForward(4500);
    await reloaded;
    const examples=dialog.getByRole("combobox",{name:"Набор примеров"});
    await expect(examples.locator("option:checked")).toContainText("v1");
    store.modelConnections.update("default",writer.id,{revision:1,enabled:true},"admin");
    await page.clock.fastForward(16_000);
    await expect(field.locator("option[value$=':2']")).toHaveCount(1);
    await expect(submit).toBeDisabled();
    await expect(dialog.getByRole("alert").filter({hasText:"Выберите модель заново"})).toBeVisible();
    await dialog.getByRole("combobox",{name:"Версия инструкции"}).selectOption(prompt.id+":2");
    await expect(submit).toBeDisabled();
    await expect(field).toHaveValue("missing");
    await expect(examples.locator("option:checked")).toContainText("v1");
    await field.selectOption(writer.reference+":2");
    await expect(submit).toBeEnabled();
    await expect(dialog).toContainText("Локально · writer · версия 2");
    expect(calls).toEqual([]);
  });
});
