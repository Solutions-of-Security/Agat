import type { AgatStore } from "./database.js";
import { decodePolicy, projectPolicy, setProjectPolicy, TransferPolicyError, type TransferPolicy } from "./project-transfer-policy.js";

export function decodeModelPolicy(row: Record<string,unknown>): TransferPolicy {
  return decodePolicy(row,"model");
}

export function modelPolicy(store: AgatStore, project: string) {
  return projectPolicy(store,project,"model");
}

export function approvedReference(policy: TransferPolicy, reference: string) {
  if (!policy.enabled) throw new TransferPolicyError("model",403,"Передача данных внешним моделям запрещена в этом проекте");
  return policy.revision ? reference + ":policy:" + policy.revision : reference;
}

export function setModelPolicy(store: AgatStore, project: string, actor: string, input: unknown) {
  return setProjectPolicy(store,project,"model",actor,input);
}
