import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { AgatStore } from "../src/database.js";
import { createCoordinatorServer } from "../src/server.js";
import { close, listen } from "./helpers/temporal.js";

test("the knowledge download is complete after a failed snapshot and stays in the selected project", async () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  const adminToken = randomUUID();
  const server = createCoordinatorServer({
    ...loadConfig(), authMode: "legacy", host: "127.0.0.1", port: 0, serveWeb: false, adminToken, oidcEnabled: false,
    mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false,
  }, store);
  const prepare = store.db.prepare.bind(store.db);
  try {
    const project = "selected";
    store.createProject({ id: project, name: "Selected" });
    const collection = String(store.createKnowledgeCollection({name: "Documents", embeddingModel: "model"}, project).id);
    store.saveMemory({kind: "episodic", content: "Foreign memory"});
    const csv = Buffer.from("Item,Value\nСевер,42").toString("base64");
    await store.uploadKnowledgeDocument(collection, {name: "Source.csv", mediaType: "text/csv", contentBase64: csv}, project);
    const base = await listen(server);
    const download = () => fetch(base + "/api/v1/knowledge/export", {
      headers: {"x-agat-admin-token": adminToken, "x-agat-project-id": project}, signal: AbortSignal.timeout(5000),
    });
    store.db.prepare = sql => {
      if (sql.includes("FROM knowledge_retrievals")) throw new Error("controlled interruption");
      return prepare(sql);
    };
    const failure = await download();
    assert.equal(failure.ok, false);
    assert.equal(failure.headers.get("content-disposition"), null);
    assert.equal((await failure.text()).includes(csv), false);
    store.db.prepare = prepare;
    store.saveMemory({kind: "episodic", content: "After failure"}, project);
    const response = await download();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-disposition") ?? "", /agat-knowledge-selected\.json/);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(Number(response.headers.get("content-length")), bytes.length);
    const payload = JSON.parse(bytes.toString("utf8"));
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.project.id, project);
    assert.equal(payload.collections.length, 1);
    const [doc] = payload.collections[0].documents;
    assert.equal(doc.originalBase64, csv);
    assert.match(doc.content, /Север/);
    assert.equal(createHash("sha256").update(doc.content).digest("hex"), doc.contentSha256);
    assert.equal(doc.chunks.length, 1);
    const [chunk] = doc.chunks;
    assert.equal(chunk.content, doc.content.slice(chunk.charStart, chunk.charEnd));
    assert.match(chunk.content, /Север/);
    assert.equal(createHash("sha256").update(chunk.content).digest("hex"), chunk.contentSha256);
    assert.equal(payload.memory.length, 1);
    assert.equal(payload.memory[0].content, "After failure");
    assert.deepEqual(payload.retrievals, []);
  } finally {
    store.db.prepare = prepare;
    await close(server);
    store.close();
  }
});
