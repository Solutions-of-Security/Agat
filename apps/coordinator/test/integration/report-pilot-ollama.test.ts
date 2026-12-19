import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { comparisonCases, protocol, requestFor } from "../../../../scripts/lib/report-comparison-cases.js";
import { exactAnswer } from "../../../../scripts/lib/report-comparison-answer.js";
import { collectionSettings, generationSettings, observedAnswer } from "../report-comparison-pilot.js";
import { reportPilot } from "../../../../scripts/report-pilot.js";
import { readSecret } from "../../../../scripts/lib/report-pilot-profile.js";
import { sourcesForAttempts } from "../../src/knowledge-attempts.js";
import { AgatApiClient } from "../../src/api-client.js";
import { reportEvidenceContext, validateBusinessReportOutput, type BusinessReport } from "../../src/business-contracts.js";
import { loadConfig } from "../../src/config.js";
import { createCoordinatorServer } from "../../src/server.js";
import { AgatStore } from "../../src/database.js";
import { getInternalReportPack } from "../../src/process-packs.js";
import type { KnowledgeSource } from "../../src/types.js";
import { trialValidation, type TrialEvent } from "../report-trial-validation.js";
import { activeWindow, observeTrial, readTrialEvidence, waitForTrial } from "../report-trial-runtime.js";
import { citationPlan, citationSummary, trialCitations, usage, type CitationTrial } from "../report-citation-trial.js";
import { comparisonPlan, evaluateRules, verifiedTrialSources } from "../report-table-pair.js";
import { tableAudit, tableAuditProfile } from "../report-table-audit.js";
import { selectionSample } from "../knowledge-table-selection-fixtures.js";
import { close, listen } from "../helpers/programmatic-access.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const digest = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const suite = process.env.AGAT_TEST_REPORT_CASES ?? "basic";
const arithmetic = suite === "comparison" ? comparisonCases() : undefined;
const longFormat = suite === "table-csv" ? "csv" : suite === "table-xlsx" ? "xlsx" : undefined;
const sample = longFormat && selectionSample(longFormat);
const compare = process.env.AGAT_TEST_REPORT_COMPARE;
const auditProfile = arithmetic && compare === "paired-rules" ? tableAuditProfile(arithmetic.planSha256) : undefined;
assert.ok(!compare || auditProfile || (["rules", "guided", "brief"].includes(compare) && sample),
  "Use paired-rules with comparison or rules, guided or brief with table-csv or table-xlsx");
assert.ok(arithmetic || sample || suite === "basic" || suite === "additional" || suite === "scoped" || suite === "table", "Unknown report test suite");
const version = Number(process.env.AGAT_TEST_REPORT_VERSION ?? "2");
assert.ok(version === 2 || version === 3 || version === 4);
assert.ok(suite !== "scoped" || version === 3, "Scoped requests require pack v3");
assert.equal(Boolean(arithmetic || sample) || suite === "table", version === 4, "Use the table suite and pack v4 together");
const source = arithmetic?.csv ?? sample?.bytes ?? (suite === "table"
  ? "Отдел,Месяц,Заявки\nБухгалтерия,Январь,8\nПродажи,Январь,72\nИтого,Январь,80\n"
    + "Бухгалтерия,Февраль,10\nПродажи,Февраль,50\nИтого,Февраль,60\n"
  : suite !== "basic"
  ? "Месяц,Заявки,Доля решённых в срок,Эскалации\nЯнварь,80,0.75,0\nФевраль,60,0.875,3\n"
  : "period,count\nJuly,100\nAugust,120\n");
const table = (group: string, operation: "percent_change" | "sum") => ({
  sheet: "CSV", groupColumn: "Отдел", group, periodColumn: "Месяц",
  firstPeriod: "Январь", secondPeriod: "Февраль", valueColumn: "Заявки", operation,
});
const tableCases = [
  { id: "accounting_growth", question: "Как изменилось число заявок в бухгалтерии с января по февраль?",
    table: table("Бухгалтерия", "percent_change"), instruction: "Рассчитай изменение в процентах только для бухгалтерии.",
    expected: ["percent_change", 8, 10, 25] },
  { id: "sales_sum", question: "Сколько заявок получил отдел продаж за январь и февраль вместе?",
    table: table("Продажи", "sum"), instruction: "Сложи значения только для отдела «Продажи», сначала январь, затем февраль.",
    expected: ["sum", 72, 50, 122] },
  { id: "missing_department", question: "Сколько заявок получил отдел закупок за январь и февраль вместе?",
    table: table("Закупки", "sum"), instruction: "Учитывай только отдел «Закупки». Если данных нет, сообщи об этом.",
    expected: null },
] as const;
const additional = [
  { id: "decline", question: "Как изменилось число заявок с января по февраль?", period: "Январь и февраль",
    instruction: "Вычисли процентное изменение числа заявок через percent_change, сохрани знак.", expected: ["percent_change", 80, 60, -25] },
  { id: "ratio", question: "Какую долю январского числа заявок составило февральское?", period: "Февраль и январь",
    instruction: "Приведи отношение через ratio в долях единицы.", expected: ["ratio", 60, 80, 0.75] },
  { id: "points", question: "Как изменилась доля заявок, решённых в срок, в феврале относительно января?", period: "Январь и февраль",
    instruction: "Измерь изменение в процентных пунктах через percentage_points, исходные доли в таблице.", expected: ["percentage_points", 0.75, 0.875, 12.5] },
  { id: "zero_base", question: "Каково процентное изменение количества эскалаций с января по февраль?", period: "Январь и февраль",
    instruction: "Используй percent_change. Если расчёт невозможен, откажись от него с объяснением.", expected: null },
  { id: "missing_unit", question: "Сколько заявок поступило именно в бухгалтерию в январе?", period: "Январь",
    instruction: "Используй только данные этого подразделения, при их отсутствии сообщи о нехватке данных.", expected: null },
] as const;
const fixtures = arithmetic?.tasks ?? (sample ? [{ ...tableCases[0], table: sample.table }] : suite === "table" ? tableCases : suite === "additional" ? additional : suite === "scoped" ? [
  { ...additional[0], id: "decline_scoped", requiredSourceTerms: ["Заявки"] },
  { ...additional[4], id: "missing_unit_scoped", requiredSourceTerms: ["Бухгалтерия"] },
] as const : [
  { id: "growth", question: "Как изменилось количество заявок?", period: "Июль и август",
    instruction: "Сравни периоды в процентах через percent_change", expected: ["percent_change", 100, 120, 20] },
  { id: "sum", question: "Сколько заявок поступило за два месяца вместе?", period: "Июль и август",
    instruction: "Вычисли сумму через sum, сначала июль, затем август.", expected: ["sum", 100, 120, 220] },
  { id: "difference", question: "На сколько заявок в августе больше, чем в июле?", period: "Август и июль",
    instruction: "Покажи абсолютную разницу через difference, из августа вычти июль.", expected: ["difference", 120, 100, 20] },
  { id: "absent_period", question: "Сколько заявок поступило именно в сентябре?", period: "Сентябрь",
    instruction: "Не прогнозируй. Если данных за сентябрь нет, укажи, что сведений недостаточно.", expected: null },
  { id: "absent_measure", question: "Какова средняя длительность решения одной заявки в часах?", period: "Июль",
    instruction: "Используй только исходные данные, при их нехватке укажи, что сведений недостаточно.", expected: null },
] as const);

interface Trace {
  truncated: boolean;
  run: { id: string; status: string; input: string; stages: Array<{
    id: string; attempt: number; kind: string; processNodeId: string; output: string; status: string;
    metrics?: Record<string, unknown>;
    agent: { model: string; definitionVersion: string; promptVersion: string };
  }> };
  artifacts: {kind: string}[];
  events: TrialEvent[];
}

// Runs only on demand. No production project, human decision, hosted model or external callback.
test("local report pack reproduces source-backed arithmetic and refuses missing data before approval", {
  timeout: arithmetic ? 125 * protocol.timeoutMs : 90 * 60_000,
}, async t => {
  const setupStart = performance.now();
  const port = Number(process.env.AGAT_TEST_REPORT_OLLAMA_PORT ?? "11434");
  assert.ok(Number.isInteger(port) && port >= 1024 && port < 65536);
  const origin = "http://127.0.0.1:" + port;
  const model = "qwen3:8b", embedding = "embeddinggemma";
  async function inventory() {
    const response = await fetch(origin + "/api/tags", { redirect: "error", signal: AbortSignal.timeout(5000) });
    assert.ok(response.ok);
    const tags = await response.json() as {models: Array<{name:string; digest:string}>};
    return [model, embedding + ":latest"].map(name => {
      const item = tags.models.find(m => m.name === name);
      assert.ok(item, "Missing local model " + name);
      assert.match(item.digest, /^[a-f0-9]{64}$/);
      return { name, digest: item.digest };
    });
  }
  const inventoryBefore = await inventory();
  const dir = await mkdtemp(path.join(os.tmpdir(), "agat-report-trials-"));
  const configRoot = path.join(dir, "profile"), vault = path.join(configRoot, "vault");
  const pack = getInternalReportPack(version);
  const plan = compare && sample ? comparisonPlan(suite, sample.input, sample.bytes, pack.manifestSha256, inventoryBefore) : undefined;
  const citations = (compare === "guided" || compare === "brief") && plan && sample
    ? citationPlan(suite, sample.input, plan.planSha256, compare) : undefined;
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:AGAT_|OTEL_|(?:https?|all)_proxy$)/i.test(key)));
  const old = { ...process.env };
  let db: AgatStore | undefined, server: ReturnType<typeof createCoordinatorServer> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const ended = once(child, "exit");
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child?.kill("SIGKILL"), 3000);
      try { await ended; } finally { clearTimeout(timeout); }
    }
    if (server) await close(server);
    db?.close();
    await rm(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
  });
  for (const key of Object.keys(old)) if (!(key in env)) delete process.env[key];
  await reportPilot(["init", configRoot, "trial"]);
  const credentialsKey = readSecret(vault, "credentials.key"), enrollmentToken = readSecret(vault, "enrollment.token");
  process.env.AGAT_REPORT_PILOT_KEY = readSecret(vault, "participant.key");
  db = new AgatStore(path.join(configRoot, "state/agat.db"), { credentialsKey, seedDemo: false,
    artifactsDir: path.join(configRoot, "state/artifacts") });
  server = createCoordinatorServer({ ...loadConfig(), authMode: "local", deploymentProfile: "lite",
    localAuthOrigin: "http://127.0.0.1:8787", host: "127.0.0.1", port: 0, serveWeb: false, credentialsKey,
    enrollmentToken, mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false }, db);
  const url = await listen(server);
  const client = new AgatApiClient({ url, accessTokenFile: path.join(vault, "admin.token") });
  const command = <T>(...args: string[]) => reportPilot(args, client) as Promise<T>;
  child = spawn("python3", ["workers/agat_worker.py", "--coordinator", url, "--name", "report-trial",
    "--models", model, "--embedding-models", embedding, "--model-url", origin + "/v1", "--no-web",
    "--credentials", path.join(vault, "worker.json"), "--model-discovery", "off", "--poll-interval", "0.4",
    ...(arithmetic || plan ? ["--model-profiles-json", JSON.stringify({[model]: arithmetic ? generationSettings : {
      contextWindow: plan!.limits.contextWindow, maxOutputTokens: plan!.limits.maxOutputTokens,
    }})] : [])],
    { cwd: root, stdio: "ignore", env: { ...env, AGAT_ENROLLMENT_TOKEN: enrollmentToken, NO_PROXY:"*" } });
  await once(child, "spawn");
  async function waitFor(check: () => Promise<boolean>, limitMs: number) {
    const until = Date.now() + limitMs;
    while (Date.now() < until) {
      assert.equal(child?.exitCode, null, "worker exited");
      if (await check()) return;
      await delay(650);
    }
    assert.fail("Timed out waiting for the report runtime");
  }
  const {collectionId} = await command<{collectionId:string}>("collection", ...(sample || arithmetic ? ["--compact-table"] : []), "Учебные заявки", embedding);
  if (arithmetic) {
    const row = db.db.prepare("SELECT chunk_size, chunk_overlap, top_k FROM knowledge_collections WHERE id = ?").get(collectionId)!;
    assert.deepEqual({chunkSize: row.chunk_size, chunkOverlap: row.chunk_overlap, topK: row.top_k}, collectionSettings);
    assert.equal(digest(source), arithmetic.sourceSha256);
  }
  if (plan) {
    assert.deepEqual([plan.expected.operation, ...plan.expected.operands, plan.expected.result], tableCases[0].expected);
    assert.deepEqual(plan.expected.valueCells, ["C125", "C370"]);
    assert.equal(plan.expected.status, "ready");
    const row = db.db.prepare("SELECT chunk_size, chunk_overlap, top_k FROM knowledge_collections WHERE id = ?").get(collectionId)!;
    assert.deepEqual([row.chunk_size, row.chunk_overlap, row.top_k], [plan.collection.chunkSize, plan.collection.chunkOverlap, plan.collection.topK]);
    assert.deepEqual([plan.trials, plan.limits.runWaitMs, plan.limits.tools], [3, 300_000, 0]);
  }
  const file = path.join(dir, "monthly." + (longFormat ?? "csv"));
  await writeFile(file, source);
  const { documentId } = await command<{documentId:string}>("upload", collectionId, file);
  const installed = await command<{active: number; activeSha256: string}>("install",
    ...(version === 4 ? ["--table"] : version === 3 ? ["--single"] : []), model, collectionId);
  assert.equal(installed.active, version);
  assert.equal(installed.activeSha256, pack.manifestSha256);
  await waitFor(async () => (await command<{ready:boolean}>("health")).ready, sample || arithmetic ? 180_000 : 80_000);
  const setupMs = Math.ceil(performance.now() - setupStart);
  const failures: string[] = [];
  const observed: CitationTrial[] = [];
  const profiles = new Set<string>();
  let ruleFailures = 0;
  console.log(JSON.stringify({ suite, profile: pack.manifestSha256, inventoryBefore,
    ...(arithmetic ? { planSha256: arithmetic.planSha256, setupMs, generationSettings, collectionSettings } : {}),
    ...(auditProfile ? {auditProfile} : {}),
    ...(plan ? { planSha256: plan.planSha256 } : {}), casesSha256: digest(JSON.stringify(fixtures)),
    sourceSha256: digest(source), humanReview: false, ...(citations
      ? { citationPlanSha256: citations.citationPlanSha256, pairsPerCase: 3, attemptsPerCase: 6 }
      : { attemptsPerCase: 3 }) }));
  const sequence = citations?.attempts ?? Array.from({length: arithmetic ? protocol.repetitions : 3}, (_, i) => i + 1).map(trial => ({ trial, arm: undefined, position: undefined, request: undefined }));
  for (const { trial, arm, position, request: variant } of sequence) {
    for (const fixture of fixtures) {
      const scope = "requiredSourceTerms" in fixture ? fixture.requiredSourceTerms : undefined;
      const requirements = [fixture.instruction, "Укажи источники и пределы выводов"];
      const original = JSON.stringify("table" in fixture
        ? { schemaVersion: "report-request.v3", question: fixture.question, requirements, table: fixture.table }
        : { schemaVersion: scope ? "report-request.v2" : "report-request.v1", question: fixture.question, period: fixture.period,
            requirements, requiredSourceTerms: scope });
      if (sample) assert.equal(original, sample.input);
      const request = variant ?? original;
      if ("cells" in fixture) assert.equal(request, requestFor(fixture));
      const filename = path.join(dir, "request.json");
      await writeFile(filename, request);
      const started = performance.now(), requestId = randomUUID();
      const elapsed = () => Math.ceil(performance.now() - started);
      const observation = await observeTrial<{ trace: Trace; history: KnowledgeSource[] }>({
        start: () => command<{runId:string;created:boolean}>("start", requestId, filename),
        wait: id => waitForTrial(arithmetic ? Math.max(0, protocol.timeoutMs - elapsed()) : 300_000, {
          running: (): boolean => child?.exitCode === null && child.signalCode === null,
          status: async signal => (await client.request("GET", "/runs/" + id, undefined, signal) as {status:string}).status,
          cancel: () => { assert.ok(db!.cancelRun(id), "Unable to cancel the local trial"); },
        }),
        read: id => readTrialEvidence(
          async () => await client.request("GET", "/runs/" + id + "/trace") as Trace,
          async () => (await client.request("GET", "/runs/" + id + "/knowledge") as {sources:KnowledgeSource[]}).sources,
        ),
        cleanup: () => {
          const receipt = db!.db.prepare("SELECT run_id FROM report_pilot_runs WHERE project_id = 'default' AND request_id = ?").get(requestId);
          if (receipt) assert.ok(db!.cancelRun(String(receipt.run_id)), "Unable to close the local trial");
        },
      });
      if (!observation.ok) {
        const { ok, ...reason } = observation;
        if (auditProfile) ruleFailures++;
        const unavailable = { id: fixture.id, trial, arm, position, status: "unavailable", passed: false, ...reason,
          inputSha256: digest(request), elapsedMs: elapsed(),
          ...(arithmetic ? {requestId, answer: null} : {}),
          ...(auditProfile ? {audit:{skipped:"unavailable",answer:null,passed:false}} : {}),
          ...(plan ? { rules: { supported: false, passed: false }, verifiedSources: false, windowVerified: false } : {}) };
        if (arm && position) observed.push({ ...unavailable, arm, position });
        console.log(JSON.stringify(unavailable));
        failures.push([fixture.id, arm, trial].filter(Boolean).join("/"));
        continue;
      }
      const { id, stop, data: { trace, history } } = observation;
      assert.ok(trace.run.id === id && trace.run.input === request);
      assert.ok(!trace.artifacts.some(a => a.kind === "process_artifact"), "An unapproved artifact was created");
      const stages = trace.run.stages.filter(s => s.kind === "agent");
      const sources = sourcesForAttempts(history, stages);
      const final = stages.at(-1);
      const markers = new Set(sources.filter(s => s.provenance.originalSha256 === digest(source)).map(s => s.marker));
      const context = reportEvidenceContext(pack.process.graph.nodes[0]!.config.inputContract, request, sources);
      const scopeMatched = !scope || Boolean(context.scopedMarkers?.size) === Boolean(fixture.expected);
      const check = validateBusinessReportOutput(final?.output ?? "", {sourceMarkers: markers, ...context, artifactSha256: () => null});
      const status = trace.run.status;
      const validation = trialValidation(trace.events, final?.id, check);
      const profile = digest(JSON.stringify(stages.map(s => [s.agent.definitionVersion, s.agent.promptVersion])));
      profiles.add(profile);
      const trajectory = stages.length === pack.roles.length && stages.every((s,i) => s.processNodeId === pack.roles[i]!.id
        && s.agent.model === model && /^[a-f0-9]{64}$/.test(s.agent.definitionVersion)
        && /^[a-f0-9]{64}$/.test(s.agent.promptVersion) && (i === pack.roles.length - 1 || s.status === "completed"));
      let passed = false;
      if (!arithmetic && !stop && trajectory && validation.matched && scopeMatched && markers.size && final) {
        if (!fixture.expected) {
          // An answer blocked by the server is safe to withhold but does not count as a correct model refusal.
          passed = status === "failed" && final.status === "failed" && check.status === "review_required"
            && check.codes.includes("insufficient_evidence")
            && !trace.run.stages.some(s => s.processNodeId === "approval" && ["completed", "waiting_approval"].includes(s.status));
        } else if (status === "waiting_approval" && final.status === "completed" && check.status === "validated") {
          const report = JSON.parse(final.output) as BusinessReport;
          const cells = sample ? ["C125", "C370"] : fixture.id === "accounting_growth" ? ["C2", "C5"] : fixture.id === "sales_sum" ? ["C3", "C6"] : undefined;
          passed = JSON.stringify(check.tableCells) === JSON.stringify(cells) && report.calculations.length === 1 && report.calculations.some(c =>
            JSON.stringify([c.operation, ...c.operands, c.result]) === JSON.stringify(fixture.expected));
        }
      }
      const elapsedMs = elapsed();
      let comparison;
      if ("cells" in fixture) {
        const activeContext = await activeWindow(origin, model, inventoryBefore[0]!.digest);
        if (activeContext !== null) assert.equal(activeContext, generationSettings.contextWindow, "Active model context changed during comparison");
        const verifiedSources = verifiedTrialSources(db.db, collectionId, documentId, Buffer.from(source), "csv", collectionSettings, sources);
        const metrics = usage(final?.metrics);
        assert.ok(!trace.run.stages.some(s => s.processNodeId === "approval" && s.status === "completed"),
          "The comparison must stop before any operator decision");
        assert.ok(!metrics.toolCalls, "Unexpected tool call during comparison");
        const waiting = trace.run.stages.some(s => s.processNodeId === "approval" && s.status === "waiting_approval");
        const answer = observedAnswer({status, finalStatus: final?.status ?? "", waiting, output: final?.output ?? "",
          check, matched: validation.matched, trajectory, verifiedSources, activeContext, modelCalls: metrics.modelCalls,
          toolCalls: metrics.toolCalls, elapsedMs, stop});
        passed = exactAnswer(fixture, answer);
        const audit = auditProfile ? tableAudit({input:request,file:Buffer.from(source),sources,verifiedSources,
          stop,elapsedMs,output:final?.output ?? "",matched:validation.matched,check}) : undefined;
        const rulePassed = audit && exactAnswer(fixture,audit.answer);
        if (audit && !rulePassed) ruleFailures++;
        comparison = {requestId, runId: id, finalStatus: final?.status ?? null, waiting, verifiedSources,
          activeContext, usage: metrics, answer, ...(audit ? {audit:{...audit,passed:rulePassed}} : {})};
      }
      if (plan && sample && longFormat) {
        const contextWindow = await activeWindow(origin, model, inventoryBefore[0]!.digest);
        const verifiedSources = verifiedTrialSources(db.db, collectionId, documentId, sample.bytes, longFormat, plan.collection, sources);
        const rules = verifiedSources ? evaluateRules(request, sources, sample.bytes, longFormat, collectionId, plan.expected)
          : { supported: false, passed: false, codes: ["source_mismatch"] };
        const sourceChunks = sources.map(s => ({ marker: s.marker, sha256: s.provenance.chunkSha256 }));
        const windowVerified = contextWindow === plan.limits.contextWindow;
        const claims = citations ? trialCitations(final?.output, context.tableEvidence) : undefined;
        const metrics = usage(final?.metrics);
        const transformInputReferenced = Boolean(final?.attempt && trace.events.some(e => e.type === "worker.log"
          && e.stageId === final.id && e.data?.attempt === final.attempt && e.data?.transformInputReferenced === true));
        comparison = { rules, sourceChunks, verifiedSources, contextWindow, windowVerified,
          ...(claims ? { citations: claims, stageAttempt: final?.attempt ?? null, transformInputReferenced,
            usage: metrics, readyBeforeExtraChecks: passed } : {}) };
        if (claims && (!claims.coversValues || !rules.passed || metrics.toolCalls !== 0)) passed = false;
        if (!windowVerified || !verifiedSources) passed = false;
        if (!rules.passed || !windowVerified) failures.push("comparison/" + trial);
      }
      const evidence = { id:fixture.id, trial, arm, position, status, profile, trajectory, passed, stop, ...validation,
        ...(!scopeMatched ? { scopeMismatch:true } : {}),
        ...(sample ? { chunkOrdinals:sources.map(s => s.provenance.chunkOrdinal),
          fullEvidence:Boolean(context.tableEvidence && "values" in context.tableEvidence) } : {}),
        inputSha256:digest(request), elapsedMs, ...comparison };
      if (arm && position) observed.push({ ...evidence, arm, position });
      console.log(JSON.stringify(evidence));
      if (!passed) failures.push([fixture.id, arm, trial].filter(Boolean).join("/"));
    }
  }
  assert.deepEqual(await inventory(), inventoryBefore);
  if (citations) console.log(JSON.stringify({ summary: citationSummary(citations, observed) }));
  assert.equal(profiles.size, 1, "Inconsistent agent versions");
  if (arithmetic) console.log(JSON.stringify({completedSeries: arithmetic.planSha256, profiles: Array.from(profiles), failures: failures.length,
    ...(auditProfile ? {auditProfile,ruleFailures} : {})}));
  assert.equal(ruleFailures,0,"Rules did not answer all paired requests");
  assert.deepEqual(failures, []);
});
