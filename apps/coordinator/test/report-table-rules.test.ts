import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { tableCitationHint } from "../src/knowledge-table-ranking.js";
import { AgatStore } from "../src/database.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { citationPlan, citationSummary } from "./report-citation-trial.js";
import { selectionSample } from "./knowledge-table-selection-fixtures.js";
import { activeWindow, observeTrial, waitForTrial } from "./report-trial-runtime.js";
import { extractCsv, extractXlsx } from "../src/knowledge-tables.js";
import type { KnowledgeSource } from "../src/types.js";
import { tableRulesDraft } from "./report-table-rules.js";
import { comparisonPlan, evaluateRules, verifiedTrialSources } from "./report-table-pair.js";

const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const input = (operation = "percent_change") => JSON.stringify({ schemaVersion: "report-request.v3",
  question: "Сравните периоды", requirements: [], table: {
    sheet: "CSV", groupColumn: "Группа", group: "Север", periodColumn: "Период",
    firstPeriod: "Май", secondPeriod: "Июнь", valueColumn: "Метрика", operation,
  } });

function dataset(a = "8", b = "10", extra = "") {
  const file = Buffer.from(`Группа,Период,Метрика\nСевер,Май,${a}\nСевер,Июнь,${b}\n${extra}`);
  const { content } = extractCsv(file);
  function hit(marker: string, start = 1, end = 4): KnowledgeSource {
    const charStart = content.indexOf('"CSV"!A' + start + " ");
    const boundary = content.indexOf('"CSV"!A' + end + " ");
    const charEnd = boundary < 0 ? content.length : boundary;
    const text = content.slice(charStart, charEnd);
    return { marker, retrievalId: "r", stageId: "s", stageAttempt: 1, createdAt: "test", excerpt: text, content: text,
      provenance: { projectId: "default", collectionId: "c", collectionName: "C", documentId: "doc", documentName: "test.csv",
        sourceUri: null, chunkId: marker, chunkOrdinal: start - 1, pageNumber: 1, originalSha256: hash(file),
        documentSha256: hash(content), charStart, charEnd, chunkSha256: hash(text),
        extraction: { profile: "csv-values.v1", reportSha256: hash("report"), extractionRevision: "r1", reviewSha256: null,
          decision: null, emptyPageCount: null, omittedPartsCount: null, features: [], fidelity: "not_assessed" } } };
  }
  return { file, hit };
}

const expected = { status: "ready", operation: "percent_change", operands: [8, 10], result: 25, valueCells: ["C2", "C3"] };

test("citation hints use only unambiguous markers of one returned table revision", () => {
  const { hit } = dataset();
  const table = JSON.parse(input()).table;
  const fragment = (source: KnowledgeSource) => ({marker: source.marker, provenance: source.provenance,
    content: source.content!, score: -1});
  const header = fragment(hit("K50", 1, 2)), may = fragment(hit("K12", 2, 3)), june = fragment(hit("K91", 3));
  const duplicate = dataset("8", "10", "Север,Июнь,999\n").hit;
  const hints = tableCitationHint(table, [june, header, may]);
  assert.deepEqual(hints, {calculation: ["K12", "K50", "K91"], values: ["K12", "K91"]});
  const overlap = fragment(hit("K42", 1, 3));
  assert.deepEqual(tableCitationHint(table, [june, header, may, overlap]),
    {calculation: ["K42", "K91"], values: ["K42", "K91"]});
  for (const fragments of [
    [may, june], [header, may], [header, may, june, fragment(hit("K40"))],
    [header, may, {...june, marker: header.marker}], [header, may, {...june, marker: "K123456789"}],
    [header, may, {...june, content: june.content + " "}],
    [header, may, {...june, provenance: {...june.provenance, documentId: "other"}}],
    [header, may, {...june, provenance: {...june.provenance,
      extraction: {...june.provenance.extraction!, extractionRevision: "new"}}}],
    [header, may, june, {...header, marker: "K77", provenance: {...header.provenance, projectId: "other"}}],
    [fragment(duplicate("K1", 1, 2)), fragment(duplicate("K2", 2, 3)), fragment(duplicate("K3", 3, 5))],
  ]) assert.equal(tableCitationHint(table, fragments), undefined);
});

test("rules cite the header only for the calculation, with current markers in any order", () => {
  const { file, hit } = dataset();
  const sources = [hit("K91", 3), hit("K50", 1, 2), hit("K12", 2, 3)];
  const draft = tableRulesDraft(input(), sources)!;
  assert.deepEqual(draft.calculations[0]?.sourceRefs, ["K12", "K50", "K91"]);
  assert.deepEqual(draft.claims[0]?.sourceRefs, ["K12", "K91"]);
  assert.deepEqual(draft, tableRulesDraft(input(), sources.slice().reverse()));
  assert.equal(evaluateRules(input(), sources, file, "csv", "c", expected).passed, true);
  const one = tableRulesDraft(input(), [...sources, hit("K44")])!;
  assert.deepEqual(one.calculations[0]?.sourceRefs, ["K44"]);
  assert.deepEqual(one.claims[0]?.sourceRefs, ["K44"]);
});

test("the scorer checks the original file and oracle without making either available to the rules", () => {
  const { file, hit } = dataset("8", "10", "Север,Июнь,900\n");
  const visible = hit("K4", 1, 4);
  assert.equal(tableRulesDraft(input(), [visible])?.status, "ready");
  const conflict = evaluateRules(input(), [visible], file, "csv", "c", expected);
  assert.equal(conflict.passed, false);
  assert.deepEqual(conflict.codes, ["table_evidence_ambiguous"]);
  assert.equal(tableRulesDraft(input(), [hit("K1", 1, 5)])?.status, "insufficient");
  const clean = dataset();
  const check = (source: KnowledgeSource, oracle = expected) =>
    evaluateRules(input(), [source], clean.file, "csv", "c", oracle).passed;
  assert.equal(check(clean.hit("K1"), {...expected, result: -25}), false);
  assert.equal(check(clean.hit("K1"), {...expected, valueCells: ["C3", "C2"]}), false);
  for (const patch of [{ charStart: 0 }, { originalSha256: hash("different") }, { collectionId: "foreign" }]) {
    const source = clean.hit("K1");
    Object.assign(source.provenance, patch);
    assert.equal(check(source), false);
  }
});

test("all five operations use ordered operands including negative bases and decline", () => {
  for (const [operation, a, b, expectedResult] of [
    ["sum", -8, 10, 2], ["difference", 10, 8, 2], ["ratio", 1, 4, 0.25],
    ["percent_change", -8, -10, -25], ["percentage_points", 0.75, 0.5, -25],
  ] as const) {
    const { hit } = dataset(String(a), String(b));
    const draft = tableRulesDraft(input(operation), [hit("K2")])!;
    assert.equal(draft.status, "ready");
    assert.deepEqual(draft.calculations[0]?.operands, [a, b]);
    assert.equal(draft.calculations[0]?.result, expectedResult);
  }
});

test("distinguish insufficient data from unsupported inputs and invalid fragments", () => {
  const { hit } = dataset();
  for (const [operation, source] of [
    ["percent_change", hit("K2", 2)], ["percent_change", dataset("0").hit("K1")],
    ["ratio", dataset("8", "0").hit("K2")], ["percentage_points", hit("K9")],
  ] as const) {
    const report = tableRulesDraft(input(operation), [source])!;
    assert.equal(report.status, "insufficient");
    assert.deepEqual([report.claims, report.calculations], [[], []]);
  }
  assert.equal(tableRulesDraft("{}", [hit("K1")]), undefined);
  assert.equal(tableRulesDraft(input("ratio"), [dataset("1", "0.0000000000000001").hit("K1")]), undefined);
  for (const sources of [[], [hit("K1"), hit("K1")], [hit("x")], [{...hit("K1"), content: "altered"}]]) {
    assert.equal(tableRulesDraft(input(), sources), undefined);
  }
});

for (const format of ["csv", "xlsx"] as const) {
  test("the pinned " + format + " experiment uses only authentic chunks of the indexed file", async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "agat-pairs-"));
    const store = new AgatStore(":memory:", {seedDemo: false, artifactsDir: dir});
    t.after(() => { store.close(); rmSync(dir, {recursive: true, force: true}); });
    const pack = getInternalReportPack(4);
    const sample = selectionSample(format);
    const model = "qwen3:8b", embeddingModel = "embeddinggemma";
    const models = [
      { name: model, digest: "500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41" },
      { name: embeddingModel + ":latest", digest: "85462619ee721b466c5927d109d4cb765861907d5417b9109caebc4e614679f1" },
    ];
    const setup = (request: string) => comparisonPlan("table-" + format, request, sample.bytes, pack.manifestSha256, models);
    assert.throws(() => setup(sample.input + " "));
    const plan = setup(sample.input);
    const collectionId = String(store.createKnowledgeCollection({ name: "test", embeddingModel, ...plan.collection }).id);
    const doc = await store.uploadKnowledgeDocument(collectionId, { name: "monthly." + format, mediaType: sample.mediaType,
      contentBase64: sample.bytes.toString("base64") });
    assert.ok("id" in doc);
    const documentId = String(doc.id);
    const worker = store.registerNode({ name: "test", models: [model], embeddingModels: [embeddingModel],
      platform: "test", enrollmentToken: "test" });
    for (let job = store.leaseKnowledgeEmbedding(worker.id); job; job = store.leaseKnowledgeEmbedding(worker.id)) {
      store.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(c => ({ chunkId: c.id, embedding: [1, 0] })));
    }
    const installed = store.installProcessPack(pack.id, {
      model, manifestSha256: pack.manifestSha256, version: 4, knowledgeCollectionIds: [collectionId],
    }).installation!;
    const instance = store.startProcess(installed.processId, { input: sample.input, startMode: "queue" })!;
    const lease = store.leaseNext(worker.id)!;
    assert.equal(lease.run.id, instance.runId);
    store.searchKnowledge(worker.id, lease.leaseId, { queries: [{embeddingModel, collectionIds: [collectionId], vector: [1, 0], topK: 3}] });
    const hits = store.getRunKnowledgeSources(lease.run.id)!;
    const valid = (set: KnowledgeSource[]) =>
      verifiedTrialSources(store.db, collectionId, documentId, sample.bytes, format, plan.collection, set);
    assert.ok(valid(hits));
    assert.ok(evaluateRules(sample.input, hits, sample.bytes, format, collectionId, plan.expected).passed);
    // Replay the public evidence in its recorded order. The mock embeddings
    // above need not rank the exact same set of matches in the same order.
    const replayEvidence = (trial: { chunkOrdinals: number[]; sourceChunks: unknown; rules: object }, request: string) => {
      const ranked = trial.chunkOrdinals.map((ordinal: number, j: number) => {
        const hit = hits.find(s => s.provenance.chunkOrdinal === ordinal);
        assert.ok(hit);
        return {...hit, marker: "K" + (j + 1)};
      }) as KnowledgeSource[];
      assert.ok(valid(ranked));
      assert.deepEqual(trial.sourceChunks, ranked.map(s => ({marker: s.marker, sha256: s.provenance.chunkSha256})));
      const replay = evaluateRules(request, ranked, sample.bytes, format, collectionId, plan.expected);
      assert.equal(replay.passed, true);
      assert.deepEqual({ ...trial.rules, computeMs: replay.computeMs }, replay);
    };
    const archive = JSON.parse(readFileSync(new URL("../../../docs/examples/report-pilot-2026-12-17/comparison-results.json",
      import.meta.url), "utf8"));
    assert.equal(archive.planSha256, plan.planSha256);
    assert.equal(archive.qualification, false);
    assert.equal(archive.humanReview, false);
    for (const key of ["initial", "verified"]) {
      const groups = archive[key];
      assert.equal(groups.length, 2);
      const {setup: params, trials} = groups.find((g: {setup: {suite: string}}) => g.setup.suite === "table-" + format);
      assert.equal(params.planSha256, plan.planSha256);
      assert.equal(params.profile, pack.manifestSha256);
      assert.equal(params.sourceSha256, hash(sample.bytes));
      assert.deepEqual(params.inventoryBefore, models);
      assert.equal(trials.length, plan.trials);
      const mismatch = "table_citation_mismatch", limit = "model_output";
      const outcomes = key === "initial" ? [mismatch, limit, limit]
        : format === "csv" ? [limit, limit, limit] : [mismatch, "insufficient_evidence", mismatch];
      for (const [i, trial] of trials.entries()) {
        assert.equal(trial.status, "failed");
        assert.equal(trial.passed, false);
        assert.equal(trial.trajectory, true);
        assert.match(trial.profile, /^[a-f0-9]{64}$/);
        assert.equal(trial.profile, trials[0].profile);
        const stopped = outcomes[i] === limit;
        assert.equal(trial.matched, !stopped);
        assert.equal(trial.noReceipt, stopped ? true : undefined);
        assert.equal(trial.contextLimit, stopped ? limit : undefined);
        assert.deepEqual(trial.codes, stopped ? [] : [outcomes[i]]);
        if (stopped) assert.equal(trial.outputSha256, undefined);
        else assert.match(trial.outputSha256, /^[a-f0-9]{64}$/);
        assert.equal(trial.trial, i + 1);
        assert.equal(trial.inputSha256, hash(sample.input));
        assert.equal(trial.contextWindow, plan.limits.contextWindow);
        assert.equal(trial.fullEvidence, true);
        if (key === "verified") {
          assert.equal(trial.verifiedSources, true);
          assert.equal(trial.windowVerified, true);
        }
        replayEvidence(trial, sample.input);
      }
    }

    for (const [file, mode] of [["citation", "guided"], ["citation", "brief"],
      ["retrieval", "guided"], ["generation", "guided"]] as const) {
      const citations = JSON.parse(readFileSync(new URL("../../../docs/examples/report-pilot-2026-12-17/" + file + "-results.json",
        import.meta.url), "utf8"));
      assert.equal(citations.qualification, false);
      assert.equal(citations.humanReview, false);
      assert.equal(citations[mode].length, 2);
      const schedule = citationPlan("table-" + format, sample.input, plan.planSha256, mode);
      const { setup, trials } = citations[mode].find((g: {setup: {suite: string}}) => g.setup.suite === "table-" + format);
      assert.equal(setup.planSha256, plan.planSha256);
      assert.equal(setup.citationPlanSha256, schedule.citationPlanSha256);
      assert.equal(setup.profile, pack.manifestSha256);
      assert.equal(setup.sourceSha256, hash(sample.bytes));
      assert.deepEqual(setup.inventoryBefore, models);
      const summary = citationSummary(schedule, trials);
      if (file !== "citation") {
        assert.ok(summary.pairs.every(pair => pair.sameEvidence === (format === "csv")));
        assert.equal(summary.control.passed, 0);
        assert.equal(summary.guided.passed, file === "generation" && format === "xlsx" ? 3 : 0);
      }
      for (const [i, trial] of trials.entries()) {
        if (file === "generation") {
          const guided = trial.arm === "guided", ready = guided && format === "xlsx";
          const stopped = format === "csv" ? i === 1 : i === 5;
          assert.equal(trial.transformInputReferenced, guided);
          assert.equal(trial.readyBeforeExtraChecks, ready);
          assert.equal(trial.passed, ready);
          assert.equal(trial.status, ready ? "waiting_approval" : "failed");
          assert.equal(trial.windowVerified, true);
          assert.equal(trial.contextLimit, stopped ? "model_output" : undefined);
          assert.equal(trial.matched, !stopped);
          assert.equal(trial.usage.modelCalls, stopped ? null : 1);
          assert.deepEqual(trial.codes, ready || stopped ? [] : [guided ? "schema_invalid" : "table_citation_mismatch"]);
          if (ready) {
            assert.deepEqual([...trial.citations.claimRefs].sort(), ["K2", "K3"]);
            assert.deepEqual([...trial.citations.calculationRefs].sort(), ["K1", "K2", "K3"]);
          }
        }
        if (file !== "citation") {
          assert.equal(trial.stageAttempt, 1);
          assert.equal(trial.fullEvidence, true);
          assert.equal(trial.verifiedSources, true);
          assert.deepEqual(trial.chunkOrdinals, format === "csv" ? [0, 49, 147]
            : trial.arm === "control" ? [0, 62, 184] : [0, 184, 62]);
        }
        if (file === "retrieval") {
          assert.equal(trial.status, "failed");
          assert.equal(trial.windowVerified, format === "csv" || i !== 0);
          const limit = trial.arm === "guided" ? "model_input" : format === "xlsx" && i === 1 ? "model_output" : undefined;
          assert.equal(trial.contextLimit, limit);
          assert.equal(trial.matched, !limit);
          assert.deepEqual(trial.codes, limit ? [] : ["table_citation_mismatch"]);
          if (!limit) {
            assert.equal(trial.citations.coversValues, true);
            assert.deepEqual([...trial.citations.calculationRefs].sort(), ["K2", "K3"]);
          }
        }
        if (trial.contextLimit === "embedding_input") {
          assert.deepEqual(trial.chunkOrdinals, []);
          assert.deepEqual(trial.sourceChunks, []);
          assert.deepEqual(trial.rules, { supported: false, passed: false, codes: ["source_mismatch"] });
        } else {
          replayEvidence(trial, schedule.attempts[i]!.request);
        }
      }
    }
    assert.ok(!valid(hits.slice(0, 2)));
    assert.ok(!valid([hits[0]!, hits[1]!, hits[1]!]));
    for (const patch of [{documentId: "same fake document"}, {chunkOrdinal: 999999}, {chunkId: "invalid"}]) {
      assert.ok(!valid(hits.map(h => ({...h, provenance: {...h.provenance, ...patch}}))));
    }
    const stale = structuredClone(hits);
    for (const h of stale) h.provenance.extraction!.extractionRevision = "stale";
    assert.ok(!valid(stale));
    const whole = structuredClone(hits);
    const full = (format === "csv" ? extractCsv : extractXlsx)(sample.bytes).content;
    whole[0]!.content = full;
    Object.assign(whole[0]!.provenance, {charStart: 0, charEnd: full.length, chunkSha256: hash(full)});
    assert.ok(!valid(whole));

    const stop = await waitForTrial(10, {
      running: () => true, status: async () => "running",
      cancel: () => { assert.ok(store.cancelRun(lease.run.id)); },
    });
    assert.equal(stop, "wait_timeout");
    assert.equal(store.getRun(lease.run.id)!.status, "cancelled");
    assert.deepEqual(store.listRunArtifacts(lease.run.id), []);
  });
}

test("each timeout or unavailable worker cancels its own run and does not hide the next trial", async () => {
  const cancelled: number[] = [];
  for (const [i, expected] of ["worker_exited", "status_unavailable", undefined].entries()) {
    const outcome = await waitForTrial(1000, { running: () => i !== 0,
      status: async () => { if (i === 1) throw new Error("unreachable"); return "waiting_approval"; },
      cancel: () => { cancelled.push(i); } });
    assert.equal(outcome, expected);
  }
  assert.deepEqual(cancelled, [0, 1]);
});

test("the current window requires a single matching live digest and never causes a dropped trial", async () => {
  const model = { name: "local", digest: "d", context_length: 16384 };
  const read = (request: typeof fetch) => activeWindow("http://127.0.0.1:1", "local", "d", request);
  for (const models of [[], [model, model], [{...model, digest: "changed"}], [{...model, context_length: -1}]]) {
    assert.equal(await read(async () => Response.json({ models })), null);
  }
  assert.equal(await read(async () => Response.json({}, {status: 503})), null);
  assert.equal(await read(async () => { throw new Error("offline"); }), null);
  assert.equal(await read(async () => Response.json({ models: [model] })), 16384);
});

test("start, replay or trace failures each retain a failed observation without hiding later trials", async () => {
  const cleaned: number[] = [];
  const results = [];
  for (let trial = 1; trial <= 4; trial++) {
    let calls = 0;
    results.push(await observeTrial({
      start: async () => {
        if (++calls === trial) throw new Error("receipt unavailable");
        return { runId: String(trial), created: calls === 1 };
      },
      wait: async () => undefined,
      read: async id => { if (trial === 3) throw new Error("missing knowledge"); return id; },
      cleanup: () => { cleaned.push(trial); },
    }));
  }
  assert.deepEqual(cleaned, [1, 2, 3]);
  assert.deepEqual(results.map(r => r.ok ? r.data : r.stop), ["start_unavailable", "start_unavailable", "trace_unavailable", "4"]);
  await assert.rejects(observeTrial({
    start: async () => ({ runId: "wrong", created: true }), wait: async () => undefined,
    read: async () => null, cleanup: () => {},
  }), /original receipt/);
});
