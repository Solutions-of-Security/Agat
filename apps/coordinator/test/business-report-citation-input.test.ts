import assert from "node:assert/strict";
import test from "node:test";
import { citationInputs } from "../../../scripts/lib/report-citation-input.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { studyCases } from "../../../scripts/lib/report-profile-study.js";
import { repairCases } from "../../../scripts/lib/report-repair-case.js";
import { studySeries } from "./report-study-log-fixture.js";

const fixture = studySeries();
const raw = fixture.log();
const cases = repairCases(raw, fixture.header.codeSha256, sha(raw));
const inputs = cases.map(item => item.original());

test("only the worker's marker notice can differ, and every reference comes from the visible fragment", () => {
  const pairs = citationInputs(inputs);
  const { tasks } = studyCases();
  assert.equal(pairs.length, 120);
  assert.equal(pairs.filter(pair => pair.hasHint).length, 96);
  pairs.forEach(({ guided, control, hasHint }, i) => {
    const item = cases[i]!;
    assert.deepEqual(control, item.original());
    assert.deepEqual(guided[0], control[0]);
    assert.equal(guided.length, 2);
    const original = control[1]!.content;
    assert.equal(guided[1]!.role, "user");
    assert.ok(guided[1]!.content.endsWith(original));
    const cells = tasks.find(task => task.id === item.id)!.cells;
    if (cells === null) {
      assert.equal(hasHint, false);
      assert.deepEqual(guided, control);
      return;
    }
    assert.equal(hasHint, true);
    const prefix = guided[1]!.content.slice(0, -original.length);
    const markers = prefix.match(/\["K\d+"(?:,"K\d+")*\]/g);
    assert.ok(markers && markers.length === 2);
    const calculation: string[] = JSON.parse(markers[0]!);
    const values: string[] = JSON.parse(markers[1]!);
    const sources: { marker: string; content: string }[] = JSON.parse(original).sources;
    const covers = (id: string, address: string) => sources.find(s => s.marker === id)!.content
      .split("\n").some(line => line.startsWith('"CSV"!' + address + " "));
    for (const address of ["A1", "B1", "C1", ...cells.flatMap(cell =>
      ["A", "B", "C"].map(column => column + cell.slice(1)))]) {
      assert.ok(calculation.some(id => covers(id, address)));
    }
    assert.deepEqual(values, calculation.filter(id => cells.some(cell => covers(id, cell))));
    for (const cell of cells) assert.ok(values.some(id => covers(id, cell)));
    assert.ok(!/[0-9]/.test(prefix.replace(/K\d+|calculations\[0\]/g, "")));
  });
});

test("hints follow evidence, not the task id, a fixed header position or the answer key", () => {
  const pair = cases[1]!.original();
  const data = JSON.parse(pair[1]!.content);
  const [header, middle, last] = data.sources;
  [header.content, last.content] = [last.content, header.content];
  pair[1]!.content = JSON.stringify(data);
  const swapped = citationInputs([pair])[0]!;
  assert.ok(swapped.hasHint);
  assert.match(swapped.guided[1]!.content.slice(0, -pair[1]!.content.length), /\["K1","K2"\]/);
  const other = JSON.parse(cases.find(row => row.id === "district-325")!.original()[1]!.content);
  const unrelated = other.sources.find((source: { content: string }) =>
    ![header, middle, last].some(fragment => fragment.content === source.content));
  assert.ok(unrelated);
  last.content = unrelated.content;
  pair[1]!.content = JSON.stringify(data);
  const missing = citationInputs([pair])[0]!;
  assert.equal(missing.hasHint, false);
  assert.deepEqual(missing.control, missing.guided);
});

test("a changed fragment, duplicated hit or reassigned marker aborts preparation", () => {
  const input = cases[1]!.original();
  const original = input[1]!.content;
  for (const change of ["bytes", "repeat", "marker", "extra"]) {
    const data = JSON.parse(original);
    if (change === "bytes") data.sources[0].content += " ";
    if (change === "repeat") data.sources[1].content = data.sources[0].content;
    if (change === "marker") data.sources[1].marker = "K4";
    if (change === "extra") data.expected = 64;
    input[1]!.content = JSON.stringify(data);
    assert.throws(() => citationInputs([input]), /fragment|Unexpected field/);
  }
});

test("the worker notice retains Cyrillic independently of the host I/O encoding", () => {
  const previous = process.env.PYTHONIOENCODING;
  try {
    process.env.PYTHONIOENCODING = "cp1251";
    const [pair] = citationInputs([cases[1]!.original()]);
    const prefix = pair!.guided[1]!.content.slice(0, -pair!.control[1]!.content.length);
    assert.ok(prefix.startsWith("Маркеры найденных ячеек для сравнения по таблице."));
    assert.ok(prefix.endsWith("(сами значения).\n\n"));
    assert.ok(!prefix.includes("\uFFFD"));
  } finally {
    if (previous === undefined) delete process.env.PYTHONIOENCODING;
    else process.env.PYTHONIOENCODING = previous;
  }
});
