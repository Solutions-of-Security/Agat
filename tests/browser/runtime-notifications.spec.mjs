import {expect} from "@playwright/test";
import {test} from "./isolated-coordinator.mjs";

test("Temporal outage and recovery are distinct, quiet on refresh and scoped to a tab", async ({page, recovery}) => {
  await page.clock.install();
  let sample = 1;
  let connected = true;
  const message = () => "Снимок состояния " + sample;
  const mockOverview = target => target.route("**/api/v1/overview", async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const generatedAt = new Date(Date.UTC(2026, 10, 1, 12, sample)).toISOString();
    await route.fulfill({response, json: {
      ...snapshot, generatedAt,
      processRuntime: {mode: "temporal", connected, namespace: "internal", taskQueue: "private"},
      events: [{id: sample, level: "info", type: "process.scenario.temporal_observed", message: message(),
        createdAt: generatedAt, runId: null, stageId: null, nodeId: null, data: null}],
    }});
  });
  await mockOverview(page);
  const applied = async () => expect(page.locator("#overview")).toContainText(message());
  async function poll(online) {
    ++sample;
    connected = online;
    await page.clock.fastForward(16_000);
    await applied();
  }
  const bell = page.locator(".topbar__notifications");
  const drawer = page.locator(".notification-drawer");
  const notice = drawer.locator(".notification-item");
  const unread = notice.locator('[aria-label="Не прочитано"]');
  await page.goto(recovery.base + "/#overview");
  await applied();
  await bell.click();
  await expect(drawer).toContainText("Всё спокойно");
  await poll(true);
  await expect(notice).toHaveCount(0);
  await poll(false);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("Не удалось проверить связь с Temporal");
  await expect(unread).toHaveCount(1);
  const other = await page.context().newPage();
  try {
    ++sample;
    await other.addInitScript(token => localStorage.setItem("agat.admin-token.v1", token), recovery.adminToken);
    await mockOverview(other);
    await other.goto(recovery.base + "/#overview");
    await other.locator(".topbar__notifications").click();
    await expect(other.locator(".notification-item.is-unread")).toHaveCount(1);
    await drawer.getByRole("button", {name: "Прочитать всё"}).click();
    await other.getByRole("button", {name: "Прочитать всё"}).click();
    await expect(other.locator(".notification-item.is-unread")).toHaveCount(0);
  } finally {
    await other.close();
  }
  await poll(false);
  await expect(unread).toHaveCount(0);
  ++sample;
  await page.reload();
  await applied();
  await bell.click();
  await expect(notice).toHaveCount(1);
  await expect(unread).toHaveCount(0);
  await poll(true);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("Связь с Temporal восстановлена");
  await expect(notice).not.toContainText("Не удалось");
  await expect(unread).toHaveCount(1);
  await drawer.getByRole("button", {name: "Прочитать всё"}).click();
  await poll(true);
  await expect(unread).toHaveCount(0);
  await poll(false);
  await expect(unread).toHaveCount(1);
  await expect(notice).toContainText("Не удалось проверить связь с Temporal");
  await notice.click();
  await expect(page).toHaveURL(/#runs$/);
  await expect(drawer).toHaveCount(0);
});

test("project switches retain a read warning without session storage", async ({page, recovery}) => {
  recovery.store.createProject({id: "other", name: "Другой проект"});
  await page.addInitScript(() => {
    for (const method of ["getItem", "setItem", "removeItem"]) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (key, ...args) {
        if (this === sessionStorage && key.startsWith("agat:runtime-")) throw new Error("Storage disabled");
        return original.call(this, key, ...args);
      };
    }
  });
  await page.route("**/api/v1/overview", async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const projectId = route.request().headers()["x-agat-project-id"];
    await route.fulfill({response, json: {
      ...snapshot, processRuntime: {mode: "temporal", connected: false, namespace: null, taskQueue: null},
      events: [{id: 1, level: "info", type: "sample", message: "Активен " + projectId, createdAt: snapshot.generatedAt}],
    }});
  });
  await page.goto(recovery.base + "/#overview");
  const project = page.getByLabel("Активный проект");
  const bell = page.locator(".topbar__notifications");
  const warning = page.locator(".notification-item").filter({hasText: "Не удалось проверить связь с Temporal"});
  for (const [index, id] of ["default", "other", "default"].entries()) {
    if (index > 0) await project.selectOption(id);
    await expect(page.locator("#overview")).toContainText("Активен " + id);
    await bell.click();
    await expect(warning).toHaveCount(1);
    await expect(warning.locator('[aria-label="Не прочитано"]')).toHaveCount(index < 2 ? 1 : 0);
    if (index === 0) await page.getByRole("button", {name: "Прочитать всё"}).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".notification-drawer")).toHaveCount(0);
  }
});
