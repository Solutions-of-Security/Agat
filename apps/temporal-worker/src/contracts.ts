export const SCHEDULED_START_ACTIVITY_ID = "scheduled-start-v1";

export type DurableProcessStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_external"
  | "compensating"
  | "completed"
  | "failed"
  | "cancelled";

export interface ProcessWorkflowInput {
  instanceId: string;
  processId: string;
  projectId: string;
}

export interface ScheduledProcessWorkflowInput {
  /** Older schedules and workflow histories have no revision. */
  scheduleRevision?: string;
  processId: string;
  projectId: string;
  input: string;
  priority: number;
  knowledgeCollectionIds: string[];
}

export interface DurableProcessState {
  instanceId: string;
  status: DurableProcessStatus;
  currentNodeId: string | null;
  currentNodeType: string | null;
  waitUntil: string | null;
  transitionCount: number;
  activeNodeIds?: string[];
  pendingSignalNames?: string[];
  updatedAt: string;
}

export interface ProcessWakeAck {
  acceptedRevision: number;
  reason: string;
  state: DurableProcessState | null;
}
