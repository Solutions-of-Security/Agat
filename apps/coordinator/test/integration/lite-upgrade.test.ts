import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgatStore } from "../../src/database.js";
import { LocalIdentityProvider } from "../../src/local-identities.js";
import { enterLocalIdentity, withLocalIdentityScope } from "../../src/local-identity-context.js";
import { ChatService } from "../../src/chat-service.js";
import type { ChatConfig, ChatSender } from "../../src/chat-transport.js";

// Last main before chat history versions, delivery attempts and subscriptions.
const previous = "51edba4794fc86a6bf9d31d497409e79273f1d5e";
const current = { AgatStore, LocalIdentityProvider, ChatService, enterLocalIdentity, withLocalIdentityScope };
const project = "alpha";
const origin = "https://lite.example.invalid";
const agentModel = "synthetic";
const installation = "123456";
const secret = randomUUID();
const config: ChatConfig = { enabled: true, telegram: {
  project, installation, token: installation + ":" + randomUUID(), secret,
} };

async function previousRuntime(root: string): Promise<typeof current> {
  const repository = fileURLToPath(new URL("../../../../", import.meta.url));
  const source = join(root, "source");
  mkdirSync(source);
  const archive = join(root, "prior.tar");
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root,
    npm_config_cache: process.env.npm_config_cache || join(homedir(), ".npm"),
    npm_config_offline: "true", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  function run(command: string, args: string[], cwd = source) {
    const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 180000, killSignal: "SIGKILL" });
    assert.equal(result.status, 0, command + " " + args[0] + " failed. Require main commit " + previous + " locally and a populated npm cache");
  }
  run("git", ["archive", "--format=tar", "--output=" + archive, previous], repository);
  run("tar", ["-xf", archive]);
  run("npm", ["ci", "--offline", "--ignore-scripts", "--no-fund", "--no-audit"]);
  run("npm", ["run", "build", "--workspace", "@agat/coordinator"]);
  const module = (name: string) => import(pathToFileURL(join(source, "apps/coordinator/dist", name + ".js")).href);
  const identity = await module("local-identity-context");
  return {
    enterLocalIdentity: identity.enterLocalIdentity,
    withLocalIdentityScope: identity.withLocalIdentityScope,
    AgatStore: (await module("database")).AgatStore,
    LocalIdentityProvider: (await module("local-identities")).LocalIdentityProvider,
    ChatService: (await module("chat-service")).ChatService,
  };
}

function httpRequest(headers: Record<string, string>) {
  const request = new IncomingMessage(new Socket());
  request.headers = headers;
  return request;
}

function open(runtime: typeof current, home: string, credentialsKey: string, now: () => number, send: ChatSender) {
  const store = new runtime.AgatStore(join(home, "agat.db"), { artifactsDir: join(home, "artifacts"),
    credentialsKey, seedDemo: false });
  try {
    const identities = new runtime.LocalIdentityProvider(store.db, origin);
    store.setRunIdentityGuard(identities);
    const chat = new runtime.ChatService(store, identities, config, send, now);
    return { runtime, home, store, identities, chat, close() {
      chat.stop();
      try {
        const row = store.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        assert.equal(row?.busy, 0);
      } finally { store.close(); }
    } };
  } catch (error) { store.close(); throw error; }
}

type Runtime = ReturnType<typeof open>;

function schema({ store }: Runtime, upgraded: boolean) {
  for (const [table, column] of [["chat_outbox", "attempt_id"], ["chat_outbox", "replays"],
    ["chat_inbox", "receipt_sha256"], ["chat_sessions", "history_epoch"], ["chat_sessions", "watch_run"]] as const) {
    const names = store.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    assert.ok(names.length > 0);
    assert.equal(names.includes(column), upgraded, column);
  }
  assert.equal(store.db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.equal(store.db.prepare("PRAGMA foreign_key_check").all().length, 0);
}

function snapshot(from: string, to: string) {
  assert.ok(!existsSync(to));
  assert.ok(!existsSync(join(from, "agat.db-wal")));
  assert.ok(!existsSync(join(from, "agat.db-shm")));
  cpSync(from, to, { recursive: true, force: false, errorOnExist: true });
  assert.ok(readFileSync(join(from, "agat.db")).equals(readFileSync(join(to, "agat.db"))));
}

const update = (time: number) => ({ update_id: 71, message: {
  message_id: 91, date: Math.floor(time / 1000), text: "Synthetic prompt",
  from: { id: 23456, is_bot: false }, chat: { id: 23456, type: "private" },
} });
const outbox = ({ store }: Runtime) =>
  store.db.prepare("SELECT seq, id, session, body, text, attempts, status, created, due FROM chat_outbox ORDER BY seq").all();

function storedFiles(target: Runtime, runId: string) {
  return target.store.listRunArtifacts(runId, project).map(meta => {
    const id = String(meta.id);
    const file = target.store.getArtifactDownload(id, project);
    assert.ok(file && file.filePath.startsWith(join(target.home, "artifacts") + sep));
    assert.equal(target.store.getArtifactDownload(id, "default"), null);
    return { id, digest: createHash("sha256").update(readFileSync(file.filePath)).digest("hex") };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

function conversationState({ store }: Runtime) {
  const session = store.db.prepare(`SELECT id, project, subject, credential, agent, definition, external, binding,
    callback, closed, opened, deadline FROM chat_sessions`).all();
  const inbox = store.db.prepare("SELECT event_hash, message_hash, payload_hash, turn_id, deadline FROM chat_inbox").all();
  assert.equal(session.length, 1);
  assert.equal(inbox.length, 1);
  return { session, inbox };
}

async function populate(source: Runtime, now: number) {
  const { store, identities, chat } = source;
  store.createProject({ id: project, name: "Alpha" });
  const administrator = identities.bootstrap("owner");
  const adminSession = identities.login(httpRequest({ origin }), administrator.token);
  const principal = identities.createPrincipal({ username: "operator", kind: "user", roles: ["operator"], projectIds: [project] });
  const issue = () => identities.issueCredential(principal.subject, { label: "Browser", purpose: "personal",
    application: "browser", roles: principal.roles, projectIds: [project], scopes: ["read", "run"],
    expiresAt: new Date(now + 3600000).toISOString() });
  const revoked = issue();
  const revokedCookie = identities.login(httpRequest({ origin }), revoked.token).cookie.split(";")[0]!;
  identities.revokeCredential(revoked.credential.id);
  const owner = { principal, ...issue() };
  const login = identities.login(httpRequest({ origin }), owner.token);
  const actor = { ...identities.verify(owner.token), projectId: project };
  const binding = identities.createBinding({ subject: actor.subject, projectId: project, provider: "telegram",
    installationId: installation, externalUserId: "23456" });
  const apiKey = randomUUID();
  const key = store.createCredential({ name: "Clock", type: "api_key", data: { apiKey },
    scope: { kind: "mcp", serverNamespaces: ["clock"], allowCatalog: true,
      expiresAt: new Date(now + 3600000).toISOString() } }, project);
  const server = store.createMcpServer({ name: "Clock", namespace: "clock", endpoint: "https://clock.invalid",
    credentialId: String(key.id) }, project);
  const agent = store.createAgent({ name: "Reader", role: "Analyst", model: agentModel,
    systemPrompt: "Return the test result" }, project);
  const worker = store.registerNode({ name: "reader", platform: "test", enrollmentToken: randomUUID(), models: [agentModel] });
  const path = "/api/v1/chat/conversations";
  const session = await chat.request(actor, "POST", path, { agentId: agent.id, bindingId: binding.id }) as { id: string };
  chat.receiveTelegram(secret, update(now));
  const lease = store.leaseNext(worker.id);
  assert.ok(lease);
  store.completeLease(worker.id, lease.leaseId, "Synthetic answer");
  const fileRun = source.runtime.withLocalIdentityScope(() => {
    source.runtime.enterLocalIdentity(actor);
    return store.createRun({ name: "File", input: "Create an artifact", agentIds: [String(agent.id)],
      approvalRequired: false, resultDestination: "artifacts", artifactPath: "previous" }, project);
  });
  const fileLease = store.leaseNext(worker.id);
  assert.ok(fileLease);
  store.completeLease(worker.id, fileLease.leaseId, "File ready", [{ name: "legacy.txt", content: "Archived text" }]);
  await chat.pump();
  const rows = outbox(source);
  assert.deepEqual(rows.map(row => row.status), ["delivered", "sending"]);
  const turn = store.db.prepare("SELECT * FROM chat_turns WHERE session = ?").get(session.id);
  assert.equal(turn?.answer, "Synthetic answer");
  const run = String(turn.run);
  const files = storedFiles(source, fileRun.id);
  assert.ok(files.some(file => file.digest === createHash("sha256").update("Archived text").digest("hex")));
  const traces = [run, fileRun.id].map(id => captureRun(store, id));
  return { conversation: conversationState(source), administrator, adminCookie: adminSession.cookie.split(";")[0]!, revoked, revokedCookie, traces,
    owner, worker, binding, apiKey, keyId: String(key.id), serverId: String(server.id),
    cookie: login.cookie.split(";")[0]!, csrf: login.csrfToken, rows, run, turn,
    files, fileRunId: fileRun.id, url: path + "/" + session.id, update: update(now) };
}

function captureRun(store: AgatStore, id: string) {
  const trace = store.getRunTrace(id, project);
  assert.ok(trace);
  const run = trace.run as { id: string; traceId: string; input: string; stages: Array<{
    id: string; status: string; output: string; attempt: number;
  }> };
  const { manifestSha256, ...manifest } = trace.manifest as Record<string, unknown>;
  assert.equal(manifestSha256, createHash("sha256").update(JSON.stringify(manifest)).digest("hex"));
  assert.equal(manifest.runId, id);
  assert.equal(manifest.traceId, run.traceId);
  assert.equal(manifest.inputSha256, createHash("sha256").update(run.input).digest("hex"));
  assert.equal(run.stages.length, 1);
  const stage = run.stages[0]!;
  assert.equal(stage.status, "completed");
  assert.ok(stage.output && stage.id);
  return { id: run.id, input: run.input, traceId: run.traceId, stageId: stage.id,
    output: stage.output, attempt: stage.attempt, manifestSha256 };
}

type State = Awaited<ReturnType<typeof populate>>;

async function checkData(target: Runtime, data: State) {
  const { store, identities, chat } = target;
  const { owner, worker, binding, apiKey, keyId, serverId, cookie, csrf, run, turn, files, fileRunId, url } = data;
  const { administrator, adminCookie, revoked, revokedCookie } = data;
  const admin = identities.verify(administrator.token);
  assert.equal(admin.subject, administrator.principal.subject);
  assert.deepEqual([...admin.roles], ["admin"]);
  assert.deepEqual([...admin.projectIds], ["*"]);
  assert.equal(identities.session(httpRequest({ cookie: adminCookie })).auth.subject, admin.subject);
  assert.throws(() => identities.verify(revoked.token), { status: 401 });
  assert.throws(() => identities.session(httpRequest({ cookie: revokedCookie })), { status: 401 });
  const actor = { ...identities.verify(owner.token), projectId: project };
  assert.notEqual(actor.subject, admin.subject);
  assert.equal(actor.subject, owner.principal.subject);
  assert.equal(actor.credentialId, owner.credential.id);
  const login = identities.session(httpRequest({ cookie }));
  assert.ok(login.auth.subject === actor.subject && login.csrfToken === csrf);
  for (const context of [actor, login.auth]) {
    assert.deepEqual([...context.roles], ["operator"]);
    assert.deepEqual([...context.projectIds], [project]);
    assert.deepEqual([...(context.scopes ?? [])].sort(), ["read", "run"]);
    identities.assertCurrent(context, project, "run");
    assert.throws(() => identities.assertCurrent(context, "default", "read"), { status: 403 });
    assert.throws(() => identities.assertCurrent(context, project, "admin"), { status: 403 });
  }
  assert.deepEqual(identities.listBindings(project), [binding]);
  assert.equal(store.authenticateNode(worker.token)?.id, worker.id);
  const server = store.getMcpServerConnection(serverId, project);
  assert.equal(server?.credentialId, keyId);
  assert.ok(server?.credential?.data.apiKey === apiKey, "Original key must open the restored credential");
  assert.equal(store.getMcpServerConnection(serverId, "default"), null);
  assert.equal(store.getRun(run, project)?.status, "completed");
  assert.equal(store.getRun(run, "default"), null);
  assert.deepEqual(store.db.prepare("SELECT * FROM chat_turns").all(), [turn]);
  assert.deepEqual(conversationState(target), data.conversation);
  const history = await chat.request(actor, "GET", url) as {
    closed: boolean; bindingId: string; turns: { runId: string; answer: string }[];
    deliveries: { eventId: string; type: string; status: string }[];
  };
  assert.equal(history.closed, false);
  assert.equal(history.bindingId, binding.id);
  assert.deepEqual(history.deliveries.map(({ eventId, type }) => ({ eventId, type })), [
    { eventId: data.rows[1]!.id, type: "completed" }, { eventId: data.rows[0]!.id, type: "accepted" },
  ]);
  assert.deepEqual(history.deliveries.map(item => item.status), outbox(target).map(row => row.status).reverse());
  assert.equal(history.turns.length, 1);
  assert.equal(history.turns[0]?.runId, run);
  assert.equal(history.turns[0]?.answer, "Synthetic answer");
  assert.equal(store.getRun(fileRunId, project)?.status, "completed");
  for (const id of [run, fileRunId]) {
    identities.assertRunAllowed(id, project);
    const entry = store.db.prepare("SELECT subject, credential_id FROM local_run_identities WHERE run_id = ?").get(id);
    assert.equal(entry?.subject, owner.principal.subject);
    assert.equal(entry?.credential_id, owner.credential.id);
  }
  assert.deepEqual([run, fileRunId].map(id => captureRun(store, id)), data.traces);
  assert.deepEqual(storedFiles(target, fileRunId), files);
}

test("upgrade and offline restore keep legacy lite history without retrying an unconfirmed send", async t => {
  const root = mkdtempSync(resolve(tmpdir(), "agat-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacy = await previousRuntime(root);
  const original = join(root, "original");
  const backup = join(root, "backup");
  const migrated = join(root, "upgraded");
  const rollback = join(root, "rollback");
  const credentialsKey = randomUUID();
  let now = Date.now();
  const clock = () => now;
  const sent: string[] = [];
  mkdirSync(original);
  const source = open(legacy, original, credentialsKey, clock, async (entry, check) => {
    check();
    sent.push(entry.event.type);
    // Stop after handoff, before the legacy sender can record a receipt.
    if (entry.event.type === "completed") source.chat.stop();
    return { status: "delivered" };
  });
  let data: State;
  try {
    schema(source, false);
    data = await populate(source, now);
    assert.deepEqual(sent, ["accepted", "completed"]);
  } finally { source.close(); }
  snapshot(original, backup);
  const fingerprint = () => createHash("sha256").update(readFileSync(join(backup, "agat.db"))).digest("hex");
  const originalHash = fingerprint();
  const receipts: string[] = [];
  const record: ChatSender = async (entry, check, dispatch) => {
    check();
    const sent = () => { receipts.push(entry.event.eventId); };
    if (dispatch) dispatch(sent);
    else sent();
    return { status: "delivered" };
  };
  snapshot(backup, migrated);
  const upgraded = open(current, migrated, credentialsKey, clock, record);
  try {
    schema(upgraded, true);
    await checkData(upgraded, data);
    assert.deepEqual(outbox(upgraded), data.rows);
    const prior = upgraded.store.db.prepare("SELECT replays, attempt_id FROM chat_outbox WHERE status = 'sending'").get();
    assert.equal(prior?.replays, 0);
    assert.equal(prior?.attempt_id, null);
    now = Number(data.rows[1]!.due) - 1;
    await upgraded.chat.pump();
    assert.deepEqual(outbox(upgraded), data.rows);
    assert.deepEqual(receipts, []);
  } finally { upgraded.close(); }

  const resumed = open(current, migrated, credentialsKey, clock, record);
  try {
    schema(resumed, true);
    now += 1;
    await resumed.chat.pump();
    const expected = data.rows.map(row => ({ ...row, status: row.status === "sending" ? "unknown" : row.status }));
    assert.deepEqual(outbox(resumed).map(row => ({ ...row })), expected);
    resumed.chat.receiveTelegram(secret, data.update);
    await resumed.chat.pump();
    await checkData(resumed, data);
    assert.deepEqual(outbox(resumed).map(row => ({ ...row })), expected);
    assert.deepEqual(receipts, []);
    const fresh = update(now);
    fresh.update_id++;
    fresh.message.message_id++;
    fresh.message.text = "/status";
    resumed.chat.receiveTelegram(secret, fresh);
    await resumed.chat.pump();
    const after = outbox(resumed);
    assert.deepEqual(after.slice(0, 2).map(row => ({ ...row })), expected);
    assert.equal(after.length, 3);
    assert.equal(JSON.parse(String(after[2]!.body)).type, "status");
    assert.equal(after[2]!.status, "delivered");
    assert.ok(!data.rows.some(row => row.id === after[2]!.id));
    assert.deepEqual(receipts, [after[2]!.id]);
    receipts.length = 0;
  } finally { resumed.close(); }

  // Roll back the data and binaries together. Never open a migrated file on the old runtime.
  assert.equal(fingerprint(), originalHash);
  snapshot(backup, rollback);
  const restored = open(legacy, rollback, credentialsKey, clock, record);
  try {
    schema(restored, false);
    await checkData(restored, data);
    assert.deepEqual(outbox(restored), data.rows);
    await restored.chat.pump();
    assert.deepEqual(outbox(restored).map(row => row.status), ["delivered", "unknown"]);
    assert.deepEqual(receipts, []);
  } finally { restored.close(); }
  assert.equal(fingerprint(), originalHash);
  t.diagnostic("Offline upgrade and rollback from " + previous);
});
