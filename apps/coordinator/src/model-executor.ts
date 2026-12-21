import type { AgatStore } from "./database.js";
import { MODEL_CALL_TIMEOUT_MS, ModelContextError } from "./model-context.js";
import { EXECUTOR, ModelBudgetError } from "./model-connections.js";
import { TransferPolicyError } from "./project-transfer-policy.js";

export async function runServerModel(store: AgatStore, shutdown?: AbortSignal) {
  const lease = store.leaseServerModel();
  if (!lease) return null;
  const started = Date.now();
  const owner = new AbortController();
  const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS), ...(shutdown ? [shutdown] : [])]);
  const renew = setInterval(() => {
    try {
      if (!store.renewLease(EXECUTOR, lease.leaseId)) owner.abort();
    } catch { owner.abort(); }
  }, Math.max(100, Math.min(1000, (Date.parse(lease.expiresAt)-started)/3)));
  renew.unref();
  try {
    const { answer, c, evaluation } = await store.modelConnections.execute(lease,signal);
    signal.throwIfAborted();
    const result = store.completeLease(EXECUTOR, lease.leaseId, answer.text, [], {
      durationMs: Date.now()-started, modelCalls: 1, inputTokens: answer.inputTokens,
      outputTokens: answer.outputTokens, provider: c.provider, model: evaluation ? answer.model : c.model,
    });
    return { instance: result.processInstanceId, reason: "lease.completed" };
  } catch (error) {
    // Cancellation and a lost lease already have an owner. Never re-submit an ambiguous call.
    if (!store.renewLease(EXECUTOR,lease.leaseId)) return null;
    const message = error instanceof TransferPolicyError || error instanceof Error && /^(Провайдер |Не[тдп]|Контекст |Подключение |Таймаут |Вызов |Серверная |Адрес |Транспорт )/.test(error.message)
      ? error.message : "Сбой серверного вызова модели";
    const result = store.failLease(EXECUTOR, lease.leaseId, message,
      error instanceof ModelContextError ? error.limit : undefined,
      error instanceof ModelBudgetError ? "budget" : undefined);
    return { instance: result.processInstanceId, reason: "lease.failed" };
  } finally { clearInterval(renew); }
}
