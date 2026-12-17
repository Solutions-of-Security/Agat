import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReportDraft } from "../src/components/ReportDraft.tsx";
import { draftFormula, reportForApproval, reportRejection, unsavedReport } from "../src/reportPreview.ts";
import type { AgatEvent, KnowledgeSource, Run, StageApproval } from "../src/types.ts";

const body = {
  schemaVersion: "business-report.v1", status: "ready", summary: "Total",
  claims: [{ id: "total", text: "2 + 3", sourceRefs: ["K2"] }],
  calculations: [{ id: "value", operation: "sum", operands: [2, 3], result: 5, sourceRefs: ["K2"] }],
  limitations: ["Synthetic"], artifactRefs: [],
};
function fixture(payload: unknown = body) {
  const output = JSON.stringify(payload);
  const run = { id: "report", process: { processId: "single" }, status: "waiting_approval",
    input: JSON.stringify({schemaVersion: "report-request.v2", question: "Total?", period: "July",
      requirements: ["Cite sources"], requiredSourceTerms: ["Central"]}),
    stages: [{id: "author", attempt: 1, position: 0, processNodeId: "reviewer", kind: "agent", status: "completed", output},
      {id: "check", processNodeId: "approval", kind: "approval", status: "waiting_approval"}] } as Run;
  const approval: StageApproval = { kind: "stage", runId: run.id, stageId: "check", input: output,
    agentName: "Check", runName: "Report", summary: "Confirm" };
  return {run, approval};
}

test("a report draft requires the matching pending stage and the same exact output", () => {
  const {run, approval} = fixture();
  const draft = reportForApproval(run, approval)!;
  assert.equal(draft.question, "Total?");
  assert.deepEqual(draft.labels, ["Central"]);
  assert.deepEqual(draft.requirements, ["Cite sources"]);
  assert.deepEqual(draft.body.claims[0]!.sourceRefs, ["K2"]);
  for (const changed of [{runId: "other"}, {stageId: "wrong"}, {input: approval.input + " "}]) {
    assert.equal(reportForApproval(run, { ...approval, ...changed }), null);
  }
  assert.equal(reportForApproval(undefined, approval), null);
  assert.equal(unsavedReport({ ...run, input: "ordinary" }), null);
  assert.equal(unsavedReport({ ...run, status: "completed" }), null);
  assert.ok(unsavedReport({ ...run, status: "failed" }));
  assert.equal(reportForApproval({ ...run, status: "failed" }, approval), null);
});

test("a malformed report cannot replace the raw stage input with a misleading preview", () => {
  for (const changed of [{status:"insufficient"}, {claims:[]}, {claims:[null]}, {limitations:[{}]},
    {claims:[{text:"a",sourceRefs:["[K2]"]}]}, {calculations:[{...body.calculations[0],operands:[2]}]},
    {calculations:[{...body.calculations[0],operation:"unknown"}]}]) {
    const {run, approval} = fixture({ ...body, ...changed });
    assert.equal(reportForApproval(run, approval), null);
  }
});

test("the draft preserves numerical signs, operation order and percentage units", () => {
  const base = { sourceRefs:["K1"], operands:[1, 2] as [number, number], result:3 };
  assert.equal(draftFormula({...base,operation:"sum"}), "1 + 2 = 3");
  assert.equal(draftFormula({...base,operation:"difference",result:-1}), "1 − 2 = -1");
  assert.equal(draftFormula({...base,operation:"ratio",result:0.5}), "1 / 2 = 0,5");
  assert.equal(draftFormula({...base,operation:"percentage_points",operands:[0.75,0.875],result:12.5}), "(0,875 − 0,75) × 100 = 12,5 п. п.");
  assert.equal(draftFormula({...base,operation:"percent_change",operands:[-100,-80],result:20}), "((-80) − (-100)) / |(-100)| × 100 = 20 %");
});

test("a report warning is bound to the failed stage and the coordinator event", () => {
  const event: AgatEvent = { id: 1, type: "business.output.validated", runId: "report", nodeId: null, stageId: "selected",
    level: "warn", message: "Report validation", createdAt: "2026-12-13T00:00:00Z", data: { codes: ["calculation_mismatch"] } };
  assert.match(reportRejection([event], "selected")!, /пересчётом/);
  assert.equal(reportRejection([event], "other"), null);
  const hint = (schemaIssue?: unknown, code = "schema_invalid") =>
    reportRejection([{ ...event, data: { codes: [code], schemaIssue } }], "selected")!;
  assert.match(hint({ path: "/claims/0/sourceRefs", rule: "uniqueItems" }), /повторила.*выводе/);
  assert.match(hint({ path: "/calculations/99/sourceRefs", rule: "uniqueItems" }), /повторила.*расчёте/);
  assert.match(hint({ path: "/calculations/1/operands/0", rule: "type" }), /должны быть числами/);
  assert.match(hint({ path: "", rule: "additionalProperties" }), /лишнее поле/);
  assert.match(hint({ path: "/summary", rule: "required" }), /обязательного поля/);
  for (const issue of [undefined, null, { path: {}, rule: "type" }, { path: "/claims/900/sourceRefs", rule: "uniqueItems" },
    { path: "/private-key", rule: "uniqueItems" }, { path: "/summary", rule: "private-value" }]) {
    assert.equal(hint(issue), "Модель вернула ответ с ошибкой в структуре отчёта.");
  }
  assert.equal(hint({ path: "/summary", rule: "required" }, "invalid_json"), hint());
  assert.equal(reportRejection([{...event, type:"worker"}], "selected"), null);
  for (const code of ["table_coverage_incomplete", "table_evidence_missing", "table_evidence_ambiguous", "table_calculation_mismatch", "table_citation_mismatch"]) {
    assert.ok(reportRejection([{ ...event, data: { codes: [code] } }], "selected"));
  }
});

const comparison = { schemaVersion: "report-request.v3", question: "Сумма заявок?", requirements: [],
  table: { sheet: "CSV", groupColumn: "Отдел", group: "Бухгалтерия", periodColumn: "Месяц", firstPeriod: "Январь",
    secondPeriod: "Февраль", valueColumn: "Заявки", operation: "sum" } };

test("table draft renders ordered values with addresses only from the matching reviewer receipt", () => {
  const { run, approval } = fixture();
  run.input = JSON.stringify(comparison);
  const data = { status: "validated", tableCells: ["C2", "C4"] };
  const event: AgatEvent = { id: 2, type: "business.output.validated", runId: run.id, stageId: "author",
    level: "info", nodeId: null, message: "Report validation", createdAt: "2026-12-13T00:00:00Z", data };
  const render = (events: AgatEvent[]) => renderToStaticMarkup(createElement(ReportDraft, { run, approval, events }));
  const html = render([event]);
  assert.match(html, /Бухгалтерия.*Январь.*<strong>2<\/strong>.*<code>C2<\/code>.*Февраль.*<strong>3<\/strong>.*<code>C4<\/code>/);
  assert.match(html, /Открыть запуск и источники/);
  assert.doesNotMatch(html, /Метки в задании|Обязательные метки/);
  for (const events of [[], [event, event], [{...event, stageId: "other"}], [{...event, runId: "other"}],
    [{...event, data: {...data, status: "invalid"}}], [{...event, data: {...data, tableCells: ["C2", "C2"]}}],
    [{...event, data: {...data, tableCells: ["C2", "bad"]}}]]) {
    assert.doesNotMatch(render(events), /<code>/);
    assert.match(render(events), /Бухгалтерия/);
  }
});

test("a table preview requires both a complete comparison and exactly one calculation with its requested operation", () => {
  for (const calculations of [[], [...body.calculations, ...body.calculations], [{ ...body.calculations[0], operation: "ratio" }]]) {
    const { run, approval } = fixture({ ...body, calculations });
    run.input = JSON.stringify(comparison);
    assert.equal(reportForApproval(run, approval), null);
  }
  const { run, approval } = fixture();
  for (const change of [{ period: "July" }, { table: null }, { schemaVersion: "report-request.v4" }, { table: { ...comparison.table, group: "" } }]) {
    assert.equal(reportForApproval({ ...run, input: JSON.stringify({ ...comparison, ...change }) }, approval), null);
  }
});

test("draft links reject abandoned attempts even on a previously queued approval", () => {
  const { run, approval } = fixture();
  const source = { marker: "K2", stageId: "author", retrievalId: "r", provenance: {
    projectId: "p", documentId: "doc", documentName: "doc", chunkId: "c", documentSha256: "a".repeat(64),
  } } as KnowledgeSource;
  const render = (sources: KnowledgeSource[]) => renderToStaticMarkup(createElement(ReportDraft, { run, approval, sources }));
  assert.match(render([source]), /href="#knowledge/);
  run.stages[0]!.attempt = 2;
  assert.doesNotMatch(render([source]), /href="#knowledge/);
  assert.doesNotMatch(render([{ ...source, stageAttempt: 1 }]), /href="#knowledge/);
  assert.match(render([{ ...source, stageAttempt: 2 }]), /href="#knowledge/);
});
