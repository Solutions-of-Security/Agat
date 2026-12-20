import { test,expect } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";

const name="Лимиты расходов проекта";

async function editor(page,origin) {
  await page.goto(origin+"/#models");
  await page.locator("summary").filter({hasText:name}).click();
  const form=page.getByRole("form",{name,exact:true});
  return {form,total:form.getByLabel("Всего на проект, $"),run:form.getByLabel("На один запуск, $"),
    submit:form.getByRole("button",{name:"Сохранить лимиты",exact:true}),
    reload:page.getByRole("button",{name:"Повторить загрузку",exact:true})};
}

const limits=store=>{
  const {budgetMicros,runMicros,budgetRevision}=store.modelConnections.summary("default");
  return {budgetMicros,runMicros,budgetRevision};
};

test("two budget forms cannot overwrite a newer project decision even with the same initial values",async ({page},info)=>{
  await withRemote(async ({origin,store})=>{
    const first=await editor(page,origin);
    const second=await page.context().newPage();
    try {
      const other=await editor(second,origin);
      await expect(first.form).toContainText("Версия 0");
      await expect(first.submit).toBeDisabled();
      await other.total.fill("1700");
      await other.run.fill("300");
      for (const input of ["1e-6","1.0000001","2000,000001","-0","0,0000009"]) {
        await first.total.fill(input);
        await expect(first.submit).toBeDisabled();
      }
      await first.total.fill("0,000001");
      await first.run.fill("0.000002");
      await expect(first.form).toContainText("больше лимита проекта");
      await expect(first.submit).toBeDisabled();
      await first.run.fill("0.000001");
      await first.submit.click();
      await expect(page.getByText("Лимиты обновлены.",{exact:true})).toBeVisible();
      await expect(first.form).toContainText("Версия 1");
      await expect(first.submit).toBeDisabled();
      const saved={budgetRevision:1,budgetMicros:1,runMicros:1};
      expect(limits(store)).toEqual(saved);
      await other.submit.click();
      await expect(second.getByText(/Лимиты проекта изменились/)).toBeVisible();
      await expect(other.total).toHaveValue("0,000001");
      await expect(other.run).toHaveValue("0,000001");
      await expect(other.submit).toBeDisabled();
      expect(limits(store)).toEqual(saved);
      await other.total.fill("1.000001");
      await other.run.fill("0");
      await expect(other.form).toContainText("Новые платные вызовы будут заблокированы");
      expect(await other.form.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      await other.form.evaluate(el=>el.scrollIntoView({block:"center",behavior:"instant"}));
      await other.form.screenshot({path:info.outputPath("project-limits.png"),scale:"css",animations:"disabled"});
      await other.submit.click();
      await expect(other.form).toContainText("Версия 2");
      expect(limits(store)).toEqual({budgetRevision:2,budgetMicros:1_000_001,runMicros:0});
    } finally { await second.close(); }
  });
});

for (const issue of ["lost","stale","amount","conflict"]) test("budget update requires verified values after "+issue,async ({page})=>{
  await withRemote(async ({origin,store})=>{
    const {form,total,run,submit,reload}=await editor(page,origin);
    await total.fill("0.5");
    await run.fill("0,3");
    const writes=[];
    if (issue==="conflict") store.modelConnections.limits("default",{revision:0,budgetMicros:7,runMicros:4},"admin");
    await page.route("**/api/v1/model-budgets",async route=>{
      writes.push(route.request().postDataJSON());
      if (issue!=="lost") return route.continue();
      const response=await route.fetch();
      expect(response.status()).toBe(200);
      return route.fulfill({status:204});
    });
    let alter=true;
    await page.route("**/api/v1/model-connections",async route=>{
      if (!alter) return route.continue();
      const response=await route.fetch();
      const json=await response.json();
      if (issue==="amount") json.runMicros=6;
      else Object.assign(json,{budgetRevision:0,budgetMicros:0,runMicros:0});
      return route.fulfill({response,json});
    });
    await submit.click();
    await expect(reload).toBeVisible();
    await expect(page.getByText("Лимиты обновлены.",{exact:true})).toHaveCount(0);
    await expect(submit).toBeDisabled();
    const real=limits(store);
    expect(real.budgetRevision).toBe(1);
    alter=false;
    await reload.click();
    await expect(form).toContainText("Версия 1");
    await expect(total).toHaveValue(issue==="conflict"?"0,000007":"0,5");
    await expect(run).toHaveValue(issue==="conflict"?"0,000004":"0,3");
    await expect(submit).toBeDisabled();
    expect(writes).toEqual([{revision:0,budgetMicros:500000,runMicros:300000}]);
    expect(limits(store)).toEqual(real);
  });
});

test("an unsent change reloads both real amounts even when the budget version stays the same",async ({page})=>{
  await withRemote(async ({origin,store})=>{
    store.modelConnections.limits("default",{revision:0,budgetMicros:1_000_000,runMicros:200_000},"admin");
    const {form,total,run,submit,reload}=await editor(page,origin);
    await total.fill("3");
    await run.fill("0,9");
    let calls=0;
    await page.route("**/api/v1/model-budgets",async route=>{calls++;return route.abort();});
    await submit.click();
    await expect(reload).toBeVisible();
    await expect(submit).toBeDisabled();
    await reload.click();
    await expect(total).toBeEnabled();
    await expect(reload).toHaveCount(0);
    await expect(form).toContainText("Версия 1");
    await expect(total).toHaveValue("1");
    await expect(run).toHaveValue("0,2");
    await expect(submit).toBeDisabled();
    expect(calls).toBe(1);
    expect(limits(store)).toEqual({budgetRevision:1,budgetMicros:1_000_000,runMicros:200_000});
  });
});

test("a server without versioned budgets cannot enable an unguarded write",async ({page})=>{
  await withRemote(async ({origin,store})=>{
    await page.route("**/api/v1/model-connections",async route=>{
      const response=await route.fetch();
      const json=await response.json();
      delete json.budgetRevision;
      return route.fulfill({response,json});
    });
    const {form}=await editor(page,origin);
    await expect(page.getByText(/Нет действующей версии лимитов/)).toBeVisible();
    await expect(form).toHaveCount(0);
    expect(limits(store).budgetRevision).toBe(0);
  });
});
