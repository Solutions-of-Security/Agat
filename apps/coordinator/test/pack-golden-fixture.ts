import assert from "node:assert/strict";
import type { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";

export const pack = getInternalReportPack();
export const target = { version: pack.version, manifestSha256: pack.manifestSha256 };

export function goldenFixture(store: AgatStore, options: {
  project?:string; model?:string; region?:string; residencyDomain?:string;
  input?: string; referenceOutput?: string; differentKnowledge?: boolean; deferScoring?: boolean; missingTerms?: boolean;
  metrics?: {model?:string; modelCalls?:number}; differentRole?: boolean; repeat?: boolean; longOutput?: boolean;
} = {}) {
  const project = options.project ?? "default";
  const model = options.model ?? pack.defaults.model;
  const installation = store.installProcessPack(pack.id, {...target, model}, project).installation!;
  const node = store.registerNode({name: "sample-worker", platform: "test", enrollmentToken: "test", models: [model],
    embeddingModels: [pack.defaults.embeddingModel], region:options.region, residencyDomain:options.residencyDomain}).id;
  for (let job = store.leaseKnowledgeEmbedding(node); job; job = store.leaseKnowledgeEmbedding(node)) {
    store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
  }
  const sample = {
    name: "Sample", input: options.input ?? pack.sample.input, referenceOutput: options.referenceOutput ?? pack.sample.expected,
    requiredTerms: ["SUPPORT-DEMO v1", "REPORT-DEMO v1"],
    knowledgeCollectionIds: options.differentKnowledge ? [] : installation.knowledgeCollectionIds,
  };
  const dataset = store.createEvalDataset({ name: "Report baseline",
    examples: options.repeat ? [sample, {...sample, name:"Second"}] : [sample] }, project);
  const experiments: Record<string, string> = {};
  const items: Record<string, string> = {};
  const output = (options.longOutput ? "A".repeat(120_000) + "\n" : "")
    + (options.missingTerms ? "No references" : pack.sample.expected + "\nSUPPORT-DEMO v1, REPORT-DEMO v1");
  for (const role of pack.roles) {
    const agentId = installation.agentIds[role.id]!;
    const promptId = String(store.listPromptRegistry(project).find(p => p.agentId === agentId)!.id);
    const setRole = (text: string) => store.updateAgent(agentId, {
      name: pack.name + " · " + role.name, role: text, systemPrompt: role.systemPrompt, model,
    }, project);
    if (options.differentRole) setRole("Different responsibility");
    const experiment = store.createEvalExperiment({ name: "Example " + role.id, datasetId: String(dataset.id),
      datasetVersion: 1, agentId, promptId, promptVersion: 1, model, minQualityScore: options.repeat ? 50 : 100 }, project);
    if (options.differentRole) setRole(role.responsibility);
    for (let i=0; i<(options.repeat ? 2 : 1); ++i) {
      const task = store.leaseNext(node);
      assert.equal(task?.agent.id, agentId);
      store.completeLease(node, task!.leaseId, options.repeat && !i ? "No references" : output, [],
        options.metrics ?? {model, modelCalls:1});
    }
    experiments[role.id] = String(experiment.id);
    items[role.id] = (experiment.items as {id: string}[])[0]!.id;
    if (!options.deferScoring) store.getEvalExperiment(String(experiment.id), project);
  }
  const preview = store.previewPackRelease(target, project);
  assert.ok(preview.candidateSha256);
  return { installation, output, node, items, command: {...target, candidateSha256: preview.candidateSha256, experiments} };
}

export function sampleRun(store: AgatStore, { node, installation }: Pick<ReturnType<typeof goldenFixture>, "node" | "installation">,
  options: {input?:string; answer?:string; skipSearch?:boolean; model?:string; calls?:number; citations?:string; reject?:boolean;
    project?:string; context?:import("../src/scenario-preflight.js").ScenarioPreflightContext;
    beforeLease?:(runId:string)=>void; afterLease?:(runId:string)=>void; deferVote?:boolean; saveOutputs?:boolean} = {}) {
  const project = options.project ?? "default";
  const task = store.startProcess(installation.processId, {input: options.input ?? pack.sample.input, startMode:"now",
    version: installation.processVersion, ...(options.saveOutputs ? {resultDestination:"artifacts" as const, artifactPath:"reports"}
      : {resultDestination:"history" as const})}, project, options.context);
  assert.ok(task && typeof task.runId === "string");
  const {runId} = task;
  options.beforeLease?.(runId);
  const summary = "Учебные данные за июль и август 2026. " + pack.sample.expected;
  for (const role of pack.roles) {
    const lease = store.leaseNext(node);
    assert.ok(lease && lease.agent.id === installation.agentIds[role.id]);
    if (role.id === "researcher") options.afterLease?.(runId);
    if (!options.skipSearch) store.searchKnowledge(node, lease.leaseId, {queries:[{
      embeddingModel:pack.defaults.embeddingModel, collectionIds:installation.knowledgeCollectionIds, vector:[1,0]
    }]});
    const response = role.id === "reviewer" ? (options.answer ?? summary) + " " + (options.citations ?? "[K5, K6]") :
      role.responsibility + (role.id === "researcher" ? " [K1/K2]" : " [K3] [K4]");
    store.completeLease(node, lease.leaseId, response, [], {model:options.model ?? installation.model, modelCalls:options.calls ?? 1});
  }
  const vote = store.db.prepare("SELECT id FROM stages WHERE run_id=? AND status='waiting_approval'").get(runId);
  assert.ok(vote && typeof vote.id === "string");
  if (!options.deferVote) store.decideApproval(vote.id, !options.reject, project);
  return runId;
}
