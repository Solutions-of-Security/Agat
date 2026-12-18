import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reportPackRequest } from "../src/processPacks.ts";
import { missingReportSettings, reportReadinessNote, emptyReportTable, trialReport, unchangedReportFields, reportSample, reportSourceState, reportSetupProgress } from "../src/reportSetup.ts";

const source = {documentCount: 1, readyDocuments: 1, chunkCount: 1, embeddedChunks: 1, pendingJobs: 0,
  name: "Private title", embeddingModel: "PRIVATE-MODEL", description: "https://server.invalid/report", id: "private-id"};

test("source progress follows the current collection counts and pending jobs", () => {
  assert.equal(reportSourceState([]), "empty");
  assert.equal(reportSourceState([{...source, documentCount: 0}]), "upload");
  assert.equal(reportSourceState([{...source, chunkCount: 0, embeddedChunks: 0}]), "check");
  assert.equal(reportSourceState([{...source, documentCount: 2}]), "check");
  assert.equal(reportSourceState([{...source, embeddedChunks: 0}]), "check");
  assert.equal(reportSourceState([{...source, pendingJobs: 1}]), "indexing");
  assert.equal(reportSourceState([{...source, pendingJobs: 1}, source]), "indexed");
});

test("the administrator handoff contains only fixed guidance", () => {
  const {note} = reportSetupProgress([source], false, true, 0);
  assert.match(note, /нет прав/);
  assert.match(note, /Нет подключённых/);
  assert.doesNotMatch(note, /private|https:|server\.invalid/i);
  const design = reportSetupProgress([source], true, true, 1);
  assert.doesNotMatch(design.note, /нет прав|Нет подключённых/);
  assert.ok(design.indexed);
  assert.doesNotMatch(design.note, /нужен оператор/);
  assert.match(reportSetupProgress([], true, false, 1).note, /нужен оператор/);
  assert.match(reportSetupProgress([{...source, documentCount: 0}], true, true, 1).description, /Откройте созданную коллекцию/);
});

test("the sample is the exact plain CSV used by the local acceptance fixture", () => {
  assert.equal(createHash("sha256").update(reportSample).digest("hex"),
    "2103514f153f878c21412f9572d05d30e954053a777cdad5dee1e5ad31718c38");
  assert.ok(reportSample.trim().split(/[,\n]/).every(cell => !/^[=+@-]/.test(cell)));
});

test("the example uses the normal report request and cannot overwrite an edited field", () => {
  const {question, requirements, table} = trialReport;
  const request = reportPackRequest(question, table, requirements);
  assert.ok(request.input);
  assert.ok(unchangedReportFields("", "", emptyReportTable));
  for (const key of Object.keys(emptyReportTable)) {
    assert.equal(unchangedReportFields("", "", {...emptyReportTable, [key]: "custom"}), false, key);
  }
  assert.equal(unchangedReportFields(" ", "", emptyReportTable), false);
  assert.equal(unchangedReportFields("", "custom", emptyReportTable), false);
});

test("readiness handoff enumerates only known categories with no values copied from the server", () => {
  const result = {runnableNow: false, queueable: true, blockers: [
    "model", "knowledge", "model", "scopes", "graph", "version", "team", "runtime", "trigger", "tools", "embeddings", "capacity",
    "private-filename", "__proto__", "constructor", "toString",
  ].map(category => ({category, message: "PRIVATE"}))} as unknown as NonNullable<Parameters<typeof reportReadinessNote>[0]>;
  const note = reportReadinessNote(result, false)!;
  assert.equal(note, reportReadinessNote({...result, blockers: [...result.blockers].reverse()}, false));
  assert.equal(note.split("\n").length, 14);
  const previous = reportReadinessNote(result, false, false, true)!;
  assert.match(previous, /При последней попытке не удалось сразу запустить/);
  assert.match(previous, /Сведения об источниках изменились/);
  assert.doesNotMatch(previous, /Можно поставить|PRIVATE|private|__proto__|constructor|toString/);
  assert.doesNotMatch(note, /PRIVATE|private|__proto__|constructor|toString/);
  assert.match(note, /готовность сценария/);
  assert.match(note, /проектировщика/);
  assert.match(note, /разрешения/);
  assert.match(note, /состояние служб/);
  assert.match(note, /индексацию/);
  assert.doesNotMatch(reportReadinessNote(result, true)!, /индексацию|проектировщика/);
  assert.match(reportReadinessNote(null, false, true)!, /нет части выбранных коллекций/);
  assert.doesNotMatch(reportReadinessNote(result, false, true)!, /Можно поставить/);
  assert.match(missingReportSettings(true, false), /имя локальной модели/);
  assert.doesNotMatch(missingReportSettings(false, true), /имя локальной модели/);
  assert.match(missingReportSettings(true, true), /от 1 до 20/);
});
