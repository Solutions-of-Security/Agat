import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AgatStore } from "../src/database.js";
import { EXECUTOR, pinned } from "../src/model-connections.js";
import { recordLocalCall } from "./model-evaluation-fixture.js";

const endpoint = "http://127.0.0.1:11434";
const writer = { name: "Writer", role: "Writer", systemPrompt: "Answer concisely." };

function fixture(t: TestContext) {
  const store = new AgatStore(":memory:", {
    seedDemo: false,
    credentialsKey: "test-only-encryption-master-key-123",
    modelEndpoints: [endpoint, "https://openrouter.ai/api/v1"],
  });
  t.after(() => store.close());
  const local = store.modelConnections.create("default", {
    provider: "ollama", name: "Local", model: "alpha", endpoint,
  }, "admin");
  const remote = store.modelConnections.create("default", {
    provider: "openrouter", name: "Cloud", model: "vendor/model", upstream: "vendor",
    inputMicros: 2, outputMicros: 8, maxTokens: 100, budgetMicros: 5000, apiKey: "synthetic-test-key",
  }, "admin");
  const rows = () => store.db.prepare("SELECT id FROM runs").all().length;
  return { store, local, remote, rows };
}

function experimentInput(store: AgatStore, agentId: string, knowledgeCollectionIds: string[] = []) {
  const prompt = store.listPromptRegistry().find((row) => row.agentId === agentId)!;
  const dataset = store.createEvalDataset({
    name: "Regression",
    examples: [{ input: "Question", requiredTerms: ["approved"], knowledgeCollectionIds }],
  });
  return { name: "Candidate", agentId, datasetId: String(dataset.id), promptId: String(prompt.id), promptVersion: 1 };
}

function createTeam(store: AgatStore, id: string) {
  return store.createAgent({
    ...writer, name: "Team", runtime: "langgraph",
    runtimeConfig: {
      profile: "specialist_team_v1", maxIterations: 4, maxHandoffs: 3,
      stateSchema: "specialist_team_state_v1", specialistAgentIds: [id, "collector"],
    },
  });
}

test("editing an agent or adding a specialist cannot move a connection into a worker runtime", (t) => {
  const { store, local } = fixture(t);
  const agent = { ...writer, model: local.reference };
  const id = String(store.createAgent(agent).id);
  assert.throws(() => store.updateAgent(id, { ...agent, runtime: "langgraph" }), /single/);
  assert.equal(store.updateAgent(id, { ...agent, role: "Editor" })?.runtime, "single");
  assert.throws(() => createTeam(store, id), /Специалистам/);
  store.modelConnections.update("default", local.id, { revision: 1, enabled: false }, "admin");
  assert.throws(() => store.updateAgent(id, agent), /отключено/);
});

test("passing a Golden eval cannot break a specialist team by promoting a server connection", (t) => {
  const { store, local } = fixture(t);
  const id = String(store.createAgent({ ...writer, model: "worker-model" }).id);
  createTeam(store, id);
  const input = experimentInput(store, id);
  const experiment = store.createEvalExperiment({ ...input, model: local.reference });
  const candidate = store.leaseServerModel()!;
  store.completeLease(EXECUTOR, recordLocalCall(store,candidate), "approved");
  assert.throws(() => store.promotePrompt(input.promptId, {
    version: 1, experimentId: String(experiment.id),
  }), /Специалистам/);
  assert.equal(store.listAgents().find((agent) => agent.id === id)?.model, "worker-model");
});

test("Golden eval and judge refuse remote inputs before queueing and pin each local revision", (t) => {
  const { store, local, remote, rows } = fixture(t);
  const agentId = String(store.createAgent({ ...writer, model: remote.reference }).id);
  const input = experimentInput(store, agentId);
  assert.throws(() => store.createEvalExperiment(input), /подтверждение/);
  assert.throws(() => store.createEvalExperiment({ ...input, model: pinned(remote) }), /подтверждение/);
  assert.equal(rows(), 0);
  assert.equal(store.db.prepare("SELECT id FROM eval_experiments").all().length, 0);
  const experiment = store.createEvalExperiment({ ...input, model: pinned(local) });
  const id = String(experiment.id);
  assert.equal(experiment.model, local.reference);
  const candidate = store.leaseServerModel()!;
  assert.equal(candidate.agent.model, pinned(local));
  store.completeLease(EXECUTOR, recordLocalCall(store,candidate), "approved");
  assert.throws(() => store.judgeEvalExperiment(id, { model: remote.reference }), /подтверждение/);
  assert.throws(() => store.judgeEvalExperiment(id, { model: "connection:unknown" }), /не найдено/);
  assert.equal(rows(), 1);
  const promotion = { version: 1, experimentId: id };
  assert.equal(store.promotePrompt(input.promptId, promotion)?.activeModel, local.reference);
  const revised = store.modelConnections.update("default", local.id, { revision: 1, enabled: true }, "admin");
  assert.throws(() => store.promotePrompt(input.promptId, promotion), /Версия подключения/);
  assert.throws(() => store.judgeEvalExperiment(id, { model: pinned(local) }), /версия/);
  store.judgeEvalExperiment(id, { model: revised.reference });
  const judge = store.leaseServerModel()!;
  assert.equal(judge.agent.id, "__agat_eval_judge__");
  assert.equal(judge.agent.model, pinned(revised));
});

test("replay checks all variants before queueing and does not inherit consent", (t) => {
  const { store, local, remote, rows } = fixture(t);
  const id = String(store.createAgent({ ...writer, model: remote.reference }).id);
  const source = store.createRun({
    name: "Original", input: "Question", agentIds: [id],
    publicModelContext: [pinned(remote)], approvalRequired: false,
  });
  const original = store.leaseServerModel()!;
  store.completeLease(EXECUTOR, original.leaseId, "approved");
  const variant = { name: "Local", modelOverrides: { [id]: local.reference } };
  assert.throws(() => store.replayRun(source.id, {}), /подтверждение/);
  assert.throws(() => store.replayRun(source.id, {
    variants: [variant, { name: "Remote", modelOverrides: { [id]: remote.reference } }],
  }), /подтверждение/);
  assert.equal(rows(), 1);
  const replay = store.replayRun(source.id, { variants: [variant] })!;
  const lease = store.leaseServerModel()!;
  assert.equal(lease.run.id, replay.runs[0]?.id);
  assert.equal(lease.agent.model, pinned(local));
  store.completeLease(EXECUTOR, lease.leaseId, "answer");
  store.modelConnections.update("default", local.id, { revision: 1, enabled: true }, "admin");
  assert.throws(() => store.replayRun(lease.run.id, {}), /версия/);
  assert.equal(rows(), 2);
});

test("a server model cannot silently drop knowledge during eval or replay", (t) => {
  const { store, local, rows } = fixture(t);
  const agentId = String(store.createAgent(writer).id);
  const collection = store.createKnowledgeCollection({ name: "Evidence", embeddingModel: "embed-model" });
  const knowledgeCollectionIds = [String(collection.id)];
  const input = experimentInput(store, agentId, knowledgeCollectionIds);
  assert.throws(() => store.createEvalExperiment({ ...input, model: local.reference }), /RAG/);
  const source = store.createRun({
    name: "Original", input: "Question", agentIds: [agentId], knowledgeCollectionIds, approvalRequired: false,
  });
  store.cancelRun(source.id);
  assert.throws(() => store.replayRun(source.id, {
    variants: [{ name: "Local", modelOverrides: { [agentId]: local.reference } }],
  }), /RAG/);
  assert.equal(rows(), 1);
});
