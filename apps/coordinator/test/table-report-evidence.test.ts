import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reportEvidenceContext, SCOPED_REPORT_INPUT_CONTRACT, TABLE_REPORT_INPUT_CONTRACT as contract,
  validateBusinessReportInput, validateBusinessReportOutput, type BusinessReport } from "../src/business-contracts.js";
import { tableReportEvidence, type TableComparison } from "../src/business-report-table.js";
import { extractCsv } from "../src/knowledge-tables.js";
import { getInternalReportPack } from "../src/process-packs.js";
import type { KnowledgeSource } from "../src/types.js";

const pack = getInternalReportPack(4);
const sample = JSON.parse(pack.sample.input) as { table: TableComparison };
const table = sample.table;
const request = (overrides: Partial<TableComparison> = {}) => JSON.stringify({ ...sample, table: { ...table, ...overrides } });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const csv = (s: string) => extractCsv(Buffer.from(s)).content.trimEnd();
const data = csv("Отдел,Месяц,Заявки\nБухгалтерия,Январь,8\nБухгалтерия,Февраль,10\n");
function hit(content: string, marker = "K1", documentId = "doc"): KnowledgeSource {
  return { marker, content, excerpt: data, createdAt: "", retrievalId: "r", stageId: "s",
    provenance: { projectId: "p", collectionId: "c", collectionName: "sources", documentId,
      documentName: "monthly.csv", documentSha256: hash(data), originalSha256: hash("csv"), pageNumber: null,
      chunkId: marker, chunkOrdinal: 0, charStart: 0, charEnd: content.length, chunkSha256: hash(content), sourceUri: null,
      extraction: { profile: "csv-values.v1", reportSha256: hash("report"), extractionRevision: "revision",
        reviewSha256: null, decision: null, emptyPageCount: null, omittedPartsCount: null, features: [], fidelity: "not_assessed" } } };
}
function check(sources: KnowledgeSource[], refs = ["K1"], overrides: Partial<TableComparison> = {}, patch: Partial<BusinessReport> = {}) {
  const answer: BusinessReport = { schemaVersion: "business-report.v1", status: "ready", summary: "Рост",
    claims: [{ id: "fact", text: "8 → 10", sourceRefs: [refs.at(-1)!] }],
    calculations: [{ id: "calc", operation: "percent_change", operands: [8, 10], result: 25, sourceRefs: refs }],
    limitations: ["Только выбранная группа"], artifactRefs: [], ...patch };
  return validateBusinessReportOutput(JSON.stringify(answer), {
    ...reportEvidenceContext(contract, request(overrides), sources), sourceMarkers: new Set(sources.map(s => s.marker)), artifactSha256: () => null,
  });
}

test("the table request cannot downgrade to label-only input or smuggle extra fields", () => {
  assert.equal(pack.manifestSha256, "b80a1d508db8e0b6db35bafd46622c80e47b8180013d9ca5af659ca6f77dc09e");
  const valid = validateBusinessReportInput(request(), contract);
  assert.equal(valid.contract, contract);
  assert.doesNotMatch(JSON.stringify(valid), /Бухгалтерия|Февраль/);
  assert.throws(() => validateBusinessReportInput(request(), SCOPED_REPORT_INPUT_CONTRACT), /schema_invalid/);
  for (const bad of [getInternalReportPack(3).sample.input, request({ sheet: "x".repeat(32) }), request({ group: "\nЯ" }),
    request({ group: "x".repeat(121) }), request({ group: "" }), request({ group: " * " }), request({ periodColumn: " ОТДЕЛ " }),
    request({ firstPeriod: "МаЙ", secondPeriod: "маи\u0306 " }), JSON.stringify({ ...sample, period: "2026" }),
    JSON.stringify({ ...sample, table: { ...table, operation: "eval" } }), JSON.stringify({ ...sample, table: { ...table, value: 8 } })]) {
    assert.throws(() => validateBusinessReportInput(bad, contract), /schema_invalid/);
  }
});

test("v4 requires the exact group, header and ordered periods in cited, intact cells", () => {
  const lines = data.split("\n");
  const headers = hit(lines.slice(0, 4).join("\n"));
  const first = hit(lines.slice(4, 7).join("\n"), "K2");
  const second = hit(lines.slice(6).join("\n"), "K3");
  const hits = [headers, first, second];
  const receipt = check(hits, ["K1", "K2", "K3"], { group: " БУХГАЛТЕРИЯ ", valueColumn: "заявки" });
  assert.deepEqual(receipt.tableCells, ["C2", "C3"]);
  assert.equal(receipt.status, "validated");
  assert.doesNotMatch(JSON.stringify(receipt), /Январь|Бухгалтерия|Заявки/);
  for (const refs of [["K2", "K3"], ["K1", "K3"], ["K1", "K2"]]) {
    assert.deepEqual(check(hits, refs).codes, ["table_citation_mismatch"]);
  }
  assert.deepEqual(check([{ ...hit(data), content: data + "\n" }]).codes, ["table_evidence_missing"]);
  assert.deepEqual(check([{ ...hit(data), content: undefined }]).codes, ["table_evidence_missing"]);
  assert.deepEqual(check([hit(data)], ["K1"], { group: "Бух" }).codes, ["table_evidence_missing"]);
  assert.deepEqual(check([hit(data)], ["K1"], { sheet: "Другой" }).codes, ["table_evidence_missing"]);
  assert.deepEqual(check([hit(data.replace('"CSV"!C3', '"Отдел"!C3'))]).codes, ["table_evidence_missing"]);
  assert.deepEqual(check([hit(data.replace('"CSV"!C3 [text]', '"CSV"!C3 [text] (часть 1/2)'))]).codes, ["table_evidence_missing"]);
  const embedded = csv('Отдел,Месяц,Заявки\nБухгалтерия,Январь,8\nБухгалтерия,Февраль,"строка\n""CSV""!C3 [text] = ""10"""\n');
  assert.deepEqual(check([hit(embedded)]).codes, ["table_evidence_missing"]);
});

test("v4 handles overlap without joining documents or ignoring competing retrieved data", () => {
  assert.equal(check([hit(data), hit(data, "K2")]).status, "validated");
  const partial = csv("Отдел,Месяц,Заявки\nБухгалтерия,Январь,90\n");
  const other = hit(partial, "K2", "second");
  for (const sources of [[hit(data), other], [other, hit(data)], [hit(data), hit(data, "K2", "second")],
    [hit(data + '\n"CSV"!D1 [text] = "Заявки"')], [hit(data), hit('"CSV"!C2 [text] = "81"', "K2")]]) {
    assert.deepEqual(check(sources).codes, ["table_evidence_ambiguous"]);
  }
  assert.equal(check([hit(data), hit(partial.replace("Бухгалтерия", "Продажи"), "K2", "second")]).status, "validated");
  const detached = data.split("\n").slice(-3).join("\n");
  assert.deepEqual(check([hit(partial), hit(detached, "K2", "second")]).codes, ["table_evidence_missing"]);
});

test("numeric evidence rejects silent rounding, ambiguous separators, formulas and out-of-range proportions", () => {
  for (const number of ["+8.0", "0.80e1", "8.000", " 08 "]) {
    assert.equal(check([hit(data.replace('"8"', JSON.stringify(number)))]).status, "validated");
  }
  for (const number of ["8.00000000000000001", "0x8", "8,000", "=4+4", "8%", "8 заявок", "", "1e-400"]) {
    assert.deepEqual(check([hit(data.replace('"8"', JSON.stringify(number)))]).codes, ["table_evidence_missing"]);
  }
  assert.deepEqual(check([hit(data)], ["K1"], { operation: "percentage_points" }, {
    calculations: [{ id: "pp", operation: "percentage_points", operands: [8, 10], result: 200, sourceRefs: ["K1"] }],
  }).codes, ["table_evidence_missing"]);
});

test("only a refusal without claims, operations or artifacts counts as insufficient evidence", () => {
  const status = "insufficient";
  assert.deepEqual(check([], [], {}, { status, claims: [], calculations: [] }).codes, ["insufficient_evidence"]);
  for (const patch of [{}, { calculations: [] }, { claims: [] }]) {
    const invalid = check([hit(data)], ["K1"], {}, { status, ...patch });
    assert.deepEqual(invalid.codes, ["table_refusal_mismatch"]);
    assert.equal(invalid.status, "invalid");
    assert.equal(invalid.tableCells, undefined);
  }
});

test("the complete scope must attest to the same revision, offsets and extraction as the cited hit", () => {
  const source = hit(data);
  const file = { ...source.provenance, content: data };
  const incomplete = { error: "table_coverage_incomplete" };
  assert.ok("values" in tableReportEvidence(table, [source], () => [file]));
  assert.deepEqual(tableReportEvidence(table, [source], () => []), incomplete);
  assert.deepEqual(tableReportEvidence(table, [source], () => [file, null]), incomplete);
  assert.deepEqual(tableReportEvidence(table, [source], () => [{ ...file, content: data + " " }]), incomplete);
  for (const offset of [{ charStart: 1 }, { charStart: -data.length }, { charStart: 0.5 }, { charStart: null },
    { charStart: undefined }, { charEnd: data.length + 1 }, { charEnd: Infinity }, { charEnd: undefined }]) {
    const changed = { ...source, provenance: { ...source.provenance, ...offset } } as KnowledgeSource;
    assert.deepEqual(tableReportEvidence(table, [changed], () => [file]), incomplete);
  }
  for (const changed of [{ ...file, documentId: "other" }, { ...file, projectId: "other" },
    { ...file, extraction: { ...file.extraction!, extractionRevision: "other" } }]) {
    assert.deepEqual(tableReportEvidence(table, [source], () => [changed]), { error: "table_evidence_ambiguous" });
  }
});
