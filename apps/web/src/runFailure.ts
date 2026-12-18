import { contextLimitHints, isContextLimit } from "../../coordinator/src/context-limits";
import { httpActivityFailureMessage, httpTestMissingKey } from "../../coordinator/src/http-activity-failure";
import type { AgatEvent, QueueHint, Run, Stage } from "./types";

const waits: Record<QueueHint["reason"], string> = {
  worker_unavailable: "Нет доступного узла для этого проекта. Попросите администратора проверить подключение и допуск узла.",
  runtime_missing: "Узлы не поддерживают режим работы этого агента. Попросите администратора проверить настройки исполнителя.",
  model_missing: "На доступных узлах нет полного набора моделей для этапа. Попросите администратора проверить модели на одном узле.",
  embeddings_missing: "На узлах агента нет нужной модели для поиска по документам. Попросите администратора подключить её на том же узле.",
  scheduler_capacity: "Достигнут лимит одновременных задач. Запуск продолжится автоматически, когда освободится место.",
  worker_busy: "Подходящие узлы заняты или перегружены. Запуск уже в очереди, повторять его не нужно.",
};

// A newer overview can differ from a cached trace without a change in run.updatedAt.
export function explainQueue(run: Pick<Run, "status" | "queueHint">, stage?: Pick<Stage, "id" | "status">) {
  const hint = run.queueHint;
  if (!hint || !stage || !["queued", "running"].includes(run.status) || stage.id !== hint.stageId
    || stage.status !== "queued" || !Object.hasOwn(waits, hint.reason)) return null;
  return waits[hint.reason];
}

type OutcomeStage = Pick<Stage, "id" | "attempt" | "maxAttempts" | "status"> & Partial<Pick<Stage, "kind">>;

export function failureEvent(run: Pick<Run, "id" | "status">, stage: OutcomeStage | undefined, events: AgatEvent[]) {
  if (!stage || (stage.status !== "queued" && stage.status !== "failed")) return;
  const undo = stage.kind === "compensation"
    && (run.status === "compensating" || (run.status === "cancelled" && stage.status === "failed"));
  const parallelHttp = run.status === "running" && stage.status === "queued" && stage.kind === "http";
  if (!undo && !parallelHttp && stage.status !== run.status) return;
  return [...events].reverse().find(event => event.runId === run.id && event.stageId === stage.id
    && (stage.status === "failed" ? event.type === "stage.failed" : event.type === "lease.expired" || event.type === "stage.retrying")
    && (event.data?.attempt === stage.attempt || (stage.status === "failed" && event.data?.attempt == null)));
}

// Older workers could append an arbitrary provider response to the HTTP status.
// Never interpolate that text into a diagnostic.
export function explainFailure(stage: OutcomeStage | undefined, event: AgatEvent | undefined) {
  if (!stage) return null;
  const http = (stage.kind === "http" || stage.kind === "compensation") && stage.attempt > 0;
  const undo = stage.kind === "compensation" ? "Обратная операция. " : "";
  const reconcile = "Сверьте результат в целевой системе перед новой отправкой.";
  if (!event) return http && stage.status === "failed" ? undo + "Результат HTTP-шага не подтверждён. " + reconcile : null;
  if (stage.kind === "http" && event.type === "stage.failed" && event.message === httpTestMissingKey) return httpTestMissingKey;
  if (event.data?.sideEffectGuard === true) {
    return "Автоматический повтор остановлен. Перед новой отправкой попросите оператора сверить результат внешнего действия в целевой системе.";
  }
  if (event.type === "stage.failed" && isContextLimit(event.data?.contextLimit)) {
    return contextLimitHints[event.data.contextLimit];
  }
  const message = event.message.replace(/^(RuntimeError|HttpResponseError): /, "");
  const status = /^(?:Embedding|Model) endpoint returned HTTP (\d{3})\b/.exec(message)?.[1];
  const code = status ? ` (HTTP ${status})` : "";
  const check = stage.status === "queued"
    ? `Этап вернулся в очередь. Следующая попытка ${stage.attempt + 1} из ${stage.maxAttempts}.`
    : null;
  if (event.type === "lease.expired" || (event.type === "stage.failed" && event.data?.retrying === false
    && message.startsWith("Аренда истекла"))) {
    return undo + "Исполнитель не продлил срок работы. " + (check ?? (http ? reconcile : "Попросите администратора проверить связь с исполнителем."));
  }
  if (http) return undo + httpActivityFailureMessage(event.message) + ". " + (check ?? reconcile);
  const embedding = /^(Embedding (endpoint|request|transport|response|vector|model)|Unexpected embedding)\b/.test(message);
  const generation = /^(Model (endpoint|request|transport|returned)|Unexpected model)\b/.test(message);
  if (!embedding && !generation) return check;
  if (message.startsWith("Model endpoint rejected OpenAI-compatible tools")) {
    return "Модель отклонила вызов инструментов. " + (check ?? "Попросите администратора проверить поддержку инструментов.");
  }
  const reason = embedding ? "Не удалось построить вектор для поиска по знаниям" : "Модель не смогла подготовить ответ";
  const target = embedding ? "модель векторизации" : "модель генерации";
  const action = message.endsWith("CERTIFICATE_VERIFY_FAILED")
    ? "Попросите администратора проверить сертификат сервиса."
    : `Попросите администратора проверить ${target} и подключение к ней.`;
  return reason + code + ". " + (check ?? action);
}
