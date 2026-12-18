// A receipt records a human observation. It never authorizes dispatch or changes the gateway's response.
export interface ActionReconciliation {
  outcome: "applied" | "not_applied";
  evidence: "target_log" | "system_owner";
}
export interface ActionReceipt extends ActionReconciliation {
  actor: string;
  recordedAt: string;
}

export function actionReconciliation(value: unknown): ActionReconciliation & {runId: string} {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Нужен результат сверки");
  const {runId, outcome, evidence} = value as Record<string, unknown>;
  if (Object.keys(value).length !== 3 || typeof runId !== "string"
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)
    || (outcome !== "applied" && outcome !== "not_applied")
    || (evidence !== "target_log" && evidence !== "system_owner")) {
    throw new Error("Укажите запуск, подтверждённый результат и источник сверки");
  }
  return {runId, outcome, evidence};
}
