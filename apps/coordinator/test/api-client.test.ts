import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgatApiClient, AgatApiError } from "../src/api-client.js";
import { OPERATIONS } from "../src/operations.js";

test("API client pins requests and credentials to the configured origin and supports reverse-proxy prefixes", async () => {
  for (const url of ["http://127.0.0.1:8787", "https://agat.example/prefix/"]) {
    const requests: Array<{ url: string; headers: Headers; redirect: string | undefined }> = [];
    const client = new AgatApiClient({ url, accessToken: "synthetic-token", projectId: "alpha", fetcher: async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect });
      return Response.json({ agents: [] });
    } });
    await client.request("GET", "/agents");
    const base = new URL(url);
    assert.equal(requests[0]?.url, `${base.origin}${base.pathname.replace(/\/+$/, "")}/api/v1/agents`);
    assert.equal(requests[0]?.headers.get("authorization"), "Bearer synthetic-token");
    assert.equal(requests[0]?.headers.get("x-agat-project-id"), "alpha");
    assert.equal(requests[0]?.redirect, "error");
    for (const invalid of ["//evil.example", "https://evil.example/api/v1/agents", "/internal/tick", "/workers/register", "/leases/lease/result",
      "/agents/../internal/tick", "/agents/%2e%2e/internal/tick", "/agents/%252e%252e/internal/tick", "/agents\\..\\internal", "/agents#secret"]) {
      await assert.rejects(() => client.request("POST", invalid), (error: unknown) => error instanceof AgatApiError && error.code === "USAGE");
    }
    assert.equal(requests.length, 1);
  }
  for (const url of ["http://agat.example", "ftp://agat.example", "https://user:password@agat.example", "https://agat.example?token=secret"]) {
    assert.throws(() => new AgatApiClient({ url }), (error: unknown) => error instanceof AgatApiError && error.code === "CONFIG");
  }
});

test("client permits only the project model operations and redacts both keys on failure", async () => {
  const providerKey = "fixture-secret-provider";
  const connection = "/model-connections/51794bed-795e-4a57-b06d-7f643de1278c";
  let calls = 0;
  const client = new AgatApiClient({ accessToken: "fixture-secret", projectId: "pilot", fetcher: async (input, init) => {
    calls++;
    assert.equal(new Headers(init?.headers).get("x-agat-project-id"), "pilot");
    assert.equal(init?.redirect, "error");
    assert.equal(new URL(String(input)).origin, "http://127.0.0.1:8787");
    if (init?.method === "PATCH") return Response.json({ error: providerKey + " fixture-secret" }, { status: 400 });
    return Response.json({ ok: true });
  } });
  await client.request("GET", "/model-connections");
  await client.request("POST", "/model-connections", { provider: "ollama" });
  await client.request("PUT", "/model-budgets", { budgetMicros: 10, runMicros: 5 });
  await client.request("POST", connection + "/catalog");
  await client.request("POST", connection + "/catalog?revision=1");
  await client.request("POST", connection + "/catalog/endpoints?revision=12");
  for (const suffix of ["","?revision=0","?revision=2&upstream=other"]) {
    await assert.rejects(client.request("POST", connection+"/catalog/endpoints"+suffix),
      (e:unknown)=>e instanceof AgatApiError && e.code === "USAGE");
  }
  for (const method of ["GET","DELETE","PATCH","PUT"]) {
    await assert.rejects(client.request(method, connection + "/catalog?revision=1"),
      (e:unknown)=>e instanceof AgatApiError && e.code === "USAGE");
  }
  for (const suffix of ["?revision=2","/catalog?revision=0","/catalog?revision=1&revision=1",
    "/catalog?revision=9007199254740993","/catalog?revision=1&key=value"]) {
    await assert.rejects(client.request("POST", connection + suffix),
      (e:unknown)=>e instanceof AgatApiError && e.code === "USAGE");
  }
  await assert.rejects(client.request("PATCH", connection, { revision: 1, apiKey: providerKey }),
    (e: unknown) => e instanceof AgatApiError && e.message === "[redacted] [redacted]");
  await assert.rejects(client.request("PATCH", connection, { revision: 2, apiKey: "  " + providerKey + " " }),
    (e: unknown) => e instanceof AgatApiError && e.message === "[redacted] [redacted]");
  for (const path of [connection + "/catalog", "/model-connections/" + "a".repeat(36), "/model-connections/" + "-".repeat(36)]) {
    await assert.rejects(client.request("PATCH", path), (e: unknown) => e instanceof AgatApiError && e.code === "USAGE");
  }
  for (const path of [connection, connection + "/internal", "/model-connections?apiKey=example", "/model-budgets", connection + "/../catalog"]) {
    await assert.rejects(client.request("POST", path), (e: unknown) => e instanceof AgatApiError && e.code === "USAGE");
  }
  assert.equal(calls, 8);
});

test("process starts reject empty and malformed file arguments before discovery", async () => {
  const client = new AgatApiClient({ fetcher: async () => { throw new Error("Unexpected request"); } });
  for (const body of [{}, { files: [] }, { files: [{ name: "a.txt" }] }, { input: "ok", files: [null] }]) {
    await assert.rejects(client.call("processes.start", { id: "process", body }),
      (error: unknown) => error instanceof AgatApiError && error.code === "USAGE");
  }
});

test("API client redacts credentials before clipping errors, including a token across the display boundary", async () => {
  const secret = "synthetic-value-at-display-limit";
  for (const credentials of [{ accessToken: secret }, { adminToken: secret }]) {
    const client = new AgatApiClient({ ...credentials, fetcher: async () =>
      Response.json({ error: "x".repeat(1_990) + secret + " detail" }, { status: 403 }) });
    await assert.rejects(client.request("GET", "/agents"), (error: unknown) => {
      assert.ok(error instanceof AgatApiError);
      assert.equal(error.code, "FORBIDDEN");
      assert.ok(error.message.length <= 2_000);
      assert.ok(error.message.endsWith("[redacted]"));
      return true;
    });
  }
});

test("HTTP auth status is retained with non-JSON gateway responses", async () => {
  for (const [status, code] of [[401, "UNAUTHENTICATED"], [403, "FORBIDDEN"]] as const) {
    const client = new AgatApiClient({ fetcher: async () => new Response("not JSON", { status }) });
    await assert.rejects(client.request("GET", "/overview"), (error: unknown) =>
      error instanceof AgatApiError && error.code === code && error.status === status && !error.message.includes("not JSON"));
  }
});

test("API client rereads token files and rejects mixed credentials or empty files", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agat-client-test-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, "token");
  const seen: string[] = [];
  const client = new AgatApiClient({ accessTokenFile: filename, fetcher: async (_input, init) => {
    seen.push(new Headers(init?.headers).get("authorization")!); return Response.json({ agents: [] });
  } });
  await writeFile(filename, "first-token\n", { mode: 0o600 }); await client.request("GET", "/agents");
  await writeFile(filename, "second-token\n"); await client.request("GET", "/agents");
  assert.deepEqual(seen, ["Bearer first-token", "Bearer second-token"]);
  await writeFile(filename, "\n");
  await assert.rejects(() => client.request("GET", "/agents"), /empty/);
  assert.throws(() => new AgatApiClient({ accessToken: "one", adminToken: "two" }), /cannot be combined/);
});

test("API client bounds responses, preserves auth failures and never retries a mutation on an unknown outcome", async () => {
  await assert.rejects(() => new AgatApiClient({ maxResponseBytes: 2, fetcher: async () => Response.json({ large: "payload" }) }).request("GET", "/agents"),
    (error: unknown) => error instanceof AgatApiError && error.code === "RESPONSE_TOO_LARGE");
  await assert.rejects(() => new AgatApiClient({ fetcher: async () => new Response("gateway error", { status: 502 }) }).request("GET", "/agents"),
    (error: unknown) => error instanceof AgatApiError && error.code === "INVALID_RESPONSE");
  await assert.rejects(() => new AgatApiClient({ fetcher: async () => Response.json({ error: "Expired" }, { status: 401 }) }).request("GET", "/agents"),
    (error: unknown) => error instanceof AgatApiError && error.status === 401 && error.code === "UNAUTHENTICATED");
  let mutations = 0;
  const client = new AgatApiClient({ fetcher: async (_input, init) => {
    if (init?.method === "GET") return Response.json({ schemaVersion: 1, projectId: "default", operations: OPERATIONS });
    mutations += 1; throw new Error("Sensitive URL and Authorization: secret-token");
  } });
  await assert.rejects(() => client.call("runs.create", { body: { name: "Task", input: "Test", agentIds: ["agent"] } }),
    (error: unknown) => error instanceof AgatApiError && error.code === "TRANSPORT" && !error.message.includes("secret-token"));
  assert.equal(mutations, 1);
  await assert.rejects(() => client.call("runs.create", { body: { name: "Task", input: "Test" } }), /Invalid operation arguments/);
  assert.equal(mutations, 1);
  await assert.rejects(() => new AgatApiClient({ fetcher: async () => Response.json({ schemaVersion: 1, projectId: "default", operations: [null] }) }).capabilities(),
    (error: unknown) => error instanceof AgatApiError && error.code === "INVALID_RESPONSE");
});

test("revision checks fail closed before sending a mutation to an old coordinator", async () => {
  const calls: string[] = [];
  const client = new AgatApiClient({ url: "http://localhost:8787", projectId: "alpha", fetcher: async (input, init) => {
    calls.push(String(init?.method) + " " + new URL(String(input)).pathname);
    return Response.json({ schemaVersion: 1, projectId: "alpha", operations: [
      { name: "processes.update", inputSchema: { properties: { body: { type: "object" } } } },
      { name: "processes.publish", inputSchema: { properties: { id: { type: "string" } } } },
    ] });
  } });
  const revision = "a".repeat(64);
  for (const name of ["processes.update", "processes.publish"]) {
    const fields = name.endsWith(".update") ? { name: "A", graph: {} } : {};
    for (const extra of [{ expectedRevision: revision }, ...[undefined, null, false, "", revision.toUpperCase(), revision + "\n"].map(expectedDraftRevision => ({ expectedDraftRevision }))]) {
      await assert.rejects(client.call(name, { id: "p", body: { ...fields, ...extra } }), { code: "USAGE" });
    }
    const body = { ...fields, expectedDraftRevision: revision } as Record<string, unknown>;
    const pending = client.call(name, { id: "p", body });
    delete body.expectedDraftRevision;
    await assert.rejects(pending, { code: "UNSUPPORTED_OPERATION" });
  }
  for (const body of [null, {}, [], false]) {
    await assert.rejects(client.call("processes.publish", { id: "p", body }), { code: "USAGE" });
  }
  assert.deepEqual(calls, ["GET /api/v1/capabilities", "GET /api/v1/capabilities"]);
});

test("draft writes validate and transmit the same snapshot while discovery is pending", async () => {
  const writes: unknown[] = [];
  const client = new AgatApiClient({ url: "http://localhost:8787", projectId: "alpha", fetcher: async (input, init) => {
    if (String(input).endsWith("/capabilities")) return Response.json({ schemaVersion: 1, projectId: "alpha", operations: OPERATIONS });
    writes.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  } });
  const original = "a".repeat(64);
  const save = { name: "First", graph: { nodes: [{ name: "Step" }] }, expectedDraftRevision: original };
  const publish = { expectedDraftRevision: original };
  const saving = client.call("processes.update", { id: "p", body: save });
  save.expectedDraftRevision = "b".repeat(64);
  save.graph.nodes[0]!.name = "Changed";
  await saving;
  const publishing = client.call("processes.publish", { id: "p", body: publish });
  publish.expectedDraftRevision = "c".repeat(64);
  await publishing;
  assert.deepEqual(writes, [
    { name: "First", graph: { nodes: [{ name: "Step" }] }, expectedDraftRevision: original },
    { expectedDraftRevision: original },
  ]);
});
