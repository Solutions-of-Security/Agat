import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReportTaskForm } from "../src/components/ReportTaskForm.tsx";
import type { ProcessPackInstallation } from "../src/processPacks.ts";
import type { ReportDecisionRecord } from "../src/types.ts";
import { reportFactBasis, verifiedReportFacts } from "../src/reportFacts.ts";
import { matchesDecision, pilotRate, reportTaskInput, sameInstallation, verifiedReportReceipt } from "../src/reportTasks.ts";

const active: ProcessPackInstallation = { packId: "internal-report", processId: randomUUID(), version: 3, processVersion: 1,
  model: "private", agentIds: { reviewer: randomUUID() }, knowledgeCollectionIds: [randomUUID()], manifestSha256: "a".repeat(64),
  installedAt: new Date().toISOString() };
const artifactId = randomUUID(), sourceSha256 = "e".repeat(64), runId = randomUUID();
const decision: ReportDecisionRecord = { id: randomUUID(), profile: "business-report-decision.v1", revision: 4, artifactId,
  sourceSha256, runId, reason: "Do not send this to the model", actor: "reviewer", createdAt: new Date().toISOString(),
  reworkTaskId: null, decision: "accepted", binding: { artifactId, sourceSha256, runId, processId: active.processId,
    processVersion: 1, stageId: randomUUID(), processInstanceId: randomUUID(), graphSha256: "b".repeat(64),
    inputSha256: "c".repeat(64), schemaSha256: "d".repeat(64) } };

test("a pilot follow-up refers to an exact version and decision without copying private feedback", () => {
  const id = randomUUID();
  assert.deepEqual(reportTaskInput(active, "fresh request", "queue", id, decision), { requestId: id, input: "fresh request",
    manifestSha256: active.manifestSha256, startMode: "queue", previous: { artifactId, expectedSha256: sourceSha256,
      decisionId: decision.id, expectedRevision: 4 } });
  assert.equal(matchesDecision(null, decision), false);
  assert.equal(matchesDecision({ ...active, version: 2 }, decision), true);
  assert.equal(matchesDecision({ ...active, version: 4 }, decision), true);
  assert.throws(() => reportTaskInput({ ...active, version: 5 }, "request", "now", id));
  assert.equal(sameInstallation(active, { ...active }), true);
  for (const change of [{ version: 1 }, { version: 5 }, { processId: randomUUID() }, { packId: "other" }, { processVersion: 2 }]) {
    const changed = { ...active, ...change };
    assert.equal(sameInstallation(active, changed), false);
    assert.throws(() => reportTaskInput(changed, "request", "now", id, decision));
  }
  assert.equal(sameInstallation(active, { ...active, manifestSha256: "e".repeat(64) }), false);
});

test("only a table installation offers a two-period form for initial, repeated and corrected tasks", () => {
  const render = (version: number, previous?: ReportDecisionRecord) => renderToStaticMarkup(createElement(ReportTaskForm,
    { installation: { ...active, version }, previous, preflight: null, onRun() {} }));
  for (const previous of [undefined, decision, { ...decision, decision: "rework_requested" as const }]) {
    const form = render(4, previous);
    assert.match(form, /Столбец группы.*Первый период.*Второй период.*Столбец показателя.*Операция/);
    assert.doesNotMatch(form, /Период документов|Метки в источнике|Do not send/);
  }
  assert.match(render(3), /Период документов.*Метки в источнике/);
  assert.doesNotMatch(render(2), /Метки в источнике|Операция/);
  assert.doesNotMatch(render(5), /Запустить отчёт/);
});

test("a lost submission cannot redirect a user to an unrelated or malformed run", () => {
  const item = { intent: "repeat" as const, taskId: randomUUID(), runId: randomUUID(), instanceId: randomUUID(), created: false };
  assert.equal(verifiedReportReceipt(item, decision), item);
  assert.throws(() => verifiedReportReceipt(item));
  assert.throws(() => verifiedReportReceipt({ ...item, runId: "other#runs" }, decision));
  const rework = { ...decision, decision: "rework_requested" as const };
  assert.throws(() => verifiedReportReceipt(item, rework));
  assert.equal(verifiedReportReceipt({ ...item, intent: "rework" }, rework).runId, item.runId);
  assert.equal(verifiedReportReceipt({ ...item, intent: "initial" }).runId, item.runId);
});

test("missing observations and a measured zero stay distinct", () => {
  assert.equal(pilotRate(null), "Нет данных");
  assert.match(pilotRate(0), /^0\s*%$/);
  assert.match(pilotRate(1), /^100\s*%$/);
  assert.match(pilotRate(1 / 2001), /^менее 0,1\s*%$/);
  assert.match(pilotRate(1 / 1000), /^0,1\s*%$/);
  assert.match(pilotRate(999 / 1000), /^99,9\s*%$/);
  assert.match(pilotRate(1999 / 2000), /^более 99,9\s*%$/);
  assert.match(pilotRate(2 / 3), /^66,7\s*%$/);
});

test("only verified, current accepted claims in the selected project can appear in the memory picker", () => {
  assert.throws(() => reportFactBasis({ ...decision, decision: "rework_requested" }));
  const basis = reportFactBasis(decision);
  const claim = { id: "volume", text: "July 100", sourceRefs: ["K1"] };
  const preview = { projectId: "pilot", artifactId, sourceSha256, decisionId: decision.id, decisionRevision: decision.revision,
    agentId: randomUUID(), version: 3, claims: [claim] };
  assert.deepEqual(verifiedReportFacts(preview, basis, "pilot").claims, [claim]);
  assert.deepEqual(verifiedReportFacts({ ...preview, version: 4 }, basis, "pilot").claims, [claim]);
  assert.doesNotMatch(JSON.stringify(basis), /Do not send/);
  for (const part of [{ projectId: "another" }, { sourceSha256: "a".repeat(64) }, { decisionRevision: 1 },
    { decisionId: randomUUID() }, { version: 1 }, { version: 5 }, { artifactId: randomUUID() }, { claims: [claim, claim] },
    { claims: [{ ...claim, sourceRefs: [] }] }, { claims: [{ ...claim, sourceRefs: ["unknown"] }] }]) {
    assert.throws(() => verifiedReportFacts({ ...preview, ...part }, basis, "pilot"));
  }
});

test("only initial tracked tasks on the matching v4 offer to fill an example", () => {
  const render = (version: number, tracked: boolean, previous?: ReportDecisionRecord) => renderToStaticMarkup(
    createElement(ReportTaskForm, {installation: {...active, version}, tracked, previous, example: "requests-csv.v1",
      preflight: null, onRun() {}}));
  assert.match(render(4, true), /Заполнить пример/);
  assert.doesNotMatch(render(3, true), /Заполнить пример/);
  assert.doesNotMatch(render(4, false), /Заполнить пример/);
  assert.doesNotMatch(render(4, true, decision), /Заполнить пример/);
  assert.doesNotMatch(render(4, true, {...decision, decision: "rework_requested"}), /Заполнить пример/);
});
