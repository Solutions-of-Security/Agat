import assert from "node:assert/strict";
import path from "node:path";

import { createServer } from "node:net";
import { once } from "node:events";
import { AgatStore } from "../../apps/coordinator/src/database.ts";
import { LocalIdentityProvider } from "../../apps/coordinator/src/local-identities.ts";
import { loadConfig } from "../../apps/coordinator/src/config.ts";
import { createCoordinatorServer } from "../../apps/coordinator/src/server.ts";

const button = (root, name) => root.getByRole("button", { name, exact: true });
function useScreenshot(page, screenshotDir, projectId) {
  return async (locator, label) => {
    await locator.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.ok(await locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({ animations: "disabled", path: path.join(screenshotDir, `agat-pilot-${projectId}-${label}.png`) });
  };
}

async function memoryAsReviewer({ browser, webDistPath, store: legacy, projectId, ownRunId, screenshotDir }) {
  // Never mix shared-token and personal identities on the same SQLite database.
  const artifactsDir = path.dirname(webDistPath);
  const dbPath = path.join(artifactsDir, "reviewer-" + projectId + ".db");
  legacy.db.prepare("VACUUM INTO ?").run(dbPath);
  const store = new AgatStore(dbPath, { seedDemo: false, artifactsDir });
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const base = origin + "/";
  const provider = new LocalIdentityProvider(store.db, origin);
  const user = provider.createPrincipal({ username: "reviewer-" + projectId, kind: "user", roles: ["operator"], projectIds: [projectId] });
  const key = provider.issueCredential(user.subject, { label: "UI test", purpose: "personal", application: "agat-web",
    roles: ["operator"], scopes: ["read", "run", "approve"], projectIds: [projectId], expiresAt: new Date(Date.now() + 3600000).toISOString() });
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
    localAuthOrigin: origin, chat: { enabled: true }, adminToken: "", oidcEnabled: false, temporalEnabled: false, mcpEnabled: false, a2aEnabled: false,
    sandboxEnabled: false, localWorkerLauncherEnabled: false, allowedOrigins: [origin], serveWeb: true, webDistPath }, store);
  const context = await browser.newContext({ viewport: projectId === "desktop" ? {width:1440,height:1100} : {width:390,height:844} });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => {
    if (["warning", "error"].includes(event.type()) && !/server responded with a status of 401/.test(event.text())) errors.push(event.text());
  });
  const shot = useScreenshot(page, screenshotDir, projectId);
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    await page.addInitScript(id => localStorage.setItem("agat.project-id.v1", id), projectId);
    await page.goto(base + "#runs/" + ownRunId);
    await page.getByLabel("Персональный ключ", { exact: true }).fill(key.token);
    await button(page, "Войти").click();
    await button(page, "Выбрать факт для памяти").click();
    const picker = page.getByRole("region", { name: "Память из отчёта", exact: true });
    const saveFact = button(picker, "Сохранить факт");
    assert.equal(await saveFact.isDisabled(), true);
    await picker.getByLabel("Утверждение из отчёта", { exact: true }).selectOption("counts");
    await picker.getByLabel("Срок хранения факта", { exact: true }).selectOption("3600");
    await shot(picker, "memory");
    const memoryEndpoint = base + "api/v1/knowledge/memory/report-facts";
    const factRequests = [];
    const lostSave = async route => {
      factRequests.push(route.request().postDataJSON());
      const response = await route.fetch();
      assert.equal(response.status(), factRequests.length === 1 ? 201 : 200);
      if (factRequests.length === 1) await route.fulfill({ status: 201, body: "{" });
      else await route.fulfill({ response });
    };
    await page.route(memoryEndpoint, lostSave);
    await saveFact.click();
    await button(picker, "Повторить сохранение факта").click();
    await picker.getByText(/Факт сохранён до/).waitFor();
    await page.unroute(memoryEndpoint, lostSave);
    assert.equal(factRequests.length, 2);
    assert.deepEqual(factRequests[0], factRequests[1]);
    assert.equal(factRequests[0].ttlSeconds, 3600);
    assert.equal(factRequests[0].claimId, "counts");
    assert.equal(factRequests[0].text, undefined);
    const memory = store.getKnowledgeSnapshot(projectId).memory.filter(m => m.provenance?.profile === "report-claim.v1");
    assert.equal(memory.length, 1);
    assert.equal(memory[0].content, "100 → 120 заявок");
    await button(page, "Скрыть выбор факта").click();
    await page.goto(base + "#runs");
    await page.reload();
    assert.equal(await page.getByRole("link", { name: "Процессы", exact: true }).count(), 0);
    await button(page, "Отчёты").waitFor();
    await shot(page.locator(".runs-page__tools"), "actions");
    await button(page, "Отчёты").click();
    const reports = page.getByRole("dialog", { name: "Отчёты по документам", exact: true });
    await reports.getByRole("region", { name: "Источники отчёта" }).getByText("My report sources " + projectId, { exact: true }).waitFor();
    assert.equal(await reports.getByText("Показатели пилота", { exact: true }).count(), 0);
    assert.equal(await reports.getByText("От начала до принятия", { exact: true }).count(), 0);
    assert.equal(await button(reports, "Установить пакет").count(), 0);
    await reports.getByLabel("Вопрос для отчёта", { exact: true }).fill("Сверь количество заявок из CSV.");
    await reports.getByLabel("Период документов", { exact: true }).fill("Июль и август 2026");
    const refreshed = page.waitForRequest(r => r.url().endsWith("/internal-report/preflight")
      && typeof r.postDataJSON().usageRequestId === "string");
    await button(reports, "Проверить снова").click();
    const observed = (await refreshed).postDataJSON().usageRequestId;
    assert.match(observed, /^[0-9a-f-]{36}$/);
    await shot(reports.getByRole("region", { name: "Задание для отчёта" }), "operator");
    await button(reports, "Запустить отчёт").click();
    await page.waitForURL(/#runs\//);
    const launch = store.db.prepare("SELECT intent, request_id FROM report_pilot_runs WHERE project_id=? AND run_id=?")
      .get(projectId, new URL(page.url()).hash.split("/")[1]);
    assert.equal(launch.intent, "initial");
    assert.equal(launch.request_id, observed);
    assert.deepEqual(errors, []);
    const auditor = provider.createPrincipal({ username: "auditor-" + projectId, kind: "user", roles: ["auditor"], projectIds: [projectId] });
    const auditKey = provider.issueCredential(auditor.subject, { label: "Read only", purpose: "personal", application: "agat-web",
      roles: ["auditor"], scopes: ["read"], projectIds: [projectId], expiresAt: new Date(Date.now() + 3600000).toISOString() });
    const auditContext = await browser.newContext({ viewport: page.viewportSize() });
    try {
      const audit = await auditContext.newPage();
      await audit.addInitScript(id => localStorage.setItem("agat.project-id.v1", id), projectId);
      await audit.goto(base + "#runs");
      await audit.getByLabel("Персональный ключ", { exact: true }).fill(auditKey.token);
      await button(audit, "Войти").click();
      await button(audit, "Отчёты").click();
      const readOnly = audit.getByRole("dialog", { name: "Отчёты по документам" });
      await readOnly.getByText("Показатели пилота", { exact: true }).click();
      const attempts = readOnly.getByText("Попытки", { exact: true }).locator("..").locator("dd");
      assert.equal(await attempts.innerText(), "2");
      assert.equal(await button(readOnly, "Запустить отчёт").count(), 0);
      assert.equal(await readOnly.getByRole("textbox").count(), 0);
    } finally {
      await auditContext.close();
      provider.revokeCredential(auditKey.credential.id);
    }
  } catch (cause) {
    console.error((await page.locator("body").innerText()).slice(0, 2600));
    throw cause;
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await context.close();
    provider.revokeCredential(key.credential.id);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
}

export async function exerciseReportTasks({ page, base, browser, webDistPath, store, node, projectId, dialog, reportEndpoint, ownRunId, completeReport, screenshotDir }) {
  const rows = () => store.db.prepare("SELECT * FROM report_pilot_runs WHERE project_id=? ORDER BY created_at, run_id").all(projectId);
  const navigate = async hash => { await page.goto(base + hash); await page.reload(); };
  const shot = useScreenshot(page, screenshotDir, projectId);
  const form = page.getByRole("region", { name: "Задание для отчёта", exact: true });
  const fill = async question => {
    const input = form.getByLabel("Вопрос для отчёта", { exact: true });
    assert.equal(await input.inputValue(), "");
    await input.fill(question);
    await form.getByLabel("Период документов", { exact: true }).fill("Июль и август 2026");
  };
  const packLink = "#processes?packId=internal-report";
  const version = dialog.getByLabel("Версия пакета", { exact: true });
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].run_id, ownRunId);
  assert.equal(rows()[0].intent, "initial");
  await navigate("#runs/" + ownRunId);
  assert.equal(await button(page, "Выбрать факт для памяти").count(), 0, "shared legacy identity cannot save a report claim");
  await memoryAsReviewer({ browser, webDistPath, store, projectId, ownRunId, screenshotDir });
  await button(page, "Следующий отчёт").click();
  const question = "Покажи рост количества заявок в процентах.";
  await fill(question);
  assert.equal(await form.getByLabel("Метки в источнике", { exact: true }).count(), 0);
  const hideReply = async route => {
    const result = await route.fetch();
    assert.equal(result.status(), 201);
    await route.fulfill({ status: 201, body: "{", contentType: "application/json" });
  };
  await page.route(reportEndpoint, hideReply);
  await button(form, "Запустить отчёт").click();
  await button(form, "Проверить отправку").waitFor();
  assert.equal(await form.getByLabel("Вопрос для отчёта", { exact: true }).isDisabled(), true);
  const values = await page.evaluate(() => Object.keys(sessionStorage).filter(k => k.startsWith("agat.pending-report.")).map(k => sessionStorage.getItem(k)));
  assert.deepEqual(values, [rows()[1].request_id + ":" + rows()[1].submission_id], "the browser persists only request and delivery UUIDs");
  await page.unroute(reportEndpoint, hideReply);
  await page.reload();
  await button(page, "Следующий отчёт").click();
  await button(form, "Открыть запуск").click();
  const second = rows()[1];
  await page.waitForURL("**/#runs/" + second.run_id);
  assert.equal(rows().length, 2);
  assert.equal(second.intent, "repeat");
  assert.notEqual(second.task_id, rows()[0].task_id);
  assert.ok(second.parent_decision_id);
  assert.deepEqual(JSON.parse(store.getRun(second.run_id, projectId).input), {
    schemaVersion: "report-request.v1", question, period: "Июль и август 2026", requirements: [],
  });
  const { artifact } = await completeReport(second.run_id);
  await page.reload();
  const review = page.locator(".report-review");
  await button(review, "Нужны исправления").click();
  const correction = review.getByRole("form", { name: "Запрос исправлений" });
  await correction.getByRole("textbox").fill("Личный комментарий проверяющего");
  await button(correction, "Сохранить решение").click();
  await button(review, "Подготовить исправление").click();
  assert.equal(await button(review, "Выбрать факт для памяти").count(), 0);
  await fill("Сравни количество заявок и укажи формулу.");
  await form.getByLabel("Режим запуска отчёта").selectOption("queue");
  await shot(form, "correction");
  await button(form, "Поставить отчёт в очередь").click();
  await page.waitForURL(url => url.hash.startsWith("#runs/") && !url.hash.endsWith(second.run_id));
  const fix = rows()[2];
  assert.equal(rows().length, 3);
  assert.equal(fix.task_id, second.task_id);
  assert.equal(fix.intent, "rework");
  assert.equal(fix.parent_decision_id, store.getBusinessReportDecisions(artifact.id, projectId).decisions[0].id);
  assert.doesNotMatch(store.getRun(fix.run_id, projectId).input, /Личный комментарий/);
  await navigate(packLink);
  const metrics = dialog.locator(".report-metrics");
  await metrics.locator("summary").click();
  const metric = label => metrics.getByText(label, { exact: true }).locator("..").locator("dd").innerText();
  assert.equal(await metric("Задачи"), "2");
  assert.equal(await metric("Попытки"), "3");
  assert.equal(await metric("Принято из проверенных"), "1 из 1");
  assert.equal(await metric("С исправлениями"), "2");
  assert.equal(await metric("В работе и очереди"), "1");
  await shot(metrics, "metrics");
  store.cancelProcessInstance(fix.instance_id, projectId);
  await button(metrics, "Обновить показатели").click();
  await metrics.getByText(/отменено — 1/).waitFor();
  const observations = dialog.locator(".report-usage");
  await observations.locator("summary").click();
  const calculate = button(observations, "Рассчитать показатели");
  await calculate.click();
  const overview = observations.getByRole("region", { name: "Результаты наблюдения" });
  const total = label => overview.getByText(label, { exact: true }).locator("..").locator("dd").innerText();
  assert.equal(await total("Начато задач"), "2");
  assert.equal(await total("Отправлено"), "2");
  assert.equal(await total("Принято"), "1");
  assert.match(await total("Без личной записи"), /^2 .*100/);
  await shot(overview.locator(".report-metrics__summary"), "usage");
  const sample = observations.getByLabel("Выборка", { exact: true });
  await sample.selectOption("demo");
  assert.equal(await overview.count(), 0);
  await calculate.click();
  await overview.getByText(/нет начатых задач/).waitFor();
  await sample.selectOption("real");
  await calculate.click();
  await observations.getByRole("alert").filter({ hasText: "Укажите UUID" }).waitFor();
  await sample.selectOption("test");
  await observations.locator("summary").click();
  await version.selectOption("3");
  await dialog.getByLabel("Локальная модель автора отчёта", { exact: true }).waitFor();
  await dialog.getByRole("checkbox", { name: new RegExp(`My report sources ${projectId}`) }).check();
  await button(dialog, "Установить пакет").click();
  await button(dialog, "Переключить на v3").click();
  await dialog.getByText("Активная версия пакета: v3.", { exact: false }).waitFor();
  const installation = store.getProcessPackInstallation("internal-report", projectId);
  assert.equal(installation.version, 3);
  assert.deepEqual(Object.keys(installation.agentIds), ["reviewer"]);
  await metrics.locator("summary").click();
  assert.equal(await metric("Доля принятых"), "Нет данных");
  await fill("Посчитай рост за период и укажи источник.");
  const labels = form.getByLabel("Метки в источнике", { exact: true });
  await labels.fill(".*");
  assert.equal(await button(form, "Запустить отчёт").isDisabled(), true);
  await labels.fill("requests");
  await form.getByLabel("Требования к отчёту", {exact: true}).fill("Покажи формулу для роста за период.");
  await shot(labels, "scoped");
  await button(form, "Запустить отчёт").click();
  await page.waitForURL(/#runs\//);
  const last = rows()[3];
  assert.equal(rows().length, 4);
  assert.equal(last.process_id, installation.processId);
  assert.equal(last.intent, "initial");
  const scopedInput = JSON.parse(store.getRun(last.run_id, projectId).input);
  assert.equal(scopedInput.schemaVersion, "report-request.v2");
  assert.deepEqual(scopedInput.requiredSourceTerms, ["requests"]);
  const { sourceMarker } = await completeReport(last.run_id, installation, false);
  assert.equal(store.getRun(last.run_id, projectId).status, "waiting_approval");
  await page.reload();
  const draft = page.getByRole("region", { name: "Черновик отчёта" });
  await draft.waitFor({ timeout: 7000 });
  await page.getByText(/Подтверждение разрешает сохранить отчёт\./).first().waitFor({ timeout: 5000 });
  await draft.locator("summary").click();
  await draft.getByText("Покажи формулу для роста за период.").waitFor();
  await draft.getByText("(120 − 100) / |100| × 100 = 20 %", { exact: true }).waitFor();
  await draft.getByText("Причины изменений неизвестны").waitFor();
  await draft.getByText("requests", { exact: true }).waitFor();
  await draft.locator("a[href^='#knowledge?']").first().waitFor();
  assert.equal(await draft.getByRole("link", { name: "[" + sourceMarker + "]", exact: true }).count(), 2);
  assert.equal(await button(page.locator("#run-result"), "Скачать").count(), 0);
  await shot(draft, "draft");
  await navigate("#approvals");
  await page.locator(".approval-queue__item").filter({ hasText: "Отчёт по документам за один шаг" }).first().click({timeout: 7000});
  await draft.waitFor({ timeout: 7000 });
  await draft.getByRole("link", {name: "Открыть запуск и источники"}).waitFor();
  await shot(draft, "inbox");
  const response = page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/approvals/"));
  await button(page, "Разрешить продолжение").click();
  assert.equal((await response).status(), 204);
  assert.equal(store.getRun(last.run_id, projectId).status, "completed");
  assert.equal(store.listRunArtifacts(last.run_id).filter(a => a.name === "internal-report.md").length, 1);

  await navigate("#runs");
  await button(page, "Отчёты").click();
  await fill("Посчитай рост по одному отделу.");
  await labels.fill("Отдел закупок");
  await button(form, "Запустить отчёт").click();
  await page.waitForURL(/#runs\//);
  const blocked = rows()[4];
  await completeReport(blocked.run_id, installation, false);
  assert.equal(store.getRun(blocked.run_id, projectId).status, "failed");
  assert.equal(store.listRunArtifacts(blocked.run_id).length, 0);
  await page.reload();
  const result = page.locator("#run-result");
  await result.getByText(/В цитируемых фрагментах нет всех обязательных меток/).waitFor({timeout: 7000});
  assert.equal(await result.getByRole("button", {name: /^Скачать/}).count(), 0);
  assert.equal(await draft.count(), 0);
  assert.equal(await result.getByText(/Объём заявок вырос/).count(), 0);
  await shot(result, "blocked");
  await exerciseTableComparison({ store, node, projectId, page, navigate, packLink, dialog, version, form, draft, result, shot });
  await navigate(packLink);
  await version.selectOption("2");
  await button(dialog, "Вернуться к v2").click();
  await dialog.getByText("Активная версия пакета: v2.", { exact: false }).waitFor();
  assert.equal(store.getProcessPackInstallation("internal-report", projectId).version, 2);
  // A tab duplicated before the first submission can retain the old draft ID.
  const duplicate = await page.context().newPage();
  try {
    const previous = rows()[0];
    await duplicate.addInitScript(({ project, manifest, id }) => {
      sessionStorage.setItem("agat.report-usage.v1:" + project + ":" + manifest + ":new", "pack:" + id);
    }, { project: projectId, manifest: previous.manifest_sha256, id: previous.request_id });
    await duplicate.goto(base + "#runs");
    await button(duplicate, "Отчёты").click();
    const task = duplicate.getByRole("region", { name: "Задание для отчёта", exact: true });
    const input = task.getByLabel("Вопрос для отчёта", { exact: true });
    const changed = "Сравни количество заявок в двух периодах и покажи формулу.";
    await button(task, "Начать как новую задачу").waitFor();
    await input.fill(changed);
    await task.getByLabel("Период документов", { exact: true }).fill("Июль и август 2026");
    const before = rows().length;
    // Drop the conflict response in a copied tab. GET must not claim the
    // original submission was the answer to the new question.
    if (projectId === "mobile") {
      await duplicate.route(reportEndpoint, async route => {
        const posted = route.request().postDataJSON();
        assert.equal(posted.requestId, previous.request_id);
        assert.notEqual(posted.submissionId, previous.submission_id);
        assert.equal((await route.fetch()).status(), 409);
        await route.fulfill({ status: 200, body: "{", contentType: "application/json" });
      }, { times: 1 });
      await button(task, "Запустить отчёт").click();
      await button(task, "Проверить отправку").click();
      await task.getByRole("alert").filter({ hasText: "другой отправке" }).waitFor();
      assert.equal(await button(task, "Открыть запуск").count(), 0);
      assert.equal(await input.inputValue(), changed);
      assert.equal(rows().length, before);
    }
    await button(task, "Запустить отчёт").click();
    await task.getByRole("alert").filter({ hasText: "уже использован" }).waitFor();
    assert.equal(await input.inputValue(), changed);
    assert.equal(await button(task, "Проверить отправку").count(), 0);
    assert.equal(rows().length, before);
    await button(task, "Запустить отчёт").click();
    await duplicate.waitForURL(/#runs\//);
    const fresh = rows().at(-1);
    assert.equal(rows().length, before + 1);
    assert.notEqual(fresh.request_id, previous.request_id);
    assert.equal(new URL(duplicate.url()).hash, "#runs/" + fresh.run_id);
    store.cancelProcessInstance(fresh.instance_id, projectId);
  } finally { await duplicate.close(); }
}

async function exerciseTableComparison({ store, node, projectId, page, navigate, packLink, dialog, version, form, draft, result, shot }) {
  const embeddingModel = "embeddinggemma";
  const collection = store.createKnowledgeCollection({ name: "Заявки по отделам", embeddingModel }, projectId);
  const csv = "Отдел,Месяц,Заявки\nБухгалтерия,Январь,8\nИтого,Январь,80\nБухгалтерия,Февраль,10\nИтого,Февраль,60\n";
  await store.uploadKnowledgeDocument(collection.id, { name: "departments.csv", mediaType: "text/csv",
    contentBase64: Buffer.from(csv).toString("base64") }, projectId);
  for (let job = store.leaseKnowledgeEmbedding(node); job; job = store.leaseKnowledgeEmbedding(node)) {
    store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0, 0] })));
  }
  await navigate(packLink);
  await version.selectOption("4");
  await dialog.getByRole("checkbox", { name: /Заявки по отделам/ }).check();
  await button(dialog, "Установить пакет").click();
  await button(dialog, "Переключить на v4").click();
  await dialog.getByText("Активная версия пакета: v4.", { exact: false }).waitFor();
  const installed = store.getProcessPackInstallation("internal-report", projectId);
  assert.equal(installed.version, 4);
  const field = name => form.getByLabel(name, { exact: true });
  for (const scenario of ["schema", "wrong-cells", "correct"]) {
    const correct = scenario === "correct";
    await navigate("#runs");
    await button(page, "Отчёты").click();
    await field("Вопрос для отчёта").fill("Как изменилось число заявок в бухгалтерии?");
    assert.equal(await field("Лист").inputValue(), "CSV");
    await field("Столбец группы").fill("Отдел");
    await field("Группа").fill("Бухгалтерия");
    await field("Столбец периода").fill("Месяц");
    await field("Столбец показателя").fill("Заявки");
    await field("Первый период").fill("Январь");
    await field("Второй период").fill("январь ");
    assert.equal(await button(form, "Запустить отчёт").isDisabled(), true);
    await field("Второй период").fill("Февраль");
    await form.getByRole("combobox", { name: "Операция", exact: true }).selectOption("percent_change");
    await shot(form.locator(".report-table-fields"), "table-input");
    await button(form, "Запустить отчёт").click();
    await page.waitForURL(/#runs\//);
    const runId = new URL(page.url()).hash.split("/")[1];
    const lease = store.leaseNext(node);
    assert.equal(lease.agent.id, installed.agentIds.reviewer);
    assert.equal(lease.run.id, runId);
    const [hit] = store.searchKnowledge(node, lease.leaseId, {
      queries: [{ embeddingModel, collectionIds: [collection.id], vector: [1, 0, 0] }],
    }).hits;
    const sourceRefs = [hit.marker];
    const [a, b, change] = correct ? [8, 10, 25] : [80, 60, -25];
    store.completeLease(node, lease.leaseId, JSON.stringify({ schemaVersion: "business-report.v1", status: "ready",
      summary: correct ? "В феврале бухгалтерия получила на 25 % больше заявок, чем в январе." : "Ошибочный итог по отделу",
      claims: [{ id: "count", text: `Январь — ${a} заявок, февраль — ${b}.`, sourceRefs }],
      calculations: [{ id: "change", operation: "percent_change", operands: [a, b], result: scenario === "schema" ? "private-output" : change, sourceRefs }],
      artifactRefs: [], limitations: ["В таблице нет данных о причинах изменения."] }));
    await page.reload();
    assert.equal(store.listRunArtifacts(runId).length, 0);
    if (!correct) {
      assert.equal(store.getRun(runId, projectId).status, "failed");
      await result.getByText(scenario === "schema" ? /должны быть числами/ : /Расчёт модели не совпадает с заданной операцией/).waitFor({ timeout: 7000 });
      assert.equal(await result.getByText("private-output", { exact: false }).count(), 0);
      assert.equal(await draft.count(), 0);
      assert.equal(await result.getByText("Ошибочный итог по отделу", { exact: true }).count(), 0);
      await shot(result, scenario === "schema" ? "table-schema" : "table-blocked");
      continue;
    }
    const comparison = draft.getByRole("region", { name: "Параметры сравнения" });
    await comparison.getByText("C4", { exact: true }).waitFor({ timeout: 7000 });
    assert.deepEqual(await comparison.locator("code").allTextContents(), ["C2", "C4"]);
    assert.deepEqual(await comparison.locator("tbody strong").allTextContents(), ["8", "10"]);
    await draft.getByText("(10 − 8) / |8| × 100 = 25 %", { exact: true }).waitFor();
    assert.equal(store.getRun(runId, projectId).status, "waiting_approval");
    await shot(draft, "table-draft");
    // A newly indexed competitor did not appear in the reviewer's original search.
    await store.uploadKnowledgeDocument(collection.id, { name: "other.csv", mediaType: "text/csv",
      contentBase64: Buffer.from(csv.replace("Февраль,10", "Февраль,999")).toString("base64") }, projectId);
    const job = store.leaseKnowledgeEmbedding(node);
    store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [0, 1, 0] })));
    const pending = store.getRun(runId, projectId).stages.find(s => s.status === "waiting_approval");
    store.decideApproval(pending.id, true, projectId);
    await page.reload();
    await result.getByText(/Найдено несколько подходящих/).waitFor({ timeout: 7000 });
    assert.equal(store.listRunArtifacts(runId).length, 0);
    assert.equal(await draft.count(), 0);
    await shot(result, "table-changed");
  }
}
