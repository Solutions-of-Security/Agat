import {expect} from "@playwright/test";
import {routedTest, test} from "./isolated-coordinator.mjs";
import {withForms} from "./local-forms.mjs";
import {start} from "./process-intent-fixture.mjs";
import {enterLocalIdentity, withLocalIdentityScope} from "../../apps/coordinator/dist/local-identity-context.js";

const operatorStart = (store, users, token, compatible = true) => withLocalIdentityScope(() => {
  enterLocalIdentity(users.verify(token));
  return start(store, compatible);
});

const panelFor = page => page.getByRole("region", {name: "Задание этапа"});
const action = (page, name) => panelFor(page).getByRole("button", {name, exact: true});
const confirm = async (page, name) => {
  await action(page, name).click();
  await panelFor(page).getByRole("form", {name}).getByRole("button", {name, exact: true}).click();
};

routedTest("check a lost receipt, leave a missing resume without sending it, and retry a single immutable command", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {instance, current} = start(store);
  const panel = panelFor(page);
  const sent = [];
  await page.route("**/intent/commands", async route => {
    sent.push(route.request().postDataJSON());
    if (sent.length === 1 || sent.length === 3) {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await response.dispose();
    } else if (sent.length > 3) return route.continue();
    await route.abort("failed");
  });
  await page.goto(base + "/#runs/" + instance.runId);
  await confirm(page, "Приостановить");
  await action(page, "Проверить команду").click();
  await expect(panel).toContainText("Этап на паузе");
  expect(current().revision).toBe(1);
  await confirm(page, "Продолжить");
  await action(page, "Проверить команду").click();
  await expect(panel).toContainText("Квитанции пока нет");
  await action(page, "Вернуться без повтора").click();
  await expect(panel).toContainText("Команда повторно не отправлена");
  await action(page, "Изменить цель").click();
  expect(current().mode).toBe("paused");
  expect(sent).toHaveLength(2);
  await panel.getByLabel("Новая цель этапа").fill("Пересчитать итог");
  await action(page, "Сохранить цель").click();
  await action(page, "Повторить ту же команду").click();
  await expect(panel).toContainText("Новая цель сохранена");
  expect(sent).toHaveLength(4);
  expect(sent[3]).toEqual(sent[2]);
  expect(current().revision).toBe(2);
  expect(current().guidance.goal).toBe("Пересчитать итог");
  expect(current().mode).toBe("paused");
});

for (const issued of [false, true]) {
  routedTest("an operator distinguishes a second operator's pause " + (issued ? "after" : "before") + " delivery",
    async ({page, request}) => {
      await withForms(page, async ({run, login, store, origin, users}) => {
        const {instance, lease, claim, current} = operatorStart(store, users, run);
        const editor = users.createPrincipal({username: "shift-two", kind: "user", roles: ["operator"], projectIds: ["default"]});
        const credential = users.issueCredential(editor.subject, {label: "Next shift", purpose: "personal", application: "fixture",
          roles: ["operator"], projectIds: ["default"], scopes: ["read", "run"], expiresAt: new Date(Date.now() + 3600000).toISOString()});
        await page.goto(origin);
        await login(run);
        await page.goto(origin + "/#runs/" + instance.runId);
        await confirm(page, "Приостановить");
        await expect(action(page, "Продолжить")).toBeEnabled();
        // Hold state reads before sending resume so a fast refresh cannot
        // reveal the intermediate lease, even on a slow CI worker.
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const url = origin + "/api/v1/process-instances/" + instance.id + "/intent/commands";
        const lookups = [];
        page.on("response", r => {
          if (r.request().method() === "GET" && r.url().startsWith(url + "/")) lookups.push(r);
        });
        await page.route("**/intent", async route => { await gate; await route.continue(); });
        const panel = panelFor(page);
        let pending;
        try {
          await confirm(page, "Продолжить");
          await expect(panel).toContainText("Запрос принят");
          pending = current().receipt;
          expect(pending.status).toBe("accepted");
          if (issued) expect(claim().intent.revision).toBe(2);
          const result = await request.post(url, {headers: {authorization: "Bearer " + credential.token}, data: {
            version: 1, commandId: "second-pause", stageId: lease.stage.id, expectedRevision: 2, kind: "pause",
          }});
          expect(result.status()).toBe(200);
          expect((await result.json()).receipt.actorSubject).toBe(editor.subject);
        } finally {
          release();
        }
        expect(editor.subject).not.toBe(pending.actorSubject);
        await expect(panel).toContainText(issued ? "Исполнитель получил версию 2. Затем задание изменилось"
          : "Продолжение отменено более поздней командой");
        const verified = lookups.find(r => r.url() === url + "/" + pending.commandId && r.ok());
        expect(verified).toBeDefined();
        expect((await verified.json()).status).toBe(issued ? "applied" : "rejected");
        expect(store.getProcessIntentReceipt(instance.id, pending.commandId).status).toBe(issued ? "applied" : "rejected");
        expect(current().mode).toBe("paused");
        expect(claim()).toBeNull();
      });
    });
}

routedTest("a refresh failure freezes a draft and an edit on another client cannot silently rebase it", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {instance, lease, current} = start(store);
  const panel = panelFor(page);
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  let outage = false;
  const commands = [];
  await page.route("**/intent", route => outage ? route.fulfill({status: 503, json: {error: "test"}}) : route.continue());
  page.on("request", req => { if (req.url().endsWith("/intent/commands")) commands.push(req.method()); });
  await page.goto(base + "/#runs/" + instance.runId);
  await action(page, "Задать вопрос").click();
  const field = panel.getByRole("textbox", {name: "Вопрос", exact: true});
  const reason = panel.getByLabel("Зачем нужен ответ");
  const duration = panel.getByLabel("Срок ответа в минутах");
  await field.fill("Что пересчитать?");
  await reason.fill("Нужен выбор столбца.");
  await duration.fill("45");
  outage = true;
  await refresh();
  await expect(panel).toContainText("Не удалось проверить состояние этапа");
  await expect(action(page, "Задать вопрос")).toBeDisabled();
  outage = false;
  await action(page, "Проверить ещё раз").click();
  await expect(field).toBeEditable();
  await expect(field).toHaveValue("Что пересчитать?");
  await expect(reason).toHaveValue("Нужен выбор столбца.");
  await expect(duration).toHaveValue("45");
  const goal = "Уточнить. " + "я".repeat(1970);
  const changed = store.commandProcessIntent(instance.id, "other-editor", {
    version: 1, commandId: "change-goal", expectedRevision: 0, stageId: lease.stage.id, kind: "steer", goal,
  });
  expect(changed.receipt.status).toBe("applied");
  await refresh();
  await expect(panel).toContainText("Состояние изменилось");
  await expect(action(page, "Задать вопрос")).toBeDisabled();
  await expect(field).toHaveValue("Что пересчитать?");
  await action(page, "Закрыть").click();
  await panel.getByText("Показать полностью", {exact: false}).click();
  await expect(panel).toContainText(goal);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect(commands).toEqual([]);
  expect(current().revision).toBe(1);
});

routedTest("a persistent intent journal problem keeps the normal run cancellation available", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {instance, current} = start(store);
  const panel = panelFor(page);
  const summary = page.getByRole("region", {name: "Текущее состояние запуска"});
  await page.goto(base + "/#runs/" + instance.runId);
  await confirm(page, "Приостановить");
  await confirm(page, "Продолжить");
  await expect(panel).toContainText("ожидает выдачи 2");
  expect(current().receipt.status).toBe("accepted");
  const writes = [];
  page.on("request", req => {
    if (req.method() === "POST" && /\/(intent\/commands|cancel)$/.test(req.url())) writes.push(new URL(req.url()).pathname);
  });
  const conflicts = [];
  page.on("response", res => {
    if (res.url().endsWith("/intent") && res.status() === 409) conflicts.push(res.url());
  });
  const damaged = store.db.prepare("UPDATE process_intent_commands SET state_json = 'corrupt' WHERE instance_id = ? AND head = 1").run(instance.id);
  expect(damaged.changes).toBe(1);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(panel).toContainText("Не удалось проверить состояние этапа");
  expect(conflicts.length).toBeGreaterThan(0);
  await expect(action(page, "Приостановить")).toBeDisabled();
  await expect(action(page, "Изменить цель")).toHaveCount(0);
  await summary.getByRole("button", {name: "Остановить", exact: true}).click();
  const approval = summary.getByRole("group", {name: "Подтверждение остановки запуска"});
  await expect(approval).toContainText("Внешний сервис");
  await approval.getByRole("button", {name: "Остановить", exact: true}).click();
  await expect(summary.getByRole("status")).toContainText("Отменён");
  expect(writes).toEqual(["/api/v1/runs/" + instance.runId + "/cancel"]);
  expect(store.getRun(instance.runId).status).toBe("cancelled");
  expect(store.db.prepare("SELECT id FROM events WHERE type = 'process.intent.conflict'").get()).toBeTruthy();
});

routedTest("a read-only operator cannot open the controls and a legacy operator receives a usable handoff", async ({page}) => {
  await withForms(page, async ({run, read, login, store, users, origin}) => {
    const {instance, current} = operatorStart(store, users, run, false);
    const lookups = [];
    page.on("request", req => { if (req.url().endsWith("/intent")) lookups.push(req.method()); });
    await page.goto(origin);
    await login(read);
    const path = origin + "/#runs/" + instance.runId;
    await page.goto(path);
    const summary = page.getByRole("region", {name: "Текущее состояние запуска"});
    await expect(summary).toContainText("Сводка обращений");
    await expect(summary.getByRole("button", {name: "Остановить"})).toHaveCount(0);
    await expect(panelFor(page)).toHaveCount(0);
    expect(lookups).toEqual([]);
    await page.getByLabel("Открыть меню профиля").click();
    await page.getByRole("button", {name: "Выйти", exact: true}).click();
    await login(run);
    await page.goto(path);
    const handoff = page.getByRole("region", {name: "Доступность управления"});
    await expect(handoff).toContainText("нет контрольной точки");
    await expect(handoff).toContainText("передайте номер экземпляра");
    await expect(handoff).toContainText(instance.id);
    await expect(handoff.getByRole("link")).toHaveCount(0);
    await expect(page.locator("#active-run").getByRole("button", {name: "Продолжить", exact: true})).toHaveCount(0);
    await expect(summary.getByRole("button", {name: "Остановить"})).toBeEnabled();
    expect(current().obstacle).toBe("restart_required");
  });
});

test("an expired question cannot be answered or resumed until it is withdrawn", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {instance, lease, current} = start(store);
  const original = Date.now;
  // Seed a question whose window has already closed. No browser, transport or
  // subsequent decision runs with the adjusted clock.
  try {
    const earlier = original() - 61_000;
    Date.now = () => earlier;
    const result = store.commandProcessIntent(instance.id, "editor", {
      version: 1, commandId: "old-question", stageId: lease.stage.id, expectedRevision: 0,
      kind: "ask", question: "За какой год?", reason: "В источнике два года.", ttlSeconds: 60,
    });
    expect(result.receipt.status).toBe("applied");
  } finally {
    Date.now = original;
  }
  expect(current().questionExpired).toBe(true);
  await page.goto(base + "/#runs/" + instance.runId);
  const panel = panelFor(page);
  await expect(panel).toContainText("Срок ответа истёк");
  await expect(action(page, "Ответить")).toHaveCount(0);
  await expect(action(page, "Продолжить")).toHaveCount(0);
  await confirm(page, "Снять вопрос");
  await expect(action(page, "Продолжить")).toBeEnabled();
  expect(current().question).toBeNull();
  expect(current().mode).toBe("paused");
  await expect(panel).not.toContainText("За какой год?");
});

routedTest("a designer with a run grant can locate safe replay without access to edit", async ({page}) => {
  await withForms(page, async ({login, store, origin, users, run}) => {
    const {instance} = operatorStart(store, users, run, false);
    const principal = users.createPrincipal({username: "shift-limited", kind: "user", roles: ["designer"], projectIds: ["default"]});
    const key = users.issueCredential(principal.subject, {label: "Read and run", purpose: "personal", application: "fixture",
      roles: ["designer"], projectIds: ["default"], scopes: ["read", "run"], expiresAt: new Date(Date.now() + 3600000).toISOString()});
    await page.goto(origin);
    await login(key.token);
    await page.goto(origin + "/#runs/" + instance.runId);
    const handoff = page.getByRole("region", {name: "Доступность управления"});
    await expect(handoff).toContainText(instance.id);
    await handoff.getByRole("link", {name: "«Процессы»"}).click();
    await expect(page).toHaveURL(origin + "/#processes?processId=" + instance.processId + "&tab=executions&instanceId=" + instance.id);
    const row = page.locator(".process-instances__table tr").filter({has: page.getByTitle(instance.id, {exact: true})});
    await expect(row).toBeVisible();
    const repeat = row.getByRole("button", {name: "Безопасно повторить экземпляр"});
    await expect(repeat).toHaveCount(0);
    expect(store.cancelProcessInstance(instance.id)).toBe(true);
    await page.reload();
    await expect(repeat).toBeVisible();
    await expect(repeat).toBeEnabled();
  });
});

test("a handoff ignores a process created earlier in this tab", async ({page, recovery: {store, base}}) => {
  const {instance} = start(store, false);
  await page.goto(base + "/#processes?packId=internal-report");
  const dialog = page.getByRole("dialog", {name: "Новый процесс"});
  await dialog.getByRole("group", {name: "Источник процесса"}).getByRole("button", {name: "Базовая схема"}).click();
  await dialog.getByLabel("Название", {exact: true}).fill("Соседняя схема");
  await dialog.getByRole("button", {name: "Создать процесс", exact: true}).click();
  const title = page.getByLabel("Название процесса", {exact: true});
  await expect(title).toHaveValue("Соседняя схема");
  await page.evaluate(run => { window.location.hash = "#runs/" + run; }, instance.runId);
  const handoff = page.getByRole("region", {name: "Доступность управления"});
  await handoff.getByRole("link", {name: "«Процессы»"}).click();
  await expect(page.getByTitle(instance.id, {exact: true})).toBeVisible();
  await expect(title).toHaveValue("Разбор обращений");
});
