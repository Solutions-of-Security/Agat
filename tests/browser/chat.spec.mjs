import { fixturePort } from "./fixture-port.mjs";
import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { normalizeCatalogTools } from "../../apps/coordinator/dist/mcp.js";
import { ChatService } from "../../apps/coordinator/dist/chat-service.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";
import { LocalIdentityProvider } from "../../apps/coordinator/dist/local-identities.js";

async function withChat(page, scenario, expectedError, external = false, channel, scopes, projectOnly = false) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => {
    if (["warning", "error"].includes(event.type()) && !/server responded with a status of 401/.test(event.text()) &&
        !expectedError?.test(event.text())) errors.push(event.text());
  });
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-chat-browser-"));
  const port = fixturePort("chat");
  const origin = `http://127.0.0.1:${port}`;
  // Exercise the real external consent contract without running a provider.
  const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: directory,
    credentialsKey: "synthetic-chat-browser-only-test", modelEndpoints: external ? ["https://openrouter.ai/api/v1"] : [] });
  store.leaseServerModel = () => null;
  const identities = new LocalIdentityProvider(store.db, origin);
  const owner = identities.bootstrap("chat-owner");
  const useTelegram = channel === "telegram" || channel === "telegram-vote";
  if (useTelegram) store.createProject({ id: "other", name: "Другой проект" });
  const login = scopes ? identities.issueCredential(owner.principal.subject, {
    label: "Chat test", application: "agat-web", purpose: "personal", roles: ["admin"], projectIds: [projectOnly ? "default" : "*"],
    scopes, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  }) : owner;
  const telegram = useTelegram ? {
    project: "default", installation: "123456", token: "fixture", secret: "synthetic-in-process-only",
  } : undefined;
  const binding = telegram && identities.createBinding({
    provider: "telegram", installationId: telegram.installation, externalUserId: "23456",
    projectId: telegram.project, subject: identities.verify(owner.token).subject,
  });
  const model = external ? store.modelConnections.create("default", {
    provider: "openrouter", name: "Synthetic", model: "vendor/synthetic", upstream: "vendor",
    inputMicros: 1, outputMicros: 1, maxTokens: 100, budgetMicros: 10000, apiKey: "synthetic-only",
  }, "admin").reference : "chat-fixture";
  const agent = store.createAgent({ name: "Справочная служба", model, role: "Ответы", systemPrompt: "Answer." });
  const worker = store.registerNode({ name: "fixture", platform: "test", models: ["chat-fixture"], enrollmentToken: "unused" });
  const shutdown = new AbortController();
  const chat = { enabled: true, telegram,
      // The chat transport rejects this loopback target before opening a connection.
      ...((channel === "https" || channel === "run-notice") && { callback: { project: "default", url: "https://127.0.0.1/fixture", secret: "synthetic" } }),
  };
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
    localAuthOrigin: origin, chat, adminToken: "", oidcEnabled: false, temporalEnabled: false, mcpEnabled: channel === "telegram-vote",
    a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false, allowedOrigins: [origin],
    serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)) },
  store, undefined, undefined, undefined, undefined, undefined, shutdown.signal);
  // For Telegram and isolated run subscriptions, pump only the local test sender.
  const pump = ChatService.prototype.pump;
  const paused = telegram || channel === "run-notice" ? mock.method(ChatService.prototype, "pump", async () => {}) : undefined;
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    await page.goto(origin + "/#runs");
    await page.getByLabel("Персональный ключ", { exact: true }).fill(login.token);
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(page).toHaveTitle(/Агат|Agat/i);
    await expect(page).toHaveURL(/#runs/);
    await expect(page.getByRole("heading", { name: "Запуски", level: 1, exact: true })).toBeVisible();
    const box = page.getByRole("dialog", { name: "Диалоги" });
    if (!scopes || scopes.includes("run")) {
      await page.getByRole("button", { name: "Диалоги", exact: true }).click();
      await box.getByLabel("Агент диалога").selectOption(agent.id);
      if (binding) await box.getByLabel("Где вести диалог").selectOption(binding.id);
      if (channel === "https") await box.getByLabel("Передавать статусы на HTTPS-адрес проекта").check();
      await box.getByRole("button", { name: binding ? "Подключить Telegram" : "Начать диалог" }).click();
    }
    await scenario({ box, store, worker, identities, binding, telegram, pump, chat, owner, text: box.getByRole("textbox", { name: "Сообщение", exact: true }),
      send: box.getByRole("button", { name: "Отправить", exact: true }),
      retry: box.getByRole("button", { name: "Повторить отправку", exact: true }),
      runs: () => store.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n });
    await expect(page.locator("vite-error-overlay")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    shutdown.abort();
    paused?.mock.restore();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function seedDeliveries(box, store, count = 105) {
  const select = box.getByRole("combobox", { name: "Диалог", exact: true });
  await expect(box.getByLabel("Сообщение", { exact: true })).toBeVisible();
  const session = await select.inputValue();
  const insert = store.db.prepare(`INSERT INTO chat_outbox
    (id, session, body, status, attempts, created, due, attempt_id) VALUES(?, ?, ?, ?, 1, ?, ?, ?)`);
  const ids = [];
  const add = status => {
    const eventId = randomUUID();
    const now = Date.now() - 1000 * (count - ids.length);
    const event = { version: 1, eventId, type: "completed", projectId: "default",
      sequence: ids.length + 1, conversationId: session, turnId: null, runId: null };
    insert.run(eventId, session, JSON.stringify(event), status, now, now, randomUUID());
    ids.push(eventId);
  };
  store.atomic(() => {
    for (let i = 0; i < count; i++) add(i === 0 ? "unknown" : i === 1 ? "dead-letter" : "delivered");
  });
  await select.selectOption("");
  await expect(box.getByRole("button", { name: "Начать диалог" })).toBeVisible();
  await select.selectOption(session);
  const section = box.getByRole("region", { name: "Доставка уведомлений" });
  await expect(section).toBeVisible();
  return { ids, add, session, section, select };
}

test("an owner can review early delivery issues, page through history and refresh after a wrong response", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, store }) => {
    const { ids, add, session, section, select } = await seedDeliveries(box, store);
    await section.getByRole("button", { name: /К проверке · 2/ }).click();
    const list = section.getByRole("list", { name: "Уведомления" });
    const items = list.getByRole("listitem");
    await expect(items).toHaveCount(2);
    await expect(items.first()).toContainText(ids[1]);
    await expect(items.last()).toContainText(ids[0]);
    await expect(section.getByRole("button", { name: "К проверке", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(await box.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect(await list.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("chat-delivery-list.png") });
    await section.getByRole("button", { name: "Все", exact: true }).click();
    await expect(items).toHaveCount(50);
    await expect(items.first()).toContainText(ids[104]);
    await section.getByRole("button", { name: "Старее" }).click();
    await expect(items.first()).toContainText(ids[54]);
    add("delivered");
    store.db.prepare("UPDATE chat_outbox SET status = 'retry', due = ? WHERE id IN (?, ?)").run(Date.now() + 600_000, ids[2], ids[3]);
    await section.getByRole("button", { name: "Старее" }).click();
    await expect(items).toHaveCount(5);
    await expect(section.getByRole("group", { name: "Страница уведомлений" })).toBeFocused();
    await expect(items.last()).toContainText(ids[0]);
    await expect(items.nth(2)).toContainText("Ожидает повтора");
    store.db.prepare("UPDATE chat_outbox SET status = 'delivered' WHERE id = ?").run(ids[2]);
    store.db.prepare("UPDATE chat_outbox SET status = 'unknown' WHERE id = ?").run(ids[3]);
    await expect(items.nth(2)).toContainText("Доставлено");
    await expect(items.nth(1)).toContainText("Нет подтверждения");
    await expect(section.getByRole("button", { name: /К проверке · 3/ })).toBeVisible();
    await expect(section.getByRole("group", { name: "Страница уведомлений" })).toBeFocused();
    await section.getByRole("button", { name: "Новее" }).click();
    await expect(items.first()).toContainText(ids[54]);
    const refresh = section.getByRole("button", { name: "Обновить уведомления" });
    await refresh.click();
    await expect(items.first()).toContainText(ids[105]);
    await page.route("**/chat/conversations/*/deliveries?*", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), conversationId: "different" } });
    }, { times: 1 });
    await refresh.click();
    await expect(section.getByRole("alert")).toContainText("Не удалось проверить");
    await expect(items).toHaveCount(0);
    await refresh.click();
    await expect(items.first()).toContainText(ids[105]);
    store.db.prepare("UPDATE chat_outbox SET status = 'delivered' WHERE id = ?").run(ids[3]);
    await select.selectOption("");
    await expect(section).toHaveCount(0);
    await select.selectOption(session);
    await expect(section.getByRole("button", { name: /К проверке · 2/ })).toHaveAttribute("aria-expanded", "false");
    await section.getByRole("button", { name: /К проверке · 2/ }).click();
    await expect(items).toHaveCount(2);
    store.db.prepare("UPDATE chat_outbox SET status = 'delivered' WHERE session = ?").run(session);
    await refresh.click();
    await expect(section.getByText("Нет уведомлений для проверки.")).toBeVisible();
    const summary = section.getByRole("button", { name: /Последнее · Доставлено/ });
    await expect(summary).toBeVisible();
    await expect(summary).not.toContainText("К проверке");
  }, undefined, false, "https");
});

test("delivery filters ignore late responses and recover a changed page without losing the draft", async ({ page }) => {
  await withChat(page, async ({ box, store, text }) => {
    const { ids, section } = await seedDeliveries(box, store);
    await text.fill("Черновик");
    const gate = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    const finished = Promise.withResolvers();
    await page.route("**/chat/conversations/*/deliveries?filter=attention", async route => {
      const response = await route.fetch();
      waiting.resolve();
      await gate.promise;
      try { await route.fulfill({ response }); } finally { finished.resolve(); }
    }, { times: 1 });
    await section.getByRole("button", { name: /К проверке · 2/ }).click();
    await waiting.promise;
    const items = section.getByRole("listitem");
    try {
      await section.getByRole("button", { name: "Все", exact: true }).click();
      await expect(items.first()).toContainText(ids[104]);
    } finally { gate.resolve(); }
    await finished.promise;
    await expect(items).toHaveCount(50);
    await page.route("**/chat/conversations/*/deliveries?*before=*", route => route.fulfill({
      status: 409, json: { error: "Обновите список уведомлений." },
    }), { times: 1 });
    const older = section.getByRole("button", { name: "Старее" });
    await older.focus();
    await older.press("Enter");
    const results = section.getByRole("group", { name: "Страница уведомлений" });
    await expect(results).toBeFocused();
    await expect(results.getByRole("alert")).toContainText("Список изменился");
    await section.getByRole("button", { name: "Обновить уведомления" }).click();
    await expect(items.first()).toContainText(ids[104]);
    await expect(text).toHaveValue("Черновик");
  }, /server responded with a status of 409/, false, "https");
});

test("owner starts a chat, reads a worker response and cancels the follow-up", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, store, worker }) => {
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
  });
});

test("a lost chat response and a mismatched receipt preserve one frozen message and one run", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, text, send, retry, runs }) => {
    const bodies = [], receipts = [];
    const prompt = "Есть ли ответ на мой вопрос?";
    await page.route("**/api/v1/chat/conversations/*/turns", async route => {
      bodies.push(route.request().postData());
      const response = await route.fetch();
      const receipt = await response.json();
      receipts.push(receipt);
      if (bodies.length === 1) return route.abort("failed");
      if (bodies.length === 2) return route.fulfill({ response, json: { ...receipt, eventId: "unrelated" } });
      return route.fulfill({ response });
    });
    await text.fill(prompt);
    // Two submit events in one task must not race React's pending state.
    await send.evaluate(button => { button.form.requestSubmit(); button.form.requestSubmit(); });
    await expect(retry).toBeEnabled();
    await expect(text).toHaveValue(prompt);
    await expect(text).not.toBeEditable();
    await expect(box.getByRole("combobox")).toBeDisabled();
    await expect(box.getByRole("log").getByText(prompt)).toBeVisible();
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]).historyVersion).toMatch(/^[0-9a-f]{64}$/);
    expect(runs()).toBe(1);
    expect(await box.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("chat-retry.png") });
    await retry.click();
    await expect.poll(() => receipts.length).toBe(2);
    await expect(retry).toBeEnabled();
    await expect(text).toHaveValue(prompt);
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(text).toHaveValue("");
    await expect(box.getByRole("button", {name: "Отменить запуск"})).toBeEnabled();
    expect(receipts.map(entry => entry.duplicate)).toEqual([false, true, true]);
    expect(new Set(receipts.map(entry => entry.runId)).size).toBe(1);
    expect(new Set(bodies).size).toBe(1);
    expect(runs()).toBe(1);
  }, /net::ERR_FAILED/);
});

test("a chat request lost before delivery starts only after an explicit retry", async ({ page }) => {
  await withChat(page, async ({ text, send, retry, runs }) => {
    const bodies = [];
    await page.route("**/api/v1/chat/conversations/*/turns", async route => {
      bodies.push(route.request().postData());
      return bodies.length === 1 ? route.abort("failed") : route.continue();
    });
    await text.fill("Начать расчёт");
    await send.click();
    await expect(retry).toBeEnabled();
    expect(runs()).toBe(0);
    await retry.click();
    await expect(text).toHaveValue("");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(runs()).toBe(1);
  }, /net::ERR_FAILED/);
});

test("a concurrent history reset keeps the chat draft until the owner reviews it", async ({ page }) => {
  await withChat(page, async ({ box, text, send, runs }) => {
    const bodies = [];
    await page.route("**/api/v1/chat/conversations/*/turns", async route => {
      bodies.push(route.request().postDataJSON());
      if (bodies.length === 1) {
        const reset = await route.fetch({ url: route.request().url().replace(/turns$/, "reset"), postData: {} });
        expect(reset.status()).toBe(200);
      }
      await route.continue();
    });
    await text.fill("Подготовить отчёт");
    await send.click();
    const review = box.getByRole("button", { name: "Использовать текущую историю" });
    await expect(review).toBeEnabled();
    await expect(send).toBeDisabled();
    await expect(text).toHaveValue("Подготовить отчёт");
    await text.fill("Подготовить отчёт за март");
    await expect(send).toBeDisabled();
    expect(runs()).toBe(0);
    await review.click();
    await expect(send).toBeEnabled();
    expect(bodies).toHaveLength(1);
    await send.click();
    await expect(text).toHaveValue("");
    expect(bodies).toHaveLength(2);
    expect(bodies[1].historyVersion).not.toEqual(bodies[0].historyVersion);
    expect(runs()).toBe(1);
  }, /server responded with a status of 409/);
});

test("reset in this window preserves unsent text and requires history review", async ({ page }) => {
  await withChat(page, async ({ box, text, send, runs }) => {
    await text.fill("Первая реплика");
    await send.click();
    await box.getByRole("button", { name: "Отменить запуск" }).click();
    await expect(box.getByRole("button", { name: "Очистить историю" })).toBeEnabled();
    await text.fill("Новый черновик");
    await box.getByRole("button", { name: "Очистить историю" }).click();
    await box.getByRole("button", { name: "Подтвердить очистку" }).click();
    const review = box.getByRole("button", { name: "Использовать текущую историю" });
    await expect(review).toBeEnabled();
    await expect(text).toHaveValue("Новый черновик");
    await expect(send).toBeDisabled();
    await review.click();
    await expect(send).toBeEnabled();
    expect(runs()).toBe(1);
  });
});

test("chat closed from a second window leaves an unsent draft available to copy", async ({ page }) => {
  await withChat(page, async ({ box, text, send, runs }) => {
    await page.route("**/api/v1/chat/conversations/*/turns", async route => {
      const closed = await route.fetch({ url: route.request().url().replace(/turns$/, "close"), postData: {} });
      expect(closed.status()).toBe(200);
      await route.continue();
    });
    await text.fill("Не отправлять автоматически");
    await send.click();
    await expect(box.getByText("Диалог закрыт. Скопируйте черновик перед выходом.")).toBeVisible();
    await expect(text).toHaveValue("Не отправлять автоматически");
    await expect(text).not.toBeEditable();
    await expect(text).toBeEnabled();
    await expect(send).toHaveCount(0);
    expect(runs()).toBe(0);
  }, /server responded with a status of 409/);
});

test("an external chat needs fresh consent after reset and sends the original approval on retry", async ({ page }) => {
  await withChat(page, async ({ box, store, text, send, retry, runs }) => {
    const bodies = [];
    await page.route("**/api/v1/chat/conversations/*/turns", async route => {
      bodies.push(route.request().postDataJSON());
      if (bodies.length === 1) {
        const reset = await route.fetch({ url: route.request().url().replace(/turns$/, "reset"), postData: {} });
        expect(reset.status()).toBe(200);
        return route.continue();
      }
      if (bodies.length === 2) {
        const accepted = await route.fetch();
        expect(accepted.status()).toBe(200);
        return route.abort("failed");
      }
      return route.continue();
    });
    const consent = box.getByRole("checkbox", { name: /Разрешаю передать.*openrouter/i });
    await text.fill("Тестовое сообщение");
    await expect(send).toBeDisabled();
    await consent.check();
    await text.fill("Тестовое сообщение 2");
    await expect(consent).not.toBeChecked();
    await consent.check();
    await send.click();
    await box.getByRole("button", { name: "Использовать текущую историю" }).click();
    await expect(consent).not.toBeChecked();
    await expect(send).toBeDisabled();
    expect(runs()).toBe(0);
    await consent.check();
    await send.click();
    await expect(retry).toBeEnabled();
    await expect(box.getByText(/Повтор сохранит ваше согласие.*openrouter/i)).toBeVisible();
    await retry.click();
    await expect(text).toHaveValue("");
    expect(bodies).toHaveLength(3);
    expect(bodies[0].publicContextCode).toMatch(/^[a-f0-9]{12}$/);
    expect(bodies[1].publicContextCode).toMatch(/^[a-f0-9]{12}$/);
    expect(bodies[0].publicContextCode).not.toBe(bodies[1].publicContextCode);
    expect(bodies[2]).toEqual(bodies[1]);
    expect(runs()).toBe(1);
    expect(store.modelConnections.summary("default").calls).toEqual([]);
  }, /net::ERR_FAILED|server responded with a status of 409/, true);
});

test("delivery confirmation follows one attempt, preserves drafts and cannot run twice", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, store, text, runs }) => {
    const { ids, section } = await seedDeliveries(box, store, 2);
    const eventId = ids[0];
    const calls = [];
    const gate = Promise.withResolvers();
    const committed = Promise.withResolvers();
    await page.route("**/chat/conversations/*/replay", async route => {
      calls.push(route.request().postDataJSON());
      const response = await route.fetch();
      if (response.ok()) {
        committed.resolve();
        await gate.promise;
      }
      await route.fulfill({ response });
    });
    await text.fill("Мой черновик");
    await section.getByRole("button", { name: /К проверке · 2/ }).click();
    const open = section.getByRole("listitem").filter({ hasText: eventId }).getByRole("button", { name: "Сверить и повторить" });
    const confirm = page.getByRole("dialog", { name: "Повторить доставку?" });
    const check = confirm.getByRole("checkbox");
    const accept = confirm.getByRole("button", { name: "Поставить в очередь" });
    await open.click();
    await expect(confirm).toContainText(eventId);
    await expect(accept).toBeDisabled();
    await check.check();
    await expect(accept).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("chat-delivery-replay.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(open).toBeFocused();
    expect(calls).toHaveLength(0);
    await open.click();
    await expect(check).not.toBeChecked();
    await check.check();
    // The attempt was replaced by another coordinator during review.
    store.db.prepare("UPDATE chat_outbox SET attempt_id = ? WHERE id = ?").run(randomUUID(), eventId);
    await accept.click();
    await expect(box.getByRole("alert")).toContainText("Повтор отклонён");
    expect(calls).toHaveLength(1);
    await open.click();
    await expect(accept).toBeDisabled();
    await check.check();
    try {
      await accept.evaluate(button => { button.click(); button.click(); });
      await committed.promise;
      await expect(text).toBeDisabled();
      await expect(box.getByText("Запрашиваем повтор", { exact: false })).toBeVisible();
    } finally { gate.resolve(); }
    await expect(box.getByText("Повтор поставлен в очередь", { exact: false })).toContainText(eventId);
    await expect(text).toBeEnabled();
    await expect(text).toHaveValue("Мой черновик");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ eventId, confirmNotDelivered: true, deliveryVersion: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(calls[0].deliveryVersion).not.toBe(calls[1].deliveryVersion);
    expect(store.db.prepare("SELECT replays FROM chat_outbox WHERE id = ?").get(eventId).replays).toBe(1);
    expect(store.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'chat.delivery.replayed'").get().n).toBe(1);
    expect(runs()).toBe(0);
  }, /server responded with a status of 409/, false, "https");
});

test("lost and unrelated acknowledgements of committed replays require a new manual review", async ({ page }) => {
  await withChat(page, async ({ box, store, runs }) => {
    const { ids, section } = await seedDeliveries(box, store, 2);
    const calls = [];
    await page.route("**/chat/conversations/*/replay", async route => {
      calls.push(route.request().postDataJSON());
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      if (calls.length === 1) return route.abort("failed");
      return route.fulfill({ response, json: { ...await response.json(), eventId: ids[1] } });
    });
    await section.getByRole("button", { name: /К проверке · 2/ }).click();
    await section.getByRole("button", { name: "Все", exact: true }).click();
    for (const eventId of [ids[1], ids[0]]) {
      const item = section.getByRole("listitem").filter({ hasText: eventId });
      await item.getByRole("button", { name: "Сверить и повторить" }).click();
      const confirm = page.getByRole("dialog", { name: "Повторить доставку?" });
      if (eventId === ids[0]) await confirm.getByRole("checkbox").check();
      else await expect(confirm.getByRole("checkbox")).toHaveCount(0);
      await confirm.getByRole("button", { name: "Поставить в очередь" }).click();
      const alert = box.getByRole("alert");
      await expect(alert).toContainText("Постановка в очередь не подтверждена");
      await expect(alert).toContainText(eventId);
      await expect(item).toContainText("повторов вручную 1");
      await expect(box.getByText("Повтор поставлен в очередь", { exact: false })).toHaveCount(0);
    }
    await section.getByRole("button", { name: "Обновить уведомления" }).click();
    await expect(section.getByRole("listitem")).toHaveCount(2);
    expect(calls.map(item => item.eventId)).toEqual([ids[1], ids[0]]);
    expect(calls[0]).not.toHaveProperty("confirmNotDelivered");
    expect(store.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'chat.delivery.replayed'").get().n).toBe(2);
    expect(runs()).toBe(0);
  }, /net::ERR_FAILED/, false, "https");
});

test("a live review survives a neighbouring change but not a replacement of the selected attempt", async ({ page }) => {
  await withChat(page, async ({ box, store }) => {
    const { ids, session, section, select } = await seedDeliveries(box, store, 3);
    const due = Date.now() + 600_000;
    const update = store.db.prepare("UPDATE chat_outbox SET status = 'retry', due = ? WHERE id = ?");
    update.run(due, ids[2]);
    await select.selectOption("");
    await select.selectOption(session);
    await section.getByRole("button", { name: /К проверке · 2/ }).click();
    const calls = [];
    await page.route("**/chat/conversations/*/replay", async route => {
      calls.push(route.request().postDataJSON());
      return route.continue();
    });
    const open = section.getByRole("listitem").filter({ hasText: ids[0] }).getByRole("button", { name: "Сверить и повторить" });
    const confirm = page.getByRole("dialog", { name: "Повторить доставку?" });
    await open.click();
    await confirm.getByRole("checkbox").check();
    const refreshed = page.waitForResponse("**/chat/conversations/*/deliveries?filter=attention");
    update.run(due + 1, ids[2]);
    await refreshed;
    await expect(confirm.getByRole("checkbox")).toBeChecked();
    store.db.prepare("UPDATE chat_outbox SET attempt_id = ? WHERE id = ?").run(randomUUID(), ids[0]);
    await expect(confirm).toHaveCount(0);
    const interrupted = section.getByRole("alert").filter({ hasText: "Повтор не отправлен" });
    const results = section.getByRole("group", { name: "Страница уведомлений" });
    for (const replace of [true, false]) {
      await expect(interrupted).toContainText(ids[0]);
      await expect(results).toBeFocused();
      expect(calls).toHaveLength(0);
      await open.click();
      await expect(confirm.getByRole("checkbox")).not.toBeChecked();
      await confirm.getByRole("checkbox").check();
      const gate = Promise.withResolvers();
      const reading = Promise.withResolvers();
      await page.route("**/chat/conversations/*/deliveries?filter=attention", async route => {
        reading.resolve();
        await gate.promise;
        await route.continue();
      }, { times: 1 });
      update.run(due + (replace ? 2 : 3), ids[2]);
      try {
        await reading.promise;
        await confirm.getByRole("button", { name: "Поставить в очередь" }).click();
        await expect(section.getByText("Проверяем состояние…")).toBeVisible();
        expect(calls).toHaveLength(0);
        if (replace) store.db.prepare("UPDATE chat_outbox SET attempt_id = ? WHERE id = ?").run(randomUUID(), ids[0]);
      } finally { gate.resolve(); }
    }
    await expect(box.getByText("Повтор поставлен в очередь", { exact: false })).toContainText(ids[0]);
    expect(calls).toHaveLength(1);
  }, undefined, false, "https");
});

test("Telegram replay identifies an exact part and checks the binding again after review", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, store, worker, identities, binding, telegram, pump, runs }) => {
    await expect(box.getByText("Пишите боту", { exact: false })).toBeVisible();
    const sent = [];
    const local = new ChatService(store, identities, { enabled: true, telegram }, async (entry, verify) => {
      verify();
      sent.push(entry);
      return { status: entry.event.type === "accepted" ? "delivered" : "unknown" };
    });
    try {
      local.receiveTelegram(telegram.secret, { update_id: 101, message: {
        date: Math.floor(Date.now() / 1000) + 2, message_id: 501, text: "Длинный ответ",
        from: { id: 23456, is_bot: false }, chat: { type: "private", id: 23456 },
      } });
      const lease = store.leaseNext(worker.id);
      expect(lease).toBeTruthy();
      store.completeLease(worker.id, lease.leaseId, "Первая строка. ".repeat(400));
      await pump.call(local);
      expect(sent).toHaveLength(3);
      const section = box.getByRole("region", { name: "Доставка уведомлений" });
      await section.getByRole("button", { name: /К проверке · 2/ }).click();
      for (const index of [2, 1]) {
        const event = sent[index].event;
        const title = "Часть " + index + " из 2";
        const row = section.getByRole("listitem").filter({ hasText: title });
        await expect(row).toContainText(event.eventId);
        expect(sent[index].telegram.text.startsWith(title + " · " + event.eventId)).toBe(true);
        await row.getByRole("button", { name: "Сверить и повторить" }).click();
        const confirm = page.getByRole("dialog", { name: "Повторить доставку?" });
        await expect(confirm).toContainText(title);
        await expect(confirm).toContainText(event.eventId);
        await expect(confirm).toContainText("только эту часть");
        await confirm.getByRole("checkbox").check();
        if (index === 2) {
          await page.screenshot({ path: testInfo.outputPath("chat-telegram-part.png"), animations: "disabled" });
        } else expect(identities.deleteBinding(binding.id, "default")).toBe(true);
        await confirm.getByRole("button", { name: "Поставить в очередь" }).click();
        if (index === 2) {
          await expect(box.getByText("Повтор поставлен в очередь", { exact: false })).toContainText(event.eventId);
          await pump.call(local);
          expect(sent.at(-1)).toEqual(sent[2]);
        } else {
          await expect(box.getByRole("alert")).toContainText("Нет доступа к повтору");
          await pump.call(local);
        }
      }
      expect(sent).toHaveLength(4);
      expect(runs()).toBe(1);
    } finally { local.stop(); }
  }, /server responded with a status of 403/, false, "telegram");
});

test("a damaged notification has no replay control and does not hide its neighbours", async ({ page }) => {
  await withChat(page, async ({ box, store, text }) => {
    const { ids, section } = await seedDeliveries(box, store, 2);
    await text.fill("Отвечу позже");
    store.db.prepare("UPDATE chat_outbox SET body = ? WHERE id = ?").run('{"type":"invalid', ids[1]);
    await section.getByRole("button", { name: /К проверке · 2/ }).click();
    const damaged = section.getByRole("listitem").filter({ hasText: ids[1] });
    await expect(damaged).toContainText("Запись повреждена");
    await expect(damaged.getByRole("button")).toHaveCount(0);
    await expect(section.getByRole("listitem").filter({ hasText: ids[0] }).getByRole("button")).toBeEnabled();
    await expect(text).toHaveValue("Отвечу позже");
  }, undefined, false, "https");
});

async function openRunSubscription(page, box) {
  await box.getByLabel("Сообщение", { exact: true }).fill("Подготовить сводку по договору");
  await box.getByRole("button", { name: "Отправить", exact: true }).click();
  await box.getByText("Открыть запуск · В очереди").click();
  await expect(box).toHaveCount(0);
  const open = page.getByRole("button", { name: "Уведомления о запуске", exact: true });
  await open.click();
  const modal = page.getByRole("dialog", { name: "Уведомления о запуске", exact: true });
  return { open, modal, enable: modal.getByRole("button", { name: "Включить уведомления", exact: true }),
    disable: modal.getByRole("button", { name: "Отключить", exact: true }) };
}

test("owner opts in to run notifications and can stop delivery without cancelling the run", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, store }) => {
    const writes = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().includes("/chat/run-subscriptions/")) writes.push(request.postDataJSON());
    });
    const { open, modal, enable, disable } = await openRunSubscription(page, box);
    await expect(enable).toBeEnabled();
    await expect(modal).toContainText("HTTPS-приёмник проекта");
    await expect(modal).toContainText("30 дней");
    await expect(modal).not.toContainText(/127\.0\.0\.1|fixture|synthetic/);
    await expect(modal.locator("input")).toHaveCount(0);
    expect(writes).toHaveLength(0);
    expect(await modal.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("run-subscribe.png"), animations: "disabled" });
    await enable.click();
    await expect(disable).toBeEnabled();
    expect(writes).toHaveLength(1);
    expect(Object.keys(writes[0])).toEqual(["targetVersion"]);
    const watch = () => store.db.prepare("SELECT id, watch_run, closed FROM chat_sessions WHERE watch_run IS NOT NULL").get();
    const initial = watch();
    expect(initial.closed).toBe(0);
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(open).toBeFocused();
    await open.click();
    await disable.click();
    const confirm = page.getByRole("dialog", { name: "Отключить уведомления?" });
    await expect(confirm).toContainText("Запуск продолжится");
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    expect(writes).toHaveLength(1);
    await disable.click();
    await confirm.getByRole("button", { name: "Отключить подписку" }).click();
    await expect(modal.getByRole("heading", { name: "Подписка отключена" })).toBeVisible();
    expect(writes.slice(1)).toEqual([{ subscriptionId: initial.id }]);
    expect(watch().closed).toBe(1);
    expect(store.getRun(initial.watch_run).status).toBe("queued");
    await expect(enable).toHaveCount(0);
    await expect(disable).toHaveCount(0);
  }, undefined, false, "run-notice");
});

test("unrelated preview and lost subscription receipt never cause a second write", async ({ page }) => {
  await withChat(page, async ({ box, store }) => {
    let reads = 0, writes = 0;
    await page.route("**/chat/run-subscriptions/*", async route => {
      const result = await route.fetch();
      const original = await result.json();
      if (route.request().method() === "GET") {
        if (++reads === 1) return route.fulfill({ json: { ...original, runId: randomUUID() } });
        return route.fulfill({ response: result });
      }
      writes++;
      return route.fulfill({ status: 206, json: original });
    });
    const { modal, enable, disable } = await openRunSubscription(page, box);
    await expect(modal.getByRole("alert")).toContainText("Не удалось проверить подписку");
    await expect(enable).toHaveCount(0);
    await modal.getByRole("button", { name: "Обновить" }).click();
    await enable.click();
    await expect(disable).toBeEnabled();
    await expect(modal.getByRole("status")).toContainText("Изменение не подтверждено");
    expect(writes).toBe(1);
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM chat_sessions WHERE watch_run IS NOT NULL").get().n).toBe(1);
    await page.evaluate(() => { window.location.hash = "#overview"; });
    await expect(modal).toHaveCount(0);
    expect(writes).toBe(1);
  }, undefined, false, "run-notice");
});

test("previously subscribed owners can turn off notifications after the administrator removes the callback", async ({ page }) => {
  await withChat(page, async ({ box, store, chat }) => {
    const { open, modal, enable, disable } = await openRunSubscription(page, box);
    await enable.click();
    await expect(disable).toBeEnabled();
    await page.keyboard.press("Escape");
    chat.enabled = false;
    delete chat.callback;
    await page.reload();
    await expect(page.getByRole("button", { name: "Диалоги", exact: true })).toHaveCount(0);
    await open.click();
    await expect(modal.getByText(/Передача недоступна/)).toBeVisible();
    await disable.click();
    await page.getByRole("dialog", { name: "Отключить уведомления?" })
      .getByRole("button", { name: "Отключить подписку" }).click();
    await expect(modal.getByRole("heading", { name: "Подписка отключена" })).toBeVisible();
    expect(store.db.prepare("SELECT closed FROM chat_sessions WHERE watch_run IS NOT NULL").get().closed).toBe(1);
  }, undefined, false, "run-notice");
});

test("a replacement login cannot refresh the old tab's run subscription", async ({ page }) => {
  await withChat(page, async ({ box, owner, store }) => {
    const { modal, enable } = await openRunSubscription(page, box);
    await expect(enable).toBeEnabled();
    const incoming = page.waitForResponse(response => response.request().method() === "GET" &&
      response.url().includes("/chat/run-subscriptions/"));
    // Replace the browser cookie without updating the original tab's CSRF value.
    const login = await page.context().request.post(new URL("/api/v1/auth/local/login", page.url()).href,
      { data: { token: owner.token }, headers: { origin: new URL(page.url()).origin } });
    expect(login.status()).toBe(200);
    await modal.getByRole("button", { name: "Обновить" }).click();
    const refused = await incoming;
    expect(refused.status()).toBe(403);
    await expect(modal.getByRole("alert")).toContainText("Изменились права или сеанс");
    await expect(enable).toHaveCount(0);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM chat_sessions WHERE watch_run IS NOT NULL").get().n).toBe(0);
  }, /server responded with a status of 403/, false, "run-notice");
});

async function seedRunNotice(page, context, status = "unknown") {
  const { box, store, worker, identities, chat, pump } = context;
  const { modal, enable, disable } = await openRunSubscription(page, box);
  await enable.click();
  await expect(disable).toBeEnabled();
  const subscription = store.db.prepare("SELECT * FROM chat_sessions WHERE watch_run IS NOT NULL").get();
  // Use a file result for the withdrawal scenario. Ordinary chat runs default to history.
  if (status === "dead-letter") store.db.prepare("UPDATE runs SET result_destination = 'artifacts' WHERE id = ?")
    .run(subscription.watch_run);
  const lease = store.leaseNext(worker.id);
  expect(lease.run.id).toBe(subscription.watch_run);
  store.completeLease(worker.id, lease.leaseId, "Готово.");
  const sent = [];
  const deliver = async result => {
    const service = new ChatService(store, identities, chat, async (entry, verify, dispatch) => {
      verify();
      dispatch(() => sent.push(entry.event));
      return { status: result };
    });
    try { await pump.call(service); } finally { service.stop(); }
  };
  await deliver(status);
  expect(sent).toHaveLength(1);
  const event = sent[0];
  expect(event.subscriptionId).toBe(subscription.id);
  expect(event.type).toBe("completed");
  await modal.getByRole("button", { name: "Обновить", exact: true }).click();
  const section = modal.getByRole("region", { name: "Доставка уведомлений" });
  await section.getByRole("button", { name: /К проверке · 1/ }).click();
  const row = section.getByRole("listitem").filter({ hasText: event.eventId });
  const review = row.getByRole("button", { name: "Сверить и повторить" });
  return { modal, section, row, review, deliver, event, sent };
}

test("run subscription journal confirms an uncertain event and repeats only that notification", async ({ page }, testInfo) => {
  await withChat(page, async context => {
    const { modal, section, row, review, deliver, event, sent } = await seedRunNotice(page, context);
    const writes = [];
    page.on("request", request => {
      if (request.url().includes("/chat/run-subscriptions/") && request.url().endsWith("/replay")) {
        writes.push(request.postDataJSON());
      }
    });
    await expect(row).toContainText("Завершение запуска");
    await expect(row).toContainText("Нет подтверждения");
    await expect(review).toHaveAttribute("aria-disabled", "false");
    await review.scrollIntoViewIfNeeded();
    expect(await modal.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("run-notice-history.png"), animations: "disabled" });
    await review.click();
    const confirm = page.getByRole("dialog", { name: "Повторить доставку?" });
    await expect(confirm).toContainText(event.eventId);
    const accept = confirm.getByRole("button", { name: "Поставить в очередь" });
    await expect(accept).toBeDisabled();
    await confirm.getByRole("checkbox").check();
    await accept.click();
    await expect(modal.getByText(/Повтор поставлен в очередь/)).toBeVisible();
    expect(writes).toEqual([{ eventId: event.eventId, subscriptionId: event.subscriptionId, deliveryVersion: expect.stringMatching(/^[0-9a-f]{64}$/),
      confirmNotDelivered: true }]);
    await expect(section).toContainText("Нет уведомлений для проверки.");
    await section.getByRole("button", { name: "Все", exact: true }).click();
    await expect(row).toContainText("Ожидает отправки");
    await deliver("delivered");
    await section.getByRole("button", { name: "Обновить уведомления" }).click();
    await expect(row).toContainText("Доставлено");
    await expect(row).toContainText("повторов вручную 1");
    await expect(review).toHaveCount(0);
    expect(sent).toEqual([event, event]);
    expect(context.runs()).toBe(1);
    expect(context.store.getRun(event.runId).status).toBe("completed");
    const login = await page.context().request.post(new URL("/api/v1/auth/local/login", page.url()).href,
      { data: { token: context.owner.token }, headers: { origin: new URL(page.url()).origin } });
    expect(login.status()).toBe(200);
    await section.getByRole("button", { name: "Обновить уведомления" }).click();
    await expect(modal.getByRole("alert")).toContainText("Изменились права или сеанс");
    await expect(section).toHaveCount(0);
    await expect(modal).not.toContainText(event.eventId);
    expect(writes).toHaveLength(1);
  }, /server responded with a status of 403/, false, "run-notice");
});

test("subscription journal blocks obsolete notices and checks the replay acknowledgement", async ({ page }) => {
  await withChat(page, async context => {
    const { section, row, review, modal, event } = await seedRunNotice(page, context, "dead-letter");
    await expect(review).toBeVisible();
    // The result reference is withdrawn before review. The run still exists.
    expect(event.artifactIds).toHaveLength(1);
    const db = context.store.db;
    const replace = db.prepare("UPDATE artifacts SET storage_state = ? WHERE id = ?");
    replace.run("unavailable", event.artifactIds[0]);
    const refresh = section.getByRole("button", { name: "Обновить уведомления" });
    await refresh.click();
    await expect(row).toContainText("Событие потеряло актуальность");
    await expect(review).toHaveCount(0);
    replace.run("ready", event.artifactIds[0]);
    await refresh.click();
    await expect(review).toHaveAttribute("aria-disabled", "false");
    let posts = 0;
    await page.route("**/chat/run-subscriptions/*/replay", async route => {
      posts++;
      const response = await route.fetch();
      return route.fulfill({ json: { ...await response.json(), subscriptionId: randomUUID() } });
    });
    await review.click();
    const confirmation = page.getByRole("dialog", { name: "Повторить доставку?" });
    await expect(confirmation.getByRole("checkbox")).toHaveCount(0);
    await confirmation.getByRole("button", { name: "Поставить в очередь" }).click();
    await expect(modal.getByRole("alert")).toContainText("Постановка в очередь не подтверждена");
    await expect(section).toContainText("Нет уведомлений для проверки.");
    expect(posts).toBe(1);
    expect(context.runs()).toBe(1);
  }, undefined, false, "run-notice");
});

test("a closed subscription reflects an unconfirmed send that settled after disable", async ({ page }) => {
  await withChat(page, async context => {
    const { modal, section, event } = await seedRunNotice(page, context);
    // Hold the same attempt in sending across the HTTP disable transaction.
    const db = context.store.db;
    db.prepare("UPDATE chat_outbox SET status='sending',due=? WHERE id=?").run(Date.now() + 60_000, event.eventId);
    await modal.getByRole("button", { name: "Отключить", exact: true }).click();
    await page.getByRole("dialog", { name: "Отключить уведомления?" })
      .getByRole("button", { name: "Отключить подписку" }).click();
    await expect(modal.getByRole("heading", { name: "Подписка отключена" })).toBeVisible();
    const toggle = section.getByRole("button", { name: /Доставка · HTTPS/ });
    await expect(toggle).not.toContainText("К проверке");
    expect(db.prepare("UPDATE chat_outbox SET status='unknown' WHERE id=? AND status='sending'").run(event.eventId).changes).toBe(1);
    await toggle.click();
    await expect(section.getByRole("listitem")).toContainText("Нет подтверждения");
    await expect(toggle).toContainText("К проверке · 1");
    await expect(section.getByRole("button", { name: "Сверить и повторить" })).toHaveCount(0);
  }, undefined, false, "run-notice");
});

test("an emptied older attention page does not claim that all deliveries are resolved", async ({ page }) => {
  await withChat(page, async ({ box, store }) => {
    const { ids, section } = await seedDeliveries(box, store, 51);
    store.db.exec("UPDATE chat_outbox SET status='unknown'");
    await section.getByRole("button", { name: /К проверке ·/ }).click();
    await expect(section.getByRole("listitem")).toHaveCount(50);
    store.db.prepare("UPDATE chat_outbox SET status='delivered' WHERE id=?").run(ids[0]);
    await section.getByRole("button", { name: "Старее" }).click();
    await expect(section).toContainText("На этой странице больше нет уведомлений");
    await expect(section).not.toContainText("Нет уведомлений для проверки");
    await section.getByRole("button", { name: "Новее" }).click();
    await expect(section.getByRole("listitem")).toHaveCount(50);
  });
});

async function openBotControl(page, box) {
  await expect(box.getByText(/Пишите боту в личном чате/)).toBeVisible();
  await box.getByRole("button", { name: "Управление Telegram" }).click();
  const panel = page.getByRole("dialog", { name: "Управление Telegram" });
  await expect(panel.getByText("Бот 123456", { exact: true })).toBeVisible();
  return panel;
}

test("the Telegram administrator sees the project and can close the right conversations while preserving history", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, store, telegram, worker, identities }) => {
    await expect(box.getByText(/Пишите боту в личном чате/)).toBeVisible();
    const local = new ChatService(store, identities, { enabled: true, telegram }, async () => { throw new Error(); });
    try {
      local.receiveTelegram(telegram.secret, { update_id: 123, message: {
        date: Math.floor(Date.now() / 1000) + 2, message_id: 177, text: "Сохраните мой ответ",
        from: { id: 23456, is_bot: false }, chat: { type: "private", id: 23456 },
      } });
    } finally { local.stop(); }
    const lease = store.leaseNext(worker.id);
    expect(lease).toBeTruthy();
    const requests = [];
    page.on("request", request => {
      if (request.url().includes("/chat/telegram/")) requests.push(request.url().split("/").at(-1));
    });
    const panel = await openBotControl(page, box);
    await expect(panel.getByText("Проект default", { exact: true })).toBeVisible();
    await expect(panel.getByText("Открыто диалогов — 1", { exact: true })).toBeVisible();
    await expect(panel.getByText("Включён", { exact: true })).toBeVisible();
    expect(await panel.evaluate(d => d.scrollWidth <= d.clientWidth + 1)).toBeTruthy();
    await expect(panel).not.toContainText(telegram.secret);
    await page.screenshot({ path: testInfo.outputPath("telegram-control.png"), animations: "disabled" });
    const disable = panel.getByRole("button", { name: "Отключить в Агате" });
    await disable.click();
    const question = page.getByRole("dialog", { name: "Отключить Telegram?" });
    await expect(question).toContainText("123456 · default");
    await expect(question).toContainText("Открыто диалогов — 1");
    await page.keyboard.press("Escape");
    await expect(question).not.toBeVisible();
    await expect(panel).toBeVisible();
    expect(requests.every(action => action === "control")).toBeTruthy();
    await disable.click();
    const confirm = question.getByRole("button", { name: "Отключить и закрыть диалоги" });
    await confirm.evaluate(button => { button.click(); button.click(); });
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    await expect(panel).toContainText("Закрыто диалогов — 1");
    expect(store.db.prepare("SELECT closed FROM chat_sessions WHERE binding IS NOT NULL").get().closed).toBe(1);
    expect(requests.filter(action => action === "disable")).toHaveLength(1);
    await page.keyboard.press("Escape");
    await expect(panel).not.toBeVisible();
    await expect(box).toBeVisible();
    await expect(box.getByRole("combobox", { name: "Диалог", exact: true }).locator("option:checked")).toContainText("закрыт");
    const entry = box.getByRole("button", { name: "Управление Telegram" });
    await expect(entry).toBeFocused();
    await expect(box.getByRole("log")).toContainText("Сохраните мой ответ");
    await expect(box.getByRole("log")).toContainText("В работе");
    store.completeLease(worker.id, lease.leaseId, "Сохранённый ответ после отключения");
    await expect(box.getByRole("log")).toContainText("Сохранённый ответ после отключения");
    await entry.click();
    await panel.getByRole("button", { name: "Включить в Агате" }).click();
    await page.getByRole("dialog", { name: "Включить Telegram?" })
      .getByRole("button", { name: "Разрешить новые диалоги" }).click();
    await expect(panel.getByText("Включён", { exact: true })).toBeVisible();
    await expect(panel.getByText("Открыто диалогов — 0")).toBeVisible();
    await panel.getByRole("button", { name: "Закрыть управление Telegram" }).click();
    await expect(box.getByRole("button", { name: "Управление Telegram" })).toBeVisible();
    await box.getByRole("combobox", { name: "Диалог", exact: true }).selectOption("");
    await expect(box.getByLabel("Где вести диалог")).toBeVisible();
    expect(requests.filter(action => action !== "control")).toEqual(["disable", "enable"]);
  }, undefined, false, "telegram");
});

test("a missing Telegram change receipt triggers a state check without a second write", async ({ page }) => {
  await withChat(page, async ({ box }) => {
    let writes = 0;
    await page.route("**/chat/telegram/disable", async route => {
      writes++;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.fulfill({ response, json: { enabled: false, closedConversations: 1, installationId: "987654" } });
    });
    const panel = await openBotControl(page, box);
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    await page.getByRole("dialog", { name: "Отключить Telegram?" })
      .getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
    await expect(panel.getByRole("alert")).toContainText("Нет подтверждения операции");
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Обновить состояние" }).click();
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    expect(writes).toBe(1);
  }, undefined, false, "telegram");
});

test("a Telegram confirmation cannot apply after the dialog set changes", async ({ page }) => {
  await withChat(page, async ({ box, store }) => {
    const panel = await openBotControl(page, box);
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    const question = page.getByRole("dialog", { name: "Отключить Telegram?" });
    await expect(question).toBeVisible();
    store.db.exec("UPDATE chat_sessions SET closed = 1 WHERE binding IS NOT NULL");
    await question.getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
    await expect(panel.getByRole("alert")).toContainText("Настройки или диалоги изменились");
    await expect(panel.getByText("Включён", { exact: true })).toBeVisible();
    await expect(panel.getByText("Открыто диалогов — 0")).toBeVisible();
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM chat_telegram_controls").get().n).toBe(0);
  }, /server responded with a status of 409/, false, "telegram");
});

test("only installation administrators can manage Telegram, including those without the run scope", async ({ page }) => {
  await withChat(page, async ({ store }) => {
    const entry = page.getByRole("button", { name: "Управление Telegram" });
    await expect(entry).toBeVisible();
    await expect(page.getByRole("button", { name: "Диалоги", exact: true })).toHaveCount(0);
    await entry.click();
    const panel = page.getByRole("dialog", { name: "Управление Telegram" });
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    await page.getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM chat_sessions").get().n).toBe(0);
    await page.keyboard.press("Escape");
    await expect(entry).toBeFocused();
  }, undefined, false, "telegram", ["read", "admin"]);
});

test("a chat key without admin scope only offers the active Telegram conversation", async ({ page }) => {
  await withChat(page, async ({ box }) => {
    await expect(box.getByText(/Пишите боту в личном чате/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Управление Telegram" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Пользователи Telegram" })).toHaveCount(0);
  }, undefined, false, "telegram", ["read", "run"]);
});

test("a failed settings refresh blocks sending, keeps the draft and recovers a conversation outside the list", async ({ page }) => {
  await withChat(page, async ({ box, text, send, runs }) => {
    await expect(box.getByText(/Пишите боту в личном чате/)).toBeVisible();
    const select = box.getByRole("combobox", { name: "Диалог", exact: true });
    await select.selectOption("");
    await box.getByRole("button", { name: "Начать диалог" }).click();
    await text.fill("Черновик без отправки");
    await expect(send).toBeEnabled();
    const selected = await select.inputValue();
    const entry = box.getByRole("button", { name: "Управление Telegram" });
    await entry.click();
    const panel = page.getByRole("dialog", { name: "Управление Telegram" });
    await expect(panel.getByText("Бот 123456", { exact: true })).toBeVisible();
    await page.route("**/chat/config", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await panel.getByRole("button", { name: "Закрыть управление Telegram" }).click();
    const recover = box.getByRole("button", { name: "Обновить настройки диалогов" });
    await expect(recover).toBeFocused();
    await expect(send).toBeDisabled();
    await expect(text).toHaveValue("Черновик без отправки");
    await page.route("**/chat/conversations", route => route.fulfill({ json: { conversations: [] } }), { times: 1 });
    await recover.click();
    await expect(entry).toBeFocused();
    await expect(select).toHaveValue(selected);
    await expect(select.locator("option:checked")).toContainText("вне списка");
    await expect(send).toBeEnabled();
    await expect(text).toHaveValue("Черновик без отправки");
    expect(runs()).toBe(0);
    await expect(box).toContainText("Скопируйте черновик перед сменой диалога");
    await select.selectOption("");
    await expect(box.getByRole("button", { name: "Начать диалог" })).toBeEnabled();
  }, /server responded with a status of 503/, false, "telegram");
});

test("a replacement browser session rejects an open Telegram confirmation and the old tab's settings read", async ({ page }) => {
  await withChat(page, async ({ box, owner, store }) => {
    const panel = await openBotControl(page, box);
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    const question = page.getByRole("dialog", { name: "Отключить Telegram?" });
    await expect(question).toBeVisible();
    const login = await page.context().request.post(new URL("/api/v1/auth/local/login", page.url()).href,
      { data: { token: owner.token }, headers: { origin: new URL(page.url()).origin } });
    expect(login.status()).toBe(200);
    const refusal = page.waitForResponse("**/chat/telegram/disable");
    await question.getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
    expect((await refusal).status()).toBe(403);
    await expect(panel).toContainText("Не удалось получить состояние бота");
    await expect(panel.getByRole("button", { name: "Отключить в Агате" })).toHaveCount(0);
    const settings = page.waitForResponse("**/chat/config");
    await panel.getByRole("button", { name: "Закрыть управление Telegram" }).click();
    expect((await settings).status()).toBe(403);
    await expect(box).toContainText("Не удалось загрузить настройки");
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM chat_telegram_controls").get().n).toBe(0);
  }, /server responded with a status of 403/, false, "telegram");
});

test("a lost Telegram operation response is never resent and the panel rereads local state", async ({ page }) => {
  await withChat(page, async ({ box }) => {
    let writes = 0;
    await page.route("**/chat/telegram/disable", async route => {
      writes++;
      expect((await route.fetch()).status()).toBe(200);
      await route.abort("failed");
    });
    const panel = await openBotControl(page, box);
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    await page.getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
    await expect(panel.getByRole("alert")).toContainText("Нет подтверждения операции");
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    expect(writes).toBe(1);
  }, /net::ERR_FAILED/, false, "telegram");
});

test("a project change dismisses the Telegram confirmation without changing the original project", async ({ page }) => {
  await withChat(page, async ({ box, store }) => {
    const panel = await openBotControl(page, box);
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    const question = page.getByRole("dialog", { name: "Отключить Telegram?" });
    await expect(question).toBeVisible();
    await page.getByLabel("Активный проект").selectOption("other", { force: true });
    await expect(question).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expect(box).toHaveCount(0);
    await expect(page.getByLabel("Активный проект")).toHaveValue("other");
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM chat_telegram_controls").get().n).toBe(0);
    expect(store.db.prepare("SELECT closed FROM chat_sessions WHERE binding IS NOT NULL").get().closed).toBe(0);
  }, undefined, false, "telegram");
});

async function mockTelegramRegistration(page, configuration, reply) {
  const reads = [];
  const changes = [];
  await page.route("**/chat/telegram/check", async route => {
    const body = route.request().postDataJSON();
    expect(Object.keys(body)).toEqual(["controlVersion"]);
    expect(body.controlVersion).toMatch(/^[1-9]\d+\.[a-f0-9]{64}$/);
    const snapshot = { ...body, installationId: "123456", webhookVersion: (reads.length + 1).toString(16).padStart(64, "f"), configuration,
      pendingUpdateCount: 17, lastErrorAt: 1700000000, lastSynchronizationErrorAt: null };
    reads.push(snapshot);
    await route.fulfill({ json: { ...snapshot, url: "hidden-address", last_error_message: "hidden-error" } });
  });
  await page.route(/\/chat\/telegram\/(register|unregister)$/, async route => {
    const operation = route.request().url().split("/").at(-1);
    const remove = operation === "unregister";
    const { controlVersion, webhookVersion, installationId } = reads.at(-1);
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ controlVersion, webhookVersion, ...(remove && { confirmRemove: true }) });
    changes.push(operation);
    const receipt = { installationId, controlVersion, webhookVersion, registered: !remove, ...(remove && { removed: true }) };
    if (reply) return reply(route, receipt);
    await route.fulfill({ json: receipt });
  });
  return { reads, changes };
}

test("Telegram registration requires an explicit current check and confirmation", async ({ page }, testInfo) => {
  await withChat(page, async ({ box }) => {
    const { reads, changes } = await mockTelegramRegistration(page, "absent");
    const panel = await openBotControl(page, box);
    const registration = panel.getByRole("region", { name: "Регистрация в Telegram" });
    const register = registration.getByRole("button", { name: "Зарегистрировать" });
    await expect(register).toHaveCount(0);
    expect(reads).toHaveLength(0);
    await registration.getByRole("button", { name: "Проверить в Telegram" }).click();
    await expect(registration.getByText("Бот не зарегистрирован", { exact: true })).toBeFocused();
    await expect(registration).toContainText("17");
    await expect(registration).toContainText("2023");
    await expect(registration).toContainText("Нет сведений");
    await expect(panel).not.toContainText("hidden-");
    await expect(panel).not.toContainText(reads[0].webhookVersion);
    expect(await panel.evaluate(d => d.scrollWidth <= d.clientWidth + 1)).toBeTruthy();
    await expect(registration.getByRole("button", { name: "Снять регистрацию" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("telegram-registration.png"), animations: "disabled" });
    const question = page.getByRole("dialog", { name: "Настроить приём из Telegram?" });
    await register.click();
    await expect(question).toContainText("123456 · default");
    await expect(question).toContainText("Обновлений в очереди — 17");
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    expect(changes).toHaveLength(0);
    await register.click();
    const confirm = question.getByRole("button", { name: "Применить настройки" });
    await confirm.evaluate(button => { button.click(); button.click(); });
    await expect(panel.getByText(/Telegram подтвердил регистрацию/)).toBeFocused();
    await expect(register).toHaveCount(0);
    expect(reads).toHaveLength(1);
    expect(changes).toEqual(["register"]);
  }, undefined, false, "telegram");
});

test("Telegram removal needs local disable followed by a new check and an explicit confirmation", async ({ page }) => {
  await withChat(page, async ({ box }) => {
    const { reads, changes } = await mockTelegramRegistration(page, "other-settings");
    const panel = await openBotControl(page, box);
    const inspect = panel.getByRole("button", { name: "Проверить в Telegram" });
    const remove = panel.getByRole("button", { name: "Снять регистрацию", exact: true });
    await inspect.click();
    await expect(panel).toContainText("Адрес совпадает, параметры отличаются");
    await expect(panel).toContainText("сначала отключите бота");
    await expect(remove).toHaveCount(0);
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    await page.getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    await expect(panel).not.toContainText("параметры отличаются");
    await expect(remove).toHaveCount(0);
    expect(reads).toHaveLength(1);
    await inspect.click();
    await remove.click();
    const question = page.getByRole("dialog", { name: "Снять регистрацию в Telegram?" });
    await expect(question).toContainText("Очередь обновлений у Telegram сохранится");
    await question.getByRole("button", { name: "Снять регистрацию", exact: true }).click();
    await expect(panel).toContainText("Telegram подтвердил снятие регистрации");
    await expect(remove).toHaveCount(0);
    expect(changes).toEqual(["unregister"]);
    expect(reads).toHaveLength(2);
    expect(reads[1].controlVersion).not.toBe(reads[0].controlVersion);
    expect(reads[1].webhookVersion).not.toBe(reads[0].webhookVersion);
  }, undefined, false, "telegram");
});

test("a Telegram webhook on another address offers neither replacement nor removal", async ({ page }) => {
  await withChat(page, async ({ box }) => {
    const { changes } = await mockTelegramRegistration(page, "other-address");
    const panel = await openBotControl(page, box);
    await panel.getByRole("button", { name: "Проверить в Telegram" }).click();
    await expect(panel).toContainText("Бот зарегистрирован на другой адрес");
    await expect(panel.getByRole("region", { name: "Регистрация в Telegram" }).getByRole("button")).toHaveCount(1);
    await expect(panel).not.toContainText("hidden-");
    expect(changes).toHaveLength(0);
  }, undefined, false, "telegram");
});

for (const operation of ["register", "unregister"]) for (const outcome of ["lost", "unrelated", "stale"]) {
  test("Telegram " + operation + " requests a new review when the receipt is " + outcome, async ({ page }) => {
    await withChat(page, async ({ box }) => {
      const { reads, changes } = await mockTelegramRegistration(page, "matches", (route, receipt) =>
        outcome === "lost" ? route.abort("failed") : outcome === "stale"
          ? route.fulfill({ status: 409, json: { error: "hidden-detail" } })
          : route.fulfill({ json: { ...receipt, webhookVersion: "0".repeat(64) } }));
      const panel = await openBotControl(page, box);
      const removal = operation === "unregister";
      if (removal) {
        await panel.getByRole("button", { name: "Отключить в Агате" }).click();
        await page.getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
        await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
      }
      await panel.getByRole("button", { name: "Проверить в Telegram" }).click();
      const change = panel.getByRole("button", { name: removal ? "Снять регистрацию" : "Обновить регистрацию" });
      await change.click();
      await page.getByRole("dialog", { name: removal ? "Снять регистрацию в Telegram?" : "Настроить приём из Telegram?" })
        .getByRole("button", { name: removal ? "Снять регистрацию" : "Применить настройки" }).click();
      await expect(panel.getByRole("alert")).toContainText(outcome === "stale" ? "Регистрация не подтверждена" : "Нет подтверждения");
      await expect(panel).not.toContainText("hidden-");
      await expect(panel.getByRole("button", { name: "Проверить в Telegram" })).toBeEnabled();
      await expect(change).toHaveCount(0);
      expect(reads).toHaveLength(1);
      expect(changes).toEqual([operation]);
    }, /net::ERR_FAILED|server responded with a status of 409/, false, "telegram");
  });
}

test("a busy or shared Telegram installation prevents changes and reopening the panel discards the review", async ({ page }) => {
  await withChat(page, async ({ box }) => {
    const { reads, changes } = await mockTelegramRegistration(page, "matches");
    let busy = true;
    await page.route("**/chat/telegram/control", async route => {
      const response = await route.fetch();
      const local = await response.json();
      await route.fulfill({ response, json: { ...local, ...(busy ? { webhookBusy: true } : { webhookShared: true }) } });
    });
    const panel = await openBotControl(page, box);
    const inspect = panel.getByRole("button", { name: "Проверить в Telegram" });
    await expect(inspect).toBeDisabled();
    busy = false;
    await panel.getByRole("button", { name: "Обновить состояние" }).click();
    await expect(panel).toContainText("другом проекте");
    await inspect.click();
    await expect(panel).toContainText("Адрес и параметры совпадают");
    await expect(panel.getByRole("button", { name: "Обновить регистрацию" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await openBotControl(page, box);
    await expect(panel).not.toContainText("Адрес и параметры совпадают");
    expect(reads).toHaveLength(1);
    expect(changes).toHaveLength(0);
  }, undefined, false, "telegram");
});

test("a confirmed Telegram registration survives a failed local refresh and warns about a stopped bot", async ({ page }) => {
  await withChat(page, async ({ box }) => {
    const { reads, changes } = await mockTelegramRegistration(page, "absent");
    const panel = await openBotControl(page, box);
    await panel.getByRole("button", { name: "Отключить в Агате" }).click();
    await page.getByRole("button", { name: "Отключить и закрыть диалоги" }).click();
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Проверить в Telegram" }).click();
    await panel.getByRole("button", { name: "Зарегистрировать" }).click();
    const question = page.getByRole("dialog", { name: "Настроить приём из Telegram?" });
    await expect(question).toContainText("останется отключённым");
    await page.route("**/chat/telegram/control", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await question.getByRole("button", { name: "Применить настройки" }).click();
    await expect(panel.getByRole("alert")).toContainText("Не удалось получить состояние бота в Агате");
    const receipt = panel.getByText(/Telegram подтвердил регистрацию/);
    await expect(receipt).toBeFocused();
    await expect(receipt).toContainText("сначала включите бота в Агате");
    await expect(panel.getByRole("button", { name: "Зарегистрировать" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Обновить состояние" }).click();
    await expect(panel.getByText("Отключён", { exact: true })).toBeVisible();
    await expect(receipt).toBeVisible();
    expect(reads).toHaveLength(1);
    expect(changes).toEqual(["register"]);
  }, /server responded with a status of 503/, false, "telegram");
});

test("a Telegram run link opens only in the project explicitly chosen by an authorized reader", async ({ page, browser }, testInfo) => {
  await withChat(page, async ({ box, store, worker, identities, telegram, pump }) => {
    await expect(box.getByText("Пишите боту", { exact: false })).toBeVisible();
    const delivered = [];
    const local = new ChatService(store, identities, { enabled: true, telegram }, async (entry, verify) => {
      verify();
      delivered.push(entry);
      return { status: "delivered" };
    });
    try {
      local.receiveTelegram(telegram.secret, { update_id: 81, message: {
        date: Math.floor(Date.now() / 1000) + 2, message_id: 901, text: "Сверить тестовый маршрут",
        from: { id: 23456, is_bot: false }, chat: { type: "private", id: 23456 },
      } });
      const lease = store.leaseNext(worker.id);
      expect(lease).toBeTruthy();
      store.completeLease(worker.id, lease.leaseId, "Ответ для проектной группы");
      await pump.call(local);
    } finally { local.stop(); }
    expect(delivered.map(item => item.event.type)).toEqual(["accepted", "completed"]);
    const id = delivered[1].event.runId;
    const link = delivered[1].telegram.text.split("\n").at(-1);
    expect(link).toBe(new URL(page.url()).origin + "/#runs/" + id);
    expect(delivered[0].telegram.text.endsWith("\n" + link)).toBe(true);
    const access = page.getByLabel("Активный проект");
    await access.selectOption("other", { force: true });
    await expect(box).toHaveCount(0);
    await expect(access).toHaveValue("other");
    const lookups = [];
    const record = req => {
      if (new URL(req.url()).pathname === "/api/v1/runs/" + id) lookups.push(req.headers()["x-agat-project-id"]);
    };
    page.on("request", record);
    await page.goto(link);
    const region = page.locator("#active-run");
    const choose = region.getByLabel("Проверить ссылку в другом проекте");
    await expect(region.getByRole("alert")).toContainText("Запуск недоступен");
    await expect(region).not.toContainText("Ответ для проектной группы");
    await expect(choose).toHaveValue("");
    await expect(choose.locator("option")).toHaveCount(2);
    await choose.selectOption("default");
    await expect(access).toHaveValue("other");
    expect([...new Set(lookups)]).toEqual(["other"]);
    await expect(page).toHaveURL(link);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("telegram-run-link.png"), animations: "disabled" });
    // Delay the decoded profile so cancellation alone cannot hide a stale switch.
    await page.evaluate(() => {
      const fetch = window.fetch;
      window.fetch = async (...args) => {
        const response = await fetch(...args);
        if (new URL(response.url).pathname === "/api/v1/auth/me") {
          window.fetch = fetch;
          const read = response.json.bind(response);
          response.json = async () => {
            const profile = await read();
            await new Promise(resolve => { window.releaseProfile = resolve; });
            window.profileDelivered = true;
            return profile;
          };
        }
        return response;
      };
    });
    await region.getByRole("button", { name: "Сменить проект и открыть запуск" }).click();
    await page.waitForFunction(() => !!window.releaseProfile);
    const later = new URL(link).origin + "/#runs/" + randomUUID();
    await page.goto(later);
    await expect(choose).toHaveValue("");
    await page.evaluate(() => window.releaseProfile());
    await page.waitForFunction(() => window.profileDelivered);
    await expect(page).toHaveURL(later);
    await expect(access).toHaveValue("other");
    await page.goto(link);
    await expect(choose).toHaveValue("");
    await choose.selectOption("default");
    await region.getByRole("button", { name: "Сменить проект и открыть запуск" }).click();
    await expect(access).toHaveValue("default");
    await expect(region.locator(".run-detail__header")).toContainText(id);
    await expect(page).toHaveURL(link);
    await page.reload();
    await expect(region.locator(".run-detail__header")).toContainText(id);
    await access.selectOption("other", { force: true });
    await expect(page).toHaveURL(/#runs$/);
    await expect(page.locator("main#runs")).not.toContainText(id);
    page.off("request", record);

    store.createProject({ id: "third", name: "Архив" });
    store.createProject({ id: "fourth", name: "Библиотека" });
    const projects = ["other", "third", "fourth"];
    const guest = identities.createPrincipal({ username: "guest", kind: "user", roles: ["viewer"], projectIds: projects });
    const grant = identities.issueCredential(guest.subject, {
      label: "Read", purpose: "personal", application: "browser", roles: guest.roles, scopes: ["read"],
      projectIds: projects, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const context = await browser.newContext();
    try {
      const forwarded = await context.newPage();
      await forwarded.clock.install();
      lookups.length = 0;
      forwarded.on("request", record);
      await forwarded.goto(link);
      await forwarded.getByLabel("Персональный ключ", { exact: true }).fill(grant.token);
      expect(lookups).toEqual([]);
      await forwarded.getByRole("button", { name: "Войти", exact: true }).click();
      const missing = forwarded.locator("#active-run");
      await expect(missing.getByRole("alert")).toContainText("Запуск недоступен");
      await expect(forwarded).toHaveURL(link);
      const picker = missing.getByRole("combobox");
      const change = missing.getByRole("button", { name: "Сменить проект и открыть запуск" });
      const active = forwarded.getByLabel("Активный проект");
      const original = await active.inputValue();
      expect(projects).toContain(original);
      const [revoked, remaining] = projects.filter(project => project !== original);
      await expect(picker.locator("option")).toHaveCount(3);
      await expect(picker.locator("option[value=default]")).toHaveCount(0);
      // Hold the background refresh until the independent profile read has returned.
      const refresh = Promise.withResolvers();
      await forwarded.route("**/api/v1/overview*", async route => {
        await refresh.promise;
        await route.continue();
      });
      try {
        await picker.selectOption(revoked);
        identities.updatePrincipal(guest.subject, { projectIds: [original, remaining] });
        await change.click();
        await expect(missing.getByText(/Доступ изменился/)).toBeVisible();
        await expect(active).toHaveValue(original);
        await expect(forwarded).toHaveURL(link);
        await expect(picker).toHaveValue("");
        await picker.selectOption(revoked);
      } finally { refresh.resolve(); }
      await forwarded.clock.fastForward(16_000);
      await expect(picker.locator("option")).toHaveCount(2);
      await expect(picker).toHaveValue("");
      await expect(change).toBeDisabled();
      expect([...new Set(lookups)]).toEqual([original]);
      await picker.selectOption(remaining);
      await change.click();
      await expect(active).toHaveValue(remaining);
      await expect(missing.getByRole("alert")).toContainText("Запуск недоступен");
      await expect(forwarded).toHaveURL(link);
      await expect(forwarded.locator("body")).not.toContainText("Ответ для проектной группы");
      await expect(forwarded.locator("body")).not.toContainText("Сверить тестовый маршрут");
      expect([...new Set(lookups)]).toEqual([original, remaining]);
    } finally { await context.close(); }
  }, /server responded with a status of (403|404)/, false, "telegram");
});

test("a Telegram approval link survives login and checks the chosen project without deciding a neighbouring tool call", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, identities, store, worker, telegram, owner, pump }) => {
    await expect(box.getByText("Пишите боту", { exact: false })).toBeVisible();
    const server = store.createMcpServer({ name: "Учебный", namespace: "chat", endpoint: "http://127.0.0.1:1/mcp",
      allowInsecureHttp: true, trustAnnotations: true, defaultPolicy: "approval" }, "default");
    const tools = ["first", "second"].map(name => ({ name, inputSchema: { type: "object" },
      annotations: { destructiveHint: true } }));
    store.saveMcpCatalog(server.id, normalizeCatalogTools("chat", tools), 600_000, "private");
    const messages = [];
    const local = new ChatService(store, identities, { enabled: true, telegram }, async (entry, verify) => {
      verify();
      messages.push(entry);
      return { status: "delivered" };
    });
    const receive = (id, text) => local.receiveTelegram(telegram.secret, { update_id: id, message: {
      date: Math.floor(Date.now() / 1000) + 2, message_id: 800 + id, text,
      from: { id: 23456, is_bot: false }, chat: { type: "private", id: 23456 },
    } });
    let lease;
    const ask = name => store.beginMcpToolCall({ nodeId: worker.id, leaseId: lease.leaseId,
      publicName: "chat__" + name, clientCallId: randomUUID(), arguments: {},
      approvalTtlSeconds: 300, executionTtlSeconds: 60 }).call;
    let first;
    try {
      receive(1, "Подготовить данные");
      lease = store.leaseNext(worker.id, "test", true);
      expect(lease).toBeTruthy();
      first = ask("first");
      expect(first.status).toBe("waiting_approval");
      receive(2, "/approve");
      receive(3, "/status");
      await pump.call(local);
    } finally { local.stop(); }
    expect(messages.map(item => item.event.type)).toEqual(["accepted", "blocked", "status"]);
    const runId = messages[0].event.runId;
    const link = messages.at(-1).telegram.text.split("\n").at(-1);
    const origin = new URL(page.url()).origin;
    expect(link).toBe(origin + "/#approvals/" + runId);
    const writes = [];
    page.on("request", req => {
      if (req.method() === "POST" && /\/mcp\/tool-calls\/[^/]+\/decision$/.test(req.url())) {
        writes.push([req.headers()["x-agat-project-id"], new URL(req.url()).pathname, req.postDataJSON().decision]);
      }
    });
    const access = page.getByLabel("Активный проект");
    await access.selectOption("other", { force: true });
    await expect(box).toHaveCount(0);
    await expect(access).toHaveValue("other");
    await page.goto("about:blank");
    await page.context().clearCookies();
    await page.goto(link);
    await page.getByLabel("Персональный ключ", { exact: true }).fill(owner.token);
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    const detail = page.locator(".approval-detail");
    const choose = detail.getByLabel("Проверить ссылку в другом проекте");
    await expect(choose).toHaveValue("");
    await expect(detail).toContainText("Запрос недоступен");
    await expect(choose).toBeFocused();
    await expect(page.locator("body")).not.toContainText("chat__first");
    await expect(access).toHaveValue("other");
    await expect(page).toHaveURL(link);
    await choose.selectOption("default");
    const open = detail.getByRole("button", { name: "Сменить проект и открыть согласования" });
    await open.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("telegram-approval-link.png"), animations: "disabled" });
    // Even a fresh cookie for the same account cannot reuse the old selection.
    const renewed = await page.context().request.post(origin + "/api/v1/auth/local/login",
      { data: { token: owner.token }, headers: { origin } });
    expect(renewed.status()).toBe(200);
    await open.click();
    await expect(detail.getByRole("alert")).toContainText("Сеанс изменился");
    await expect(choose).toHaveValue("");
    await expect(access).toHaveValue("other");
    await expect(page).toHaveURL(link);
    await page.reload();
    await expect(choose).toHaveValue("");
    await choose.selectOption("default");
    await open.click();
    await expect(access).toHaveValue("default");
    await expect(page).toHaveURL(link);
    await expect(detail).toContainText("chat__first");
    await expect(choose).toHaveCount(0);
    const second = ask("second");
    await expect(page.locator(".approval-queue__item").filter({ hasText: "chat__second" })).toHaveCount(1, { timeout: 20_000 });
    await expect(detail).toContainText("chat__first");
    expect(writes).toEqual([]);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM mcp_tool_call_approvals").get().n).toBe(0);
    await detail.getByRole("button", { name: "Отклонить", exact: true }).click();
    await detail.getByLabel(/Причина отклонения/).fill("Учебная проверка");
    expect(writes).toEqual([]);
    await detail.getByRole("button", { name: "Подтвердить отклонение" }).click();
    await expect(detail.locator(".approval-resolution--rejected")).toBeVisible();
    expect(writes).toEqual([["default", "/api/v1/mcp/tool-calls/" + first.callId + "/decision", "reject"]]);
    const state = id => store.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(id).status;
    expect(state(first.callId)).toBe("rejected");
    expect(state(second.callId)).toBe("waiting_approval");
    await page.goto(origin + "/#approvals/" + randomUUID());
    await expect(detail).toContainText("Запрос недоступен");
    await expect(detail.locator("form.approval-decision")).toHaveCount(0);
    await page.goto(link);
    await expect(detail.getByRole("heading", { name: "Выберите согласование запуска" })).toBeVisible();
    await expect(detail.locator("form.approval-decision")).toHaveCount(0);
    await detail.getByRole("button", { name: /Открыть запрос.*chat__second/ }).click();
    await expect(detail.locator("form.approval-decision")).toBeVisible();
    await expect(page).toHaveURL(link + "/mcp%3A" + second.callId);
    expect(writes).toHaveLength(1);
    expect(state(second.callId)).toBe("waiting_approval");
  }, undefined, false, "telegram-vote");
});

async function botUsers(page) {
  await page.getByRole("button", { name: "Пользователи Telegram", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Пользователи Telegram", exact: true });
  await expect(panel.getByText("Бот 123456 · Проект default", { exact: true })).toBeVisible();
  return panel;
}

test("a project administrator verifies the chosen Telegram user before binding and revocation", async ({ page }, testInfo) => {
  await withChat(page, async ({ box, identities, owner, binding, runs }) => {
    const commands = [];
    page.on("request", req => {
      if (req.url().includes("/auth/channel-bindings") && req.method() !== "GET") {
        commands.push([req.method(), new URL(req.url()).search]);
      }
    });
    await expect(box.getByText(/Пишите боту в личном чате/)).toBeVisible();
    await expect(box.getByRole("button", { name: "Управление Telegram" })).toHaveCount(0);
    const panel = await botUsers(page);
    const account = owner.principal.subject;
    await expect(panel.getByText("Telegram ID 23456", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Привязать пользователя" }).click();
    const number = panel.getByLabel("ID пользователя Telegram");
    const verify = panel.getByRole("checkbox", { name: "Владелец обоих аккаунтов проверен отдельно" });
    const preview = panel.getByRole("button", { name: "Проверить привязку" });
    await expect(number).toBeFocused();
    await number.fill("00123");
    await panel.getByLabel("Идентификатор пользователя Агата").fill(account);
    await verify.check();
    await expect(preview).toBeDisabled();
    await number.fill("12345678901234567");
    await expect(number).toHaveValue("12345678901234567");
    await verify.check();
    await expect(preview).toBeDisabled();
    await number.evaluate(element => {
      const data = new DataTransfer();
      data.setData("text/plain", "123\n456");
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(number).toHaveValue("");
    await expect(verify).not.toBeChecked();
    await expect(panel.getByRole("alert")).toContainText("без переноса строки");
    await number.fill("456789");
    await expect(verify).not.toBeChecked();
    await expect(preview).toBeDisabled();
    await verify.check();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    await page.screenshot({ path: testInfo.outputPath("telegram-users.png"), animations: "disabled" });
    await preview.click();
    const question = page.getByRole("dialog", { name: "Привязать пользователя?" });
    await expect(question).toContainText(account);
    await expect(question).toContainText("Telegram ID 456789");
    await expect(question).toContainText("Бот 123456 · Проект default");
    await question.getByRole("button", { name: "Отмена" }).click();
    await expect(number).toHaveValue("456789");
    expect(commands).toEqual([]);
    await preview.click();
    await question.getByRole("button", { name: "Подтвердить привязку" }).click();
    await expect(panel.getByText("Привязка создана. Telegram ID 456789")).toBeVisible();
    await expect(panel.getByText("Telegram ID 456789", { exact: true })).toBeVisible();
    expect(identities.resolveBinding("telegram", "123456", "456789", "default")).toBe(account);
    await page.screenshot({ path: testInfo.outputPath("telegram-user-list.png"), animations: "disabled" });
    await panel.getByRole("button", { name: "Отозвать привязку · Telegram ID 456789" }).click();
    const remove = page.getByRole("dialog", { name: "Отозвать привязку?" });
    await expect(remove).toContainText("отменит активные задания");
    await expect(remove).toContainText(account);
    await remove.getByRole("button", { name: "Отозвать привязку" }).click();
    await expect(panel.getByText("Привязка отозвана. Telegram ID 456789")).toBeVisible();
    await expect(panel.getByText("Telegram ID 23456", { exact: true })).toBeVisible();
    expect(identities.listBindings("default")).toEqual([binding]);
    expect(commands).toEqual([["POST", "?telegram=123456"], ["DELETE", "?telegram=123456"]]);
    await page.keyboard.press("Escape");
    await expect(box.getByRole("button", { name: "Пользователи Telegram" })).toBeFocused();
    await expect(box.getByText(/Пишите боту в личном чате/)).toBeVisible();
    expect(runs()).toBe(0);
  }, undefined, false, "telegram", ["read", "admin", "run"], true);
});

test("a project admin without run access can page through Telegram bindings without managing the installation", async ({ page }) => {
  await withChat(page, async ({ identities, binding }) => {
    const entry = page.getByRole("button", { name: "Пользователи Telegram" });
    await expect(entry).toBeVisible();
    await expect(page.getByRole("button", { name: "Управление Telegram" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Диалоги", exact: true })).toHaveCount(0);
    for (let i = 1; i <= 50; i++) identities.createBinding({ ...binding, externalUserId: String(88000 + i) });
    identities.createBinding({ ...binding, installationId: "98765", externalUserId: "999999" });
    const panel = await botUsers(page);
    await expect(panel.getByRole("listitem")).toHaveCount(50);
    await expect(panel).not.toContainText("Telegram ID 999999");
    await panel.getByRole("button", { name: "Следующая страница" }).click();
    await expect(panel.getByRole("listitem")).toHaveCount(1);
    await expect(panel).toContainText("Страница 2");
    await expect(panel).not.toContainText("Telegram ID 999999");
    await panel.getByRole("button", { name: "Предыдущая страница" }).click();
    await expect(panel.getByRole("listitem")).toHaveCount(50);
    await page.keyboard.press("Escape");
    await expect(entry).toBeFocused();
  }, undefined, false, "telegram", ["read", "admin"], true);
});

test("Telegram binding commands stop on an unscoped list and never repeat an uncertain removal", async ({ page }) => {
  await withChat(page, async ({ identities, binding }) => {
    let stale = true;
    let deletes = 0;
    await page.route("**/auth/channel-bindings**", async route => {
      if (route.request().method() === "DELETE") {
        deletes++;
        const ack = await route.fetch();
        expect(ack.status()).toBe(204);
        return route.fulfill({ status: 200, json: {} });
      }
      if (stale) return route.fulfill({ json: { bindings: [binding] } });
      return route.continue();
    });
    const panel = await botUsers(page);
    await expect(panel.getByRole("alert")).toContainText("Не удалось проверить список");
    await expect(panel).not.toContainText(binding.subject);
    await expect(panel.getByRole("button", { name: "Привязать пользователя" })).toHaveCount(0);
    stale = false;
    await panel.getByRole("button", { name: "Обновить список" }).click();
    await panel.getByRole("button", { name: "Отозвать привязку · Telegram ID 23456" }).click();
    await page.getByRole("dialog", { name: "Отозвать привязку?" }).getByRole("button", { name: "Отозвать привязку" }).click();
    await expect(panel.getByRole("alert")).toContainText("Результат не подтверждён");
    await expect(panel).toContainText("пока нет привязанных пользователей");
    expect(deletes).toBe(1);
    expect(identities.listBindings("default")).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.getByText(/Привязка Telegram недоступна/)).toBeVisible();
    await expect(page.getByText(/Пишите боту в личном чате/)).toHaveCount(0);
  }, undefined, false, "telegram");
});

test("Telegram binding review ends immediately when the project changes", async ({ page }) => {
  await withChat(page, async ({ box, identities, binding }) => {
    const panel = await botUsers(page);
    await panel.getByRole("button", { name: "Отозвать привязку · Telegram ID 23456" }).click();
    const question = page.getByRole("dialog", { name: "Отозвать привязку?" });
    await expect(question).toBeVisible();
    await page.getByLabel("Активный проект").selectOption("other", { force: true });
    await expect(question).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expect(box).toHaveCount(0);
    await expect(page.getByLabel("Активный проект")).toHaveValue("other");
    expect(identities.listBindings("default")).toEqual([binding]);
  }, undefined, false, "telegram");
});

test("a new session cannot revoke from an old Telegram binding review or display the stale owner", async ({ page }) => {
  await withChat(page, async ({ identities, binding, owner }) => {
    const panel = await botUsers(page);
    await panel.getByRole("button", { name: "Отозвать привязку · Telegram ID 23456" }).click();
    const question = page.getByRole("dialog", { name: "Отозвать привязку?" });
    await expect(question).toBeVisible();
    const login = await page.context().request.post(new URL("/api/v1/auth/local/login", page.url()).href,
      { data: { token: owner.token }, headers: { origin: new URL(page.url()).origin } });
    expect(login.status()).toBe(200);
    const refusal = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes(binding.id));
    await question.getByRole("button", { name: "Отозвать привязку" }).click();
    expect((await refusal).status()).toBe(403);
    await expect(panel).toContainText("Не удалось проверить список");
    await expect(panel).not.toContainText(binding.subject);
    await expect(panel.getByRole("button", { name: "Привязать пользователя" })).toHaveCount(0);
    expect(identities.listBindings("default")).toEqual([binding]);
  }, /server responded with a status of 403/, false, "telegram");
});

test("a project admin without run access refreshes the installed bot after closing Telegram bindings", async ({ page }) => {
  await withChat(page, async ({ telegram, identities, binding }) => {
    const panel = await botUsers(page);
    await expect(panel).toContainText("Telegram ID 23456");
    telegram.installation = "998877";
    identities.createBinding({ ...binding, installationId: "998877", externalUserId: "176543" });
    await panel.getByRole("button", { name: "Обновить список" }).click();
    await expect(panel).toContainText("Не удалось проверить список");
    await expect(panel).not.toContainText(binding.subject);
    await page.keyboard.press("Escape");
    const entry = page.getByRole("button", { name: "Пользователи Telegram", exact: true });
    await expect(entry).toBeFocused();
    await entry.click();
    await expect(panel).toContainText("Бот 998877");
    await expect(panel).toContainText("Telegram ID 176543");
    await expect(panel).not.toContainText("Telegram ID 23456");
  }, /server responded with a status of 409/, false, "telegram", ["read", "admin"], true);
});

test("Telegram confirmation shows a full-length project identifier without horizontal scroll", async ({ page }, testInfo) => {
  await withChat(page, async ({ telegram, identities, binding, store }) => {
    const project = "w".repeat(64);
    store.createProject({ id: project, name: "Длинный идентификатор проекта", queueName: "test-long-project" });
    telegram.project = project;
    identities.createBinding({ ...binding, projectId: project });
    await page.reload();
    const switcher = page.getByLabel("Активный проект");
    await switcher.selectOption(project);
    await expect(switcher).toHaveValue(project);
    await page.getByRole("button", { name: "Пользователи Telegram", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Пользователи Telegram" });
    await expect(panel).toContainText(project);
    await panel.getByRole("button", { name: "Отозвать привязку · Telegram ID 23456" }).click();
    const question = page.getByRole("dialog", { name: "Отозвать привязку?" });
    await expect(question).toContainText(project);
    const label = question.getByText("Бот 123456 · Проект " + project, { exact: true });
    await expect(label).toBeVisible();
    expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    expect(await question.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    await page.screenshot({ path: testInfo.outputPath("telegram-user-confirm.png"), animations: "disabled" });
    await question.getByRole("button", { name: "Отмена" }).click();
    expect(identities.listBindings(project)).toHaveLength(1);
  }, undefined, false, "telegram", ["read", "admin"]);
});
