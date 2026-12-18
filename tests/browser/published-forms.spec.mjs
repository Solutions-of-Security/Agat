import {expect, test} from "@playwright/test";
import {routedTest} from "./isolated-coordinator.mjs";
import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {AgatStore} from "../../apps/coordinator/dist/database.js";
import {loadConfig} from "../../apps/coordinator/dist/config.js";
import {createCoordinatorServer} from "../../apps/coordinator/dist/server.js";
import {LocalIdentityProvider} from "../../apps/coordinator/dist/local-identities.js";

function publish(store, name, project = "default") {
  const graph = {
    nodes: [
      {id: "start", name: "Старт", type: "start", position: {x: 0, y: 0}, config: {
        inputForm: {title: "Номер заявки", fields: [{id: "request", label: "Номер", type: "text", required: true}]}}},
      {id: "result", name: "Итог", type: "transform", position: {x: 200, y: 0},
        config: {template: "Принята заявка {{ json.request }}"}},
      {id: "end", name: "Конец", type: "end", position: {x: 400, y: 0}, config: {}},
    ],
    edges: [{id: "a", source: "start", target: "result", branch: "default"},
      {id: "b", source: "result", target: "end", branch: "default"}],
  };
  const {id} = store.createProcess({name, graph}, project);
  store.publishProcess(id, project);
  return {id, graph};
}

async function withForms(page, work) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-published-forms-"));
  const port = Number(process.env.AGAT_LOCAL_SMOKE_PORT || "8797");
  const origin = "http://127.0.0.1:" + port;
  const store = new AgatStore(":memory:", {seedDemo: false, credentialsKey: "synthetic-forms-only", artifactsDir: directory});
  const stop = new AbortController();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let server;
  try {
    store.createProject({id: "elsewhere", name: "Другой проект"});
    const foreign = publish(store, "Недоступная заявка", "elsewhere");
    const {id, graph} = publish(store, "Приём заявки");
    graph.nodes[0].config = {inputTemplate: "Чужой черновик"};
    store.updateProcess(id, {name: "Скрытое название черновика", graph});
    const other = publish(store, "Приём заявки");
    publish(store, "Сводка смены");
    const users = new LocalIdentityProvider(store.db, origin);
    users.bootstrap("owner");
    const operator = users.createPrincipal({username: "worker", kind: "user", roles: ["operator"], projectIds: ["default"]});
    const issue = scopes => users.issueCredential(operator.subject, {label: "Forms", purpose: "personal", application: "browser",
      roles: ["operator"], scopes, projectIds: ["default"], expiresAt: new Date(Date.now() + 3600000).toISOString()}).token;
    const read = issue(["read"]);
    const run = issue(["read", "run"]);
    server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
      localAuthOrigin: origin, allowedOrigins: [origin], adminToken: "", oidcEnabled: false, temporalEnabled: false,
      serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)),
      mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false,
    }, store, undefined, undefined, undefined, undefined, undefined, stop.signal);
    await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    async function login(token) {
      await page.getByLabel("Персональный ключ", {exact: true}).fill(token);
      await page.getByRole("button", {name: "Войти", exact: true}).click();
      await expect(page.getByLabel("Активный проект")).toBeVisible();
      await page.goto(origin + "/#runs");
      await expect(page.locator("#queue-title")).toBeAttached();
    }
    await work({read, run, login, id, other, foreign, store, users, origin});
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    stop.abort();
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, {recursive: true, force: true});
  }
}

routedTest("operators launch a published form outside the editor with a different draft and follow its result", async ({page}, info) => {
  await withForms(page, async ({read, run, login, id, other, store, origin}) => {
    const open = page.getByRole("button", {name: "По форме", exact: true});
    await page.goto(origin);
    await login(read);
    await expect(open).toHaveCount(0);
    await page.getByLabel("Открыть меню профиля").click();
    await page.getByRole("button", {name: "Выйти", exact: true}).click();
    await login(run);
    await open.click();
    const picker = page.getByRole("dialog", {name: "Запуск по форме"});
    await expect(picker).toBeVisible();
    const choices = picker.getByRole("listitem");
    await expect(choices).toHaveCount(3);
    await expect(picker).toContainText("Сводка смены");
    await expect(picker).not.toContainText(/Недоступная заявка|черновик/i);
    const search = picker.getByLabel("Найти форму");
    await search.fill("нет совпадения");
    await expect(picker.getByRole("status")).toContainText("Подходящих форм нет");
    await search.fill("4"); // Every UUID v4 contains 4, but neither form label does.
    await expect(choices).toHaveCount(0);
    await search.fill("номер");
    await expect(choices).toHaveCount(3);
    await picker.screenshot({path: info.outputPath("form-picker.png"), scale: "css"});
    await search.fill("приЁм");
    await expect(choices).toHaveCount(2);
    await expect(choices.filter({hasText: other.id})).toHaveCount(1);
    await search.fill(id);
    await expect(choices).toHaveCount(1);
    await picker.getByRole("button", {name: /Приём заявки/}).filter({hasText: id}).click();
    await expect(picker).toBeHidden();
    const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
    await expect(dialog).toContainText("Приём заявки");
    await expect(dialog).toContainText(id);
    await expect(dialog).not.toContainText(/черновик/i);
    await dialog.getByRole("textbox", {name: /^Номер/}).fill("А");
    const resume = Promise.withResolvers();
    let blocked = 0;
    const overview = async route => { blocked++; await resume.promise; await route.continue(); };
    await page.route("**/overview", overview);
    const started = page.waitForResponse(r => r.url().endsWith("/processes/" + id + "/start") && r.request().method() === "POST");
    await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
    const response = await started;
    expect(response.status()).toBe(201);
    const {runId} = await response.json();
    await expect(dialog).toBeHidden();
    try {
      await expect(page).toHaveURL(origin + "/#runs/" + runId);
      const result = page.locator("#active-run");
      await expect.poll(() => blocked).toBeGreaterThan(0);
      await expect(result).toContainText(runId);
      await expect(result).toContainText("Принята заявка А");
    } finally {
      resume.resolve();
    }
    expect(store.listProcessInstances()).toMatchObject([{processVersion: 1, status: "completed", runId}]);
    expect(store.getRun(runId).stages[0].output).toBe("Принята заявка А");
    // Closing a submitted form must not navigate back to a late response.
    await page.goto(origin + "/#runs");
    await open.click();
    await picker.getByRole("button", {name: /Приём заявки/}).filter({hasText: id}).click();
    await dialog.getByRole("textbox", {name: /^Номер/}).fill("Б");
    const held = Promise.withResolvers();
    const send = Promise.withResolvers();
    await page.route("**/processes/" + id + "/start", async route => {
      const reply = await route.fetch();
      held.resolve(reply.status());
      await send.promise;
      await route.fulfill({response: reply});
    }, {times: 1});
    try {
      await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
      expect(await held.promise).toBe(201);
      await dialog.getByRole("button", {name: "Отмена"}).click();
      await expect(dialog).toBeHidden();
      await expect(open).toBeDisabled();
    } finally {
      send.resolve();
    }
    await expect(open).toBeEnabled();
    await expect(page).toHaveURL(origin + "/#runs");
    expect(store.listProcessInstances()).toHaveLength(2);
    // A lost local session on refresh must not leave the next user a private run link.
    await open.click();
    await picker.getByRole("button", {name: /Приём заявки/}).filter({hasText: id}).click();
    await dialog.getByRole("textbox", {name: /^Номер/}).fill("В");
    await page.route("**/processes/" + id + "/start", async route => {
      const reply = await route.fetch();
      await page.route("**/overview", r => r.fulfill({status: 401, json: {error: "Session expired"}}));
      await route.fulfill({response: reply});
    }, {times: 1});
    await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
    await expect(page.getByLabel("Персональный ключ", {exact: true})).toBeVisible();
    await expect(page).toHaveURL(origin + "/#overview");
    expect(store.listProcessInstances()).toHaveLength(3);
  });
});

routedTest("form links require a matching project, role and version and never carry submitted data", async ({page}, info) => {
  await withForms(page, async ({read, run, login, id, foreign, store, origin}) => {
    const href = origin + "/#runs?formId=" + id + "&projectId=default&version=1";
    const linked = page.getByRole("region", {name: "Форма по ссылке"});
    const unavailable = "Форма недоступна. Проверьте выбранный проект или запросите новую ссылку.";
    const requests = [];
    page.on("request", r => {
      if (/\/api\/v1\/processes\//.test(r.url())) requests.push(r.url());
    });
    await page.goto(origin);
    await login(read);
    await page.goto(href);
    await expect(linked).toHaveText(unavailable);
    await page.getByLabel("Открыть меню профиля").click();
    await page.getByRole("button", {name: "Выйти", exact: true}).click();
    await login(run);
    for (const url of [
      href.replace("version=1", "version=2"), href.replace(id, foreign.id),
      href.replace(id, foreign.id).replace("default", "elsewhere"),
      href + "&version=1", href + "&input=private",
    ]) {
      await page.goto(url);
      await expect(linked).toHaveText(unavailable);
      await expect(linked.getByRole("button")).toHaveCount(0);
      await expect(page.getByLabel("Активный проект")).toHaveValue("default");
    }
    await page.goto(href);
    await expect(linked).toContainText(id);
    await expect(linked).toContainText("Приём заявки");
    await expect(linked).not.toContainText(/черновик/i);
    expect(requests).toEqual([]);
    expect(store.listProcessInstances()).toHaveLength(0);
    await linked.screenshot({path: info.outputPath("form-link.png"), scale: "css"});
    await page.goto(href.replace("/#", "/private/case-123?source=test#"));
    await linked.getByRole("button", {name: "Заполнить форму"}).click();
    const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
    await expect(dialog).toContainText(id);
    const field = dialog.getByRole("textbox", {name: /^Номер/});
    await expect(field).toHaveValue("");
    await field.fill("private");
    const copy = dialog.getByRole("button", {name: "Скопировать ссылку на форму"});
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
      value: {writeText: async () => { throw new Error("clipboard denied"); }}}));
    await copy.click();
    const manual = dialog.getByLabel("Скопируйте ссылку вручную");
    await expect(manual).toHaveValue(href);
    await expect(manual).toBeVisible();
    expect(await manual.evaluate(el => el.clientWidth >= 0.8 * el.closest(".share-form").clientWidth)).toBe(true);
    await manual.press("Enter");
    await expect(field).toHaveValue("private");
    await dialog.locator(".share-form").screenshot({path: info.outputPath("form-share.png"), scale: "css"});
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true,
      value: {writeText: async value => { window.copiedFormLink = value; }}}));
    await copy.click();
    await expect(dialog).toContainText("Ссылка скопирована");
    expect(await page.evaluate(() => window.copiedFormLink)).toBe(href);
    expect(store.listProcessInstances()).toHaveLength(0);
    await page.goto(href.replace("/#", "/private/case-123?source=test#") + "&version=1");
    await expect(linked).toHaveText(unavailable);
    await expect(dialog).toBeHidden();
    await page.goto(href);
    await linked.getByRole("button", {name: "Заполнить форму"}).click();
    await expect(field).toHaveValue("");
    await field.fill("Д");
    await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
    await expect(page.locator("#active-run")).toContainText("Принята заявка Д");
    expect(store.listProcessInstances()).toMatchObject([{processVersion: 1, processId: id}]);
    const gate = Promise.withResolvers();
    let waiting = false;
    await page.route("**/overview", async route => {
      waiting = true;
      await gate.promise;
      await route.continue();
    });
    store.publishProcess(id);
    try {
      await page.goto(href);
      await expect(linked).toHaveText("Проверяем доступность формы…");
      await expect.poll(() => waiting).toBe(true);
      await expect(linked.getByRole("button")).toHaveCount(0);
    } finally {
      gate.resolve();
    }
    await expect(linked).toHaveText(unavailable);
    expect(store.listProcessInstances()).toHaveLength(1);
  });
});

routedTest("a form link needs an explicit project switch even for a member of both projects", async ({page}) => {
  await withForms(page, async ({login, foreign, store, users, origin}) => {
    const rights = {roles: ["operator"], projectIds: ["default", "elsewhere"]};
    const user = users.createPrincipal({username: "operator-two", kind: "user", ...rights});
    const token = users.issueCredential(user.subject, {...rights, label: "Projects", purpose: "personal",
      application: "browser", scopes: ["read", "run"], expiresAt: new Date(Date.now() + 3600000).toISOString()}).token;
    await page.goto(origin);
    await login(token);
    const project = page.getByLabel("Активный проект");
    await expect(project).toHaveValue("default");
    const href = origin + "/#runs?formId=" + foreign.id + "&projectId=elsewhere&version=1";
    await page.goto(href);
    const banner = page.getByRole("region", {name: "Форма по ссылке"});
    await expect(banner).toContainText("Форма недоступна");
    await expect(project).toHaveValue("default");
    await project.selectOption("elsewhere");
    await expect(banner).toContainText("Недоступная заявка");
    await expect(page).toHaveURL(href);
    // A publication can also change while this card is waiting for the operator.
    const beforeOpen = Promise.withResolvers();
    await page.route("**/overview", async route => {
      await beforeOpen.promise;
      await route.continue();
    });
    try {
      await banner.getByRole("button", {name: "Заполнить форму"}).click();
      await expect(banner).toHaveText("Проверяем доступность формы…");
      store.updateProcess(foreign.id, {name: "Другая версия", graph: foreign.graph}, "elsewhere");
      store.publishProcess(foreign.id, "elsewhere");
    } finally {
      beforeOpen.resolve();
    }
    await expect(banner).toContainText("Форма недоступна");
    await expect(page.getByRole("dialog", {name: "Запустить процесс"})).toHaveCount(0);
    await project.selectOption("default");
    await expect(banner).toHaveCount(0);
    await expect(page).toHaveURL(origin + "/#runs");
    expect(store.listProcessInstances()).toHaveLength(0);
    expect(store.listProcessInstances(100, "elsewhere")).toHaveLength(0);
  });
});

routedTest("a newer refresh can verify a pending click once even if its original request is late", async ({page}) => {
  await page.clock.install();
  await withForms(page, async ({run, login, id, origin, store}) => {
    await page.goto(origin);
    await login(run);
    await page.goto(origin + "/#runs?formId=" + id + "&projectId=default&version=1");
    const banner = page.getByRole("region", {name: "Форма по ссылке"});
    const choose = banner.getByRole("button", {name: "Заполнить форму"});
    await expect(choose).toBeVisible();
    const release = Promise.withResolvers();
    const late = Promise.withResolvers();
    let requests = 0;
    let allowNew = false;
    await page.route("**/overview", async route => {
      requests++;
      if (allowNew) return route.continue();
      await release.promise;
      const finished = page.waitForEvent("requestfinished", r => r === route.request());
      await route.continue();
      await finished;
      late.resolve();
    });
    const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
    try {
      await choose.click();
      await expect.poll(() => requests).toBeGreaterThan(0);
      await expect(banner).toHaveText("Проверяем доступность формы…");
      const held = requests;
      allowNew = true;
      await page.clock.fastForward(16_000);
      await expect.poll(() => requests).toBeGreaterThan(held);
      await expect(dialog).toContainText(id);
      await expect(dialog).toHaveCount(1);
      await dialog.getByRole("button", {name: "Отмена"}).click();
    } finally {
      release.resolve();
    }
    await late.promise;
    await page.clock.fastForward(16_000);
    await expect(choose).toBeEnabled();
    await expect(dialog).toHaveCount(0);
    expect(store.listProcessInstances()).toHaveLength(0);
  });
});

routedTest("the current OIDC overview can withdraw launch access after the profile loaded", async ({page}) => {
  await withForms(page, async ({run, login, id, store, origin}) => {
    // The server contract for OIDC is exercised with signed fixture tokens in
    // data-policy-http. Here emulate separate /auth/me and renewed role snapshots.
    let role = "operator";
    const demoted = Promise.withResolvers();
    await page.route("**/auth/me", async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({response});
      await route.fulfill({response, json: {...await response.json(), authenticationMode: "oidc", local: false, scopes: undefined}});
    });
    await page.route("**/overview", async route => {
      const response = await route.fetch();
      const {localAccess, ...overview} = await response.json();
      if (role === "viewer") await demoted.promise;
      await route.fulfill({response, json: {...overview, oidcAccess: {...localAccess, roles: [role], scopes: undefined}}});
    });
    await page.goto(origin);
    await login(run);
    await page.goto(origin + "/#runs?formId=" + id + "&projectId=default&version=1");
    const banner = page.getByRole("region", {name: "Форма по ссылке"});
    const choose = banner.getByRole("button", {name: "Заполнить форму"});
    await expect(choose).toBeVisible();
    role = "viewer";
    try {
      await choose.click();
      await expect(banner).toHaveText("Проверяем доступность формы…");
    } finally {
      demoted.resolve();
    }
    await expect(banner).toContainText("Форма недоступна");
    await expect(page.getByRole("dialog", {name: "Запустить процесс"})).toHaveCount(0);
    await expect(page.getByRole("button", {name: "По форме", exact: true})).toHaveCount(0);
    expect(store.listProcessInstances()).toHaveLength(0);
  });
});

routedTest("retry after an OIDC project denial reloads memberships before looking up the form", async ({page}) => {
  await withForms(page, async ({login, id, users, origin}) => {
    const rights = {roles: ["operator"], projectIds: ["default", "elsewhere"]};
    const user = users.createPrincipal({username: "switched", kind: "user", ...rights});
    const token = users.issueCredential(user.subject, {...rights, label: "Scope", purpose: "personal",
      application: "browser", scopes: ["read", "run"], expiresAt: new Date(Date.now() + 3600000).toISOString()}).token;
    await page.route("**/auth/me", async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({response});
      await route.fulfill({response, json: {...await response.json(), authenticationMode: "oidc", local: false, scopes: undefined}});
    });
    await page.route("**/overview", async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({response});
      const {localAccess, ...overview} = await response.json();
      await route.fulfill({response, json: {...overview, oidcAccess: {...localAccess, scopes: undefined}}});
    });
    await page.goto(origin);
    await login(token);
    const project = page.getByLabel("Активный проект");
    await expect(project).toHaveValue("default");
    users.updatePrincipal(user.subject, {projectIds: ["elsewhere"]});
    await page.goto(origin + "/#runs?formId=" + id + "&projectId=default&version=1");
    await expect(page.getByText(/Нет доступа к проекту/)).toBeVisible();
    await page.getByRole("button", {name: "Повторить", exact: true}).click();
    await expect(project).toHaveValue("elsewhere");
    await expect(project.locator("option")).toHaveText(["Другой проект"]);
    await expect(page.getByRole("region", {name: "Форма по ссылке"})).toContainText("Форма недоступна");
  });
});

test("a shared form opens and displays one result under service worker control", async ({page}) => {
  await withForms(page, async ({run, login, id, origin, store}) => {
    await page.goto(origin);
    await login(run);
    await page.waitForFunction(() => navigator.serviceWorker?.controller?.state === "activated");
    await page.goto(origin + "/#runs?formId=" + id + "&projectId=default&version=1");
    const banner = page.getByRole("region", {name: "Форма по ссылке"});
    await banner.getByRole("button", {name: "Заполнить форму"}).click();
    const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
    await expect(dialog).toContainText(id);
    await dialog.getByRole("textbox", {name: /^Номер/}).fill("Проверка");
    await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
    const detail = page.locator("#active-run");
    await expect(detail).toContainText("Принята заявка Проверка");
    await page.reload();
    await expect(detail).toContainText("Принята заявка Проверка");
    expect(store.listProcessInstances()).toMatchObject([{processVersion: 1, processId: id}]);
    await expect(detail).toContainText(store.listProcessInstances()[0].runId);
  });
});

test("an operator adds only the document declared by a shared form and receives the extracted answer", async ({page}) => {
  await withForms(page, async ({login, run, id, store, origin}) => {
    const graph = store.getProcessVersion(id, 1).graph;
    graph.nodes.find(node => node.type === "start").config.inputForm = {
      title: "Заявка из файла", fields: [{id: "request", label: "Код", type: "file", format: "txt", required: true}]};
    const created = store.createProcess({name: "Сверка", graph});
    store.publishProcess(created.id);
    await page.goto(origin);
    await login(run);
    await page.goto(origin + "/#runs?formId=" + created.id + "&projectId=default&version=1");
    await page.getByRole("button", {name: "Заполнить форму"}).click();
    const dialog = page.getByRole("dialog", {name: "Запустить процесс"});
    await dialog.locator('input[type="file"]').setInputFiles({name: "input.txt", mimeType: "text/plain", buffer: Buffer.from("А-5")});
    await dialog.getByRole("button", {name: "Выполнить сейчас"}).click();
    await expect(dialog).toBeHidden();
    const [instance] = store.listProcessInstances();
    await expect(page).toHaveURL(new RegExp(instance.runId));
    expect(store.getRun(instance.runId).stages[0].output).toBe("Принята заявка А-5");
  });
});
