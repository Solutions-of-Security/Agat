export type HistoryStatus = "approved" | "rejected" | "partial";

export interface HistoryEntry {
  id: string;
  decidedAt: string;
  kind: "stage" | "mcp_tool";
  approvalId: string;
  runId: string;
  stageId: string;
  callId: string | null;
  runName: string | null;
  agentName: string | null;
  toolName: string | null;
  status: HistoryStatus;
  actor: string | null;
  comment: string | null;
  reason: string | null;
  approvalCount: number | null;
  requiredApprovals: number | null;
}

export interface ApprovalHistoryPage {
  items: HistoryEntry[];
  nextCursor: string | null;
}
