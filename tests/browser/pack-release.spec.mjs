import { expect } from "@playwright/test";
import { tsImport } from "tsx/esm/api";
import { readFile,writeFile } from "node:fs/promises";
import { deploymentSnapshot } from "../../apps/coordinator/dist/deployment.js";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { enterLocalIdentity, withLocalIdentityScope } from "../../apps/coordinator/dist/local-identity-context.js";
import { withForms } from "./local-forms.mjs";
import { routedTest as test } from "./isolated-coordinator.mjs";

const { decisionFixture } = await tsImport("../../apps/coordinator/test/pack-decision-fixture.ts",import.meta.url);
const release = "/api/v1/process-packs/internal-report/release/";
const panel = page=>page.getByRole("region",{name:"Выпуск учебного пакета"});
const click = (scope,name)=>scope.getByRole("button",{name,exact:true}).click();
const go = async (page,recovery) => {
  await page.goto(recovery.base+"/#evals?release=internal-report");
  await expect(panel(page)).toBeVisible();
};
function fixture({store}) {
  const config = {...loadConfig(),authMode:"legacy",oidcEnabled:false,temporalEnabled:false,mcpEnabled:false,sandboxEnabled:false};
  const runtime = {mode:"database",connected:true};
  return decisionFixture(store,{}, {runtime, mcpEnabled:false, deployment:deploymentSnapshot(config,{runtime})});
}
async function act(page,name) {
  await click(panel(page),name);
  const dialog = page.getByRole("dialog",{name:name+"?"});
  await expect(dialog).toBeVisible();
  await click(dialog,name);
}
async function fits(scope) {
  expect(await scope.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
}

test("a project reviews and publishes the real teaching example, observes file loss and withdraws it", async ({page,recovery},info) => {
  const {golden,view,preview} = fixture(recovery);
  const writes = [];
  page.on("request",request=>{
    if (request.method()==="POST" && request.url().includes(release+"decisions/")) writes.push(request.postDataJSON());
  });
  await page.goto(recovery.base+"/#processes?packId=internal-report");
  await page.getByRole("link",{name:"Согласование и публикация учебного пакета"}).click();
  const box = panel(page);
  await expect(box).toContainText("Нет черновика");
  await expect(box.getByRole("button",{name:/Выпуск учебного пакета/})).toBeFocused();
  await click(box,"Создать черновик");
  await expect(box).toContainText("Эксперименты для трёх ролей");
  await expect(box.getByRole("button",{name:"Проверить эксперименты"})).toBeDisabled();
  for (const role of ["researcher","analyst","reviewer"]) {
    const option = box.locator("select").filter({has:page.locator('option[value="'+golden.command.experiments[role]+'"]')});
    await option.selectOption(golden.command.experiments[role]);
  }
  await click(box,"Проверить эксперименты");
  await expect(box.getByText(/Пройдено · примеров/)).toHaveCount(3);
  await expect(box.getByRole("status").filter({hasText:"Проверка пройдена"})).toBeVisible();
  await fits(box);
  await box.screenshot({path:info.outputPath("release-roles.png")});
  await click(box,"Сохранить проверку");
  await expect(box.getByRole("link",{name:"Открыть запуск и проверить отчёт"})).toHaveAttribute("href","#runs/"+preview.outcome.runId);
  await click(box,"Подтвердить условия");
  await act(page,"Одобрить выпуск");
  await click(box,"Опубликовать в проекте");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(view().state.status).toBe("approved");
  await expect(box.getByRole("button",{name:"Опубликовать в проекте"})).toBeFocused();
  await act(page,"Опубликовать в проекте");
  await expect(box).toContainText("Наблюдений в журнале — 0");
  expect(view().state.total).toBe(5);
  const path = recovery.store.getArtifactDownload(preview.outcome.artifactId).filePath;
  const content=await readFile(path);
  await writeFile(path,Buffer.alloc(content.length,32));
  await click(box,"Проверить выпуск");
  await expect(box).toContainText("Файл недоступен или изменён");
  expect(view().state.total).toBe(5);
  await click(box,"Записать наблюдение");
  await expect(box).toContainText("Наблюдений в журнале — 1");
  expect(view().state.publication.health).toBe("file_unavailable");
  await box.getByText("История решений · 6").click();
  await fits(box);
  await box.screenshot({path:info.outputPath("release-observation.png")});
  await act(page,"Отозвать публикацию");
  await expect(box).toContainText("Публикация отозвана");
  expect(view().state.status).toBe("rolled_back");
  expect(writes).toHaveLength(7);
  expect(new Set(writes.map(row=>row.requestId)).size).toBe(7);
  expect(writes[0].expectedRevision).toBeNull();
  expect(writes[1].evidence.experiments).toEqual(golden.command.experiments);
  expect(writes.map(row=>row.expectedRevision)).toEqual([null,...view().state.recent.slice(1).reverse().map(row=>row.revision)]);
  expect(writes.every(body=>!("action" in body || "actor" in body || "health" in body))).toBe(true);

  // The teaching installation can be the project's only version.
  await page.goto(recovery.base+"/#processes?packId=internal-report");
  const installer=page.getByRole("dialog",{name:"Новый процесс"});
  await installer.getByText("От начала до принятия",{exact:true}).click();
  await click(installer,"Рассчитать показатели");
  const changes=installer.getByRole("region",{name:"Изменения пакета в проекте"});
  await expect(changes).toContainText("Версия 1 · 1");
  for (const label of ["Возвраты на более раннюю версию","Обновления до новой версии"]) {
    await expect(changes.getByText(label).locator("..").locator("dd")).toHaveText("0");
  }
  await fits(changes);
});

test("a lost acknowledgement requires a fresh ledger and a second click cannot submit another publication", async ({page,recovery}) => {
  const {advance,view} = fixture(recovery);
  advance("draft","verify","review","approve");
  let requests=0;
  await page.route("**"+release+"decisions/publish",async route=>{
    requests++;
    const result = await route.fetch();
    expect(result.status()).toBe(200);
    await route.abort("failed");
  });
  await go(page,recovery);
  const box=panel(page);
  await act(page,"Опубликовать в проекте");
  await expect(box.getByRole("alert")).toContainText("Нет подтверждения записи");
  await expect(box.getByRole("button",{name:"Опубликовать в проекте"})).toHaveCount(0);
  await click(box,"Обновить историю выпуска");
  await expect(box).toContainText("Опубликовано в проекте");
  expect(requests).toBe(1);
  expect(view().state.total).toBe(5);
});

test("an old approval cannot replace another actor's rejection",async ({page,recovery})=>{
  const {advance,view} = fixture(recovery);
  advance("draft","verify","review");
  await go(page,recovery);
  const box=panel(page);
  await click(box,"Одобрить выпуск");
  const dialog = page.getByRole("dialog",{name:"Одобрить выпуск?"});
  await expect(dialog).toBeVisible();
  advance("reject");
  await click(dialog,"Одобрить выпуск");
  await expect(box.getByRole("alert")).toContainText("изменились");
  await click(box,"Обновить историю выпуска");
  await expect(box).toContainText("Отклонено");
  expect(view().state.total).toBe(4);
});

test("an operator can review under a personal approval scope without obtaining publication rights",async ({page})=>{
  await withForms(page,async({login,store,users,origin,run})=>{
    const config = {...loadConfig(), authMode:"local", deploymentProfile:"lite", localAuthOrigin:origin, allowedOrigins:[origin],
      adminToken:"",oidcEnabled:false,temporalEnabled:false,mcpEnabled:false,sandboxEnabled:false};
    const runtime = {mode:"database",connected:true};
    const {advance,view} = withLocalIdentityScope(()=>{
      enterLocalIdentity(users.verify(run));
      return decisionFixture(store,{}, {runtime,mcpEnabled:false,deployment:deploymentSnapshot(config,{
        runtime,localIdentityAvailable:true,localIdentityInitialized:true,
      })});
    });
    advance("draft","verify");
    await page.goto(origin);
    await login(run);
    await page.goto(origin+"/#evals?release=internal-report");
    const box = panel(page);
    await expect(box).toContainText("Проверка сохранена");
    await expect(box.getByRole("button",{name:"Подтвердить условия"})).toHaveCount(0);
    await expect(box.getByRole("button",{name:"Отклонить"})).toHaveCount(0);
    const actor = users.createPrincipal({username:"release-operator",kind:"user",roles:["operator","auditor"],projectIds:["default"]});
    const key = users.issueCredential(actor.subject, {label:"Decision",purpose:"personal",application:"browser",
      roles:["operator","auditor"],scopes:["read","approve"],projectIds:["default"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    if (!await page.getByRole("button",{name:"Выйти",exact:true}).isVisible()) await page.getByLabel("Открыть меню профиля").click();
    await click(page,"Выйти");
    await login(key.token);
    await page.goto(origin+"/#evals?release=internal-report");
    await click(box,"Подтвердить условия");
    await act(page,"Одобрить выпуск");
    await expect(box).toContainText("Выпуск одобрен");
    await expect(box.getByRole("button",{name:"Опубликовать в проекте"})).toHaveCount(0);
    await expect(box.getByRole("button",{name:"Отклонить"})).toBeEnabled();
    expect(view().state.status).toBe("approved");
    await click(box,"Отклонить");
    const dialog=page.getByRole("dialog",{name:"Отклонить?"});
    await expect(dialog).toBeVisible();
    users.updatePrincipal(actor.subject,{roles:["auditor"]});
    store.recordPlatformEvent("test.refresh","Refresh the project overview",{projectId:"default"});
    await expect(dialog).toHaveCount(0,{timeout:22000});
    await expect(box).toContainText("Выпуск одобрен");
    await expect(box.getByRole("button",{name:"Отклонить"})).toHaveCount(0);
    expect(view().state.total).toBe(4);
  });
});

test("a stale file, a failed status read and a changed definition keep withdrawal available",async ({page,recovery})=>{
  const {advance,view} = fixture(recovery);
  advance("draft","verify","review","approve","publish");
  const url="**"+release+"published";
  await page.route(url,route=>route.fulfill({status:503,json:{error:"Busy"}}));
  await go(page,recovery);
  const box = panel(page);
  await expect(box).toContainText("Не удалось подтвердить публикацию");
  await expect(box.getByRole("button",{name:"Отозвать публикацию"})).toBeEnabled();
  await page.unroute(url);
  recovery.store.db.prepare("UPDATE process_pack_installations SET installation_json='{}' WHERE project_id=?").run("default");
  await click(box,"Проверить выпуск");
  await expect(box).toContainText("Основания выпуска изменились");
  await act(page,"Отозвать публикацию");
  await expect(box).toContainText("Публикация отозвана");
  expect(view().state.status).toBe("rolled_back");
});

test("a malformed ledger cannot enable a publish button",async ({page,recovery})=>{
  const {advance,view} = fixture(recovery);
  const approved = advance("draft","verify","review","approve");
  await page.route("**"+release+"decisions",route=>route.fulfill({json:{
    ...approved,state:{...approved.state, revision:"different"},
  }}));
  await go(page,recovery);
  const box = panel(page);
  await expect(box.getByRole("alert")).toContainText("Не удалось проверить выпуск");
  await expect(box.getByRole("button",{name:"Опубликовать в проекте"})).toHaveCount(0);
  expect(view().state.total).toBe(4);
});

test("opening quality can ask for the configured token once but a failed write is never replayed",async ({page,recovery})=>{
  const {advance,view}=fixture(recovery);
  advance("draft","verify","review","approve");
  await page.goto(recovery.base+"/#evals");
  const box = panel(page);
  await expect(box).toBeVisible();
  await page.evaluate(()=>localStorage.removeItem("agat.admin-token.v1"));
  await box.getByRole("button",{name:/Выпуск учебного пакета/}).click();
  const login = page.locator(".admin-token-dialog[open]");
  await expect(login).toBeVisible();
  await login.getByLabel("Admin token").fill(recovery.adminToken);
  await login.getByRole("button",{name:"Продолжить"}).click();
  await expect(box).toContainText("Выпуск одобрен");
  let writes = 0;
  await page.route("**"+release+"decisions/publish",route=>{
    writes++;
    return route.fulfill({status:401,json:{error:"Expired"}});
  });
  await act(page,"Опубликовать в проекте");
  await expect(box.getByRole("alert")).toContainText("Проверьте вход");
  await expect(login).toHaveCount(0);
  expect(writes).toBe(1);
  expect(view().state.total).toBe(4);
});

test("a draft refresh reloads the available role experiments",async ({page,recovery})=>{
  const {advance}=fixture(recovery);
  advance("draft");
  const url = "**/api/v1/evals";
  await page.route(url,async route=>{
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),experiments:[]}});
  });
  await go(page,recovery);
  const box = panel(page);
  await expect(box.locator("select:disabled")).toHaveCount(3);
  await page.unroute(url);
  await click(box,"Проверить выпуск");
  await expect(box.locator("select:enabled")).toHaveCount(3);
  await expect(box.getByRole("status").filter({hasText:/^Черновик$/})).toBeFocused();
});

test("a stale positive publication cannot override the missing review or suppress withdrawal",async ({page,recovery})=>{
  const {advance}=fixture(recovery);
  const journal = advance("draft","verify","review","approve","publish");
  await page.route("**"+release+"decisions",route=>route.fulfill({json:{state:journal.state,review:null}}));
  await go(page,recovery);
  const box=panel(page);
  await expect(box).toContainText("Не удалось подтвердить публикацию");
  await expect(box).not.toContainText("Версия и файл подтверждены");
  await expect(box.getByRole("button",{name:"Отозвать публикацию"})).toBeEnabled();
});

test("an auditor can read the history of v1 without gaining setup or run access",async({page},info)=>{
  await withForms(page,async({login,store,users,origin,run})=>{
    const config={...loadConfig(),authMode:"local",deploymentProfile:"lite",localAuthOrigin:origin,allowedOrigins:[origin],
      adminToken:"",oidcEnabled:false,temporalEnabled:false,mcpEnabled:false,sandboxEnabled:false};
    const runtime={mode:"database",connected:true};
    withLocalIdentityScope(()=>{
      enterLocalIdentity(users.verify(run));
      decisionFixture(store,{}, {runtime,mcpEnabled:false,deployment:deploymentSnapshot(config,{
        runtime,localIdentityAvailable:true,localIdentityInitialized:true,
      })});
    });
    const actor=users.createPrincipal({username:"audit-reports",kind:"user",roles:["auditor"],projectIds:["default"]});
    const key=users.issueCredential(actor.subject,{label:"Read",purpose:"personal",application:"browser",
      roles:["auditor"],scopes:["read"],projectIds:["default"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    await page.goto(origin);
    await login(key.token);
    await click(page,"Отчёты");
    const dialog=page.getByRole("dialog",{name:"Отчёты по документам"});
    await dialog.getByText("От начала до принятия",{exact:true}).click();
    await click(dialog,"Рассчитать показатели");
    const changes=dialog.getByRole("region",{name:"Изменения пакета в проекте"});
    await expect(changes).toBeVisible();
    await expect(changes.getByText("Отзывы публикаций").locator("..").locator("dd")).toHaveText("0");
    await expect(dialog.getByLabel("Подготовка первого отчёта")).toHaveCount(0);
    await expect(dialog.getByRole("link")).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Новый запуск"})).toHaveCount(0);
    await fits(dialog);
    await changes.screenshot({path:info.outputPath("auditor-history.png")});
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
});
