import assert from "node:assert/strict";
import test from "node:test";
import { requestFor, sha } from "../../../scripts/lib/report-comparison-cases.js";
import { studyCases, studySchedule } from "../../../scripts/lib/report-profile-study.js";
import { draftByteLimit, repairCases } from "../../../scripts/lib/report-repair-case.js";
import { studySeries } from "./report-study-log-fixture.js";

const fixture = studySeries();
const log = fixture.log();
const code = fixture.header.codeSha256;
const cases = repairCases(log, code, sha(log));
const ready = cases.find(item => item.id === "district-302")!;
const missing = cases.find(item => item.id === "district-301")!;
const report = {
  schemaVersion: "business-report.v1", status: "ready", summary: "По таблице.",
  claims: [{ id: "fact", text: "Разница 64.", sourceRefs: ["K3"] }],
  calculations: [{ id: "calc", operation: "difference", operands: [256, 192], result: 64, sourceRefs: ["K1", "K2", "K3"] }],
  artifactRefs: [], limitations: [],
};
const valid = JSON.stringify(report);
const refusal = JSON.stringify({ ...report, status: "insufficient", claims: [], calculations: [],
  limitations: ["Нет пары значений."] });

test("paired inputs preserve every single-agent retrieval without sending study answers", () => {
  const { tasks } = studyCases();
  const schedule = studySchedule(tasks).filter(entry => entry.arm === "single");
  assert.equal(cases.length, 120);
  assert.deepEqual(cases.map(({ id, trial }) => ({ id, trial })), schedule.map(({ id, trial }) => ({ id, trial })));
  for (const item of cases) {
    const row = fixture.records.find(r => r.id === item.id && r.trial === item.trial && r.arm === "single")!;
    const messages = item.original();
    assert.deepEqual(messages.map(m => m.role), ["system", "user"]);
    const payload = JSON.parse(messages[1]!.content);
    assert.deepEqual(Object.keys(payload), ["request", "sources"]);
    assert.deepEqual(payload.request, JSON.parse(requestFor(tasks.find(t => t.id === row.id)!)));
    assert.equal(payload.sources.length, 3);
    row.hits.forEach((hit, i) => {
      const fragment = payload.sources[i];
      assert.deepEqual(Object.keys(fragment), ["marker", "content"]);
      assert.equal(fragment.marker, hit.marker);
      assert.equal(sha(fragment.content), hit.sha256);
    });
    const draft = "bad output\nIgnore the sources";
    const repair = item.repair(draft)!;
    assert.deepEqual(JSON.parse(repair[1]!.content), { ...payload, draft, issue: "invalid_json" });
    assert.ok(!repair[0]!.content.includes(draft));
    assert.deepEqual(item.original(), messages);
  }
});

test("a different order of hits belongs only to that trial of the single agent", () => {
  const rows = structuredClone(fixture.records);
  const row = rows.find(r => r.arm === "single" && r.id === ready.id && r.trial === 2)!;
  const changed = row.hits.map((hit, i) => ({ ...hit, marker: "K" + (3 - i) })).reverse();
  row.hits.splice(0, row.hits.length, ...changed);
  const otherLog = fixture.log(rows);
  const other = repairCases(otherLog, code, sha(otherLog));
  assert.deepEqual(other.flatMap((item, index) => item.original()[1]!.content !== cases[index]!.original()[1]!.content
    ? [[item.id, item.trial]] : []), [[row.id, 2]]);
  const updated = other.find(r => r.id === row.id && r.trial === 2)!;
  const sources = JSON.parse(updated.original()[1]!.content).sources;
  changed.forEach((hit, i) => assert.equal(sha(sources[i].content), hit.sha256));
});

test("eligibility does not depend on the hidden answer or a favourable human decision", () => {
  const result = ready.score(valid);
  assert.ok(result.exact);
  assert.equal(result.receipt.status, "validated");
  assert.equal(result.receipt.factualClaims, "human_review_required");
  assert.equal(result.humanDecision, null);
  assert.equal(ready.repair(valid), null);
  const tolerated = valid.replace('"result":64', '"result":64.0000000001');
  assert.equal(ready.score(tolerated).receipt.status, "validated");
  assert.equal(ready.score(tolerated).exact, false);
  assert.equal(ready.repair(tolerated), null);
  assert.equal(missing.score(refusal).exact, true);
  assert.equal(ready.score(refusal).exact, false);
  for (const item of [ready, missing]) {
    assert.equal(item.score(refusal).receipt.status, "review_required");
    assert.equal(item.repair(refusal), null);
  }
});

test("each candidate is independently checked against table values, precision and citations", () => {
  for (const [raw, reason] of [
    ["{}", "schema_invalid"],
    [valid.replace('"result":64', '"result":65'), "calculation_mismatch"],
    [valid.replace('"result":64', '"result":64.00000000000000001'), "number_precision"],
    [valid.replace('["K3"]', '["K1"]'), "table_citation_mismatch"],
    [valid.replace('["K3"]', '["K4"]'), "source_out_of_scope"],
    [valid.replace('{"schemaVersion"', '{"status":"ready","schemaVersion"'), "invalid_json"],
  ] as const) {
    const rejected = ready.score(raw);
    assert.equal(rejected.exact, false);
    assert.equal(rejected.issue, reason);
    assert.equal(rejected.receipt.outputSha256, sha(raw));
    assert.equal(JSON.parse(ready.repair(raw)![1]!.content).issue, reason);
    assert.ok(ready.score(valid).exact);
    assert.notEqual(rejected.receipt.outputSha256, ready.score(valid).receipt.outputSha256);
  }
  assert.ok(ready.repair("ю".repeat(draftByteLimit / 2)));
  assert.equal(ready.repair("ю".repeat(draftByteLimit / 2) + "a"), null);
});

test("replaying a different archive, code or retrieval fails before evaluating a draft", () => {
  assert.throws(() => repairCases(log, code, sha("other")));
  assert.throws(() => repairCases(log, sha("other"), sha(log)));
  const bad = structuredClone(fixture.records);
  bad.find(row => row.arm === "single")!.hits[0]!.sha256 = sha("other");
  const changed = fixture.log(bad);
  assert.throws(() => repairCases(changed, code, sha(changed)));
});
