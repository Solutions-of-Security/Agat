import assert from "node:assert/strict";
import {acceptedLink, rejectedLinks} from "../../../tests/fixtures/form-links.mjs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import React, { createElement } from "react";
import { formDefinitionIssues, prepareProcessFormData, prepareStartForm, readStartFields } from "../src/processForms.ts";
import { ProcessFormFields } from "../src/components/ProcessFormFields.tsx";
import { processReadiness } from "../src/processReadiness.ts";
import type { ProcessApprovalForm, ProcessGraph } from "../src/types.ts";

Object.assign(globalThis, { React });

const form: ProcessApprovalForm = { title: "Проверка", description: "Дополните данные", fields: [
  { id: "count", label: "Количество", type: "number", required: true },
  { id: "decision", label: "Решение", type: "select", required: true, options: ["Доработать", "Готово"] },
  { id: "confirmed", label: "Подтверждение", type: "checkbox", required: true },
] };

test("form submission distinguishes empty/zero/false and checks required fields and options", () => {
  assert.deepEqual(prepareProcessFormData(form, { count: "0", decision: "Готово", confirmed: true }), {
    data: { count: 0, decision: "Готово", confirmed: true }, errors: {},
  });
  const invalid = prepareProcessFormData(form, { count: "", decision: "Other", confirmed: false });
  assert.deepEqual(Object.keys(invalid.errors), ["count", "decision", "confirmed"]);
  assert.deepEqual(invalid.data, {});
  assert.deepEqual(formDefinitionIssues(form), []);
  assert.ok(formDefinitionIssues({ ...form, fields: [...form.fields, form.fields[0]!] }).length);
});

test("form controls have linked labels, choices and inline errors", () => {
  const html = renderToStaticMarkup(createElement(ProcessFormFields, { form, values: {}, errors: { count: "Введите число" }, onChange: () => {} }));
  assert.match(html, /<legend>Проверка<\/legend>/);
  assert.match(html, /type="number"/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /<label for="/);
  assert.match(html, /<option value="Готово">Готово<\/option>/);
});

test("editor readiness points to missing loop connections, invalid limit and incomplete forms", () => {
  const graph: ProcessGraph = { nodes: [
    { id: "start", name: "Старт", type: "start", position: { x: 0, y: 0 }, config: {} },
    { id: "loop", name: "Цикл", type: "loop", position: { x: 200, y: 0 }, config: { maxIterations: 0, condition: { source: "last_output", operator: "always", value: "", caseSensitive: false } } },
    { id: "end", name: "Конец", type: "end", position: { x: 400, y: 0 }, config: {} },
  ], edges: [{ id: "s-l", source: "start", target: "loop", branch: "default" }, { id: "l-e", source: "loop", target: "end", branch: "exit" }] };
  assert.deepEqual(processReadiness(graph, []).map((issue) => issue.id), ["loop:branches", "loop:limit"]);
  graph.nodes[1] = { ...graph.nodes[1]!, type: "approval", config: { approvalMode: "input" } };
  assert.ok(processReadiness(graph, []).some((issue) => issue.id === "loop:form"));
});

test("start forms encode only checked values, retain zero and account for JSON expansion", () => {
  const initial = prepareStartForm(form, {});
  assert.equal(initial.input, "");
  assert.deepEqual(initial.visibleErrors, {});
  const good = {count: "0", decision: "Готово", confirmed: true};
  assert.deepEqual(JSON.parse(prepareStartForm(form, good).input), {...good, count: 0});
  const tooLarge = prepareStartForm(form, {...good, count: "9007199254740993"});
  assert.equal(tooLarge.input, "");
  assert.match(tooLarge.visibleErrors.count!, /целое/);
  assert.equal(prepareStartForm(form, {...good, confirmed: false}).input, "");
  const fields = Array.from({length: 5}, (_, index) => ({id: "key" + index, label: "Text", required: true, type: "text" as const}));
  const result = prepareStartForm({...form, fields}, Object.fromEntries(fields.map(f => [f.id, '"'.repeat(10000)])));
  assert.ok(result.tooLong);
  assert.equal(result.input, "");
});

test("start form readiness catches empty schemas and conflicting modes before publication", () => {
  const graph: ProcessGraph = {
    nodes: [{id: "s", type: "start", name: "Заявка", config: {inputForm: form}, position: {x: 0, y: 0}},
      {id: "e", type: "end", name: "Итог", config: {}, position: {x: 200, y: 0}}],
    edges: [{id: "se", source: "s", target: "e", branch: "default"}],
  };
  assert.deepEqual(processReadiness(graph, []), []);
  const start = graph.nodes[0]!;
  for (const conflict of [{inputTemplate: "other"}, {inputContract: "report-request.v1"}]) {
    start.config = {inputForm: form, ...conflict};
    assert.ok(processReadiness(graph, []).some(issue => issue.id === "s:start-mode"));
  }
  start.config = {inputForm: {...form, fields: [], resultExample: "x".repeat(2001)}};
  assert.deepEqual(processReadiness(graph, []).map(issue => issue.id), ["s:start-form-0", "s:example"]);
});

test("the form builder enforces the coordinator's trimmed option limit", () => {
  const withLength = (length: number) => formDefinitionIssues({...form,
    fields: [{...form.fields[1]!, options: [" " + "Я".repeat(length) + " "]}]});
  assert.deepEqual(withLength(200), []);
  assert.match(withLength(201)[0]!, /до 200/);
});

test("HTTPS links validate the same way in the start and human forms, without fetching the link", () => {
  const schema: ProcessApprovalForm = {title: "Источник", description: "", fields: [
    {id: "source", type: "url", label: "Документ", required: true},
  ]};
  const valid = acceptedLink;
  for (const source of rejectedLinks) {
    assert.match(prepareProcessFormData(schema, {source}).errors.source!, /HTTPS/);
    assert.equal(prepareStartForm(schema, {source}).input, "");
  }
  assert.equal(prepareStartForm(schema, {}).input, "");
  assert.deepEqual(prepareProcessFormData(schema, {source: valid}), {data: {source: valid}, errors: {}});
  assert.equal(prepareStartForm(schema, {source: valid}).input, JSON.stringify({source: valid}));
});

test("a file field is restricted to start forms, has a specific format and never accepts inline text", () => {
  const fileForm: ProcessApprovalForm = {title: "Вход", description: "", fields: [
    {id: "file", label: "Текст", type: "file", format: "txt", required: true},
  ]};
  assert.match(formDefinitionIssues(fileForm).join(" "), /только в форму запуска/);
  assert.deepEqual(formDefinitionIssues(fileForm, true), []);
  const read = (schema: ProcessApprovalForm) => readStartFields({processId: "p", version: 1, name: "Обработка",
    graph: {nodes: [{type: "start", config: {inputForm: schema}}]}} as Parameters<typeof readStartFields>[0], "p", 1);
  assert.equal(read(fileForm).schema, fileForm);
  for (const format of [undefined, "", "TXT", "abc", ["txt"]]) {
    const broken = {...fileForm, fields: [{...fileForm.fields[0], format}]} as ProcessApprovalForm;
    assert.throws(() => read(broken), /схему формы/);
  }
  assert.equal(prepareStartForm(fileForm, {file: "Не файл"}).input, "{}");
  const html = renderToStaticMarkup(createElement(ProcessFormFields, {form: fileForm, values: {}, onChange() {}}));
  assert.doesNotMatch(html, /<input/);
  assert.match(html, /Выбор файла доступен при запуске/);
});
