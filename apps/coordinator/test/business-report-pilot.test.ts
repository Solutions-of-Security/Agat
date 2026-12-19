import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AgatApiClient, AgatApiError } from "../src/api-client.js";
import { AgatStore } from "../src/database.js";
import { loadConfig } from "../src/config.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { createCoordinatorServer } from "../src/server.js";
import { reportMetrics } from "../src/business-report-pilot.js";
import type { productUsageMetrics } from "../src/product-usage-metrics.js";
import { localModelUrl, reportPilot } from "../../../scripts/report-pilot.js";
import { readSecret } from "../../../scripts/lib/report-pilot-profile.js";

const status = (code: number) => (e: unknown) => e instanceof AgatApiError && e.status === code;

test("collection rejects missing and repeated options without any API request", async () => {
  let calls = 0;
  const client = new AgatApiClient({ url: "http://127.0.0.1:8787", accessToken: "test-only",
    fetcher: async () => { calls++; throw new Error("Unexpected request"); } });
  for (const args of [
    ["--compact-table", "Missing model"], ["--bad-option", "Approved CSV", "embed"], ["--bad-option", "embed"],
    ["--compact-table", "--compact-table", "embed"], ["name", "--bad-option"],
    ["--compact-table", "name", " --bad-option"], ["--compact-table", " ", "embed"],
  ]) await assert.rejects(reportPilot(["collection", ...args], client), /collection/);
  assert.equal(calls, 0);
});

for (const version of [2, 3, 4]) test(`local report pilot v${version} uses real files, durable decisions, rework, repeat, identity and verified restore`, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agat-pilot-"));
  const at = (name: string) => path.join(root, name);
  const profile = at("profile"), state = at("profile/state"), vault = at("profile/vault");
  const pack = getInternalReportPack(version);
  const pilot = <T>(...args: string[]) => reportPilot(args) as Promise<T>;
  let store: AgatStore | undefined, server: ReturnType<typeof createCoordinatorServer> | undefined;
  const previousKey = process.env.AGAT_REPORT_PILOT_KEY;
  const previousSample = process.env.AGAT_REPORT_USAGE_SAMPLE;
  const usage = "/process-packs/internal-report/usage";
  const stop = async () => {
    if (server) { server.closeAllConnections(); await new Promise<void>(done => server!.close(() => done())); server = undefined; }
    store?.close(); store = undefined;
  };
  const open = async (folder: string) => {
    const credentialsKey = readSecret(vault, "credentials.key");
    process.env.AGAT_REPORT_PILOT_KEY = readSecret(vault, "participant.key");
    store = new AgatStore(path.join(folder, "agat.db"), { seedDemo: false, credentialsKey, artifactsDir: path.join(folder, "artifacts") });
    store.updateModelRouterPolicy({ enabled: false });
    const config = { ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, authMode: "local" as const, credentialsKey,
      localAuthOrigin: "http://127.0.0.1:8787", oidcEnabled: false, mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false, localWorkerLauncherEnabled: false };
    server = createCoordinatorServer(config, store);
    await new Promise<void>((resolve, reject) => { server!.once("error", reject); server!.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address === "object");
    const url = "http://127.0.0.1:" + address.port;
    const admin = new AgatApiClient({ url, accessTokenFile: path.join(vault, "admin.token") });
    return { db: store, url, admin, command: <T>(...args: string[]) => reportPilot(args, admin) as Promise<T> };
  };
  try {
    await pilot("init", profile, "owner");
    assert.equal(statSync(path.join(vault, "admin.token")).mode & 0o077, 0);
    const { db, url, command, admin } = await open(state);
    delete process.env.AGAT_REPORT_USAGE_SAMPLE;
    const requestId = randomUUID();
    const observe = () => command("usage-start", String(version), requestId);
    assert.deepEqual(await observe(), { recorded: false });
    process.env.AGAT_REPORT_USAGE_SAMPLE = "test";
    assert.deepEqual(await observe(), { recorded: true });
    assert.deepEqual(await observe(), { recorded: true });
    await assert.rejects(admin.request("POST", usage + "/start", { requestId, entryPoint: "process", manifestSha256: pack.manifestSha256 }), status(409));
    for (const field of ["source", "occurredAt", "projectId", "taskId", "sample", "participantKey", "decision", "prompt"]) {
      await assert.rejects(admin.request("POST", usage + "/start", { requestId, entryPoint: "pack",
        manifestSha256: pack.manifestSha256, [field]: "private value" }), status(400));
    }
    db.createProject({ id: "foreign", name: "Other project" });
    const credential = db.createCredential({ name: "Synthetic key", type: "api_key", data: { apiKey: "test-only-fixture" } });
    const provider = new LocalIdentityProvider(db.db);
    const other = provider.createPrincipal({ username: "other", kind: "user", roles: ["operator"], projectIds: ["foreign"] });
    const key = provider.issueCredential(other.subject, { label: "test", purpose: "api", application: "test", roles: ["operator"],
      scopes: ["read", "run"], projectIds: ["foreign"], expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const foreign = new AgatApiClient({ url, projectId: "default", accessToken: key.token });
    await assert.rejects(foreign.request("GET", "/process-packs"), status(403));
    const { collectionId } = await command<{collectionId: string}>("collection",
      ...(version === 4 ? ["--compact-table"] : []), "Approved CSV", pack.defaults.embeddingModel);
    const retrievalSettings = db.db.prepare("SELECT chunk_size, chunk_overlap, top_k FROM knowledge_collections WHERE id = ?").get(collectionId);
    assert.deepEqual({ ...retrievalSettings }, version === 4
      ? { chunk_size: 400, chunk_overlap: 80, top_k: 3 }
      : { chunk_size: 1200, chunk_overlap: 160, top_k: 6 });
    writeFileSync(at("monthly.csv"), version === 4
      ? "Отдел,Месяц,Заявки\nБухгалтерия,Январь,100\nБухгалтерия,Февраль,120\n" : "period,count\nJuly,100\nAugust,120\n");
    await command("upload", collectionId, at("monthly.csv"));
    assert.equal((await command<{disposition: string}>("upload", collectionId, at("monthly.csv"))).disposition, "existing");
    const flags = version === 4 ? ["--table"] : version === 3 ? ["--single"] : [];
    const installed = await command<{processId: string; ready: boolean}>("install", ...flags, "--usage", requestId, pack.defaults.model, collectionId);
    await command("install", ...flags, "--usage", requestId, pack.defaults.model, collectionId);
    assert.equal(installed.ready, false);
    writeFileSync(at("request.json"), pack.sample.input);
    await assert.rejects(command("start", requestId, at("request.json")), status(409));
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM report_pilot_runs").get()!.n, 0);
    const worker = db.registerNode({ enrollmentToken: "test", name: "lab", endpoint: "http://127.0.0.1:11434/v1", platform: "test", models: [pack.defaults.model], embeddingModels: [pack.defaults.embeddingModel] });
    for (let job = db.leaseKnowledgeEmbedding(worker.id); job; job = db.leaseKnowledgeEmbedding(worker.id)) {
      db.completeKnowledgeEmbedding(worker.id, job.leaseId, job.chunks.map(chunk => ({ chunkId: chunk.id, embedding: [1, 0] })));
    }
    assert.equal((await command<{ready: boolean}>("health")).ready, true);
    type Receipt = { runId: string; taskId: string; intent: string; created: boolean };
    const starts = await Promise.all([0, 1].map(() => command<Receipt>("start", requestId, at("request.json"))));
    assert.equal(starts.filter(i => i.created).length, 1); assert.equal(starts[0]!.runId, starts[1]!.runId);
    const first = starts[0]!;
    const tasks = "/processes/" + installed.processId + "/report-tasks";
    const receiptPath = tasks + "/requests/" + requestId;
    const submission = { input: pack.sample.input, manifestSha256: pack.manifestSha256, requestId };
    assert.deepEqual(await admin.request("GET", receiptPath), { receipt: { ...first, created: false } });
    assert.deepEqual(await admin.request("GET", tasks + "/requests/" + randomUUID()), { receipt: null });
    assert.deepEqual(await admin.request("GET", receiptPath.replace(installed.processId, randomUUID())), { receipt: null });
    await assert.rejects(admin.request("GET", tasks + "/requests/bad"), status(400));
    await assert.rejects(foreign.request("GET", receiptPath), status(403));
    const peer = provider.createPrincipal({ username: "peer", kind: "user", roles: ["operator"], projectIds: ["default"] });
    const peerToken = provider.issueCredential(peer.subject, { label: "test", purpose: "api", application: "test",
      roles: ["operator"], scopes: ["read", "run"], projectIds: ["default"], expiresAt: new Date(Date.now() + 3600000).toISOString() });
    const asPeer = new AgatApiClient({ url, accessToken: peerToken.token });
    await assert.rejects(asPeer.request("GET", usage), status(403));
    await assert.rejects(foreign.request("POST", usage + "/open", { artifactId: randomUUID() }), status(403));
    await assert.rejects(admin.request("POST", usage + "/open", { artifactId: randomUUID() }), status(404));
    await assert.rejects(admin.request("GET", usage + "?from=private"), status(400));
    assert.deepEqual(await asPeer.request("GET", receiptPath), { receipt: null });
    await assert.rejects(asPeer.request("GET", tasks), status(403));
    assert.deepEqual(await admin.request("POST", tasks, { ...submission, startMode: "now" }), { ...first, created: false });
    await assert.rejects(admin.request("POST", tasks, { ...submission, startMode: "queue" }), status(409));
    await assert.rejects(admin.request("POST", tasks, { ...submission, startMode: "later" }), status(400));
    assert.equal((await command<{inProgress:number}>("metrics")).inProgress, 1);
    writeFileSync(at("next.json"), JSON.stringify({ ...JSON.parse(pack.sample.input), question: "Compare the periods and include the formula.",
      ...(version === 3 ? { schemaVersion: "report-request.v2", requiredSourceTerms: ["July"] } : {}) }));
    await assert.rejects(command("start", requestId, at("next.json")), status(409));
    writeFileSync(at("reason"), "Private reviewer note, must not be forwarded to the model");
    async function complete(receipt: Receipt, decision: string, factId?: string) {
      for (const role of pack.roles) {
        const lease = db.leaseNext(worker.id)!; assert.ok(lease);
        assert.doesNotMatch(JSON.stringify(lease), /Private reviewer note/);
        assert.deepEqual(lease.knowledge.memory.map(f => f.id), factId && role.id === pack.roles[0]!.id ? [factId] : []);
        const source = db.searchKnowledge(worker.id, lease.leaseId, { queries: [{ embeddingModel: pack.defaults.embeddingModel,
          collectionIds: [collectionId], vector: [1, 0] }] }).hits[0]!;
        assert.match(source.content, /120/);
        const sourceRefs = [source.marker];
        db.completeLease(worker.id, lease.leaseId, role.id !== "reviewer" ? "Draft" : JSON.stringify({
          schemaVersion: "business-report.v1", status: "ready", summary: "Synthetic lab result",
          claims: [{ id: "volume", text: "100 to 120", sourceRefs }, { id: "latest", text: "Second count is 120", sourceRefs }],
          calculations: [{ id: "growth", operation: "percent_change", operands: [100, 120], result: 20, sourceRefs }],
          limitations: ["Causes unknown"], artifactRefs: [] }));
      }
      const inspect = at(receipt.runId + ".json");
      const approval = await command<{approvalId: string}>("inspect", receipt.runId, inspect);
      assert.equal(JSON.parse(readFileSync(inspect, "utf8")).report.calculations[0].result, 20);
      assert.equal(statSync(inspect).mode & 0o077, 0);
      assert.equal(db.listRunArtifacts(receipt.runId).length, 0);
      assert.equal((await command<{awaitingApproval:number}>("metrics")).awaitingApproval, 1);
      await command("approve", approval.approvalId);
      assert.equal((await command<{awaitingReview:number}>("metrics")).awaitingReview, 1);
      const current = await command<{status: string; artifactId: string; revision: number; sha256: string}>("status", receipt.runId);
      assert.equal(current.status, "completed"); assert.equal(current.revision, 0);
      assert.deepEqual(await asPeer.request("POST", usage + "/open", { artifactId: current.artifactId }), { recorded: true });
      assert.deepEqual(await command("usage-open", current.artifactId), { recorded: true });
      await assert.rejects(admin.request("POST", usage + "/open", { artifactId: current.artifactId, runId: receipt.runId }), status(400));
      const outcome = await command("decide", randomUUID(), current.artifactId, current.sha256, "0", decision,
        ...(decision === "accepted" ? [] : [at("reason")]));
      const previous = at(receipt.runId + ".decision.json");
      writeFileSync(previous, JSON.stringify(outcome));
      return { previous, current };
    }
    const original = await complete(first, "rework_requested");
    await assert.rejects(command("remember", original.previous, "volume", "86400"), status(409));
    const retryId = randomUUID();
    const fix = await command<Receipt>("repeat", retryId, at("next.json"), original.previous);
    assert.equal(fix.taskId, first.taskId); assert.equal(fix.intent, "rework");
    await assert.rejects(command("repeat", randomUUID(), at("next.json"), original.previous), status(409));
    const corrected = await complete(fix, "accepted");
    const previewRoute = "/knowledge/memory/report-facts/preview";
    const basis = JSON.parse(readFileSync(corrected.previous, "utf8"));
    await assert.rejects(admin.request("POST", previewRoute, JSON.parse(readFileSync(original.previous, "utf8"))), status(409));
    await assert.rejects(admin.request("POST", previewRoute, { ...basis, content: "untrusted" }), status(400));
    await assert.rejects(asPeer.request("POST", previewRoute, basis), status(403));
    await assert.rejects(foreign.request("POST", previewRoute, basis), status(403));
    const preview = () => admin.request("POST", previewRoute, basis) as Promise<{version:number;agentId:string;claims:{id:string}[]}>;
    const options = await preview();
    assert.equal(options.agentId, db.getProcessPackInstallation(pack.id, "default")!.agentIds[pack.roles[0]!.id]);
    assert.equal(options.version, version);
    assert.deepEqual(options.claims.map(c => c.id), ["volume", "latest"]);
    assert.doesNotMatch(JSON.stringify(options), /reviewer note|observedOutput|sample|example|reason|worker/);
    assert.equal((db.getKnowledgeSnapshot().memory as unknown[]).length, 0);
    const fact = await command<{id: string; created: boolean}>("remember", corrected.previous, "volume", "86400");
    assert.equal(fact.created, true);
    assert.deepEqual((await preview()).claims.map(c => c.id), ["latest"]);
    assert.equal((await command<{created: boolean}>("remember", corrected.previous, "volume", "86400")).created, false);
    assert.equal((db.getKnowledgeSnapshot("foreign").memory as unknown[]).length, 0);
    const memories = () => db.getKnowledgeSnapshot().memory as {content: string; provenance: {claimId: string}}[];
    assert.equal(memories()[0]!.content, "100 to 120");
    assert.equal(memories()[0]!.provenance.claimId, "volume");
    const binding = db.db.prepare("SELECT process_id, process_version FROM report_memory_sources WHERE memory_id=?").get(fact.id)!;
    const lifecycle = (db.getKnowledgeSnapshot().memory as {lifecycle: {scope: Record<string, unknown>; writer: string}}[])[0]!.lifecycle;
    assert.equal(lifecycle.scope.kind, "report-claim");
    assert.equal(lifecycle.scope.processId, binding.process_id);
    assert.equal(lifecycle.scope.processVersion, binding.process_version);
    assert.match(lifecycle.writer, /^user:[a-f0-9]{64}$/);
    assert.throws(() => db.changeMemory(fact.id, {version: 1, action: "correct", expectedVersion: 1, content: "unverified"},
      "default", "internal"), /подтверждения источников/);
    assert.equal(memories()[0]!.content, "100 to 120");
    const document = db.db.prepare("SELECT id,updated_at FROM knowledge_documents WHERE collection_id=?").get(collectionId)!;
    db.db.prepare("UPDATE knowledge_documents SET updated_at='changed' WHERE id=?").run(String(document.id));
    assert.equal(memories().length, 0, "a changed source cannot supply memory");
    db.db.prepare("UPDATE knowledge_documents SET updated_at=? WHERE id=?").run(String(document.updated_at), String(document.id));
    const nextId = randomUUID();
    await command("usage-start", String(version), nextId);
    const next = await command<Receipt>("repeat", nextId, at("next.json"), corrected.previous);
    assert.notEqual(next.taskId, first.taskId); assert.equal(next.intent, "repeat");
    const final = await complete(next, "accepted", fact.id);
    await command("decide", randomUUID(), corrected.current.artifactId, corrected.current.sha256, "1", "rework_requested", at("reason"));
    await assert.rejects(command("repeat", randomUUID(), at("next.json"), corrected.previous), status(409));
    assert.equal(memories().length, 0, "a superseded decision cannot supply memory");
    await assert.rejects(preview(), status(409));
    const lastFact = await command<{id: string}>("remember", final.previous, "volume", "3600");
    assert.equal(memories().length, 1);
    await command("forget", lastFact.id);
    assert.equal(memories().length, 0);
    const closed = db.db.prepare("SELECT status,closed_by FROM memory_entry_history WHERE id=?").get(lastFact.id);
    assert.equal(closed?.status, "deleted");
    assert.match(String(closed?.closed_by), /^user:[a-f0-9]{64}$/);
    await assert.rejects(command("remember", final.previous, "volume", "3600"), status(409));
    const afterDeletion = await admin.request("POST", previewRoute, JSON.parse(readFileSync(final.previous, "utf8"))) as typeof options;
    assert.deepEqual(afterDeletion.claims.map(c => c.id), ["latest"]);
    const acceptedAgain = await command("decide", randomUUID(), corrected.current.artifactId, corrected.current.sha256, "2", "accepted");
    writeFileSync(at("revision.json"), JSON.stringify(acceptedAgain));
    const expired = await command<{id: string}>("remember", at("revision.json"), "volume", "60");
    db.db.prepare("UPDATE memory_entries SET expires_at='2002-01-01T00:00:00.000Z' WHERE id=?").run(expired.id);
    assert.equal(memories().length, 0);
    await assert.rejects(command("remember", at("revision.json"), "volume", "60"), status(409));
    const third = await command<Receipt>("start", randomUUID(), at("next.json"));
    await complete(third, "accepted");
    const expected = { split: "development", inputSha256: createHash("sha256").update(readFileSync(at("next.json"))).digest("hex"),
      runs: [fix.runId, next.runId, third.runId], outcome: "ready",
      calculation: { operation: "percent_change", operands: [100, 120], result: 20,
        documentSha256: db.getRunKnowledgeSources(third.runId)![0]!.provenance.documentSha256 } };
    writeFileSync(at("cases.json"), JSON.stringify([expected]));
    const assessment = await command<{complete: boolean; allPassed: boolean}>("assess", at("cases.json"));
    assert.equal(assessment.complete, false);
    assert.equal(assessment.allPassed, true, JSON.stringify(assessment));
    for (const mutation of ["approval", "receipt", "binding", "collection", "content", "stage", "input", "schema"]) {
      const tampered = new AgatApiClient({ url, accessTokenFile: path.join(vault, "admin.token"), fetcher: async (input, init) => {
        const response = await fetch(input, init);
        const route = new URL(String(input)).pathname;
        if (!response.ok || (!route.includes(fix.runId) && !route.includes(corrected.current.artifactId))) return response;
        const body = await response.json() as {
          run?: { stages: {processNodeId: string; status: string}[] };
          events?: {type: string; data: {codes: string[]; inputSha256: string; schemaSha256: string}}[];
          decisions?: {binding: {inputSha256: string}}[];
          sources?: {content: string; stageId: string; provenance: {collectionId: string}}[];
        };
        if (mutation === "approval" && route.endsWith("/trace")) body.run!.stages.find(s => s.processNodeId === "approval")!.status = "failed";
        if (mutation === "receipt" && route.endsWith("/trace")) body.events!.find(e => e.type === "business.output.validated")!.data.codes.push("changed");
        if (mutation === "content" && route.endsWith("/knowledge")) body.sources![0]!.content += " altered";
        if (mutation === "stage" && route.endsWith("/knowledge")) body.sources![0]!.stageId = randomUUID();
        if (mutation === "input" && route.endsWith("/trace")) body.events!.find(e => e.type === "business.input.validated")!.data.inputSha256 = "0".repeat(64);
        if (mutation === "schema" && route.endsWith("/trace")) body.events!.find(e => e.type === "business.output.validated")!.data.schemaSha256 = "0".repeat(64);
        if (mutation === "binding" && route.endsWith("/decisions")) body.decisions![0]!.binding.inputSha256 = "a".repeat(64);
        if (mutation === "collection" && route.endsWith("/knowledge")) body.sources![0]!.provenance.collectionId = randomUUID();
        return Response.json(body);
      } });
      const result = await reportPilot(["assess", at("cases.json")], tampered) as { allPassed: boolean; results: { trials: string[] }[] };
      assert.equal(result.allPassed, false, mutation);
      assert.deepEqual(result.results[0]!.trials.slice(1), ["pass", "pass"]);
    }
    expected.calculation.operands[0] = 999;
    writeFileSync(at("cases.json"), JSON.stringify([expected]));
    assert.equal((await command<{allPassed:boolean}>("assess", at("cases.json"))).allPassed, false);
    const retained = await command<{id: string}>("remember", at("revision.json"), "latest", "86400");
    const metrics = await command<Record<string, number>>("metrics");
    assert.equal(metrics.tasks, 3); assert.equal(metrics.attempts, 4); assert.equal(metrics.accepted, 3);
    assert.equal(metrics.tasksWithRework, 1); assert.equal(metrics.knownParticipants, 1); assert.equal(metrics.eligible7d, 0);
    assert.equal(metrics.returnRate7d, null); assert.equal(metrics.cost, null);
    const end = new Date().toISOString();
    const params = ["-", "2020-01-01T00:00:00.000Z", end, end, "UTC"];
    type Usage = ReturnType<typeof productUsageMetrics> & { source: string };
    const funnel = await command<Usage>("usage", "test", ...params);
    assert.equal(funnel.source, "coordinator");
    assert.deepEqual(funnel.funnel, { started: 2, installed: 1, blocked: 1, submitted: 2, completed: 2, opened: 2, reviewed: 2, accepted: 2 });
    assert.equal(funnel.attempts, 3);
    assert.equal(funnel.packOutcomes.unattributed, 0);
    assert.equal(funnel.packOutcomes.versions.length, 1);
    const outcomes = funnel.packOutcomes.versions[0]!;
    assert.equal(outcomes.version, version);
    assert.equal(outcomes.started, 2);
    assert.equal(outcomes.accepted, 2);
    assert.equal(outcomes.completionRate, 1);
    assert.equal(outcomes.cycleMs.count, 2);
    assert.deepEqual(outcomes.factChecks, {noErrorFound:0,errorFound:0,inconclusive:0,unassessed:2,unknown:0});
    assert.deepEqual(outcomes.operations, {
      attempts: 3,
      checks: { validated: 3, reviewRequired: 0, fieldError: 0, calculationError: 0, evidenceError: 0, unknown: 0 },
      approvals: { approved: 3, rejected: 0, unknown: 0 },
    });
    assert.ok(!JSON.stringify(outcomes).includes(first.runId));
    assert.equal(funnel.participants.started, 1);
    assert.equal(funnel.tasks.everReworked, 1);
    assert.equal(funnel.coverage.missingStart, 1);
    assert.equal((await command<Usage>("usage", "demo", ...params)).funnel.started, 0);
    assert.equal((await command<Usage>("usage", "real", ...params)).funnel.started, 0);
    const events = db.db.prepare("SELECT name, event_json FROM product_usage_events").all();
    for (const [name, expected] of Object.entries({ scenario_started: 2, template_installed: 1, run_submitted: 4,
      run_completed: 4, result_opened: 4, outcome_recorded: 6 })) assert.equal(events.filter(e => e.name === name).length, expected, name);
    assert.doesNotMatch(JSON.stringify(events), /reviewer note|monthl[y]|periods|prompt|other|approved csv|localhost|127\.0\.0\.1|owner/i);
    assert.ok(!JSON.stringify(events).includes(requestId));
    assert.ok(!JSON.stringify(events).includes(peer.subject));
    await assert.rejects(command("usage", "test", "-", params[1]!, end, "2999-01-01T00:00:00.000Z", "UTC"), status(400));
    // Follow the observed revision, including when a later decision was not collected.
    const recordCheck = (expectedRevision:number, factCheck:string) => db.recordBusinessReportDecision(
      final.current.artifactId, {requestId:randomUUID(),expectedRevision,expectedSha256:final.current.sha256,
        decision:"accepted",reason:"",factCheck});
    const currentChecks = async () => {
      const now = new Date().toISOString();
      const data = await command<Usage>("usage","test","-",params[1]!,now,now,"UTC");
      assert.equal(data.packOutcomes.versions[0]!.reviewed,2);
      return data.packOutcomes.versions[0]!.factChecks;
    };
    recordCheck(1,"error_found");
    assert.deepEqual(await currentChecks(),{noErrorFound:0,errorFound:1,inconclusive:0,unassessed:1,unknown:0});
    recordCheck(2,"inconclusive");
    const latest = {noErrorFound:0,errorFound:0,inconclusive:1,unassessed:1,unknown:0};
    assert.deepEqual(await currentChecks(),latest);
    delete process.env.AGAT_REPORT_USAGE_SAMPLE;
    try { recordCheck(3,"no_error_found"); }
    finally { process.env.AGAT_REPORT_USAGE_SAMPLE = "test"; }
    assert.deepEqual(await currentChecks(),latest);
    assert.deepEqual(await command("usage", "test", ...params), funnel);
    const observed = db.db.prepare("SELECT event_json FROM product_usage_events WHERE name='outcome_recorded'").all();
    assert.equal(observed.length,8);
    assert.doesNotMatch(JSON.stringify(observed),/factCheck|error_found|inconclusive/);
    provider.revokeCredential(key.credential.id);
    await stop();

    const snapshot = at("snapshot");
    const { snapshotSha256, files } = await pilot<{snapshotSha256: string; files: number}>("backup", state, vault, snapshot, "--stopped");
    assert.ok(files >= 3);
    for (const mode of ["upgrade", "restore", "rollback"]) {
      const target = at(mode);
      await pilot(mode, snapshot, snapshotSha256, vault, target, "--stopped");
      const recovered = await open(target);
      const previous = await recovered.command<Receipt>("repeat", retryId, at("next.json"), original.previous);
      assert.equal(previous.created, false); assert.equal(previous.runId, fix.runId);
      assert.equal(recovered.db.getArtifactDownload(corrected.current.artifactId)!.artifact.sha256, corrected.current.sha256);
      assert.equal((await recovered.command<Record<string, number>>("metrics")).attempts, 4);
      assert.deepEqual(await recovered.command("usage", "test", ...params), funnel);
      assert.equal(recovered.db.db.prepare("SELECT id FROM credentials WHERE id=?").get(String(credential.id))?.id, credential.id);
      const saved = recovered.db.getKnowledgeSnapshot().memory as {id: string; provenance: {claimId: string}}[];
      assert.equal(saved.length, 1);
      assert.equal(saved[0]!.id, retained.id); assert.equal(saved[0]!.provenance.claimId, "latest");
      assert.deepEqual(await recovered.admin.request("GET", receiptPath), { receipt: { ...first, created: false } });
      const queueId = randomUUID();
      const delivery = { ...submission, requestId: queueId, startMode: "queue", submissionId: randomUUID() };
      await assert.rejects(recovered.admin.request("POST", tasks, { ...delivery, submissionId: queueId }), status(400));
      await assert.rejects(recovered.admin.request("POST", tasks, { ...delivery, submissionId: "bad" }), status(400));
      const queued = await recovered.admin.request("POST", tasks, delivery) as Receipt & { submissionId: string };
      assert.equal(queued.submissionId, delivery.submissionId);
      assert.deepEqual(await recovered.admin.request("GET", tasks + "/requests/" + queueId), { receipt: { ...queued, created: false } });
      assert.deepEqual(await recovered.admin.request("POST", tasks, { ...delivery, submissionId: randomUUID() }), { ...queued, created: false });
      assert.equal(queued.created, true);
      assert.equal(recovered.db.getRun(queued.runId)?.status, "queued");
      assert.equal((await recovered.command<Record<string, number>>("metrics")).inProgress, 1);
      await assert.rejects(recovered.admin.request("POST", tasks, { ...submission, requestId: queueId }), status(409));
      await assert.rejects(recovered.command("usage-start", String(version), queueId), status(409));
      const queuedInstance = recovered.db.getRun(queued.runId)!;
      assert.ok(queuedInstance);
      recovered.db.cancelRun(queued.runId);
      const terminal = recovered.db.db.prepare("SELECT event_json FROM product_usage_events WHERE run_id = ? AND name = 'run_completed'").get(queued.runId);
      assert.equal(JSON.parse(String(terminal?.event_json)).data.status, "cancelled");
      const revoked = new AgatApiClient({ url: recovered.url, projectId: "foreign", accessToken: key.token });
      await assert.rejects(revoked.request("GET", "/process-packs"), status(401));
      await stop();
    }
    writeFileSync(path.join(snapshot, "agat.db"), "corrupt");
    await assert.rejects(pilot("restore", snapshot, snapshotSha256, vault, at("invalid"), "--stopped"), /Контрольная сумма/);
  } finally {
    if (previousKey === undefined) delete process.env.AGAT_REPORT_PILOT_KEY; else process.env.AGAT_REPORT_PILOT_KEY = previousKey;
    if (previousSample === undefined) delete process.env.AGAT_REPORT_USAGE_SAMPLE; else process.env.AGAT_REPORT_USAGE_SAMPLE = previousSample;
    await stop(); rmSync(root, { recursive: true, force: true });
  }
});

test("seven-day return requires a distinct task, a known participant and a complete observation window", () => {
  const time = Date.parse("2026-05-01T00:00:00.000Z"), week = 604800000;
  const row = (id: string, who: string | null, offset = 0, intent = "initial") => ({ task_id: id, participant_key: who,
    created_at: new Date(time + offset).toISOString(), decided_at: new Date(time + offset + 500).toISOString(), status: "completed", decision: "accepted", had_rework: 0, intent,
    completed_at: new Date(time + offset + 400).toISOString() });
  const result = reportMetrics([row("a", "A"), row("b", "B"), row("c", "C"), row("d", null),
    row("a", "A", 200, "rework"), row("z", "Z", 100000), row("dd", null, 100002),
    row("zz", "Z", 100003), row("same-day", "A", 120000), row("bb", "B", week), row("cc", "C", week + 1)], time + week + 1000);
  assert.equal(result.eligible7d, 3); assert.equal(result.returned7d, 1); assert.equal(result.tasks, 10);
  assert.equal(result.returnRate7d, 1 / 3); assert.equal(result.p95CompletedMs, 400);
  assert.equal(reportMetrics([]).acceptanceRate, null);
  assert.equal(reportMetrics([row("a", "A"), { ...row("b", "A", 1), decided_at: new Date(time + week).toISOString() }],
    time + 2 * week).returned7d, 0, "overlapping tasks are not a return");
});


test("a pre-pilot schema upgrades on a separate copy while rollback preserves original tables", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agat-pilot-migrate-"));
  try {
    const profile = path.join(root, "old"), state = path.join(profile, "state"), vault = path.join(profile, "vault");
    const snapshot = path.join(root, "before");
    await reportPilot(["init", profile, "owner"]);
    const source = new DatabaseSync(path.join(state, "agat.db"));
    // Simulate an installation from before the pilot tables existed.
    source.exec("DROP TABLE product_usage_events; DROP TABLE report_pilot_runs; DROP TABLE report_memory_sources");
    source.close();
    const { snapshotSha256 } = await reportPilot(["backup", state, vault, snapshot, "--stopped"]) as {snapshotSha256: string};
    await assert.rejects(reportPilot(["restore", snapshot, snapshotSha256, vault, state, "--stopped"]), /новый каталог/);
    for (const mode of ["upgrade", "rollback"]) {
      const target = path.join(root, mode);
      await reportPilot([mode, snapshot, snapshotSha256, vault, target, "--stopped"]);
      const copy = new DatabaseSync(path.join(target, "agat.db"), { readOnly: true });
      try {
        assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('report_pilot_runs','report_memory_sources','product_usage_events')").get()!.n, mode === "upgrade" ? 3 : 0);
        assert.equal(copy.prepare("SELECT username FROM local_principals").get()!.username, "owner");
      } finally { copy.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the pilot accepts a custom loopback model API but cannot redirect local documents to an external service", () => {
  assert.equal(localModelUrl(), "http://127.0.0.1:11434/v1");
  assert.equal(localModelUrl("http://127.0.0.1:1234/v1/"), "http://127.0.0.1:1234/v1");
  assert.equal(localModelUrl("https://[::1]:8443/v1"), "https://[::1]:8443/v1");
  for (const url of ["https://provider.invalid", "http://127.0.0.1@outside.invalid/", "http://user@127.0.0.1/",
    "file:///etc/", "http://127.0.0.1/v1?api_key=key"]) assert.throws(() => localModelUrl(url));
});
