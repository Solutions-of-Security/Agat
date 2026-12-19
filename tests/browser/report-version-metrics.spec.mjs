import { expect } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { getInternalReportPack } from "../../apps/coordinator/dist/process-packs.js";
import { normalizeProductUsageEvent, productUsageFactKey, PRODUCT_USAGE_SCHEMA } from "../../apps/coordinator/dist/product-usage.js";
import { routedTest as test } from "./isolated-coordinator.mjs";

const endpoint = "**/process-packs/internal-report/usage?*";
const sha = input => createHash("sha256").update(input).digest("hex");

function sample(store, version, minutes, decision = "accepted") {
  const taskId=randomUUID(), runId=randomUUID(), artifactId=randomUUID();
  const start=Date.now()-12*3600000;
  const definition={ packId:"internal-report", packVersion:version, processId:randomUUID(), processVersion:1,
    graphSha256:sha("example-"+version) };
  function append(name, offset, data) {
    const recordedAt=new Date(start+offset*60000).toISOString();
    const event=normalizeProductUsageEvent({schemaVersion:PRODUCT_USAGE_SCHEMA, eventId:randomUUID(), projectId:"default",
      scenario:"internal_report", sample:"test", cohortId:null, participantKey:null, taskId,
      execution:{kind:"local",requestedModelSetSha256:null}, name, data, definition, occurredAt:recordedAt, recordedAt,
      source:name==="scenario_started"?"client":"server" });
    store.db.prepare(`INSERT INTO product_usage_events
      (project_id,event_id,task_id,name,sample,cohort_id,recorded_at,fact_sha256,request_key,run_id,event_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run("default",event.eventId,taskId,name,"test","",recordedAt,sha(productUsageFactKey(event)),
        null,data.runId ?? null,JSON.stringify(event));
  }
  append("scenario_started",0,{entryPoint:"pack"});
  if (!minutes) return;
  append("run_submitted",1,{runId,replayOfRunId:null});
  if (decision==="cancelled" || decision==="failed") {
    append("run_completed",2,{runId,status:decision});
    return;
  }
  if (decision!=="missing") append("run_completed",2,{runId,status:"completed"});
  if (decision==="unreviewed") return;
  append("outcome_recorded",minutes,{decision:decision==="missing"?"accepted":decision,revision:1,decisionId:randomUUID(),runId,artifactId});
}

async function open(page,{store,base}) {
  const pack=getInternalReportPack(4);
  const collection=store.createKnowledgeCollection({name:"Example",embeddingModel:pack.defaults.embeddingModel});
  store.installProcessPack(pack.id,{version:4,manifestSha256:pack.manifestSha256,model:pack.defaults.model,
    knowledgeCollectionIds:[collection.id]});
  return showUsage(page,base);
}

async function showUsage(page,base) {
  await page.goto(base+"/#processes?packId=internal-report");
  const dialog=page.getByRole("dialog",{name:"Новый процесс"});
  await dialog.getByText("От начала до принятия",{exact:true}).click();
  const calculate=dialog.getByRole("button",{name:"Рассчитать показатели"});
  const panel=dialog.getByRole("region",{name:"Версии отчёта"});
  return {calculate,panel,dialog};
}

test("compare versions on coordinator data and apply an exact target without another request",async ({page,recovery}, info)=>{
  const {store}=recovery;
  sample(store,4,10); sample(store,4,18); sample(store,4,5,"rework_requested"); sample(store,4,0);
  sample(store,3,24); sample(store,3,15,"rejected");
  let reads=0;
  page.on("request",req=>{if (new URL(req.url()).pathname.endsWith("/internal-report/usage")) reads++;});
  const {calculate,panel,dialog}=await open(page,recovery);
  expect(reads).toBe(0);
  await calculate.click();
  const four=panel.getByRole("article",{name:"Версия 4"}), three=panel.getByRole("article",{name:"Версия 3"});
  await expect(four).toContainText("3 из 3");
  await expect(four).toContainText("2 из 4");
  await expect(four).toContainText("18 мин");
  await expect(four).toContainText("Медиана 10 мин");
  await expect(three).toContainText("отклонено — 1");
  const input=panel.getByLabel("Цель по p95, мин");
  await input.fill("18");
  await expect(four).toContainText("В пределах цели");
  await expect(three).toContainText("Выше цели на 6 мин");
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  if (info.project.name.includes("mobile")) {
    await four.screenshot({path:info.outputPath("version-4.png")});
    await three.screenshot({path:info.outputPath("version-3.png")});
  } else await panel.screenshot({path:info.outputPath("report-versions.png")});
  await four.getByText("Проверки и согласование",{exact:false}).click();
  await expect(four).toContainText("Автоматическая проверка");
  await expect(four).toContainText("Разрешение сохранить отчёт");
  // These fixtures have observed submissions but no linked operational records.
  await expect(four).toContainText("Доля отказов среди решений — нет данных");
  await expect(four.getByRole("listitem").filter({hasText:"Нет подтверждения"})).toHaveText(["Нет подтверждения 3","Нет подтверждения 3"]);
  await input.fill("-1");
  await expect(input).toHaveAttribute("aria-invalid","true");
  await expect(panel).not.toContainText("Выше цели");
  await input.fill("17");
  await expect(four).toContainText("Выше цели");
  expect(reads).toBe(1);
  await dialog.getByLabel("Выборка").selectOption("demo");
  await expect(panel).toHaveCount(0);
  await calculate.click();
  await expect(dialog).toContainText("нет начатых задач");
  await dialog.getByLabel("Выборка").selectOption("test");
  await calculate.click();
  await expect(input).toHaveValue("");
});

test("missing completion, malformed aggregates and partial responses do not confirm a target",async ({page,recovery})=>{
  sample(recovery.store,4,12);
  sample(recovery.store,4,7,"missing");
  const {calculate,panel,dialog}=await open(page,recovery);
  await calculate.click();
  await expect(panel).toContainText("Неполная история");
  await panel.getByLabel("Цель по p95, мин").fill("20");
  await expect(panel).toContainText("Цель не оценена");
  for (const issue of ["missing","wrong","partial","operations","facts"]) {
    await page.route(endpoint,async route=>{
      const response=await route.fetch();
      const json=await response.json();
      if (issue==="missing") delete json.coverage.incomplete7dRate;
      if (issue==="facts") json.packOutcomes.versions[0].factChecks.errorFound=1;
      if (issue==="operations") json.packOutcomes.versions[0].operations.approvals.rejected=3;
      if (issue==="wrong") json.packOutcomes.versions[0].accepted=100;
      await route.fulfill({status:issue==="partial"?206:200,json});
    },{times:1});
    await calculate.click();
    await expect(dialog).toContainText("Повторите расчёт.");
    await expect(panel).toHaveCount(0);
  }
  await calculate.click();
  await expect(panel).toContainText("Неполная история");
});

test("approval rejections use decisions as denominator and show missing outcomes separately",async ({page,recovery},info)=>{
  sample(recovery.store,4,6,"rejected");
  sample(recovery.store,4,8,"cancelled");
  sample(recovery.store,4,7,"failed");
  const {calculate,panel}=await open(page,recovery);
  await page.route(endpoint,async route=>{
    const response=await route.fetch();
    const json=await response.json();
    json.packOutcomes.versions[0].operations={
      attempts:3,
      checks:{validated:2,reviewRequired:1,fieldError:0,calculationError:0,evidenceError:0,unknown:0},
      approvals:{approved:1,rejected:1,unknown:1},
    };
    await route.fulfill({json});
  },{times:1});
  await calculate.click();
  const four=panel.getByRole("article",{name:"Версия 4"});
  const control=four.getByText("Проверки и согласование",{exact:false});
  await control.focus();
  await page.keyboard.press("Enter");
  await expect(four.getByRole("heading",{name:"Разрешение сохранить отчёт"})).toBeVisible();
  await expect(four.getByText(/Доля отказов/)).toContainText(/50\s*%/);
  await expect(four.getByRole("listitem").filter({hasText:"Нужны дополнительные данные"})).toHaveText("Нужны дополнительные данные 1");
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await four.locator(".report-operations__groups").screenshot({path:info.outputPath("checks-and-approvals.png")});
});

test("switching versions belongs to the project even in an empty sample",async ({page,recovery},info)=>{
  const {store,base}=recovery;
  const first=getInternalReportPack(1), second=getInternalReportPack(2);
  const install={version:1,manifestSha256:first.manifestSha256};
  const update={version:2,manifestSha256:second.manifestSha256};
  const {installation}=store.installProcessPack(first.id,{...install,model:first.defaults.model});
  store.installProcessPack(second.id,{...update,model:second.defaults.model,knowledgeCollectionIds:installation.knowledgeCollectionIds});
  const third=getInternalReportPack(3);
  const latest={version:3,manifestSha256:third.manifestSha256};
  store.installProcessPack(first.id,{...latest,model:third.defaults.model,knowledgeCollectionIds:installation.knowledgeCollectionIds});
  for (const [previous,target] of [[install,update],[update,latest],[latest,install]]) {
    store.activateProcessPack(first.id,{...target,expectedActiveManifestSha256:previous.manifestSha256});
  }
  const {calculate,dialog}=await showUsage(page,base);
  await calculate.click();
  await expect(dialog).toContainText("нет начатых задач");
  const section=dialog.getByRole("region",{name:"Изменения пакета в проекте"});
  await expect(section).toContainText("по всему проекту");
  await expect(section).toContainText("С v3 на v1 · 1");
  await expect(section).toContainText("С v1 на v2 · 1");
  await expect(section).toContainText("С v2 на v3 · 1");
  const value=label=>section.getByText(label,{exact:true}).locator("..").locator("dd").first();
  await expect(value("Отзывы публикаций")).toHaveText("0");
  expect(await section.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await section.screenshot({path:info.outputPath("project-changes.png")});
  await dialog.getByLabel("Выборка",{exact:true}).selectOption("demo");
  await expect(section).toHaveCount(0);
  await calculate.click();
  await expect(value("Возвраты на более раннюю версию")).toHaveText("1");
  await expect(value("Обновления до новой версии")).toHaveText("2");
  store.db.prepare("UPDATE events SET data_json='{}' WHERE type='process.pack.activated'").run();
  await calculate.click();
  await expect(value("Возвраты на более раннюю версию")).toHaveText("Нет данных");
  await expect(value("Отзывы публикаций")).toHaveText("0");
  await expect(section).toContainText("Часть истории не удалось подтвердить");
});

test("the project block distinguishes a withdrawn publication from a version switch",async ({page,recovery})=>{
  sample(recovery.store,4,10);
  const {calculate,panel,dialog}=await open(page,recovery);
  const section=dialog.getByRole("region",{name:"Изменения пакета в проекте"});
  for (const scenario of ["withdrawn","invalid","legacy"]) {
    await page.route(endpoint,async route=>{
      const response=await route.fetch();
      const json=await response.json();
      if (scenario==="legacy") delete json.projectChanges;
      else json.projectChanges={switches:[],withdrawals:[{version:1,count:scenario==="withdrawn"?2:-1}]};
      await route.fulfill({json});
    },{times:1});
    await calculate.click();
    if (scenario==="withdrawn") {
      await expect(section).toContainText("Версия 1 · 2");
      await expect(section.getByText("Возвраты на более раннюю версию").locator("..").locator("dd")).toHaveText("0");
    } else if (scenario==="invalid") {
      await expect(dialog).toContainText("Повторите расчёт.");
      await expect(panel).toHaveCount(0);
      await expect(section).toHaveCount(0);
    } else {
      await expect(panel).toBeVisible();
      await expect(section).toHaveCount(0);
    }
  }
});

test("the v1 runs dialog keeps labels readable for tasks started on another version",async({page,recovery},info)=>{
  const {store,base}=recovery;
  const pack=getInternalReportPack(1);
  store.installProcessPack(pack.id,{version:1,manifestSha256:pack.manifestSha256,model:pack.defaults.model});
  sample(store,3,15);
  await page.goto(base+"/#runs");
  await page.getByRole("button",{name:"Отчёты",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Отчёты по документам"});
  await dialog.getByText("От начала до принятия",{exact:true}).click();
  await dialog.getByRole("button",{name:"Рассчитать показатели"}).click();
  const totals=dialog.getByRole("region",{name:"Результаты наблюдения"});
  const chart=totals.locator(".report-metrics__summary");
  await expect(chart.getByText("Начато задач")).toBeVisible();
  const widths=await chart.locator("dt").evaluateAll(items=>items.map(item=>item.getBoundingClientRect().width));
  expect(widths).toHaveLength(6);
  expect(Math.min(...widths)).toBeGreaterThan(90);
  await expect(totals.getByRole("article",{name:"Версия 3"})).toBeVisible();
  expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await chart.screenshot({path:info.outputPath("runs-funnel.png")});
});

test("human review shows both denominators, uncertain verdicts and unavailable receipts",async ({page,recovery},info)=>{
  for (let i=0;i<4;i++) sample(recovery.store,4,10);
  for (const status of ["rejected","rework_requested","unreviewed","failed"]) sample(recovery.store,4,10,status);
  sample(recovery.store,3,10);
  sample(recovery.store,2,0);
  const {calculate,panel}=await open(page,recovery);
  const facts = version => panel.getByRole("article",{name:"Версия "+version}).locator(".report-fact-counts");
  const heading="Проверка фактов человеком";
  await page.route(endpoint,async route=>{
    const json=await (await route.fetch()).json();
    json.packOutcomes.versions.find(row=>row.version===4).factChecks={
      noErrorFound:2,errorFound:1,inconclusive:1,unassessed:1,unknown:1,
    };
    await route.fulfill({json});
  },{times:1});
  await calculate.click();
  const four=facts(4);
  await four.getByText(heading).focus();
  await page.keyboard.press("Enter");
  const version=panel.getByRole("article",{name:"Версия 4"});
  await expect(version).toContainText("7 из 8");
  await expect(version).toContainText("4 из 8");
  await expect(version).toContainText("Проверено — 6, на доработке — 1, отклонено — 1");
  const ratios=four.locator(".report-fact-counts__groups p");
  await expect(ratios).toHaveText(["50 % · 3 из 6","33,3 % · 1 из 3"]);
  await expect(four.getByRole("listitem")).toHaveText(["Ошибок не обнаружено 2","Есть фактическая ошибка 1",
    "Проверить не удалось 1","Без оценки 1","Не удалось подтвердить запись 1"]);
  expect(await four.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await four.screenshot({path:info.outputPath("fact-counts.png")});
  const three=facts(3);
  await three.getByText(heading).click();
  await expect(three.locator(".report-fact-counts__groups p")).toHaveText(["0 % · 0 из 1","Нет данных"]);
  await expect(three.getByRole("listitem").last()).toHaveText("Не удалось подтвердить запись 1");
  const two=facts(2);
  await two.getByText(heading).click();
  await expect(two.locator(".report-fact-counts__groups p")).toHaveText(["Нет данных","Нет данных"]);
  await page.route(endpoint,async route=>{
    const json=await (await route.fetch()).json();
    for (const row of json.packOutcomes.versions) delete row.factChecks;
    await route.fulfill({json});
  },{times:1});
  await calculate.click();
  await expect(panel).toBeVisible();
  await expect(panel.getByText(heading)).toHaveCount(0);
  await expect(panel.getByRole("article",{name:"Версия 4"})).toContainText("Начато задач — 8");
});
