import { expect, test } from "@playwright/test";
import { withEvalModels } from "./eval-model-fixture.mjs";

// The compact layout uses a native select and a separate refresh button.
async function chooseRecord(page, list, name) {
  const panel = page.locator(list);
  const select = panel.getByRole("combobox");
  const item = panel.getByRole("button", { name });
  await expect(item.or(select).first()).toBeVisible();
  if (await item.isVisible()) {
    await item.click();
    return;
  }
  const option = select.locator("option").filter({ hasText: name });
  const id = await option.getAttribute("value");
  if (await select.inputValue() !== id) await select.selectOption(id);
  else if (list === ".evals-list") {
    // A failed refresh replaces the list with a retry button.
    return panel.getByRole("button", { name: "Обновить проверку" }).click();
  }
  await expect(select).toHaveValue(id);
}

for (const side of ["writer","judge","both"]) test("a previous score explains the changed "+side,async ({page},info)=>{
  await withEvalModels(async ({store,origin,writer,judge,calls,prepare})=>{
    const result=await prepare();
    const score=page.locator(".eval-detail__score");
    const notice=page.getByRole("alert").filter({hasText:"Инструкцию пока нельзя применить"});
    await page.goto(origin+"/#evals");
    await expect(score.locator("strong")).toHaveText("93");
    await expect(score).toContainText("Балл из 100");
    await expect(notice).toHaveCount(0);
    const rotate=c=>store.modelConnections.update("default",c.id,{revision:c.revision,enabled:true},"admin");
    if (side!=="judge") rotate(writer);
    if (side!=="writer") rotate(judge);
    await page.reload();
    await expect(notice).toBeVisible();
    await expect(score.locator("strong")).toHaveText("93");
    await expect(score).toContainText("Прежний балл");
    await expect(page.locator(".evals-summary")).toContainText("Прежний балл");
    expect((await notice.innerText()).includes("подключения модели")).toBe(side!=="judge");
    expect((await notice.innerText()).includes("подключение модели-судьи")).toBe(side!=="writer");
    await expect(notice).toContainText("новый эксперимент");
    await notice.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
    expect(await notice.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1 && el.scrollWidth<=el.clientWidth+1)).toBe(true);
    if (side==="both") {
      await page.locator(".eval-detail__head").evaluate(el=>el.scrollIntoView({block:"start",behavior:"instant"}));
      await expect(score).toBeInViewport({ratio:0.99});
      await expect(notice).toBeInViewport({ratio:0.99});
      await page.screenshot({path:info.outputPath("eval-changed-models.png"),scale:"css"});
    }
    expect(store.getEvalExperiment(result.id).gates.overall).not.toBe("pass");
    if (side==="judge") {
      await expect(notice).toContainText("вручную");
      store.reviewEvalItem(result.items[0].id,{overallScore:96,rationale:"Подтверждено вручную"},"default","operator");
      await page.reload();
      await expect(score.locator("strong")).toHaveText("96");
      await expect(score).toContainText("Балл из 100");
      await expect(notice).toHaveCount(0);
      expect(store.getEvalExperiment(result.id).gates.overall).toBe("pass");
    } else {
      await expect(notice).not.toContainText("вручную");
    }
    expect(calls).toEqual(["writer","judge"]);
  });
});

test("a missing candidate receipt requires a fresh experiment",async ({page})=>{
  await withEvalModels(async ({store,origin,calls,prepare})=>{
    const trial=await prepare();
    expect(store.db.prepare("DELETE FROM model_calls WHERE run_id=?").run(trial.items[0].runId).changes).toBe(1);
    await page.goto(origin+"/#evals");
    const notice=page.getByRole("alert").filter({hasText:"Исходный результат не подтверждён"});
    await expect(notice).toContainText("нужен новый эксперимент");
    const history=store.getEvalExperiment(trial.id);
    expect(history.gates.overall).not.toBe("pass");
    const score=page.locator(".eval-detail__score");
    if (history.candidateEvidence==="unverified") {
      await expect(score.locator("strong")).toHaveText("93");
      await expect(score).toContainText("Прежний балл");
    } else {
      expect(history.items[0].candidateError).toBeTruthy();
      await expect(score.locator("strong")).toHaveText("N/A");
    }
    await expect(notice).not.toContainText("вручную");
    expect(calls).toEqual(["writer","judge"]);
  });
});

test("a missing judge receipt blocks the grade until a manual review",async ({page})=>{
  await withEvalModels(async ({store,origin,calls,prepare})=>{
    const trial=await prepare();
    const item=trial.items[0];
    expect(store.db.prepare("DELETE FROM model_calls WHERE run_id=?").run(item.judgeRunId).changes).toBe(1);
    await page.goto(origin+"/#evals");
    const notice=page.getByRole("alert").filter({hasText:"Оценку судьи подтвердить не удалось"});
    await expect(notice).toContainText("вручную");
    await expect(page.locator(".eval-detail__score strong")).toHaveText("N/A");
    expect(store.getEvalExperiment(trial.id).gates.overall).not.toBe("pass");
    store.reviewEvalItem(item.id,{overallScore:92,rationale:"Проверено вручную"},"default","operator");
    await page.reload();
    await expect(page.locator(".eval-detail__score strong")).toHaveText("92");
    await expect(notice).toHaveCount(0);
    expect(store.getEvalExperiment(trial.id).gates.overall).toBe("pass");
    expect(calls).toEqual(["writer","judge"]);
  });
});

test("a newer verdict also withdraws the obsolete activation from the registry",async ({page})=>{
  await withEvalModels(async ({store,origin,judge,writer,agent,prompt,dataset,calls,prepare,complete})=>{
    store.createEvalExperiment({name:"Первый вариант",agentId:agent.id,promptId:prompt.id,
      promptVersion:1,datasetId:dataset.id,model:writer.reference});
    await complete();
    store.createPromptVersion(prompt.id,{content:"Пересчитайте все места."});
    await prepare(2);
    await page.goto(origin+"/#evals");
    const registry=async()=>{
      await page.getByRole("tab",{name:/Инструкции/}).click();
      await chooseRecord(page, ".registry-list", /Редактор сводки/);
      return page.locator(".registry-versions article").filter({hasText:"Пересчитайте все места."});
    };
    const version=await registry();
    await expect(version.getByRole("button",{name:/Активировать ·/})).toBeEnabled();
    await page.getByRole("tab",{name:/Проверки/}).click();
    // Rotate between the summary and the detail request.
    await page.route("**/api/v1/evals", async route=>{
      const response=await route.fetch();
      store.modelConnections.update("default",judge.id,{revision:judge.revision,enabled:true},"admin");
      await route.fulfill({response});
    },{times:1});
    const card=name=>page.locator(".evals-list").getByRole("button",{name});
    await chooseRecord(page, ".evals-list", /Сводка по залу/);
    await expect(page.getByRole("alert").filter({hasText:"подключение модели-судьи"})).toBeVisible();
    await expect(card(/Сводка по залу/).locator(".eval-status--pass")).toHaveCount(0);
    await expect(page.locator(".evals-summary")).toContainText("Успешных · 1");
    await expect((await registry()).getByRole("button",{name:/Активировать/})).toHaveCount(0);
    await page.getByRole("tab",{name:/Проверки/}).click();
    await chooseRecord(page, ".evals-list", /Первый вариант/);
    await expect(page.locator(".eval-detail__head")).toContainText("Первый вариант");
    await expect((await registry()).getByRole("button",{name:/Активировать/})).toHaveCount(0);
    expect(calls).toEqual(["writer","writer","judge"]);
  });
});

test("a failed detail request cannot restore a prior pass and retries only reads",async ({page})=>{
  await withEvalModels(async ({store,origin,judge,calls,prepare})=>{
    const result=await prepare();
    await page.goto(origin+"/#evals");
    await expect(page.locator(".eval-detail__score strong")).toHaveText("93");
    store.modelConnections.update("default",judge.id,{revision:judge.revision,enabled:true},"admin");
    await page.route("**/api/v1/evals/experiments/"+result.id,
      route=>route.fulfill({status:503,json:{error:"Нет ответа"}}),{times:1});
    await chooseRecord(page, ".evals-list", /Сводка по залу/);
    const retry=page.getByRole("button",{name:/Повторить/});
    await expect(retry).toBeVisible();
    await expect(page.locator(".evals-list .eval-status--pass")).toHaveCount(0);
    await expect(page.locator(".evals-summary")).not.toContainText("Успешных · 1");
    await retry.click();
    await expect(page.locator(".eval-detail__score")).toContainText("Прежний балл");
    await expect(page.getByRole("alert").filter({hasText:"подключение модели-судьи"})).toBeVisible();
    expect(calls).toEqual(["writer","judge"]);
  });
});

test("a second selection keeps activation paused until its detail arrives",async ({page})=>{
  await withEvalModels(async ({store,origin,prompt,prepare})=>{
    store.createPromptVersion(prompt.id,{content:"Пересчитайте все места."});
    const trial=await prepare(2);
    await page.goto(origin+"/#evals");
    await expect(page.locator(".eval-detail__score strong")).toHaveText("93");
    const {promise:released,resolve:release}=Promise.withResolvers();
    let requested=0;
    await page.route("**/api/v1/evals/experiments/"+trial.id,async route=>{
      requested++;
      await released;
      await route.continue().catch(()=>{ /* first request was cancelled */ });
    });
    const activate=page.locator(".registry-versions article").filter({hasText:"Пересчитайте все места."})
      .getByRole("button",{name:/Активировать ·/});
    try {
      await chooseRecord(page, ".evals-list", /Сводка по залу/);
      await expect.poll(()=>requested).toBe(1);
      await chooseRecord(page, ".evals-list", /Сводка по залу/);
      await expect.poll(()=>requested).toBe(2);
      await page.getByRole("tab",{name:/Инструкции/}).click();
      await chooseRecord(page, ".registry-list", /Редактор сводки/);
      await expect(activate).toBeDisabled();
    } finally {
      release();
    }
    await expect(activate).toBeEnabled();
  });
});

test("a temporary background error keeps both manual review criteria",async ({page})=>{
  await withEvalModels(async ({store,origin,agent,prompt,writer,complete})=>{
    const rubric=["answer","style"].map(id=>({id,label:id,description:"Проверено",weight:1}));
    const dataset=store.createEvalDataset({name:"Два критерия",rubric,examples:[{input:"Посчитайте места."}]});
    const input={agentId:agent.id,promptId:prompt.id,promptVersion:1,datasetId:dataset.id,model:writer.reference};
    store.createEvalExperiment({...input,name:"Ручная проверка"});
    await complete();
    store.createEvalExperiment({...input,name:"Проверка в очереди"});
    await page.goto(origin+"/#evals");
    await chooseRecord(page, ".evals-list", /Ручная проверка/);
    await page.getByRole("button",{name:"Оценить",exact:true}).click();
    const dialog=page.getByRole("dialog");
    const fields=dialog.getByRole("spinbutton").or(dialog.getByRole("slider"));
    await expect(fields).toHaveCount(2);
    await fields.first().fill("87");
    await fields.last().fill("94");
    const failed=page.waitForResponse(r=>r.url().endsWith("/evals") && r.status()===503);
    await page.route("**/api/v1/evals",route=>route.fulfill({status:503,json:{error:"Нет ответа"}}),{times:1});
    await failed;
    await expect(dialog.getByRole("alert")).toContainText("Нет ответа");
    await expect(fields).toHaveCount(2);
    await expect(fields.first()).toHaveValue("87");
    await expect(fields.last()).toHaveValue("94");
  });
});
