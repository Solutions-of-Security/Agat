import { CheckpointConflict, type CheckpointConfig, type StageCheckpoints } from "./stage-checkpoints.js";
import type { IntentObstacle, IntentProgress, IntentView } from "./process-intent-contract.js";
import { coversIntentProgress, IntentJournalConflict, type IntentHead, type IntentScope, type ProcessIntentJournal } from "./process-intent-journal.js";
import type { SyncDatabase } from "./sync-database.js";

type Row = Record<string, unknown>;

interface Inspection {
  stageId: string;
  attempt: number;
  maxAttempts: number;
  sealed: boolean;
  checkpointRevision: number | null;
  progress?: IntentProgress;
  obstacle?: IntentObstacle;
}

// Inspect only inside the read snapshot used for display, or after taking
// the stage and instance locks for a command. A preview grants no rights.
export class ProcessIntentInspector {
  constructor(private readonly db: SyncDatabase, private readonly checkpoints: StageCheckpoints,
    private readonly journal: ProcessIntentJournal,
    private readonly runtime: (agent: unknown, worker: unknown) => CheckpointConfig | undefined,
    private readonly policyCurrent: (stage: Row) => boolean) {}

  scope(instanceId: string, projectId: string): IntentScope | null {
    const row = this.db.prepare(`
      SELECT pi.run_id FROM process_instances pi JOIN runs r ON r.id = pi.run_id
      JOIN processes p ON p.id = pi.process_id
      WHERE pi.id = ? AND p.project_id = ? AND r.project_id = ?
    `).get(instanceId, projectId, projectId);
    return row ? {projectId, instanceId, runId: String(row.run_id)} : null;
  }

  inspect(scope: IntentScope, requestedStage?: string, previous?: IntentHead | null): Inspection {
    if (this.scope(scope.instanceId, scope.projectId)?.runId !== scope.runId) throw new IntentJournalConflict();
    const instance = this.db.prepare("SELECT status FROM process_instances WHERE id = ? AND run_id = ?")
      .get(scope.instanceId, scope.runId);
    const empty = {stageId: requestedStage ?? "", sealed: false, attempt: 0, maxAttempts: 0, checkpointRevision: null};
    if (!instance || ["completed", "failed", "cancelled", "compensating"].includes(String(instance.status))) {
      return {...empty, obstacle: "terminal"};
    }
    const active = this.db.prepare(`
      SELECT s.id, s.run_id, s.stage_kind, s.status, s.attempt, s.max_attempts,
        s.lease_id, s.lease_expires_at, s.agent_snapshot_json, s.worker_snapshot_json, cp.revision,
        s.id AS stage_id, s.position, s.started_at, s.activity_json, s.process_token_id, s.process_node_id, s.mcp_lease_json, s.stage_input,
        r.project_id, r.input AS run_input, r.name AS run_name,
        pi.id AS lease_instance_id, pi.replay_mode AS process_replay_mode, pi.graph_json AS process_graph_json,
        pi.process_id AS instance_process_id, pi.process_version AS instance_process_version,
        p.home_region, p.residency_domain, p.allowed_regions_json, cp.binding_sha256
      FROM stages s JOIN runs r ON r.id = s.run_id JOIN projects p ON p.id = r.project_id
      JOIN process_instances pi ON pi.run_id = s.run_id LEFT JOIN stage_checkpoints cp ON cp.stage_id = s.id
      WHERE s.run_id = ? AND s.status IN ('queued', 'running', 'waiting_approval', 'waiting_external')
      ORDER BY s.position LIMIT 2`).all(scope.runId);
    const stage = active[0];
    if (!stage) return {...empty, stageId: "", obstacle: "unsupported"};
    const view: Inspection = {...empty, stageId: String(stage.id), attempt: Number(stage.attempt),
      maxAttempts: Number(stage.max_attempts)};
    const effect = this.db.prepare(`
      SELECT status FROM mcp_tool_calls WHERE project_id = ? AND run_id = ? AND stage_id = ? AND
        (status IN ('waiting_approval', 'executing') OR (risk <> 'read' AND
          (status IN ('completed', 'failed') OR (status = 'expired' AND started_at IS NOT NULL))))
      ORDER BY CASE WHEN status = 'completed' THEN 0 ELSE 1 END LIMIT 1`).get(scope.projectId, scope.runId, view.stageId);
    const effectObstacle = effect ? effect.status === "completed" ? "effect_committed" : "effect_pending" : undefined;
    const blocked = (obstacle: IntentObstacle): Inspection => ({...view, obstacle: effectObstacle ?? obstacle});
    if (active.length > 1 || this.db.prepare(`SELECT 1 FROM process_tokens
      WHERE instance_id = ? AND status IN ('forked', 'waiting_join') LIMIT 1`).get(scope.instanceId)) {
      return blocked("concurrent");
    }
    if (stage.stage_kind !== "agent" || !["running", "queued"].includes(String(stage.status))) {
      return blocked("unsupported");
    }
    try {
      const config = this.runtime(stage.agent_snapshot_json, stage.worker_snapshot_json);
      if (!config && stage.revision === null) {
        return blocked(view.attempt ? "restart_required" : "unsupported");
      }
      if (!config) return blocked("checkpoint_conflict");
      const progress = this.checkpoints.progress(view.stageId, view.attempt,
        stage.lease_id === null ? null : String(stage.lease_id), config);
      const head = previous === undefined ? this.journal.current(scope) : previous;
      const marker = head?.state.stageId === view.stageId ? head.state.revision : undefined;
      const worker = JSON.parse(String(stage.worker_snapshot_json)) as {intentRevision?: number};
      if (worker.intentRevision !== marker || !coversIntentProgress(head, view.stageId, progress.revision)
        || !this.policyCurrent(stage) || (config.team && !(Date.now() < config.team.deadlineMs))) {
        return blocked("checkpoint_conflict");
      }
      view.checkpointRevision = progress.revision;
      view.sealed = progress.sealed;
      const leased = stage.status === "running" && !!stage.lease_id && Date.parse(String(stage.lease_expires_at)) > Date.now();
      view.progress = {...progress.units, pendingAssignment: progress.pendingAssignment,
        leased, issuedRevision: leased ? marker ?? null : null};
      if (progress.pendingAssignment) return blocked("assignment_pending");
    } catch (error) {
      if (error instanceof CheckpointConflict) return blocked("checkpoint_conflict");
      throw error;
    }
    if (effectObstacle) return blocked(effectObstacle);
    if (stage.status === "running" && !view.progress.leased) {
      return {...view, obstacle: "lease_expired"};
    }
    if (view.attempt >= view.maxAttempts) return {...view, obstacle: "attempt_limit"};
    return view;
  }

  view(scope: IntentScope): IntentView {
    const head = this.journal.current(scope);
    const inspection = this.inspect(scope, undefined, head);
    const state = head?.state.stageId === inspection.stageId ? head.state : undefined;
    const pending = state?.question;
    const now = Date.now();
    const resuming = head?.receipt.status === "accepted" && !!state;
    const last = this.db.prepare(`SELECT MAX(revision) AS revision FROM process_intent_commands
      WHERE instance_id = ? AND status = 'applied'`).get(scope.instanceId);
    return {
      projectId: scope.projectId, instanceId: scope.instanceId,
      ...inspection, stageId: inspection.stageId || null, revision: head?.state.revision ?? 0,
      appliedRevision: Number(last?.revision ?? 0), resuming,
      mode: inspection.stageId ? state?.mode ?? "active" : null,
      guidance: state?.guidance ?? {}, question: pending ?? null,
      questionExpired: !!pending && (now < pending.askedAtMs || now >= pending.expiresAtMs),
      receipt: head?.receipt ?? null,
    };
  }
}
