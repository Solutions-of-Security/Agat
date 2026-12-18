import type {Approval, Overview, Run, Stage} from "./types";

export function runDetailsKey(projectId: string, run: Run | null) {
  return JSON.stringify([projectId, run?.id, run?.process?.processId, run?.process?.instanceId, run?.process?.version]);
}

// A replica from before the rollout may not know this optional field.
// Preserve only the marker, never text, permissions or unrelated run data.
export function retainResultMarkers(previous: Overview | null, next: Overview): Overview {
  const project = next.project?.id;
  if (!project || previous?.project?.id !== project) return next;
  const known = new Set(previous.runs
    .filter(run => run.status === "completed" && run.process?.result?.source === "instance")
    .map(run => runDetailsKey(project, run)));
  if (!known.size) return next;
  const runs = next.runs.map((run): Run => {
    if (run.status !== "completed" || !run.process || run.process.result || !known.has(runDetailsKey(project, run))) return run;
    return { ...run, process: { ...run.process, result: { source: "instance" } } };
  });
  return { ...next, runs };
}

// A process can have a queued branch ahead of a running one in the stage list.
// Prefer the stage corresponding to the coordinator's aggregate status.
export function activeRunStage(run: Run, approval?: Approval | null): Stage | undefined {
  if (run.process) {
    if (run.status === "waiting_approval" && approval?.kind === "stage" && approval.runId === run.id) {
      const pending = run.stages.find(stage => stage.id === approval.stageId && stage.status === "waiting_approval");
      if (pending) return pending;
    }
    if (run.status === "queued" && run.queueHint) {
      const hinted = run.stages.find(stage => stage.id === run.queueHint?.stageId && stage.status === "queued");
      if (hinted) return hinted;
    }
    if (["queued", "running", "waiting_approval", "waiting_external"].includes(run.status)) {
      const active = run.stages.find(stage => stage.status === run.status);
      if (active) return active;
    }
    if (run.status === "compensating") {
      const undo = run.stages.find(stage => stage.kind === "compensation" && stage.status === "running")
        ?? run.stages.find(stage => stage.kind === "compensation" && stage.status === "queued");
      if (undo) return undo;
    }
  }
  return run.stages.find(stage => ["running", "waiting_approval", "waiting_external", "queued"].includes(stage.status))
    ?? run.stages.find(stage => !["completed", "cancelled"].includes(stage.status));
}

export function pendingRunApproval(run: Run, approval: Approval | null) {
  if (!approval || approval.runId !== run.id || ["completed", "cancelled", "failed"].includes(run.status)) return null;
  const stage = run.stages.find(item => item.id === approval.stageId);
  // A tool call waits under a live stage lease. A human step suspends its stage.
  if (stage?.status !== (approval.kind === "mcp_tool" ? "running" : "waiting_approval")) return null;
  return approval;
}

export function approvalGuidance(approval: Approval, canDecide: boolean) {
  const kind = approval.kind === "mcp_tool" ? "Запрошен вызов инструмента."
    : approval.mode === "input" ? "Нужны данные от человека." : "Нужно решение по этапу.";
  return kind + (canDecide ? " Откройте запрос и проверьте данные." : " Передайте запрос участнику с правом согласования.");
}

export function stageTitleWithAgent(stage: Stage): string {
  const name = stage.processNodeName || stage.agent.name;
  return stage.kind === "agent" && name !== stage.agent.name ? `${name} · ${stage.agent.name}` : name;
}

export function lastCompletedStage(stages: Stage[]): Stage | undefined {
  let last: Stage | undefined;
  for (const stage of stages) {
    if (stage.status !== "completed") continue;
    if (!last || (stage.completedAt ?? "") > (last.completedAt ?? "")
      || (stage.completedAt === last.completedAt && stage.position > last.position)) last = stage;
  }
  return last;
}
