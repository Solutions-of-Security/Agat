import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { withRemote } from "./remote-fixture.mjs";

const button = (scope, name) => scope.getByRole("button", {name,exact:true});
async function open(page, origin, remote) {
  await page.goto(origin + "/#a2a");
  await button(page,"Invoke").click();
  const dialog = page.getByRole("dialog",{name:remote.name});
  const text = dialog.getByRole("textbox",{name:"Поручение"});
  return {dialog, text, review:button(dialog,"Проверить передачу"), send:button(dialog,"Отправить")};
}

test("only confirmation sends the exact text and identifiers of the latest local review",async ({page},info)=>{
  await withRemote(async ({origin,remote,store,endpoint})=>{
    const root = origin+"/api/v1/a2a/remotes/"+remote.id;
    const sent = [], checked = [];
    await page.route(root+"/message:send",async route=>{
      sent.push(route.request().postDataJSON());
      await route.fulfill({status:409,json:{code:"A2A_REVIEW_CHANGED"}});
    });
    await page.route(root+"/message:review",async route=>{
      const response = await route.fetch();
      checked.push([route.request().postDataJSON(),await response.json()]);
      await route.fulfill({response});
    });
    const {text,dialog,send,review} = await open(page,origin,remote);
    await text.fill("Предыдущая версия");
    await expect(send).toHaveCount(0);
    await review.dblclick();
    await expect(send).toBeEnabled();
    await expect(text).not.toBeEditable();
    await dialog.locator("form").evaluate(el=>el.requestSubmit());
    await button(dialog,"Изменить текст").click();
    await expect(send).toHaveCount(0);
    await text.fill("  Составь краткий отчёт.\nСколько задач выполнено?  ");
    await review.click();
    await expect(send).toBeEnabled();
    expect(checked).toHaveLength(2);
    const [request,summary] = checked[1];
    expect(request.message.messageId).not.toBe(checked[0][0].message.messageId);
    expect(request.message.contextId).not.toBe(checked[0][0].message.contextId);
    const bytes = Buffer.from(JSON.stringify({message:request.message,configuration:request.configuration}));
    expect(summary.bodySha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    await expect(text).toHaveValue(request.message.parts[0].text);
    await expect(dialog).toContainText(endpoint+"/message:send");
    await expect(dialog).toContainText(bytes.length+" байт");
    await expect(dialog).toContainText(remote.skillId);
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await page.screenshot({path:info.outputPath("a2a-review.png"),scale:"css",animations:"disabled"});
    expect(sent).toEqual([]);
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
    await send.click();
    await expect(dialog.getByRole("alert")).toContainText("Данные проверки изменились");
    expect(sent).toEqual([{request,reviewSha256:summary.reviewSha256}]);
    await expect(text).toHaveValue(request.message.parts[0].text);
    await expect(button(dialog,"Проверить запись")).toHaveCount(0);
    await expect(send).toHaveCount(0);
  });
});

test("protected data and mismatched previews never lead to confirmation or receipt lookup",async ({page})=>{
  await withRemote(async ({origin,remote,store})=>{
    const root = origin+"/api/v1/a2a/remotes/"+remote.id;
    const calls = [];
    let patch;
    await page.route(root+"/**",async route=>{
      const url = route.request().url();
      calls.push(url);
      if (url!==root+"/message:review") return route.abort();
      const response = await route.fetch();
      if (!patch) return route.fulfill({response});
      const data = await response.json();
      const headers = response.headers();
      if (patch.project) headers["x-agat-project-id"]="another";
      if (patch.location) headers["content-location"]="/other";
      await route.fulfill({response,headers,json:{...data,...patch.body}});
    });
    const {text,dialog,send,review} = await open(page,origin,remote);
    await text.fill("Отправить на alice@example.org");
    await review.click();
    await expect(dialog.getByRole("alert")).toContainText("защищённые данные");
    await expect(send).toHaveCount(0);
    const changes = [{project:true},{location:true},...[{bodySha256:"a".repeat(64)},{byteLength:1},
      {interfaceUrl:"https://other.invalid"},{policyRevision:5},{contextId:"unknown"},{files:[{}]},
      {reviewSha256:""},{tokenEndpointOrigin:"https://other.invalid"}].map(body=>({body}))];
    for (const [i,change] of changes.entries()) {
      patch=change;
      await text.fill("Составь отчёт "+i);
      await review.click();
      await expect(dialog.getByRole("alert")).toContainText("Поручение не отправлено");
      await expect(send).toHaveCount(0);
      await expect(text).toBeEditable();
    }
    expect(calls).toEqual(Array(changes.length+1).fill(root+"/message:review"));
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
  });
});

test("the preview can ask for local authorization but a send is never automatically retried",async ({page})=>{
  const token = "local-fixture-review-only";
  await withRemote(async ({origin,remote,store})=>{
    let reviews=0, sends=0;
    const root=origin+"/api/v1/a2a/remotes/"+remote.id;
    await page.route(root+"/message:review",async route=>{
      reviews++;
      await route.continue();
    });
    await page.route(root+"/message:send",async route=>{
      sends++;
      await route.fulfill({status:401,json:{error:"fixture"}});
    });
    const {text,dialog,review,send}=await open(page,origin,remote);
    await text.fill("Проверить результат");
    await review.click();
    const prompt=page.getByRole("dialog",{name:"Доступ к защищённым данным"});
    await prompt.locator('input[name="token"]').fill(token);
    await button(prompt,"Продолжить").click();
    await expect(send).toBeEnabled();
    expect(reviews).toBe(2);
    expect(sends).toBe(0);
    await send.click();
    await expect(dialog.getByRole("alert")).toContainText("Координатор отклонил запрос");
    await expect(prompt).toHaveCount(0);
    expect(sends).toBe(1);
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
  },{adminToken:token});
});

test("the text form requests supported output modes within the message limit",async ({page})=>{
  const other = Array.from({length:20},(_,i)=>"application/x-item-"+i);
  await withRemote(async ({origin,remote,store})=>{
    const {text,review,send}=await open(page,origin,remote);
    await text.fill("Составить отчёт");
    const result = page.waitForResponse(r=>r.url().endsWith("/message:review"));
    await review.click();
    await expect(send).toBeEnabled();
    expect((await result).request().postDataJSON().configuration.acceptedOutputModes)
      .toEqual(["text/plain",...other.slice(0,15)]);
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
  },{outputModes:["a".repeat(115)+"/"+"b".repeat(105),...other,"text/plain"]});
});

test("an agent with no text input cannot open the text form",async ({page})=>{
  await withRemote(async ({origin})=>{
    await page.goto(origin + "/#a2a");
    await expect(page.getByText("Нет совместимого формата для текстового поручения")).toBeVisible();
    await expect(button(page,"Invoke")).toHaveCount(0);
  },{inputModes:["application/json"]});
});

test("a late review cannot confirm a message in another project",async ({page})=>{
  await withRemote(async ({origin,remote,store})=>{
    store.createProject({id:"next",name:"Другой проект"});
    const root=origin+"/api/v1/a2a/remotes/"+remote.id;
    let sends=0;
    const gate=Promise.withResolvers(), started=Promise.withResolvers(), done=Promise.withResolvers();
    await page.route(root+"/message:review",async route=>{
      const response=await route.fetch();
      started.resolve();
      await gate.promise;
      try { await route.fulfill({response}); } catch { /* changing projects aborts the preview */ }
      finally { done.resolve(); }
    });
    await page.route("**/message:send",route=>{ sends++; return route.abort(); });
    const {text,dialog,review}=await open(page,origin,remote);
    await text.fill("Устаревшее поручение");
    await review.click();
    await started.promise;
    try {
      await page.getByLabel("Активный проект").selectOption("next",{force:true});
      await expect(dialog).toHaveCount(0);
    } finally { gate.resolve(); }
    await done.promise;
    await page.getByLabel("Активный проект").selectOption("default",{force:true});
    await button(page,"Invoke").click();
    await expect(text).toHaveValue("");
    await expect(button(dialog,"Отправить")).toHaveCount(0);
    expect(sends).toBe(0);
    expect(store.listRecentA2AOutboundTasks()).toHaveLength(0);
  });
});
