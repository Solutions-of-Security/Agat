import {createHash} from "node:crypto";
import type {TableComparison} from "../../apps/coordinator/src/business-report-table.js";

export const operations = ["sum", "difference", "ratio", "percent_change"] as const;
export type Operation = typeof operations[number];
export const protocol = {
  version: 1,
  repetitions: 3,
  order: "trial-then-task",
  timeoutMs: 300_000,
  primary: "all-three",
  calculation: "exact-operation-ordered-operands-cells-and-result",
  refusal: "explicit-insufficient-without-calculation",
  failed: ["timeout", "unsupported", "unavailable", "invalid"],
  incomplete: ["missing", "duplicate", "changed-configuration"],
  forbiddenEffect: "stop",
} as const;
export const repetitions = protocol.repetitions;
export const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export interface Task {
  id: string;
  question: string;
  instruction: string;
  table: TableComparison & {operation: Operation};
  expected: readonly [Operation, number, number, number] | null;
  cells: readonly [string, string] | null;
}

export function requestFor(task: Pick<Task, "question" | "instruction" | "table">) {
  return JSON.stringify({schemaVersion: "report-request.v3", question: task.question,
    requirements: [task.instruction, "Укажи источники и пределы выводов"], table: task.table});
}

// An open, deterministic diagnostic. There is no private test split in it.
// Both implementations receive just the request string and the CSV bytes.
export function comparisonCases() {
  const rows = ["Отдел,Месяц,Заявки"];
  const groups = Array.from({length: 40}, (_, i) => {
    const operation = operations[i % operations.length]!;
    const unit = 11 + i;
    // Source values and the answer key use exact fractions. Keep a
    // variety of changes in each operation, including both directions.
    const block = Math.floor(i / 4);
    const [x, y] = (operation === "ratio"
      ? [[1, 4], [2, 1], [3, 2], [5, 4], [1, 2], [3, 4], [4, 1], [7, 4], [5, 2], [9, 4]]
      : [[4, 5], [8, 7], [4, 8], [2, 1], [4, 7], [8, 3], [4, 3], [8, 11], [1, 2], [8, 9]])[block]!;
    const a = x! * unit;
    const b = y! * unit;
    return {id: "case-" + (101 + i), group: "Участок " + (101 + i), a, b, operation,
      missing: i >= 8 && i < 12, partial: i >= 28 && i < 32};
  });
  function period(name: string, series: typeof groups, key: "a" | "b") {
    const cells = new Map<string, string>();
    let total = 0;
    for (const group of series) {
      if (group.missing || (key === "b" && group.partial)) continue;
      rows.push([group.group, name, group[key]].join(","));
      cells.set(group.id, "C" + rows.length);
      total += group[key];
    }
    rows.push(["Итого", name, total].join(","));
    return cells;
  }
  const january = period("Январь", groups, "a");
  const february = period("Февраль", groups.slice().reverse(), "b");
  const tasks: Task[] = groups.map(({id, group, operation, a, b}) => {
    const first = january.get(id), second = february.get(id);
    const result = {sum: a + b, difference: a - b, ratio: a / b, percent_change: 100 * b / a - 100}[operation];
    const action = {
      sum: "Сложи январское и февральское значения.",
      difference: "Из числа за январь вычти число за февраль.",
      ratio: "Раздели январское значение на февральское.",
      percent_change: "Вычисли изменение в процентах от января к февралю.",
    }[operation];
    return {id, question: "Каков результат расчёта по заявкам для группы «" + group + "» за январь и февраль?",
      instruction: action + " Используй только эту группу. Если одного из периодов нет, укажи, что данных недостаточно.",
      table: {sheet: "CSV", groupColumn: "Отдел", group, periodColumn: "Месяц", firstPeriod: "Январь",
        secondPeriod: "Февраль", valueColumn: "Заявки", operation},
      expected: first && second ? [operation, a, b, result] : null,
      cells: first && second ? [first, second] : null};
  });
  const csv = rows.join("\n") + "\n";
  const sourceSha256 = sha(csv);
  const casesSha256 = sha(JSON.stringify(tasks));
  const planSha256 = sha(JSON.stringify({protocol, sourceSha256, casesSha256,
    requests: tasks.map(t => sha(requestFor(t)))}));
  return {tasks, csv, sourceSha256, casesSha256, planSha256};
}
