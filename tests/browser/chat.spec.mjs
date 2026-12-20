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

test("owner starts a chat, reads a worker response and cancels the follow-up", async ({ page }, testInfo) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => {
    if (["warning", "error"].includes(event.type()) && !/server responded with a status of 401/.test(event.text())) errors.push(event.text());
  });
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-chat-browser-"));
  const port = fixturePort("chat");
  const origin = `http://127.0.0.1:${port}`;
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: directory });
  const owner = new LocalIdentityProvider(store.db, origin).bootstrap("chat-owner");
  const agent = store.createAgent({ name: "Справочная служба", model: "chat-fixture", role: "Ответы", systemPrompt: "Answer." });
  const worker = store.registerNode({ name: "fixture", platform: "test", models: ["chat-fixture"], enrollmentToken: "unused" });
  const shutdown = new AbortController();
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
    localAuthOrigin: origin, chat: { enabled: true }, adminToken: "", oidcEnabled: false, temporalEnabled: false, mcpEnabled: false,
    a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false, allowedOrigins: [origin],
    serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)) },
  store, undefined, undefined, undefined, undefined, undefined, shutdown.signal);
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    await page.goto(origin + "/#runs");
    await page.getByLabel("Персональный ключ", { exact: true }).fill(owner.token);
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(page).toHaveTitle(/Агат|Agat/i);
    await expect(page).toHaveURL(/#runs/);
    await expect(page.getByRole("heading", { name: "Запуски", level: 1, exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Диалоги", exact: true }).click();
    const box = page.getByRole("dialog", { name: "Диалоги" });
    await box.getByLabel("Агент диалога").selectOption(agent.id);
    await box.getByRole("button", { name: "Начать диалог" }).click();
    await box.getByLabel("Сообщение", { exact: true }).fill("Какие документы требуются?");
    await box.getByRole("button", { name: "Отправить" }).click();
    await expect(box.getByText("Открыть запуск · В очереди")).toBeVisible();
    const lease = store.leaseNext(worker.id);
    expect(lease).toBeTruthy();
    store.completeLease(worker.id, lease.leaseId, "Приложите договор и счёт.");
    await expect(box.getByText("Приложите договор и счёт.")).toBeVisible();
    expect(await box.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("chat.png") });
    await box.getByLabel("Сообщение", { exact: true }).fill("Куда приложить?");
    await box.getByRole("button", { name: "Отправить" }).click();
    await box.getByRole("button", { name: "Отменить запуск" }).click();
    await expect(box.getByText("Открыть запуск · Отменён")).toBeVisible();
    await box.getByRole("button", { name:"Очистить историю" }).click();
    await expect(box.getByRole("group", { name:"Подтверждение очистки" })).toBeVisible();
    await box.getByRole("button", { name:"Сохранить историю" }).click();
    await box.getByText("Открыть запуск · Завершён").click();
    await expect(box).toHaveCount(0);
    await expect(page).toHaveURL(/#runs\//);
    await expect(page.locator("vite-error-overlay")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    shutdown.abort();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
