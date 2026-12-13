import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { AgatStore } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { sanitizeDataIsolated } from "../src/data-sanitization-service.js";
import type { SanitizationResult } from "../src/data-sanitization.js";

test("sanitize HTTP enforces roles and project membership, does not persist originals and returns no-store copies", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = http.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "sanitize-test", use: "sig", alg: "RS256" }] }));
  });
  await new Promise<void>(resolve => jwks.listen(0, "127.0.0.1", resolve));
  const jwksAddress = jwks.address(); assert.ok(jwksAddress && typeof jwksAddress === "object");
  const store = new AgatStore(":memory:", { seedDemo: false });
  store.createProject({ id: "private-project", name: "Private" });
  const before = JSON.stringify(store.getKnowledgeSnapshot("default"));
  const server = createCoordinatorServer({ ...loadConfig(), port: 0, host: "127.0.0.1", serveWeb: false, adminToken: "",
    oidcEnabled: true, oidcIssuer: "https://identity.invalid/agat", oidcClientId: "agat-test",
    oidcJwksUrl: `http://127.0.0.1:${jwksAddress.port}`, mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/api/v1/data/sanitize`;
    function headers(role: string, projectId = "default") {
      const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "sanitize-test", typ: "JWT" })).toString("base64url");
      const body = Buffer.from(JSON.stringify({ iss: "https://identity.invalid/agat", sub: role, preferred_username: role,
        aud: ["agat-test"], azp: "agat-test", exp: Math.floor(Date.now() / 1000) + 120,
        realm_access: { roles: [role] }, agat_projects: ["default"] })).toString("base64url");
      const signature = createSign("RSA-SHA256").update(`${head}.${body}`).end().sign(privateKey).toString("base64url");
      return { authorization: `Bearer ${head}.${body}.${signature}`, "content-type": "application/json", "x-agat-project-id": projectId };
    }
    const payload = { files: [{ name: "Private Client.txt", content: "Email: person@example.org; password=private-http-secret" }] };
    assert.equal((await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })).status, 401);
    for (const role of ["viewer", "auditor"]) {
      const response = await fetch(base, { method: "POST", headers: headers(role), body: JSON.stringify(payload) });
      assert.equal(response.status, 403);
      assert.match(response.headers.get("cache-control")!, /no-store/);
    }
    assert.equal((await fetch(base, { method: "POST", headers: headers("operator", "private-project"), body: JSON.stringify(payload) })).status, 403);
    for (const role of ["admin", "designer", "operator"]) {
      const response = await fetch(base, { method: "POST", headers: headers(role), body: JSON.stringify(payload) });
      assert.equal(response.status, 200, await response.clone().text());
      assert.match(response.headers.get("cache-control")!, /no-store/);
      const result = await response.json() as SanitizationResult;
      assert.equal(result.files[0]!.name, "document_001.txt");
      assert.doesNotMatch(result.files[0]!.content, /person@example.org|private-http-secret/);
      assert.equal(result.reviewRequired, true);
    }
    const invalid = await fetch(base, { method: "POST", headers: headers("operator"), body: JSON.stringify({ files: [{ name: "secret.json", content: '{"secret":invalid}' }] }) });
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(await invalid.text(), /secret\.json|invalid/);
    assert.equal(JSON.stringify(store.getKnowledgeSnapshot("default")), before);
  } finally {
    server.closeAllConnections(); jwks.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => jwks.close(() => resolve()))]);
    store.close();
  }
});

test("bounded processing supports cancellation and remains available after cancellation", async () => {
  const controller = new AbortController();
  const pending = sanitizeDataIsolated({ files: [{ name: "source.txt", content: "content" }] }, controller.signal);
  controller.abort();
  await assert.rejects(pending, /Обработка отменена/);
  await assert.rejects(sanitizeDataIsolated({}, controller.signal), /Обработка отменена/);
  const result = await sanitizeDataIsolated({ files: [{ name: "source.txt", content: "person@example.org" }] });
  assert.equal(result.files[0]!.content, "EMAIL_001");
});
