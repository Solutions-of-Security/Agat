import { createHash } from "node:crypto";
import type { PreparedMessage } from "./data-policy.js";

export type ModelSource = { id: string; name?: string; systemPrompt: string; model: string };
// Earlier executors always append live history and must reject these grants.
export type Approval = { version: 2; targets: string[]; sources: string[] };

export function sourceDigest(project: string, run: string, input: string, agent: Pick<ModelSource,"id"|"systemPrompt">,
  targets: string[], target: string, destination: readonly (string | null)[]) {
  // Keep prompts and run text out of the approval record. The same grant
  // cannot be moved to another recipient, run, agent or A2A registration.
  return createHash("sha256").update(JSON.stringify(["model-source-v2",project,run,input,
    agent.id,agent.systemPrompt,targets,target,destination])).digest("hex");
}

function distinct(values: unknown): values is string[] {
  return Array.isArray(values) && values.length > 0 && new Set(values).size === values.length
    && values.every(value=>typeof value === "string");
}

export function readApproval(raw: unknown, recipient: string, revision: number): Approval | null {
  if (typeof raw !== "string") return null;
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  if (data?.version !== 2 || !distinct(data.targets) || !distinct(data.sources)) return null;
  const {targets,sources}: Approval = data;
  if (!targets.includes(recipient) || !sources.every(value=>/^[0-9a-f]{64}$/.test(value))) return null;
  for (const value of targets) {
    const match = /^connection:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:([1-9]\d*)(?::policy:([1-9]\d*))?$/.exec(value);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[2] ?? 0) !== revision) return null;
  }
  // Only our canonical writer is accepted. Recipient-only rows from older
  // versions cannot attest to the data, and must not be upgraded implicitly.
  const approval: Approval = {version:2,targets,sources};
  return JSON.stringify(approval) === raw ? approval : null;
}

export function modelLeaseContext(leaseId: string, input: string, history: {agentName:string; output:string}[]) {
  // Capture the selected view, not a new query over the completed stages.
  // Sanitization can suppress history and parallel branches can finish later.
  return createHash("sha256").update(JSON.stringify(["model-lease-v1",leaseId,input,
    history.map(({agentName,output})=>[agentName,output])])).digest("hex");
}

export function modelStageInput(stageId: string, input: string | null) {
  return createHash("sha256").update(JSON.stringify(["process-model-input-v1",stageId,input])).digest("hex");
}

export type ModelHistory = {agentName:string; output:string}[];
export type ModelConfirmation = {actor:string; reviewSha256:string};
export type ModelGrant = {sha256:string; positions:number[]};

export function externalMessages(systemPrompt: string, input: string, history: ModelHistory): PreparedMessage[] {
  return [
    {role:"system",content:systemPrompt},
    {role:"user",content:[...history.map(item=>item.agentName+": "+item.output),input].join("\n\n")},
  ];
}

export function modelGrantDigest(source: string, stageId: string, input: string, history: ModelHistory) {
  return createHash("sha256").update(JSON.stringify(["model-stage-v1",source,stageId,input,
    history.map(({agentName,output})=>[agentName,output])])).digest("hex");
}

export function modelReviewDigest(actor: string, grant: ModelGrant, contextSha256: string, form: unknown) {
  return createHash("sha256").update(JSON.stringify(["model-review-v1",actor,grant.sha256,
    grant.positions,contextSha256,form])).digest("hex");
}

export type LaunchActor = { actor: string; requestSha256: string };
export type LaunchConfirmation = LaunchActor & { reviewSha256: string };
export type LaunchProcess = { processId: string; version: number } | null;
