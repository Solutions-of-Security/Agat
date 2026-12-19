import {expect} from "@playwright/test";
import {tsImport} from "tsx/esm/api";
import {writeFile} from "node:fs/promises";
import {getInternalReportPack} from "../../apps/coordinator/dist/process-packs.js";
import {loadConfig} from "../../apps/coordinator/dist/config.js";
import {deploymentSnapshot} from "../../apps/coordinator/dist/deployment.js";
import {enterLocalIdentity,withLocalIdentityScope} from "../../apps/coordinator/dist/local-identity-context.js";
import {routedTest as test} from "./isolated-coordinator.mjs";
import {withForms} from "./local-forms.mjs";

const {decisionFixture} = await tsImport("../../apps/coordinator/test/pack-decision-fixture.ts",import.meta.url);
const base = "/api/v1/process-packs/internal-report/release/";
const boxFor = page => page.getByRole("region",{name:"Публикация учебного отчёта"});
const check = box => box.getByRole("button",{name:"Проверить публикацию",exact:true}).click();

function prepare(store, origin) {
  const local = origin ? {authMode:"local",deploymentProfile:"lite",localAuthOrigin:origin,allowedOrigins:[origin],adminToken:""}
    : {authMode:"legacy"};
  const config = {...loadConfig(),...local,oidcEnabled:false,temporalEnabled:false,mcpEnabled:false,sandboxEnabled:false};
  const runtime = {mode:"database",connected:true};
  const test = decisionFixture(store,{}, {runtime,mcpEnabled:false,deployment:deploymentSnapshot(config,{
    runtime,localIdentityAvailable:!!origin,localIdentityInitialized:!!origin,
  })});
  test.advance("draft","verify","review","approve","publish");
  return test;
}

test("the viewer checks a published example without seeing the approval ledger or downloading the report",async ({page},info)=>{
  await withForms(page,async({login,store,users,origin,run})=>{
    const {advance,preview,view} = withLocalIdentityScope(()=>{
      enterLocalIdentity(users.verify(run));
      return prepare(store,origin);
    });
    const viewer=users.createPrincipal({username:"student",kind:"user",roles:["viewer"],projectIds:["default"]});
    const key=users.issueCredential(viewer.subject,{label:"Reading",purpose:"personal",application:"browser",roles:["viewer"],
      scopes:["read"],projectIds:["default"],expiresAt:new Date(Date.now()+3600000).toISOString()});
    const requests=[];
    page.on("request",req=>{
      const {pathname} = new URL(req.url());
      if (pathname.startsWith(base) || pathname.includes("/artifacts/")) requests.push(req.method()+" "+pathname);
    });
    await page.goto(origin);
    await login(key.token);
    await page.goto(origin+"/#overview");
    const box=boxFor(page);
    await expect(box).toBeVisible();
    expect(requests).toHaveLength(0);
    await check(box);
    await expect(box).toContainText("Версия и файл подтверждены");
    await expect(box).toContainText("Запрос отправлен");
    await box.getByText("Сверить версию").click();
    await expect(box).toContainText(view().state.publication.revision);
    await expect(box).not.toContainText(preview.outcome.runId);
    await expect(box).not.toContainText(preview.outcome.artifactId);
    expect(await box.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
    await box.screenshot({path:info.outputPath("viewer-publication.png")});
    const file=store.getArtifactDownload(preview.outcome.artifactId);
    await writeFile(file.filePath,Buffer.alloc(file.artifact.sizeBytes,32));
    await check(box);
    await expect(box).toContainText("Файл недоступен или изменён");
    await expect(box.locator("details")).toHaveCount(0);
    expect(view().state.total).toBe(5);
    advance("rollback");
    await expect(box).toContainText("Проверьте, опубликован ли",{timeout:22000});
    await check(box);
    await expect(box).toContainText("Нет опубликованной версии");
    expect(requests).toEqual(["published","marker","published","published"].map(suffix=>"GET "+base+suffix));
    expect(view().state.total).toBe(6);
  });
});

test("a late response after withdrawal cannot restore the previous project publication",async ({page,recovery})=>{
  const {advance}=prepare(recovery.store);
  let signal, resume;
  const ready=new Promise(resolve=>{signal=resolve;});
  const release=new Promise(resolve=>{resume=resolve;});
  await page.route("**"+base+"published",async route=>{
    const response=await route.fetch();
    expect((await response.json()).status).toBe("current");
    signal();
    await release;
    await route.fulfill({response}).catch(()=>{});
  },{times:1});
  await page.goto(recovery.base+"/#overview");
  const box=boxFor(page);
  try {
    await check(box);
    await ready;
    await expect(box).toContainText("Проверяем версию и файл");
    advance("rollback");
    await expect(box).toContainText("Проверьте, опубликован ли",{timeout:22000});
  } finally {resume();}
  await check(box);
  await expect(box).toContainText("Нет опубликованной версии");
  await expect(box.getByText("Сверить версию")).toHaveCount(0);
});

test("withdrawal also wins when the overview stays behind the publication response",async ({page,recovery})=>{
  const {advance}=prepare(recovery.store);
  await page.goto(recovery.base+"/#overview");
  const box=boxFor(page);
  await expect(box).toBeVisible();
  // Freeze the displayed overview at the publication, including during SSE refreshes.
  await page.route("**/api/v1/overview*",route=>route.fulfill({status:503,json:{}}));
  let withdrawn=false;
  await page.route("**"+base+"published",async route=>{
    const response=await route.fetch();
    expect((await response.json()).status).toBe("current");
    advance("rollback");
    withdrawn=true;
    await route.fulfill({response});
  },{times:1});
  await check(box);
  await expect(box).toContainText("Проверка недоступна");
  expect(withdrawn).toBe(true);
  await expect(box).not.toContainText("Версия и файл подтверждены");
  await expect(box.locator("details")).toHaveCount(0);
  await check(box);
  await expect(box).toContainText("Нет опубликованной версии");
});

test("returning to the same version cannot revive a publication from before the switches",async ({page,recovery})=>{
  const {store}=recovery;
  const {golden}=prepare(store);
  await page.goto(recovery.base+"/#overview");
  const box=boxFor(page);
  await expect(box).toBeVisible();
  await page.route("**/api/v1/overview*",route=>route.fulfill({status:503,json:{}}));
  await page.route("**"+base+"published",async route=>{
    const response=await route.fetch();
    expect((await response.json()).status).toBe("current");
    const first=getInternalReportPack(1), second=getInternalReportPack(2);
    store.installProcessPack(first.id,{version:2,manifestSha256:second.manifestSha256,model:first.defaults.model,
      knowledgeCollectionIds:golden.installation.knowledgeCollectionIds});
    for (const [from,to] of [[first,second],[second,first]]) {
      store.activateProcessPack(first.id,{version:to.version,manifestSha256:to.manifestSha256,
        expectedActiveManifestSha256:from.manifestSha256});
    }
    await route.fulfill({response});
  },{times:1});
  await check(box);
  await expect(box).toContainText("Проверка недоступна");
  await expect(box.locator("details")).toHaveCount(0);
  await check(box);
  await expect(box).toContainText("Условия изменились");
});

test("a new local sign-in by the same reader cannot confirm an earlier tab's response",async ({page})=>{
  await withForms(page,async({login,store,origin,run,users})=>{
    withLocalIdentityScope(()=>{
      enterLocalIdentity(users.verify(run));
      prepare(store,origin);
    });
    const other=await page.context().newPage();
    try {
      await other.goto(origin);
      await other.getByLabel("Персональный ключ",{exact:true}).fill(run);
      await page.goto(origin);
      await login(run);
      await page.goto(origin+"/#overview");
      await page.route("**"+base+"published",async route=>{
        const response=await route.fetch();
        expect((await response.json()).status).toBe("current");
        await other.getByRole("button",{name:"Войти",exact:true}).click();
        await expect(other.getByLabel("Активный проект")).toBeVisible();
        await route.fulfill({response});
      },{times:1});
      const box=boxFor(page);
      const confirm=page.waitForResponse(r=>r.url().endsWith(base+"marker"));
      await check(box);
      expect((await confirm).status()).toBe(403);
      await expect(box).toContainText("Проверка недоступна");
      await expect(box.locator("details")).toHaveCount(0);
      await page.reload();
      await check(box);
      await expect(box).toContainText("Версия и файл подтверждены");
    } finally {await other.close();}
  });
});

test("a missing or mismatched decision marker cannot confirm publication",async ({page,recovery})=>{
  prepare(recovery.store);
  await page.goto(recovery.base+"/#overview");
  const box=boxFor(page);
  const {id:eventId}=recovery.store.db.prepare("SELECT id FROM events WHERE type='process.pack.decision' ORDER BY id DESC LIMIT 1").get();
  for (const reply of [{status:503,json:{}},{status:200,json:{projectId:"default",eventId:null}},
    {status:200,json:{projectId:"different",eventId}}]) {
    await page.route("**"+base+"marker",route=>route.fulfill(reply),{times:1});
    await check(box);
    await expect(box).toContainText("Проверка недоступна");
    await expect(box.locator("details")).toHaveCount(0);
  }
  await check(box);
  await expect(box).toContainText("Версия и файл подтверждены");
});

test("a failed or malformed status hides old evidence and allows an explicit retry",async ({page,recovery})=>{
  prepare(recovery.store);
  await page.goto(recovery.base+"/#overview");
  const box=boxFor(page);
  await check(box);
  await expect(box).toContainText("Версия и файл подтверждены");
  for (const status of [503,200,206]) {
    await page.route("**"+base+"published",route=>route.fulfill({status,json:{status:"current",publication:null}}),{times:1});
    await check(box);
    await expect(box).toContainText("Проверка недоступна");
    await expect(box.locator("code")).toHaveCount(0);
    await check(box);
    await expect(box).toContainText("Версия и файл подтверждены");
  }
});
