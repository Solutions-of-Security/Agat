// Local acceptance fixture. Only a fresh profile in our temporary
// directory may be started. The trusted extracted kit must be verified
// against its archive checksum independently before this test.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function kitRuntime(directory) {
  const ollama = Number(process.env.AGAT_TEST_REPORT_OLLAMA_PORT);
  assert.ok(Number.isInteger(ollama) && ollama >= 1024 && ollama <= 65535);
  const port = await availablePort();
  const origin = "http://127.0.0.1:" + port;
  const meta = JSON.parse(readFileSync(path.join(directory, "kit.json"), "utf8"));
  assert.equal(meta.profile, "lite");
  assert.equal(meta.backend, "sqlite");
  assert.match(meta.revision, /^[0-9a-f]{40}$/);
  const launcher = path.resolve(directory, "scripts/report-local.mjs");
  const pilot = path.resolve(directory, "scripts/report-pilot.js");
  const dir = mkdtempSync(path.join(tmpdir(), "agat-kit-ui-"));
  const profile = path.join(dir, "profile");
  const admin = path.join(profile, "vault/admin.token");
  const env = {PATH: process.env.PATH, HOME: dir};
  const ownerKey = () => readFileSync(admin, "utf8").trim();
  let running, closed;
  const usable = () => assert.ok(!closed, "Fixture already closed");

  function diagnostics() {
    usable();
    const check = spawnSync(process.execPath, [launcher, "check", profile, String(port), String(ollama)],
      {env, cwd: dir, timeout: 40000, encoding: "utf8"});
    assert.equal(check.status, 0, "Kit preflight failed");
    const result = JSON.parse(check.stdout);
    assert.equal(result.kit.revision, meta.revision);
    assert.equal(result.ollama.models.length, 2);
    for (const model of result.ollama.models) assert.match(model.digest, /^(sha256:)?[a-f0-9]{64}$/);
    return {node: result.node, python: result.python, platform: result.platform, arch: result.arch,
      ollama: result.ollama.version, models: result.ollama.models, runtimeSha256: meta.runtimeSha256, schema: result.kit.schema};
  }

  async function start(create = false, state = "state") {
    usable();
    assert.ok(!running);
    const args = create ? ["new", profile, "fixture-owner"] : ["start", profile];
    args.push(String(port), String(ollama));
    if (!create) args.push("--state", state);
    const child = spawn(process.execPath, [launcher, ...args], {cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "ignore"]});
    const done = new Promise(resolve => {
      child.once("error", () => resolve(-1));
      child.once("exit", resolve);
    });
    running = {child, done};
    const reader = createInterface({input: child.stdout});
    const connected = new Promise(resolve => {
      reader.on("line", line => {
        try {
          const item = JSON.parse(line);
          if (item.event === "running") resolve(item.url === origin);
        } catch { resolve(false); }
      });
    });
    let alarm;
    try {
      const deadline = new Promise(resolve => { alarm = setTimeout(() => resolve(false), 65000); });
      assert.equal(await Promise.race([connected, done.then(() => false), deadline]), true, "Kit failed to start");
    } finally { clearTimeout(alarm); }
  }

  async function stop() {
    if (!running) return;
    const {child, done} = running;
    return running.stopping ??= (async () => {
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGINT"), 60000);
      try { assert.equal(await done, 0, "Kit failed to stop cleanly"); }
      finally { clearTimeout(timeout); running = undefined; }
    })();
  }

  // Observe status via the public CLI without reading the application DB.
  function observe(projectId, ...args) {
    usable();
    const result = spawnSync(process.execPath, [pilot, ...args], {cwd: dir, timeout: 30000, encoding: "utf8",
      env: {...env, AGAT_URL: origin, AGAT_ACCESS_TOKEN_FILE: admin, AGAT_PROJECT_ID: projectId}});
    assert.ok(result.status === 0 || (args[0] === "health" && result.status === 2), "CLI failed: " + args[0]);
    return JSON.parse(result.stdout);
  }
  function close() {
    return closed ??= (async () => {
      try { await stop(); } finally { rmSync(dir, {recursive: true, force: true}); }
    })();
  }
  // Report only fixed contract outcomes. Prompts, output and provider errors
  // must not appear in an exported acceptance record.
  async function stoppedDraft(project, id, status) {
    usable();
    await stop();
    const db = new DatabaseSync(path.join(profile, "state/agat.db"), {readOnly: true});
    try {
      const receipt = db.prepare(`SELECT data_json FROM events WHERE project_id=? AND run_id=?
        AND type='business.output.validated' ORDER BY id DESC LIMIT 1`).get(project, id);
      const code = receipt && JSON.parse(receipt.data_json)?.codes?.[0];
      const known = ["invalid_json", "schema_invalid", "source_out_of_scope", "calculation_mismatch",
        "undefined_calculation", "insufficient_evidence", "source_scope_unconfirmed", "table_refusal_mismatch",
        "table_calculation_mismatch", "table_citation_mismatch", "table_coverage_incomplete",
        "table_evidence_missing", "table_evidence_ambiguous"];
      return {status: ["failed", "cancelled", "completed", "queued", "running", "waiting_external"].includes(status)
        ? status : "other", code: known.includes(code) ? code : null};
    } finally { db.close(); }
  }

  function verifyStored({project, first, next, saved, downloads, correction, pack, links, csvSha256, model, embedding}) {
    usable();
    assert.ok(!running);
    const db = new DatabaseSync(path.join(profile, "state/agat.db"), {readOnly: true});
    try {
      const runs = db.prepare("SELECT * FROM report_pilot_runs").all();
      const reports = [{run: first, saved, downloads}, ...(correction ? [correction] : [])];
      const attempts = [...reports.map(item => item.run), next];
      assert.equal(runs.length, attempts.length);
      assert.equal(new Set(runs.map(row => row.request_id)).size, attempts.length);
      assert.equal(new Set(runs.map(row => row.run_id)).size, attempts.length);
      assert.equal(new Set(runs.map(row => row.task_id)).size, 2);
      const a = runs.find(row => row.run_id === first), b = runs.find(row => row.run_id === next);
      assert.ok(a && b && a.task_id !== b.task_id && a.request_id !== b.request_id);
      assert.equal(a.intent, "initial");
      assert.equal(b.intent, "repeat");
      assert.equal(a.parent_decision_id, null);
      assert.equal(b.parent_decision_id, reports.at(-1).saved.decisionId);
      if (correction) {
        const fixed = runs.find(row => row.run_id === correction.run);
        assert.equal(fixed.intent, "rework");
        assert.equal(fixed.task_id, a.task_id);
        assert.equal(fixed.parent_decision_id, saved.decisionId);
        assert.notEqual(fixed.request_sha256, a.request_sha256);
      }
      for (const row of runs) {
        assert.equal(row.project_id, project);
        assert.equal(row.manifest_sha256, pack);
      }
      const run = db.prepare("SELECT status, input FROM runs WHERE project_id=? AND id=?");
      assert.equal(run.get(project, next)?.status, "cancelled");
      let subject;
      const usage = [];
      for (const id of attempts) {
        if (correction) {
          const {input} = run.get(project, id);
          assert.equal(input.includes(correction.privateMarker), false);
          assert.equal(input.includes(correction.correctionInstruction), id === correction.run);
          const leaked = db.prepare("SELECT id FROM stages WHERE run_id=? AND instr(stage_input, ?) > 0").all(id, correction.privateMarker);
          assert.equal(leaked.length, 0);
        }
        const identity = db.prepare(`SELECT r.subject, r.project_id, r.source, p.username, c.revoked, c.projects_json, c.roles_json
          FROM local_run_identities r JOIN local_principals p ON p.subject=r.subject
          JOIN local_identity_credentials c ON c.subject=p.subject AND c.id=r.credential_id WHERE r.run_id=?`).get(id);
        assert.equal(identity.project_id, project);
        assert.equal(identity.username, "fixture-operator");
        assert.equal(identity.source, "local-session");
        assert.equal(identity.revoked, 1);
        assert.deepEqual(JSON.parse(identity.projects_json), [project]);
        assert.deepEqual(JSON.parse(identity.roles_json), ["operator"]);
        subject ??= identity.subject;
        assert.equal(identity.subject, subject);
        const actorHash = createHash("sha256").update(JSON.stringify([project, true, subject])).digest("hex");
        assert.equal(runs.find(row => row.run_id === id).actor_sha256, actorHash);
        const blocked = db.prepare("SELECT id FROM events WHERE type='identity.run.blocked' AND run_id=?").all(id);
        assert.equal(blocked.length, id === next ? 1 : 0);
        const stages = db.prepare(`SELECT id, attempt, agent_snapshot_json, metrics_json FROM stages
          WHERE run_id=? AND process_node_id='reviewer' AND status='completed'`).all(id);
        assert.equal(stages.length, 1);
        const [stage] = stages;
        assert.equal(JSON.parse(stage.agent_snapshot_json).model, model);
        if (correction) {
          const traces = db.prepare("SELECT stage_id, data_json FROM events WHERE run_id=? AND project_id=? AND type='trace.input'").all(id, project);
          const payloads = traces.map(row => JSON.parse(row.data_json));
          assert.ok(payloads.some((data, index) => traces[index].stage_id === stage.id
            && data.attempt === stage.attempt && data.agent.selectedModel === model
            && data.agent.systemPrompt && data.run.input && Array.isArray(data.context)));
          assert.equal(JSON.stringify(payloads).includes(correction.privateMarker), false);
        }
        const {modelCalls, inputTokens, outputTokens} = JSON.parse(stage.metrics_json);
        for (const n of [modelCalls, inputTokens, outputTokens]) assert.ok(Number.isSafeInteger(n) && n > 0, "missing model usage");
        const hits = db.prepare(`SELECT hits_json FROM knowledge_retrievals WHERE project_id=? AND run_id=? AND stage_id=?`)
          .all(project, id, stage.id).flatMap(row => JSON.parse(row.hits_json)).filter(hit => hit.stageAttempt === stage.attempt);
        assert.ok(hits.length > 0);
        const evidence = hits.map(({provenance: p}) => {
          assert.equal(p.projectId, project);
          assert.equal(p.originalSha256, csvSha256);
          const row = db.prepare(`SELECT d.original_sha256, d.content_sha256, c.content_sha256 AS chunk_sha256, c.embedding_model,
            c.embedding_dimensions, c.embedding_json FROM knowledge_chunks c JOIN knowledge_documents d ON d.id=c.document_id
            WHERE c.id=? AND d.id=? AND d.collection_id=? AND d.status='ready'`).get(p.chunkId, p.documentId, p.collectionId);
          assert.equal(row.original_sha256, csvSha256);
          assert.equal(row.content_sha256, p.documentSha256);
          assert.equal(row.chunk_sha256, p.chunkSha256);
          assert.equal(row.embedding_model, embedding);
          const vector = JSON.parse(row.embedding_json);
          assert.ok(vector.length > 0 && vector.length === row.embedding_dimensions && vector.every(Number.isFinite));
          return {doc: p.documentId, chunk: p.chunkId, sha256: p.documentSha256, dimensions: row.embedding_dimensions};
        });
        assert.ok(links[id].length > 0);
        for (const href of links[id]) {
          assert.ok(href.startsWith("#knowledge?"));
          const q = new URLSearchParams(href.slice(11));
          assert.equal(q.get("projectId"), project);
          assert.ok(evidence.some(hit => q.get("documentId") === hit.doc && q.get("chunkId") === hit.chunk && q.get("sha256") === hit.sha256));
        }
        usage.push({modelCalls, inputTokens, outputTokens, hits: hits.length, dimensions: evidence[0].dimensions});
      }
      assert.equal(db.prepare("SELECT id FROM artifacts WHERE run_id=?").all(next).length, 0);
      const decisions = db.prepare("SELECT * FROM business_report_decisions").all();
      assert.equal(decisions.length, reports.length);
      const tasks = db.prepare(`SELECT t.project_id, t.decision_id, d.reason, d.artifact_id, d.run_id
        FROM business_report_rework_tasks t LEFT JOIN business_report_decisions d ON d.id=t.decision_id`).all();
      assert.equal(tasks.length, correction ? 1 : 0);
      if (correction) {
        const [task] = tasks;
        assert.equal(task.project_id, project);
        assert.equal(task.decision_id, saved.decisionId);
        assert.equal(task.reason, correction.privateReason);
        assert.equal(task.artifact_id, saved.artifactId);
        assert.equal(task.run_id, first);
      }
      for (const {run: id, saved: receipt, downloads: files} of reports) {
        assert.equal(run.get(project, id)?.status, "completed");
        const decision = decisions.find(row => row.id === receipt.decisionId);
        assert.ok(decision.run_id === id && decision.project_id === project);
        assert.equal(decision.revision, 1);
        assert.equal(decision.decision, correction && id === first ? "rework_requested" : "accepted");
        assert.equal(decision.actor_id, subject);
        assert.ok(decision.artifact_id === receipt.artifactId && decision.artifact_sha256 === receipt.sha256);
        const markdown = db.prepare("SELECT run_id, name, sha256 FROM artifacts WHERE id=? AND kind='process_artifact'").get(receipt.artifactId);
        assert.equal(markdown.run_id, id);
        assert.equal(markdown.name, "internal-report.md");
        assert.equal(markdown.sha256, files.md);
        assert.equal(markdown.sha256, receipt.sha256);
        const exports = db.prepare("SELECT run_id, name, sha256, rendering_json FROM artifacts WHERE kind='business_report_export' AND source_artifact_id=?")
          .all(receipt.artifactId);
        assert.equal(exports.length, 2);
        for (const ext of ["docx", "pdf"]) {
          const file = exports.find(row => row.name === "internal-report." + ext);
          assert.ok(file?.run_id === id && file.sha256 === files[ext]);
          const rendering = JSON.parse(file.rendering_json);
          assert.equal(rendering.sourceSha256, files.md);
          assert.equal(rendering.sourceArtifactId, receipt.artifactId);
          assert.equal(rendering.format, ext);
        }
      }
      return usage;
    } finally { db.close(); }
  }
  return {origin, meta, start, stop, close, observe, stoppedDraft, verifyStored, ownerKey, diagnostics};
}
