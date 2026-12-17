import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { reportPilot } from "../../../../scripts/report-pilot.js";
import { readSecret } from "../../../../scripts/lib/report-pilot-profile.js";
import { AgatApiClient } from "../../src/api-client.js";
import { loadConfig } from "../../src/config.js";
import { AgatStore } from "../../src/database.js";
import { getInternalReportPack } from "../../src/process-packs.js";
import { createCoordinatorServer } from "../../src/server.js";
import { close, listen } from "../helpers/programmatic-access.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type Outcome = {split: string; outcome: string; inputSha256: string; runs: string[]; calculation?: {
  operation: string; operands: number[]; result: number; documentSha256: string
}};
type Score = { complete: boolean; allPassed: boolean; modelQualification: string;
  groups: {cases: number; passed: number}[]; results: {trials: string[]}[] };

// Deterministic lab only. The worker and every decision below are test doubles.
// No production credentials, existing projects, model requests or user decisions.
for (const version of [3, 4]) test(`assess CLI v${version} checks 40 distinct cases × 3 runs and notices one superseded decision`, { timeout: 180_000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agat-assessment-"));
  let closeLab: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await closeLab?.(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  const profile = path.join(dir, "lab"), vault = path.join(profile, "vault");
  await reportPilot(["init", profile, "tester"]);
  const credentialsKey = readSecret(vault, "credentials.key");
  const store = new AgatStore(path.join(profile, "state/agat.db"), { seedDemo: false, credentialsKey,
    artifactsDir: path.join(profile, "state/artifacts") });
  store.updateModelRouterPolicy({ enabled: false });
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false,
    authMode: "local", deploymentProfile: "lite", localAuthOrigin: "http://127.0.0.1:8787", credentialsKey,
    oidcEnabled: false, temporalEnabled: false, sandboxEnabled: false, a2aEnabled: false,
    mcpEnabled: false, localWorkerLauncherEnabled: false }, store);
  closeLab = async () => { await close(server); store.close(); };
  const url = await listen(server), accessTokenFile = path.join(vault, "admin.token");
  const api = new AgatApiClient({ url, accessTokenFile });
  const command = <T>(...args: string[]) => reportPilot(args, api) as Promise<T>;
  const pack = getInternalReportPack(version), { model, embeddingModel } = pack.defaults;
  const worker = store.registerNode({ name: "fixture", platform: "test", models: [model],
    embeddingModels: [embeddingModel], enrollmentToken: "test" });
  const collectionIds: string[] = [];
  const operations = ["sum", "difference", "ratio", "percent_change", "percentage_points"] as const;
  const units = ["development", "holdout"].map((split, group) =>
    Array.from({ length: 20 }, (_, index) => {
      const operation = operations[index % operations.length]!;
      const fraction = operation === "percentage_points";
      const a = fraction ? 0.5 + group / 8 : 100 + group * 20 + index;
      const b = fraction ? (index + 1) / 32 : 80 - 2 * index;
      const result = { sum: a + b, difference: a - b, ratio: a / b,
        percent_change: (b - a) / a * 100, percentage_points: (b - a) * 100 }[operation];
      return { split, group, label: (group ? "H" : "D") + (index + 100), firstRow: 2 + 2 * index, a, b, available: index < 15, operation, result };
    }));
  for (const group of units) {
    const split = group[0]!.split;
    const { collectionId } = await command<{collectionId: string}>("collection", split, embeddingModel);
    collectionIds.push(collectionId);
    const available = group.filter(u => u.available);
    const csv = version === 4
      ? ["Unit,Period,Value", ...available.flatMap(u => [`${u.label},June,${u.a}`, `${u.label},July,${u.b}`])].join("\n")
      : ["Unit,June,July", ...available.map(u => [u.label, u.a, u.b].join(","))].join("\n");
    const file = path.join(dir, split + ".csv");
    await writeFile(file, csv);
    await command("upload", collectionId, file);
  }
  for (let job = store.leaseKnowledgeEmbedding(worker.id); job; job = store.leaseKnowledgeEmbedding(worker.id)) {
    store.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
  }
  const packResult = await command<{active: number; ready: boolean}>("install", version === 4 ? "--table" : "--single", model, ...collectionIds);
  assert.equal(packResult.active, version);
  assert.equal(packResult.ready, true);
  const cases: Outcome[] = [];
  let firstArtifact: {id: string; sha256: string} | undefined;
  for (const {group, split, label, firstRow, a, b, available, operation, result} of units.flat()) {
    const question = operation + " for " + label;
    const input = JSON.stringify(version === 4 ? { schemaVersion: "report-request.v3", question, requirements: [],
      table: { sheet: "CSV", groupColumn: "Unit", group: label, periodColumn: "Period", firstPeriod: "June",
        secondPeriod: "July", valueColumn: "Value", operation } } : { schemaVersion: "report-request.v2", question,
      period: "June and July", requirements: [], requiredSourceTerms: [label] });
    const item: Outcome = { split, inputSha256: sha(input), runs: [], outcome: available ? "ready" : "insufficient" };
    const file = path.join(dir, "request.json");
    await writeFile(file, input);
    for (let trial = 0; trial < 3; trial++) {
      const {runId} = await command<{runId: string}>("start", randomUUID(), file);
      item.runs.push(runId);
      const lease = store.leaseNext(worker.id)!;
      assert.equal(lease.run.id, runId);
      const { hits } = store.searchKnowledge(worker.id, lease.leaseId, { queries: [
        { embeddingModel, collectionIds: [collectionIds[group]!], vector: [1, 0], topK: 10 },
      ] });
      const matching = hits.find(h => h.content.includes(label));
      assert.equal(Boolean(matching), available, "Expected retrieval coverage for " + label);
      const hit = matching ?? hits[0];
      assert.ok(hit);
      assert.equal(hit.provenance.collectionId, collectionIds[group]);
      // A table can span several overlapping fragments. Cite the value cells for claims
      // and the complete header and both rows for the calculation.
      const markersFor = (cells: string[]) => hits.filter(h => cells.some(cell => h.content.includes(`"CSV"!${cell} [`))).map(h => h.marker);
      const sourceRefs = version === 4 ? markersFor(["C" + firstRow, "C" + (firstRow + 1)]) : [hit.marker];
      const calculationRefs = version === 4
        ? markersFor([1, firstRow, firstRow + 1].flatMap(row => ["A" + row, "B" + row, "C" + row])) : sourceRefs;
      const calculation = { operation, operands: [a, b], result };
      store.completeLease(worker.id, lease.leaseId, JSON.stringify({
        schemaVersion: "business-report.v1", status: item.outcome, summary: "Synthetic " + label, artifactRefs: [],
        claims: available ? [{ id: "total", text: label + " " + result, sourceRefs }] : [],
        calculations: available ? [{ id: "value", ...calculation, sourceRefs: calculationRefs }] : [],
        limitations: available ? [] : ["No rows for " + label],
      }));
      if (!available) {
        assert.equal(store.getRun(runId)!.status, "failed");
        assert.equal(store.listRunArtifacts(runId).length, 0);
        continue;
      }
      item.calculation = { ...calculation, documentSha256: hit.provenance.documentSha256 };
      const stages = store.getRun(runId)!.stages as {status: string; id: string}[];
      const approval = stages.find(s => s.status === "waiting_approval");
      assert.ok(approval);
      await command("approve", approval.id);
      const artifact = store.listRunArtifacts(runId).find(a => a.kind === "process_artifact");
      assert.ok(artifact && typeof artifact.id === "string" && typeof artifact.sha256 === "string");
      firstArtifact ??= { id: artifact.id, sha256: artifact.sha256 };
      await command("decide", randomUUID(), artifact.id, artifact.sha256, "0", "accepted");
    }
    cases.push(item);
  }
  const metrics = await command<Record<string, number>>("metrics");
  assert.equal(metrics.tasks, 120);
  assert.equal(metrics.accepted, 90);
  assert.equal(metrics.failedAttempts, 30);
  const assess = async (items: Outcome[], expected: number) => {
    const file = path.join(dir, "cases.json");
    await writeFile(file, JSON.stringify(items));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGAT_|OTEL_)/.test(key)));
    const result = await new Promise<{code: number | string; stdout: string; stderr: string}>(resolve =>
      execFile(process.execPath, ["--import", "tsx", "scripts/report-pilot.ts", "assess", file], { cwd: root, timeout: 60_000,
        env: { ...env, AGAT_URL: url, AGAT_ACCESS_TOKEN_FILE: accessTokenFile, NO_PROXY: "*" } },
      (error, stdout, stderr) => resolve({code: error ? error.code ?? -1 : 0, stdout, stderr})));
    assert.equal(result.code, expected, result.stderr || result.stdout.slice(0, 500));
    return result.stdout ? JSON.parse(result.stdout) as Score : null;
  };
  const full = (await assess(cases, 0))!;
  assert.ok(full.complete && full.allPassed);
  assert.deepEqual(full.groups.map(g => [g.cases, g.passed]), [[20, 20], [20, 20]]);
  assert.equal(full.modelQualification, "requires_independent_review");
  const short = (await assess(cases.slice(0, 1), 2))!;
  assert.ok(short.allPassed && !short.complete);
  const firstRun = cases[0]!.runs[0]!;
  const retrieval = store.db.prepare("SELECT id, hits_json FROM knowledge_retrievals WHERE run_id = ?").get(firstRun)!;
  const hits = JSON.parse(String(retrieval.hits_json));
  assert.ok(hits.every((hit: { stageAttempt: number }) => hit.stageAttempt === 1));
  for (const hit of hits) hit.stageAttempt = 2;
  const replaceHits = store.db.prepare("UPDATE knowledge_retrievals SET hits_json = ? WHERE id = ?");
  replaceHits.run(JSON.stringify(hits), String(retrieval.id));
  const wrongAttempt = (await assess(cases.slice(0, 1), 2))!;
  assert.deepEqual(wrongAttempt.results[0]!.trials, ["missing_evidence", "pass", "pass"]);
  replaceHits.run(String(retrieval.hits_json), String(retrieval.id));
  if (version === 4) {
    const receipt = store.db.prepare("SELECT id, data_json FROM events WHERE run_id = ? AND type = 'business.output.validated'")
      .get(cases[0]!.runs[0]!)!;
    assert.ok(typeof receipt.id === "number" && typeof receipt.data_json === "string");
    const data = JSON.parse(receipt.data_json);
    assert.deepEqual(data.tableCells, ["C2", "C3"]);
    const update = store.db.prepare("UPDATE events SET data_json = ? WHERE id = ?");
    update.run(JSON.stringify({ ...data, tableCells: ["C2", "C4"] }), receipt.id);
    const altered = (await assess(cases.slice(0, 1), 2))!;
    assert.equal(altered.allPassed, false);
    assert.deepEqual(altered.results[0]!.trials, ["missing_evidence", "pass", "pass"]);
    update.run(receipt.data_json, receipt.id);
  }
  assert.equal(await assess([cases[0]!, cases[0]!], 1), null);
  assert.equal(await assess([cases[0]!, { ...cases[1]!, runs: cases[0]!.runs }], 1), null);
  const shifted = (await assess(cases.map((c, i) => i === 0 ? { ...c, split: "holdout" } : c), 2))!;
  assert.ok(shifted.allPassed && !shifted.complete);
  assert.ok(firstArtifact);
  const reason = path.join(dir, "reason.txt");
  await writeFile(reason, "Test revision supersedes a test decision");
  await command("decide", randomUUID(), firstArtifact.id, firstArtifact.sha256, "1", "rework_requested", reason);
  const changed = (await assess(cases, 2))!;
  assert.ok(changed.complete && !changed.allPassed);
  assert.deepEqual(changed.groups.map(g => g.passed), [19, 20]);
  assert.deepEqual(changed.results[0]!.trials, ["missing_acceptance", "pass", "pass"]);
});
