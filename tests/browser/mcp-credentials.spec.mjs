import { expect, test } from "@playwright/test";
import { withCatalog } from "./mcp-fixture.mjs";

const key = { name: "Справочник", type: "api_key", data: { apiKey: "fixture-one" } };
const scope = { kind: "mcp", serverNamespaces: ["crm"], toolPatterns: ["find_*"], risks: ["read"],
  expiresAt: "2091-11-04T06:30:42.987Z", allowCatalog: false };

async function open(page, origin, name) {
  await page.goto(origin + "/#tools");
  await page.getByRole("button", { name: "Секреты", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Секреты проекта", exact: true });
  await expect(dialog).toBeVisible();
  if (name) await dialog.getByRole("button", { name: new RegExp("^" + name) }).click();
  return dialog;
}

async function fits(dialog) {
  const dimensions = await dialog.evaluate(element => {
    const form = element.querySelector("form");
    const rect = element.getBoundingClientRect();
    return [element.scrollWidth - element.clientWidth, form.scrollWidth - form.clientWidth,
      element.scrollHeight - element.clientHeight, element.scrollTop,
      rect.right - innerWidth, rect.bottom - innerHeight];
  });
  expect(Math.max(...dimensions)).toBeLessThanOrEqual(1);
}

test.describe("credential expiry", () => {
  test.use({ timezoneId: "America/New_York" });

  test("rotation preserves the second occurrence of an autumn minute and exact restrictions", async ({ page }, info) => {
    await withCatalog(async ({ store, origin }) => {
      const before = store.createCredential({ ...key, scope });
      const dialog = await open(page, origin, before.name);
      await expect(dialog.getByLabel(/Действует до · America/)).toHaveValue("2091-11-04T01:30:42.987");
      await expect(dialog).toContainText("UTC · " + scope.expiresAt);
      await expect(dialog.getByLabel("Новое значение")).toHaveValue("");
      await expect(dialog.getByRole("checkbox", { name: "read" })).toBeChecked();
      await expect(dialog.getByRole("checkbox", { name: /Передавать ключ/ })).not.toBeChecked();
      await fits(dialog);
      await dialog.locator("footer").scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath("credential-expiry.png"), scale: "css" });
      await dialog.getByLabel("Новое значение").fill("fixture-two");
      const patch = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/credentials/" + before.id));
      await dialog.getByRole("button", { name: "Заменить" }).click();
      const response = await patch;
      expect(response.status()).toBe(200);
      expect(response.request().postDataJSON()).toMatchObject({ expectedUpdatedAt: before.updatedAt, scope });
      expect(await response.text()).not.toContain("fixture-");
      await expect(dialog.getByRole("status")).toContainText("Секрет сохранён");
      const [saved] = store.listCredentials();
      expect(saved.updatedAt).not.toBe(before.updatedAt);
      expect(saved.scope).toEqual(scope);
    });
  });

  test("a missing spring hour blocks creation before a corrected local time is sent once", async ({ page }) => {
    await withCatalog(async ({ store, origin }) => {
      const dialog = await open(page, origin);
      await dialog.getByLabel("Название").fill(key.name);
      await dialog.getByRole("combobox", { name: "Тип", exact: true }).selectOption("api_key");
      await dialog.getByRole("combobox", { name: "Область действия" }).selectOption("mcp");
      await dialog.getByLabel(/Префиксы MCP/).fill("crm");
      await dialog.getByLabel("Секрет", { exact: true }).fill("fixture-new");
      const expiry = dialog.locator('input[type="datetime-local"]');
      await expiry.fill("2091-03-11T02:35");
      const save = dialog.getByRole("button", { name: "Создать", exact: true });
      await expect(dialog.getByRole("alert")).toContainText("местного времени нет");
      await expect(save).toBeDisabled();
      expect(store.listCredentials()).toHaveLength(0);
      await expiry.fill("2091-03-11T03:35");
      await expect(dialog).toContainText("2091-03-11T07:35:00.000Z");
      const posts = [];
      page.on("request", r => { if (r.method() === "POST" && r.url().endsWith("/credentials")) posts.push(r.postDataJSON()); });
      await save.evaluate(button => { button.click(); button.click(); });
      await expect(dialog.getByRole("status")).toContainText("Секрет сохранён");
      expect(posts).toHaveLength(1);
      expect(posts[0]).not.toHaveProperty("expectedUpdatedAt");
      expect(store.listCredentials()[0].scope.expiresAt).toBe("2091-03-11T07:35:00.000Z");
    });
  });
});

test("a concurrent credential edit requires a fresh review and an empty secret field", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const before = store.createCredential({ ...key, scope });
    const dialog = await open(page, origin, before.name);
    const secret = dialog.getByLabel("Новое значение");
    await secret.fill("fixture-stale");
    const versions = [];
    const freshScope = { ...scope, toolPatterns: ["lookup"], expiresAt: null };
    let latest;
    await page.route("**/credentials/" + before.id, async route => {
      if (route.request().method() === "PATCH") {
        versions.push(route.request().postDataJSON().expectedUpdatedAt);
        if (versions.length === 1) latest = store.updateCredential(before.id, { ...key, scope: freshScope });
      }
      await route.continue();
    });
    const response = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/credentials/" + before.id));
    const replace = dialog.getByRole("button", { name: "Заменить" });
    await replace.click();
    expect((await response).status()).toBe(409);
    await expect(dialog.getByRole("alert")).toContainText("изменились");
    await expect(replace).toHaveCount(0);
    await dialog.getByRole("button", { name: "Загрузить изменения" }).click();
    await expect(secret).toHaveValue("");
    await expect(dialog.getByLabel("Шаблоны инструментов")).toHaveValue("lookup");
    await expect(dialog.locator('input[type="datetime-local"]')).toHaveValue("");
    await expect(replace).toBeDisabled();
    await secret.fill("fixture-current");
    await replace.click();
    await expect(dialog.getByRole("status")).toContainText("Секрет сохранён");
    expect(versions).toEqual([before.updatedAt, latest.updatedAt]);
    expect(store.listCredentials()[0].scope).toEqual(freshScope);
  });
});

test("repair requires an explicit HTTP header, complete constraints and renewed confirmation", async ({ page }, info) => {
  await withCatalog(async ({ store, origin }) => {
    const before = store.createCredential({ name: key.name, type: "http_header",
      data: { headerName: "X-Fixture", headerValue: "fixture-first" }, scope });
    store.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?").run("invalid-scope-fixture", before.id);
    const dialog = await open(page, origin, before.name);
    await expect(dialog.getByRole("alert")).toContainText("Ограничения повреждены");
    await expect(dialog).not.toContainText("invalid-scope-fixture");
    const header = dialog.getByLabel(/Имя заголовка/);
    await expect(header).toHaveValue("");
    await expect(dialog.getByLabel("Шаблоны инструментов")).toHaveValue("");
    await expect(dialog.getByLabel("read", { exact: true })).not.toBeChecked();
    await fits(dialog);
    await page.screenshot({ path: info.outputPath("credential-repair.png"), scale: "css" });
    await dialog.getByLabel("Новое значение").fill("fixture-renewed");
    await dialog.getByLabel(/Префиксы MCP/).fill("crm");
    await dialog.getByLabel("Шаблоны инструментов").fill("find_*");
    await dialog.getByLabel("read", { exact: true }).check();
    const confirm = dialog.getByLabel(/Я проверил/);
    const repair = dialog.getByRole("button", { name: "Восстановить" });
    await confirm.check();
    await expect(repair).toBeDisabled();
    await header.fill("X-Fixture");
    await expect(confirm).not.toBeChecked();
    await confirm.check();
    await repair.click();
    await expect(dialog.getByRole("status")).toContainText("Секрет сохранён");
    expect(store.listCredentials()[0]).toMatchObject({ scope: { ...scope, expiresAt: null } });
    expect(store.listCredentials()[0].invalidScope).toBeUndefined();
  });
});

test("only an explicit read may prompt the administrator or retry after 401", async ({ page }) => {
  const adminToken = "credential-browser-fixture";
  await withCatalog(async ({ store, origin }) => {
    const writes = [];
    await page.route("**/api/v1/credentials", async route => {
      const request = route.request();
      if (request.method() !== "POST") return route.continue();
      writes.push(request.postDataJSON().data.apiKey);
      if (writes.length === 1) return route.fulfill({ status: 401, json: { error: "expired" } });
      await route.continue();
    });
    const dialog = await open(page, origin);
    const prompt = page.locator(".admin-token-dialog[open]");
    const create = async value => {
      await dialog.getByLabel("Название").fill("Доставка");
      await dialog.getByRole("combobox", { name: "Тип", exact: true }).selectOption("api_key");
      const secret = dialog.getByLabel("Секрет", { exact: true });
      await expect(secret).toHaveValue("");
      await secret.fill(value);
      await dialog.getByRole("button", { name: "Создать", exact: true }).click();
    };
    await create("fixture-before-access");
    await expect(dialog.getByRole("alert")).toContainText("Подтвердите доступ");
    await expect(prompt).toHaveCount(0);
    expect(writes).toEqual([]);
    await dialog.getByRole("button", { name: "Обновить список" }).click();
    await prompt.getByLabel("Admin token").fill(adminToken);
    await prompt.getByRole("button", { name: "Продолжить" }).click();
    await create("fixture-expired");
    await expect(dialog.getByRole("alert")).toContainText("Подтвердите доступ");
    await expect(prompt).toHaveCount(0);
    await dialog.getByRole("button", { name: "Обновить список" }).click();
    await expect(dialog.getByLabel("Название")).toHaveValue("");
    expect(writes).toEqual(["fixture-expired"]);
    expect(store.listCredentials()).toHaveLength(0);
    await create("fixture-current");
    await expect(dialog.getByRole("status")).toContainText("Секрет сохранён");
    expect(writes).toEqual(["fixture-expired", "fixture-current"]);
    expect(store.listCredentials()).toHaveLength(1);
  }, { adminToken });
});

test("newly damaged scope at the same timestamp cannot be repaired by a routine rotation", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const before = store.createCredential({ ...key, scope });
    const dialog = await open(page, origin, before.name);
    await dialog.getByLabel("Новое значение").fill("fixture-unconfirmed");
    await page.route("**/credentials/" + before.id, async route => {
      store.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?").run("invalid-scope-fixture", before.id);
      await route.continue();
    });
    const patch = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/credentials/" + before.id));
    await dialog.getByRole("button", { name: "Заменить" }).click();
    const rejected = await patch;
    expect(rejected.request().postDataJSON().expectedInvalidScope).toBe(false);
    expect(rejected.status()).toBe(409);
    expect(store.listCredentials()[0]).toMatchObject({ updatedAt: before.updatedAt, invalidScope: true });
    await dialog.getByRole("button", { name: "Загрузить изменения" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Ограничения повреждены");
    await expect(dialog.getByLabel("Новое значение")).toHaveValue("");
    await expect(dialog.getByLabel(/Я проверил/)).not.toBeChecked();
    await expect(dialog.getByRole("button", { name: "Восстановить" })).toBeDisabled();
  });
});

test("an old receipt, altered restrictions and a dropped response never acknowledge or repeat a save", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const before = store.createCredential({ ...key, scope });
    const dialog = await open(page, origin, before.name);
    let attempts = 0;
    await page.route("**/credentials/" + before.id, async route => {
      if (++attempts === 1) return route.fulfill({ json: before });
      if (attempts === 2) return route.fulfill({ json: { ...before, updatedAt: "2095-01-01T12:00:00.000Z",
        scope: { ...scope, allowCatalog: true } } });
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort();
    });
    for (const attempt of [1, 2, 3]) {
      await dialog.getByLabel("Новое значение").fill("fixture-response-" + attempt);
      await dialog.getByRole("button", { name: "Заменить" }).click();
      await expect(dialog.getByRole("alert")).toContainText("Не удалось подтвердить результат");
      await dialog.getByRole("button", { name: "Обновить список" }).click();
      await dialog.getByRole("button", { name: /^Справочник/ }).click();
      await expect(dialog.getByLabel("Новое значение")).toHaveValue("");
      expect(attempts).toBe(attempt);
      expect(store.listCredentials()[0].updatedAt === before.updatedAt).toBe(attempt < 3);
    }
  });
});

for (const afterRead of [false, true]) test("a replacement session closes the form " +
  (afterRead ? "between reading and writing" : "before reading without sending the secret"), async ({ page, context }) => {
  await withCatalog(async ({ store, origin, owner }) => {
    const before = store.createCredential({ ...key, scope });
    const login = async tab => {
      await tab.getByLabel("Персональный ключ", { exact: true }).fill(owner.token);
      await tab.getByRole("button", { name: "Войти", exact: true }).click();
      await expect(tab.getByLabel("Активный проект")).toBeVisible();
    };
    await page.goto(origin);
    await login(page);
    const dialog = await open(page, origin, before.name);
    await dialog.getByLabel("Новое значение").fill("fixture-closed");
    const writes = [];
    page.on("request", r => { if (r.method() === "PATCH" && r.url().endsWith("/credentials/" + before.id)) writes.push(r.method()); });
    // A slow background refresh must not be the only protection.
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    await page.route("**/api/v1/overview*", async route => { await paused; await route.abort(); });
    const replace = dialog.getByRole("button", { name: "Заменить" });
    let resume;
    const delayed = new Promise(resolve => { resume = resolve; });
    if (afterRead) {
      let fetched;
      const ready = new Promise(resolve => { fetched = resolve; });
      await page.route("**/api/v1/credentials", async route => {
        const response = await route.fetch();
        fetched(response.status());
        await delayed;
        await route.fulfill({ response });
      });
      await replace.click();
      expect(await ready).toBe(200);
    }
    const other = await context.newPage();
    try {
      await other.goto(origin);
      await expect(other.getByLabel("Активный проект")).toBeVisible();
      const logout = other.getByRole("button", { name: "Выйти", exact: true });
      if (!await logout.isVisible()) await other.getByLabel("Открыть меню профиля").click();
      await logout.click();
      await login(other);
      const check = page.waitForResponse(r => afterRead
        ? r.request().method() === "PATCH" && r.url().endsWith("/credentials/" + before.id)
        : r.request().method() === "GET" && r.url().endsWith("/credentials"));
      if (afterRead) resume();
      else await replace.click();
      expect((await check).status()).toBe(403);
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Вход в Агат" })).toBeVisible();
      expect(writes).toEqual(afterRead ? ["PATCH"] : []);
      expect(store.listCredentials()[0].updatedAt).toBe(before.updatedAt);
    } finally { resume(); release(); await other.close(); }
  }, { local: true });
});

test("the credential list preempts a stale save even when overview is unavailable", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const before = store.createCredential({ ...key, scope });
    const dialog = await open(page, origin, before.name);
    await dialog.getByLabel("Новое значение").fill("fixture-stale");
    await page.route("**/api/v1/overview*", route => route.fulfill({ status: 503, json: { error: "busy" } }));
    const writes = [];
    page.on("request", r => { if (r.method() === "PATCH" && r.url().endsWith("/credentials/" + before.id)) writes.push(r.method()); });
    await page.route("**/api/v1/credentials", async route => {
      store.updateCredential(before.id, { ...key, scope: { ...scope, toolPatterns: ["changed"] } });
      await route.continue();
    }, { times: 1 });
    await dialog.getByRole("button", { name: "Заменить" }).click();
    await dialog.getByRole("button", { name: "Загрузить изменения" }).click();
    await expect(dialog.getByLabel("Шаблоны инструментов")).toHaveValue("changed");
    await expect(dialog.getByLabel("Новое значение")).toHaveValue("");
    expect(writes).toEqual([]);
  });
});

for (const change of ["rotation", "corruption"]) test("deletion confirms a specific credential after " + change, async ({ page }, info) => {
  await withCatalog(async ({ store, origin }) => {
    const before = store.createCredential({ ...key, scope });
    const dialog = await open(page, origin);
    const remove = dialog.getByRole("button", { name: "Удалить " + before.name });
    const confirmation = page.getByRole("dialog", { name: "Удалить реквизиты?" });
    const confirm = confirmation.getByRole("button", { name: "Удалить", exact: true });
    const revisions = [];
    let current;
    await page.route("**/credentials/" + before.id + "?*", async route => {
      const request = route.request();
      expect(request.method()).toBe("DELETE");
      const params = new URL(request.url()).searchParams;
      revisions.push(params.getAll("expectedUpdatedAt"));
      expect(params.getAll("expectedInvalidScope")).toEqual([String(revisions.length === 2 && change === "corruption")]);
      if (revisions.length === 1) {
        if (change === "rotation") store.updateCredential(before.id, { ...key, data: { apiKey: "fixture-rotated" } });
        else store.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?").run("invalid-scope-fixture", before.id);
        current = store.listCredentials()[0];
      }
      await route.continue();
    });
    const attempt = async () => {
      const response = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().includes("/credentials/" + before.id));
      await confirm.click();
      return (await response).status();
    };
    await remove.click();
    const shown = item => item.updatedAt.replace("T", " ").replace("Z", " UTC");
    await expect(confirmation).toContainText(shown(before));
    await expect(confirmation).toContainText("ограничен инструментами");
    if (change === "rotation") await page.screenshot({ path: info.outputPath("credential-delete.png"), scale: "css" });
    expect(await attempt()).toBe(409);
    await expect(dialog.getByRole("alert")).toContainText("изменились");
    await dialog.getByRole("button", { name: "Загрузить изменения" }).click();
    expect(store.listCredentials()[0].updatedAt).toBe(current.updatedAt);
    await remove.click();
    await expect(confirmation).toContainText(shown(current));
    if (change === "corruption") {
      expect(current.updatedAt).toBe(before.updatedAt);
      await expect(confirmation).toContainText("Область действия повреждена");
    }
    expect(await attempt()).toBe(204);
    await expect(dialog).toBeHidden();
    expect(store.listCredentials()).toEqual([]);
    expect(revisions).toEqual([[before.updatedAt], [current.updatedAt]]);
  });
});

test("a missing key in an older process can be cleared from both HTTP and undo without losing either step", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const id = store.createCredential(key).id;
    const http = { method: "POST", url: "https://orders.invalid/create", timeoutSeconds: 10, body: "{}", headers: {}, credentialId: id };
    const node = (id, type, x, config = {}) => ({ id, type, name: id, position: { x, y: 100 }, config });
    const graph = {
      nodes: [node("start", "start", 0), node("orders", "http", 300, { ...http,
        compensation: { ...http, url: "https://orders.invalid/undo" } }), node("end", "end", 600)],
      edges: [{ id: "a", source: "start", target: "orders", branch: "default" },
        { id: "b", source: "orders", target: "end", branch: "default" }],
    };
    const process = store.createProcess({ name: "Заказы", graph });
    // A pre-upgrade draft with a dangling reference and no alternative keys.
    store.db.prepare("DELETE FROM credentials WHERE id = ?").run(id);
    await page.goto(origin + "/#processes?processId=" + process.id + "&nodeId=orders");
    const inspector = page.locator(".process-inspector");
    const forward = inspector.getByRole("combobox", { name: "Доступ к сервису" });
    const undo = inspector.getByRole("combobox", { name: "Доступ для отмены" });
    for (const field of [forward, undo]) {
      await expect(field).toHaveValue(id);
      await expect(field.locator("option:checked")).toHaveText("Реквизиты недоступны");
      await expect(field.locator("option:checked")).toHaveJSProperty("disabled", true);
      await field.selectOption({ label: "Без авторизации" });
    }
    const config = () => store.getProcess(process.id).draftGraph.nodes.find(node => node.id === "orders").config;
    await expect.poll(() => [config().credentialId, config().compensation.credentialId]).toEqual([undefined, undefined]);
    expect(config().url).toBe(http.url);
    expect(config().compensation.url).toBe("https://orders.invalid/undo");
    await page.reload();
    await expect(forward).toHaveValue("");
    await expect(undo).toHaveValue("");
  });
});
