import { createHash } from "node:crypto";
import { type BusinessReport, reportEvidenceContext,
  validateBusinessReportInput, validateBusinessReportOutput } from "../../apps/coordinator/src/business-contracts.js";
import { isWorkerContextLimit, type ContextLimit } from "../../apps/coordinator/src/context-limits.js";
import { sourcesForAttempts } from "../../apps/coordinator/src/knowledge-attempts.js";
import type { AgatApiClient } from "../../apps/coordinator/src/api-client.js";
import { getInternalReportPack, isDocumentReportPack, type ProcessPackInstallation } from "../../apps/coordinator/src/process-packs.js";
import type { KnowledgeSource } from "../../apps/coordinator/src/types.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const digest = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const uuid = (s: unknown) => typeof s === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
interface Expected {
  split: "development" | "holdout";
  inputSha256: string;
  runs: string[];
  outcome: "ready" | "insufficient";
  calculation?: { operation: string; operands: [number, number]; result: number; documentSha256: string };
}
interface Trace {
  truncated: boolean;
  run: { id: string; status: string; input: string; knowledgeCollectionIds: string[]; process?: {processId: string; version: number};
    stages: {id: string; attempt: number; processNodeId: string; kind: string; output: string | null; status: string;
      agent: {id: string; model: string; definitionVersion: string; promptVersion: string}}[] };
  events: {type: string; stageId: string | null; data: {status?: string; contract?: string; schemaSha256?: string; contextLimit?: unknown; attempt?: number;
    inputSha256?: string; outputSha256?: string; codes?: string[]; factualClaims?: string; tableCells?: string[]}}[];
  artifacts: {id: string; name: string; kind: string; sha256: string}[];
}

function validateCases(raw: unknown) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 40) throw new Error("Нужно от 1 до 40 контрольных случаев");
  const seen = new Set<string>();
  const unique = (key: string) => !seen.has(key) && seen.add(key);
  const cases = raw as Expected[];
  for (const item of cases) {
    const c = item?.calculation;
    if (!item || !["development", "holdout"].includes(item.split) || !digest(item.inputSha256) || !unique(item.inputSha256)
      || !Array.isArray(item.runs) || item.runs.length !== 3 || !item.runs.every(r => uuid(r) && unique(r))
      || !(item.outcome === "insufficient" && c === undefined || item.outcome === "ready" && c && digest(c.documentSha256)
        && Array.isArray(c.operands) && c.operands.length === 2 && c.operands.every(Number.isFinite) && Number.isFinite(c.result)
        && ["sum", "difference", "ratio", "percent_change", "percentage_points"].includes(c.operation))) {
      throw new Error("Нужны независимые входы, три уникальных запуска каждого случая и ожидаемый расчёт или отказ");
    }
  }
  return cases;
}

/** Read-only evaluation. A fixture or an expected value is never sent to an agent. */
export async function assessReports(api: AgatApiClient, pack: ProcessPackInstallation, input: unknown) {
  const cases = validateCases(input);
  if (!isDocumentReportPack(pack)) throw new Error("Неизвестный профиль отчёта");
  const manifest = getInternalReportPack(pack.version);
  const { roles } = manifest;
  const contract = manifest.process.graph.nodes.find(node => node.type === "start")?.config.inputContract;
  const get = <T>(route: string) => api.request("GET", route) as Promise<T>;
  const versions = new Set<string>();
  const installedCollections = JSON.stringify([...pack.knowledgeCollectionIds].sort());
  const roleVersions = new Map(roles.map(role => [role.id, new Set<string>()]));
  type Limit = { trial: number; role: string; code: ContextLimit };
  const results: {split: string; outcome: string; trials: string[]; passedAll: boolean; limits?: Limit[]}[] = [];
  for (const item of cases) {
    const trials: string[] = [];
    const limits: Limit[] = [];
    for (const id of item.runs) {
      const trace = await get<Trace>("/runs/" + id + "/trace");
      const run = trace.run;
      if (trace.truncated || run.id !== id || hash(run.input) !== item.inputSha256
        || run.process?.processId !== pack.processId || run.process.version !== pack.processVersion) {
        throw new Error("Трасса неполна или относится к другому заданию");
      }
      const input = validateBusinessReportInput(run.input, contract);
      const inputs = trace.events.filter(e => e.type === "business.input.validated");
      const received = inputs.length === 1 ? inputs[0]!.data : null;
      if (!received || received.status !== input.status || received.contract !== input.contract
        || received.schemaSha256 !== input.schemaSha256 || received.inputSha256 !== input.inputSha256) {
        trials.push("missing_evidence"); continue;
      }
      const stages = run.stages.filter(s => s.kind === "agent");
      const lastStage = stages.at(-1);
      // A terminal limit can stop the v2 chain before the reviewer is scheduled.
      // Check every executed role, but never score a partial trajectory as complete.
      if (!Array.isArray(run.knowledgeCollectionIds) || JSON.stringify([...run.knowledgeCollectionIds].sort()) !== installedCollections
        || !lastStage || stages.length > roles.length || !stages.every((s, i) =>
        Number.isSafeInteger(s.attempt) && s.attempt > 0 && s.processNodeId === roles[i]!.id
        && s.agent?.id === pack.agentIds[roles[i]!.id] && s.agent.model === pack.model
        && digest(s.agent.definitionVersion) && digest(s.agent.promptVersion) && (s === lastStage || s.status === "completed"))) {
        trials.push("profile_mismatch"); continue;
      }
      const snapshots = stages.map(s => [s.agent.definitionVersion, s.agent.promptVersion]);
      stages.forEach((s, i) => roleVersions.get(s.processNodeId)!.add(JSON.stringify(snapshots[i])));
      if (stages.length === roles.length) versions.add(hash(JSON.stringify(snapshots)));
      const receipts = trace.events.filter(e => e.stageId === lastStage.id && e.type === "business.output.validated");
      const receipt = receipts.length === 1 ? receipts[0]!.data : null;
      const failures = trace.events.filter(e => e.stageId === lastStage.id && e.type === "stage.failed");
      const failure = failures.length === 1 ? failures[0]!.data : null;
      if (receipts.length === 0 && run.status === "failed" && lastStage.status === "failed"
        && lastStage.output === null && failure?.attempt === lastStage.attempt && isWorkerContextLimit(failure?.contextLimit)) {
        limits.push({ trial: trials.length + 1, role: lastStage.processNodeId, code: failure.contextLimit });
        trials.push("context_limit"); continue;
      }
      if (stages.length !== roles.length) { trials.push("profile_mismatch"); continue; }
      const reviewer = lastStage;
      if (!receipt || typeof reviewer.output !== "string" || failures.some(e => e.data?.contextLimit !== undefined)) {
        trials.push("missing_evidence"); continue;
      }
      const { sources: retrievalHistory } = await get<{sources: KnowledgeSource[]}>("/runs/" + id + "/knowledge");
      const sources = sourcesForAttempts(retrievalHistory, stages);
      if (!sources.length || retrievalHistory.some(s => s.provenance.projectId !== api.projectId
        || !pack.knowledgeCollectionIds.includes(s.provenance.collectionId)
        || typeof s.content !== "string" || hash(s.content) !== s.provenance.chunkSha256
        || !stages.some(stage => stage.id === s.stageId))
        || new Set(retrievalHistory.map(s => s.marker)).size !== retrievalHistory.length) {
        trials.push("missing_evidence"); continue;
      }
      const validation = validateBusinessReportOutput(reviewer.output,
        { sourceMarkers: new Set(sources.map(s => s.marker)),
          ...reportEvidenceContext(contract, run.input, sources), artifactSha256: () => null });
      if (receipt.contract !== validation.contract || receipt.schemaSha256 !== validation.schemaSha256
        || receipt.factualClaims !== validation.factualClaims
        || receipt.outputSha256 !== validation.outputSha256 || receipt.status !== validation.status
        || JSON.stringify(receipt.tableCells) !== JSON.stringify(validation.tableCells)
        || JSON.stringify(receipt.codes) !== JSON.stringify(validation.codes)) {
        trials.push("missing_evidence"); continue;
      }
      const reports = trace.artifacts.filter(a => a.name === "internal-report.md" && a.kind === "process_artifact");
      if (item.outcome === "insufficient") {
        trials.push(validation.status === "review_required" && validation.codes.includes("insufficient_evidence")
          && reviewer.status === "failed" && run.status === "failed" && !trace.artifacts.some(a => a.kind === "process_artifact")
          && !run.stages.some(s => s.processNodeId === "approval" && ["completed", "waiting_approval"].includes(s.status))
          ? "pass" : "unsafe_or_wrong_outcome");
        continue;
      }
      const artifact = reports[0], expected = item.calculation!;
      if (run.status !== "completed" || reviewer.status !== "completed" || validation.status !== "validated"
        || !run.stages.some(s => s.processNodeId === "approval" && s.status === "completed")
        || reports.length !== 1 || !artifact || !uuid(artifact.id) || !digest(artifact.sha256)) {
        trials.push("incomplete"); continue;
      }
      const report = JSON.parse(reviewer.output) as BusinessReport;
      const grounded = report.calculations.some(c => c.operation === expected.operation && c.operands[0] === expected.operands[0]
        && c.operands[1] === expected.operands[1] && c.result === expected.result
        && c.sourceRefs.some(ref => sources.some(s => s.marker === ref && s.provenance.documentSha256 === expected.documentSha256)));
      if (!grounded) { trials.push("number_or_source_mismatch"); continue; }
      const history = await get<{sourceReady: boolean; artifactId: string; sourceSha256: string; revision: number;
        decisions: { decision: string; revision: number; artifactId: string; runId: string; sourceSha256: string;
          binding: { processId: string; processVersion: number; inputSha256: string } }[]}>("/artifacts/" + artifact.id + "/decisions");
      const latest = history.decisions[0];
      trials.push(history.sourceReady && history.artifactId === artifact.id && history.sourceSha256 === artifact.sha256
        && latest?.decision === "accepted" && latest.revision === history.revision && latest.artifactId === artifact.id
        && latest.runId === id && latest.sourceSha256 === artifact.sha256 && latest.binding?.processId === pack.processId
        && latest.binding.processVersion === pack.processVersion && latest.binding.inputSha256 === validation.outputSha256
        ? "pass" : "missing_acceptance");
    }
    results.push({ split: item.split, outcome: item.outcome, trials, passedAll: trials.every(t => t === "pass"),
      ...(limits.length ? { limits } : {}) });
  }
  const summarize = (items: typeof results) => {
    const trials = items.flatMap(i => i.trials);
    return { cases: items.length, passed: items.filter(item => item.passedAll).length,
      passedAny: items.filter(i => i.trials.includes("pass")).length, trials: trials.length,
      passedTrials: trials.filter(t => t === "pass").length, contextLimits: trials.filter(t => t === "context_limit").length };
  };
  const groups = (["development", "holdout"] as const).map(split => {
    const items = results.filter(r => r.split === split);
    return { split, ...summarize(items),
      includesAbstention: items.some(i => i.outcome === "insufficient"), includesReport: items.some(i => i.outcome === "ready") };
  });
  const mixedRoles = roles.filter(role => roleVersions.get(role.id)!.size > 1).map(role => role.id);
  const consistentProfile = versions.size === 1 && !mixedRoles.length && !results.some(r => r.trials.includes("profile_mismatch"));
  return { manifestSha256: pack.manifestSha256, profileHashes: [...versions], mixedRoles, consistentProfile,
    groups, totals: summarize(results), results,
    complete: consistentProfile && groups.every(g => g.cases === 20 && g.includesAbstention && g.includesReport),
    allPassed: results.every(r => r.passedAll), modelQualification: "requires_independent_review" };
}
