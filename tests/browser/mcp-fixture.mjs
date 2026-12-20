import { fixturePort } from "./fixture-port.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { LocalIdentityProvider } from "../../apps/coordinator/dist/local-identities.js";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";
import { McpGateway } from "../../apps/coordinator/dist/mcp.js";
import { CoordinatorTelemetry } from "../../apps/coordinator/dist/telemetry.js";

export async function withCatalog(run, { upstream, sandbox, adminToken = "", local = false, mcpToolStartsPerMinute } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-mcp-catalog-"));
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "mcp-browser-only", mcpToolStartsPerMinute, artifactsDir: directory });
  const port = fixturePort();
  const origin = "http://127.0.0.1:" + port;
  const owner = local ? new LocalIdentityProvider(store.db, origin).bootstrap("owner") : undefined;
  const shutdown = new AbortController();
  const gateway = new McpGateway(store, new CoordinatorTelemetry({ enabled: false, serviceName: "browser", exporterEndpoint: "" }),
    { enabled: true, requestTimeoutSeconds: 5, maxResponseBytes: 100_000, approvalTtlSeconds: 300 }, upstream, sandbox);
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port, authMode: local ? "local" : "legacy",
    deploymentProfile: local ? "lite" : "single-user", localAuthOrigin: origin,
    serveWeb: true, adminToken, oidcEnabled: false, temporalEnabled: false, mcpEnabled: true, a2aEnabled: false, sandboxEnabled: false,
    localWorkerLauncherEnabled: false, allowedOrigins: [origin] }, store, undefined, undefined, gateway, undefined, undefined, shutdown.signal);
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    await run({ store, origin, gateway, owner });
  } finally {
    shutdown.abort();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}
