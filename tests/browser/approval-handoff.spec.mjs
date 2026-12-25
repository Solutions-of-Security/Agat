import {expect, test} from "@playwright/test";
import {enterLocalIdentity, withLocalIdentityScope} from "../../apps/coordinator/dist/local-identity-context.js";
import {routedTest} from "./isolated-coordinator.mjs";
import {withForms} from "./local-forms.mjs";

function issueReviewer(users, name = "reviewer", projects = ["default"]) {
  const rights = {roles: ["operator"], projectIds: projects};
  const user = users.createPrincipal({username: name, kind: "user", ...rights});
  const {token} = users.issueCredential(user.subject, {...rights, scopes: ["read", "approve"], label: "Review",
    purpose: "personal", application: "browser", expiresAt: new Date(Date.now() + 3600000).toISOString()});
  return {token, user};
}

function begin({store, users, run}, name = "Заявка на согласование", project = "default") {
  const nodes = [
    ["start", "start", {inputForm: {title: "Заявка", fields: [{id: "n", label: "Код", type: "text", required: true}]}}],
    ["ask", "approval", {approvalMode: "input", approvalMessage: "Дополните первую заявку",
      approvalForm: {title: "Данные отдела", fields: [{id: "note", label: "Ваша пометка", type: "text", required: true}]}}],
    ["verify", "approval", {approvalMessage: "Подтвердите пометку"}],
    ["end", "end", {}],
  ].map(([id, type, config], index) => ({id, name: id, type, config, position: {x: index * 230, y: 0}}));
  const edges = nodes.slice(1).map((node, index) => ({id: node.id, source: nodes[index].id, target: node.id, branch: "default"}));
  const process = store.createProcess({name, graph: {nodes, edges}}, project);
  store.publishProcess(process.id, project);
  const {runId} = withLocalIdentityScope(() => {
    enterLocalIdentity(users.verify(run));
    return store.startProcess(process.id, {input: JSON.stringify({n: "Private-05"})}, project);
  });
  const request = () => store.getOverview(project).approvals.find(entry => entry.runId === runId);
  const stageId = request().stageId;
  const url = "#approvals?" + new URLSearchParams({requestId: "stage:" + stageId, runId, projectId: project});
  return {runId, request, stageId, url};
}

const card = page => page.getByRole("region", {name: "Проверка запроса"});
const open = page => card(page).getByRole("button", {name: "Открыть запрос"});
async function unavailable(page) {
  await expect(card(page)).toContainText("Запрос недоступен");
  await expect(page.getByRole("button", {name: /Открыть запрос|Разрешить продолжение|Передать данные и продолжить/})).toHaveCount(0);
  await expect(page.locator(".approval-detail")).toHaveCount(0);
}

test("a read and run operator hands off one specific form request to a personal reviewer", async ({page}, info) => {
  await withForms(page, async ctx => {
    const {store, users, login, origin, run} = ctx;
    const target = begin(ctx);
    const other = begin(ctx, "Другая заявка");
    const {token} = issueReviewer(users);
    await page.goto(origin);
    await login(run);
    await page.goto(origin + "/private/run?credential=unsafe#runs/" + target.runId);
    const region = page.getByRole("region", {name: "Запрос на решение"});
    await expect(region).toContainText("Режим просмотра");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
      value: {writeText: async () => { throw new Error("Unavailable"); }}}));
    const copy = region.getByRole("button", {name: "Скопировать ссылку на запрос"});
    await copy.click();
    const url = origin + "/" + target.url;
    await expect(region.getByLabel("Скопируйте ссылку вручную")).toHaveValue(url);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
      value: {writeText: async value => { window.copiedRequest = value; }}}));
    await copy.click();
    await expect(region).toContainText("Ссылка скопирована");
    expect(await page.evaluate(() => window.copiedRequest)).toBe(url);
    await page.goto(url);
    await unavailable(page);
    expect(target.request().stageId).toBe(target.stageId);
    await page.getByLabel("Открыть меню профиля").click();
    await page.getByRole("button", {name: "Выйти", exact: true}).click();
    await login(token);
    for (const link of [url.toLowerCase(), origin + "/#approvals?request", url + "&decision=approve", url.replace(target.runId, other.runId),
      url.replace(target.stageId, other.stageId), url.replace("default", "elsewhere")]) {
      await page.goto(link);
      await unavailable(page);
      await expect(card(page)).not.toContainText(/Заявка на согласование|Другая заявка|Private-05/);
    }
    await page.goto(url);
    await expect(card(page)).toContainText("Заявка на согласование");
    await expect(card(page)).not.toContainText("Private-05");
    await card(page).screenshot({path: info.outputPath("approval-link.png"), scale: "css"});
    await open(page).click();
    await expect(page).toHaveURL(origin + "/#approvals/" + target.runId + "/stage%3A" + target.stageId);
    await expect(page.locator(".approval-detail")).toContainText("Дополните первую заявку");
    expect(target.request().stageId).toBe(target.stageId);
    await page.getByLabel("Ваша пометка").fill("Проверено");
    await page.getByRole("button", {name: "Передать данные и продолжить"}).click();
    await expect.poll(() => target.request()?.stageId).not.toBe(target.stageId);
    expect(target.request().summary).toBe("Подтвердите пометку");
    await page.goto(url);
    await unavailable(page);
    expect(other.request().stageId).toBe(other.stageId);
    expect(store.getRun(target.runId).status).toBe("waiting_approval");
  });
});

test("the recipient changes projects explicitly and the approval is looked up in that project only", async ({page}) => {
  await withForms(page, async ctx => {
    const {users, login, origin} = ctx;
    const reporter = users.createPrincipal({username: "elsewhere-user", kind: "user", roles: ["operator"], projectIds: ["elsewhere"]});
    const credential = users.issueCredential(reporter.subject, {label: "Run", purpose: "personal", application: "browser",
      roles: ["operator"], scopes: ["read", "run"], projectIds: ["elsewhere"], expiresAt: new Date(Date.now() + 3600000).toISOString()});
    const target = begin({...ctx, run: credential.token}, "Из другого проекта", "elsewhere");
    const {token} = issueReviewer(users, "multi-reviewer", ["default", "elsewhere"]);
    await page.goto(origin);
    await login(token);
    const link = origin + "/" + target.url;
    await page.goto(link);
    const project = page.getByLabel("Активный проект");
    await expect(project).toHaveValue("default");
    await unavailable(page);
    await expect(card(page)).not.toContainText("Из другого проекта");
    await project.selectOption("elsewhere");
    await expect(page).toHaveURL(link);
    await expect(card(page)).toContainText("Из другого проекта");
    await open(page).click();
    await expect(page.locator(".approval-detail")).toContainText("Дополните первую заявку");
    expect(target.request().stageId).toBe(target.stageId);
  });
});

routedTest("a fresh overview may withdraw a personal grant after a link was displayed", async ({page}) => {
  await withForms(page, async ctx => {
    const {users, login, origin} = ctx;
    const {token} = issueReviewer(users);
    const target = begin(ctx);
    const href = origin + "/" + target.url;
    await page.goto(origin);
    await login(token);
    await page.goto(href);
    await expect(open(page)).toBeVisible();
    let deny = false;
    const outage = Promise.withResolvers();
    // Keep an SSE response from removing the retry control between focus and click.
    const retry = Promise.withResolvers();
    await page.route("**/overview", async route => {
      await outage.promise;
      if (!deny) return route.fulfill({status: 503, json: {error: "Сбой обновления"}});
      await retry.promise;
      const response = await route.fetch();
      const overview = await response.json();
      overview.localAccess.scopes = ["read"];
      await route.fulfill({response, json: overview});
    });
    try {
      await open(page).click();
      await expect(card(page)).toContainText("Проверяем");
    } finally {
      outage.resolve();
    }
    await expect(card(page).getByRole("alert")).toContainText("Не удалось проверить запрос");
    await expect(card(page)).not.toContainText("Заявка на согласование");
    deny = true;
    try {
      await card(page).getByRole("button", {name: "Проверить снова"}).click();
    } finally {
      retry.resolve();
    }
    await unavailable(page);
    await expect(page).toHaveURL(href);
    expect(target.request().stageId).toBe(target.stageId);
  });
});

routedTest("a delayed check of A cannot open A or replace a more recent request B", async ({page}) => {
  await withForms(page, async ctx => {
    const {users, login, origin} = ctx;
    const {token} = issueReviewer(users);
    const first = begin(ctx, "Первая форма");
    const second = begin(ctx, "Вторая форма");
    await page.goto(origin);
    await login(token);
    await page.goto(origin + "/" + first.url);
    await expect(open(page)).toBeVisible();
    const block = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    let hold = true;
    await page.route("**/overview", async route => {
      if (!hold) return route.continue();
      const response = await route.fetch();
      waiting.resolve();
      await block.promise;
      await route.fulfill({response});
    });
    const received = page.waitForResponse(response => response.url().endsWith("/overview") && response.status() === 200);
    await open(page).click();
    await waiting.promise;
    await expect(card(page)).toContainText("Проверяем");
    hold = false;
    await page.goto(origin + "/" + second.url);
    await received;
    await expect(card(page)).toContainText("Вторая форма");
    const late = page.waitForResponse(response => response.url().endsWith("/overview"));
    block.resolve();
    await late;
    await expect(page).toHaveURL(origin + "/" + second.url);
    await expect(card(page)).toContainText("Вторая форма");
    await open(page).click();
    await expect(page.locator(".approval-detail")).toContainText("Вторая форма");
    expect(first.request().stageId).toBe(first.stageId);
    expect(second.request().stageId).toBe(second.stageId);
  });
});

routedTest("OIDC role loss at the second check prevents entry and removes the request name", async ({page}) => {
  await withForms(page, async ctx => {
    const {users, login, origin} = ctx;
    const {token} = issueReviewer(users);
    const target = begin(ctx);
    let role = "operator";
    const renewed = Promise.withResolvers();
    await page.route("**/auth/me", async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({response});
      await route.fulfill({response, json: {...await response.json(), authenticationMode: "oidc", local: false, scopes: undefined}});
    });
    await page.route("**/overview", async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({response});
      const {localAccess, ...overview} = await response.json();
      const {subject, projectIds, globalProjectAccess} = localAccess;
      // A background SSE refresh may also see the new grant. Hold it until
      // the click starts so this case specifically exercises the second check.
      if (role === "viewer") await renewed.promise;
      await route.fulfill({response, json: {...overview, oidcAccess: {subject, projectIds, globalProjectAccess, roles: [role]}}});
    });
    await page.goto(origin);
    await login(token);
    const href = origin + "/" + target.url;
    await page.goto(href);
    await expect(open(page)).toBeVisible();
    role = "viewer";
    try {
      await open(page).click();
      await expect(card(page)).toContainText("Проверяем");
    } finally {
      renewed.resolve();
    }
    await unavailable(page);
    await expect(page).toHaveURL(href);
    await expect(card(page)).not.toContainText("Заявка на согласование");
    expect(target.request().stageId).toBe(target.stageId);
  });
});

routedTest("retrying the connection toast hides a stale request until the new grant is known", async ({page}) => {
  await withForms(page, async ctx => {
    const {users, login, origin, store} = ctx;
    const {token} = issueReviewer(users);
    const target = begin(ctx);
    await page.goto(origin);
    await login(token);
    await page.goto(origin + "/" + target.url);
    await expect(open(page)).toBeVisible();
    let failed = true;
    const responseReady = Promise.withResolvers();
    await page.route("**/overview", async route => {
      if (failed) return route.fulfill({status: 503, json: {error: "Сбой обновления"}});
      const response = await route.fetch();
      await responseReady.promise;
      await route.fulfill({response});
    });
    try {
      store.recordPlatformEvent("test.overview", "Обновление", {projectId: "default"});
      const toast = page.locator(".connection-toast");
      await expect(toast).toBeVisible({timeout: 20_000});
      await expect(card(page)).not.toContainText("Заявка на согласование");
      failed = false;
      await toast.click();
      await expect(card(page)).toContainText("Проверяем");
      await expect(card(page)).not.toContainText("Заявка на согласование");
      await expect(open(page)).toHaveCount(0);
    } finally {
      responseReady.resolve();
    }
    await expect(open(page)).toBeVisible();
    expect(target.request().stageId).toBe(target.stageId);
  });
});
