import assert from "node:assert/strict";
import { verifyControlJoin } from "./control-join-fixture.js";
import { issueParallelRequests, verifyInterruptedLeases, verifyReversedSignals } from "./http-replay-fixture.js";
import { duplicateReportMember } from "./duplicate-report-member.js";
import { createHash, randomUUID } from "node:crypto";
import { decryptCredential, encryptCredential } from "../src/credentials.js";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { before, describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import { once } from "node:events";

import pg from "pg";
import { CoordinatorTelemetry } from "../src/telemetry.js";
import { ProcessIntentJournal, type IntentReceipt } from "../src/process-intent-journal.js";
import type { LeasePayload } from "../src/types.js";
import { recovery, setupIntent } from "./helpers/intent.js";
import { unzipSync, zipSync } from "fflate";
import { KNOWLEDGE_DOCX_MEDIA_TYPE, KNOWLEDGE_MAX_FILE_BYTES } from "../src/knowledge-files.js";
import { decisionProfileJson } from "../../../tests/fixtures/decision-shadow-profile.mjs";

import { AgatStore, McpSettingsConflict, POSTGRES_SCHEMA_CONTRACT, POSTGRES_SCHEMA_VERSION, ScheduledStartCancelledError } from "../src/database.js";
import { migratePostgresSchemaAndAdmit } from "../src/postgres-schema-migrator.js";
import { approvalGraph } from "./helpers/programmatic-access.js";
import { startupDiagnostic } from "./helpers/startup-diagnostic.js";
import { MCP_PROTOCOL_VERSION, McpGateway, normalizeCatalogTools } from "../src/mcp.js";
import { runServerModel } from "../src/model-executor.js";
import { EXECUTOR, ModelRevisionConflict } from "../src/model-connections.js";
import { reconcileModelCall } from "../src/model-reconciliation.js";
import { discoverA2ARemote } from "../src/a2a-transport.js";
import { normalizeDecisionShadowConfig } from "../src/local-decisions.js";
import { KnowledgeSearchExecutor, type KnowledgeSearchStoreOptions } from "../src/knowledge-search-executor.js";
import type { AgentRuntimeProfile, ProcessGraph } from "../src/types.js";
import { prepareProcessFormFiles } from "../src/process-input-files.js";
import { interceptCallerAccountingCommit, interceptEmbeddingCommit, interceptRetrievalCommit, interceptScheduledStartCommit } from "./postgres-commit-proxy.js";
import { DECISION_CALLER_ACCOUNTING } from "../src/decision-caller-accounting.js";
import { buildPreservedFileStart } from "../src/preserved-file-output.js";
import { getProcessTemplateCatalog } from "../src/process-catalog.js";
import { startReportTask } from "../src/business-report-pilot.js";
import type { AuthContext } from "../src/auth.js";
import { sampleRun } from "./pack-golden-fixture.js";
import { decisionFixture } from "./pack-decision-fixture.js";
import { decidePackRelease, packDecisions, publishedPack } from "../src/process-pack-decisions.js";
import { packOutcomeAvailable } from "../src/process-pack-outcome.js";
import { getInternalReportPack, type ProcessPackPreview } from "../src/process-packs.js";
import { REPORT_SWITCH_QUERY } from "../src/report-project-changes.js";
import { readUsageMetrics, reportUsageStart } from "../src/product-usage-store.js";
import { docxFile, pdfFile, fixtureExtractionReview } from "./knowledge-file-fixtures.js";
import { checkUnicodeIndex } from "./knowledge-unicode-fixture.js";
import { checkSelectedCells } from "./knowledge-table-selection-fixtures.js";
import { checkConnectionHistory } from "./helpers/connection-history.js";
import { connectionPage, connectionUsage } from "../src/connection-registry.js";
import { normalizeA2APushNotificationConfig, normalizeA2ASendMessageRequest } from "../src/a2a.js";
import { setProjectPolicy } from "../src/project-transfer-policy.js";
import { setModelPolicy } from "../src/model-transfer-policy.js";
import { connectionStatus } from "../src/connection-status.js";
import { completedOfficeReport } from "./business-report-office-fixtures.js";
import {
  enterPostgresTenantScope,
  PostgresDatabaseSync,
  runWithPostgresSystemScope,
} from "../src/postgres-database.js";

const systemUrl = process.env.AGAT_TEST_POSTGRES_URL ?? "";
const migrationUrl = process.env.AGAT_POSTGRES_MIGRATION_URL ?? "";
const tenantUrl = process.env.AGAT_TEST_POSTGRES_TENANT_URL ?? "";
const cellRegion = process.env.AGAT_REGION ?? "local";
const cellResidencyDomain = process.env.AGAT_RESIDENCY_DOMAIN ?? cellRegion;

function storeOptions(instanceId: string, artifactsDir: string, knowledgeSearchMaxCandidates?: number): KnowledgeSearchStoreOptions {
  return {
    stateStoreDriver: "postgresql",
    postgres: {
      systemUrl,
      tenantUrl,
      roleMode: "runtime",
      applicationName: instanceId,
      poolMax: 2,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 30_000,
      statementTimeoutMs: 30_000,
      sslMode: "disable",
    },
    postgresSchemaMode: "runtime",
    coordinatorInstanceId: instanceId,
    region: cellRegion,
    residencyDomain: cellResidencyDomain,
    requireSignedWorkerReleases: false,
    decisionShadowEnabled: true,
    knowledgeSearchMaxCandidates,
    artifactsDir,
  };
}

function store(instanceId: string, artifactsDir: string, knowledgeSearchMaxCandidates?: number): AgatStore {
  return new AgatStore(":postgresql:", storeOptions(instanceId, artifactsDir, knowledgeSearchMaxCandidates));
}

async function startCoordinatorProcess(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/server.js", import.meta.url))],
    { env, stdio: ["ignore", "pipe", "pipe"] });
  let diagnostic = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  const closed = new Promise<{ code: number | null; signal: string | null }>(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([closed.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 5_000); })]);
    clearTimeout(timer);
    if (!finished) child.kill("SIGKILL");
    const result = await closed;
    if (process.env.AGAT_CALLER_POSTGRES_EVIDENCE_DIR) {
      console.log(`AGAT_POSTGRES_COORDINATOR_EXIT ${JSON.stringify({ pid: child.pid, ...result })}`);
    }
    return result;
  };
  try {
    const port = await new Promise<number>((resolve, reject) => {
      // A default 30s SQL timeout can finish after the parent startup deadline.
      // Give stderr a short grace period, but never accept late readiness.
      const deadline = performance.now() + 30_000;
      const fail = () => {
        clearTimeout(timer);
        const status = performance.now() >= deadline ? "exceeded 30 seconds" : "failed";
        reject(new Error(`Coordinator startup ${status} (${startupDiagnostic(diagnostic)})`));
      };
      const timer = setTimeout(fail, 40_000);
      child.once("error", fail); child.once("close", fail);
      child.stderr.on("data", (chunk: string) => { diagnostic = (diagnostic + chunk).slice(-8192); });
      child.stdout.on("data", (chunk: string) => {
        diagnostic = (diagnostic + chunk).slice(-8192);
        const match = /АГАТ слушает http:\/\/127\.0\.0\.1:(\d+)/.exec(diagnostic);
        if (match) {
          if (performance.now() >= deadline) return fail();
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });
    assert.ok(port > 0);
    return { port, pid: child.pid, stop, closed, signal: () => child.kill("SIGTERM"), crash: () => child.kill("SIGKILL"),
      diagnostic: () => diagnostic.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "<redacted>") };
  } catch (error) { await stop(); throw error; }
}

function coordinatorProcessEnvironment(instance: string, artifacts: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGAT_")));
  return { ...env, AGAT_HOST: "127.0.0.1", AGAT_PORT: "0",
    AGAT_STATE_STORE_DRIVER: "postgresql", AGAT_ARTIFACT_STORE_DRIVER: "postgresql", AGAT_ARTIFACTS_DIR: artifacts,
    AGAT_POSTGRES_URL: systemUrl, AGAT_POSTGRES_TENANT_URL: tenantUrl, AGAT_POSTGRES_SSL_MODE: "disable",
    AGAT_POSTGRES_POOL_MAX: "2", AGAT_REGION: cellRegion, AGAT_RESIDENCY_DOMAIN: cellResidencyDomain,
    AGAT_COORDINATOR_INSTANCE_ID: instance, AGAT_KNOWLEDGE_SEARCH_EXECUTION: "isolated",
    AGAT_KNOWLEDGE_SEARCH_MAX_PENDING: "4", AGAT_KNOWLEDGE_SEARCH_TIMEOUT_MS: "1000",
    AGAT_REQUIRE_SIGNED_WORKER_RELEASES: "false", AGAT_REQUIRE_WORKER_PROVENANCE: "false",
    AGAT_REQUIRE_WORKER_RUNTIME_ATTESTATION: "false", AGAT_SERVE_WEB: "false", AGAT_SEED_DEMO: "false",
    AGAT_MCP_ENABLED: "false", AGAT_A2A_ENABLED: "false", AGAT_SANDBOX_ENABLED: "false",
    AGAT_SIEM_ENABLED: "false", AGAT_LOCAL_WORKER_LAUNCHER: "false", AGAT_TEMPORAL_ENABLED: "false", ...overrides };
}

interface EmbeddingWorkerObservation {
  exitCode: number; python: string; activeRequests: number; liveThreads: string[];
  transports: Array<{ pid: number; returncode: number | null; stdinClosed: boolean; stdoutClosed: boolean }>;
  sessionRequests: EmbeddingWorkerObservation["transports"];
  sessionRetired: EmbeddingWorkerObservation["transports"];
  signals: Array<{ number: number; atNs: number }>;
  helpers: Array<{ pid: number; atNs: number }>;
  events: Array<{ operation: string; event: string; leaseId: string; threadId: number; atNs: number }>;
  requests: Array<{ path: string; status: number; startedNs: number; finishedNs: number; leaseId?: string; documentId?: string; chunkIds?: string[] }>;
}

function startObservedEmbeddingWorker(input: { coordinator: string; artifacts: string; nodeId: string; token: string;
  model: string; region: string; residencyDomain: string; dryRun?: boolean; modelUrl?: string; embeddingTimeout?: number; embeddingIdleTimeout?: number; embeddingTransport?: "isolated" | "session" }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGAT_") && !name.startsWith("OTEL_")));
  const child = spawn("python3", [fileURLToPath(new URL("./embedding-worker-probe.py", import.meta.url))], {
    env: { ...env, AGAT_OTEL_ENABLED: "false", AGAT_WORKER_LABELS: `pool=${input.model}`, PYTHONDONTWRITEBYTECODE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "", diagnostic = "";
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once("close", (code, signal) => resolve({ code, signal })); child.once("error", reject);
  });
  void closed.catch(() => {});
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (data: string) => { output = (output + data).slice(-128 * 1024); });
  child.stderr.on("data", (data: string) => { diagnostic = (diagnostic + data).slice(-8192); });
  child.stdin.end(JSON.stringify(input));
  const records = (prefix: string) => output.split("\n").slice(0, -1).filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
  return { closed, diagnostic: () => `${diagnostic}\n${output}`, signal: () => child.kill("SIGTERM"),
    signals: () => records("AGAT_EMBEDDING_WORKER_SIGNAL ") as EmbeddingWorkerObservation["signals"],
    helpers: () => records("AGAT_EMBEDDING_WORKER_HELPER ") as EmbeddingWorkerObservation["helpers"],
    retired: () => records("AGAT_EMBEDDING_WORKER_RETIRED ") as EmbeddingWorkerObservation["sessionRetired"],
    kill: () => child.kill("SIGKILL"),
    requests: () => records("AGAT_EMBEDDING_WORKER_REQUEST ") as EmbeddingWorkerObservation["requests"],
    events: () => records("AGAT_EMBEDDING_WORKER_EVENT ") as EmbeddingWorkerObservation["events"],
    result: () => { const results = records("AGAT_EMBEDDING_WORKER_PROBE "); assert.equal(results.length, 1); return results[0] as EmbeddingWorkerObservation; },
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      try { return await within(closed, 5_000, "Python worker did not drain its embedding execution"); }
      catch (error) { child.kill("SIGKILL"); await closed; throw error; }
    } };
}

type CallerWorkerObservation = {
  pid: number; python: string; completed: string[]; primaryCalls: string[]; liveThreads: string[];
  requests: Array<{ method: string; path: string; status: number | null; responseReceived: boolean;
    startedNs: number; finishedNs: number; threadId: number }>;
};
function startObservedCallerWorker(input: { coordinator: string; token: string; model: string;
  decisionUrl: string; operation: "intent" | "return" }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGAT_") && !name.startsWith("OTEL_")));
  const child = spawn("python3", [fileURLToPath(new URL("./decision-caller-worker-probe.py", import.meta.url))], {
    env: { ...env, AGAT_OTEL_ENABLED: "false", PYTHONDONTWRITEBYTECODE: "1" }, stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "", diagnostic = "";
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once("close", (code, signal) => resolve({ code, signal })); child.once("error", reject);
  });
  void closed.catch(() => {});
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (data: string) => { output = (output + data).slice(-128 * 1024); });
  child.stderr.on("data", (data: string) => { diagnostic = (diagnostic + data).slice(-8192); });
  const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n"); send(input);
  const records = (prefix: string) => output.split("\n").slice(0, -1).filter(line => line.startsWith(prefix + " "))
    .map(line => JSON.parse(line.slice(prefix.length + 1)));
  return { closed, send, pid: child.pid, diagnostic: () => `${diagnostic}\n${output}`,
    checkpoints: () => records("AGAT_CALLER_WORKER_CHECKPOINT") as Array<{ pid: number; phase: string }>,
    completed: () => records("AGAT_CALLER_WORKER_COMPLETED") as Array<{ leaseId: string; liveThreads: string[] }>,
    result: () => { const values = records("AGAT_CALLER_WORKER_PROBE"); assert.equal(values.length, 1); return values[0] as CallerWorkerObservation; },
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      try { return await within(closed, 5_000, "Caller worker did not exit"); }
      catch (error) { child.kill("SIGKILL"); await closed; throw error; }
    } };
}


async function eventually<T>(check: () => Promise<T>, message: string): Promise<NonNullable<T>> {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  assert.fail(message);
}

async function within<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

async function retrievalLeaseRaceFixture() {
  const suffix = randomUUID().slice(0, 8);
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-rag-lock-"));
  const first = store(`rag-lock-main-${suffix}`, artifacts);
  const writer = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
  let executor: KnowledgeSearchExecutor | undefined;
  try {
    first.updateScheduler("parallel", 10);
    const project = `rag-lock-${suffix}`, model = project;
    first.createProject({ id: project, name: project, homeRegion: cellRegion,
      allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
    const agent = first.createAgent({ name: "Lock fixture", role: "Test", systemPrompt: "Fixture", model }, project);
    const node = first.registerNode({ enrollmentToken: "test", name: model, platform: "test", models: [model],
      embeddingModels: [model], maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
    const collection = String(first.createKnowledgeCollection({ name: "Lock source", embeddingModel: model }, project).id);
    first.ingestKnowledgeDocument(collection, { name: "Source", content: "Lease lock fixture." }, project);
    const embedding = first.leaseKnowledgeEmbedding(node.id)!; assert.ok(embedding);
    first.completeKnowledgeEmbedding(node.id, embedding.leaseId, embedding.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
    const run = first.createRun({ name: "Lock", input: "Synthetic query", agentIds: [String(agent.id)],
      approvalRequired: false, knowledgeCollectionIds: [collection] }, project);
    const lease = first.leaseNext(node.id)!; assert.equal(lease.run.id, run.id);
    const application = `rag-lock-worker-${suffix}`;
    executor = await KnowledgeSearchExecutor.create(":postgresql:", storeOptions(application, artifacts));
    await writer.connect();
    const request = { queries: [{ embeddingModel: model, collectionIds: [collection], vector: [1, 0], topK: 1 }] };
    return { first, writer, project, run, node, lease, request, artifacts, agentId: String(agent.id),
      search: (leaseId = lease.leaseId) => executor!.search(node.token, node.id, leaseId, request),
      waitForLock: async (queryPattern = /FOR UPDATE/, applicationName = `${application}-system`) => {
        const deadline = performance.now() + 5_000;
        while (performance.now() < deadline) {
          await writer.query("SELECT pg_stat_clear_snapshot()");
          const result = await writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [applicationName]);
          if (result.rows.length) { assert.match(result.rows[0].query, queryPattern); return; }
          await delay(10);
        }
        assert.fail("Retrieval did not reach the SQL lock; the race was not exercised");
      },
      close: async () => {
        await writer.query("ROLLBACK"); await executor!.close(); await writer.end();
        first.cancelRun(run.id, project);
        first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
      } };
  } catch (error) {
    await writer.end(); await executor?.close(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true }); throw error;
  }
}

async function stageMaintenanceFixture(replicas: number, checkpoint: boolean | "team" = false) {
  const suffix = randomUUID().slice(0, 8), project = `maintenance-${suffix}`;
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-maintenance-"));
  const credentialsKey = randomUUID();
  const first = new AgatStore(":postgresql:", {...storeOptions(`maintenance-store-${suffix}`, artifacts), credentialsKey});
  const writer = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
  const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>> & { instance: string }> = [];
  const pending: Promise<unknown>[] = [];
  try {
    await writer.connect(); first.updateScheduler("parallel", 10);
    first.createProject({ id: project, name: project, homeRegion: cellRegion,
      allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
    const specialistAgentIds = checkpoint === "team" ? ["Member A", "Member B"].map(name =>
      String(first.createAgent({name, role: "Test", systemPrompt: "Fixture", model: project, runtime: "langgraph"}, project).id)) : [];
    const agent = first.createAgent({ name: "Primary", role: "Test", systemPrompt: "Fixture", model: project,
      runtime: checkpoint ? "langgraph" : "single", ...(checkpoint === "team" ? {runtimeConfig: {
        profile: "specialist_team_v1", stateSchema: "specialist_team_state_v1", maxIterations: 2, maxHandoffs: 2, specialistAgentIds,
      }} : {}) }, project);
    const worker = first.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
      ...(checkpoint === "team" ? {modelProfiles: [{name: project, contextWindow: 8192}],
        agentRuntimeProfiles: ["tool_loop_v1", "specialist_team_v1"] as AgentRuntimeProfile[]} : {}),
      agentRuntimes: checkpoint ? ["single", "langgraph"] : ["single"], maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
    const run = checkpoint === "team"
      ? {id: first.testProcessNode({input: "Synthetic source", node: {id: "team", name: "Team", type: "agent",
          position: {x: 0, y: 0}, config: {agentId: String(agent.id)}}}, project).runId!}
      : first.createRun({ name: project, input: "Synthetic source", agentIds: [String(agent.id)],
          approvalRequired: false, resultDestination: "artifacts" }, project);
    const lease = first.leaseNext(worker.id, "test", true, undefined,
      checkpoint ? {version: 1, fallbackModel: project, maxToolRounds: 6, teamAssignments: checkpoint === "team" ? 1 : undefined} : undefined)!; assert.equal(lease.run.id, run.id);
    for (let index = 0; index < replicas; index++) {
      const instance = `maintenance-${suffix}-${index}`;
      children.push({ instance, ...await startCoordinatorProcess(coordinatorProcessEnvironment(instance, artifacts,
        { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync", AGAT_CREDENTIALS_KEY: credentialsKey })) });
    }
    const heartbeatAfter = async (index: number, timestamp: number) => {
      await delay(Math.max(0, timestamp - Date.now()));
      await eventually(async () => {
        const result = await writer.query("SELECT last_seen FROM coordinator_replicas WHERE instance_id = $1", [children[index]!.instance]);
        if (Date.parse(String(result.rows[0]?.last_seen)) >= timestamp) return true;
        // Heartbeat can precede expiry by a few ms while cleanup's later SELECT
        // already sees an expired lease and blocks. Observe that SQL directly.
        await writer.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
          [`agat-${children[index]!.instance}-system`]);
        return waiting.rows.some(row => /UPDATE stages\s+SET status/.test(String(row.query)));
      }, "The coordinator did not reach maintenance at the required timestamp");
    };
    const health = (index: number) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/health`,
      { signal: AbortSignal.timeout(1_500) }).then(async response => { await response.text(); return { status: response.status }; },
      error => ({ error }));
    const expirationEvents = () => first.db.prepare("SELECT id FROM events WHERE run_id = ? AND type = 'lease.expired'").all(run.id);
    return { first, writer, children, pending, worker, run, lease, project, heartbeatAfter, health, expirationEvents,
      close: async () => {
        await writer.query("ROLLBACK").catch(() => {});
        await Promise.all(children.map(child => child.stop())); await Promise.allSettled(pending);
        first.cancelRun(run.id, project); await writer.end(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
      } };
  } catch (error) {
    await writer.query("ROLLBACK").catch(() => {}); await Promise.all(children.map(child => child.stop()));
    await writer.end(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true }); throw error;
  }
}

// Stop dependants first, but never leave a database client or a listening
// socket behind when an earlier shutdown times out. One leaked worker used
// to exhaust the role's connection budget across subsequent test cases.
async function releaseResources(...steps: Array<() => unknown>) {
  const errors: unknown[] = [];
  for (const release of steps) {
    try { await release(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "PostgreSQL fixture cleanup failed");
}

async function closeWorkerFixture(
  fixture: Awaited<ReturnType<typeof embeddingLeaseFixture>>, collection: string, model: http.Server,
  ...stops: Array<() => unknown>
) {
  await releaseResources(...stops,
    () => { model.closeAllConnections(); return new Promise<void>(resolve => model.close(() => resolve())); },
    () => fixture.first.deleteKnowledgeCollection(collection, fixture.project),
    () => fixture.close(),
  );
}

async function embeddingLeaseFixture(replicas = 1, options: { content?: string; chunkSize?: number; chunkOverlap?: number } = {}) {
  const suffix = randomUUID().slice(0, 8), project = `embedding-lease-${suffix}`;
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-embedding-lease-"));
  const first = store(`embedding-store-${suffix}`, artifacts);
  const writer = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
  const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>> & { instance: string }> = [];
  const pending: Promise<unknown>[] = [];
  try {
    await writer.connect(); first.updateScheduler("parallel", 10);
    first.createProject({ id: project, name: project, homeRegion: cellRegion,
      allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
    const register = (name: string) => first.registerNode({ enrollmentToken: "test", name, platform: "test",
      models: [], embeddingModels: [project], maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain,
      labels: { pool: project } });
    const worker = register(`${project}-a`), other = register(`${project}-b`);
    const collection = String(first.createKnowledgeCollection({ name: project, embeddingModel: project,
      chunkSize: options.chunkSize, chunkOverlap: options.chunkOverlap }, project).id);
    const document = String(first.ingestKnowledgeDocument(collection, { name: "Source", content: options.content ?? "Synthetic index source." }, project).id);
    const lease = first.leaseKnowledgeEmbedding(worker.id)!; assert.equal(lease.document.id, document);
    const jobId = String(first.db.prepare("SELECT id FROM knowledge_embedding_jobs WHERE document_id = ?").get(document)!.id);
    for (let index = 0; index < replicas; index++) {
      const instance = `embedding-lease-${suffix}-${index}`;
      children.push({ instance, ...await startCoordinatorProcess(coordinatorProcessEnvironment(instance, artifacts,
        { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" })) });
    }
    const results = lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] }));
    const post = (action: "complete" | "fail" | "renew", index = 0) => {
      const request = fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/workers/knowledge/leases/${lease.leaseId}/${action}`, {
        method: "POST", headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
        body: JSON.stringify(action === "complete" ? { embeddings: results } : action === "fail" ? { error: "Fixture failure" } : {}),
        signal: AbortSignal.timeout(15_000),
      }).then(async response => ({ status: response.status, body: await response.text() })).then(value => ({ value }), error => ({ error }));
      pending.push(request); return request;
    };
    const waitForLock = (pattern: RegExp, index = 0) => eventually(async () => {
      await writer.query("SELECT pg_stat_clear_snapshot()");
      const waiting = await writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
        [`agat-${children[index]!.instance}-system`]);
      if (!waiting.rows.length) return false;
      assert.match(waiting.rows[0].query, pattern); return true;
    }, "Embedding request did not reach its intended SQL lock");
    const job = () => first.db.prepare("SELECT status, node_id, lease_id, lease_expires_at, failures FROM knowledge_embedding_jobs WHERE id = ?").get(jobId)!;
    const doc = () => first.db.prepare("SELECT status, embedded_count, error FROM knowledge_documents WHERE id = ?").get(document)!;
    const indexed = () => Number(first.db.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks WHERE document_id = ? AND embedding_json IS NOT NULL").get(document)!.count);
    const events = () => first.db.prepare("SELECT id FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.batch.completed', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ?")
      .all(`%${document}%`).length;
    const assertReady = () => { assert.equal(job().status, "completed"); assert.equal(doc().status, "ready"); assert.equal(indexed(), results.length); };
    const recover = async () => {
      first.heartbeatNode(worker.id, {}); first.maintenanceTick();
      const replacement = await eventually(async () => first.leaseKnowledgeEmbedding(worker.id),
        "Embedding replacement was not available after maintenance");
      assert.ok(replacement); assert.notEqual(replacement.leaseId, lease.leaseId);
      assert.equal(first.renewKnowledgeEmbeddingLease(worker.id, lease.leaseId), false);
      first.completeKnowledgeEmbedding(worker.id, replacement.leaseId, results); assertReady();
    };
    const health = (index: number) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/health`,
      { signal: AbortSignal.timeout(1_500) }).then(async response => { await response.text(); return { status: response.status }; }, error => ({ error }));
    const maintenanceAfter = async (index: number, timestamp: number) => {
      await delay(Math.max(0, timestamp - Date.now()));
      await eventually(async () => {
        const replica = await writer.query("SELECT last_seen FROM coordinator_replicas WHERE instance_id = $1", [children[index]!.instance]);
        if (Date.parse(String(replica.rows[0]?.last_seen)) >= timestamp) return true;
        await writer.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
          [`agat-${children[index]!.instance}-system`]);
        return waiting.rows.some(row => /UPDATE knowledge_embedding_jobs/.test(String(row.query)));
      }, "Embedding maintenance did not reach the required timestamp");
    };
    return { first, writer, children, pending, artifacts, project, worker, other, collection, document, lease, jobId, results,
      post, waitForLock, job, doc, indexed, events, assertReady, recover, health, maintenanceAfter,
      close: async () => {
        await releaseResources(
          () => writer.query("ROLLBACK"), ...children.map(child => () => child.stop()),
          () => Promise.allSettled(pending), () => first.markWorkerPoolOffline(project),
          () => first.deleteKnowledgeCollection(collection, project), () => writer.end(),
          () => first.close(), () => fs.rmSync(artifacts, { recursive: true, force: true }),
        );
      } };
  } catch (error) {
    await writer.query("ROLLBACK").catch(() => {}); await Promise.all(children.map(child => child.stop()));
    first.markWorkerPoolOffline(project); await writer.end(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true }); throw error;
  }
}

function deploymentAdmissionQuery() {
  const deployment = fs.readFileSync(new URL("../../../deploy/k8s/docker-desktop/coordinator-deployment.yaml", import.meta.url), "utf8");
  const init = deployment.split("- name: wait-for-postgres-schema")[1]?.split("env:")[0];
  const sql = init?.match(/--command "([^"]+)"/)?.[1];
  const expected = "SELECT COUNT(*) FROM agat_schema_migrations"
    + ` WHERE version = ${POSTGRES_SCHEMA_VERSION} AND version = (SELECT MAX(version) FROM agat_schema_migrations)`
    + ` AND contract_id = '${POSTGRES_SCHEMA_CONTRACT}' AND admission_status = 'passed'`;
  assert.equal(sql, expected);
  return expected;
}

it("waits for the current PostgreSQL admission in the Kubernetes init container", () => {
  deploymentAdmissionQuery();
});

describe("PostgreSQL Fleet/HA integration", { skip: !migrationUrl || !systemUrl || !tenantUrl }, () => {
  before(async () => {
    await migratePostgresSchemaAndAdmit();
  });

  it("restores the connection history indexes through the offline admission job", async () => {
    const changeSchema = async (sql: string) => {
      const migration = new pg.Client({ connectionString: migrationUrl, ssl: false });
      await migration.connect();
      try { await migration.query(sql); } finally { await migration.end(); }
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-call-history-"));
    const open = () => store("call-history-" + randomUUID().slice(0,8),dir);
    const project = "legacy-" + randomUUID().slice(0,8);
    const records = [
      {kind:"mcp", id:randomUUID(), type:"mcp.server.created", field:"serverId"},
      {kind:"a2a", id:randomUUID(), type:"a2a.remote.created", field:"remoteId"},
    ] as const;
    const checkLegacy = (reader: AgatStore) => runWithPostgresSystemScope(() => {
      enterPostgresTenantScope(project);
      for (const {id,kind} of records) {
        const page = connectionUsage(reader,project,{id,kind,section:"changes"});
        assert.ok(page && page!=="invalid-cursor");
        assert.equal(page.items.length,1);
        const item = page.items[0]!;
        assert.equal(item.kind,kind);
        assert.ok("actor" in item && item.actor===null);
      }
    });
    try {
      let result;
      const reader = open();
      try {
        // Isolate the admission check for the window index before changing
        // the generated column or any of the older history indexes.
        await changeSchema("DROP INDEX idx_mcp_calls_starts");
        assert.throws(() => open().close(), /schema manifest drift/i);
        try {
          await changeSchema("ALTER TABLE events ALTER COLUMN connection_target SET EXPRESSION AS (NULL::text)");
          assert.throws(() => open().close(), /unexpected generation of events.connection_target/i);
          await changeSchema("ALTER TABLE events ALTER COLUMN connection_target DROP EXPRESSION");
          assert.throws(() => open().close(), /unexpected generation of events.connection_target/i);
        } finally {
          await changeSchema(`DROP INDEX idx_events_project_stream, idx_events_shared_stream,
            idx_model_calls_history, idx_mcp_calls_history, idx_a2a_outbound_history,
            idx_connection_setting_events, idx_model_setting_changes;
            ALTER TABLE events DROP COLUMN connection_target`);
        }
        assert.throws(() => open().close(), /schema manifest drift/i);
        // An already admitted reader can still read the pre-migration shape.
        reader.createProject({id:project,name:project,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
        for (const {id,type,field} of records) {
          reader.db.prepare(`INSERT INTO events(type,project_id,level,message,data_json,created_at)
            VALUES (?,?,'info','legacy',?,'2026-05-02T00:00:00.000Z')`).run(type,project,JSON.stringify({projectId:project,[field]:id}));
        }
        checkLegacy(reader);
      } finally {
        reader.close();
        result = await migratePostgresSchemaAndAdmit();
      }
      assert.equal(result.schemaVersion, POSTGRES_SCHEMA_VERSION);
      assert.equal(result.contractId, POSTGRES_SCHEMA_CONTRACT);
      const restored = open();
      try {
        const indexes = restored.db.prepare(`SELECT indexname FROM pg_indexes WHERE schemaname=current_schema()
          AND indexname IN ('idx_model_calls_history','idx_mcp_calls_history','idx_mcp_calls_starts','idx_a2a_outbound_history',
            'idx_connection_setting_events','idx_model_setting_changes','idx_events_project_stream','idx_events_shared_stream')`).all();
        assert.equal(indexes.length,8);
        checkLegacy(restored);
      } finally { restored.close(); }
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it("checks the latest PostgreSQL admission before deployment, startup and migration", async () => {
    const runtime = new pg.Client({ connectionString: systemUrl, ssl: false });
    // Release the administrative connection before the Job claims its two connections.
    const changeMarker = async (sql: string, values: (string | number)[]) => {
      const migration = new pg.Client({ connectionString: migrationUrl, ssl: false });
      try {
        await migration.connect();
        assert.equal((await migration.query(sql, values)).rowCount, 1);
      } finally { await migration.end(); }
    };
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-admission-"));
    const contract = "future-" + randomUUID(), future = POSTGRES_SCHEMA_VERSION + 1;
    const sql = deploymentAdmissionQuery();
    try {
      await runtime.connect();
      const admitted = async () => Number((await runtime.query(sql)).rows[0].count);
      assert.equal(await admitted(), 1);
      for (const [version, id, state] of [
        [35, POSTGRES_SCHEMA_CONTRACT, "passed"],
        [POSTGRES_SCHEMA_VERSION, "wrong", "passed"],
        [POSTGRES_SCHEMA_VERSION, POSTGRES_SCHEMA_CONTRACT, "pending"],
      ]) {
        const probe = await runtime.query(`WITH agat_schema_migrations(version, contract_id, admission_status)
          AS (VALUES ($1::integer, $2::text, $3::text)) ${sql}`, [version, id, state]);
        assert.equal(Number(probe.rows[0].count), 0);
      }
      const changeContract = (from: string, to: string) => changeMarker(
        "UPDATE agat_schema_migrations SET contract_id=$1 WHERE version=$2 AND contract_id=$3",
        [to, POSTGRES_SCHEMA_VERSION, from],
      );
      await changeContract(POSTGRES_SCHEMA_CONTRACT, contract);
      try {
        assert.equal(await admitted(), 0);
        assert.throws(() => store("wrong-contract", artifacts), /schema contract/);
        await assert.rejects(migratePostgresSchemaAndAdmit(), /schema contract/);
      } finally {
        await changeContract(contract, POSTGRES_SCHEMA_CONTRACT);
      }
      const observer = new AgatStore(":postgresql:", { ...storeOptions("schema-observer", artifacts), schemaOnly: true });
      try {
        await changeMarker(`INSERT INTO agat_schema_migrations
        (version, contract_id, manifest_sha256, admission_status, applied_at, applied_by)
        VALUES ($1, $2, $3, 'pending', now(), current_user)`, [future, contract, "f".repeat(64)]);
        try {
          const snapshot = observer.stateStoreSnapshot();
          assert.equal(snapshot.schemaVersion, future);
          assert.equal(snapshot.schemaContract, contract);
          assert.equal(snapshot.admissionStatus, "pending");
          assert.equal(await admitted(), 0);
          assert.throws(() => store("future-schema", artifacts), /новее поддерживаемой версии/);
          await assert.rejects(migratePostgresSchemaAndAdmit(), /новее поддерживаемой версии/);
        } finally {
          await changeMarker("DELETE FROM agat_schema_migrations WHERE version = $1 AND contract_id = $2", [future, contract]);
        }
      } finally {
        observer.close();
      }
      assert.equal(await admitted(), 1);
    } finally {
      await runtime.end();
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("scopes process and credential names by tenant after upgrading the v40 constraints", async () => {
    const suffix = randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-names-"));
    const open = () => new AgatStore(":postgresql:", {
      ...storeOptions("names-" + suffix, dir), credentialsKey: "names-fixture-" + suffix,
    });
    let db: AgatStore | undefined = open();
    try {
      const a = "a-" + suffix, b = "b-" + suffix;
      for (const id of [a, b]) db.createProject({ id, name: id });
      const proc = { name: "Shared " + suffix, graph: approvalGraph };
      const credential = { name: "Shared key " + suffix, type: "api_key" as const, data: { apiKey: "synthetic-only" } };
      const id = String(db.createProcess(proc, a).id);
      const revision = db.publishProcess(id, a)!.draftRevision;
      const instance = db.startProcess(id, { input: "Review" }, a)!;
      const key = String(db.createCredential(credential, a).id);
      const encrypted = db.db.prepare("SELECT secret_blob FROM credentials WHERE id=?").get(key)?.secret_blob;
      db.close(); db = undefined;
      const migration = new pg.Client({ connectionString: migrationUrl, ssl: false });
      try {
        await migration.connect();
        await migration.query(`
          ALTER TABLE processes ADD CONSTRAINT processes_name_key UNIQUE (name);
          ALTER TABLE credentials ADD CONSTRAINT credentials_name_key UNIQUE (name);
        `);
      } finally { await migration.end(); }
      const upgraded = await migratePostgresSchemaAndAdmit();
      assert.equal(upgraded.schemaVersion, POSTGRES_SCHEMA_VERSION);
      assert.equal(upgraded.contractId, POSTGRES_SCHEMA_CONTRACT);
      db = open();
      const after = db;
      assert.equal(after.getProcess(id, a)?.draftRevision, revision);
      assert.equal(after.getProcessInstance(String(instance.id), a)?.status, "waiting_approval");
      assert.equal(after.db.prepare("SELECT secret_blob FROM credentials WHERE id=?").get(key)?.secret_blob, encrypted);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(b);
        assert.equal(after.db.prepare("SELECT id FROM processes WHERE id=?").get(id), undefined);
        assert.equal(after.db.prepare("SELECT id FROM credentials WHERE id=?").get(key), undefined);
        assert.notEqual(after.createProcess(proc, b).id, id);
        assert.notEqual(after.createCredential(credential, b).id, key);
        assert.throws(() => after.createProcess({ ...proc, name: proc.name.toUpperCase() }, b), /названием/);
        assert.throws(() => after.createCredential({ ...credential, name: credential.name.toUpperCase() }, b), /названием/);
      });
      db.close(); db = undefined;
      await migratePostgresSchemaAndAdmit();
      db = open();
      const copies = db.listProcesses(b), keys = db.listCredentials(b);
      assert.equal(copies.length, 1);
      assert.equal(keys.length, 1);
      assert.equal(copies[0]!.name, proc.name);
      assert.equal(keys[0]!.name, credential.name);
      // Leave the fixture compatible with a second run of this legacy DDL test.
      db.updateProcess(String(copies[0]!.id), { ...proc, name: "Other " + suffix }, b);
      db.updateCredential(String(keys[0]!.id), { ...credential, name: "Other key " + suffix }, b);
    } finally {
      db?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves Unicode chunks across replicas and reindexing", async () => {
    const project = "unicode-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-unicode-"));
    const a = store(project + "-a", dir), b = store(project + "-b", dir);
    try {
      a.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      await checkUnicodeIndex(a, b, project, { region: cellRegion, residencyDomain: cellResidencyDomain });
    } finally {
      a.close();
      b.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("paginates approval history across replicas within tenant RLS", () => {
    const project = "archive-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-approval-history-"));
    const a = store(project + "-a", dir), b = store(project + "-b", dir);
    try {
      a.createProject({ id: project, name: project });
      const add = (i: number) => a.recordPlatformEvent("approval.decision.recorded", "Decision", {
        projectId: project, kind: "stage", approvalId: "stage:s-" + i, runId: "r-" + i, stageId: "s-" + i,
        actor: "Reviewer", decision: "reject", reason: "Check", snapshot: { runName: "Реестр" },
      }).id;
      const ids = a.atomic(() => Array.from({ length: 70 }, (_, i) => String(add(i))));
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope("default");
        assert.equal(b.db.prepare("SELECT id FROM events WHERE project_id = ? AND type = 'approval.decision.recorded'").all(project).length, 0);
        assert.throws(() => b.listApprovalHistory(project, new URLSearchParams()), /Проект не найден/);
      });
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        const params = new URLSearchParams({ limit: "35", q: "РЕЕСТР", status: "rejected" });
        const first = a.listApprovalHistory(project, params);
        assert.ok(first.nextCursor);
        params.set("cursor", first.nextCursor);
        const second = b.listApprovalHistory(project, params);
        assert.equal(second.nextCursor, null);
        assert.deepEqual([...first.items, ...second.items].map(item => item.id), ids.reverse());
      });
    } finally {
      a.close(); b.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps approval and stage labels pinned across replicas when an agent changes", async () => {
    const id = randomUUID(), project = "labels-" + id.slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-labels-"));
    const author = store("author-" + id, dir), reviewer = store("reviewer-" + id, dir);
    try {
      author.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const config = {name: "Автор", role: "Test", systemPrompt: "Fixture", model: project};
      const agent = author.createAgent(config, project);
      const graph: ProcessGraph = {
        nodes: [
          {id: "start", type: "start", name: "Начало", position: {x: 0, y: 0}, config: {}},
          {id: "edit", type: "agent", name: "Подготовка", position: {x: 200, y: 0},
            config: {agentId: String(agent.id), approvalRequired: true}},
          {id: "end", type: "end", name: "Конец", position: {x: 400, y: 0}, config: {}},
        ],
        edges: [{id: "a", source: "start", target: "edit", branch: "default"},
          {id: "b", source: "edit", target: "end", branch: "default"}],
      };
      const key = String(author.createProcess({name: project, graph}, project).id);
      author.publishProcess(key, project);
      const run = author.startProcess(key, {version: 1, input: "sample"}, project)!;
      author.updateAgent(String(agent.id), {...config, name: "Переименован"}, project);
      const snapshot = reviewer.getOverview(project);
      assert.equal((snapshot.approvals as Array<{agentName: string}>)[0]?.agentName, config.name);
      assert.equal((reviewer.getRun(String(run.runId), project)!.stages as Array<{processNodeName: string}>)[0]?.processNodeName, "Подготовка");
      author.cancelProcessInstance(String(run.id), project);
    } finally {
      await releaseResources(() => author.close(), () => reviewer.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("serializes team assignments and keeps the original window after checkpoint takeover", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(2, "team");
      try {
        const {stage, leaseId, checkpoint} = f.lease;
        assert.ok(checkpoint?.team);
        assert.equal(checkpoint.team.tokenWindow, 8192);
        const specialistId = f.lease.agent.specialists[0]!.id;
        const post = async (replica: number, revision: number, operation: object) => {
          const response = await fetch(`http://127.0.0.1:${f.children[replica]!.port}/api/v1/leases/${leaseId}/checkpoint`, {
            method: "POST", headers: {authorization: "Bearer " + f.worker.token, "content-type": "application/json"},
            body: JSON.stringify({version: 1, binding: checkpoint.binding, revision, operationId: stage.id + "/" + revision, operation}),
            signal: AbortSignal.timeout(15_000),
          });
          return {status: response.status, body: await response.text()};
        };
        const assign = {kind: "assign", specialistId, attempt: 1, goal: "Draft a paragraph"};
        const start = await Promise.all([post(0, 1, assign), post(1, 1, assign)]);
        assert.equal(start[0]!.status, 200);
        assert.deepEqual(start[0], start[1]);
        const issued = JSON.parse(start[0]!.body).assignment;
        const answer = {kind: "result", specialistId, taskId: issued.taskId, taskSha256: issued.taskSha256, attempt: 1, tokens: 777};
        const race = await Promise.all(["one", "two"].map((output, i) => post(i, 2, {...answer, output})));
        assert.deepEqual(race.map(item => item.status).sort(), [200, 409]);
        assert.equal(f.first.failLease(f.worker.id, leaseId, "lost").retrying, true);
        const replacement = f.first.registerNode({enrollmentToken: "test", name: "new-" + f.project, platform: "test",
          models: [f.project], modelProfiles: [{name: f.project, contextWindow: 32768}], agentRuntimes: ["single", "langgraph"],
          agentRuntimeProfiles: ["specialist_team_v1", "tool_loop_v1"], region: cellRegion, residencyDomain: cellResidencyDomain});
        const base = {version: 1, fallbackModel: f.project, maxToolRounds: 6} as const;
        assert.equal(f.first.leaseNext(replacement.id, "test", true, undefined, base), null);
        const next = f.first.leaseNext(replacement.id, "test", true, undefined, {...base, teamAssignments: 1});
        assert.deepEqual(next?.checkpoint?.team, checkpoint.team);
        assert.deepEqual(next?.checkpoint?.operations, [{kind: "handoff", specialistId, output: race[0]!.status === 200 ? "one" : "two"}]);
        assert.equal(f.first.db.prepare("SELECT count(*)::int AS n FROM events WHERE type='stage.checkpoint' AND stage_id=?")
          .get(stage.id)?.n, 2);
        assert.equal(f.first.cancelRun(String(f.run.id), f.project), true);
      } finally { await f.close(); }
    });
  });

  it("expires queued team assignments without a polling worker", async t => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(0, "team");
      try {
        const {stage, leaseId, checkpoint} = f.lease;
        assert.ok(checkpoint?.team);
        assert.equal(f.first.failLease(f.worker.id, leaseId, "lost").retrying, true);
        f.first.maintenanceTick();
        assert.equal(f.first.db.prepare("SELECT status FROM stages WHERE id = ?").get(stage.id)?.status, "queued");
        const clock = Date.now;
        const offset = checkpoint.team.deadlineMs - clock();
        t.mock.method(Date, "now", () => clock() + offset);
        f.first.maintenanceTick();
        f.first.maintenanceTick();
        assert.equal(f.first.db.prepare("SELECT status FROM stages WHERE id = ?").get(stage.id)?.status, "failed");
        assert.equal(f.first.db.prepare("SELECT 1 FROM stage_checkpoints WHERE stage_id = ?").get(stage.id), undefined);
        const events = f.first.db.prepare("SELECT data_json FROM events WHERE stage_id = ? AND type = 'stage.failed'").all(stage.id);
        assert.equal(events.length, 1);
        assert.equal(JSON.parse(String(events[0]!.data_json)).teamExpired, true);
      } finally {
        t.mock.restoreAll();
        await f.close();
      }
    });
  });

  it("checks more than one batch of paused team assignments at the deadline", async t => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(0, "team");
      const runs: string[] = [];
      try {
        let lease = f.lease;
        for (let n = 0; n < 19; n++) {
          assert.ok(lease.checkpoint?.team);
          assert.equal(f.first.failLease(f.worker.id, lease.leaseId, "lost").retrying, true);
          f.first.db.prepare("UPDATE stages SET available_at = ? WHERE id = ?")
            .run("2099-01-01T00:00:00.000Z", lease.stage.id);
          if (n === 18) break;
          const {runId} = f.first.testProcessNode({input: "Batch " + n, node: {id: "check", name: "Check", type: "agent",
            position: {x: 0, y: 0}, config: {agentId: f.lease.agent.id}}}, f.project);
          runs.push(runId!);
          lease = f.first.leaseNext(f.worker.id, "test", true, undefined,
            {version: 1, fallbackModel: f.project, maxToolRounds: 6, teamAssignments: 1})!;
          assert.equal(lease.run.id, runId);
        }
        const count = (status: string) => f.first.db.prepare(
          "SELECT count(*)::int AS n FROM runs WHERE project_id = ? AND status = ?").get(f.project, status)?.n;
        assert.equal(count("queued"), 19);
        const clock = Date.now;
        const offset = lease.checkpoint!.team!.deadlineMs - clock() + 1000;
        t.mock.method(Date, "now", () => clock() + offset);
        f.first.maintenanceTick();
        assert.equal(count("failed"), 19);
      } finally {
        t.mock.restoreAll();
        for (const id of runs) f.first.cancelRun(id, f.project);
        await f.close();
      }
    });
  });

  for (const mode of ["deadline", "corrupt"]) {
    it("blocks adjacent POST during locked team assignments cleanup, " + mode, async t => {
      await runWithPostgresSystemScope(async () => {
        const f = await stageMaintenanceFixture(0, "team");
        let post: string | null = null;
        try {
          const {stage, leaseId, checkpoint} = f.lease;
          assert.ok(checkpoint?.team && stage.processNodeId);
          assert.equal(f.first.failLease(f.worker.id, leaseId, "lost").retrying, true);
          post = f.first.testProcessNode({input: "probe", node: {
            id: "probe", name: "Probe", position: {x: 0, y: 0}, type: "http",
            config: {method: "POST", url: "https://example.test/probe", body: "{}", headers: {}},
          }}, f.project).runId;
          assert.ok(post);
          if (mode === "deadline") {
            const clock = Date.now;
            const offset = checkpoint.team.deadlineMs - clock();
            t.mock.method(Date, "now", () => clock() + offset);
          } else {
            f.first.db.prepare("UPDATE stages SET worker_snapshot_json = ? WHERE id = ?").run("{", stage.id);
          }
          await f.writer.query("BEGIN");
          await f.writer.query("SELECT pg_advisory_xact_lock(867530902, hashtext($1))", [f.project]);
          const capability = {version: 1, fallbackModel: f.project, maxToolRounds: 6, teamAssignments: 1} as const;
          // Keep the worker fresh at the simulated deadline.
          f.first.db.prepare("UPDATE nodes SET last_seen = ? WHERE id = ?")
            .run(new Date(Date.now()).toISOString(), f.worker.id);
          assert.equal(f.first.leaseNext(f.worker.id, "test", true, undefined, capability), null);
          assert.equal(f.first.db.prepare("SELECT status FROM stages WHERE id = ?").get(stage.id)?.status, "queued");
          assert.equal(f.first.db.prepare("SELECT attempt FROM stages WHERE run_id = ?").get(post)?.attempt, 0);
          await f.writer.query("COMMIT");
          const released = f.first.leaseNext(f.worker.id, "test", true, undefined, capability);
          assert.equal(f.first.db.prepare("SELECT status FROM stages WHERE id = ?").get(stage.id)?.status, "failed");
          assert.equal(released?.run.id, post);
        } finally {
          t.mock.restoreAll();
          await f.writer.query("ROLLBACK").catch(() => {});
          if (post) f.first.cancelRun(post, f.project);
          await f.close();
        }
      });
    });
  }

  it("serializes conflicting checkpoint operations and resumes on a replacement worker", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(2, true);
      try {
        const {stage, leaseId, checkpoint} = f.lease;
        assert.ok(checkpoint);
        const post = (index: number, output: string) => fetch(
          `http://127.0.0.1:${f.children[index]!.port}/api/v1/leases/${leaseId}/checkpoint`, {
            method: "POST", headers: {authorization: "Bearer " + f.worker.token, "content-type": "application/json"},
            body: JSON.stringify({version: 1, binding: checkpoint.binding, revision: 1, operationId: stage.id + "/1",
              operation: {kind: "finish", output}}), signal: AbortSignal.timeout(15_000),
          }).then(async response => ({output, status: response.status, body: await response.text()}));
        const race = await Promise.all([post(0, "first"), post(1, "second")]);
        assert.deepEqual(race.map(result => result.status).sort(), [200, 409], JSON.stringify(race));
        const winner = race.find(result => result.status === 200)!;
        const again = await post(1 - race.indexOf(winner), winner.output);
        assert.deepEqual(again, winner);
        assert.equal(f.first.db.prepare("SELECT count(*)::int AS n FROM events WHERE stage_id = ? AND type = 'stage.checkpoint'")
          .get(stage.id)?.n, 1);
        assert.equal(f.first.failLease(f.worker.id, leaseId, "lost result").retrying, true);
        const other = f.first.registerNode({enrollmentToken: "test", name: "new-" + f.project, platform: "test",
          models: [f.project], agentRuntimes: ["single", "langgraph"], region: cellRegion, residencyDomain: cellResidencyDomain});
        assert.equal(f.first.leaseNext(other.id), null);
        const next = f.first.leaseNext(other.id, "test", true, undefined, {version: 1, fallbackModel: f.project, maxToolRounds: 6});
        assert.deepEqual(next?.checkpoint?.operations, [{kind: "finish", output: winner.output}]);
        assert.equal((await post(0, winner.output)).status, 409);
        f.first.completeLease(other.id, next!.leaseId, winner.output);
        assert.equal(f.first.getRun(f.run.id, f.project)!.status, "completed");
        assert.equal(f.first.db.prepare("SELECT revision FROM stage_checkpoints WHERE stage_id = ?").get(stage.id), undefined);
      } finally { await f.close(); }
    });
  });

  it("rolls back a stage checkpoint and its event when the lease expires during persistence", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(1, true);
      try {
        const {stage, leaseId, checkpoint} = f.lease;
        assert.ok(checkpoint);
        const expires = Date.now() + 5000;
        f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), leaseId);
        await f.writer.query("BEGIN");
        await f.writer.query("LOCK TABLE events IN SHARE MODE");
        const pending = fetch(`http://127.0.0.1:${f.children[0]!.port}/api/v1/leases/${leaseId}/checkpoint`, {
          method: "POST", headers: {authorization: "Bearer " + f.worker.token, "content-type": "application/json"},
          body: JSON.stringify({version: 1, binding: checkpoint.binding, revision: 1, operationId: stage.id + "/1",
            operation: {kind: "finish", output: "late"}}), signal: AbortSignal.timeout(15_000),
        }).then(async response => ({status: response.status, body: await response.text()})).catch(() => ({status: 0, body: ""}));
        f.pending.push(pending);
        await eventually(async () => {
          await f.writer.query("SELECT pg_stat_clear_snapshot()");
          const waiting = await f.writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
            [`agat-${f.children[0]!.instance}-system`]);
          return waiting.rows.some(row => /INSERT INTO events/i.test(row.query));
        }, "Checkpoint did not block on the event insert");
        assert.ok(Date.now() < expires);
        await delay(Math.max(0, expires - Date.now() + 50));
        await f.writer.query("ROLLBACK");
        const response = await within(pending, 5000, "Checkpoint waited after event lock release");
        assert.equal(response.status, 409, response.body);
        assert.equal(f.first.db.prepare("SELECT revision FROM stage_checkpoints WHERE stage_id = ?").get(stage.id)?.revision, 0);
        assert.equal(f.first.db.prepare("SELECT id FROM events WHERE stage_id = ? AND type = 'stage.checkpoint'").get(stage.id), undefined);
      } finally { await f.close(); }
    });
  });

  it("drops cancellation spans on PostgreSQL rollback and exposes only committed status to observers", async t => {
    const id = "span-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-span-pg-"));
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const first = new AgatStore(":postgresql:", { ...storeOptions(id + "-a", dir), telemetry });
    let reader: AgatStore | undefined, nodeId: string | undefined, runId: string | undefined;
    try {
      const second = reader = store(id + "-b", dir);
      const f = setupIntent(first, "plain", id);
      nodeId = f.node.id;
      runId = f.runId;
      const lease = f.claim();
      const observed: unknown[] = [];
      const observe = () => observed.push(second.db.prepare("SELECT status FROM runs WHERE id = ?").get(f.runId)?.status);
      const stages = t.mock.method(telemetry, "endStage", observe);
      const runs = t.mock.method(telemetry, "endRun", observe);
      assert.throws(() => first.atomic(() => {
        assert.equal(first.cancelRun(f.runId), true);
        assert.throws(() => first.db.prepare("SELECT 1 / 0 AS x").get(), { code: "22012" });
      }), { code: "AGAT_COMMIT_ROLLED_BACK" });
      first.atomic(() => {});
      assert.equal(stages.mock.callCount(), 0);
      assert.equal(runs.mock.callCount(), 0);
      assert.equal(second.db.prepare("SELECT lease_id FROM stages WHERE id = ?").get(lease.stage.id)?.lease_id, lease.leaseId);
      first.atomic(() => {
        assert.equal(first.cancelRun(f.runId), true);
        assert.equal(stages.mock.callCount(), 0);
        assert.equal(runs.mock.callCount(), 0);
      });
      assert.equal(stages.mock.callCount(), 1);
      assert.equal(runs.mock.callCount(), 1);
      assert.deepEqual(observed, ["cancelled", "cancelled"]);
    } finally {
      await releaseResources(
        () => runId && first.db.prepare("DELETE FROM runs WHERE id = ?").run(runId),
        () => nodeId && first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(nodeId),
        () => reader?.close(), () => first.close(), () => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  it("rechecks a concurrent pause after a candidate snapshot with repeatable read as the role default", async () => {
    const id = "intent-snapshot-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-intent-pg-"));
    const first = store(id + "-a", dir);
    let worker: Worker | undefined;
    const locker = new pg.Client({connectionString: systemUrl, ssl: false});
    let nodeId: string | undefined, runId: string | undefined;
    try {
      await locker.connect();
      const f = setupIntent(first, "plain", id);
      nodeId = f.node.id;
      runId = f.runId;
      const lease = f.claim();
      assert.equal(lease.run.id, runId);
      assert.equal(first.failLease(nodeId, lease.leaseId, "lost").retrying, true);
      const options = storeOptions(id + "-b", dir);
      const repeatable = new URL(systemUrl);
      repeatable.searchParams.set("options", "-cdefault_transaction_isolation=repeatable\\ read");
      await locker.query("BEGIN");
      await locker.query("SELECT pg_advisory_xact_lock(hashtext('agat-test-intent-snapshot'))");
      worker = new Worker(new URL("./process-intent-replica.mjs", import.meta.url), {
        execArgv: [], workerData: {nodeId, barrier: true, capability: {...recovery, processIntent: 1},
          options: {...options, postgres: {...options.postgres, systemUrl: repeatable.href}}},
      });
      const result = Promise.all([once(worker, "message"), once(worker, "exit")]);
      let failure: unknown;
      void result.catch(error => { failure = error; });
      await eventually(async () => {
        if (failure) throw failure;
        await locker.query("SELECT pg_stat_clear_snapshot()");
        return (await locker.query(`
          SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory' AND NOT l.granted AND a.application_name = $1
            AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid)) LIMIT 1`, [id + "-b-system"])).rowCount;
      }, "claim did not reach the snapshot barrier");
      const held = first.commandProcessIntent(f.instanceId, "operator", {version: 1, kind: "pause", commandId: "hold",
        expectedRevision: 0, stageId: lease.stage.id});
      assert.equal(held?.receipt.status, "applied");
      await locker.query("COMMIT");
      const [[selected], [code]] = await result;
      assert.equal(code, 0);
      assert.equal(selected?.stage?.id ?? null, null, "claimed a paused stage");
      assert.equal(f.view().mode, "paused");
      assert.equal(f.view().attempt, 1);
    } finally {
      await releaseResources(() => locker.end(), () => worker?.terminate(),
        () => runId && first.db.prepare("DELETE FROM runs WHERE id = ?").run(runId),
        () => nodeId && first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(nodeId),
        () => first.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("serializes competing intent edits and duplicate submissions on two PostgreSQL replicas", async () => {
    await runWithPostgresSystemScope(async () => {
      const id = "intent-race-" + randomUUID().slice(0, 8);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-intent-race-"));
      const first = new AgatStore(":postgresql:", {...storeOptions(id + "-owner", dir), temporalProcesses: true});
      const lock = new pg.Client({connectionString: systemUrl, ssl: false});
      const workers: Worker[] = [];
      const capability = {...recovery, processIntent: 1} as const;
      let nodeId: string | undefined, runId: string | undefined;
      try {
        await lock.connect();
        const f = setupIntent(first, "plain", id);
        nodeId = f.node.id;
        runId = f.runId;
        const lease = f.claim();
        assert.equal(lease.run.id, runId);
        const stageId = lease.stage.id;
        type Result = {receipt: IntentReceipt; duplicate: boolean};
        let failure: unknown;
        function start<T>(name: string, args: object): Promise<T> {
          const worker = new Worker(new URL("./process-intent-replica.mjs", import.meta.url), {
            execArgv: [], workerData: {nodeId, capability, instanceId: f.instanceId, ...args,
              options: {...storeOptions(id + "-" + name, dir), temporalProcesses: true}},
          });
          workers.push(worker);
          const pending = Promise.all([once(worker, "message"), once(worker, "exit")]).then(([[value], [code]]) => {
            assert.equal(code, 0);
            return value as T;
          });
          void pending.catch(error => { failure = error; });
          return pending;
        }
        const waitFor = async (name: string, pattern: RegExp) => eventually(async () => {
          if (failure) throw failure;
          await lock.query("SELECT pg_stat_clear_snapshot()");
          const result = await lock.query(`SELECT query FROM pg_stat_activity
            WHERE application_name = $1 AND wait_event_type = 'Lock'`, [id + "-" + name + "-system"]);
          return result.rows.some(row => pattern.test(row.query));
        }, "replica did not reach " + name);
        const command = (kind: string, expectedRevision: number, commandId: string, extra = {}) =>
          ({version: 1, stageId, kind, expectedRevision, commandId, ...extra});
        const edit = (name: string, actor: string, request: object) => start<Result>(name, {actor, command: request});
        const hold = async () => {
          await lock.query("BEGIN");
          await lock.query("SELECT id FROM stages WHERE id = $1 FOR UPDATE", [stageId]);
        };
        // Both editors have seen revision 0. Queue them on an actual row
        // lock and release only when both backends are waiting.
        await hold();
        const a = edit("editor-a", "alice", command("steer", 0, "one", {goal: "first"}));
        const b = edit("editor-b", "bob", command("steer", 0, "two", {goal: "second"}));
        await Promise.all(["editor-a", "editor-b"].map(name => waitFor(name, /FOR UPDATE OF s/)));
        await lock.query("COMMIT");
        const edits = await Promise.all([a, b]);
        assert.deepEqual(edits.map(r => r.receipt.status).sort(), ["applied", "stale"]);
        const winner = edits.find(r => r.receipt.status === "applied")!.receipt;
        assert.equal(f.view().revision, 1);
        assert.equal(f.view().guidance.goal, winner.commandId === "one" ? "first" : "second");
        assert.equal(first.renewLease(f.node.id, lease.leaseId), false);

        await hold();
        const pause = command("pause", 1, "same");
        const copies = ["copy-a", "copy-b"].map(name => edit(name, "alice", pause));
        await Promise.all(["copy-a", "copy-b"].map(name => waitFor(name, /FOR UPDATE OF s/)));
        await lock.query("COMMIT");
        const replies = await Promise.all(copies);
        assert.deepEqual(replies.map(r => r.duplicate).sort(), [false, true]);
        assert.deepEqual(replies[0]!.receipt, replies[1]!.receipt);
        assert.equal(f.view().revision, 2);
        assert.equal(f.claim(capability), null);
        const resume = first.commandProcessIntent(f.instanceId, "alice", command("resume", 2, "resume"));
        assert.equal(resume?.receipt.status, "accepted");

        // Hold the run only after a real claim has locked the stage.
        // The concurrent pause must observe the committed delivery before
        // it retires the new lease, without losing the applied receipt.
        await lock.query("BEGIN");
        await lock.query("SELECT id FROM runs WHERE id = $1 FOR NO KEY UPDATE", [runId]);
        const claim = start<LeasePayload>("claim", {});
        await waitFor("claim", /UPDATE runs/);
        const again = edit("again", "bob", command("pause", 3, "again"));
        await waitFor("again", /FOR UPDATE OF s/);
        await lock.query("COMMIT");
        const delivered = await claim;
        assert.equal(delivered.intent?.revision, 3);
        assert.equal((await again).receipt.status, "applied");
        assert.equal(first.getProcessIntentReceipt(f.instanceId, "resume")?.status, "applied");
        assert.equal(first.renewLease(f.node.id, delivered.leaseId), false);
        assert.equal(f.view().mode, "paused");
        assert.equal(f.view().attempt, 2);

        // Cancellation in the Temporal activity and an operator must
        // queue on the stage before either takes the instance lock.
        await hold();
        const stop = start<{status: string}>("cancel", {cancel: true});
        await waitFor("cancel", /FOR UPDATE OF s/);
        const late = edit("late", "bob", command("resume", 4, "late"));
        await waitFor("late", /FOR UPDATE OF s/);
        // Prove neither waiter took the instance first. Only checking
        // which transaction wins after COMMIT would miss that inversion.
        const available = await lock.query("SELECT id FROM process_instances WHERE id = $1 FOR UPDATE NOWAIT", [f.instanceId]);
        assert.equal(available.rowCount, 1);
        await lock.query("COMMIT");
        assert.equal((await stop).status, "cancelled");
        assert.equal((await late).receipt.reason, "terminal");
        assert.equal(f.view().obstacle, "terminal");
        const count = first.db.prepare(`SELECT COUNT(*) AS count FROM events
          WHERE run_id = ? AND type = 'process.instance.cancelled'`).get(runId);
        assert.equal(Number(count?.count), 1);
      } finally {
        await releaseResources(() => lock.end(), ...workers.map(worker => () => worker.terminate()),
          () => runId && first.db.prepare("DELETE FROM runs WHERE id = ?").run(runId),
          () => nodeId && first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(nodeId),
          () => first.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
      }
    });
  });

  it("reads a sealed intent receipt on another replica and atomically rolls back delivery", async () => {
    const suffix = randomUUID().slice(0, 8), key = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-journal-pg-"));
    const author = store("journal-author-" + suffix, dir);
    let second: AgatStore | undefined;
    const transaction = <T>(db: AgatStore["db"], work: (journal: ProcessIntentJournal) => T) => {
      db.exec("BEGIN ISOLATION LEVEL READ COMMITTED");
      try {
        const result = work(new ProcessIntentJournal(db, key));
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    try {
      second = store("journal-replica-" + suffix, dir);
      const id = String(author.createProcess({name: "Journal " + suffix, graph: approvalGraph}).id);
      author.publishProcess(id);
      const instance = author.startProcess(id, {input: "fixture"})!;
      const runId = String(instance.runId);
      const scope = {projectId: "default", instanceId: String(instance.id), runId};
      const stageId = String(author.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(runId)!.id);
      const pause = {version: 1, kind: "pause", expectedRevision: 0, commandId: "hold", stageId} as const;
      const resume = {...pause, kind: "resume", expectedRevision: 1, commandId: "continue"} as const;
      const inspect = () => ({stageId, sealed: false, checkpointRevision: 3});
      transaction(author.db, journal => journal.record(scope, "operator", pause, inspect));
      const pending = transaction(second.db, journal => journal.record(scope, "operator", resume, inspect));
      assert.equal(pending.receipt.status, "accepted");
      assert.throws(() => transaction(author.db, journal => {
        journal.deliver(scope, stageId, 2);
        throw new Error("aborted claim");
      }), /aborted claim/);
      const repeated = transaction(second.db, journal => journal.record(scope, "operator", resume, inspect));
      assert.deepEqual(repeated, {...pending, duplicate: true});
      const result = transaction(author.db, journal => journal.deliver(scope, stageId, 2));
      assert.equal(result.status, "applied");
      assert.deepEqual(new ProcessIntentJournal(second.db, key).current(scope)?.receipt, result);
      author.db.prepare("DELETE FROM runs WHERE id = ?").run(runId);
    } finally {
      await releaseResources(() => second?.close(), () => author.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("serializes concurrent memory changes at the tenant row and rechecks expiry after the lock", async () => {
    const project = "memory-race-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-memory-race-"));
    const owner = store(project + "-owner", dir);
    const lock = new pg.Client({connectionString: tenantUrl, ssl: false});
    const workers: Worker[] = [];
    type Outcome = {status: "revoked" | "superseded"; writer: string} | {status: "conflict"};
    try {
      owner.createProject({id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      await lock.connect();
      const correct = {version: 1, expectedVersion: 1, action: "correct", content: "candidate"};
      const revoke = {version: 1, expectedVersion: 1, action: "revoke"};
      let failure: unknown;
      const start = (id: string, change: object) => {
        const subject = project + "-" + workers.length;
        const worker = new Worker(new URL("./memory-replica.mjs", import.meta.url), {
          execArgv: [], workerData: {options: storeOptions(subject, dir), project, id, change, subject},
        });
        workers.push(worker);
        const result = Promise.all([once(worker, "message"), once(worker, "exit")]).then(([[value], [code]]) => {
          assert.equal(code, 0);
          assert.equal(owner.db.prepare("SELECT status FROM coordinator_replicas WHERE instance_id=?").get(subject)?.status,
            "stopped", "a finished memory worker must not block the next schema migration");
          return value as Outcome;
        });
        void result.catch(error => { failure = error; });
        return result;
      };
      for (const mode of ["edit", "withdraw", "expire"] as const) {
        const id = String(owner.saveMemory({kind: "working", content: "original"}, project).id);
        await lock.query("BEGIN");
        await lock.query("SELECT set_config('agat.current_project_id',$1,true)", [project]);
        assert.equal((await lock.query("SELECT id FROM memory_entries WHERE project_id=$1 AND id=$2 FOR UPDATE", [project, id])).rowCount, 1);
        const waiting = [start(id, correct)];
        if (mode !== "expire") waiting.push(start(id, mode === "edit" ? {...correct, content: "other"} : revoke));
        await eventually(async () => {
          if (failure) throw failure;
          await lock.query("SELECT pg_stat_clear_snapshot()");
          const result = await lock.query(`SELECT query FROM pg_stat_activity
            WHERE application_name LIKE $1 AND wait_event_type='Lock'`, [project + "-%-tenant"]);
          return result.rows.filter(r => r.query.includes("FROM memory_entries m WHERE m.project_id")).length === waiting.length;
        }, "all contenders must wait on the same memory row");
        if (mode === "expire") {
          // The deadline is strictly after an early clock read in the waiting
          // process and before its row lock is granted. No race with startup.
          const deadline = Date.now() + 10;
          await lock.query("UPDATE memory_entries SET expires_at=$1 WHERE id=$2", [new Date(deadline).toISOString(), id]);
          await delay(Math.max(1, deadline - Date.now() + 1));
          assert.ok(Date.now() >= deadline);
        }
        await lock.query("COMMIT");
        const outcomes = await Promise.all(waiting);
        assert.equal(outcomes.filter(o => o.status === "conflict").length, 1);
        const winner = outcomes.find(o => o.status !== "conflict");
        owner.knowledgeOverview(project);
        const record = owner.db.prepare("SELECT status,closed_by,successor_id FROM memory_entry_history WHERE id=? AND project_id=?")
          .get(id, project)!;
        assert.equal(record.status, mode === "expire" ? "expired" : winner?.status);
        assert.equal(record.closed_by, winner?.writer ?? null);
        const live = owner.db.prepare("SELECT id,writer_ref FROM memory_entries WHERE lineage_id=? AND project_id=?").all(id, project);
        if (winner?.status === "superseded") {
          assert.equal(live.length, 1);
          assert.equal(live[0]?.id, record.successor_id);
          assert.equal(live[0]?.writer_ref, winner.writer);
        } else assert.deepEqual(live, []);
        const page = owner.memoryHistory(id, project);
        assert.equal(page?.history.length, 1);
        assert.equal(page?.history[0]?.status, record.status);
      }
    } finally {
      await releaseResources(() => lock.end(), () => Promise.all(workers.map(w => w.terminate())),
        () => owner.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("persists an audited memory correction, revocation and expiry across independent stores", async () => {
    const project = "memory-write-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-memory-write-"));
    const owner = store(project + "-author", dir);
    let second: AgatStore | undefined;
    try {
      owner.createProject({id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      second = store(project + "-reader", dir);
      const note = owner.saveMemory({kind: "working", content: "original"}, project);
      const change = {version: 1, action: "correct", expectedVersion: 1, content: "replacement"};
      const result = second.changeMemory(String(note.id), change, project, "internal");
      assert.equal(result.status, "superseded");
      assert.equal(result.entry.expiresAt, note.expiresAt);
      assert.deepEqual(owner.getKnowledgeSnapshot(project).memory, [result.entry]);
      assert.deepEqual(owner.exportKnowledge(project).memory, [result.entry]);
      assert.throws(() => owner.changeMemory(String(note.id), change, project, "internal"), /изменилась/);
      assert.equal(owner.deleteMemory(String(note.id), project), false);
      const revoke = {version: 1, action: "revoke", expectedVersion: 2};
      assert.equal(owner.changeMemory(String(result.entry.id), revoke, project, "internal").status, "revoked");
      const other = owner.saveMemory({kind: "working", content: "soon expired"}, project);
      owner.db.prepare("UPDATE memory_entries SET expires_at=? WHERE project_id=? AND id=?")
        .run("9999-02-29T00:00:00.000Z", project, String(other.id));
      assert.deepEqual(second.getKnowledgeSnapshot(project).memory, []);
      owner.db.prepare("UPDATE memory_entries SET expires_at=? WHERE project_id=? AND id=?")
        .run("2000-01-01T00:00:00.000Z", project, String(other.id));
      assert.deepEqual(second.getKnowledgeSnapshot(project).memory, []);
      assert.deepEqual(owner.db.prepare("SELECT status FROM memory_entry_history WHERE project_id=? ORDER BY status")
        .all(project).map(row => row.status), ["expired","revoked","superseded"]);
      assert.equal(owner.db.prepare("SELECT id FROM memory_entries WHERE project_id=?").get(project), undefined);
    } finally {
      await releaseResources(() => second?.close(), () => owner.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("keeps closed memory revisions project-local and enforces a single live revision", async () => {
    const suffix = randomUUID().slice(0, 8), project = "memory-" + suffix, other = project + "-other";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-memory-pg-"));
    const owner = store("memory-author-" + suffix, dir);
    const client = new pg.Client({connectionString: tenantUrl, ssl: false});
    const scope = async (projectId: string) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('agat.current_project_id', $1, true)", [projectId]);
    };
    const now = new Date().toISOString();
    const key = randomUUID();
    const successor = randomUUID();
    const insert = (id: string) => client.query(`INSERT INTO memory_entry_history(project_id,id,kind,writer_ref,created_at,
      status,closed_at,closed_by,successor_id) VALUES ($1,$2,'episodic','legacy',$3,'superseded',$3,'internal',$4)`,
      [project, id, now, successor]);
    try {
      for (const id of [project, other]) owner.createProject({id, name: id, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      await client.connect();
      await scope(project);
      await insert(key);
      const live = (id: string, version: number) => client.query(`INSERT INTO memory_entries(id,project_id,kind,content,
        content_sha256,created_at,updated_at,lineage_id,entry_version,writer_ref)
        VALUES ($1,$2,'episodic','current',$3,$4,$4,$5,$6,'internal')`, [id,project,"a".repeat(64),now,key,version]);
      await live(successor, 2);
      assert.deepEqual((await client.query("SELECT id,entry_version,status FROM memory_entry_history WHERE id=$1", [key])).rows,
        [{id: key, entry_version: 1, status: "superseded"}]);
      await client.query("COMMIT");
      await scope(project);
      await assert.rejects(live(randomUUID(), 3), {code: "23505"});
      await client.query("ROLLBACK");
      await scope(project);
      await assert.rejects(live(randomUUID(), 1), {code: "23514"});
      await client.query("ROLLBACK");
      await scope(project);
      await assert.rejects(live("rf-manual", 2), {code: "23514"});
      await client.query("ROLLBACK");
      await scope(project);
      await assert.rejects(client.query("UPDATE memory_entries SET kind='working' WHERE id=$1", [successor]), {code: "23514"});
      await client.query("ROLLBACK");
      await scope(project);
      await assert.rejects(client.query("UPDATE memory_entries SET expires_at='forever' WHERE id=$1", [successor]), {code: "23514"});
      await client.query("ROLLBACK");
      await scope(other);
      for (const sql of ["SELECT id FROM", "DELETE FROM", "UPDATE"]) {
        const change = sql === "UPDATE" ? " SET closed_at = 'changed'" : "";
        assert.equal((await client.query(sql + " memory_entry_history" + change + " WHERE id=$1", [key])).rowCount, 0);
      }
      await assert.rejects(insert(randomUUID()), {code: "42501"});
      await client.query("ROLLBACK");
      assert.equal(owner.db.prepare("SELECT closed_at FROM memory_entry_history WHERE project_id=? AND id=?").get(project, key)?.closed_at, now);
    } finally {
      await client.end();
      await releaseResources(() => owner.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("isolates process intent commands by both instance and stage and removes them with the run", async () => {
    const suffix = randomUUID().slice(0, 8), project = "intent-" + suffix, other = project + "-other";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-intent-pg-"));
    const author = store("intent-author-" + suffix, dir);
    const tenant = new pg.Client({connectionString: tenantUrl, ssl: false});
    const prepare = (scope: string) => {
      author.createProject({id: scope, name: scope, homeRegion: cellRegion, allowedRegions: [cellRegion],
        residencyDomain: cellResidencyDomain});
      const id = String(author.createProcess({name: "Intent", graph: approvalGraph}, scope).id);
      author.publishProcess(id, scope);
      return () => {
        const instance = author.startProcess(id, {input: "fixture"}, scope)!;
        const run = String(instance.runId);
        const stage = String(author.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(run)!.id);
        return {instance: String(instance.id), run, stage};
      };
    };
    try {
      const create = prepare(project);
      const first = create(), sibling = create(), foreign = prepare(other)();
      const sql = `INSERT INTO process_intent_commands(instance_id, command_id, stage_id, run_id, actor_subject, request_sha256,
        kind, expected_revision, revision, head, status, mode, state_json, created_at, decided_at)
        VALUES ($1, $2, $3, $6, 'fixture', $4, 'pause', 0, 1, 1, 'applied', 'paused', 'test-state', $5, $5)`;
      const put = (id: string, stage: string, key = "owner") =>
        tenant.query(sql, [id, key, stage, "a".repeat(64), new Date().toISOString(),
          id === foreign.instance ? foreign.run : first.run]);
      const system = new pg.Client({connectionString: systemUrl, ssl: false});
      await system.connect();
      try {
        for (const target of [sibling, foreign]) {
          for (const run of [first.run, target.run]) {
            await assert.rejects(system.query(sql, [first.instance, "mixed", target.stage, "a".repeat(64),
              new Date().toISOString(), run]), {code: "23503"});
          }
        }
      } finally { await system.end(); }
      await tenant.connect();
      const scope = async (id: string) => {
        await tenant.query("BEGIN");
        await tenant.query("SELECT set_config('agat.current_project_id', $1, true)", [id]);
      };
      for (const [instance, stage] of [[foreign.instance, foreign.stage], [first.instance, foreign.stage],
        [first.instance, sibling.stage]] as const) {
        await scope(project);
        await assert.rejects(put(instance, stage), {code: "42501"});
        await tenant.query("ROLLBACK");
      }
      await scope(project);
      await put(first.instance, first.stage);
      await tenant.query("COMMIT");
      await scope(project);
      await assert.rejects(put(first.instance, first.stage, "duplicate"), {code: "23505"});
      await tenant.query("ROLLBACK");
      await scope(other);
      for (const operation of ["SELECT * FROM", "DELETE FROM", "UPDATE"]) {
        const clause = operation === "UPDATE" ? " SET head = NULL" : "";
        const result = await tenant.query(operation + " process_intent_commands" + clause +
          " WHERE instance_id = $1", [first.instance]);
        assert.equal(result.rowCount, 0);
      }
      await tenant.query("COMMIT");
      const entry = () => author.db.prepare("SELECT head FROM process_intent_commands WHERE instance_id = ?").get(first.instance);
      assert.equal(entry()?.head, 1);
      author.db.prepare("DELETE FROM runs WHERE id = ?").run(first.run);
      assert.equal(entry(), undefined);
    } finally {
      await tenant.end();
      await releaseResources(() => author.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("keeps stage checkpoints behind the stage project and drops them with the run", async () => {
    const suffix = randomUUID().slice(0, 8), project = "checkpoint-" + suffix, other = "other-" + suffix;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-checkpoint-"));
    const author = store("author-" + suffix, dir);
    const tenant = new pg.Client({connectionString: tenantUrl, ssl: false});
    try {
      for (const id of [project, other]) author.createProject({id, name: id, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const id = String(author.createProcess({name: "Checkpoint", graph: approvalGraph}, project).id);
      author.publishProcess(id, project);
      const run = String(author.startProcess(id, {input: "test"}, project)!.runId);
      const stage = String(author.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(run)!.id);
      const values = [stage, "a".repeat(64), "lease", new Date().toISOString()];
      const insert = `INSERT INTO stage_checkpoints(stage_id, format_version, binding_sha256, revision, source_attempt, source_lease_id, updated_at)
        VALUES ($1, 1, $2, 0, 1, $3, $4)`;
      await tenant.connect();
      const scope = async (name: string) => {
        await tenant.query("BEGIN");
        await tenant.query("SELECT set_config('agat.current_project_id', $1, true)", [name]);
      };
      await scope(other);
      await assert.rejects(tenant.query(insert, values), {code: "42501"});
      await tenant.query("ROLLBACK");
      await scope(project);
      await tenant.query(insert, values);
      await tenant.query("COMMIT");
      await scope(other);
      assert.equal((await tenant.query("SELECT * FROM stage_checkpoints WHERE stage_id = $1", [stage])).rowCount, 0);
      assert.equal((await tenant.query("UPDATE stage_checkpoints SET source_attempt = 2 WHERE stage_id = $1", [stage])).rowCount, 0);
      assert.equal((await tenant.query("DELETE FROM stage_checkpoints WHERE stage_id = $1", [stage])).rowCount, 0);
      await tenant.query("COMMIT");
      assert.equal(author.db.prepare("SELECT source_attempt FROM stage_checkpoints WHERE stage_id = ?").get(stage)!.source_attempt, 1);
      author.db.prepare("DELETE FROM runs WHERE id = ?").run(run);
      assert.equal(author.db.prepare("SELECT 1 FROM stage_checkpoints WHERE stage_id = ?").get(stage), undefined);
    } finally {
      await tenant.end();
      await releaseResources(() => author.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("reads a stage-free join artifact from another replica and keeps replay separate", async () => {
    const id = randomUUID(), project = "control-" + id.slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-control-"));
    const author = store("author-" + id, path.join(dir, "author"));
    const reader = store("reader-" + id, path.join(dir, "reader"));
    try {
      author.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      verifyControlJoin(author, reader, project);
    } finally {
      await releaseResources(() => author.close(), () => reader.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("reads the joined process result on another replica without copying it into the overview", async () => {
    const id = randomUUID(), project = "join-" + id.slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-join-"));
    const author = store("author-" + id, dir), operator = store("operator-" + id, dir);
    try {
      author.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const graph: ProcessGraph = {
        nodes: [
          {id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
          {id: "fork", name: "Fork", type: "parallel_fork", position: {x: 200, y: 0}, config: {}},
          {id: "a", name: "A", type: "transform", position: {x: 400, y: 0}, config: {template: "A {{ input }}"}},
          {id: "b", name: "B", type: "transform", position: {x: 400, y: 200}, config: {template: "B {{ input }}"}},
          {id: "join", name: "Join", type: "parallel_join", position: {x: 600, y: 0}, config: {forkId: "fork"}},
          {id: "end", name: "End", type: "end", position: {x: 800, y: 0}, config: {}},
        ],
        edges: [["start", "fork"], ["fork", "a"], ["fork", "b"], ["a", "join"], ["b", "join"], ["join", "end"]]
          .map(([source, target]) => ({id: source + "-" + target, source: source!, target: target!, branch: "default"})),
      };
      const key = String(author.createProcess({name: "Сводка", graph}, project).id);
      author.publishProcess(key, project);
      const runId = String(author.startProcess(key, {input: "example", version: 1}, project)!.runId);
      const listed = (operator.getOverview(project).runs as {id: string; process?: {result?: unknown}}[]).find(item => item.id === runId);
      assert.deepEqual(listed?.process?.result, {source: "instance"});
      const detailed = operator.getRun(runId, project)!.process as {result: {text: string}};
      assert.deepEqual(JSON.parse(detailed.result.text), [{branch: "fork-a", output: "A example"}, {branch: "fork-b", output: "B example"}]);
      assert.equal(operator.getRun(runId, "default"), null);
    } finally {
      await releaseResources(() => author.close(), () => operator.close(), () => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  it("shows a published form to another replica independently of the active draft", async () => {
    const id = randomUUID(), project = "picker-" + id.slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-form-"));
    const author = store("author-" + id, dir), operator = store("operator-" + id, dir);
    try {
      author.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const graph: ProcessGraph = {
        nodes: [
          { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {
            inputForm: { title: "Сводка", description: "", fields: [{id: "day", label: "День", type: "date", required: true}] },
          } },
          { id: "end", name: "End", type: "end", position: { x: 240, y: 0 }, config: {} },
        ],
        edges: [{ id: "edge", source: "start", target: "end", branch: "default" }],
      };
      const key = String(author.createProcess({name: "Отчёт", graph}, project).id);
      author.publishProcess(key, project);
      graph.nodes[0]!.config = {inputTemplate: "Дата"};
      author.updateProcess(key, {name: "Изменения", graph}, project);
      const current = () => operator.listProcesses(project).find(row => row.id === key)!;
      assert.deepEqual(current().publishedForm, {name: "Отчёт", title: "Сводка"});
      author.publishProcess(key, project);
      assert.equal(current().publishedForm, undefined);
      const run = operator.startProcess(key, {version: 1, input: '{"day":"2026-12-18"}'}, project)!;
      assert.equal(run.processVersion, 1);
      graph.nodes[0]!.config = {inputForm: {title: "Таблица", description: "", fields: [
        {id: "source", label: "Таблица", type: "file", format: "csv", required: true},
      ]}};
      graph.nodes.splice(1, 0, {id: "check", type: "transform", name: "Список", position: {x: 120, y: 0},
        config: {template: "{{ json.source }}"}});
      graph.edges[0]!.target = "check";
      graph.edges.push({id: "after", source: "check", target: "end", branch: "default"});
      author.updateProcess(key, {name: "Файлы", graph}, project);
      author.publishProcess(key, project);
      const source = 'name;count\r\n"Строка";2';
      const parsed = await prepareProcessFormFiles({files: [
        {fieldId: "source", name: "source.csv", contentBase64: Buffer.from(source).toString("base64")},
      ]}, graph.nodes[0]!.config.inputForm!);
      assert.throws(() => operator.startProcess(key, {input: JSON.stringify({source}), version: 3}, project), /отдельно/);
      const submitted = operator.startProcess(key, {...parsed.body, version: 3}, project, undefined, undefined, parsed.files)!;
      graph.nodes[1]!.name = "Проверка в версии 4";
      author.updateProcess(key, {name: "Изменённые файлы", graph}, project);
      author.publishProcess(key, project);
      const copy = author.replayProcessInstance(String(submitted.id), {mode: "safe"}, project)!;
      assert.equal(copy.processVersion, 3);
      const copiedInput = operator.getRun(String(copy.runId), project)!.input;
      assert.ok(typeof copiedInput === "string");
      assert.deepEqual(JSON.parse(copiedInput), {source});
      for (const runId of [submitted.runId, copy.runId]) {
        const stages = operator.getRun(String(runId), project)!.stages as {processNodeName?: string}[];
        assert.equal(stages[0]?.processNodeName, "Список");
      }
    } finally {
      await releaseResources(() => author.close(), () => operator.close(), () => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  it("serializes process draft saves and publications from two editors without overwriting the winning revision", async () => {
    const suffix = randomUUID().slice(0, 8), project = "draft-" + suffix, token = randomUUID();
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-draft-"));
    const first = store("draft-store-" + suffix, artifacts);
    const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    const requests: Promise<unknown>[] = [];
    try {
      await locker.connect();
      first.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      for (let i = 0; i < 2; i++) children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(
        `draft-${suffix}-${i}`, artifacts, { AGAT_ADMIN_TOKEN: token })));
      const waitFor = (count: number) => eventually(async () => {
        await locker.query("SELECT pg_stat_clear_snapshot()");
        // Only include sessions waiting directly or indirectly for this lock holder.
        // The system role cannot inspect the tenant sessions' SQL.
        const result = await locker.query(`WITH RECURSIVE waiting(pid) AS (
          SELECT pg_backend_pid()
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
          WHERE a.application_name LIKE $1
        ) SELECT pid FROM waiting WHERE pid <> pg_backend_pid()`, [`agat-draft-${suffix}-%-tenant`]);
        return result.rows.length === count;
      }, "Expected both editors to contend for the same process row");
      const graph = {
        nodes: [
          { id: "start", type: "start" as const, name: "Start", position: { x: 0, y: 0 }, config: {} },
          { id: "end", type: "end" as const, name: "End", position: { x: 420, y: 0 }, config: {} },
        ],
        edges: [{ id: "edge", source: "start", target: "end", branch: "default" as const }],
      };
      for (const [a, b] of [["save", "save"], ["save", "publish"], ["publish", "save"], ["publish", "publish"]] as const) {
        const name = "Draft " + a + " " + b + " " + suffix;
        const doc = first.createProcess({ name, graph }, project);
        const id = String(doc.id);
        const edit = (index: number, action: "save" | "publish") => {
          const expectedDraftRevision = doc.draftRevision;
          const url = `http://127.0.0.1:${children[index]!.port}/api/v1/processes/${id}`;
          const task = fetch(url + (action === "save" ? "" : "/publish"), {
            method: action === "save" ? "PATCH" : "POST",
            headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project },
            body: JSON.stringify(action === "save" ? { name: name + "-" + index, graph, expectedDraftRevision } : { expectedDraftRevision }),
            signal: AbortSignal.timeout(20_000),
          }).then(async response => ({ status: response.status, body: await response.json() as Record<string, unknown> }));
          requests.push(task.catch(() => {}));
          return task;
        };
        await locker.query("BEGIN");
        await locker.query("SELECT id FROM processes WHERE id = $1 FOR UPDATE", [id]);
        const winning = edit(0, a);
        await waitFor(1);
        const stale = edit(1, b);
        await waitFor(2);
        await locker.query("COMMIT");
        const [saved, rejected] = await Promise.all([winning, stale]);
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
        assert.equal(rejected.body.code, "PROCESS_DRAFT_CONFLICT");
        const current = first.getProcess(id, project)!;
        assert.notEqual(current.draftRevision, doc.draftRevision);
        assert.equal(current.draftRevision, saved.body.draftRevision);
        assert.equal(current.name, a === "save" ? name + "-0" : name);
        assert.equal(current.publishedVersion, a === "publish" ? 1 : 0);
        const events = first.listEvents(0, 100, project).filter(event => event.data?.processId === id && event.type !== "process.created");
        assert.deepEqual(events.map(event => event.type), [a === "save" ? "process.updated" : "process.published"]);
      }
    } finally {
      await releaseResources(
        () => locker.query("ROLLBACK").catch(() => {}), () => Promise.all(requests), () => locker.end(),
        ...children.map(child => () => child.stop()), () => first.close(), () => fs.rmSync(artifacts, { recursive: true, force: true }),
      );
    }
  });

  it("coordinates schedule writes across replicas and recovers orphaned claims", () => {
    const id = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-schedule-"));
    const a = store("schedule-a-" + id, dir), b = store("schedule-b-" + id, dir);
    const key = "schedule_write:" + createHash("sha256").update(id).digest("hex");
    try {
      runWithPostgresSystemScope(() => {
        const original = a.atomic(() => {
          a.db.exec("SET LOCAL DateStyle = 'SQL, DMY'");
          return a.claimScheduleWrite(id)!;
        });
        const row = a.db.prepare("SELECT updated_at FROM settings WHERE key = ?").get(key);
        assert.match(String(row?.updated_at), /^\d{4}-\d\d-\d\d /);
        assert.ok(original.current());
        assert.equal(b.claimScheduleWrite(id), null);
        const unrelated = b.claimScheduleWrite(randomUUID())!;
        assert.ok(unrelated.current());
        unrelated.release();
        // A crashed replica cannot release the row. Simulate expiry without sleeping.
        a.db.prepare("UPDATE settings SET updated_at = ? WHERE key = ?").run("2000-01-01 00:00:00", key);
        assert.equal(original.current(), false);
        const replacement = b.claimScheduleWrite(id)!;
        original.release();
        assert.ok(replacement.current());
        assert.equal(a.claimScheduleWrite(id), null);
        replacement.release();
        assert.equal(b.getSetting(key), null);
      });
    } finally {
      a.close(); b.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts another replica without rewriting already assigned built-in agents", async () => {
    const id = "bootstrap-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-bootstrap-"));
    const first = store(id + "-a", dir);
    const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
    let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
    try {
      await locker.connect();
      await locker.query("BEGIN");
      const read = "SELECT id, xmin::text AS version FROM agents WHERE is_builtin = 1 AND project_id = '__system__' ORDER BY id";
      const rows = await locker.query(read + " FOR NO KEY UPDATE");
      assert.ok(rows.rows.length > 0);
      child = await startCoordinatorProcess(coordinatorProcessEnvironment(id + "-b", dir, {
        AGAT_POSTGRES_STATEMENT_TIMEOUT_MS: "1000",
      }));
      assert.ok(child.port > 0);
      assert.deepEqual((await locker.query(read)).rows, rows.rows);
    } finally {
      await locker.end();
      await child?.stop();
      first.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("limits the connection directory to the active project on either replica", async () => {
    const suffix = randomUUID().slice(0, 8);
    const root = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-directory-"));
    const endpoint = "http://127.0.0.1:11434";
    const open = (side: string) => new AgatStore(":postgresql:", {
      ...storeOptions("directory-" + side + suffix, root), credentialsKey: randomUUID(),
      modelEndpoints:[endpoint,"https://peer.invalid/service"],
      modelA2APolicy: {allowLoopback:false,timeoutMs:1000,maxResponseBytes:200000},
    });
    const writer = open("a"), reader = open("b");
    const channels = {mcpEnabled:true, a2aEnabled:true, a2aOutboundEnabled:true};
    try {
      const project = "directory-" + suffix, other = "another-" + suffix;
      for (const id of [project, other]) writer.createProject({id, name:id, homeRegion:cellRegion,
        allowedRegions:[cellRegion], residencyDomain:cellResidencyDomain});
      const create = (id:string) => runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(id);
        const c = writer.modelConnections.create(id,{name:"Local",provider:"ollama",endpoint,model:"text"},"admin");
        const m = writer.createMcpServer({name:"Documents",namespace:"documents",endpoint:"https://tools.invalid"},id);
        const card = {name:"Author",description:"fixture",agentCardUrl:"https://peer.invalid/card",
          interfaceUrl:"https://peer.invalid/service",protocolVersion:"1.0",tenant:null,skillId:"draft",skillName:"Draft",
          inputModes:["text/plain"],outputModes:["text/plain"],capabilities:{streaming:false,pushNotifications:false},
          cardSha256:"a".repeat(64)};
        const a = writer.createA2ARemote({agentCardUrl:card.agentCardUrl,auth:{mode:"bearer",bearerToken:"fixture-token"}},card,id);
        return [c.id,String(a.id),String(m.id)];
      });
      const ids = create(project), foreign = create(other);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        const rows = connectionPage(reader,project,channels,{}).items;
        assert.deepEqual(rows.map(item=>item.id),ids);
        assert.deepEqual(rows,connectionPage(writer,project,channels,{}).items);
        assert.deepEqual(connectionPage(reader,other,channels,{}).items,[]);
        const agent = writer.createAgent({name:"Review",role:"Writer",systemPrompt:"Private input",
          model:"connection:"+ids[0]},project);
        const binding = writer.modelConnections.create(project, {name:"External",model:ids[1],provider:"a2a",
          endpoint:"https://peer.invalid/service",upstream:"a".repeat(64),priceMicros:4,budgetMicros:400},"admin");
        for (const item of rows) {
          const {kind,id} = item;
          const status = connectionStatus(reader,project,channels,{kind,id},null);
          assert.equal(status?.code,kind==="mcp" ? "catalog-pending" : "configured");
          const hidden = {kind,id:foreign[ids.indexOf(id)]!};
          assert.equal(connectionStatus(reader,project,channels,hidden,null),null);
          assert.equal(connectionStatus(reader,other,channels,hidden,null),null);
        }
        assert.equal(connectionStatus(reader,project,channels,{kind:"model",id:binding.id},null)?.code,"configured");
        const createdAt = new Date().toISOString(), modelCall = randomUUID(), toolCall = randomUUID();
        const runId = writer.createRun({name:"Test",input:"Fixture",agentIds:["collector"]},project).id;
        writer.db.prepare(`INSERT INTO model_calls(id, project_id, connection_id, revision, run_id, stage_id,
          context_sha256, status, charged_micros, details_json, created_at)
          VALUES (?, ?, ?, 1, ?, ?, 'private', 'settled', 1, '{}', ?)`)
          .run(modelCall,project,ids[0]!,runId,randomUUID(),createdAt);
        writer.db.prepare(`INSERT INTO mcp_tool_calls(id,project_id,run_id,stage_id,lease_id,node_id,client_call_id,
          server_id, server_name, tool_name, public_name, risk, policy, status, arguments_blob, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'node', 'client', ?, 'tools', 'fixture', 'fixture', 'low',
            'approval', 'completed', 'unreadable', ?, ?, ?)`)
          .run(toolCall,project,runId,randomUUID(),randomUUID(),ids[2]!,createdAt,createdAt,createdAt);
        const task = writer.recordA2AOutboundTask(writer.getA2ARemoteConnection(ids[1]!,project)!,
          {message:{messageId:randomUUID()}},{task:{status:{state:"TASK_STATE_COMPLETED"}}},
          {subject:"tester",display:"Tester"},false);
        for (const item of rows) {
          const query = {kind:item.kind,id:item.id,section:"assignments" as const};
          const assignments = connectionUsage(reader,project,query);
          assert.deepEqual(assignments, {items:item.kind==="model" ?
            [{kind:"agent",id:agent.id,name:agent.name}] : item.kind==="a2a" ?
            [{kind:"model",id:binding.id,name:binding.name,enabled:true,revision:1}] : [], next:null});
          for (const section of ["assignments","history","changes"] as const) {
            const remote = foreign[ids.indexOf(item.id)]!;
            assert.equal(connectionUsage(reader,other,{...query,id:remote,section}),null);
            assert.equal(connectionUsage(reader,project,{...query,id:remote,section}),null);
          }
          const history = {...query,section:"history" as const};
          const record = item.kind==="a2a" ? {kind:"a2a",id:task.id,createdAt:task.createdAt,status:"TASK_STATE_COMPLETED"}
            : item.kind==="model" ? {kind:"model",id:modelCall,createdAt,status:"settled",revision:1,runId}
            : {kind:"mcp",id:toolCall,createdAt,status:"completed",runId};
          assert.deepEqual(connectionUsage(reader,project,history), {items:[record],next:null});
          assert.deepEqual(connectionUsage(reader,project,{...history,after:String(record.id)}),{items:[],next:null});
        }
        writer.modelConnections.update(project,ids[0]!,{enabled:false,revision:1},"admin");
        const edited = connectionPage(reader,project,channels,{kind:"model"}).items.find(c=>c.id===ids[0])!;
        assert.ok(edited.kind==="model" && edited.revision===2 && !edited.enabled);
      });
      await runWithPostgresSystemScope(async () => {
        enterPostgresTenantScope(other);
        assert.deepEqual(connectionPage(reader,other,channels,{}).items.map(row=>row.id),foreign);
        assert.deepEqual(connectionPage(reader,project,channels,{}).items,[]);
        await checkConnectionHistory(writer,reader,other,foreign[0]!,foreign[1]!,foreign[2]!,async () => {
          const migration = new pg.Client({connectionString:migrationUrl,ssl:false});
          try {
            await migration.connect();
            await migration.query("ANALYZE model_calls, mcp_tool_calls, a2a_outbound_tasks, events");
          } finally { await migration.end(); }
        });
      });
    } finally {
      reader.close();
      writer.close();
      fs.rmSync(root, { recursive:true, force:true });
    }
  });

  it("retains nine table cells across PostgreSQL cursor pages and two replicas", async () => {
    const suffix = randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-table-recall-"));
    const a = store("cells-" + suffix + "-a", dir), b = store("cells-" + suffix + "-b", dir);
    try {
      for (const format of ["csv", "xlsx"] as const) {
        const project = "cells-" + format + "-" + suffix;
        a.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        await checkSelectedCells(a, b, format, project, { region: cellRegion, residencyDomain: cellResidencyDomain });
      }
    } finally {
      a.close();
      b.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps sequential and per-node admission atomic between embedding and stage leases across replicas", () => {
    const suffix = randomUUID().slice(0, 8), model = "admission-" + suffix;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-admission-lock-"));
    const first = store(model + "-a", dir), second = store(model + "-b", dir);
    const previous = first.getSetting("scheduler_mode") as "auto" | "parallel" | "sequential";
    const max = Number(first.getSetting("global_max_concurrency"));
    const nodes: string[] = [];
    try {
      const projects = ["a", "b", "c"].map(part => model + "-" + part);
      for (const id of projects) first.createProject({id, name: id, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const [a, b, c] = projects as [string, string, string];
      for (const name of ["first", "second"]) nodes.push(first.registerNode({enrollmentToken: "test", name: model + name,
        platform: "test", models: [model], embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain, maxConcurrency: 1}).id);
      const primary = nodes[0]!, peer = nodes[1]!;
      const source = (project: string) => String(first.createKnowledgeCollection({name: "Test", embeddingModel: model}, project).id);
      const firstId = source(a), secondId = source(b);
      const agent = first.createAgent({name: "Stage", role: "Test", systemPrompt: "Test", model}, c);
      const complete = (lease: NonNullable<ReturnType<AgatStore["leaseKnowledgeEmbedding"]>>) =>
        first.completeKnowledgeEmbedding(primary, lease.leaseId, lease.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
      for (const mode of ["sequential", "parallel", "auto"] as const) {
        first.updateScheduler(mode, 1);
        first.ingestKnowledgeDocument(firstId, {name: mode, content: "Source " + mode}, a);
        first.ingestKnowledgeDocument(secondId, {name: mode, content: "Source " + mode}, b);
        const run = first.createRun({name: mode, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false}, c);
        const contender = mode === "sequential" ? peer : primary;
        const lease = first.atomic(() => {
          const held = first.leaseKnowledgeEmbedding(primary);
          assert.ok(held);
          assert.equal(second.leaseKnowledgeEmbedding(contender), null, mode + " concurrent embedding");
          assert.equal(second.leaseNext(contender), null, mode + " concurrent stage");
          return held;
        });
        assert.equal(second.leaseKnowledgeEmbedding(contender), null);
        complete(lease);
        const stage = first.atomic(() => {
          const held = first.leaseNext(primary);
          assert.equal(held?.run.id, run.id);
          assert.equal(second.leaseKnowledgeEmbedding(contender), null, mode + " concurrent with a stage");
          return held!;
        });
        first.completeLease(primary, stage.leaseId, "done");
        const next = second.leaseKnowledgeEmbedding(primary);
        assert.ok(next);
        complete(next);
      }
    } finally {
      first.updateScheduler(previous, max);
      for (const id of nodes) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(id);
      first.close(); second.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("rechecks the project quota after a concurrent embedding commits during stage selection", async () => {
    const id = "stage-quota-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-stage-quota-"));
    const first = store(id + "-a", dir);
    const previous = first.getSetting("scheduler_mode") as "auto" | "parallel" | "sequential";
    const max = Number(first.getSetting("global_max_concurrency"));
    const nodes: string[] = [];
    let replica: Worker | undefined;
    try {
      first.updateScheduler("parallel", 2);
      first.createProject({id, name: id, maxRunningTasks: 1, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      for (const name of ["index", "stage"]) nodes.push(first.registerNode({enrollmentToken: "test", name: id + name,
        platform: "test", models: [name === "stage" ? id : id + "-index"], embeddingModels: name === "index" ? [id] : [],
        region: cellRegion, residencyDomain: cellResidencyDomain}).id);
      const collection = first.createKnowledgeCollection({name: "Sources", embeddingModel: id}, id);
      first.ingestKnowledgeDocument(String(collection.id), {name: "Source", content: "Quota test"}, id);
      const agent = first.createAgent({name: "Agent", role: "Test", systemPrompt: "Test", model: id}, id);
      const run = first.createRun({name: "Limited", input: "Test", agentIds: [String(agent.id)], approvalRequired: false}, id);
      const {index, selected} = first.atomic(() => {
        first.db.prepare("SELECT 1 FROM pg_advisory_xact_lock(hashtext('agat-test-stage-quota'))").get();
        replica = new Worker(new URL("./project-capacity-replica.mjs", import.meta.url), {
          workerData: {options: storeOptions(id + "-b", dir), nodeId: nodes[1]},
        });
        const selected = Promise.all([once(replica, "message"), once(replica, "exit")]);
        void selected.catch(() => {});
        const waiting = first.db.prepare(`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`);
        const deadline = Date.now() + 12_000;
        while (!waiting.get()) {
          assert.ok(Date.now() < deadline, "stage selection did not reach the snapshot barrier");
          first.db.prepare("SELECT 1 FROM pg_sleep(0.02)").get();
        }
        const index = first.leaseKnowledgeEmbedding(nodes[0]!);
        assert.ok(index);
        return {index, selected};
      });
      const [[competing], [exit]] = await selected;
      assert.equal(exit, 0);
      assert.equal(competing, null, "the only project slot is already occupied by the index");
      first.completeKnowledgeEmbedding(nodes[0]!, index.leaseId, index.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
      const retry = first.leaseNext(nodes[1]!);
      assert.equal(retry?.run.id, run.id);
      first.completeLease(nodes[1]!, retry!.leaseId, "done");
    } finally {
      await replica?.terminate();
      first.updateScheduler(previous, max);
      for (const node of nodes) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(node);
      first.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("skips an unavailable project once when a large embedding backlog precedes eligible work", async () => {
    const model = "busy-project-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-busy-project-"));
    const first = store(model + "-first", dir), second = store(model + "-second", dir);
    const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10000});
    const prepare = first.db.prepare.bind(first.db);
    let node: string | undefined;
    try {
      await locker.connect();
      const create = (id: string) => {
        second.createProject({id, name: id, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
        return String(second.createKnowledgeCollection({name: "Queue", embeddingModel: model}, id).id);
      };
      const held = create(model), open = create(model + "-open");
      second.atomic(() => {
        for (let i = 0; i < 120; i++) second.ingestKnowledgeDocument(held, {name: "Job " + i, content: "Queue " + i}, model);
        second.db.prepare("UPDATE knowledge_embedding_jobs SET created_at = ? WHERE collection_id = ?")
          .run("2026-01-01T00:00:00.000Z", held);
      });
      const eligible = second.ingestKnowledgeDocument(open, {name: "Other", content: "Now"}, model + "-open");
      node = first.registerNode({enrollmentToken: "test", name: model, platform: "test", models: [model],
        embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain}).id;
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [model]);
      let locks = 0, rollouts = 0;
      first.db.prepare = sql => {
        if (/FROM projects WHERE id = . FOR UPDATE SKIP LOCKED/.test(sql)) locks++;
        if (/FROM worker_rollouts wr/.test(sql)) rollouts++;
        return prepare(sql);
      };
      const lease = first.leaseKnowledgeEmbedding(node);
      first.db.prepare = prepare;
      assert.equal(lease?.document.id, eligible.id);
      assert.equal(locks, 2);
      assert.ok(rollouts <= 3);
      second.completeKnowledgeEmbedding(node, lease!.leaseId, lease!.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
    } finally {
      first.db.prepare = prepare;
      await locker.end();
      if (node) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(node);
      first.close(); second.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("rejects stale report queues after indexing retries run out on another replica", async () => {
    const suffix = randomUUID().slice(0, 8), project = "index-failure-" + suffix;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-report-index-"));
    const first = store("index-failure-a-" + suffix, artifacts), second = store("index-failure-b-" + suffix, artifacts);
    const token = randomUUID(), model = "index-model-" + suffix;
    const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
    let pending: Promise<Response> | undefined;
    let workerId: string | undefined, child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
    try {
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const collection = String(first.createKnowledgeCollection({name: "Fixture", embeddingModel: model}, project).id);
      const doc = first.ingestKnowledgeDocument(collection, {name: "Private label", content: "Document for a report"}, project);
      const worker = first.registerNode({enrollmentToken: "test", name: model, platform: "test", models: [model],
        embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      const manifest = getInternalReportPack(4);
      const options = {model, version: 4, manifestSha256: manifest.manifestSha256, knowledgeCollectionIds: [collection]};
      const installation = first.installProcessPack(manifest.id, options, project).installation!;
      child = await startCoordinatorProcess(coordinatorProcessEnvironment("failed-index-" + suffix, artifacts, {AGAT_ADMIN_TOKEN: token}));
      const base = "http://127.0.0.1:" + child.port + "/api/v1";
      const post = (path: string, data: unknown) => fetch(base + path, {method: "POST", body: JSON.stringify(data),
        headers: {"content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project},
        signal: AbortSignal.timeout(15000)});
      const check = async () => {
        const res = await post("/process-packs/internal-report/preflight", options);
        assert.equal(res.status, 200);
        return (await res.json() as ProcessPackPreview).preflight;
      };
      const documents = async (id: string, view: "all" | "attention", cursor?: string) => {
        const res = await fetch(base + "/knowledge/collections/" + id + "/documents?view=" + view + (cursor ? "&cursor=" + cursor : ""), {
          headers: {"x-agat-admin-token": token, "x-agat-project-id": project}, signal: AbortSignal.timeout(15_000)});
        assert.equal(res.status, 200);
        const page = await res.json() as {documents: Array<{id: string; status: string}>; nextCursor: string | null};
        assert.doesNotMatch(JSON.stringify(page), /Document for a report|"content":|originalBase64/);
        return page;
      };
      const path = "/processes/" + installation.processId;
      const task = {requestId: randomUUID(), manifestSha256: manifest.manifestSha256, input: manifest.sample.input, startMode: "queue"};
      const start = {input: task.input, startMode: "queue", version: installation.processVersion, knowledgeCollectionIds: [collection]};
      assert.equal((await check()).queueable, true);
      await locker.connect();
      for (const [table, id] of [["knowledge_collections", collection], ["knowledge_documents", doc.id]] as const) {
        await locker.query("BEGIN");
        await locker.query(`SELECT id FROM ${table} WHERE id = $1 FOR NO KEY UPDATE`, [id]);
        assert.equal((await check()).queueable, true);
        const conflict = await post(path + "/report-tasks", task);
        assert.equal(conflict.status, 409);
        const snapshot = (await conflict.json() as {preflight: ProcessPackPreview["preflight"]}).preflight;
        assert.ok(snapshot.blockers.some(blocker => blocker.code === "knowledge_busy"));
        assert.equal(snapshot.queueable, false);
        await locker.query("COMMIT");
      }
      const original = await post(path + "/start", start);
      assert.equal(original.status, 201);
      const instance = await original.json() as {id: string, runId: string};
      const replay = (mode: "safe" | "live") => post("/process-instances/" + instance.id + "/replay", {mode});
      const max = Number(first.db.prepare("SELECT max_failures FROM knowledge_embedding_jobs WHERE document_id = ?").get(String(doc.id))!.max_failures);
      assert.ok(max > 1 && max <= 10);
      for (let attempt = 1; attempt <= max; attempt++) {
        const lease = second.leaseKnowledgeEmbedding(worker.id)!;
        assert.equal(lease.document.id, doc.id);
        if (attempt === max) {
          // Pause the writer at the project lock, after a stale preview could have
          // seen the still-retryable document. A second replica exhausts retries.
          await locker.query("BEGIN");
          await locker.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [project]);
          pending = post(path + "/start", start);
          void pending.catch(() => {});
          await eventually(async () => {
            await locker.query("SELECT pg_stat_clear_snapshot()");
            const result = await locker.query("SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
              ["agat-failed-index-" + suffix + "-tenant"]);
            return result.rows.length === 1;
          }, "Expected the process start to wait for the project lock");
        }
        const {retrying} = second.failKnowledgeEmbedding(worker.id, lease.leaseId, "Private error");
        if (!retrying) break;
        assert.equal((await check()).queueable, true);
      }
      await locker.query("COMMIT");
      assert.ok(pending);
      const raced = await pending;
      assert.equal(raced.status, 409);
      assert.equal((await raced.json() as {preflight: ProcessPackPreview["preflight"]}).preflight.queueable, false);
      const state = await check();
      assert.equal(state.queueable, false);
      assert.ok(state.blockers.some(issue => issue.code === "knowledge_index_failed:" + collection && issue.blocks === "queue"));
      assert.doesNotMatch(JSON.stringify(state.blockers), /Private/);
      const failed = await documents(collection, "attention");
      assert.deepEqual(failed.documents.map(row => [row.id, row.status]), [[doc.id, "failed"]]);
      assert.equal(failed.nextCursor, null);
      for (const response of [await post(path + "/report-tasks", task), await post(path + "/start", start)]) {
        assert.equal(response.status, 409);
        const result = await response.json() as {preflight: ProcessPackPreview["preflight"]};
        assert.equal(result.preflight.queueable, false);
      }
      const receipts = () => first.db.prepare("SELECT run_id FROM report_pilot_runs WHERE project_id = ?").all(project);
      assert.equal(receipts().length, 0);
      assert.ok(first.cancelRun(instance.runId, project));
      for (const mode of ["safe", "live"] as const) {
        const attempt = await replay(mode);
        const body = await attempt.json() as {preflight: ProcessPackPreview["preflight"]};
        assert.equal(attempt.status, 409, JSON.stringify(body));
        assert.ok(body.preflight.blockers.some(b => b.code === "knowledge_index_failed:" + collection));
      }
      assert.deepEqual(first.db.prepare("SELECT id FROM runs WHERE project_id = ?").all(project).map(r => r.id), [instance.runId]);
      await first.reindexKnowledgeDocument(String(doc.id), project);
      assert.deepEqual((await documents(collection, "attention")).documents, []);
      assert.equal((await check()).queueable, true);
      const lease = second.leaseKnowledgeEmbedding(worker.id)!;
      second.completeKnowledgeEmbedding(worker.id, lease.leaseId, lease.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
      assert.ok(!(await check()).blockers.some(item => item.code === "knowledge_index_failed:" + collection));
      const launched = await post(path + "/report-tasks", task);
      assert.equal(launched.status, 201, await launched.text());
      assert.equal(receipts().length, 1);
      first.cancelRun(String(receipts()[0]!.run_id), project);
      for (const mode of ["safe", "live"] as const) {
        const attempt = await replay(mode);
        const body = await attempt.json() as {runId: string};
        assert.equal(attempt.status, 201, JSON.stringify(body));
        assert.ok(first.cancelRun(body.runId, project));
      }
      const archive = String(first.createKnowledgeCollection({name: "Archive", embeddingModel: model + "-archive"}, project).id);
      second.atomic(() => {
        for (let i = 0; i < 51; i++) second.ingestKnowledgeDocument(archive, {name: "Entry " + i, content: "Metadata only " + i}, project);
      });
      const page = await documents(archive, "all");
      assert.equal(page.documents.length, 50);
      assert.ok(page.nextCursor);
      const last = await documents(archive, "all", page.nextCursor);
      assert.equal(last.nextCursor, null);
      assert.equal(new Set([...page.documents, ...last.documents].map(d => d.id)).size, 51);

      const protectedId = String(first.createKnowledgeCollection({name: "Internal", embeddingModel: model}, project).id);
      first.protectKnowledgeCollection(protectedId, project, "fixture");
      second.atomic(() => {
        for (let i = 0; i < 101; i++) second.ingestKnowledgeDocument(protectedId, {name: "Protected " + i, content: "Source " + i}, project);
        second.db.prepare("UPDATE knowledge_embedding_jobs SET created_at = ? WHERE collection_id = ?")
          .run("2026-01-01T00:00:00.000Z", protectedId);
      });
      const held = first.ingestKnowledgeDocument(collection, {name: "Locked", content: "First"}, project);
      first.db.prepare("UPDATE knowledge_embedding_jobs SET created_at = ? WHERE document_id = ?")
        .run("2026-01-02T00:00:00.000Z", String(held.id));
      const eligible = first.ingestKnowledgeDocument(collection, {name: "Unlocked", content: "Second"}, project);
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM knowledge_embedding_jobs WHERE document_id = $1 FOR UPDATE", [held.id]);
      const picked = second.leaseKnowledgeEmbedding(worker.id)!;
      assert.equal(picked.document.id, eligible.id);
      await locker.query("COMMIT");
      first.completeKnowledgeEmbedding(worker.id, picked.leaseId, picked.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
      const earlier = first.leaseKnowledgeEmbedding(worker.id)!;
      assert.equal(earlier.document.id, held.id);
      second.completeKnowledgeEmbedding(worker.id, earlier.leaseId, earlier.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
      assert.equal(second.leaseKnowledgeEmbedding(worker.id), null);
      assert.equal(Number(first.db.prepare("SELECT COUNT(*) AS n FROM knowledge_embedding_jobs WHERE collection_id = ? AND status = 'pending'").get(protectedId)!.n), 101);
    } finally {
      try {
        // Disconnect first, including if setup failed before connect(). This
        // releases the project lock before the HTTP request is drained.
        await locker.end();
        await pending?.catch(() => {});
        await child?.stop();
      } finally {
        if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
        first.close(); second.close(); fs.rmSync(artifacts, {recursive: true, force: true});
      }
    }
  });

  it("shows the report example only while the exact fixture is the sole indexed source across replicas", async () => {
    const suffix = randomUUID().slice(0, 8), project = "example-" + suffix;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-example-"));
    const first = store("example-a-" + suffix, artifacts), second = store("example-b-" + suffix, artifacts);
    let workerId: string | undefined;
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const manifest = getInternalReportPack(4), model = "example-" + suffix;
      const id = String(first.createKnowledgeCollection({ name: model, embeddingModel: model }, project).id);
      const worker = first.registerNode({ enrollmentToken: "test", name: model, platform: "test", models: [model],
        embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain });
      workerId = worker.id;
      const options = {model, version: 4, manifestSha256: manifest.manifestSha256, knowledgeCollectionIds: [id]};
      const preview = () => first.preflightProcessPack(manifest.id, options, project);
      const installed = first.installProcessPack(manifest.id, options, project);
      assert.equal(installed.example, undefined);
      const source = fs.readFileSync(new URL("../../../docs/examples/report-pilot-2026-12-13/departments.csv", import.meta.url));
      await second.uploadKnowledgeDocument(id, {name: "trial.csv", mediaType: "text/csv", contentBase64: source.toString("base64")}, project);
      assert.equal(preview().example, undefined);
      const job = first.leaseKnowledgeEmbedding(worker.id)!;
      first.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
      assert.equal(second.preflightProcessPack(manifest.id, options, project).example, "requests-csv.v1");
      const actor: AuthContext & {projectId: string} = {subject: "test", username: "test", email: null, roles: new Set(["operator"]),
        local: true, principalKind: "user", projectIds: new Set([project]), projectId: project};
      const start = () => startReportTask(first, installed.installation!.processId, actor, {requestId: randomUUID(),
        manifestSha256: manifest.manifestSha256, expectedExample: "requests-csv.v1", input: manifest.sample.input, startMode: "queue"},
        {runtime: {mode: "database", connected: true}, mcpEnabled: false});
      // The upload already holds the collection lock and may next need the project row.
      const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
      try {
        await locker.connect();
        await locker.query("BEGIN");
        const locked = await locker.query("SELECT id FROM knowledge_collections WHERE id = $1 FOR NO KEY UPDATE", [id]);
        assert.equal(locked.rowCount, 1);
        assert.throws(start, {code: "report_example_changed", status: 409});
      } finally {
        await locker.end();
      }
      // Block a real second replica at the same lock acquired by a guarded
      // start. Both delete paths must check active runs only after that lock.
      const receipt = start();
      assert.equal(receipt.created, true);
      const instance = "example-delete-" + suffix, token = randomUUID();
      const child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, artifacts, {
        AGAT_ADMIN_TOKEN: token, AGAT_REPORT_PILOT_KEY: randomUUID(), AGAT_REPORT_USAGE_SAMPLE: "test",
      }));
      const hold = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
      try {
        await hold.connect();
        for (const target of ["documents/" + job.document.id, "collections/" + id]) {
          await hold.query("BEGIN");
          await hold.query("SELECT id FROM knowledge_collections WHERE id = $1 FOR SHARE", [id]);
          const removing = fetch("http://127.0.0.1:" + child.port + "/api/v1/knowledge/" + target, {
            method: "DELETE", headers: {"x-agat-admin-token": token, "x-agat-project-id": project}, signal: AbortSignal.timeout(15_000)
          }).then(async response => ({status: response.status, body: await response.text()})).catch(() => null);
          try {
            await eventually(async () => {
              await hold.query("SELECT pg_stat_clear_snapshot()");
              // HTTP writes use the restricted tenant connection. The test's
              // system connection can identify its blocker without reading SQL.
              const rows = await hold.query(`SELECT pid FROM pg_stat_activity
                WHERE application_name = $1 AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
                ["agat-" + instance + "-tenant"]);
              return rows.rows.length === 1;
            }, "Deletion did not wait at the collection lock");
          } finally { await hold.query("ROLLBACK"); }
          const result = await removing;
          assert.equal(result?.status, 400);
          assert.match(result!.body, /активный запуск/);
          assert.equal(preview().example, "requests-csv.v1");
        }
        // An observation started while the worker was available. A later fill
        // must attach each distinct readiness check to the original task.
        const requestId = randomUUID();
        const post = (action: string, data: unknown) => fetch("http://127.0.0.1:" + child.port + "/api/v1/process-packs/internal-report/" + action, {
          method: "POST", headers: {"content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project},
          body: JSON.stringify(data), signal: AbortSignal.timeout(15_000),
        });
        assert.deepEqual(await (await post("usage/start", {requestId, entryPoint: "process", manifestSha256: manifest.manifestSha256})).json(), {recorded: true});
        second.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker.id);
        const facts = () => first.db.prepare("SELECT event_json FROM product_usage_events WHERE project_id = ?").all(project)
          .map(row => JSON.parse(String(row.event_json)));
        const check = async (usageRequestId?: string) => {
          const reply = await post("preflight", {...options, usageRequestId});
          assert.equal(reply.status, 200);
          const value = await reply.json() as ProcessPackPreview;
          assert.equal(value.example, "requests-csv.v1");
          assert.equal(value.preflight.runnableNow, false);
          // Other fixtures may leave a compatible runtime without this unique model.
          assert.ok(value.preflight.blockers.some(blocker => blocker.category === "runtime" || blocker.category === "model"));
          return [...new Set(value.preflight.blockers.map(blocker => blocker.category))].sort();
        };
        await check();
        assert.deepEqual(facts().map(row => row.name), ["scenario_started"]);
        const categories = await check(requestId);
        await check(requestId);
        const events = facts();
        assert.deepEqual(events.map(row => row.name).sort(), ["readiness_blocked", "readiness_blocked", "scenario_started"]);
        assert.equal(new Set(events.map(row => row.taskId)).size, 1);
        assert.equal(new Set(events.map(row => row.eventId)).size, 3);
        for (const event of events.filter(row => row.name === "readiness_blocked")) assert.deepEqual(event.data, {categories});
        // A peer may deactivate the installation after the client attached
        // its old observation ID. History-only checks cannot extend the pilot.
        const old = getInternalReportPack(1);
        second.installProcessPack(old.id, {version: 1, manifestSha256: old.manifestSha256, model: old.defaults.model}, project);
        second.activateProcessPack(old.id, {version: 1, manifestSha256: old.manifestSha256,
          expectedActiveManifestSha256: manifest.manifestSha256}, project);
        await check(requestId);
        assert.equal(facts().length, events.length);
        second.activateProcessPack(manifest.id, {version: 4, manifestSha256: manifest.manifestSha256,
          expectedActiveManifestSha256: old.manifestSha256}, project);
      } finally {
        try { await hold.end(); } finally { await child.stop(); }
      }
      second.ingestKnowledgeDocument(id, {name: "other.txt", content: "Another source"}, project);
      assert.equal(preview().example, undefined);
      assert.throws(start, {code: "report_example_changed"});
      assert.deepEqual(first.db.prepare("SELECT run_id FROM report_pilot_runs WHERE project_id = ?").all(project).map(row => row.run_id),
        [receipt.runId]);
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      second.close(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("rechecks an unreturned table on a second replica before rendering the approved report", async () => {
    const suffix = randomUUID().slice(0, 8), project = "tables-" + suffix;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-table-"));
    const first = store("tables-a-" + suffix, artifacts), second = store("tables-b-" + suffix, artifacts);
    let workerId: string | undefined;
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const pack = getInternalReportPack(4), model = "table-" + suffix;
      const collection = String(first.createKnowledgeCollection({ name: model, embeddingModel: model }, project).id);
      const worker = first.registerNode({ enrollmentToken: "test", name: model, platform: "test", models: [model],
        embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain });
      workerId = worker.id;
      const index = async (name: string, text: string, embedding: number[]) => {
        const file = await second.uploadKnowledgeDocument(collection, { name, mediaType: "text/csv",
          contentBase64: Buffer.from("Отдел,Месяц,Заявки\n" + text).toString("base64") }, project);
        const job = first.leaseKnowledgeEmbedding(worker.id)!;
        assert.ok("id" in file && file.id === job.document.id);
        first.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding })));
      };
      await index("base.csv", "Бухгалтерия,Январь,8\nБухгалтерия,Февраль,10\n", [1, 0]);
      const installed = first.installProcessPack(pack.id, { model, version: 4, manifestSha256: pack.manifestSha256,
        knowledgeCollectionIds: [collection] }, project).installation!;
      const start = () => {
        const instance = first.startProcess(installed.processId, { input: pack.sample.input, startMode: "queue" }, project)!;
        const lease = first.leaseNext(worker.id)!;
        assert.equal(lease.run.id, instance.runId);
        const { hits } = first.searchKnowledge(worker.id, lease.leaseId, {
          queries: [{ embeddingModel: model, collectionIds: [collection], vector: [1, 0], topK: 1 }],
        });
        assert.deepEqual(hits.map(s => s.provenance.documentName), ["base.csv"]);
        const sourceRefs = [hits[0]!.marker];
        second.completeLease(worker.id, lease.leaseId, JSON.stringify({ schemaVersion: "business-report.v1", status: "ready",
          summary: "Рост на 25 %", claims: [{ id: "volume", text: "8 → 10", sourceRefs }],
          calculations: [{ id: "growth", operation: "percent_change", operands: [8, 10], result: 25, sourceRefs }],
          limitations: ["Unknown cause"], artifactRefs: [] }));
        return String(instance.runId);
      };
      const accepted = start();
      const selected = first.db.prepare("SELECT id FROM stages WHERE run_id = ? AND status = 'waiting_approval'").get(accepted)!;
      first.decideApproval(String(selected.id), true, project);
      const artifact = first.listRunArtifacts(accepted).find(a => a.name === "internal-report.md")!;
      const decision = first.recordBusinessReportDecision(String(artifact.id), { requestId: randomUUID(),
        expectedSha256: artifact.sha256, expectedRevision: 0, decision: "accepted" }, project)!;
      const basis = { artifactId: artifact.id, decisionId: decision.decision.id, expectedRevision: 1,
        expectedSha256: artifact.sha256, claimId: "volume", ttlSeconds: 86400 };
      assert.equal(first.previewReportFacts({ artifactId: artifact.id, decisionId: decision.decision.id,
        expectedRevision: 1, expectedSha256: artifact.sha256 }, project).claims.length, 1);
      // An upload locks the collection before the project FK check on knowledge_embedding_jobs.
      // Pause the fact save between its project and collection locks to exercise the inverse order.
      const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
      const application = "table-memory-" + suffix;
      try {
        await locker.connect();
        for (const documentLock of [false, true]) {
          await locker.query("BEGIN");
          await locker.query(documentLock
              ? "SELECT id FROM knowledge_documents WHERE collection_id=$1 FOR UPDATE"
              : "SELECT id FROM knowledge_collections WHERE id=$1 FOR NO KEY UPDATE", [collection]);
          const replica = new Worker(new URL("./report-fact-replica.mjs", import.meta.url), {
            execArgv: [], workerData: { basis, project, options: storeOptions(application, artifacts) },
          });
          const saved = Promise.all([once(replica, "message"), once(replica, "exit")]);
          const checkLock = async () => {
            try {
              await eventually(async () => {
                await locker.query("SELECT pg_stat_clear_snapshot()");
                const activity = await locker.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
                  [application + "-system"]);
                const pattern = documentLock ? /knowledge_documents[\s\S]*FOR SHARE OF d/i : /knowledge_collections[\s\S]*FOR SHARE/i;
                return activity.rows.some(row => pattern.test(row.query));
              }, "saving the fact did not reach the " + (documentLock ? "document" : "collection") + " lock");
              const result = await locker.query("SELECT id FROM projects WHERE id=$1 FOR KEY SHARE NOWAIT", [project]);
              assert.equal(result.rowCount, 1);
            } finally {
              await locker.query("ROLLBACK");
            }
          };
          const [check, save] = await Promise.allSettled([checkLock(), saved]);
          if (save.status === "rejected") throw save.reason;
          if (check.status === "rejected") throw check.reason;
          assert.equal(save.value[0][0].created, !documentLock);
          assert.equal(save.value[1][0], 0);
        }
        assert.equal(second.saveReportFact(basis, project, "second").created, false);
      } finally {
        await locker.end();
      }
      const runId = start();
      const approval = first.db.prepare("SELECT id FROM stages WHERE run_id = ? AND status = 'waiting_approval'").get(runId)!;
      assert.ok(approval);
      await index("conflict.csv", "Бухгалтерия,Февраль,999\n", [0, 1]);
      first.decideApproval(String(approval.id), true, project);
      assert.equal(second.getRun(runId, project)?.status, "failed");
      assert.deepEqual(second.listRunArtifacts(runId), []);
      const next = start();
      assert.equal(first.getRun(next, project)?.status, "failed");
      const receipt = first.listEvents(0, 1000, project).find(e => e.runId === next && e.type === "business.output.validated");
      assert.deepEqual(receipt?.data?.codes, ["table_evidence_ambiguous"]);
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      second.close(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("keeps a 5 MiB upload readable, downloadable and reindexable over a 1 MiB PostgreSQL bridge", async () => {
    const project = "document-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-document-size-"));
    const options = storeOptions(project, dir);
    const db = new AgatStore(":postgresql:", {...options, postgres: {...options.postgres!, responseBytes: 1_048_576}});
    try {
      db.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const collection = String(db.createKnowledgeCollection({name: "Sources", embeddingModel: project}, project).id);
      const parts = unzipSync(docxFile());
      const empty = zipSync(parts, {level: 0});
      // Whitespace after the root XML element is legal and adds no extracted text.
      const padding = Buffer.alloc(KNOWLEDGE_MAX_FILE_BYTES - empty.length, 32);
      const bytes = Buffer.from(zipSync({...parts, "word/document.xml":
        Buffer.concat([parts["word/document.xml"]!, padding])}, {level: 0}));
      assert.equal(bytes.length, KNOWLEDGE_MAX_FILE_BYTES);
      const input = {name: "size.docx", mediaType: KNOWLEDGE_DOCX_MEDIA_TYPE, contentBase64: bytes.toString("base64")};
      const uploaded = await db.uploadKnowledgeDocument(collection, input, project);
      assert.ok("id" in uploaded);
      const id = String(uploaded.id);
      assert.equal(uploaded.originalSha256, createHash("sha256").update(bytes).digest("hex"));
      assert.deepEqual(uploaded.upload, {disposition: "created", requestedName: input.name});
      assert.deepEqual((await db.uploadKnowledgeDocument(collection, input, project)).upload,
        {disposition: "existing", requestedName: input.name});
      const current = db.getKnowledgeDocument(id, project)!;
      assert.match(String(current.content), /Проверенный факт/);
      const writer = store(project + "-other", dir);
      const prepare = db.db.prepare.bind(db.db);
      let lockChecked = false;
      try {
        const tryWrite = () => writer.db.prepare("SELECT id FROM knowledge_documents WHERE id = ? FOR UPDATE NOWAIT").get(id);
        db.db.prepare = sql => {
          if (sql.includes("substr(original_base64")) {
            assert.throws(tryWrite, (error: unknown) => (error as {code?: string}).code === "55P03");
            lockChecked = true;
          }
          return prepare(sql);
        };
        assert.deepEqual(db.getKnowledgeDocumentFile(id, project)?.bytes, bytes);
        assert.ok(lockChecked);
        assert.equal(tryWrite()?.id, id, "read lock must end before background parsing or response delivery");
      } finally {
        db.db.prepare = prepare;
        writer.close();
      }
      assert.equal(db.getKnowledgeDocument(id, "default"), null);
      assert.equal(db.getKnowledgeDocumentFile(id, "default"), null);
      const reindexed = await db.reindexKnowledgeDocument(id, project);
      assert.equal(reindexed?.id, id);
      assert.equal(reindexed?.contentSha256, current.contentSha256);
      assert.deepEqual(db.getKnowledgeDocumentFile(id, project)?.bytes, bytes);
      await assert.rejects(db.uploadKnowledgeDocument(collection,
        {...input, contentBase64: Buffer.concat([bytes, Buffer.from(" ")]).toString("base64")}, project), /5 МиБ/);
      const count = db.db.prepare("SELECT COUNT(*) AS total FROM knowledge_documents WHERE collection_id = ?").get(collection);
      assert.equal(Number(count?.total), 1);
    } finally {
      db.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("pages the full Unicode text and its chunks at the two-million-character limit on PostgreSQL", async () => {
    const project = "page-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-document-text-"));
    const options = storeOptions(project, dir);
    const db = new AgatStore(":postgresql:", {...options, postgres: {...options.postgres!, responseBytes: 1_048_576}});
    try {
      db.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const collection = String(db.createKnowledgeCollection({name: "Text", embeddingModel: project,
        chunkSize: 4000, chunkOverlap: 0}, project).id);
      const content = Array.from({length: 500}, (_, index) =>
        String(index).padStart(4, "0") + '🧭Я"'.repeat(999)).join("");
      assert.equal(content.length, 2_000_000);
      const saved = db.ingestKnowledgeDocument(collection, {name: "Full", content}, project);
      const id = String(saved.id);
      const digest = createHash("sha256").update(content).digest("hex");
      const check = () => {
        const loaded = db.getKnowledgeDocument(id, project)!;
        assert.equal(loaded.contentSha256, digest);
        assert.ok(loaded.content === content);
        const chunks = loaded.chunks as Array<{ordinal: number; charStart: number; charEnd: number; content: string}>;
        assert.ok(chunks.length > 32);
        assert.ok(chunks.map(chunk => chunk.content).join("") === content);
        assert.ok(chunks.every((c, index) => c.ordinal === index && c.content === content.slice(c.charStart, c.charEnd)));
        assert.equal(db.getKnowledgeDocumentFile(id, project), null);
      };
      check();
      assert.equal((await db.reindexKnowledgeDocument(id, project))?.contentSha256, digest);
      check();
      assert.throws(() => db.ingestKnowledgeDocument(collection, {name: "Over", content: content + "x"}, project), /2000000|2 000 000/);
    } finally {
      db.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("exports one project snapshot across bounded pages while another replica writes", async () => {
    const project = "export-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-export-"));
    const options = storeOptions(project, dir);
    const db = new AgatStore(":postgresql:", {...options, postgres: {...options.postgres!, responseBytes: 1_048_576}});
    const writer = store(project + "-writer", dir);
    const prepare = db.db.prepare.bind(db.db);
    let workerId: string | undefined;
    try {
      db.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const collection = String(db.createKnowledgeCollection({name: "Sources", embeddingModel: project,
        chunkSize: 4000, chunkOverlap: 0}, project).id);
      const content = "Этап🧭".repeat(120_000);
      const saved = db.ingestKnowledgeDocument(collection, {name: "Original", content}, project);
      const file = docxFile().toString("base64");
      await db.uploadKnowledgeDocument(collection, {name: "Source.docx", mediaType: KNOWLEDGE_DOCX_MEDIA_TYPE, contentBase64: file}, project);
      const text = "Память".repeat(3200);
      for (let i = 0; i < 30; i++) db.saveMemory({kind: "episodic", content: text + i}, project);
      const agent = db.createAgent({name: "Export", role: "Reader", systemPrompt: "Read", model: project}, project);
      const worker = db.registerNode({name: project, platform: "test", models: [project], enrollmentToken: "test",
        region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      const run = db.createRun({name: project, input: "Read", agentIds: [String(agent.id)], approvalRequired: false}, project);
      const stage = db.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(run.id)!;
      // Only the history IDs are needed. Leave no runnable work for other replicas.
      assert.ok(db.cancelRun(run.id, project));
      // Tied timestamps exercise deterministic paging and the 1,000-record cap.
      const hits = Array.from({length: 20}, (_, n) => ({marker: "K" + (n + 1), content: "Я".repeat(3600)}));
      db.db.prepare(`INSERT INTO knowledge_retrievals(id, project_id, run_id, stage_id, node_id, query_sha256,
        queries_json, hits_json, created_at)
        SELECT ? || lpad(n::text, 4, '0'), ?, ?, ?, ?, ?, '[{"stageAttempt":1}]',
          CASE WHEN n > 990 THEN ? ELSE '[]' END, ? FROM generate_series(1, 1002) n`).run(
        project, project, run.id, String(stage.id), worker.id, "a".repeat(64), JSON.stringify(hits), new Date().toISOString());
      let changed = false;
      db.db.prepare = sql => {
        if (!changed && sql.includes("FROM knowledge_chunks")) {
          changed = true;
          assert.equal(writer.db.prepare(`UPDATE knowledge_chunks SET embedding_model = ?, embedding_json = '[1,0]',
            embedding_dimensions = 2, embedded_at = ? WHERE document_id = ? AND ordinal = 0`)
            .run(project, new Date().toISOString(), String(saved.id)).changes, 1);
          writer.ingestKnowledgeDocument(collection, {name: "Later", content: "Another revision"}, project);
          writer.saveMemory({kind: "episodic", content: "After the snapshot"}, project);
        }
        return prepare(sql);
      };
      const read = () => db.exportKnowledge(project) as {
        schemaVersion: number;
        collections: Array<{documents: Array<{id: string; content: string; originalBase64: string | null;
          chunks: Array<{content: string; embeddingModel: string | null; embeddedAt: string | null}>}>}>;
        memory: Array<{content: string}>;
        retrievals: Array<{id: string; hits: Array<{marker: string; content: string}>; queries: unknown[]}>;
      };
      const first = read();
      db.db.prepare = prepare;
      assert.ok(changed);
      assert.equal(first.schemaVersion, 1);
      assert.equal(first.collections.length, 1);
      const docs = first.collections[0]!.documents;
      assert.equal(docs.length, 2);
      const original = docs.find(row => row.id === saved.id)!;
      assert.equal(original.chunks[0]?.embeddingModel, null);
      assert.equal(original.chunks[0]?.embeddedAt, null);
      assert.ok(original.content === content);
      assert.ok(original.chunks.map(c => c.content).join("") === content);
      assert.ok(docs.some(row => row.originalBase64 === file));
      assert.equal(first.memory.length, 30);
      assert.ok(first.memory.every(row => row.content.startsWith(text)));
      assert.equal(first.retrievals.length, 1000);
      assert.ok(first.retrievals.every((row, index) => row.id === project + String(1002 - index).padStart(4, "0")));
      assert.equal(first.retrievals.filter(row => row.hits.length === 20).length, 12);
      assert.deepEqual(first.retrievals[0]?.queries, [{stageAttempt: 1}]);
      assert.ok(JSON.stringify(first.retrievals[0]?.hits) === JSON.stringify(hits));
      const next = read();
      assert.equal(next.collections[0]?.documents.length, 3);
      const updated = next.collections[0]?.documents.find(row => row.id === saved.id)?.chunks[0];
      assert.equal(updated?.embeddingModel, project);
      assert.ok(updated?.embeddedAt);
      assert.equal(next.memory.length, 31);
      assert.ok(next.memory.some(row => row.content === "After the snapshot"));
      assert.ok(!JSON.stringify(db.exportKnowledge("default")).includes(project));
    } finally {
      db.db.prepare = prepare;
      if (workerId) db.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      writer.close(); db.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("resumes completed contract outputs exceeding 1 MiB in total through a bounded PostgreSQL bridge", () => {
    const project = "reports-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-report-page-"));
    const options = storeOptions(project, dir);
    const db = new AgatStore(":postgresql:", {...options, postgres: {...options.postgres!, responseBytes: 1_048_576}});
    let workerId: string | undefined;
    try {
      db.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const model = project;
      const agent = db.createAgent({name: "Writer", role: "Writer", systemPrompt: "Write a report", model}, project);
      const collection = String(db.createKnowledgeCollection({name: "Totals", embeddingModel: model}, project).id);
      db.ingestKnowledgeDocument(collection, {name: "July", content: "July had ten requests."}, project);
      const worker = db.registerNode({enrollmentToken: "test", platform: "test", name: model, models: [model],
        embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      const job = db.leaseKnowledgeEmbedding(worker.id)!;
      db.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
      const position = {x: 0, y: 0};
      const nodes = [
        {id: "start", type: "start" as const, name: "Start", position, config: {}},
        ...Array.from({length: 6}, (_, i) => ({id: "report-" + i, name: "Report " + i, type: "agent" as const, position,
          config: {agentId: String(agent.id), outputContract: "business-report.v1" as const}})),
        {id: "end", type: "end" as const, name: "End", position, config: {}},
      ];
      const edges = nodes.slice(1).map(({id}, i) => ({id: "e" + i, source: nodes[i]!.id, target: id, branch: "default" as const}));
      const process = db.createProcess({name: "Large reports", graph: {nodes, edges, requiredKnowledgeCollectionIds: [collection]}}, project);
      db.publishProcess(String(process.id), project);
      const instance = db.startProcess(String(process.id), {input: "Describe July", startMode: "queue"}, project)!;
      const output = JSON.stringify({schemaVersion: "business-report.v1", status: "ready", summary: "July",
        claims: [{id: "july", text: "Ten requests", sourceRefs: ["K1"]}], calculations: [], artifactRefs: [],
        limitations: Array.from({length: 24}, (_, i) => String(i) + "a".repeat(7520))});
      assert.ok(Buffer.byteLength(output) * 6 > 1_048_576);
      for (let i = 0; i < 6; i++) {
        const lease = db.leaseNext(worker.id)!;
        assert.equal(lease.stage.processNodeId, "report-" + i);
        if (i === 0) {
          const {hits} = db.searchKnowledge(worker.id, lease.leaseId, {
            queries: [{embeddingModel: model, collectionIds: [collection], topK: 1, vector: [1, 0]}],
          });
          assert.equal(hits[0]?.marker, "K1");
        }
        assert.equal(db.completeLease(worker.id, lease.leaseId, output).runCompleted, i === 5);
      }
      assert.equal(db.db.prepare("SELECT status FROM runs WHERE id = ?").get(String(instance.runId))?.status, "completed");
    } finally {
      if (workerId) db.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      db.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("serializes HTTP observations by the same operator across replicas and different operators reporting the same result", async () => {
    const project = "order-" + randomUUID().slice(0, 8), token = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-order-observation-"));
    const first = new AgatStore(":postgresql:", {...storeOptions(project, dir), credentialsKey: token});
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
    let worker: string | undefined;
    try {
      await locker.connect();
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      worker = first.registerNode({enrollmentToken: "test", platform: "test", name: project, models: [],
        region: cellRegion, residencyDomain: cellResidencyDomain}).id;
      const repeatable = new URL(tenantUrl);
      repeatable.searchParams.set("options", "-cdefault_transaction_isolation=repeatable\\ read");
      for (const index of [0, 1]) {
        children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(project + "-" + index, dir, {
          AGAT_ADMIN_TOKEN: token, AGAT_CREDENTIALS_KEY: token, AGAT_POSTGRES_TENANT_URL: repeatable.href,
        })));
      }
      const create = () => first.testProcessNode({input: "test", node: {
        id: "order", type: "http", name: "Order", position: {x: 1, y: 1},
        config: {method: "POST", url: "https://example.test/order", body: "{}", headers: {}},
      }}, project);
      const {runId} = create();
      const lease = first.leaseNext(worker)!;
      assert.equal(lease.run.id, runId);
      first.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(lease.leaseId);
      first.failLease(worker, lease.leaseId, "Timeout");
      const invoke = (index: number, body: unknown, tenant = project) =>
        fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/http-actions/${lease.stage.id}/reconcile`, {
          method: "POST", signal: AbortSignal.timeout(15_000),
          headers: {"content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": tenant},
          body: JSON.stringify(body),
        });
      const observations = ["applied", "not_applied"].map(outcome => ({runId, outcome, evidence: "target_log"}));
      assert.equal((await invoke(0, observations[0], "default")).status, 404);
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM stages WHERE id = $1 FOR UPDATE", [lease.stage.id]);
      const pending = observations.map((body, i) => invoke(i, body));
      const waitForBoth = (pattern: string) => eventually(async () => {
        await locker.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await locker.query(`
          SELECT DISTINCT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
          WHERE NOT l.granted AND a.application_name LIKE $1
        `, [pattern]);
        return waiting.rows.length === 2;
      }, "HTTP observations did not wait on the same stage").finally(() => locker.query("COMMIT"));
      await waitForBoth("agat-" + project + "-%-tenant");
      const answers = await Promise.all(pending);
      assert.deepEqual(answers.map(r => r.status).sort(), [200, 409]);
      const winner = answers.findIndex(r => r.status === 200);
      const confirmed = await answers[winner]!.json();
      assert.equal(confirmed.stageId, lease.stage.id);
      assert.equal(confirmed.runId, runId);
      assert.equal(confirmed.receipt.outcome, observations[winner]!.outcome);
      const retry = await invoke(1 - winner, observations[winner]);
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), confirmed);
      const item = first.listRunHttpActions(runId!, project)!.actions[0]!;
      assert.deepEqual(item.receipt, confirmed.receipt);
      assert.equal(item.outcome, "unknown");
      assert.equal(first.db.prepare("SELECT id FROM events WHERE run_id = ? AND type = 'http.action.reconciled'").all(runId!).length, 1);

      const other = create();
      const sent = first.leaseNext(worker)!;
      assert.equal(sent.run.id, other.runId);
      first.completeLease(worker, sent.leaseId, "ok");
      const observation = {runId: other.runId, outcome: "applied", evidence: "system_owner"};
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM stages WHERE id = $1 FOR UPDATE", [sent.stage.id]);
      const actors = ["one", "two"].map(subject => ({subject, display: "Operator"}));
      const competing = actors.map(actor => new Worker(new URL("./http-observation-replica.mjs", import.meta.url), {
        execArgv: [], workerData: {
          options: {...storeOptions(project + "-check-" + actor.subject, dir), credentialsKey: token},
          project, stageId: sent.stage.id, actor, observation,
        },
      }));
      const results = Promise.all(competing.map(async replica => {
        const [[result], [code]] = await Promise.all([once(replica, "message"), once(replica, "exit")]);
        assert.equal(code, 0);
        return result;
      }));
      const [claims] = await Promise.all([results, waitForBoth(project + "-check-%-system")]);
      assert.equal(claims.filter(r => r.conflict).length, 1);
      const saved = claims.findIndex(r => r.receipt);
      assert.notEqual(saved, -1);
      assert.deepEqual(first.reconcileHttpAction(sent.stage.id, project, actors[saved]!, observation), claims[saved].receipt);
      assert.throws(() => first.reconcileHttpAction(sent.stage.id, project, actors[1 - saved]!, observation), /уже сохранён/);
      assert.equal(first.db.prepare("SELECT id FROM events WHERE run_id = ? AND type = 'http.action.reconciled'").all(other.runId!).length, 1);
      assert.equal(first.leaseNext(worker), null);
    } finally {
      await locker.end();
      await Promise.all(children.map(child => child.stop()));
      if (worker) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker);
      first.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("blocks concurrent expiry of a parallel POST while the other replica is ending its process", async () => {
    const project = "expiry-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-http-expiry-"));
    const first = store(project + "-a", dir);
    const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
    const previous = first.getSetting("scheduler_mode") as "auto" | "parallel" | "sequential";
    const max = Number(first.getSetting("global_max_concurrency"));
    let worker: string | undefined;
    let finished: Promise<unknown> | undefined;
    try {
      await locker.connect();
      const unrelated = project + "-independent";
      first.updateScheduler("parallel", 8);
      for (const id of [project, unrelated]) {
        first.createProject({id, name: id, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      }
      worker = first.registerNode({enrollmentToken: "test", name: project, platform: "test", models: [], maxConcurrency: 8,
        region: cellRegion, residencyDomain: cellResidencyDomain}).id;
      const {run, left, right} = issueParallelRequests(first, first, project, worker, "Overlapping expiry");
      const issue = (projectId: string) => {
        const {runId} = first.testProcessNode({input: "probe", node: {
          id: "probe", name: "Probe", position: {x: 0, y: 0}, type: "http",
          config: {method: "POST", url: "https://example.test/probe", body: "{}", headers: {}},
        }}, projectId);
        const lease = first.leaseNext(worker!)!;
        assert.equal(lease.run.id, runId);
        return lease;
      };
      const deferred = issue(project);
      const independent = issue(unrelated);
      const past = "2000-01-01T00:00:00.000Z";
      // A second process in the same project already has a queued retry.
      // Skipping expiry for its last attempt must not release that retry.
      const queued = issueParallelRequests(first, first, project, worker, "Already queued");
      first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(past, queued.right.leaseId);
      first.maintenanceTick();
      const state = (id: string) => first.db.prepare("SELECT status, attempt FROM stages WHERE id = ?").get(id)!;
      assert.deepEqual(state(queued.right.stage.id), {status: "queued", attempt: 1});
      first.db.prepare("UPDATE stages SET max_attempts = 1, lease_expires_at = ? WHERE lease_id = ?").run(past, left.leaseId);
      // Hold the process at the point where its first expired branch has
      // exhausted retries, before cancellation reaches the second branch.
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM process_tokens WHERE instance_id = $1 FOR UPDATE", [run.id]);
      const other = new Worker(new URL("./http-expiry-replica.mjs", import.meta.url), {
        execArgv: [], workerData: storeOptions(project + "-b", dir),
      });
      finished = Promise.all([once(other, "message"), once(other, "exit")]);
      await eventually(async () => {
        await locker.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await locker.query(`
          SELECT 1 FROM pg_stat_activity
          WHERE application_name = $1 AND wait_event_type = 'Lock' AND query LIKE '%UPDATE process_tokens%'
        `, [project + "-b-system"]);
        return waiting.rows.length === 1;
      }, "Second coordinator must reach terminal token cleanup");
      first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id IN (?, ?, ?)")
        .run(past, right.leaseId, deferred.leaseId, independent.leaseId);
      first.db.prepare("UPDATE stages SET max_attempts = 1, lease_expires_at = ? WHERE lease_id = ?").run(past, queued.left.leaseId);
      const progress = first.leaseNext(worker);
      const blocked = first.leaseNext(worker);
      await locker.query("COMMIT");
      assert.deepEqual(await finished, [["done"], [0]]);
      assert.equal(progress?.stage.id, independent.stage.id);
      assert.equal(progress?.stage.attempt, 2);
      assert.equal(blocked, null);
      first.completeLease(worker, progress!.leaseId, "unrelated");
      assert.equal(first.getProcessInstance(String(run.id), project)?.status, "failed");
      const row = first.db.prepare("SELECT status, attempt FROM stages WHERE id = ?").get(right.stage.id)!;
      assert.equal(row.status, "cancelled");
      assert.equal(row.attempt, 1);
      assert.equal(first.db.prepare("SELECT id FROM events WHERE stage_id = ? AND type = 'lease.expired'").all(right.stage.id).length, 0);
      // Work in the affected project can be picked up again after commit.
      const resumed = first.leaseNext(worker)!;
      assert.equal(first.getProcessInstance(String(queued.run.id), project)?.status, "failed");
      assert.deepEqual(state(queued.right.stage.id), {status: "cancelled", attempt: 1});
      assert.equal(resumed.stage.id, deferred.stage.id);
      assert.equal(resumed.stage.attempt, 2);
      first.completeLease(worker, resumed.leaseId, "resumed");
      assert.equal(first.leaseNext(worker), null);
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      if (finished) await finished.catch(() => {});
      first.updateScheduler(previous, max);
      if (worker) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker);
      first.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("does not requeue an interrupted HTTP lease on another replica during expiry", () => {
    const project = "expired-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-http-expired-"));
    const first = store(project + "-a", dir), second = store(project + "-b", dir);
    const previous = first.getSetting("scheduler_mode") as "auto" | "parallel" | "sequential";
    const max = Number(first.getSetting("global_max_concurrency"));
    let worker: string | undefined;
    try {
      first.updateScheduler("parallel", 2);
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      worker = first.registerNode({enrollmentToken: "test", platform: "test", name: project, models: [], maxConcurrency: 2,
        region: cellRegion, residencyDomain: cellResidencyDomain}).id;
      for (const attempts of [1, 3]) verifyInterruptedLeases(first, second, project, worker, attempts);
    } finally {
      first.updateScheduler(previous, max);
      if (worker) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker);
      first.close(); second.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("matches safe replay to the correct branch across replicas even when signals are reversed", () => {
    const project = "branch-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-http-branch-"));
    const first = store(project + "-a", dir), second = store(project + "-b", dir);
    let workerId: string | undefined;
    try {
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      workerId = first.registerNode({enrollmentToken: "test", platform: "test", name: project, models: [],
        region: cellRegion, residencyDomain: cellResidencyDomain}).id;
      for (const answered of [true, false]) verifyReversedSignals(first, second, project, workerId, answered);
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      first.close(); second.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("preserves the queued HTTP key across credential rotation and a retry on another replica", () => {
    const project = "retry-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-http-retry-"));
    const credentialsKey = randomUUID();
    const first = new AgatStore(":postgresql:", {...storeOptions(project + "-a", dir), credentialsKey});
    const second = new AgatStore(":postgresql:", {...storeOptions(project + "-b", dir), credentialsKey});
    let workerId: string | undefined;
    try {
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const worker = first.registerNode({enrollmentToken: "test", platform: "test", name: project, models: [],
        region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      const marker = (headerName: string) => ({name: "Marker", type: "http_header" as const, data: {headerName, headerValue: "fixture"}});
      const credentialId = String(first.createCredential(marker("X-Marker"), project).id);
      const position = {x: 0, y: 0};
      const nodes = [
        {id: "start", type: "start" as const, name: "Start", position, config: {}},
        {id: "write", type: "http" as const, name: "Create", position, config: {
          method: "POST" as const, url: "https://example.test/orders", headers: {}, body: "{{ input }}", timeoutSeconds: 10, credentialId,
        }},
        {id: "end", type: "end" as const, name: "End", position, config: {}},
      ];
      const edges = nodes.slice(1).map(({id}, i) => ({id: "e" + i, source: nodes[i]!.id, target: id, branch: "default" as const}));
      const process = first.createProcess({name: project, graph: {nodes, edges}}, project);
      first.publishProcess(String(process.id), project);
      const instance = first.startProcess(String(process.id), {input: "order-8"}, project)!;
      const initial = first.leaseNext(worker.id)!;
      assert.equal(initial.run.id, instance.runId);
      const key = initial.activity!.request.headers["Idempotency-Key"];
      assert.match(key ?? "", /^agat-[a-f0-9]{64}$/);
      assert.equal(first.failLease(worker.id, initial.leaseId, "Timeout after delivery").retrying, true);
      assert.ok(typeof instance.runId === "string" && instance.runId.length > 0);
      // Earlier coordinators could persist an alias after the canonical header.
      const row = second.db.prepare("SELECT id, activity_json FROM stages WHERE run_id = ? AND stage_kind = 'http'").get(instance.runId)!;
      const activity = JSON.parse(String(row.activity_json));
      assert.ok(typeof row.id === "string" && row.id.length > 0);
      activity.request.headers["idempotency-KEY"] = "old alias";
      second.db.prepare("UPDATE stages SET activity_json = ? WHERE id = ?").run(JSON.stringify(activity), row.id);
      second.updateCredential(credentialId, marker("IDEMPOTENCY-key"), project);
      const retried = second.leaseNext(worker.id)!;
      assert.equal(retried.run.id, initial.run.id);
      assert.deepEqual(retried.activity!.request.headers, {"Idempotency-Key": key});
      assert.equal(retried.activity!.request.body, "order-8");
      second.completeLease(worker.id, retried.leaseId, "order accepted");
      const replay = first.replayProcessInstance(String(instance.id), {mode: "safe"}, project)!;
      assert.equal(replay.status, "completed");
      assert.equal(replay.replayOfInstanceId, instance.id);
      assert.equal(second.leaseNext(worker.id), null);

      const live = first.replayProcessInstance(String(instance.id), {mode: "live"}, project)!;
      const uncertain = second.leaseNext(worker.id)!;
      assert.notEqual(uncertain.activity!.request.headers["Idempotency-Key"], key);
      second.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(uncertain.leaseId);
      assert.equal(second.failLease(worker.id, uncertain.leaseId, "Timeout after delivery").retrying, false);
      const stopped = first.replayProcessInstance(String(live.id), {mode: "safe"}, project)!;
      assert.equal(stopped.status, "failed");
      assert.equal(second.getProcessInstance(String(stopped.id), project)!.replayOfInstanceId, live.id);
      assert.ok(typeof stopped.runId === "string" && stopped.runId.length > 0);
      const audit = second.db.prepare("SELECT data_json FROM events WHERE run_id = ? AND type = 'stage.failed'").get(stopped.runId)!;
      assert.equal(JSON.parse(String(audit.data_json)).sourceStageId, uncertain.stage.id);
      assert.equal(second.leaseNext(worker.id), null);

      // A separate node test starts as a system stage. Neither this placeholder
      // nor a request missing its idempotency key may be visible to replica B.
      const createRun = first.createRun.bind(first);
      let inspected = false;
      first.createRun = (...args) => {
        const created = createRun(...args);
        assert.equal(second.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(created.id), undefined);
        inspected = true;
        return created;
      };
      const test = first.testProcessNode({node: nodes[1]!, input: "test order"}, project);
      assert.ok(inspected);
      const testLease = second.leaseNext(worker.id)!;
      assert.equal(testLease.run.id, test.runId);
      const testKey = testLease.activity!.request.headers["Idempotency-Key"]!;
      assert.match(testKey, /^agat-[a-f0-9]{64}$/);
      assert.notEqual(testKey, key);
      assert.deepEqual(testLease.activity!.request.headers, {"Idempotency-Key": testKey});
      assert.ok(second.failLease(worker.id, testLease.leaseId, "Timeout").retrying);
      const repeated = first.leaseNext(worker.id)!;
      assert.deepEqual(repeated.activity!.request, testLease.activity!.request);
      first.completeLease(worker.id, repeated.leaseId, "accepted");
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      first.close(); second.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("finishes compensation without fetching an oversized rejected report over a 1 MiB bridge", () => {
    const project = "undo-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-report-undo-"));
    const options = storeOptions(project, dir);
    const db = new AgatStore(":postgresql:", {...options, postgres: {...options.postgres!, responseBytes: 1_048_576}});
    let workerId: string | undefined;
    try {
      db.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const agent = db.createAgent({name: "Check", role: "Check", systemPrompt: "Review", model: project}, project);
      const worker = db.registerNode({enrollmentToken: "test", platform: "test", name: project, models: [project],
        region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      const position = {x: 0, y: 0};
      const request = {method: "POST" as const, url: "https://example.test/orders", headers: {}, body: "{}", timeoutSeconds: 10};
      const nodes = [
        {id: "start", type: "start" as const, name: "Start", position, config: {}},
        {id: "create", type: "http" as const, name: "Create", position,
          config: {...request, compensation: {...request, url: request.url + "/undo"}}},
        {id: "review", type: "agent" as const, name: "Review", position,
          config: {agentId: String(agent.id), outputContract: "business-report.v1" as const}},
        {id: "end", type: "end" as const, name: "End", position, config: {}},
      ];
      const edges = nodes.slice(1).map(({id}, i) => ({id: "e" + i, source: nodes[i]!.id, target: id, branch: "default" as const}));
      const process = db.createProcess({name: "Undo", graph: {nodes, edges}}, project);
      db.publishProcess(String(process.id), project);
      for (const oversized of [true, false]) {
        const instance = db.startProcess(String(process.id), {input: "Check", startMode: "queue", resultDestination: "artifacts"}, project)!;
        const runId = String(instance.runId);
        db.completeLease(worker.id, db.leaseNext(worker.id)!.leaseId, "done");
        const before = db.listRunArtifacts(runId).length;
        const review = db.leaseNext(worker.id)!;
        assert.equal(review.stage.processNodeId, "review");
        if (oversized) db.completeLease(worker.id, review.leaseId, "я".repeat(524_278));
        else {
          db.db.prepare("UPDATE stages SET max_attempts = 1 WHERE id = ?").run(review.stage.id);
          db.failLease(worker.id, review.leaseId, "offline");
        }
        const undo = db.leaseNext(worker.id)!;
        assert.equal(undo.activity?.request.url, request.url + "/undo");
        db.completeLease(worker.id, undo.leaseId, "undone");
        assert.equal(db.db.prepare("SELECT status FROM runs WHERE id = ?").get(runId)?.status, "failed");
        assert.equal(db.listRunArtifacts(runId).length, before + (oversized ? 0 : 1));
      }
    } finally {
      if (workerId) db.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      db.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("rejects an ambiguous v2 report request before a second replica can lease or finish the researcher", () => {
    const suffix = randomUUID().slice(0, 8), project = "strict-" + suffix;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-strict-"));
    const first = store(project + "-a", artifacts), second = store(project + "-b", artifacts);
    let workerId: string | undefined;
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const pack = getInternalReportPack(2), model = "report-" + suffix;
      const collection = String(first.createKnowledgeCollection({ name: model, embeddingModel: model }, project).id);
      first.ingestKnowledgeDocument(collection, {name: "Totals", content: "July 100 requests and August 120 requests."}, project);
      const worker = first.registerNode({enrollmentToken: "test", name: model, platform: "test", models: [model],
        embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      for (let job = first.leaseKnowledgeEmbedding(worker.id); job; job = first.leaseKnowledgeEmbedding(worker.id)) {
        first.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
      }
      const installed = first.installProcessPack(pack.id, {model, version: 2, manifestSha256: pack.manifestSha256,
        knowledgeCollectionIds: [collection]}, project).installation!;
      for (const leased of [false, true]) {
        const instance = first.startProcess(installed.processId, {
          input: pack.sample.input, startMode: "queue", resultDestination: "artifacts",
        }, project)!;
        const runId = String(instance.runId);
        const lease = leased ? first.leaseNext(worker.id) : null;
        if (leased) assert.equal(lease?.run.id, runId);
        const steps = () => first.db.prepare("SELECT process_node_id, status FROM stages WHERE run_id = ? ORDER BY position")
          .all(runId).map(row => [row.process_node_id, row.status]);
        assert.deepEqual(steps(), [["researcher-input", "completed"], ["researcher", leased ? "running" : "queued"]]);
        assert.deepEqual(first.listRunArtifacts(runId), []);
        // Simulate an in-flight request accepted by the earlier parser.
        first.db.prepare("UPDATE runs SET input = ? WHERE id = ?")
          .run(duplicateReportMember(pack.sample.input, '"question":"different"'), runId);
        if (lease) second.completeLease(worker.id, lease.leaseId, "discard", [{name: "unused.txt", content: "discard"}]);
        else assert.equal(second.leaseNext(worker.id), null);
        const stopped = first.getRun(runId, project)!;
        assert.equal(stopped.status, "failed");
        assert.deepEqual(steps(), [["researcher-input", "completed"], ["researcher", "failed"]]);
        assert.deepEqual(first.listRunArtifacts(runId), []);
        assert.match(String(second.getProcessInstance(String(instance.id), project)?.error), /invalid_json/);
      }
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      second.close(); first.close(); fs.rmSync(artifacts, {recursive: true, force: true});
    }
  });

  for (const isolation of ["default", "repeatable"] as const)
  it("serializes report completion and cancellation on two replicas without changing a terminal fact, " + isolation, async () => {
    const suffix = randomUUID().slice(0, 8), project = "terminal-" + suffix, token = randomUUID(), key = randomUUID();
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-terminal-"));
    const first = store("terminal-" + suffix, artifacts);
    const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    let workerId: string | undefined;
    try {
      await locker.connect();
      first.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const pack = getInternalReportPack(2), model = "terminal-" + suffix;
      const collection = String(first.createKnowledgeCollection({ name: model, embeddingModel: model }, project).id);
      first.ingestKnowledgeDocument(collection, { name: "Numbers", content: "July 100 requests and August 120 requests." }, project);
      const worker = first.registerNode({ enrollmentToken: "test", name: model, platform: "test", models: [model],
        embeddingModels: [model], region: cellRegion, residencyDomain: cellResidencyDomain });
      workerId = worker.id;
      for (let job = first.leaseKnowledgeEmbedding(worker.id); job; job = first.leaseKnowledgeEmbedding(worker.id)) {
        first.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
      }
      const installed = first.installProcessPack(pack.id, { model, version: 2, manifestSha256: pack.manifestSha256,
        knowledgeCollectionIds: [collection] }, project).installation!;
      const tenant = new URL(tenantUrl);
      if (isolation === "repeatable") tenant.searchParams.set("options", "-cdefault_transaction_isolation=repeatable\\ read");
      for (let i = 0; i < 2; i++) children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(
        `terminal-${suffix}-${i}`, artifacts, { AGAT_ADMIN_TOKEN: token, AGAT_REPORT_PILOT_KEY: key,
          AGAT_REPORT_USAGE_SAMPLE: "test", AGAT_POSTGRES_TENANT_URL: tenant.href })));
      const post = (index: number, route: string, body: unknown) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1${route}`, {
        method: "POST", headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
      });
      const waitFor = (count: number) => eventually(async () => {
        await locker.query("SELECT pg_stat_clear_snapshot()");
        const result = await locker.query(`SELECT DISTINCT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
          WHERE NOT l.granted AND a.application_name LIKE $1`, [`agat-terminal-${suffix}-%-tenant`]);
        return result.rows.length === count;
      }, "Expected competing HTTP transactions on the report");
      for (const approveFirst of [true, false]) {
        const requestId = randomUUID();
        const begin = await post(0, "/process-packs/internal-report/usage/start", { requestId, entryPoint: "process",
          manifestSha256: pack.manifestSha256 });
        assert.deepEqual(await begin.json(), { recorded: true });
        const response = await post(0, "/processes/" + installed.processId + "/report-tasks",
          { requestId, input: pack.sample.input, startMode: "queue", manifestSha256: pack.manifestSha256 });
        const receipt = await response.json() as { runId: string; instanceId: string };
        assert.equal(response.status, 201, JSON.stringify(receipt));
        for (const role of pack.roles) {
          const lease = first.leaseNext(worker.id)!;
          assert.equal(lease.run.id, receipt.runId);
          const source = first.searchKnowledge(worker.id, lease.leaseId, { queries: [{ embeddingModel: model,
            collectionIds: [collection], vector: [1, 0] }] }).hits[0]!;
          const sourceRefs = [source.marker];
          first.completeLease(worker.id, lease.leaseId, role.id !== "reviewer" ? "Draft" : JSON.stringify({
            schemaVersion: "business-report.v1", status: "ready", summary: "Synthetic result",
            claims: [{ id: "volume", text: "100 to 120", sourceRefs }],
            calculations: [{ id: "growth", operation: "percent_change", operands: [100, 120], result: 20, sourceRefs }],
            limitations: ["Unknown cause"], artifactRefs: [] }));
        }
        const approval = first.db.prepare("SELECT id FROM stages WHERE run_id = ? AND status = 'waiting_approval'").get(receipt.runId)!;
        const approve = () => post(0, "/approvals/" + approval.id, { decision: "approve" });
        const cancel = () => post(1, "/process-instances/" + receipt.instanceId + "/cancel", {});
        await locker.query("BEGIN");
        await locker.query("SELECT id FROM process_tokens WHERE instance_id = $1 FOR UPDATE", [receipt.instanceId]);
        const a = approveFirst ? approve() : cancel();
        await waitFor(1);
        const b = approveFirst ? cancel() : approve();
        await waitFor(2);
        await locker.query("COMMIT");
        const responses = await Promise.all([a, b]);
        const bodies = await Promise.all(responses.map(r => r.text()));
        assert.equal(responses[0]!.ok, true, JSON.stringify(bodies));
        assert.equal(responses[1]!.status, approveFirst ? 204 : 409, JSON.stringify(bodies));
        const expected = approveFirst ? "completed" : "cancelled";
        assert.equal(first.getRun(receipt.runId, project)?.status, expected);
        assert.equal(first.db.prepare("SELECT status FROM process_instances WHERE id = ?").get(receipt.instanceId)?.status, expected);
        const terminal = first.db.prepare("SELECT event_json FROM product_usage_events WHERE run_id = ? AND name = 'run_completed'").all(receipt.runId);
        assert.deepEqual(terminal.map(row => JSON.parse(String(row.event_json)).data.status), [expected]);
        if (approveFirst) {
          const report = first.listRunArtifacts(receipt.runId).find(file => file.kind === "process_artifact")!;
          const result = await post(0, "/artifacts/" + report.id + "/decisions", {
            requestId:randomUUID(), expectedRevision:0, expectedSha256:report.sha256,
            decision:"accepted", reason:"", factCheck:"no_error_found",
          });
          assert.ok(result.ok, await result.text());
        }
      }
      const params = new URLSearchParams({from:"2020-01-01T00:00:00.000Z", to:"now", asOf:"now", sample:"test",
        cohortId:"", timeZone:"UTC"});
      for (const replica of children) {
        const response = await fetch("http://127.0.0.1:" + replica.port + "/api/v1/process-packs/internal-report/usage?" + params, {
          headers: {"x-agat-admin-token":token, "x-agat-project-id":project}, signal:AbortSignal.timeout(20000),
        });
        const data = await response.json() as import("../src/product-usage-contract.js").UsageMetrics;
        assert.equal(response.status, 200, JSON.stringify(data));
        assert.deepEqual(data.packOutcomes.versions.map(row => row.factChecks), [{
          noErrorFound:1, errorFound:0, inconclusive:0, unassessed:0, unknown:0,
        }]);
        assert.deepEqual(data.packOutcomes.versions.map(row => row.operations), [{
          attempts: 2,
          checks: {validated:2, reviewRequired:0, fieldError:0, calculationError:0, evidenceError:0, unknown:0},
          approvals: {approved:1, rejected:0, unknown:1},
        }]);
      }
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      await locker.end();
      await Promise.all(children.map(child => child.stop()));
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("pages through the configuration audit on another PostgreSQL replica", () => {
    const project="changes-"+randomUUID().slice(0,8), endpoint="http://127.0.0.1:11434";
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-changes-"));
    const writer=new AgatStore(":postgresql:",{...storeOptions(project+"-a",dir),modelEndpoints:[endpoint]});
    const reader=new AgatStore(":postgresql:",{...storeOptions(project+"-b",dir),modelEndpoints:[endpoint]});
    try {
      writer.createProject({id:project,name:project,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      const model=writer.modelConnections.create(project,{name:"Local",provider:"ollama",model:"fixture",endpoint},"owner");
      const mcp=writer.createMcpServer({name:"Reports",namespace:"weekly",endpoint:"https://tools.invalid"},project,"owner");
      const input=writer.db.prepare(`INSERT INTO events(id,project_id,type,level,message,data_json,created_at)
        VALUES (?,?,'mcp.server.updated','info','fixture',?,'2026-05-02T00:00:00.000Z')`);
      const change=writer.db.prepare(`INSERT INTO model_audit(id,project_id,target,actor,action,revision,created_at)
        VALUES (?,?,?,?,'update',?,'2026-05-02T00:00:00.000Z')`);
      writer.atomic(()=>{
        for(let i=2;i<=66;i++) {
          const actor="editor-"+i;
          change.run(randomUUID(),project,model.id,actor,i);
          input.run(String(9007199254740992n+BigInt(i)),project,JSON.stringify({projectId:project,serverId:mcp.id,actor,private:"omitted"}));
        }
      });
      const queries=[{kind:"model" as const,id:model.id},{kind:"mcp" as const,id:String(mcp.id)}];
      for (const item of queries) {
        const read=(after?:string)=>connectionUsage(reader,project,{...item,section:"changes",after});
        const first=read();
        assert.ok(first && first!=="invalid-cursor" && first.next);
        runWithPostgresSystemScope(()=>{
          enterPostgresTenantScope("default");
          assert.equal(read(),null);
          assert.equal(read(first.next!),null);
        });
        const next=read(first.next);
        assert.ok(next && next!=="invalid-cursor" && next.next);
        const last=read(next.next);
        assert.ok(last && last!=="invalid-cursor" && !last.next);
        const rows=[...first.items,...next.items,...last.items];
        assert.equal(rows.length,66);
        assert.equal(new Set(rows.map(row=>row.id)).size,66);
        if (item.kind==="mcp") {
          assert.equal(first.next,"9007199254741029");
          assert.equal(next.next,"9007199254740999");
        }
        assert.deepEqual(rows.map(r=>"actor" in r?r.actor:null),
          [...Array.from({length:65},(_,i)=>"editor-"+(66-i)),"owner"]);
        assert.doesNotMatch(JSON.stringify(rows),/private|omitted|tools\.invalid/);
      }
    } finally {
      try { writer.db.prepare("DELETE FROM events WHERE project_id=? AND id>9007199254740992").run(project); }
      finally { writer.close(); reader.close(); fs.rmSync(dir,{recursive:true,force:true}); }
    }
  });

  it("audits connection settings in the same transaction across replicas", t => {
    const project = "audit-" + randomUUID().slice(0,8), key = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-audit-"));
    const first = new AgatStore(":postgresql:", {...storeOptions(project+"-a",dir),credentialsKey:key,modelEndpoints:["http://127.0.0.1:11434"]});
    const second = new AgatStore(":postgresql:", {...storeOptions(project+"-b",dir),credentialsKey:key});
    try {
      first.createProject({id:project,name:project,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      const events = () => second.db.prepare(`SELECT type,data_json FROM events WHERE project_id=?
        AND type IN ('mcp.server.created','mcp.server.updated','a2a.remote.created','a2a.remote.updated') ORDER BY id`)
        .all(project).map(row=>({type:row.type,...JSON.parse(String(row.data_json))}));
      const snapshot = () => ({mcp:second.listMcpServers(project),a2a:second.listA2ARemotes(project),audit:events()});
      const tool = () => first.createMcpServer({name:"Tool",namespace:"reports",endpoint:"https://tools.invalid"},project,"builder");
      const card = {name:"Peer",description:"Audit",agentCardUrl:"https://peer.invalid/card",interfaceUrl:"https://peer.invalid/a2a",
        protocolVersion:"1.0",tenant:null,skillId:"check",skillName:"Check",inputModes:["text/plain"],outputModes:["text/plain"],
        capabilities:{streaming:false,pushNotifications:false},cardSha256:"e".repeat(64)};
      const remote = () => first.createA2ARemote({agentCardUrl:card.agentCardUrl,auth:{mode:"none"}},card,project,"builder");
      const prepare = first.db.prepare.bind(first.db);
      let rejectEvent = true;
      // Fail just this writer. No triggers or other changes to a shared database.
      const hook = t.mock.method(first.db,"prepare",(sql:string)=>{
        if (rejectEvent && /INSERT INTO events\(/.test(sql)) throw new Error("event unavailable");
        return prepare(sql);
      });
      const empty = snapshot();
      for (const create of [tool,remote]) {
        assert.throws(create,/event unavailable/);
        assert.deepEqual(snapshot(),empty);
      }
      rejectEvent = false;
      const server = tool(), peer = remote();
      const before = snapshot();
      const editTool = () => first.updateMcpServer(String(server.id),{enabled:false},project,"editor")!;
      const editPeer = () => first.updateA2ARemote(String(peer.id),{enabled:false},project,"editor")!;
      rejectEvent = true;
      for (const update of [editTool,editPeer]) {
        assert.throws(update,/event unavailable/);
        assert.deepEqual(snapshot(),before);
      }
      hook.mock.restore();
      // Registration and limits must also work inside a stronger snapshot.
      const limits={budgetMicros:1000,runMicros:100};
      const initial=second.modelConnections.summary(project);
      assert.throws(()=>first.packDecisionWrite(()=>{
        first.modelConnections.limits(project,{...limits,revision:0},"owner");
        assert.deepEqual(second.modelConnections.summary(project),initial);
        throw new Error("abort settings");
      }),/abort settings/);
      assert.deepEqual(second.modelConnections.summary(project),initial);
      first.packDecisionWrite(()=>{
        assert.equal(first.modelConnections.limits(project,limits,"owner").budgetRevision,1);
        first.modelConnections.create(project,{provider:"ollama",endpoint:"http://127.0.0.1:11434",
          name:"Local",model:"fixture"},"owner");
      });
      const committed=second.modelConnections.summary(project);
      assert.equal(committed.audit.length,2);
      assert.equal(committed.budgetRevision,1);
      assert.equal(committed.budgetMicros,1000);
      const local=committed.connections[0]!;
      const draft={agent:{name:"Preview",role:"Writer",systemPrompt:"Write briefly",model:local.reference},
        revision:local.revision,sample:"A short draft"};
      const preview=first.checkAgentModel(draft,project);
      assert.equal(preview.model,"fixture");
      assert.equal(preview.local,true);
      const checked={draft,checkSha256:preview.checkSha256};
      second.modelCostWrite(()=>{
        assert.ok(second.db.prepare("SELECT id FROM model_connections WHERE id=? FOR UPDATE").get(local.id));
        assert.throws(()=>first.createCheckedAgent(checked,project),/закрепить версию подключения/);
      });
      const writingMemory=()=>assert.throws(()=>first.createCheckedAgent(checked,project),/Конфигурация проекта занята/);
      const entry=second.modelCostWrite(()=>{
        const added=second.saveMemory({kind:"episodic",content:"Shared memory"},project);
        writingMemory();
        return added;
      });
      assert.throws(()=>first.createCheckedAgent(checked,project),/условия проверки/);
      const corrected=second.modelCostWrite(()=>{
        const updated=second.changeMemory(String(entry.id),
          {version:1,expectedVersion:1,action:"correct",content:"Changed shared memory"},project,"internal");
        writingMemory();
        if (updated.status!=="superseded") throw new Error("Expected a new revision");
        return updated.entry;
      });
      second.modelCostWrite(()=>{
        assert.ok(second.deleteMemory(String(corrected.id),project));
        writingMemory();
      });
      const saved=first.createCheckedAgent(checked,project);
      assert.ok(second.listAgents(project).some(a=>a.id===saved.id));
      assert.deepEqual(second.modelConnections.summary(project),committed);
      assert.throws(()=>first.packDecisionWrite(()=>{
        first.modelConnections.create(project,{provider:"ollama",endpoint:"http://127.0.0.1:11434",
          name:"Must roll back",model:"fixture"},"owner");
        // A caught duplicate must not commit the surrounding registration.
        assert.throws(()=>first.modelConnections.limits(project,{...limits,budgetMicros:900},"owner"),ModelRevisionConflict);
      }),ModelRevisionConflict);
      assert.throws(()=>first.packDecisionWrite(()=>{
        first.modelConnections.limits(project,{...limits,revision:1},"owner");
      }),/READ COMMITTED/);
      assert.deepEqual(second.modelConnections.summary(project),committed);

      // The other replica commits after the first writer took an empty
      // REPEATABLE READ snapshot. This duplicate is invisible to the reader.
      const race=project+"-race";
      first.createProject({id:race,name:race,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      assert.throws(()=>first.packDecisionWrite(()=>{
        assert.equal(first.db.prepare("SELECT project_id FROM model_budgets WHERE project_id=?").get(race),undefined);
        first.modelConnections.create(race,{provider:"ollama",endpoint:"http://127.0.0.1:11434",
          name:"Uncommitted",model:"fixture"},"owner");
        second.modelConnections.limits(race,{...limits,revision:0},"winner");
        first.modelConnections.limits(race,{...limits,revision:0,budgetMicros:900},"late");
      }),ModelRevisionConflict);
      const winner=second.modelConnections.summary(race);
      assert.equal(winner.budgetRevision,1);
      assert.equal(winner.budgetMicros,1000);
      assert.deepEqual(winner.connections,[]);
      assert.deepEqual(winner.audit.map(entry=>[entry.action,entry.actor]),[["limits","winner"]]);
      const changed = editTool(), disabled = editPeer();
      assert.deepEqual(events().map(e=>[e.actor,e.enabled,e.settingsRevision??e.updatedAt]),[
        ["builder",true,server.settingsRevision],["builder",true,peer.updatedAt],
        ["editor",false,changed.settingsRevision],["editor",false,disabled.updatedAt],
      ]);
      assert.throws(()=>first.packDecisionWrite(()=>{
        const id=String(server.id);
        const original=first.getMcpServerConnection(id,project)!;
        const patch={expectedSettingsRevision:original.settingsRevision};
        second.updateMcpServer(id,{...patch,name:"Accepted"},project,"accepted");
        first.updateMcpServer(id,{...patch,name:"Outdated"},project,"outdated");
      }),McpSettingsConflict);
      assert.equal(second.getMcpServerConnection(String(server.id),project)?.name,"Accepted");
      assert.deepEqual(events().slice(4).map(e=>e.actor),["accepted"]);
      runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope("default");
        assert.deepEqual(events(),[]);
      });
    } finally {
      first.close(); second.close();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  it("serializes credential deletion with draft creation and compensation changes across replicas", () => {
    const project = "undo-key-" + randomUUID().slice(0, 8);
    const credentialsKey = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-undo-key-"));
    const open = (suffix: string) => new AgatStore(":postgresql:", { ...storeOptions(project + suffix, dir), credentialsKey });
    const first = open("-a"), second = open("-b");
    const prepare = first.db.prepare.bind(first.db);
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const key = (name: string) => ({ name, type: "api_key" as const, data: { apiKey: "fixture" } });
      const id = String(first.createCredential(key("Write"), project).id);
      const before = first.createCredential(key("Undo"), project);
      const undoId = String(before.id);
      const position = { x: 0, y: 0 };
      const graph = (reverse?: string) => {
        const nodes = [
          { id: "start", type: "start" as const, name: "Start", position, config: {} },
          { id: "write", type: "http" as const, name: "Orders", position, config: {
            method: "POST" as const, url: "https://orders.invalid", headers: {}, body: "{}", timeoutSeconds: 10, credentialId: id,
            ...(reverse && { compensation: { method: "POST" as const, url: "https://orders.invalid/undo", headers: {},
              body: "{}", timeoutSeconds: 10, credentialId: reverse } }),
          } },
          { id: "end", type: "end" as const, name: "End", position, config: {} },
        ];
        return { nodes, edges: nodes.slice(1).map(({ id }, n) => ({
          id: "e" + n, source: nodes[n]!.id, target: id, branch: "default" as const,
        })) };
      };
      const compete = (operation: () => unknown) => assert.throws(() => second.atomic(() => {
        second.db.exec("SET LOCAL lock_timeout = '200ms'");
        operation();
      }), (error: unknown) => (error as { code?: string }).code === "55P03");
      const name = "Orders";
      let attachments = 0;
      first.db.prepare = sql => {
        if (sql.includes("INSERT INTO processes(")) {
          attachments++;
          compete(() => second.deleteCredential(id, project));
        }
        return prepare(sql);
      };
      const processId = String(first.createProcess({ name, graph: graph() }, project).id);
      first.db.prepare = prepare;
      assert.equal(attachments, 1);
      assert.throws(() => second.deleteCredential(id, project), /используются в процессе/);
      first.updateCredential(undoId, { ...key("Undo"), data: { apiKey: "fixture-two" } }, project);
      assert.throws(() => second.deleteCredential(undoId, project,
        { expectedUpdatedAt: String(before.updatedAt) }), /изменились/);
      first.db.prepare = sql => {
        if (/UPDATE processes\s+SET name/.test(sql)) {
          attachments++;
          compete(() => second.deleteCredential(undoId, project));
        }
        return prepare(sql);
      };
      assert.ok(first.updateProcess(processId, { name, graph: graph(undoId) }, project));
      first.db.prepare = prepare;
      assert.equal(attachments, 2);
      assert.throws(() => second.deleteCredential(undoId, project), /используются в процессе/);
      first.publishProcess(processId, project);
      first.updateProcess(processId, { name, graph: graph() }, project);
      assert.throws(() => second.deleteCredential(undoId, project), /опубликованной версии/);
      const removed = String(first.createCredential(key("Replacement"), project).id);
      const bind = () => second.updateProcess(processId, { name, graph: graph(removed) }, project);
      let attempts = 0;
      first.db.prepare = sql => {
        if (sql.includes("DELETE FROM credentials WHERE id")) {
          attempts++;
          compete(bind);
        }
        return prepare(sql);
      };
      assert.equal(first.deleteCredential(removed, project), true);
      assert.equal(attempts, 1);
      assert.throws(bind, /compensation credentials/);
      assert.ok(second.publishProcess(processId, project));
    } finally {
      first.db.prepare = prepare;
      first.close();
      second.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds the credential through MCP binding, re-binding and the last deletion check", () => {
    const project = "cred-lock-" + randomUUID().slice(0, 8);
    const credentialsKey = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-binding-"));
    const open = (side: string) => new AgatStore(":postgresql:", { ...storeOptions(project + side, dir), credentialsKey });
    const first = open("-a"), second = open("-b");
    const prepare = first.db.prepare.bind(first.db);
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const key = { name: "Contacts", type: "api_key" as const, data: { apiKey: "fixture" } };
      const credentialId = String(first.createCredential(key, project).id);
      const rotate = () => second.updateCredential(credentialId, { ...key,
        scope: { kind: "mcp", serverNamespaces: ["other"] } }, project);
      const compete = (operation: () => unknown) => assert.throws(() => second.atomic(() => {
        second.db.exec("SET LOCAL lock_timeout = '200ms'");
        operation();
      }), (error: unknown) => (error as { code?: string }).code === "55P03");
      const input = { name: "Contacts", namespace: "contacts", endpoint: "https://contacts.invalid", credentialId };
      let attempts = 0;
      first.db.prepare = sql => {
        if (sql.includes("INSERT INTO mcp_servers(")) {
          attempts++;
          compete(rotate);
        }
        return prepare(sql);
      };
      const id = String(first.createMcpServer(input, project).id);
      assert.throws(rotate, /namespace/);
      first.db.prepare = prepare;
      first.updateMcpServer(id, { credentialId: null }, project);
      assert.equal(first.getMcpServerConnection(id, project)!.credentialId, null);
      first.db.prepare = sql => {
        if (/UPDATE mcp_servers SET\s+name = \?, namespace/.test(sql)) {
          attempts++;
          compete(rotate);
        }
        return prepare(sql);
      };
      first.updateMcpServer(id, { credentialId }, project);
      assert.equal(attempts, 2);
      assert.throws(rotate, /namespace/);
      first.db.prepare = prepare;
      first.updateMcpServer(id, { credentialId: null }, project);
      // The other replica commits after a repeatable snapshot. Its shared
      // credential lock has already gone away, without changing the key row.
      for (const action of ["rotate", "remove"]) {
        assert.throws(() => second.packDecisionWrite(() => {
          assert.equal(second.getMcpServerConnection(id, project)!.credentialId, null);
          first.updateMcpServer(id, { credentialId }, project);
          assert.equal(second.getMcpServerConnection(id, project)!.credentialId, null);
          if (action === "rotate") rotate();
          else second.deleteCredential(credentialId, project);
        }), /READ COMMITTED/);
        assert.equal(second.getMcpServerConnection(id, project)!.credentialId, credentialId);
        assert.throws(rotate, /namespace/);
        assert.throws(() => second.deleteCredential(credentialId, project), /MCP/);
        first.updateMcpServer(id, { credentialId: null }, project);
      }
      first.db.prepare = sql => {
        if (sql.includes("DELETE FROM credentials WHERE id")) {
          attempts++;
          compete(() => second.updateMcpServer(id, { credentialId }, project));
        }
        return prepare(sql);
      };
      assert.equal(first.deleteCredential(credentialId, project), true);
      assert.equal(attempts, 3);
      assert.throws(() => second.updateMcpServer(id, { credentialId }, project), /не найдены/);
    } finally {
      first.db.prepare = prepare;
      second.close();
      first.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks stale MCP catalog writes on another PostgreSQL replica until an explicit refresh", () => {
    const project = "catalog-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-catalog-"));
    const key = randomUUID();
    const first = new AgatStore(":postgresql:", { ...storeOptions(project + "-a", dir), credentialsKey: key });
    const second = new AgatStore(":postgresql:", { ...storeOptions(project + "-b", dir), credentialsKey: key });
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const credential = { name: project, type: "api_key" as const, data: { apiKey: "fixture" } };
      const credentialId = String(first.createCredential(credential, project).id);
      const id = String(first.createMcpServer({ name: project, namespace: "remote", endpoint: "https://old.invalid", credentialId,
        defaultPolicy: "approval" }, project).id);
      const tools = normalizeCatalogTools("remote", [{ name: "read", inputSchema: { type: "object" }, description: "я".repeat(8000) }]);
      first.saveMcpCatalog(id, tools, 600_000, "private", first.getMcpServerConnection(id, project)!);
      assert.equal(second.dueMcpServerIds().includes(id), false);
      assert.deepEqual(second.getMcpServerConnection(id, project)!.catalog, tools);
      const installed = second.listMcpServers(project).find(server=>server.id===id)!;
      assert.equal((installed.connector as {version:string}).version,"agat.mcp.v1");
      const mismatched = [{ ...tools[0]!, publicName:"moved__read" }];
      assert.throws(()=>second.saveMcpCatalog(id,mismatched,600_000,"private"),/контракт/);
      assert.deepEqual(first.getMcpServerConnection(id, project)!.catalog, tools);
      first.db.prepare("UPDATE mcp_servers SET protocol_version = ? WHERE id = ?").run("unsupported",id);
      assert.deepEqual(second.getMcpServerConnection(id, project)!.catalog, []);
      assert.deepEqual(second.listMcpServers(project).find(server=>server.id===id)!.tools, []);
      first.db.prepare("UPDATE mcp_servers SET protocol_version = ? WHERE id = ?").run("2026-07-28",id);
      const v1 = JSON.stringify(tools.map(tool=>({catalogFormat:"complete.v1",...tool})));
      first.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(v1, id);
      assert.ok(second.dueMcpServerIds().includes(id));
      assert.deepEqual(second.getMcpServerConnection(id, project)!.catalog, []);
      first.db.prepare("UPDATE mcp_servers SET catalog_json = ? WHERE id = ?").run(JSON.stringify(tools), id);
      assert.ok(second.dueMcpServerIds().includes(id));
      const pending = second.getMcpServerConnection(id, project)!;
      assert.deepEqual(pending.catalog, []);
      first.updateMcpServer(id, { endpoint: "https://new.invalid" }, project);
      assert.throws(() => second.saveMcpCatalog(id, tools, 600_000, "private", pending), /изменён/);
      second.saveMcpCatalogError(id, "Stale failure", pending);
      const currentServer = () => {
        const [current] = first.listMcpServers(project);
        assert.ok(current);
        return current;
      };
      assert.equal(currentServer().lastError, null);
      assert.deepEqual(currentServer().tools, []);
      const updated = first.getMcpServerConnection(id, project)!;
      second.saveMcpCatalog(id, tools, 600_000, "private", updated);
      assert.throws(() => first.saveMcpCatalog(id, [], 600_000, "private", updated), /изменён/);
      second.saveMcpCatalogError(id, "broken\0response", first.getMcpServerConnection(id, project)!);
      assert.equal(currentServer().lastError, "Ошибка синхронизации MCP");
      assert.equal(first.db.prepare("SELECT last_error FROM mcp_servers WHERE id=?").get(id)!.last_error,
        "Ошибка синхронизации MCP");
      assert.equal(first.getMcpServerConnection(id, project)!.catalogFailed, true);
      first.saveMcpCatalog(id, tools, 60_000, "private", first.getMcpServerConnection(id, project)!);
      assert.equal(second.getMcpServerConnection(id, project)!.catalogFailed, false);
      const liveTool = () => runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        const [tool] = second.listMcpServers(project)[0]!.tools as { policy: string; credentialBlocked?: boolean }[];
        assert.ok(tool);
        return tool;
      });
      const scoped = { kind: "mcp" as const, serverNamespaces: ["remote"], toolPatterns: ["read"] };
      assert.equal(liveTool().policy, "approval");
      const version = () => String(second.listCredentials(project).find(item => item.id === credentialId)!.updatedAt);
      const openedAt = version();
      first.updateCredential(credentialId, { ...credential, expectedUpdatedAt: openedAt, scope: { ...scoped, risks: ["read"] } }, project);
      assert.notEqual(version(), openedAt);
      assert.throws(() => second.updateCredential(credentialId, { ...credential, expectedUpdatedAt: openedAt,
        scope: { kind: "project" } }, project), /Реквизиты изменились/);
      assert.equal(liveTool().policy, "deny");
      assert.equal(liveTool().credentialBlocked, true);
      assert.doesNotMatch(JSON.stringify(liveTool()), /toolPatterns|serverNamespaces|fixture/);
      // This tool has no trusted read annotation, whatever its name says.
      first.updateCredential(credentialId, { ...credential, scope: { ...scoped, risks: ["unknown"] } }, project);
      assert.equal(liveTool().policy, "approval");
      assert.equal(liveTool().credentialBlocked, undefined);
      const beforeRotation = first.getMcpServerConnection(id, project)!;
      assert.deepEqual(beforeRotation.catalog, tools);
      second.updateCredential(credentialId, { ...credential, data: { apiKey: "replacement" } }, project);
      assert.deepEqual(first.getMcpServerConnection(id, project)!.catalog, []);
      assert.throws(() => first.saveMcpCatalog(id, tools, 600_000, "private", beforeRotation), /изменён/);
      const read = first.getMcpServerConnection.bind(first);
      first.getMcpServerConnection = (serverId, scope) => {
        const snapshot = read(serverId, scope);
        first.getMcpServerConnection = read;
        second.saveMcpCatalogError(id, "New failure", snapshot!);
        return snapshot;
      };
      assert.throws(() => first.updateMcpServer(id, { name: "Stale" }, project), /изменились/);
      assert.equal(currentServer().lastError, "Ошибка синхронизации MCP");
      assert.equal(currentServer().name, project);
    } finally {
      first.close(); second.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps writes out of an agent replay and a safe process replay across PostgreSQL replicas", () => {
    const project = "again-" + randomUUID().slice(0, 8), key = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-agent-replay-"));
    const first = new AgatStore(":postgresql:", { ...storeOptions(project + "-a", dir), credentialsKey: key });
    const second = new AgatStore(":postgresql:", { ...storeOptions(project + "-b", dir), credentialsKey: key });
    let workerId: string | undefined;
    try {
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const server = first.createMcpServer({ name: project, namespace: "again", endpoint: "https://mcp.example/mcp",
        trustAnnotations: true, defaultPolicy: "auto" }, project);
      first.saveMcpCatalog(String(server.id), normalizeCatalogTools("again", [
        {name: "check", inputSchema: {type: "object"}, annotations: {readOnlyHint: true}},
        {name: "write", inputSchema: {type: "object"}, annotations: {idempotentHint: true}},
      ]), 600_000, "private");
      const agent = first.createAgent({name: project, role: "Test", systemPrompt: "Fixture", model: project}, project);
      workerId = first.registerNode({enrollmentToken: "test", name: project, platform: "test", models: [project],
        maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain}).id;
      const source = first.createRun({name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false}, project);
      const original = first.leaseNext(workerId)!;
      assert.equal(original.run.id, source.id);
      assert.ok(second.resolveMcpLeaseTool(workerId, original.leaseId, "again__write"));
      const started = first.beginMcpToolCall({nodeId: workerId, leaseId: original.leaseId, publicName: "again__write",
        clientCallId: "first", arguments: {}, approvalTtlSeconds: 300, executionTtlSeconds: 60})!.call;
      assert.equal(started.status, "waiting_approval");
      assert.deepEqual(second.listRunMcpActions(source.id, project)?.actions, []);
      assert.ok(second.approveMcpToolCall(started.callId, project, "operator", 90)?.execution);
      assert.equal(first.listRunMcpActions(source.id, project)?.actions[0]?.outcome, "executing");
      first.completeMcpToolCall(started.callId, {content: "test"});
      assert.equal(second.listRunMcpActions(source.id, project)?.actions[0]?.outcome, "response_received");
      assert.deepEqual(second.listRunMcpActions(source.id, project, started.callId), {actions: [], nextBefore: null});
      assert.equal(first.listRunMcpActions(source.id, "default"), null);
      assert.ok(first.db.prepare("SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_mcp_actions_run'").get());
      const check = second.beginMcpToolCall({nodeId: workerId, leaseId: original.leaseId, publicName: "again__check",
        clientCallId: "read-failure", arguments: {}, approvalTtlSeconds: 300, executionTtlSeconds: 60})!.call;
      assert.equal(check.status, "executing");
      first.failMcpToolCall(check.callId, "PRIVATE\0upstream");
      assert.equal(second.getMcpToolCallForLease(workerId, original.leaseId, check.callId)?.error,
        "Не удалось подтвердить результат HTTP-вызова MCP");
      const failures = second.db.prepare("SELECT data_json FROM events WHERE run_id=? AND type='mcp.call.failed'").all(source.id);
      assert.equal(failures.length, 1);
      assert.doesNotMatch(JSON.stringify(failures), /PRIVATE/);
      first.completeLease(workerId, original.leaseId, "Recorded");
      const retry = runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        return first.replayRun(source.id, {variants: [{name: "Comparison"}]}, project)!.runs[0]!;
      });
      const lease = second.leaseNext(workerId)!;
      assert.equal(lease.run.id, retry.id);
      assert.deepEqual(lease.mcpTools.map(tool => tool.publicName), ["again__check"]);
      assert.ok(first.resolveMcpLeaseTool(workerId, lease.leaseId, "again__check"));
      assert.equal(first.beginMcpToolCall({nodeId: workerId, leaseId: lease.leaseId, publicName: "again__write",
        clientCallId: "repeat", arguments: {}, approvalTtlSeconds: 300, executionTtlSeconds: 60}), null);
      second.completeLease(workerId, lease.leaseId, "Read only");
      assert.equal(first.getRun(retry.id, project)?.replayOfRunId, source.id);
      assert.deepEqual(second.db.prepare("SELECT id FROM mcp_tool_calls WHERE run_id = ?").all(retry.id), []);

      const process = first.createProcess({name: project, graph: {
        nodes: [{id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {}},
          {id: "work", type: "agent", name: "Agent", position: {x: 150, y: 0}, config: {agentId: String(agent.id)}},
          {id: "end", type: "end", name: "End", position: {x: 300, y: 0}, config: {}}],
        edges: [{id: "a", source: "start", target: "work", branch: "default"},
          {id: "b", source: "work", target: "end", branch: "default"}],
        requiredTools: ["again__check"],
      }}, project);
      first.publishProcess(String(process.id), project);
      const instance = first.startProcess(String(process.id), {input: "Process"}, project)!;
      const live = first.leaseNext(workerId)!;
      assert.equal(live.run.id, instance.runId);
      assert.ok(second.resolveMcpLeaseTool(workerId, live.leaseId, "again__write"));
      first.completeLease(workerId, live.leaseId, "Done");
      const safe = runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        return second.replayProcessInstance(String(instance.id), {mode: "safe"}, project)!;
      });
      const job = first.leaseNext(workerId)!;
      assert.equal(job.run.id, safe.runId);
      assert.deepEqual(job.mcpTools.map(tool => tool.publicName), ["again__check"]);
      assert.equal(second.resolveMcpLeaseTool(workerId, job.leaseId, "again__write"), null);
      assert.ok(second.resolveMcpLeaseTool(workerId, job.leaseId, "again__check"));
      second.completeLease(workerId, job.leaseId, "Read only");
      assert.equal(first.getRun(String(safe.runId), project)?.status, "completed");
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      first.close(); second.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("applies one MCP emergency switch to pending calls across both PostgreSQL projects", async () => {
    const suffix = randomUUID().slice(0, 8), name = "switch-" + suffix, key = randomUUID();
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-switch-"));
    const owner = new AgatStore(":postgresql:", { ...storeOptions(name, artifacts), credentialsKey: key });
    const previous = owner.getSetting("scheduler_mode") as "auto" | "parallel" | "sequential";
    const max = Number(owner.getSetting("global_max_concurrency"));
    const projects = [name + "-a", name + "-b"] as const;
    const pending: { project: string; id: string; run: string }[] = [];
    const cleanup: Array<() => void> = [];
    let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
    try {
      assert.equal(owner.getMcpEmergencyDenyState().enabled, false);
      owner.updateScheduler("parallel", 10);
      for (const project of projects) {
        owner.createProject({ id: project, name: project, homeRegion: cellRegion, residencyDomain: cellResidencyDomain });
        const server = owner.createMcpServer({ name: project, namespace: "approval",
          endpoint: "https://fixture.invalid/mcp", defaultPolicy: "approval" }, project);
        cleanup.push(() => owner.updateMcpServer(String(server.id), { enabled: false }, project));
        owner.saveMcpCatalog(String(server.id), normalizeCatalogTools("approval", [
          { name: "store", inputSchema: { type: "object" } },
        ]), 600_000, "private");
        const agent = owner.createAgent({ name: project, role: "Test", systemPrompt: "Fixture", model: project }, project);
        const worker = owner.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
          maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
        cleanup.push(() => owner.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker.id));
        const run = owner.createRun({ name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false }, project).id;
        cleanup.push(() => owner.cancelRun(run, project));
        const lease = owner.leaseNext(worker.id)!;
        assert.equal(lease.run.id, run);
        const { call } = owner.beginMcpToolCall({ nodeId: worker.id, leaseId: lease.leaseId, publicName: "approval__store",
          clientCallId: randomUUID(), arguments: {}, approvalTtlSeconds: 300, executionTtlSeconds: 60 })!;
        assert.equal(call.status, "waiting_approval");
        pending.push({ project, id: call.callId, run });
      }
      child = await startCoordinatorProcess(coordinatorProcessEnvironment(name + "-http", artifacts, {
        AGAT_ADMIN_TOKEN: key, AGAT_CREDENTIALS_KEY: key, AGAT_MCP_ENABLED: "true", AGAT_MCP_REFRESH_SECONDS: "300",
      }));
      const base = `http://127.0.0.1:${child.port}/api/v1/mcp`;
      const headers = (project: string) => ({ "content-type": "application/json", "x-agat-project-id": project, "x-agat-admin-token": key });
      const change = (project: string, enabled: boolean, expectedRevision?: string, origin = base) => fetch(origin + (enabled ? "/emergency-deny" : "/emergency-deny/release"), {
        method: "PUT", headers: headers(project), signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ enabled, reason: name, expectedRevision }),
      });
      const waiting = owner.db.prepare("SELECT id FROM mcp_tool_calls WHERE status = 'waiting_approval'").all();
      assert.deepEqual(waiting.map(row => String(row.id)).sort(), pending.map(row => row.id).sort());
      const result = await change(projects[0], true);
      if (result.status !== 200) assert.fail(`MCP switch returned ${result.status}: ${await result.text()}`);
      const state = await result.json();
      assert.equal(state.enabled, true);
      assert.equal(state.pendingCallsDenied, 2);
      for (const { project, id, run } of pending) {
        const read = await fetch(base + "/policy", { headers: headers(project), signal: AbortSignal.timeout(10_000) });
        assert.equal(read.status, 200);
        const saved = (await read.json()).emergencyDeny;
        assert.equal(saved.enabled, true);
        assert.equal(saved.reason, name);
        assert.equal(saved.revision, state.revision);
        const record = owner.db.prepare("SELECT status FROM mcp_tool_calls WHERE project_id = ? AND id = ?").get(project, id);
        assert.equal(record?.status, "rejected");
        const events = owner.db.prepare("SELECT data_json FROM events WHERE project_id = ? AND run_id = ? AND type = 'mcp.call.emergency_denied'")
          .all(project, run);
        assert.deepEqual(events.map(event => JSON.parse(String(event.data_json)).callId), [id]);
      }
      assert.match(state.revision, /^[0-9a-f]{64}$/);
      assert.equal((await change(projects[1], false)).status, 409);
      assert.equal((await change(projects[1], false, "bad")).status, 400);
      assert.equal(owner.getMcpEmergencyDenyState().revision, state.revision);
      const peer = await startCoordinatorProcess(coordinatorProcessEnvironment(name + "-peer", artifacts, {
        AGAT_ADMIN_TOKEN: key, AGAT_CREDENTIALS_KEY: key, AGAT_MCP_ENABLED: "true", AGAT_MCP_REFRESH_SECONDS: "300",
      }));
      const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
      const releases: Promise<Response>[] = [];
      try {
        await locker.connect();
        await locker.query("BEGIN");
        await locker.query("SELECT pg_advisory_xact_lock(867530907)");
        releases.push(change(projects[0], false, state.revision),
          change(projects[1], false, state.revision, `http://127.0.0.1:${peer.port}/api/v1/mcp`));
        await eventually(async () => {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          const blocked = await locker.query(`SELECT DISTINCT a.application_name FROM pg_stat_activity a
            JOIN pg_locks l ON a.pid = l.pid WHERE l.locktype = 'advisory' AND NOT l.granted
            AND a.application_name = ANY($1::text[])`, [[`agat-${name}-http-system`, `agat-${name}-peer-system`]]);
          return blocked.rowCount === 2;
        }, "Both coordinators must wait for the same emergency switch");
        await locker.query("COMMIT");
        const responses = await Promise.all(releases);
        assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
        const lifted = await responses.find(response => response.status === 200)!.json();
        assert.equal(lifted.enabled, false);
        assert.notEqual(lifted.revision, state.revision);
        const conflict = await responses.find(response => response.status === 409)!.json();
        assert.equal(conflict.code, "MCP_EMERGENCY_CONFLICT");
        assert.deepEqual(owner.getMcpEmergencyDenyState(), lifted);
      } finally {
        await locker.query("ROLLBACK").catch(() => undefined);
        await locker.end();
        await Promise.allSettled(releases);
        await peer.stop();
      }
    } finally {
      await child?.stop();
      try {
        const current = owner.getMcpEmergencyDenyState();
        if (current.enabled && current.reason === name) {
          owner.setMcpEmergencyDeny(false, "Fixture complete", { subject: "test", display: "Test" });
        }
        for (const release of cleanup.reverse()) release();
        owner.updateScheduler(previous, max);
      } finally {
        owner.close();
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    }
  });

  for (const phase of ["request", "rejection", "switch-first"] as const) {
    const timing = phase === "switch-first" ? "before a competing rejection" : "with an in-flight " + phase;
    it(`serializes an MCP emergency switch ${timing} on another replica`, async () => {
      const project = "pause-" + randomUUID().slice(0, 8), token = randomUUID();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-pause-"));
      const owner = new AgatStore(":postgresql:", { ...storeOptions(project, dir), credentialsKey: token });
      const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
      const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
      const requests: Promise<Response>[] = [];
      const cleanup: Array<() => void> = [];
      try {
        await locker.connect();
        assert.equal(owner.getMcpEmergencyDenyState().enabled, false);
        assert.equal(owner.db.prepare("SELECT id FROM mcp_tool_calls WHERE status = 'waiting_approval' LIMIT 1").get(), undefined);
        owner.createProject({ id: project, name: project, homeRegion: cellRegion, residencyDomain: cellResidencyDomain });
        for (const suffix of ["call", "switch"]) {
          children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(project + "-" + suffix, dir, {
            AGAT_ADMIN_TOKEN: token, AGAT_CREDENTIALS_KEY: token, AGAT_MCP_ENABLED: "true", AGAT_MCP_REFRESH_SECONDS: "300",
          })));
        }
        const server = owner.createMcpServer({ name: project, namespace: "pause",
          endpoint: "https://fixture.invalid/mcp", defaultPolicy: "approval" }, project);
        cleanup.push(() => owner.updateMcpServer(String(server.id), { enabled: false }, project));
        owner.saveMcpCatalog(String(server.id), normalizeCatalogTools("pause", [
          { name: "check", inputSchema: { type: "object" } },
        ]), 600_000, "private");
        const agent = owner.createAgent({ name: project, role: "Test", systemPrompt: "Fixture", model: project }, project);
        const worker = owner.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
          maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
        cleanup.push(() => owner.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker.id));
        const run = owner.createRun({ name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false }, project);
        cleanup.push(() => owner.cancelRun(run.id, project));
        const lease = owner.leaseNext(worker.id)!;
        assert.equal(lease.run.id, run.id);
        const call = { publicName: "pause__check", clientCallId: randomUUID(), arguments: {} };
        const admin = { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project };
        const base = `http://127.0.0.1:${children[0]!.port}/api/v1`;
        const ask = () => fetch(base + "/leases/" + lease.leaseId + "/mcp/tools/call", {
          method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify(call),
          headers: { "content-type": "application/json", authorization: "Bearer " + worker.token },
        });
        const waiting = async (suffix: string) => {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          const result = await locker.query(`WITH RECURSIVE chain(pid) AS (
            SELECT pg_backend_pid()
            UNION
            SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
          )
          SELECT 1 FROM pg_stat_activity JOIN chain USING (pid) WHERE application_name LIKE $1`,
          ["agat-" + project + "-" + suffix + "-%"]);
          return !!result.rowCount;
        };
        const deny = () => fetch(`http://127.0.0.1:${children[1]!.port}/api/v1/mcp/emergency-deny`, {
          method: "PUT", headers: admin, signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ enabled: true, reason: project }),
        });
        const reject = (id: string) => fetch(base + "/mcp/tool-calls/" + id + "/decision", {
          method: "POST", headers: admin, signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ decision: "reject", reason: "Operator" }),
        });
        const switchFirst = phase === "switch-first";
        let next = deny;
        let pendingId: string | undefined;
        await locker.query("BEGIN");
        if (phase === "request") {
          // Pause the claim after the policy read, before the first insert.
          await locker.query("SELECT id FROM mcp_servers WHERE id = $1 FOR UPDATE", [server.id]);
          requests.push(ask());
        } else {
          const response = await ask();
          assert.equal(response.status, 202);
          const pending = await response.json();
          assert.equal(pending.status, "waiting_approval");
          pendingId = pending.callId;
          if (switchFirst) {
            // Pause the switch with the call locked, before the event checks its foreign keys.
            await locker.query("LOCK TABLE events IN SHARE MODE");
            requests.push(deny());
            next = () => reject(pending.callId);
          } else {
            // Pause the operator after locking the pending row, before the vote commits.
            await locker.query("LOCK TABLE mcp_tool_call_approvals IN SHARE MODE");
            requests.push(reject(pending.callId));
          }
        }
        await eventually(() => waiting(switchFirst ? "switch" : "call"), "First handler did not reach the barrier");
        let completed = false;
        requests.push(next().then(response => { completed = true; return response; }));
        await eventually(async () => completed || await waiting(switchFirst ? "call" : "switch"),
          "Second handler did not reach the competing request");
        await locker.query("COMMIT");
        const [operation, change] = await Promise.all(switchFirst ? [requests[1]!, requests[0]!] : [requests[0]!, requests[1]!]);
        if (change.status !== 200) assert.fail(`Emergency switch returned ${change.status}: ${await change.text()}`);
        const expected = phase === "request" ? 202 : switchFirst ? 409 : 200;
        if (operation.status !== expected) assert.fail(`MCP ${phase} returned ${operation.status}: ${await operation.text()}`);
        const outcome = await operation.json();
        const id = pendingId ?? outcome.callId;
        const state = await change.json();
        assert.equal(state.enabled, true);
        assert.equal(owner.getMcpToolCallForLease(worker.id, lease.leaseId, id)?.status, "rejected");
        assert.equal(state.pendingCallsDenied, phase === "rejection" ? 0 : 1);
        const events = owner.db.prepare(`SELECT type, data_json FROM events WHERE project_id = ? AND run_id = ?
          AND type IN ('mcp.approval.rejected', 'mcp.call.emergency_denied')`).all(project, run.id);
        assert.deepEqual(events.map(event => [event.type, JSON.parse(String(event.data_json)).callId]),
          [[phase === "rejection" ? "mcp.approval.rejected" : "mcp.call.emergency_denied", id]]);
      } finally {
        await locker.query("ROLLBACK").catch(() => undefined);
        await locker.end();
        await Promise.allSettled(requests);
        await Promise.all(children.map(child => child.stop()));
        try {
          const current = owner.getMcpEmergencyDenyState();
          if (current.enabled && current.reason === project) {
            owner.setMcpEmergencyDeny(false, "Fixture complete", { subject: "test", display: "Test" });
          }
          for (const release of cleanup.reverse()) release();
        } finally {
          owner.close();
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    });
  }

  it("settles detached MCP work on SIGTERM before a restarted coordinator returns the same receipt", async () => {
    const project = "drain-" + randomUUID().slice(0, 8), key = randomUUID();
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-drain-mcp-"));
    const owner = new AgatStore(":postgresql:", { ...storeOptions(project, artifacts), credentialsKey: key });
    const start = (instance: string) => startCoordinatorProcess(coordinatorProcessEnvironment(project + instance, artifacts, {
      AGAT_ADMIN_TOKEN: key, AGAT_CREDENTIALS_KEY: key, AGAT_MCP_ENABLED: "true", AGAT_MCP_REFRESH_SECONDS: "300",
    }));
    let child: Awaited<ReturnType<typeof start>> | undefined;
    let workerId: string | undefined, runId: string | undefined, serverId: string | undefined;
    let finish!: () => void, admitted!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { admitted = resolve; });
    const tool = { name: "lookup", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } };
    const content = [{ type: "text", text: "Receipt " + randomUUID() }];
    let executions = 0;
    const upstream = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (message.method === "tools/call") {
        executions++;
        admitted();
        await release;
      }
      const result = message.method === "server/discover" ? {
        resultType: "complete", ttlMs: 600_000, cacheScope: "private", supportedVersions: [MCP_PROTOCOL_VERSION],
        capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "drain", version: "1.0.0" } },
      } : message.method === "tools/list" ? {
        resultType: "complete", ttlMs: 600_000, cacheScope: "private", tools: [tool],
      } : { resultType: "complete", content };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      const address = upstream.address();
      assert.ok(address && typeof address !== "string");
      owner.createProject({ id: project, name: project, homeRegion: cellRegion, residencyDomain: cellResidencyDomain });
      child = await start("-first");
      const server = owner.createMcpServer({ name: project, namespace: "drain",
        endpoint: `http://127.0.0.1:${address.port}/mcp`, allowInsecureHttp: true, trustAnnotations: true, defaultPolicy: "auto" }, project);
      serverId = String(server.id);
      owner.saveMcpCatalog(serverId, normalizeCatalogTools("drain", [tool]), 600_000, "private");
      const agent = owner.createAgent({ name: project, role: "Test", systemPrompt: "Fixture", model: project }, project);
      const worker = owner.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
        maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
      workerId = worker.id;
      runId = owner.createRun({ name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false }, project).id;
      const lease = owner.leaseNext(worker.id)!;
      assert.equal(lease.run.id, runId);
      const clientCallId = randomUUID();
      const invoke = (port: number, signal: AbortSignal) => fetch(`http://127.0.0.1:${port}/api/v1/leases/${lease.leaseId}/mcp/tools/call`, {
        method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${worker.token}` },
        body: JSON.stringify({ publicName: "drain__lookup", clientCallId, arguments: {} }),
      });
      const client = new AbortController();
      const { port } = child;
      const pending = invoke(port, client.signal).then(r => r.status, error => (error as Error).name);
      assert.equal(await within(Promise.race([started, pending]), 10_000, "Tool not started"), undefined);
      const call = owner.db.prepare("SELECT id, status FROM mcp_tool_calls WHERE lease_id = ? AND client_call_id = ?")
        .get(lease.leaseId, clientCallId)!;
      assert.equal(call.status, "executing");
      client.abort();
      assert.equal(await pending, "AbortError");
      assert.equal(child.signal(), true);
      // Observe actual listener shutdown while the synthetic upstream is
      // still blocked. A fixed delay would also pass before SIGTERM ran.
      await eventually(async () => {
        try {
          const health = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
            headers: { connection: "close" }, signal: AbortSignal.timeout(1000),
          });
          await health.arrayBuffer();
          return false;
        } catch (error) {
          return (error as { cause?: NodeJS.ErrnoException }).cause?.code === "ECONNREFUSED";
        }
      }, "Coordinator did not close its listener");
      assert.equal(await Promise.race([child.closed, delay(100, "waiting")]), "waiting");
      finish();
      assert.deepEqual(await within(child.closed, 5_000, "Coordinator did not finish MCP"), { code: 0, signal: null });
      const stored = owner.getMcpToolCallForLease(worker.id, lease.leaseId, String(call.id))!;
      assert.equal(stored.status, "completed");
      assert.deepEqual((stored.result as { content: unknown }).content, content);
      child = await start("-second");
      const response = await invoke(child.port, AbortSignal.timeout(5_000));
      assert.equal(response.status, 200);
      const replay = await response.json();
      assert.equal(replay.status, "completed");
      assert.equal(replay.callId, call.id);
      assert.deepEqual(replay.result, stored.result);
      assert.equal(executions, 1);
      const events = owner.db.prepare(`SELECT type, data_json FROM events
        WHERE project_id = ? AND run_id = ? AND type IN ('mcp.call.started', 'mcp.call.completed')
        ORDER BY id`).all(project, runId);
      assert.deepEqual(events.map(event => [event.type, JSON.parse(String(event.data_json)).callId]),
        [["mcp.call.started", call.id], ["mcp.call.completed", call.id]]);
      assert.deepEqual(await child.stop(), { code: 0, signal: null });
      child = undefined;
    } finally {
      finish();
      await child?.stop();
      upstream.closeAllConnections();
      upstream.close();
      try {
        if (serverId) owner.updateMcpServer(serverId, { enabled: false }, project);
        if (runId) owner.cancelRun(runId, project);
        if (workerId) owner.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      } finally {
        owner.close();
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    }
  });

  it("deduplicates MCP starts under contention without mixing arguments between two coordinator replicas", async () => {
    const suffix = randomUUID().slice(0, 8), project = "repeat-" + suffix, token = randomUUID();
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-repeat-"));
    const owner = new AgatStore(":postgresql:", { ...storeOptions(project, artifacts), credentialsKey: token });
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
    const received: unknown[] = [];
    let finish!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    const tools = [
      { name: "lookup", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } },
      { name: "review", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } },
      { name: "archive", inputSchema: { type: "object" as const }, annotations: { destructiveHint: true } },
    ];
    const upstream = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (message.method === "tools/call") {
        received.push(message.params.arguments);
        await release;
      }
      const result = message.method === "server/discover" ? {
        resultType: "complete", ttlMs: 60_000, cacheScope: "private", supportedVersions: [MCP_PROTOCOL_VERSION],
        capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "repeat", version: "1.0.0" } },
      } : message.method === "tools/list" ? {
        resultType: "complete", ttlMs: 600_000, cacheScope: "private", tools,
      } : { resultType: "complete", content: [{ type: "text", text: "One answer" }] };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    let workerId: string | undefined;
    let runId: string | undefined;
    const previous = owner.getSetting("scheduler_mode") as "auto" | "parallel" | "sequential";
    const max = Number(owner.getSetting("global_max_concurrency"));
    const extraRuns: string[] = [];
    try {
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      const address = upstream.address();
      assert.ok(address && typeof address !== "string");
      await locker.connect();
      owner.createProject({ id: project, name: project, homeRegion: cellRegion, residencyDomain: cellResidencyDomain });
      // Warm a transaction-local activity snapshot before either replica
      // connects, just like a poll that gets ahead of a fresh pool client.
      // The stage itself is created later by another connection.
      const begin = "BEGIN ISOLATION LEVEL READ COMMITTED";
      await locker.query(begin);
      await locker.query("SELECT count(*) FROM pg_stat_activity");
      let primed = true;
      const replicas = ["60", "900"];
      const applications = replicas.map(ttl => `agat-${project}-${ttl}-system`);
      for (const ttl of replicas) {
        children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(`${project}-${ttl}`, artifacts, {
          AGAT_ADMIN_TOKEN: token, AGAT_CREDENTIALS_KEY: token, AGAT_MCP_ENABLED: "true", AGAT_MCP_APPROVAL_TTL_SECONDS: ttl,
          AGAT_MCP_TOOL_STARTS_PER_MINUTE: "1",
        })));
      }
      const server = owner.createMcpServer({ name: project, namespace: "repeat",
        endpoint: `http://127.0.0.1:${address.port}/mcp`, allowInsecureHttp: true, trustAnnotations: true, defaultPolicy: "auto" }, project);
      owner.saveMcpCatalog(String(server.id), normalizeCatalogTools("repeat", tools), 600_000, "private");
      const agent = owner.createAgent({ name: project, role: "Test", systemPrompt: "Fixture", model: project }, project);
      const worker = owner.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
        maxConcurrency: 2, region: cellRegion, residencyDomain: cellResidencyDomain });
      workerId = worker.id;
      runId = owner.createRun({ name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false }, project).id;
      const lease = owner.leaseNext(worker.id)!;
      const invoke = async (index: number, publicName: string, clientCallId: string, args: unknown, leaseId = lease.leaseId) => {
        const response = await fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/leases/${leaseId}/mcp/tools/call`, {
          method: "POST", signal: AbortSignal.timeout(15_000),
          headers: { "content-type": "application/json", authorization: `Bearer ${worker.token}` },
          body: JSON.stringify({ publicName, clientCallId, arguments: args }),
        });
        return { status: response.status, data: await response.json() };
      };
      const compete = async (tool: string, key: string, values: unknown[], expire = false) => {
        if (!primed) await locker.query(begin);
        primed = false;
        const locked = await locker.query("SELECT id FROM stages WHERE lease_id = $1 FOR UPDATE", [lease.leaseId]);
        assert.equal(locked.rowCount, 1);
        const requests = values.map((args, index) => invoke(index, tool, key, args));
        try {
          await eventually(async () => {
            // The second session can wait on the first instead of us. Require
            // a stage claim from each distinct replica in our blocking chain.
            await locker.query("SELECT pg_stat_clear_snapshot()");
            const waiting = await locker.query(`WITH RECURSIVE waiters(pid) AS (
              SELECT pg_backend_pid()
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
              WHERE a.application_name = ANY($1::text[])
            )
            SELECT DISTINCT a.application_name FROM pg_stat_activity a JOIN waiters USING (pid)
            WHERE a.pid <> pg_backend_pid() AND a.query LIKE '%FROM stages s%' AND a.query LIKE '%FOR UPDATE OF s%'`,
            [applications]);
            return waiting.rows.length === requests.length;
          }, "MCP requests did not compete for the same stage");
          if (expire) await locker.query("UPDATE stages SET lease_expires_at = $1 WHERE lease_id = $2",
            [new Date(Date.now() - 1_000).toISOString(), lease.leaseId]);
        } finally { await locker.query("COMMIT"); }
        return requests;
      };
      const read = "repeat__lookup", write = "repeat__archive";
      const args = { key: "city", data: [1, { lat: 11, lon: 22 }] };
      assert.equal((await invoke(0, read, "same", null)).status, 400);
      assert.equal((await invoke(1, read, "a\0b", {})).status, 400);
      const matching = await compete(read, "same", [args, { data: [1, { lon: 22, lat: 11 }], key: "city" }]);
      // A duplicate can observe the active call while the only upstream response is blocked.
      const duplicate = await Promise.race(matching);
      finish();
      const pair = await Promise.all(matching);
      assert.equal(duplicate.status, 202, JSON.stringify(duplicate));
      assert.equal(duplicate.data.status, "executing");
      const completed = pair.find(reply => reply.status === 200)!;
      assert.equal(completed.data.status, "completed");
      assert.equal(completed.data.callId, duplicate.data.callId);
      assert.deepEqual(received, [args]);
      const replay = await invoke(1, read, "same", args);
      assert.equal(replay.data.callId, completed.data.callId);
      assert.deepEqual(replay.data.result, completed.data.result);
      assert.equal((await invoke(0, write, "same", args)).status, 409);
      for (const [index, tool] of [read, write].entries()) {
        const blocked = await invoke(index, tool, "blocked", {id:"city", options:[{apiToken:"sample-value"}]});
        assert.equal(blocked.status, 403);
        assert.equal(blocked.data.code, "MCP_TRANSFER_POLICY");
        assert.doesNotMatch(JSON.stringify(blocked.data), /apiToken|sample-value/);
      }
      assert.deepEqual(received, [args]);
      assert.equal(owner.db.prepare("SELECT id FROM mcp_tool_calls WHERE project_id=? AND client_call_id='blocked'").all(project).length, 0);
      const variants = [{ pageToken: "secret-one" }, { pageToken: "secret-two" }];
      const outcomes = await Promise.all(await compete(write, "conflict", variants));
      assert.deepEqual(outcomes.map(reply => reply.status).sort(), [202, 409]);
      const conflict = outcomes.find(reply => reply.status === 409)!;
      assert.equal(conflict.data.code, "MCP_CALL_CONFLICT");
      assert.doesNotMatch(JSON.stringify(conflict.data), /secret-|pageToken|callId|result|One answer/);
      const winner = outcomes.findIndex(reply => reply.status === 202);
      const pending = outcomes[winner]!.data;
      const retried = await invoke(1 - winner, write, "conflict", variants[winner]);
      assert.equal(retried.data.callId, pending.callId);
      assert.equal(retried.data.expiresAt, pending.expiresAt);
      assert.equal(owner.db.prepare("SELECT id FROM events WHERE project_id = ? AND type = 'mcp.approval.requested'").all(project).length, 1);
      assert.equal(owner.db.prepare("SELECT id FROM events WHERE project_id = ? AND type = 'mcp.call.started'").all(project).length, 1);
      assert.throws(()=>owner.deleteMcpServer(String(server.id), project), /активными/);
      owner.cancelMcpToolCallForLease(worker.id, lease.leaseId, pending.callId);
      // Hold the server update across the last admission check. A call
      // chosen from the old catalog must not reach INSERT or the tool.
      const waitForServerLock = async () => {
        await eventually(async () => {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          const blocked = await locker.query(`SELECT pid FROM pg_stat_activity
            WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND application_name=ANY($1::text[])
            AND query LIKE '%FROM mcp_servers%' AND (query LIKE '%FOR SHARE%' OR query LIKE '%FOR NO KEY UPDATE%')`, [applications]);
          return blocked.rows.length === 1;
        }, "Admission did not wait for the server edit");
      };
      await locker.query(begin);
      await locker.query("UPDATE mcp_servers SET enabled=0 WHERE project_id=$1 AND id=$2", [project,server.id]);
      const stale = invoke(0, read, "stale-server", args);
      try {
        await waitForServerLock();
      } finally { await locker.query("COMMIT"); }
      assert.equal((await stale).status, 400);
      assert.equal(owner.db.prepare("SELECT id FROM mcp_tool_calls WHERE lease_id = ?").all(lease.leaseId).length, 2);
      assert.equal(received.length, 1);
      owner.updateMcpServer(String(server.id), {enabled:true}, project);
      assert.equal(owner.deleteMcpServer(String(server.id), project), true);
      assert.equal(owner.getMcpServerConnection(String(server.id), project)?.enabled, false);
      assert.equal((await invoke(1, read, "after-delete", args)).status, 400);
      owner.updateMcpServer(String(server.id), {enabled:true}, project);
      const late = await Promise.all(await compete(read, "late", [args, args], true));
      assert.deepEqual(late.map(reply => reply.status), [400, 400]);
      assert.equal(owner.db.prepare("SELECT id FROM mcp_tool_calls WHERE lease_id = ?").all(lease.leaseId).length, 2);
      assert.equal(received.length, 1);

      // Use a fresh run. Maintenance can clear an expired lease as soon
      // as the waiting transaction releases the stage lock.
      assert.ok(owner.cancelRun(runId, project));
      runId = owner.createRun({ name: project + "-wait", input: "Fixture", agentIds: [String(agent.id)], approvalRequired: false }, project).id;
      const waiting = owner.leaseNext(worker.id)!;
      assert.equal(waiting.run.id, runId);
      const deadline = Date.now() + 3000;
      assert.equal(Number(owner.db.prepare("UPDATE stages SET lease_expires_at=? WHERE lease_id=?")
        .run(new Date(deadline).toISOString(), waiting.leaseId).changes), 1);
      await locker.query(begin);
      await locker.query("SELECT id FROM mcp_servers WHERE project_id=$1 AND id=$2 FOR UPDATE", [project,server.id]);
      const expired = invoke(0, write, "expired-during-lock", args, waiting.leaseId);
      try {
        await waitForServerLock();
        await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now() + 30)));
      } finally { await locker.query("ROLLBACK"); }
      assert.equal((await expired).status, 400);
      assert.deepEqual(owner.db.prepare("SELECT id FROM mcp_tool_calls WHERE lease_id = ?").all(waiting.leaseId), []);
      assert.equal(received.length, 1);

      // Expire the old start and contend with distinct leases. Their stage
      // locks do not overlap, so the server has to serialize these claims.
      assert.ok(owner.cancelRun(runId, project));
      runId = undefined;
      owner.db.prepare("UPDATE mcp_tool_calls SET started_at=? WHERE id=?")
        .run(new Date(Date.now() - 120_000).toISOString(), completed.data.callId);
      owner.setMcpToolPolicy(String(server.id), "review", "approval", project);
      owner.updateScheduler("parallel", 2);
      const createLease = (name: string) => {
        const run = owner.createRun({name, input: "Fixture", agentIds: [String(agent.id)], approvalRequired: false}, project);
        extraRuns.push(run.id);
        const next = owner.leaseNext(worker.id);
        assert.ok(next, "each test run needs its own lease");
        assert.equal(next.run.id, run.id);
        return next.leaseId;
      };
      const leases = [createLease("first"), createLease("second")];
      const contend = async <T>(start: () => Promise<T>, sessions = applications) => {
        await locker.query(begin);
        await locker.query("SELECT id FROM mcp_servers WHERE project_id=$1 AND id=$2 FOR UPDATE", [project,server.id]);
        const requests = start();
        try {
          await eventually(async () => {
            await locker.query("SELECT pg_stat_clear_snapshot()");
            // The tenant connection cannot expose its query to the system
            // role. Check its lock on the server table and the wait chain.
            const blocked = await locker.query(`WITH RECURSIVE waiters(pid) AS (
              SELECT pg_backend_pid()
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid=ANY(pg_blocking_pids(a.pid))
              WHERE a.application_name=ANY($1::text[])
            )
            SELECT DISTINCT a.application_name FROM pg_stat_activity a
              JOIN waiters USING(pid) JOIN pg_locks l USING(pid)
            WHERE a.pid <> pg_backend_pid() AND l.relation='mcp_servers'::regclass
              AND l.mode='RowShareLock' AND l.granted`, [sessions]);
            return blocked.rows.length === 2;
          }, "Both coordinators must be waiting for the same admission slot");
        } finally { await locker.query("COMMIT"); }
        return requests;
      };
      const results = await contend(() => Promise.all(
        leases.map((id, index) => invoke(index, read, "race-" + index, { index }, id)),
      ));
      assert.deepEqual(results.map(r => r.data.status).sort(), ["completed", "rejected"]);
      const denied = results.findIndex(r => r.data.status === "rejected");
      const deniedCall = results[denied]!.data;
      assert.match(deniedCall.error, /лимит запусков/);
      assert.equal(owner.db.prepare("SELECT started_at FROM mcp_tool_calls WHERE id=?").get(deniedCall.callId)?.started_at, null);
      assert.equal(received.length, 2);
      const waitingCall = await invoke(denied, "repeat__review", "retry-vote", args, leases[denied]!);
      assert.equal(waitingCall.data.status, "waiting_approval");
      const callId = waitingCall.data.callId;
      const vote = (id = callId) => fetch(`http://127.0.0.1:${children[1 - denied]!.port}/api/v1/mcp/tool-calls/${id}/decision`, {
        method: "POST", signal: AbortSignal.timeout(15_000),
        headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project },
        body: JSON.stringify({decision: "approve"}),
      });
      const limited = await vote();
      const body = await limited.json();
      assert.equal(limited.status, 429, JSON.stringify(body));
      assert.equal(body.code, "MCP_START_LIMIT");
      assert.ok(body.retryAfterSeconds > 0 && body.retryAfterSeconds <= 60);
      assert.equal(limited.headers.get("retry-after"), String(body.retryAfterSeconds));
      assert.equal(owner.db.prepare("SELECT call_id FROM mcp_tool_call_approvals WHERE call_id=?").all(callId).length, 0);
      assert.equal(owner.db.prepare("SELECT expires_at FROM mcp_tool_calls WHERE id=?").get(callId)?.expires_at, waitingCall.data.expiresAt);
      assert.equal(received.length, 2);
      owner.db.prepare("UPDATE mcp_tool_calls SET started_at=? WHERE id=?")
        .run(new Date(Date.now() - 120_000).toISOString(), results[1 - denied]!.data.callId);
      const approved = await vote();
      assert.equal(approved.status, 200);
      assert.equal((await approved.json()).status, "completed");
      assert.equal(received.length, 3);
      owner.db.prepare("UPDATE mcp_tool_calls SET started_at=? WHERE id=?")
        .run(new Date(Date.now() - 120_000).toISOString(), callId);

      // A final vote and a direct call must contend for that same slot.
      const another = await invoke(denied, "repeat__review", "vote-race", args, leases[denied]!);
      assert.equal(another.data.status, "waiting_approval");
      const mixedId = another.data.callId;
      const [automatic, finalVote] = await contend(() => Promise.all([
        invoke(denied, read, "direct-race", args, leases[1 - denied]!),
        vote(mixedId),
      ]), [applications[denied]!, `agat-${project}-${replicas[1 - denied]}-tenant`]);
      const decision = await finalVote.json();
      if (automatic.data.status === "completed") {
        assert.equal(finalVote.status, 429);
        assert.equal(decision.code, "MCP_START_LIMIT");
        assert.equal(owner.getMcpToolCallForLease(worker.id, leases[denied]!, mixedId)?.approvalCount, 0);
        owner.cancelMcpToolCallForLease(worker.id, leases[denied]!, mixedId);
      } else {
        assert.equal(automatic.data.status, "rejected");
        assert.match(automatic.data.error, /лимит запусков/);
        assert.equal(finalVote.status, 200);
        assert.equal(decision.status, "completed");
      }
      assert.equal(received.length, 4);
      owner.db.prepare("UPDATE mcp_tool_calls SET started_at=? WHERE id=?")
        .run(new Date(Date.now() - 120_000).toISOString(), finalVote.ok ? mixedId : automatic.data.callId);

      // The last event INSERT may block after the slot and call have been
      // written. An expired lease must roll back both, leaving a usable slot.
      const end = Date.now() + 3000;
      assert.equal(Number(owner.db.prepare("UPDATE stages SET lease_expires_at=? WHERE lease_id=?")
        .run(new Date(end).toISOString(), leases[denied]!).changes), 1);
      await locker.query(begin);
      await locker.query("LOCK TABLE events IN SHARE MODE");
      const stalled = invoke(denied, read, "stalled", args, leases[denied]!);
      try {
        await eventually(async () => {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          const blocked = await locker.query(`SELECT pid FROM pg_stat_activity
            WHERE application_name=$1 AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
            AND query LIKE '%INSERT INTO events%'`, [applications[denied]]);
          return blocked.rows.length === 1;
        }, "The new call must be waiting to write its admission event");
        await new Promise(resolve => setTimeout(resolve, Math.max(0, end - Date.now() + 30)));
      } finally { await locker.query("ROLLBACK"); }
      assert.equal((await stalled).status, 400);
      assert.equal(owner.db.prepare("SELECT id FROM mcp_tool_calls WHERE project_id=? AND client_call_id='stalled'").get(project), undefined);
      assert.equal(received.length, 4);
      assert.equal((await invoke(1 - denied, read, "next", args, leases[1 - denied]!)).data.status, "completed");
      assert.equal(received.length, 5);
    } finally {
      finish();
      await locker.end();
      await Promise.all(children.map(child => child.stop()));
      upstream.closeAllConnections();
      upstream.close();
      try {
        owner.updateScheduler(previous, max);
        for (const id of extraRuns) owner.cancelRun(id, project);
        // The expired read lease is retryable. Do not leave its job for a later wildcard worker.
        if (runId) {
          assert.ok(owner.cancelRun(runId, project));
          assert.equal(owner.db.prepare("SELECT status FROM runs WHERE id = ?").get(runId)?.status, "cancelled");
        }
        if (workerId) owner.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      } finally {
        owner.close();
      }
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("serializes MCP decisions and keeps the original deadline across real coordinator replicas", async () => {
    const suffix = randomUUID().slice(0, 8), project = "vote-" + suffix, token = randomUUID();
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-votes-"));
    const first = new AgatStore(":postgresql:", { ...storeOptions("votes-" + suffix, artifacts), credentialsKey: token });
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
    let workerId: string | undefined;
    try {
      await locker.connect();
      first.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      for (const ttl of ["60", "900"]) {
        children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(`votes-${suffix}-${ttl}`, artifacts, {
          AGAT_ADMIN_TOKEN: token, AGAT_CREDENTIALS_KEY: token, AGAT_MCP_ENABLED: "true", AGAT_MCP_APPROVAL_TTL_SECONDS: ttl,
        })));
      }
      const api = (index: number, path: string, body?: unknown, tenant = project) =>
        fetch(`http://127.0.0.1:${children[index]!.port}/api/v1${path}`, {
          method: body ? "POST" : "GET", signal: AbortSignal.timeout(15_000),
          headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": tenant },
          body: body ? JSON.stringify(body) : undefined,
        });
      const server = first.createMcpServer({ name: "Voting", namespace: "voting", endpoint: "http://127.0.0.1:1/mcp",
        allowInsecureHttp: true, trustAnnotations: true, defaultPolicy: "auto" }, project);
      first.saveMcpCatalog(String(server.id), normalizeCatalogTools("voting", [{ name: "archive",
        description: "Synthetic", inputSchema: { type: "object" }, annotations: { destructiveHint: true } }]), 600_000, "private");
      const agent = first.createAgent({ name: "Votes", role: "Test", systemPrompt: "Fixture", model: project }, project);
      const worker = first.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
        maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
      workerId = worker.id;
      first.createRun({ name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false }, project);
      const lease = first.leaseNext(worker.id)!;
      const resolved = first.resolveMcpLeaseTool(worker.id, lease.leaseId, "voting__archive")!;
      assert.equal(resolved.decision.approvals, 2);
      const createCall = () => first.beginMcpToolCall({
        nodeId: worker.id, leaseId: lease.leaseId, publicName: "voting__archive", clientCallId: randomUUID(),
        arguments: {}, approvalTtlSeconds: 300, executionTtlSeconds: 60,
      })!.call;
      const call = createCall();
      const route = `/mcp/tool-calls/${call.callId}/decision`;
      const rejection = { decision: "reject", reason: "Synthetic" };
      assert.equal((await api(0, route, rejection, "default")).status, 404);
      for (const i of [0, 1]) {
        const response = await api(i, "/approvals");
        assert.equal(response.status, 200);
        assert.equal((await response.json()).approvals[0].expiresAt, call.expiresAt);
      }
      // Both HTTP handlers can read a pending call before either one commits.
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM mcp_tool_calls WHERE id = $1 FOR UPDATE", [call.callId]);
      const waitForHandlers = (count: number, pattern = `agat-votes-${suffix}-%-tenant`) => eventually(async () => {
        await locker.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await locker.query(`
          SELECT DISTINCT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
          WHERE NOT l.granted AND a.application_name LIKE $1
        `, [pattern]);
        return waiting.rows.length === count;
      }, "HTTP handlers did not reach the competing row locks");
      const votes = [0, 1].map(i => api(i, route, rejection));
      await waitForHandlers(2);
      await locker.query("COMMIT");
      const statuses = (await Promise.all(votes)).map(r => r.status).sort();
      assert.deepEqual(statuses, [200, 409]);
      const events = first.db.prepare("SELECT type, data_json FROM events WHERE project_id = ?").all(project);
      assert.equal(events.filter(e => e.type === "mcp.approval.rejected").length, 1);
      const audit = events.filter(e => e.type === "approval.decision.recorded");
      assert.equal(audit.length, 1);
      assert.equal(JSON.parse(String(audit[0]!.data_json)).snapshot.expiresAt, call.expiresAt);

      // The deadline changes while the handler is blocked, as when a lease is revoked.
      const late = createCall();
      await locker.query("BEGIN");
      await locker.query("UPDATE mcp_tool_calls SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1_000).toISOString(), late.callId]);
      const decision = api(1, `/mcp/tool-calls/${late.callId}/decision`, rejection);
      await waitForHandlers(1);
      await locker.query("COMMIT");
      assert.equal((await decision).status, 409);
      assert.equal(first.db.prepare("SELECT * FROM mcp_tool_call_approvals WHERE call_id = ?").all(late.callId).length, 0);
      await Promise.all([api(0, "/approvals"), api(1, "/approvals")]);
      assert.equal(first.db.prepare("SELECT id FROM events WHERE project_id = ? AND type = 'mcp.call.expired'").all(project).length, 1);

      // A timely renewal still holds the stage lock beyond its previous expiry.
      // The maintenance pass must not expire a call using the old lease snapshot.
      const renewed = createCall();
      const until = Date.now() + 800;
      first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
        .run(new Date(until).toISOString(), lease.leaseId);
      await locker.query("BEGIN");
      const renewal = await locker.query("UPDATE stages SET lease_expires_at = $1 WHERE lease_id = $2 AND lease_expires_at > $3",
        [new Date(Date.now() + 60_000).toISOString(), lease.leaseId, new Date().toISOString()]);
      assert.equal(renewal.rowCount, 1);
      await delay(Math.max(0, until - Date.now() + 10));
      assert.equal((await api(0, "/approvals")).status, 200);
      await locker.query("COMMIT");
      assert.equal(first.getMcpToolCallForLease(worker.id, lease.leaseId, renewed.callId)?.status, "waiting_approval");
      assert.equal(first.db.prepare("SELECT id FROM events WHERE project_id = ? AND type = 'mcp.call.expired'").all(project).length, 1);
      first.cancelMcpToolCallForLease(worker.id, lease.leaseId, renewed.callId);

      // Hold the vote INSERT *after* both SELECT FOR UPDATE and the TTL check.
      const stalled = createCall();
      const end = Date.now() + 1_500;
      first.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?")
        .run(new Date(end).toISOString(), stalled.callId);
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE mcp_tool_call_approvals IN SHARE MODE");
      const blocked = api(0, `/mcp/tool-calls/${stalled.callId}/decision`, rejection);
      await waitForHandlers(1);
      await delay(Math.max(0, end - Date.now() + 10));
      await locker.query("COMMIT");
      assert.equal((await blocked).status, 409);
      assert.equal(first.db.prepare("SELECT * FROM mcp_tool_call_approvals WHERE call_id = ?").all(stalled.callId).length, 0);
      assert.equal(first.db.prepare("SELECT id FROM events WHERE project_id = ? AND type = 'approval.decision.recorded'").all(project).length, 1);

      const critical = createCall();
      const firstVote = first.approveMcpToolCall(critical.callId, project, "subject-1", 10);
      assert.equal(firstVote?.call.expiresAt, critical.expiresAt);
      assert.equal(firstVote?.call.approvalCount, 1);
      assert.throws(() => first.approveMcpToolCall(critical.callId, project, "subject-1", 10), /другой approver/);
      const finalVote = first.approveMcpToolCall(critical.callId, project, "subject-2", 10);
      assert.equal(finalVote?.call.approvalCount, 2);
      assert.equal(finalVote?.call.status, "executing");
      assert.equal(finalVote?.call.expiresAt, undefined);
      first.completeMcpToolCall(critical.callId, { content: [] });

      const concurrent = createCall();
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM mcp_tool_calls WHERE id = $1 FOR UPDATE", [concurrent.callId]);
      const workers = ["subject-a", "subject-b"].map(subject => new Worker(new URL("./mcp-approval-replica.mjs", import.meta.url), {
        execArgv: [], workerData: {
          callId: concurrent.callId, project, subject,
          options: { ...storeOptions(`parallel-votes-${suffix}-${subject}`, artifacts), credentialsKey: token },
        },
      }));
      const results = Promise.all(workers.map(async worker => {
        const [[result], [code]] = await Promise.all([once(worker, "message"), once(worker, "exit")]);
        assert.equal(code, 0);
        return result;
      }));
      await Promise.all([
        results,
        waitForHandlers(2, `parallel-votes-${suffix}-%-system`).finally(() => locker.query("COMMIT")),
      ]);
      const votesByCount = (await results).sort((a, b) => a.call.approvalCount - b.call.approvalCount);
      assert.deepEqual(votesByCount.map(vote => [vote.call.status, vote.call.approvalCount, vote.claimed]),
        [["waiting_approval", 1, false], ["executing", 2, true]]);
      assert.deepEqual(votesByCount[1].call.approvers.sort(), ["subject-a", "subject-b"]);
      assert.equal(votesByCount[0].call.expiresAt, concurrent.expiresAt);
      first.completeMcpToolCall(concurrent.callId, { content: [] });
      const invoke = (index: number, publicName: string, clientCallId: string) =>
        fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/leases/${lease.leaseId}/mcp/tools/call`, {
          method: "POST", signal: AbortSignal.timeout(10_000),
          headers: { "content-type": "application/json", authorization: `Bearer ${worker.token}` },
          body: JSON.stringify({ publicName, clientCallId, arguments: {} }),
        });
      const beforeEdit = await invoke(0, "voting__archive", randomUUID());
      assert.equal(beforeEdit.status, 202);
      const originalCall = (await beforeEdit.json()).callId;
      first.saveMcpCatalog(String(server.id), normalizeCatalogTools("voting", [
        { name: "archive", description: "Changed", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
        { name: "added", inputSchema: { type: "object" } },
      ]), 600_000, "private");
      for (const index of [0, 1]) {
        for (const publicName of ["voting__archive", "voting__added"]) {
          const obsolete = await invoke(index, publicName, randomUUID());
          assert.equal(obsolete.status, 400);
          assert.match((await obsolete.json()).error, /не разрешён/);
        }
      }
      const changed = first.approveMcpToolCall(originalCall, project, "subject-1", 10)!;
      assert.equal(changed.call.status, "rejected");
      assert.equal(changed.call.approvalCount, 0);
      assert.equal(changed.execution, null);
      first.failLease(worker.id, lease.leaseId, "End synthetic voting test");

      for (const [round, target] of [concurrent, critical].entries()) {
        if (round === 1) {
          const repeatable = new URL(tenantUrl);
          repeatable.searchParams.set("options", "-cdefault_transaction_isolation=repeatable\\ read");
          const probe = new pg.Client({connectionString: repeatable.href});
          await probe.connect();
          try {
            assert.equal((await probe.query("SHOW transaction_isolation")).rows[0].transaction_isolation, "repeatable read");
          } finally { await probe.end(); }
          for (const index of [0, 1]) {
            children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(`votes-${suffix}-rr-${index}`, artifacts, {
              AGAT_ADMIN_TOKEN: token, AGAT_CREDENTIALS_KEY: token, AGAT_POSTGRES_TENANT_URL: repeatable.href,
            })));
          }
        }
        const invokeReconciliation = (index: number, path: string, body?: unknown, tenant = project) =>
          api(round * 2 + index, path, body, tenant);
        const reconcile = `/mcp/tool-calls/${target.callId}/reconcile`;
        const observations = ["applied", "not_applied"].map(outcome => ({runId: lease.run.id, outcome, evidence: "target_log"}));
        assert.equal((await invokeReconciliation(0, reconcile, observations[0], "default")).status, 404);
        await locker.query("BEGIN");
        await locker.query("SELECT id FROM mcp_tool_calls WHERE id = $1 FOR UPDATE", [target.callId]);
        const answers = observations.map((body, i) => invokeReconciliation(i, reconcile, body));
        await waitForHandlers(2);
        await locker.query("COMMIT");
        const replies = await Promise.all(answers);
        assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
        const winner = replies.findIndex(r => r.status === 200);
        const receipt = await replies[winner]!.json();
        assert.equal(receipt.outcome, observations[winner]!.outcome);
        const other = 1 - winner;
        const retry = await invokeReconciliation(other, reconcile, observations[winner]);
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), receipt);
        const history = await invokeReconciliation(other, `/runs/${lease.run.id}/mcp-actions`);
        assert.equal(history.status, 200);
        const item = (await history.json()).actions.find((row: {callId: string}) => row.callId === target.callId);
        assert.deepEqual(item.receipt, receipt);
        assert.equal(item.outcome, "response_received");
        const recorded = first.db.prepare("SELECT id FROM events WHERE run_id = ? AND type = 'mcp.call.reconciled'").all(lease.run.id);
        assert.equal(recorded.length, round + 1);
        assert.equal(first.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(target.callId)?.status, "completed");
      }
    } finally {
      await locker.end();
      await Promise.all(children.map(child => child.stop()));
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      first.close();
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("checks which agent version really ran across replicas with tools explicitly disabled", () => {
    const project = "steps-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-steps-"));
    const first = store(project + "-a", dir), second = store(project + "-b", dir);
    let workerId: string | undefined;
    try {
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const config = {name: "Author", role: "Author", systemPrompt: "Write", model: project};
      const author = first.createAgent(config, project);
      const worker = second.registerNode({name: project, platform: "test", models: [project], enrollmentToken: "test",
        region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      const process = first.createProcess({name: "Two steps", graph: {mcpToolAllowlist: [], nodes: [
        {id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {}},
        {id: "a", type: "agent", name: "Outline", position: {x: 200, y: 0}, config: {agentId: String(author.id)}},
        {id: "b", type: "agent", name: "Write", position: {x: 400, y: 0}, config: {agentId: String(author.id)}},
        {id: "end", type: "end", name: "End", position: {x: 600, y: 0}, config: {}},
      ], edges: [{id: "f", source: "start", target: "a", branch: "default"},
        {id: "g", source: "a", target: "b", branch: "default"}, {id: "h", source: "b", target: "end", branch: "default"}]}}, project);
      const id = String(process.id);
      first.publishProcess(id, project);
      const check = () => second.preflightProcess(id, {version: 1}, project)!;
      const original = check().fingerprint;
      for (const change of [true, false]) {
        const run = first.startProcess(id, {input: "write", version: 1, resultDestination: "history"}, project);
        assert.ok(run);
        const lease = second.leaseNext(worker.id)!;
        if (change) first.updateAgent(String(author.id), {...config, role: "Guest"}, project);
        second.completeLease(worker.id, lease.leaseId, "outline");
        if (change) first.updateAgent(String(author.id), config, project);
        const next = first.leaseNext(worker.id)!;
        assert.equal(next.agent.role, change ? "Guest" : "Author");
        second.completeLease(worker.id, next.leaseId, "done");
        assert.equal(first.getProcessInstance(String(run.id), project)?.status, "completed");
        assert.equal(check().fingerprint, original);
        assert.equal(check().verification?.instanceId, change ? undefined : run.id);
        if (!change) {
          first.db.prepare("UPDATE stages SET agent_snapshot_json = ? WHERE lease_id = ?").run("{", next.leaseId);
          assert.equal(check().scenarioVerified, false);
        }
      }
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      second.close(); first.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("matches an executed subprocess tool offer across replicas even after a policy round trip", () => {
    const project = "grant-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-grant-"));
    const first = store(project + "-a", dir), second = store(project + "-b", dir);
    let workerId: string | undefined;
    try {
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const agent = first.createAgent({name: "Reader", role: "Reader", systemPrompt: "Read", model: project}, project);
      const worker = second.registerNode({name: project, platform: "test", models: [project], enrollmentToken: "test",
        region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      const server = first.createMcpServer({name: "CRM", namespace: "crm", endpoint: "https://crm.invalid", defaultPolicy: "approval"}, project);
      first.saveMcpCatalog(String(server.id), normalizeCatalogTools("crm", [{name: "read", inputSchema: {type: "object"}}]), 600_000, "private");
      const start = {id: "start", type: "start" as const, name: "Start", position: {x: 0, y: 0}, config: {}};
      const end = {id: "end", type: "end" as const, name: "End", position: {x: 400, y: 0}, config: {}};
      const position = {x: 200, y: 0};
      const edges = [{id: "a", source: "start", target: "work", branch: "default" as const},
        {id: "b", source: "work", target: "end", branch: "default" as const}];
      const child = first.createProcess({name: "Child", graph: {nodes: [start,
        {id: "work", type: "agent", name: "Read", position, config: {agentId: String(agent.id)}}, end], edges}}, project);
      first.publishProcess(String(child.id), project);
      const parent = first.createProcess({name: "Parent", graph: {mcpToolAllowlist: [], nodes: [start,
        {id: "work", type: "subprocess", name: "Run", position, config: {subprocessProcessId: String(child.id),
          subprocessVersion: 1, subprocessInputTemplate: "{{ input }}"}}, end], edges}}, project);
      const id = String(parent.id);
      first.publishProcess(id, project);
      const check = () => second.preflightProcess(id, {version: 1}, project)!;
      const original = check().fingerprint;
      for (const changed of [true, false]) {
        const instance = first.startProcess(id, {input: "read", version: 1, resultDestination: "history"}, project);
        assert.ok(instance);
        if (changed) second.setMcpToolPolicy(String(server.id), "read", "deny", project);
        const lease = first.leaseNext(worker.id)!;
        assert.deepEqual(lease.mcpTools?.map(tool => tool.publicName), changed ? [] : ["crm__read"]);
        if (changed) second.setMcpToolPolicy(String(server.id), "read", "approval", project);
        second.completeLease(worker.id, lease.leaseId, "done");
        assert.equal(first.getProcessInstance(String(instance.id), project)?.status, "completed");
        assert.equal(check().fingerprint, original);
        assert.equal(check().verification?.instanceId, changed ? undefined : instance.id);
      }
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      second.close(); first.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("pins a node test before another replica can lease it and restores old contract replays", () => {
    const project = "node-test-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-node-test-"));
    const first = store(project + "-a", dir), second = store(project + "-b", dir);
    let workerId: string | undefined;
    try {
      first.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const author = first.createAgent({name: "Writer", role: "Writer", systemPrompt: "Write", model: project}, project);
      const worker = second.registerNode({name: project, platform: "test", models: [project], enrollmentToken: "test",
        region: cellRegion, residencyDomain: cellResidencyDomain});
      workerId = worker.id;
      let checked = false;
      const create = first.createRun.bind(first);
      first.createRun = (...args) => {
        const result = create(...args);
        // Interleave the two replicas between initial run creation and descriptor capture.
        assert.equal(second.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(result.id), undefined);
        assert.equal(second.leaseNext(worker.id), null);
        checked = true;
        return result;
      };
      const tested = first.testProcessNode({input: "July", node: {id: "n", name: "Check", type: "agent",
        position: {x: 0, y: 0}, config: {agentId: String(author.id), outputContract: "business-report.v1"}}}, project);
      first.createRun = create;
      assert.ok(checked);
      const initial = second.leaseNext(worker.id)!;
      assert.equal(initial.run.id, tested.runId);
      assert.match(initial.agent.systemPrompt, /business-report\.v1/);
      first.cancelRun(initial.run.id, project);
      const old = second.replayRun(initial.run.id, {}, project)!.runs[0]!.id;
      first.db.prepare("UPDATE stages SET activity_json = NULL WHERE run_id = ?").run(old);
      const replay = first.leaseNext(worker.id)!;
      assert.equal(replay.run.id, old);
      assert.match(String(second.db.prepare("SELECT activity_json FROM stages WHERE id = ?").get(replay.stage.id)?.activity_json),
        /business-report\.v1/);
      first.db.prepare("UPDATE stages SET activity_json = NULL WHERE run_id = ?").run(old);
      second.completeLease(worker.id, replay.leaseId, "Plain text");
      assert.equal(first.getRun(old, project)?.status, "failed");
      assert.equal(second.leaseNext(worker.id), null);
    } finally {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      second.close(); first.close(); fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("verifies a local evaluation receipt on another coordinator before allowing promotion", async t=>{
    const suffix=randomUUID().slice(0,8),project="receipt-"+suffix;
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-eval-"));
    const peer=http.createServer(async (req,res)=>{
      let body="";
      for await (const data of req) body+=data;
      const {model}=JSON.parse(body);
      const content=model==="judge" ? JSON.stringify({overallScore:93,rationale:"Checked"}) : "approved";
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({done:true,done_reason:"stop",model,message:{content}}));
    });
    peer.listen(0,"127.0.0.1");
    await once(peer,"listening");
    t.after(async()=>{
      peer.closeAllConnections();
      await new Promise<void>(resolve=>peer.close(()=>resolve()));
      fs.rmSync(dir,{recursive:true,force:true});
    });
    const address=peer.address();
    assert.ok(address && typeof address==="object");
    const endpoint="http://127.0.0.1:"+address.port;
    const replica=(id:string)=>new AgatStore(":postgresql:",{
      ...storeOptions(id+suffix,dir),modelEndpoints:[endpoint],
    });
    const a=replica("grade-a-"),b=replica("grade-b-");
    try {
      a.createProject({id:project,name:project});
      const {id,promptId}=runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const c=a.modelConnections.create(project,{provider:"ollama",model:"writer",endpoint,name:"Writer"},"admin");
        const writer={name:"Writer",role:"Editor",systemPrompt:"Check.",model:c.reference};
        const freeProject = ()=>b.modelCostWrite(()=>b.db.prepare(
          "SELECT id FROM projects WHERE id=? FOR NO KEY UPDATE SKIP LOCKED").all(project).length);
        assert.equal(freeProject(),1);
        const agentId=a.modelCostWrite(()=>{
          const agent=String(a.createAgent(writer,project).id);
          assert.equal(freeProject(),0);
          return agent;
        });
        a.modelCostWrite(()=>{
          assert.ok(a.updateAgent(agentId,{...writer,role:"Editor 2"},project));
          assert.equal(freeProject(),0);
        });
        assert.equal(freeProject(),1);
        const promptId=String(a.listPromptRegistry(project).find(p=>p.agentId===agentId)!.id);
        const datasetId=String(a.createEvalDataset({name:"Test",examples:["One","Two"].map(input=>({input,requiredTerms:["approved"]}))},project).id);
        const id=String(a.createEvalExperiment({name:"Test",promptId,datasetId,promptVersion:1,agentId,model:c.reference},project).id);
        return {id,promptId};
      });
      for (let i=0;i<2;i++) assert.equal((await runServerModel(b))?.reason,"lease.completed");
      const judge=runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const target=a.modelConnections.create(project,{provider:"ollama",model:"judge",endpoint,name:"Judge"},"admin");
        a.judgeEvalExperiment(id,{model:target.reference},project);
        return target;
      });
      for (let i=0;i<2;i++) assert.equal((await runServerModel(b))?.reason,"lease.completed");
      runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const overall=()=> (a.getEvalExperiment(id,project)!.gates as Record<string,unknown>).overall;
        assert.equal(overall(),"pass");
        const available = () => b.modelCostWrite(()=>[
          b.db.prepare("SELECT id FROM projects WHERE id=? FOR NO KEY UPDATE SKIP LOCKED").all(project).length,
          b.db.prepare("SELECT id FROM model_connections WHERE project_id=? FOR UPDATE SKIP LOCKED").all(project).length,
          b.db.prepare("SELECT id FROM model_calls WHERE project_id=? FOR UPDATE SKIP LOCKED").all(project).length,
          b.db.prepare("SELECT id FROM eval_experiment_items WHERE experiment_id=? FOR UPDATE SKIP LOCKED").all(id).length,
        ]);
        assert.deepEqual(available(),[1,2,4,2]);
        a.modelCostWrite(()=>{
          assert.ok(a.promotePrompt(promptId,{version:1,experimentId:id},project));
          assert.deepEqual(available(),[0,0,0,0]);
        });
        assert.deepEqual(available(),[1,2,4,2]);
        assert.equal(b.db.prepare("UPDATE model_calls SET status='failed_settled' WHERE project_id=? AND connection_id<>?")
          .run(project,judge.id).changes,2);
        assert.notEqual(overall(),"pass");
        assert.throws(()=>a.promotePrompt(promptId,{version:1,experimentId:id},project),/quality gate/);
        assert.equal(b.db.prepare("UPDATE model_calls SET status='settled' WHERE project_id=? AND connection_id<>?")
          .run(project,judge.id).changes,2);
        assert.equal(overall(),"pass");
        b.modelConnections.update(project,judge.id,{revision:1,enabled:true},"admin");
        assert.notEqual(overall(),"pass");
        assert.throws(()=>a.promotePrompt(promptId,{version:1,experimentId:id},project),/судьи изменились/);
        assert.equal(a.db.prepare("SELECT id FROM events WHERE type='prompt.promoted' AND project_id=?").all(project).length,1);
      });
      // Hold the first item as an activation would. A review of the last
      // one must wait before it takes that row, otherwise the two can deadlock.
      const locker=new pg.Client({connectionString:systemUrl,statement_timeout:10_000});
      let worker:Worker|undefined;
      try {
        await locker.connect();
        const {rows}=await locker.query("SELECT id FROM eval_experiment_items WHERE experiment_id=$1 ORDER BY id",[id]);
        assert.equal(rows.length,2);
        await locker.query("BEGIN");
        await locker.query("SELECT id FROM eval_experiment_items WHERE id=$1 FOR UPDATE",[rows[0].id]);
        const instance="grade-review-"+suffix;
        worker=new Worker(new URL("./eval-item-review-replica.mjs",import.meta.url),{
          execArgv:[],workerData:{options:{...storeOptions(instance,dir),modelEndpoints:[endpoint]},project,item:rows[1].id},
        });
        const done=Promise.all([once(worker,"message"),once(worker,"exit")]);
        let failure:unknown;
        void done.catch(error=>{failure=error;});
        await eventually(async()=>{
          if (failure) throw failure;
          await locker.query("SELECT pg_stat_clear_snapshot()");
          return (await locker.query(`SELECT pid FROM pg_stat_activity WHERE application_name=$1
            AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`,[instance+"-tenant"])).rowCount;
        },"a manual review should be waiting on the first item");
        assert.equal((await locker.query("SELECT id FROM eval_experiment_items WHERE id=$1 FOR UPDATE NOWAIT",
          [rows[1].id])).rowCount,1);
        await locker.query("COMMIT");
        const [[ok],[exit]]=await done;
        assert.equal(exit,0);
        assert.equal(ok,true);
        assert.equal((await locker.query("SELECT id FROM eval_reviews WHERE item_id=$1 AND kind='human'",
          [rows[1].id])).rowCount,1);
      } finally {
        await releaseResources(()=>locker.end(),()=>worker?.terminate());
      }
    } finally { a.close(); b.close(); }
  });

  it("isolates server model revisions and usage across project roles and coordinator replicas", async t => {
    const suffix = randomUUID().slice(0,8), project = "models-" + suffix;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-models-"));
    const peer=http.createServer((req,res)=>{
      req.resume();
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({done:true,done_reason:"stop",model:"diagnostic-assistant:latest",message:{content:"Done"}}));
    });
    peer.listen(0,"127.0.0.1");
    await once(peer,"listening");
    t.after(async()=>{
      peer.closeAllConnections();
      await new Promise<void>(resolve=>peer.close(()=>resolve()));
    });
    const address=peer.address();
    assert.ok(address && typeof address==="object");
    const endpoint="http://127.0.0.1:"+address.port;
    const replica = (id: string) => new AgatStore(":postgresql:",{
      ...storeOptions(id + suffix,artifacts),modelEndpoints:[endpoint],
    });
    const a = replica("provider-a-"), b = replica("provider-b-");
    try {
      a.createProject({id:project,name:project});
      const c = runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        const created = a.modelConnections.create(project,{name:"server",endpoint,provider:"ollama",model:"alpha"},"owner");
        a.modelConnections.limits(project,{budgetMicros:1000,runMicros:100},"owner");
        const agent = a.createAgent({name:"writer",role:"editor",systemPrompt:"Edit",model:created.reference},project);
        a.createRun({name:"draft",input:"Hello",agentIds:[String(agent.id)],approvalRequired:false},project);
        return created;
      });
      assert.equal(b.modelConnections.resolve(project,c.reference).model,"alpha");
      const lease = b.leaseServerModel();
      assert.equal(lease?.agent.model,c.reference+":1");
      assert.equal(a.leaseServerModel(),null);
      a.modelConnections.update(project,c.id,{revision:1,enabled:false},"owner");
      await assert.rejects(b.modelConnections.execute(lease!,AbortSignal.timeout(1000)),/отключено/);
      b.failLease("__agat_server_models__", lease!.leaseId, "disabled");
      const updated = a.modelConnections.update(project, c.id, {
        revision: 2, enabled: true, contextWindow: 1024, maxTokens: 512,
      }, "owner");
      assert.equal(updated.revision, 3);
      assert.equal(b.modelConnections.resolve(project, c.reference).contextWindow, 1024);
      assert.throws(() => b.modelConnections.update(project, c.id, { revision: 2, maxTokens: 128 }, "other"), /версию/);
      const oversized = a.createAgent({ name: "Long", role: "Test", systemPrompt: "Check", model: c.reference }, project);
      const tooLong = a.createRun({ name: "Too long", input: "x".repeat(2048), agentIds: [String(oversized.id)],
        approvalRequired: false }, project);
      assert.equal((await runServerModel(b))?.reason, "lease.failed");
      const row = a.db.prepare("SELECT status, attempt FROM stages WHERE run_id = ?").get(tooLong.id);
      assert.equal(row?.status, "failed");
      assert.equal(Number(row?.attempt), 1);
      const rejected = a.db.prepare("SELECT data_json FROM events WHERE type='stage.failed' AND run_id=?").get(tooLong.id);
      assert.equal(JSON.parse(String(rejected?.data_json)).contextLimit, "model_input");
      assert.equal(a.modelConnections.summary(project).calls.length, 0);
      assert.equal(a.leaseServerModel(), null);
      const configured=a.modelConnections.create(project,{name:"Edited",endpoint,provider:"ollama",
        model:"diagnostic-assistant:latest"},"owner");
      const local=a.createAgent({name:"Editor",role:"Writer",systemPrompt:"Draft",model:configured.reference},project);
      const run=a.createRun({name:"Short",input:"Hello",agentIds:[String(local.id)],approvalRequired:false},project);
      assert.equal((await runServerModel(b))?.reason,"lease.completed");
      const manifest=a.getRunTrace(run.id,project)!.manifest as {stages:Array<{serverModel?:unknown}>};
      assert.deepEqual(manifest.stages[0]?.serverModel,{
        version:1,connectionId:configured.id,revision:1,adapter:"ollama",local:true,requestedModel:configured.model,
        reportedModel:"diagnostic-assistant:latest",reportedProvider:null,answerFormat:"text",routing:null,
      });
      runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        assert.deepEqual(b.getRunTrace(run.id,project)?.manifest,manifest);
      });
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope("default");
        assert.equal(b.getRunTrace(run.id,project),null);
        assert.deepEqual(b.modelConnections.list(project), []);
        assert.equal(b.modelConnections.summary(project).budgetMicros,0);
        assert.equal(b.modelConnections.summary(project).audit.length,0);
      });
    } finally { a.close(); b.close(); fs.rmSync(artifacts,{recursive:true,force:true}); }
  });

  it("locks a stage catalog lookup before the generation reservation on separate replicas",()=>{
    const suffix=randomUUID().slice(0,8),project="routes-"+suffix;
    const artifacts=fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-routes-"));
    const credentialsKey=randomUUID();
    const replica=(id:string)=>new AgatStore(":postgresql:",{
      ...storeOptions(id+suffix,artifacts),credentialsKey,modelEndpoints:["https://openrouter.ai/api/v1"],
    });
    const a=replica("catalog-a-"),b=replica("catalog-b-");
    try {
      a.createProject({id:project,name:project});
      const {c,run}=runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const c=a.modelConnections.create(project,{name:"Routes",model:"org/writer",provider:"openrouter",upstream:"vendor",
          budgetMicros:50000,apiKey:"synthetic-catalog-key",answerFormat:"json_schema",inputMicros:1,outputMicros:1},"owner");
        a.modelConnections.limits(project,{budgetMicros:50000,runMicros:25000},"owner");
        const draft={agent:{name:"writer",role:"editor",systemPrompt:"Edit",model:c.reference},revision:1,sample:"Hello"};
        const checkSha256=a.checkAgentModel(draft,project).checkSha256;
        b.modelCostWrite(()=>{
          assert.ok(b.db.prepare("SELECT project_id FROM model_budgets WHERE project_id=? FOR UPDATE").get(project));
          assert.throws(()=>a.createCheckedAgent({draft,checkSha256},project),ModelRevisionConflict);
        });
        const agent=a.createCheckedAgent({draft,checkSha256},project);
        const run=a.createRun({name:"draft",input:"Hello",agentIds:[String(agent.id)],approvalRequired:false,
          publicModelContext:[c.reference+":1"]},project);
        return {c,run};
      });
      const lease=b.leaseServerModel()!;
      assert.equal(lease.run.id,run.id);
      const unlocked=()=>[
        a.db.prepare("SELECT id FROM model_connections WHERE id=? FOR NO KEY UPDATE SKIP LOCKED").get(c.id),
        a.db.prepare("SELECT id FROM stages WHERE id=? FOR NO KEY UPDATE SKIP LOCKED").get(lease.stage.id),
        a.db.prepare("SELECT run_id FROM model_approvals WHERE run_id=? FOR NO KEY UPDATE SKIP LOCKED").get(run.id),
      ].map(Boolean);
      assert.deepEqual(unlocked(),[true,true,true]);
      let observed=false;
      b.withModelHttp(project,c,lease,()=>{
        assert.deepEqual(unlocked(),[false,false,false]);
        observed=true;
      },"catalog");
      assert.equal(observed,true);
      assert.deepEqual(unlocked(),[true,true,true]);
      assert.throws(()=>b.withModelHttp(project,c,lease,()=>assert.fail("missing reservation")),/подтвердить условия/);
      assert.equal(a.modelConnections.summary(project).calls.length,0);
      b.failLease(EXECUTOR,lease.leaseId,"test");
    } finally {a.close();b.close();fs.rmSync(artifacts,{recursive:true,force:true});}
  });

  it("isolates server model archival from concurrent rotation and restoration", async () => {
    const project = "archive-" + randomUUID().slice(0,8), token = randomUUID(), key = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-model-archive-"));
    const endpoint = "http://127.0.0.1:11434";
    const owner = new AgatStore(":postgresql:",{...storeOptions(project,dir),credentialsKey:key,modelEndpoints:[endpoint]});
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    try {
      owner.createProject({id:project,name:project,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      const registry = owner.modelConnections;
      const c = registry.create(project,{name:"Draft",provider:"ollama",endpoint,model:"local",apiKey:randomUUID()},"owner");
      for (let i=0; i<2; i++) children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(
        project + "-" + i, dir, {AGAT_CREDENTIALS_KEY:key,AGAT_ADMIN_TOKEN:token,AGAT_MODEL_ENDPOINTS:endpoint})));
      const headers = {"content-type":"application/json","x-agat-admin-token":token,"x-agat-project-id":project};
      const path = (n:number) => "http://127.0.0.1:" + children[n]!.port + "/api/v1/model-connections/" + c.id;
      const remove = (n:number, revision:number) => fetch(path(n)+"?revision="+revision,
        {method:"DELETE",headers,signal:AbortSignal.timeout(20_000)});
      const edit = (n:number, revision:number, restore = false) => fetch(path(n),
        {method:"PATCH",headers,signal:AbortSignal.timeout(20_000),
          body:JSON.stringify({revision,apiKey:randomUUID(),...(restore && {restore})})});
      const race = async (first: () => Promise<Response>, second: () => Promise<Response>) => {
        const locker = new pg.Client({connectionString:systemUrl,statement_timeout:10_000});
        await locker.connect();
        try {
          await locker.query("BEGIN");
          await locker.query("SELECT id FROM model_connections WHERE id=$1 AND project_id=$2 FOR UPDATE",[c.id,project]);
          const pending = Promise.all([first(),second()] as const);
          try {
            await eventually(async () => {
              // Hold both writers at the same revision before letting either commit.
              const blocked = await locker.query(`WITH RECURSIVE waiters(pid) AS (
                  SELECT pg_backend_pid()
                  UNION
                  SELECT l.pid FROM pg_locks l JOIN waiters w ON w.pid=ANY(pg_blocking_pids(l.pid))
                  WHERE l.relation='model_connections'::regclass AND l.granted
                    AND l.mode IN ('RowShareLock','RowExclusiveLock')
                ) SELECT pid FROM waiters WHERE pid<>pg_backend_pid()`);
              return blocked.rows.length===2;
            },"Both requests must contend for the same connection");
          } finally {
            await locker.query("COMMIT");
            await pending;
          }
          return pending;
        } finally { await locker.end(); }
      };
      const [archive,rotate] = await race(()=>remove(0,1),()=>edit(1,1));
      const assertConflict = async (replies: Response[]) => {
        assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
        const conflict = await replies.find(r=>r.status===409)!.json() as {code:string};
        assert.equal(conflict.code,"MODEL_REVISION_CONFLICT");
      };
      await assertConflict([archive,rotate]);
      const second = registry.list(project)[0]!;
      assert.equal(second.revision,2);
      assert.equal(second.hasKey,rotate.ok);
      assert.equal(second.enabled,rotate.ok);
      if (rotate.ok) assert.equal((await remove(0,2)).status,200);
      const archived = registry.list(project)[0]!;
      assert.ok(archived.archive?.requiresKey && !archived.hasKey && !archived.enabled);
      const pair = await race(()=>edit(0,archived.revision,true),()=>edit(1,archived.revision,true));
      await assertConflict(pair);
      assert.equal((await remove(1,archived.revision)).status,409);
      const restored = registry.resolve(project,c.reference);
      assert.ok(restored.hasKey && restored.enabled && !restored.archive);
      assert.equal(restored.revision,archived.revision+1);
      const events = registry.summary(project).audit.map(action=>action.action);
      for (const action of ["retire","restore"]) assert.equal(events.filter(x=>x===action).length,1);
      assert.equal(events.filter(x=>x==="rotate").length,rotate.ok ? 1 : 0);
    } finally {
      await Promise.all(children.map(child=>child.stop()));
      owner.close();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  function isolatedMcpLease() {
    const project = "mcp-job-" + randomUUID().slice(0, 8);
    const credentialsKey = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-mcp-job-"));
    const open = (side: string) => new AgatStore(":postgresql:", { ...storeOptions(project + side, dir), credentialsKey });
    const first = open("-a"), second = open("-b");
    let workerId: string | undefined;
    const close = () => {
      if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
      second.close();
      first.close();
      fs.rmSync(dir, { recursive: true, force: true });
    };
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const id = String(first.createMcpServer({ name: "Storage", namespace: "storage",
        transport: "container", defaultPolicy: "approval", sandbox: {
          image: "example.invalid/tool@sha256:" + "a".repeat(64), command: ["/opt/tool"],
          tool: { name: "store", inputSchema: { type: "object" }, annotations: { idempotentHint: true } },
        } }, project).id);
      const agent = first.createAgent({ name: "Storage", role: "Test", systemPrompt: "Fixture", model: project }, project);
      const worker = first.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
        maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
      workerId = worker.id;
      first.createRun({ name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false }, project);
      const lease = first.leaseNext(worker.id)!;
      const begin = () => {
        const { call } = first.beginMcpToolCall({ nodeId: worker.id, leaseId: lease.leaseId, publicName: "storage__store",
          clientCallId: randomUUID(), arguments: {}, approvalTtlSeconds: 300, executionTtlSeconds: 60 })!;
        assert.equal(call.status, "waiting_approval");
        assert.ok(second.approveMcpToolCall(call.callId, project, "reviewer", 60)!.execution);
        return call.callId;
      };
      const options = { ...storeOptions(project + "-finish", dir), credentialsKey };
      return { first, second, project, id, nodeId: worker.id, lease, begin, close, options };
    } catch (error) {
      close();
      throw error;
    }
  }

  it("rechecks the MCP execution and lease windows after both PostgreSQL row locks", async () => {
    const { first, second, project, lease, begin, close, options } = isolatedMcpLease();
    const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10000 });
    const worker = new Worker(new URL("./mcp-completion-replica.mjs", import.meta.url), {
      execArgv: [], workerData: options,
    });
    // Keep listening for errors while no response is pending, including
    // errors from store.close(). Report them through fixture teardown.
    const exited = once(worker, "exit").then(([code]) => ({ code }), (error: unknown) => ({ error }));
    // Attach the rejection handler before awaiting a lock or connection.
    const receive = () => Promise.race([
      once(worker, "message").then(([message]) => ({ message }), (error: unknown) => ({ error })),
      exited,
    ]);
    const ready = receive();
    try {
      await locker.connect();
      assert.deepEqual(await within(ready, 30_000, "MCP replica did not start"), { message: "ready" });
      for (const scenario of ["execution", "failure", "cancelled", "renewed", "update", "audit", "lease"] as const) {
        const id = begin();
        const stageLock = scenario === "lease" || scenario === "renewed";
        const fail = scenario === "failure" || scenario === "audit";
        const tableLock = scenario === "update" || scenario === "audit";
        const until = Date.now() + 1200;
        if (scenario === "renewed") {
          first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
            .run(new Date(until).toISOString(), lease.leaseId);
        } else if (tableLock) {
          first.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?").run(new Date(until).toISOString(), id);
        }
        await locker.query("BEGIN");
        if (scenario === "renewed") {
          const renewal = await locker.query("UPDATE stages SET lease_expires_at = $1 WHERE lease_id = $2 AND lease_expires_at > $3",
            [new Date(Date.now() + 60000).toISOString(), lease.leaseId, new Date().toISOString()]);
          assert.equal(renewal.rowCount, 1);
        } else if (tableLock) {
          await locker.query(scenario === "update" ? "LOCK TABLE mcp_tool_calls IN SHARE MODE" : "LOCK TABLE events IN SHARE MODE");
        } else if (stageLock) {
          await locker.query("SELECT id FROM stages WHERE lease_id = $1 FOR UPDATE", [lease.leaseId]);
        } else {
          await locker.query("SELECT id FROM mcp_tool_calls WHERE id = $1 FOR UPDATE", [id]);
        }
        const response = receive();
        worker.postMessage({ callId: id, fail });
        await eventually(async () => {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          return (await locker.query(`SELECT 1 FROM pg_stat_activity a
            WHERE a.application_name = $1 AND pg_backend_pid() = ANY(pg_blocking_pids(a.pid))`,
            [project + "-finish-system"])).rows.length > 0;
        }, "completion never waited for " + scenario);
        // This instant is later than a timestamp taken before the wait.
        // An early sample would mistakenly admit the response.
        const past = new Date().toISOString();
        if (scenario === "renewed" || tableLock) {
          // The only deadline the worker could see before the wait expires
          // while its transaction is blocked. Only the renewal is timely.
          assert.ok(Date.now() < until);
          await delay(Math.max(0, until - Date.now() + 20));
        } else if (stageLock) {
          await locker.query("UPDATE stages SET lease_expires_at = $1 WHERE lease_id = $2", [past, lease.leaseId]);
        } else if (scenario === "cancelled") {
          await locker.query("UPDATE mcp_tool_calls SET status = 'expired', error = 'cancelled' WHERE id = $1", [id]);
          // The cancelling replica owns the call. Its event needs KEY SHARE
          // on the stage even though the finishing replica is waiting on us.
          await locker.query(`INSERT INTO events(run_id, stage_id, node_id, project_id, level, type, message, created_at)
            SELECT run_id, stage_id, node_id, project_id, 'warn', 'mcp.call.cancelled', 'cancelled', $2
            FROM mcp_tool_calls WHERE id = $1`, [id, past]);
        } else {
          await locker.query("UPDATE mcp_tool_calls SET expires_at = $1 WHERE id = $2", [past, id]);
        }
        await locker.query("COMMIT");
        const result = await within(response, 30_000, "MCP replica did not answer");
        if ("error" in result) throw result.error;
        assert.ok("message" in result, "MCP replica exited before answering");
        const reply = result.message;
        assert.equal(reply.ok, fail || scenario === "renewed", JSON.stringify(reply));
        if (!reply.ok) assert.match(reply.error, /Активный MCP-вызов не найден/);
        const row = second.db.prepare("SELECT status, result_blob, error FROM mcp_tool_calls WHERE id = ?").get(id)!;
        assert.equal(row.status, scenario === "renewed" ? "completed" : "expired");
        if (scenario !== "renewed") assert.equal(row.result_blob, null);
        if (scenario === "cancelled") assert.equal(row.error, "cancelled");
      }
      const eventCount = (type: string) => first.db.prepare("SELECT id FROM events WHERE run_id = ? AND type = ?")
        .all(lease.run.id, type).length;
      assert.equal(eventCount("mcp.call.completed"), 1);
      assert.equal(eventCount("mcp.call.failed"), 0);
      assert.equal(eventCount("mcp.call.outcome_unknown"), 5);
    } finally {
      // Terminating the thread directly leaves its coordinator registered
      // as ready and correctly prevents the next migration from starting.
      await releaseResources(
        () => locker.end(),
        async () => {
          worker.postMessage({ stop: true });
          const result = await within(exited, 10_000, "MCP replica did not shut down");
          if ("error" in result) throw result.error;
          assert.equal(result.code, 0);
          assert.ok(options.coordinatorInstanceId);
          assert.equal(first.db.prepare("SELECT status FROM coordinator_replicas WHERE instance_id = ?")
            .get(options.coordinatorInstanceId)?.status, "stopped");
        },
        () => worker.terminate(),
        close,
      );
    }
  });

  it("keeps project metadata out of shared PostgreSQL notices before limiting the stream", async () => {
    const project = "scope-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-scope-"));
    let opened: AgatStore | undefined;
    try {
      const reader = opened = store(project, dir);
      reader.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const insert = reader.db.prepare(`INSERT INTO events (project_id, type, level, message, data_json, created_at)
        VALUES ('global','fixture.scope','info',?,?,?) RETURNING id`);
      const now = new Date().toISOString();
      const cursor = Number(insert.get("scope", '{"projectId":"global"}', now)!.id) - 1;
      for (const data of ['{"processId":"old"}', '{"agentId":"missing"}', '{"credentialId":"old"}',
        '{"projectId":null}', '{"pr\\u006fjectId":"old"}', '{"key":"\\u0000"}', '{', '[]']) {
        insert.get("scope", data, now);
      }
      insert.get("scope", '{"projectId":"other"}', now);
      insert.get("scope", '{"projectId":"other","projectId":"global"}', now);
      insert.get("scope", '{"projectId":"global","extra":{"key":1,"key":2}}', now);
      const first = reader.recordPlatformEvent("system.ready", "shared", { identityActor: { credentialId: "actor" } });
      const second = reader.recordPlatformEvent("system.status", "shared");
      assert.deepEqual(reader.listEvents(cursor, 1, project).map(e => e.id), [first.id]);
      assert.deepEqual(reader.listEvents(first.id, 1, project).map(e => e.id), [second.id]);
      const events = reader.getOverview(project).events as ReturnType<typeof reader.listEvents>;
      assert.deepEqual(events.filter(e => e.id > cursor).map(e => e.id), [first.id, second.id]);
      assert.equal(reader.listEvents(cursor, 200, "global").some(e => e.message === "scope"), true);
      const owned = reader.recordPlatformEvent("fixture.owned", "owned", { projectId: project });
      // A tenant role still cannot read shared platform events in PostgreSQL.
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        assert.deepEqual(reader.listEvents(cursor, 200, project).map(e => e.id), [owned.id]);
      });
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope("global");
        assert.deepEqual(reader.listEvents(cursor, 200, "global").map(e => e.id), [cursor + 1, first.id, second.id]);
        const action = (eventId: number) => reader.recordPlatformEvent("siem.dead_letter.replayed", "replay",
          { projectId: "global", eventId });
        action(first.id);
        const verified = action(cursor + 1);
        action(verified.id);
        assert.deepEqual(reader.listEvents(owned.id, 200, "global").map(e => e.id), [verified.id]);
      });
      const localAgain = reader.recordPlatformEvent("fixture.owned", "next", { projectId: project });
      const sharedAgain = reader.recordPlatformEvent("system.ready", "next");
      assert.deepEqual(reader.listEvents(cursor, 3, project).map(e => e.id), [first.id, second.id, owned.id]);
      assert.deepEqual(reader.listEvents(owned.id, 3, project).map(e => e.id), [localAgain.id, sharedAgain.id]);
      const tail = reader.getOverview(project).events as ReturnType<typeof reader.listEvents>;
      assert.deepEqual(tail.slice(-5).map(e => e.id), [first.id, second.id, owned.id, localAgain.id, sharedAgain.id]);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        assert.deepEqual(reader.listEvents(cursor, 3, project).map(e => e.id), [owned.id, localAgain.id]);
      });
      // Exercise each branch limit and the final limit, then roll back the
      // shared notices so other integration tests see their own fixtures.
      const rollback = new Error("fixture complete");
      assert.throws(() => reader.atomic(() => {
        const batch = reader.db.prepare(`INSERT INTO events (project_id, type, level, message, created_at)
          SELECT CASE WHEN n % 2 = 0 THEN ? ELSE 'global' END, 'fixture.merge', 'info', 'notice', ?
          FROM generate_series(1, 210) AS series(n) ORDER BY n RETURNING id`).all(project, now);
        const expected = batch.map(e => Number(e.id)).sort((a, b) => a - b);
        assert.equal(expected.length, 210);
        const events = reader.getOverview(project).events as ReturnType<typeof reader.listEvents>;
        assert.deepEqual(events.map(e => e.id), expected.slice(-80));
        assert.deepEqual(reader.listEvents(sharedAgain.id, 81, project).map(e => e.id), expected.slice(0, 81));
        assert.deepEqual(reader.listEvents(expected[80]!, 81, project).map(e => e.id), expected.slice(81, 162));
        throw rollback;
      }), error => error === rollback);
      assert.deepEqual(reader.listEvents(sharedAgain.id, 1, project), []);
    } finally {
      await releaseResources(() => opened?.close(), () => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  it("keeps run events scoped by project and stage on PostgreSQL before paging", async () => {
    const project = "events-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-events-"));
    const cleanup: (() => unknown)[] = [];
    try {
      const writer = store(project + "-writer", dir);
      cleanup.push(() => writer.close());
      const reader = store(project + "-reader", dir);
      cleanup.push(() => reader.close());
      writer.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const agent = writer.createAgent({ name: project, role: "Test", systemPrompt: "Fixture", model: project }, project);
      const create = () => {
        const run = writer.createRun({ name: project, input: "fixture", agentIds: [String(agent.id)], approvalRequired: true }, project);
        assert.equal(writer.cancelRun(run.id, project), true);
        const stage = writer.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(run.id)!;
        return { id: run.id, stage: String(stage.id) };
      };
      const owner = create(), other = create();
      const insert = writer.db.prepare(`INSERT INTO events (run_id, stage_id, project_id, level, type, message, created_at)
        VALUES (?, ?, ?, 'info', 'fixture.history', ?, ?) RETURNING id`);
      const now = new Date().toISOString();
      const cursor = Number(insert.get(owner.id, owner.stage, "global", "wrong scope", now)!.id) - 1;
      insert.get(owner.id, other.stage, project, "wrong stage", now);
      insert.get(owner.id, owner.stage, project, "visible", now);
      const verify = () => {
        const trace = reader.getRunTrace(owner.id, project)!;
        for (const events of [reader.listEvents(cursor, 1, project), trace.events, reader.getOverview(project).events]) {
          const fixture = (events as ReturnType<typeof reader.listEvents>).filter(e => e.type === "fixture.history");
          assert.deepEqual(fixture.map(e => e.message), ["visible"]);
        }
      };
      verify();
      assert.equal(reader.listEvents(cursor, 200, "default").some(e => e.runId === owner.id), false);
      runWithPostgresSystemScope(() => { enterPostgresTenantScope(project); verify(); });
    } finally {
      await releaseResources(...cleanup.reverse(), () => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  for (const change of ["identity", "reactivation"] as const) it(`preserves the recorded MCP Git trace across replicas and tenant scopes (${change})`, async () => {
    const project = "git-trace-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-git-trace-"));
    const credentialsKey = randomUUID();
    const cleanup: Array<() => void> = [];
    const open = (side: string) => {
      const store = new AgatStore(":postgresql:", { ...storeOptions(project + side, dir), credentialsKey });
      cleanup.push(() => store.close());
      return store;
    };
    try {
      const first = open("-a"), second = open("-b");
      first.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const hash = (text: string) => createHash("sha256").update(text).digest("hex");
      const patch = "--- a/demo.py\n+++ b/demo.py\n@@ -1 +1 @@\n-a\n+b\n";
      const baseCommit = "d".repeat(40), beforeSha256 = hash("a\n");
      const receipt = {
        contract: "agat.git-workspace.v1", operation: "verify", repository: "demo", baseCommit,
        command: ["/usr/local/bin/python", "-B", "-s", "-S", "test.py"], cwd: ".", python: "3.13",
        passed: false, exitCode: 1, timedOut: false, truncated: false, stdout: "", stderr: "test failure",
        patch, patchSha256: hash(patch), changes: { "demo.py": { beforeSha256, afterSha256: hash("b\n") } },
      };
      const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
      const gateway = new McpGateway(first, telemetry, {
        enabled: true, requestTimeoutSeconds: 10, maxResponseBytes: 100_000, approvalTtlSeconds: 300,
      }, undefined, {
        snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "jobs", wasiImage: "test",
          runtimeClass: null, networkPolicyEnforced: true }),
        execute: async request => {
          request.assertAllowed("before-submit");
          if (request.arguments.mode === "catalog") return {
            protocolVersion: "2025-11-25", verified: true, directCall: true, profile: request.profile.profileSha256,
            serverSha256: "1".repeat(64),
          };
          assert.equal(request.arguments.serverSha256, "1".repeat(64));
          return { serverSha256: "1".repeat(64), isError: true, content: [{ type: "text", text: JSON.stringify(receipt) }] };
        },
      });
      const registered = await gateway.createServer({ name: "Developer", namespace: "dev", transport: "container",
        defaultPolicy: "approval", sandbox: {
          image: "example.invalid/developer@sha256:" + "a".repeat(64),
          command: ["/opt/agat/stdio-bridge", "2025-11-25", "/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"],
          tool: { name: "verify", inputSchema: { type: "object" } },
        } }, project);
      const agent = first.createAgent({ name: "Tester", role: "Test", systemPrompt: "Fixture", model: project }, project);
      const worker = first.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
        maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
      cleanup.push(() => { first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(worker.id); });
      const run = first.createRun({ name: project, input: "Synthetic", agentIds: [String(agent.id)], approvalRequired: false }, project);
      cleanup.push(() => { first.cancelRun(run.id, project); });
      const lease = first.leaseNext(worker.id)!;
      assert.equal(lease.run.id, run.id);
      const pending = await gateway.callLeaseTool({ nodeId: worker.id, leaseId: lease.leaseId, publicName: "dev__verify",
        clientCallId: randomUUID(), arguments: { baseCommit, edits: [{ path: "demo.py", beforeSha256, text: "b\n" }] } });
      assert.equal(pending.status, "waiting_approval");
      const read = () => second.developerWorkspaceEvidence(pending.callId, project);
      await runWithPostgresSystemScope(async () => {
        enterPostgresTenantScope(project);
        const probe = () => second.getMcpServerConnection(String(registered.id), project)!.catalog[0]!;
        const recorded = probe();
        assert.equal(recorded.verifiedStdioServer, "1".repeat(64));
        assert.ok(recorded.verifiedStdioRevision);
        await gateway.syncServer(String(registered.id), project);
        assert.equal(probe().verifiedStdioRevision, recorded.verifiedStdioRevision);
        const result = await gateway.decideCall(pending.callId, "approve", project, "reviewer");
        assert.equal(result.status, "completed", result.error ?? "expected a receipt for a failing test");
        assert.deepEqual(read()?.trace, { id: lease.traceContext.traceId, href: "/api/v1/runs/" + run.id + "/trace", binding: "sealed" });
        assert.deepEqual(read()?.evidence, receipt);
      });
      runWithPostgresSystemScope(() => { enterPostgresTenantScope("default"); assert.equal(read(), null); });
      const result = first.db.prepare("SELECT result_blob FROM mcp_tool_calls WHERE id = ?").get(pending.callId);
      const blob = String(result!.result_blob);
      const legacy = decryptCredential(blob, credentialsKey);
      delete legacy.workspaceOrigin;
      const save = first.db.prepare("UPDATE mcp_tool_calls SET result_blob = ? WHERE id = ?");
      save.run(encryptCredential(legacy, credentialsKey), pending.callId);
      // More recent completions force a second cursor fetch. Both a tenant
      // reader and the system reader must keep the cursor open until then.
      first.db.prepare(`INSERT INTO events (run_id, stage_id, project_id, level, type, message, created_at, data_json)
        SELECT ?, ?, ?, 'info', 'mcp.call.completed', 'fixture', ?, '{}' FROM generate_series(1, 35)`)
        .run(run.id, lease.stage.id, project, new Date().toISOString());
      assert.equal(read()?.trace.binding, "legacy");
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        assert.equal(read()?.trace.binding, "legacy");
      });
      save.run(blob, pending.callId);
      const late = await gateway.callLeaseTool({ nodeId: worker.id, leaseId: lease.leaseId, publicName: "dev__verify",
        clientCallId: randomUUID(), arguments: { baseCommit, edits: [{ path: "demo.py", beforeSha256, text: "b\n" }] } });
      assert.equal(late.status, "waiting_approval");
      const id = String(registered.id);
      const revision = second.getMcpServerConnection(id, project)!.catalog[0]!.verifiedStdioRevision!;
      assert.ok(revision);
      telemetry.withMcpRequest = async (_input, execute) => {
        const value = await execute();
        if (change === "identity") second.revokeStdioProbe(id, project, revision);
        else {
          second.updateMcpServer(id, { enabled: false }, project);
          second.updateMcpServer(id, { enabled: true }, project);
          await gateway.syncServer(id, project);
        }
        return value;
      };
      const refused = await gateway.decideCall(late.callId, "approve", project, "reviewer");
      assert.equal(refused.status, "failed");
      assert.equal(second.developerWorkspaceEvidence(late.callId, project), null);
      const active = first.getMcpServerConnection(id, project)!;
      assert.equal(active.catalogFailed, change === "identity");
      if (change === "reactivation") {
        assert.ok(active.catalog[0]?.verifiedStdioRevision);
        assert.notEqual(active.catalog[0].verifiedStdioRevision, revision);
      }
      assert.deepEqual(read()?.evidence, receipt);
      first.db.prepare("UPDATE runs SET trace_id = ? WHERE id = ?").run("0".repeat(32), run.id);
      assert.equal(read(), null);
    } finally {
      await releaseResources(...cleanup.reverse(), () => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  it("keeps MCP probe cleanup in the original tenant after another replica removes the server", async () => {
    // Catalog probes do not need a worker. Reserving a lease in this test
    // would block the next project under the shared sequential scheduler.
    const project = "probe-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-probe-"));
    const credentialsKey = randomUUID();
    const stores: AgatStore[] = [];
    const open = (side: string) => {
      const store = new AgatStore(":postgresql:", { ...storeOptions(project + side, dir), credentialsKey });
      stores.push(store);
      return store;
    };
    try {
      const first = open("-a"), second = open("-b");
      first.createProject({ id: project, name: project, homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const id = String(first.createMcpServer({ name: "Probe", namespace: "probe", transport: "container",
        defaultPolicy: "approval", sandbox: {
          image: "example.invalid/probe@sha256:" + "c".repeat(64),
          command: ["/opt/agat/stdio-bridge", "2025-11-25", "/opt/tool"],
          tool: { name: "list", inputSchema: { type: "object" } },
        } }, project).id);
      const digest = first.getMcpServerConnection(id, project)!.sandbox!.profileSha256;
      const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
      let probeId = "";
      const gateway = new McpGateway(second, telemetry, {
        enabled: true, requestTimeoutSeconds: 10, maxResponseBytes: 100_000, approvalTtlSeconds: 300,
      }, undefined, {
        snapshot: () => ({ enabled: true, available: true, reason: null, namespace: "jobs", wasiImage: "test",
          runtimeClass: null, networkPolicyEnforced: true }),
        execute: async request => {
          request.assertAllowed("submitted");
          probeId = request.callId;
          assert.equal(runWithPostgresSystemScope(() => first.deleteMcpServer(id, project)), true);
          request.onCleanup?.({ job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
          return { protocolVersion: "2025-11-25", verified: true, directCall: true, profile: digest, serverSha256: "1".repeat(64) };
        },
      });
      await runWithPostgresSystemScope(async () => {
        enterPostgresTenantScope(project);
        await assert.rejects(gateway.syncServer(id, project), /профиль изменён/);
        const events = second.listEvents(0, 200, project).filter(e => e.type === "mcp.catalog.cleanup");
        assert.ok(probeId);
        assert.deepEqual(events.map(e => [e.data?.serverId, e.data?.probeId, e.data?.sandboxProfileSha256,
          e.data?.status, e.data?.networkPolicy]), [[id, probeId, digest, "review", "retained"]]);
      });
      assert.equal(first.getMcpServerConnection(id, project), null);
      const audit = first.db.prepare("SELECT id, project_id FROM events WHERE type = 'mcp.catalog.cleanup' AND project_id = ?")
        .all(project);
      assert.equal(audit.length, 1);
      assert.equal(first.listEvents(Number(audit[0]!.id) - 1, 200, "default").some(e => e.id === Number(audit[0]!.id)), false);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope("default");
        assert.equal(second.db.prepare("SELECT id FROM events WHERE id = ?").get(Number(audit[0]!.id)), undefined);
      });
    } finally {
      await releaseResources(...stores.reverse().map(store => () => store.close()),
        () => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  it("keeps MCP emergency deny available after a managed worker disappears", () => {
    const { first, second, project, nodeId, lease, close } = isolatedMcpLease();
    try {
      assert.equal(first.getMcpEmergencyDenyState().enabled, false);
      assert.equal(first.db.prepare("SELECT id FROM mcp_tool_calls WHERE status = 'waiting_approval' LIMIT 1").get(), undefined);
      const { call } = first.beginMcpToolCall({ nodeId, leaseId: lease.leaseId, publicName: "storage__store",
        clientCallId: randomUUID(), arguments: {}, approvalTtlSeconds: 300, executionTtlSeconds: 60 })!;
      first.db.prepare("UPDATE nodes SET labels_json = ? WHERE id = ?")
        .run(JSON.stringify({ managed: "local-launcher", pool: project }), nodeId);
      first.db.prepare("UPDATE stages SET lease_expires_at = ?, max_attempts = 3 WHERE lease_id = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), lease.leaseId);
      assert.equal(first.markWorkerPoolOffline(project), 1);
      // A scheduler poll releases the expired lease before the next MCP maintenance pass.
      assert.equal(first.leaseNext(nodeId), null);
      assert.equal(first.db.prepare("SELECT status FROM stages WHERE id = ?").get(lease.stage.id)?.status, "queued");
      assert.equal(first.deleteWorkerPoolNodes(project), 1);
      const status = () => first.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(call.callId)?.status;
      assert.equal(status(), "waiting_approval");
      // Only an absent node may be omitted. A broken stage reference
      // must abort the whole switch, including the rejection and its audit.
      const move = first.db.prepare("UPDATE mcp_tool_calls SET stage_id = ? WHERE id = ?");
      const deny = () => second.setMcpEmergencyDeny(true, project, { subject: "admin", display: "Administrator" });
      move.run(randomUUID(), call.callId);
      try {
        assert.throws(deny, { code: "23503", constraint: "events_stage_id_fkey" });
        assert.equal(first.getMcpEmergencyDenyState().enabled, false);
        assert.equal(status(), "waiting_approval");
        assert.equal(first.db.prepare("SELECT id FROM events WHERE run_id = ? AND type = 'mcp.call.emergency_denied'")
          .get(lease.run.id), undefined);
      } finally { move.run(lease.stage.id, call.callId); }
      const state = deny();
      assert.equal(state.enabled, true);
      assert.equal(state.pendingCallsDenied, 1);
      assert.equal(status(), "rejected");
      assert.equal(first.db.prepare("SELECT node_id FROM mcp_tool_calls WHERE id = ?").get(call.callId)?.node_id, nodeId);
      const events = first.db.prepare(`SELECT node_id, stage_id, data_json FROM events
        WHERE project_id = ? AND run_id = ? AND type = 'mcp.call.emergency_denied'`).all(project, lease.run.id);
      assert.deepEqual(events.map(row => [row.node_id, row.stage_id, JSON.parse(String(row.data_json)).callId]),
        [[null, lease.stage.id, call.callId]]);
    } finally {
      try {
        const current = first.getMcpEmergencyDenyState();
        if (current.enabled && current.reason === project) {
          first.setMcpEmergencyDeny(false, "Fixture complete", { subject: "test", display: "Test" });
        }
        first.cancelRun(lease.run.id, project);
      } finally { close(); }
    }
  });

  it("expires MCP calls under tenant privileges after a managed node is removed", () => {
    const { first, second, project, nodeId, lease, begin, close } = isolatedMcpLease();
    try {
      const before = begin(), after = begin();
      const finish = (id: string) => runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        assert.throws(() => second.completeMcpToolCall(id, { content: [] }), /Активный/);
        assert.equal(second.db.prepare("SELECT status FROM mcp_tool_calls WHERE id = ?").get(id)?.status, "expired");
      });
      const events = () => first.db.prepare(`SELECT node_id FROM events
        WHERE project_id = ? AND run_id = ? AND type = 'mcp.call.outcome_unknown' ORDER BY id`).all(project, lease.run.id);
      first.db.prepare("UPDATE mcp_tool_calls SET expires_at = ? WHERE id = ?").run(new Date().toISOString(), before);
      finish(before);
      assert.deepEqual(events().map(e => e.node_id), [nodeId]);
      first.db.prepare("UPDATE nodes SET labels_json = ? WHERE id = ?")
        .run(JSON.stringify({ managed: "local-launcher", pool: project }), nodeId);
      assert.equal(first.cancelRun(lease.run.id, project), true);
      assert.equal(first.deleteWorkerPoolNodes(project), 1);
      finish(after);
      assert.deepEqual(events().map(e => e.node_id), [null, null]);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        second.recordMcpSandboxCleanup(after, { job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
      });
      const cleanup = first.db.prepare(`SELECT node_id, data_json FROM events
        WHERE project_id = ? AND run_id = ? AND type = 'mcp.sandbox.cleanup'`).all(project, lease.run.id);
      assert.deepEqual(cleanup.map(e => [e.node_id, JSON.parse(String(e.data_json)).callId]), [[null, after]]);
    } finally { close(); }
  });

  it("reads MCP cleanup for the requested PostgreSQL page without crossing tenant boundaries", () => {
    const { first, second, project, lease, begin, close } = isolatedMcpLease();
    try {
      const one = begin(), two = begin();
      const run = lease.run.id;
      const actions = () => second.listRunMcpActions(run, project)!.actions;
      assert.deepEqual(actions().map(row => row.sandboxCleanup), ["pending", "pending"]);
      first.failMcpToolCall(one, "fixture");
      first.failMcpToolCall(two, "fixture");
      assert.deepEqual(actions().map(row => row.sandboxCleanup), ["missing", "missing"]);
      first.recordMcpSandboxCleanup(one, { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
      first.db.prepare(`INSERT INTO events (run_id, stage_id, project_id, level, type, message, created_at, data_json)
        SELECT ?, ?, ?, 'info', 'mcp.sandbox.cleanup', 'fixture', ?, '{}' FROM generate_series(1, 130)`)
        .run(run, lease.stage.id, project, new Date().toISOString());
      first.recordMcpSandboxCleanup(two, { job: "unconfirmed", secret: "delete_requested", networkPolicy: "retained" });
      const expected = new Map([[one, "requested"], [two, "review"]]);
      const both = actions();
      assert.equal(both.length, 2);
      for (const action of both) assert.equal(action.sandboxCleanup, expected.get(action.callId));
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        const next = second.listRunMcpActions(run, project, both[0]!.callId);
        assert.deepEqual(next?.actions, [both[1]]);
      });
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope("default");
        assert.equal(second.listRunMcpActions(run, project), null);
      });
      first.recordMcpSandboxCleanup(one, { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
      assert.ok(actions().every(action => action.sandboxCleanup === "review"));
      const add = () => {
        const id = begin();
        first.failMcpToolCall(id, "fixture");
        return id;
      };
      // Both top-level IDs must be treated as disputed, including the one
      // the database's usual single-key JSON lookup would ignore.
      const a = add(), b = add();
      const extra = first.db.prepare(`INSERT INTO events (run_id, stage_id, project_id, level, type, message, created_at, data_json)
        VALUES (?, ?, ?, 'info', 'mcp.sandbox.cleanup', 'fixture', ?, ?)`);
      extra.run(run, lease.stage.id, project, new Date().toISOString(), `{"callId":"${a}","callId":"${b}"}`);
      expected.set(one, "review");
      expected.set(a, "review");
      expected.set(b, "review");
      for (let index = 0; index < 19; index++) {
        const id = add();
        if (index % 2 === 0) {
          first.recordMcpSandboxCleanup(id, { job: "stopped", secret: "delete_requested", networkPolicy: "delete_requested" });
        }
        expected.set(id, index % 2 === 0 ? "requested" : "missing");
      }
      first.db.prepare("UPDATE mcp_tool_calls SET started_at = ? WHERE run_id = ?").run(new Date().toISOString(), run);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        const page = second.listRunMcpActions(run, project)!;
        assert.equal(page.actions.length, 20);
        assert.equal(page.nextBefore, page.actions[19]!.callId);
        const tail = second.listRunMcpActions(run, project, page.nextBefore!)!;
        assert.equal(tail.actions.length, 3);
        assert.equal(tail.nextBefore, null);
        const all = [...page.actions, ...tail.actions];
        assert.equal(new Set(all.map(item => item.startedAt)).size, 1);
        assert.deepEqual(all.map(item => item.callId), [...expected.keys()].sort().reverse());
        for (const item of all) assert.equal(item.sandboxCleanup, expected.get(item.callId));
      });
      first.cancelRun(run, project);
    } finally { close(); }
  });

  it("applies the MCP shutdown checkpoint only once across replicas", () => {
    const { first, second, project, nodeId, lease, begin, close } = isolatedMcpLease();
    try {
      const cancelled = begin(), sent = begin(), unsent = begin();
      second.cancelMcpToolCallForLease(nodeId, lease.leaseId, cancelled);
      first.failMcpToolCall(cancelled, "stopping", "before-submit");
      first.failMcpToolCall(unsent, "stopping", "before-submit");
      const read = (id: string) => second.getMcpToolCallForLease(nodeId, lease.leaseId, id)!;
      assert.equal(read(unsent).status, "rejected");
      const before = read(unsent).error!;
      assert.match(before, /до отправки/);
      // Even an identical diagnostic cannot prove that a Job wasn't sent.
      second.failMcpToolCall(sent, before);
      first.failMcpToolCall(sent, before, "before-submit");
      assert.equal(read(cancelled).status, "expired");
      assert.equal(read(sent).status, "failed");
      assert.match(read(sent).error ?? "", /неизвестен/);
      const failures = first.listEvents(0, 100, project).filter(e => e.type === "mcp.call.failed" && e.data?.callId === sent);
      assert.equal(failures.length, 1);
      assert.equal(failures[0]?.data?.error, read(sent).error);
      const actions = second.listRunMcpActions(lease.run.id, project)!.actions;
      assert.deepEqual(new Set(actions.map(item => item.callId)), new Set([cancelled, sent]));
      assert.ok(actions.every(item => item.outcome === "unknown"));
      assert.equal(first.failLease(nodeId, lease.leaseId, "worker stopped").retrying, false);
    } finally { close(); }
  });

  it("preserves uncertain MCP outcomes across revocation and cancellation on separate replicas", () => {
    const { first, second, project, id, nodeId, lease, begin, close } = isolatedMcpLease();
    try {
      const cancelled = begin(), sent = begin(), unsent = begin();
      second.updateMcpServer(id, { enabled: false }, project);
      assert.equal(second.cancelMcpToolCallForLease(nodeId, lease.leaseId, cancelled)?.status, "expired");
      for (const call of [cancelled, sent]) assert.throws(() => first.assertMcpToolCallExecutable(call, "submitted"));
      assert.throws(() => first.assertMcpToolCallExecutable(unsent, "before-submit"));
      // A later cleanup failure or cancellation must not replace the first terminal state.
      first.failMcpToolCall(cancelled, "cleanup");
      assert.equal(second.cancelMcpToolCallForLease(nodeId, lease.leaseId, sent)?.status, "failed");
      assert.equal(second.getMcpToolCallForLease(nodeId, lease.leaseId, cancelled)?.status, "expired");
      assert.equal(second.getMcpToolCallForLease(nodeId, lease.leaseId, unsent)?.status, "rejected");
      const actions = second.listRunMcpActions(lease.run.id, project)!.actions;
      assert.equal(actions.length, 2);
      assert.deepEqual(new Set(actions.map(action => action.callId)), new Set([cancelled, sent]));
      assert.ok(actions.every(action => action.outcome === "unknown"));
      assert.equal(first.failLease(nodeId, lease.leaseId, "worker stopped").retrying, false);
    } finally { close(); }
  });

  it("locks the HTTP MCP permission and destination during handoff on another replica",async t => {
    const project = "mcpgate-" + randomUUID().slice(0,8), credentialsKey = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-mcp-gate-"));
    const open = (side:string) => new AgatStore(":postgresql:",{...storeOptions(project+side,dir),credentialsKey});
    const first = open("-a"), second = open("-b");
    try {
      first.createProject({id:project,name:project,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      const key = {name:"Contacts",type:"api_key" as const,data:{apiKey:"fixture"}};
      const credentialId = String(first.createCredential(key,project).id);
      const id = String(first.createMcpServer({name:"Contacts",namespace:"contacts",endpoint:"https://contacts.invalid",
        credentialId},project).id);
      const original = first.getMcpServerConnection(id,project)!;
      const update = (table:string,key:string) =>
        second.db.prepare("SELECT id FROM " + table + " WHERE id=? FOR NO KEY UPDATE NOWAIT").get(key);
      const rows = [["projects",project],["mcp_servers",id],["credentials",credentialId]] as const;
      let sent = 0;
      const prepare = first.db.prepare.bind(first.db);
      let orderChecked = false;
      try {
        first.db.prepare = sql => {
          if (sql.includes("FROM mcp_servers") && sql.includes("FOR NO KEY UPDATE")) {
            assert.throws(()=>update("credentials",credentialId),(error:unknown)=>(error as {code?:string}).code==="55P03");
            orderChecked = true;
          }
          return prepare(sql);
        };
        first.withMcpHttp(original,undefined,()=>{});
        assert.ok(orderChecked);
      } finally { first.db.prepare = prepare; }
      const version = first.withMcpHttp(original,undefined,()=>{
        for (const [table,key] of rows) {
          assert.throws(()=>update(table,key),(error:unknown)=>(error as {code?:string}).code==="55P03",table);
        }
        sent++;
      });
      assert.equal(version,0);
      for (const [table,key] of rows) assert.equal(update(table,key)?.id,key);
      const send = (revision: number) => first.withMcpHttp(original,revision,()=>{sent++;});
      setProjectPolicy(second,project,"mcp","admin",{enabled:false,revision:0});
      assert.throws(()=>send(0),/запрещена/);
      assert.ok(!first.dueMcpServerIds(100).includes(id));
      setProjectPolicy(second,project,"mcp","admin",{enabled:true,revision:1});
      assert.throws(()=>send(0),/изменилось/);
      assert.equal(send(2),2);
      second.updateCredential(credentialId,{...key,data:{apiKey:"rotated"}},project);
      assert.throws(()=>send(2),/изменён/);
      const until = Date.now() + 60_000;
      second.updateCredential(credentialId, { ...key, scope: { kind: "mcp", serverNamespaces: ["contacts"],
        allowCatalog: true, expiresAt: new Date(until).toISOString() } }, project);
      const changed = first.getMcpServerConnection(id,project)!;
      // Change only the metadata, as in a damaged or restored row carrying
      // its former revision. A stale credential snapshot must not be used.
      const scope = String(second.db.prepare("SELECT scope_json FROM credentials WHERE id = ?").get(credentialId)!.scope_json);
      const setScope = (text: string) => second.db.prepare("UPDATE credentials SET scope_json = ? WHERE id = ?").run(text, credentialId);
      setScope(scope.replace('"allowCatalog":true', '"allowCatalog":false'));
      assert.throws(() => first.withMcpHttp(changed, 2, () => { sent++; }), /изменён/);
      setScope(scope);
      let instant = until - 1;
      const clock = t.mock.method(Date, "now", () => instant);
      try {
        assert.equal(first.withMcpHttp(changed, 2, "prepare"), 2);
        first.db.prepare = sql => {
          if (sql.includes("FROM mcp_servers") && sql.includes("FOR NO KEY UPDATE")) instant = until;
          return prepare(sql);
        };
        assert.throws(() => first.withMcpHttp(changed, 2, () => { sent++; }), /Scope credentials MCP истёк/);
        assert.equal(instant, until);
      } finally {
        first.db.prepare = prepare;
        clock.mock.restore();
      }
      second.updateMcpServer(id,{enabled:false},project);
      assert.throws(()=>first.withMcpHttp(changed,2,()=>{sent++;}),/изменён/);
      assert.equal(sent,2);
    } finally {
      second.close();
      first.close();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  it("revokes push notifications across replicas without invalidating the task", async () => {
    const project = "notify-" + randomUUID().slice(0,8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-push-"));
    const credentialsKey = randomUUID();
    const open = (side:string) => new AgatStore(":postgresql:",{...storeOptions(side+project,dir),credentialsKey});
    const first = open("subscriber-"), second = open("admin-");
    try {
      first.createProject({id:project,name:project,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      const agent = first.createAgent({name:"Notifier",role:"Test",systemPrompt:"Test"},project);
      const listener = first.createA2AEndpoint({agentId:String(agent.id),pushNotificationsEnabled:true},project);
      const endpoint = first.getA2AEndpointConnection(String(listener.endpoint.id),project)!;
      const url = "https://example.test/notify";
      const old = {id:project+"-old",url};
      const request = normalizeA2ASendMessageRequest({
        message:{messageId:"notify",role:"ROLE_USER",parts:[{text:"Status"}]},
        configuration:{returnImmediately:true,taskPushNotificationConfig:old},
      },endpoint);
      const task = String(first.createA2ATask(endpoint,request,null,0).id);
      const [claimed] = first.claimA2APushDeliveries();
      assert.ok(claimed);
      assert.equal(claimed.taskId,task);
      claimed.check();
      const tryWrite = () => second.db.prepare("SELECT id FROM projects WHERE id=? FOR NO KEY UPDATE NOWAIT").get(project);
      claimed.dispatch(() => assert.throws(tryWrite,(error:unknown)=>(error as {code?:string}).code==="55P03"));
      assert.equal(tryWrite()?.id,project);
      setProjectPolicy(second,project,"push","admin",{enabled:false,revision:0});
      assert.throws(claimed.check,/запрещены/);
      assert.throws(()=>claimed.dispatch(()=>assert.fail("revoked")),/запрещены/);
      assert.throws(()=>first.createA2ATask(endpoint,request,null,0),/запрещены/);
      setProjectPolicy(second,project,"push","admin",{enabled:true,revision:1});
      assert.throws(claimed.check,/изменилось/);
      assert.equal(first.createA2ATask(endpoint,request,null,2).id,task);
      const add = (id:string) => first.createA2APushConfig(endpoint.id,task,normalizeA2APushNotificationConfig({id,url}));
      assert.throws(()=>add(old.id),/идентификатор/);
      first.completeA2APushDelivery(claimed,"revoked");
      add(project+"-new");
      const [fresh] = second.claimA2APushDeliveries();
      assert.ok(fresh);
      assert.equal(fresh.taskId,task);
      fresh.check();
      assert.deepEqual(first.claimA2APushDeliveries(),[]);
      second.completeA2APushDelivery(fresh, "temporary");
      first.db.prepare("UPDATE a2a_push_deliveries SET next_attempt_at=? WHERE id=?")
        .run("2000-01-01T00:00:00.000Z",fresh.deliveryId);
      const [retry] = first.claimA2APushDeliveries();
      assert.ok(retry);
      assert.equal(retry.deliveryId, fresh.deliveryId);
      assert.equal(retry.attempts, fresh.attempts + 1);
      assert.deepEqual(retry.payload, fresh.payload);
      assert.throws(() => fresh.dispatch(() => assert.fail("stale attempt")), /изменилась/);
      second.completeA2APushDelivery(fresh, null);
      retry.check();
      first.deleteA2APushConfig(endpoint.id,task,project+"-new");
      assert.throws(retry.check,/изменилась/);
      assert.ok(second.getA2ATask(endpoint.id,task));
      assert.equal(second.cancelA2ATask(endpoint.id,task).kind,"cancelled");
      first.deleteA2APushConfig(endpoint.id,task,old.id);
    } finally {
      second.close();
      first.close();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  it("locks the direct A2A recipient and permission only for HTTP handoff",async () => {
    const project="agentgate-"+randomUUID().slice(0,8), credentialsKey=randomUUID();
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-agent-gate-"));
    const open=(side:string)=>new AgatStore(":postgresql:",{...storeOptions(project+side,dir),credentialsKey});
    const first=open("-a"), second=open("-b");
    try {
      first.createProject({id:project,name:project,homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      const origin="https://peer.invalid";
      const id=String(first.createA2ARemote({agentCardUrl:origin+"/card",auth:{mode:"none"}},{
        name:"Peer",description:"Direct send",agentCardUrl:origin+"/card",interfaceUrl:origin+"/agent",
        protocolVersion:"1.0",tenant:null,skillId:"read",skillName:"Read",inputModes:["text/plain"],outputModes:["text/plain"],
        capabilities:{streaming:false,pushNotifications:false},cardSha256:"a".repeat(64),
      },project).id);
      const original=first.getA2ARemoteConnection(id,project,true)!;
      const update=(table:string,key:string)=>second.db.prepare(
        "SELECT id FROM "+table+" WHERE id=? FOR NO KEY UPDATE NOWAIT").get(key);
      const locked=(table:string,key:string)=>assert.throws(()=>update(table,key),
        (error:unknown)=>(error as {code?:string}).code==="55P03",table);
      let sent=0;
      first.withA2AHttp(project,"agent",0,()=>{
        locked("projects",project);
        assert.equal(update("a2a_remotes",id)?.id,id);
      });
      const send=(revision:number,channel:"agent"|"model"="agent")=>first.withA2AHttp(project,channel,revision,()=>{
        locked("projects",project);
        locked("a2a_remotes",id);
        sent++;
      },original);
      send(0);
      assert.equal(update("a2a_remotes",id)?.id,id);
      assert.equal(update("projects",project)?.id,project);
      setProjectPolicy(second,project,"agent","admin",{enabled:false,revision:0});
      assert.throws(()=>send(0),/запрещен|запрещён/);
      send(0,"model");
      setProjectPolicy(second,project,"agent","admin",{enabled:true,revision:1});
      assert.throws(()=>send(0),/изменилось/);
      send(2);
      second.updateA2ARemote(id,{name:"Changed"},project);
      assert.throws(()=>send(2),/изменились/);
      assert.throws(()=>send(0,"model"),/изменились/);
      assert.equal(sent,3);
    } finally {
      second.close();
      first.close();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  it("records one direct agent send across replicas before the external reply", async () => {
    const suffix = randomUUID().slice(0,8), project = "receipt-" + suffix, token = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-receipt-"));
    const owner = new AgatStore(":postgresql:", {...storeOptions("receipt-" + suffix,dir), credentialsKey:token});
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    let sends = 0, finish!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    const peer = http.createServer(async (req,res) => {
      req.resume();
      sends++;
      await release;
      res.writeHead(200, {"content-type":"application/a2a+json"});
      res.end(JSON.stringify({task:{id:"external",contextId:"remote-context",status:{state:"TASK_STATE_SUBMITTED"}}}));
    });
    try {
      peer.listen(0, "127.0.0.1");
      await once(peer, "listening");
      const addr = peer.address();
      assert.ok(addr && typeof addr !== "string");
      const origin = "http://127.0.0.1:" + addr.port;
      owner.createProject({id:project, name:project, homeRegion:cellRegion,residencyDomain:cellResidencyDomain});
      const { id } = owner.createA2ARemote({agentCardUrl:origin+"/card",auth:{mode:"none"}},{
        name:"Peer",description:"Direct send",agentCardUrl:origin+"/card",interfaceUrl:origin+"/agent",
        protocolVersion:"1.0",tenant:null,skillId:"read",skillName:"Read",inputModes:["text/plain"],outputModes:["text/plain"],
        capabilities:{streaming:false,pushNotifications:false},cardSha256:"a".repeat(64),
      },project);
      for (let i=0; i<2; i++) children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(
        project + "-" + i, dir, {AGAT_CREDENTIALS_KEY:token,AGAT_ADMIN_TOKEN:token,
          AGAT_A2A_ENABLED:"true",AGAT_A2A_OUTBOUND_ENABLED:"true",AGAT_A2A_ALLOW_LOOPBACK_OUTBOUND:"true",
          AGAT_MODEL_ENDPOINTS:origin+"/agent"})));
      const headers = {"content-type":"application/json","x-agat-admin-token":token,"x-agat-project-id":project};
      const path = (n:number) => "http://127.0.0.1:" + children[n]!.port + "/api/v1/a2a/remotes/" + id;
      const messageId = randomUUID();
      const send = (n:number) => fetch(path(n) + "/message:send", {method:"POST", headers, signal:AbortSignal.timeout(20_000),
        body:JSON.stringify({message:{messageId,role:"ROLE_USER",parts:[{text:"fixture"}]}})});
      const policy = (n:number) => "http://127.0.0.1:" + children[n]!.port + "/api/v1/connections/agent-policy";
      const change = (n:number,enabled:boolean,revision:number) => fetch(policy(n),{
        headers, method:"PUT", body:JSON.stringify({enabled,revision}), signal:AbortSignal.timeout(10_000),
      });
      const writes = await Promise.all([change(0,false,0),change(1,false,0)]);
      assert.deepEqual(writes.map(x=>x.status).sort(),[200,409]);
      assert.deepEqual(await (await fetch(policy(1),{headers})).json(),{enabled:false,revision:1,configurable:true});
      assert.equal((await send(0)).status,403);
      assert.equal(sends,0);
      assert.equal(owner.listRecentA2AOutboundTasks(project).length,0);
      assert.equal((await change(1,true,1)).status,200);
      const requests = [send(0), send(1)];
      const duplicate = await Promise.race(requests);
      assert.equal(duplicate.status, 409);
      await eventually(async () => sends === 1,"No outbound message reached the fixture");
      const pending = owner.listRecentA2AOutboundTasks(project);
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.state, "AGAT_OUTCOME_UNKNOWN");
      assert.equal((await change(0,false,2)).status,200);
      assert.equal((await send(1)).status,403);
      assert.equal((await fetch(path(1), {method:"DELETE", headers})).status, 204);
      assert.equal(owner.getA2ARemoteConnection(String(id),project)?.enabled,false);
      for (const n of [0, 1]) {
        const result = await fetch(path(n)+"/outbound-messages/"+messageId,{headers});
        assert.equal(result.status,200);
        assert.deepEqual(await result.json(),pending[0]);
      }
      finish();
      const replies = await Promise.all(requests);
      assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
      const task = owner.getA2AOutboundTask(String(pending[0]!.id),project)!;
      assert.equal(task.state,"TASK_STATE_SUBMITTED");
      assert.equal(task.remoteTaskId,"external");
      for (const n of [0, 1]) {
        const result = await fetch(path(n)+"/outbound-messages/"+messageId,{headers});
        assert.equal(result.status,200);
        assert.deepEqual(await result.json(),task);
      }
      assert.equal(task.contextId,"remote-context");
      assert.equal((await change(1,true,3)).status,200);
      assert.equal((await send(1)).status,404);
      assert.equal(sends,1);
      assert.equal(owner.listRecentA2AOutboundTasks(project).length,1);
      // A not-yet-committed deletion must stop the first model binding,
      // even though the remote id lives in JSON without a foreign key.
      const makeRemote = (label: string) => owner.createA2ARemote({agentCardUrl:origin+"/"+label,auth:{mode:"none"}},{
        name:label,description:"Agent",agentCardUrl:origin+"/"+label,interfaceUrl:origin+"/agent",
        protocolVersion:"1.0",tenant:null,skillId:label,skillName:"Draft",inputModes:["text/plain"],outputModes:["text/plain"],
        capabilities:{streaming:false,pushNotifications:false},cardSha256:"b".repeat(64),
      },project);
      const bind = (remoteId: string) => fetch("http://127.0.0.1:" + children[0]!.port + "/api/v1/model-connections",
        {method:"POST", headers, signal:AbortSignal.timeout(20_000), body:JSON.stringify({
          provider:"a2a",name:"Draft",model:remoteId,endpoint:origin+"/agent",upstream:"b".repeat(64),priceMicros:7,budgetMicros:500,
        })});
      const locker = new pg.Client({connectionString:systemUrl,statement_timeout:10_000});
      const endpoint = (remoteId: string) => "http://127.0.0.1:" + children[1]!.port + "/api/v1/a2a/remotes/" + remoteId;
      const waitForReader = async () => {
        try {
          await eventually(async () => {
            // Identify the waiting tenant by its actual relation lock. The setup role need not see its SQL.
            const blocked = await locker.query(`SELECT DISTINCT pid FROM pg_locks
              WHERE relation = 'a2a_remotes'::regclass AND mode = 'RowShareLock'
                AND granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
            return blocked.rows.length === 1;
          }, "Request did not wait for the registration");
        } finally { await locker.query("COMMIT"); }
      };
      await locker.connect();
      try {
        for (const action of ["bind", "edit"]) {
          const victim = String(makeRemote(action).id);
          await locker.query("BEGIN");
          const deleted = await locker.query("DELETE FROM a2a_remotes WHERE id = $1 AND project_id = $2", [victim,project]);
          assert.equal(deleted.rowCount,1);
          const stale = action === "bind" ? bind(victim) : fetch(endpoint(victim), {
            method:"PATCH", headers, body:JSON.stringify({enabled:false}), signal:AbortSignal.timeout(20_000),
          });
          await waitForReader();
          assert.equal((await stale).status,action==="bind" ? 400 : 404);
          assert.equal(owner.modelConnections.list(project).length,0);
        }
        const saved = String(makeRemote("kept").id);
        const attached = await bind(saved);
        assert.equal(attached.status,201,await attached.text());
        assert.equal((await fetch(endpoint(saved),{method:"DELETE",headers})).status,204);
        assert.equal(owner.getA2ARemoteConnection(saved,project)?.enabled,false);
        assert.equal(owner.modelConnections.list(project)[0]?.model,saved);

        // Reverse the order: pause the first binding before COMMIT. DELETE
        // must refresh its snapshot after acquiring the parent lock.
        const target = String(makeRemote("pending").id);
        const source = owner.db.prepare("SELECT config_json FROM model_connections WHERE project_id=?").get(project)!;
        const config = {...JSON.parse(String(source.config_json)),model:target,skillId:"pending"};
        await locker.query("BEGIN");
        await locker.query("SELECT id FROM a2a_remotes WHERE project_id=$1 AND id=$2 FOR SHARE",[project,target]);
        await locker.query(`INSERT INTO model_connections
          (id,project_id,revision,name,config_json,secret_blob,enabled,budget_micros,updated_at)
          VALUES($1,$2,1,'Pending',$3,'',1,500,$4)`,[randomUUID(),project,JSON.stringify(config),new Date().toISOString()]);
        const removal = fetch(endpoint(target), {method:"DELETE",headers,signal:AbortSignal.timeout(20_000)});
        await waitForReader();
        assert.equal((await removal).status,204);
        assert.equal(owner.getA2ARemoteConnection(target,project)?.enabled,false);
        assert.ok(owner.modelConnections.list(project).some(binding=>binding.model===target));

        // A concurrent restore must observe deactivation even if its request
        // began while the registration still appeared enabled to readers.
        const draft = owner.modelConnections.list(project).find(binding=>binding.model===saved)!;
        owner.modelConnections.retire(project,draft.id,draft.revision,"owner");
        owner.updateA2ARemote(saved,{enabled:true},project);
        assert.ok(owner.getA2ARemoteConnection(saved,project,true));
        await locker.query("BEGIN");
        await locker.query("UPDATE a2a_remotes SET enabled=0 WHERE project_id=$1 AND id=$2",[project,saved]);
        const restore = fetch("http://127.0.0.1:" + children[0]!.port + "/api/v1/model-connections/" + draft.id,
          {method:"PATCH",headers,signal:AbortSignal.timeout(20_000),body:JSON.stringify({revision:draft.revision+1,restore:true})});
        await waitForReader();
        assert.equal((await restore).status,400);
        const archived = owner.modelConnections.list(project).find(binding=>binding.id===draft.id)!;
        assert.ok(archived.archive && !archived.enabled && archived.revision===draft.revision+1);
        assert.ok(!owner.modelConnections.summary(project).audit.some(event=>event.action==="restore"));
      } finally { await locker.end(); }
    } finally {
      finish();
      await Promise.all(children.map(child=>child.stop()));
      peer.closeAllConnections();
      peer.close();
      owner.close();
      fs.rmSync(dir, { recursive:true, force:true });
    }
  });

  it("keeps the selected A2A draft skill, approval and receipt across tenant-scoped replicas", async () => {
    const project = "peer-" + randomUUID().slice(0,8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-peer-"));
    const policy = { allowLoopback:true, timeoutMs:3000, maxResponseBytes:65536 };
    let base = "";
    let cardReads = 0;
    let onCard: (() => void) | undefined;
    const pending: Array<Record<string,unknown> | undefined> = [];
    const sends: Array<{skill:string;tenant:string;price:number}> = [];
    let contextId = "";
    let observed: unknown;
    const completedDraft = (text = "Ready for review") => ({id: "editorial-draft", contextId,
      status: {state: "TASK_STATE_COMPLETED"}, artifacts: [{artifactId: "draft", parts: [{text}]}]});
    const peer = http.createServer(async (req,res)=>{
      res.setHeader("content-type","application/json");
      if (req.url === "/card") {
        cardReads++;
        onCard?.();
        res.end(JSON.stringify({name:"Editorial",defaultInputModes:["text/plain"],defaultOutputModes:["text/plain"], skills:[{id:"outline",name:"Draft"},{id:"article",name:"Draft"}],
          supportedInterfaces:[{protocolBinding:"HTTP+JSON",protocolVersion:"1.0",tenant:"editor",url:base+"/a2a"}]}));
      } else if (req.method==="POST" && req.url==="/a2a/editor/message:send") {
        let data = "";
        for await (const part of req) data += part;
        const msg = JSON.parse(data);
        sends.push({skill:msg.metadata.skillId,tenant:msg.tenant,price:msg.metadata.maxCostMicros});
        // Observe the sender's committed state via the other replica before any reply.
        const observer = sends.length===1 ? b : a;
        pending.push(observer.db.prepare(`SELECT m.status,m.details_json,t.id AS outbound_id,t.state
          FROM model_calls m JOIN a2a_outbound_tasks t ON m.project_id=t.project_id
          WHERE m.status='reserved' AND m.project_id=? AND t.state='AGAT_OUTCOME_UNKNOWN'`).get(project));
        if (sends.length === 1) {
          contextId = msg.message.contextId;
          return res.end(JSON.stringify({task: {id: "editorial-draft", contextId, status: {state: "TASK_STATE_WORKING"}}}));
        }
        const part = {text:"Partial output",metadata:{bytes:1}};
        res.end(JSON.stringify({message:{messageId:"answer",role:"ROLE_AGENT",contextId:msg.message.contextId,parts:[part]}}));
      } else if (req.method === "GET" && req.url === "/a2a/editor/tasks/editorial-draft?historyLength=0") {
        try {
          const id = String(pending[0]?.outbound_id);
          const task = b.getA2AOutboundTask(id, project)!;
          observed = b.updateA2AOutboundTask(String(task.remoteId), "editorial-draft", completedDraft(), project, id)?.state;
        } catch (error) { observed = error; }
        res.end(JSON.stringify(completedDraft()));
      } else res.writeHead(404).end();
    });
    peer.listen(0,"127.0.0.1");
    await once(peer,"listening");
    const address = peer.address();
    assert.ok(address && typeof address === "object");
    base = "http://127.0.0.1:" + address.port;
    const replica = (id:string) => new AgatStore(":postgresql:",{
      ...storeOptions(project + id,dir), credentialsKey:"test-agat-pg-approval-" + project,
      modelEndpoints:[base+"/a2a"], modelA2APolicy:policy,
    });
    const a = replica("-a"), b = replica("-b");
    let reviewWorker: string | undefined;
    try {
      a.createProject({id:project,name:project});
      const card = await discoverA2ARemote(base+"/card","article",policy);
      const {ref,writerId} = runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const r = a.createA2ARemote({agentCardUrl:card.agentCardUrl,auth:{mode:"none"}},card,project);
        const body = {provider:"a2a",model:r.id,endpoint:card.interfaceUrl,tenant:"editor",
          name:"Reports",upstream:card.cardSha256,budgetMicros:500,priceMicros:100};
        assert.throws(()=>b.modelConnections.create(project,{...body,skillId:"outline"},"admin"),/не совпадает/);
        const c = a.modelConnections.create(project,{...body,skillId:"article"},"admin");
        a.modelConnections.limits(project,{budgetMicros:500,runMicros:100},"admin");
        const writer = b.createAgent({name:"Writer",role:"Editor",systemPrompt:"Draft",model:c.reference},project);
        assert.equal(b.modelConnections.summary(project).remotes[0]?.skillId,"article");
        return {ref:c.reference+":"+c.revision,writerId:String(writer.id)};
      });
      const submit = (input:string) => runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        return b.createRun({name:"Editorial",agentIds:[writerId],input,approvalRequired:false,publicModelContext:[ref]},project);
      });
      const oversized = submit("a".repeat(100_000));
      assert.equal((await runServerModel(a))?.reason,"lease.failed");
      assert.equal(cardReads,1);
      assert.equal(sends.length,0);
      assert.equal(b.modelConnections.summary(project).calls.length,0);
      const event = a.db.prepare("SELECT data_json FROM events WHERE type='stage.failed' AND run_id=?").get(oversized.id);
      assert.equal(JSON.parse(String(event?.data_json)).contextLimit,"a2a_input");
      const run = submit("Public text");
      const dispatch=a.withModelHttp.bind(a);
      let lockedHandoffs=0;
      try {
        a.withModelHttp=(active,binding,lease,send)=>dispatch(active,binding,lease,()=>{
          assert.equal(active,project);
          assert.ok(lease);
          const rows=[
            ["projects","id",project],["a2a_remotes","id",binding.model],["model_connections","id",binding.id],
            ["stages","id",lease.stage.id],["runs","id",lease.run.id],
            ["model_approvals","run_id",run.id],["model_calls","id",lease.leaseId],
          ] as const;
          for (const [table,column,key] of rows) {
            assert.throws(()=>b.db.prepare("SELECT "+column+" FROM "+table+" WHERE "+column+"=? FOR NO KEY UPDATE NOWAIT").get(key),
              (error:unknown)=>(error as {code?:string}).code==="55P03",table);
          }
          lockedHandoffs++;
          send();
        });
        assert.equal((await runServerModel(a))?.reason,"lease.completed");
        assert.equal(lockedHandoffs,3);
      } finally { a.withModelHttp=dispatch; }
      assert.equal(await runServerModel(b),null);
      assert.equal(cardReads,2);
      assert.deepEqual(sends,[{skill:"article",tenant:"editor",price:100}]);
      const summary = b.modelConnections.summary(project);
      assert.equal(summary.calls.length,1);
      assert.equal(summary.spentMicros,100);
      assert.equal(summary.calls[0]?.details.actualModel,"article");
      const delegated = b.db.prepare("SELECT data_json FROM events WHERE run_id=? AND type='a2a.draft.result'").all(run.id);
      assert.equal(delegated.length, 1);
      const receipt = JSON.parse(String(delegated[0]!.data_json));
      assert.equal(receipt.version, 1);
      assert.equal(receipt.outboundTaskId, summary.calls[0]!.details.requestId);
      assert.equal(receipt.status, "completed");
      assert.deepEqual(receipt.usage, {tokens: null, costMicros: 100});
      assert.equal(observed, "TASK_STATE_WORKING");
      const current = b.getA2AOutboundTask(receipt.outboundTaskId, project)!;
      const confirm = (text?: string) => b.updateA2AOutboundTask(String(current.remoteId), "editorial-draft",
        completedDraft(text), project, receipt.outboundTaskId);
      assert.equal(confirm()?.state, "TASK_STATE_COMPLETED");
      assert.throws(() => confirm("different"), /конечное состояние/);
      assert.deepEqual(a.getA2AOutboundTask(receipt.outboundTaskId, project), current);
      assert.equal(a.db.prepare("SELECT status FROM runs WHERE id=?").get(run.id)?.status,"completed");
      const interrupted = submit("Try a different draft");
      assert.equal((await runServerModel(b))?.reason,"lease.failed");
      assert.equal(await runServerModel(a),null);
      const after = a.modelConnections.summary(project);
      const failed = after.calls.find(c => "run_id" in c && c.run_id === interrupted.id);
      assert.ok(failed && "status" in failed);
      assert.equal(failed.status,"failed_unknown");
      assert.equal(failed.details.contextLimit,"a2a_output");
      assert.equal(after.spentMicros,200);
      for (const call of after.calls) assert.deepEqual(call.details.reservation,{kind:"fixed",reservedMicros:100});
      assert.equal(sends.length,2);
      assert.equal(pending.length,2);
      for (const entry of pending) {
        assert.equal(entry?.status,"reserved");
        const details = JSON.parse(String(entry.details_json));
        assert.equal(details.requestId,entry.outbound_id);
        assert.deepEqual(details.reservation,{kind:"fixed",reservedMicros:100});
        assert.equal(details.skillId,"article");
        assert.equal(details.provider,"a2a");
      }
      assert.equal(JSON.parse(String(pending[1]!.details_json)).requestId,failed.details.requestId);
      const task = b.db.prepare("SELECT state FROM a2a_outbound_tasks WHERE id=?").get(failed.details.requestId);
      assert.equal(task?.state,"AGAT_OUTCOME_UNKNOWN");
      runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const exact = a.getA2AOutboundTask(failed.details.requestId, project)!;
        assert.equal(exact.state, "AGAT_OUTCOME_UNKNOWN");
        const remote = a.getA2ARemoteConnection(String(exact.remoteId), project)!;
        // Payloads together exceed the PostgreSQL bridge's 32 MiB limit.
        // Neither the registry nor an old receipt needs the encrypted bodies.
        const message = { role:"ROLE_AGENT", parts:[{text:"x".repeat(300_000)}] };
        a.atomic(()=>{
          for (let i=0; i<101; i++) a.recordA2AOutboundTask(remote, {message:{messageId:"newer-"+i}},
            {message}, {subject:"fixture", display:"fixture"}, false);
        });
        const recent = b.listRecentA2AOutboundTasks(project);
        assert.equal(recent.length, 100);
        assert.equal(recent.some(item => item.id === exact.id), false);
        assert.deepEqual(b.getA2AOutboundTask(failed.details.requestId, project), exact);
        // Confirming the provider charge must not confirm delivery of the draft.
        const invoice = {connectionId:String(failed.connection_id),runId:interrupted.id,revision:Number(failed.revision),
          receiptSha256:"a".repeat(64),costMicros:0,reservedMicros:100};
        // Commit on another replica after the connection totals but before the
        // run totals and journal page. A mixed read would lose the hold.
        const registry=b.modelConnections, list=registry.list;
        let settled:ReturnType<typeof reconcileModelCall>|undefined;
        registry.list=(tenant)=>{
          const connections=list.call(registry,tenant);
          settled=reconcileModelCall(a,project,String(failed.id),invoice,"owner");
          return connections;
        };
        try {
          const during=registry.summary(project,{calls:"held"});
          assert.equal(during.confirmedMicros,100);
          assert.equal(during.heldMicros,100);
          assert.equal(during.connections.find(c=>c.id===failed.connection_id)?.heldMicros,100);
          assert.deepEqual(during.calls.map(c=>c.id),[failed.id]);
          assert.deepEqual(during.calls[0]!.runSpend,{spentMicros:100,confirmedMicros:0,heldMicros:100});
          assert.equal(during.audit.some(row=>row.action==="reconcile"),false);
        } finally { registry.list=list; }
        assert.ok(settled);
        assert.equal(settled.status,"failed_settled");
        assert.deepEqual(reconcileModelCall(b,project,String(failed.id),invoice,"owner"),{...settled,replayed:true});
        assert.throws(()=>reconcileModelCall(b,project,String(failed.id),{...invoice,costMicros:100},"owner"),{status:409});
        const verified=b.modelConnections.summary(project);
        assert.equal(verified.spentMicros,100);
        assert.equal(verified.heldMicros,0);
        assert.equal(verified.confirmedMicros,100);
        assert.deepEqual(b.modelConnections.summary(project,{calls:"held"}).calls,[]);
        assert.equal(verified.audit.filter(entry=>entry.action==="reconcile").length,1);
        assert.deepEqual(a.getA2AOutboundTask(failed.details.requestId,project),exact);
        assert.equal(sends.length,2);
      });
      runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope("default");
        assert.equal(a.getA2AOutboundTask(failed.details.requestId, project), null);
        assert.deepEqual(b.listRecentA2AOutboundTasks(project), []);
        const foreign = a.modelConnections.summary(project);
        assert.deepEqual(foreign.remotes,[]);
        assert.deepEqual(foreign.calls,[]);
      });
      const revoked = submit("Approved until the peer card is read");
      let removed = 0;
      onCard = () => runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        removed = Number(b.db.prepare("DELETE FROM model_approvals WHERE project_id=? AND run_id=?").run(project,revoked.id).changes);
      });
      assert.equal((await runServerModel(a))?.reason,"lease.failed");
      assert.equal(removed,1);
      assert.equal(sends.length,2);
      const afterRevocation = b.modelConnections.summary(project);
      assert.equal(afterRevocation.calls.find(call=>"run_id" in call && call.run_id===revoked.id)?.status,"blocked");
      assert.equal(afterRevocation.spentMicros,100);
      assert.equal(afterRevocation.heldMicros,0);
      const during = submit("Revoked by project while waiting for the Agent Card");
      let switches = 0;
      onCard = () => runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        setModelPolicy(b,project,"admin",{enabled:false,revision:0});
        switches = setModelPolicy(b,project,"admin",{enabled:true,revision:1}).revision;
      });
      assert.equal((await runServerModel(a))?.reason,"lease.failed");
      assert.equal(switches,2);
      assert.equal(sends.length,2);
      const afterChange = b.modelConnections.summary(project);
      assert.equal(afterChange.calls.find(call=>"run_id" in call && call.run_id===during.id)?.status,"blocked");
      assert.equal(afterChange.spentMicros,100);
      assert.equal(afterChange.heldMicros,0);
      assert.throws(()=>submit("Obsolete permission"),/получателей/);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope("default");
        assert.throws(()=>setModelPolicy(a,project,"other",{enabled:false,revision:2}),/Проект недоступен/);
        assert.throws(()=>a.modelConnections.transferPolicy(project),/Проект недоступен/);
      });
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        assert.throws(()=>setModelPolicy(a,project,"admin",{enabled:false,revision:0}),/изменилось/);
        assert.deepEqual(a.modelConnections.transferPolicy(project),{enabled:true,revision:2,configurable:true});
        assert.equal(a.modelConnections.runOptions(project)[0]?.consentReference,ref+":policy:2");
        assert.equal(a.modelConnections.summary(project).audit.filter(r=>r.target==="policy:external-models").length,2);
      });

      const sequential=runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const request = {name:"Review subsequent output",input:"Public question",approvalRequired:false,
          agentIds:[writerId,writerId],publicModelContext:[ref+":policy:2"]};
        const who = {actor:"operator", requestSha256:"1".repeat(64)};
        const {reviewSha256} = b.reviewRunLaunch(request,project,who);
        assert.throws(()=>a.createRun({...request,input:"Changed"},project,null,{...who,reviewSha256}),/Данные запуска изменились/);
        const binding = b.modelConnections.resolve(project,ref);
        const projectFree = () => b.db.prepare("SELECT id FROM projects WHERE id=? FOR NO KEY UPDATE SKIP LOCKED").get(project);
        const agentFree = () => b.db.prepare("SELECT id FROM a2a_remotes WHERE project_id=? AND id=? FOR NO KEY UPDATE SKIP LOCKED")
          .get(project,binding.model);
        const modelFree = () => b.db.prepare("SELECT id FROM model_connections WHERE project_id=? AND id=? FOR NO KEY UPDATE SKIP LOCKED")
          .get(project,binding.id);
        assert.ok(projectFree() && agentFree() && modelFree());
        const prepare = a.db.prepare.bind(a.db);
        let read = false, approved = false;
        try {
          a.db.prepare = sql => {
            if (sql.includes("AS effective_system_prompt")) {
              assert.equal(projectFree(),undefined);
              read = true;
            }
            if (sql.includes("INSERT INTO model_approvals")) {
              assert.equal(modelFree(),undefined);
              assert.equal(agentFree(),undefined);
              approved = true;
            }
            return prepare(sql);
          };
          const run = a.createRun(request,project,null,{...who,reviewSha256});
          assert.ok(read && approved);
          assert.ok(projectFree() && agentFree() && modelFree());
          return run;
        } finally { a.db.prepare = prepare; }
      });
      const earlier=b.leaseServerModel()!;
      assert.equal(earlier.run.id,sequential.id);
      b.completeLease(EXECUTOR,earlier.leaseId,"Earlier result");
      const stage=String(a.db.prepare("SELECT id FROM stages WHERE run_id=? AND position=1").get(sequential.id)?.id);
      assert.equal(a.leaseServerModel(),null);
      runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const actor="operator";
        const before=a.reviewModelStage(stage,project,actor);
        assert.equal(before.historyCount,1);
        b.db.prepare("UPDATE stages SET output='Corrected result' WHERE id=?").run(earlier.stage.id);
        assert.throws(()=>b.decideApproval(stage,true,project,undefined,{actor,reviewSha256:before.reviewSha256}),/Данные передачи изменились/);
        const current=b.reviewModelStage(stage,project,actor);
        assert.notEqual(before.reviewSha256,current.reviewSha256);
        a.decideApproval(stage,true,project,undefined,{actor,reviewSha256:current.reviewSha256});
        assert.throws(()=>b.decideApproval(stage,true,project,undefined,{actor,reviewSha256:current.reviewSha256}),/не найден/);
      });
      const next=b.leaseServerModel()!;
      assert.equal(next.stage.id,stage);
      assert.equal(next.context[0]?.output,"Corrected result");
      b.cancelRun(sequential.id,project);
      runWithPostgresSystemScope(()=>{
        // As in the HTTP handler, only the system snapshot reads global
        // release trust. Keep a live node even when this test runs alone.
        reviewWorker = a.registerNode({enrollmentToken:"test", name:project, platform:"test",
          models:[project], region:cellRegion, residencyDomain:cellResidencyDomain}).id;
        const fleet = a.scenarioFleetReadiness(project);
        assert.ok(fleet.eligibleWorkerIds.includes(reviewWorker));
        enterPostgresTenantScope(project);
        const position={x:0,y:0};
        const parallel=a.createAgent({name:"Other",role:"Worker",model:project,systemPrompt:"Local task"},project);
        const nodes:import("../src/types.js").ProcessGraphNode[]=[
          {id:"begin",type:"start",name:"Start",position,config:{}},
          {id:"fork",type:"parallel_fork",name:"Fork",position,config:{}},
          {id:"other",type:"agent",name:"Other",position,config:{agentId:String(parallel.id)}},
          {id:"agent",type:"agent",name:"Agent",position,config:{agentId:writerId,approvalRequired:true,
            approvalForm:{title:"Form",description:"Confirm",fields:[{id:"answer",label:"Answer",type:"text",required:true}]}}},
          {id:"join",type:"parallel_join",name:"Join",position,config:{forkId:"fork"}},
          {id:"end",type:"end",name:"End",position,config:{}},
        ];
        const edges=["begin fork","fork other","fork agent","other join","agent join","join end"].map((pair,i)=>{
          const [source,target]=pair.split(" ");
          return {id:"e"+i,source:source!,target:target!,branch:"default" as const};
        });
        const proc=String(a.createProcess({name:"Model review",graph:{nodes,edges}},project).id);
        a.publishProcess(proc,project);
        const instance=a.startProcess(proc,{input:"Summary",publicModelContext:[ref+":policy:2"]},project,
          {fleet,runtime:{mode:"database",connected:true},mcpEnabled:false})!;
        const run=String(instance.runId);
        const decision=String(b.db.prepare("SELECT id FROM stages WHERE run_id=? AND status='waiting_approval'").get(run)?.id);
        const form={answer:"Ready"},actor="operator";
        const {reviewSha256}=b.reviewModelStage(decision,project,actor,form);
        const sibling=String(b.db.prepare("SELECT id FROM stages WHERE run_id=? AND process_node_id='other'").get(run)?.id);
        b.atomic(()=>{
          assert.ok(b.db.prepare("SELECT id FROM stages WHERE id=? FOR UPDATE").get(sibling));
          assert.throws(()=>a.decideApproval(decision,true,project,form,{actor,reviewSha256}),/Состояние этапов обновляется/);
          assert.throws(()=>a.decideApproval(decision,false,project),/Состояние этапов обновляется/);
        });
        b.atomic(()=>{
          assert.ok(b.db.prepare("SELECT id FROM process_instances WHERE run_id=? FOR UPDATE").get(run));
          assert.throws(()=>a.decideApproval(decision,true,project,form,{actor,reviewSha256}),/Состояние процесса обновляется/);
          assert.throws(()=>a.decideApproval(decision,false,project),/Состояние процесса обновляется/);
        });
        assert.equal(b.reviewModelStage(decision,project,actor,form).reviewSha256,reviewSha256);
        const available=()=>b.db.prepare("SELECT id FROM process_instances WHERE run_id=? FOR NO KEY UPDATE SKIP LOCKED").get(run);
        assert.ok(available());
        const original=a.db.prepare.bind(a.db);
        let observed=false;
        try {
          a.db.prepare=sql=>{
            if (!observed && /UPDATE runs SET status/i.test(sql)) {
              // A second session must see the instance locked already when
              // approval is about to write the run, as on sibling completion.
              assert.equal(available(),undefined);
              assert.equal(b.db.prepare("SELECT id FROM stages WHERE id=? FOR UPDATE SKIP LOCKED").get(sibling),undefined);
              observed=true;
            }
            return original(sql);
          };
          a.decideApproval(decision,true,project,form,{actor,reviewSha256});
        } finally { a.db.prepare=original; }
        assert.equal(observed,true);
        assert.ok(available());
        b.cancelRun(run,project);
      });
    } finally {
      if (reviewWorker) a.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(reviewWorker);
      peer.closeAllConnections();
      await new Promise<void>(resolve=>peer.close(()=>resolve()));
      a.close(); b.close(); fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  it("serializes competing model charges and receipt replacements on different coordinators", async t => {
    const suffix=randomUUID().slice(0,8), project="charge-"+suffix, admin=randomUUID(), key=randomUUID();
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"agat-pg-charge-"));
    const policy={allowLoopback:true,timeoutMs:5000,maxResponseBytes:65536};
    let base="", sends=0, holdResponse=false;
    const peer=http.createServer((req,res)=>{
      res.setHeader("content-type","application/json");
      if (req.url==="/card") {
        return res.end(JSON.stringify({name:"Draft",defaultInputModes:["text/plain"],defaultOutputModes:["text/plain"],
          skills:[{id:"article",name:"Article"}],
          supportedInterfaces:[{protocolBinding:"HTTP+JSON",protocolVersion:"1.0",url:base+"/a2a"}]}));
      }
      if (req.method==="POST" && req.url==="/a2a/message:send") {
        req.resume();
        sends++;
        if (holdResponse) return;
        // The call was sent but the peer cannot confirm the outcome.
        return res.writeHead(503).end("{}");
      }
      res.writeHead(404).end();
    });
    let opened:AgatStore|undefined;
    t.after(async()=>{
      peer.closeAllConnections();
      await new Promise<void>(resolve=>peer.close(()=>resolve()));
      try { opened?.close(); } finally { fs.rmSync(dir,{recursive:true,force:true}); }
    });
    peer.listen(0,"127.0.0.1");
    await once(peer,"listening");
    const address=peer.address();
    assert.ok(address && typeof address==="object");
    base="http://127.0.0.1:"+address.port;
    const observer=new AgatStore(":postgresql:",{...storeOptions(project+"-observer",dir),
      credentialsKey:key,modelEndpoints:[base+"/a2a"],modelA2APolicy:policy});
    opened=observer;
    const children:Array<Awaited<ReturnType<typeof startCoordinatorProcess>>>=[];
    const locker=new pg.Client({connectionString:systemUrl,statement_timeout:15_000});
    const repeatable=new URL(tenantUrl);
    repeatable.searchParams.set("options","-cdefault_transaction_isolation=repeatable\\ read");
    const monitor=new pg.Client({connectionString:repeatable.href,statement_timeout:15_000});
    const previous=observer.getSetting("scheduler_mode") as "auto"|"parallel"|"sequential";
    const max=Number(observer.getSetting("global_max_concurrency"));
    const executor="__agat_server_models__";
    const before=observer.db.prepare("SELECT max_concurrency FROM nodes WHERE id=?").get(executor);
    try {
      await locker.connect();
      await monitor.connect();
      assert.equal((await monitor.query("SHOW default_transaction_isolation")).rows[0].default_transaction_isolation,"repeatable read");
      // Allow two concurrent leases on the shared virtual node for this test only.
      observer.updateScheduler("parallel",2);
      const stamp=new Date().toISOString();
      observer.db.prepare(`INSERT INTO nodes(id,name,platform,token_hash,trust_kind,status,last_seen,created_at,updated_at,max_concurrency)
        VALUES (?,?,'coordinator',?,'server','offline',?,?,?,2) ON CONFLICT(id) DO UPDATE SET max_concurrency=2`)
        .run(executor,executor,randomUUID(),stamp,stamp,stamp);
      observer.createProject({id:project,name:project,homeRegion:cellRegion,allowedRegions:[cellRegion],residencyDomain:cellResidencyDomain});
      const card=await discoverA2ARemote(base+"/card","article",policy);
      const {writer,connection}=runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        const r=observer.createA2ARemote({agentCardUrl:card.agentCardUrl,auth:{mode:"none"}},card,project);
        const connection=observer.modelConnections.create(project,{name:"Draft",provider:"a2a",model:r.id,endpoint:card.interfaceUrl,
          upstream:card.cardSha256,skillId:"article",priceMicros:100,budgetMicros:500},"admin");
        observer.modelConnections.limits(project,{budgetMicros:100,runMicros:100},"admin");
        const writer=observer.createAgent({name:"Writer",role:"Editor",systemPrompt:"Draft",model:connection.reference},project);
        return {writer,connection};
      });
      const startReplica=(i:number)=>startCoordinatorProcess(coordinatorProcessEnvironment(
        project+"-"+i,dir,{AGAT_ADMIN_TOKEN:admin,AGAT_CREDENTIALS_KEY:key,AGAT_POSTGRES_TENANT_URL:repeatable.href,
          AGAT_A2A_ENABLED:"true",AGAT_A2A_OUTBOUND_ENABLED:"true",AGAT_A2A_ALLOW_LOOPBACK_OUTBOUND:"true",
          AGAT_MODEL_ENDPOINTS:base+"/a2a"}));
      for (const i of [0,1]) children.push(await startReplica(i));
      const block=async()=>{
        await locker.query("BEGIN");
        const result=await locker.query("SELECT project_id FROM model_budgets WHERE project_id=$1 FOR UPDATE",[project]);
        assert.equal(result.rowCount,1);
      };
      const blocker=(await locker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const waitForBoth=async(client:pg.Client,role:"system"|"tenant")=>{
        const until=performance.now()+20_000;
        while (performance.now()<until) {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          // A row lock may queue the second coordinator behind the first.
          const {rows}=await client.query(`WITH RECURSIVE waiters(pid) AS (
              SELECT $1::int
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN waiters w ON w.pid=ANY(pg_blocking_pids(a.pid))
              WHERE a.application_name=ANY($2::text[])
            )
            SELECT DISTINCT a.application_name FROM pg_stat_activity a JOIN waiters USING(pid)
            WHERE a.pid<>$1 AND a.wait_event_type='Lock' AND a.query LIKE '%FROM model_budgets%FOR UPDATE%'`,
            [blocker,[0,1].map(i=>"agat-"+project+"-"+i+"-"+role)]);
          if (rows.length===2) return;
          await delay(30);
        }
        assert.fail("Both coordinators must contend on the same project budget");
      };
      await block();
      const runs=runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        return ["First","Second"].map(name=>observer.createRun({name,agentIds:[String(writer.id)],input:"Public",
          approvalRequired:false,publicModelContext:[connection.reference+":1"]},project));
      });
      await waitForBoth(locker,"system");
      assert.equal(sends,0);
      await locker.query("COMMIT");
      await eventually(async()=>runs.every(r=>observer.getRun(r.id,project)?.status==="failed"),"Both runs should terminate");
      const summary=()=>observer.modelConnections.summary(project);
      const held=summary();
      assert.equal(held.calls.length,1);
      const call=held.calls[0]!;
      assert.ok(runs.some(r=>r.id===call.run_id));
      const denied=runs.find(r=>r.id!==call.run_id)!;
      assert.equal(observer.db.prepare("SELECT message FROM events WHERE run_id=? AND type='stage.failed'").get(denied.id)?.message,
        "Недостаточный бюджет проекта, запуска или подключения");
      assert.equal(call.status,"failed_unknown");
      assert.equal(held.spentMicros,100);
      assert.equal(sends,1);
      const settle=async(i:number)=>{
        const response=await fetch("http://127.0.0.1:"+children[i]!.port+"/api/v1/model-calls/"+call.id+"/settlement",{
          method:"PUT",headers:{"content-type":"application/json","x-agat-admin-token":admin,"x-agat-project-id":project},
          body:JSON.stringify({connectionId:connection.id,runId:call.run_id,revision:1,reservedMicros:100,
            receiptSha256:"b".repeat(64),costMicros:40+i}),signal:AbortSignal.timeout(30_000)});
        return {status:response.status,data:await response.json() as {chargedMicros:number;replayed:boolean}};
      };
      await block();
      const responses=Promise.all([settle(0),settle(1)]);
      const [results]=await Promise.all([responses,
        waitForBoth(monitor,"tenant").finally(()=>locker.query("COMMIT"))]);
      assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
      const winner=results.findIndex(result=>result.status===200);
      assert.equal(results[winner]!.data.chargedMicros,40+winner);
      assert.equal(results[winner]!.data.replayed,false);
      assert.deepEqual((await settle(winner)).data,{...results[winner]!.data,replayed:true});
      const final=summary();
      assert.equal(final.spentMicros,40+winner);
      assert.equal(final.audit.filter(row=>row.action==="reconcile").length,1);
      assert.equal(sends,1);
      // Hold the existing row until both HTTP requests reach the lock. The
      // loser must observe the winner's revision even for identical limits.
      const editBudget=async(i:number)=>{
        const response=await fetch("http://127.0.0.1:"+children[i]!.port+"/api/v1/model-budgets",{
          method:"PUT",headers:{"content-type":"application/json","x-agat-admin-token":admin,"x-agat-project-id":project},
          body:JSON.stringify({revision:1,budgetMicros:100,runMicros:100}),signal:AbortSignal.timeout(30_000)});
        return {status:response.status,data:await response.json() as {budgetRevision?:number;code?:string}};
      };
      assert.equal(final.budgetRevision,1);
      await block();
      const [edits]=await Promise.all([Promise.all([editBudget(0),editBudget(1)]),
        waitForBoth(monitor,"tenant").finally(()=>locker.query("COMMIT"))]);
      assert.deepEqual(edits.map(r=>r.status).sort(),[200,409]);
      assert.equal(edits.find(r=>r.status===200)?.data.budgetRevision,2);
      assert.equal(edits.find(r=>r.status===409)?.data.code,"MODEL_REVISION_CONFLICT");
      assert.equal(summary().budgetRevision,2);
      assert.equal(summary().audit.filter(row=>row.action==="limits").length,2);
      // Leave one sender, then stop its test process while the peer has
      // the request. The replacement reads the persisted reservation.
      await children.pop()!.stop();
      observer.modelConnections.limits(project,{revision:2,budgetMicros:500,runMicros:100},"admin");
      holdResponse=true;
      const lost=runWithPostgresSystemScope(()=>{
        enterPostgresTenantScope(project);
        return observer.createRun({name:"Interrupted",agentIds:[String(writer.id)],input:"Public",
          approvalRequired:false,publicModelContext:[connection.reference+":1"]},project);
      });
      await eventually(async()=>sends===2,"The peer should receive the second paid request");
      const sender=children[0]!;
      const old=new Date(Date.now()-180_000).toISOString();
      const senderStatus=()=>observer.db.prepare("SELECT status FROM coordinator_replicas WHERE instance_id=?")
        .get(project+"-0")?.status;
      let interrupted:typeof call;
      assert.ok(sender.crash());
      const exit=await within(sender.closed,5000,"The sender did not exit");
      try {
        assert.equal(exit.signal,"SIGKILL");
        interrupted=summary().calls.find(c=>c.run_id===lost.id)!;
        assert.equal(interrupted.status,"reserved");
        assert.ok(interrupted.details.requestId);
        assert.equal(summary().heldMicros,100);
        observer.db.prepare("UPDATE stages SET lease_expires_at=? WHERE run_id=?").run(old,lost.id);
        assert.equal(senderStatus(),"ready");
      } finally {
        // SIGKILL leaves the heartbeat ready for three minutes. Restart the
        // exited instance even on assertion failure so teardown can retire
        // its row normally before the next test exercises migration.
        children.push(await startReplica(0));
      }
      await eventually(async()=>observer.getRun(lost.id,project)?.status==="failed","The lease should expire without a retry");
      const api="http://127.0.0.1:"+children[1]!.port+"/api/v1";
      const headers={"content-type":"application/json","x-agat-admin-token":admin,"x-agat-project-id":project};
      const recover=async()=>{
        const reply=await fetch(api+"/model-calls/"+interrupted.id+"/settlement",{method:"PUT",headers,
          body:JSON.stringify({connectionId:connection.id,revision:1,reservedMicros:100,runId:lost.id,
            receiptSha256:"c".repeat(64),interrupted:true,costMicros:0}),signal:AbortSignal.timeout(30_000)});
        return {status:reply.status,data:await reply.json() as {replayed:boolean;status:string}};
      };
      assert.equal((await recover()).status,409);
      observer.db.prepare("UPDATE stages SET updated_at=? WHERE run_id=?").run(old,lost.id);
      observer.db.prepare("UPDATE model_calls SET created_at=? WHERE id=?").run(old,String(interrupted.id));
      const pending=await fetch(api+"/model-connections?calls=held",{headers,signal:AbortSignal.timeout(30_000)});
      assert.equal(pending.status,200);
      const view=await pending.json() as ReturnType<typeof summary>;
      assert.equal(view.calls[0]?.id,interrupted.id);
      assert.equal(view.calls[0]?.interrupted,true);
      // A stale journal page cannot commit against a stage concurrently
      // modified by another transaction, even after reading the call row.
      await locker.query("BEGIN");
      await locker.query("UPDATE stages SET updated_at=$1 WHERE run_id=$2",[new Date().toISOString(),lost.id]);
      const [stale]=await Promise.all([recover(),eventually(async()=>{
        const result=await monitor.query(`SELECT 1 FROM pg_stat_activity
          WHERE application_name=$1 AND wait_event_type='Lock' AND $2=ANY(pg_blocking_pids(pid))
            AND query LIKE '%FOR UPDATE OF s%'`,["agat-"+project+"-0-tenant",blocker]);
        return result.rowCount===1;
      },"Recovery must recheck the locked stage").finally(()=>locker.query("COMMIT"))]);
      assert.equal(stale.status,409);
      assert.equal(summary().heldMicros,100);
      observer.db.prepare("UPDATE stages SET updated_at=? WHERE run_id=?").run(old,lost.id);
      const recorded=await recover();
      assert.equal(recorded.status,200);
      assert.equal(recorded.data.status,"failed_settled");
      assert.equal(recorded.data.replayed,false);
      assert.deepEqual((await recover()).data,{...recorded.data,replayed:true});
      assert.equal(summary().heldMicros,0);
      assert.equal(summary().audit.filter(row=>row.action==="reconcile").length,2);
      assert.equal(observer.getRun(lost.id,project)?.status,"failed");
      assert.equal(sends,2);
      assert.deepEqual(await children.pop()!.stop(),{code:0,signal:null});
      assert.equal(senderStatus(),"stopped");
      const max=Number.MAX_SAFE_INTEGER;
      observer.db.prepare(`INSERT INTO model_calls(id,project_id,connection_id,revision,run_id,stage_id,
        context_sha256,status,charged_micros,details_json,created_at)
        VALUES (?,?,?,1,?,?,?,'settled',?,'{}',?)`).run(randomUUID(),project,connection.id,String(call.run_id),
          randomUUID(),"d".repeat(64),max,new Date().toISOString());
      const large=summary(), exact=String(BigInt(max)+BigInt(40+winner));
      assert.equal(large.spentMicros,exact);
      assert.equal(large.connections[0]?.confirmedMicros,exact);
      assert.equal(large.calls[0]?.runSpend.spentMicros,exact);
    } finally {
      await locker.query("ROLLBACK").catch(()=>{});
      await locker.end();
      await monitor.end();
      await Promise.all(children.map(child=>child.stop()));
      observer.db.prepare("UPDATE nodes SET max_concurrency=? WHERE id=?").run(Number(before?.max_concurrency ?? 1),executor);
      observer.updateScheduler(previous,max);
    }
  });

  it("releases the remaining resources in order after a worker drain fails", async () => {
    const released: string[] = [];
    const timeout = new Error("worker timeout");
    await assert.rejects(releaseResources(
      async () => { released.push("worker"); throw timeout; },
      () => released.push("server"),
      async () => { released.push("database"); },
    ), (error: unknown) => error instanceof AggregateError && error.errors[0] === timeout);
    assert.deepEqual(released, ["worker", "server", "database"]);
  });

  for (const concurrent of ["scheduler","capacity","router","example"] as const) it("rechecks publication after a concurrent " + concurrent + " change", () => {
    const project = "pack-publish-" + randomUUID().slice(0,8);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pack-publish-"));
    const first = store(project + "-first", directory), second = store(project + "-second", directory);
    const previous = first.getSetting("scheduler_mode") as "auto" | "parallel" | "sequential";
    const max = Number(first.getSetting("global_max_concurrency"));
    const previousRouter = first.getModelRouterPolicy();
    let node: string | undefined;
    try {
      first.createProject({id:project, name:project, homeRegion:cellRegion, allowedRegions:[cellRegion], residencyDomain:cellResidencyDomain});
      const context = {runtime:{mode:"database" as const, connected:true}, mcpEnabled:false};
      const test = decisionFixture(first, {project, model:project, region:cellRegion, residencyDomain:cellResidencyDomain}, context);
      node = test.golden.node;
      Object.assign(context, {fleet:first.scenarioFleetReadiness(project)});
      const waiting = concurrent === "example" ? sampleRun(first,test.golden,{project,context,deferVote:true}) : null;
      enterPostgresTenantScope(project);
      const vote = waiting && second.db.prepare("SELECT id FROM stages WHERE run_id=? AND status='waiting_approval'").get(waiting);
      test.advance("draft","verify","review","approve");
      const publish = test.action("publish");
      const original = first.packDecisionWrite.bind(first);
      let overlap = true;
      first.packDecisionWrite = work => original(() => {
        if (overlap) {
          overlap = false;
          assert.equal(first.db.prepare("SELECT id FROM projects WHERE id=?").get(project)?.id,project);
          if (concurrent === "scheduler") {
            runWithPostgresSystemScope(() => second.updateScheduler(previous === "auto" ? "parallel" : "auto",max));
          } else if (concurrent === "capacity") {
            runWithPostgresSystemScope(() => second.updateScheduler(previous,max === 1 ? 2 : 1));
          } else if (concurrent === "router") {
            runWithPostgresSystemScope(() => second.updateModelRouterPolicy({enabled:!previousRouter.enabled}));
          } else {
            assert.ok(vote && typeof vote.id === "string");
            second.decideApproval(vote.id,true,project);
          }
        }
        return work();
      });
      assert.throws(() => test.decide(publish),{status:409});
      assert.equal(test.view().state.status,"approved");
      assert.equal(test.view().review,null);
      assert.equal(publishedPack(second,test.actor,context).status,"unpublished");
      assert.equal(test.advance("reject").state.total,5);
    } finally {
      try {
        runWithPostgresSystemScope(() => {
          try {
            if (concurrent === "scheduler" || concurrent === "capacity") first.updateScheduler(previous,max);
            if (concurrent === "router") first.updateModelRouterPolicy(previousRouter);
            if (node) first.db.prepare("UPDATE nodes SET status='offline' WHERE id=?").run(node);
          } finally { first.close(); second.close(); }
        });
      } finally { fs.rmSync(directory,{recursive:true,force:true}); }
    }
  });

  it("serializes report decisions across concurrent snapshots and replays responses in the same project", () => {
    const project = "pack-decisions-" + randomUUID().slice(0,8);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pack-decisions-"));
    const first = store(project + "-first", directory), second = store(project + "-second", directory);
    let node: string | undefined;
    try {
      first.createProject({id:project, name:project, homeRegion:cellRegion, allowedRegions:[cellRegion], residencyDomain:cellResidencyDomain});
      const context = {runtime:{mode:"database" as const, connected:true}, mcpEnabled:false};
      const test = decisionFixture(first, {project, model:project, region:cellRegion, residencyDomain:cellResidencyDomain}, context);
      node = test.golden.node;
      Object.assign(context, {fleet:first.scenarioFleetReadiness(project)});
      enterPostgresTenantScope(project);
      const winning = test.action("draft"), stale = test.action("draft");
      const original = first.packDecisionWrite.bind(first);
      let overlap = true;
      // Start a real tenant transaction, commit a second coordinator's
      // decision after the first snapshot, then continue the old writer.
      first.packDecisionWrite = work => original(() => {
        if (overlap) {
          overlap = false;
          assert.equal(first.db.prepare("SHOW transaction_isolation").get()?.transaction_isolation, "repeatable read");
          assert.equal(first.db.prepare("SELECT id FROM projects WHERE id=?").get(project)?.id, project);
          decidePackRelease(second, test.actor, winning, context);
        }
        return work();
      });
      assert.throws(() => test.decide(stale), {code:"pack_revision", status:409});
      assert.equal(test.decide(winning).replayed, true);
      const approved = test.advance("verify", "review", "approve");
      assert.equal(approved.state.total, 4);
      assert.equal(approved.state.status, "approved");
      assert.deepEqual(packDecisions(second, test.actor, context), approved);
      assert.equal(approved.review?.policySha256, test.preview.policySha256);
      const publish = test.action("publish");
      const event = test.decide(publish);
      assert.equal(event.state.publication?.health,"current");
      assert.equal(decidePackRelease(second, test.actor, publish, context).replayed,true);
      const current = publishedPack(second,test.actor,context);
      assert.equal(current.publication?.revision,event.receipt.revision);
      const observe = test.action("observe"), rollback = test.action("rollback");
      let withdraw = true;
      first.packDecisionWrite = work => original(() => {
        if (withdraw) {
          withdraw = false;
          assert.equal(first.db.prepare("SELECT id FROM projects WHERE id=?").get(project)?.id, project);
          const retired = decidePackRelease(second,test.actor,rollback,context);
          assert.equal(retired.state.status,"rolled_back");
        }
        return work();
      });
      assert.throws(() => test.decide(observe),{code:"pack_revision"});
      assert.deepEqual(publishedPack(first,test.actor,context),{status:"unpublished",publication:null});
      assert.equal(test.decide(publish).state.status,"rolled_back");
      assert.equal(test.view().state.total,6);
      test.advance("draft","verify","review");
      const next = getInternalReportPack(2);
      const target = {version:next.version, manifestSha256:next.manifestSha256};
      second.installProcessPack(next.id, {...target,model:project,knowledgeCollectionIds:test.golden.installation.knowledgeCollectionIds}, project, context);
      const approving = test.action("approve");
      let switchVersion = true;
      first.packDecisionWrite = work => original(() => {
        if (switchVersion) {
          switchVersion = false;
          assert.equal(first.db.prepare("SELECT id FROM projects WHERE id=?").get(project)?.id, project);
          second.activateProcessPack(next.id, {...target,expectedActiveManifestSha256:test.candidate.manifestSha256},project,context);
        }
        return work();
      });
      assert.throws(() => test.decide(approving), {status:409});
      const pending = packDecisions(second, test.actor, context);
      assert.equal(pending.state.status,"reviewed");
      assert.equal(pending.review,null);
      assert.equal(test.decide(test.action("reject")).state.status,"rejected");

      const selected = {version:1,manifestSha256:test.candidate.manifestSha256};
      second.activateProcessPack(next.id, {...selected,expectedActiveManifestSha256:target.manifestSha256}, project, context);
      const changes = (store: AgatStore) => readUsageMetrics(store, project, new URLSearchParams({
        sample:"test", cohortId:"", timeZone:"UTC", from:"2000-01-01T00:00:00.000Z", to:"now", asOf:"now",
      })).projectChanges;
      assert.deepEqual(changes(first), {
        switches:[{fromVersion:1,toVersion:2,count:1},{fromVersion:2,toVersion:1,count:1}],
        withdrawals:[{version:1,count:1}],
      });
      assert.deepEqual(changes(second),changes(first));
      const prepare = first.db.prepare.bind(first.db);
      try {
        // A genuine SQL failure aborts a PostgreSQL transaction until it
        // rolls back. The independent stream must still be readable.
        for (const broken of ["switches","withdrawals"] as const) {
          first.db.prepare = sql => {
            if (broken === "switches" ? sql === REPORT_SWITCH_QUERY : sql.includes("ORDER BY id LIMIT 1 OFFSET ?")) {
              prepare("SELECT 1/0 AS interrupted").get();
            }
            return prepare(sql);
          };
          assert.deepEqual(changes(first), {
            switches:broken==="switches" ? null : [{fromVersion:1,toVersion:2,count:1},{fromVersion:2,toVersion:1,count:1}],
            withdrawals:broken==="withdrawals" ? null : [{version:1,count:1}],
          });
        }
      } finally { first.db.prepare = prepare; }
      assert.deepEqual(changes(first),changes(second));
      const candidate = {...selected,candidateSha256:first.previewPackRelease(selected, project, context).candidateSha256!};
      test.decide({...test.action("draft"),candidate});
      const input = {...test.command,...candidate};
      const result = first.evaluatePackRelease(input,project,context);
      const evidence = {...input,goldenSha256:result.goldenSha256,outcomeSha256:result.preview.outcome?.outcomeSha256};
      test.decide({...test.action("verify"),evidence});
      test.decide({...test.action("review"),policySha256:result.preview.policySha256});
      const nextApproval = test.action("approve");
      let changeScore = true;
      first.packDecisionWrite = work => original(() => {
        if (changeScore) {
          changeScore = false;
          assert.equal(first.db.prepare("SELECT id FROM projects WHERE id=?").get(project)?.id, project);
          assert.ok(second.reviewEvalItem(test.golden.items.reviewer!,{overallScore:100,rationale:"New assessment"},project,"other"));
        }
        return work();
      });
      assert.throws(() => test.decide(nextApproval), {status:409});
      assert.equal(test.view().state.status, "reviewed");
      assert.equal(test.view().review, null);
    } finally {
      try {
        runWithPostgresSystemScope(() => {
          try { if (node) first.db.prepare("UPDATE nodes SET status='offline' WHERE id=?").run(node); }
          finally { first.close(); second.close(); }
        });
      } finally { fs.rmSync(directory,{recursive:true,force:true}); }
    }
  });

  it("records the accepted example on both replicas and drops a mismatched file receipt", () => {
    const project = "pack-outcome-" + randomUUID().slice(0,8);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pack-outcome-"));
    const first = store(project + "-first", directory), second = store(project + "-second", directory);
    const manifest = getInternalReportPack(1), model = project + "-worker";
    const target = {version:manifest.version, manifestSha256:manifest.manifestSha256};
    let node: string | undefined;
    try {
      first.createProject({id:project, name:project, homeRegion:cellRegion, allowedRegions:[cellRegion], residencyDomain:cellResidencyDomain});
      const installation = first.installProcessPack(manifest.id, {...target, model}, project).installation!;
      node = first.registerNode({name:project, platform:"test", enrollmentToken:"test", models:[model],
        embeddingModels:[manifest.defaults.embeddingModel], region:cellRegion, residencyDomain:cellResidencyDomain}).id;
      for (let job = first.leaseKnowledgeEmbedding(node); job; job = first.leaseKnowledgeEmbedding(node)) {
        first.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(chunk => ({chunkId:chunk.id, embedding:[1,0]})));
      }
      const context = {fleet:first.scenarioFleetReadiness(project), runtime:{mode:"database" as const, connected:true}, mcpEnabled:false};
      const id = sampleRun(first, {node, installation}, {project, context});
      enterPostgresTenantScope(project);
      const preview = first.previewPackRelease(target, project, context);
      assert.equal(preview.outcome?.status, "recorded", JSON.stringify(preview.blockers));
      assert.deepEqual(second.previewPackRelease(target, project, context), preview);
      assert.ok(packOutcomeAvailable(second, project, preview.outcome));
      first.db.prepare("UPDATE artifacts SET size_bytes=size_bytes+1 WHERE project_id=? AND run_id=?").run(project,id);
      assert.equal(second.previewPackRelease(target, project, context).outcome?.status, "artifact");
    } finally {
      try {
        runWithPostgresSystemScope(() => {
          try { if (node) first.db.prepare("UPDATE nodes SET status='offline' WHERE id=?").run(node); }
          finally { first.close(); second.close(); }
        });
      } finally { fs.rmSync(directory,{recursive:true,force:true}); }
    }
  });

  it("checks the report role experiment against the same sources on both coordinators", () => {
    const suffix = randomUUID().slice(0,8), project = "pack-golden-" + suffix;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pack-golden-"));
    const first = store(project + "-first", directory), second = store(project + "-second", directory);
    const model = project + "-agent", embeddingModel = project + "-embedding";
    let node: string | undefined;
    try {
      first.createProject({id:project, name:project});
      const p = getInternalReportPack(3);
      const target = { version:p.version, manifestSha256:p.manifestSha256 };
      const source = String(first.createKnowledgeCollection({name:"Example", embeddingModel}, project).id);
      first.ingestKnowledgeDocument(source, {name:"Sample", content:"Example text"}, project);
      node = first.registerNode({name:project, platform:"test", enrollmentToken:"test", models:[model], embeddingModels:[embeddingModel],
        region:cellRegion, residencyDomain:cellResidencyDomain}).id;
      const job = first.leaseKnowledgeEmbedding(node)!;
      first.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(chunk => ({chunkId:chunk.id, embedding:[1,0]})));
      const installed = first.installProcessPack(p.id, {...target, model, knowledgeCollectionIds:[source]}, project).installation!;
      const agentId = installed.agentIds.reviewer!;
      const promptId = String(first.listPromptRegistry(project).find(row => row.agentId === agentId)!.id);
      const dataset = first.createEvalDataset({name:project, examples:[{input:p.sample.input, referenceOutput:p.sample.expected,
        requiredTerms:["example"], knowledgeCollectionIds:[source]}]}, project);
      const experimentId = String(first.createEvalExperiment({name:project, datasetId:String(dataset.id), datasetVersion:1,
        agentId, promptId, promptVersion:1, model, minQualityScore:100}, project).id);
      const lease = first.leaseNext(node)!;
      assert.equal(lease.agent.id, agentId);
      first.completeLease(node, lease.leaseId, "An example", [], {model, modelCalls:1});
      first.getEvalExperiment(experimentId, project);
      const context = {fleet:first.scenarioFleetReadiness(project), runtime:{mode:"database" as const, connected:true}, mcpEnabled:false};
      const preview = first.previewPackRelease(target, project, context);
      const input = { ...target, candidateSha256:preview.candidateSha256, experiments:{reviewer:experimentId} };
      enterPostgresTenantScope(project);
      const result = second.evaluatePackRelease(input, project, context);
      assert.deepEqual(first.evaluatePackRelease(input, project, context), result);
      assert.equal(result.roles[0]!.status, "passed");
      assert.match(result.goldenSha256!, /^[a-f0-9]{64}$/);
      assert.ok(result.preview.blockers.includes("profile_unqualified"));
      runWithPostgresSystemScope(() => first.ingestKnowledgeDocument(source, {name:"Additional", content:"New text"}, project));
      assert.throws(() => second.evaluatePackRelease(input, project, context), {code:"pack_changed", status:409});
    } finally {
      try {
        runWithPostgresSystemScope(() => {
          try { if (node) first.db.prepare("UPDATE nodes SET status='offline' WHERE id=?").run(node); }
          finally { first.close(); second.close(); }
        });
      } finally { fs.rmSync(directory,{recursive:true,force:true}); }
    }
  });

  it("installs agents under the pack transaction with repeatable read as tenant default",()=>{
    const suffix=randomUUID().slice(0,8),project="pack-repeat-"+suffix;
    const artifacts=fs.mkdtempSync(path.join(os.tmpdir(),"agat-pack-repeat-"));
    const repeatable=new URL(tenantUrl);
    repeatable.searchParams.set("options","-cdefault_transaction_isolation=repeatable\\ read");
    const options=storeOptions(project,artifacts);
    const first=new AgatStore(":postgresql:",{...options,postgres:{...options.postgres!,tenantUrl:repeatable.href}});
    let nodeId:string|undefined;
    try {
      first.createProject({id:project,name:project});
      const pack=getInternalReportPack(1);
      nodeId=first.registerNode({enrollmentToken:"test",name:project,platform:"test",models:[pack.defaults.model],
        region:cellRegion,residencyDomain:cellResidencyDomain}).id;
      enterPostgresTenantScope(project);
      assert.equal(first.db.prepare("SHOW default_transaction_isolation").get()?.default_transaction_isolation, "repeatable read");
      assert.throws(() => first.atomic(() => {
        assert.equal(first.db.prepare("SHOW transaction_isolation").get()?.transaction_isolation, "repeatable read");
        first.installProcessPack(pack.id, { version: 1, manifestSha256: pack.manifestSha256, model: pack.defaults.model }, project);
      }), /READ COMMITTED/);
      assert.equal(first.getProcessPackInstallation(pack.id, project), null);
      const install=()=>{
        // Match the HTTP boundary even when this is the only online worker.
        // Tenant SQL has no access to the global release registry.
        const fleet=runWithPostgresSystemScope(()=>first.scenarioFleetReadiness(project));
        assert.ok(fleet.eligibleWorkerIds.includes(nodeId!));
        return first.packWrite(()=>{
          assert.equal(first.db.prepare("SHOW transaction_isolation").get()?.transaction_isolation,"read committed");
          assert.equal(first.db.prepare("SELECT has_table_privilege(current_user, 'worker_releases', 'SELECT') AS allowed").get()?.allowed,false);
          return first.installProcessPack(pack.id,{version:1,manifestSha256:pack.manifestSha256,model:pack.defaults.model},
            project,{fleet,runtime:{mode:"database",connected:true},mcpEnabled:false});
        });
      };
      assert.equal(install().created,true);
      assert.equal(install().created,false);
      assert.equal(first.listAgents(project).filter(a=>String(a.name).startsWith(pack.name+" · ")).length,pack.roles.length);
    } finally {
      try {
        runWithPostgresSystemScope(()=>{
          try { if (nodeId) first.db.prepare("UPDATE nodes SET status='offline' WHERE id=?").run(nodeId); }
          finally { first.close(); }
        });
      } finally {
        fs.rmSync(artifacts,{recursive:true,force:true});
      }
    }
  });

  it("refreshes the selected pack after a project wait under a repeatable-read tenant default", async () => {
    const project = "pack-wait-" + randomUUID().slice(0, 8);
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-pack-wait-"));
    const first = store("setup-" + project, artifacts);
    const token = randomUUID();
    const barrier = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
    let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
    try {
      first.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const pack = getInternalReportPack(2), legacy = getInternalReportPack();
      const sources = first.createKnowledgeCollection({ name: "Sources", embeddingModel: pack.defaults.embeddingModel }, project);
      const options = { version: 2, manifestSha256: pack.manifestSha256, model: pack.defaults.model,
        knowledgeCollectionIds: [String(sources.id)] };
      const installed = first.installProcessPack(pack.id, options, project).installation!;
      const other = first.installProcessPack(pack.id, { version: 1, manifestSha256: legacy.manifestSha256,
        model: legacy.defaults.model }, project).installation!;
      const repeatable = new URL(tenantUrl);
      repeatable.searchParams.set("options", "-cdefault_transaction_isolation=repeatable\\ read");
      child = await startCoordinatorProcess(coordinatorProcessEnvironment(project, artifacts, {
        AGAT_ADMIN_TOKEN: token, AGAT_POSTGRES_TENANT_URL: repeatable.href, AGAT_REPORT_PILOT_KEY: randomUUID(), AGAT_REPORT_USAGE_SAMPLE: "test",
      }));
      const base = "http://127.0.0.1:" + child.port + "/api/v1/";
      await barrier.connect();
      // Reproduce a second activation which changes only the pointer.
      // Locking the unchanged projects row does not invalidate an old MVCC snapshot.
      const afterWait = async (path: string, body: unknown, active: typeof installed) => {
        await barrier.query("BEGIN");
        await barrier.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [project]);
        assert.equal((await barrier.query("UPDATE process_pack_installations SET installation_json=$1 WHERE project_id=$2 AND pack_id=$3",
          [JSON.stringify(active), project, pack.id])).rowCount, 1);
        const pending = fetch(base + path, { method: "POST", signal: AbortSignal.timeout(20_000),
          headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project },
          body: JSON.stringify(body) });
        void pending.catch(() => {});
        await eventually(async () => {
          await barrier.query("SELECT pg_stat_clear_snapshot()");
          return (await barrier.query(`SELECT 1 FROM pg_stat_activity a WHERE a.application_name=$1
            AND pg_backend_pid()=ANY(pg_blocking_pids(a.pid))`, ["agat-" + project + "-tenant"])).rowCount;
        }, "the tenant did not reach the project lock");
        await barrier.query("COMMIT");
        return pending;
      };
      const stale = await afterWait("processes/" + installed.processId + "/report-tasks", {
        requestId: randomUUID(), manifestSha256: pack.manifestSha256, input: pack.sample.input, startMode: "queue",
      }, other);
      assert.equal(stale.status, 409);
      assert.equal((await stale.json() as { code: string }).code, "pack_changed");
      assert.equal(Number(first.db.prepare("SELECT COUNT(*) AS n FROM report_pilot_runs WHERE project_id=?").get(project)!.n), 0);
      const retry = await afterWait("process-packs/internal-report/activate", { version: 2, manifestSha256: pack.manifestSha256,
        expectedActiveManifestSha256: legacy.manifestSha256 }, installed);
      assert.equal(retry.status, 200);
      assert.deepEqual((await retry.json() as ProcessPackPreview).activeInstallation, installed);
      assert.equal(first.db.prepare("SELECT id FROM events WHERE project_id=? AND type='process.pack.activated'").all(project).length, 0);
      const again = await afterWait("process-packs/internal-report/install", options, other);
      assert.equal(again.status, 200);
      assert.deepEqual((await again.json() as ProcessPackPreview).activeInstallation, other);
    } finally {
      await barrier.end();
      await child?.stop();
      first.close();
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("serializes report pack installs and extraction reviews across real coordinator replicas with tenant RLS", async () => {
    const suffix = randomUUID().slice(0, 8), project = `pack-${suffix}`, foreign = `pack-other-${suffix}`;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-pack-history-"));
    const first = store(`pack-history-${suffix}`, artifacts);
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    let fixtureWorkerId: string | undefined;
    try {
      first.createProject({ id: project, name: project }); first.createProject({ id: foreign, name: foreign });
      const pack = getInternalReportPack(2), legacy = getInternalReportPack();
      const collection = String(first.createKnowledgeCollection({ name: "User sources", embeddingModel: pack.defaults.embeddingModel }, project).id);
      first.ingestKnowledgeDocument(collection, { name: "Source", content: "Synthetic replica test: 100 then 120 requests." }, project);
      const options = { version: 2, manifestSha256: pack.manifestSha256, model: pack.defaults.model, knowledgeCollectionIds: [collection] };
      const token = `pack-test-${suffix}`;
      const pilotKey = randomUUID(), openingId = randomUUID();
      for (let index = 0; index < 2; index++) children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(`pack-${suffix}-${index}`, artifacts, {
        AGAT_ADMIN_TOKEN: token, AGAT_REPORT_PILOT_KEY: pilotKey, AGAT_REPORT_USAGE_SAMPLE: "test",
      })));
      const post = (index: number, action: string, body: unknown, tenant = project) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/process-packs/internal-report/${action}`, {
        method: "POST", headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": tenant }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
      });
      const draft = await post(0, "preflight", options);
      assert.equal(draft.status, 200);
      assert.equal((await draft.json() as ProcessPackPreview).installedDefinition, undefined);
      const starts = await Promise.all([0, 1, 1, 0].map(index => post(index, "usage/start",
        { requestId: openingId, entryPoint: "pack", manifestSha256: pack.manifestSha256 })));
      for (const response of starts) assert.deepEqual(await response.json(), { recorded: true });
      const responses = await Promise.all([0, 1, 0, 1].map(index => post(index, "install", { ...options, usageRequestId: openingId })));
      assert.deepEqual(responses.map(response => response.status).sort(), [200, 200, 200, 201]);
      const previews = await Promise.all(responses.map(response => response.json() as Promise<ProcessPackPreview>));
      const installed = previews[0]!.installation!;
      const definition = previews[0]!.installedDefinition!;
      assert.match(definition.definitionSha256!, /^[0-9a-f]{64}$/);
      assert.deepEqual(definition.issues, []);
      for (const preview of previews) assert.deepEqual(preview.installedDefinition, definition);
      const separate = await post(1, "preflight", options);
      assert.equal(separate.status, 200);
      const confirmed = await separate.json() as ProcessPackPreview;
      assert.deepEqual(confirmed.installedDefinition, definition);
      assert.equal(confirmed.preflight.fingerprint, previews[0]!.preflight.fingerprint);
      const savedUsage = () => first.db.prepare("SELECT name, event_json FROM product_usage_events WHERE project_id = ?").all(project);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(foreign);
        assert.equal(savedUsage().length, 0);
      });
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(project);
        const facts = savedUsage();
        for (const name of ["scenario_started", "template_installed"]) assert.equal(facts.filter(f => f.name === name).length, 1);
        for (const row of facts) assert.equal(JSON.parse(String(row.event_json)).participantKey, null);
        assert.throws(() => first.db.prepare("UPDATE product_usage_events SET name = name WHERE project_id = ?").run(project), /permission denied/);
        assert.throws(() => first.db.prepare("DELETE FROM product_usage_events WHERE project_id = ?").run(project), /permission denied/);
      });
      const previousKey = process.env.AGAT_REPORT_PILOT_KEY, previousSample = process.env.AGAT_REPORT_USAGE_SAMPLE;
      const prepare = first.db.prepare.bind(first.db);
      let injected = false;
      try {
        process.env.AGAT_REPORT_PILOT_KEY = pilotKey;
        process.env.AGAT_REPORT_USAGE_SAMPLE = "test";
        first.db.prepare = sql => {
          if (sql.startsWith("SELECT event_json FROM product_usage_events")) {
            injected = true;
            return prepare("SELECT invalid_usage_fixture FROM product_usage_events WHERE project_id = ? AND request_key = ?");
          }
          return prepare(sql);
        };
        first.atomic(() => {
          first.recordPlatformEvent("test.usage.before", "Before", { projectId: project });
          assert.equal(reportUsageStart(first, { projectId: project, subject: "local-admin", local: true, username: "test",
            email: null, roles: new Set(["admin"]), projectIds: new Set([project]) }, openingId, 2), null);
          assert.ok(injected);
          first.recordPlatformEvent("test.usage.after", "After", { projectId: project });
        });
        assert.equal(first.db.prepare("SELECT type FROM events WHERE project_id = ? AND type LIKE 'test.usage.%'").all(project).length, 2);
      } finally {
        first.db.prepare = prepare;
        if (previousKey === undefined) delete process.env.AGAT_REPORT_PILOT_KEY; else process.env.AGAT_REPORT_PILOT_KEY = previousKey;
        if (previousSample === undefined) delete process.env.AGAT_REPORT_USAGE_SAMPLE; else process.env.AGAT_REPORT_USAGE_SAMPLE = previousSample;
      }
      for (const preview of previews) assert.deepEqual(preview.installation, installed);
      assert.equal(first.listProcesses(project).length, 1); assert.equal(first.getProcessPackHistory(pack.id, project).length, 1);
      assert.equal((await post(1, "install", options, foreign)).status, 400, "foreign collection cannot be bound");
      const oldResponse = await post(1, "install", { version: 1, manifestSha256: legacy.manifestSha256, model: legacy.defaults.model });
      assert.equal(oldResponse.status, 201);
      assert.equal(first.getProcessPackInstallation(pack.id, project)!.version, 2, "install does not switch the active version");
      const older = await oldResponse.json() as ProcessPackPreview;
      const target = older.installation!;
      const selected = {version: 1, manifestSha256: legacy.manifestSha256};
      const reviewResponse = await post(0, "release/preview", selected);
      assert.equal(reviewResponse.status, 200);
      const report = await reviewResponse.json() as {candidateSha256:string; policy:{scope:string}; blockers:string[]};
      assert.equal(report.policy.scope, "example");
      assert.ok(report.blockers.includes("selection"));
      assert.match(report.candidateSha256, /^[0-9a-f]{64}$/);
      assert.deepEqual(await (await post(1, "release/preview", selected)).json(), report);
      const unavailable = await post(1, "release/preview", selected, foreign);
      assert.equal(unavailable.status, 404);
      await unavailable.arrayBuffer();
      const rollbackRequest = { version: 1, manifestSha256: legacy.manifestSha256, expectedActiveManifestSha256: installed.manifestSha256,
        expectedDefinitionSha256: older.installedDefinition!.definitionSha256, expectedActiveRevision: older.activeRevision };
      const locker = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
      try {
        await locker.connect();
        const locks = [
          ["SELECT id FROM agents WHERE id=$1 FOR NO KEY UPDATE", target.agentIds.reviewer!],
          ["SELECT id FROM prompt_registry WHERE agent_id=$1 FOR NO KEY UPDATE", target.agentIds.reviewer!],
          ["SELECT pv.version FROM prompt_versions pv JOIN prompt_registry pr ON pr.id=pv.prompt_id WHERE pr.agent_id=$1 FOR UPDATE OF pv", target.agentIds.reviewer!],
          ["SELECT id FROM knowledge_collections WHERE id=$1 FOR NO KEY UPDATE", target.knowledgeCollectionIds[0]!],
          ["SELECT id FROM processes WHERE id=$1 FOR NO KEY UPDATE", target.processId],
          ["SELECT id FROM knowledge_documents WHERE collection_id=$1 AND status<>'ready' ORDER BY id LIMIT 1 FOR NO KEY UPDATE",
            target.knowledgeCollectionIds[0]!],
          ["SELECT version FROM process_versions WHERE process_id=$1 FOR UPDATE", target.processId],
        ] as const;
        for (const [query, key] of locks) {
          await locker.query("BEGIN");
          assert.equal((await locker.query(query, [key])).rowCount, 1);
          const blocked = await post(0, "activate", rollbackRequest);
          assert.equal(blocked.status, 409);
          assert.equal((await blocked.json() as { code: string }).code, "pack_changed");
          assert.equal(first.getProcessPackInstallation(pack.id, project)?.version, 2);
          await locker.query("ROLLBACK");
        }
        const actor: AuthContext & { projectId: string } = { subject: "test", username: "test", email: null, roles: new Set(["operator"]),
          local: true, principalKind: "user", projectIds: new Set([project]), projectId: project };
        await locker.query("BEGIN");
        assert.equal((await locker.query("SELECT id FROM prompt_registry WHERE agent_id=$1 FOR NO KEY UPDATE",
          [installed.agentIds.reviewer!])).rowCount, 1);
        assert.throws(() => startReportTask(first, installed.processId, actor, { requestId: randomUUID(),
          manifestSha256: pack.manifestSha256, input: pack.sample.input, startMode: "queue" },
          { runtime: { mode: "database", connected: true }, mcpEnabled: false }), { code: "pack_changed", status: 409 });
        assert.equal(Number(first.db.prepare("SELECT COUNT(*) AS n FROM report_pilot_runs WHERE project_id=?").get(project)!.n), 0);
        await locker.query("ROLLBACK");
      } finally { await locker.end(); }
      const rollback = await post(0, "activate", rollbackRequest);
      assert.equal(rollback.status, 200);
      const reverted = await rollback.json() as ProcessPackPreview;
      assert.match(reverted.activeRevision!, /^[0-9a-f]{64}$/);
      assert.notEqual(reverted.activeRevision, older.activeRevision);
      assert.equal(first.getProcessPackInstallation(pack.id, project)!.version, 1);
      const restore = await post(1, "activate", { version: 2, manifestSha256: pack.manifestSha256,
        expectedActiveManifestSha256: legacy.manifestSha256, expectedActiveRevision: reverted.activeRevision,
        expectedDefinitionSha256: definition.definitionSha256 });
      assert.equal(restore.status, 200);
      const restored = await restore.json() as ProcessPackPreview;
      assert.notEqual(restored.activeRevision, older.activeRevision);
      const delayed = await post(0, "activate", rollbackRequest);
      assert.equal(delayed.status, 409);
      assert.equal((await delayed.json() as { code: string }).code, "pack_changed");
      assert.equal(first.getProcessPackInstallation(pack.id, project)!.version, 2);
      const confirmedRollback = await post(0, "activate", { ...rollbackRequest, expectedActiveRevision: restored.activeRevision });
      assert.equal(confirmedRollback.status, 200);
      await confirmedRollback.arrayBuffer();
      assert.equal(first.getProcessPackInstallation(pack.id, project)!.version, 1);
      assert.equal(first.getProcessPackHistory(pack.id, project).length, 2);
      const fileCollection = String(first.createKnowledgeCollection({ name: "Coverage", embeddingModel: project }, project).id);
      const document = await first.uploadKnowledgeDocument(fileCollection, { name: "Mixed.pdf", mediaType: "application/pdf", contentBase64: pdfFile(["Evidence", "", "Other evidence"]).toString("base64") }, project);
      assert.ok("id" in document && typeof document.id === "string" && "status" in document);
      assert.equal(document.status, "review_required");
      const review = fixtureExtractionReview(document);
      const reviewRequest = (index: number, tenant = project, body = review) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/knowledge/documents/${document.id}/review-extraction`, {
        method: "POST", headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": tenant }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
      });
      assert.equal((await reviewRequest(0, foreign)).status, 404);
      const acknowledgements = await Promise.all([0, 1, 0, 1].map(index => reviewRequest(index)));
      for (const response of acknowledgements) { assert.equal(response.status, 200); await response.arrayBuffer(); }
      assert.equal(Number(first.db.prepare("SELECT COUNT(*) AS count FROM knowledge_embedding_jobs WHERE document_id = ?").get(String(document.id))!.count), 1);
      assert.equal(first.listEvents(0, 200, project).filter(event => event.type === "knowledge.extraction.reviewed").length, 1);
      assert.equal((first.getKnowledgeDocument(String(document.id), project)!.extraction as { state: string }).state, "accepted_text");
      const current = (await first.reindexKnowledgeDocument(String(document.id), project))!;
      assert.equal((await reviewRequest(1)).status, 400, "same bytes with a new extraction revision cannot reuse a prior review");
      const barrier = new pg.Client({ connectionString: tenantUrl, ssl: false });
      try {
        await barrier.connect(); await barrier.query("BEGIN");
        await barrier.query("SELECT set_config('agat.current_project_id', $1, true)", [project]);
        await barrier.query("SELECT id FROM knowledge_documents WHERE id = $1 FOR UPDATE", [document.id]);
        const waitForDocumentLock = (index: number) => eventually(async () => {
          await barrier.query("SELECT pg_stat_clear_snapshot()");
          const rows = await barrier.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [`agat-pack-${suffix}-${index}-tenant`]);
          return rows.rows.some(row => /knowledge_documents|knowledge_collections/.test(String(row.query)));
        }, "independent replica must reach the document or parent collection barrier");
        const accepting = reviewRequest(0, project, fixtureExtractionReview(current));
        await waitForDocumentLock(0);
        const reindexing = fetch(`http://127.0.0.1:${children[1]!.port}/api/v1/knowledge/documents/${document.id}/reindex`, {
          method: "POST", headers: { "x-agat-admin-token": token, "x-agat-project-id": project }, signal: AbortSignal.timeout(20_000),
        });
        await waitForDocumentLock(1);
        await barrier.query("COMMIT");
        const [accepted, reindexed] = await Promise.all([accepting, reindexing]);
        assert.equal(accepted.status, 200); await accepted.arrayBuffer();
        const latest = first.getKnowledgeDocument(String(document.id), project)!;
        const jobCount = Number(first.db.prepare("SELECT COUNT(*) AS count FROM knowledge_embedding_jobs WHERE document_id = ?").get(String(document.id))!.count);
        if (reindexed.status === 200) {
          assert.equal(latest.status, "review_required"); assert.equal(jobCount, 0, "no review from an older revision may queue a new one");
        } else {
          assert.equal(reindexed.status, 400, await reindexed.text());
          assert.equal(latest.status, "pending"); assert.equal(jobCount, 1, "a stale reindex must preserve the reviewed revision");
          assert.equal((latest.extraction as { revision: string }).revision, (current.extraction as { revision: string }).revision);
        }
      } finally { await barrier.query("ROLLBACK").catch(() => {}); await barrier.end(); }
      const fresh = (await first.reindexKnowledgeDocument(String(document.id), project))!;
      first.reviewKnowledgeExtraction(String(document.id), fixtureExtractionReview(fresh), project, "fixture-reviewer");
      const worker = first.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
        embeddingModels: [project], region: cellRegion, residencyDomain: cellResidencyDomain });
      fixtureWorkerId = worker.id;
      const lease = first.leaseKnowledgeEmbedding(worker.id)!; assert.equal(lease.document.id, document.id);
      const collectionBarrier = new pg.Client({ connectionString: tenantUrl, ssl: false });
      try {
        await collectionBarrier.connect(); await collectionBarrier.query("BEGIN");
        await collectionBarrier.query("SELECT set_config('agat.current_project_id', $1, true)", [project]);
        await collectionBarrier.query("SELECT id FROM knowledge_collections WHERE id = $1 FOR NO KEY UPDATE", [fileCollection]);
        const waitForLock = (name: string) => eventually(async () => {
          await collectionBarrier.query("SELECT pg_stat_clear_snapshot()");
          const result = await collectionBarrier.query(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE a.application_name = $1 AND NOT l.granted`, [name]);
          return result.rows.length > 0;
        }, "both completion and reindex must wait at the collection barrier");
        const completing = fetch(`http://127.0.0.1:${children[0]!.port}/api/v1/workers/knowledge/leases/${lease.leaseId}/complete`, {
          method: "POST", headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
          body: JSON.stringify({ embeddings: lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })) }), signal: AbortSignal.timeout(20_000),
        });
        await waitForLock(`agat-pack-${suffix}-0-system`);
        const reindexing = fetch(`http://127.0.0.1:${children[1]!.port}/api/v1/knowledge/documents/${document.id}/reindex`, {
          method: "POST", headers: { "x-agat-admin-token": token, "x-agat-project-id": project }, signal: AbortSignal.timeout(20_000),
        });
        await waitForLock(`agat-pack-${suffix}-1-tenant`);
        await collectionBarrier.query("COMMIT");
        const completed = await completing;
        assert.equal(completed.status, 200, await completed.text());
        const stale = await reindexing;
        assert.equal(stale.status, 400); assert.match(await stale.text(), /Документ изменился/);
        assert.equal(first.getKnowledgeDocument(String(document.id), project)!.status, "ready");
      } finally { await collectionBarrier.query("ROLLBACK").catch(() => {}); await collectionBarrier.end(); }
      const csv = Buffer.from("period,total\n2026-09,240\n").toString("base64");
      const uploads = await Promise.all([0, 1, 0, 1].map((index, attempt) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/knowledge/collections/${fileCollection}/documents/upload`, {
        method: "POST", headers: { "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": project },
        body: JSON.stringify({ name: `Renamed ${attempt}.csv`, mediaType: "text/csv", contentBase64: csv }), signal: AbortSignal.timeout(20_000),
      })));
      assert.deepEqual(uploads.map(response => response.status).sort(), [200, 200, 200, 201]);
      const reused = await Promise.all(uploads.map(response => response.json() as Promise<Record<string, unknown>>));
      assert.equal(new Set(reused.map(document => document.id)).size, 1);
      assert.equal(Number(first.db.prepare("SELECT COUNT(*) AS count FROM knowledge_embedding_jobs WHERE document_id = ?").get(String(reused[0]!.id))!.count), 1);
      assert.equal(first.listEvents(0, 200, project).filter(event => event.type === "knowledge.document.queued" && JSON.stringify(event.data).includes(String(reused[0]!.id))).length, 1);
      const single = getInternalReportPack(3);
      const release = await post(0, "install", { ...options, version: 3, manifestSha256: single.manifestSha256 });
      assert.equal(release.status, 201);
      const singleInstall = (await release.json() as ProcessPackPreview).installation!;
      assert.deepEqual(Object.keys(singleInstall.agentIds), ["reviewer"]);
      const activation = await post(1, "activate", { version: 3, manifestSha256: single.manifestSha256, expectedActiveManifestSha256: legacy.manifestSha256 });
      assert.equal(activation.status, 200); await activation.arrayBuffer();
      const requestId = randomUUID();
      const taskUrl = (i: number) => `http://127.0.0.1:${children[i]!.port}/api/v1/processes/${singleInstall.processId}/report-tasks`;
      const taskHeaders = (tenant = project) => ({ "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": tenant });
      const scopedRequest = JSON.stringify({ ...JSON.parse(single.sample.input),
        schemaVersion: "report-request.v2", requiredSourceTerms: ["Склад"] });
      const createTask = (index: number, input = scopedRequest, submissionId = randomUUID()) => fetch(taskUrl(index), {
        method: "POST", headers: taskHeaders(), signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ requestId, manifestSha256: single.manifestSha256, input, startMode: "queue", submissionId }),
      });
      assert.deepEqual(await (await post(0, "usage/start", { requestId, entryPoint: "process",
        manifestSha256: single.manifestSha256 })).json(), { recorded: true });
      const deliveries = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const parallel = await Promise.all(deliveries.map((id, index) => createTask(index % 2, scopedRequest, id)));
      const receipts = await Promise.all(parallel.map(r => r.json() as Promise<{runId: string; instanceId: string; created: boolean; submissionId: string}>));
      assert.deepEqual(parallel.map(r => r.status).sort(), [200, 200, 200, 201], JSON.stringify(receipts));
      assert.equal(new Set(receipts.map(r => r.runId)).size, 1);
      const winner = deliveries[parallel.findIndex(r => r.status === 201)];
      assert.ok(winner && receipts.every(receipt => receipt.submissionId === winner));
      const receipt = receipts[0]!;
      const getTask = (suffix: string, tenant = project) => fetch(taskUrl(1) + suffix, { headers: taskHeaders(tenant), signal: AbortSignal.timeout(20000) });
      assert.deepEqual(await (await getTask("/requests/" + requestId)).json(), { receipt: { ...receipt, created: false } });
      assert.deepEqual(await (await getTask("/requests/" + requestId, foreign)).json(), { receipt: null });
      assert.equal((await getTask("", foreign)).status, 404);
      const counters = await (await getTask("")).json() as Record<string, number>;
      assert.equal(counters.tasks, 1); assert.equal(counters.attempts, 1); assert.equal(counters.inProgress, 1);
      assert.equal(first.getRun(receipt.runId, project)?.input, scopedRequest);
      assert.equal((await createTask(1, JSON.stringify({ ...JSON.parse(scopedRequest), requiredSourceTerms: ["Доставка"] }))).status, 409);
      assert.equal(savedUsage().filter(e => e.name === "run_submitted").length, 1);
      try {
        process.env.AGAT_REPORT_PILOT_KEY = pilotKey;
        process.env.AGAT_REPORT_USAGE_SAMPLE = "test";
        first.cancelProcessInstance(receipt.instanceId, project);
      } finally {
        if (previousKey === undefined) delete process.env.AGAT_REPORT_PILOT_KEY; else process.env.AGAT_REPORT_PILOT_KEY = previousKey;
        if (previousSample === undefined) delete process.env.AGAT_REPORT_USAGE_SAMPLE; else process.env.AGAT_REPORT_USAGE_SAMPLE = previousSample;
      }
      assert.equal(savedUsage().filter(e => e.name === "run_completed").length, 1);
      assert.equal(((await (await getTask("")).json()) as Record<string, number>).cancelledAttempts, 1);
      enterPostgresTenantScope(foreign);
      assert.equal(first.db.prepare("SELECT * FROM report_pilot_runs WHERE project_id = ?").all(project).length, 0);
      assert.equal(first.db.prepare("SELECT * FROM process_pack_history WHERE project_id = ?").all(project).length, 0);
      assert.equal(first.db.prepare("UPDATE process_pack_installations SET installation_json = installation_json WHERE project_id = ?").run(project).changes, 0);
    } finally {
      await Promise.all(children.map(child => child.stop()));
      // The last assertions intentionally enter a tenant scope. Replica shutdown
      // updates a global table and must release the migration gate as system.
      runWithPostgresSystemScope(() => {
        // Empty model advertisements are a legacy wildcard in the router. This
        // synthetic embedder must never attract another fixture's pinned model.
        if (fixtureWorkerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(fixtureWorkerId);
        first.close();
      });
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("serializes frozen office exports across real replicas and keeps bytes and receipts behind tenant RLS", async context => {
    const suffix = randomUUID().slice(0, 8), project = `office-${suffix}`, foreign = `office-other-${suffix}`;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-office-"));
    const first = store(`office-store-${suffix}`, artifacts);
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    let workerId: string | undefined;
    try {
      first.createProject({ id: project, name: project }); first.createProject({ id: foreign, name: foreign });
      const { canonical, runId, worker } = completedOfficeReport(first, project); workerId = worker.id;
      const token = `office-fixture-${suffix}`, origin = "https://office.agat.example";
      for (let index = 0; index < 2; index++) children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(`office-${suffix}-${index}`, artifacts, { AGAT_ADMIN_TOKEN: token })));
      const headers = (tenant = project) => ({ "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": tenant, host: new URL(origin).host });
      // A reverse proxy presents the same external Host to both replicas. Node's
      // fetch may replace a supplied Host, so exercise that transport with http.
      const post = (index: number, format = "docx", tenant = project) => new Promise<Response>((resolve, reject) => {
        const request = http.request(`http://127.0.0.1:${children[index]!.port}/api/v1/artifacts/${canonical.id}/export`, {
          method: "POST", headers: headers(tenant),
        }, response => {
          const chunks: Buffer[] = [];
          response.on("data", chunk => chunks.push(Buffer.from(chunk)));
          response.once("error", reject);
          response.once("end", () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })));
        });
        request.setTimeout(30_000, () => request.destroy(new Error("Office export HTTP deadline")));
        request.once("error", reject);
        request.end(JSON.stringify({ format, origin, expectedSha256: canonical.sha256 }));
      });
      const responses = await Promise.all([0, 1, 0, 1].map(index => post(index)));
      const bodies = await Promise.all(responses.map(response => response.json() as Promise<{ artifact: Record<string, unknown> }>));
      assert.deepEqual(responses.map(response => response.status).sort(), [200, 200, 200, 201], JSON.stringify(bodies));
      const exported = bodies[0]!.artifact;
      for (const body of bodies) assert.deepEqual(body.artifact, exported);
      const pdfResponse = await post(1, "pdf"); assert.equal(pdfResponse.status, 201, await pdfResponse.clone().text());
      const pdf = (await pdfResponse.json() as { artifact: Record<string, unknown> }).artifact;
      assert.equal((exported.rendering as Record<string, unknown>).documentSha256, (pdf.rendering as Record<string, unknown>).documentSha256);
      for (const artifact of [exported, pdf]) {
        const download = await fetch(`http://127.0.0.1:${children[0]!.port}/api/v1/artifacts/${artifact.id}/download`, { headers: headers() });
        assert.equal(download.status, 200);
        assert.equal(createHash("sha256").update(Buffer.from(await download.arrayBuffer())).digest("hex"), artifact.sha256);
        assert.equal(artifact.sourceArtifactId, canonical.id);
        assert.equal((await fetch(`http://127.0.0.1:${children[1]!.port}/api/v1/artifacts/${artifact.id}/download`, { headers: headers(foreign) })).status, 404);
      }
      assert.equal((await post(0)).status, 200); assert.equal((await post(1, "pdf")).status, 200);
      assert.equal((await post(0, "pdf", foreign)).status, 404);
      assert.equal(first.listRunArtifacts(runId).filter(row => row.kind === "business_report_export").length, 2);
      assert.equal(first.listEvents(0, 1000, project).filter(event => event.type === "business.report.exported").length, 2);
      const exportedId = String(exported.id);
      const change = first.db.prepare("UPDATE artifacts SET project_id = ?, rendering_json = ? WHERE id = ?");
      const metadata = exported.rendering as Record<string, unknown>;
      try {
        change.run(foreign, JSON.stringify(metadata), exportedId);
        assert.equal((await post(1)).status, 503);
        for (const bad of ["{", null, "{}", JSON.stringify({ ...metadata, sourceSha256: "0".repeat(64) }),
          `{"sourceSha256":null,${JSON.stringify(metadata).slice(1)}`]) {
          change.run(project, bad, exportedId);
          assert.equal((await post(0)).status, 503);
          assert.equal(first.getArtifactDownload(exportedId, project), null);
          assert.ok(!first.listRunArtifacts(runId).some(row => row.id === exportedId));
        }
      } finally { change.run(project, JSON.stringify(metadata), exportedId); }
      assert.equal((await post(1)).status, 200);
      enterPostgresTenantScope(foreign);
      assert.equal(first.db.prepare("SELECT rendering_json, content_blob FROM artifacts WHERE run_id = ?").all(runId).length, 0);
      assert.equal(first.db.prepare("UPDATE artifacts SET rendering_json = rendering_json WHERE run_id = ?").run(runId).changes, 0);
      context.diagnostic("Four requests / two coordinator processes: one DOCX, one PDF, exact download hashes, shared presentation hash and tenant RLS");
    } finally {
      await Promise.all(children.map(child => child.stop()));
      runWithPostgresSystemScope(() => {
        if (workerId) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(workerId);
        first.close();
      });
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("serializes report decisions and request IDs across replicas without duplicating rework tasks or granting ledger edits", async context => {
    const suffix = randomUUID().slice(0, 8), project = `review-${suffix}`, foreign = `review-other-${suffix}`;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-report-review-"));
    const first = store(`review-store-${suffix}`, artifacts), workers: string[] = [];
    const children: Array<Awaited<ReturnType<typeof startCoordinatorProcess>>> = [];
    try {
      first.createProject({ id: project, name: project }); first.createProject({ id: foreign, name: foreign });
      const reports = [completedOfficeReport(first, project), completedOfficeReport(first, project)];
      workers.push(...reports.map(report => report.worker.id));
      const token = `review-fixture-${suffix}`;
      for (let index = 0; index < 2; index++) children.push(await startCoordinatorProcess(coordinatorProcessEnvironment(`review-${suffix}-${index}`, artifacts, { AGAT_ADMIN_TOKEN: token })));
      const headers = (tenant = project) => ({ "content-type": "application/json", "x-agat-admin-token": token, "x-agat-project-id": tenant });
      const post = (index: number, body: Record<string, unknown>, report = reports[0]!, tenant = project) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/artifacts/${report.canonical.id}/decisions`, {
        method: "POST", headers: headers(tenant), body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
      });
      const input = { requestId: randomUUID(), expectedSha256: reports[0]!.canonical.sha256, expectedRevision: 0, decision: "rework_requested", reason: "Synthetic replica feedback", factCheck: "error_found" };
      const responses = await Promise.all([0, 1, 0, 1].map(index => post(index, input)));
      const receipts = await Promise.all(responses.map(response => response.json() as Promise<{ decision: { id: string; factCheck?:string }; reworkTask: { id: string; factCheck?:string } }>));
      assert.deepEqual(responses.map(response => response.status).sort(), [200, 200, 200, 201], JSON.stringify(receipts));
      assert.equal(new Set(receipts.map(receipt => receipt.decision.id)).size, 1);
      assert.equal(new Set(receipts.map(receipt => receipt.reworkTask.id)).size, 1);
      for (const receipt of receipts) {
        assert.equal(receipt.decision.factCheck, "error_found");
        assert.equal(receipt.reworkTask.factCheck, "error_found");
      }
      assert.equal((await post(1, {...input, factCheck:"inconclusive"})).status,409);
      const candidate = (index: number, tenant = project) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/artifacts/${reports[0]!.canonical.id}/eval-candidate`, {
        method: "POST", headers: headers(tenant), body: JSON.stringify({ expectedSha256: input.expectedSha256, expectedRevision: 1 }), signal: AbortSignal.timeout(20_000),
      });
      const candidates = await Promise.all([candidate(0), candidate(1)]);
      const packets = await Promise.all(candidates.map(response => response.json() as Promise<Record<string, unknown>>));
      assert.deepEqual(candidates.map(response => response.status), [200, 200], JSON.stringify(packets));
      assert.deepEqual(packets[0], packets[1], "both replicas prepare the same read-only development candidate");
      assert.equal(packets[0]!.purpose, "development"); assert.equal(packets[0]!.holdoutEligible, false);
      assert.equal((packets[0]!.example as { referenceOutput: string }).referenceOutput, "");
      assert.equal((await candidate(1, foreign)).status, 404);
      const importBody = { requestId: randomUUID(), expectedSha256: input.expectedSha256, expectedRevision: 1,
        expectedCandidateSha256: packets[0]!.contentSha256, name: `Development import ${suffix}`, referenceOutput: packets[0]!.observedOutput,
        rubric: [{ label: "Источники и числа", weight: 1 }], reviewConfirmed: true };
      const importExample = (index: number, body = importBody, tenant = project) => fetch(`http://127.0.0.1:${children[index]!.port}/api/v1/artifacts/${reports[0]!.canonical.id}/eval-dataset`, {
        method: "POST", headers: headers(tenant), body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
      });
      const imports = await Promise.all([0, 1, 0, 1].map(index => importExample(index)));
      const imported = await Promise.all(imports.map(response => response.json() as Promise<{ datasetId: string; datasetContentSha256: string }>));
      assert.deepEqual(imports.map(response => response.status).sort(), [200, 200, 200, 201], JSON.stringify(imported));
      assert.equal(new Set(imported.map(receipt => receipt.datasetId)).size, 1); assert.equal(new Set(imported.map(receipt => receipt.datasetContentSha256)).size, 1);
      assert.equal((await importExample(1, { ...importBody, name: "Changed import intent" })).status, 409);
      assert.equal((await importExample(1, importBody, foreign)).status, 404);
      assert.equal(first.listEvents(0, 1000, project).filter(event => event.type === "business.report.eval.dataset.created").length, 1);
      const competing = await Promise.all(["accepted", "rework_requested"].map((decision, index) => post(index, { ...input, requestId: randomUUID(), expectedRevision: 1, decision })));
      const competingBodies = await Promise.all(competing.map(response => response.text()));
      assert.deepEqual(competing.map(response => response.status).sort(), [201, 409], competingBodies.join("\n"));
      const sharedRequest = randomUUID();
      const acrossArtifacts = await Promise.all(reports.map((report, index) => post(index, { ...input, requestId: sharedRequest, expectedSha256: report.canonical.sha256,
        expectedRevision: index === 0 ? 2 : 0, decision: "accepted" }, report)));
      assert.deepEqual(acrossArtifacts.map(response => response.status).sort(), [201, 409], (await Promise.all(acrossArtifacts.map(response => response.text()))).join("\n"));
      assert.equal((await post(1, input, reports[0], foreign)).status, 404);
      const original = reports[0]!, other = reports[1]!;
      const rebind = first.db.prepare("UPDATE artifacts SET run_id = ?, stage_id = ? WHERE id = ?");
      try {
        rebind.run(other.runId, String(other.canonical.stageId), String(original.canonical.id));
        runWithPostgresSystemScope(() => {
          enterPostgresTenantScope(project);
          assert.equal(first.getBusinessReportDecisions(String(original.canonical.id), project), null);
          assert.equal(first.getBusinessReportReworkTask(receipts[0]!.reworkTask.id, project), null);
        });
      } finally { rebind.run(original.runId, String(original.canonical.stageId), String(original.canonical.id)); }
      assert.ok(first.getBusinessReportDecisions(String(original.canonical.id), project)!.sourceReady);
      const task = `http://127.0.0.1:${children[1]!.port}/api/v1/report-rework-tasks/${receipts[0]!.reworkTask.id}`;
      assert.equal((await fetch(task, { headers: headers(foreign) })).status, 404);
      assert.equal(first.listEvents(0, 1000, project).filter(event => event.type === "business.report.decision.recorded").length, 3);
      enterPostgresTenantScope(foreign);
      assert.equal(first.db.prepare("SELECT id FROM business_report_decisions WHERE project_id = ?").all(project).length, 0);
      assert.equal(first.db.prepare("SELECT id FROM business_report_rework_tasks WHERE project_id = ?").all(project).length, 0);
      assert.equal((await importExample(1)).status, 200, "a durable dataset receipt survives source-run purge");
      enterPostgresTenantScope(project);
      assert.throws(() => first.db.prepare("UPDATE business_report_decisions SET reason = reason WHERE project_id = ?").run(project), /permission denied/i);
      assert.throws(() => first.db.prepare("DELETE FROM business_report_decisions WHERE project_id = ?").run(project), /permission denied/i);
      for (const report of reports) assert.equal(first.db.prepare("DELETE FROM runs WHERE id = ?").run(report.runId).changes, 1);
      assert.equal(first.db.prepare("SELECT id FROM business_report_decisions WHERE project_id = ?").all(project).length, 0);
      assert.equal(first.db.prepare("SELECT id FROM business_report_rework_tasks WHERE project_id = ?").all(project).length, 0);
      await Promise.all(children.map(child => child.stop()));
      const runtimeRole = runWithPostgresSystemScope(() => String(first.db.prepare("SELECT current_user AS role").get()!.role));
      const tenantRole = decodeURIComponent(new URL(tenantUrl).username);
      const migration = new pg.Client({ connectionString: migrationUrl, ssl: false });
      await migration.connect();
      try {
        for (const role of [runtimeRole, tenantRole]) {
          assert.match(role, /^[a-z_][a-z0-9_]*$/);
          await migration.query(`GRANT UPDATE ON business_report_decisions TO "${role}"`);
          let unexpected: AgatStore | undefined;
          try {
            assert.throws(() => { unexpected = runWithPostgresSystemScope(() => store(`review-grants-${randomUUID().slice(0, 8)}`, artifacts)); }, /runtime grants/);
          } finally {
            runWithPostgresSystemScope(() => unexpected?.close());
            await migration.query(`REVOKE UPDATE ON business_report_decisions FROM "${role}"`);
          }
        }
      } finally { await migration.end(); }
      context.diagnostic("Concurrent decisions/imports retry 201/200; changed intents 409; identical candidate and one versioned dataset across replicas; immutable grants, tenant isolation and authorized source purge with durable import receipt");
    } finally {
      await Promise.all(children.map(child => child.stop()));
      runWithPostgresSystemScope(() => { for (const id of workers) first.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(id); first.close(); });
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("persists protected routing through restart and enforces tenant policies on request data tables", async () => {
    await runWithPostgresSystemScope(async () => {
      const suffix = randomUUID().slice(0, 8), project = `data-${suffix}`;
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-data-policy-"));
      const first = store(`data-first-${suffix}`, artifacts);
      let second = store(`data-second-${suffix}`, artifacts);
      const previousEnabled = first.getDataPolicySettings().enabled;
      const categories = ["personal", "commercial", "medical", "important", "secret"];
      try {
        first.setDataPolicySettings(true, "test-admin");
        first.createProject({ id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        const model = `model-${suffix}`, endpoint = "http://internal.invalid/v1";
        const node = first.registerNode({ enrollmentToken: "test", name: project, platform: "test", endpoint, models: [model], embeddingModels: [model],
          agentRuntimes: ["single"], labels: { dataPolicy: "sensitive-v1" }, region: cellRegion, residencyDomain: cellResidencyDomain });
        first.setModelDataPolicy(node.id, { model, endpoint, zone: "internal", allowedCategories: categories }, "test-admin");
        const capabilities = { models: [model], labels: { dataPolicy: "sensitive-v1" } };
        assert.throws(() => second.heartbeatNode(node.id, {}, {
          ...capabilities, endpoint: "http://other.invalid/v1", region: "wrong-region",
        }), /regional residency/);
        second.heartbeatNode(node.id, {}, capabilities);
        assert.equal(first.dataPolicies.internal(node.id, model), true);
        const collection = first.createKnowledgeCollection({ name: project, embeddingModel: model }, project);
        const collectionId = String(collection.id);
        const document = first.ingestKnowledgeDocument(collectionId, { name: "Synthetic source", content: "Радуга возникает при преломлении света.", mediaType: "text/plain" }, project);
        let indexing = first.leaseKnowledgeEmbedding(node.id)!;
        first.completeKnowledgeEmbedding(node.id, indexing.leaseId, indexing.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
        first.protectKnowledgeCollection(collectionId, project, "test-admin");
        assert.throws(() => first.dataPolicies.assertCollections([collectionId], project));
        indexing = first.leaseKnowledgeEmbedding(node.id)!;
        assert.ok(indexing.dataPolicy);
        assert.equal(first.authorizeDataCall(node.id, indexing.leaseId, { kind: "embedding", model, endpoint }).allowed, true);
        first.completeKnowledgeEmbedding(node.id, indexing.leaseId, indexing.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
        const revision = (document.publication as { revisionSha256: string }).revisionSha256;
        assert.throws(() => first.setDocumentPublication(String(document.id), project, true, "test-admin", "0".repeat(64)), /изменился/);
        assert.equal(first.dataPolicies.publication(String(document.id), project).isPublic, false);
        first.setDocumentPublication(String(document.id), project, true, "test-admin", revision);
        const documents = first.getKnowledgeSnapshot(project).documents as { id: string; publication: { isPublic: boolean; revisionSha256: string } }[];
        const published = documents.find(item => item.id === document.id)!.publication;
        assert.equal(published.isPublic, true);
        assert.equal(published.revisionSha256, revision);
        first.dataPolicies.assertCollections([collectionId], project);
        const agent = first.createAgent({ name: project, role: "answer", systemPrompt: "Ответь на вопрос", model }, project);
        const process = first.createProcess({ name: project, catalogTemplateId: "request-processing", catalogTemplateVersion: 1,
          templateBindings: { classifier: String(agent.id), responder: String(agent.id) } }, project);
        first.publishProcess(String(process.id), project);
        const instance = first.startProcess(String(process.id), { input: "password=SYNTHETIC_ONLY", inputIsPublic: true, dataCategories: ["commercial"], knowledgeCollectionIds: [collectionId] }, project)!;
        const firstAttempt = first.leaseNext(node.id)!; assert.ok(firstAttempt?.dataPolicy);
        const query = { queries: [{ collectionIds: [collectionId], embeddingModel: model, vector: [1, 0], topK: 3 }] };
        first.searchKnowledge(node.id, firstAttempt.leaseId, query);
        first.db.prepare("UPDATE knowledge_retrievals SET created_at = ? WHERE stage_id = ?")
          .run(new Date(Date.now() + 60000).toISOString(), firstAttempt.stage.id);
        assert.ok(first.failLease(node.id, firstAttempt.leaseId, "connection lost").retrying);
        const classify = second.leaseNext(node.id)!; assert.ok(classify?.dataPolicy);
        assert.throws(() => second.prepareDataContext(node.id, classify.leaseId), /новый поиск/);
        second.searchKnowledge(node.id, classify.leaseId, query);
        const prepared = first.prepareDataContext(node.id, classify.leaseId);
        assert.match(prepared.messages[1]!.content, /\[K2\]/);
        assert.doesNotMatch(prepared.messages[1]!.content, /\[K1\]/);
        first.completeLease(node.id, classify.leaseId, JSON.stringify({ contextSha256: prepared.contextSha256, categories: [], uncertain: false }));
        second.close();
        second = store(`data-restarted-${suffix}`, artifacts);
        const answer = second.leaseNext(node.id)!; assert.equal(answer.dataPolicy?.contextSha256, prepared.contextSha256);
        assert.equal(answer.dataPolicy?.verdict?.cloudAllowed, false);
        assert.deepEqual(answer.dataPolicy?.verdict?.categories, ["commercial", "secret"]);
        assert.equal(second.authorizeDataCall(node.id, answer.leaseId, { kind: "model", model, endpoint, contextSha256: prepared.contextSha256 }).allowed, true);
        second.completeLease(node.id, answer.leaseId, "Synthetic response");
        assert.equal(second.getProcessInstance(String(instance.id), project)!.status, "completed");
        const replay = first.replayProcessInstance(String(instance.id), { mode: "safe" }, project)!;
        const replayState = second.dataPolicies.get(String(replay.runId))!;
        assert.equal(replayState.inputPublic, true);
        assert.deepEqual(replayState.declared, ["commercial"]);
        assert.equal(replayState.verdict, null);
        second.cancelProcessInstance(String(replay.id), project);
        first.heartbeatNode(node.id, {}, { ...capabilities, endpoint: "http://other.invalid/v1" });
        first.heartbeatNode(node.id, {}, { ...capabilities, endpoint });
        assert.equal(second.dataPolicies.model(node.id, model), null);
        // Restore the grant so the tenant denial below covers a real row.
        first.setModelDataPolicy(node.id, { model, endpoint, zone: "internal", allowedCategories: categories }, "test-admin");
        runWithPostgresSystemScope(() => {
          enterPostgresTenantScope("default");
          assert.equal(second.db.prepare("SELECT run_id FROM request_data_runs WHERE run_id = ?").get(String(instance.runId)), undefined);
          assert.equal(second.db.prepare("SELECT collection_id FROM knowledge_collection_data_policies WHERE collection_id = ?").get(collectionId), undefined);
          assert.equal(second.db.prepare("SELECT document_id FROM knowledge_document_publications WHERE document_id = ?").get(String(document.id)), undefined);
          assert.throws(() => second.db.prepare("UPDATE model_data_policies SET zone = 'cloud' WHERE node_id = ?").run(node.id));
        });
      } finally {
        first.setDataPolicySettings(previousEnabled, "test-admin");
        second.close(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("serializes concurrent webhook retries and checks the token after a rotation", async () => {
    const id = "hook-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-webhook-"));
    const database = store(id, dir);
    const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
    const replicas: Worker[] = [];
    try {
      await locker.connect();
      database.createProject({id, name: id, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const process = database.createProcess({name: id, graph: {
        nodes: [{id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {}},
          {id: "signal", type: "signal", name: "Continue", position: {x: 100, y: 0},
            config: {signalName: "resume", signalTimeoutSeconds: 3600}},
          {id: "end", type: "end", name: "End", position: {x: 200, y: 0}, config: {}}],
        edges: [{id: "before", source: "start", target: "signal", branch: "default"},
          {id: "after", source: "signal", target: "end", branch: "default"}],
      }}, id);
      const processId = String(process.id);
      database.publishProcess(processId, id);
      const start = database.createProcessWebhook(processId, {name: "Start", kind: "start"}, id);
      const resume = database.createProcessWebhook(processId, {name: "Resume", kind: "signal", signalName: "resume"}, id);
      async function race(hook: Record<string, unknown>, key: string, rotate = false) {
        const names = [id + "-first", id + "-second"];
        await locker.query("BEGIN");
        await locker.query("SELECT id FROM process_webhooks WHERE id=$1 FOR UPDATE", [hook.id]);
        const results = Promise.all(names.map(async (name, index) => {
          const replica = new Worker(new URL("./webhook-replica.mjs", import.meta.url), {
            workerData: {options: storeOptions(name, dir), webhookId: hook.id, token: hook.token, key,
              input: {input: "Order " + index, priority: 37 + index, payload: "Resume " + index}},
          });
          replicas.push(replica);
          const [[result], [code]] = await Promise.all([once(replica, "message"), once(replica, "exit")]);
          assert.equal(code, 0);
          return result;
        }));
        const barrier = async () => {
          try {
            await eventually(async () => {
              await locker.query("SELECT pg_stat_clear_snapshot()");
              const waits = await locker.query(`SELECT application_name, query LIKE '%process_webhooks%' AS hook FROM pg_stat_activity
                WHERE application_name = ANY($1::text[]) AND wait_event_type = 'Lock'`,
                [names.map(name => name + "-system")]);
              return waits.rowCount === 2 && waits.rows.every(row => row.hook);
            }, "both replicas must contend for the same webhook");
            if (rotate) await locker.query("UPDATE process_webhooks SET token_hash=$1 WHERE id=$2", [randomUUID(), hook.id]);
            await locker.query("COMMIT");
          } catch (error) { await locker.query("ROLLBACK"); throw error; }
        };
        const [responses] = await Promise.all([results, barrier()]);
        return responses;
      }

      const started = await race(start, "one");
      assert.deepEqual(started.map(r => r.duplicate).sort(), [false, true]);
      assert.equal(started[0].instance, started[1].instance);
      assert.equal(started[0].priority, started[1].priority);
      const winner = started.findIndex(r => r.duplicate === false);
      assert.equal(started[0].priority, 37 + winner);
      const instance = database.getProcessInstance(started[0].instance, id)!;
      assert.equal(instance.input, "Order " + winner);
      assert.equal(Number(database.db.prepare("SELECT priority FROM runs WHERE id = ?").get(String(instance.runId))?.priority),
        started[0].priority);
      assert.equal(database.listProcessInstances(100, id).length, 1);
      const receipt = () => database.getProcessWebhookReceipt(String(start.id), "one", id);
      const waiting = receipt();
      assert.ok(waiting?.outcome === "matched");
      assert.equal(waiting.status, "waiting_external");
      assert.equal(waiting.runId, instance.runId);
      assert.equal(waiting.temporalObserved, false);
      assert.equal(database.getProcessWebhookReceipt(String(start.id), "one", "default"), null);
      const continued = await race(resume, "one");
      assert.deepEqual(receipt(), {...waiting, status: "completed"});
      const signal = database.getProcessWebhookReceipt(String(resume.id), "one", id);
      assert.ok(signal?.outcome === "matched");
      assert.equal(signal.kind, "signal");
      assert.equal(signal.runId, waiting.runId);
      assert.deepEqual(continued.map(r => r.duplicate).sort(), [false, true]);
      for (const result of continued) {
        assert.equal(result.delivered, true);
        assert.deepEqual(result.instanceIds, [started[0].instance]);
      }
      assert.equal(database.getProcessInstance(started[0].instance, id)?.status, "completed");
      assert.equal(database.listEvents(0, 1000, id).filter(e => e.type === "process.signal.received").length, 1);
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM process_webhooks WHERE id=$1 FOR UPDATE", [start.id]);
      try {
        assert.throws(() => database.atomic(() => {
          database.db.exec("SET LOCAL lock_timeout = '250ms'");
          database.invokeProcessWebhook(String(start.id), String(start.token), {input: "Retry"}, "one");
        }), (error: unknown) => (error as {code?: string}).code === "55P03");
      } finally { await locker.query("ROLLBACK"); }
      const recovered = database.invokeProcessWebhook(String(start.id), String(start.token), {input: "Retry"}, "one");
      assert.equal(recovered?.duplicate, true);
      assert.equal(recovered?.priority, 37 + winner);
      assert.deepEqual(await race(start, "two", true), [null, null]);
      assert.equal(database.listProcessInstances(100, id).length, 1);
    } finally {
      await locker.end();
      await Promise.all(replicas.map(replica => replica.terminate()));
      database.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("records one completed Temporal observation for simultaneous tick retries across replicas", async () => {
    const id = "tick-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-tick-"));
    const store = new AgatStore(":postgresql:", {...storeOptions(id, dir), temporalProcesses: true});
    const locker = new pg.Client({connectionString: systemUrl, statement_timeout: 10_000});
    const replicas: Worker[] = [];
    try {
      await locker.connect();
      store.createProject({id, name: id, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const process = store.createProcess({name: "Completed before dispatch", graph: {
        nodes: [{id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {}},
          {id: "end", type: "end", name: "End", position: {x: 200, y: 0}, config: {}}],
        edges: [{id: "e", source: "start", target: "end", branch: "default"}],
      }}, id);
      const processId = String(process.id);
      store.publishProcess(processId, id);
      const instance = store.startProcess(processId, {input: "Test", version: 1}, id)!;
      const evidence = () => store.preflightProcess(processId, {version: 1}, id)!.verification;
      assert.equal(instance.status, "completed");
      assert.equal(evidence(), null);
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM process_instances WHERE id = $1 FOR UPDATE", [instance.id]);
      const names = [id + "-first", id + "-second"];
      for (const name of names) replicas.push(new Worker(new URL("./temporal-tick-replica.mjs", import.meta.url), {
        workerData: {options: storeOptions(name, dir), projectId: id, instanceId: instance.id},
      }));
      const results = Promise.all(replicas.map(async replica => {
        const [[state], [code]] = await Promise.all([once(replica, "message"), once(replica, "exit")]);
        assert.equal(code, 0);
        return state;
      }));
      const barrier = async () => {
        try {
          await eventually(async () => {
            await locker.query("SELECT pg_stat_clear_snapshot()");
            const waits = await locker.query(`SELECT application_name FROM pg_stat_activity
              WHERE application_name = ANY($1::text[]) AND wait_event_type = 'Lock' AND query LIKE '%process_instances%'`,
              [names.map(name => name + "-system")]);
            return waits.rowCount === 2;
          }, "both terminal ticks must be waiting for the same process instance");
          assert.equal(evidence(), null);
        } finally { await locker.query("ROLLBACK"); }
      };
      const [observations] = await Promise.all([results, barrier()]);
      assert.deepEqual(observations, ["completed", "completed"]);
      assert.equal(evidence()?.instanceId, instance.id);
      assert.equal(evidence()?.runtime, "temporal");
      assert.equal(Number(store.db.prepare(`SELECT COUNT(*) AS n FROM events
        WHERE type = 'process.scenario.temporal_observed' AND run_id = ?`).get(String(instance.runId))!.n), 1);
    } finally {
      await locker.end();
      await Promise.all(replicas.map(replica => replica.terminate()));
      store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("backfills scheduled workflow ownership from the schema 28 column layout with project isolation", async () => {
    await runWithPostgresSystemScope(async () => {
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-owner-upgrade-"));
      let database: AgatStore | undefined = new AgatStore(":postgresql:", {
        ...storeOptions("owner-upgrade", artifacts), temporalProcesses: true,
      });
      const migration = new pg.Client({ connectionString: migrationUrl, ssl: false });
      let migrationClosed = false;
      try {
        const projectId = `owner-${randomUUID().slice(0, 8)}`, foreignProject = `foreign-${randomUUID().slice(0, 8)}`;
        database.createProject({ id: projectId, name: "Owner migration" }); database.createProject({ id: foreignProject, name: "Foreign" });
        const activeGraph: ProcessGraph = {
          nodes: [
            { id: "start", type: "start", name: "Start", position: { x: 0, y: 0 }, config: {} },
            { id: "signal", type: "signal", name: "Hold", position: { x: 100, y: 0 }, config: { signalName: "resume", signalTimeoutSeconds: 3600 } },
            { id: "end", type: "end", name: "End", position: { x: 200, y: 0 }, config: {} },
          ], edges: [{ id: "a", source: "start", target: "signal", branch: "default" }, { id: "b", source: "signal", target: "end", branch: "default" }],
        };
        const processId = String(database.createProcess({ name: projectId, graph: activeGraph }, projectId).id); database.publishProcess(processId, projectId);
        const foreignProcessId = String(database.createProcess({ name: foreignProject, graph: activeGraph }, foreignProject).id); database.publishProcess(foreignProcessId, foreignProject);
        const scheduled = database.startScheduledProcess(processId, { input: "Synthetic" }, projectId, `agat-scheduled-v1:${"e".repeat(64)}`)!;
        const manual = database.startProcess(processId, { input: "Manual" }, projectId)!;
        const foreign = database.startProcess(foreignProcessId, { input: "Foreign" }, foreignProject)!;
        database.db.prepare(`INSERT INTO process_scheduled_start_receipts(project_id, idempotency_key, request_sha256, response_json, created_at)
          VALUES (?, ?, ?, ?, ?)`).run(projectId, `agat-scheduled-v1:${"f".repeat(64)}`, "0".repeat(64),
          JSON.stringify({ instanceId: foreign.id, processId: foreignProcessId, projectId }), new Date().toISOString());
        database.close(); database = undefined;
        await migration.connect();
        // Reproduce the previous physical column layout while retaining its
        // real receipts and active rows. Only the migration role may do DDL.
        await migration.query("ALTER TABLE process_instances DROP COLUMN workflow_start_owner");
        // The migration role is deliberately connection-limited; release the
        // fixture's DDL connection before the Job opens its gate and builder.
        await migration.end(); migrationClosed = true;
        await migratePostgresSchemaAndAdmit();
        database = new AgatStore(":postgresql:", { ...storeOptions("owner-upgraded", artifacts), temporalProcesses: true });
        const owner = (id: string) => database!.db.prepare("SELECT workflow_start_owner FROM process_instances WHERE id = ?").get(id)!.workflow_start_owner;
        assert.equal(owner(scheduled.instanceId), "temporal_parent");
        assert.equal(owner(String(manual.id)), "coordinator"); assert.equal(owner(String(foreign.id)), "coordinator");
        const recovered = database.listActiveDurableProcesses().filter(row => [projectId, foreignProject].includes(row.projectId));
        assert.deepEqual(recovered.map(row => row.instanceId).sort(), [String(manual.id), String(foreign.id)].sort());
        assert.deepEqual(database.startScheduledProcess(processId, { input: "Synthetic" }, projectId, `agat-scheduled-v1:${"e".repeat(64)}`), scheduled);
      } finally { database?.close(); if (!migrationClosed) await migration.end(); fs.rmSync(artifacts, { recursive: true, force: true }); }
    });
  });

  it("upgrades scheduled cancellation receipts and fences concurrent starts plus lost COMMIT acknowledgements", async () => {
    await runWithPostgresSystemScope(async () => {
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-cancel-intent-"));
      let store: AgatStore | undefined = new AgatStore(":postgresql:", { ...storeOptions("intent-parent", artifacts), temporalProcesses: true });
      const observer = new pg.Client({ connectionString: systemUrl, ssl: false });
      const probes: Array<ReturnType<typeof startProbe>> = [];
      function startProbe(name: string, operation: "start" | "cancel", projectId: string, processId: string, key: string, url = systemUrl) {
        const child = spawn(process.execPath, ["--input-type=module", "-e", `
          import fs from 'node:fs';
          import { AgatStore, ScheduledStartCancelledError } from ${JSON.stringify(fileURLToPath(new URL("../dist/database.js", import.meta.url)))};
          const data = JSON.parse(fs.readFileSync(0, 'utf8'));
          const store = new AgatStore(':postgresql:', data.options);
          try {
            const result = data.operation === 'start'
              ? store.startScheduledProcess(data.processId, {input:'Intent fixture'}, data.projectId, data.key)
              : store.cancelScheduledProcess(data.processId, {input:'Intent fixture'}, data.projectId, data.key);
            process.stdout.write(JSON.stringify({result}));
          } catch(error) {
            if (error instanceof ScheduledStartCancelledError) process.stdout.write(JSON.stringify({cancelled:true}));
            else { process.stdout.write(JSON.stringify({errorCode:error.code})); process.exitCode=1; }
          } finally { store.close(); }
        `], { stdio: ["pipe", "pipe", "pipe"] });
        let output = "", diagnostic = ""; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
        child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
        const closed = new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); }); void closed.catch(() => {});
        const options = storeOptions(name, artifacts);
        child.stdin.end(JSON.stringify({ operation, projectId, processId, key,
          options: { ...options, postgres: { ...options.postgres, systemUrl: url }, temporalProcesses: true } }));
        return { child, closed, output: () => JSON.parse(output), result: async () => {
          assert.equal(await closed, 0, diagnostic.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "<redacted>")); return JSON.parse(output);
        } };
      }
      try {
        await observer.connect();
        const projectId = `intent-${randomUUID().slice(0, 8)}`, foreign = `foreign-${randomUUID().slice(0, 8)}`;
        store.createProject({ id: projectId, name: projectId }); store.createProject({ id: foreign, name: foreign });
        const processId = String(store.createProcess({ name: projectId, graph: {
          nodes: [
            { id: "start", type: "start", name: "Start", position: { x: 0, y: 0 }, config: {} },
            { id: "hold", type: "signal", name: "Hold", position: { x: 100, y: 0 }, config: { signalName: "resume", signalTimeoutSeconds: 3600 } },
            { id: "end", type: "end", name: "End", position: { x: 200, y: 0 }, config: {} },
          ], edges: [{ id: "a", source: "start", target: "hold", branch: "default" }, { id: "b", source: "hold", target: "end", branch: "default" }],
        } }, projectId).id); store.publishProcess(processId, projectId);
        const oldKey = `agat-scheduled-v1:${"a".repeat(64)}`;
        const old = store.startScheduledProcess(processId, { input: "Intent fixture" }, projectId, oldKey)!;
        store.close(); store = undefined;
        const migration = new pg.Client({ connectionString: migrationUrl, ssl: false });
        try { await migration.connect(); await migration.query("ALTER TABLE process_scheduled_start_receipts DROP COLUMN cancel_requested_at"); }
        finally { await migration.end(); }
        await migratePostgresSchemaAndAdmit();
        const repeatable = new URL(systemUrl);
        repeatable.searchParams.set("options", "-cdefault_transaction_isolation=repeatable\\ read");
        const upgraded = storeOptions("intent-upgraded", artifacts);
        store = new AgatStore(":postgresql:", {
          ...upgraded, postgres: { ...upgraded.postgres!, systemUrl: repeatable.href }, temporalProcesses: true,
        });
        assert.deepEqual(store.startScheduledProcess(processId, { input: "Intent fixture" }, projectId, oldKey), old);
        assert.equal(store.cancelScheduledProcess(processId, { input: "Intent fixture" }, projectId, oldKey)!.status, "cancelled");
        const raceKey = `agat-scheduled-v1:${"b".repeat(64)}`, names = [`${projectId}-start`, `${projectId}-cancel`];
        await observer.query("BEGIN"); await observer.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
        probes.push(
          startProbe(names[0]!, "start", projectId, processId, raceKey, repeatable.href),
          startProbe(names[1]!, "cancel", projectId, processId, raceKey, repeatable.href),
        );
        let waiters = 0;
        for (let attempt = 0; attempt < 100; attempt++) {
          for (const probe of probes) if (probe.child.exitCode !== null) await probe.result();
          await observer.query("SELECT pg_stat_clear_snapshot()");
          waiters = (await observer.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ANY($1::text[])
            AND wait_event_type = 'Lock' AND query LIKE 'SELECT id FROM projects WHERE id = %FOR UPDATE'`,
            [names.map(name => `${name}-system`)])).rows[0].n;
          if (waiters === 2) break; await delay(50);
        }
        assert.equal(waiters, 2); await observer.query("COMMIT"); await Promise.all(probes.map(probe => probe.result()));
        assert.throws(() => store!.startScheduledProcess(processId, { input: "Intent fixture" }, projectId, raceKey), ScheduledStartCancelledError);
        assert.ok(store.listProcessInstances(100, projectId).every(row => row.status === "cancelled"));
        assert.ok(store.listProcessInstances(100, projectId).length <= 2);
        const commitName = `${projectId}-commit`, commitKey = `agat-scheduled-v1:${"c".repeat(64)}`;
        const proxy = await interceptScheduledStartCommit(systemUrl, `${commitName}-system`);
        try {
          const probe = startProbe(commitName, "cancel", projectId, processId, commitKey, proxy.route(systemUrl)); probes.push(probe);
          await within(proxy.committed, 5_000, "Cancellation intent did not commit"); proxy.disconnect();
          assert.equal(await within(probe.closed, 5_000, "Unknown cancellation commit outcome did not propagate"), 1);
          assert.deepEqual(probe.output(), { errorCode: "AGAT_COMMIT_UNKNOWN" });
          assert.equal(store.cancelScheduledProcess(processId, { input: "Intent fixture" }, projectId, commitKey), null);
          assert.throws(() => store!.startScheduledProcess(processId, { input: "Intent fixture" }, projectId, commitKey), ScheduledStartCancelledError);
          assert.deepEqual(proxy.errors, []);
        } finally { await proxy.close(); }
        const tenant = new pg.Client({ connectionString: tenantUrl, ssl: false });
        try {
          await tenant.connect(); await tenant.query("BEGIN"); await tenant.query("SELECT set_config('agat.current_project_id', $1, true)", [foreign]);
          assert.equal((await tenant.query("SELECT * FROM process_scheduled_start_receipts WHERE project_id = $1", [projectId])).rowCount, 0);
          assert.equal((await tenant.query("UPDATE process_scheduled_start_receipts SET cancel_requested_at = 'forged' WHERE project_id = $1", [projectId])).rowCount, 0);
          await tenant.query("ROLLBACK");
        } finally { await tenant.end(); }
      } finally {
        await observer.query("ROLLBACK").catch(() => {});
        for (const probe of probes) {
          if (probe.child.exitCode === null && probe.child.signalCode === null) probe.child.kill("SIGKILL");
          await probe.closed.catch(() => {});
        }
        await observer.end(); store?.close(); fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("serializes Temporal cancellation retries across replicas without duplicate terminal events", async () => {
    await runWithPostgresSystemScope(async () => {
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-cancel-"));
      const store = new AgatStore(":postgresql:", { ...storeOptions("cancel-parent", artifacts), temporalProcesses: true });
      const lock = new pg.Client({ connectionString: systemUrl, ssl: false });
      const probes: Array<{ child: ReturnType<typeof spawn>; done: Promise<unknown> }> = [];
      try {
        await lock.connect();
        const projectId = `cancel-${randomUUID().slice(0, 8)}`, foreign = `foreign-${randomUUID().slice(0, 8)}`;
        store.createProject({ id: projectId, name: projectId }); store.createProject({ id: foreign, name: foreign });
        const processId = String(store.createProcess({ name: projectId, graph: {
          nodes: [
            { id: "start", type: "start", name: "Start", position: { x: 0, y: 0 }, config: {} },
            { id: "hold", type: "signal", name: "Hold", position: { x: 100, y: 0 }, config: { signalName: "resume", signalTimeoutSeconds: 3600 } },
            { id: "end", type: "end", name: "End", position: { x: 200, y: 0 }, config: {} },
          ], edges: [{ id: "a", source: "start", target: "hold", branch: "default" }, { id: "b", source: "hold", target: "end", branch: "default" }],
        } }, projectId).id); store.publishProcess(processId, projectId);
        const instance = store.startProcess(processId, { input: "Synthetic cancellation" }, projectId)!;
        assert.equal(store.temporalProcessCancel(String(instance.id), foreign), null);
        assert.equal(store.getProcessInstance(String(instance.id), projectId)!.status, "waiting_external");
        await lock.query("BEGIN"); await lock.query("SELECT id FROM process_instances WHERE id = $1 FOR UPDATE", [instance.id]);
        const names = [`${projectId}-a`, `${projectId}-b`];
        for (const name of names) {
          const child = spawn(process.execPath, ["--input-type=module", "-e", `
            import fs from 'node:fs';
            import { AgatStore } from ${JSON.stringify(fileURLToPath(new URL("../dist/database.js", import.meta.url)))};
            const data = JSON.parse(fs.readFileSync(0, 'utf8'));
            const store = new AgatStore(':postgresql:', data.options);
            try { process.stdout.write(JSON.stringify(store.temporalProcessCancel(data.instanceId, data.projectId))); }
            finally { store.close(); }
          `], { stdio: ["pipe", "pipe", "pipe"] });
          let output = "", diagnostic = ""; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
          child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
          const done = new Promise<unknown>((resolve, reject) => {
            child.once("error", reject); child.once("close", code => {
              try { assert.equal(code, 0, diagnostic.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "<redacted>")); resolve(JSON.parse(output)); }
              catch (error) { reject(error); }
            });
          }); void done.catch(() => {});
          child.stdin.end(JSON.stringify({ instanceId: instance.id, projectId,
            options: { ...storeOptions(name, artifacts), temporalProcesses: true } }));
          probes.push({ child, done });
        }
        let waiters = 0;
        for (let attempt = 0; attempt < 100; attempt++) {
          for (const probe of probes) if (probe.child.exitCode !== null) await probe.done;
          await lock.query("SELECT pg_stat_clear_snapshot()");
          waiters = (await lock.query(`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE application_name = ANY($1::text[]) AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE OF pi%'`,
            [names.map(name => `${name}-system`)])).rows[0].n;
          if (waiters === 2) break;
          await delay(50);
        }
        assert.equal(waiters, 2, "Both cancellation attempts must wait at the same row lock");
        await lock.query("COMMIT");
        const [one, two] = await Promise.all(probes.map(probe => probe.done)); assert.deepEqual(one, two);
        assert.equal(store.getProcessInstance(String(instance.id), projectId)!.status, "cancelled");
        assert.deepEqual(store.temporalProcessCancel(String(instance.id), projectId), one);
        const terminalEvents = await lock.query("SELECT count(*)::int AS n FROM events WHERE run_id = $1 AND type = 'process.instance.cancelled'", [instance.runId]);
        assert.equal(terminalEvents.rows[0].n, 1);
        const tenant = new pg.Client({ connectionString: tenantUrl, ssl: false });
        try {
          await tenant.connect(); await tenant.query("BEGIN");
          await tenant.query("SELECT set_config('agat.current_project_id', $1, true)", [foreign]);
          assert.equal((await tenant.query("SELECT pi.id FROM process_instances pi WHERE pi.id = $1 FOR UPDATE OF pi", [instance.id])).rowCount, 0);
          await tenant.query("ROLLBACK");
        } finally { await tenant.end(); }
      } finally {
        await lock.query("ROLLBACK").catch(() => {});
        for (const probe of probes) {
          if (probe.child.exitCode === null && probe.child.signalCode === null) probe.child.kill("SIGKILL");
          await probe.done.catch(() => {});
        }
        await lock.end(); store.close(); fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("deduplicates scheduled-start across concurrent coordinators and isolates durable receipts with RLS", async () => {
    await runWithPostgresSystemScope(async () => {
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-scheduled-"));
      const first = new AgatStore(":postgresql:", { ...storeOptions("scheduled-parent", artifacts), temporalProcesses: true });
      const connection = new pg.Client({ connectionString: systemUrl, ssl: false });
      const probes: Array<ReturnType<typeof startProbe>> = [];
      function startProbe(name: string, input: { processId: string; projectId: string; key: string }, databaseUrl = systemUrl) {
        const child = spawn(process.execPath, ["--input-type=module", "-e", `
          import fs from 'node:fs';
          import { AgatStore } from ${JSON.stringify(fileURLToPath(new URL("../dist/database.js", import.meta.url)))};
          const data = JSON.parse(fs.readFileSync(0, 'utf8'));
          const store = new AgatStore(':postgresql:', data.options);
          try { process.stdout.write(JSON.stringify(store.startScheduledProcess(data.processId, {input:'Synthetic scheduled'}, data.projectId, data.key))); }
          catch(error) { process.stdout.write(JSON.stringify({errorCode:error.code})); process.exitCode=1; }
          finally { store.close(); }
        `], { stdio: ["pipe", "pipe", "pipe"] });
        let output = "", diagnostic = "";
        child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
        child.stdout.on("data", chunk => { output += chunk; });
        child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
        const closed = new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
        void closed.catch(() => {});
        const options = storeOptions(name, artifacts);
        child.stdin.end(JSON.stringify({ ...input, options: { ...options, postgres: { ...options.postgres, systemUrl: databaseUrl }, temporalProcesses: true } }));
        return { child, closed, output: () => JSON.parse(output), result: async () => {
          assert.equal(await closed, 0, diagnostic.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "<redacted>"));
          return JSON.parse(output) as { instanceId: string; processId: string; projectId: string };
        } };
      }
      try {
        await connection.connect();
        const projectId = `scheduled-${randomUUID().slice(0, 8)}`, otherProject = `other-${randomUUID().slice(0, 8)}`;
        first.createProject({ id: projectId, name: "Scheduled" }); first.createProject({ id: otherProject, name: "Other" });
        const processId = String(first.createProcess({ name: `Scheduled ${projectId}`, graph: {
          nodes: [
            { id: "start", type: "start", name: "Start", position: { x: 0, y: 0 }, config: {} },
            { id: "end", type: "end", name: "End", position: { x: 200, y: 0 }, config: {} },
          ], edges: [{ id: "e", source: "start", target: "end", branch: "default" }],
        } }, projectId).id); first.publishProcess(processId, projectId);
        const key = `agat-scheduled-v1:${"a".repeat(64)}`;
        const names = [`${projectId}-a`, `${projectId}-b`];
        await connection.query("BEGIN");
        await connection.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
        for (const name of names) probes.push(startProbe(name, { processId, projectId, key }));
        let waiters = 0;
        for (let attempt = 0; attempt < 100; attempt++) {
          for (const probe of probes) if (probe.child.exitCode !== null) await probe.result();
          // pg_stat_activity is cached for the observing transaction that holds
          // the barrier lock. Refresh it to see newly arrived sessions.
          await connection.query("SELECT pg_stat_clear_snapshot()");
          const rows = await connection.query(`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE application_name = ANY($1::text[]) AND wait_event_type = 'Lock'
              AND query LIKE 'SELECT id FROM projects WHERE id = %FOR UPDATE'`, [names.map(name => `${name}-system`)]);
          waiters = rows.rows[0].n;
          if (waiters === 2) break;
          await delay(50);
        }
        assert.equal(waiters, 2, "Both independent processes must reach the database lock before it is released");
        await connection.query("COMMIT");
        const [one, two] = await Promise.all(probes.map(probe => probe.result()));
        assert.deepEqual(one, two); assert.equal(first.listProcessInstances(100, projectId).length, 1);
        assert.deepEqual(first.startScheduledProcess(processId, { input: "Synthetic scheduled" }, projectId, key), one);
        assert.throws(() => first.startScheduledProcess(processId, { input: "Changed" }, projectId, key), /другого scheduled-start/);
        const receipts = await connection.query("SELECT count(*)::int AS n FROM process_scheduled_start_receipts WHERE project_id = $1", [projectId]);
        assert.equal(receipts.rows[0].n, 1);
        const tenant = new pg.Client({ connectionString: tenantUrl, ssl: false });
        try {
          await tenant.connect(); await tenant.query("BEGIN");
          await tenant.query("SELECT set_config('agat.current_project_id', $1, true)", [otherProject]);
          assert.equal((await tenant.query("SELECT * FROM process_scheduled_start_receipts WHERE project_id = $1", [projectId])).rowCount, 0);
          await assert.rejects(tenant.query(`INSERT INTO process_scheduled_start_receipts(project_id, idempotency_key, request_sha256, response_json, created_at)
            VALUES ($1, 'foreign', 'hash', '{}', 'fixture')`, [projectId]), /row-level security/);
          await tenant.query("ROLLBACK");
          await tenant.query("BEGIN"); await tenant.query("SELECT set_config('agat.current_project_id', $1, true)", [projectId]);
          assert.equal((await tenant.query("SELECT * FROM process_scheduled_start_receipts WHERE project_id = $1", [projectId])).rowCount, 1);
          await tenant.query("ROLLBACK");
        } finally { await tenant.end(); }
        const commitName = `${projectId}-commit`;
        const proxy = await interceptScheduledStartCommit(systemUrl, `${commitName}-system`);
        try {
          const commitKey = `agat-scheduled-v1:${"b".repeat(64)}`;
          const probe = startProbe(commitName, { processId, projectId, key: commitKey }, proxy.route(systemUrl)); probes.push(probe);
          await within(proxy.committed, 5_000, "The scheduled-start transaction did not commit through the fault proxy");
          const committed = first.listProcessInstances(100, projectId);
          assert.equal(committed.length, 2, "The database has committed before its acknowledgement is lost");
          proxy.disconnect();
          assert.equal(await within(probe.closed, 5_000, "Commit outcome did not reach the coordinator"), 1);
          assert.deepEqual(probe.output(), { errorCode: "AGAT_COMMIT_UNKNOWN" });
          const recovered = first.startScheduledProcess(processId, { input: "Synthetic scheduled" }, projectId, commitKey)!;
          assert.ok(committed.some(instance => instance.id === recovered.instanceId));
          assert.equal(first.listProcessInstances(100, projectId).length, 2, "Retry through a healthy coordinator must reuse the committed receipt");
          assert.deepEqual(proxy.errors, []);
        } finally { await proxy.close(); }
      } finally {
        await connection.query("ROLLBACK").catch(() => {});
        for (const probe of probes) {
          if (probe.child.exitCode === null && probe.child.signalCode === null) probe.child.kill("SIGKILL");
          await probe.closed.catch(() => {});
        }
        await connection.end(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("reuses the response buffer across large, short, SQL-error and oversized responses", () => {
    runWithPostgresSystemScope(() => {
      const database = new PostgresDatabaseSync({ systemUrl, tenantUrl, roleMode: "runtime",
        applicationName: "response-buffer-integration", poolMax: 1, connectTimeoutMs: 5000,
        idleTimeoutMs: 5000, statementTimeoutMs: 30000, responseBytes: 1_048_576, sslMode: "disable" });
      try {
        for (let sequence = 0; sequence < 8; sequence++) {
          const content = `Данные ${sequence} 🐈`.repeat(20_000);
          const saved = database.prepare("SELECT ?::text AS content").get(content);
          assert.equal(saved?.content, content);
          assert.deepEqual(database.prepare("SELECT ?::integer AS sequence").get(sequence), { sequence });
          assert.equal(saved?.content, content, "a later response must not mutate a previously decoded value");
        }
        assert.throws(() => database.prepare("SELECT repeat('x', 1100000) AS content").get(), /exceeds bridge limit/);
        assert.deepEqual(database.prepare("SELECT 42 AS value").get(), { value: 42 });
        assert.throws(() => database.prepare("SELECT 1 / 0").get(), /division by zero/);
        assert.deepEqual(database.prepare("SELECT 43 AS value").get(), { value: 43 });
      } finally { database.close(); }
    });
  });

  it("ranks 10000 wide vectors through a 1 MiB bridge at the operator hard boundary", () => {
    runWithPostgresSystemScope(() => {
      const database = new PostgresDatabaseSync({ systemUrl, tenantUrl, roleMode: "runtime",
        applicationName: "rag-wide-budget", poolMax: 1, connectTimeoutMs: 5000,
        idleTimeoutMs: 5000, statementTimeoutMs: 30000, responseBytes: 1_048_576, sslMode: "disable" });
      try {
        const vector = Array<number>(4096).fill(1 / 3);
        const exact = JSON.stringify(vector);
        const orthogonal = JSON.stringify(vector.map((value, index) => index % 2 ? -value : value));
        assert.ok(Buffer.byteLength(exact) * 10000 > 512 * 1024 * 1024);
        database.exec("BEGIN");
        const ranked = database.prepare(`SELECT n AS ordinal, 4096 AS embedding_dimensions,
          CASE WHEN n = 10000 THEN ?::text ELSE ?::text END AS embedding_json
          FROM generate_series(1,10000) n ORDER BY n`)
          .rankKnowledgeCandidates!({ vector, topK: 1, maxCandidates: 10000 }, exact, orthogonal);
        assert.equal(ranked.length, 1);
        assert.equal(ranked[0]!.candidate.ordinal, 10000);
        assert.equal(ranked[0]!.score, 1);
        assert.equal("embedding_json" in ranked[0]!.candidate, false);
        assert.equal(Number(database.prepare("SELECT count(*) AS count FROM pg_cursors WHERE name LIKE 'agat_cursor_%'").get()!.count), 0);
        database.exec("COMMIT");
      } finally { database.close(); }
    });
  });

  it("rejects COMMIT returning ROLLBACK and cleans only the aborted transaction cache", async () => {
    const project = "aborted-" + randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-aborted-"));
    const owner = store("owner-" + project, path.join(dir, "owner"));
    const reader = store("reader-" + project, path.join(dir, "reader"));
    try {
      owner.createProject({id: project, name: project, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const id = String(owner.createProcess({name: "Transactional result", graph: {
        nodes: [
          {id: "start", name: "Start", type: "start", config: {}, position: {x: 0, y: 0}},
          {id: "answer", name: "Answer", type: "transform", config: {template: "{{ input }}"}, position: {x: 200, y: 0}},
          {id: "end", name: "End", type: "end", config: {}, position: {x: 400, y: 0}},
        ],
        edges: [{id: "a", source: "start", target: "answer", branch: "default"}, {id: "b", source: "answer", target: "end", branch: "default"}],
      }}, project).id);
      owner.publishProcess(id, project);
      const start = (input: string) => String(owner.startProcess(id, {input, resultDestination: "artifacts"}, project)!.runId);
      const kept = start("first");
      const cache = () => fs.readdirSync(path.join(dir, "owner"), {recursive: true, withFileTypes: true})
        .filter(item => item.isFile()).map(item => path.join(item.parentPath, item.name)).sort();
      const before = cache();
      assert.equal(before.length, 1);
      let aborted = "";
      assert.throws(() => owner.atomic(() => {
        aborted = start("second");
        assert.equal(cache().length, 2);
        // Catching a statement error does not recover a PostgreSQL transaction.
        assert.throws(() => owner.db.prepare("SELECT 1 / 0 AS x").get(), {code: "22012"});
      }), {code: "AGAT_COMMIT_ROLLED_BACK"});
      assert.ok(aborted);
      assert.equal(reader.getRun(aborted, project), null);
      assert.deepEqual(cache(), before);
      const file = reader.listRunArtifacts(kept)[0]!;
      assert.equal(fs.readFileSync(reader.getArtifactDownload(String(file.id), project)!.filePath, "utf8"), "first");
      assert.equal(reader.getRun(start("third"), project)!.status, "completed");
    } finally {
      await releaseResources(() => owner.close(), () => reader.close(), () => fs.rmSync(dir, {recursive: true, force: true}));
    }
  });

  it("rejects commit after the request deadline, permits rollback and restores the SQL timeout", () => {
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-deadline-"));
    const first = store(`deadline-${randomUUID().slice(0, 8)}`, artifacts);
    try {
      const project = `deadline-${randomUUID().slice(0, 8)}`;
      first.createProject({ id: project, name: "Original", homeRegion: cellRegion,
        allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
      const deadline = performance.now() + 500;
      runWithPostgresSystemScope(() => {
        first.db.exec("BEGIN");
        try {
          first.db.prepare("UPDATE projects SET name = 'Must roll back' WHERE id = ?").run(project);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, deadline - performance.now() + 20));
          assert.throws(() => first.db.exec("COMMIT"), (error: unknown) => (error as { code: string }).code === "AGAT_DEADLINE");
        } finally { first.db.exec("ROLLBACK"); }
      }, deadline);
      assert.equal(first.db.prepare("SELECT name FROM projects WHERE id = ?").get(project)!.name, "Original");
      assert.equal(first.db.prepare("SHOW statement_timeout").get()!.statement_timeout, "30s");
      assert.equal(first.db.prepare("SELECT 42 AS answer, pg_sleep(0.1)").get()!.answer, 42);
    } finally { first.close(); fs.rmSync(artifacts, { recursive: true, force: true }); }
  });

  it("applies the remaining request deadline to every cursor fetch and cleans up after SQL cancellation", () => {
    const database = new PostgresDatabaseSync({ systemUrl, tenantUrl, roleMode: "runtime", applicationName: "rag-cursor-deadline",
      poolMax: 1, connectTimeoutMs: 5000, idleTimeoutMs: 5000, statementTimeoutMs: 30000, sslMode: "disable" });
    try {
      runWithPostgresSystemScope(() => {
        database.exec("BEGIN");
        try {
          assert.throws(() => database.prepare(`SELECT n AS ordinal, 2 AS embedding_dimensions,
            '[1,0]' AS embedding_json, pg_sleep(0.003) FROM generate_series(1,130) n`)
            .rankKnowledgeCandidates!({ vector: [1, 0], topK: 1 }),
          (error: unknown) => (error as { code: string }).code === "57014", "A later FETCH must use the remaining time, not a fresh query budget");
        } finally { database.exec("ROLLBACK"); }
      }, performance.now() + 250);
      assert.equal(Number(database.prepare("SELECT count(*) AS count FROM pg_cursors WHERE name LIKE 'agat_cursor_%'").get()!.count), 0);
      assert.equal(database.prepare("SHOW statement_timeout").get()!.statement_timeout, "30s");
      assert.equal(database.prepare("SELECT 43 AS answer").get()!.answer, 43);
      const pid = database.prepare("SELECT pg_backend_pid() AS pid").get()!.pid;
      runWithPostgresSystemScope(() => {
        database.exec("BEGIN");
        assert.equal(database.prepare("SHOW statement_timeout").get()!.statement_timeout, "30s", "A long request must not extend the operator SQL timeout");
        database.exec("COMMIT");
      }, performance.now() + 60_000);
      runWithPostgresSystemScope(() => {
        database.exec("BEGIN");
        assert.notEqual(database.prepare("SHOW statement_timeout").get()!.statement_timeout, "30s");
        database.exec("COMMIT");
      }, performance.now() + 500);
      assert.equal(database.prepare("SELECT pg_backend_pid() AS pid").get()!.pid, pid, "The successful transaction reuses the same physical connection");
      assert.equal(database.prepare("SHOW statement_timeout").get()!.statement_timeout, "30s", "LOCAL must not leak into the pooled session after commit");
    } finally { database.close(); }
  });

  it("ranks all worker cursor batches against one snapshot while another connection updates the source", async () => {
    await runWithPostgresSystemScope(async () => {
      const suffix = randomUUID().slice(0, 8);
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-rank-snapshot-"));
      const first = store(`rank-snapshot-${suffix}`, artifacts);
      const writer = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
      let updating: Promise<Error | null> | undefined;
      try {
        const projectId = `rank-snapshot-${suffix}`;
        first.createProject({ id: projectId, name: "Original snapshot", homeRegion: cellRegion,
          allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        await writer.connect();
        const lock = Math.floor(Math.random() * 1_000_000_000) + 1;
        await writer.query("SELECT pg_advisory_lock($1::bigint)", [lock]);
        // The server waits for the ranker's first FETCH to hold a snapshot and
        // block on our lock. No timing assumption about Node scheduling is used.
        updating = writer.query(`DO $probe$
          DECLARE deadline timestamptz := clock_timestamp() + interval '5 seconds';
          BEGIN
            LOOP
              EXIT WHEN EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
                AND classid = 0::oid AND objid = ${lock}::oid AND objsubid = 1 AND NOT granted);
              IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'ranker never reached its snapshot gate'; END IF;
              PERFORM pg_sleep(0.01);
            END LOOP;
            UPDATE projects SET name = 'Changed by concurrent writer' WHERE id = '${projectId}';
            PERFORM pg_advisory_unlock(${lock}::bigint);
          END $probe$`).then(() => null, error => error as Error);
        first.db.exec("BEGIN");
        const ranked = first.db.prepare(`SELECT n AS ordinal, p.name AS content, 2 AS embedding_dimensions,
          CASE WHEN n = 129 THEN '[1,0]' ELSE '[0,1]' END AS embedding_json,
          CASE WHEN n = 1 THEN pg_advisory_xact_lock(?::bigint) END AS gate
          FROM projects p CROSS JOIN generate_series(1,130) n WHERE p.id = ? ORDER BY n`)
          .rankKnowledgeCandidates!({ vector: [1, 0], topK: 1 }, lock, projectId);
        assert.equal(ranked[0]!.candidate.ordinal, 129, "winner must be beyond two FETCH batches");
        assert.equal(ranked[0]!.candidate.content, "Original snapshot");
        assert.equal(Number(first.db.prepare("SELECT count(*) AS count FROM pg_cursors WHERE name LIKE 'agat_cursor_%'").get()!.count), 0);
        first.db.exec("COMMIT");
        assert.equal(await updating, null);
        assert.equal(first.db.prepare("SELECT name FROM projects WHERE id = ?").get(projectId)!.name, "Changed by concurrent writer");
      } finally {
        first.close();
        if (updating) await updating;
        await writer.end();
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("applies an operator budget above 5000 to real PostgreSQL retrieval without worker override or partial writes", () => {
    runWithPostgresSystemScope(() => {
      const suffix = randomUUID().slice(0, 8);
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-rag-budget-"));
      const configured = store(`rag-budget-${suffix}`, artifacts, 6001);
      const standard = store(`rag-default-${suffix}`, artifacts);
      const projectId = `rag-budget-${suffix}`;
      let runId: string | undefined;
      try {
        configured.createProject({ id: projectId, name: projectId, homeRegion: cellRegion,
          allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        const model = `rag-budget-${suffix}`;
        const agent = configured.createAgent({ name: "Budget fixture", role: "Test", systemPrompt: "Fixture", model }, projectId);
        const node = configured.registerNode({ enrollmentToken: "test", name: model, platform: "test",
          models: [model], embeddingModels: [model], maxConcurrency: 1,
          region: cellRegion, residencyDomain: cellResidencyDomain }).id;
        const collection = (name: string) => String(configured.createKnowledgeCollection({ name,
          embeddingModel: model, chunkSize: 400, chunkOverlap: 0 }, projectId).id);
        const main = collection("Main"), extra = collection("Extra");
        const target = configured.ingestKnowledgeDocument(main, { name: "Old best", content: "Old exact source." }, projectId);
        for (let index = 0; index < 2; index++) {
          configured.ingestKnowledgeDocument(main, { name: `Filler ${index}`, content: "A".repeat(3000 * 400) }, projectId);
        }
        configured.ingestKnowledgeDocument(extra, { name: "Extra", content: "Over the operator budget." }, projectId);
        for (let lease; (lease = configured.leaseKnowledgeEmbedding(node));) {
          configured.completeKnowledgeEmbedding(node, lease.leaseId, lease.chunks.map(chunk => ({ chunkId: chunk.id,
            embedding: lease.document.id === target.id ? [1, 0] : [0, 1] })));
        }
        configured.db.prepare("UPDATE knowledge_chunks SET embedded_at = '2020-01-01T00:00:00.000Z' WHERE document_id = ?").run(String(target.id));
        const run = configured.createRun({ name: "Budget", input: "Synthetic query", agentIds: [String(agent.id)],
          approvalRequired: false, knowledgeCollectionIds: [main, extra] }, projectId);
        runId = run.id;
        const lease = configured.leaseNext(node)!;
        const query = (ids: string[]) => ({ embeddingModel: model, collectionIds: ids, vector: [1, 0], topK: 1, maxCandidates: 10000 });
        assert.throws(() => standard.searchKnowledge(node, lease.leaseId, { queries: [query([main])] }),
          { code: "AGAT_RETRIEVAL_CANDIDATES", message: /retrieval.*5000/ });
        assert.equal(configured.getRunKnowledgeSources(run.id, projectId)!.length, 0);
        const result = configured.searchKnowledge(node, lease.leaseId, { queries: [query([main])] });
        assert.equal(result.hits[0]!.provenance.documentId, target.id);
        assert.equal(result.hits[0]!.marker, "K1");
        assert.throws(() => configured.searchKnowledge(node, lease.leaseId,
          { queries: [query([main]), query([main, extra])] }), /retrieval.*6001/);
        const saved = configured.db.prepare("SELECT queries_json FROM knowledge_retrievals WHERE run_id = ?").all(run.id);
        assert.equal(saved.length, 1);
        assert.equal(JSON.parse(String(saved[0]!.queries_json))[0].candidateLimit, 6001);
        assert.equal(configured.searchKnowledge(node, lease.leaseId, { queries: [query([main])] }).hits[0]!.marker, "K2");
        assert.equal(configured.getRunKnowledgeSources(run.id, projectId)!.length, 2);
      } finally {
        if (runId) configured.cancelRun(runId, projectId);
        configured.close(); standard.close();
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("rejects expired retrieval leases before maintenance and accepts only the replacement lease across replicas", () => {
    runWithPostgresSystemScope(() => {
      const suffix = randomUUID().slice(0, 8);
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-rag-lease-"));
      const first = store(`rag-lease-a-${suffix}`, artifacts);
      const second = store(`rag-lease-b-${suffix}`, artifacts);
      try {
        first.updateScheduler("parallel", 10);
        const projectId = `rag-lease-${suffix}`;
        first.createProject({ id: projectId, name: projectId, homeRegion: cellRegion,
          allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        const model = `rag-lease-${suffix}`;
        const agent = first.createAgent({ name: "Lease fixture", role: "Test", systemPrompt: "Fixture", model }, projectId);
        const node = first.registerNode({ enrollmentToken: "test", name: model, platform: "test",
          models: [model], embeddingModels: [model], maxConcurrency: 1,
          region: cellRegion, residencyDomain: cellResidencyDomain }).id;
        const collection = String(first.createKnowledgeCollection({ name: "Lease source", embeddingModel: model }, projectId).id);
        first.ingestKnowledgeDocument(collection, { name: "Source", content: "Recorded lease fixture." }, projectId);
        const embedding = first.leaseKnowledgeEmbedding(node)!;
        assert.ok(embedding);
        first.completeKnowledgeEmbedding(node, embedding.leaseId, embedding.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
        const run = first.createRun({ name: "Lease", input: "Synthetic query", agentIds: [String(agent.id)],
          approvalRequired: false, knowledgeCollectionIds: [collection] }, projectId);
        const lease = first.leaseNext(node)!;
        assert.ok(lease); assert.equal(lease.run.id, run.id);
        const request = { queries: [{ embeddingModel: model, collectionIds: [collection], vector: [1, 0], topK: 1 }] };
        first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?")
          .run(new Date(Date.now() - 1000).toISOString(), lease.leaseId);
        assert.equal(second.db.prepare("SELECT status FROM stages WHERE lease_id = ?").get(lease.leaseId)!.status, "running");
        assert.equal(second.renewLease(node, lease.leaseId), false);
        assert.throws(() => second.searchKnowledge(node, lease.leaseId, request), /Активная stage-аренда не найдена/);
        assert.equal(first.getRunKnowledgeSources(run.id, projectId)!.length, 0);
        assert.equal(first.db.prepare("SELECT id FROM knowledge_retrievals WHERE run_id = ?").all(run.id).length, 0);
        assert.equal((first.getRunTrace(run.id, projectId)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 0);
        second.maintenanceTick();
        const replacement = first.leaseNext(node)!;
        assert.ok(replacement); assert.equal(replacement.run.id, run.id); assert.notEqual(replacement.leaseId, lease.leaseId);
        assert.throws(() => second.searchKnowledge(node, lease.leaseId, request), /Активная stage-аренда не найдена/);
        assert.equal(second.searchKnowledge(node, replacement.leaseId, request).hits[0]!.marker, "K1");
        const sources = first.getRunKnowledgeSources(run.id, projectId)!;
        assert.equal(sources.length, 1);
        assert.equal(sources[0]!.stageAttempt, 2, "a stage can retry before making its first search");
        assert.equal((first.getRunTrace(run.id, projectId)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 1);
        first.completeLease(node, replacement.leaseId, "completed", []);
      } finally {
        first.close(); second.close();
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("isolates whole retrieval transactions across workers without duplicate markers or partial writes", async () => {
    await runWithPostgresSystemScope(async () => {
      const suffix = randomUUID().slice(0, 8);
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-rag-executor-"));
      const first = store(`rag-executor-${suffix}`, artifacts);
      const executors: KnowledgeSearchExecutor[] = [];
      try {
        first.updateScheduler("parallel", 10);
        const projectId = `rag-executor-${suffix}`;
        first.createProject({ id: projectId, name: projectId, homeRegion: cellRegion,
          allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        const model = `rag-executor-${suffix}`;
        const agent = first.createAgent({ name: "Executor fixture", role: "Test", systemPrompt: "Fixture", model }, projectId);
        const node = first.registerNode({ enrollmentToken: "test", name: model, platform: "test",
          models: [model], embeddingModels: [model], maxConcurrency: 1,
          region: cellRegion, residencyDomain: cellResidencyDomain });
        const collection = String(first.createKnowledgeCollection({ name: "Executor source", embeddingModel: model }, projectId).id);
        const document = first.ingestKnowledgeDocument(collection, { name: "Source", content: "Concurrent executor fixture." }, projectId);
        const embedding = first.leaseKnowledgeEmbedding(node.id)!; assert.ok(embedding);
        first.completeKnowledgeEmbedding(node.id, embedding.leaseId, embedding.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
        const run = first.createRun({ name: "Executor", input: "Synthetic query", agentIds: [String(agent.id)],
          approvalRequired: false, knowledgeCollectionIds: [collection] }, projectId);
        const lease = first.leaseNext(node.id)!; assert.equal(lease.run.id, run.id);
        for (let index = 0; index < 2; index++) executors.push(await KnowledgeSearchExecutor.create(":postgresql:",
          storeOptions(`rag-executor-${index}-${suffix}`, artifacts)));
        const query = { embeddingModel: model, collectionIds: [collection], vector: [1, 0], topK: 1 };
        const search = (index: number, queries = [query]) => executors[index]!.search(node.token, node.id, lease.leaseId, { queries });
        const results = await Promise.all([search(0), search(1)]);
        assert.deepEqual(results.map(row => row.hits[0]!.marker).sort(), ["K1", "K2"]);
        assert.ok(results.every(row => row.hits[0]!.provenance.documentId === document.id));
        await assert.rejects(search(0, [query, { ...query, vector: [1, 0, 0] }]), /Размерность retrieval/);
        assert.equal(first.getRunKnowledgeSources(run.id, projectId)!.length, 2);
        assert.equal((await search(1)).hits[0]!.marker, "K3");
        assert.equal((first.getRunTrace(run.id, projectId)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 3);
        first.db.prepare("UPDATE nodes SET credential_state = 'revoked' WHERE id = ?").run(node.id);
        await assert.rejects(search(0), /Токен узла недействителен/);
        assert.equal(first.getRunKnowledgeSources(run.id, projectId)!.length, 3);
        first.completeLease(node.id, lease.leaseId, "completed", []);
      } finally {
        await Promise.all(executors.map(executor => executor.close()));
        first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  for (const table of ["knowledge_retrievals", "events"] as const) it(`rolls back retrieval when its lease expires while writing ${table}`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      try {
        const expires = Date.now() + 5_000;
        f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), f.lease.leaseId);
        await f.writer.query("BEGIN");
        // SHARE permits the source SELECT but holds the later INSERT. In the
        // events case the retrieval INSERT has already completed in its tx.
        await f.writer.query(`LOCK TABLE ${table} IN SHARE MODE`);
        const pending = f.search().then(value => ({ value }), error => ({ error }));
        await f.waitForLock(new RegExp(`^\\s*INSERT INTO ${table}\\s*\\(`));
        assert.ok(Date.now() < expires, "The intended late-write wait started after lease expiry");
        await delay(Math.max(0, expires - Date.now() + 50));
        await f.writer.query("ROLLBACK");
        const result = await within(pending, 5_000, "Retrieval did not finish after the late-write lock was released");
        const rows = f.first.db.prepare("SELECT id FROM knowledge_retrievals WHERE run_id = ?").all(f.run.id);
        const events = (f.first.getRunTrace(f.run.id, f.project)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved");
        context.diagnostic(`After the expired write: ${rows.length} durable retrievals, ${events.length} retrieval events`);
        assert.ok("error" in result, "Retrieval accepted a lease that expired while its persistence was blocked");
        assert.match(result.error.message, /Активная stage-аренда не найдена/);
        assert.equal(rows.length, 0); assert.equal(events.length, 0);
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 0);
        f.first.maintenanceTick();
        const replacement = f.first.leaseNext(f.node.id)!; assert.ok(replacement);
        assert.notEqual(replacement.leaseId, f.lease.leaseId);
        assert.equal((await f.search(replacement.leaseId)).hits[0]!.marker, "K1");
        f.first.completeLease(f.node.id, replacement.leaseId, "completed", []);
      } finally { await f.close(); }
    });
  });

  it("rejects a lease that expires while retrieval waits for its run lock", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      try {
        const expires = Date.now() + 5_000;
        f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), f.lease.leaseId);
        await f.writer.query("BEGIN");
        await f.writer.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [f.run.id]);
        const pending = f.search().then(value => ({ value }), error => ({ error }));
        await f.waitForLock();
        await delay(Math.max(0, expires - Date.now() + 50));
        await f.writer.query("COMMIT");
        const result = await pending;
        assert.ok("error" in result, "Retrieval accepted a lease that expired during its SQL lock wait");
        assert.match(result.error.message, /Активная stage-аренда не найдена/);
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 0);
        assert.equal(f.first.db.prepare("SELECT id FROM knowledge_retrievals WHERE run_id = ?").all(f.run.id).length, 0);
        assert.equal((f.first.getRunTrace(f.run.id, f.project)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 0);
        f.first.maintenanceTick();
        const replacement = f.first.leaseNext(f.node.id)!; assert.ok(replacement);
        assert.notEqual(replacement.leaseId, f.lease.leaseId);
        assert.equal((await f.search(replacement.leaseId)).hits[0]!.marker, "K1");
        f.first.completeLease(f.node.id, replacement.leaseId, "completed", []);
      } finally { await f.close(); }
    });
  });

  it("rejects a lease cancelled by a transaction that retrieval had to wait for", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      try {
        await f.writer.query("BEGIN");
        await f.writer.query("UPDATE stages SET status = 'cancelled', node_id = NULL, lease_id = NULL, lease_expires_at = NULL WHERE lease_id = $1", [f.lease.leaseId]);
        await f.writer.query("UPDATE runs SET status = 'cancelled' WHERE id = $1", [f.run.id]);
        const pending = f.search().then(value => ({ value }), error => ({ error }));
        await f.waitForLock();
        await f.writer.query("COMMIT");
        const result = await pending;
        assert.ok("error" in result, "Retrieval accepted the stage snapshot from before cancellation committed");
        assert.match(result.error.message, /Активная stage-аренда не найдена/);
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 0);
        assert.equal(f.first.db.prepare("SELECT id FROM knowledge_retrievals WHERE run_id = ?").all(f.run.id).length, 0);
        assert.equal((f.first.getRunTrace(f.run.id, f.project)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 0);
      } finally { await f.close(); }
    });
  });

  it("rejects a lease that expires after validation while the knowledge index is blocked", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      try {
        const expires = Date.now() + 5_000;
        f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), f.lease.leaseId);
        await f.writer.query("BEGIN");
        await f.writer.query("LOCK TABLE knowledge_chunks IN ACCESS EXCLUSIVE MODE");
        const pending = f.search().then(value => ({ value }), error => ({ error }));
        await f.waitForLock(/knowledge_chunks/);
        await delay(Math.max(0, expires - Date.now() + 50));
        await f.writer.query("COMMIT");
        const result = await pending;
        assert.ok("error" in result, "Retrieval persisted after lease expiry during the index read");
        assert.match(result.error.message, /Активная stage-аренда не найдена/);
        assert.equal(f.first.db.prepare("SELECT id FROM knowledge_retrievals WHERE run_id = ?").all(f.run.id).length, 0);
        assert.equal((f.first.getRunTrace(f.run.id, f.project)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 0);
      } finally { await f.close(); }
    });
  });

  it("permits a concurrent lease renewal while retrieval is reading its index", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      try {
        await f.writer.query("BEGIN");
        await f.writer.query("LOCK TABLE knowledge_chunks IN ACCESS EXCLUSIVE MODE");
        const pending = f.search();
        const observed = pending.then(value => ({ value }), error => ({ error }));
        await f.waitForLock(/knowledge_chunks/);
        const expires = new Date(Date.now() + 180_000).toISOString();
        const renewed = await f.writer.query(`UPDATE stages SET lease_expires_at = $1
          WHERE node_id = $2 AND lease_id = $3 AND status = 'running' AND lease_expires_at > $4`,
        [expires, f.node.id, f.lease.leaseId, new Date().toISOString()]);
        assert.equal(renewed.rowCount, 1, "Ranking must not hold a stage row lock that prevents renewal");
        await f.writer.query("COMMIT");
        const result = await observed; assert.ok("value" in result);
        assert.equal(result.value.hits[0]!.marker, "K1");
        assert.equal(f.first.db.prepare("SELECT lease_expires_at FROM stages WHERE lease_id = ?").get(f.lease.leaseId)!.lease_expires_at, expires);
        f.first.completeLease(f.node.id, f.lease.leaseId, "completed", []);
      } finally { await f.close(); }
    });
  });

  it("starts isolated retrieval from coordinator main within its pool budget and fails readiness after a deadline", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      const instance = `rag-main-${randomUUID().slice(0, 8)}`;
      const names = [`agat-${instance}-system`, `agat-${instance}-tenant`, `agat-retrieval-${instance}-system`, `agat-retrieval-${instance}-tenant`];
      try {
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts));
        const base = `http://127.0.0.1:${child.port}/api/v1`;
        const health = await fetch(`${base}/health`); assert.equal(health.status, 200);
        const body = await health.json() as { knowledgeSearch: Record<string, unknown> };
        assert.deepEqual(body.knowledgeSearch, { execution: "isolated", active: 0, queued: 0, maxPending: 4, accepting: true });
        const connections = await f.writer.query("SELECT application_name FROM pg_stat_activity WHERE application_name = ANY($1::text[]) ORDER BY application_name", [names]);
        assert.deepEqual(connections.rows.map(row => row.application_name).sort(), names.sort(), "Each role has one main and one retrieval connection within poolMax=2");
        const search = () => fetch(`${base}/leases/${f.lease.leaseId}/knowledge/search`, { method: "POST",
          headers: { authorization: `Bearer ${f.node.token}`, "content-type": "application/json" }, body: JSON.stringify(f.request) });
        const successful = await search(); assert.equal(successful.status, 200);
        assert.equal((await successful.json() as { hits: Array<{ marker: string }> }).hits[0]!.marker, "K1");
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 1);
        await f.writer.query("BEGIN");
        await f.writer.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [f.run.id]);
        const timedOut = await search(); assert.equal(timedOut.status, 504); await timedOut.json();
        await f.writer.query("ROLLBACK");
        const unavailable = await fetch(`${base}/health`); assert.equal(unavailable.status, 503);
        const status = await unavailable.json() as { status: string; knowledgeSearch: { accepting: boolean } };
        assert.equal(status.status, "degraded"); assert.equal(status.knowledgeSearch.accepting, false);
        const refused = await search(); assert.equal(refused.status, 503); await refused.json();
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
        const remaining = await f.writer.query("SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name = ANY($1::text[])", [names]);
        assert.equal(remaining.rows[0].count, 0, "Shutdown releases both coordinator and retrieval pools");
      } finally {
        await f.writer.query("ROLLBACK"); await child?.stop(); await f.close();
      }
    });
  });

  it("enforces the retrieval deadline while main is blocked renewing the same stage", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      const instance = `rag-control-lock-${randomUUID().slice(0, 8)}`;
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      const pending: Promise<unknown>[] = [];
      try {
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts));
        const base = `http://127.0.0.1:${child.port}/api/v1`;
        const headers = { authorization: `Bearer ${f.node.token}`, "content-type": "application/json" };
        const post = (route: string, body: unknown) => {
          const result = fetch(`${base}${route}`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
            .then(async response => ({ status: response.status, body: await response.text() }));
          pending.push(result); return result;
        };
        await f.writer.query("BEGIN");
        await f.writer.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [f.run.id]);
        const started = performance.now();
        const search = post(`/leases/${f.lease.leaseId}/knowledge/search`, f.request);
        await f.waitForLock(/FROM runs .*FOR UPDATE/, `agat-retrieval-${instance}-system`);
        const queued = post(`/leases/${f.lease.leaseId}/knowledge/search`, f.request);
        await eventually(async () => {
          const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2_000) });
          const status = await response.json() as { knowledgeSearch: { queued: number } };
          return status.knowledgeSearch.queued === 1;
        }, "The second retrieval was not queued before main's lock wait");
        const renewal = post(`/leases/${f.lease.leaseId}/renew`, {});
        // Match the locked relation and lease owner, independently of the projected policy columns.
        await f.waitForLock(/FROM stages\s+WHERE node_id = \$1 AND lease_id = \$2 AND status = 'running'\s+FOR UPDATE/, `agat-${instance}-system`);
        const health = fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) }).then(async response => ({ status: response.status, body: await response.json() }));
        pending.push(health);
        // Parent is independent of main's blocked event loop. Keep the run lock
        // beyond the 1 s deadline; only cleanup may release it on failure.
        const result = await within(Promise.all([search, renewal, health, queued]), 2_500,
          "Retrieval deadline and health waited for the external run lock while main renewed its stage");
        assert.ok(performance.now() - started < 3_500);
        assert.equal(result[0].status, 504);
        assert.equal(result[1].status, 204);
        assert.equal(result[2].status, 503);
        assert.equal(result[3].status, 504);
        assert.equal((await post(`/leases/${f.lease.leaseId}/knowledge/search`, f.request)).status, 503);
        await eventually(async () => {
          await f.writer.query("SELECT pg_stat_clear_snapshot()");
          const connections = await f.writer.query("SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name = ANY($1::text[])",
            [[`agat-retrieval-${instance}-system`, `agat-retrieval-${instance}-tenant`]]);
          return connections.rows[0].count === 0;
        }, "Expired retrieval connections survived while the external run lock was held");
        await f.writer.query("ROLLBACK");
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 0);
        assert.equal(f.first.db.prepare("SELECT id FROM knowledge_retrievals WHERE run_id = ?").all(f.run.id).length, 0);
        assert.equal((f.first.getRunTrace(f.run.id, f.project)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 0);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts));
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 0, "Restart must not replay either request");
        const recovered = await fetch(`http://127.0.0.1:${child.port}/api/v1/leases/${f.lease.leaseId}/knowledge/search`,
          { method: "POST", headers, body: JSON.stringify(f.request), signal: AbortSignal.timeout(5_000) });
        assert.equal(recovered.status, 200);
        assert.equal((await recovered.json() as { hits: Array<{ marker: string }> }).hits[0]!.marker, "K1");
      } finally {
        await f.writer.query("ROLLBACK"); await child?.stop(); await Promise.allSettled(pending); await f.close();
      }
    });
  });

  for (const idleTimeout of [0, 0.15]) it(`real Python embedding worker retires idle helpers and drains a resumed lease (${idleTimeout})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(0);
      f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results);
      const collection = String(f.first.createKnowledgeCollection({ name: "Idle worker", embeddingModel: f.project }, f.project).id);
      const documents: string[] = [];
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      let worker: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      let successor: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      let releaseSecond!: () => void, enteredSecond!: () => void;
      const released = new Promise<void>(resolve => { releaseSecond = resolve; });
      const entered = new Promise<void>(resolve => { enteredSecond = resolve; });
      const modelInputs: string[][] = [], modelErrors: unknown[] = [];
      let secondClosed = false;
      let testFailed = false;
      const model = http.createServer((request, response) => {
        void (async () => {
          assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/embeddings");
          const parts: Buffer[] = []; for await (const part of request) parts.push(Buffer.from(part));
          const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { model: string; input: string[] };
          assert.equal(body.model, f.project); assert.equal(body.input.length, 1);
          modelInputs.push(body.input); const call = modelInputs.length;
          assert.ok(call <= 2, "A completed document must not be sent to the model again");
          if (call === 2) {
            response.once("close", () => { secondClosed = true; });
            enteredSecond(); await released;
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: [{ index: 0, embedding: call === 1 ? [1, 0] : [0, 1] }] }));
        })().catch(error => { modelErrors.push(error); response.writeHead(500); response.end(); });
      });
      const ready = (id: string) => f.first.db.prepare("SELECT status FROM knowledge_documents WHERE id = ?").get(id)?.status === "ready";
      try {
        await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
        const address = model.address(); assert.ok(address && typeof address === "object");
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(`embedding-idle-${randomUUID().slice(0, 8)}`, f.artifacts,
          { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" }));
        const input = { coordinator: `http://127.0.0.1:${child.port}`, artifacts: f.artifacts,
          nodeId: f.worker.id, token: f.worker.token, model: f.project, region: cellRegion, residencyDomain: cellResidencyDomain,
          dryRun: false, modelUrl: `http://127.0.0.1:${address.port}/v1`, embeddingTransport: "session" as const,
          embeddingIdleTimeout: idleTimeout, embeddingTimeout: 5 };
        const texts = ["First source before the idle interval.", "Second source after the idle interval."];
        documents.push(String(f.first.ingestKnowledgeDocument(collection, { name: "Before idle", content: texts[0]! }, f.project).id));
        worker = startObservedEmbeddingWorker(input);
        await eventually(async () => ready(documents[0]!) && worker!.events().some(event => event.operation === "execute" && event.event === "return"),
          "First document did not complete through the ordinary worker");
        assert.equal(worker.helpers().length, 1);
        if (idleTimeout) {
          await eventually(async () => worker!.retired().length === 1, "Idle helper remained alive between leases");
          assert.ok(worker.retired().every(item => item.returncode === 0 && item.stdinClosed && item.stdoutClosed));
        } else {
          await delay(450);
          assert.deepEqual(worker.retired(), [], "Disabled idle timeout must retain the helper");
        }
        documents.push(String(f.first.ingestKnowledgeDocument(collection, { name: "After idle", content: texts[1]! }, f.project).id));
        await within(Promise.race([entered, worker.closed.then(result => {
          throw new Error(`Worker exited before resumed model HTTP: ${JSON.stringify(result)} ${worker!.diagnostic()}`);
        })]), 8_000, "Resumed lease did not enter model HTTP");
        const expectedHelpers = idleTimeout ? 2 : 1;
        assert.equal(worker.helpers().length, expectedHelpers);
        assert.equal(new Set(worker.helpers().map(item => item.pid)).size, expectedHelpers);
        await delay(450);
        assert.equal(secondClosed, false, "Active HTTP must outlive the idle interval");
        assert.equal(worker.retired().length, idleTimeout ? 1 : 0);
        worker.signal();
        await eventually(async () => worker!.signals().length === 1, "Worker did not observe SIGTERM during resumed inference");
        assert.equal(secondClosed, false, "Graceful shutdown must drain the resumed lease");
        releaseSecond();
        assert.deepEqual(await within(worker.closed, 8_000, "Worker did not finish the resumed lease during drain"), { code: 0, signal: null });
        const observed = worker.result();
        assert.ok(documents.every(ready)); assert.deepEqual(modelInputs, texts.map(text => [text])); assert.deepEqual(modelErrors, []);
        const leases = observed.requests.filter(item => item.path.endsWith("/lease") && item.status === 200);
        assert.deepEqual(leases.map(item => item.documentId), documents); assert.equal(new Set(leases.map(item => item.leaseId)).size, 2);
        const terminals = observed.requests.filter(item => item.path.endsWith("/complete") || item.path.endsWith("/fail"));
        assert.deepEqual(terminals.map(item => item.path), leases.map(item => `/api/v1/workers/knowledge/leases/${item.leaseId}/complete`));
        assert.deepEqual(terminals.map(item => item.status), [200, 200]);
        assert.equal(observed.sessionRequests.length, 2); assert.deepEqual(observed.transports, []);
        assert.equal(observed.sessionRetired.length, expectedHelpers);
        assert.ok(observed.sessionRetired.every(item => item.returncode === 0 && item.stdinClosed && item.stdoutClosed));
        assert.equal(observed.activeRequests, 0); assert.deepEqual(observed.liveThreads, []);
        assert.equal(observed.events.length, 8);
        for (const lease of leases) for (const operation of ["execute", "renew"]) {
          assert.deepEqual(observed.events.filter(event => event.leaseId === lease.leaseId && event.operation === operation).map(event => event.event), ["call", "return"]);
        }
        const snapshot = () => ({
          chunks: documents.map(id => f.first.db.prepare("SELECT embedding_json, embedding_dimensions FROM knowledge_chunks WHERE document_id = ?").all(id)),
          jobs: documents.map(id => f.first.db.prepare("SELECT status, failures, lease_id FROM knowledge_embedding_jobs WHERE document_id = ?").get(id)),
          events: f.first.db.prepare("SELECT id, type FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ? ORDER BY id").all(`%${collection}%`),
        });
        const saved = snapshot();
        assert.deepEqual(saved.chunks, [[{ embedding_json: "[1,0]", embedding_dimensions: 2 }], [{ embedding_json: "[0,1]", embedding_dimensions: 2 }]]);
        assert.deepEqual(saved.jobs, documents.map(() => ({ status: "completed", failures: 0, lease_id: null })));
        assert.deepEqual(saved.events.map(event => event.type), ["knowledge.document.ready", "knowledge.document.ready"]);
        successor = startObservedEmbeddingWorker(input);
        await eventually(async () => successor!.requests().some(request => request.path.endsWith("/lease")), "Restarted worker did not poll durable work");
        assert.deepEqual(await successor.stop(), { code: 0, signal: null });
        assert.deepEqual(successor.result().liveThreads, []); assert.deepEqual(successor.result().helpers, []);
        assert.deepEqual(snapshot(), saved); assert.equal(modelInputs.length, 2);
        context.diagnostic(`idle=${idleTimeout}: two exact vectors/leases, ${expectedHelpers} helpers reaped, SIGTERM drain and restart without replay`);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) {
        testFailed = true;
        context.diagnostic(`${child?.diagnostic() ?? "Main did not start"}\n${worker?.diagnostic() ?? "Worker did not start"}\n${successor?.diagnostic() ?? "Successor did not start"}`);
        throw error;
      }
      finally {
        releaseSecond();
        try {
          await closeWorkerFixture(f, collection, model, () => worker?.stop(), () => successor?.stop(), () => child?.stop());
        } catch (error) {
          context.diagnostic(`Idle worker cleanup errors: ${error instanceof AggregateError ? error.errors.join("; ") : String(error)}`);
          if (!testFailed) throw error;
        }
      }
    });
  });

  for (const transport of ["isolated", "session"] as const) for (const fault of ["oversized-success", "unfinished-error", "slow-headers", "slow-success", "slow-error"] as const) it(`real Python embedding worker bounds model HTTP and recovers on a new lease (${fault}, ${transport})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(0);
      f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results);
      const collection = String(f.first.createKnowledgeCollection({ name: "Bounded model response", embeddingModel: f.project }, f.project).id);
      const document = String(f.first.ingestKnowledgeDocument(collection, { name: "Bounded source", content: "Synthetic source for a bounded model response." }, f.project).id);
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      let worker: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      const errors: unknown[] = [], heldResponses: http.ServerResponse[] = [];
      let modelCalls = 0, refusedConnectionClosed = false;
      const slow = fault.startsWith("slow-");
      const trickles: Array<ReturnType<typeof setInterval>> = [];
      const model = http.createServer((request, response) => {
        void (async () => {
          assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/embeddings");
          const parts: Buffer[] = []; for await (const chunk of request) parts.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { model: string; input: string[] };
          assert.equal(body.model, f.project); assert.equal(body.input.length, 1);
          modelCalls++; assert.ok(modelCalls <= 2, "The fixture must recover on the second model attempt");
          if (modelCalls === 1) {
            response.on("close", () => { refusedConnectionClosed = true; });
            if (fault === "oversized-success") {
              const prefix = JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] });
              const oversized = prefix + " ".repeat(8 * 1024 * 1024 + 1 - Buffer.byteLength(prefix));
              response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(oversized) });
              response.end(oversized);
            } else if (slow) {
              heldResponses.push(response);
              if (fault !== "slow-headers") {
                response.writeHead(fault === "slow-error" ? 500 : 200, { "content-type": "application/json" });
                response.write(fault === "slow-error" ? "e" : "{");
                const timer = setInterval(() => { if (!response.destroyed) response.write(" "); }, 20);
                trickles.push(timer); response.once("close", () => clearInterval(timer));
              }
            } else {
              response.writeHead(500, { "content-type": "text/plain", "content-length": 16 * 1024 });
              response.write("e".repeat(4096)); heldResponses.push(response);
              // Keep the error tail pending. A prefix-bounded client must close
              // this connection and recover without waiting for the rest.
            }
          } else {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ data: [{ index: 0, embedding: [0, 1] }] }));
          }
        })().catch(error => { errors.push(error); response.writeHead(500); response.end(); });
      });
      try {
        await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
        const address = model.address(); assert.ok(address && typeof address === "object");
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(`embedding-bounds-${randomUUID().slice(0, 8)}`, f.artifacts,
          { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" }));
        worker = startObservedEmbeddingWorker({ coordinator: `http://127.0.0.1:${child.port}`, artifacts: f.artifacts,
          nodeId: f.worker.id, token: f.worker.token, model: f.project, region: cellRegion, residencyDomain: cellResidencyDomain,
          dryRun: false, modelUrl: `http://127.0.0.1:${address.port}/v1`, embeddingTimeout: slow ? 0.75 : 900, embeddingTransport: transport });
        await eventually(async () => f.first.db.prepare("SELECT status FROM knowledge_documents WHERE id = ?").get(document)!.status === "ready",
          "Worker did not bound the rejected model response and recover through a new lease");
        assert.deepEqual(await worker.stop(), { code: 0, signal: null });
        const observed = worker.result();
        const leased = observed.requests.filter(request => request.path.endsWith("/lease") && request.status === 200);
        assert.equal(leased.length, 2); assert.equal(new Set(leased.map(request => request.leaseId)).size, 2);
        assert.ok(leased.every(request => request.documentId === document));
        const failed = observed.requests.filter(request => request.path.endsWith("/fail"));
        assert.equal(failed.length, 1); assert.equal(failed[0]!.status, 200);
        assert.equal(failed[0]!.path, `/api/v1/workers/knowledge/leases/${leased[0]!.leaseId}/fail`);
        const completed = observed.requests.filter(request => request.path.endsWith("/complete"));
        assert.equal(completed.length, 1); assert.equal(completed[0]!.status, 200);
        assert.equal(completed[0]!.path, `/api/v1/workers/knowledge/leases/${leased[1]!.leaseId}/complete`);
        assert.deepEqual(completed[0]!.chunkIds, leased[1]!.chunkIds);
        const job = f.first.db.prepare("SELECT status, failures, node_id, lease_id, lease_expires_at, last_error FROM knowledge_embedding_jobs WHERE document_id = ?").get(document);
        assert.deepEqual(job, { status: "completed", failures: 1, node_id: null, lease_id: null, lease_expires_at: null, last_error: null });
        assert.deepEqual(f.first.db.prepare("SELECT embedding_json, embedding_dimensions FROM knowledge_chunks WHERE document_id = ?").all(document),
          [{ embedding_json: "[0,1]", embedding_dimensions: 2 }]);
        const events = f.first.db.prepare("SELECT type, data_json FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ? ORDER BY id").all(`%${document}%`);
        assert.deepEqual(events.map(event => event.type), ["knowledge.embedding.retrying", "knowledge.document.ready"]);
        assert.match(JSON.parse(String(events[0]!.data_json)).error, fault === "oversized-success" ? /response exceeds 8388608 bytes/ : slow ? /deadline/ : /HTTP 500/);
        assert.equal(observed.activeRequests, 0); assert.deepEqual(observed.liveThreads, []); assert.equal(observed.events.length, 8);
        for (const lease of leased) {
          const execution = observed.events.filter(event => event.operation === "execute" && event.leaseId === lease.leaseId);
          const renewer = observed.events.filter(event => event.operation === "renew" && event.leaseId === lease.leaseId);
          assert.deepEqual(execution.map(event => event.event), ["call", "return"]);
          assert.deepEqual(renewer.map(event => event.event), ["call", "return"]);
          assert.ok(renewer[1]!.atNs <= execution[1]!.atNs);
        }
        if (transport === "isolated") {
          assert.equal(observed.transports.length, 2);
          assert.ok(observed.transports.every(item => item.pid > 0 && item.returncode !== null && item.stdinClosed && item.stdoutClosed));
          assert.equal(observed.transports[1]!.returncode, 0);
          if (slow) assert.notEqual(observed.transports[0]!.returncode, 0, "Expired transport must be killed and reaped");
          assert.deepEqual(observed.sessionRequests, []); assert.deepEqual(observed.sessionRetired, []);
        } else {
          assert.deepEqual(observed.transports, []);
          assert.equal(observed.sessionRequests.length, 2);
          const [failed, recovered] = observed.sessionRequests;
          assert.equal(recovered!.returncode, null); assert.equal(recovered!.stdinClosed, false); assert.equal(recovered!.stdoutClosed, false);
          if (slow) {
            assert.notEqual(failed!.pid, recovered!.pid); assert.notEqual(failed!.returncode, null); assert.notEqual(failed!.returncode, 0);
            assert.equal(failed!.stdinClosed, true); assert.equal(failed!.stdoutClosed, true);
          } else {
            assert.equal(failed!.pid, recovered!.pid, "A synchronized HTTP error can reuse its helper");
            assert.equal(failed!.returncode, null);
          }
          assert.equal(observed.sessionRetired.length, slow ? 2 : 1);
          assert.ok(observed.sessionRetired.every(item => item.pid > 0 && item.returncode !== null && item.stdinClosed && item.stdoutClosed));
          assert.equal(observed.sessionRetired.at(-1)!.pid, recovered!.pid);
          assert.equal(observed.sessionRetired.at(-1)!.returncode, 0, "Worker drain must close the final idle helper");
        }
        assert.equal(modelCalls, 2); assert.equal(refusedConnectionClosed, true); assert.deepEqual(errors, []);
        assert.equal(fs.existsSync(path.join(f.artifacts, "embedding-worker-credentials.json")), false);
        context.diagnostic(`${fault}/${transport}: model calls=2, failed lease HTTP 200, replacement completion HTTP 200, failures=1, only replacement vector saved, both renewers exited, all transport subprocesses reaped`);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) { context.diagnostic(`${child?.diagnostic() ?? "Main did not start"}\n${worker?.diagnostic() ?? "Worker did not start"}`); throw error; }
      finally {
        for (const timer of trickles) clearInterval(timer);
        for (const response of heldResponses) { if (!response.destroyed) response.end("e".repeat(12 * 1024)); }
        await closeWorkerFixture(f, collection, model, () => worker?.stop(), () => child?.stop());
      }
    });
  });

  for (const transport of ["isolated", "session"] as const) for (const outcome of ["renew-complete", "deadline"] as const) it(`real Python embedding worker drains active model HTTP on SIGTERM and resumes pending work (${outcome}, ${transport})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(0);
      f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results);
      const collection = String(f.first.createKnowledgeCollection({ name: "Worker drain", embeddingModel: f.project }, f.project).id);
      const firstSource = "Active source must drain through its original embedding lease.";
      const pendingSource = "Queued source must wait for the next worker process.";
      const document = String(f.first.ingestKnowledgeDocument(collection, { name: "Active source", content: firstSource }, f.project).id);
      let queuedDocument: string | undefined;
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      let worker: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      let successor: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      let releaseModel!: () => void, enteredModel!: () => void;
      const released = new Promise<void>(resolve => { releaseModel = resolve; });
      const entered = new Promise<void>(resolve => { enteredModel = resolve; });
      const modelErrors: unknown[] = [], inputs: string[] = [];
      let firstConnectionClosed = false;
      const model = http.createServer((request, response) => {
        void (async () => {
          assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/embeddings");
          const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; input: string[] };
          assert.equal(body.model, f.project); assert.equal(body.input.length, 1);
          assert.ok([firstSource, pendingSource].includes(body.input[0]!));
          inputs.push(body.input[0]!); assert.ok(inputs.length <= (outcome === "deadline" ? 3 : 2));
          if (inputs.length === 1) {
            assert.equal(body.input[0], firstSource);
            response.once("close", () => { firstConnectionClosed = true; });
            enteredModel(); await released;
          }
          if (!response.destroyed) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ data: [{ index: 0, embedding: body.input[0] === firstSource ? [1, 0] : [0, 1] }] }));
          }
        })().catch(error => { modelErrors.push(error); if (!response.destroyed) response.writeHead(500).end(); });
      });
      const job = (id: string) => f.first.db.prepare("SELECT status, node_id, lease_id, lease_expires_at, failures FROM knowledge_embedding_jobs WHERE document_id = ?").get(id)!;
      const vectors = (id: string) => f.first.db.prepare("SELECT embedding_json, embedding_dimensions, embedded_at FROM knowledge_chunks WHERE document_id = ?").all(id);
      const terminalEvents = (id: string) => f.first.db.prepare("SELECT id, type, data_json FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ? ORDER BY id").all(`%${id}%`);
      const assertClosed = (observed: EmbeddingWorkerObservation, failed: boolean) => {
        assert.equal(observed.exitCode, 0); assert.equal(observed.activeRequests, 0); assert.deepEqual(observed.liveThreads, []);
        const reaped = transport === "isolated" ? observed.transports : observed.sessionRetired;
        assert.ok(reaped.length > 0 && reaped.every(item => item.pid > 0 && item.returncode !== null && item.stdinClosed && item.stdoutClosed));
        assert.ok(reaped.every(item => failed ? item.returncode! < 0 : item.returncode === 0));
        if (transport === "session") {
          assert.deepEqual(observed.transports, []);
          assert.ok(observed.sessionRequests.every(item => failed ? item.returncode! < 0 && item.stdinClosed && item.stdoutClosed
            : item.returncode === null && !item.stdinClosed && !item.stdoutClosed));
        } else { assert.deepEqual(observed.sessionRequests, []); assert.deepEqual(observed.sessionRetired, []); }
        for (const lease of observed.requests.filter(request => request.path.endsWith("/lease") && request.status === 200)) {
          const execution = observed.events.filter(event => event.operation === "execute" && event.leaseId === lease.leaseId);
          const renewal = observed.events.filter(event => event.operation === "renew" && event.leaseId === lease.leaseId);
          assert.deepEqual(execution.map(event => event.event), ["call", "return"]);
          assert.deepEqual(renewal.map(event => event.event), ["call", "return"]);
          assert.ok(renewal[1]!.atNs <= execution[1]!.atNs);
        }
      };
      try {
        await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
        const address = model.address(); assert.ok(address && typeof address === "object");
        const environment = () => coordinatorProcessEnvironment(`embedding-drain-${randomUUID().slice(0, 8)}`, f.artifacts,
          { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" });
        child = await startCoordinatorProcess(environment());
        const input = () => ({ coordinator: `http://127.0.0.1:${child!.port}`, artifacts: f.artifacts,
          nodeId: f.worker.id, token: f.worker.token, model: f.project, region: cellRegion, residencyDomain: cellResidencyDomain,
          dryRun: false, modelUrl: `http://127.0.0.1:${address.port}/v1`, embeddingTransport: transport,
          embeddingTimeout: outcome === "deadline" ? 3 : 70 });
        worker = startObservedEmbeddingWorker(input());
        await within(Promise.race([entered, worker.closed.then(result => {
          throw new Error(`Worker exited before model HTTP: ${JSON.stringify(result)} ${worker!.diagnostic()}`);
        })]), 8_000, "Worker did not enter the held model HTTP request");
        const owned = job(document), leaseId = String(owned.lease_id);
        assert.equal(owned.status, "running"); assert.equal(owned.node_id, f.worker.id);
        queuedDocument = String(f.first.ingestKnowledgeDocument(collection, { name: "Queued source", content: pendingSource }, f.project).id);
        const queued = job(queuedDocument);
        assert.equal(queued.status, "pending"); assert.equal(queued.lease_id, null);
        assert.equal(worker.signal(), true);
        await eventually(async () => worker!.signals().length === 1, "SIGTERM did not reach the ordinary worker handler");
        const signal = worker.signals()[0]!; assert.equal(signal.number, 15);
        assert.equal(firstConnectionClosed, false, "Graceful stop must not kill the active HTTP call");
        assert.deepEqual(job(queuedDocument), queued, "Graceful stop must preserve unleased work");
        if (outcome === "renew-complete") {
          // Keep the real 45-second renewal interval. Stopping admission must
          // not stop the separate renewal event for the active lease.
          const deadline = performance.now() + 50_000;
          const renewPath = `/api/v1/workers/knowledge/leases/${leaseId}/renew`;
          while (performance.now() < deadline && !worker.requests().some(row => row.path === renewPath && row.status === 204)) await delay(50);
          const renewals = worker.requests().filter(row => row.path === renewPath);
          assert.equal(renewals.length, 1); assert.equal(renewals[0]!.status, 204);
          assert.ok(renewals[0]!.startedNs > signal.atNs, "Renewal must execute after SIGTERM");
          const renewed = job(document);
          assert.equal(renewed.lease_id, leaseId); assert.equal(renewed.node_id, f.worker.id);
          assert.ok(String(renewed.lease_expires_at) > String(owned.lease_expires_at));
          assert.equal(firstConnectionClosed, false);
          assert.deepEqual(job(queuedDocument), queued);
          releaseModel();
        }
        assert.deepEqual(await within(worker.closed, 8_000, "Worker did not finish its active lease and close after SIGTERM"), { code: 0, signal: null });
        const observed = worker.result(); assertClosed(observed, outcome === "deadline");
        assert.equal(observed.signals.length, 1);
        const leased = observed.requests.filter(row => row.path.endsWith("/lease") && row.status === 200);
        assert.equal(leased.length, 1); assert.equal(leased[0]!.leaseId, leaseId);
        assert.ok(observed.requests.filter(row => row.path.endsWith("/lease")).every(row => row.finishedNs < signal.atNs),
          "No new lease HTTP may be sent after SIGTERM was handled");
        const terminal = observed.requests.filter(row => row.path.endsWith("/complete") || row.path.endsWith("/fail"));
        assert.equal(terminal.length, 1); assert.equal(terminal[0]!.status, 200);
        assert.equal(terminal[0]!.path, `/api/v1/workers/knowledge/leases/${leaseId}/${outcome === "deadline" ? "fail" : "complete"}`);
        assert.ok(terminal[0]!.startedNs > signal.atNs);
        assert.equal(inputs.length, 1); assert.equal(firstConnectionClosed, true);
        assert.deepEqual(job(queuedDocument), queued, "The stopped worker must not fetch the queued document");
        const settled = job(document), settledVectors = vectors(document), settledEvents = terminalEvents(document);
        assert.equal(settled.status, outcome === "deadline" ? "pending" : "completed");
        assert.equal(settled.failures, outcome === "deadline" ? 1 : 0);
        assert.equal(settled.node_id, null); assert.equal(settled.lease_id, null); assert.equal(settled.lease_expires_at, null);
        assert.equal(settledVectors.length, 1);
        assert.equal(settledVectors[0]!.embedding_json, outcome === "deadline" ? null : "[1,0]");
        assert.deepEqual(settledEvents.map(event => event.type), [outcome === "deadline" ? "knowledge.embedding.retrying" : "knowledge.document.ready"]);
        if (outcome === "deadline") assert.match(JSON.parse(String(settledEvents[0]!.data_json)).error, /deadline/);
        releaseModel();
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
        child = await startCoordinatorProcess(environment());
        assert.deepEqual(job(document), settled); assert.deepEqual(vectors(document), settledVectors);
        assert.deepEqual(terminalEvents(document), settledEvents);
        successor = startObservedEmbeddingWorker(input());
        await eventually(async () => job(document).status === "completed" && job(queuedDocument!).status === "completed",
          "Restarted worker did not finish the remaining durable embedding work");
        assert.deepEqual(await successor.stop(), { code: 0, signal: null });
        const resumed = successor.result(); assertClosed(resumed, false);
        const resumedLeases = resumed.requests.filter(row => row.path.endsWith("/lease") && row.status === 200);
        assert.equal(resumedLeases.length, outcome === "deadline" ? 2 : 1);
        assert.ok(resumedLeases.every(row => row.leaseId !== leaseId));
        assert.deepEqual(resumedLeases.map(row => row.documentId).sort(), (outcome === "deadline" ? [document, queuedDocument] : [queuedDocument]).sort());
        assert.ok(resumed.requests.filter(row => row.path.endsWith("/complete")).every(row => row.status === 200));
        assert.equal(resumed.requests.filter(row => row.path.endsWith("/fail")).length, 0);
        assert.equal(inputs.filter(value => value === firstSource).length, outcome === "deadline" ? 2 : 1);
        assert.equal(inputs.filter(value => value === pendingSource).length, 1);
        assert.equal(vectors(document)[0]!.embedding_json, "[1,0]"); assert.equal(vectors(queuedDocument)[0]!.embedding_json, "[0,1]");
        assert.equal(job(document).failures, outcome === "deadline" ? 1 : 0);
        assert.deepEqual(terminalEvents(queuedDocument).map(event => event.type), ["knowledge.document.ready"]);
        if (outcome === "renew-complete") {
          assert.deepEqual(vectors(document), settledVectors, "Restart must not rewrite the drained source vector or timestamp");
          assert.deepEqual(terminalEvents(document), settledEvents, "Restart must not duplicate the drained ready event");
        } else assert.deepEqual(terminalEvents(document).map(event => event.type), ["knowledge.embedding.retrying", "knowledge.document.ready"]);
        assert.deepEqual(modelErrors, []);
        assert.equal(fs.existsSync(path.join(f.artifacts, "embedding-worker-credentials.json")), false);
        context.diagnostic(`${outcome}/${transport}: SIGTERM stopped admission; active terminal HTTP 200 after signal; ${outcome === "renew-complete" ? "real renewal HTTP 204 during drain" : "deadline killed and reaped helper"}; restart preserved settled data and completed only pending leases; all helper pipes/renewers closed`);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) { context.diagnostic(`${child?.diagnostic() ?? "Main did not start"}\n${worker?.diagnostic() ?? "Worker did not start"}\n${successor?.diagnostic() ?? "Successor did not start"}`); throw error; }
      finally {
        await closeWorkerFixture(f, collection, model, releaseModel, () => worker?.stop(), () => successor?.stop(), () => child?.stop());
      }
    });
  });

  for (const transport of ["isolated", "session"] as const) for (const phase of ["headers", "body"] as const) it(`real Python embedding helper exits when its worker is killed during model HTTP (${phase}, ${transport})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(0);
      f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results);
      const collection = String(f.first.createKnowledgeCollection({ name: "Parent exit", embeddingModel: f.project }, f.project).id);
      const document = String(f.first.ingestKnowledgeDocument(collection, { name: "Interrupted source", content: "Synthetic source owned by an abruptly stopped worker." }, f.project).id);
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      let worker: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      let successor: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      let firstResponse: http.ServerResponse | undefined, enteredModel!: () => void;
      const entered = new Promise<void>(resolve => { enteredModel = resolve; });
      const modelErrors: unknown[] = [];
      let calls = 0, disconnected = false;
      const model = http.createServer((request, response) => {
        void (async () => {
          assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/embeddings");
          const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; input: string[] };
          assert.equal(body.model, f.project); assert.equal(body.input.length, 1);
          calls++; assert.ok(calls <= 2);
          if (calls === 1) {
            firstResponse = response;
            response.once("close", () => { disconnected = true; });
            if (phase === "body") response.writeHead(200, { "content-type": "application/json" }).write('{"data":[');
            enteredModel();
          } else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ index: 0, embedding: [0, 1] }] }));
        })().catch(error => { modelErrors.push(error); if (!response.destroyed) response.writeHead(500).end(); });
      });
      const job = () => f.first.db.prepare("SELECT status, node_id, lease_id, lease_expires_at, failures FROM knowledge_embedding_jobs WHERE document_id = ?").get(document)!;
      const events = () => f.first.db.prepare("SELECT type FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ? ORDER BY id").all(`%${document}%`);
      try {
        await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
        const address = model.address(); assert.ok(address && typeof address === "object");
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(`embedding-parent-${randomUUID().slice(0, 8)}`, f.artifacts,
          { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" }));
        const input = { coordinator: `http://127.0.0.1:${child.port}`, artifacts: f.artifacts,
          nodeId: f.worker.id, token: f.worker.token, model: f.project, region: cellRegion, residencyDomain: cellResidencyDomain,
          dryRun: false, modelUrl: `http://127.0.0.1:${address.port}/v1`, embeddingTransport: transport, embeddingTimeout: 30 };
        worker = startObservedEmbeddingWorker(input);
        await within(Promise.race([entered, worker.closed.then(result => {
          throw new Error(`Worker exited before model HTTP: ${JSON.stringify(result)} ${worker!.diagnostic()}`);
        })]), 8_000, "Worker did not start model HTTP");
        await eventually(async () => worker!.helpers().length === 1, "Helper PID was not observed");
        const owned = job(); assert.equal(owned.status, "running"); assert.equal(owned.node_id, f.worker.id);
        const killedAt = performance.now(); assert.equal(worker.kill(), true);
        assert.deepEqual(await within(worker.closed, 3_000, "SIGKILL did not terminate the parent worker"), { code: null, signal: "SIGKILL" });
        await eventually(async () => disconnected, "Helper kept model HTTP alive after its worker exited");
        const disconnectMs = performance.now() - killedAt;
        const helperPid = worker.helpers()[0]!.pid;
        const stillExecuting = () => {
          try {
            const state = execFileSync("ps", ["-o", "stat=", "-p", String(helperPid)], { encoding: "utf8", timeout: 1_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
            // An orphan's exit status belongs to the adopting init/subreaper.
            // Z has exited and owns no sockets, but may await that external reap.
            return state !== "" && !state.startsWith("Z");
          } catch (error) {
            if ((error as { status?: number }).status === 1) return false;
            throw error;
          }
        };
        await eventually(async () => !stillExecuting(), "Disconnected helper kept executing without its owner");
        assert.ok(disconnectMs < 5_000, "Parent-exit cleanup must precede the 30-second embedding deadline");
        assert.equal(calls, 1); assert.deepEqual(modelErrors, []);
        assert.deepEqual(job(), owned, "Killed worker must not manufacture a terminal result or clear its durable lease");
        assert.deepEqual(events(), []);
        assert.equal(worker.requests().filter(row => row.path.endsWith("/complete") || row.path.endsWith("/fail")).length, 0);
        assert.equal(f.first.db.prepare("SELECT embedding_json FROM knowledge_chunks WHERE document_id = ?").get(document)!.embedding_json, null);
        // Expire only this interrupted lease. The real maintenance path, not a
        // fabricated /fail, makes its durable work available for a new owner.
        f.first.db.prepare("UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE document_id = ?").run(new Date(Date.now() - 1000).toISOString(), document);
        f.first.maintenanceTick(); assert.equal(job().status, "pending");
        assert.equal(job().failures, 1);
        successor = startObservedEmbeddingWorker({ ...input, nodeId: f.other.id, token: f.other.token });
        await eventually(async () => job().status === "completed", "New worker did not recover the interrupted durable embedding job");
        assert.deepEqual(await successor.stop(), { code: 0, signal: null });
        const observed = successor.result();
        const leases = observed.requests.filter(row => row.path.endsWith("/lease") && row.status === 200);
        assert.equal(leases.length, 1); assert.equal(leases[0]!.documentId, document); assert.notEqual(leases[0]!.leaseId, owned.lease_id);
        assert.equal(calls, 2); assert.equal(observed.activeRequests, 0); assert.deepEqual(observed.liveThreads, []);
        const reaped = transport === "isolated" ? observed.transports : observed.sessionRetired;
        assert.equal(reaped.length, 1); assert.equal(reaped[0]!.returncode, 0);
        assert.equal(reaped[0]!.stdinClosed, true); assert.equal(reaped[0]!.stdoutClosed, true);
        assert.equal(f.first.db.prepare("SELECT embedding_json FROM knowledge_chunks WHERE document_id = ?").get(document)!.embedding_json, "[0,1]");
        assert.equal(events().filter(row => row.type === "knowledge.document.ready").length, 1);
        context.diagnostic(`${phase}/${transport}: worker SIGKILL; model HTTP closed after ${disconnectMs.toFixed(1)} ms; no stale terminal POST; lease recovered through maintenance; exactly one replacement vector and ready event`);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) { context.diagnostic(`${child?.diagnostic() ?? "Main did not start"}\n${worker?.diagnostic() ?? "Worker did not start"}\n${successor?.diagnostic() ?? "Successor did not start"}`); throw error; }
      finally {
        // During the baseline failure the parent is already dead and cannot
        // reap its helper. Only the observed helper with the still-open owned
        // model request can need this test cleanup signal.
        if (!disconnected) for (const helper of worker?.helpers() ?? []) {
          try { process.kill(helper.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
        await closeWorkerFixture(f, collection, model, () => firstResponse?.destroy(),
          () => worker?.stop(), () => successor?.stop(), () => child?.stop());
      }
    });
  });

  for (const transport of ["isolated", "session", "session-idle"] as const) it(`real Python embedding worker suppresses obsolete replies after renewal rejects ownership during model HTTP (${transport})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(0);
      f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results);
      const collection = String(f.first.createKnowledgeCollection({ name: "Cancelled worker", embeddingModel: f.project }, f.project).id);
      const document = String(f.first.ingestKnowledgeDocument(collection, { name: "Delayed source", content: "Hold this local inference until renewal rejects the obsolete lease." }, f.project).id);
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      let worker: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      let releaseModel!: () => void, enteredModel!: () => void;
      const released = new Promise<void>(resolve => { releaseModel = resolve; });
      const entered = new Promise<void>(resolve => { enteredModel = resolve; });
      const modelErrors: unknown[] = [];
      let modelCalls = 0, modelConnectionClosed = false;
      const model = http.createServer((request, response) => {
        void (async () => {
          assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/embeddings");
          const parts: Buffer[] = []; for await (const chunk of request) parts.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { model: string; input: string[] };
          assert.equal(body.model, f.project); assert.equal(body.input.length, 1); modelCalls++;
          response.once("close", () => { modelConnectionClosed = true; });
          enteredModel(); await released;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }));
        })().catch(error => { modelErrors.push(error); response.writeHead(500); response.end(); });
      });
      try {
        await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
        const address = model.address(); assert.ok(address && typeof address === "object");
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(`embedding-cancel-${randomUUID().slice(0, 8)}`, f.artifacts,
          { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" }));
        worker = startObservedEmbeddingWorker({ coordinator: `http://127.0.0.1:${child.port}`, artifacts: f.artifacts,
          nodeId: f.worker.id, token: f.worker.token, model: f.project, region: cellRegion, residencyDomain: cellResidencyDomain,
          dryRun: false, modelUrl: `http://127.0.0.1:${address.port}/v1`, embeddingTransport: transport === "isolated" ? "isolated" : "session",
          embeddingIdleTimeout: transport === "session-idle" ? .15 : 0 });
        await within(Promise.race([entered, worker.closed.then(result => {
          throw new Error(`Worker exited before model HTTP: ${JSON.stringify(result)} ${worker!.diagnostic()}`);
        })]), 8_000, "Real worker did not enter the local model HTTP request");
        const job = () => f.first.db.prepare("SELECT status, node_id, lease_id, lease_expires_at, failures FROM knowledge_embedding_jobs WHERE document_id = ?").get(document)!;
        const owned = job(); assert.equal(owned.status, "running"); assert.equal(owned.node_id, f.worker.id);
        const oldLease = String(owned.lease_id);
        f.first.db.prepare("UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE document_id = ?").run(new Date(Date.now() - 1000).toISOString(), document);
        f.first.maintenanceTick(); assert.equal(job().status, "pending");
        f.first.heartbeatNode(f.other.id, {});
        const replacement = f.first.leaseKnowledgeEmbedding(f.other.id); assert.ok(replacement);
        assert.equal(replacement.document.id, document); assert.notEqual(replacement.leaseId, oldLease);
        const reassigned = job(); assert.equal(reassigned.node_id, f.other.id);
        assert.equal(reassigned.failures, Number(owned.failures) + 1, "Maintenance records the one deliberate lease expiry");
        // Exercise the unchanged production 45-second renewal interval. The
        // external model response remains blocked until the real HTTP 404.
        const deadline = performance.now() + 50_000;
        const renewPath = `/api/v1/workers/knowledge/leases/${oldLease}/renew`;
        while (performance.now() < deadline && !worker.requests().some(request => request.path === renewPath && request.status === 404)) await delay(50);
        assert.ok(worker.requests().some(request => request.path === renewPath && request.status === 404), "The real renewal thread must observe the lost lease before inference resumes");
        await eventually(async () => worker!.events().some(event => event.operation === "renew" && event.event === "return" && event.leaseId === oldLease),
          "Definitive rejection must stop the renewal thread before the model returns");
        await eventually(async () => worker!.events().some(event => event.operation === "execute" && event.event === "return" && event.leaseId === oldLease),
          "Worker did not cancel its HTTP helper while the model response was still held");
        await eventually(async () => modelConnectionClosed, "Cancellation must close the model HTTP connection before releasing its response");
        assert.deepEqual(await worker.stop(), { code: 0, signal: null });
        const observed = worker.result();
        const obsolete = observed.requests.filter(request => request.path.endsWith("/complete") || request.path.endsWith("/fail"));
        context.diagnostic(`Renewal HTTP 404; obsolete terminal HTTP attempts=${obsolete.map(request => `${request.path.endsWith("/complete") ? "complete" : "fail"}:${request.status}`).join(",") || "none"}; model calls=${modelCalls}`);
        assert.equal(obsolete.length, 0, "A definitively lost embedding lease must not submit a stale completion or failure");
        assert.deepEqual(job(), reassigned, "Old worker must preserve the replacement owner and deadline");
        assert.equal(observed.activeRequests, 0); assert.deepEqual(observed.liveThreads, []);
        const terminated = transport === "isolated" ? observed.transports : observed.sessionRetired;
        assert.equal(terminated.length, 1);
        assert.ok(terminated[0]!.pid > 0); assert.notEqual(terminated[0]!.returncode, null);
        assert.notEqual(terminated[0]!.returncode, 0);
        assert.equal(terminated[0]!.stdinClosed, true); assert.equal(terminated[0]!.stdoutClosed, true);
        if (transport !== "isolated") {
          assert.deepEqual(observed.transports, []);
          assert.deepEqual(observed.sessionRequests, terminated, "Cancelled session is retired before returning to its lease");
        } else {
          assert.deepEqual(observed.sessionRequests, []); assert.deepEqual(observed.sessionRetired, []);
        }
        assert.equal(observed.events.length, 4);
        const renewer = observed.events.filter(event => event.operation === "renew");
        assert.deepEqual(renewer.map(event => event.event), ["call", "return"]);
        const execution = observed.events.filter(event => event.operation === "execute");
        assert.deepEqual(execution.map(event => event.event), ["call", "return"]);
        assert.ok(renewer[1]!.atNs <= execution[1]!.atNs);
        assert.equal(modelCalls, 1); assert.deepEqual(modelErrors, []);
        f.first.completeKnowledgeEmbedding(f.other.id, replacement.leaseId, replacement.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [0, 1] })));
        const saved = f.first.db.prepare("SELECT embedding_json FROM knowledge_chunks WHERE document_id = ?").all(document);
        assert.deepEqual(saved, [{ embedding_json: "[0,1]" }]); assert.equal(job().status, "completed"); assert.equal(job().failures, reassigned.failures);
        const events = f.first.db.prepare("SELECT type FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ?").all(`%${document}%`);
        assert.deepEqual(events, [{ type: "knowledge.document.ready" }]);
        assert.equal(fs.existsSync(path.join(f.artifacts, "embedding-worker-credentials.json")), false);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) { context.diagnostic(`${child?.diagnostic() ?? "Main did not start"}\n${worker?.diagnostic() ?? "Worker did not start"}`); throw error; }
      finally {
        await closeWorkerFixture(f, collection, model, releaseModel, () => worker?.stop(), () => child?.stop());
      }
    });
  });

  for (const mode of ["dry-run", "isolated", "session", "session-idle"] as const) for (const fault of ["disconnect", "withhold"] as const) it(`real Python embedding worker releases its slot and renewer after lost COMMIT acknowledgement (${fault}, ${mode})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(0);
      // Finish the fixture's seed document before starting the observed worker.
      f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results);
      const collection = String(f.first.createKnowledgeCollection({ name: "Worker recovery", embeddingModel: f.project,
        chunkSize: 400, chunkOverlap: 0 }, f.project).id);
      const document = String(f.first.ingestKnowledgeDocument(collection, { name: "Partial source", content: "x".repeat(400 * 33) }, f.project).id);
      const instance = `embedding-worker-${randomUUID().slice(0, 8)}`;
      const proxy = await interceptEmbeddingCommit(systemUrl, `agat-${instance}-system`);
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      let worker: ReturnType<typeof startObservedEmbeddingWorker> | undefined;
      const modelInputs: string[][] = [], modelErrors: unknown[] = [];
      const model = http.createServer((request, response) => {
        void (async () => {
          assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/embeddings");
          const parts: Buffer[] = []; for await (const chunk of request) parts.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { model: string; input: string[] };
          assert.equal(body.model, f.project); assert.ok(body.input.length >= 1 && body.input.length <= 32);
          modelInputs.push(body.input); assert.ok(modelInputs.length <= 3, "Transport must not replay a committed batch");
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: body.input.map((text, index) => ({ index,
            embedding: Array.from(createHash("sha256").update(text).digest(), byte => (byte - 127.5) / 127.5) })) }));
        })().catch(error => { modelErrors.push(error); response.writeHead(500); response.end(); });
      });
      const chunks = () => f.first.db.prepare("SELECT id, ordinal, content, embedding_model, embedding_json, embedding_dimensions, embedded_at FROM knowledge_chunks WHERE document_id = ? ORDER BY ordinal").all(document);
      const events = () => f.first.db.prepare("SELECT id, type, data_json FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.batch.completed', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ? ORDER BY id").all(`%${collection}%`);
      try {
        await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
        const address = model.address(); assert.ok(address && typeof address === "object");
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts, {
          AGAT_POSTGRES_URL: proxy.route(systemUrl), AGAT_POSTGRES_TENANT_URL: proxy.route(tenantUrl), AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync",
          ...(fault === "withhold" ? { AGAT_POSTGRES_CONNECT_TIMEOUT_MS: "500", AGAT_POSTGRES_STATEMENT_TIMEOUT_MS: "1000" } : {}) }));
        worker = startObservedEmbeddingWorker({ coordinator: `http://127.0.0.1:${child.port}`, artifacts: f.artifacts,
          nodeId: f.worker.id, token: f.worker.token, model: f.project, region: cellRegion, residencyDomain: cellResidencyDomain,
          dryRun: mode === "dry-run", embeddingTransport: mode.startsWith("session") ? "session" : "isolated",
          embeddingIdleTimeout: mode === "session-idle" ? .15 : 0,
          modelUrl: `http://127.0.0.1:${address.port}/v1` });
        await within(Promise.race([proxy.committed, worker.closed.then(result => {
          throw new Error(`Python worker exited before its COMMIT fault: ${JSON.stringify(result)} ${worker!.diagnostic()}`);
        })]), 8_000, "Actual Python worker did not reach the embedding COMMIT");
        const committed = chunks(), committedEvents = events();
        assert.equal(committed.length, 33); assert.equal(committed.filter(chunk => chunk.embedding_json !== null).length, 32);
        assert.equal(committedEvents.length, 1); assert.equal(committedEvents[0]!.type, "knowledge.embedding.batch.completed");
        const following = String(f.first.ingestKnowledgeDocument(collection, { name: "Following source", content: "Another document must use the released worker slot." }, f.project).id);
        if (mode === "session-idle") await eventually(async () => worker!.retired().length === 1,
          "Idle helper was not reaped while COMMIT acknowledgement was held");
        if (fault === "disconnect") proxy.disconnect();
        await eventually(async () => {
          const rows = f.first.db.prepare("SELECT id, status FROM knowledge_documents WHERE collection_id = ?").all(collection);
          return rows.length === 2 && rows.every(row => row.status === "ready");
        }, "The real worker did not recover its slot and index the remaining/following document");
        assert.deepEqual(await worker.stop(), { code: 0, signal: null });
        const observed = worker.result();
        assert.equal(observed.exitCode, 0); assert.equal(observed.activeRequests, 0); assert.deepEqual(observed.liveThreads, []);
        const leased = observed.requests.filter(request => request.path.endsWith("/lease") && request.status === 200);
        assert.equal(leased.length, 3); assert.deepEqual(leased.map(request => request.documentId), [document, document, following]);
        const leaseIds = leased.map(request => request.leaseId!); assert.equal(new Set(leaseIds).size, 3);
        assert.deepEqual(leased[0]!.chunkIds, committed.slice(0, 32).map(chunk => chunk.id));
        assert.deepEqual(leased[1]!.chunkIds, [committed[32]!.id]); assert.equal(leased[2]!.chunkIds!.length, 1);
        const completions = observed.requests.filter(request => request.path.endsWith("/complete"));
        assert.equal(completions.length, 3, "A lost response must not replay the completed embedding batch");
        assert.deepEqual(completions.map(request => request.status), [503, 200, 200]);
        completions.forEach((request, index) => {
          assert.equal(request.path, `/api/v1/workers/knowledge/leases/${leaseIds[index]}/complete`);
          assert.deepEqual(request.chunkIds, leased[index]!.chunkIds);
        });
        const failures = observed.requests.filter(request => request.path.endsWith("/fail"));
        assert.equal(failures.length, 1); assert.equal(failures[0]!.status, 400);
        assert.equal(failures[0]!.path, `/api/v1/workers/knowledge/leases/${leaseIds[0]}/fail`);
        assert.equal(observed.events.length, 12, "Each of the three batches must start and finish exactly one execution and one renewer");
        for (const [index, leaseId] of leaseIds.entries()) {
          const execution = observed.events.filter(event => event.operation === "execute" && event.leaseId === leaseId);
          const renewer = observed.events.filter(event => event.operation === "renew" && event.leaseId === leaseId);
          assert.deepEqual(execution.map(event => event.event), ["call", "return"]);
          assert.deepEqual(renewer.map(event => event.event), ["call", "return"]);
          assert.ok(execution[0]!.atNs <= renewer[0]!.atNs && renewer[1]!.atNs <= execution[1]!.atNs);
          if (index + 1 < leased.length) assert.ok(execution[1]!.atNs <= leased[index + 1]!.startedNs, "Single worker slot must finish before polling another lease");
        }
        const final = chunks(); assert.deepEqual(final.slice(0, 32), committed.slice(0, 32));
        const allChunks = f.first.db.prepare("SELECT id, content, embedding_model, embedding_json, embedding_dimensions FROM knowledge_chunks WHERE collection_id = ?").all(collection);
        assert.equal(allChunks.length, 34);
        for (const chunk of allChunks) {
          const expected = Array.from(createHash("sha256").update(String(chunk.content)).digest(), byte => (byte - 127.5) / 127.5);
          assert.deepEqual(JSON.parse(String(chunk.embedding_json)), expected); assert.equal(chunk.embedding_dimensions, 32);
          assert.equal(chunk.embedding_model, f.project);
        }
        assert.deepEqual(modelErrors, []);
        if (mode === "dry-run") {
          assert.deepEqual(modelInputs, []); assert.deepEqual(observed.transports, []);
          assert.deepEqual(observed.sessionRequests, []); assert.deepEqual(observed.sessionRetired, []);
        } else {
          const byId = new Map(allChunks.map(chunk => [chunk.id, String(chunk.content)]));
          assert.deepEqual(modelInputs, leased.map(lease => lease.chunkIds!.map(id => byId.get(id))),
            "Only each newly leased batch may reach model HTTP, including after uncertain COMMIT");
          assert.deepEqual(modelInputs.map(inputs => inputs.length), [32, 1, 1]);
          if (mode === "isolated") {
            assert.equal(observed.transports.length, 3);
            assert.ok(observed.transports.every(item => item.returncode === 0 && item.stdinClosed && item.stdoutClosed));
            assert.deepEqual(observed.sessionRequests, []); assert.deepEqual(observed.sessionRetired, []);
          } else {
            assert.deepEqual(observed.transports, []);
            assert.equal(observed.sessionRequests.length, 3);
            const used = new Set(observed.sessionRequests.map(item => item.pid));
            if (mode === "session") assert.equal(used.size, 1, "Healthy helper survives the completion failure");
            else assert.ok(used.size >= 2 && used.size <= 3, "Idle helper must retire during the completion recovery gap");
            assert.ok(observed.sessionRequests.every(item => item.returncode === null && !item.stdinClosed && !item.stdoutClosed));
            assert.equal(observed.sessionRetired.length, used.size);
            assert.deepEqual(new Set(observed.sessionRetired.map(item => item.pid)), used);
            assert.ok(observed.sessionRetired.every(item => item.returncode === 0 && item.stdinClosed && item.stdoutClosed));
          }
        }
        const jobs = f.first.db.prepare("SELECT status, node_id, lease_id, lease_expires_at, failures, last_error FROM knowledge_embedding_jobs WHERE collection_id = ?").all(collection);
        assert.equal(jobs.length, 2); jobs.forEach(job => assert.deepEqual(job, {
          status: "completed", node_id: null, lease_id: null, lease_expires_at: null, failures: 0, last_error: null,
        }));
        const finalEvents = events(); assert.equal(finalEvents.length, 3); assert.deepEqual(finalEvents[0], committedEvents[0]);
        assert.deepEqual(finalEvents.map(event => event.type), ["knowledge.embedding.batch.completed", "knowledge.document.ready", "knowledge.document.ready"]);
        assert.deepEqual(finalEvents.map(event => JSON.parse(String(event.data_json)).documentId), [document, document, following]);
        assert.equal(fs.existsSync(path.join(f.artifacts, "embedding-worker-credentials.json")), false);
        assert.deepEqual(proxy.errors, []);
        context.diagnostic(`Python ${observed.python}/${fault}/${mode}: completion HTTP ${completions.map(request => request.status).join("/")}, 34 exact vectors, 3 events, 3 renewers exited, no live worker threads`);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) { context.diagnostic(`${child?.diagnostic() ?? "Main did not start"}\n${worker?.diagnostic() ?? "Worker did not start"}`); throw error; }
      finally {
        await closeWorkerFixture(f, collection, model, () => proxy.close(), () => worker?.stop(), () => child?.stop());
      }
    });
  });

  for (const { batch, fault } of [
    { batch: "terminal", fault: "disconnect" }, { batch: "partial", fault: "disconnect" }, { batch: "terminal", fault: "withhold" },
  ] as const) it(`preserves a committed embedding batch after lost COMMIT acknowledgement and restart (${batch}, ${fault})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(0, batch === "partial" ? { content: "x".repeat(400 * 33), chunkSize: 400, chunkOverlap: 0 } : {});
      const instance = `embedding-commit-${randomUUID().slice(0, 8)}`;
      const proxy = await interceptEmbeddingCommit(systemUrl, `agat-${instance}-system`);
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      const results = f.lease.chunks.map((chunk, index) => ({ chunkId: chunk.id, embedding: [1, (index + 1) / f.lease.chunks.length] }));
      const snapshot = () => ({
        job: f.first.db.prepare("SELECT status, node_id, lease_id, lease_expires_at, failures, last_error, updated_at FROM knowledge_embedding_jobs WHERE id = ?").get(f.jobId)!,
        document: f.first.db.prepare("SELECT status, chunk_count, embedded_count, error, updated_at FROM knowledge_documents WHERE id = ?").get(f.document)!,
        chunks: f.first.db.prepare("SELECT id, ordinal, embedding_model, embedding_json, embedding_dimensions, embedded_at FROM knowledge_chunks WHERE document_id = ? ORDER BY ordinal").all(f.document),
        events: f.first.db.prepare("SELECT id, type, data_json FROM events WHERE type IN ('knowledge.document.ready', 'knowledge.embedding.batch.completed', 'knowledge.embedding.retrying', 'knowledge.embedding.failed') AND data_json LIKE ? ORDER BY id").all(`%${f.document}%`),
      });
      const post = (action: "complete" | "fail" | "renew" | "lease", leaseId = f.lease.leaseId, embeddings = results, token = f.worker.token) => {
        const route = action === "lease" ? "lease" : `leases/${leaseId}/${action}`;
        const pending = fetch(`http://127.0.0.1:${child!.port}/api/v1/workers/knowledge/${route}`, {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(action === "complete" ? { embeddings } : action === "fail" ? { error: "Worker could not confirm completion" } : {}),
          signal: AbortSignal.timeout(10_000),
        }).then(async response => ({ status: response.status, body: await response.text() }));
        f.pending.push(pending); void pending.catch(() => {}); return pending;
      };
      const rejectOldLease = async () => {
        const previous = snapshot();
        for (const action of ["complete", "fail", "renew"] as const) {
          const rejected = await post(action); assert.equal(rejected.status, action === "renew" ? 404 : 400, rejected.body);
          assert.match(JSON.parse(rejected.body).error, /[Аа]ренда не найдена/);
          assert.deepEqual(snapshot(), previous, `Obsolete ${action} must not change committed state or the replacement lease`);
        }
      };
      const waitForMaintenance = async () => {
        const timestamp = Date.now();
        await eventually(async () => {
          const row = await f.writer.query("SELECT last_seen FROM coordinator_replicas WHERE instance_id = $1", [instance]);
          return Date.parse(String(row.rows[0]?.last_seen)) >= timestamp;
        }, "Main did not resume maintenance after the lost acknowledgement");
        const health = await fetch(`http://127.0.0.1:${child!.port}/api/v1/health`, { signal: AbortSignal.timeout(2_000) });
        assert.equal(health.status, 200); await health.text();
      };
      try {
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts, {
          AGAT_POSTGRES_URL: proxy.route(systemUrl), AGAT_POSTGRES_TENANT_URL: proxy.route(tenantUrl), AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync",
          ...(fault === "withhold" ? { AGAT_POSTGRES_CONNECT_TIMEOUT_MS: "500", AGAT_POSTGRES_STATEMENT_TIMEOUT_MS: "1000" } : {}) }));
        const started = performance.now();
        const active = post("complete");
        await within(Promise.race([proxy.committed, active.then(result => {
          throw new Error(`Embedding returned HTTP ${result.status} before the COMMIT fault was established`);
        })]), 5_000, "Embedding fault did not observe a real successful COMMIT");
        const committed = snapshot();
        assert.equal(results.length, batch === "partial" ? 32 : 1);
        assert.equal(committed.job.status, batch === "partial" ? "pending" : "completed");
        assert.equal(committed.job.node_id, null); assert.equal(committed.job.lease_id, null); assert.equal(committed.job.lease_expires_at, null);
        assert.equal(committed.job.failures, 0); assert.equal(committed.job.last_error, null);
        assert.equal(committed.document.status, batch === "partial" ? "pending" : "ready");
        assert.equal(committed.document.chunk_count, batch === "partial" ? 33 : 1);
        assert.equal(committed.document.embedded_count, results.length); assert.equal(committed.document.error, null);
        assert.equal(committed.chunks.length, batch === "partial" ? 33 : 1);
        for (const [index, chunk] of committed.chunks.entries()) {
          if (index < results.length) {
            assert.equal(chunk.id, results[index]!.chunkId); assert.equal(chunk.embedding_model, f.project);
            assert.deepEqual(JSON.parse(String(chunk.embedding_json)), results[index]!.embedding);
            assert.equal(chunk.embedding_dimensions, 2); assert.ok(Number.isFinite(Date.parse(String(chunk.embedded_at))));
          } else { assert.equal(chunk.embedding_json, null); assert.equal(chunk.embedding_dimensions, null); assert.equal(chunk.embedded_at, null); }
        }
        assert.equal(committed.events.length, 1);
        assert.equal(committed.events[0]!.type, batch === "partial" ? "knowledge.embedding.batch.completed" : "knowledge.document.ready");
        assert.deepEqual(JSON.parse(String(committed.events[0]!.data_json)), {
          projectId: f.project, collectionId: f.collection, documentId: f.document,
          embeddedChunks: results.length, remainingChunks: batch === "partial" ? 1 : 0, dimensions: 2,
        });
        context.diagnostic(`Independent connection observed ${results.length} committed vectors and one ${committed.events[0]!.type} before losing its acknowledgement`);
        if (fault === "disconnect") proxy.disconnect();
        const rejected = await within(active, 2_500, "Embedding did not report the uncertain COMMIT within the configured bound");
        assert.equal(rejected.status, 503, rejected.body); assert.match(JSON.parse(rejected.body).error, /COMMIT неизвестен/);
        context.diagnostic(`${fault} returned HTTP 503 after ${Math.round(performance.now() - started)} ms; query timeout=${fault === "withhold" ? 1000 : 30000} ms`);
        // pg's query_timeout handles a withheld reply before the bridge timeout;
        // the broken pooled connection is replaced and the main remains usable.
        await rejectOldLease(); await waitForMaintenance();
        assert.deepEqual(snapshot(), committed, "Connection replacement and maintenance must not replay or undo the batch");
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts, { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" }));
        await waitForMaintenance(); await rejectOldLease();
        assert.deepEqual(snapshot(), committed, "Restart must preserve the exact index, event IDs and job without replay");
        const next = await post("lease", undefined, undefined, f.other.token);
        if (batch === "terminal") {
          assert.equal(next.status, 204); assert.equal(next.body, "");
          assert.deepEqual(snapshot(), committed, "Completed document must not be offered again");
        } else {
          assert.equal(next.status, 200, next.body);
          const lease = JSON.parse(next.body) as NonNullable<ReturnType<typeof f.first.leaseKnowledgeEmbedding>>;
          assert.equal(lease.document.id, f.document); assert.notEqual(lease.leaseId, f.lease.leaseId);
          assert.deepEqual(lease.chunks.map(chunk => chunk.id), [committed.chunks[32]!.id]);
          assert.equal(f.job().node_id, f.other.id); assert.equal(f.job().lease_id, lease.leaseId);
          const resumed = snapshot();
          assert.equal(resumed.document.status, "indexing");
          assert.equal(resumed.document.embedded_count, 32);
          assert.deepEqual(resumed.chunks, committed.chunks);
          await rejectOldLease();
          assert.deepEqual(snapshot(), resumed, "An obsolete lease cannot change the active batch");
          const remaining = lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [0, 1] }));
          const completed = await post("complete", lease.leaseId, remaining, f.other.token);
          assert.equal(completed.status, 200, completed.body); assert.deepEqual(JSON.parse(completed.body), { completed: true, remainingChunks: 0 });
          const final = snapshot();
          assert.equal(final.job.status, "completed"); assert.equal(final.job.failures, 0);
          assert.equal(final.document.status, "ready"); assert.equal(final.document.embedded_count, 33);
          assert.deepEqual(final.chunks.slice(0, 32), committed.chunks.slice(0, 32), "Recovery must leave the first 32 vectors and timestamps untouched");
          assert.equal(final.chunks[32]!.embedding_json, "[0,1]"); assert.equal(final.chunks[32]!.embedding_dimensions, 2);
          assert.equal(final.events.length, 2); assert.deepEqual(final.events[0], committed.events[0]);
          assert.equal(final.events[1]!.type, "knowledge.document.ready");
          assert.deepEqual(JSON.parse(String(final.events[1]!.data_json)), { projectId: f.project, collectionId: f.collection,
            documentId: f.document, embeddedChunks: 33, remainingChunks: 0, dimensions: 2 });
          assert.equal((await post("lease", undefined, undefined, f.other.token)).status, 204);
        }
        assert.deepEqual(proxy.errors, []);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) { context.diagnostic(child?.diagnostic() ?? "Main did not start"); throw error; }
      finally { await proxy.close(); await child?.stop(); await f.close(); }
    });
  });

  for (const fault of ["disconnect", "withhold"] as const) it(`fails closed when a committed retrieval loses its COMMIT acknowledgement (${fault})`, async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      const instance = `rag-commit-${randomUUID().slice(0, 8)}`;
      const proxy = await interceptRetrievalCommit(systemUrl, `agat-retrieval-${instance}-system`);
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      const pending: Promise<unknown>[] = [];
      try {
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts, {
          AGAT_POSTGRES_URL: proxy.route(systemUrl), AGAT_POSTGRES_TENANT_URL: proxy.route(tenantUrl),
          AGAT_KNOWLEDGE_SEARCH_TIMEOUT_MS: fault === "disconnect" ? "10000" : "1000" }));
        const base = `http://127.0.0.1:${child.port}/api/v1`;
        const headers = { authorization: `Bearer ${f.node.token}`, "content-type": "application/json" };
        const search = () => {
          const result = fetch(`${base}/leases/${f.lease.leaseId}/knowledge/search`, { method: "POST", headers,
            body: JSON.stringify(f.request), signal: AbortSignal.timeout(15_000) })
            .then(async response => ({ status: response.status, body: await response.json() }));
          pending.push(result); return result;
        };
        const started = performance.now();
        const active = search();
        await within(Promise.race([proxy.committed, active.then(result => {
          throw new Error(`Search returned HTTP ${result.status} before the COMMIT fault was established`);
        })]), 5_000, "Fault fixture did not observe a real successful COMMIT");
        context.diagnostic(`Successful COMMIT observed after ${Math.round(performance.now() - started)} ms`);
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 1, "Independent connection must see committed K1 before its acknowledgement is lost");
        const queued = search();
        await eventually(async () => {
          const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2_000) });
          return (await response.json() as { knowledgeSearch: { queued: number } }).knowledgeSearch.queued === 1;
        }, "Queued request was not admitted before the COMMIT connection failure");
        if (fault === "disconnect") proxy.disconnect();
        const expectedStatus = fault === "disconnect" ? 503 : 504;
        assert.equal((await within(active, 2_500, "Lost COMMIT acknowledgement did not produce a bounded operational failure")).status, expectedStatus);
        assert.equal((await queued).status, expectedStatus);
        const health = await fetch(`${base}/health`); assert.equal(health.status, 503); await health.json();
        assert.equal((await search()).status, 503);
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 1);
        assert.deepEqual(proxy.errors, []);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts));
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 1, "Restart must retain K1 without replaying active or queued requests");
        const explicit = await fetch(`http://127.0.0.1:${child.port}/api/v1/leases/${f.lease.leaseId}/knowledge/search`,
          { method: "POST", headers, body: JSON.stringify(f.request), signal: AbortSignal.timeout(5_000) });
        assert.equal(explicit.status, 200);
        assert.equal((await explicit.json() as { hits: Array<{ marker: string }> }).hits[0]!.marker, "K2");
      } catch (error) {
        context.diagnostic(child?.diagnostic() ?? "Main did not start");
        throw error;
      } finally {
        await proxy.close(); await child?.stop(); await Promise.allSettled(pending); await f.close();
      }
    });
  });

  it("reports an uncertain sync COMMIT as operational failure and replaces its broken pooled connection", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      const instance = `rag-sync-commit-${randomUUID().slice(0, 8)}`;
      const proxy = await interceptRetrievalCommit(systemUrl, `agat-${instance}-system`);
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      let pending: Promise<Response> | undefined;
      try {
        child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, f.artifacts, {
          AGAT_POSTGRES_URL: proxy.route(systemUrl), AGAT_POSTGRES_TENANT_URL: proxy.route(tenantUrl), AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" }));
        const base = `http://127.0.0.1:${child.port}/api/v1`;
        const search = () => fetch(`${base}/leases/${f.lease.leaseId}/knowledge/search`, { method: "POST",
          headers: { authorization: `Bearer ${f.node.token}`, "content-type": "application/json" },
          body: JSON.stringify(f.request), signal: AbortSignal.timeout(10_000) });
        pending = search();
        await within(proxy.committed, 5_000, "Sync fault did not reach a successful COMMIT");
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 1);
        proxy.disconnect();
        const rejected = await within(pending, 2_500, "Sync main did not recover from its broken SQL connection");
        assert.equal(rejected.status, 503);
        assert.match((await rejected.json() as { error: string }).error, /COMMIT неизвестен/);
        const health = await fetch(`${base}/health`); assert.equal(health.status, 200); await health.json();
        assert.equal(f.first.getRunKnowledgeSources(f.run.id, f.project)!.length, 1);
        const explicit = await search(); assert.equal(explicit.status, 200);
        assert.equal((await explicit.json() as { hits: Array<{ marker: string }> }).hits[0]!.marker, "K2");
        assert.deepEqual(proxy.errors, []);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } catch (error) { context.diagnostic(child?.diagnostic() ?? "Main did not start"); throw error; }
      finally { await proxy.close(); await child?.stop(); await pending?.catch(() => {}); await f.close(); }
    });
  });

  it("rejects queued retrieval on SIGTERM, preserves active work and recovers without replay", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      const instance = `rag-drain-${randomUUID().slice(0, 8)}`;
      const env = coordinatorProcessEnvironment(instance, f.artifacts, {
        AGAT_KNOWLEDGE_SEARCH_MAX_PENDING: "2", AGAT_KNOWLEDGE_SEARCH_TIMEOUT_MS: "10000" });
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      const pending: Promise<unknown>[] = [];
      const retrievalCount = () => Number(f.first.db.prepare("SELECT COUNT(*) AS count FROM knowledge_retrievals WHERE run_id = ?").get(f.run.id)!.count);
      try {
        child = await startCoordinatorProcess(env);
        let base = `http://127.0.0.1:${child.port}/api/v1`;
        const headers = { authorization: `Bearer ${f.node.token}`, "content-type": "application/json" };
        const search = () => {
          const result = fetch(`${base}/leases/${f.lease.leaseId}/knowledge/search`, { method: "POST", headers,
            body: JSON.stringify(f.request), signal: AbortSignal.timeout(15_000) })
            .then(async response => ({ status: response.status, body: await response.json() as { hits?: Array<{ marker: string }> } }))
            .catch(error => ({ status: 0, body: { hits: undefined, error: String(error) } }));
          pending.push(result); return result;
        };
        const beforeMaintenance = String(f.first.db.prepare("SELECT last_seen FROM coordinator_replicas WHERE instance_id = ?").get(instance)!.last_seen);
        await f.writer.query("BEGIN");
        await f.writer.query("LOCK TABLE knowledge_chunks IN ACCESS EXCLUSIVE MODE");
        const active = search();
        await f.waitForLock(/knowledge_chunks/, `agat-retrieval-${instance}-system`);
        const queued = search();
        await eventually(async () => {
          const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2_000) });
          assert.equal(response.status, 200, "A full queue must not trigger failed readiness or restart");
          const body = await response.json() as { knowledgeSearch: { active: number; queued: number; accepting: boolean } };
          return body.knowledgeSearch.active === 1 && body.knowledgeSearch.queued === 1 && body.knowledgeSearch.accepting;
        }, "Both requests were not admitted before SIGTERM");
        assert.equal((await search()).status, 429, "The third request is refused before shutdown");
        const heartbeat = await fetch(`${base}/workers/heartbeat`, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(2_000) });
        assert.equal(heartbeat.status, 204);
        const renewal = await fetch(`${base}/leases/${f.lease.leaseId}/renew`, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(2_000) });
        assert.equal(renewal.status, 204);
        await eventually(async () => String(f.first.db.prepare("SELECT last_seen FROM coordinator_replicas WHERE instance_id = ?").get(instance)!.last_seen) > beforeMaintenance,
          "Real coordinator maintenance did not continue during blocked ranking");
        assert.equal(retrievalCount(), 0);

        child.signal();
        const rejected = await within(queued, 2_500, "SIGTERM left queued retrieval waiting for the active database operation");
        assert.equal(rejected.status, 503, "Queued retrieval must be rejected before the index lock is released");
        assert.equal(retrievalCount(), 0);
        // A repeated shutdown request must not close the active store prematurely.
        child.signal();
        await f.writer.query("ROLLBACK");
        const completed = await active; assert.equal(completed.status, 200);
        assert.equal(completed.body.hits?.[0]?.marker, "K1");
        assert.deepEqual(await within(child.closed, 5_000, "Coordinator did not drain and exit"), { code: 0, signal: null });
        assert.equal(retrievalCount(), 1);

        child = await startCoordinatorProcess(env);
        base = `http://127.0.0.1:${child.port}/api/v1`;
        const recovered = await fetch(`${base}/health`); assert.equal(recovered.status, 200); await recovered.json();
        assert.equal(retrievalCount(), 1, "Restart must not replay the refused or queued requests");
        const explicit = await search(); assert.equal(explicit.status, 200);
        assert.equal(explicit.body.hits?.[0]?.marker, "K2");
        assert.equal(retrievalCount(), 2);
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } finally {
        await f.writer.query("ROLLBACK"); await child?.stop(); await Promise.allSettled(pending); await f.close();
      }
    });
  });

  it("closes UI and A2A streams on SIGTERM without cancelling durable tasks and resumes events after restart", async () => {
    await runWithPostgresSystemScope(async () => {
      const f = await retrievalLeaseRaceFixture();
      const instance = `stream-stop-${randomUUID().slice(0, 8)}`;
      const endpoint = f.first.createA2AEndpoint({ agentId: f.agentId }, f.project);
      const endpointId = String(endpoint.endpoint.id);
      const env = coordinatorProcessEnvironment(instance, f.artifacts, {
        AGAT_A2A_ENABLED: "true", AGAT_A2A_PUBLIC_BASE_URL: "http://127.0.0.1:8787" });
      const client = new AbortController();
      let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
      const pending: Promise<unknown>[] = [];
      const a2aHeaders = { authorization: `Bearer ${endpoint.accessToken}`, "a2a-version": "1.0", "content-type": "application/a2a+json" };
      const message = (id: string, returnImmediately: boolean) => JSON.stringify({
        message: { messageId: id, role: "ROLE_USER", parts: [{ text: "Shutdown fixture", mediaType: "text/plain" }] },
        configuration: { returnImmediately } });
      try {
        child = await startCoordinatorProcess(env);
        let origin = `http://127.0.0.1:${child.port}`;
        const ui = await fetch(`${origin}/api/v1/events`, { headers: { "x-agat-project-id": f.project }, signal: client.signal });
        assert.equal(ui.status, 200);
        const uiReader = ui.body!.getReader();
        let firstEvents = "";
        while (!/^id: \d+\n/m.test(firstEvents)) {
          const part = await within(uiReader.read(), 2_000, "UI event cursor was not delivered");
          assert.equal(part.done, false); firstEvents += Buffer.from(part.value!).toString("utf8");
        }
        const cursor = Math.max(...[...firstEvents.matchAll(/^id: (\d+)\n/gm)].map(match => Number(match[1])));
        const streamed = await fetch(`${origin}/a2a/v1/endpoints/${endpointId}/message:stream`, {
          method: "POST", headers: a2aHeaders, body: message("stream-shutdown", true), signal: client.signal });
        assert.equal(streamed.status, 200);
        const a2aReader = streamed.body!.getReader();
        const firstTask = await within(a2aReader.read(), 2_000, "A2A initial task was not delivered");
        assert.equal(firstTask.done, false); assert.match(Buffer.from(firstTask.value!).toString("utf8"), /"task"/);
        const blocked = fetch(`${origin}/a2a/v1/endpoints/${endpointId}/message:send`, {
          method: "POST", headers: a2aHeaders, body: message("blocking-shutdown", false), signal: client.signal })
          .then(async response => ({ status: response.status, body: await response.json() as {
            error: { status: string; details: Array<{ reason: string; metadata: { taskId: string } }> } } }));
        pending.push(blocked);
        await eventually(async () => Number(f.first.db.prepare("SELECT COUNT(*) AS count FROM a2a_tasks WHERE endpoint_id = ?").get(endpointId)!.count) === 2,
          "The blocking request did not create its durable task before shutdown");
        const taskIds = f.first.db.prepare("SELECT id FROM a2a_tasks WHERE endpoint_id = ? ORDER BY id").all(endpointId).map(row => String(row.id));
        const endings = [uiReader, a2aReader].map(async reader => {
          let text = "";
          const decoder = new TextDecoder();
          for (;;) {
            const part = await reader.read();
            if (part.done) return text + decoder.decode();
            text += decoder.decode(part.value, { stream: true });
          }
        });
        pending.push(...endings);
        child.signal();
        const [uiEnd, a2aEnd, interrupted, exit] = await within(Promise.all([endings[0]!, endings[1]!, blocked, child.closed]),
          5_000, "SSE/A2A requests prevented coordinator shutdown");
        assert.equal(typeof uiEnd, "string");
        assert.doesNotMatch(a2aEnd, /TASK_STATE_(?:COMPLETED|FAILED|CANCELED)/, "Disconnect must not fabricate a terminal task event");
        assert.equal(interrupted.status, 503); assert.equal(interrupted.body.error.status, "UNAVAILABLE");
        assert.equal(interrupted.body.error.details[0]!.reason, "COORDINATOR_SHUTDOWN");
        assert.ok(taskIds.includes(interrupted.body.error.details[0]!.metadata.taskId));
        assert.deepEqual(exit, { code: 0, signal: null });
        for (const id of taskIds) {
          const task = f.first.getA2ATask(endpointId, id, 0, true) as { status: { state: string } };
          assert.equal(task.status.state, "TASK_STATE_SUBMITTED");
        }

        child = await startCoordinatorProcess(env);
        origin = `http://127.0.0.1:${child.port}`;
        for (const id of taskIds) {
          const response = await fetch(`${origin}/a2a/v1/endpoints/${endpointId}/tasks/${id}`, { headers: a2aHeaders });
          assert.equal(response.status, 200);
          assert.equal((await response.json() as { status: { state: string } }).status.state, "TASK_STATE_SUBMITTED");
        }
        assert.equal(Number(f.first.db.prepare("SELECT COUNT(*) AS count FROM a2a_tasks WHERE endpoint_id = ?").get(endpointId)!.count), 2);
        const expectedIds = f.first.listEvents(cursor, 200, f.project).map(event => event.id);
        assert.ok(expectedIds.length > 0, "Restart must exercise events beyond the saved client cursor");
        const resumed = await fetch(`${origin}/api/v1/events`, {
          headers: { "x-agat-project-id": f.project, "last-event-id": String(cursor) }, signal: client.signal });
        assert.equal(resumed.status, 200);
        const reader = resumed.body!.getReader();
        let later = "";
        const receivedIds = () => [...later.matchAll(/^id: (\d+)\n/gm)].map(match => Number(match[1]));
        while (receivedIds().length < expectedIds.length) {
          const part = await within(reader.read(), 2_000, "Events after the previous cursor were not resumed");
          assert.equal(part.done, false); later += Buffer.from(part.value!).toString("utf8");
        }
        assert.deepEqual(receivedIds(), expectedIds, "Resume must deliver every stored event after the cursor exactly once in order");
        await reader.cancel();
        assert.deepEqual(await child.stop(), { code: 0, signal: null });
      } finally {
        client.abort(); await child?.stop(); await Promise.allSettled(pending);
        for (const row of f.first.db.prepare("SELECT id FROM a2a_tasks WHERE endpoint_id = ?").all(endpointId)) {
          f.first.cancelA2ATask(endpointId, String(row.id));
        }
        await f.close();
      }
    });
  });

  for (const scenario of ["different dimensions", "matching dimensions", "separate collections"] as const) {
    it(`serializes embedding dimensions across jobs with ${scenario}`, async context => {
      await runWithPostgresSystemScope(async () => {
        const f = await embeddingLeaseFixture(2);
        let extraCollection: string | undefined;
        try {
          const collection = scenario === "separate collections"
            ? (extraCollection = String(f.first.createKnowledgeCollection({ name: "Independent", embeddingModel: f.project }, f.project).id))
            : f.collection;
          const document = String(f.first.ingestKnowledgeDocument(collection, { name: "Concurrent source", content: "Second synthetic source." }, f.project).id);
          const lease = f.first.leaseKnowledgeEmbedding(f.other.id)!;
          assert.ok(lease); assert.equal(lease.document.id, document);
          const vector = scenario === "matching dimensions" ? [0, 1] : [0, 0, 1];
          const embeddings = lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: vector }));
          const doc = () => f.first.db.prepare("SELECT status, embedded_count FROM knowledge_documents WHERE id = ?").get(document)!;
          const job = () => f.first.db.prepare("SELECT status, lease_id FROM knowledge_embedding_jobs WHERE document_id = ?").get(document)!;
          const events = () => f.first.db.prepare("SELECT id FROM events WHERE type = 'knowledge.document.ready' AND data_json LIKE ?").all(`%${document}%`).length;
          const indexed = () => Number(f.first.db.prepare("SELECT count(*) AS count FROM knowledge_chunks WHERE document_id = ? AND embedding_json IS NOT NULL").get(document)!.count);
          const dimensions = () => f.first.db.prepare("SELECT DISTINCT embedding_dimensions AS dimensions FROM knowledge_chunks WHERE collection_id = ? AND embedding_dimensions IS NOT NULL ORDER BY dimensions")
            .all(f.collection).map(row => row.dimensions);
          const beforeJob = job(), beforeDoc = doc();
          await f.writer.query("BEGIN"); await f.writer.query("LOCK TABLE events IN SHARE MODE");
          const firstRequest = f.post("complete");
          await f.waitForLock(/INSERT INTO events/);
          const secondRequest = fetch(`http://127.0.0.1:${f.children[1]!.port}/api/v1/workers/knowledge/leases/${lease.leaseId}/complete`, {
            method: "POST", headers: { authorization: `Bearer ${f.other.token}`, "content-type": "application/json" },
            body: JSON.stringify({ embeddings }), signal: AbortSignal.timeout(15_000),
          }).then(async response => ({ status: response.status, body: await response.text() }))
            .then(value => ({ value }), error => ({ error }));
          f.pending.push(secondRequest);
          await f.waitForLock(scenario === "separate collections" ? /INSERT INTO events/ : /INSERT INTO events|FOR NO KEY UPDATE OF c/, 1);
          await f.writer.query("ROLLBACK");
          const first = await within(firstRequest, 5_000, "First embedding completion did not finish");
          const second = await within(secondRequest, 5_000, "Second embedding completion did not finish");
          assert.ok("value" in first); assert.ok("value" in second);
          context.diagnostic(`Concurrent dimensions/${scenario}: HTTP ${first.value.status}/${second.value.status}, first collection=${dimensions()}`);
          assert.equal(first.value.status, 200); f.assertReady();
          assert.equal(second.value.status, scenario === "different dimensions" ? 400 : 200);
          assert.deepEqual(dimensions(), [2]);
          if (scenario === "different dimensions") {
            assert.match(second.value.body, /Размерность embeddings/);
            assert.deepEqual(job(), beforeJob); assert.deepEqual(doc(), beforeDoc);
            assert.equal(indexed(), 0); assert.equal(events(), 0);
            // The rejected batch is retryable with compatible output, without
            // a hidden replay, new lease or cleanup of a partially saved index.
            f.first.completeKnowledgeEmbedding(f.other.id, lease.leaseId,
              lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [0, 1] })));
          }
          assert.equal(doc().status, "ready"); assert.equal(job().status, "completed");
          assert.equal(indexed(), lease.chunks.length); assert.equal(events(), 1);
          const actual = f.first.db.prepare("SELECT embedding_dimensions FROM knowledge_chunks WHERE document_id = ?").get(document)!;
          assert.equal(actual.embedding_dimensions, scenario === "separate collections" ? 3 : 2);
        } finally {
          await f.writer.query("ROLLBACK").catch(() => {});
          await Promise.all(f.children.map(child => child.stop())); await Promise.allSettled(f.pending);
          if (extraCollection) f.first.deleteKnowledgeCollection(extraCollection, f.project);
          await f.close();
        }
      });
    });
  }


  it("embedding completion rechecks lease expiry after waiting for its collection", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture();
      try {
        const expires = Date.now() + 5_000;
        f.first.db.prepare("UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE id = ?")
          .run(new Date(expires).toISOString(), f.jobId);
        await f.writer.query("BEGIN");
        await f.writer.query("SELECT id FROM knowledge_collections WHERE id = $1 FOR NO KEY UPDATE", [f.collection]);
        const request = f.post("complete");
        await f.waitForLock(/FOR NO KEY UPDATE OF c/);
        assert.ok(Date.now() < expires, "Completion must wait for the collection while its lease is still live");
        await delay(Math.max(0, expires - Date.now() + 50)); await f.writer.query("ROLLBACK");
        const result = await within(request, 5_000, "Completion did not finish after releasing the collection");
        assert.ok("value" in result);
        context.diagnostic(`Completion after collection wait: HTTP ${result.value.status}, indexed=${f.indexed()}, events=${f.events()}`);
        assert.equal(result.value.status, 400); assert.match(result.value.body, /Активная embedding-аренда не найдена/);
        assert.equal(f.indexed(), 0); assert.equal(f.events(), 0);
        await f.recover();
      } finally { await f.close(); }
    });
  });


  for (const race of ["expiry", "reassignment", "renewal"] as const) {
    it(`stage renewal checks current ownership after ${race} during its SQL lock wait`, async context => {
      await runWithPostgresSystemScope(async () => {
        const f = await stageMaintenanceFixture(1);
        try {
          const other = race === "reassignment" ? f.first.registerNode({ enrollmentToken: "test", name: `${f.project}-replacement`,
            platform: "test", models: [f.project], maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain }) : null;
          const expires = Date.now() + 5_000, replacementId = randomUUID();
          f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), f.lease.leaseId);
          await f.writer.query("BEGIN");
          await f.writer.query("SELECT id FROM stages WHERE id = $1 FOR UPDATE", [f.lease.stage.id]);
          if (other) await f.writer.query("UPDATE stages SET node_id = $1, lease_id = $2, lease_expires_at = $3 WHERE id = $4",
            [other.id, replacementId, new Date(Date.now() + 60_000).toISOString(), f.lease.stage.id]);
          if (race === "renewal") await f.writer.query("UPDATE stages SET lease_expires_at = $1 WHERE id = $2",
            [new Date(Date.now() + 60_000).toISOString(), f.lease.stage.id]);
          const pending = fetch(`http://127.0.0.1:${f.children[0]!.port}/api/v1/leases/${f.lease.leaseId}/renew`, {
            method: "POST", headers: { authorization: `Bearer ${f.worker.token}`, "content-type": "application/json" },
            body: "{}", signal: AbortSignal.timeout(15_000),
          }).then(async response => ({ status: response.status, body: await response.text() }))
            .then(value => ({ value }), error => ({ error }));
          f.pending.push(pending);
          await eventually(async () => {
            await f.writer.query("SELECT pg_stat_clear_snapshot()");
            const waiting = await f.writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
              [`agat-${f.children[0]!.instance}-system`]);
            if (!waiting.rows.length) return false;
            assert.match(waiting.rows[0].query, /FOR UPDATE|UPDATE stages SET lease_expires_at/); return true;
          }, "Stage renewal did not reach the ownership lock");
          assert.ok(Date.now() < expires);
          if (race !== "reassignment") await delay(Math.max(0, expires - Date.now() + 50));
          await f.writer.query(race === "expiry" ? "ROLLBACK" : "COMMIT");
          const result = await within(pending, 5_000, "Stage renewal did not finish after releasing ownership");
          assert.ok("value" in result);
          context.diagnostic(`Stage renewal/${race}: HTTP ${result.value.status}`);
          assert.equal(result.value.status, race === "renewal" ? 204 : 404);
          if (other) {
            const stage = f.first.db.prepare("SELECT node_id, lease_id FROM stages WHERE id = ?").get(f.lease.stage.id)!;
            assert.equal(stage.node_id, other.id); assert.equal(stage.lease_id, replacementId);
            f.first.completeLease(other.id, replacementId, "CURRENT OWNER");
          } else if (race === "renewal") {
            f.first.completeLease(f.worker.id, f.lease.leaseId, "RENEWED OWNER");
          } else {
            f.first.maintenanceTick(); f.first.heartbeatNode(f.worker.id, {});
            const replacement = await eventually(async () => f.first.leaseNext(f.worker.id),
              "Replacement stage lease remained unavailable after expiry");
            assert.ok(replacement); assert.notEqual(replacement.leaseId, f.lease.leaseId);
            assert.equal(f.first.renewLease(f.worker.id, f.lease.leaseId), false);
            f.first.completeLease(f.worker.id, replacement.leaseId, "REASSIGNED OWNER");
          }
          assert.equal(f.first.getRun(f.run.id, f.project)!.status, "completed");
        } finally { await f.close(); }
      });
    });
  }

  for (const kind of ["stage", "embedding"] as const) {
    it(`${kind} renewal rolls back when its UPDATE waits past the admitted deadline`, async context => {
      await runWithPostgresSystemScope(async () => {
        const f = kind === "stage" ? await stageMaintenanceFixture(1) : await embeddingLeaseFixture();
        try {
          const table = kind === "stage" ? "stages" : "knowledge_embedding_jobs";
          const expires = Date.now() + 5_000;
          f.first.db.prepare(`UPDATE ${table} SET lease_expires_at = ? WHERE lease_id = ?`)
            .run(new Date(expires).toISOString(), f.lease.leaseId);
          await f.writer.query("BEGIN");
          // SHARE permits the ownership SELECT FOR UPDATE (ROW SHARE), but
          // blocks the later UPDATE (ROW EXCLUSIVE). Exercise both intervals.
          await f.writer.query(`LOCK TABLE ${table} IN SHARE MODE`);
          const route = kind === "stage" ? "leases" : "workers/knowledge/leases";
          const pending = fetch(`http://127.0.0.1:${f.children[0]!.port}/api/v1/${route}/${f.lease.leaseId}/renew`, {
            method: "POST", headers: { authorization: `Bearer ${f.worker.token}`, "content-type": "application/json" },
            body: "{}", signal: AbortSignal.timeout(15_000),
          }).then(async response => ({ status: response.status, body: await response.text() }))
            .then(value => ({ value }), error => ({ error }));
          f.pending.push(pending);
          await eventually(async () => {
            await f.writer.query("SELECT pg_stat_clear_snapshot()");
            const waiting = await f.writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
              [`agat-${f.children[0]!.instance}-system`]);
            if (!waiting.rows.length) return false;
            assert.match(waiting.rows[0].query, new RegExp(`UPDATE ${table} SET lease_expires_at`)); return true;
          }, "Renewal did not reach the UPDATE lock");
          assert.ok(Date.now() < expires);
          await delay(Math.max(0, expires - Date.now() + 50)); await f.writer.query("ROLLBACK");
          const result = await within(pending, 5_000, "Renewal did not finish after releasing the UPDATE lock");
          assert.ok("value" in result);
          context.diagnostic(`${kind} renewal/UPDATE wait: HTTP ${result.value.status}`);
          assert.equal(result.value.status, 404);
          const old = f.first.db.prepare(`SELECT lease_expires_at FROM ${table} WHERE lease_id = ?`).get(f.lease.leaseId);
          if (old) assert.equal(old.lease_expires_at, new Date(expires).toISOString(), "Expired ownership must not be extended");
          if ("recover" in f) await f.recover();
          else {
            f.first.maintenanceTick(); f.first.heartbeatNode(f.worker.id, {});
            const replacement = await eventually(async () => f.first.leaseNext(f.worker.id),
              "Replacement lease remained unavailable after rejected renewal");
            assert.ok(replacement); assert.notEqual(replacement.leaseId, f.lease.leaseId);
            assert.equal(f.first.renewLease(f.worker.id, f.lease.leaseId), false);
            f.first.completeLease(f.worker.id, replacement.leaseId, "CURRENT OUTPUT");
            assert.equal(f.first.getRun(f.run.id, f.project)!.status, "completed");
          }
        } finally { await f.close(); }
      });
    });
  }

  for (const action of ["renew", "complete", "fail"] as const) {
    for (const race of ["expiry", "reassignment", "renewal"] as const) {
      it(`embedding ${action} respects ${race} while waiting for job ownership over HTTP`, async context => {
        await runWithPostgresSystemScope(async () => {
          const f = await embeddingLeaseFixture();
          try {
            const expires = Date.now() + 5_000, replacementId = randomUUID();
            f.first.db.prepare("UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE id = ?")
              .run(new Date(expires).toISOString(), f.jobId);
            await f.writer.query("BEGIN");
            await f.writer.query("SELECT id FROM knowledge_embedding_jobs WHERE id = $1 FOR UPDATE", [f.jobId]);
            if (race === "reassignment") await f.writer.query(`UPDATE knowledge_embedding_jobs
              SET node_id = $1, lease_id = $2, lease_expires_at = $3 WHERE id = $4`,
            [f.other.id, replacementId, new Date(Date.now() + 60_000).toISOString(), f.jobId]);
            if (race === "renewal") await f.writer.query("UPDATE knowledge_embedding_jobs SET lease_expires_at = $1 WHERE id = $2",
              [new Date(Date.now() + 60_000).toISOString(), f.jobId]);
            const pending = f.post(action);
            await f.waitForLock(/FOR UPDATE|UPDATE knowledge_embedding_jobs/);
            assert.ok(Date.now() < expires, "Request must reach the lock before the original expiry");
            if (race !== "reassignment") await delay(Math.max(0, expires - Date.now() + 50));
            await f.writer.query(race === "expiry" ? "ROLLBACK" : "COMMIT");
            const result = await within(pending, 5_000, "Embedding request did not finish after releasing ownership");
            assert.ok("value" in result);
            context.diagnostic(`Embedding ${action}/${race}: HTTP ${result.value.status}, job=${f.job().status}, document=${f.doc().status}, indexed=${f.indexed()}, events=${f.events()}`);
            assert.equal(result.value.status, race === "renewal" ? action === "renew" ? 204 : 200 : action === "renew" ? 404 : 400);
            if (race === "renewal") {
              if (action === "complete") { f.assertReady(); return; }
              if (action === "renew") {
                assert.equal(f.job().lease_id, f.lease.leaseId); assert.ok(Date.parse(String(f.job().lease_expires_at)) > Date.now());
                f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results); f.assertReady(); return;
              }
              assert.equal(JSON.parse(result.value.body).retrying, true);
            } else {
              assert.match(result.value.body, /аренда/); assert.equal(f.indexed(), 0); assert.equal(f.events(), 0);
            }
            if (race === "reassignment") {
              assert.equal(f.job().status, "running"); assert.equal(f.job().node_id, f.other.id); assert.equal(f.job().lease_id, replacementId);
              f.first.completeKnowledgeEmbedding(f.other.id, replacementId, f.results); f.assertReady();
            } else await f.recover();
          } finally { await f.close(); }
        });
      });
    }
  }

  for (const action of ["complete", "fail"] as const) {
    it(`embedding ${action} rolls back when an event lock outlasts its lease over HTTP`, async context => {
      await runWithPostgresSystemScope(async () => {
        const f = await embeddingLeaseFixture();
        try {
          const expires = Date.now() + 5_000;
          f.first.db.prepare("UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE id = ?")
            .run(new Date(expires).toISOString(), f.jobId);
          await f.writer.query("BEGIN"); await f.writer.query("LOCK TABLE events IN SHARE MODE");
          const pending = f.post(action); await f.waitForLock(/INSERT INTO events/);
          assert.ok(Date.now() < expires);
          await delay(Math.max(0, expires - Date.now() + 50)); await f.writer.query("ROLLBACK");
          const result = await within(pending, 5_000, "Embedding write did not finish after releasing the event lock");
          assert.ok("value" in result);
          context.diagnostic(`Embedding ${action}/event lock: HTTP ${result.value.status}, indexed=${f.indexed()}, events=${f.events()}`);
          assert.equal(result.value.status, 400); assert.match(result.value.body, /Активная embedding-аренда не найдена/);
          assert.equal(f.indexed(), 0); assert.equal(f.events(), 0);
          await f.recover();
        } finally { await f.close(); }
      });
    });
  }

  it("embedding maintenance preserves a renewal that holds its job row past the old expiry", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture();
      try {
        const expires = Date.now() + 2_000, renewed = new Date(Date.now() + 60_000).toISOString();
        f.first.db.prepare("UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE id = ?").run(new Date(expires).toISOString(), f.jobId);
        await f.writer.query("BEGIN");
        const changed = await f.writer.query(`UPDATE knowledge_embedding_jobs SET lease_expires_at = $1
          WHERE node_id = $2 AND lease_id = $3 AND status = 'running' AND lease_expires_at > $4`,
        [renewed, f.worker.id, f.lease.leaseId, new Date().toISOString()]);
        assert.equal(changed.rowCount, 1);
        await f.maintenanceAfter(0, expires); const health = await f.health(0);
        await f.writer.query("COMMIT"); assert.ok("status" in await f.health(0));
        context.diagnostic(`Embedding maintenance/renewal: health=${"status" in health ? health.status : "timeout"}, job=${f.job().status}, document=${f.doc().status}, failures=${f.job().failures}`);
        assert.equal(f.job().status, "running"); assert.equal(f.job().lease_id, f.lease.leaseId);
        assert.equal(f.job().lease_expires_at, renewed); assert.equal(f.job().failures, 0); assert.equal(f.doc().status, "indexing");
        assert.ok("status" in health); assert.equal(health.status, 200);
        f.first.completeKnowledgeEmbedding(f.worker.id, f.lease.leaseId, f.results); f.assertReady();
      } finally { await f.close(); }
    });
  });

  it("embedding maintenance stays responsive while a late completion rolls back across coordinators", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await embeddingLeaseFixture(2);
      try {
        const expires = Date.now() + 5_000;
        f.first.db.prepare("UPDATE knowledge_embedding_jobs SET lease_expires_at = ? WHERE id = ?").run(new Date(expires).toISOString(), f.jobId);
        await f.writer.query("BEGIN"); await f.writer.query("LOCK TABLE events IN SHARE MODE");
        const pending = f.post("complete"); await f.waitForLock(/INSERT INTO events/);
        assert.ok(Date.now() < expires);
        await f.maintenanceAfter(1, expires); const health = await f.health(1);
        await f.writer.query("ROLLBACK");
        const result = await within(pending, 5_000, "Embedding completion did not finish after the event lock");
        assert.ok("value" in result);
        assert.ok("status" in await f.health(1));
        context.diagnostic(`Embedding maintenance/completion: HTTP ${result.value.status}, health=${"status" in health ? health.status : "timeout"}, job=${f.job().status}, document=${f.doc().status}, indexed=${f.indexed()}, events=${f.events()}`);
        // With a final lease fence this late SQL-only completion rolls back.
        assert.equal(result.value.status, 400); assert.equal(f.indexed(), 0); assert.equal(f.events(), 0);
        assert.ok("status" in health); assert.equal(health.status, 200);
        await f.recover();
      } finally { await f.close(); }
    });
  });

  it("maintenance preserves a timely renewal while its stage row is locked", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(1);
      try {
        const expires = Date.now() + 2_000, renewed = new Date(Date.now() + 60_000).toISOString();
        f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), f.lease.leaseId);
        await f.writer.query("BEGIN");
        const renewal = await f.writer.query(`UPDATE stages SET lease_expires_at = $1
          WHERE node_id = $2 AND lease_id = $3 AND status = 'running' AND lease_expires_at > $4`,
        [renewed, f.worker.id, f.lease.leaseId, new Date().toISOString()]);
        assert.equal(renewal.rowCount, 1, "Renewal must start while the lease is valid");
        await f.heartbeatAfter(0, expires);
        const health = await f.health(0);
        await f.writer.query("COMMIT");
        assert.ok("status" in await f.health(0), "Maintenance did not finish after releasing renewal");
        const stage = f.first.db.prepare("SELECT status, lease_id, lease_expires_at FROM stages WHERE id = ?").get(f.lease.stage.id)!;
        context.diagnostic(`Renewal after maintenance: health=${"status" in health ? health.status : "timeout"}, stage=${stage.status}, expiryEvents=${f.expirationEvents().length}`);
        assert.equal(stage.status, "running"); assert.equal(stage.lease_id, f.lease.leaseId); assert.equal(stage.lease_expires_at, renewed);
        assert.equal(f.expirationEvents().length, 0);
        assert.ok("status" in health); assert.equal(health.status, 200);
        f.first.completeLease(f.worker.id, f.lease.leaseId, "RENEWED OUTPUT");
        assert.equal(f.first.getRun(f.run.id, f.project)!.status, "completed");
      } finally { await f.close(); }
    });
  });

  it("maintenance preserves an admitted completion held past expiry by an event lock", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(2);
      try {
        const expires = Date.now() + 5_000;
        f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), f.lease.leaseId);
        await f.writer.query("BEGIN"); await f.writer.query("LOCK TABLE events IN SHARE MODE");
        const completing = fetch(`http://127.0.0.1:${f.children[0]!.port}/api/v1/leases/${f.lease.leaseId}/complete`, {
          method: "POST", headers: { authorization: `Bearer ${f.worker.token}`, "content-type": "application/json" },
          body: JSON.stringify({ output: "ADMITTED OUTPUT", artifacts: [{ name: "admitted.txt", content: "ADMITTED ARTIFACT" }] }),
          signal: AbortSignal.timeout(15_000),
        }).then(async response => ({ status: response.status, body: await response.text() })).then(value => ({ value }), error => ({ error }));
        f.pending.push(completing);
        await eventually(async () => {
          await f.writer.query("SELECT pg_stat_clear_snapshot()");
          const waiting = await f.writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
            [`agat-${f.children[0]!.instance}-system`]);
          if (!waiting.rows.length) return false;
          assert.match(waiting.rows[0].query, /INSERT INTO events/); return true;
        }, "Completion did not reach the event lock while owning the stage row");
        assert.ok(Date.now() < expires);
        await f.heartbeatAfter(1, expires);
        const health = await f.health(1);
        await f.writer.query("ROLLBACK");
        const result = await within(completing, 5_000, "Admitted completion did not finish after releasing the event lock");
        assert.ok("value" in result); assert.equal(result.value.status, 200);
        assert.ok("status" in await f.health(1));
        const run = f.first.getRun(f.run.id, f.project)!;
        context.diagnostic(`Completion after maintenance: health=${"status" in health ? health.status : "timeout"}, run=${run.status}, expiryEvents=${f.expirationEvents().length}`);
        assert.equal(run.status, "completed");
        assert.equal((run.stages as Array<{ output: string }>)[0]!.output, "ADMITTED OUTPUT");
        assert.equal(f.first.getRunArtifacts(f.run.id, f.project)!.artifacts.length, 3);
        assert.equal(f.expirationEvents().length, 0);
        assert.ok("status" in health); assert.equal(health.status, 200);
      } finally { await f.close(); }
    });
  });

  it("maintenance reclaims an expired lease once across two coordinators", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = await stageMaintenanceFixture(2);
      try {
        const expires = Date.now() + 2_000;
        f.first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), f.lease.leaseId);
        await f.writer.query("BEGIN"); await f.writer.query("SELECT id FROM stages WHERE id = $1 FOR UPDATE", [f.lease.stage.id]);
        await Promise.all([f.heartbeatAfter(0, expires), f.heartbeatAfter(1, expires)]);
        const health = await Promise.all([f.health(0), f.health(1)]);
        await f.writer.query("ROLLBACK"); const released = Date.now();
        await Promise.all([f.heartbeatAfter(0, released), f.heartbeatAfter(1, released)]);
        assert.ok("status" in await f.health(0)); assert.ok("status" in await f.health(1));
        context.diagnostic(`Two maintainers: healthy=${health.filter(result => "status" in result).length}, expiryEvents=${f.expirationEvents().length}`);
        assert.equal(f.expirationEvents().length, 1);
        for (const result of health) { assert.ok("status" in result); assert.equal(result.status, 200); }
        f.first.heartbeatNode(f.worker.id, {});
        const replacement = f.first.leaseNext(f.worker.id)!; assert.ok(replacement);
        assert.notEqual(replacement.leaseId, f.lease.leaseId);
        f.first.completeLease(f.worker.id, replacement.leaseId, "RECOVERED OUTPUT");
        assert.equal(f.first.getRun(f.run.id, f.project)!.status, "completed");
      } finally { await f.close(); }
    });
  });

  for (const action of ["complete", "fail"] as const) {
    for (const race of ["expiry", "reassignment", "renewal"] as const) {
      it(`checks current ownership before ${action} after a concurrent ${race} over HTTP`, async context => {
        await runWithPostgresSystemScope(async () => {
          const suffix = randomUUID().slice(0, 8);
          const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-terminal-"));
          const first = store(`terminal-${suffix}`, artifacts);
          const writer = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
          const instance = `terminal-http-${suffix}`;
          let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
          const pending: Promise<unknown>[] = [];
          try {
            await writer.connect(); first.updateScheduler("parallel", 10);
            const project = `terminal-${suffix}`, model = project;
            first.createProject({ id: project, name: project, homeRegion: cellRegion,
              allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
            const agent = first.createAgent({ name: "Primary", role: "Test", systemPrompt: "Fixture", model }, project);
            const register = (name: string) => first.registerNode({ enrollmentToken: "test", name, platform: "test",
              models: [model], maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain });
            const worker = register(`${model}-a`), other = register(`${model}-b`);
            const run = first.createRun({ name: `Terminal ${suffix}`, input: "Synthetic source", agentIds: [String(agent.id)],
              approvalRequired: false, resultDestination: "artifacts" }, project);
            const lease = first.leaseNext(worker.id)!; assert.equal(lease.run.id, run.id);
            child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, artifacts, { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync" }));
            const expires = Date.now() + 5_000;
            first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), lease.leaseId);
            await writer.query("BEGIN");
            await writer.query("SELECT id FROM stages WHERE id = $1 FOR UPDATE", [lease.stage.id]);
            const replacementId = randomUUID();
            if (race === "reassignment") await writer.query(`UPDATE stages SET node_id = $1, lease_id = $2,
              lease_expires_at = $3, attempt = attempt + 1 WHERE id = $4`,
            [other.id, replacementId, new Date(Date.now() + 60_000).toISOString(), lease.stage.id]);
            if (race === "renewal") await writer.query("UPDATE stages SET lease_expires_at = $1 WHERE id = $2",
              [new Date(Date.now() + 60_000).toISOString(), lease.stage.id]);
            const payload = action === "complete" ? { output: "CURRENT OUTPUT", artifacts: [{ name: "current.txt", content: "CURRENT ARTIFACT" }] }
              : { error: "CURRENT FAILURE" };
            const responsePromise = fetch(`http://127.0.0.1:${child.port}/api/v1/leases/${lease.leaseId}/${action}`, {
              method: "POST", headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
              body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000),
            }).then(async response => ({ status: response.status, body: await response.json() as { error?: string; retrying?: boolean } }))
              .then(value => ({ value }), error => ({ error }));
            pending.push(responsePromise);
            let blockedAt = "";
            await eventually(async () => {
              await writer.query("SELECT pg_stat_clear_snapshot()");
              const waiting = await writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
                [`agat-${instance}-system`]);
              if (!waiting.rows.length) return false;
              const query = String(waiting.rows[0].query);
              assert.match(query, /FOR UPDATE|UPDATE stages/);
              blockedAt = /FOR UPDATE/.test(query) ? "stage read" : "stage update";
              return true;
            }, "The terminal HTTP request did not wait on the stage lock");
            assert.ok(Date.now() < expires, "The intended wait started after the original expiry");
            if (race !== "reassignment") await delay(Math.max(0, expires - Date.now() + 50));
            await writer.query(race === "expiry" ? "ROLLBACK" : "COMMIT");
            const result = await within(responsePromise, 5_000, "Terminal request did not finish after releasing the stage lock");
            assert.ok("value" in result);
            const stage = first.db.prepare("SELECT status, node_id, lease_id, output FROM stages WHERE id = ?").get(lease.stage.id)!;
            const records = first.getRunArtifacts(run.id, project)!.artifacts;
            context.diagnostic(`${action}/${race}: wait=${blockedAt}, HTTP ${result.value.status}, stage=${String(stage.status)}, artifacts=${records.length}`);
            assert.equal(result.value.status, race === "renewal" ? 200 : 400);
            if (race === "renewal") {
              if (action === "complete") {
                assert.equal(stage.status, "completed"); assert.equal(stage.output, "CURRENT OUTPUT");
                assert.equal(records.length, 3);
                return;
              }
              assert.equal(result.value.body.retrying, true); assert.equal(stage.status, "queued");
            } else {
              assert.match(result.value.body.error ?? "", /Активная аренда не найдена/);
              assert.equal(stage.output, null); assert.equal(records.length, 0);
              assert.equal(first.db.prepare(`SELECT id FROM events WHERE run_id = ?
                AND type IN ('stage.completed', 'stage.retrying', 'stage.failed')`).all(run.id).length, 0);
            }
            if (race === "reassignment") {
              assert.equal(stage.status, "running"); assert.equal(stage.node_id, other.id); assert.equal(stage.lease_id, replacementId);
              first.completeLease(other.id, replacementId, "CURRENT OUTPUT", [{ name: "current.txt", content: "CURRENT ARTIFACT" }]);
            } else {
              first.maintenanceTick(); first.heartbeatNode(worker.id, {}); first.heartbeatNode(other.id, {});
              const { replacement, replacementOwner } = await eventually(async () => {
                // Retry routing can prefer the other eligible worker.
                for (const candidate of [other, worker]) {
                  const replacement = first.leaseNext(candidate.id);
                  if (replacement) return { replacement, replacementOwner: candidate.id };
                }
                return null;
              }, "Replacement lease remained unavailable after releasing the terminal request lock");
              assert.ok(replacement); assert.equal(replacement.run.id, run.id);
              assert.notEqual(replacement.leaseId, lease.leaseId);
              first.completeLease(replacementOwner, replacement.leaseId, "CURRENT OUTPUT", [{ name: "current.txt", content: "CURRENT ARTIFACT" }]);
            }
            assert.equal(first.getRun(run.id, project)!.status, "completed");
            assert.equal(first.getRunArtifacts(run.id, project)!.artifacts.length, 3);
          } finally {
            await writer.query("ROLLBACK").catch(() => {}); await child?.stop(); await Promise.allSettled(pending);
            await writer.end(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
          }
        });
      });
    }
  }

  for (const boundary of ["stage lock", "event insert", "idempotent retry"] as const) {
    it(`rejects shadow results when the lease expires during ${boundary} over HTTP`, async context => {
      await runWithPostgresSystemScope(async () => {
        const suffix = randomUUID().slice(0, 8);
        const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-shadow-expiry-"));
        const first = store(`shadow-expiry-${suffix}`, artifacts);
        const writer = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
        const instance = `shadow-expiry-http-${suffix}`;
        let child: Awaited<ReturnType<typeof startCoordinatorProcess>> | undefined;
        const pending: Promise<unknown>[] = [];
        const project = `shadow-expiry-${suffix}`, model = project;
        let runId: string | undefined;
        try {
          await writer.connect();
          first.updateScheduler("parallel", 10);
          first.createProject({ id: project, name: project, homeRegion: cellRegion,
            allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
          const agent = first.createAgent({ name: "Primary", role: "Test", systemPrompt: "Fixture", model }, project);
          const worker = first.registerNode({ enrollmentToken: "test", name: model, platform: "test", models: [model],
            maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain,
            labels: { decisionShadow: "local_decision_shadow_v2", pool: project } });
          const shadow = normalizeDecisionShadowConfig({ mode: "shadow", profileJson: decisionProfileJson, timeoutMs: 1000,
            kind: "boolean", question: "Confirmed?", options: [
              { id: "no", description: "No", value: false }, { id: "yes", description: "Yes", value: true }] });
          const graph: ProcessGraph = { nodes: [
            { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} },
            { id: "agent", name: "Agent", type: "agent", position: { x: 200, y: 0 }, config: {
              agentId: String(agent.id), decisionShadow: shadow } },
            { id: "end", name: "End", type: "end", position: { x: 400, y: 0 }, config: {} },
          ], edges: [{ id: "a", source: "start", target: "agent", branch: "default" },
            { id: "b", source: "agent", target: "end", branch: "default" }] };
          const process = first.createProcess({ name: `Shadow expiry ${suffix}`, graph }, project);
          first.publishProcess(String(process.id), project);
          const run = first.startProcess(String(process.id), { input: "Synthetic source", priority: 100 }, project)!;
          runId = String(run.runId);
          const lease = first.leaseNext(worker.id)!; assert.ok(lease?.decisionShadow);
          assert.equal(lease.run.id, runId);
          const payload = { status: "unavailable", reason: "timeout" };
          const previous = boundary === "idempotent retry" ? first.recordDecisionShadow(worker.id, lease.leaseId, payload) : undefined;
          const readObservation = () => JSON.parse(String(first.db.prepare("SELECT activity_json FROM stages WHERE id = ?")
            .get(lease.stage.id)!.activity_json)).decisionShadowObservation;
          const events = () => first.db.prepare("SELECT id FROM events WHERE run_id = ? AND type = 'decision.shadow'").all(lease.run.id);
          child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, artifacts, {
            AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync", AGAT_DECISION_SHADOW_ENABLED: "true" }));
          const expires = Date.now() + 5_000;
          first.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run(new Date(expires).toISOString(), lease.leaseId);
          await writer.query("BEGIN");
          if (boundary === "event insert") await writer.query("LOCK TABLE events IN SHARE MODE");
          else await writer.query("SELECT id FROM stages WHERE id = $1 FOR UPDATE", [lease.stage.id]);
          const responsePromise = fetch(`http://127.0.0.1:${child.port}/api/v1/leases/${lease.leaseId}/decision-shadow`, {
            method: "POST", headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000),
          }).then(async response => ({ status: response.status, body: await response.json() as { error?: string } }))
            .then(value => ({ value }), error => ({ error }));
          pending.push(responsePromise);
          await eventually(async () => {
            await writer.query("SELECT pg_stat_clear_snapshot()");
            const waiting = await writer.query("SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
              [`agat-${instance}-system`]);
            if (!waiting.rows.length) return false;
            assert.match(waiting.rows[0].query, boundary === "event insert" ? /INSERT INTO events/ : /FOR UPDATE OF s/);
            return true;
          }, "The shadow HTTP request did not reach the intended PostgreSQL lock");
          assert.ok(Date.now() < expires, "The intended wait started after lease expiry");
          await delay(Math.max(0, expires - Date.now() + 50));
          await writer.query("ROLLBACK");
          const result = await within(responsePromise, 5_000, "Shadow request did not finish after releasing its SQL lock");
          assert.ok("value" in result, "The real HTTP request must return a response");
          const saved = readObservation(), eventCount = events().length;
          context.diagnostic(`After expiry at ${boundary}: HTTP ${result.value.status}, observation=${Boolean(saved)}, events=${eventCount}`);
          assert.equal(result.value.status, 400, "An expired lease must not acknowledge a shadow observation");
          assert.match(result.value.body.error ?? "", /Активная аренда не найдена/);
          assert.deepEqual(saved, previous); assert.equal(eventCount, previous ? 1 : 0);
          assert.equal(first.renewLease(worker.id, lease.leaseId), false);
          first.maintenanceTick(); first.heartbeatNode(worker.id, {});
          const replacement = await eventually(async () => first.leaseNext(worker.id),
            "Replacement shadow lease remained unavailable after maintenance");
          assert.ok(replacement);
          assert.notEqual(replacement.leaseId, lease.leaseId);
          assert.throws(() => first.recordDecisionShadow(worker.id, lease.leaseId, payload), /аренда/);
          const recovered = first.recordDecisionShadow(worker.id, replacement.leaseId, payload);
          assert.deepEqual(first.recordDecisionShadow(worker.id, replacement.leaseId, {}), recovered);
          if (previous) assert.deepEqual(recovered, previous);
          first.completeLease(worker.id, replacement.leaseId, "PRIMARY AFTER EXPIRY");
          assert.equal(first.getRun(runId, project)!.status, "completed");
          assert.equal((first.getRun(runId, project)!.stages as Array<{ output: string }>)[0]!.output, "PRIMARY AFTER EXPIRY");
          assert.equal(events().length, 1);
        } finally {
          await writer.query("ROLLBACK").catch(() => {}); await child?.stop(); await Promise.allSettled(pending);
          if (runId) first.cancelRun(runId, project);
          first.markWorkerPoolOffline(project); await writer.end(); first.close(); fs.rmSync(artifacts, { recursive: true, force: true });
        }
      });
    });
  }

  function processEnvCallerEvidence(): string | undefined {
    const raw = process.env.AGAT_CALLER_POSTGRES_EVIDENCE_DIR;
    if (!raw) return undefined;
    const base = fileURLToPath(new URL("../../../docs/private/", import.meta.url));
    const directory = path.resolve(raw), relative = path.relative(base, directory);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "Caller evidence must be private under docs/private");
    assert.ok(fs.lstatSync(directory).isDirectory() && !fs.lstatSync(directory).isSymbolicLink());
    return directory;
  }

  function callerFixture() {
    const suffix = randomUUID().slice(0, 8), project = `caller-${suffix}`;
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-caller-"));
    const first = store(`caller-parent-${suffix}`, artifacts);
    try {
    first.updateScheduler("parallel", 10);
    first.createProject({ id: project, name: project, homeRegion: cellRegion,
      allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
    const foreign = `${project}-other`;
    first.createProject({ id: foreign, name: foreign, homeRegion: cellRegion,
      allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
    const agent = first.createAgent({ name: "Primary", role: "Test", systemPrompt: "Fixture", model: project }, project);
    const worker = first.registerNode({ enrollmentToken: "test", name: project, platform: "test", models: [project],
      maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain,
      labels: { decisionShadow: "local_decision_shadow_v2", decisionCallerAccounting: DECISION_CALLER_ACCOUNTING, pool: project } });
    const shadow = normalizeDecisionShadowConfig({ mode: "shadow", profileJson: decisionProfileJson, timeoutMs: 1000,
      kind: "boolean", question: "Confirmed?", options: [
        { id: "no", description: "No", value: false }, { id: "yes", description: "Yes", value: true }] });
    const graph: ProcessGraph = { nodes: [
      { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} },
      { id: "agent", name: "Agent", type: "agent", position: { x: 200, y: 0 }, config: { agentId: String(agent.id), decisionShadow: shadow } },
      { id: "end", name: "End", type: "end", position: { x: 400, y: 0 }, config: {} },
    ], edges: [{ id: "a", source: "start", target: "agent", branch: "default" }, { id: "b", source: "agent", target: "end", branch: "default" }] };
    const process = first.createProcess({ name: `Caller accounting PostgreSQL ${suffix}`, graph }, project);
    first.publishProcess(String(process.id), project);
    const run = first.startProcess(String(process.id), { input: "Controlled caller fixture", priority: 100 }, project)!;
    const lease = first.leaseNext(worker.id)!; assert.ok(lease?.decisionShadow); assert.equal(lease.run.id, String(run.runId));
    const intent = { schemaVersion: DECISION_CALLER_ACCOUNTING, assignmentId: lease.decisionShadow.assignmentId };
    const payload = { status: "unavailable", reason: "timeout", callerTiming: {
      schemaVersion: "agat.decision.caller-timing.v1", clock: "monotonic", boundary: "local_http_call", durationMs: 1000 } };
    const activity = () => JSON.parse(String(first.db.prepare("SELECT activity_json FROM stages WHERE id=?").get(lease.stage.id)!.activity_json));
    const events = () => first.db.prepare("SELECT id FROM events WHERE run_id=? AND type='decision.shadow'").all(String(run.runId));
    const children: Awaited<ReturnType<typeof startCoordinatorProcess>>[] = [];
    return { first, project, foreign, worker, lease, intent, payload, activity, events, artifacts, suffix, runId: String(run.runId),
      nextLease: () => {
        const following = first.startProcess(String(process.id), { input: "Following caller fixture", priority: 100 }, project)!;
        const next = first.leaseNext(worker.id)!;
        assert.ok(next?.decisionShadow); assert.equal(next.run.id, String(following.runId));
        return { runId: String(following.runId), lease: next };
      },
      persist: (name: string, details: Record<string, unknown>) => {
        const raw = processEnvCallerEvidence();
        if (!raw) return;
        const file = path.join(raw, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ name, capturedAt: new Date().toISOString(), details, project, foreignProject: foreign,
          stage: first.db.prepare("SELECT id,run_id,status,attempt,node_id,lease_id,lease_expires_at,activity_json FROM stages WHERE id=?").get(lease.stage.id),
          trace: first.getRunTrace(String(run.runId), project), shadowEvents: events() }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      },
      child: async (instance: string, overrides: NodeJS.ProcessEnv = {}) => {
        const child = await startCoordinatorProcess(coordinatorProcessEnvironment(instance, artifacts,
          { AGAT_KNOWLEDGE_SEARCH_EXECUTION: "sync", AGAT_DECISION_SHADOW_ENABLED: "true", ...overrides }));
        children.push(child); return child;
      },
      post: (child: { port: number }, operation: "intent" | "return", body = operation === "intent" ? intent : payload) =>
        fetch(`http://127.0.0.1:${child.port}/api/v1/leases/${lease.leaseId}/decision-shadow${operation === "intent" ? "/intent" : ""}`, {
          method: "POST", headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
          body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
        }).then(async response => ({ status: response.status, body: await response.json() as Record<string, unknown> })),
      close: async () => { for (const child of children) assert.deepEqual(await child.stop(), { code: 0, signal: null });
        console.log(`AGAT_CALLER_POSTGRES_CLEANUP ${JSON.stringify({ pids: children.map(child => child.pid), closed: true })}`);
        first.cancelRun(String(run.runId), project);
        first.markWorkerPoolOffline(project); first.close(); fs.rmSync(artifacts, { recursive: true, force: true }); },
    };
    } catch (error) { first.close(); fs.rmSync(artifacts, { recursive: true, force: true }); throw error; }
  }

  for (const operation of ["intent", "return"] as const) for (const fault of ["disconnect", "withhold"] as const) {
    it(`real Python caller worker preserves primary and resumes after unknown ${operation} COMMIT (${fault})`, async context => {
      await runWithPostgresSystemScope(async () => {
        const f = callerFixture(), instance = `caller-worker-${f.suffix}`;
        const proxy = await interceptCallerAccountingCommit(systemUrl, `agat-${instance}-system`, false);
        let worker: ReturnType<typeof startObservedCallerWorker> | undefined;
        const backendCalls: Array<{ id: string; profileSha256: string }> = [], backendErrors: unknown[] = [];
        const backend = http.createServer((request, response) => {
          void (async () => {
            assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/decisions");
            const parts: Buffer[] = []; for await (const chunk of request) parts.push(Buffer.from(chunk));
            const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
            backendCalls.push({ id: body.id, profileSha256: String(request.headers["x-agat-decision-profile"]) });
            assert.ok(backendCalls.length <= 2, "Actual HTTP caller must not replay after an uncertain transaction");
            response.writeHead(503, { "content-type": "application/json" }); response.end(JSON.stringify({ error: "Controlled busy fixture" }));
          })().catch(error => { backendErrors.push(error); response.writeHead(500); response.end(); });
        });
        try {
          await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
          const address = backend.address(); assert.ok(address && typeof address === "object");
          const child = await f.child(instance, { AGAT_POSTGRES_URL: proxy.route(systemUrl), AGAT_POSTGRES_TENANT_URL: proxy.route(tenantUrl),
            ...(fault === "withhold" ? { AGAT_POSTGRES_CONNECT_TIMEOUT_MS: "500", AGAT_POSTGRES_STATEMENT_TIMEOUT_MS: "1000" } : {}) });
          worker = startObservedCallerWorker({ coordinator: `http://127.0.0.1:${child.port}`, token: f.worker.token,
            model: f.project, decisionUrl: `http://127.0.0.1:${address.port}`, operation });
          worker.send({ lease: f.lease });
          await eventually(async () => worker!.checkpoints().length === 1,
            `Actual caller did not reach its ${operation} checkpoint: ${worker.diagnostic()}`);
          assert.equal(worker.checkpoints()[0]!.phase, operation); proxy.arm(); worker.send({ continue: true });
          await within(Promise.race([proxy.committed, worker.closed.then(result => {
            throw new Error(`Caller worker exited before real COMMIT: ${JSON.stringify(result)} ${worker!.diagnostic()}`);
          })]), 5_000, "Actual Python caller did not reach the selected real COMMIT");
          const committed = f.activity();
          assert.equal(committed.decisionShadowCallerAccounting.assignments[0].intent, true);
          assert.equal(committed.decisionShadowCallerAccounting.assignments[0].returned !== null, operation === "return");
          assert.equal(backendCalls.length, operation === "return" ? 1 : 0);
          f.persist(`worker-${operation}-${fault}-before-ack`, { realSuccessfulCommitObserved: true, activityAtCommit: committed,
            workerPid: worker.pid, backendCalls: [...backendCalls] });
          if (fault === "disconnect") proxy.disconnect();
          await eventually(async () => worker!.completed().length === 1,
            `Caller did not preserve primary after its unknown COMMIT: ${worker.diagnostic()}`);
          const firstTrace = f.first.getRunTrace(f.runId, f.project)!;
          assert.equal(firstTrace.run && (firstTrace.run as any).stages[0].output, `PRIMARY ${f.runId}`);
          assert.equal((firstTrace.decisionCallerAccounting as any).stages[0].assignments[0].outcome,
            operation === "return" ? "returned" : "return_missing");
          const following = f.nextLease(); worker.send({ lease: following.lease });
          await eventually(async () => worker!.completed().length === 2,
            `Same caller process did not execute the following lease: ${worker.diagnostic()}`);
          worker.send({ stop: true }); assert.deepEqual(await worker.closed, { code: 0, signal: null });
          const observed = worker.result(); const leases = [f.lease.leaseId, following.lease.leaseId];
          assert.deepEqual(observed.completed, leases); assert.deepEqual(observed.primaryCalls, leases); assert.deepEqual(observed.liveThreads, []);
          const byLease = (id: string) => observed.requests.filter(r => r.path.startsWith(`/api/v1/leases/${id}/`));
          const firstRequests = byLease(f.lease.leaseId), nextRequests = byLease(following.lease.leaseId);
          assert.equal(firstRequests.filter(r => r.path.endsWith(operation === "intent" ? "/decision-shadow/intent" : "/decision-shadow") && r.status === 503).length, 1);
          assert.equal(firstRequests.filter(r => r.path.endsWith("/decision-shadow/intent")).length, 1);
          assert.equal(firstRequests.filter(r => r.path.endsWith("/decision-shadow")).length, operation === "return" ? 1 : 0);
          assert.ok([...firstRequests, ...nextRequests].every(r => !r.path.endsWith("/fail")));
          assert.equal(nextRequests.filter(r => r.path.endsWith("/decision-shadow/intent") && r.status === 200).length, 1);
          assert.equal(nextRequests.filter(r => r.path.endsWith("/decision-shadow") && r.status === 200).length, 1);
        assert.equal(observed.requests.filter(r => r.path.endsWith("/complete") && r.status === 200).length, 2);
        const renewals = observed.requests.filter(r => r.path.endsWith("/renew"));
        assert.ok(renewals.length >= 2);
        assert.ok(renewals.every(r => r.status === 204 && r.responseReceived), "Observe actual renewal HTTP 204 rather than a default success status");
        assert.ok(observed.requests.every(r => r.responseReceived && r.status !== null));
          const nextTrace = f.first.getRunTrace(following.runId, f.project)!;
          assert.equal((nextTrace.run as any).status, "completed"); assert.equal((nextTrace.run as any).stages[0].output, `PRIMARY ${following.runId}`);
          const returned = (nextTrace.decisionCallerAccounting as any).stages[0].assignments[0];
          assert.equal(returned.outcome, "returned"); assert.equal(returned.returned.reason, "busy");
          assert.ok(returned.returned.callerTiming.durationMs >= 0); assert.equal(backendCalls.length, operation === "return" ? 2 : 1);
          assert.equal(backendCalls.at(-1)!.id, following.lease.decisionShadow!.request.id);
          assert.ok(backendCalls.every(call => call.profileSha256 === f.lease.decisionShadow!.profileSha256));
          assert.deepEqual(proxy.errors, []); assert.deepEqual(backendErrors, []);
          f.persist(`worker-${operation}-${fault}-final`, { worker: observed, backendCalls, followingTrace: nextTrace,
            followingStage: f.first.db.prepare("SELECT id,run_id,status,attempt,node_id,lease_id,lease_expires_at,activity_json FROM stages WHERE id=?").get(following.lease.stage.id),
            primaryPreserved: true, followingLeaseCompleted: true, renewersAndWatchdogJoined: true });
          context.diagnostic(`Python caller ${operation}/${fault}: one HTTP 503, both primary completions HTTP 200, following caller returned, no duplicate backend calls or worker threads`);
        } finally {
          await worker?.stop(); await proxy.close(); await f.close(); backend.closeAllConnections();
          await new Promise<void>(resolve => backend.close(() => resolve()));
        }
      });
    });
  }

  it("caller accounting concurrent replicas allow one invocation and preserve return, restart and tenant RLS", async context => {
    await runWithPostgresSystemScope(async () => {
      const f = callerFixture(); let reopened: AgatStore | undefined;
      try {
        const a = await f.child(`caller-a-${f.suffix}`), b = await f.child(`caller-b-${f.suffix}`);
        const receipts = await Promise.all([f.post(a, "intent"), f.post(b, "intent")]);
        assert.deepEqual(receipts.map(r => r.status), [200, 200]);
        assert.deepEqual(receipts.map(r => r.body.mayInvoke).sort(), [false, true]);
        assert.equal(f.activity().decisionShadowCallerAccounting.assignments.length, 1);
        assert.equal(f.activity().decisionShadowCallerAccounting.assignments[0].intent, true);
        const observed = await f.post(b, "return"); assert.equal(observed.status, 200);
        assert.deepEqual(await f.post(a, "return"), observed); assert.equal(f.events().length, 1);
        const complete = await fetch(`http://127.0.0.1:${a.port}/api/v1/leases/${f.lease.leaseId}/complete`, {
          method: "POST", headers: { authorization: `Bearer ${f.worker.token}`, "content-type": "application/json" },
          body: JSON.stringify({ output: "PRIMARY caller accounting" }), signal: AbortSignal.timeout(15_000) });
        assert.equal(complete.status, 200); await complete.json();
        reopened = store(`caller-reopened-${f.suffix}`, f.artifacts);
        const trace = reopened.getRunTrace(f.runId, f.project)!;
        const ledger = (trace.decisionCallerAccounting as any).stages[0];
        assert.equal(ledger.coverage, "complete"); assert.equal(ledger.assignments[0].outcome, "returned");
        assert.deepEqual(ledger.assignments[0].returned.callerTiming, f.payload.callerTiming);
        assert.equal((reopened.getRun(f.runId, f.project)!.stages as any[])[0].output, "PRIMARY caller accounting");
        assert.deepEqual(reopened.getRunTrace(f.runId, f.project), f.first.getRunTrace(f.runId, f.project));
        assert.equal(reopened.getRunTrace(f.runId, f.foreign), null);
        enterPostgresTenantScope(f.foreign);
        assert.equal(reopened.db.prepare("SELECT activity_json FROM stages WHERE id=?").get(f.lease.stage.id), undefined);
        enterPostgresTenantScope(f.project);
        assert.equal(JSON.parse(String(reopened.db.prepare("SELECT activity_json FROM stages WHERE id=?").get(f.lease.stage.id)!.activity_json)).decisionShadowCallerAccounting.assignments[0].returned.status, "unavailable");
        f.persist("concurrent", { receipts, restartVerified: true, tenantIsolationVerified: true, primaryPreserved: true });
        context.diagnostic("Concurrent HTTP begin: permissions=false,true; one intent/return/event; restart and tenant RLS pass");
      } finally { await runWithPostgresSystemScope(async () => { reopened?.close(); await f.close(); }); }
    });
  });

  for (const boundary of ["stage lock", "duplicate intent", "return event insert"] as const) {
    it(`caller accounting rejects expiry during ${boundary} and rolls back caller state`, async context => {
      await runWithPostgresSystemScope(async () => {
        const f = callerFixture(), writer = new pg.Client({ connectionString: systemUrl, statement_timeout: 10_000 });
        const instance = `caller-expiry-${f.suffix}`; const pending: Promise<unknown>[] = [];
        try {
          await writer.connect(); const child = await f.child(instance);
          if (boundary !== "stage lock") f.first.beginDecisionShadow(f.worker.id, f.lease.leaseId, f.intent);
          const before = f.activity(); const expires = Date.now() + 5000;
          f.first.db.prepare("UPDATE stages SET lease_expires_at=? WHERE id=?").run(new Date(expires).toISOString(), f.lease.stage.id);
          await writer.query("BEGIN");
          if (boundary === "return event insert") await writer.query("LOCK TABLE events IN SHARE MODE");
          else await writer.query("SELECT id FROM stages WHERE id=$1 FOR UPDATE", [f.lease.stage.id]);
          const response = f.post(child, boundary === "return event insert" ? "return" : "intent"); pending.push(response);
          await eventually(async () => {
            await writer.query("SELECT pg_stat_clear_snapshot()");
            const waiting = await writer.query("SELECT query FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [`agat-${instance}-system`]);
            if (!waiting.rows.length) return false;
            assert.match(waiting.rows[0].query, boundary === "return event insert" ? /INSERT INTO events/ : /FOR UPDATE OF s/); return true;
          }, "Caller accounting HTTP request did not reach the real row/event lock");
          assert.ok(Date.now() < expires); await delay(Math.max(0, expires - Date.now() + 50)); await writer.query("ROLLBACK");
          const result = await within(response, 5000, "Caller accounting request did not finish after releasing the lock");
          assert.equal(result.status, 400); assert.match(String(result.body.error), /Активная аренда не найдена/);
          assert.deepEqual(f.activity(), before); assert.equal(f.events().length, 0);
          assert.equal(f.first.renewLease(f.worker.id, f.lease.leaseId), false);
          const expiredTrace = f.first.getRunTrace(f.runId, f.project)!;
          assert.equal((expiredTrace.run as any).stages[0].status, "running");
          assert.equal((expiredTrace.decisionAssignmentHistory as any).stages[0].assignments[0].outcome, "ended_without_observation");
          assert.equal((expiredTrace.decisionCallerAccounting as any).stages[0].assignments[0].outcome,
            boundary === "stage lock" ? "no_intent_recorded" : "return_missing");
          assert.deepEqual(f.activity(), before);
          f.persist(`expiry-${boundary.replaceAll(" ", "-")}`, { http: result, activityBefore: before, activityUnchanged: true,
            sqlWaitPastExpiryVerified: true, readonlyExpiredOwnershipVerified: true });
          context.diagnostic(`Caller ${boundary}: real SQL wait past expiry; HTTP 400; caller history/observation/event unchanged`);
        } finally { await writer.query("ROLLBACK").catch(() => {}); await f.close(); await Promise.allSettled(pending); await writer.end(); }
      });
    });
  }

  for (const operation of ["intent", "return"] as const) for (const fault of ["disconnect", "withhold"] as const) {
    it(`caller accounting preserves committed ${operation} after lost COMMIT acknowledgement (${fault})`, async context => {
      await runWithPostgresSystemScope(async () => {
        const f = callerFixture(), instance = `caller-commit-${f.suffix}`;
        if (operation === "return") f.first.beginDecisionShadow(f.worker.id, f.lease.leaseId, f.intent);
        const proxy = await interceptCallerAccountingCommit(systemUrl, `agat-${instance}-system`);
        const pending: Promise<unknown>[] = [];
        try {
          const child = await f.child(instance, { AGAT_POSTGRES_URL: proxy.route(systemUrl), AGAT_POSTGRES_TENANT_URL: proxy.route(tenantUrl),
            ...(fault === "withhold" ? { AGAT_POSTGRES_CONNECT_TIMEOUT_MS: "500", AGAT_POSTGRES_STATEMENT_TIMEOUT_MS: "1000" } : {}) });
          const response = f.post(child, operation); pending.push(response);
          await within(Promise.race([proxy.committed, response.then(r => { throw new Error(`Caller HTTP ${r.status} returned before real COMMIT`); })]), 5000,
            "Caller fault fixture did not retain a real successful COMMIT acknowledgement");
          const committed = f.activity(); assert.equal(committed.decisionShadowCallerAccounting.assignments[0].intent, true);
          assert.equal(committed.decisionShadowCallerAccounting.assignments[0].returned !== null, operation === "return");
          assert.equal(f.events().length, operation === "return" ? 1 : 0);
          f.persist(`commit-${operation}-${fault}-before-ack`, { realSuccessfulCommitObserved: true, activityAtCommit: committed });
          if (fault === "disconnect") proxy.disconnect();
          const result = await within(response, fault === "withhold" ? 5000 : 2500, "Lost caller COMMIT acknowledgement did not yield a bounded response");
          assert.equal(result.status, 503); assert.match(String(result.body.error), /COMMIT/);
          assert.deepEqual(f.activity(), committed);
          if (operation === "intent") assert.equal(f.first.beginDecisionShadow(f.worker.id, f.lease.leaseId, f.intent).mayInvoke, false);
          else assert.deepEqual(f.first.recordDecisionShadow(f.worker.id, f.lease.leaseId, f.payload), committed.decisionShadowObservation);
          assert.deepEqual(f.activity(), committed); assert.equal(f.events().length, operation === "return" ? 1 : 0);
          f.first.completeLease(f.worker.id, f.lease.leaseId, "PRIMARY after unknown COMMIT");
          assert.equal((f.first.getRun(f.runId, f.project)!.stages as any[])[0].output, "PRIMARY after unknown COMMIT");
          const ledger = (f.first.getRunTrace(f.runId, f.project)!.decisionCallerAccounting as any).stages[0];
          assert.equal(ledger.assignments[0].outcome, operation === "return" ? "returned" : "return_missing");
          assert.deepEqual(proxy.errors, []);
          f.persist(`commit-${operation}-${fault}-final`, { http: result, activityAtCommit: committed, primaryPreserved: true, noDuplicateVerified: true });
          context.diagnostic(`Caller ${operation}/${fault}: successful COMMIT independently visible; HTTP 503; no duplicate; primary preserved`);
        } catch (error) { context.diagnostic(`Caller accounting COMMIT scenario ${operation}/${fault} failed`); throw error; }
        finally { await proxy.close(); await f.close(); await Promise.allSettled(pending); }
      });
    });
  }

  it("persists one shadow observation across replicas and restart with tenant RLS and unchanged primary output", () => {
    runWithPostgresSystemScope(() => {
      const suffix = randomUUID().slice(0, 8);
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-shadow-"));
      let first = store(`shadow-a-${suffix}`, artifacts);
      const second = store(`shadow-b-${suffix}`, artifacts);
      try {
        const projectId = `shadow-${suffix}`;
        const foreignProjectId = `shadow-other-${suffix}`;
        for (const id of [projectId, foreignProjectId]) first.createProject({ id, name: id,
          homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        first.updateScheduler("parallel", 10);
        const modelName = `shadow-primary-${suffix}`;
        const agent = first.createAgent({ name: "Primary", role: "Test", systemPrompt: "Fixture",
          model: modelName }, projectId);
        const worker = first.registerNode({ enrollmentToken: "test", name: `shadow-worker-${suffix}`, platform: "test",
          models: [modelName], maxConcurrency: 1, region: cellRegion, residencyDomain: cellResidencyDomain,
          labels: { decisionShadow: "local_decision_shadow_v1" } });
        const profile = { schemaVersion: "agat.decision.v1", runtimeVersion: "test-only",
          model: { repository: "postgres-fixture", revision: "fixture", artifactSha256: "1".repeat(64),
            tokenizerSha256: "2".repeat(64), implementationSha256: "3".repeat(64), promptVersion: "fixture",
            backend: "fixture", quantization: "none" },
          policy: { id: "test", minProbability: 0.8, minMargin: 0.1, sha256: "4".repeat(64) },
          calibration: { status: "uncalibrated", temperature: 1, semantics: "softmax_over_allowed_options" } };
        const shadow = normalizeDecisionShadowConfig({ mode: "shadow", profileJson: JSON.stringify(profile), timeoutMs: 1000,
          kind: "boolean", question: "Confirmed?", options: [
            { id: "no", description: "No", value: false }, { id: "yes", description: "Yes", value: true }] });
        const graph: ProcessGraph = { nodes: [
          { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} },
          { id: "agent", name: "Agent", type: "agent", position: { x: 200, y: 0 }, config: {
            agentId: String(agent.id), decisionShadow: shadow } },
          { id: "end", name: "End", type: "end", position: { x: 400, y: 0 }, config: {} },
        ], edges: [{ id: "a", source: "start", target: "agent", branch: "default" },
          { id: "b", source: "agent", target: "end", branch: "default" }] };
        const process = first.createProcess({ name: "Shadow PostgreSQL", graph }, projectId);
        first.publishProcess(String(process.id), projectId);
        const preflight = second.preflightProcess(String(process.id), { version: 1 }, projectId)!;
        assert.equal(preflight.runnableNow, true);
        assert.match(preflight.notices.join("\n"), /Совместимый профиль локальной проверки заявлен/);
        assert.equal(second.preflightProcess(String(process.id), { version: 1 }, foreignProjectId), null);
        const instance = first.startProcess(String(process.id), { input: "Private fixture state", priority: 100 }, projectId)!;
        const lease = second.leaseNext(worker.id)!;
        assert.ok(lease?.decisionShadow);
        assert.equal(lease.run.id, String(instance.runId));
        const probability = 1 / (1 + Math.exp(-3));
        const response = { ...profile, mode: "shadow", id: lease.stage.id, inputSha256: lease.decisionShadow.inputSha256,
          status: "ok", reason: "accepted", selectedOptionId: "no", value: false, selectedProbability: probability,
          margin: 2 * probability - 1, inputTokens: 20, generatedTokens: 0, durationMs: 1,
          distribution: [{ id: "no", probability, logit: 3 }, { id: "yes", probability: 1 - probability, logit: 0 }] };
        const saved = first.recordDecisionShadow(worker.id, lease.leaseId, { result: response });
        assert.equal(saved.status, "ok"); assert.equal(saved.result?.value, false);
        assert.deepEqual(second.recordDecisionShadow(worker.id, lease.leaseId, { result: {} }), saved);
        first.close();
        first = store(`shadow-restarted-${suffix}`, artifacts);
        assert.deepEqual(first.recordDecisionShadow(worker.id, lease.leaseId, {}), saved);
        second.completeLease(worker.id, lease.leaseId, "PRIMARY OUTPUT");
        const runId = String(instance.runId);
        const trace = first.getRunTrace(runId, projectId)!;
        assert.equal(first.getRun(runId, projectId)!.status, "completed");
        assert.deepEqual(first.preflightProcess(String(process.id), { version: 1 }, projectId)!.notices, preflight.notices);
        assert.equal((first.getRun(runId, projectId)!.stages as Array<Record<string, unknown>>)[0]!.output, "PRIMARY OUTPUT");
        assert.equal((trace.decisionObservations as unknown[]).length, 1);
        assert.equal((trace.events as Array<Record<string, unknown>>).filter((e) => e.type === "decision.shadow").length, 1);
        assert.equal(second.getRunTrace(runId, foreignProjectId), null);
        enterPostgresTenantScope(foreignProjectId);
        assert.equal(second.db.prepare("SELECT activity_json FROM stages WHERE id = ?").get(lease.stage.id), undefined);
        enterPostgresTenantScope(projectId);
        const row = second.db.prepare("SELECT activity_json FROM stages WHERE id = ?").get(lease.stage.id)!;
        assert.equal(JSON.parse(String(row.activity_json)).decisionShadowObservation.status, "ok");
      } finally {
        runWithPostgresSystemScope(() => { first.close(); second.close(); });
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("decision cohort preserves one repeatable read snapshot across replica changes and tenant RLS", () => {
    runWithPostgresSystemScope(() => {
      const suffix = randomUUID().slice(0, 8);
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-cohort-"));
      const first = store(`cohort-a-${suffix}`, artifacts); const second = store(`cohort-b-${suffix}`, artifacts);
      const prepare = first.db.prepare.bind(first.db);
      try {
        const project = `cohort-${suffix}`; const foreign = `cohort-other-${suffix}`;
        for (const id of [project, foreign]) first.createProject({ id, name: id, homeRegion: cellRegion,
          allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        const agent = first.createAgent({ name: "Snapshot fixture", role: "Test", systemPrompt: "PRIVATE_PROMPT", model: `cohort-${suffix}` }, project);
        const graph: ProcessGraph = { nodes: [
          { id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} },
          { id: "work", name: "Agent", type: "agent", position: { x: 100, y: 0 }, config: { agentId: String(agent.id),
            decisionShadow: normalizeDecisionShadowConfig({ mode: "shadow", profileJson: decisionProfileJson, timeoutMs: 1000,
              kind: "boolean", question: "PRIVATE_QUESTION", options: [{ id: "no", description: "No", value: false }, { id: "yes", description: "Yes", value: true }] }) } },
          { id: "end", name: "End", type: "end", position: { x: 200, y: 0 }, config: {} },
        ], edges: [{ id: "a", source: "start", target: "work", branch: "default" }, { id: "b", source: "work", target: "end", branch: "default" }] };
        const process = String(first.createProcess({ name: "Snapshot", graph }, project).id); first.publishProcess(process, project);
        const instance = first.startProcess(process, { input: "PRIVATE_INPUT" }, project)!;
        const scope = { processVersion: 1, startAt: "2026-09-29T00:00:00.000Z", endAt: "2026-09-30T00:00:00.000Z" };
        first.db.prepare("UPDATE process_instances SET created_at = ? WHERE id = ?").run(scope.startAt, String(instance.id));
        const stage = first.db.prepare("SELECT id, status FROM stages WHERE run_id = ?").get(String(instance.runId))!;
        enterPostgresTenantScope(project);
        first.db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          const settings = first.db.prepare("SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only").get()!;
          assert.equal(settings.isolation, "repeatable read"); assert.equal(settings.read_only, "on");
          assert.throws(() => first.db.prepare("UPDATE stages SET status = 'failed' WHERE id = ?").run(String(stage.id)), /read.only/i);
        } finally { first.db.exec("ROLLBACK"); }
        let changed = false;
        first.db.prepare = sql => {
          if (sql.includes("FROM stages s JOIN process_instances")) {
            assert.equal(changed, false); changed = true;
            second.db.prepare("UPDATE stages SET status = 'failed' WHERE id = ?").run(String(stage.id));
            second.db.prepare("UPDATE process_instances SET created_at = ? WHERE id = ?").run(scope.endAt, String(instance.id));
          }
          return prepare(sql);
        };
        const snapshot = first.getDecisionShadowCohort(process, scope, project)!;
        first.db.prepare = prepare;
        assert.equal(changed, true); assert.equal(snapshot.counts.instances, 1); assert.equal(snapshot.counts.storedStages, 1);
        assert.equal(snapshot.traces[0]!.decisionStageInventory.stages[0]!.stageStatus, stage.status);
        assert.equal(second.db.prepare("SELECT status FROM stages WHERE id = ?").get(String(stage.id))!.status, "failed");
        assert.equal(first.getDecisionShadowCohort(process, scope, project)!.counts.instances, 0);
        assert.ok(!JSON.stringify(snapshot).includes("PRIVATE_INPUT") && !JSON.stringify(snapshot).includes("PRIVATE_QUESTION"));
        enterPostgresTenantScope(foreign);
        assert.equal(first.getDecisionShadowCohort(process, scope, project), null);
      } finally {
        first.db.prepare = prepare;
        runWithPostgresSystemScope(() => { first.close(); second.close(); });
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("streams large valid RAG vectors, preserves cursor snapshots and rolls back failures across replicas", () => {
    runWithPostgresSystemScope(() => {
      const suffix = randomUUID().slice(0, 8);
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-rag-stream-"));
      const first = store(`rag-stream-a-${suffix}`, artifacts);
      const second = store(`rag-stream-b-${suffix}`, artifacts);
      try {
        const projectId = `rag-stream-${suffix}`;
        const foreignProjectId = `rag-stream-other-${suffix}`;
        for (const id of [projectId, foreignProjectId]) first.createProject({ id, name: id,
          homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        const model = `rag-stream-fixture-${suffix}`;
        const agent = first.createAgent({ name: "RAG fixture", role: "Test", systemPrompt: "Fixture", model }, projectId);
        const node = first.registerNode({ enrollmentToken: "test", name: model, platform: "test",
          models: [model], embeddingModels: [model], maxConcurrency: 1, region: cellRegion,
          residencyDomain: cellResidencyDomain }).id;
        const collection = (name: string) => String(first.createKnowledgeCollection({ name, embeddingModel: model,
          chunkSize: 400, chunkOverlap: 0, topK: 1 }, projectId).id);
        const large = collection("Wide vectors");
        const small = collection("Small query");
        const document = first.ingestKnowledgeDocument(large, { name: "Synthetic repeated chunks",
          content: "A".repeat(500 * 400) }, projectId);
        assert.equal(document.chunkCount, 500);
        first.ingestKnowledgeDocument(small, { name: "One chunk", content: "Synthetic separate source." }, projectId);
        const vector = Array<number>(4096).fill(1 / 3);
        const embeddingJson = JSON.stringify(vector);
        assert.ok(Buffer.byteLength(embeddingJson) * 500 > 32 * 1024 * 1024,
          "the valid candidate set must exceed the bridge's single-response limit");
        for (let lease; (lease = first.leaseKnowledgeEmbedding(node));) {
          second.completeKnowledgeEmbedding(node, lease.leaseId,
            lease.chunks.map(chunk => ({ chunkId: chunk.id, embedding: vector })));
        }

        // Change a row beyond the first FETCH batch through another connection.
        // The cursor must continue to return the original SELECT snapshot.
        first.db.exec("BEGIN");
        const snapshot = first.db.prepare("SELECT ordinal, content FROM knowledge_chunks WHERE document_id = ? ORDER BY ordinal")
          .iterate(String(document.id));
        assert.equal(snapshot.next().value!.ordinal, 0);
        second.db.prepare("UPDATE knowledge_chunks SET content = 'concurrent fixture update' WHERE document_id = ? AND ordinal = 499")
          .run(String(document.id));
        const remaining = [...snapshot];
        assert.equal(remaining.length, 499);
        assert.equal(remaining[498]!.content, "A".repeat(400));
        first.db.exec("COMMIT");
        second.db.prepare("UPDATE knowledge_chunks SET content = ? WHERE document_id = ? AND ordinal = 499")
          .run("A".repeat(400), String(document.id));

        const openCursors = () => Number(first.db.prepare("SELECT COUNT(*) AS count FROM pg_cursors WHERE name LIKE 'agat_cursor_%'").get()!.count);
        const selected = first.db.prepare("SELECT * FROM knowledge_chunks WHERE collection_id = ? ORDER BY ordinal");
        assert.ok(selected.rankKnowledgeCandidates);
        assert.throws(() => selected.rankKnowledgeCandidates!({ vector, topK: 1 }, large), /открытую transaction/);
        first.db.exec("BEGIN");
        const ranked = selected.rankKnowledgeCandidates!({ vector, topK: 20 }, large);
        assert.equal(ranked.length, 20);
        assert.ok(ranked.every(hit => hit.score === 1 && !("embedding_json" in hit.candidate)));
        assert.equal(openCursors(), 0, "ranking closes its worker-owned cursor before returning metadata");
        const precise = first.db.prepare(`SELECT n AS id, 2 AS embedding_dimensions,
          CASE WHEN n = 12 THEN '[1,1]' ELSE '[1,' || (1 + n::double precision * 1e-9)::text || ']' END AS embedding_json
          FROM generate_series(1,12) n ORDER BY n`)
          .rankKnowledgeCandidates!({ vector: [1, 0], topK: 8 });
        assert.equal(precise[0]!.candidate.id, 12, "worker transport preserves the float64 winner");
        assert.ok(precise[0]!.score > precise[1]!.score);
        assert.throws(() => first.db.prepare(`SELECT n, 2 AS embedding_dimensions, '[1,0]' AS embedding_json
          FROM generate_series(1,5001) n ORDER BY n`).rankKnowledgeCandidates!({ vector: [1, 0], topK: 1 }), /Лимит локального retrieval.*5000/);
        assert.equal(openCursors(), 0, "capacity failure releases the worker cursor");
        first.db.exec("ROLLBACK");
        first.db.exec("BEGIN");
        assert.throws(() => first.db.prepare(`SELECT n, 1 / (129 - n) AS value,
          2 AS embedding_dimensions, '[1,0]' AS embedding_json FROM generate_series(1,130) n`)
          .rankKnowledgeCandidates!({ vector: [1, 0], topK: 1 }), /division by zero/);
        first.db.exec("ROLLBACK");
        assert.equal(openCursors(), 0);
        first.db.exec("BEGIN");
        for (const row of first.db.prepare("SELECT n FROM generate_series(1, 130) AS n").iterate()) {
          assert.equal(row.n, 1);
          break;
        }
        assert.equal(openCursors(), 0, "early loop exit closes the cursor before commit");
        first.db.exec("COMMIT");
        first.db.exec("BEGIN");
        assert.throws(() => [...first.db.prepare("SELECT n, 1 / (129 - n) AS value FROM generate_series(1, 130) AS n").iterate()],
          /division by zero/, "a later FETCH error must not be hidden by CLOSE on an aborted transaction");
        first.db.exec("ROLLBACK");
        assert.equal(openCursors(), 0);

        const run = first.createRun({ name: "Streamed RAG", input: "Synthetic query", agentIds: [String(agent.id)],
          approvalRequired: false, knowledgeCollectionIds: [large, small] }, projectId);
        const lease = second.leaseNext(node)!;
        assert.equal(lease.run.id, run.id);
        const query = (id: string) => ({ embeddingModel: model, collectionIds: [id], vector, topK: 1 });
        const result = first.searchKnowledge(node, lease.leaseId, { queries: [query(large)] });
        assert.equal(result.hits.length, 1);
        assert.equal(result.hits[0]!.marker, "K1");
        assert.equal(result.hits[0]!.score, 1);
        assert.equal(result.hits[0]!.provenance.documentId, document.id);
        // Corrupt a late candidate that need not belong to topK. It must still
        // be validated, and the successful first query must not be persisted.
        second.db.prepare("UPDATE knowledge_chunks SET embedding_json = 'broken', embedded_at = '2020-01-01T00:00:00.000Z' WHERE document_id = ? AND ordinal = 0")
          .run(String(document.id));
        assert.throws(() => first.searchKnowledge(node, lease.leaseId, { queries: [query(small), query(large)] }),
          /Индекс embeddings содержит повреждённый вектор/);
        assert.equal(first.getRunKnowledgeSources(run.id, projectId)!.length, 1);
        assert.equal((first.getRunTrace(run.id, projectId)!.events as Array<{ type: string }>).filter(e => e.type === "knowledge.retrieved").length, 1);
        assert.equal(openCursors(), 0);
        second.db.prepare("UPDATE knowledge_chunks SET embedding_json = ? WHERE document_id = ? AND ordinal = 0")
          .run(embeddingJson, String(document.id));
        const recovered = second.searchKnowledge(node, lease.leaseId, { queries: [query(small), query(large)] });
        assert.deepEqual(recovered.hits.map(hit => hit.marker), ["K2", "K3"]);
        assert.equal(first.getRunKnowledgeSources(run.id, projectId)!.length, 3);
        second.completeLease(node, lease.leaseId, "Synthetic primary output");

        enterPostgresTenantScope(foreignProjectId);
        first.db.exec("BEGIN");
        assert.deepEqual([...first.db.prepare("SELECT id FROM knowledge_chunks WHERE collection_id = ?").iterate(large)], []);
        assert.deepEqual(selected.rankKnowledgeCandidates!({ vector, topK: 1 }, large), []);
        first.db.exec("COMMIT");
        enterPostgresTenantScope(projectId);
        first.db.exec("BEGIN");
        assert.equal([...first.db.prepare("SELECT id FROM knowledge_chunks WHERE collection_id = ?").iterate(large)].length, 500);
        first.db.exec("COMMIT");
      } finally {
        runWithPostgresSystemScope(() => { first.close(); second.close(); });
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    });
  });

  it("keeps large sanitized files out of process queries and recovers exact bytes on approval and replay", async () => {
    await runWithPostgresSystemScope(async () => {
      const project = `sanitize-${randomUUID().slice(0, 8)}`;
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-sanitation-"));
      const options = storeOptions(project, artifacts);
      const db = new AgatStore(":postgresql:", { ...options, postgres: { ...options.postgres!, responseBytes: 1_048_576 } });
      try {
        db.createProject({ id: project, name: project, homeRegion: cellRegion,
          allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain });
        const graph = getProcessTemplateCatalog().templates.find(template => template.id === "depersonalization")!.graph;
        const sanitizer = graph.nodes.find(node => node.type === "data_sanitization")!;
        const definition = db.createProcess({ name: project, graph }, project);
        db.publishProcess(String(definition.id), project);
        const source = "Код 📋 и адрес example@example.org";
        const prepared = await buildPreservedFileStart({
          files: [{ name: "sample.txt", contentBase64: Buffer.from(source).toString("base64") }],
          text: "", nodeId: sanitizer.id, config: sanitizer.config.sanitization!,
        });
        // Model a rendered document bigger than the response budget after base64 encoding.
        const payload = Buffer.alloc(800_000, "1234567");
        prepared.files.artifact.contentBase64 = payload.toString("base64");
        const instance = db.startProcess(String(definition.id), { input: prepared.input, resultDestination: "artifacts" },
          project, undefined, prepared.files)!;
        const list = db.listProcessInstances(100, project);
        assert.equal(list.length, 1);
        assert.equal(JSON.stringify(list).includes("contentBase64"), false);
        assert.equal(db.getProcessInstance(String(instance.id), "default"), null);
        const approve = (runId: string) => {
          assert.equal(db.listRunArtifacts(runId).length, 0);
          const stages = db.getRun(runId, project)!.stages;
          assert.ok(Array.isArray(stages));
          const approval = stages.find(stage => stage.kind === "approval");
          assert.ok(approval && typeof approval.id === "string");
          db.decideApproval(approval.id, true, project);
          const artifact = db.listRunArtifacts(runId).find(item => item.kind === "sanitized_file")!;
          const download = db.getArtifactDownload(String(artifact.id), project)!;
          assert.ok(fs.readFileSync(download.filePath).equals(payload));
        };
        approve(String(instance.runId));
        const replay = db.replayProcessInstance(String(instance.id), { mode: "safe" }, project)!;
        approve(String(replay.runId));
        assert.equal(db.listProcessInstances(100, project).length, 2);
      } finally { db.close(); fs.rmSync(artifacts, { recursive: true, force: true }); }
    });
  });

  it("rejects a tenant connection that resolves to the system BYPASSRLS role", () => {
    assert.throws(() => new PostgresDatabaseSync({
      systemUrl,
      tenantUrl: systemUrl,
      roleMode: "runtime",
      applicationName: "agat-role-separation-negative-test",
      poolMax: 1,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 5_000,
      statementTimeoutMs: 5_000,
      sslMode: "disable",
    }), /same actual role|одну фактическую роль/i);
  });

  it("keeps the runtime role DDL-free after a separate migration gate", () => {
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-ddl-free-"));
    const runtime = store(`ddl-free-${randomUUID().slice(0, 8)}`, artifacts);
    try {
      const profile = runtime.db.prepare(`
        SELECT has_schema_privilege(current_user, current_schema(), 'CREATE') AS schema_create
      `).get();
      assert.equal(profile?.schema_create, false);
      assert.throws(
        () => runtime.db.exec("CREATE TABLE forbidden_runtime_ddl(id TEXT PRIMARY KEY)"),
        /permission denied/i,
      );
      assert.throws(
        () => runtime.db.exec("CREATE TEMP TABLE forbidden_runtime_temp_ddl(id TEXT PRIMARY KEY)"),
        /permission denied/i,
      );
    } finally {
      runtime.close();
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("rejects a schema Job while a coordinator replica is active", async () => {
    const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-active-migration-"));
    const runtime = store(`active-migration-${randomUUID().slice(0, 8)}`, artifacts);
    try {
      await assert.rejects(
        migratePostgresSchemaAndAdmit(),
        /active coordinator replicas/,
      );
    } finally {
      runtime.close();
      fs.rmSync(artifacts, { recursive: true, force: true });
    }
  });

  it("rejects runtime startup after out-of-band schema drift", async () => {
    const connection = new pg.Client({ connectionString: migrationUrl, ssl: false });
    await connection.connect();
    try {
      await connection.query("CREATE TABLE schema_drift_probe(id TEXT PRIMARY KEY)");
      const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-schema-drift-"));
      try {
        assert.throws(
          () => store(`schema-drift-${randomUUID().slice(0, 8)}`, artifacts),
          /schema manifest drift/i,
        );
      } finally {
        fs.rmSync(artifacts, { recursive: true, force: true });
      }
    } finally {
      await connection.query("DROP TABLE IF EXISTS schema_drift_probe");
      await connection.end();
    }
  });

  it("explains the same queued stage after a capability change on another replica", () => {
    const scope = "queued-" + randomUUID().slice(0, 8);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-queue-"));
    const options = storeOptions(scope + "-b", root);
    const a = store(scope + "-a", root);
    const b = new AgatStore(":postgresql:", {...options, postgres: {...options.postgres!, responseBytes: 1_048_576}});
    try {
      a.createProject({id: scope, name: scope, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const tenant = <T>(read: () => T) => runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(scope);
        return read();
      });
      const model = scope + "-text", embedding = scope + "-vectors";
      const node = a.registerNode({name: scope, platform: "test", enrollmentToken: "fixture",
        region: cellRegion, residencyDomain: cellResidencyDomain, models: [model], embeddingModels: [embedding]});
      const source = String(a.createKnowledgeCollection({name: scope, embeddingModel: embedding}, scope).id);
      a.ingestKnowledgeDocument(source, {name: scope, content: "Fixture source."}, scope);
      const index = b.leaseKnowledgeEmbedding(node.id)!;
      b.completeKnowledgeEmbedding(node.id, index.leaseId, index.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
      const agent = a.createAgent({name: "Test " + scope, model, role: "Review", systemPrompt: "Review."}, scope);
      const run = a.createRun({name: scope, agentIds: [String(agent.id)], input: "Fixture", approvalRequired: false,
        priority: 100, knowledgeCollectionIds: [source]}, scope);
      // A project-scoped run read must also work with more than one
      // PostgreSQL response buffer of unrelated worker capabilities.
      const extra: string[] = [];
      const cursor = Number(a.db.prepare("SELECT MAX(id) AS last FROM events").get()!.last);
      try {
        const models = Array.from({length: 512}, (_, index) => scope + "-" + index + "-" + "x".repeat(126));
        for (let i = 0; i < 16; i++) {
          extra.push(a.registerNode({name: scope + "-list-" + i, platform: "test", enrollmentToken: "fixture",
            region: cellRegion, residencyDomain: cellResidencyDomain, models}).id);
        }
        assert.ok(Buffer.byteLength(JSON.stringify(models)) * extra.length > 1024 * 1024);
        assert.equal(b.getRun(run.id, scope)?.status, "queued");
        assert.equal((b.getOverview(scope).runs as Array<{id: string}>)[0]?.id, run.id);
        assert.equal((b.getRunTrace(run.id, scope)?.run as {id: string}).id, run.id);
        const registered = b.listEvents(cursor, 200, scope).filter(item => item.type === "node.registered");
        assert.deepEqual(registered.map(item => item.nodeId), extra);
        assert.equal(b.listEvents(registered.at(-1)!.id, 200, scope).length, 0);
      } finally {
        for (const id of extra) a.heartbeatNode(id, {}, {models: [scope + "-other"]});
      }
      // Even a single registration that fits the HTTP limit can expand
      // past the bridge limit when its models_json is encoded a second time.
      const many = Array.from({length: 8000}, (_, i) => String(i).padStart(5, "0") + "-" + "x".repeat(121));
      const registration = {name: scope + "-wide", models: many, enrollmentToken: "fixture", platform: "test",
        region: cellRegion, residencyDomain: cellResidencyDomain};
      assert.ok(Buffer.byteLength(JSON.stringify(registration)) < 1_048_576);
      assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(many))) > 1_048_576);
      const from = Number(a.db.prepare("SELECT MAX(id) AS last FROM events").get()!.last);
      const wide = a.registerNode(registration);
      try {
        tenant(() => {
          assert.equal(b.getRun(run.id, scope)?.status, "queued");
          const overview = b.getOverview(scope);
          const item = (overview.nodes as Array<{id: string; models: string[]}>).find(node => node.id === wide.id)!;
          assert.deepEqual(item.models, many);
          // Global registration events stay outside the project RLS scope.
          assert.deepEqual(b.listEvents(from, 10, scope), []);
        });
        const events = b.listEvents(from, 10, scope);
        assert.deepEqual(events.map(e => e.nodeId), [wide.id]);
        assert.deepEqual(events[0]!.data?.models, many);
      } finally { a.heartbeatNode(wide.id, {}, {models: [scope + "-other"]}); }
      const first = tenant(() => b.getRun(run.id, scope))!;
      const stageId = (first.stages as Array<{id: string}>)[0]!.id;
      assert.equal(first.queueHint, undefined);
      assert.equal(b.getRun(run.id, "default"), null);
      a.heartbeatNode(node.id, {}, {models: [model], embeddingModels: []});
      tenant(() => {
        const hint = {stageId, reason: "embeddings_missing"};
        assert.deepEqual(b.getRun(run.id, scope)?.queueHint, hint);
        assert.deepEqual((b.getRunTrace(run.id, scope)?.run as Record<string, unknown>).queueHint, hint);
        assert.deepEqual((b.getOverview(scope).runs as Array<Record<string, unknown>>)[0]?.queueHint, hint);
      });
      b.heartbeatNode(node.id, {}, {models: [model], embeddingModels: [embedding]});
      const neighbor = scope + "-other";
      a.createProject({id: neighbor, name: neighbor, homeRegion: cellRegion, allowedRegions: [cellRegion], residencyDomain: cellResidencyDomain});
      const elsewhere = String(a.createKnowledgeCollection({name: "Private", embeddingModel: embedding}, neighbor).id);
      a.ingestKnowledgeDocument(elsewhere, {name: "Private", content: "Private tenant data."}, neighbor);
      const other = a.leaseKnowledgeEmbedding(node.id)!;
      tenant(() => {
        assert.deepEqual(b.getRun(run.id, scope)?.queueHint, {stageId, reason: "worker_busy"});
        assert.equal(b.db.prepare("SELECT id FROM knowledge_collections WHERE id=?").get(elsewhere), undefined);
      });
      a.completeKnowledgeEmbedding(node.id, other.leaseId, other.chunks.map(c => ({chunkId: c.id, embedding: [1, 0]})));
      const refreshed = (tenant(() => a.getOverview(scope)).runs as Array<Record<string, unknown>>).find(item => item.id === run.id)!;
      assert.equal(refreshed.queueHint, undefined);
      assert.equal(refreshed.updatedAt, first.updatedAt);
      const lease = a.leaseNext(node.id)!;
      assert.equal(lease.run.id, run.id);
      assert.equal(b.leaseNext(node.id), null);
      assert.equal(b.getRun(run.id, scope)?.status, "running");
      a.completeLease(node.id, lease.leaseId, "Done.");
      assert.equal(b.getRun(run.id, scope)?.status, "completed");
    } finally {
      a.close();
      b.close();
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

  it("shares state between replicas, serializes project quota and enforces RLS", () => {
    const suffix = randomUUID().slice(0, 8);
    const region = cellRegion;
    const residencyDomain = cellResidencyDomain;
    const firstArtifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-a-"));
    const secondArtifacts = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pg-b-"));
    const first = store(`integration-a-${suffix}`, firstArtifacts);
    const second = store(`integration-b-${suffix}`, secondArtifacts);
    try {
      const projectId = `fleet-${suffix}`;
      const foreignProjectId = `foreign-${suffix}`;
      first.createProject({
        id: projectId,
        name: `Fleet ${suffix}`,
        homeRegion: region,
        allowedRegions: [region],
        residencyDomain,
        queueName: `queue-${suffix}`,
        maxQueuedTasks: 2,
        maxRunningTasks: 1,
      });
      first.createProject({
        id: foreignProjectId,
        name: `Foreign ${suffix}`,
        homeRegion: region,
        allowedRegions: [region],
        residencyDomain,
      });
      first.updateScheduler("parallel", 10);
      const firstRun = first.createRun({
        name: "replica-visible-a",
        input: "one",
        agentIds: ["collector"],
        approvalRequired: false,
        resultDestination: "artifacts",
      }, projectId);
      const secondRun = second.createRun({
        name: "replica-visible-b",
        input: "two",
        agentIds: ["collector"],
        approvalRequired: false,
      }, projectId);
      assert.ok(second.getRun(firstRun.id, projectId));
      assert.ok(first.getRun(secondRun.id, projectId));

      assert.throws(() => first.createRun({
        name: "quota-overflow",
        input: "three",
        agentIds: ["collector"],
        approvalRequired: false,
      }, projectId), /queue quota exceeded/i);

      const nodeA = first.registerNode({
        enrollmentToken: "test",
        name: `node-a-${suffix}`,
        platform: "Linux",
        models: [],
        maxConcurrency: 1,
        region,
        residencyDomain,
      });
      const nodeB = second.registerNode({
        enrollmentToken: "test",
        name: `node-b-${suffix}`,
        platform: "Linux",
        models: [],
        maxConcurrency: 1,
        region,
        residencyDomain,
      });
      const lease = first.leaseNext(nodeA.id);
      assert.ok(lease);
      assert.equal(lease.run.id, firstRun.id, `Quota fixture unexpectedly leased ${lease.run.name}`);
      assert.equal(second.leaseNext(nodeB.id), null, "project maxRunningTasks must hold across replicas");
      first.completeLease(nodeA.id, lease.leaseId, "replica artifact", [
        { name: "evidence.txt", mediaType: "text/plain", content: "persisted in PostgreSQL" },
      ]);
      const trace = second.getRunTrace(firstRun.id, projectId) as { artifacts?: Array<{ id: string }> };
      const artifact = trace.artifacts?.find((item) => item.id);
      assert.ok(artifact);
      const download = second.getArtifactDownload(artifact.id, projectId);
      assert.ok(download);
      assert.equal(download.filePath.startsWith(secondArtifacts), true);
      assert.equal(fs.readFileSync(download.filePath, "utf8").length > 0, true);
      const stage = first.db.prepare("SELECT stage_id FROM artifacts WHERE id = ?").get(artifact.id)!.stage_id;
      assert.ok(stage === null || typeof stage === "string");
      const adjacent = String(first.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(secondRun.id)!.id);
      const update = first.db.prepare("UPDATE artifacts SET project_id = ?, stage_id = ? WHERE id = ?");
      const hidden = () => {
        const list = second.getRunArtifacts(firstRun.id, projectId)!.artifacts;
        assert.ok(list.length > 0 && list.every(row => row.id !== artifact.id));
        assert.deepEqual(second.getRunTrace(firstRun.id, projectId)!.artifacts, list);
        assert.equal(second.getArtifactDownload(artifact.id, projectId), null);
      };
      try {
        for (const [owner, stageId] of [[foreignProjectId, stage], [projectId, adjacent]] as const) {
          update.run(owner, stageId, artifact.id);
          hidden();
          runWithPostgresSystemScope(() => { enterPostgresTenantScope(projectId); hidden(); });
          assert.equal(second.getArtifactDownload(artifact.id, foreignProjectId), null);
        }
      } finally { update.run(projectId, stage, artifact.id); }
      fs.unlinkSync(download.filePath);
      runWithPostgresSystemScope(() => {
        enterPostgresTenantScope(projectId);
        const restored = second.getArtifactDownload(artifact.id, projectId)!;
        assert.equal(restored.filePath, download.filePath);
        assert.ok(fs.readFileSync(restored.filePath).length > 0);
      });

      const snapshot = first.getFleetSnapshot(projectId);
      assert.equal((snapshot.cell as Record<string, unknown>).haReady, true);

      enterPostgresTenantScope(projectId);
      const visibleProjects = first.db.prepare("SELECT id FROM projects ORDER BY id").all();
      assert.deepEqual(visibleProjects.map((row) => row.id), [projectId]);
      const crossTenantUpdate = first.db.prepare("UPDATE projects SET name = ? WHERE id = ?")
        .run("forbidden", foreignProjectId);
      assert.equal(crossTenantUpdate.changes, 0);
      assert.equal(first.db.prepare("UPDATE projects SET name = name WHERE id = ?").run(projectId).changes, 1);
      assert.throws(
        () => first.db.prepare("UPDATE settings SET value = ? WHERE key = ?").run("unsafe", "scheduler_mode"),
        /permission denied/i,
        "tenant role must not mutate global control-plane tables",
      );
      for (const globalTrustTable of [
        "audit_export_outbox",
        "worker_runtime_attestation_challenges",
        "audit_export_dead_letters",
        "audit_export_retention_state",
      ]) {
        assert.throws(
          () => first.db.prepare(`SELECT * FROM ${globalTrustTable} LIMIT 1`).all(),
          /permission denied/i,
          `tenant role must not read ${globalTrustTable}`,
        );
      }
      runWithPostgresSystemScope(() => {
        const foreign = first.db.prepare("SELECT name FROM projects WHERE id = ?").get(foreignProjectId);
        assert.equal(foreign?.name, `Foreign ${suffix}`);
      });

      runWithPostgresSystemScope(() => {
        const claimedByFirst = first.claimAuditExportBatch(100);
        const claimedBySecond = second.claimAuditExportBatch(100);
        const firstIds = new Set(claimedByFirst.map((event) => Number(event.id)));
        assert.equal(claimedBySecond.some((event) => firstIds.has(Number(event.id))), false);
        first.completeAuditExport([...firstIds], null);
        second.completeAuditExport(claimedBySecond.map((event) => Number(event.id)), null);
      });
    } finally {
      runWithPostgresSystemScope(() => {
        first.close();
        second.close();
      });
      fs.rmSync(firstArtifacts, { recursive: true, force: true });
      fs.rmSync(secondArtifacts, { recursive: true, force: true });
    }
  });
});
