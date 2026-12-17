import assert from "node:assert/strict";
import test from "node:test";
import { AgatStore, ProcessDraftConflict } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import type { ProcessGraph } from "../src/types.js";

const graph: ProcessGraph = {
  nodes: [
    { id: "start", type: "start", name: "Вход", position: { x: 10, y: 20 }, config: {} },
    { id: "end", type: "end", name: "Выход", position: { x: 310, y: 20 }, config: {} },
  ],
  edges: [{ id: "next", source: "start", target: "end", branch: "default" }],
};

test("HTTP rejects stale saves and publications, including a version change between them", async () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const token = "local-draft-test-only";
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    adminToken: token, oidcEnabled: false, mcpEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false }, store);
  try {
    const project = "editor";
    store.createProject({ id: project, name: "Editor" });
    const original = store.createProcess({ name: "Черновик", graph }, project);
    const id = String(original.id);
    assert.match(String(original.draftRevision), /^[0-9a-f]{64}$/);
    assert.equal(store.listProcesses(project)[0]!.draftRevision, original.draftRevision);
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/api/v1/processes/${id}`;
    const send = (method: "PATCH" | "POST" | "GET", data?: unknown, scope = project, key = token) =>
      fetch(base + (method === "POST" ? "/publish" : ""), {
        method, headers: { "content-type": "application/json", "x-agat-admin-token": key, "x-agat-project-id": scope },
        body: JSON.stringify(data),
      });
    const first = { name: "Первый", graph, expectedDraftRevision: original.draftRevision };
    const stale = { ...first, name: "Второй" };
    for (const method of ["PATCH", "POST"] as const) assert.equal((await send(method, first, project, "")).status, 401);
    assert.equal((await send("PATCH", first, "default")).status, 404);
    assert.equal((await send("POST", first, "default")).status, 404);
    for (const value of [null, false, 2, "", "bad", ["a".repeat(64)]]) {
      for (const method of ["PATCH", "POST"] as const) {
        assert.equal((await send(method, { ...first, expectedDraftRevision: value })).status, 400);
      }
    }
    for (const invalid of [null, 42, [], "bad"]) {
      for (const method of ["PATCH", "POST"] as const) assert.equal((await send(method, invalid)).status, 400);
    }
    const saved = await send("PATCH", first);
    assert.equal(saved.status, 200);
    const next = await saved.json() as { draftRevision: string };
    assert.notEqual(next.draftRevision, original.draftRevision);
    for (const method of ["PATCH", "POST"] as const) {
      const denied = await send(method, stale);
      assert.equal(denied.status, 409);
      assert.equal((await denied.json() as { code: string }).code, "PROCESS_DRAFT_CONFLICT");
    }
    const read = await (await send("GET")).json() as { name: string; draftRevision: string; publishedVersion: number };
    assert.equal(read.name, first.name);
    assert.equal(read.draftRevision, next.draftRevision);
    assert.equal(read.publishedVersion, 0);
    const publication = await send("POST", { expectedDraftRevision: next.draftRevision });
    assert.equal(publication.status, 200);
    const version = await publication.json() as { draftRevision: string; publishedVersion: number };
    assert.equal(version.publishedVersion, 1);
    assert.notEqual(version.draftRevision, next.draftRevision);
    assert.equal((await send("PATCH", { ...stale, expectedDraftRevision: next.draftRevision })).status, 409);
    assert.equal((await send("POST", { expectedDraftRevision: next.draftRevision })).status, 409);
    const events = store.listEvents(0, 100, project).filter(event => event.data?.processId === id);
    assert.equal(events.filter(event => event.type === "process.updated").length, 1);
    assert.equal(events.filter(event => event.type === "process.published").length, 1);
    // The CLI and earlier API clients may still omit the precondition.
    assert.equal((await send("PATCH", { name: "Прежний клиент", graph })).status, 200);
    assert.equal((await send("POST")).status, 200);
    assert.equal(store.getProcess(id, project)?.publishedVersion, 2);
    assert.equal(store.getProcessVersion(id, 1, project)?.name, first.name);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test("revisions cover graph, metadata, identity and publication, and an audit error rolls the edit back", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    store.createProject({ id: "another", name: "Another" });
    const second = store.createProcess({ name: "Current", graph }, "another");
    store.updateProcess(String(second.id), { name: "Other", graph }, "another");
    const initial = store.createProcess({ name: "Current", graph });
    const id = String(initial.id);
    assert.notEqual(initial.draftRevision, second.draftRevision);
    const revision = String(initial.draftRevision);
    assert.throws(() => store.updateProcess(id, { name: "Current", graph, expectedDraftRevision: String(second.draftRevision) }), ProcessDraftConflict);
    store.db.exec(`CREATE TRIGGER reject_draft_event BEFORE INSERT ON events
      WHEN NEW.type IN ('process.updated', 'process.published') BEGIN SELECT RAISE(ABORT, 'audit failed'); END;`);
    assert.throws(() => store.updateProcess(id, { name: "Changed", graph, expectedDraftRevision: revision }), /audit failed/);
    assert.throws(() => store.publishProcess(id, "default", revision), /audit failed/);
    assert.deepEqual(store.getProcess(id), initial);
    store.db.exec("DROP TRIGGER reject_draft_event");
    const updated = structuredClone(graph);
    updated.nodes[0]!.position.x++;
    let current = revision;
    for (const change of [{ graph: updated }, { graph: updated, description: "Новая" },
      { graph: updated, description: "Новая", isTemplate: true }]) {
      const saved = store.updateProcess(id, { name: "Current", ...change, expectedDraftRevision: current })!;
      assert.notEqual(saved.draftRevision, current);
      current = String(saved.draftRevision);
    }
    assert.throws(() => store.publishProcess(id, "default", revision), ProcessDraftConflict);
  } finally { store.close(); }
});
