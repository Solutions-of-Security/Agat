import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { AgatStore } from "../src/database.js";
import { createCoordinatorServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";

test("only admins grant deployment trust; document marks require project admin/designer", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = http.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "policy-test", use: "sig", alg: "RS256" }] }));
  });
  await new Promise<void>(resolve => jwks.listen(0, "127.0.0.1", resolve));
  const jwksAddress = jwks.address(); assert.ok(jwksAddress && typeof jwksAddress === "object");
  const store = new AgatStore(":memory:", { seedDemo: false });
  const server = createCoordinatorServer({ ...loadConfig(), port: 0, host: "127.0.0.1", serveWeb: false, adminToken: "",
    oidcEnabled: true, oidcIssuer: "https://identity.invalid/agat", oidcClientId: "agat-test",
    oidcJwksUrl: `http://127.0.0.1:${jwksAddress.port}`, mcpEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    function headers(role: string, projectId = "default") {
      const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "policy-test", typ: "JWT" })).toString("base64url");
      const body = Buffer.from(JSON.stringify({ iss: "https://identity.invalid/agat", sub: role, preferred_username: role, aud: ["agat-test"], azp: "agat-test",
        exp: Math.floor(Date.now() / 1000) + 120, realm_access: { roles: [role] }, agat_projects: ["default", "isolated"] })).toString("base64url");
      const signature = createSign("RSA-SHA256").update(`${head}.${body}`).end().sign(privateKey).toString("base64url");
      return { authorization: `Bearer ${head}.${body}.${signature}`, "content-type": "application/json", "x-agat-project-id": projectId };
    }
    const node = store.registerNode({ enrollmentToken: "fixture", name: "internal", platform: "test", endpoint: "http://internal.invalid/v1", models: ["model"] });
    const collection = store.createKnowledgeCollection({ name: "Default sources", embeddingModel: "embed" });
    const doc = store.ingestKnowledgeDocument(String(collection.id), { name: "Source", content: "Public text", mediaType: "text/plain" });
    store.createProject({ id: "isolated", name: "Isolated" });
    for (const role of ["operator", "viewer"]) {
      const overview = await fetch(`${base}/overview`, {headers: headers(role)});
      assert.equal(overview.status, 200);
      const snapshot = await overview.json();
      assert.deepEqual(snapshot.oidcAccess.roles, [role]);
      assert.equal(snapshot.oidcAccess.subject, role);
      assert.equal(snapshot.localAccess, undefined);
      assert.equal((await fetch(`${base}/knowledge/documents/${doc.id}/publication`, { method: "PUT", headers: headers(role), body: JSON.stringify({ isPublic: true }) })).status, 403);
    }
    const missing = await Promise.all([
      [`/knowledge/documents/${doc.id}/publication`, { isPublic: true }],
      [`/knowledge/collections/${collection.id}/data-protection`, {}],
      ["/nodes/missing/model-data-policy", { model: "model" }],
    ].map(async ([path, body]) => (await fetch(base + path, {
      method: "PUT", headers: headers("admin", "isolated"), body: JSON.stringify(body),
    })).status));
    const invalid = await fetch(`${base}/settings/data-policy`, { method: "PUT", headers: headers("admin"), body: "null" });
    assert.deepEqual([...missing, invalid.status], [404, 404, 404, 400]);
    assert.equal(store.dataPolicies.collectionProtected(String(collection.id)), false);
    const publish = (body: unknown) => fetch(`${base}/knowledge/documents/${doc.id}/publication`, {
      method: "PUT", headers: headers("designer"), body: JSON.stringify(body),
    });
    const previous = (doc.publication as { revisionSha256: string }).revisionSha256;
    const current = (await store.reindexKnowledgeDocument(String(doc.id)))!;
    const revisionSha256 = (current.publication as { revisionSha256: string }).revisionSha256;
    const missingVersion = await publish({ isPublic: true });
    const stale = await publish({ isPublic: true, revisionSha256: previous });
    assert.deepEqual([missingVersion.status, stale.status], [400, 409]);
    assert.equal(store.dataPolicies.publication(String(doc.id), "default").isPublic, false);
    assert.match(revisionSha256, /^[a-f0-9]{64}$/);
    assert.notEqual(previous, revisionSha256);
    const publication = await publish({ isPublic: true, revisionSha256 });
    assert.equal(publication.status, 200); assert.equal((await publication.json() as { isPublic: boolean }).isPublic, true);
    assert.equal((await publish({ isPublic: false })).status, 200);
    assert.equal(store.dataPolicies.publication(String(doc.id), "default").isPublic, false);
    const policy = { model: "model", endpoint: "http://internal.invalid/v1", zone: "internal", allowedCategories: ["personal"] };
    assert.equal((await fetch(`${base}/nodes/${node.id}/model-data-policy`, { method: "PUT", headers: headers("designer"), body: JSON.stringify(policy) })).status, 403);
    assert.equal((await fetch(`${base}/nodes/${node.id}/model-data-policy`, { method: "PUT", headers: headers("admin"), body: JSON.stringify(policy) })).status, 200);
    assert.equal((await fetch(`${base}/settings/data-policy`, { method: "PUT", headers: headers("designer"), body: JSON.stringify({ enabled: true }) })).status, 403);
    assert.deepEqual(store.getDataPolicySettings(), { enabled: false });
  } finally {
    server.closeAllConnections(); jwks.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => jwks.close(() => resolve()))]);
    store.close();
  }
});
