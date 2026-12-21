import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeploymentProfile } from "../src/deployment-contract.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const host = "127.0.0.1";

function parse(body: string) {
  try { return JSON.parse(body); }
  catch { throw new Error("Expected JSON from lite installation"); }
}

export async function readModelMessages(request: IncomingMessage, model: string) {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") throw Error("Unexpected fixture request");
  let raw = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    if (Buffer.byteLength(raw) + Buffer.byteLength(chunk) > 65536) throw Error("Unexpected model input size");
    raw += chunk;
  }
  const body = parse(raw);
  if (body.model !== model || !Array.isArray(body.messages)) throw Error("Unexpected model request");
  return body.messages as Array<{ role: string; content: string }>;
}

export async function readModelMarker(request: IncomingMessage, model: string, markers: readonly string[], prefix = "") {
  const messages = await readModelMessages(request, model);
  const text = JSON.stringify(messages);
  const matches = markers.filter(value => text.includes(prefix + value));
  if (matches.length !== 1 || !messages.some(item =>
    item?.role === "user" && typeof item.content === "string" && item.content.includes(prefix + matches[0]))) {
    throw Error("Expected one user task marker");
  }
  return matches[0]!;
}

export async function listen(server: Server) {
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

export function close(server: Server) {
  return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function command(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number) {
  const child = spawn(executable, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  const output = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].setEncoding("utf8").on("data", (chunk: string) => {
      if (output[stream].length < 262144) output[stream] += chunk;
      if (output[stream].length >= 262144) child.kill("SIGKILL");
    });
  }
  const closed = new Promise<number | null>(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", code => { clearTimeout(timer); resolve(code); });
  });
  return { child, closed, output: () => [output.stdout, output.stderr] };
}

export function loopbackClient(port: number) {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  return async function request(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    // The parent may have enabled an HTTP proxy. Never route test credentials through it.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest({ host, port, path, method: options.method, headers: options.headers,
        agent: false, signal: AbortSignal.timeout(10000) }, resolve);
      req.once("error", reject);
      req.end(options.body);
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error("Unexpectedly large lite response");
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString("utf8");
    return { status: response.statusCode, cookies: response.headers["set-cookie"] ?? [],
      text: () => body, json: () => parse(body) };
  };
}

export async function installLite(lifetimeMs = 180000, privateMarkers: readonly string[] = []) {
  assert.ok(!process.env.NODE_DEBUG, "Run without Node debug logging of child process options");
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const origin = `http://${host}:${port}`;
  const cwd = mkdtempSync(resolve(tmpdir(), "agat-lite-test-"));
  const base = { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, LANG: "en_US.UTF-8",
    NO_PROXY: "*", no_proxy: "*", PYTHONNOUSERSITE: "1" };
  const enrollment = randomUUID();
  const key = randomUUID();
  const secrets = [enrollment, key, "synthetic-model-key", ...privateMarkers];
  const config = {
    ...base, AGAT_DEPLOYMENT_PROFILE: "lite", AGAT_AUTH_MODE: "local", AGAT_LOCAL_AUTH_ORIGIN: origin,
    AGAT_HOST: host, AGAT_PORT: String(port), AGAT_ALLOWED_ORIGINS: origin,
    AGAT_ENROLLMENT_TOKEN: enrollment, AGAT_CREDENTIALS_KEY: key, AGAT_STATE_STORE_DRIVER: "sqlite",
    AGAT_DB_PATH: join(cwd, "agat.db"), AGAT_ARTIFACTS_DIR: join(cwd, "artifacts"),
    AGAT_SEED_DEMO: "false", AGAT_TEMPORAL_ENABLED: "false", AGAT_LOCAL_WORKER_LAUNCHER: "false",
    AGAT_MCP_ENABLED: "false", AGAT_A2A_ENABLED: "false", AGAT_SERVE_WEB: "true", AGAT_OTEL_ENABLED: "false",
  };
  const logs: string[] = [];
  let instance: ReturnType<typeof command> | undefined;
  function remember(value: unknown): string {
    assert.ok(typeof value === "string" && value.length >= 16, "Missing temporary credential");
    secrets.push(value);
    return value;
  }
  function bootstrap() {
    assert.ok(!instance);
    const result = spawnSync(process.execPath, [join(root, "apps/coordinator/dist/local-auth-cli.js"),
      "bootstrap", "--username", "owner", "--confirm-offline", "COORDINATOR_STOPPED"],
    { cwd, env: config, encoding: "utf8", timeout: 15000, killSignal: "SIGKILL" });
    assert.equal(result.status, 0, "Offline bootstrap failed");
    logs.push(result.stderr);
    return remember(parse(result.stdout).token);
  }
  async function start(options: {
    profile?: DeploymentProfile; legacy?: boolean; noOrigin?: boolean; chat?: boolean; leaseTtlSeconds?: number;
  } = {}) {
    assert.ok(!instance);
    const proc = command(process.execPath, [join(root, "apps/coordinator/dist/server.js")], cwd, {
      ...config, AGAT_DEPLOYMENT_PROFILE: options.profile ?? "lite", AGAT_AUTH_MODE: options.legacy ? "legacy" : "local",
      AGAT_LEASE_TTL_SECONDS: options.leaseTtlSeconds?.toString(),
      AGAT_LOCAL_AUTH_ORIGIN: options.noOrigin ? undefined : origin, AGAT_CHAT_ENABLED: options.chat === undefined ? undefined : String(options.chat),
    }, lifetimeMs);
    instance = proc;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Coordinator startup timeout")), 30000);
      proc.closed.then(() => { clearTimeout(timer); reject(new Error("Coordinator exited before listening")); });
      let status = "";
      proc.child.stdout.on("data", (chunk: string) => {
        status += chunk;
        if (status.split(/\r?\n/).slice(0, -1).includes("АГАТ слушает " + origin)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  }
  async function stop() {
    if (!instance) return;
    const proc = instance;
    instance = undefined;
    proc.child.kill("SIGTERM");
    const timer = setTimeout(() => proc.child.kill("SIGKILL"), 10000);
    const code = await proc.closed;
    clearTimeout(timer);
    logs.push(...proc.output());
    assert.equal(code, 0, "Coordinator did not stop cleanly");
  }
  function offlineLease(runId: string, stageId: string) {
    assert.ok(!instance, "Stop the coordinator before reading the saved lease");
    const query = `
import json, sqlite3, sys
with sqlite3.connect("file:agat.db?mode=ro", uri=True) as db:
    row = db.execute("SELECT status, lease_id, lease_expires_at FROM stages WHERE run_id=? AND id=?",
                     (sys.argv[1], sys.argv[2])).fetchone()
    print(json.dumps(row))
`;
    const result = spawnSync("python3", ["-I", "-B", "-c", query, runId, stageId],
      { cwd, env: base, encoding: "utf8", timeout: 10000, killSignal: "SIGKILL" });
    assert.equal(result.status, 0, "Cannot read the saved lease");
    const row: unknown = JSON.parse(result.stdout);
    assert.ok(Array.isArray(row) && row.length === 3 && row[0] === "running" &&
      typeof row[1] === "string" && row[1] && typeof row[2] === "string", "Missing active stage record");
    return { leaseId: row[1] as string, deadline: Date.parse(row[2]) };
  }
  async function worker(model: string, port: number, interrupt?: AbortSignal) {
    interrupt?.throwIfAborted();
    const proc = command("python3", ["-B", join(root, "workers/agat_worker.py"), "--once"], cwd, {
      ...base, AGAT_COORDINATOR_URL: origin, AGAT_ENROLLMENT_TOKEN: enrollment,
      AGAT_WORKER_CREDENTIALS: join(cwd, "worker.json"), AGAT_WORKER_NAME: "lite-install",
      AGAT_WORKER_MODELS: model, AGAT_MODEL_BASE_URL: `http://${host}:${port}/v1`,
      AGAT_MODEL_API_KEY: "synthetic-model-key", AGAT_MODEL_DISCOVERY: "off", AGAT_POLL_INTERVAL: "0.2",
    }, 60000);
    let interrupted = false;
    const kill = () => { interrupted = proc.child.kill("SIGKILL"); };
    interrupt?.addEventListener("abort", kill, { once: true });
    const code = await proc.closed;
    interrupt?.removeEventListener("abort", kill);
    logs.push(...proc.output());
    if (interrupt) {
      assert.ok(interrupted, "The model request must trigger the interruption");
      assert.equal(proc.child.signalCode, "SIGKILL");
      assert.equal(code, null);
    } else {
      assert.equal(code, 0, "Python worker failed to process one lease");
    }
    remember(parse(readFileSync(join(cwd, "worker.json"), "utf8")).token);
  }
  function getRun(id: string, project: string, token: string) {
    const result = spawnSync(process.execPath, [join(root, "apps/coordinator/bin/agat.mjs"), "runs", "get", id], {
      cwd, env: { ...base, AGAT_URL: origin, AGAT_PROJECT_ID: project, AGAT_ACCESS_TOKEN: remember(token) },
      encoding: "utf8", timeout: 15000, killSignal: "SIGKILL",
    });
    logs.push(result.stderr, result.stdout);
    assert.equal(result.status, 0, "agat runs get failed");
    return parse(result.stdout);
  }
  const request = loopbackClient(port);
  function submitLogin(token: string) {
    return request("/api/v1/auth/local/login", { method: "POST",
      headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ token: remember(token) }) });
  }
  async function login(token: string, project = "default") {
    const response = await submitLogin(token);
    assert.equal(response.status, 200, "Local login");
    const [cookie] = response.cookies;
    assert.ok(cookie && cookie.includes("HttpOnly"));
    const pair = cookie.split(";")[0]!;
    remember(pair.slice(pair.indexOf("=") + 1));
    const csrf = remember(response.json().csrfToken);
    return async (path: string, body?: unknown, status = body === undefined ? 200 : 201, target = project,
      method: "GET" | "POST" | "DELETE" = body === undefined ? "GET" : "POST") => {
      const result = await request("/api/v1" + path, {
        headers: { origin, cookie: pair, "x-agat-csrf-token": csrf, "x-agat-project-id": target,
          "content-type": "application/json" },
        method, body: JSON.stringify(body),
      });
      assert.equal(result.status, status, path);
      return status === 204 ? undefined : result.json();
    };
  }
  async function operator(admin: Awaited<ReturnType<typeof login>>, project: string, model: string, systemPrompt: string) {
    await admin("/projects", { id: project, name: project });
    const scope = { projectIds: [project], roles: ["operator"] };
    const principal = await admin("/auth/principals", { username: "user-" + project, kind: "user", ...scope });
    const key = await admin(`/auth/principals/${principal.subject}/credentials`, {
      label: "Install", purpose: "personal", application: "browser", scopes: ["read", "run"], ...scope,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const agent = await admin("/agents", { name: "Reader", role: "Reader", systemPrompt, model }, 201, project);
    const user = await login(key.token, project);
    const me = await user("/auth/me");
    assert.equal(me.subject, principal.subject);
    assert.equal(me.globalProjectAccess, false);
    assert.deepEqual(me.roles, ["operator"]);
    assert.equal(me.activeProjectId, project);
    assert.equal(me.identitySource, "local-session");
    assert.equal(me.authenticationMode, "local");
    assert.deepEqual((await user("/projects")).projects.map((p: { id: string }) => p.id), [project]);
    return { user, agentId: String(agent.id), subject: String(principal.subject), credentialId: String(key.credential.id),
      async expectRevoked() {
        const response = await submitLogin(key.token);
        assert.equal(response.status, 401);
        assert.equal(response.cookies.length, 0);
      },
      readRun: (id: string) => getRun(id, project, key.token) };
  }
  async function dispose() {
    try {
      await stop();
      assert.ok(logs.every(log => secrets.every(value => !log.includes(value))), "Credential or private marker in child process log");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }
  return { bootstrap, start, stop, request, login, worker, offlineLease, operator, dispose };
}
