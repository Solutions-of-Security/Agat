import { fixturePort } from "./fixture-port.mjs";
import {expect} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {AgatStore} from "../../apps/coordinator/dist/database.js";
import {loadConfig} from "../../apps/coordinator/dist/config.js";
import {createCoordinatorServer} from "../../apps/coordinator/dist/server.js";
import {LocalIdentityProvider} from "../../apps/coordinator/dist/local-identities.js";

function publish(store, name, project = "default") {
  const graph = {
    nodes: [
      {id: "start", name: "Старт", type: "start", position: {x: 0, y: 0}, config: {
        inputForm: {title: "Номер заявки", fields: [{id: "request", label: "Номер", type: "text", required: true}]}}},
      {id: "result", name: "Итог", type: "transform", position: {x: 200, y: 0},
        config: {template: "Принята заявка {{ json.request }}"}},
      {id: "end", name: "Конец", type: "end", position: {x: 400, y: 0}, config: {}},
    ],
    edges: [{id: "a", source: "start", target: "result", branch: "default"},
      {id: "b", source: "result", target: "end", branch: "default"}],
  };
  const {id} = store.createProcess({name, graph}, project);
  store.publishProcess(id, project);
  return {id, graph};
}

export async function withForms(page, work, {a2aEnabled = false} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-published-forms-"));
  const port = fixturePort();
  const origin = "http://127.0.0.1:" + port;
  const store = new AgatStore(":memory:", {seedDemo: false, credentialsKey: "synthetic-forms-only", artifactsDir: directory});
  const stop = new AbortController();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let server;
  try {
    store.createProject({id: "elsewhere", name: "Другой проект"});
    const foreign = publish(store, "Недоступная заявка", "elsewhere");
    const {id, graph} = publish(store, "Приём заявки");
    graph.nodes[0].config = {inputTemplate: "Чужой черновик"};
    store.updateProcess(id, {name: "Скрытое название черновика", graph});
    const other = publish(store, "Приём заявки");
    publish(store, "Сводка смены");
    const users = new LocalIdentityProvider(store.db, origin);
    users.bootstrap("owner");
    const operator = users.createPrincipal({username: "worker", kind: "user", roles: ["operator"], projectIds: ["default"]});
    const issue = scopes => users.issueCredential(operator.subject, {label: "Forms", purpose: "personal", application: "browser",
      roles: ["operator"], scopes, projectIds: ["default"], expiresAt: new Date(Date.now() + 3600000).toISOString()}).token;
    const read = issue(["read"]);
    const run = issue(["read", "run"]);
    server = createCoordinatorServer({...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
      localAuthOrigin: origin, allowedOrigins: [origin], adminToken: "", oidcEnabled: false, temporalEnabled: false,
      serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)),
      mcpEnabled: false, a2aEnabled, sandboxEnabled: false, localWorkerLauncherEnabled: false,
    }, store, undefined, undefined, undefined, undefined, undefined, stop.signal);
    await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    async function login(token) {
      await page.getByLabel("Персональный ключ", {exact: true}).fill(token);
      await page.getByRole("button", {name: "Войти", exact: true}).click();
      await expect(page.getByLabel("Активный проект")).toBeVisible();
      await page.goto(origin + "/#runs");
      await expect(page.getByRole("region", { name: "Список запусков" })).toBeAttached();
    }
    await work({read, run, login, id, other, foreign, store, users, origin});
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    stop.abort();
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, {recursive: true, force: true});
  }
}
