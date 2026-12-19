import { createHash } from "node:crypto";
import { BusinessReportDecisionError } from "./business-report-decisions.js";
import type { AgatStore } from "./database.js";
import { getInternalReportPack, type ProcessPackHistoryEntry } from "./process-packs.js";
import { releaseTarget, type ReleasePreview, type ReleaseTarget } from "./process-pack-release.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { DatabaseValue, SyncDatabase } from "./sync-database.js";

export interface PackGoldenInput extends ReleaseTarget {
  candidateSha256: string;
  experiments: Record<string, string>;
}

type State = Record<string, unknown>;
type ReadGates = (experiment: Record<string, DatabaseValue>) => State;
type Finding = "unavailable" | "pending" | "coverage" | "failed" | "passed";
type RoleGate = { role: string; status: Finding; examples: number; evidenceSha256: string | null };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const record = (v: unknown): v is State => !!v && typeof v === "object" && !Array.isArray(v);
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export function packGoldenInput(raw: unknown): PackGoldenInput {
  const invalid = () => new BusinessReportDecisionError("pack_evidence", "Укажите выпуск, проверяемую конфигурацию и отдельный эксперимент для каждой роли.");
  if (!record(raw) || Object.keys(raw).length !== 4 || !sha(raw.candidateSha256) || !record(raw.experiments)) throw invalid();
  const target = releaseTarget({version: raw.version, manifestSha256: raw.manifestSha256});
  const {roles} = getInternalReportPack(target.version);
  const experiments: Record<string, string> = {};
  for (const { id } of roles) {
    const value = raw.experiments[id];
    if (!Object.hasOwn(raw.experiments, id) || typeof value !== "string"
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)) throw invalid();
    experiments[id] = value;
  }
  if (Object.keys(raw.experiments).length !== roles.length || new Set(Object.values(experiments)).size !== roles.length) throw invalid();
  return { ...target, candidateSha256: raw.candidateSha256, experiments };
}

// Bind the terminal worker response to the exact attempt. Historic
// experiments remain readable, but cannot certify a new release.
export function reportEvaluationStamp(stage: State, outputSha256: string, metrics: string, model: unknown): string {
  return digest(["report.completion.v1", stage.project_id, stage.run_id, stage.id, stage.lease_id,
    stage.node_id, stage.attempt, stage.agent_id, stage.agent_snapshot_json, stage.routing_json,
    stage.stage_input, outputSha256, metrics, model]);
}

function currentKnowledge(raw: unknown, ids: string[], fingerprint: unknown) {
  if (typeof raw !== "string" || !sha(fingerprint)) return false;
  try {
    const snapshot = parseStrictJsonText(raw);
    return record(snapshot) && snapshot.fingerprint === fingerprint && Array.isArray(snapshot.collectionIds)
      && identicalCollections(JSON.stringify(snapshot.collectionIds), ids);
  } catch { return false; }
}

function hasReceipt(row: State, project: string, outputSha256: string, model: string): boolean {
  if (!row.node_id || !row.lease_id || typeof row.metrics_json !== "string" || typeof row.receipt !== "string"
    || Number(row.completions) !== 1 || row.stage_input !== null) return false;
  const metrics = parseStrictJsonText(row.metrics_json);
  const end = parseStrictJsonText(row.receipt);
  return record(end) && record(metrics) && metrics.model === model && typeof metrics.modelCalls === "number"
    && Number.isSafeInteger(metrics.modelCalls) && metrics.modelCalls > 0
    && end.reportEvaluationSha256 === reportEvaluationStamp({ ...row, project_id:project, id:row.stage_id },
      outputSha256, row.metrics_json, model);
}

// Capture the immutable case as queued, including the reference and scoring threshold.
export function reportCaseStamp(experiment: unknown, run: unknown, threshold: unknown, example: State) {
  return digest(["report.example.v1", experiment, run, threshold, example.dataset_id, example.dataset_version, example.id,
    example.position, example.name, example.input, example.reference_output, example.required_terms_json,
    example.forbidden_terms_json, example.knowledge_collection_ids_json]);
}

function verifiedCase(db: SyncDatabase, row: State, experiment: State, item: State): boolean {
  if (typeof row.queued !== "string" || Number(row.assignments) !== 1 || typeof row.run_id !== "string") return false;
  const queue = parseStrictJsonText(row.queued);
  if (!record(queue) || queue.experimentId !== experiment.id || queue.exampleId !== row.example_id
    || queue.reportCaseSha256 !== reportCaseStamp(experiment.id, row.run_id, experiment.min_quality_score, {
      ...row, id:row.example_id, input:item.input, reference_output:item.referenceOutput, knowledge_collection_ids_json:row.required_ids,
    })) return false;
  if (item.qualitySource !== "deterministic") return item.qualitySource === "human" || item.qualitySource === "model_judge";
  // The default eval store may cache deterministic scores. Recompute them
  // from the same answer, including the suffix omitted by detailed views.
  const text = item.outputTruncated
    ? db.prepare("SELECT output FROM stages WHERE id=? AND run_id=?").get(String(row.stage_id),row.run_id)?.output
    : item.output;
  const required = parseStrictJsonText(String(row.required_terms_json));
  const forbidden = parseStrictJsonText(String(row.forbidden_terms_json));
  if (typeof text !== "string" || !Array.isArray(required) || !Array.isArray(forbidden)) return false;
  const total = required.length + forbidden.length;
  const normalized = (s: string) => s.normalize("NFKC").toLocaleLowerCase("ru").replace(/\s+/g, " ").trim();
  const output = normalized(text);
  if (!total || !output || ![...required, ...forbidden].every(value => typeof value === "string" && normalized(value))) return false;
  const correct = required.filter(s => output.includes(normalized(s))).length + forbidden.filter(s => !output.includes(normalized(s))).length;
  return item.qualityScore === Math.round(correct / total * 10_000) / 100;
}

function scoreEvent(db: SyncDatabase, project: string, item: State, kind: "human" | "model_judge") {
  const run = kind === "human" ? item.runId : item.judgeRunId;
  const event = kind === "human" ? "eval.human_review.created" : "eval.judge.review.created";
  if (typeof run !== "string") return null;
  const receipt = db.prepare(`SELECT data_json FROM events WHERE project_id = ?
    AND run_id = ? AND type = ? AND stage_id IS NULL ORDER BY id DESC LIMIT 1`).get(project, run, event);
  if (typeof receipt?.data_json !== "string") return null;
  const data = parseStrictJsonText(receipt.data_json);
  return record(data) && data.itemId === item.id && data.overallScore === item.qualityScore ? data : null;
}

function verifiedReview(db: SyncDatabase, project: string, item: State): boolean {
  if (item.qualitySource === "human") return scoreEvent(db, project, item, "human") !== null;
  if (item.judgeRunId === null) return item.qualitySource === "deterministic";
  if (item.qualitySource !== "model_judge" || typeof item.judgeRunId !== "string" || !Array.isArray(item.reviews)
    || item.judgeStatus !== "completed" || item.judgeError) return false;
  const review: unknown = item.reviews.find((v: unknown) => record(v) && v.kind === "model_judge" && v.runId === item.judgeRunId);
  if (!record(review) || !sha(review.rawOutputSha256) || typeof review.model !== "string"
    || review.overallScore !== item.qualityScore) return false;
  if (scoreEvent(db, project, item, "model_judge")?.rawOutputSha256 !== review.rawOutputSha256) return false;
  const stages = db.prepare(`SELECT r.input, s.id AS stage_id, s.run_id, s.node_id, s.lease_id, s.attempt, s.agent_id, s.stage_input,
      s.metrics_json, s.agent_snapshot_json, s.routing_json, s.output, ev.data_json AS receipt, 1 AS completions
    FROM stages s JOIN runs r ON s.run_id = r.id
    JOIN events ev ON ev.run_id = r.id AND ev.stage_id = s.id AND ev.project_id = r.project_id
      AND ev.type = 'stage.completed' AND ev.node_id = s.node_id
    WHERE r.project_id = ? AND r.id = ? AND r.status = 'completed' AND r.replay_of_run_id IS NULL
      AND s.agent_id = '__agat_eval_judge__' AND s.status = 'completed' LIMIT 2`).all(project, item.judgeRunId);
  const row = stages[0];
  if (stages.length !== 1 || !row || typeof row.output !== "string"
    || createHash("sha256").update(row.output).digest("hex") !== review.rawOutputSha256) return false;
  const task = parseStrictJsonText(String(row.input));
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  if (!record(task) || !record(task.truncated) || !record(task.hashes) || item.outputTruncated
    || task.truncated.input !== false || task.truncated.referenceOutput !== false || task.truncated.candidateOutput !== false
    || task.example !== item.name || task.input !== item.input || task.referenceOutput !== item.referenceOutput
    || task.candidateOutput !== item.output || task.hashes.candidateSha256 !== item.outputSha256
    || task.hashes.inputSha256 !== hash(String(item.input))
    || task.hashes.referenceSha256 !== hash(String(item.referenceOutput))) return false;
  const snapshot = parseStrictJsonText(String(row.agent_snapshot_json));
  const route = row.routing_json === null ? null : parseStrictJsonText(String(row.routing_json));
  return record(snapshot) && snapshot.source === "model_judge" && snapshot.model === review.model
    && (route === null || (record(route) && route.selectedModel === review.model))
    && hasReceipt(row,project,review.rawOutputSha256,review.model);
}

function identicalCollections(raw: unknown, ids: string[]) {
  if (typeof raw !== "string") return false;
  const values = parseStrictJsonText(raw);
  return Array.isArray(values) && values.length === ids.length && new Set(values).size === ids.length
    && values.every(id => typeof id === "string" && ids.includes(id));
}

// An aggregate pass applies to a role only if the complete dataset still
// corresponds one-to-one to its actual runs, with the pinned model and sources.
function roleGate(db: SyncDatabase, project: string, { manifest, installation }: ProcessPackHistoryEntry,
  spec: ProcessPackHistoryEntry["manifest"]["roles"][number], id: string, readGates: ReadGates): RoleGate {
  const role = spec.id;
  const reject = (status: Finding): RoleGate => ({role, status, examples: 0, evidenceSha256: null});
  const agent = installation.agentIds[role]!;
  const experiment = db.prepare(`SELECT e.* FROM eval_experiments e
    JOIN eval_datasets d ON d.project_id = e.project_id AND d.id = e.dataset_id
    JOIN prompt_registry p ON p.project_id = e.project_id AND p.id = e.prompt_id AND p.agent_id = e.agent_id
    WHERE e.project_id = ? AND e.id = ? AND e.agent_id = ? AND e.model = ?
      AND e.prompt_version = 1 AND p.active_version = e.prompt_version AND p.active_model = e.model`)
    .get(project, id, agent, installation.model);
  if (!experiment) return reject("unavailable");
  if (experiment.status !== "completed") return reject(experiment.status === "failed" || experiment.status === "cancelled" ? "failed" : "pending");
  const examples = db.prepare(`SELECT ex.id AS example_id, ex.knowledge_collection_ids_json AS required_ids,
      ex.dataset_id, ex.dataset_version, ex.name, ex.position, ex.required_terms_json, ex.forbidden_terms_json,
      (SELECT COUNT(*) FROM events ev WHERE ev.run_id = r.id AND ev.type = 'eval.candidate.queued') AS assignments,
      (SELECT ev.data_json FROM events ev WHERE ev.run_id = r.id AND ev.type = 'eval.candidate.queued'
        AND ev.project_id = r.project_id LIMIT 1) AS queued,
      i.id, r.id AS run_id, r.knowledge_collection_ids_json AS run_ids,
      s.node_id, s.lease_id, s.attempt, s.agent_id, s.stage_input, s.metrics_json,
      (SELECT COUNT(*) FROM events ev WHERE ev.stage_id = s.id AND ev.run_id = r.id AND ev.type = 'stage.completed') AS completions,
      (SELECT ev.data_json FROM events ev WHERE ev.stage_id = s.id AND ev.run_id = r.id AND ev.type = 'stage.completed'
        AND ev.project_id = r.project_id AND ev.node_id = s.node_id LIMIT 1) AS receipt,
      (SELECT COUNT(*) FROM stages s2 WHERE s2.run_id = r.id) AS stages,
      s.agent_snapshot_json, s.routing_json, s.id AS stage_id
    FROM eval_examples ex
    LEFT JOIN eval_experiment_items i ON i.example_id = ex.id AND i.experiment_id = ?
    LEFT JOIN runs r ON r.id = i.run_id AND r.project_id = ? AND r.replay_of_run_id IS NULL AND r.status = 'completed' AND r.input = ex.input
      AND r.evaluation_group_id = i.experiment_id
    LEFT JOIN stages s ON s.run_id = r.id AND s.agent_id = ? AND s.status = 'completed'
    WHERE ex.dataset_id = ? AND ex.dataset_version = ?
    ORDER BY ex.position LIMIT 201`).all(id, project, agent, String(experiment.dataset_id), Number(experiment.dataset_version));
  if (examples.length < 1 || examples.length > 200
    || new Set(examples.map(row => row.example_id)).size !== examples.length
    || new Set(examples.map(row => row.run_id)).size !== examples.length) return reject("coverage");
  if (examples.some(row => !row.stage_id || !row.run_id || Number(row.stages) !== 1)) return reject("coverage");
  const state = readGates(experiment as Record<string, DatabaseValue>);
  if (!record(state.gates) || state.gates.overall !== "pass" || state.gates.completion !== "pass"
    || state.gates.knowledge !== "pass" || state.gates.quality !== "pass") return reject("failed");
  const items = state.items;
  if (!Array.isArray(items) || items.length !== examples.length) return reject("coverage");
  const ids = installation.knowledgeCollectionIds;
  if (!currentKnowledge(experiment.knowledge_snapshot_json, ids, state.currentKnowledgeFingerprint)) return reject("coverage");
  const evidence: unknown[] = [];
  let sample = false;
  for (const row of examples) {
    const item = items.find((i: unknown) => record(i) && i.id === row.id) as unknown;
    if (!record(item)
      || item.exampleId !== row.example_id || item.runId !== row.run_id || item.runStatus !== "completed"
      || !sha(item.outputSha256) || !Array.isArray(item.reviews) || typeof item.qualityScore !== "number"
      || !Number.isFinite(item.qualityScore) || item.qualityScore < 0 || item.qualityScore > 100) return reject("coverage");
    try {
      if (!verifiedCase(db, row, experiment, item)) return reject("coverage");
      if (!verifiedReview(db, project, item)) return reject("pending");
      const snapshot = parseStrictJsonText(String(row.agent_snapshot_json));
      const route = row.routing_json === null ? null : parseStrictJsonText(String(row.routing_json));
      if (!record(snapshot) || snapshot.id !== agent || snapshot.source !== "evaluation" || snapshot.runtime !== "single"
        || snapshot.registryPromptId !== experiment.prompt_id || snapshot.registryPromptVersion !== 1
        || snapshot.name !== manifest.name + " · " + spec.name || snapshot.role !== spec.responsibility
        || snapshot.systemPrompt !== spec.systemPrompt || snapshot.model !== installation.model
        || !hasReceipt(row, project, item.outputSha256, installation.model)
        || !record(snapshot.runtimeConfig) || snapshot.runtimeConfig.profile !== "tool_loop_v1"
        || snapshot.runtimeConfig.maxIterations !== (manifest.profile?.maxIterations ?? 3)
        || (route !== null && (!record(route) || route.selectedModel !== installation.model))
        || !identicalCollections(row.required_ids, ids) || !identicalCollections(row.run_ids, ids)) return reject("coverage");
    } catch { return reject("coverage"); }
    if (item.input === manifest.sample.input && item.referenceOutput === manifest.sample.expected) {
      if (!(item.qualityScore >= Number(experiment.min_quality_score))) return reject("coverage");
      sample = true;
    }
    evidence.push([row.example_id, row.id, row.run_id, row.stage_id, item.input, item.referenceOutput, row.agent_snapshot_json,
      row.routing_json, item.outputSha256, item.requiredTerms, item.forbiddenTerms, item.qualityScore, item.qualitySource,
      item.reviews.map((review: unknown) => record(review) ? review.id : null)]);
  }
  if (!sample) return reject("coverage");
  const evidenceSha256 = digest(["report.role.v1", project, role, id, experiment.dataset_id, experiment.dataset_version,
    experiment.prompt_id, experiment.prompt_version, experiment.min_quality_score, state.currentKnowledgeFingerprint, evidence]);
  return {role, status: "passed", examples: examples.length, evidenceSha256};
}

export function checkPackGolden(store: AgatStore, project: string, input: PackGoldenInput, preview: ReleasePreview, readGates: ReadGates) {
  if (preview.candidateSha256 !== input.candidateSha256 || preview.version !== input.version
    || preview.manifestSha256 !== input.manifestSha256) {
    throw new BusinessReportDecisionError("pack_changed", "Изменились условия проверки выпуска. Повторите проверку.", 409);
  }
  const manifest = getInternalReportPack(input.version);
  const installation = store.getProcessPackInstallation(manifest.id, project, input.version);
  if (!installation) throw new BusinessReportDecisionError("pack_changed", "Установка изменилась.", 409);
  const roles = manifest.roles.map(role => roleGate(store.db, project, {manifest, installation}, role, input.experiments[role.id]!, readGates));
  const goldenSha256 = roles.length && roles.every(r => r.status === "passed" && r.evidenceSha256)
    ? digest(["report.golden.v1", input.candidateSha256, roles]) : null;
  return {preview, roles, goldenSha256};
}

export type PackGoldenResult = ReturnType<typeof checkPackGolden>;
