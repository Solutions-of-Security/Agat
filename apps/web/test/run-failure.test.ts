import assert from "node:assert/strict";
import test from "node:test";
import { explainFailure, explainQueue, failureEvent } from "../src/runFailure.ts";
import type { AgatEvent } from "../src/types.ts";

const run = { id: "r1", status: "failed" as const };
const stage = { id: "s1", status: "failed" as const, attempt: 3, maxAttempts: 3 };
const failure: AgatEvent = {
  id: 3, runId: run.id, stageId: stage.id, nodeId: null, level: "error", type: "stage.failed",
  message: "RuntimeError: Embedding endpoint returned HTTP 503: private-source",
  data: { attempt: 3 }, createdAt: "",
};

test("maps only a matching stage and attempt without interpolating legacy provider details", () => {
  const match = failureEvent(run, stage, [
    failure, { ...failure, stageId: "s2" }, { ...failure, runId: "r2" }, { ...failure, data: { attempt: 1 } },
    { ...failure, type: "stage.retrying" }, { ...failure, type: "worker.error" },
  ]);
  assert.equal(match, failure);
  const guidance = explainFailure(stage, match);
  assert.match(guidance!, /вектор.*503.*администратор/);
  assert.doesNotMatch(guidance!, /private|попытка/);
  assert.equal(failureEvent({ ...run, status: "completed" }, stage, [failure]), undefined);
  assert.equal(failureEvent(run, undefined, [failure]), undefined);
  assert.equal(explainFailure(stage, { ...failure, message: "bad data" }), null);
  assert.match(explainFailure(stage, { ...failure, message: "RuntimeError: Model endpoint unavailable: CERTIFICATE_VERIFY_FAILED" })!, /сертификат/);
  assert.match(explainFailure(stage, { ...failure, message: "RuntimeError: Unexpected model message: private" })!, /генерации/);
  assert.match(explainFailure(stage, { ...failure, message: "RuntimeError: Model returned an empty response" })!, /генерации/);
  for (const message of ["Embedding vector cannot be all zeroes", "Embedding vector must contain finite numbers"]) {
    assert.match(explainFailure(stage, { ...failure, message })!, /векторизации/);
  }
});

test("retry feedback and exhausted leases never suggest retrying an uncertain external effect", () => {
  const queued = { ...stage, status: "queued" as const, attempt: 1 };
  const retry = { ...failure, type: "stage.retrying", data: { attempt: 1 } };
  const event = failureEvent({ ...run, status: "queued" }, queued, [retry, failure]);
  assert.equal(event, retry);
  assert.match(explainFailure(queued, event)!, /Следующая попытка 2 из 3/);
  assert.match(explainFailure(queued, { ...retry, message: "unknown" })!, /Следующая попытка 2 из 3/);
  assert.match(explainFailure(queued, { ...retry, type: "lease.expired" })!, /Исполнитель.*вернулся в очередь/);
  assert.equal(failureEvent({ ...run, status: "queued" }, { ...queued, attempt: 2 }, [retry]), undefined);
  const lost = { ...failure, level: "warn", message: "Аренда истекла, попытки этапа исчерпаны", data: { retrying: false } };
  assert.match(explainFailure(stage, failureEvent(run, stage, [lost]))!, /проверить связь/);
  const blocked = explainFailure(stage, { ...failure, data: { sideEffectGuard: true } })!;
  assert.match(blocked, /оператора сверить результат внешнего действия/);
  assert.doesNotMatch(blocked, /неизвестен/);
  assert.doesNotMatch(blocked, /попытка|503/);
});

test("only a known terminal context limit produces a static handoff and side effects take priority", () => {
  const limited = { ...failure, message: "private text", data: { attempt: 1, contextLimit: "retrieval_query" } };
  assert.match(explainFailure(stage, limited)!, /50 000/);
  assert.equal(explainFailure(stage, { ...limited, data: { contextLimit: "__proto__" } }), null);
  assert.equal(explainFailure(stage, { ...limited, type: "stage.retrying" }), null);
  assert.match(explainFailure(stage, { ...limited, data: { ...limited.data, sideEffectGuard: true } })!, /внешнего действия/);
});

test("queue notices require the current queued stage and a known reason", () => {
  const run = {status: "running" as const, queueHint: {stageId: "one", reason: "model_missing" as const}};
  const stage = {id: "one", status: "queued" as const};
  assert.match(explainQueue(run, stage)!, /моделей/);
  assert.match(explainQueue({...run, status: "queued"}, stage)!, /моделей/);
  assert.equal(explainQueue(run), null);
  assert.equal(explainQueue({...run, queueHint: undefined}, stage), null);
  assert.equal(explainQueue({...run, status: "failed"}, stage), null);
  assert.equal(explainQueue(run, {...stage, id: "two"}), null);
  assert.equal(explainQueue(run, {...stage, status: "completed"}), null);
  assert.equal(explainQueue({...run, queueHint: {...run.queueHint, reason: "constructor" as never}}, stage), null);
});

test("keeps HTTP and undo failure notices actionable without old response details", () => {
  const http = { ...stage, kind: "http" as const };
  for (const [message, reason] of [
    ["WebToolError: HTTP-шаг получил 503: private", /получил 503/],
    ["TimeoutError: private", /не дождался ответа/],
    ["URLError: <urlopen error private>", /соединения/],
    ["private", /не подтверждён/],
  ] as const) {
    const advice = explainFailure(http, { ...failure, message })!;
    assert.match(advice, reason);
    assert.match(advice, /целевой системе/);
    assert.doesNotMatch(advice, /private/);
  }
  const expired = { ...failure, message: "Аренда истекла, попытки этапа исчерпаны", data: { retrying: false } };
  assert.match(explainFailure(http, expired)!, /Исполнитель.*целевой системе/);
  assert.equal(explainFailure({ ...http, attempt: 0 }, { ...failure, message: "Повторный запрос не отправлен" }), null);
  const undo = { ...stage, kind: "compensation" as const };
  const lost = failureEvent({ ...run, status: "cancelled" }, undo, [expired]);
  assert.equal(lost, expired);
  assert.match(explainFailure(undo, lost)!, /Обратная операция.*целевой системе/);
  const queued = { ...undo, status: "queued" as const, attempt: 1 };
  const retry = { ...failure, type: "stage.retrying", data: { attempt: 1 }, message: "Timeout: private" };
  assert.equal(failureEvent({ ...run, status: "compensating" }, queued, [retry]), retry);
  assert.match(explainFailure(queued, retry)!, /Обратная операция.*не дождался.*попытка 2 из 3/);
  assert.equal(failureEvent({ ...run, status: "compensating" }, { ...queued, kind: "http" }, [retry]), undefined);
});
