import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http, { type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  buildA2AAgentCard,
  normalizeA2APushNotificationConfig,
  normalizeA2ASendMessageRequest,
  validateA2AOutboundResponse,
} from "../src/a2a.js";
import {
  discoverA2ARemote,
  sendA2APush,
  invokeA2ARemote,
  outboundAuthorization,
  validateA2AOutboundTarget,
  type A2AOutboundPolicy,
} from "../src/a2a-transport.js";
import { loadConfig } from "../src/config.js";
import { encryptCredential } from "../src/credentials.js";
import { AgatStore } from "../src/database.js";
import { setProjectPolicy, TransferPolicyError } from "../src/project-transfer-policy.js";
import { runServerModel } from "../src/model-executor.js";
import { createCoordinatorServer } from "../src/server.js";
import type { A2ARemoteConnection } from "../src/types.js";

const stores: AgatStore[] = [];
const artifactDirs: string[] = [];
const servers: Server[] = [];
const { privateKey: oidcPrivateKey, publicKey: oidcPublicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const oidcPublicJwk = { ...oidcPublicKey.export({ format: "jwk" }), kid: "a2a-rbac-key", use: "sig", alg: "RS256" };

function oidcToken(issuer: string, role: "admin" | "designer"): string {
  const now = Math.floor(Date.now() / 1_000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "a2a-rbac-key" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: issuer,
    sub: `${role}-subject`,
    preferred_username: `${role}-user`,
    exp: now + 300,
    nbf: now - 5,
    aud: ["agat-web"],
    azp: "agat-web",
    realm_access: { roles: [role] },
    resource_access: {},
    agat_projects: ["default"],
  })).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  signer.end();
  return `${header}.${payload}.${signer.sign(oidcPrivateKey).toString("base64url")}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  while (stores.length) stores.pop()?.close();
  while (artifactDirs.length) fs.rmSync(artifactDirs.pop()!, { recursive: true, force: true });
});

function createStore(modelEndpoints: string[] = []): AgatStore {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-a2a-interop-"));
  artifactDirs.push(artifactsDir);
  const store = new AgatStore(":memory:", {
    seedDemo: false,
    artifactsDir,
    credentialsKey: "a2a-interop-test-key",
    modelEndpoints,
    modelA2APolicy: loopbackPolicy,
  });
  stores.push(store);
  return store;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      resolve(address.port);
    });
  });
}

const loopbackPolicy: A2AOutboundPolicy = {
  allowLoopback: true,
  timeoutMs: 2_000,
  maxResponseBytes: 1_048_576,
};

describe("A2A 1.4 interoperability", () => {
  async function draftBetweenStores(maxResponseBytes = loopbackPolicy.maxResponseBytes) {
    const peer = createStore();
    const { endpoint, accessToken } = peer.createA2AEndpoint({
      agentId: "collector", inputModes: ["text/plain"], outputModes: ["text/plain"],
      approvalRequired: false, maxInputCharacters: 100_000,
    });
    const listener = http.createServer();
    servers.push(listener);
    const port = await listen(listener);
    const origin = "http://127.0.0.1:" + port;
    const receiver = createCoordinatorServer({
      ...loadConfig(), host: "127.0.0.1", port, serveWeb: false, adminToken: "",
      authMode: "legacy", deploymentProfile: "single-user", oidcEnabled: false, mcpEnabled: false,
      a2aEnabled: true, a2aPublicBaseUrl: origin, a2aOutboundEnabled: false,
      temporalEnabled: false, localWorkerLauncherEnabled: false,
    }, peer);
    servers.push(receiver);
    const polls: string[] = [];
    listener.on("request", (request, response) => {
      if (request.method === "GET" && request.url?.includes("/tasks/")) polls.push(request.url);
      receiver.emit("request", request, response);
    });
    const card = await discoverA2ARemote(origin + "/a2a/v1/endpoints/" + (endpoint as {id:string}).id +
      "/agent-card.json", undefined, loopbackPolicy);
    const caller = createStore([card.interfaceUrl]);
    const remote = caller.createA2ARemote({
      agentCardUrl: card.agentCardUrl, auth: {mode:"bearer", bearerToken: accessToken}, maxResponseBytes,
    }, card);
    caller.modelConnections.limits("default", { budgetMicros: 5000, runMicros: 100 }, "owner");
    const connection = caller.modelConnections.create("default", {
      provider: "a2a", name: "Peer", model: String(remote.id), endpoint: card.interfaceUrl,
      upstream: String(remote.cardSha256), priceMicros: 50, budgetMicros: 5000,
    }, "owner");
    const writer = caller.createAgent({name:"Writer", model:connection.reference, role:"Editor", systemPrompt:"Draft"});
    const run = caller.createRun({name:"Draft", input:"я".repeat(99_000), approvalRequired:false,
      agentIds:[String(writer.id)], publicModelContext:[connection.reference + ":1"]});
    const worker = peer.registerNode({enrollmentToken:"", name:"Peer", platform:"test", models:["test-model"]});
    return {peer, caller, run, worker, polls};
  }

  it("confirms draft cancellation between Agat stores without returning the input history", async () => {
    const {caller, peer, run} = await draftBetweenStores(65_536);
    const shutdown = new AbortController();
    const pending = runServerModel(caller, shutdown.signal);
    try {
      let task = caller.listRecentA2AOutboundTasks()[0];
      for (let i = 0; !task?.remoteTaskId && i < 200; i++) {
        await delay(10);
        task = caller.listRecentA2AOutboundTasks()[0];
      }
      assert.ok(task?.remoteTaskId, "draft has no task ID");
      const dashboard = createCoordinatorServer({
        ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, adminToken: "",
        authMode: "legacy", deploymentProfile: "single-user", oidcEnabled: false, mcpEnabled: false,
        a2aEnabled: true, a2aOutboundEnabled: true, a2aAllowLoopbackOutbound: true, temporalEnabled: false,
      }, caller);
      servers.push(dashboard);
      const url = "http://127.0.0.1:" + await listen(dashboard) + "/api/v1/a2a/remotes/" + task.remoteId +
        "/outbound-tasks/" + task.id;
      setProjectPolicy(caller,"default","agent","admin",{enabled:false,revision:0});
      const cancellation = await fetch(url + ":cancel", {method: "POST"});
      const body = await cancellation.text();
      assert.equal(cancellation.status, 200, body.slice(0, 160));
      assert.equal(JSON.parse(body).outboundTask.state, "TASK_STATE_CANCELED");
      assert.doesNotMatch(body, /"history"|яяяя/);
      assert.equal((await pending)?.reason, "lease.failed");
      const duplicate = await fetch(url + ":cancel", {method: "POST"});
      assert.equal(duplicate.status, 200);
      assert.doesNotMatch(await duplicate.text(), /"history"|яяяя/);
      const confirmed = await fetch(url);
      assert.equal(confirmed.status, 200);
      assert.equal((await confirmed.json() as {response: {status: {state: string}}}).response.status.state, "TASK_STATE_CANCELED");
      assert.equal(peer.db.prepare("SELECT count(*) AS n FROM runs WHERE status = 'cancelled'").get()?.n, 1);
      assert.equal(caller.getRun(run.id)?.status, "failed");
      assert.equal(caller.modelConnections.summary("default").spentMicros, 50);
      assert.equal(caller.listRecentA2AOutboundTasks().length, 1);
      setProjectPolicy(caller,"default","model","admin",{enabled:false,revision:0});
      assert.equal((await fetch(url)).status,403);
      assert.equal((await fetch(url + ":cancel",{method:"POST"})).status,403);
    } finally {
      shutdown.abort();
      await pending;
    }
  });

  it("delivers one complete paid draft between Agat stores without echoing large history", async () => {
    const {caller, peer, worker, run, polls} = await draftBetweenStores();
    const shutdown = new AbortController();
    const pending = runServerModel(caller, shutdown.signal);
    try {
      let lease = peer.leaseNext(worker.id);
      for (let i = 0; !lease && i < 200; i++) {
        await delay(10);
        lease = peer.leaseNext(worker.id);
      }
      assert.ok(lease, "peer did not receive the draft");
      assert.ok(lease.run.input.includes("я".repeat(99_000)));
      const text = "Финал🙂".padEnd(900_000, "x");
      peer.completeLease(worker.id, lease.leaseId, text);
      assert.equal((await pending)?.reason, "lease.completed");
      assert.ok(polls.length && polls.every(url => url.endsWith("?historyLength=0")));
      assert.ok(caller.db.prepare("SELECT output FROM stages WHERE run_id = ?").get(run.id)?.output === text);
      const tasks = caller.listRecentA2AOutboundTasks();
      assert.equal(tasks.length, 1);
      const [task] = tasks;
      const calls = caller.modelConnections.summary("default").calls;
      assert.equal(calls.length, 1);
      const [call] = calls;
      assert.ok(task && call);
      assert.equal(call.details.requestId, task.id);
      assert.equal(call.status, "settled");
    } finally {
      shutdown.abort();
      await pending;
    }
  });

  it("persists bounded inline files and publishes binary worker artifacts without URL dereference", () => {
    const store = createStore();
    const created = store.createA2AEndpoint({
      agentId: "collector",
      inputModes: ["text/plain", "image/png"],
      outputModes: ["text/plain", "image/png"],
      fileArtifactsEnabled: true,
      maxFileBytes: 64_000,
      maxFiles: 2,
    }, "default", "tester");
    const endpointId = String((created.endpoint as { id: string }).id);
    const endpoint = store.getA2AEndpointConnection(endpointId, "default");
    assert.ok(endpoint);
    const inputBytes = Buffer.from([1, 2, 3, 4]);
    const normalized = normalizeA2ASendMessageRequest({
      message: {
        messageId: "file-message",
        contextId: "file-context",
        role: "ROLE_USER",
        parts: [
          { text: "Сохрани вложение", mediaType: "text/plain" },
          { raw: inputBytes.toString("base64"), filename: "input.png", mediaType: "image/png" },
        ],
      },
      configuration: { acceptedOutputModes: ["text/plain", "image/png"], returnImmediately: true },
    }, endpoint);
    assert.equal(normalized.files.length, 1);
    assert.equal(normalized.files[0]?.sha256.length, 64);

    const task = store.createA2ATask(endpoint, normalized, null) as { id: string };
    const mapping = store.db.prepare("SELECT run_id FROM a2a_tasks WHERE id = ?").get(task.id) as { run_id: string };
    assert.equal(store.listRunArtifacts(mapping.run_id).some((artifact) => artifact.kind === "a2a_input"), true);

    const nodeId = store.registerNode({
      enrollmentToken: "unused",
      name: "file-worker",
      platform: "test",
      models: ["test-model"],
    }).id;
    const lease = store.leaseNext(nodeId);
    assert.ok(lease);
    const outputBytes = Buffer.from([137, 80, 78, 71]);
    store.completeLease(nodeId, lease.leaseId, "Файл готов", [{
      name: "output.png",
      mediaType: "image/png",
      encoding: "base64",
      content: outputBytes.toString("base64"),
    }]);

    const completed = store.getA2ATask(endpoint.id, task.id, 1, true) as {
      artifacts: Array<{ parts: Array<{ raw?: string; mediaType: string }>; metadata?: { sha256: string; bytes: number } }>;
    };
    const binary = completed.artifacts.find((artifact) => artifact.parts[0]?.mediaType === "image/png");
    assert.equal(binary?.parts[0]?.raw, outputBytes.toString("base64"));
    assert.equal(binary?.metadata?.sha256, createHash("sha256").update(outputBytes).digest("hex"));
    assert.equal(binary?.metadata?.bytes, outputBytes.length);
  });

  it("retries a callback with its original context and supports normalized non-ASCII callback URLs", () => {
    const store = createStore();
    const created = store.createA2AEndpoint({agentId:"collector", pushNotificationsEnabled:true});
    const endpoint = store.getA2AEndpointConnection(String(created.endpoint.id), "default")!;
    const url = "https://example.test/" + "я".repeat(400);
    const push = {id:"canonical", url, token:"ab"};
    const request = () => normalizeA2ASendMessageRequest({
      message:{messageId:"same", role:"ROLE_USER", parts:[{text:"Private input"}]},
      configuration:{returnImmediately:true, taskPushNotificationConfig:push},
    }, endpoint);
    const submit = (contextId:string) => {
      const normalized = request();
      assert.ok(normalized.hashWithStoredContext);
      return store.createA2ATask(endpoint, {...normalized, contextId, message:{...normalized.message, contextId},
        requestSha256:normalized.hashWithStoredContext(contextId)}, null, 0);
    };
    const first = submit("10000000-1000-4000-8000-0000000001ab");
    const second = submit("10000000-1000-4000-8000-0000000000ab");
    assert.equal(second.id, first.id);
    assert.equal(second.contextId, first.contextId);
    const [delivery] = store.claimA2APushDeliveries();
    assert.ok(delivery);
    assert.equal(delivery.url, new URL(url).href);
    assert.ok(delivery.url.length > 2048);
    assert.throws(() => normalizeA2APushNotificationConfig({...push, url:delivery.url}), /2048/);
  });

  it("checks the caller's context before attaching a callback, while retaining ordinary A2A tasks", () => {
    const store = createStore();
    const created = store.createA2AEndpoint({agentId:"collector", pushNotificationsEnabled:true});
    const endpoint = store.getA2AEndpointConnection(String(created.endpoint.id), "default")!;
    const push = {id:"status", url:"https://callback.invalid/status", token:"route-marker",
      authentication:{scheme:"Bearer", credentials:"opaque-key"}};
    const input = (contextId:string, inline:boolean) => normalizeA2ASendMessageRequest({
      message:{messageId:"test", role:"ROLE_USER", contextId, parts:[{text:"Working copy"}]},
      configuration:{returnImmediately:true, ...(inline ? {taskPushNotificationConfig:push} : {})},
    }, endpoint);
    for (const value of ["user@example.test", "prefix-opaque-key", "case-route-marker", "patient record", "диа\u200bгноз", "Составь отзыв", "строка\nсообщения"]) {
      assert.throws(() => store.createA2ATask(endpoint, input(value, true), null, 0), /нейтральный идентификатор/);
    }
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 0);
    const task = store.createA2ATask(endpoint, input("user@example.test", false), null);
    assert.throws(() => store.createA2APushConfig(endpoint.id, String(task.id), normalizeA2APushNotificationConfig(push)),
      /нейтральный идентификатор/);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM a2a_push_configs").get()?.n, 0);
    assert.deepEqual(store.claimA2APushDeliveries(), []);
  });

  it("binds the exact A2A status body, recipient and authorization to the claimed task", async () => {
    const store = createStore();
    const received: string[] = [];
    const receiver = http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      received.push(body);
      response.writeHead(204).end();
    });
    servers.push(receiver);
    const url = "http://127.0.0.1:" + await listen(receiver) + "/notify";
    const created = store.createA2AEndpoint({agentId:"collector", pushNotificationsEnabled:true});
    const endpoint = store.getA2AEndpointConnection(String(created.endpoint.id), "default")!;
    const request = normalizeA2ASendMessageRequest({
      message:{messageId:"notify", role:"ROLE_USER", contextId:"public-id", parts:[{text:"Not part of callback"}]},
      configuration:{returnImmediately:true},
    }, endpoint);
    const taskId = String(store.createA2ATask(endpoint, request, null).id);
    const saved = store.createA2APushConfig(endpoint.id, taskId, normalizeA2APushNotificationConfig({
      id:"one", url, authentication:{scheme:"Bearer", credentials:"short"},
    }));
    assert.doesNotMatch(JSON.stringify(saved), /short/);
    assert.equal(store.db.prepare("SELECT auth_suffix FROM a2a_push_configs WHERE id='one'").get()?.auth_suffix, "");
    const [claim] = store.claimA2APushDeliveries();
    assert.ok(claim);
    const {authorization, payload} = claim;
    assert.equal(authorization, "Bearer short");
    assert.doesNotMatch(JSON.stringify(payload), /Not part of callback|short/);
    await assert.rejects(sendA2APush(url + "/other", authorization, payload, loopbackPolicy, claim), /подтвердить/);
    await assert.rejects(sendA2APush(url, null, payload, loopbackPolicy, claim), /подтвердить/);
    await assert.rejects(sendA2APush(url, authorization, {...payload, result:"unexpected"}, loopbackPolicy, claim), /подтвердить/);
    assert.deepEqual(received, []);
    await sendA2APush(url, authorization, payload, loopbackPolicy, claim);
    assert.deepEqual(received, [JSON.stringify(payload)]);
    store.completeA2APushDelivery(claim, null);
    assert.throws(claim.check, /изменилась/);
  });

  it("fails closed on changed A2A status content while delivering an independent subscriber's notice", () => {
    const store = createStore();
    const created = store.createA2AEndpoint({agentId:"collector", pushNotificationsEnabled:true});
    const endpoint = store.getA2AEndpointConnection(String(created.endpoint.id), "default")!;
    const request = normalizeA2ASendMessageRequest({
      message:{messageId:"check", role:"ROLE_USER", contextId:"public", parts:[{text:"Input"}]},
      configuration:{returnImmediately:true},
    }, endpoint);
    const taskId = String(store.createA2ATask(endpoint, request, null).id);
    for (const id of ["changed", "other", "valid"]) {
      store.createA2APushConfig(endpoint.id, taskId, normalizeA2APushNotificationConfig({id, url:"https://callback.invalid/" + id}));
    }
    const claims = store.claimA2APushDeliveries();
    assert.equal(claims.length, 3);
    for (const claim of claims) {
      store.completeA2APushDelivery(claim, "temporary");
      if (claim.url.endsWith("/valid")) continue;
      const status = claim.payload.statusUpdate as Record<string, unknown>;
      const payload = {statusUpdate:{...status, ...(claim.url.endsWith("/changed") ? {artifact:"private-result"} : {taskId:"other"})}};
      const blob = encryptCredential({payload:JSON.stringify(payload)}, "a2a-interop-test-key");
      store.db.prepare("UPDATE a2a_push_deliveries SET payload_blob=? WHERE id=?").run(blob, claim.deliveryId);
    }
    store.db.exec("UPDATE a2a_push_deliveries SET next_attempt_at='2000-01-01T00:00:00.000Z'");
    const batch = store.claimA2APushDeliveries();
    assert.deepEqual(batch.map(item => item.url), ["https://callback.invalid/valid"]);
    const errors = store.db.prepare("SELECT last_error FROM a2a_push_deliveries WHERE attempts=2").all();
    assert.equal(errors.length, 2);
    assert.doesNotMatch(JSON.stringify(errors), /private-result/);
  });

  it("revokes claimed and queued push deliveries, including a change after DNS, without reviving old callbacks", async () => {
    const store = createStore();
    let sends = 0;
    const receiver = http.createServer((req,res) => { sends++; req.resume(); res.writeHead(204).end(); });
    servers.push(receiver);
    const url = "http://127.0.0.1:" + await listen(receiver) + "/receiver";
    const created = store.createA2AEndpoint({agentId:"collector",pushNotificationsEnabled:true});
    const endpoint = store.getA2AEndpointConnection(String(created.endpoint.id),"default")!;
    const message = normalizeA2ASendMessageRequest({
      message:{messageId:"with-notice",role:"ROLE_USER",parts:[{text:"Status only"}]},
      configuration:{returnImmediately:true,taskPushNotificationConfig:{id:"first",url}},
    },endpoint);
    const submit = (revision: number) => String(store.createA2ATask(endpoint,message,null,revision).id);
    const count = (table: string) => store.db.prepare("SELECT COUNT(*) AS n FROM " + table).get()?.n;
    store.db.exec("CREATE TRIGGER refuse_notice BEFORE INSERT ON events WHEN NEW.type='a2a.push.configured' BEGIN SELECT RAISE(ABORT,'no event'); END;");
    const runs = count("runs");
    assert.throws(()=>submit(0),/no event/);
    assert.deepEqual([count("runs"),count("a2a_tasks"),count("a2a_push_configs")],[runs,0,0]);
    store.db.exec("DROP TRIGGER refuse_notice");
    const task = submit(0);
    const add = (id:string, destination=url) => store.createA2APushConfig(endpoint.id,task,
      normalizeA2APushNotificationConfig({id,url:destination}));
    add("first");
    assert.throws(()=>add("first",url+"/other"),/идентификатор/);
    add("second");
    const [claimed] = store.claimA2APushDeliveries(1);
    assert.ok(claimed);
    assert.equal(count("a2a_push_deliveries"),2);
    const change = (enabled:boolean,revision:number) => setProjectPolicy(store,"default","push","owner",{enabled,revision});
    let checks = 0;
    await assert.rejects(sendA2APush(claimed.url,claimed.authorization,claimed.payload,loopbackPolicy,{
      verify: claimed.verify,
      check: () => { checks++; claimed.check(); },
      dispatch: send => { checks++; change(false,0); claimed.dispatch(send); },
    }),/запрещены/);
    assert.equal(checks,2);
    assert.equal(sends,0);
    assert.throws(()=>add("third"),/запрещены/);
    assert.throws(()=>submit(0),/запрещены/);
    assert.deepEqual(store.claimA2APushDeliveries(),[]);
    change(true,1);
    assert.throws(claimed.check,/изменилось/);
    assert.throws(()=>submit(0),/изменилось/);
    store.completeA2APushDelivery(claimed,"not sent");
    store.db.exec("UPDATE a2a_push_deliveries SET next_attempt_at='2000-01-01T00:00:00.000Z'");
    assert.equal(submit(2),task);
    assert.throws(()=>add("first"),/идентификатор/);
    assert.deepEqual(store.claimA2APushDeliveries(),[]);
    add("third");
    const [fresh] = store.claimA2APushDeliveries(1);
    assert.ok(fresh);
    await sendA2APush(fresh.url,fresh.authorization,fresh.payload,loopbackPolicy,fresh);
    assert.equal(sends,1);
    store.completeA2APushDelivery(fresh,null);
    assert.throws(fresh.check,/изменилась/);
    assert.equal(store.deleteA2APushConfig(endpoint.id,task,"first"),true);
    assert.equal(submit(2),task);
    assert.equal(store.getA2APushConfig(endpoint.id,task,"first"),null);
    add("damaged");
    add("healthy");
    store.db.exec("UPDATE a2a_push_configs SET callback_blob='broken' WHERE id='damaged'");
    const batch = store.claimA2APushDeliveries();
    assert.equal(batch.length,1);
    assert.equal(store.db.prepare("SELECT attempts FROM a2a_push_deliveries WHERE config_id='damaged'").get()?.attempts,1);
    store.deleteA2APushConfig(endpoint.id,task,"healthy");
    assert.throws(batch[0]!.check,/изменилась/);
  });

  it("advertises effective push support and keeps ordinary tasks and subscription cleanup available", async () => {
    const store = createStore();
    const created = store.createA2AEndpoint({agentId:"collector",streamingEnabled:true,pushNotificationsEnabled:true});
    const server = createCoordinatorServer({...loadConfig(),serveWeb:false,mcpEnabled:false,
      a2aEnabled:true,a2aOutboundEnabled:true,a2aAllowLoopbackOutbound:true,a2aPublicBaseUrl:"https://example.test"},store);
    servers.push(server);
    const base = "http://127.0.0.1:" + await listen(server) + "/a2a/v1/endpoints/" + created.endpoint.id;
    const headers = {"a2a-version":"1.0","content-type":"application/a2a+json",authorization:"Bearer "+created.accessToken};
    const post = (path:string,body:unknown) => fetch(base+path,{headers,method:"POST",body:JSON.stringify(body)});
    const card = async (allowed:boolean) => {
      const reply = await fetch(base+"/agent-card.json");
      assert.equal(reply.headers.get("cache-control"),"no-store");
      assert.equal((await reply.json() as {capabilities:{pushNotifications:boolean}}).capabilities.pushNotifications,allowed);
    };
    const push = {id:"status",url:"http://127.0.0.1:1/notify"};
    const send = (operation:string,id:string,notify=true) => post("/message:"+operation,{
      message:{messageId:id,role:"ROLE_USER",parts:[{text:"Notify"}]},
      configuration:{returnImmediately:true,...(notify && {taskPushNotificationConfig:push})},
    });
    await card(true);
    const first = await send("send","original");
    assert.equal(first.status,200);
    const task = (await first.json() as {task:{id:string}}).task;
    const retry = async () => {
      const response = await send("send","original");
      assert.equal(response.status,200);
      assert.equal((await response.json() as {task:{id:string}}).task.id,task.id);
    };
    await retry();
    for (const change of [{contextId:"different"},{parts:[{text:"Changed"}]}]) {
      const conflict = await post("/message:send",{
        message:{messageId:"original",role:"ROLE_USER",parts:[{text:"Notify"}],...change},
        configuration:{returnImmediately:true,taskPushNotificationConfig:push},
      });
      assert.equal(conflict.status,409);
      assert.match(await conflict.text(),/MESSAGE_ID_CONFLICT/);
    }
    const configs = "/tasks/"+task.id+"/pushNotificationConfigs";
    setProjectPolicy(store,"default","push","admin",{enabled:false,revision:0});
    await card(false);
    for (const response of [await send("send","denied"),await send("stream","denied-stream"),
      await post(configs,{...push,id:"other",taskId:task.id})]) {
      assert.equal(response.status,400);
      assert.match(await response.text(),/PUSH_NOTIFICATION_NOT_SUPPORTED/);
    }
    assert.equal(store.listRecentA2ATasks().length,1);
    assert.equal((await send("send","plain",false)).status,200);
    const original = store.createA2ATask;
    store.createA2ATask = () => { throw new TransferPolicyError("model",403,"Запрещено моделью"); };
    try {
      const response = await send("send","restricted",false);
      assert.equal(response.status,400);
      assert.doesNotMatch(await response.text(),/PUSH_NOTIFICATION_NOT_SUPPORTED/);
    } finally { store.createA2ATask = original; }
    assert.equal((await fetch(base+configs+"/status",{headers})).status,200);
    assert.equal((await fetch(base+configs+"/status",{headers,method:"DELETE"})).status,200);
    setProjectPolicy(store,"default","push","admin",{enabled:true,revision:1});
    await card(true);
    await retry();
    assert.equal(store.getA2APushConfig(String(created.endpoint.id),task.id,push.id),null);
    assert.deepEqual(store.claimA2APushDeliveries(),[]);
  });

  it("keeps push credentials encrypted and advances a durable retry outbox by task state", () => {
    const store = createStore();
    const created = store.createA2AEndpoint({
      agentId: "collector",
      pushNotificationsEnabled: true,
    }, "default", "tester");
    const endpoint = store.getA2AEndpointConnection(String((created.endpoint as { id: string }).id), "default");
    assert.ok(endpoint);
    const normalized = normalizeA2ASendMessageRequest({
      message: {
        messageId: "push-message",
        role: "ROLE_USER",
        parts: [{ text: "Долгая задача", mediaType: "text/plain" }],
      },
      configuration: { returnImmediately: true },
    }, endpoint);
    const task = store.createA2ATask(endpoint, normalized, null) as { id: string };
    const config = normalizeA2APushNotificationConfig({
      id: "push-config-1",
      url: "http://127.0.0.1:9999/callback",
      token: "routing-token",
      authentication: { scheme: "Bearer", credentials: "push-super-secret" },
    });
    const stored = store.createA2APushConfig(endpoint.id, task.id, config) as {
      authentication: { scheme: string; credentialsSuffix: string };
    };
    assert.deepEqual(stored.authentication, { scheme: "Bearer", credentialsSuffix: "secret" });
    const raw = store.db.prepare("SELECT callback_blob FROM a2a_push_configs WHERE id = ?").get(config.id) as { callback_blob: string };
    assert.equal(raw.callback_blob.includes("push-super-secret"), false);

    const submitted = store.claimA2APushDeliveries();
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.authorization, "Bearer push-super-secret");
    assert.equal((submitted[0]?.payload.statusUpdate as { status: { state: string } }).status.state, "TASK_STATE_SUBMITTED");
    store.completeA2APushDelivery(submitted[0]!, null);

    const nodeId = store.registerNode({
      enrollmentToken: "unused",
      name: "push-worker",
      platform: "test",
      models: ["test-model"],
    }).id;
    const lease = store.leaseNext(nodeId);
    assert.ok(lease);
    store.updateA2AEndpoint(endpoint.id, { pushNotificationsEnabled: false }, "default", "tester");
    assert.equal(store.claimA2APushDeliveries().length, 0);
    store.updateA2AEndpoint(endpoint.id, { pushNotificationsEnabled: true }, "default", "tester");
    const working = store.claimA2APushDeliveries();
    assert.equal((working[0]?.payload.statusUpdate as { status: { state: string } }).status.state, "TASK_STATE_WORKING");
    store.completeA2APushDelivery(working[0]!, "temporary failure");
    assert.equal(store.claimA2APushDeliveries().length, 0);
    store.completeLease(nodeId, lease.leaseId, "Готово");
    const completed = store.claimA2APushDeliveries();
    assert.equal((completed[0]?.payload.statusUpdate as { status: { state: string } }).status.state, "TASK_STATE_COMPLETED");
  });

  it("stores outbound peer secrets project-scoped and mirrors only redacted task metadata", () => {
    const store = createStore();
    const registered = store.createA2ARemote({
      agentCardUrl: "https://peer.example/agent-card.json",
      auth: { mode: "bearer", bearerToken: "peer-secret-token" },
    }, {
      name: "Peer",
      description: "External peer",
      agentCardUrl: "https://peer.example/agent-card.json",
      interfaceUrl: "https://peer.example/a2a",
      protocolVersion: "1.0",
      tenant: null,
      skillId: "research",
      skillName: "Research",
      inputModes: ["text/plain"],
      outputModes: ["text/plain"],
      capabilities: { streaming: true, pushNotifications: false },
      cardSha256: "a".repeat(64),
    }, "default", "tester");
    const remote = store.getA2ARemoteConnection(String(registered.id), "default");
    assert.ok(remote);
    assert.equal(JSON.stringify(store.getA2ASnapshot("default")).includes("peer-secret-token"), false);
    assert.equal(store.getA2ARemoteAuth(remote.id, "default")?.bearerToken, "peer-secret-token");
    const response = {
      task: {
        id: "remote-task-1",
        contextId: "remote-context",
        status: { state: "TASK_STATE_SUBMITTED", timestamp: new Date().toISOString() },
      },
    };
    validateA2AOutboundResponse(response, remote);
    const mirrored = store.recordA2AOutboundTask(remote, {
      message: { messageId: "outbound-message", role: "ROLE_USER", parts: [{ text: "hello" }] },
    }, response, { subject: "user-1", display: "tester" }, false);
    assert.equal(mirrored.remoteTaskId, "remote-task-1");
    assert.equal(JSON.stringify(mirrored).includes("hello"), false);
  });


  it("records a definite local refusal when the project revokes a direct send during commit", async () => {
    const store = createStore();
    let requests = 0;
    const peer = http.createServer((req,res) => {
      requests++;
      req.resume();
      res.writeHead(500).end();
    });
    servers.push(peer);
    const origin = "http://127.0.0.1:" + await listen(peer);
    const card = {
      name:"Peer", description:"Fixture", agentCardUrl:origin+"/card", interfaceUrl:origin+"/agent",
      protocolVersion:"1.0", tenant:null, skillName:"Check", skillId:"review", inputModes:["text/plain"],
      outputModes:["text/plain"], capabilities:{streaming:false,pushNotifications:false}, cardSha256:"a".repeat(64),
    };
    const input = {agentCardUrl:card.agentCardUrl,auth:{mode:"none" as const}};
    const id = String(store.createA2ARemote(input,card).id);
    const coordinator = createCoordinatorServer({...loadConfig(), host:"127.0.0.1", port:0, adminToken:"",
      authMode:"legacy", oidcEnabled:false, temporalEnabled:false, serveWeb:false, mcpEnabled:false,
      a2aEnabled:true, a2aOutboundEnabled:true, a2aAllowLoopbackOutbound:true, a2aOutboundTimeoutSeconds:2},store);
    servers.push(coordinator);
    const url = "http://127.0.0.1:" + await listen(coordinator) + "/api/v1/a2a/remotes/" + id;
    const permission = (enabled:boolean,revision:number) =>
      setProjectPolicy(store,"default","agent","admin",{enabled,revision});
    const reserve = store.reserveDirectA2A.bind(store);
    store.reserveDirectA2A = (...args) => {
      const local = reserve(...args);
      permission(false,0);
      return local;
    };
    const messageId = "84095fb4-f18f-4a3b-88f8-7b5c1ec92fcb";
    const response = await fetch(url+"/message:send", {method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify({message:{messageId,role:"ROLE_USER",parts:[{text:"example"}]}})});
    assert.equal(response.status,403);
    assert.equal((await response.json() as {code:string}).code,"AGENT_TRANSFER_POLICY");
    const receipt = await fetch(url+"/outbound-messages/"+messageId);
    assert.equal(receipt.status,200);
    assert.equal((await receipt.json() as {state:string}).state,"AGAT_NOT_SENT");
    assert.equal(store.listEvents(0,1000).filter(e=>e.type==="a2a.outbound.blocked").length,1);
    permission(true,1);
    const remote = store.getA2ARemoteConnection(id)!;
    const root = url.slice(0,url.indexOf("/remotes/"));
    const view = await fetch(root);
    assert.equal(view.headers.get("cache-control"),"no-store");
    assert.deepEqual((await view.json() as {directAccess:unknown}).directAccess,{enabled:true,revision:2,projectId:"default"});
    for (const expectedPolicyRevision of [0,null,"2",2.5]) {
      for (const [endpoint,payload] of [[root+"/remotes",input],[url+"/message:send",{
        message:{messageId:"second",role:"ROLE_USER",parts:[{text:"example"}]},
      }]] as const) {
        const result = await fetch(endpoint,{method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({...payload,expectedPolicyRevision})});
        assert.equal(result.status,409);
        assert.equal((await result.json() as {code:string}).code,"AGENT_TRANSFER_POLICY");
      }
    }
    assert.equal(store.listRecentA2AOutboundTasks().length,1);
    assert.throws(()=>store.checkA2ATransfer(remote,"agent",0),/изменилось/);
    assert.throws(()=>store.createA2ARemote(input,card,"default","owner",0),/изменилось/);
    assert.throws(()=>store.updateA2ARemote(id,{auth:{mode:"oauth2_token_exchange",
      tokenUrl:origin+"/oauth",clientId:"fixture",clientSecret:"fixture",audience:"peer",scopes:["read"]}},
      "default","owner",0),/изменилось/);
    assert.equal(store.listA2ARemotes("default").length,1);
    assert.equal(store.getA2ARemoteConnection(id)?.updatedAt,remote.updatedAt);
    store.reserveDirectA2A = reserve;
    // The peer changes after the durable receipt and before HTTP handoff.
    const handoff=store.withA2AHttp.bind(store);
    let attempts=0;
    store.withA2AHttp=(...args)=>{
      attempts++;
      store.updateA2ARemote(id,{name:"New registration"});
      handoff(...args);
    };
    const secondId="d46f02e3-b1f2-4c5d-85be-94b308f5d9d6";
    const second=await fetch(url+"/message:send",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({expectedPolicyRevision:2,expectedUpdatedAt:remote.updatedAt,
        message:{messageId:secondId,role:"ROLE_USER",parts:[{text:"example"}]}})});
    assert.equal(second.status,409);
    assert.equal((await second.json() as {code:string}).code,"A2A_REGISTRATION_CHANGED");
    const result=await fetch(url+"/outbound-messages/"+secondId);
    const blocked=await result.json() as {id:string;state:string};
    assert.equal(blocked.state,"AGAT_NOT_SENT");
    assert.ok(blocked.id);
    const duplicate=await fetch(url+"/message:send",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({expectedPolicyRevision:2,expectedUpdatedAt:store.getA2ARemoteConnection(id)!.updatedAt,
        message:{messageId:secondId,role:"ROLE_USER",parts:[{text:"example"}]}})});
    assert.equal(duplicate.status,409);
    assert.equal((await duplicate.json() as {outboundTaskId:string}).outboundTaskId,blocked.id);
    assert.equal(store.listRecentA2AOutboundTasks().length,2);
    assert.equal(attempts,1);
    assert.equal(requests,0);
  });

  it("reviews the exact direct A2A payload locally and checks it again before handoff",async ()=>{
    const store=createStore();
    const bodies:Buffer[]=[];
    const peer=http.createServer(async (req,res)=>{
      const chunks:Buffer[]=[];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw=Buffer.concat(chunks);
      bodies.push(raw);
      const {contextId}=JSON.parse(raw.toString("utf8")).message;
      res.writeHead(200,{"content-type":"application/a2a+json"});
      res.end(JSON.stringify({message:{messageId:"result",contextId,role:"ROLE_AGENT",parts:[{text:"ok"}]}}));
    });
    servers.push(peer);
    const origin="http://127.0.0.1:"+await listen(peer);
    const card={name:"Review",description:"Fixture",agentCardUrl:origin+"/card",interfaceUrl:origin+"/agent",
      protocolVersion:"1.0",tenant:"team",skillName:"Check",skillId:"check",
      inputModes:["text/plain","application/json","text/csv","image/png","application/ld+json","application/x-ndjson"],outputModes:["text/plain"],
      capabilities:{streaming:false,pushNotifications:false},cardSha256:"d".repeat(64)};
    const key="controlled-peer-value";
    const id=String(store.createA2ARemote({agentCardUrl:card.agentCardUrl,allowFileArtifacts:true,
      auth:{mode:"bearer",bearerToken:key}},card).id);
    const remote=store.getA2ARemoteConnection(id)!;
    const adminToken="70561eb0-609a-4dac-ab1b-89ce1c6ba2eb";
    const coordinator=createCoordinatorServer({...loadConfig(),host:"127.0.0.1",port:0,adminToken,
      authMode:"legacy",oidcEnabled:false,temporalEnabled:false,serveWeb:false,mcpEnabled:false,
      a2aEnabled:true,a2aOutboundEnabled:true,a2aAllowLoopbackOutbound:true,a2aOutboundTimeoutSeconds:2},store);
    servers.push(coordinator);
    const api="http://127.0.0.1:"+await listen(coordinator);
    const path="/api/v1/a2a/remotes/"+id+"/message:";
    const send=(data:unknown,action="send")=>fetch(api+path+action,{method:"POST",
      headers:{"content-type":"application/json","x-agat-admin-token":adminToken},body:typeof data==="string" ? data : JSON.stringify(data)});
    const digest=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
    const file=(data:string)=>({mediaType:"text/csv",filename:"draft.csv",raw:Buffer.from(data).toString("base64")});
    const message={messageId:"review-local",role:"ROLE_USER",parts:[
      {text:"Сверка сводки"},{data:{nested:["data-text",10]}},file("x,y")]};
    const data={expectedUpdatedAt:remote.updatedAt,expectedPolicyRevision:0,message,
      configuration:{acceptedOutputModes:["text/plain"],returnImmediately:true,historyLength:1},metadata:{note:"meta-text"}};
    const preview=await send(data,"review");
    assert.equal(preview.status,200);
    assert.equal(preview.headers.get("content-location"),path+"review");
    assert.equal(preview.headers.get("x-agat-project-id"),"default");
    assert.equal(preview.headers.get("cache-control"),"no-store");
    const raw=await preview.text();
    assert.doesNotMatch(raw,/Сверка сводки|data-text|meta-text|draft\.csv|controlled-peer|eCx5/);
    const summary=JSON.parse(raw);
    assert.equal(summary.projectId,"default");
    assert.equal(summary.remoteId,id);
    assert.equal(summary.interfaceUrl,card.interfaceUrl);
    assert.equal(summary.tenant,card.tenant);
    assert.equal(summary.skillId,card.skillId);
    assert.equal(summary.partCount,3);
    assert.equal(summary.dataPartCount,1);
    assert.equal(summary.hasMetadata,true);
    assert.deepEqual(summary.files,[{mediaType:"text/csv",bytes:3,sha256:digest("x,y"),inspection:"utf8"}]);
    assert.match(summary.reviewSha256,/^[a-f0-9]{64}$/);
    const request={...data,message:{...message,contextId:summary.contextId}};
    const submit=(payload:unknown)=>send({request:payload,reviewSha256:summary.reviewSha256});
    for (const payload of [
      {...request,message:{...request.message,parts:[{text:"replaced"},...message.parts.slice(1)]}},
      {...request,message:{...request.message,parts:[...message.parts.slice(0,2),file("x,z")]}},
      {...request,message:{...request.message,contextId:"different"}},
      {...request,configuration:{...data.configuration,historyLength:0}},
      {...request,metadata:{note:"new"}},
    ]) {
      const conflict=await submit(payload);
      assert.equal(conflict.status,409);
      assert.equal((await conflict.json() as {code:string}).code,"A2A_REVIEW_CHANGED");
    }
    for (const invalid of [{request},{reviewSha256:summary.reviewSha256}, {request,reviewSha256:summary.reviewSha256,message},
        {reviewSha256:"bad",request},'{"message":{},"message":{}}']) {
      assert.equal((await send(invalid)).status,400);
    }
    assert.equal((await send({message},"review")).status,400);
    for (const change of [
      {message:{...message,contextId:adminToken}},
      {message:{...message,parts:[{text:"внутренний"},{text:"план"}]}},
      {message:{...message,parts:[{...file(""),raw:"//4="}]}},
      {message:{...message,parts:[{...file('{"pass\\u0077ord":"example"}'),mediaType:"application/ld+json"}]}},
      {message:{...message,parts:[{...file('{"x":42}\n{"password":"example"}'),mediaType:"application/x-ndjson"}]}},
      {message:{...message,parts:[{...file('{"x":'),mediaType:"application/ld+json"}]}},
      {message:{...message,parts:[{text:"alice@"},{text:"example.org"}]}},
      {message:{...message,parts:[{data:{nested:[{password:"example"}]}}]}},
      {metadata:{nested:[{note:"внутренний план"}]}},
      {message:{...message,parts:[file("name,email\nA,alice@example.org")]}},
      {message:{...message,parts:[{text:"sample "+key}]}},
    ]) for (const action of ["review","send"]) {
      const denied=await send({...data,...change},action);
      const text=await denied.text();
      assert.equal(denied.status,403,text);
      assert.equal(JSON.parse(text).code,"A2A_DATA_POLICY");
      assert.doesNotMatch(text,/controlled-peer|password|alice|внутренний план/);
    }
    const binary={...file("sample"),mediaType:"image/png",filename:"image.png"};
    const opaque={...data,message:{...message,messageId:"image-review",parts:[binary]}};
    const unchecked=await send(opaque,"review");
    assert.equal(unchecked.status,200);
    const imageReview=await unchecked.json() as {files:Array<{inspection:string}>;contextId:string;reviewSha256:string};
    assert.equal(imageReview.files[0]?.inspection,"opaque");
    const required=await send(opaque);
    assert.equal(required.status,409);
    assert.equal((await required.json() as {code:string}).code,"A2A_FILE_REVIEW_REQUIRED");
    assert.equal(bodies.length,0);
    assert.equal(store.listRecentA2AOutboundTasks().length,0);
    const ok=await submit(request);
    assert.equal(ok.status,200,await ok.text());
    assert.equal(bodies.length,1);
    assert.equal(digest(bodies[0]!),summary.bodySha256);
    assert.equal(Buffer.byteLength(bodies[0]!),summary.byteLength);
    const sent=bodies[0]!.toString("utf8");
    assert.ok(sent.length<summary.byteLength);
    assert.equal(JSON.parse(sent).tenant,"team");
    assert.doesNotMatch(sent,/reviewSha256|expectedPolicyRevision|expectedUpdatedAt/);
    assert.equal(store.db.prepare("SELECT request_sha256 FROM a2a_outbound_tasks WHERE remote_id=?").get(id)?.request_sha256,summary.bodySha256);
    assert.equal((await submit(request)).status,409);
    const sendImage=(part:typeof binary)=>send({reviewSha256:imageReview.reviewSha256,
      request:{...opaque,message:{...opaque.message,contextId:imageReview.contextId,parts:[part]}}});
    assert.equal((await sendImage({...binary,raw:file("changed").raw})).status,409);
    assert.equal(bodies.length,1);
    assert.equal((await sendImage(binary)).status,200);
    assert.equal(JSON.parse(bodies[1]!.toString("utf8")).message.parts[0].raw,binary.raw);
    store.updateA2ARemote(id,{name:"Изменённый агент"});
    const changed=await submit({...request,expectedUpdatedAt:store.getA2ARemoteConnection(id)!.updatedAt});
    assert.equal(changed.status,409);
    assert.equal((await changed.json() as {code:string}).code,"A2A_REVIEW_CHANGED");
    setProjectPolicy(store,"default","agent","admin",{enabled:false,revision:0});
    assert.equal((await send(data,"review")).status,403);
    assert.equal((await submit(request)).status,403);
    assert.equal(bodies.length,2);
  });

  it("records direct sends before HTTP and never repeats a message after a lost or invalid response", async () => {
    const store = createStore();
    const observed: unknown[] = [];
    const peer = http.createServer(async (request, response) => {
      let data = "";
      for await (const chunk of request) data += chunk;
      const { messageId: id, contextId } = JSON.parse(data).message;
      const item = store.listRecentA2AOutboundTasks().find(t => t.clientMessageId === id);
      observed.push([id, item?.state, item?.remoteTaskId]);
      if (id === "lost") return response.destroy();
      response.writeHead(200, { "content-type": "application/a2a+json" });
      response.end(JSON.stringify(id === "invalid" ? { text: "private-raw-reply" } : {
        message: { messageId: "direct-result", contextId, role: "ROLE_AGENT", parts: [{ text: "private-answer" }] },
      }));
    });
    servers.push(peer);
    const origin = "http://127.0.0.1:" + await listen(peer);
    const remote = store.createA2ARemote({ agentCardUrl: origin + "/card", auth: { mode: "none" } }, {
      name: "Peer", description: "Fixture", agentCardUrl: origin + "/card", interfaceUrl: origin + "/a2a",
      protocolVersion: "1.0", tenant: null, skillName: "Review", skillId: "review", inputModes: ["text/plain"],
      outputModes: ["text/plain"], capabilities: { streaming: false, pushNotifications: false }, cardSha256: "a".repeat(64),
    });
    const live = store.getA2ARemoteConnection(String(remote.id))!;
    const coordinator = createCoordinatorServer({ ...loadConfig(), host:"127.0.0.1", port:0, adminToken:"",
      authMode:"legacy", oidcEnabled:false, temporalEnabled:false, serveWeb:false, mcpEnabled:false,
      a2aEnabled:true, a2aOutboundEnabled:true, a2aAllowLoopbackOutbound:true, a2aOutboundTimeoutSeconds:2 }, store);
    servers.push(coordinator);
    const url = "http://127.0.0.1:" + await listen(coordinator) + "/api/v1/a2a/remotes/" + remote.id;
    const send = (messageId: string) => fetch(url + "/message:send", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({
        message: { messageId, role: "ROLE_USER", parts: [{ text: "private-input" }] },
      }) });
    store.db.exec(`CREATE TRIGGER fail_send BEFORE INSERT ON events WHEN NEW.type='a2a.outbound.reserved'
      BEGIN SELECT RAISE(ABORT, 'no journal'); END`);
    assert.ok((await send("blocked")).status >= 400);
    assert.deepEqual(store.listRecentA2AOutboundTasks(), []);
    assert.deepEqual(observed, []);
    store.db.exec("DROP TRIGGER fail_send");
    for (const id of ["lost", "invalid", "ok", "unsaved"]) {
      if (id === "unsaved") store.db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON events
        WHEN NEW.type='a2a.outbound.recorded' BEGIN SELECT RAISE(ABORT, 'journal offline'); END`);
      const result = await send(id);
      const text = await result.text();
      assert.equal(result.status, id === "ok" ? 200 : 502, text);
      const receipt = store.listRecentA2AOutboundTasks().find(t => t.clientMessageId === id)!;
      if (id === "ok") {
        assert.deepEqual(JSON.parse(text).outboundTask.id, receipt.id);
        assert.equal(receipt.state, "TASK_STATE_COMPLETED");
        assert.match(text, /private-answer/);
        assert.throws(() => store.saveDirectA2AResult(live, String(receipt.id), JSON.parse(text).response), /изменилась/);
      } else {
        assert.equal(JSON.parse(text).outboundTaskId, receipt.id);
        assert.equal(JSON.parse(text).code, "A2A_OUTCOME_UNKNOWN");
        assert.doesNotMatch(text, /private-/);
        assert.equal(receipt.state, "AGAT_OUTCOME_UNKNOWN");
      }
      if (id === "unsaved") store.db.exec("DROP TRIGGER fail_receipt");
      const duplicate = await send(id);
      assert.equal(duplicate.status, 409);
      assert.equal((await duplicate.json() as {outboundTaskId: string}).outboundTaskId, receipt.id);
    }
    assert.deepEqual(observed, ["lost", "invalid", "ok", "unsaved"].map(id => [id, "AGAT_OUTCOME_UNKNOWN", null]));
    assert.equal(store.listRecentA2AOutboundTasks().length, 4);
    assert.doesNotMatch(JSON.stringify(store.listRecentA2AOutboundTasks()), /private-/);
    const earlier = store.listRecentA2AOutboundTasks().find(row => row.clientMessageId === "lost")!;
    const formId = "6d4a53fb-54ee-4835-8555-e8feda7d22c3";
    const byMessage = url + "/outbound-messages/" + formId;
    assert.equal((await fetch(byMessage)).status, 404);
    assert.equal((await fetch(url + "/outbound-messages/invalid")).status, 400);
    const fromForm = await send(formId);
    assert.equal(fromForm.status,200);
    const accepted = (await fromForm.json() as {outboundTask:{id:string}}).outboundTask;
    store.db.prepare("UPDATE a2a_outbound_tasks SET updated_at=? WHERE id IN (?,?)")
      .run("2025-01-01T00:00:00.000Z", String(earlier.id), accepted.id);
    for (let i = 0; i < 101; i++) store.recordA2AOutboundTask(live, {message:{messageId:"later-"+i}},
      {task:{id:"task-"+i,status:{state:"TASK_STATE_COMPLETED"}}}, {subject:"test",display:"Test"}, false);
    assert.equal(store.listRecentA2AOutboundTasks().some(row=>row.id===earlier.id), false);
    const retried = await send("lost");
    assert.equal(retried.status, 409);
    const conflict = await retried.json() as {code:string,outboundTaskId:string};
    assert.equal(conflict.code,"A2A_OUTBOUND_CONFLICT");
    assert.equal(conflict.outboundTaskId,earlier.id);
    assert.equal(observed.length, 5);
    assert.equal(store.listRecentA2AOutboundTasks().some(row => row.id === accepted.id),false);
    const check = await fetch(byMessage);
    assert.equal(check.status,200);
    assert.match(check.headers.get("cache-control") ?? "",/no-store/);
    const receipt = await check.text();
    assert.doesNotMatch(receipt,/private-|blob|request_sha256/i);
    assert.equal(JSON.parse(receipt).id,accepted.id);
    assert.equal(JSON.parse(receipt).remoteId,live.id);
    assert.equal(JSON.parse(receipt).clientMessageId,formId);
    store.createProject({id:"elsewhere",name:"Other"});
    assert.equal((await fetch(byMessage,{headers:{"x-agat-project-id":"elsewhere"}})).status,404);
    assert.equal((await fetch(byMessage.replace(live.id,formId))).status,404);
    store.updateA2ARemote(live.id, { name: "Changed" });
    const rejected = await fetch(url+"/message:send", {method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({expectedUpdatedAt:live.updatedAt,message:{messageId:"old",role:"ROLE_USER",parts:[{text:"test"}]}})});
    assert.equal(rejected.status,409);
    assert.equal((await rejected.json() as {code:string}).code,"A2A_REGISTRATION_CHANGED");
    assert.throws(() => store.reserveDirectA2A(live, {message:{messageId:"late"}}, {subject:"tester",display:"Test"}, false, 0),
      /изменились/);
    const stale = "?expectedUpdatedAt=" + encodeURIComponent(live.updatedAt);
    assert.equal((await fetch(url + stale, {method:"DELETE"})).status, 409);
    assert.equal((await fetch(url + stale + "&expectedUpdatedAt=again", {method:"DELETE"})).status, 400);
    assert.equal((await fetch(url, {method:"PATCH",headers:{"content-type":"application/json"},
      body:JSON.stringify({enabled:false,expectedUpdatedAt:live.updatedAt})})).status, 409);
    assert.equal(store.getA2ARemoteConnection(live.id)?.enabled, true);
    assert.equal((await fetch(url, {method:"DELETE"})).status, 204);
    assert.equal((await send("another")).status, 404);
    assert.equal((await fetch(byMessage)).status, 200);
    assert.equal(observed.length, 5);
    assert.equal(store.getA2AOutboundTask(String(earlier.id))?.state, "AGAT_OUTCOME_UNKNOWN");
  });

  it("discovers a loopback peer and exchanges the caller token without persisting it", async () => {
    let port = 0;
    let tokenExchangeBody = "";
    let outboundAuthorizationHeader = "";
    let outboundRequestBody: Record<string, unknown> = {};
    const peer = http.createServer(async (request, response) => {
      if (request.url === "/agent-card.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          name: "Loopback peer",
          description: "Test peer",
          supportedInterfaces: [{
            url: `http://127.0.0.1:${port}/a2a`,
            protocolBinding: "HTTP+JSON",
            protocolVersion: "1.0",
            tenant: "tenant-one",
          }],
          capabilities: { streaming: true, pushNotifications: true },
          defaultInputModes: ["TEXT/PLAIN"],
          defaultOutputModes: ["text/plain"],
          skills: [{ id: "echo", name: "Echo", inputModes: ["TEXT/PLAIN"], outputModes: ["TEXT/PLAIN"] }],
        }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (request.url === "/oauth/token") {
        tokenExchangeBody = Buffer.concat(chunks).toString("utf8");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ access_token: "delegated-peer-token", token_type: "Bearer" }));
        return;
      }
      if (request.url === "/a2a/tenant-one/message:send") {
        outboundAuthorizationHeader = String(request.headers.authorization ?? "");
        outboundRequestBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        response.writeHead(200, { "content-type": "application/a2a+json" });
        response.end(JSON.stringify({
          task: {
            id: "peer-task",
            contextId: "peer-context",
            status: { state: "TASK_STATE_SUBMITTED", timestamp: new Date().toISOString() },
          },
        }));
        return;
      }
      response.writeHead(404).end();
    });
    servers.push(peer);
    port = await listen(peer);

    const cardUrl=`http://127.0.0.1:${port}/agent-card.json`;
    const refused=()=>{ throw new Error("permission changed"); };
    await assert.rejects(discoverA2ARemote(cardUrl,"echo",loopbackPolicy,{dispatch:refused}),/permission changed/);
    let handoffs=0;
    const dispatch=(start:()=>void)=>{handoffs++;start();};
    const discovered = await discoverA2ARemote(cardUrl,"echo",loopbackPolicy,{dispatch});
    assert.equal(handoffs,1);
    assert.equal(discovered.interfaceUrl, `http://127.0.0.1:${port}/a2a`);
    assert.equal(discovered.tenant, "tenant-one");
    assert.deepEqual(discovered.inputModes, ["text/plain"]);
    assert.deepEqual(discovered.outputModes, ["text/plain"]);
    const remote: A2ARemoteConnection = {
      id: "peer",
      projectId: "default",
      ...discovered,
      authMode: "oauth2_token_exchange",
      authSuffix: "secret",
      tokenEndpointOrigin: `http://127.0.0.1:${port}`,
      enabled: true,
      allowFileArtifacts: false,
      maxResponseBytes: 1_048_576,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const auth = {
      mode: "oauth2_token_exchange" as const,
      tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
      audience: "peer-api",
      scopes: ["tasks.write"],
      clientId: "agat",
      clientSecret: "client-secret",
    };
    const submit=(guard:typeof dispatch)=>invokeA2ARemote(remote,auth,"user-access-token","message:send",
      {message:{messageId:"review"}},loopbackPolicy,{dispatch:guard});
    await assert.rejects(submit(refused),/permission changed/);
    assert.equal(tokenExchangeBody,"");
    await assert.rejects(submit(start=>tokenExchangeBody ? refused() : start()),/permission changed/);
    assert.ok(tokenExchangeBody);
    assert.equal(outboundAuthorizationHeader,"");
    assert.equal(await outboundAuthorization(auth, "user-access-token", loopbackPolicy), "Bearer delegated-peer-token");
    const upstream = await invokeA2ARemote(remote, auth, "user-access-token", "message:send", {
      tenant: "caller-must-not-override-card",
      message: { messageId: "delegated-message", role: "ROLE_USER", parts: [{ text: "hello" }] },
    }, loopbackPolicy,{dispatch});
    assert.equal(handoffs,3);
    validateA2AOutboundResponse(upstream, remote);
    assert.match(tokenExchangeBody, /subject_token=user-access-token/);
    assert.equal(outboundAuthorizationHeader, "Bearer delegated-peer-token");
    assert.equal(outboundRequestBody.tenant, "tenant-one");
  });

  it("rejects private and IPv4-mapped IPv6 targets while normalizing bracketed loopback", async () => {
    await assert.rejects(
      validateA2AOutboundTarget("https://[::ffff:7f00:1]/callback", loopbackPolicy),
      /запрещённый сетевой диапазон/,
    );
    await assert.rejects(
      validateA2AOutboundTarget("https://192.168.1.10/callback", loopbackPolicy),
      /запрещённый сетевой диапазон/,
    );
    await validateA2AOutboundTarget("http://[::1]:9876/callback", loopbackPolicy);
    assert.match(normalizeA2APushNotificationConfig({ url: "http://[::1]:9876/callback" }).url, /^http:\/\/\[::1\]:9876/);
  });

  it("rejects malformed peer states, server messages and artifacts before persistence", () => {
    const remote: A2ARemoteConnection = {
      id: "validation-peer",
      cardSha256: "a".repeat(64),
      projectId: "default",
      name: "Validation peer",
      description: "",
      agentCardUrl: "https://peer.example/agent-card.json",
      interfaceUrl: "https://peer.example/a2a",
      protocolVersion: "1.0",
      tenant: null,
      skillId: "validate",
      skillName: "Validate",
      inputModes: ["text/plain", "image/png"],
      outputModes: ["text/plain"],
      capabilities: { streaming: false, pushNotifications: false },
      authMode: "none",
      authSuffix: "",
      tokenEndpointOrigin: null,
      enabled: true,
      allowFileArtifacts: false,
      maxResponseBytes: 1_048_576,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    assert.throws(
      () => validateA2AOutboundResponse({
        task: { id: "task", status: { state: "TASK_STATE_INVENTED" } },
      }, remote),
      /status.state/,
    );
    assert.throws(
      () => validateA2AOutboundResponse({
        task: {
          id: "task",
          status: { state: "TASK_STATE_COMPLETED" },
          artifacts: [{ parts: [{ text: "missing id" }] }],
        },
      }, remote),
      /artifactId/,
    );
    assert.throws(
      () => validateA2AOutboundResponse({
        message: { messageId: "message", contextId: "context", role: "ROLE_USER", parts: [{ text: "wrong role" }] },
      }, remote),
      /role/,
    );
    assert.doesNotThrow(() => validateA2AOutboundResponse({
      task: {
        id: "task",
        status: { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
        history: [{
          messageId: "input",
          role: "ROLE_USER",
          parts: [{ raw: Buffer.from("png").toString("base64"), filename: "input.png", mediaType: "image/png" }],
        }],
      },
    }, { ...remote, allowFileArtifacts: true }));
  });

  it("advertises opt-in streaming, push and file modes in the Agent Card", () => {
    const store = createStore();
    const created = store.createA2AEndpoint({
      agentId: "collector",
      inputModes: ["text/plain", "application/pdf"],
      outputModes: ["text/plain", "application/pdf"],
      streamingEnabled: true,
      pushNotificationsEnabled: true,
      fileArtifactsEnabled: true,
    });
    const endpoint = store.getA2AEndpointConnection(String((created.endpoint as { id: string }).id));
    assert.ok(endpoint);
    const card = buildA2AAgentCard(endpoint, "https://agents.example.test") as {
      capabilities: Record<string, boolean>;
      defaultInputModes: string[];
      defaultOutputModes: string[];
    };
    assert.deepEqual(card.capabilities, { streaming: true, pushNotifications: true, extendedAgentCard: false });
    assert.deepEqual(card.defaultInputModes, ["text/plain", "application/pdf"]);
    assert.deepEqual(card.defaultOutputModes, ["text/plain", "application/pdf"]);
  });

  it("reserves delegated OAuth and isolated MCP executable profiles for admins", async () => {
    let identityPort = 0;
    let tokenExchangeRequests = 0;
    let peerRequests = 0, cardRequests = 0;
    let duringExchange: () => void;
    const identityAndPeer = http.createServer((request, response) => {
      if (request.url === "/jwks") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ keys: [oidcPublicJwk] }));
        return;
      }
      if (request.url === "/agent-card.json") {
        cardRequests++;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          name: "RBAC peer",
          description: "Delegated OAuth boundary fixture",
          supportedInterfaces: [{
            url: `http://127.0.0.1:${identityPort}/a2a`,
            protocolBinding: "HTTP+JSON",
            protocolVersion: "1.0",
          }],
          capabilities: { streaming: false, pushNotifications: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [
            { id: "public", name: "Public", inputModes: ["text/plain"], outputModes: ["text/plain"] },
            { id: "delegated", name: "Delegated", inputModes: ["text/plain"], outputModes: ["text/plain"] },
          ],
        }));
        return;
      }
      if (request.url === "/oauth/token") {
        tokenExchangeRequests += 1;
        duringExchange?.();
        response.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({access_token:"local-fixture"}));
        return;
      }
      peerRequests++;
      response.writeHead(404).end();
    });
    servers.push(identityAndPeer);
    identityPort = await listen(identityAndPeer);
    const issuer = `http://127.0.0.1:${identityPort}`;

    const store = createStore();
    const coordinator = createCoordinatorServer({
      ...loadConfig(),
      host: "127.0.0.1",
      port: 0,
      serveWeb: false,
      mcpEnabled: true,
      oidcEnabled: true,
      oidcIssuer: issuer,
      oidcClientId: "agat-web",
      oidcJwksUrl: `${issuer}/jwks`,
      a2aEnabled: true,
      a2aOutboundEnabled: true,
      a2aAllowLoopbackOutbound: true,
      a2aOutboundTimeoutSeconds: 2,
    }, store);
    servers.push(coordinator);
    const coordinatorPort = await listen(coordinator);
    const remotesUrl = `http://127.0.0.1:${coordinatorPort}/api/v1/a2a/remotes`;
    const designerAuthorization = `Bearer ${oidcToken(issuer, "designer")}`;
    const adminAuthorization = `Bearer ${oidcToken(issuer, "admin")}`;
    const mcpServersUrl = `http://127.0.0.1:${coordinatorPort}/api/v1/mcp/servers`;
    const isolatedProfile = {
      name: "Admin WASI",
      namespace: "admin_wasi",
      transport: "wasi",
      sandbox: {
        moduleBase64: Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).toString("base64"),
        tool: {
          name: "cleanup",
          inputSchema: { type: "object", properties: {} },
          annotations: { destructiveHint: true },
        },
      },
    };
    const deniedIsolatedCreate = await fetch(mcpServersUrl, {
      method: "POST",
      headers: { authorization: designerAuthorization, "content-type": "application/json" },
      body: JSON.stringify(isolatedProfile),
    });
    assert.equal(deniedIsolatedCreate.status, 403);
    const allowedIsolatedCreate = await fetch(mcpServersUrl, {
      method: "POST",
      headers: { authorization: adminAuthorization, "content-type": "application/json" },
      body: JSON.stringify(isolatedProfile),
    });
    assert.equal(allowedIsolatedCreate.status, 201);
    const isolatedServer = await allowedIsolatedCreate.json() as { id: string; sandbox: { moduleSha256: string } };
    assert.equal(isolatedServer.sandbox.moduleSha256.length, 64);
    assert.equal(JSON.stringify(isolatedServer).includes(isolatedProfile.sandbox.moduleBase64), false);
    const deniedIsolatedDelete = await fetch(`${mcpServersUrl}/${isolatedServer.id}`, {
      method: "DELETE",
      headers: { authorization: designerAuthorization },
    });
    assert.equal(deniedIsolatedDelete.status, 403);
    const allowedIsolatedDelete = await fetch(`${mcpServersUrl}/${isolatedServer.id}`, {
      method: "DELETE",
      headers: { authorization: adminAuthorization },
    });
    assert.equal(allowedIsolatedDelete.status, 204);
    const delegatedAuth = {
      mode: "oauth2_token_exchange",
      tokenUrl: `${issuer}/oauth/token`,
      audience: "peer-api",
      scopes: ["a2a.invoke"],
      clientId: "agat",
      clientSecret: "client-super-secret",
    };

    const deniedCreate = await fetch(remotesUrl, {
      method: "POST",
      headers: { authorization: designerAuthorization, "content-type": "application/json" },
      body: JSON.stringify({
        agentCardUrl: `${issuer}/agent-card.json`,
        skillId: "delegated",
        auth: delegatedAuth,
      }),
    });
    assert.equal(deniedCreate.status, 403);

    const allowedDesignerCreate = await fetch(remotesUrl, {
      method: "POST",
      headers: { authorization: designerAuthorization, "content-type": "application/json" },
      body: JSON.stringify({
        agentCardUrl: `${issuer}/agent-card.json`,
        skillId: "public",
        auth: { mode: "none" },
      }),
    });
    assert.equal(allowedDesignerCreate.status, 201);

    const allowedAdminCreate = await fetch(remotesUrl, {
      method: "POST",
      headers: { authorization: adminAuthorization, "content-type": "application/json" },
      body: JSON.stringify({
        agentCardUrl: `${issuer}/agent-card.json`,
        skillId: "delegated",
        auth: delegatedAuth,
      }),
    });
    assert.equal(allowedAdminCreate.status, 201);
    const delegatedRemote = await allowedAdminCreate.json() as A2ARemoteConnection;
    assert.equal(delegatedRemote.tokenEndpointOrigin, issuer);
    assert.equal(JSON.stringify(delegatedRemote).includes("client-super-secret"), false);

    const delegated = store.getA2ARemoteConnection(delegatedRemote.id, "default")!;
    const existing = store.recordA2AOutboundTask(delegated, {
      message: { messageId: "delegated-lookup", parts: [{ text: "private-request-text" }] },
    }, { task: { id: "remote-ref", status: {state:"TASK_STATE_WORKING"}, metadata:{text:"private-response-text"} } },
    { subject:"oidc-user", display:"Designer" }, true);

    const permission = (enabled: boolean, revision: number) =>
      setProjectPolicy(store,"default","agent","admin",{enabled,revision});
    const invoke = (suffix: string, method: string, data?: unknown) => fetch(remotesUrl + suffix, {
      method, headers:{authorization:adminAuthorization,"content-type":"application/json"},
      ...(data === undefined ? {} : {body:JSON.stringify(data)}),
    });
    const directPath="/"+delegatedRemote.id+"/message:";
    const proposed={expectedUpdatedAt:delegated.updatedAt,expectedPolicyRevision:0,
      message:{messageId:"delegated-preview",role:"ROLE_USER",parts:[{text:"public note"}]}};
    const preview=await invoke(directPath+"review","POST",proposed);
    assert.equal(preview.status,200);
    const {contextId,reviewSha256}=await preview.json() as {contextId:string;reviewSha256:string};
    const request={...proposed,message:{...proposed.message,contextId}};
    const anotherActor=await fetch(remotesUrl+directPath+"send",{method:"POST",
      headers:{authorization:designerAuthorization,"content-type":"application/json"},body:JSON.stringify({request,reviewSha256})});
    assert.equal(anotherActor.status,409);
    assert.equal((await anotherActor.json() as {code:string}).code,"A2A_REVIEW_CHANGED");
    assert.equal((await invoke(directPath+"send","POST",{request:{...request,metadata:{x:"changed"}},reviewSha256})).status,409);
    for (const value of [adminAuthorization.slice(7),delegatedAuth.clientSecret]) {
      const rejected=await invoke(directPath+"send","POST",{...request,metadata:{x:value}});
      assert.equal(rejected.status,403);
      assert.equal((await rejected.json() as {code:string}).code,"A2A_DATA_POLICY");
    }
    assert.equal(tokenExchangeRequests,0);
    assert.equal(peerRequests,0);
    assert.equal(store.listRecentA2AOutboundTasks().length,1);
    const taskPath = "/" + delegatedRemote.id + "/outbound-tasks/" + existing.id;
    const send = () => invoke("/" + delegatedRemote.id + "/message:send","POST",{
      message:{messageId:"direct",role:"ROLE_USER",parts:[{text:"sample"}]},
    });
    permission(false,0);
    for (const result of [
      await send(), await invoke(taskPath,"GET"), await invoke(taskPath + ":cancel","POST"),
      await invoke("","POST",{agentCardUrl:issuer + "/agent-card.json",skillId:"delegated",auth:delegatedAuth}),
      await invoke("/" + delegatedRemote.id,"PATCH",{auth:delegatedAuth}),
    ]) {
      assert.equal(result.status,403);
      assert.equal((await result.json() as {code:string}).code,"AGENT_TRANSFER_POLICY");
    }
    assert.equal(cardRequests,2);
    assert.equal(tokenExchangeRequests,0);
    permission(true,1);
    duringExchange = () => { permission(false,2); permission(true,3); };
    const revoked = await send();
    assert.equal(revoked.status,409);
    assert.equal((await revoked.json() as {code:string}).code,"AGENT_TRANSFER_POLICY");
    assert.throws(()=>store.reserveDirectA2A(delegated,{message:{messageId:"late"}},
      {subject:"owner",display:"Owner"},true,2),/изменилось/);
    assert.equal(store.listRecentA2AOutboundTasks().length,1);
    duringExchange = () => { permission(false,4); };
    assert.equal((await invoke(taskPath,"GET")).status,403);
    assert.equal((await invoke(taskPath + ":cancel","POST")).status,403);
    assert.equal(peerRequests,0);
    assert.equal(tokenExchangeRequests,2);

    const deniedReplacement = await fetch(`${remotesUrl}/${delegatedRemote.id}`, {
      method: "PATCH",
      headers: { authorization: designerAuthorization, "content-type": "application/json" },
      body: JSON.stringify({ auth: { ...delegatedAuth, clientSecret: "replacement-secret" } }),
    });
    assert.equal(deniedReplacement.status, 403);

    const allowedToggle = await fetch(`${remotesUrl}/${delegatedRemote.id}`, {
      method: "PATCH",
      headers: { authorization: designerAuthorization, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(allowedToggle.status, 200);
    const toggledRemote = await allowedToggle.json() as A2ARemoteConnection;
    assert.equal(toggledRemote.enabled, false);
    assert.equal(toggledRemote.tokenEndpointOrigin, issuer);
    const receiptUrl = `http://127.0.0.1:${coordinatorPort}/api/v1/a2a/outbound-tasks/${existing.id}`;
    assert.equal((await fetch(receiptUrl)).status, 401);
    const deniedRead = await fetch(receiptUrl, {
      headers: { authorization: designerAuthorization, "x-agat-project-id": "isolated" },
    });
    assert.equal(deniedRead.status, 403);
    const allowedRead = await fetch(receiptUrl, {headers:{authorization:designerAuthorization}});
    assert.equal(allowedRead.status, 200);
    const receipt = await allowedRead.json() as Record<string, unknown>;
    assert.equal(receipt.id, existing.id);
    assert.equal(receipt.remoteTaskId, "remote-ref");
    assert.equal(receipt.delegated, true);
    assert.doesNotMatch(JSON.stringify(receipt), /client-super-secret|private-request-text|private-response-text/);

    const creationAudit = store.listEvents(0, 1_000).find((event) =>
      event.type === "a2a.remote.created" && event.data?.remoteId === delegatedRemote.id
    );
    assert.equal(creationAudit?.data?.tokenEndpointOrigin, issuer);
    assert.equal(JSON.stringify(creationAudit).includes("client-super-secret"), false);
    assert.equal(tokenExchangeRequests, 2);
  });

  it("exercises dashboard outbound discovery/invoke and authenticated push delivery over HTTP+JSON", async () => {
    let peerPort = 0;
    let resolvePush!: (value: { authorization: string; payload: Record<string, unknown> }) => void;
    const receivedPush = new Promise<{ authorization: string; payload: Record<string, unknown> }>((resolve) => {
      resolvePush = resolve;
    });
    const peer = http.createServer(async (request, response) => {
      if (request.url === "/agent-card.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          name: "HTTP integration peer",
          description: "A2A route fixture",
          version: "1.0.0",
          supportedInterfaces: [{
            url: `http://127.0.0.1:${peerPort}/a2a`,
            protocolBinding: "HTTP+JSON",
            protocolVersion: "1.0",
          }],
          capabilities: { streaming: false, pushNotifications: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [{ id: "echo", name: "Echo", inputModes: ["text/plain"], outputModes: ["text/plain"] }],
        }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (request.url === "/a2a/message:send") {
        response.writeHead(200, { "content-type": "application/a2a+json" });
        response.end(JSON.stringify({
          task: {
            id: "http-peer-task",
            contextId: "http-peer-context",
            status: { state: "TASK_STATE_SUBMITTED", timestamp: new Date().toISOString() },
          },
        }));
        return;
      }
      if (request.url === "/callback") {
        resolvePush({
          authorization: String(request.headers.authorization ?? ""),
          payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        response.writeHead(204).end();
        return;
      }
      response.writeHead(404).end();
    });
    servers.push(peer);
    peerPort = await listen(peer);

    const store = createStore();
    const inbound = store.createA2AEndpoint({ agentId: "collector", pushNotificationsEnabled: true });
    const endpoint = inbound.endpoint as { id: string };
    const config = {
      ...loadConfig(),
      host: "127.0.0.1",
      port: 0,
      serveWeb: false,
      mcpEnabled: false,
      a2aEnabled: true,
      a2aOutboundEnabled: true,
      a2aAllowLoopbackOutbound: true,
      a2aOutboundTimeoutSeconds: 2,
      a2aPublicBaseUrl: "https://agents.example.test",
    };
    const coordinator = createCoordinatorServer(config, store);
    servers.push(coordinator);
    const coordinatorPort = await listen(coordinator);
    const dashboardBase = `http://127.0.0.1:${coordinatorPort}/api/v1`;

    const createRemoteResponse = await fetch(`${dashboardBase}/a2a/remotes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentCardUrl: `http://127.0.0.1:${peerPort}/agent-card.json`,
        skillId: "echo",
        auth: { mode: "none" },
      }),
    });
    assert.equal(createRemoteResponse.status, 201);
    const remote = await createRemoteResponse.json() as { id: string; interfaceUrl: string };
    assert.equal(remote.interfaceUrl, `http://127.0.0.1:${peerPort}/a2a`);

    const invokeResponse = await fetch(`${dashboardBase}/a2a/remotes/${remote.id}/message:send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: { messageId: "http-dashboard-message", role: "ROLE_USER", parts: [{ text: "hello" }] },
        configuration: { acceptedOutputModes: ["text/plain"], returnImmediately: true },
      }),
    });
    assert.equal(invokeResponse.status, 200);
    const invoked = await invokeResponse.json() as { outboundTask: { id: string; remoteTaskId: string } };
    assert.equal(invoked.outboundTask.remoteTaskId, "http-peer-task");
    const localUrl = dashboardBase + "/a2a/outbound-tasks/" + invoked.outboundTask.id;
    const saved = store.getA2AOutboundTask(invoked.outboundTask.id)!;
    const local = await fetch(localUrl);
    assert.equal(local.status, 200);
    assert.deepEqual(await local.json(), saved);
    assert.deepEqual(Object.keys(saved).sort(), ["actor", "clientMessageId", "contextId", "createdAt", "delegated",
      "id", "remoteId", "remoteName", "remoteTaskId", "state", "traceId", "updatedAt"]);
    store.createProject({ name: "Isolated", id: "isolated" });
    const missing = await fetch(localUrl + "-missing");
    const outside = await fetch(localUrl, { headers: { "x-agat-project-id": "isolated" } });
    assert.equal(missing.status, 404);
    assert.equal(outside.status, 404);
    assert.deepEqual(await outside.json(), await missing.json());
    assert.deepEqual(store.getA2AOutboundTask(invoked.outboundTask.id), saved);

    const inboundBase = `http://127.0.0.1:${coordinatorPort}/a2a/v1/endpoints/${endpoint.id}`;
    const sendResponse = await fetch(`${inboundBase}/message:send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${inbound.accessToken}`,
        "a2a-version": "1.0",
        "content-type": "application/a2a+json",
      },
      body: JSON.stringify({
        message: { messageId: "http-push-message", role: "ROLE_USER", parts: [{ text: "notify me" }] },
        configuration: {
          returnImmediately: true,
          taskPushNotificationConfig: {
            id: "http-push-config",
            url: `http://127.0.0.1:${peerPort}/callback`,
            authentication: { scheme: "Bearer", credentials: "callback-secret" },
          },
        },
      }),
    });
    assert.equal(sendResponse.status, 200);
    const sent = await sendResponse.json() as { task: { id: string } };
    let pushTimeout: NodeJS.Timeout | undefined;
    const push = await Promise.race([
      receivedPush,
      new Promise<never>((_, reject) => {
        pushTimeout = setTimeout(() => reject(new Error("push timeout")), 3_000);
      }),
    ]).finally(() => {
      if (pushTimeout) clearTimeout(pushTimeout);
    });
    assert.equal(push.authorization, "Bearer callback-secret");
    assert.equal((push.payload.statusUpdate as { taskId: string }).taskId, sent.task.id);

    const pushPath = `${inboundBase}/tasks/${sent.task.id}/pushNotificationConfigs/http-push-config`;
    const getPush = await fetch(pushPath, {
      headers: { authorization: `Bearer ${inbound.accessToken}`, "a2a-version": "1.0" },
    });
    assert.equal(getPush.status, 200);
    assert.equal(JSON.stringify(await getPush.json()).includes("callback-secret"), false);
    const createPush = await fetch(`${inboundBase}/tasks/${sent.task.id}/pushNotificationConfigs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${inbound.accessToken}`,
        "a2a-version": "1.0",
        "content-type": "application/a2a+json",
      },
      body: JSON.stringify({
        id: "http-push-config-2",
        taskId: sent.task.id,
        url: `http://127.0.0.1:${peerPort}/callback`,
      }),
    });
    assert.equal(createPush.status, 200);
    store.updateA2AEndpoint(endpoint.id, { pushNotificationsEnabled: false }, "default", "tester");
    const disabledPushRead = await fetch(
      `${inboundBase}/tasks/${sent.task.id}/pushNotificationConfigs/http-push-config-2`,
      { headers: { authorization: `Bearer ${inbound.accessToken}`, "a2a-version": "1.0" } },
    );
    assert.equal(disabledPushRead.status, 400);
    assert.equal(
      ((await disabledPushRead.json() as { error: { details: Array<{ reason: string }> } }).error.details[0]?.reason),
      "PUSH_NOTIFICATION_NOT_SUPPORTED",
    );
    store.updateA2AEndpoint(endpoint.id, { pushNotificationsEnabled: true }, "default", "tester");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const deleted = await fetch(pushPath, {
        method: "DELETE",
        headers: { authorization: `Bearer ${inbound.accessToken}`, "a2a-version": "1.0" },
      });
      assert.equal(deleted.status, 200);
    }

    const snapshotResponse = await fetch(`${dashboardBase}/a2a`);
    assert.equal(snapshotResponse.status, 200);
    const snapshot = await snapshotResponse.json() as { remotes: unknown[]; outboundTasks: unknown[] };
    assert.equal(snapshot.remotes.length, 1);
    assert.equal(snapshot.outboundTasks.length, 1);
    assert.equal(JSON.stringify(snapshot).includes("callback-secret"), false);
  });
});
