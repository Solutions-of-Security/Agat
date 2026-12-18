import { test as baseTest } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";
import { loadConfig } from "../../apps/coordinator/dist/config.js";

export const test = baseTest.extend({
  mcpEnabled: [false, { option: true }],
  recovery: async ({ page, mcpEnabled }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agat-recovery-"));
    const adminToken = randomUUID();
    const store = new AgatStore(":memory:", { seedDemo: false, artifactsDir: root });
    const shutdown = new AbortController();
    const server = createCoordinatorServer({
      ...loadConfig(), host: "127.0.0.1", port: 0, authMode: "legacy", adminToken, enrollmentToken: randomUUID(),
      oidcEnabled: false, temporalEnabled: false, mcpEnabled, a2aEnabled: false, sandboxEnabled: false,
      localWorkerLauncherEnabled: false, serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)),
    }, store, undefined, undefined, undefined, undefined, undefined, shutdown.signal);
    try {
      store.updateModelRouterPolicy({ enabled: false });
      await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const base = "http://127.0.0.1:" + server.address().port;
      await page.addInitScript(({ base, adminToken }) => {
        if (location.origin === base) localStorage.setItem("agat.admin-token.v1", adminToken);
      }, { base, adminToken });
      await use({store, base, adminToken});
    } finally {
      await page.close();
      shutdown.abort();
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

// A service worker taking control during page.route registration can let
// requests reach the server instead of a simulated failure or delayed reply.
// Use this fixture only for tests that intercept the network.
export const routedTest = test.extend({serviceWorkers: "block"});
