import type { DeploymentSnapshot } from "./deployment-contract.js";

export type ScenarioTrigger = { kind: "manual" } | { kind: "schedule" } | { kind: "webhook"; webhookId: string };

export interface ScenarioPreflightInput {
  version?: number;
  knowledgeCollectionIds?: string[];
  trigger?: ScenarioTrigger;
}

/** Internal metadata, intentionally omitted by JSON serialization of the schedule API. */
export const scheduleEvidence = Symbol("scheduleEvidence");
export interface ScheduleEvidence {
  [scheduleEvidence]?: { revision: string; recentRunIds: string[] };
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function scheduleDelivery(header: unknown) {
  if (typeof header !== "string" || header.length !== 73) return undefined;
  const [revision, runId] = header.split(":");
  return revision && runId && uuid.test(revision) && uuid.test(runId) ? { revision, runId } : undefined;
}

export interface ScenarioPreflightContext {
  deployment?: DeploymentSnapshot;
  runtime: { mode: "database" | "temporal"; connected: boolean };
  mcpEnabled: boolean;
  sandbox?: { available: boolean; networkPolicyEnforced: boolean } | null;
  schedule?: (ScheduleEvidence & { paused: boolean; nextActionTimes: string[]; knowledgeCollectionIds?: string[] }) | null;
  /** Only the authenticated scheduled-start Activity can identify its own delivery. */
  delivery?: { revision: string; runId: string };
  scheduleError?: boolean;
  /** Server-only advisory snapshot read with system credentials before a tenant transaction. */
  fleet?: { projectId: string; eligibleWorkerIds: string[]; activeTasks: number };
  /** Set only by authenticated trigger handlers, never by the public start payload. */
  executionTrigger?: ScenarioTrigger;
}

export interface ScenarioBlocker {
  code: string;
  category: "graph" | "runtime" | "model" | "team" | "knowledge" | "embeddings" | "tools" | "scopes" | "version" | "trigger" | "capacity";
  /** A queue blocker also prevents immediate execution. */
  blocks: "queue" | "run";
  message: string;
  recovery: { label: string; href: string };
}

export interface ScenarioPreflight {
  externalModels?: Array<{name:string; provider:string; recipient:string; reference:string}>;
  deployment?: DeploymentSnapshot;
  checkedAt: string;
  processId: string | null;
  version: number | null;
  dataPolicy?: "sensitive-v1";
  saved: boolean;
  queueable: boolean;
  runnableNow: boolean;
  scenarioVerified: boolean;
  verification: { instanceId: string; runId: string; runtime: ScenarioPreflightContext["runtime"]["mode"]; completedAt: string; href: string } | null;
  fingerprint: string;
  blockers: ScenarioBlocker[];
  notices: string[];
}

export function recoveryLink(view: string, target: Record<string, string> = {}): string {
  const query = new URLSearchParams(target).toString();
  return `#${view}${query ? `?${query}` : ""}`;
}

export function scenarioTrigger(value: unknown): ScenarioTrigger {
  if (value === undefined) return { kind: "manual" };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Trigger должен быть объектом");
  const trigger = value as Record<string, unknown>;
  if (trigger.kind === "manual" || trigger.kind === "schedule") return { kind: trigger.kind };
  if (trigger.kind === "webhook" && typeof trigger.webhookId === "string" && trigger.webhookId.length > 0 && trigger.webhookId.length <= 100) {
    return { kind: "webhook", webhookId: trigger.webhookId };
  }
  throw new Error("Выберите manual, schedule или webhook с webhookId");
}

export class ScenarioPreflightError extends Error {
  constructor(readonly preflight: ScenarioPreflight) {
    super(preflight.blockers.map((blocker) => blocker.message).join(" "));
  }
}
