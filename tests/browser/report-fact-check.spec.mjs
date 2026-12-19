import { expect } from "@playwright/test";
import { tsImport } from "tsx/esm/api";
import { routedTest as test } from "./isolated-coordinator.mjs";

const {completedOfficeReport}=await tsImport("../../apps/coordinator/test/business-report-office-fixtures.ts",import.meta.url);
const click=(root,name)=>root.getByRole("button",{name,exact:true}).click();
const radio=(root,name)=>root.getByRole("radio",{name,exact:true});

async function open(page,{store,base}) {
  const {canonical,runId}=completedOfficeReport(store);
  await page.goto(base+"/#runs/"+runId);
  const panel=page.locator(".report-review");
  await expect(panel.getByText("Решение ещё не сохранено",{exact:true})).toBeVisible();
  return {panel,runId,artifactId:canonical.id,url:"**/artifacts/"+canonical.id+"/decisions",read:()=>store.getBusinessReportDecisions(canonical.id)};
}

test("check facts on a rework request, retry a lost response and keep both historical decisions",async({page,recovery},info)=>{
  const {panel,url,read}=await open(page,recovery);
  const writes=[];
  await page.route(url,async route=>{
    if (route.request().method()!=="POST") return route.continue();
    writes.push(route.request().postDataJSON());
    const response=await route.fetch();
    if (writes.length===1) return route.abort();
    await route.fulfill({response});
  });
  await click(panel,"Нужны исправления");
  const form=panel.getByRole("form",{name:"Запрос исправлений"});
  await expect(radio(form,"Без оценки")).toBeChecked();
  await radio(form,"Есть фактическая ошибка").check();
  await expect(form.getByRole("button",{name:"Сохранить решение"})).toBeDisabled();
  await click(panel,"Нужны исправления");
  await expect(radio(form,"Есть фактическая ошибка")).toBeChecked();
  await click(panel,"Принять отчёт");
  await click(panel,"Нужны исправления");
  await expect(radio(form,"Есть фактическая ошибка")).toBeChecked();
  await form.getByRole("textbox").fill("Сверить июль с источником.");
  const fields=form.getByRole("group",{name:/Проверка фактов/});
  expect(await fields.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await fields.screenshot({path:info.outputPath("fact-picker.png")});
  await click(form,"Сохранить решение");
  await expect(form.getByRole("button",{name:"Повторить сохранение"})).toBeEnabled();
  await expect(radio(form,"Без оценки")).toBeDisabled();
  for (const name of ["Принять отчёт","Нужны исправления","Обновить историю"]) {
    await expect(panel.getByRole("button",{name,exact:true})).toBeDisabled();
  }
  expect(read().revision).toBe(1);
  await click(form,"Повторить сохранение");
  await expect(panel.locator(".report-review__stamp")).toContainText("№1");
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  expect(writes[0].factCheck).toBe("error_found");
  expect(read().revision).toBe(1);
  await click(panel,"Открыть задачу");
  const task=page.getByRole("dialog").filter({hasText:"Требуется ручное исправление"});
  await expect(task.locator(".report-check-result")).toContainText("Есть фактическая ошибка");
  await click(task,"Закрыть");
  await click(panel,"Нужны исправления");
  await expect(radio(form,"Без оценки")).toBeChecked();
  await radio(form,"Есть фактическая ошибка").check();
  await expect(form.getByRole("button",{name:"Сохранить решение"})).toBeDisabled();
  await radio(form,"Проверить не удалось").check();
  await click(form,"Сохранить решение");
  await expect(panel.locator(".report-review__stamp")).toContainText("№2");
  expect(writes[2].requestId).not.toBe(writes[1].requestId);
  expect(writes[2].factCheck).toBe("inconclusive");
  await page.reload();
  await expect(panel.locator(".report-review__stamp")).toContainText("№2");
  await panel.getByText("История решений · 2",{exact:true}).click();
  const rows=panel.getByRole("list",{name:"История решений"}).getByRole("listitem");
  await expect(rows.nth(0)).toContainText("Проверить не удалось");
  await expect(rows.nth(1)).toContainText("Есть фактическая ошибка");
});

test("acceptance alone never asserts a fact check, and adding one changes the request",async({page,recovery})=>{
  const {panel,read}=await open(page,recovery);
  await click(panel,"Принять отчёт");
  const form=panel.getByRole("form",{name:"Принять отчёт"});
  await radio(form,"Ошибок не обнаружено").check();
  await click(form,"Отмена");
  await click(panel,"Принять отчёт");
  await expect(radio(form,"Без оценки")).toBeChecked();
  await click(form,"Сохранить решение");
  await expect(panel.locator(".report-review__stamp")).toContainText("№1");
  expect(read().decisions[0]).not.toHaveProperty("factCheck");
  await click(panel,"Принять отчёт");
  await expect(form.getByRole("button",{name:"Сохранить решение"})).toBeDisabled();
  await radio(form,"Без оценки").focus();
  await page.keyboard.press("ArrowDown");
  await expect(radio(form,"Ошибок не обнаружено")).toBeChecked();
  await click(form,"Сохранить решение");
  await expect(panel.locator(".report-review__stamp")).toContainText("№2");
  await expect(panel.locator(":scope > .report-check-result")).toContainText("Ошибок не обнаружено");
  expect(read().decisions.map(x=>x.factCheck)).toEqual(["no_error_found",undefined]);
});

test("after an unconfirmed request a different check at the same revision needs a fresh identifier",async({page,recovery})=>{
  const {panel,url,read}=await open(page,recovery);
  const writes=[];
  await page.route(url,async route=>{
    if (route.request().method()!=="POST") return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length===1) return route.abort();
    await route.continue();
  });
  await click(panel,"Принять отчёт");
  const form=panel.getByRole("form",{name:"Принять отчёт"});
  await radio(form,"Ошибок не обнаружено").check();
  await click(form,"Сохранить решение");
  await expect(form.getByRole("button",{name:"Повторить сохранение"})).toBeVisible();
  expect(read().revision).toBe(0);
  await click(form,"Отмена");
  await expect(panel).not.toContainText("Не удалось подтвердить сохранение");
  await click(panel,"Принять отчёт");
  await radio(form,"Проверить не удалось").check();
  await click(form,"Сохранить решение");
  await expect(panel.locator(".report-review__stamp")).toContainText("№1");
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual({...writes[0],requestId:writes[1].requestId,factCheck:"inconclusive"});
  expect(writes[1].requestId).not.toBe(writes[0].requestId);
  expect(read().decisions[0].factCheck).toBe("inconclusive");
});

test("only retry the same receipt when the file expires while the form is open",async({page,recovery})=>{
  await page.clock.install();
  const {panel,runId,artifactId,url,read}=await open(page,recovery);
  const writes=[];
  await page.route(url,async route=>{
    if (route.request().method()!=="POST") return route.continue();
    writes.push(route.request().postDataJSON());
    const response=await route.fetch();
    if (writes.length===1) return route.abort();
    await route.fulfill({response});
  });
  await click(panel,"Принять отчёт");
  const form=panel.getByRole("form",{name:"Принять отчёт"});
  await radio(form,"Ошибок не обнаружено").check();
  await click(form,"Сохранить решение");
  await expect(form.getByRole("button",{name:"Повторить сохранение"})).toBeEnabled();
  expect(read().revision).toBe(1);
  const now=new Date().toISOString();
  recovery.store.db.prepare("UPDATE artifacts SET storage_state='deleted',deleted_at=? WHERE id=?").run(now,artifactId);
  recovery.store.db.prepare("UPDATE runs SET updated_at=? WHERE id=?").run(now,runId);
  await page.clock.fastForward(16000);
  await expect(panel).toContainText("Исходный файл сейчас недоступен");
  await expect(radio(form,"Без оценки")).toBeDisabled();
  await click(form,"Повторить сохранение");
  await expect(panel.locator(".report-review__stamp")).toContainText("№1");
  await expect(panel.locator(":scope > .report-check-result")).toContainText("Ошибок не обнаружено");
  await expect(panel.getByRole("button",{name:"Нужны исправления",exact:true})).toBeDisabled();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(read().revision).toBe(1);
});
