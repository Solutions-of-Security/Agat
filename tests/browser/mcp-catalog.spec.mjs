import { expect, test } from "@playwright/test";
import { encryptCredential } from "../../apps/coordinator/dist/credentials.js";
import { normalizeCatalogTools } from "../../apps/coordinator/dist/mcp.js";
import { sandboxSummary } from "../../apps/coordinator/dist/sandbox.js";
import { withCatalog } from "./mcp-fixture.mjs";

function removeLegacyMarker(store, id) {
  const original = store.getMcpServerConnection(id);
  const legacy = original.sandbox;
  delete legacy.verifiedFullDescription;
  legacy.profileSha256 = "b".repeat(64);
  store.db.prepare("UPDATE mcp_servers SET catalog_json = ?, endpoint = ?, sandbox_blob = ?, sandbox_summary_json = ? WHERE id = ?")
    .run(JSON.stringify(original.catalog), "sandbox://" + original.transport + "/" + legacy.profileSha256,
      encryptCredential({ payload: JSON.stringify(legacy) }, "mcp-browser-only"), JSON.stringify(sandboxSummary(legacy)), id);
}

test("obsolete isolated tool stays unavailable until the complete definition is verified", async ({ page }, info) => {
  await withCatalog(async ({ store, origin }) => {
    const old = "я".repeat(8_000);
    const tool = { name: "read", inputSchema: { type: "object" }, description: old };
    const id = store.createMcpServer({ name: "Сводка", namespace: "local", transport: "wasi", defaultPolicy: "approval",
      sandbox: { tool, moduleBase64: "AGFzbQEAAAA=" } }).id;
    removeLegacyMarker(store, id);
    const invalid = Buffer.from('{"name":"test"}');
    invalid[9] = 0xff;
    const badRequest = await page.request.patch(origin + "/api/v1/mcp/servers/" + id, {
      headers: { "content-type": "application/json" }, data: invalid,
    });
    expect(badRequest.status()).toBe(400);
    const writes = [];
    page.on("request", req => {
      if (req.method() === "PATCH" && req.url().endsWith("/mcp/servers/" + id)) writes.push(req.postDataJSON());
    });
    await page.goto(origin + "/#tools?tool=local__read&serverId=" + id);
    await expect(page.locator("#mcp-missing-tool")).toHaveCount(0);
    const available = page.locator(".mcp-summary strong").nth(2);
    await expect(available).toHaveText("0");
    await expect(page.locator(".mcp-server__error")).toContainText("заново");
    await page.getByRole("button", { name: "Отключить", exact: true }).click();
    await expect(page.locator(".mcp-health")).toHaveText("выключен");
    expect(writes[0]).toEqual({ enabled: false, expectedSettingsRevision: expect.any(String) });
    expect(store.getMcpServerConnection(id).catalogIssue).toBeTruthy();
    writes.length = 0;
    await page.getByRole("button", { name: "Настроить сервер" }).click();
    const dialog = page.getByRole("dialog", { name: "Настройка MCP-сервера" });
    const text = dialog.getByRole("textbox", { name: /^Описание/ });
    const approve = dialog.getByRole("checkbox", { name: "Описание, схемы и аннотации сверены с оригиналом" });
    const save = dialog.getByRole("button", { name: "Сохранить" });
    await expect(text).toHaveValue(old);
    await dialog.getByRole("checkbox", { name: /Сервер включён/ }).check();
    await text.fill(old + "!");
    await expect(text).toHaveValue(old + "!");
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText("длиннее 8000");
    await approve.check();
    const definition = "Подготовить сводку.\nЧитать только опубликованные данные.";
    await text.fill(definition);
    await expect(approve).not.toBeChecked();
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText("Сверьте");
    await approve.check();
    await dialog.getByRole("textbox", { name: /Входная схема/ }).fill('{"type":"object","additionalProperties":false}');
    await expect(approve).not.toBeChecked();
    expect(writes).toEqual([]);
    await approve.scrollIntoViewIfNeeded();
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("mcp-review.png") });
    await approve.check();
    await save.click();
    await expect(dialog).toBeHidden();
    expect(writes).toHaveLength(1);
    await expect(available).toHaveText("1");
    await expect(page.locator(".mcp-server__error")).toHaveCount(0);
    const current = store.getMcpServerConnection(id);
    expect(current.catalog[0].description).toBe(definition);
    expect(current.catalog[0].inputSchema.additionalProperties).toBe(false);
    expect(current.catalogIssue).toBeFalsy();
  }, { sandbox: {
    snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "test",
      wasiImage: "test", runtimeClass: null, networkPolicyEnforced: false }),
    execute: async () => { throw new Error("Catalog repair must not run the tool"); },
  } });
});

test("repair output, annotations and risk without losing custom fields or reusing an old confirmation", async ({ page }, info) => {
  await withCatalog(async ({ store, origin }) => {
    const tool = { name: "lookup", title: "Поиск", inputSchema: { type: "object" },
      outputSchema: { type: "object" }, annotations: { readOnlyHint: true, title: "Отдел", custom: { tag: "A" } } };
    const id = store.createMcpServer({ name: "Поиск", namespace: "match", transport: "wasi",
      defaultPolicy: "approval", sandbox: { tool, moduleBase64: "AGFzbQEAAAA=" } }).id;
    const stale = store.getMcpServerConnection(id).sandbox;
    stale.tool.inputSchema = null;
    stale.tool.outputSchema = { type: "bad" };
    stale.tool.annotations.openWorldHint = "false";
    store.db.prepare("UPDATE mcp_servers SET sandbox_blob=?, sandbox_summary_json=? WHERE id=?")
      .run(encryptCredential({ payload: JSON.stringify(stale) }, "mcp-browser-only"), JSON.stringify(sandboxSummary(stale)), id);
    const patches = [];
    page.on("request", req => {
      if (req.method() === "PATCH" && req.url().endsWith("/mcp/servers/" + id)) patches.push(req.postDataJSON());
    });
    await page.goto(origin + "/#tools");
    const status = page.locator(".mcp-health");
    await expect(status).toHaveText("нужна сверка");
    const edit = page.getByRole("button", { name: "Настроить сервер" });
    await edit.click();
    const dialog = page.getByRole("dialog", { name: "Настройка MCP-сервера" });
    const confirm = dialog.getByRole("checkbox", { name: /сверены с оригиналом/ });
    const output = dialog.getByRole("textbox", { name: /^Выходная схема/ });
    const annotations = dialog.getByRole("textbox", { name: /^Аннотации/ });
    const risk = dialog.getByRole("combobox", { name: /^Риск по аннотациям/ });
    const title = dialog.getByRole("textbox", { name: "Заголовок инструмента" });
    const save = dialog.getByRole("button", { name: "Сохранить" });
    const error = dialog.getByRole("alert");
    expect(JSON.parse(await output.inputValue())).toEqual(stale.tool.outputSchema);
    expect(JSON.parse(await annotations.inputValue())).toEqual(stale.tool.annotations);
    await expect(risk).toBeDisabled();
    const input = dialog.getByRole("textbox", { name: /^Входная схема/ });
    await expect(input).toHaveValue("null");
    await confirm.check();
    await save.click();
    await expect(error).toContainText("Входная схема");
    await input.fill('{"type":"object"}');
    await expect(confirm).not.toBeChecked();
    await confirm.check();
    await save.click();
    await expect(error).toContainText("openWorldHint");
    await output.fill('{"minimum":1e-999}');
    await confirm.check();
    await save.click();
    await expect(error).toContainText("без потери точности");
    await output.fill('{"type":"object","\\u0074ype":"array"}');
    await expect(confirm).not.toBeChecked();
    await confirm.check();
    await save.click();
    await expect(error).toContainText("не повторяются");
    const next = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };
    await output.fill(JSON.stringify(next, null, 2));
    await expect(confirm).not.toBeChecked();
    await confirm.check();
    const metadata = { ...tool.annotations, openWorldHint: false };
    await annotations.fill(JSON.stringify(metadata, null, 2));
    await expect(confirm).not.toBeChecked();
    await expect(risk).toHaveValue("read");
    await confirm.check();
    await risk.selectOption("write");
    await expect(confirm).not.toBeChecked();
    const expected = { title: "Отдел", custom: { tag: "A" }, openWorldHint: false, idempotentHint: true };
    expect(JSON.parse(await annotations.inputValue())).toEqual(expected);
    await confirm.check();
    await title.fill("Поиск по отделу");
    await expect(confirm).not.toBeChecked();
    await save.click();
    await expect(error).toContainText("Сверьте");
    expect(patches).toHaveLength(0);
    await confirm.check();
    await annotations.evaluate(el => el.scrollIntoView({ block: "center" }));
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await dialog.evaluate(el => Math.abs(el.getBoundingClientRect().left * 2 + el.offsetWidth - innerWidth))).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("mcp-definition.png") });
    await save.click();
    await expect(dialog).toBeHidden();
    expect(patches).toHaveLength(1);
    expect(patches[0].confirmToolDefinition).toBe(true);
    expect(patches[0].sandbox.tool.annotations).toEqual(expected);
    const saved = store.getMcpServerConnection(id);
    expect(saved.sandbox.profileSha256).not.toBe(stale.profileSha256);
    expect(saved.catalog[0]).toMatchObject({ title: "Поиск по отделу", outputSchema: next, annotations: expected });
    await page.reload();
    await edit.click();
    await expect(confirm).toHaveCount(0);
    expect(JSON.parse(await output.inputValue())).toEqual(next);
    expect(JSON.parse(await annotations.inputValue())).toEqual(expected);
    await output.fill("");
    await annotations.fill("");
    await expect(risk).toHaveValue("unknown");
    await save.click();
    await expect(dialog).toBeHidden();
    const cleared = store.getMcpServerConnection(id);
    expect(cleared.catalog[0]).toMatchObject({ outputSchema: null, annotations: null });
  });
});

test("switching transports restores the HTTP draft without sharing credentials or trusting hints", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const key = store.createCredential({ name: "HTTP only", type: "api_key", data: { apiKey: "mock-token" } });
    const id = store.createMcpServer({ name: "Список", namespace: "lookup", endpoint: "https://service.invalid/mcp",
      enabled: false, trustAnnotations: false, credentialId: key.id }).id;
    await page.goto(origin + "/#tools");
    await page.getByRole("button", { name: "Настроить сервер" }).click();
    const dialog = page.getByRole("dialog", { name: "Настройка MCP-сервера" });
    const transport = dialog.getByRole("combobox", { name: /^Transport/ });
    const credentials = dialog.getByRole("combobox", { name: /^Credentials/ });
    const trust = dialog.getByRole("checkbox", { name: /Доверять annotations/ });
    const url = dialog.getByRole("textbox", { name: /Streamable HTTP/ });
    await expect(trust).not.toBeChecked();
    await url.fill("https://other.invalid/mcp");
    await expect(credentials).toHaveValue(key.id);
    await transport.selectOption("wasi");
    await expect(trust).toBeChecked();
    await expect(credentials).toHaveValue("");
    const output = dialog.getByRole("textbox", { name: /^Выходная схема/ });
    await output.fill('{"type":"array"}');
    await transport.selectOption("http");
    await expect(url).toHaveValue("https://other.invalid/mcp");
    await expect(trust).not.toBeChecked();
    await expect(credentials).toHaveValue(key.id);
    await transport.selectOption("container");
    await expect(credentials).toHaveValue("");
    await expect(output).toHaveValue('{"type":"array"}');
    await transport.selectOption("http");
    await expect(trust).not.toBeChecked();
    const request = page.waitForRequest(req => req.url().endsWith("/mcp/servers/" + id) && req.method() === "PATCH");
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    const payload = (await request).postDataJSON();
    expect(payload).not.toHaveProperty("sandbox");
    expect(payload).toMatchObject({ endpoint: "https://other.invalid/mcp", credentialId: key.id,
      trustAnnotations: false, enabled: false });
    await expect(dialog).toBeHidden();
    expect(store.getMcpServerConnection(id)).toMatchObject({ transport: "http", endpoint: "https://other.invalid/mcp",
      trustAnnotations: false, credentialId: key.id });
  });
});

test("MCP availability follows the executor and network isolation through STDIO reactivation", async ({ page }, info) => {
  let state = { enabled: true, available: true, reason: null, namespace: "test",
    wasiImage: "test", runtimeClass: "test", networkPolicyEnforced: true };
  let probes = 0;
  const sandbox = {
    snapshot: () => state,
    execute: async request => {
      expect(request.arguments.mode).toBe("catalog");
      probes++;
      return { protocolVersion: "2025-11-25", profile: request.profile.profileSha256, verified: true,
        directCall: true, serverSha256: "1".repeat(64) };
    },
  };
  await withCatalog(async ({ store, gateway, origin }) => {
    const tool = { name: "check", inputSchema: { type: "object" } };
    const image = "example.invalid/tool@sha256:" + "a".repeat(64);
    const remote = store.createMcpServer({ name: "Поиск документов", namespace: "remote",
      endpoint: "https://remote.invalid", defaultPolicy: "approval" });
    store.saveMcpCatalog(remote.id, normalizeCatalogTools("remote", [tool]), 60_000, "private");
    const wasi = store.createMcpServer({ name: "Обработка таблиц", namespace: "calc", transport: "wasi",
      defaultPolicy: "approval", sandbox: { tool, moduleBase64: "AGFzbQEAAAA=" } });
    const oci = store.createMcpServer({ name: "Сравнение файлов", namespace: "files", transport: "container",
      defaultPolicy: "approval", sandbox: { tool, image, command: ["/tool"] } });
    const stdio = await gateway.createServer({ name: "Проверка изменений", namespace: "checks", transport: "container",
      defaultPolicy: "approval", sandbox: { tool, image, command: ["/opt/agat/stdio-bridge", "2025-11-25", "/opt/test"] } }, "default");
    const revision = () => store.getMcpServerConnection(stdio.id).catalog[0]?.verifiedStdioRevision;
    const original = revision();
    expect(original).toBeTruthy();
    const card = server => page.locator("#mcp-server-" + server.id);
    const health = server => card(server).locator(".mcp-health");
    const probe = card(stdio).getByRole("button", { name: "Проверить STDIO" });
    const count = page.locator(".mcp-summary strong").nth(2);
    await page.goto(origin + "/#tools");
    await expect(count).toHaveText("4");
    const active = state;
    await expect(card(stdio).locator(".mcp-tool__decision")).toHaveText("1 согласование");
    for (const unavailable of [null, { ...active, enabled: false }, { ...active, available: false, reason: "Исполнитель остановлен" }]) {
      state = unavailable;
      await page.reload();
      await expect(count).toHaveText("1");
      await expect(health(remote)).toHaveText("готов");
      for (const server of [wasi, oci, stdio]) {
        await expect(health(server)).toHaveText("нет исполнителя");
        await expect(health(server)).not.toHaveClass(/mcp-health--ok/);
        await expect(card(server).locator(".mcp-tool__decision")).toHaveText("приостановлено");
      }
      await expect(probe).toBeDisabled();
      await expect(page.getByText(/Изолированная среда недоступна/)).toBeVisible();
    }
    state = { ...active, networkPolicyEnforced: false };
    await page.reload();
    await expect(count).toHaveText("2");
    await expect(health(wasi)).toHaveText("готов");
    await expect(health(remote)).toHaveText("готов");
    await expect(health(oci)).toHaveText("изоляция не подтверждена");
    await expect(health(stdio)).toHaveText("изоляция не подтверждена");
    await expect(probe).toBeDisabled();
    await expect(page.getByText(/Для запуска контейнеров/)).toBeVisible();
    await card(stdio).evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
    for (const target of [health(stdio), probe, card(stdio).locator(".mcp-tool__decision")]) {
      await expect(target).toBeInViewport({ ratio: 0.9 });
      expect(await target.evaluate(node => {
        const box = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("sandbox-status.png"), animations: "disabled", scale: "css" });
    state = active;
    await page.reload();
    await expect(count).toHaveText("4");
    const dialog = page.getByRole("dialog", { name: "Настройка MCP-сервера" });
    const enabled = dialog.getByRole("checkbox", { name: /^Сервер включён/ });
    for (const turnOn of [false, true]) {
      await card(stdio).getByRole("button", { name: "Настроить сервер" }).click();
      await enabled.setChecked(turnOn);
      await expect(dialog.getByText(/повторно проверить STDIO/)).toBeVisible();
      await dialog.getByRole("button", { name: "Сохранить" }).click();
      await expect(dialog).toBeHidden();
      await expect(health(stdio)).toHaveText(turnOn ? "нужна проверка" : "выключен");
      await expect(count).toHaveText("3");
      expect(revision()).toBeUndefined();
      expect(probes).toBe(1);
      if (!turnOn) await expect(probe).toBeDisabled();
    }
    await expect(probe).toBeEnabled();
    await probe.click();
    await expect(health(stdio)).toHaveText("готов");
    await expect(count).toHaveText("4");
    expect(revision()).toBeTruthy();
    expect(revision()).not.toBe(original);
    expect(probes).toBe(2);
  }, { sandbox });
});

test("managed STDIO recovery requires an administrator probe and refreshes after a failed handshake", async ({ page }, info) => {
  const updatedImage = "example.invalid/runner@sha256:" + "c".repeat(64);
  let probes = 0;
  const sandbox = {
    snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "test", wasiImage: "test",
      runtimeClass: "test", networkPolicyEnforced: true }),
    execute: async request => {
      expect(request.arguments.mode).toBe("catalog");
      if (++probes === 1) throw new Error("PRIVATE_FIXTURE_STDIO_DIAGNOSTIC");
      return { protocolVersion: "2025-11-25", profile: request.profile.profileSha256, verified: true,
        ...(probes >= 3 && { directCall: true }), ...(request.profile.image === updatedImage && { serverSha256: "1".repeat(64) }) };
    },
  };
  await withCatalog(async ({ store, origin }) => {
    const tool = { name: "verify", inputSchema: { type: "object" }, description: "я".repeat(8_000) };
    const id = store.createMcpServer({ name: "Проверка", namespace: "dev", transport: "container", defaultPolicy: "approval",
      sandbox: { tool, image: "example.invalid/runner@sha256:" + "a".repeat(64),
        command: ["/opt/agat/stdio-bridge", "2025-11-25", "/opt/test"] } }).id;
    removeLegacyMarker(store, id);
    await page.goto(origin + "/#tools");
    const probe = page.getByRole("button", { name: "Проверить STDIO" });
    const status = page.locator(".mcp-health");
    await expect(status).toHaveText("нужна сверка");
    await expect(probe).toHaveCount(0);
    await page.getByRole("button", { name: "Настроить сервер" }).click();
    const dialog = page.getByRole("dialog", { name: "Настройка MCP-сервера" });
    await dialog.getByRole("textbox", { name: /^Описание/ }).fill("Проверка условий");
    await dialog.getByRole("checkbox", { name: "Описание, схемы и аннотации сверены с оригиналом" }).check();
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    await expect(status).toHaveText("нужна проверка");
    expect(probes).toBe(0);
    await probe.click();
    await expect(status).toHaveText("ошибка");
    await expect(page.locator(".mcp-server__error")).toContainText("Не удалось подтвердить каталог изолированного инструмента");
    await expect(page.locator("body")).not.toContainText("PRIVATE_FIXTURE_STDIO_DIAGNOSTIC");
    await expect(page.locator(".mcp-page__error")).toHaveCount(0);
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("0");
    await probe.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("stdio-probe.png") });
    await probe.click();
    await expect(page.locator(".mcp-server__error")).toContainText("Обновите образ");
    await probe.click();
    await expect(page.locator(".mcp-server__error")).toContainText("имя и версию сервера");
    await expect(status).toHaveText("ошибка");
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("0");
    await page.getByRole("button", { name: "Настроить сервер" }).click();
    await dialog.getByRole("textbox", { name: "OCI image digest" }).fill(updatedImage);
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    await expect(status).toHaveText("нужна проверка");
    await probe.click();
    await expect(status).toHaveText("готов");
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("1");
    expect(probes).toBe(4);
    const row = store.db.prepare("SELECT catalog_json FROM mcp_servers WHERE id = ?").get(id);
    const entries = JSON.parse(row.catalog_json);
    expect(entries[0].verifiedStdioServer).toBe("1".repeat(64));
    delete entries[0].verifiedStdioServer;
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(JSON.stringify(entries), id);
    await page.reload();
    await expect(status).toHaveText("нужна проверка");
    await expect(status).not.toHaveClass(/mcp-health--ok/);
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("0");
    await probe.click();
    await expect(status).toHaveText("готов");
    expect(probes).toBe(5);
    const previous=store.getMcpServerConnection(id).settingsRevision;
    const pending = page.waitForResponse(response => response.url().endsWith("/"+id+"/sync"));
    await page.route("**/mcp/servers/"+id+"/sync",async route=>{
      store.updateMcpServer(id,{transport:"http",endpoint:"https://changed.invalid"});
      await route.continue();
    });
    await probe.click();
    const rejected=await pending;
    expect(rejected.request().postDataJSON()).toEqual({expectedTransport:"stdio",expectedSettingsRevision:previous});
    expect(rejected.status()).toBe(409);
    await expect(page.locator(".mcp-page__error")).toContainText("Синхронизация отклонена");
    expect(probes).toBe(5);
  }, { sandbox });
});

test("HTTP failure blocks existing tools and a second editor cannot overwrite a newer change", async ({ page, context }) => {
  const upstream = { listTools: async () => { throw new Error("PRIVATE upstream details"); } };
  await withCatalog(async ({ store, origin }) => {
    const id = store.createMcpServer({ name: "Каталог", namespace: "sales", endpoint: "https://sales.invalid", defaultPolicy: "approval" }).id;
    const tools = normalizeCatalogTools("sales", [{ name: "list", inputSchema: { type: "object" } }]);
    store.saveMcpCatalog(id, tools, 60_000, "private");
    const { lastSyncAt, catalogExpiresAt } = store.listMcpServers()[0];
    const second = await context.newPage();
    try {
      const open = async tab => {
        await tab.goto(origin + "/#tools");
        await tab.getByRole("button", { name: "Настроить сервер" }).click();
        const dialog = tab.getByRole("dialog", { name: "Настройка MCP-сервера" });
        const title = dialog.getByRole("textbox", { name: "Название", exact: true });
        await expect(title).toHaveValue("Каталог");
        return { dialog, title, save: dialog.getByRole("button", { name: "Сохранить" }) };
      };
      const firstForm = await open(page);
      const otherForm = await open(second);
      await otherForm.title.fill("Моя правка");
      await firstForm.title.fill("Сводка");
      await firstForm.save.click();
      await expect(firstForm.dialog).toBeHidden();
      const response = second.waitForResponse(res => res.request().method() === "PATCH" && res.url().endsWith("/mcp/servers/" + id));
      await otherForm.save.click();
      expect((await response).status()).toBe(409);
      await expect(otherForm.dialog.getByRole("alert")).toContainText("изменились");
      await expect(otherForm.title).toHaveValue("Моя правка");
      expect(store.getMcpServerConnection(id).name).toBe("Сводка");
      expect(store.listMcpServers()[0]).toMatchObject({ lastSyncAt, catalogExpiresAt });
      await expect(page.locator(".mcp-health")).toHaveText("готов");
      const count = page.locator(".mcp-summary strong").nth(2);
      await expect(count).toHaveText("1");
      const failure = page.waitForResponse(res => res.url().endsWith("/mcp/servers/" + id + "/sync"));
      await page.getByRole("button", { name: "Синхронизировать", exact: true }).click();
      const rejected = await failure;
      expect(rejected.ok()).toBe(false);
      expect(await rejected.text()).not.toContain("PRIVATE");
      await expect(page.locator(".mcp-server__error")).toContainText("Инструменты приостановлены");
      await expect(page.locator(".mcp-server__error")).toContainText("Ошибка синхронизации MCP");
      await expect(page.locator("body")).not.toContainText("PRIVATE");
      await expect(count).toHaveText("0");
      await expect(page.locator(".mcp-tool code")).toHaveText("sales__list");
    } finally {
      await second.close();
    }
  }, { upstream });
});

test("removing a used server preserves the journal and refuses a stale confirmation", async ({ page }, info) => {
  await withCatalog(async ({ store, origin }) => {
    const { id } = store.createMcpServer({ name: "Справочник", namespace: "catalog", endpoint: "https://tools.invalid" });
    const tools = normalizeCatalogTools("catalog", [{ name: "read", inputSchema: { type: "object" } }]);
    store.saveMcpCatalog(id, tools, 60_000, "private");
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO mcp_tool_calls(id, project_id, run_id, stage_id, lease_id, node_id, client_call_id,
      server_id, server_name, tool_name, public_name, risk, policy, status, arguments_blob, expires_at, created_at, updated_at)
      VALUES ('used', 'default', 'run', 'stage', 'lease', 'node', 'client', ?, 'Catalog', 'read', 'catalog__read', 'low',
        'approval', 'completed', 'unreadable', ?, ?, ?)`).run(id, now, now, now);
    const open = async () => {
      await page.getByRole("button", { name: "Удалить сервер", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Удалить MCP-сервер?" });
      await expect(dialog).toContainText("Настройки и история сохранятся");
      return dialog;
    };
    const confirm = async (dialog, status) => {
      const response = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().includes("/mcp/servers/" + id));
      await dialog.getByRole("button", { name: "Удалить сервер" }).click();
      expect((await response).status()).toBe(status);
    };
    await page.goto(origin + "/#tools");
    const stale = await open();
    await stale.screenshot({ path: info.outputPath("remove-server.png"), scale: "css" });
    store.setMcpToolPolicy(id, "read", "deny");
    await confirm(stale, 409);
    expect(store.getMcpServerConnection(id).enabled).toBe(true);
    await page.reload();
    await confirm(await open(), 204);
    await expect(page.locator(".mcp-health")).toHaveText("выключен");
    expect(store.getMcpServerConnection(id).enabled).toBe(false);
    expect(store.db.prepare("SELECT status FROM mcp_tool_calls WHERE server_id=?").get(id).status).toBe("completed");
  });
});

for (const transport of ["wasi", "container"]) {
  test("editing " + transport + " keeps untrusted hints from granting automatic access", async ({ page }) => {
    await withCatalog(async ({ store, origin }) => {
      const tool = { name: "lookup", title: "До", inputSchema: { type: "object" },
        annotations: { readOnlyHint: true, openWorldHint: false } };
      const id = store.createMcpServer({ name: "Поиск", namespace: "local", transport, defaultPolicy: "auto",
        trustAnnotations: false, sandbox: { tool, ...(transport === "wasi" ? { moduleBase64: "AGFzbQEAAAA=" }
          : { image: "example.invalid/tool@sha256:" + "a".repeat(64), command: ["/opt/tool"] }) } }).id;
      const expected = { risk: "unknown", legacyPolicy: "approval", policy: "approval" };
      expect(store.listMcpServers()[0].tools[0]).toMatchObject(expected);
      await page.goto(origin + "/#tools");
      await page.getByRole("button", { name: "Настроить сервер" }).click();
      const dialog = page.getByRole("dialog", { name: "Настройка MCP-сервера" });
      const trust = dialog.getByRole("checkbox", { name: /Доверять annotations/ });
      const select = dialog.getByRole("combobox", { name: /^Transport/ });
      await expect(trust).toBeDisabled();
      await expect(trust).not.toBeChecked();
      await select.selectOption("http");
      await trust.check();
      await select.selectOption(transport);
      await expect(trust).not.toBeChecked();
      await dialog.getByRole("textbox", { name: "Заголовок инструмента" }).fill("После");
      const sent = page.waitForRequest(req => req.url().endsWith("/mcp/servers/" + id) && req.method() === "PATCH");
      await dialog.getByRole("button", { name: "Сохранить" }).click();
      expect((await sent).postDataJSON()).toMatchObject({ trustAnnotations: false, transport, defaultPolicy: "auto" });
      await expect(dialog).toBeHidden();
      expect(store.getMcpServerConnection(id)).toMatchObject({ trustAnnotations: false,
        sandbox: { tool: { ...tool, title: "После" } } });
      expect(store.listMcpServers()[0].tools[0]).toMatchObject(expected);
    });
  });
}

test("new WASI draft keeps the latest valid upload when transports change", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    await page.addInitScript(() => {
      const arrayBuffer = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () {
        if (this.name !== "slow.wasm") return arrayBuffer.call(this);
        return new Promise(resolve => { window.finishRead = () => resolve(arrayBuffer.call(this)); });
      };
    });
    await page.goto(origin + "/#tools");
    await page.getByRole("button", { name: "Добавить сервер" }).click();
    const dialog = page.getByRole("dialog", { name: "Новый MCP-сервер" });
    await dialog.getByPlaceholder("Внутренний CRM").fill("Чтение");
    await dialog.getByPlaceholder("crm", { exact: true }).fill("files");
    const select = dialog.getByRole("combobox", { name: /^Transport/ });
    await select.selectOption("wasi");
    await dialog.getByPlaceholder("render_report").fill("read");
    const file = dialog.locator('input[type="file"]');
    const save = dialog.getByRole("button", { name: "Сохранить" });
    const upload = (name, content) => file.setInputFiles({ name, mimeType: "application/wasm", buffer: Buffer.from(content, "base64") });
    await upload("slow.wasm", "AAECAwQFBgc=");
    await expect(save).toBeDisabled();
    await upload("short.wasm", "AA==");
    await expect(dialog.getByRole("alert")).toContainText("от 8 байт");
    await expect(save).toBeDisabled();
    await upload("ready.wasm", "AGFzbQEAAAA=");
    await expect(dialog.getByText("ready.wasm", { exact: true })).toBeVisible();
    await page.evaluate(() => window.finishRead());
    await select.selectOption("http");
    await select.selectOption("wasi");
    await expect(dialog.getByText("ready.wasm", { exact: true })).toBeVisible();
    await expect(file).not.toHaveAttribute("required", "");
    await save.click();
    await expect(dialog).toBeHidden();
    const { id } = store.listMcpServers()[0];
    expect(store.getMcpServerConnection(id).sandbox.moduleBase64).toBe("AGFzbQEAAAA=");
  });
});

test("a quarantined WASI profile can be rebuilt without reusing the missing module", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const tool = { name: "read", inputSchema: { type: "object" } };
    const id = store.createMcpServer({ name: "Чтение", namespace: "local", transport: "wasi",
      trustAnnotations: false, sandbox: { tool, moduleBase64: "AGFzbQEAAAA=" } }).id;
    store.db.prepare("UPDATE mcp_servers SET sandbox_blob = NULL WHERE id = ?").run(id);
    expect(store.listMcpServers()[0]).toMatchObject({ requiresToolReview: true, sandbox: null, tools: [] });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/#tools");
    await page.getByRole("button", { name: "Настроить сервер" }).click();
    const dialog = page.getByRole("dialog", { name: "Настройка MCP-сервера" });
    await dialog.getByPlaceholder("render_report").fill("restored");
    const input = dialog.locator('input[type="file"]');
    await expect(input).toHaveAttribute("required", "");
    await input.setInputFiles({ name: "recovered.wasm", mimeType: "application/wasm", buffer: Buffer.from("AGFzbQEAAAA=", "base64") });
    await expect(dialog.getByText("recovered.wasm", { exact: true })).toBeVisible();
    await dialog.getByRole("checkbox", { name: /сверены с оригиналом/ }).check();
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    await expect(dialog).toBeHidden();
    const saved = store.getMcpServerConnection(id);
    expect(saved.catalogIssue).toBeFalsy();
    expect(saved.catalog[0].name).toBe("restored");
    expect(saved.trustAnnotations).toBe(false);
    expect(errors).toEqual([]);
  });
});

test("an administrator can disable a broken HTTP registration without submitting its address", async ({ page }) => {
  await withCatalog(async ({ store, origin }) => {
    const id = store.createMcpServer({ name: "Отчёты", namespace: "reports", endpoint: "https://tools.invalid" }).id;
    store.db.prepare("UPDATE mcp_servers SET endpoint = 'invalid' WHERE id = ?").run(id);
    const snapshot = store.listMcpServers()[0];
    await page.goto(origin + "/#tools");
    const patch = page.waitForRequest(req => req.url().endsWith("/mcp/servers/" + id) && req.method() === "PATCH");
    await page.getByRole("button", { name: "Отключить", exact: true }).click();
    expect((await patch).postDataJSON()).toEqual({ enabled: false, expectedSettingsRevision: snapshot.settingsRevision });
    await expect(page.locator(".mcp-health")).toHaveText("выключен");
    expect(store.getMcpServerConnection(id)).toMatchObject({ endpoint: "invalid", enabled: false, catalog: [] });
  });
});
