import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { AgatStore } from "../../src/database.js";
import { loadConfig } from "../../src/config.js";
import { createCoordinatorServer } from "../../src/server.js";
import type { AgatRole } from "../../src/auth.js";
import type { ProcessGraph } from "../../src/types.js";

export async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  return `http://127.0.0.1:${address.port}`;
}

export async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export const approvalGraph: ProcessGraph = {
  nodes: [
    { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} },
    { id: "approval", name: "Review", type: "approval", position: { x: 200, y: 0 }, config: {} },
    { id: "end", name: "End", type: "end", position: { x: 400, y: 0 }, config: {} },
  ],
  edges: [{ id: "one", source: "start", target: "approval", branch: "default" },
    { id: "two", source: "approval", target: "end", branch: "default" }],
};

export async function programmaticFixture({modelEndpoint}: {modelEndpoint?:string} = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: "jwk" }), kid: "machine-access-test", alg: "RS256", use: "sig" };
  const jwks = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ keys: [key] }));
  });
  const jwksUrl = await listen(jwks);
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "programmatic-test-only",
    ...(modelEndpoint ? {modelEndpoints:[modelEndpoint], modelCredentialsKey:"synthetic-programmatic-model-fixture"} : {}) });
  const config = { ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    adminToken: "legacy-test-only", authMode: "oidc" as const, deploymentProfile: "lite" as const, oidcEnabled: true, oidcIssuer: "https://identity.example/realms/agat",
    oidcClientId: "agat-web", oidcJwksUrl: `${jwksUrl}/jwks`, mcpEnabled: false, a2aEnabled: false,
    sandboxEnabled: false, localWorkerLauncherEnabled: false };
  const server = createCoordinatorServer(config, store);
  try {
    store.createProject({ id: "alpha", name: "Alpha" });
    store.createProject({ id: "beta", name: "Beta" });
    const agent = store.createAgent({ name: "Alpha agent", role: "Writer", systemPrompt: "Write", model: null }, "alpha");
    const foreignAgent = store.createAgent({ name: "Private beta agent", role: "Writer", systemPrompt: "Private", model: null }, "beta");
    const foreignRun = store.createRun({ name: "Private beta run", input: "Private beta input", agentIds: [String(foreignAgent.id)] }, "beta");
    const process = store.createProcess({ name: "Review", graph: approvalGraph }, "alpha");
    store.publishProcess(String(process.id), "alpha");
    const foreignProcess = store.createProcess({ name: "Private beta process", graph: approvalGraph }, "beta");
    store.publishProcess(String(foreignProcess.id), "beta");
    const foreignInstance = store.startProcess(String(foreignProcess.id), { input: "Private beta process input" }, "beta")!;
    const url = await listen(server);
    function token(role: AgatRole | null, overrides: Record<string, unknown> = {}) {
      const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({ iss: config.oidcIssuer, sub: `subject-${role}`, aud: config.oidcClientId,
        preferred_username: `${role}-user`, exp: Math.floor(Date.now() / 1000) + 300,
        realm_access: { roles: role ? [role] : [] }, agat_projects: ["alpha"], ...overrides })).toString("base64url");
      const sign = createSign("RSA-SHA256"); sign.update(`${header}.${payload}`); sign.end();
      return `${header}.${payload}.${sign.sign(privateKey).toString("base64url")}`;
    }
    async function api(accessToken: string | null, apiPath: string, method = "GET", body?: unknown, project = "alpha") {
      return fetch(`${url}/api/v1${apiPath}`, { method, headers: { "content-type": "application/json",
        "x-agat-project-id": project, "x-agat-admin-token": config.adminToken, "x-agat-role": "admin",
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    }
    return { url, store, server, token, api, agentId: String(agent.id), processId: String(process.id),
      foreignRunId: foreignRun.id, foreignProcessId: String(foreignProcess.id), foreignInstanceId: String(foreignInstance.id),
      async cleanup() { await close(server); await close(jwks); store.close(); } };
  } catch (error) { await close(server); await close(jwks); store.close(); throw error; }
}
