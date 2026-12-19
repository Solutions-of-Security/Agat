import assert from "node:assert/strict";
import type { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";

export const pack = getInternalReportPack();
export const target = { version: pack.version, manifestSha256: pack.manifestSha256 };

export function goldenFixture(store: AgatStore, options: {
  input?: string; referenceOutput?: string; differentKnowledge?: boolean; deferScoring?: boolean; missingTerms?: boolean;
  metrics?: {model?:string; modelCalls?:number}; differentRole?: boolean; repeat?: boolean; longOutput?: boolean;
} = {}) {
  const model = pack.defaults.model;
  const installation = store.installProcessPack(pack.id, {...target, model}).installation!;
  const node = store.registerNode({name: "sample-worker", platform: "test", enrollmentToken: "test", models: [model],
    embeddingModels: [pack.defaults.embeddingModel]}).id;
  for (let job = store.leaseKnowledgeEmbedding(node); job; job = store.leaseKnowledgeEmbedding(node)) {
    store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
  }
  const sample = {
    name: "Sample", input: options.input ?? pack.sample.input, referenceOutput: options.referenceOutput ?? pack.sample.expected,
    requiredTerms: ["SUPPORT-DEMO v1", "REPORT-DEMO v1"],
    knowledgeCollectionIds: options.differentKnowledge ? [] : installation.knowledgeCollectionIds,
  };
  const dataset = store.createEvalDataset({ name: "Report baseline",
    examples: options.repeat ? [sample, {...sample, name:"Second"}] : [sample] });
  const experiments: Record<string, string> = {};
  const items: Record<string, string> = {};
  const output = (options.longOutput ? "A".repeat(120_000) + "\n" : "")
    + (options.missingTerms ? "No references" : pack.sample.expected + "\nSUPPORT-DEMO v1, REPORT-DEMO v1");
  for (const role of pack.roles) {
    const agentId = installation.agentIds[role.id]!;
    const promptId = String(store.listPromptRegistry().find(p => p.agentId === agentId)!.id);
    const setRole = (text: string) => store.updateAgent(agentId, {
      name: pack.name + " · " + role.name, role: text, systemPrompt: role.systemPrompt, model,
    });
    if (options.differentRole) setRole("Different responsibility");
    const experiment = store.createEvalExperiment({ name: "Example " + role.id, datasetId: String(dataset.id),
      datasetVersion: 1, agentId, promptId, promptVersion: 1, model, minQualityScore: options.repeat ? 50 : 100 });
    if (options.differentRole) setRole(role.responsibility);
    for (let i=0; i<(options.repeat ? 2 : 1); ++i) {
      const task = store.leaseNext(node);
      assert.equal(task?.agent.id, agentId);
      store.completeLease(node, task!.leaseId, options.repeat && !i ? "No references" : output, [],
        options.metrics ?? {model, modelCalls:1});
    }
    experiments[role.id] = String(experiment.id);
    items[role.id] = (experiment.items as {id: string}[])[0]!.id;
    if (!options.deferScoring) store.getEvalExperiment(String(experiment.id));
  }
  const preview = store.previewPackRelease(target);
  assert.ok(preview.candidateSha256);
  return { installation, output, node, items, command: {...target, candidateSha256: preview.candidateSha256, experiments} };
}
