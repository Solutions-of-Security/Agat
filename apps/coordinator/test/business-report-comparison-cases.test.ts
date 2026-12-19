import assert from "node:assert/strict";
import {test} from "node:test";
import {TABLE_REPORT_INPUT_CONTRACT, validateBusinessReportInput} from "../src/business-contracts.js";
import {comparisonCases, operations, repetitions, requestFor, sha} from "../../../scripts/lib/report-comparison-cases.js";

test("the comparison binds 40 distinct table requests to a common CSV and a separate answer key", () => {
  const {tasks, csv, planSha256} = comparisonCases();
  assert.equal(planSha256, "d3b6d4d0bea87f16de2bb9407fd55ca7ea4d7c9b1f39df285ca03916d61ef271");
  assert.equal(repetitions, 3);
  assert.equal(tasks.length, 40);
  assert.equal(new Set(tasks.map(t => t.id)).size, 40);
  assert.equal(new Set(tasks.map(t => t.table.group)).size, 40);
  assert.equal(new Set(tasks.map(t => requestFor(t))).size, 40);
  for (const task of tasks) {
    const {expected, cells, id, ...input} = task;
    const request = requestFor(task);
    assert.equal(requestFor(input), request);
    assert.deepEqual(Object.keys(JSON.parse(request)).sort(), ["question", "requirements", "schemaVersion", "table"]);
    assert.equal(validateBusinessReportInput(request, TABLE_REPORT_INPUT_CONTRACT).inputSha256, sha(request));
  }
  assert.equal(csv.split("\n")[0], "Отдел,Месяц,Заявки");
  assert.ok(csv.endsWith("\n"));
});

test("an independent row scan recovers both addresses, signed arithmetic and both incomplete cases in each operation", () => {
  const {csv, tasks} = comparisonCases();
  const rows = csv.trimEnd().split("\n").slice(1).map((line, i) => {
    const [group, period, value] = line.split(",");
    return {cell: "C" + (i + 2), group, period, value: Number(value)};
  });
  assert.equal(rows.length, 70);
  const order = tasks.map(t => t.table.group);
  for (const [period, cell, count, total] of [["Январь", "C38", 36, 5900], ["Февраль", "C71", 32, 4067]] as const) {
    const values = rows.filter(r => r.period === period && r.group !== "Итого");
    assert.equal(values.length, count);
    const groups = values.map(r => r.group);
    const present = order.filter(group => groups.includes(group));
    assert.deepEqual(groups, period === "Январь" ? present : present.reverse());
    assert.equal(values.reduce((sum, r) => sum + r.value, 0), total);
    assert.deepEqual(rows.filter(r => r.period === period && r.group === "Итого"), [{group: "Итого", period, cell, value: total}]);
  }
  for (const operation of operations) {
    const subset = tasks.filter(t => t.table.operation === operation);
    assert.equal(subset.length, 10);
    const counts = [0, 0, 0];
    for (const task of subset) {
      const matches = rows.filter(r => r.group === task.table.group);
      counts[matches.length]!++;
      if (matches.length < 2) {
        if (matches.length === 1) assert.equal(matches[0]!.period, "Январь");
        assert.equal(task.expected, null);
        assert.equal(task.cells, null);
        continue;
      }
      const first = matches.find(r => r.period === task.table.firstPeriod);
      const second = matches.find(r => r.period === task.table.secondPeriod);
      assert.ok(first && second);
      const a = first.value, b = second.value;
      const answer = {sum: a + b, difference: a - b, ratio: a / b, percent_change: (b - a) / Math.abs(a) * 100}[operation];
      assert.deepEqual(task.cells, [first.cell, second.cell]);
      assert.deepEqual(task.expected, [operation, a, b, answer]);
    }
    assert.deepEqual(counts, [1, 1, 8]);
  }
});
