import { contextLimitHints, isContextLimit } from "../../coordinator/src/context-limits";
import type { AgatEvent, Run, Stage } from "./types";

type OutcomeStage = Pick<Stage, "id" | "attempt" | "maxAttempts" | "status">;

export function failureEvent(run: Pick<Run, "id" | "status">, stage: OutcomeStage | undefined, events: AgatEvent[]) {
  if (!stage || stage.status !== run.status || (run.status !== "failed" && run.status !== "queued")) return;
  return [...events].reverse().find(event => event.runId === run.id && event.stageId === stage.id
    && (run.status === "failed" ? event.type === "stage.failed" : event.type === "lease.expired" || event.type === "stage.retrying")
    && (event.data?.attempt === stage.attempt || (run.status === "failed" && event.data?.attempt == null)));
}

// Older workers could append an arbitrary provider response to the HTTP status.
// Never interpolate that text into a diagnostic.
export function explainFailure(stage: OutcomeStage | undefined, event: AgatEvent | undefined) {
  if (!stage || !event) return null;
  if (event.data?.sideEffectGuard === true) {
    return "Результат внешнего действия неизвестен. Перед повтором попросите администратора сверить его в целевой системе.";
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
    return "Исполнитель не продлил срок работы. " + (check ?? "Попросите администратора проверить связь с исполнителем.");
  }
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
