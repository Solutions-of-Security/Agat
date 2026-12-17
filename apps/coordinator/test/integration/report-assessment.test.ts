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
import { tableRulesDraft } from "../report-table-rules.js";
import { close, listen } from "../helpers/programmatic-access.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type Outcome = {split: string; outcome: string; inputSha256: string; runs: string[]; calculation?: {
  operation: string; operands: number[]; result: number; documentSha256: string
}};
type Counts = {cases: number; passed: number; passedAny: number; trials: number; passedTrials: number; contextLimits: number};
type Score = { complete: boolean; consistentProfile: boolean; mixedRoles: string[]; profileHashes: string[]; allPassed: boolean; modelQualification: string;
  groups: Counts[]; totals: Counts;
  results: {trials: string[]; limits?: { trial: number; role: string; code: string }[]}[] };

// Deterministic lab only. The worker and every decision below are test doubles.
// No production credentials, existing projects, model requests or user decisions.
for (const version of [2, 3, 4]) test(version === 2 ? "assess CLI v2 records the limit in each stopped chain role"
  : `assess CLI v${version} checks 40 cases × 3 runs, a superseded decision and three stops`, { timeout: 180_000 }, async t => {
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
  const packResult = await command<{active: number; ready: boolean}>("install",
    ...(version === 4 ? ["--table"] : version === 3 ? ["--single"] : []), model, ...collectionIds);
  assert.equal(packResult.active, version);
  assert.equal(packResult.ready, true);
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
  const cases: Outcome[] = [];
  const checkLimitTrials = async () => {
    const file = path.join(dir, "limit-request.json");
    const input = version === 2 ? pack.sample.input
      : (await api.request("GET", "/runs/" + cases[0]!.runs[0] + "/trace") as {run: {input: string}}).run.input;
    await writeFile(file, input);
    const item: Outcome = { split: "development", inputSha256: sha(input), runs: [], outcome: "insufficient" };
    const codes = ["embedding_input", "model_input", "model_output"] as const;
    const roles = version === 2 ? ["researcher", "analyst", "reviewer"] : codes.map(() => "reviewer");
    for (const [i, code] of codes.entries()) {
      const {runId} = await command<{runId: string}>("start", randomUUID(), file);
      item.runs.push(runId);
      for (const role of pack.roles) {
        let lease = store.leaseNext(worker.id)!;
        assert.equal(lease.run.id, runId);
        if (code === "model_output" && role.id === roles[i]) {
          assert.equal(store.failLease(worker.id, lease.leaseId, "transient lab error").retrying, true);
          const next = store.leaseNext(worker.id)!;
          assert.equal(next.run.id, runId);
          assert.notEqual(next.leaseId, lease.leaseId);
          lease = next;
        }
        if (code !== "embedding_input") {
          const { hits } = store.searchKnowledge(worker.id, lease.leaseId, {
            queries: [{ embeddingModel, collectionIds, vector: [1, 0], topK: 6 }],
          });
          assert.ok(hits.length > 0);
        }
        if (role.id === roles[i]) {
          assert.equal(store.failLease(worker.id, lease.leaseId, "lab", code).retrying, false);
          break;
        }
        store.completeLease(worker.id, lease.leaseId, "Synthetic result for " + role.id);
      }
      assert.equal(store.getRun(runId)!.status, "failed");
      assert.deepEqual(store.listRunArtifacts(runId), []);
    }
    const score = (await assess([item], 2))!;
    assert.equal(score.allPassed, false);
    assert.deepEqual(score.results[0]!.trials, codes.map(() => "context_limit"));
    assert.deepEqual(score.results[0]!.limits, codes.map((code, i) => ({ trial: i + 1, role: roles[i], code })));
    assert.equal(score.consistentProfile, true);
    assert.deepEqual(score.mixedRoles, []);
    assert.equal(score.groups[0]!.contextLimits, 3);
    assert.equal(score.groups[0]!.passedAny, 0);
    assert.equal(score.groups[0]!.passedTrials, 0);
    const failure = store.db.prepare("SELECT id, data_json FROM events WHERE run_id = ? AND type = 'stage.failed'")
      .get(item.runs[2]!)!;
    const data = JSON.parse(String(failure.data_json));
    assert.equal(data.attempt, 2);
    const update = store.db.prepare("UPDATE events SET data_json = ? WHERE id = ?");
    for (const mismatch of [{ ...data, attempt: 1 }, { ...data, contextLimit: "invented" },
      { ...data, contextLimit: "a2a_input" },
      { ...data, contextLimit: undefined }]) {
      update.run(JSON.stringify(mismatch), Number(failure.id));
      const changed = (await assess([item], 2))!;
      assert.deepEqual(changed.results[0]!.trials, ["context_limit", "context_limit", "missing_evidence"]);
      assert.equal(changed.groups[0]!.contextLimits, 2);
      assert.equal(changed.allPassed, false);
    }
    update.run(String(failure.data_json), Number(failure.id));
    const replaceCollections = store.db.prepare("UPDATE runs SET knowledge_collection_ids_json = ? WHERE id = ?");
    replaceCollections.run(JSON.stringify([...collectionIds].reverse()), item.runs[0]!);
    assert.equal((await assess([item], 2))!.totals.contextLimits, 3);
    replaceCollections.run(JSON.stringify([...collectionIds, randomUUID()]), item.runs[0]!);
    const foreign = (await assess([item], 2))!;
    assert.deepEqual(foreign.results[0]!.trials, ["profile_mismatch", "context_limit", "context_limit"]);
    assert.equal(foreign.totals.contextLimits, 2);
    assert.equal(foreign.consistentProfile, false);
    replaceCollections.run(JSON.stringify(collectionIds), item.runs[0]!);
    if (version === 2) {
      const old = store.db.prepare("SELECT id, agent_snapshot_json FROM stages WHERE run_id = ? AND process_node_id = 'researcher'")
        .get(item.runs[0]!)!;
      const snapshot = JSON.parse(String(old.agent_snapshot_json));
      store.db.prepare("UPDATE stages SET agent_snapshot_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...snapshot, promptVersion: sha("different researcher") }), String(old.id));
      const changed = (await assess([item], 2))!;
      assert.deepEqual(changed.mixedRoles, ["researcher"]);
      assert.deepEqual(changed.profileHashes, score.profileHashes);
      assert.equal(changed.consistentProfile, false);
    } else {
      const source = cases[0]!;
      const stopped = { ...source, runs: [item.runs[0]!, source.runs[1]!, source.runs[2]!] };
      const mixed = (await assess([stopped], 2))!;
      assert.deepEqual(mixed.results[0]!.trials, ["context_limit", "pass", "pass"]);
      assert.deepEqual(mixed.totals, { cases: 1, passed: 0, passedAny: 1, trials: 3, passedTrials: 2, contextLimits: 1 });
      assert.equal(mixed.allPassed, false);
      // Preserve input identity even in diagnostics. A failure from another task must not count.
      assert.equal(await assess([{ ...stopped, inputSha256: cases[1]!.inputSha256 }], 1), null);
    }
    store.db.prepare(`INSERT INTO events (run_id, stage_id, node_id, level, type, message, data_json, project_id, created_at)
      SELECT run_id, stage_id, node_id, level, type, message, data_json, project_id, created_at FROM events WHERE id = ?`)
      .run(Number(failure.id));
    const duplicated = (await assess([item], 2))!;
    assert.deepEqual(duplicated.results[0]!.trials, ["context_limit", "context_limit", "missing_evidence"]);
    assert.equal(duplicated.totals.contextLimits, 2);
  };
  if (version === 2) return checkLimitTrials();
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
      const calculation = { operation, operands: [a, b], result };
      // The v4 candidate sees only the input and this single, unretried stage's actual hits.
      // Compare its result with the fixture separately. v3 still uses a test double.
      const payload = version === 4 ? tableRulesDraft(input, store.getRunKnowledgeSources(runId)!) : {
        schemaVersion: "business-report.v1", status: item.outcome, summary: "Synthetic " + label, artifactRefs: [],
        claims: available ? [{ id: "total", text: label + " " + result, sourceRefs: [hit.marker] }] : [],
        calculations: available ? [{ id: "value", ...calculation, sourceRefs: [hit.marker] }] : [],
        limitations: available ? [] : ["No rows for " + label],
      };
      assert.ok(payload);
      assert.equal(payload.status, item.outcome);
      store.completeLease(worker.id, lease.leaseId, JSON.stringify(payload));
      if (version === 4 && available) {
        const receipt = store.db.prepare("SELECT data_json FROM events WHERE run_id = ? AND type = 'business.output.validated'").get(runId);
        assert.deepEqual(JSON.parse(String(receipt?.data_json)).tableCells, ["C" + firstRow, "C" + (firstRow + 1)]);
      }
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
  assert.deepEqual(changed.totals, { cases: 40, passed: 39, passedAny: 40, trials: 120, passedTrials: 119, contextLimits: 0 });
  assert.deepEqual(changed.groups.map(g => [g.passed, g.passedAny, g.passedTrials, g.trials, g.contextLimits]),
    [[19, 20, 59, 60, 0], [20, 20, 60, 60, 0]]);
  assert.deepEqual(changed.results[0]!.trials, ["missing_acceptance", "pass", "pass"]);
  await checkLimitTrials();
});
