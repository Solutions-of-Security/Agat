import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import pg from "pg";

import { AgatStore } from "../src/database.js";
import { normalizeA2ASendMessageRequest } from "../src/a2a.js";
import { setProjectPolicy } from "../src/project-transfer-policy.js";
import { setModelPolicy } from "../src/model-transfer-policy.js";
import { encryptCredential } from "../src/credentials.js";
import { normalizeCatalogTools } from "../src/mcp.js";
import { DATA_CATEGORIES } from "../src/data-policy.js";
import { migrateSqliteToPostgres } from "../src/sqlite-postgres-migrator.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { observeReportStart } from "../src/product-usage-store.js";
import { pdfFile, acceptFixtureExtraction } from "./knowledge-file-fixtures.js";
import { completedOfficeReport } from "./business-report-office-fixtures.js";

const systemUrl = process.env.AGAT_TEST_MIGRATION_POSTGRES_URL ?? "";
const runtimeUrl = process.env.AGAT_TEST_MIGRATION_RUNTIME_URL ?? "";
const tenantUrl = process.env.AGAT_TEST_MIGRATION_POSTGRES_TENANT_URL ?? "";
const rehearsalSystemUrl = process.env.AGAT_TEST_REHEARSAL_POSTGRES_URL ?? "";
const rehearsalRuntimeUrl = process.env.AGAT_TEST_REHEARSAL_RUNTIME_URL ?? "";
const rehearsalTenantUrl = process.env.AGAT_TEST_REHEARSAL_POSTGRES_TENANT_URL ?? "";

describe("SQLite to PostgreSQL migration integration", {
  skip: (!systemUrl || !runtimeUrl || !tenantUrl)
    && (!rehearsalSystemUrl || !rehearsalRuntimeUrl || !rehearsalTenantUrl),
}, () => {
  it("copies a quiescent cell, reconciles artifacts and supports verify-only", {
    skip: !systemUrl || !runtimeUrl || !tenantUrl,
  }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-state-migration-"));
    const sourcePath = path.join(root, "source.sqlite");
    const artifactsDir = path.join(root, "artifacts");
    const applyReportPath = path.join(root, "apply-report.json");
    const verifyReportPath = path.join(root, "verify-report.json");
    const scheduledKey = `agat-scheduled-v1:${"d".repeat(64)}`;
    let scheduledReceipt: ReturnType<AgatStore["startScheduledProcess"]> = null;
    let packProcessId = "";
    const byProject: { project_id: string; process_id: string; credential_id: string; secret_blob: string }[] = [];
    let usageFact = "";
    let mcpServerId = "", mcpBinding = "", mcpRunId = "", checkpointStage = "", memoryId = "";
    const checkpointState = JSON.stringify({output: "migration fixture"});
    const intentState = encryptCredential({value: "Согласованное уточнение"}, randomUUID());
    const checkpointSha = createHash("sha256").update(checkpointState).digest("hex");
    let requestRunId = "", routeNodeId = "", protectedDocumentId = "", contextSha256 = "";
    let reviewedDocumentId = "";
    let extractionRevision = "";
    let officeSourceId = "", officeExportId = "", officeSha256 = "", reportDecisionId = "", reportReworkId = "";
    let reportDatasetId = "", reportDatasetSha256 = "";
    const source = new AgatStore(sourcePath, {
      temporalProcesses: true,
      region: "eu-migration-test",
      residencyDomain: "eu-test",
      artifactsDir,
      coordinatorInstanceId: "sqlite-source",
      credentialsKey: "migration-fixture-only",
    });
    try {
      for (const project_id of ["names-a", "names-b"]) {
        source.createProject({ id: project_id, name: project_id, homeRegion: "eu-migration-test",
          allowedRegions: ["eu-migration-test"], residencyDomain: "eu-test" });
        const process_id = String(source.createProcess({ name: "Same process" }, project_id).id);
        const credential_id = String(source.createCredential({ name: "Same credentials", type: "api_key",
          data: { apiKey: "fixture-" + project_id } }, project_id).id);
        const secret_blob = String(source.db.prepare("SELECT secret_blob FROM credentials WHERE id=?").get(credential_id)?.secret_blob);
        byProject.push({ project_id, process_id, credential_id, secret_blob });
        if (project_id === "names-b") setProjectPolicy(source,project_id,"agent","owner",{enabled:false,revision:0});
        if (project_id === "names-a") setModelPolicy(source,project_id,"operator",{enabled:false,revision:0});
      }
      const owner = source.createAgent({name:"Notices",role:"Status",systemPrompt:"Test"},"names-a");
      const listener = source.createA2AEndpoint({agentId:String(owner.id),pushNotificationsEnabled:true},"names-a");
      const noticeEndpoint = source.getA2AEndpointConnection(String(listener.endpoint.id),"names-a")!;
      const notice = normalizeA2ASendMessageRequest({
        message:{messageId:"migration",role:"ROLE_USER",parts:[{text:"Notice"}]},
        configuration:{returnImmediately:true,taskPushNotificationConfig:{id:"old-notice",url:"https://example.test/notify"}},
      },noticeEndpoint);
      const noticeTask = source.createA2ATask(noticeEndpoint,notice,null,0);
      assert.equal(source.cancelA2ATask(noticeEndpoint.id,String(noticeTask.id)).kind,"cancelled");
      setProjectPolicy(source,"names-a","push","admin",{enabled:false,revision:0});
      setProjectPolicy(source,"names-b","mcp","owner",{enabled:false,revision:0});
      const release = getInternalReportPack();
      const previousKey = process.env.AGAT_REPORT_PILOT_KEY, previousSample = process.env.AGAT_REPORT_USAGE_SAMPLE;
      try {
        process.env.AGAT_REPORT_PILOT_KEY = randomUUID();
        process.env.AGAT_REPORT_USAGE_SAMPLE = "test";
        observeReportStart(source, { projectId: "default", subject: "fixture", local: true, principalKind: "user",
          username: "fixture", email: null, roles: new Set(["operator"]), projectIds: new Set(["default"]) },
          { requestId: randomUUID(), manifestSha256: getInternalReportPack(4).manifestSha256, entryPoint: "pack" });
        usageFact = String(source.db.prepare("SELECT event_json FROM product_usage_events").get()!.event_json);
        assert.equal(JSON.parse(usageFact).name, "scenario_started");
      } finally {
        if (previousKey === undefined) delete process.env.AGAT_REPORT_PILOT_KEY; else process.env.AGAT_REPORT_PILOT_KEY = previousKey;
        if (previousSample === undefined) delete process.env.AGAT_REPORT_USAGE_SAMPLE; else process.env.AGAT_REPORT_USAGE_SAMPLE = previousSample;
      }
      packProcessId = source.installProcessPack(release.id, { version: release.version, manifestSha256: release.manifestSha256, model: release.defaults.model }).installation!.processId;
      const fileCollection = source.createKnowledgeCollection({ name: "Reviewed file", embeddingModel: "migration-fixture" });
      const document = await source.uploadKnowledgeDocument(String(fileCollection.id), { name: "Evidence.pdf", mediaType: "application/pdf", contentBase64: pdfFile().toString("base64") });
      reviewedDocumentId = String(document.id); extractionRevision = String((document.extraction as { revision: string }).revision);
      acceptFixtureExtraction(source, document);
      const renamed = await source.uploadKnowledgeDocument(String(fileCollection.id), { name: "Renamed.pdf", mediaType: "application/pdf", contentBase64: pdfFile().toString("base64") });
      assert.equal(renamed.id, document.id); assert.equal(renamed.status, "pending");
      const office = completedOfficeReport(source);
      officeSourceId = String(office.canonical.id);
      const decision = source.recordBusinessReportDecision(officeSourceId, { requestId: "11111111-1111-4111-8111-111111111111", expectedSha256: office.canonical.sha256,
        expectedRevision: 0, decision: "rework_requested", reason: "Synthetic migration feedback; preserve exact binding" })!;
      reportDecisionId = decision.decision.id; reportReworkId = decision.reworkTask!.id;
      const candidate = source.prepareBusinessReportEvalCandidate(officeSourceId, { expectedSha256: office.canonical.sha256, expectedRevision: 1 })!;
      const imported = source.createBusinessReportEvalDataset(officeSourceId, { requestId: "22222222-2222-4222-8222-222222222222", expectedSha256: office.canonical.sha256,
        expectedRevision: 1, expectedCandidateSha256: candidate.contentSha256, name: "Migration development example", referenceOutput: candidate.observedOutput,
        rubric: [{ label: "Источники и числа", weight: 1 }], reviewConfirmed: true })!;
      reportDatasetId = imported.datasetId; reportDatasetSha256 = imported.datasetContentSha256;
      const exported = (await source.exportBusinessReportArtifact(officeSourceId, { format: "docx", expectedSha256: office.canonical.sha256, origin: "https://migration.agat.example" }))!;
      officeExportId = String(exported.artifact.id); officeSha256 = String(exported.artifact.sha256);
      source.db.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").run(office.worker.id);
      const node = source.registerNode({
        enrollmentToken: "test",
        name: "migration-node",
        platform: "Linux",
        models: [],
        maxConcurrency: 1,
      });
      const server = source.createMcpServer({ name: "Test MCP", namespace: "fixture", endpoint: "https://migration.invalid",
        defaultPolicy: "approval" });
      mcpServerId = String(server.id);
      source.saveMcpCatalog(String(server.id), normalizeCatalogTools("fixture", [
        { name: "read", inputSchema: { type: "object" } },
      ]), 600_000, "private");
      const run = source.createRun({
        name: "Migrated artifact",
        input: "preserve me",
        agentIds: ["collector"],
        approvalRequired: false,
        resultDestination: "artifacts",
        artifactPath: "migration",
      });
      const lease = source.leaseNext(node.id);
      assert.ok(lease);
      mcpRunId = String(run.id);
      mcpBinding = String(source.db.prepare("SELECT mcp_lease_json FROM stages WHERE lease_id = ?").get(lease.leaseId)!.mcp_lease_json);
      assert.equal(JSON.parse(mcpBinding).leaseId, lease.leaseId);
      assert.equal(JSON.parse(mcpBinding).contracts.fixture__read.requiredApprovals, 1);
      source.completeLease(node.id, lease.leaseId, "migration result", [
        { name: "evidence.txt", mediaType: "text/plain", content: "artifact bytes" },
      ]);
      assert.equal(source.getRun(run.id)?.status, "completed");
      source.updateMcpServer(String(server.id), { enabled: false });

      // Migrate populated policy tables, including a queued answer with a frozen
      // context. An empty table digest would not cover the decision or its binding.
      source.setDataPolicySettings(true, "fixture");
      const model = "policy-model", endpoint = "http://local.invalid/v1";
      routeNodeId = source.registerNode({ name: "policy-worker", platform: "test", enrollmentToken: "test", endpoint,
        models: [model], embeddingModels: [model], labels: { dataPolicy: "sensitive-v1" } }).id;
      source.setModelDataPolicy(routeNodeId, { model, endpoint, zone: "internal", allowedCategories: [...DATA_CATEGORIES] }, "fixture");
      const collectionId = String(source.createKnowledgeCollection({ name: "Protected sources", embeddingModel: model }).id);
      source.protectKnowledgeCollection(collectionId, "default", "fixture");
      protectedDocumentId = String(source.ingestKnowledgeDocument(collectionId, {
        name: "Fixture source", mediaType: "text/plain", content: "Synthetic migration reference",
      }).id);
      const job = source.leaseKnowledgeEmbedding(routeNodeId)!;
      assert.ok(job.dataPolicy);
      source.completeKnowledgeEmbedding(routeNodeId, job.leaseId, job.chunks.map(c => ({ chunkId: c.id, embedding: [1, 0] })));
      const revision = source.dataPolicies.publication(protectedDocumentId, "default").revisionSha256!;
      source.setDocumentPublication(protectedDocumentId, "default", true, "fixture", revision);
      const agent = source.createAgent({ name: "Policy", role: "classifier", systemPrompt: "Read the source", model });
      const requestId = String(source.createProcess({ name: "Request", catalogTemplateId: "request-processing", catalogTemplateVersion: 1,
        templateBindings: { classifier: String(agent.id), responder: String(agent.id) } }).id);
      source.publishProcess(requestId);
      requestRunId = String(source.startProcess(requestId, { input: "Synthetic request", dataCategories: ["commercial"],
        inputIsPublic: true, knowledgeCollectionIds: [collectionId] })!.runId);
      const classification = source.leaseNext(routeNodeId)!;
      assert.equal(classification.dataPolicy?.phase, "classify");
      source.searchKnowledge(routeNodeId, classification.leaseId, {
        queries: [{ collectionIds: [collectionId], embeddingModel: model, vector: [1, 0], topK: 1 }],
      });
      contextSha256 = source.prepareDataContext(routeNodeId, classification.leaseId).contextSha256;
      source.completeLease(routeNodeId, classification.leaseId, JSON.stringify({ categories: [], uncertain: false, contextSha256 }));
      const intentInstance = String(source.db.prepare("SELECT id FROM process_instances WHERE run_id = ?").get(requestRunId)!.id);
      const intentTime = new Date().toISOString();
      source.db.prepare(`INSERT INTO process_intent_commands(instance_id, command_id, stage_id, run_id, actor_subject, request_sha256,
        kind, expected_revision, revision, head, status, mode, state_json, created_at, decided_at)
        VALUES (?, 'migration-test', ?, ?, 'fixture', ?, 'pause', 0, 1, 1, 'applied', 'paused', ?, ?, ?)`)
        .run(intentInstance, classification.stage.id, requestRunId, "b".repeat(64), intentState, intentTime, intentTime);

      const scheduledProcess = source.createProcess({
        name: "Self-reference migration",
        graph: {
          nodes: [
            { id: "start", type: "start", name: "Start", position: { x: 0, y: 0 }, config: {} },
            { id: "end", type: "end", name: "End", position: { x: 200, y: 0 }, config: {} },
          ],
          edges: [{ id: "start-end", source: "start", target: "end", branch: "default" }],
        },
      });
      source.publishProcess(String(scheduledProcess.id));
      scheduledReceipt = source.startScheduledProcess(String(scheduledProcess.id), { input: "Scheduled migration" }, "default", scheduledKey);
      assert.ok(scheduledReceipt);
      source.cancelScheduledProcess(String(scheduledProcess.id), { input: "Cancelled before creation" }, "default", `agat-scheduled-v1:${"b".repeat(64)}`);
      const instance = source.startProcess(String(scheduledProcess.id), { input: "dependency order" });
      assert.ok(instance);
      const insertToken = source.db.prepare(`
        INSERT INTO process_tokens (
          id, instance_id, parent_token_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, 'completed', ?, ?)
      `);
      const timestamp = new Date().toISOString();
      insertToken.run("z-parent-token", String(instance.id), null, timestamp, timestamp);
      for (let index = 0; index < 300; index += 1) {
        insertToken.run(
          `a-child-token-${String(index).padStart(3, "0")}`,
          String(instance.id),
          "z-parent-token",
          timestamp,
          timestamp,
        );
      }
      const queued = source.createRun({name: "Queued checkpoint", input: "text", agentIds: ["collector"], approvalRequired: false});
      checkpointStage = String(source.db.prepare("SELECT id FROM stages WHERE run_id = ?").get(String(queued.id))!.id);
      source.db.prepare("UPDATE stages SET attempt = 1 WHERE id = ?").run(checkpointStage);
      source.db.prepare(`INSERT INTO stage_checkpoints(stage_id, format_version, binding_sha256, revision,
        source_attempt, source_lease_id, state_json, state_sha256, updated_at) VALUES (?, 1, ?, 3, 1, ?, ?, ?, ?)`)
        .run(checkpointStage, "a".repeat(64), "old-lease", checkpointState, checkpointSha, new Date().toISOString());
      memoryId = String(source.saveMemory({kind: "episodic", content: "Revised reference", agentId: "collector"}).id);
      source.db.prepare("UPDATE memory_entries SET lineage_id='first-note',entry_version=2,writer_ref='internal' WHERE id=?").run(memoryId);
      source.db.prepare(`INSERT INTO memory_entry_history(project_id,id,kind,agent_id,writer_ref,created_at,status,closed_at,closed_by,successor_id)
        VALUES ('default','first-note','episodic','collector','legacy',?,'superseded',?,'internal',?)`)
        .run(intentTime, intentTime, memoryId);
    } finally {
      source.close();
    }

    const base = {
      sourcePath,
      artifactsDir,
      targetUrl: systemUrl,
      targetRuntimeUrl: runtimeUrl,
      targetTenantUrl: tenantUrl,
      sslMode: "disable" as const,
      batchRows: 50,
      offlineConfirmation: "SOURCE_AND_WRITERS_STOPPED",
    };
    try {
      const applied = await migrateSqliteToPostgres({
        ...base,
        mode: "apply",
        reportPath: applyReportPath,
      });
      assert.equal(applied.success, true);
      assert.equal(applied.tables.every((table) => table.match), true);
      assert.equal(applied.artifacts.verified >= 3, true);
      assert.equal(applied.reportSha256.length, 64);
      assert.equal(fs.existsSync(applyReportPath), true);

      const client = new pg.Client({ connectionString: systemUrl, ssl: false });
      await client.connect();
      try {
        const memory = await client.query(`SELECT h.status,m.entry_version,m.agent_id,m.writer_ref
          FROM memory_entry_history h JOIN memory_entries m ON h.project_id=m.project_id
          AND h.successor_id=m.id AND h.id=m.lineage_id WHERE m.id=$1`, [memoryId]);
        assert.deepEqual(memory.rows, [{status: "superseded", entry_version: 2, agent_id: "collector", writer_ref: "internal"}]);
        const changes = await client.query(`SELECT connection_target FROM events
          WHERE project_id='default' AND type='mcp.server.created'`);
        assert.deepEqual(changes.rows, [{connection_target: mcpServerId}]);
        const mcpStage = await client.query("SELECT mcp_lease_json FROM stages WHERE run_id = $1", [mcpRunId]);
        assert.equal(mcpStage.rows[0].mcp_lease_json, mcpBinding);
        const transferred = await client.query(`SELECT cmd.revision, cmd.mode, cmd.state_json FROM process_intent_commands cmd
          JOIN process_instances pi ON pi.id = cmd.instance_id JOIN stages s ON s.id = cmd.stage_id AND pi.run_id = s.run_id
          WHERE pi.run_id = $1 AND cmd.head = 1 AND cmd.command_id = 'migration-test'`, [requestRunId]);
        assert.deepEqual(transferred.rows, [{revision: 1, mode: "paused", state_json: intentState}]);
        const progress = await client.query(`SELECT format_version, revision, source_attempt, source_lease_id,
          state_json, state_sha256 FROM stage_checkpoints WHERE stage_id = $1`, [checkpointStage]);
        assert.deepEqual(progress.rows, [{format_version: 1, revision: 3, source_attempt: 1,
          source_lease_id: "old-lease", state_json: checkpointState, state_sha256: checkpointSha}]);
        const policy = await client.query(`SELECT r.context_sha256, r.verdict_json, r.messages_json, p.zone, k.enabled, d.is_public
          FROM request_data_runs r JOIN model_data_policies p ON p.node_id = $2
          JOIN knowledge_documents doc ON doc.id = $3 JOIN knowledge_collection_data_policies k ON doc.collection_id = k.collection_id
          JOIN knowledge_document_publications d ON d.document_id = doc.id WHERE r.run_id = $1`,
          [requestRunId, routeNodeId, protectedDocumentId]);
        assert.equal(policy.rowCount, 1);
        const route = policy.rows[0];
        assert.equal(route.context_sha256, contextSha256);
        assert.match(route.messages_json, /Synthetic migration reference/);
        assert.equal(JSON.parse(route.verdict_json).cloudAllowed, false);
        assert.deepEqual(JSON.parse(route.verdict_json).categories, ["commercial"]);
        assert.equal(route.zone, "internal");
        assert.equal(route.enabled, 1);
        assert.equal(route.is_public, 1);
        const names = await client.query(`
          SELECT p.project_id, p.id AS process_id, c.id AS credential_id, c.secret_blob
          FROM processes p JOIN credentials c ON c.project_id = p.project_id
          WHERE p.name = 'Same process' AND c.name = 'Same credentials' ORDER BY p.project_id
        `);
        assert.deepEqual(names.rows, byProject);
        const permissions = await client.query(`SELECT id,external_models_enabled,external_models_revision,direct_agents_enabled,direct_agents_revision,a2a_push_enabled,a2a_push_revision,mcp_http_enabled,mcp_http_revision FROM projects
          WHERE id IN ('names-a','names-b') ORDER BY id`);
        assert.deepEqual(permissions.rows,[
          {id:"names-a",external_models_enabled:0,external_models_revision:1,direct_agents_enabled:1,direct_agents_revision:0,a2a_push_enabled:0,a2a_push_revision:1,mcp_http_enabled:1,mcp_http_revision:0},
          {id:"names-b",external_models_enabled:1,external_models_revision:0,direct_agents_enabled:0,direct_agents_revision:1,a2a_push_enabled:1,a2a_push_revision:0,mcp_http_enabled:0,mcp_http_revision:1},
        ]);
        const notice = await client.query("SELECT project_id,policy_revision FROM a2a_push_configs WHERE id='old-notice'");
        assert.deepEqual(notice.rows,[{project_id:"names-a",policy_revision:0}]);
        const push = await client.query("SELECT project_id,actor,action,revision FROM model_audit WHERE target='policy:a2a-push'");
        assert.deepEqual(push.rows,[{project_id:"names-a",actor:"admin",action:"deny-a2a-push",revision:1}]);
        const httpPolicy = await client.query("SELECT project_id,actor,action,revision FROM model_audit WHERE target='policy:mcp-http'");
        assert.deepEqual(httpPolicy.rows,[{project_id:"names-b",actor:"owner",action:"deny-mcp-http",revision:1}]);
        const direct = await client.query("SELECT project_id,actor,action,revision FROM model_audit WHERE target='policy:direct-agents'");
        assert.deepEqual(direct.rows,[{project_id:"names-b",actor:"owner",action:"deny-direct-agents",revision:1}]);
        const decisions = await client.query(`SELECT project_id,actor,action,revision FROM model_audit WHERE target='policy:external-models'`);
        assert.deepEqual(decisions.rows,[{project_id:"names-a",actor:"operator",action:"deny-external-models",revision:1}]);
        const rows = await client.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM artifacts WHERE content_blob IS NOT NULL");
        assert.equal(Number(rows.rows[0]?.count ?? 0) >= 3, true);
        const tokens = await client.query<{ count: string }>(`
          SELECT COUNT(*)::text AS count FROM process_tokens
          WHERE id = 'z-parent-token' OR parent_token_id = 'z-parent-token'
        `);
        assert.equal(tokens.rows[0]?.count, "301");
        const receipt = await client.query("SELECT response_json, request_sha256 FROM process_scheduled_start_receipts WHERE project_id = 'default' AND idempotency_key = $1", [scheduledKey]);
        assert.equal(receipt.rowCount, 1);
        assert.deepEqual(JSON.parse(receipt.rows[0].response_json), scheduledReceipt);
        assert.match(receipt.rows[0].request_sha256, /^[a-f0-9]{64}$/);
        const ownership = await client.query("SELECT workflow_start_owner FROM process_instances WHERE id = $1", [scheduledReceipt!.instanceId]);
        assert.equal(ownership.rows[0].workflow_start_owner, "temporal_parent");
        const cancellation = await client.query("SELECT response_json, cancel_requested_at FROM process_scheduled_start_receipts WHERE project_id = 'default' AND idempotency_key = $1", [`agat-scheduled-v1:${"b".repeat(64)}`]);
        assert.equal(cancellation.rowCount, 1); assert.equal(cancellation.rows[0].response_json, "null");
        assert.equal(typeof cancellation.rows[0].cancel_requested_at, "string");
        const history = await client.query("SELECT manifest_json, installation_json FROM process_pack_history WHERE project_id = 'default' AND pack_id = 'internal-report' AND version = 1");
        const usage = await client.query("SELECT event_json FROM product_usage_events WHERE project_id = 'default'");
        assert.deepEqual(usage.rows, [{ event_json: usageFact }]);
        assert.equal(history.rowCount, 1);
        assert.equal(JSON.parse(history.rows[0].manifest_json).manifestSha256, getInternalReportPack().manifestSha256);
        assert.equal(JSON.parse(history.rows[0].installation_json).processId, packProcessId);
        const reviewed = await client.query("SELECT extraction_state, extraction_revision, extraction_report_json, extraction_review_json FROM knowledge_documents WHERE id = $1", [reviewedDocumentId]);
        assert.equal(reviewed.rows[0].extraction_state, "accepted_text");
        assert.equal(reviewed.rows[0].extraction_revision, extractionRevision);
        assert.equal(JSON.parse(reviewed.rows[0].extraction_review_json).extractionRevision, extractionRevision);
        assert.equal(JSON.parse(reviewed.rows[0].extraction_report_json).profile, "pdf-text-layer.v1");
        const office = await client.query("SELECT source_artifact_id, rendering_json, export_key, content_blob, sha256 FROM artifacts WHERE id = $1", [officeExportId]);
        assert.equal(office.rowCount, 1); assert.equal(office.rows[0].source_artifact_id, officeSourceId);
        assert.equal(JSON.parse(office.rows[0].rendering_json).format, "docx");
        assert.match(office.rows[0].export_key, /^[a-f0-9]{64}$/);
        assert.equal(office.rows[0].sha256, officeSha256);
        assert.equal(createHash("sha256").update(office.rows[0].content_blob).digest("hex"), officeSha256);
        const feedback = await client.query("SELECT d.artifact_id, d.revision, d.reason, d.binding_json, t.id AS task_id FROM business_report_decisions d JOIN business_report_rework_tasks t ON t.decision_id = d.id WHERE d.id = $1", [reportDecisionId]);
        assert.equal(feedback.rowCount, 1); assert.equal(feedback.rows[0].artifact_id, officeSourceId);
        assert.equal(feedback.rows[0].revision, 1); assert.equal(feedback.rows[0].task_id, reportReworkId);
        assert.match(feedback.rows[0].reason, /Synthetic migration feedback/);
        assert.equal(JSON.parse(feedback.rows[0].binding_json).artifactId, officeSourceId);
        const dataset = await client.query("SELECT content_sha256, knowledge_snapshot_json FROM eval_dataset_versions WHERE dataset_id = $1 AND version = 1", [reportDatasetId]);
        assert.equal(dataset.rowCount, 1); assert.equal(dataset.rows[0].content_sha256, reportDatasetSha256);
        const lineage = JSON.parse(dataset.rows[0].knowledge_snapshot_json).reportImport;
        assert.equal(lineage.source.artifactId, officeSourceId); assert.equal(lineage.source.decisionId, reportDecisionId);
        assert.equal(lineage.holdoutEligible, false); assert.equal(lineage.reviewConfirmed, true);
        const example = await client.query("SELECT reference_output FROM eval_examples WHERE dataset_id = $1 AND dataset_version = 1", [reportDatasetId]);
        assert.equal(example.rowCount, 1);
        assert.equal(createHash("sha256").update(example.rows[0].reference_output).digest("hex"), lineage.referenceSha256);
        assert.equal(lineage.referenceSha256, lineage.source.observedOutputSha256);
      } finally {
        await client.end();
      }

      const verified = await migrateSqliteToPostgres({
        ...base,
        mode: "verify",
        reportPath: verifyReportPath,
      });
      assert.equal(verified.success, true);
      assert.equal(verified.tables.every((table) => table.match), true);
      assert.equal(verified.artifacts.verified >= 3, true);

      const cyclic = new DatabaseSync(sourcePath);
      cyclic.exec("PRAGMA foreign_keys = OFF");
      const instance = cyclic.prepare("SELECT id FROM process_instances ORDER BY id LIMIT 1").get() as { id: string };
      const timestamp = new Date().toISOString();
      const insertCycle = cyclic.prepare(`
        INSERT INTO process_tokens (
          id, instance_id, parent_token_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, 'completed', ?, ?)
      `);
      insertCycle.run("cycle-left", instance.id, "cycle-right", timestamp, timestamp);
      insertCycle.run("cycle-right", instance.id, "cycle-left", timestamp, timestamp);
      cyclic.close();
      await assert.rejects(
        migrateSqliteToPostgres({
          ...base,
          mode: "verify",
          reportPath: path.join(root, "cycle-report.json"),
        }),
        /Self-reference cycle.*process_tokens/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("proves that a rehearsal import rolls back to its bootstrap baseline", {
    skip: !rehearsalSystemUrl || !rehearsalRuntimeUrl || !rehearsalTenantUrl,
  }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agat-state-rehearsal-"));
    const sourcePath = path.join(root, "source.sqlite");
    const artifactsDir = path.join(root, "artifacts");
    const reportPath = path.join(root, "rehearsal-report.json");
    const source = new AgatStore(sourcePath, {
      region: "eu-rehearsal-test",
      residencyDomain: "eu-test",
      artifactsDir,
      coordinatorInstanceId: "sqlite-rehearsal-source",
    });
    source.createAgent({
      name: "Rehearsal-only agent",
      role: "Must disappear with rollback",
      systemPrompt: "TEST",
    });
    source.close();
    try {
      const report = await migrateSqliteToPostgres({
        sourcePath,
        artifactsDir,
        reportPath,
        mode: "rehearse",
        targetUrl: rehearsalSystemUrl,
        targetRuntimeUrl: rehearsalRuntimeUrl,
        targetTenantUrl: rehearsalTenantUrl,
        sslMode: "disable",
        batchRows: 50,
        offlineConfirmation: "SOURCE_AND_WRITERS_STOPPED",
      });
      assert.equal(report.rollback.requested, true);
      assert.equal(report.rollback.verified, true);
      assert.equal(report.rollback.baselineSha256, report.rollback.restoredSha256);

      const client = new pg.Client({ connectionString: rehearsalSystemUrl, ssl: false });
      await client.connect();
      try {
        const result = await client.query<{ count: string }>(`
          SELECT COUNT(*)::text AS count FROM agents WHERE name = 'Rehearsal-only agent'
        `);
        assert.equal(result.rows[0]?.count, "0");
      } finally {
        await client.end();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
