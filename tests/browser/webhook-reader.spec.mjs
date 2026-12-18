import {test, expect} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {loadConfig} from "../../apps/coordinator/dist/config.js";
import {AgatStore} from "../../apps/coordinator/dist/database.js";
import {LocalIdentityProvider} from "../../apps/coordinator/dist/local-identities.js";
import {scopesForRoles} from "../../apps/coordinator/dist/local-identity-contract.js";
import {createCoordinatorServer} from "../../apps/coordinator/dist/server.js";

test("a project reader finds a historical webhook without process editor access", async ({page}) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-hook-reader-"));
  const port = Number(process.env.AGAT_LOCAL_SMOKE_PORT || "8797");
  const origin = "http://127.0.0.1:" + port;
  const store = new AgatStore(":memory:", {seedDemo: false, credentialsKey: "fixture-only", artifactsDir: directory});
  const shutdown = new AbortController();
  let server;
  try {
    // Seed history before enabling local identities. Endpoint-token ingress
    // stays disabled in the local profile, including for this reader.
    const {id} = store.createProcess({name: "Входящий заказ", graph: {
      nodes: [{id: "start", type: "start", name: "Начало", position: {x: 0, y: 0}, config: {}},
        {id: "wait", type: "signal", name: "Ответ", position: {x: 100, y: 0},
          config: {signalName: "confirm", signalTimeoutSeconds: 60}},
        {id: "end", type: "end", name: "Конец", position: {x: 200, y: 0}, config: {}}],
      edges: [{id: "one", source: "start", target: "wait", branch: "default"},
        {id: "two", source: "wait", target: "end", branch: "default"}],
    }});
    store.publishProcess(id);
    const hook = store.createProcessWebhook(id, {name: "Приём заказа", kind: "start", defaultInput: "private default"});
    const {instance} = store.invokeProcessWebhook(hook.id, hook.token, {input: "Заказ 15"}, "sent");
    const delivered = store.deliverProcessSignal(id, "confirm", {instanceId: instance.id, payload: "Отправка согласована"});
    expect(delivered.delivered).toBe(true);
    const provider = new LocalIdentityProvider(store.db, origin);
    provider.bootstrap("receipt-owner");
    const principal = provider.createPrincipal({username: "receipt-viewer", kind: "user", roles: ["viewer"], projectIds: ["default"]});
    const key = provider.issueCredential(principal.subject, {label: "Fixture", purpose: "personal", application: "agat-web",
      roles: ["viewer"], scopes: scopesForRoles(["viewer"]), projectIds: ["default"],
      expiresAt: new Date(Date.now() + 3600000).toISOString()});
    server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
      localAuthOrigin: origin, serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)),
      adminToken: "", oidcEnabled: false, temporalEnabled: false, mcpEnabled: false, a2aEnabled: false,
      sandboxEnabled: false, localWorkerLauncherEnabled: false, allowedOrigins: [origin]},
      store, undefined, undefined, undefined, undefined, undefined, shutdown.signal);
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    await page.goto(origin + "/#processes");
    await page.getByLabel("Персональный ключ", {exact: true}).fill(key.token);
    await page.getByRole("button", {name: "Войти"}).click();
    await expect(page.locator("main#overview")).toBeVisible();
    await page.goto(origin + "/#runs");
    const open = page.getByRole("button", {name: "Найти событие"});
    const targets = page.waitForResponse(res => res.url().endsWith("/process-webhooks"));
    await open.click();
    expect(await (await targets).json()).toEqual({webhooks: [{id: hook.id, name: hook.name}]});
    const dialog = page.getByRole("dialog", {name: "Найти запуск по событию"});
    await dialog.getByLabel("Ключ события").fill("sent");
    await dialog.getByRole("button", {name: "Проверить событие"}).click();
    const result = dialog.getByRole("link", {name: "Открыть запуск"});
    await expect(result).toHaveAttribute("href", "#runs/" + instance.runId);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await result.click();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(origin + "/#runs/" + instance.runId);
    await expect(page.locator("#active-run #run-result")).toContainText("Отправка согласована");
    await page.goto(origin + "/#processes");
    await expect(page.locator("main#overview")).toBeVisible();
  } finally {
    await page.close();
    shutdown.abort();
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, {recursive: true, force: true});
  }
});
