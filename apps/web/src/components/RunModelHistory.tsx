import { answerFormatLabel, receiptIdentifier, receiptLabel } from "../lib/connectionLabels";
import type { ExecutionManifest, Run, Stage } from "../types";

type Entry = ExecutionManifest["stages"][number];
const adapters = new Map([
  ["openrouter", "OpenRouter"], ["openai-compatible", "OpenAI-совместимый API"],
  ["ollama", "Ollama"], ["anthropic", "Anthropic"],
]);

// A live connection may have changed or been archived. Only use the version
// recorded for this completed stage, including the request's route policy.
function validRoute({adapter, local, routing}: NonNullable<Entry["serverModel"]>) {
  if (adapter !== "openrouter") return routing === null;
  return !local && receiptIdentifier(routing?.upstream) && routing?.allowFallbacks === false &&
    routing.requireParameters === true && routing.dataCollection === "deny";
}

function stageRecord(entry: Entry, stage?: Stage) {
  const model = entry.serverModel;
  if (!model || model.version !== 1 || entry.kind !== "agent" || stage?.kind !== "agent" ||
      stage.status !== "completed" || stage.position !== entry.position || stage.agent.id !== entry.agent.id ||
      !Number.isSafeInteger(model.revision) || model.revision < 1 || typeof model.local !== "boolean" ||
      typeof model.connectionId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(model.connectionId)) return null;
  const reference = `connection:${model.connectionId}:${model.revision}`;
  const adapter = adapters.get(model.adapter);
  if (!adapter || entry.agent.model !== reference || stage.agent.model !== reference ||
      !receiptIdentifier(model.requestedModel) || !validRoute(model)) return null;
  return { model, adapter, stage };
}

export function RunModelHistory({ run, manifest }: { run: Run; manifest: ExecutionManifest | undefined }) {
  if (!manifest || manifest.runId !== run.id || !run.traceId || manifest.traceId !== run.traceId) return null;
  const stages = new Map(run.stages.map(stage => [stage.id, stage]));
  const records = manifest.stages.map(entry => stageRecord(entry, stages.get(entry.stageId)))
    .filter(record => record !== null);
  if (!records.length) return null;

  return (
    <section aria-label="Модели серверных этапов" className="run-model-history">
      <h4>Модели серверных этапов</h4>
      {records.map(({ model, adapter, stage }) => {
        const reported = receiptIdentifier(model.reportedModel);
        return (
          <div key={stage.id}>
            <strong>Этап {stage.position + 1} · {stage.agent.name}</strong>
            <p>{adapter} · {model.local ? "локально" : "внешний сервис"} · версия подключения {model.revision}</p>
            <dl>
              <dt>Запрошенная модель</dt><dd>{model.requestedModel}</dd>
              <dt>Модель из ответа</dt><dd>{reported ?? "Нет данных"}</dd>
              {model.routing && <><dt>Поставщик в запросе</dt><dd>{model.routing.upstream}</dd></>}
              <dt>Поставщик из ответа</dt><dd>{receiptLabel(model.reportedProvider)}</dd>
              <dt>Формат ответа</dt><dd>{answerFormatLabel(model.answerFormat === "text" ? undefined : model.answerFormat)}</dd>
            </dl>
            {reported && reported !== model.requestedModel &&
              <p className="run-model-history__difference">Имя модели в ответе отличается от запрошенного.</p>}
            {model.routing && <p>В запросе запрещены смена поставщика и сбор данных. Поддержка параметров обязательна.</p>}
          </div>
        );
      })}
    </section>
  );
}
