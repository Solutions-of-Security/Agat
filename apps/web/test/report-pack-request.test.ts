import assert from "node:assert/strict";
import { test } from "node:test";
import { reportPackRequest } from "../src/processPacks.ts";
import type { ReportTable } from "../src/reportTable.ts";

test("report form creates the strict request contract and preserves distinct requirements", () => {
  const value = reportPackRequest(" Compare periods ", " July–August ", " Use sources \r\n\nUse sources\nShow formulas");
  assert.equal(value.error, null);
  assert.deepEqual(JSON.parse(value.input!), { schemaVersion: "report-request.v1", question: "Compare periods", period: "July–August", requirements: ["Use sources", "Show formulas"] });
});

test("required fields, excessive requirements and byte overflow cannot become a start payload", () => {
  assert.equal(reportPackRequest(" ", "July", "").input, null);
  assert.equal(reportPackRequest("Question", " ", "").input, null);
  assert.equal(reportPackRequest("q".repeat(8001), "July", "").input, null);
  assert.equal(reportPackRequest("Question", "p".repeat(161), "").input, null);
  assert.equal(reportPackRequest("Question", "July", Array.from({ length: 21 }, (_, i) => `Rule ${i}`).join("\n")).input, null);
  assert.equal(reportPackRequest("Question", "July", "r".repeat(8001)).input, null);
  const large = Array.from({ length: 8 }, (_, i) => `Rule ${i} ${"Ж".repeat(7000)}`).join("\n");
  assert.match(reportPackRequest("Question", "July", large).error!, /100 000 байт/);
  assert.equal(reportPackRequest("Question", "July", "").error, null);
});

test("optional fragment labels select only the scoped contract and reject malformed entries", () => {
  const request = reportPackRequest("Рост", "Июль", "", "  Отдел 1  \r\n\nОтдел 1\n(Центр)");
  assert.deepEqual(JSON.parse(request.input!), { schemaVersion: "report-request.v2", question: "Рост", period: "Июль",
    requirements: [], requiredSourceTerms: ["Отдел 1", "(Центр)"] });
  assert.equal(JSON.parse(reportPackRequest("Рост", "Июль", "", "\n ").input!).schemaVersion, "report-request.v1");
  for (const invalid of ["x".repeat(121), ".*", "текст\tстрока", Array.from({ length: 11 }, (_, i) => String(i)).join("\n")]) {
    assert.equal(reportPackRequest("Рост", "Июль", "", invalid).input, null);
  }
});

const table: ReportTable = { sheet: "CSV", groupColumn: "Отдел", group: "Бухгалтерия", periodColumn: "Месяц",
  firstPeriod: "Январь", secondPeriod: "Февраль", valueColumn: "Заявки", operation: "percent_change" };

test("the table pack sends ordered periods and exactly one operation without legacy period or labels", () => {
  for (const operation of ["sum", "difference", "ratio", "percent_change", "percentage_points"] as const) {
    const comparison = { ...table, operation };
    const result = reportPackRequest(" Сравни заявки ", comparison, " Покажи формулу\nПокажи формулу");
    assert.deepEqual(JSON.parse(result.input!), { schemaVersion: "report-request.v3", question: "Сравни заявки",
      requirements: ["Покажи формулу"], table: comparison });
  }
  assert.equal(reportPackRequest("q", { ...table, group: "𐐀".repeat(120), sheet: "Л".repeat(31) }, "").error, null);
  assert.equal(reportPackRequest("q", table, "", "Заявки").input, null);
});

test("a table comparison rejects unknown fields, invalid labels and duplicate headers or periods after normalization", () => {
  for (const change of [{ sheet: "A".repeat(32) }, { group: "𐐀".repeat(121) }, { groupColumn: " " }, { group: "A\u2028B" },
    { firstPeriod: "A\tB" }, { valueColumn: "*" }, { operation: "toString" }, { extra: true },
    { valueColumn: " ОТДЕЛ " }, { periodColumn: "Мои   числа", groupColumn: "мои числа" },
    { firstPeriod: "Май", secondPeriod: " МАИ\u0306 " }, { firstPeriod: undefined }]) {
    assert.equal(reportPackRequest("q", { ...table, ...change } as ReportTable, "").input, null);
  }
});
