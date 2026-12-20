import { fixturePort } from "./fixture-port.mjs";
import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";
import { LocalIdentityProvider } from "../../apps/coordinator/dist/local-identities.js";
import { enterLocalIdentity, withLocalIdentityScope } from "../../apps/coordinator/dist/local-identity-context.js";
test.use({ actionTimeout: 15000 });

test("local identity login, access management, restart and logout on desktop/mobile", async ({ page, context }, testInfo) => {
  test.setTimeout(90000);
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-local-browser-"));
  const port = fixturePort();
  const origin = `http://127.0.0.1:${port}`;
  const dbPath = path.join(directory, "authority.db");
  let store; let server; let owner; let shutdown;
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error" && !/server responded with a status of (401|403)/.test(message.text())) errors.push(message.text()); });
  async function start() {
    store = new AgatStore(dbPath, { seedDemo: false, credentialsKey: "synthetic-browser-fixture-only", artifactsDir: path.join(directory, "artifacts") });
    if (!owner) {
      store.createProject({ id: "alpha", name: "Alpha" }); store.createProject({ id: "beta", name: "Beta" });
      owner = new LocalIdentityProvider(store.db, origin).bootstrap("local-owner");
    }
    shutdown = new AbortController();
    server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite", localAuthOrigin: origin,
      serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)), adminToken: "", oidcEnabled: false, temporalEnabled: false,
      mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false, allowedOrigins: [origin] }, store, undefined, undefined, undefined, undefined, undefined, shutdown.signal);
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  }
  async function stop() {
    shutdown?.abort();
    if (server?.listening) { await new Promise(resolve => server.close(resolve)); }
    store?.close(); store = null;
  }
  async function login(token) {
    await page.getByLabel("Персональный ключ", { exact: true }).fill(token);
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(page.getByLabel("Активный проект")).toBeVisible();
  }
  try {
    await start(); await page.goto(origin);
    await expect(page.getByRole("heading", { name: "Вход в Агат" })).toBeVisible();
    await page.getByLabel("Персональный ключ", { exact: true }).fill("invalid-key"); await page.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("недействительны"); await expect(page.getByLabel("Персональный ключ", { exact: true })).toHaveValue("");
    await login(owner.token);
    await page.reload(); await expect(page.getByLabel("Активный проект")).toBeVisible();
    const cookies = await context.cookies(origin); const cookie = cookies.find(item => item.name === "agat-local-session");
    expect(cookie?.httpOnly).toBe(true); expect(cookie?.sameSite).toBe("Strict");
    await test.step("restart the authority with an active authenticated SSE client", async () => { await stop(); await start(); });
    await page.reload(); await expect(page.getByLabel("Активный проект")).toBeVisible();
    await page.getByLabel("Открыть меню профиля").click(); await page.getByRole("button", { name: "Пользователи и доступ", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Пользователи и доступ" }); await expect(dialog).toBeVisible();
    const bootstrapToken = owner.token;
    const identities = new LocalIdentityProvider(store.db, origin);
    const agent = store.createAgent({name: "Проверка доступа", role: "Тест", systemPrompt: "Test", model: "test-model"}, "alpha");
    const blocked = withLocalIdentityScope(() => {
      enterLocalIdentity(identities.verify(bootstrapToken));
      return store.createRun({name: "До замены ключа", input: "Test", agentIds: [agent.id], approvalRequired: false}, "alpha");
    });
    await dialog.getByRole("button", { name: "Заменить ключ", exact: true }).click();
    const replacement = dialog.getByLabel("Новый индивидуальный ключ"); await expect(replacement).toBeVisible(); owner.token = await replacement.inputValue();
    await dialog.getByRole("button", { name: "Скрыть ключ", exact: true }).click();
    await page.reload(); await expect(page.getByLabel("Активный проект")).toBeVisible();
    await page.getByLabel("Открыть меню профиля").click(); await page.getByRole("button", { name: "Пользователи и доступ", exact: true }).click(); await expect(dialog).toBeVisible();
    await dialog.getByLabel("Имя субъекта", { exact: true }).fill("local-viewer");
    await dialog.getByRole("listbox", { name: "Проекты субъекта", exact: true }).selectOption(["alpha"]);
    await dialog.getByRole("button", { name: "Создать субъекта", exact: true }).click();
    await expect(dialog.getByLabel("Выбранный субъект")).toContainText("local-viewer");
    await dialog.getByLabel("Название ключа", { exact: true }).fill("Viewer login");
    await dialog.getByRole("button", { name: "Выдать ключ", exact: true }).click();
    const tokenField = dialog.getByLabel("Новый индивидуальный ключ"); await expect(tokenField).toBeVisible(); const viewerToken = await tokenField.inputValue();
    expect(viewerToken.startsWith("agat_personal_")).toBe(true);
    await dialog.getByRole("button", { name: "Скрыть ключ", exact: true }).click(); await expect(tokenField).toHaveCount(0);
    await dialog.evaluate(element => element.scrollTo({ top: 0 }));
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("local-access.png") });
    await testInfo.attach("local-access", { path: testInfo.outputPath("local-access.png"), contentType: "image/png" });
    await dialog.getByLabel("Имя субъекта", {exact: true}).fill("local-designer");
    await dialog.getByRole("combobox", {name: "Роль", exact: true}).selectOption("designer");
    await dialog.getByRole("listbox", {name: "Проекты субъекта", exact: true}).selectOption(["alpha"]);
    await dialog.getByRole("button", {name: "Создать субъекта", exact: true}).click();
    await expect(dialog.getByLabel("Выбранный субъект").locator("option:checked")).toHaveText("local-designer");
    await dialog.getByLabel("Название ключа", {exact: true}).fill("Only design");
    await dialog.getByRole("checkbox", {name: "Запуск задач"}).uncheck();
    await dialog.getByRole("button", {name: "Выдать ключ", exact: true}).click();
    const designToken = await tokenField.inputValue();
    await dialog.getByRole("button", {name: "Скрыть ключ", exact: true}).click();
    await dialog.getByLabel("Закрыть управление доступом").click();
    await page.getByLabel("Активный проект").selectOption("alpha");
    await expect(page.getByLabel("Активный проект")).toHaveValue("alpha");
    await page.goto(origin + "/#runs/" + blocked.id);
    const summary = page.locator("#active-run .run-summary");
    const repeat = summary.getByRole("button", {name: "Повторить", exact: true});
    await expect(summary).toContainText("Полномочия на выполнение этого запуска больше не действуют");
    await expect(summary).toContainText("новый запуск от вашего имени");
    await expect(summary).not.toContainText(owner.credential.id);
    await expect(repeat).toBeEnabled();
    await expect.poll(() => summary.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await summary.evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
    await expect.poll(() => repeat.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.height >= 44 && rect.width >= 44 && [rect.left + 10, rect.right - 10].every(x =>
        [rect.top + 5, rect.bottom - 5].every(y => el.contains(document.elementFromPoint(x, y))));
    })).toBe(true);
    await summary.screenshot({path: testInfo.outputPath("authorization-stop.png")});
    await testInfo.attach("authorization-stop", {path: testInfo.outputPath("authorization-stop.png"), contentType: "image/png"});
    const created = page.waitForResponse(r => r.url().endsWith("/" + blocked.id + "/replay") && r.request().method() === "POST");
    await repeat.click();
    const response = await created;
    expect(response.status()).toBe(201);
    const retry = (await response.json()).runs[0].id;
    expect(retry).not.toBe(blocked.id);
    expect(identities.runAudit(retry).credentialId).toBe(identities.verify(owner.token).credentialId);
    expect(store.getRun(retry, "alpha").replayOfRunId).toBe(blocked.id);
    expect(store.getRun(blocked.id, "alpha").status).toBe("cancelled");
    await expect(page).toHaveURL(origin + "/#runs/" + retry);
    await expect(summary).not.toContainText("Полномочия на выполнение");
    if (!await page.getByRole("button", { name: "Выйти", exact: true }).isVisible()) await page.getByLabel("Открыть меню профиля").click();
    await page.getByRole("button", { name: "Выйти", exact: true }).click(); await expect(page.getByRole("heading", { name: "Вход в Агат" })).toBeVisible();
    await page.reload(); await expect(page.getByRole("heading", { name: "Вход в Агат" })).toBeVisible(); await login(viewerToken);
    await expect(page.getByLabel("Активный проект").locator("option")).toHaveText(["Alpha"]);
    await page.getByLabel("Открыть меню профиля").click(); await expect(page.getByRole("button", { name: "Пользователи и доступ", exact: true })).toHaveCount(0); await expect(page.getByText("local-viewer", { exact: true })).toBeVisible();
    await page.goto(origin + "/#runs");
    await expect(page.getByRole("heading", {name: "Запуски", level: 1, exact: true})).toBeVisible();
    await expect(page.getByRole("button", {name: "Отчёты", exact: true})).toHaveCount(0);
    await page.goto(origin + "/#runs/" + blocked.id);
    await expect(summary).toContainText("Обратитесь к администратору проекта");
    await expect(summary).not.toContainText("от вашего имени");
    await expect(repeat).toBeDisabled();
    const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
    expect(storage.includes(owner.token)).toBe(false); expect(storage.includes(bootstrapToken)).toBe(false); expect(storage.includes(viewerToken)).toBe(false);
    expect(await page.evaluate(() => document.cookie.includes("agat-local-session"))).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const logout = page.getByRole("button", {name: "Выйти", exact: true});
    if (!await logout.isVisible()) await page.getByLabel("Открыть меню профиля").click();
    await logout.click();
    const job = store.createProcess({name: "Ограниченный ключ", graph: {
      nodes: [{id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {}},
        {id: "end", type: "end", name: "End", position: {x: 200, y: 0}, config: {}}],
      edges: [{id: "edge", source: "start", target: "end", branch: "default"}],
    }}, "alpha");
    store.publishProcess(job.id, "alpha");
    withLocalIdentityScope(() => {
      enterLocalIdentity(identities.verify(owner.token));
      store.startProcess(job.id, {input: "Просмотр"}, "alpha");
    });
    await login(designToken);
    await page.goto(origin + "/#evals");
    await expect(page.getByText("В этом сеансе нет права на запуск экспериментов.")).toBeVisible();
    await expect(page.getByRole("button",{name:"Новый эксперимент",exact:true}).first()).toBeDisabled();
    await page.goto(origin + "/#processes?processId=" + job.id + "&tab=executions");
    await expect(page.getByRole("button", {name: "Безопасно повторить экземпляр"})).toBeDisabled();
    await expect(page.getByRole("button", {name: "Открыть запуск", exact: true})).toBeEnabled();
    await page.goto(origin + "/#runs/" + blocked.id);
    await expect(summary).toContainText("Для повтора нужно право запуска задач в этом проекте.");
    await expect(repeat).toBeDisabled();
    await page.goto(origin + "/#runs");
    await page.getByRole("button", {name: "Отчёты", exact: true}).click();
    const setup = page.getByRole("dialog", {name: "Отчёты по документам"});
    await expect(setup.getByRole("link", {name: "Выбрать пакет"})).toBeVisible();
    await expect(setup.getByText(/попросите оператора запустить отчёт/)).toBeVisible();
    await setup.getByText("Передать вопрос администратору").click();
    await expect(setup.getByLabel("Описание для администратора")).toHaveValue(/нужен оператор/);
    store.createKnowledgeCollection({name: "Designer sources", embeddingModel: "embeddinggemma"}, "alpha");
    await setup.getByRole("link", {name: "Выбрать пакет"}).click();
    const installer = page.getByRole("dialog", {name: "Новый процесс"});
    await installer.getByLabel("Версия пакета").selectOption("4");
    await installer.getByRole("checkbox", {name: /Designer sources/}).check();
    await installer.getByRole("button", {name: "Установить пакет", exact: true}).click();
    await expect(installer.getByText(/Пакет установлен в текущем проекте/)).toBeVisible();
    await expect(installer.getByText("Для запуска отчёта нужен оператор с правом запуска задач.", {exact: true})).toBeVisible();
    await expect(installer.getByRole("region", {name: "Задание для отчёта"})).toHaveCount(0);
    await installer.getByText("Передать вопрос администратору", {exact: true}).click();
    await expect(installer.getByLabel("Описание для администратора")).toHaveValue(/нужен оператор/);
    await installer.getByRole("button", {name: "Закрыть", exact: true}).click();
    await page.goto(origin + "/#runs");
    await page.getByRole("button", {name: "Отчёты", exact: true}).click();
    await expect(setup.getByText(/В этом режиме можно посмотреть показатели/)).toBeVisible();
    await setup.getByText("Передать вопрос администратору").click();
    await expect(setup.getByLabel("Описание для администратора")).toHaveValue(/кто сможет запустить/);
    await page.reload();
    await page.getByLabel("Открыть меню профиля").click();
    await page.getByRole("button", {name: "Выйти", exact: true}).click();
    const operator = identities.createPrincipal({username: "active-operator", kind: "user", roles: ["operator", "viewer"], projectIds: ["alpha", "beta"]});
    const grant = identities.issueCredential(operator.subject, {
      label: "Narrow access", purpose: "personal", application: "browser", roles: operator.roles, scopes: ["read", "run"],
      projectIds: ["alpha", "beta"], expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const active = withLocalIdentityScope(() => {
      enterLocalIdentity(identities.verify(grant.token));
      return store.createRun({name: "В ожидании узла", input: "Test", agentIds: [agent.id], approvalRequired: false}, "alpha");
    });
    await login(grant.token);
    await page.goto(origin + "/#runs/" + active.id);
    await expect(summary).toContainText("В очереди");
    await summary.getByRole("button", {name: "Остановить", exact: true}).click();
    const cancelGroup = page.getByRole("group", {name: "Подтверждение остановки запуска"});
    await expect(cancelGroup).toBeVisible();
    const openedAt = await page.evaluate(() => performance.timeOrigin);
    identities.updatePrincipal(operator.subject, {roles: ["viewer"]});
    store.enforceRunIdentities();
    await expect(summary).toContainText("Полномочия на выполнение", {timeout: 22000});
    await expect(summary).not.toContainText("от вашего имени");
    await expect(repeat).toBeDisabled();
    await expect(cancelGroup).toHaveCount(0);
    await expect(page.locator("#run-replay-reason")).toHaveText("Для повтора нужно право запуска задач в этом проекте.");
    await page.getByText("Технические детали", {exact: true}).click();
    await page.getByText("Replay / Eval", {exact: false}).first().click();
    await expect(page.locator(".replay-card")).toContainText("Для повтора нужно право запуска задач в этом проекте.");
    await expect(page.getByText(/При повторе цепочки агентам доступны только инструменты MCP для чтения/)).toBeVisible();
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(openedAt);
    identities.updatePrincipal(operator.subject, {projectIds: ["beta"]});
    await expect(page.getByRole("heading", {name: "Вход в Агат"})).toBeVisible({timeout: 22000});
    await expect(summary).toHaveCount(0);
    await expect(page).toHaveURL(origin + "/#overview");
    await login(grant.token);
    await expect(page.getByLabel("Активный проект").locator("option")).toHaveText(["Beta"]);
    await expect(page.getByText("В ожидании узла", {exact: true})).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await stop(); await rm(directory, { recursive: true, force: true }); }
});
