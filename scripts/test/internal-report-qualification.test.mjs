import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  sha256, loopbackOrigin, temporalAddress, modelIdentity, validateVector,
  validateIngestion, validateCitations, reportRubric, historyEvidence, processFailureCode, reportQuestionEvidence, reportReferenceEvidence,
} from "../lib/internal-report-qualification.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(root, "docs/qualification/internal-report/fixtures/sources.json")));
const golden = "Июль 2026: 100 заявок, август 2026: 120 (+20%). 400 / 100 = 4 ч; 360 / 120 = 3 ч (−25%). "
  + "8 / 100 * 100 = 8%; 6 / 120 * 100 = 5%; −3 п.п. Учебные данные. Причины изменений установить нельзя. [K1] [K2]";
const installation = { knowledgeCollectionIds: ["collection"], agentIds: { researcher: "a", analyst: "b", reviewer: "c" } };

function sourceExport() {
  return { collections: [{ id: "collection", embeddingModel: fixture.embeddingModel,
    documents: fixture.sources.map((source, index) => ({ sourceUri: source.uri, content: source.content.trim(),
      status: "ready", contentSha256: sha256(source.content.trim()), chunks: [{ id: `chunk-${index}`, content: source.content.trim(),
        charStart: 0, charEnd: source.content.trim().length,
        contentSha256: sha256(source.content.trim()), embeddingModel: fixture.embeddingModel, embeddingDimensions: 768, embeddedAt: "2026-09-20" }] })) }] };
}
function traceFixture() {
  return { truncated: false, run: { stages: Object.values(installation.agentIds).map((id) => ({ id: `stage-${id}`,
    status: "completed", attempt: 1, agent: { id, model: "qwen3:8b" }, metrics: { model: "qwen3:8b", modelCalls: 1 }, output: golden })) },
  events: Object.values(installation.agentIds).map((id, position) => ({ type: "knowledge.retrieved", stageId: `stage-${id}`,
    data: { queries: [{ embeddingModel: "embeddinggemma", collectionIds: ["collection"], dimensions: 768, vectorSha256: "a".repeat(64) }],
      hits: fixture.sources.map((source, index) => ({ marker: `K${position * 2 + index + 1}`, score: 0.8, content: source.content.trim(),
        provenance: { sourceUri: source.uri, collectionId: "collection", documentSha256: sha256(source.content.trim()),
          chunkId: `chunk-${index}`, chunkSha256: sha256(source.content.trim()) } })) } })) };
}

test("qualification accepts only explicit loopback addresses, without credentials or redirects", () => {
  assert.equal(loopbackOrigin("http://127.0.0.1:11434"), "http://127.0.0.1:11434");
  assert.equal(temporalAddress("[::1]:7233"), "[::1]:7233");
  for (const endpoint of ["https://example.com", "http://secret@127.0.0.1:11434", "http://localhost:11434", "http://127.0.0.1/api", "http://127.0.0.1/?token=secret"]) {
    assert.throws(() => loopbackOrigin(endpoint), /LOCAL_ENDPOINT_REQUIRED/);
  }
  for (const address of ["temporal.example:7233", "127.0.0.1:0", "127.0.0.1:99999"]) assert.throws(() => temporalAddress(address));
});

test("model identity requires installed digest, Qwen3 architecture and local capability", () => {
  const tags = { models: [{ name: "qwen3:8b", digest: "a".repeat(64) }] };
  const show = { capabilities: ["completion"], details: { family: "qwen3", parameter_size: "8.2B", quantization_level: "Q4_K_M" } };
  assert.equal(modelIdentity(tags, show, "qwen3:8b", "completion").digest, "a".repeat(64));
  assert.throws(() => modelIdentity({ models: [] }, show, "qwen3:8b", "completion"), /MODEL_NOT_INSTALLED/);
  assert.throws(() => modelIdentity(tags, { ...show, remote_host: "https://remote.invalid" }, "qwen3:8b", "completion"), /LOCAL_MODEL/);
  assert.throws(() => modelIdentity(tags, { ...show, details: { ...show.details, family: "llama" } }, "qwen3:8b", "completion"), /QWEN3_REQUIRED/);
  assert.throws(() => validateVector([1, 0, 0]), /EMBEDDING_VECTOR_INVALID/);
  assert.throws(() => validateVector(Array(768).fill(0)), /EMBEDDING_VECTOR_INVALID/);
  assert.throws(() => validateVector(Array(768).fill(NaN)), /EMBEDDING_VECTOR_INVALID/);
});

test("ingestion fails for changed content, missing or incompatible embeddings", () => {
  assert.equal(validateIngestion(sourceExport(), installation, fixture, 768).length, 2);
  for (const mutate of [
    (doc) => { doc.content += "private data"; },
    (doc) => { doc.status = "queued"; },
    (doc) => { doc.chunks[0].embeddingDimensions = 3; },
    (doc) => { doc.chunks[0].embeddingModel = "fake"; },
    (doc) => { doc.chunks[0].contentSha256 = "b".repeat(64); },
  ]) {
    const exported = sourceExport(); mutate(exported.collections[0].documents[0]);
    assert.throws(() => validateIngestion(exported, installation, fixture, 768));
  }
});

test("original question receipts are bound to this input, role and attempt", () => {
  const ingested = validateIngestion(sourceExport(), installation, fixture, 768);
  const input = sha256("Исходный вопрос");
  const trace = traceFixture();
  const report = hash => validateCitations(trace, installation, ingested, "qwen3:8b", hash);
  const data = {kind: "context", phase: "retrieval", attempt: 1, reportQuestionSha256: input};
  const marker = {type: "worker.log", stageId: "stage-b", data};
  trace.events.push({...marker, data: {...data, attempt: 0, reportQuestionSha256: sha256("другая попытка")}});
  assert.equal(Object.hasOwn(report(input)[1], "reportQuestionSha256"), false);
  for (const i of [1, 2]) {
    const data = trace.events[i].data;
    data.stageAttempt = data.queries[0].stageAttempt = 1;
    for (const hit of data.hits) hit.stageAttempt = 1;
  }
  trace.events.push(marker);
  const failed = structuredClone(trace);
  failed.run.stages[1].status = "failed";
  failed.run.stages[1].output = "private";
  assert.deepEqual(reportQuestionEvidence(failed, installation, input), [
    {role: "analyst", attempt: 1, reportQuestionSha256: input},
  ]);
  assert.throws(() => reportQuestionEvidence({...failed, truncated: true}, installation, input), /TRACE_TRUNCATED/);
  assert.equal(report(input)[1].reportQuestionSha256, input);
  const {queries} = trace.events[1].data;
  queries.push({...queries[0]});
  assert.throws(() => report(input), /QUERY_PROVENANCE_INVALID/);
  queries.pop();
  queries[0].stageAttempt = 2;
  assert.throws(() => report(input), /QUERY_PROVENANCE_INVALID/);
  delete queries[0].stageAttempt;
  assert.throws(() => report(input), /QUERY_PROVENANCE_INVALID/);
  queries[0].stageAttempt = 1;
  assert.throws(() => report(sha256("подмена")), /REPORT_QUESTION_MISMATCH/);
  assert.throws(() => report(), /REPORT_QUESTION_MISMATCH/);
  marker.stageId = "stage-a";
  assert.throws(() => report(input), /REPORT_QUESTION_MISMATCH/);
  marker.stageId = "stage-c";
  assert.equal(report(input)[2].reportQuestionSha256, input);
  trace.events.push(marker);
  assert.throws(() => report(input), /REPORT_QUESTION_MISMATCH/);
});

test("history reference receipts belong to the preparing role and exact attempt", () => {
  const trace = traceFixture();
  const read = () => reportReferenceEvidence(trace, installation);
  const data = {kind: "context", phase: "prepared", attempt: 2,
    transformInputReferenced: true, reportHistoryReferenced: true, text: "private"};
  const marker = {type: "worker.log", stageId: "stage-c", data};
  trace.events.push(marker);
  assert.deepEqual(read(), []);
  data.attempt = 1;
  assert.deepEqual(read(), [{role: "reviewer", attempt: 1, reportHistoryReferenced: true}]);
  data.transformInputReferenced = false;
  assert.throws(read, /REPORT_HISTORY_MISMATCH/);
  data.transformInputReferenced = true;
  marker.stageId = "stage-a";
  assert.throws(read, /REPORT_HISTORY_MISMATCH/);
  marker.stageId = "stage-b";
  trace.events.push(marker);
  assert.throws(read, /REPORT_HISTORY_MISMATCH/);
});

test("citations must resolve to both ingested sources on each real model stage", () => {
  const ingested = validateIngestion(sourceExport(), installation, fixture, 768);
  assert.equal(validateCitations(traceFixture(), installation, ingested, "qwen3:8b").length, 3);
  const grouped = traceFixture();
  grouped.run.stages[0].output = "Сводка [K1, K2 / K1]";
  grouped.run.stages[0].attempt = 2;
  grouped.events[0].data.stageAttempt = 2;
  for (const hit of grouped.events[0].data.hits) hit.stageAttempt = 2;
  assert.deepEqual(validateCitations(grouped, installation, ingested, "qwen3:8b")[0].markers, ["K1", "K2"]);
  for (const mutate of [
    (trace) => { trace.run.stages[0].attempt = 2; },
    (trace) => { trace.events[0].data.stageAttempt = 2; },
    (trace) => { trace.events[0].data.hits[0].stageAttempt = 2; },
    (trace) => { trace.events[1].data.hits[0].marker = "K1"; },
    (trace) => { trace.run.stages[2].output += " [K999]"; },
    (trace) => { trace.run.stages[2].output += " [K1 / K2, K999]"; },
    (trace) => { trace.run.stages[2].output = "Нет ссылок"; },
    (trace) => { trace.run.stages[2].output = "Один источник [K1]"; },
    (trace) => { trace.events[0].data.hits[0].provenance.collectionId = "foreign"; },
    (trace) => { trace.events[0].data.hits[0].content = "wrong chunk"; },
    (trace) => { trace.events[0].data.queries[0].dimensions = 3; },
    (trace) => { trace.events[0].data.queries[0].vector = [1, 0, 0]; },
    (trace) => { trace.run.stages[0].metrics.modelCalls = 0; },
    (trace) => { trace.run.stages[0].metrics.model = "mock"; },
    (trace) => { trace.truncated = true; },
    (trace) => { trace.events.push(trace.events[0]); },
  ]) {
    const trace = traceFixture(); mutate(trace);
    assert.throws(() => validateCitations(trace, installation, ingested, "qwen3:8b"));
  }
});

test("a correct formula cannot mask a second contradictory calculation or a wrong unit", () => {
  for (const [name, value, state] of [
    ["julyAverage", golden.replace("= 4 ч", "= 4 ч или 5 ч"), "conflict"],
    ["julyAverage", golden.replace("= 4 ч", "= 4 ч или 4 дня"), "conflict"],
    ["julyAverage", golden.replace("= 4 ч", "= 4 ч или 4 ч или − 4 ч"), "conflict"],
    ["augustAverage", golden.replace("= 3 ч", "= 3 ч/заявку или 3,01 ч"), "conflict"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 8% или 0.09"), "conflict"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 8%\nили 0,08000000000000001"), "conflict"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 8% или 0.08\n‰"), "conflict"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 8% или 0.08/2"), "unsupported_expression"],
    ["julyAverage", golden.replace("= 4 ч", "= 4%"), "wrong_unit"],
    ["julyAverage", golden.replace("= 4 ч", "= 4 дня"), "wrong_unit"],
    ["julyAverage", golden.replace("= 4 ч", "= 4 / 2 ч"), "unsupported_expression"],
    ...[":", "÷", "∕", "⁄"].map(op => ["julyAverage", golden.replace("= 4 ч", "= 4 " + op + " 2 ч"), "unsupported_expression"]),
    ["julyAverage", golden + " 400/100=4 ч,400/100=44 ч", "conflict"],
    ["julyAverage", golden + " 400/100=− 2 ч", "conflict"],
    ["augustAverage", golden + " ,360/120=3 %", "conflict"],
    ["julyReopened", golden + " ,8/100=0.08 %", "conflict"],
    ["augustReopened", golden + " ,6/120=5 ‰", "conflict"],
    ["julyAverage", golden.replace("= 4 ч", "= 4 ‰"), "wrong_unit"],
    ["julyAverage", golden.replace("= 4 ч", "= 4\n%"), "wrong_unit"],
    ["julyAverage", golden.replace("= 4 ч", "= 4\n‰"), "wrong_unit"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0,08\n%"), "wrong_unit"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0,08\n= 9%"), "unsupported_expression"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0,08 или 9%"), "conflict"],
    ["augustReopened", golden.replace("6 / 120 * 100 = 5%", "6 / 120 = 5% или 55%"), "conflict"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0,08 ‰"), "wrong_unit"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0.08 часа"), "wrong_unit"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0.08 = 9%"), "unsupported_expression"],
    ["augustAverage", golden.replace("= 3 ч", "= 3.1 ч"), "wrong_value"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0,08%"), "wrong_unit"],
    ["augustReopened", golden.replace("6 / 120 * 100 = 5%", "6 / 120 = 5"), "wrong_unit"],
    ["julyReopened", golden.replace("8 / 100 * 100 = 8%", "8 / 100 * 100 = 0,08"), "wrong_unit"],
    ["julyAverage", golden + " 400/100=44 ч", "conflict"],
    ["augustReopened", "6/120 = 4%. " + golden, "conflict"],
    ["julyAverage", golden.replace("400 /", "-400 /"), "not_found"],
    ["julyReopened", golden.replace("8 / 100 * 100", "(8 / 100) * 100"), "other_notation"],
    ["augustReopened", golden.replace("6 / 120 * 100", "6 ÷ 120 × 100"), "other_notation"],
    ["augustAverage", golden.replace("360 / 120 = 3 ч", "360 / 120"), "no_result"],
    ["julyAverage", golden.replace("400 / 100 = 4 ч", "4 ч"), "not_found"],
  ]) {
    const report = reportRubric(value);
    assert.equal(report.passed, false, name + " / " + state);
    assert.equal(report.criteria[name], false);
    assert.equal(report.formulas[name], state);
  }
  for (const text of [golden, golden + " 400 / 100 = 4 ч",
    golden.replace("= 4 ч", "= 4,000 ч"),
    golden.replace("= 4 ч", "= 4 ч или 4,00 часа"),
    golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 8% или 0,0800"),
    golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 8% или 0.08 или 8%"),
    golden.replace("= 4 ч", "= 4 ч/заявку"),
    golden.replace("= 4 ч", "= 4 часа / заявку"),
    golden.replace("4 ч; 360", "4 ч\n- 360"),
    golden.replace("8%; 6", "8%\n* Август: 6"),
    golden.replace("4 ч; 360", "4\nАвгуст: 360"),
    golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0,08 или 8%"),
    golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 8\n%"),
    golden.replace("6 / 120 * 100 = 5%", "6 / 120 = 0.05 или 5,0%"),
    golden.replace("8 / 100 * 100 = 8%", "8 / 100 = 0,08"),
    golden.replace("6 / 120 * 100 = 5%", "6 / 120 × 100% = 5%"),
    golden.replace("400 / 100", "\\frac{400}{100}")]) {
    const report = reportRubric(text);
    assert.equal(report.passed, true);
    assert.deepEqual(Object.values(report.formulas), Array(4).fill("verified"));
  }
  const receipt = reportRubric(golden + " PRIVATE 400/100=9007199254740993");
  assert.doesNotMatch(JSON.stringify(receipt.formulas), /PRIVATE|900719/);
});

test("synthetic rubric rejects wrong numbers, percentage-point confusion and absent limitations", () => {
  assert.equal(reportRubric(golden).passed, true);
  assert.equal(reportRubric(golden.replace("(−25%)", "(сократилось на 25%)")).passed, true);
  assert.equal(reportRubric(golden.replace("= 4 ч", "= 4.00 ч")).passed, true);
  assert.equal(reportRubric(golden.replace("−3 п.п.", "−3 процентных пункта")).passed, true);
  for (const text of [golden.replace("= 4", "= 5"), golden.replace("−3 п.п.", "−3%"),
    golden.replace("−3 п.п.", "−3 процентных балла"), golden.replace("−3 п.п.", "снижение на +3 п.п."),
    golden.replace("100 заявок", "900 заявок").replace("120 (+20%)", "930 (+20%)"),
    golden.replace("+20%", "рост на −20%"), golden.replace("−25%", "снижение на +25%"),
    golden.replace("= 4", "= 4.5"), golden.replace("+20%", "+200%"), golden.replace("+20%", "рост на 120%"),
    golden.replace("400 /", "1400 /"), golden.replace("8 / 100", "18 / 100"),
    golden.replace("−25%", "снижение на 125%"), golden.replace("−3 п.п.", "снижение на 13 п.п."),
    golden.replace("−25%", "−20%"), golden.replace("Причины изменений установить нельзя.", ""), golden.replace("Учебные", "Боевые")]) {
    assert.equal(reportRubric(text).passed, false);
  }
});

test("history evidence excludes payloads, secrets, failures and host identities", () => {
  const evidence = historyEvidence({ events: [{ eventId: 1, eventType: 7, workflowTaskCompletedEventAttributes: {
    identity: "secret-host", payload: "secret-token", }, memo: "private data", failure: { stackTrace: "/Users/private" } }] });
  assert.deepEqual(evidence, [{ eventId: "1", type: 7, qualificationWorker: "redacted" }]);
});

function runGate(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/qualify-internal-report.mjs"], { cwd: root,
      env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; }); child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject); child.on("exit", (code) => resolve({ code, output }));
  });
}

test("absent infrastructure is a nonzero FAIL with evidence, never skip or PASS", { timeout: 30_000 }, async () => {
  const output = `docs/qualification/internal-report/evidence/local-test-${randomUUID()}`;
  try {
    const run = await runGate({ AGAT_QUALIFICATION_OUTPUT: output,
      AGAT_QUALIFICATION_OLLAMA_URL: "http://127.0.0.1:1", AGAT_QUALIFICATION_TEMPORAL_ADDRESS: "127.0.0.1:1" });
    assert.equal(run.code, 2, run.output);
    const evidence = JSON.parse(fs.readFileSync(path.join(root, output, "result.json")));
    assert.equal(evidence.status, "FAIL");
    assert.ok(evidence.checks.some((check) => check.id === "ollama" && check.status === "FAIL"));
    assert.ok(evidence.checks.some((check) => check.id === "temporal" && check.status === "FAIL"));
    assert.equal(evidence.checks.find((check) => check.id === "download").status, "NOT_RUN");
    const before = fs.readFileSync(path.join(root, output, "result.json"), "utf8");
    assert.notEqual((await runGate({ AGAT_QUALIFICATION_OUTPUT: output })).code, 0);
    assert.equal(fs.readFileSync(path.join(root, output, "result.json"), "utf8"), before, "existing evidence is immutable");
    assert.doesNotMatch(before, /secret-token|Authorization|\/Users\/|stackTrace|"vector":/);
  } finally { fs.rmSync(path.join(root, output), { recursive: true, force: true }); }
});

test("failed process diagnostics use only the failed role and matching attempt's known limit", () => {
  const install = {agentIds: {analyst: "agent"}};
  const stage = {id: "stage", status: "failed", agent: {id: "agent"}, attempt: 2, output: "private"};
  const event = {stageId: "stage", type: "stage.failed", message: "private", data: {attempt: 2, contextLimit: "embedding_input"}};
  const trace = {truncated: false, run: {stages: [stage]}, events: [event]};
  assert.equal(processFailureCode(trace, install), "PROCESS_FAILED_ANALYST_EMBEDDING_INPUT");
  event.data.contextLimit = "private";
  assert.equal(processFailureCode(trace, install), "PROCESS_FAILED_ANALYST");
  event.data.contextLimit = "model_output";
  event.data.attempt = 1;
  assert.equal(processFailureCode(trace, install), "PROCESS_FAILED_ANALYST");
  assert.equal(processFailureCode(trace, {agentIds: {private: "agent"}}), "PROCESS_FAILED");
  assert.equal(processFailureCode({...trace, truncated: true}, install), "PROCESS_FAILED");
  assert.equal(processFailureCode(undefined, install), "PROCESS_FAILED");
});
