import type { EvalSnapshot, GoldenEvalExperiment } from "../types";

// Detail is requested after the list. Use its newer verdict consistently
// without retaining per-example outputs in the history list.
export function withLatestEval(snapshot: EvalSnapshot, detail: GoldenEvalExperiment | null): EvalSnapshot {
  if (!detail || !snapshot.experiments.some(row => row.id === detail.id)) return snapshot;
  const experiments = snapshot.experiments.map(row => row.id === detail.id ? {...detail, items: []} : row);
  const passingExperiments = experiments.filter(row => row.gates.overall === "pass").length;
  return {...snapshot, experiments, counts: {...snapshot.counts, passingExperiments}};
}

export function missingJudgeResult(detail: GoldenEvalExperiment, required = false) {
  return detail.gates.overall !== "pass" && detail.items.some(
    item => !!item.judgeError && (required || item.qualitySource !== "human"),
  );
}
