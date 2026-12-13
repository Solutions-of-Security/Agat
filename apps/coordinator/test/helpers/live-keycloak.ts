import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { AgatRole } from "../../src/auth.js";

const docker = (args: string[]) => promisify(execFile)("docker", args, { timeout: 120_000 });
const trackedRealm = new URL("../../../../deploy/k8s/docker-desktop/keycloak-realm-configmap.yaml", import.meta.url);
const deployment = new URL("../../../../deploy/k8s/docker-desktop/keycloak.yaml", import.meta.url);

interface Client {
  clientId: string;
  redirectUris: string[];
  directAccessGrantsEnabled: boolean;
  standardFlowEnabled: boolean;
  attributes: Record<string, string>;
}

export const liveRoles: AgatRole[] = ["admin", "designer", "operator", "viewer", "auditor"];
const identities = [
  ...liveRoles.map((role) => ({ username: `test-${role}`, role, project: "alpha" })),
  { username: "test-beta-viewer", role: "viewer", project: "beta" },
  { username: "test-no-role", role: null, project: "alpha" },
] as const;

export interface LiveIdentity {
  accessToken: string;
  subject: string;
  username: string;
  tokenFile: string;
}

export async function startKeycloak(t: TestContext) {
  const config = await readFile(trackedRealm, "utf8");
  const definition = config.match(/^  agat-realm\.json: \|\n([\s\S]+)$/m)?.[1];
  assert.ok(definition, "Keycloak ConfigMap must contain agat-realm.json");
  const realm = JSON.parse(definition) as { realm: string; accessTokenLifespan: number; clients: Client[]; users: unknown[] };
  const client = realm.clients.find((item) => item.clientId === "agat-web");
  assert.ok(client?.standardFlowEnabled && !client.directAccessGrantsEnabled);
  assert.equal(client.attributes["pkce.code.challenge.method"], "S256");
  const redirectUri = new URL("/keycloak-e2e-callback", client.redirectUris[0]).href;
  // Use generated users only. The client configuration and project mapper come from the deployment.
  const password = randomBytes(24).toString("base64url");
  realm.accessTokenLifespan = 300;
  realm.users = identities.map(({ username, role, project }) => ({
    username, enabled: true, emailVerified: true, email: `${username}@example.test`, firstName: "Integration", lastName: username,
    credentials: [{ type: "password", value: password, temporary: false }], realmRoles: role ? [role] : [],
    attributes: { agat_projects: [project] },
  }));
  realm.clients.push({ ...client, clientId: "unrelated-e2e-client" });
  const image = (await readFile(deployment, "utf8")).match(/^\s*image:\s*(quay\.io\/keycloak\/keycloak:\S+)/m)?.[1];
  assert.ok(image, "Use the Keycloak image pinned by the deployment");
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-keycloak-e2e-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const importDirectory = path.join(directory, "import");
  await mkdir(importDirectory, { mode: 0o755 });
  const realmPath = path.join(importDirectory, `${realm.realm}-realm.json`);
  await writeFile(realmPath, JSON.stringify(realm), { mode: 0o644 });
  const name = `agat-keycloak-e2e-${randomUUID()}`;
  await docker(["create", "--name", name, "--memory", "1536m", "--publish", "127.0.0.1::8080", image, "start-dev", "--import-realm"]);
  t.after(async () => { await docker(["rm", "--force", "--volumes", name]); });
  // docker cp works even when the daemon cannot bind-mount the workspace.
  await docker(["cp", importDirectory, `${name}:/opt/keycloak/data/`]);
  await docker(["start", name]);
  const { stdout: binding } = await docker(["port", name, "8080/tcp"]);
  const address = binding.trim();
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  const origin = `http://${address}`;
  const issuer = `${origin}/realms/${realm.realm}`;
  let metadata: { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string } | undefined;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const result = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (result?.ok) { metadata = await result.json() as typeof metadata; break; }
    await delay(500);
  }
  assert.ok(metadata, `Keycloak did not start. Container ${name} logs are available before teardown.`);
  assert.equal(metadata.issuer, issuer);
  const { authorization_endpoint: authorizationEndpoint, token_endpoint: tokenEndpoint, jwks_uri: jwksUrl } = metadata;
  for (const endpoint of [authorizationEndpoint, tokenEndpoint, jwksUrl]) assert.equal(new URL(endpoint).origin, origin);
  t.diagnostic(`Real Keycloak ${image}, authorization code + PKCE S256, deployed project mapper`);

  async function login(username: typeof identities[number]["username"], clientId = "agat-web"): Promise<LiveIdentity> {
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(16).toString("base64url");
    const auth = new URL(authorizationEndpoint);
    auth.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, scope: "openid", response_type: "code", state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
    const options = { redirect: "manual", signal: AbortSignal.timeout(10_000) } as const;
    const page = await fetch(auth, options);
    assert.equal(page.status, 200, `Keycloak login page for ${username}`);
    const form = (await page.text()).match(/<form\b[^>]*\bid="kc-form-login"[^>]*>/i)?.[0];
    const action = form?.match(/\baction="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
    assert.ok(action, `Keycloak login form for ${username}`);
    assert.equal(new URL(action).origin, origin);
    const cookie = page.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    const login = await fetch(action, { ...options, method: "POST", headers: { cookie },
      body: new URLSearchParams({ username, password, credentialId: "" }) });
    assert.equal(login.status, 302, `Keycloak login for ${username}`);
    const callback = new URL(login.headers.get("location") ?? "");
    assert.equal(`${callback.origin}${callback.pathname}`, redirectUri);
    assert.ok(callback.searchParams.get("state") === state, "OAuth state must match");
    const code = callback.searchParams.get("code");
    assert.ok(code, `Authorization code for ${username}`);
    const exchange = await fetch(tokenEndpoint, { ...options, method: "POST", body: new URLSearchParams({
      grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier,
    }) });
    assert.equal(exchange.status, 200, `Keycloak code exchange for ${username}`);
    const payload = await exchange.json() as { access_token?: string; token_type?: string };
    assert.equal(payload.token_type, "Bearer");
    const accessToken = payload.access_token;
    assert.ok(accessToken);
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1]!, "base64url").toString("utf8"));
    const expected = identities.find((identity) => identity.username === username)!;
    assert.equal(claims.iss, issuer);
    assert.equal(claims.azp, clientId);
    assert.equal(claims.preferred_username, username);
    assert.deepEqual(claims.agat_projects, [expected.project], `Real project claim for ${username}`);
    assert.deepEqual(liveRoles.filter((role) => claims.realm_access?.roles?.includes(role)), expected.role ? [expected.role] : []);
    assert.ok(typeof claims.sub === "string" && claims.sub.length > 0);
    const tokenFile = path.join(directory, `${username}-${clientId}.token`);
    await writeFile(tokenFile, accessToken, { mode: 0o600 });
    return { accessToken, subject: claims.sub, username, tokenFile };
  }
  return { issuer, jwksUrl, login };
}
