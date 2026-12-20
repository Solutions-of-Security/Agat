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
    const approve = dialog.getByRole("checkbox", { name: "Описание и схема сверены с оригиналом" });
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
    await dialog.getByRole("textbox", { name: /Input schema/ }).fill('{"type":"object","additionalProperties":false}');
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
  });
});

test("managed STDIO recovery requires an administrator probe and refreshes after a failed handshake", async ({ page }, info) => {
  const updatedImage = "example.invalid/runner@sha256:" + "c".repeat(64);
  let probes = 0;
  const sandbox = {
    snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "test", wasiImage: "test",
      runtimeClass: "test", networkPolicyEnforced: true }),
    execute: async request => {
      expect(request.arguments.mode).toBe("catalog");
      if (++probes === 1) throw new Error("Нет ответа от инструмента");
      return { protocolVersion: "2025-11-25", profile: request.profile.profileSha256, verified: true, ...(request.profile.image === updatedImage && { directCall: true }) };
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
    await dialog.getByRole("checkbox", { name: "Описание и схема сверены с оригиналом" }).check();
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    await expect(status).toHaveText("нужна проверка");
    expect(probes).toBe(0);
    await probe.click();
    await expect(status).toHaveText("ошибка");
    await expect(page.locator(".mcp-server__error")).toContainText("Нет ответа");
    await expect(page.locator(".mcp-page__error")).toHaveCount(0);
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("0");
    await probe.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("stdio-probe.png") });
    await probe.click();
    await expect(page.locator(".mcp-server__error")).toContainText("Обновите образ");
    await expect(status).toHaveText("ошибка");
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("0");
    await page.getByRole("button", { name: "Настроить сервер" }).click();
    await dialog.getByRole("textbox", { name: "OCI image digest" }).fill(updatedImage);
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    await expect(status).toHaveText("нужна проверка");
    await probe.click();
    await expect(status).toHaveText("готов");
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("1");
    expect(probes).toBe(3);
    const row = store.db.prepare("SELECT catalog_json FROM mcp_servers WHERE id = ?").get(id);
    const entries = JSON.parse(row.catalog_json);
    delete entries[0].verifiedStdioProfile;
    store.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(JSON.stringify(entries), id);
    await page.reload();
    await expect(status).toHaveText("нужна проверка");
    await expect(status).not.toHaveClass(/mcp-health--ok/);
    await expect(page.locator(".mcp-summary strong").nth(2)).toHaveText("0");
    await probe.click();
    await expect(status).toHaveText("готов");
    expect(probes).toBe(4);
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
    expect(probes).toBe(4);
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
