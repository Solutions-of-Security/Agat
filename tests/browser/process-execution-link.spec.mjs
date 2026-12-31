import { expect } from "@playwright/test";
import { routedTest, test } from "./isolated-coordinator.mjs";
import { start } from "./process-intent-fixture.mjs";

const path = (processId, id) => "/#processes?processId=" + processId + "&tab=executions&instanceId=" + id;
const list = page => page.locator(".process-executions-page");
const row = (page, id) => list(page).locator("tr").filter({has: page.getByTitle(id, {exact: true})});

test("the exact older execution is first beyond both overview limits and safe replay is explicit", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {instance} = start(store, false);
  await page.goto(base + "/#runs/" + instance.runId);
  const summary = page.getByRole("region", {name: "Текущее состояние запуска"});
  await summary.getByRole("button", {name: "Остановить", exact: true}).click();
  const approval = summary.getByRole("group", {name: "Подтверждение остановки запуска"});
  await approval.getByRole("button", {name: "Остановить", exact: true}).click();
  await expect(summary.getByRole("status")).toContainText("Отменён");
  await expect(summary).toContainText(instance.id);
  expect(store.getProcessInstance(instance.id).status).toBe("cancelled");
  for (let i = 0; i < 101; ++i) store.startProcess(instance.processId, {input: "Более новый запуск " + i, version: 1});
  expect(store.listProcessInstances().some(item => item.id === instance.id)).toBe(false);
  const writes = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().includes("/process-instances/")) {
      writes.push([new URL(req.url()).pathname, req.postDataJSON()]);
    }
  });
  await page.reload();
  const open = summary.getByRole("link", {name: "Открыть выполнение для повтора"});
  await expect(open).toBeVisible();
  await open.evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
  expect(await summary.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({path: info.outputPath("finished-handoff.png"), scale: "css"});
  await open.click();
  await expect(page).toHaveURL(base + path(instance.processId, instance.id));
  const linked = row(page, instance.id);
  await expect(linked).toBeVisible();
  await expect(list(page).getByText(instance.id, {exact: true})).toBeVisible();
  expect(await list(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(list(page).locator("tbody tr").first().getByTitle(instance.id, {exact: true})).toBeVisible();
  await expect(list(page).locator("tbody tr")).toHaveCount(20);
  expect(writes).toEqual([]);
  await page.screenshot({path: info.outputPath("previous-execution.png"), scale: "css"});
  await linked.getByRole("button", {name: "Безопасно повторить экземпляр"}).click();
  await expect.poll(() => store.listProcessInstances(500).filter(item => item.replayOfInstanceId === instance.id)).toHaveLength(1);
  expect(writes).toEqual([["/api/v1/process-instances/" + instance.id + "/replay", {mode: "safe"}]]);
  await expect(linked).toHaveCount(1);
  const replay = store.listProcessInstances(500).find(item => item.replayOfInstanceId === instance.id);
  const receipt = list(page).getByRole("status");
  await expect(receipt).toContainText(replay.id);
  await receipt.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("new-execution.png"), scale: "css"});
  await receipt.getByRole("button", {name: "Открыть повтор"}).click();
  await expect(page).toHaveURL(base + "/#runs/" + replay.runId);
});

routedTest("a missing or mismatched link cannot offer actions on another instance", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {instance} = start(store, false);
  expect(store.cancelProcessInstance(instance.id)).toBe(true);
  const second = store.createProcess({name: "Другой процесс", graph: store.getProcess(instance.processId).draftGraph});
  store.publishProcess(second.id);
  const other = store.startProcess(second.id, {input: "Соседний запуск", version: 1});
  const unavailable = list(page).getByRole("alert");
  const replay = list(page).getByRole("button", {name: "Безопасно повторить экземпляр"});
  await page.goto(base + path(instance.processId, other.id));
  await expect(unavailable).toBeVisible();
  await expect(replay).toHaveCount(0);
  await page.screenshot({path: info.outputPath("missing-execution.png"), scale: "css"});
  await page.getByRole("tab", {name: "Схема", exact: true}).click();
  await expect(page.locator(".process-executions-toggle")).toBeDisabled();
  await page.getByRole("tab", {name: "Выполнения", exact: true}).click();
  for (const id of ["missing", instance.id + "&instanceId=" + instance.id]) {
    await page.goto(base + path(instance.processId, id));
    await expect(unavailable).toBeVisible();
    await expect(replay).toHaveCount(0);
  }
  await list(page).getByRole("link", {name: "К последним выполнениям процесса"}).click();
  await expect(row(page, instance.id)).toBeVisible();
  await page.route("**/overview?instanceId=" + instance.id, async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.linkedInstance = {...snapshot.linkedInstance, id: "different"};
    await route.fulfill({response, json: snapshot});
  });
  await page.goto(base + path(instance.processId, instance.id));
  await expect(unavailable).toBeVisible();
  await expect(replay).toHaveCount(0);
});

test("an unknown process cannot fall back to the first process, and navigation clears a previous link", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {instance} = start(store, false);
  expect(store.cancelProcessInstance(instance.id)).toBe(true);
  await page.goto(base + path("unknown", instance.id));
  await expect(page.getByRole("alert").filter({hasText: "Процесс из ссылки недоступен"})).toBeVisible();
  await expect(page.getByRole("button", {name: "Безопасно повторить экземпляр"})).toHaveCount(0);
  await page.getByRole("link", {name: "К списку процессов"}).click();
  await page.goto(base + path(instance.processId, instance.id));
  await expect(list(page).getByText(instance.id, {exact: true})).toBeVisible();
  await page.locator(".sidebar__link.is-active:visible, .bottom-nav button[aria-current=page]:visible").click();
  await expect(page).toHaveURL(base + "/#processes");
  await expect(list(page).getByText(instance.id, {exact: true})).toHaveCount(0);
  await expect(row(page, instance.id)).toBeVisible();
  await expect(list(page).getByRole("alert")).toHaveCount(0);
});

test("neither a missing process nor a draft may trigger auto layout or a save behind an invalid link", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {instance} = start(store, false);
  const graph = store.getProcess(instance.processId).draftGraph;
  graph.nodes[1].position = {...graph.nodes[0].position};
  const draft = store.createProcess({name: "Черновик с наложением", graph});
  expect(store.listProcesses()[0].id).toBe(draft.id);
  const before = store.getProcess(draft.id).draftRevision;
  const writes = [];
  page.on("request", req => {
    if (req.method() === "PATCH") writes.push(req.url());
  });
  await page.clock.install();
  for (const id of ["unknown", draft.id]) {
    await page.goto(base + path(id, instance.id));
    await expect(page.getByRole("alert").filter({hasText: "Процесс из ссылки недоступен"})).toBeVisible();
    await page.clock.fastForward(2000);
    await page.evaluate(() => { window.location.hash = "#runs"; });
    await expect(page).toHaveURL(base + "/#runs");
    await expect(page.locator(".process-empty-page")).toHaveCount(0);
    expect(store.getProcess(draft.id).draftRevision).toBe(before);
    expect(writes).toEqual([]);
  }
});

routedTest("a replay receipt survives a failed refresh and returning from the schema tab", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {instance} = start(store, false);
  expect(store.cancelProcessInstance(instance.id)).toBe(true);
  let failing = false;
  await page.clock.install();
  await page.route("**/overview?instanceId=" + instance.id, route => failing
    ? route.fulfill({status: 503, json: {error: "Временно недоступно"}})
    : route.continue());
  await page.goto(base + path(instance.processId, instance.id));
  const repeat = row(page, instance.id).getByRole("button", {name: "Безопасно повторить экземпляр"});
  await expect(repeat).toBeEnabled();
  failing = true;
  await repeat.click();
  const unavailable = list(page).getByRole("alert");
  await expect(unavailable).toContainText("Список не обновлён");
  await expect(repeat).toBeDisabled();
  const replay = store.listProcessInstances().find(item => item.replayOfInstanceId === instance.id);
  const receipt = list(page).getByRole("status");
  await expect(receipt).toContainText(replay.id);
  await page.getByRole("tab", {name: "Схема", exact: true}).click();
  await page.screenshot({path: info.outputPath("stale-schema.png"), scale: "css"});
  await page.locator(".process-executions-toggle").click();
  const drawer = page.locator(".process-executions-drawer");
  await expect(drawer.getByRole("status")).toContainText(replay.id);
  await expect(drawer.getByRole("button", {name: "Безопасно повторить экземпляр"})).toBeDisabled();
  await page.getByRole("tab", {name: "Выполнения", exact: true}).click();
  failing = false;
  await page.clock.fastForward(16000);
  await expect(repeat).toBeEnabled();
  await page.getByRole("tab", {name: "Схема", exact: true}).click();
  await expect(receipt).toHaveCount(0);
  await page.getByRole("tab", {name: "Выполнения", exact: true}).click();
  await expect(receipt).toContainText(replay.id);
  await page.goto(base + path(instance.processId, replay.id));
  await expect(list(page).getByText(replay.id, {exact: true})).toBeVisible();
  await expect(receipt).toHaveCount(0);
});

routedTest("a late create response cannot replace an explicit handoff after closing the dialog", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {instance} = start(store, false);
  expect(store.cancelProcessInstance(instance.id)).toBe(true);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/v1/processes", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    await gate;
    await route.fulfill({response});
  });
  await page.goto(base + "/#processes?packId=internal-report");
  const dialog = page.getByRole("dialog", {name: "Новый процесс"});
  const target = base + path(instance.processId, instance.id);
  const repeat = row(page, instance.id).getByRole("button", {name: "Безопасно повторить экземпляр"});
  try {
    await dialog.getByRole("group", {name: "Источник процесса"}).getByRole("button", {name: "Базовая схема"}).click();
    await dialog.getByLabel("Название", {exact: true}).fill("Позднее создание");
    await dialog.getByRole("button", {name: "Создать процесс", exact: true}).click();
    await expect.poll(() => store.listProcesses().some(item => item.name === "Позднее создание")).toBe(true);
    await dialog.getByRole("button", {name: "Отмена", exact: true}).click();
    await page.evaluate(run => { window.location.hash = "#runs/" + run; }, instance.runId);
    await page.getByRole("link", {name: "Открыть выполнение для повтора"}).click();
    await expect(page).toHaveURL(target);
    await expect(repeat).toBeDisabled();
  } finally {
    release();
  }
  await expect(repeat).toBeEnabled();
  await expect(page).toHaveURL(target);
  await expect(list(page).getByText(instance.id, {exact: true})).toBeVisible();
});
