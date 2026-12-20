import assert from "node:assert/strict";
import { verifyControlJoin } from "./control-join-fixture.js";
import { verifyInterruptedLeases, verifyReversedSignals } from "./http-replay-fixture.js";
import { duplicateReportMember } from "./duplicate-report-member.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { AuthenticationError } from "../src/auth.js";
import { CoordinatorTelemetry } from "../src/telemetry.js";
import { AgatStore } from "../src/database.js";
import { normalizeProcessScheduleInput, processScheduleDefinition } from "../src/process-runtime.js";
import type { ProcessGraph } from "../src/types.js";

const stores: AgatStore[] = [];

afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
});

function createStore(telemetry?: CoordinatorTelemetry): AgatStore {
  const store = new AgatStore(":memory:", { seedDemo: false, ...(telemetry && {telemetry}), credentialsKey: "process-1.2-tests" });
  stores.push(store);
  return store;
}

function node(id: string, type: ProcessGraph["nodes"][number]["type"], config: ProcessGraph["nodes"][number]["config"] = {}) {
  return { id, type, name: id, position: { x: 100, y: 100 }, config };
}

function parallelGraph(): ProcessGraph {
  return {
    nodes: [
      node("start", "start"),
      node("fork", "parallel_fork"),
      node("left", "transform", { template: "left:{{ input }}" }),
      node("right", "transform", { template: "right:{{ input }}" }),
      node("join", "parallel_join", { forkId: "fork" }),
      node("end", "end"),
    ],
    edges: [
      { id: "start-fork", source: "start", target: "fork", branch: "default" },
      { id: "fork-left", source: "fork", target: "left", branch: "default" },
      { id: "fork-right", source: "fork", target: "right", branch: "default" },
      { id: "left-join", source: "left", target: "join", branch: "default" },
      { id: "right-join", source: "right", target: "join", branch: "default" },
      { id: "join-end", source: "join", target: "end", branch: "default" },
    ],
  };
}

function httpGraph(withCompensation: boolean): ProcessGraph {
  const firstConfig: ProcessGraph["nodes"][number]["config"] = {
    method: "POST",
    url: "https://example.test/orders",
    headers: { "Content-Type": "application/json" },
    body: '{"value":"{{ input }}"}',
    timeoutSeconds: 10,
    idempotencyHeader: "Idempotency-Key",
    ...(withCompensation ? {
      compensation: {
        method: "POST" as const,
        url: "https://example.test/orders/undo",
        headers: {},
        body: '{"source":{{ lastOutput }}}',
        timeoutSeconds: 10,
      },
    } : {}),
  };
  const nodes = [
    node("start", "start"),
    node("create", "http", firstConfig),
    ...(withCompensation
      ? [node("follow-up", "http", {
        method: "POST",
        url: "https://example.test/fail",
        headers: {},
        body: "{}",
        timeoutSeconds: 10,
      })]
      : []),
    node("end", "end"),
  ];
  return {
    nodes,
    edges: nodes.slice(0, -1).map((source, index) => ({
      id: `${source.id}-${nodes[index + 1]!.id}`,
      source: source.id,
      target: nodes[index + 1]!.id,
      branch: "default",
    })),
  };
}

function registerWorker(store: AgatStore): string {
  return store.registerNode({
    enrollmentToken: "unused",
    name: "process-worker",
    platform: "test",
    models: [],
    maxConcurrency: 2,
    agentRuntimes: ["single"],
  }).id;
}

describe("process builder 1.2", () => {
  it("stores one run-owned result for a join with no stages and its replay", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-control-join-"));
    const store = new AgatStore(":memory:", {seedDemo: false, artifactsDir: dir});
    try {
      verifyControlJoin(store, store);
    } finally {
      store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it("forks deterministic tokens, joins every branch once and preserves branch order", () => {
    const store = createStore();
    const process = store.createProcess({ name: "Parallel", graph: parallelGraph() });
    store.publishProcess(String(process.id));

    const instance = store.startProcess(String(process.id), { input: "payload" })!;
    assert.equal(instance.status, "completed");
    const persisted = store.db.prepare("SELECT last_output FROM process_instances WHERE id = ?")
      .get(String(instance.id)) as { last_output: string };
    assert.deepEqual(JSON.parse(persisted.last_output), [
      { branch: "fork-left", output: "left:payload" },
      { branch: "fork-right", output: "right:payload" },
    ]);
    const details = store.getRun(String(instance.runId))!;
    const trace = store.getRunTrace(String(instance.runId))!;
    const snapshot = (store.getOverview().runs as Record<string, unknown>[])[0]!;
    const result = (run: unknown) => (run as {process: {result?: unknown}}).process.result;
    assert.deepEqual(result(details), {source: "instance", text: persisted.last_output});
    assert.deepEqual(result(trace.run), result(details));
    assert.deepEqual(result(snapshot), {source: "instance"});
    assert.equal(JSON.stringify(snapshot).includes(JSON.stringify(persisted.last_output)), false);
    assert.equal(store.getRun(String(instance.runId), "another"), null);
    const replay = store.replayProcessInstance(String(instance.id), {mode: "safe"})!;
    assert.deepEqual(result(store.getRun(String(replay.runId))), result(details));
    const arrivals = store.db.prepare("SELECT COUNT(*) AS count FROM process_join_arrivals WHERE instance_id = ?").get(String(instance.id)) as { count: number };
    assert.equal(arrivals.count, 2);
  });

  it("uses the final transformation after a join and omits the result while a later approval is pending", () => {
    const store = createStore();
    const graph = parallelGraph();
    graph.edges.at(-1)!.target = "confirm";
    graph.nodes.push(node("confirm", "approval"), node("summary", "transform", {template: "Итог проверен"}));
    graph.edges.push({id: "confirm-summary", source: "confirm", target: "summary", branch: "default"},
      {id: "summary-end", source: "summary", target: "end", branch: "default"});
    const process = store.createProcess({name: "Approval", graph});
    store.publishProcess(String(process.id));
    const instance = store.startProcess(String(process.id), {input: "payload"})!;
    const result = () => (store.getRun(String(instance.runId))!.process as {result?: unknown}).result;
    assert.equal(result(), undefined);
    const [{stageId}] = store.getOverview().approvals as [{stageId: string}];
    store.decideApproval(stageId, true);
    assert.deepEqual(result(), {source: "instance", text: "Итог проверен"});
  });

  it("rejects a fork branch that can reach end without its paired join", () => {
    const store = createStore();
    const graph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("fork", "parallel_fork"),
        node("choice", "condition", {
          condition: { source: "last_output", operator: "contains", value: "join", caseSensitive: false },
        }),
        node("right", "transform", { template: "right" }),
        node("join", "parallel_join", { forkId: "fork" }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-fork", source: "start", target: "fork", branch: "default" },
        { id: "fork-choice", source: "fork", target: "choice", branch: "default" },
        { id: "fork-right", source: "fork", target: "right", branch: "default" },
        { id: "choice-join", source: "choice", target: "join", branch: "true" },
        { id: "choice-end", source: "choice", target: "end", branch: "false" },
        { id: "right-join", source: "right", target: "join", branch: "default" },
        { id: "join-end", source: "join", target: "end", branch: "default" },
      ],
    };
    assert.throws(() => store.createProcess({ name: "Bypass join", graph }), /обойти join/);
  });

  it("waits on a separately addressable external signal and exposes an idempotent webhook trigger", () => {
    const store = createStore();
    const graph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("signal", "signal", {
          signalName: "order.confirmed",
          signalCorrelationKey: "{{ input }}",
          signalTimeoutSeconds: 3_600,
        }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-signal", source: "start", target: "signal", branch: "default" },
        { id: "signal-end", source: "signal", target: "end", branch: "default" },
      ],
    };
    const process = store.createProcess({ name: "Signal", graph });
    store.publishProcess(String(process.id));
    const instance = store.startProcess(String(process.id), { input: "order-7" })!;
    assert.equal(instance.status, "waiting_external");
    const pendingSignals = instance.pendingSignals as Array<Record<string, unknown>>;
    assert.equal(pendingSignals.length, 1);
    assert.equal(pendingSignals[0]?.name, "order.confirmed");
    assert.equal(pendingSignals[0]?.correlationKey, "order-7");
    assert.equal(typeof pendingSignals[0]?.expiresAt, "string");

    const webhook = store.createProcessWebhook(String(process.id), {
      name: "Order callback",
      kind: "signal",
      signalName: "order.confirmed",
    });
    assert.equal(store.invokeProcessWebhook(String(webhook.id), "wrong", { correlationKey: "order-7" }, "delivery-1"), null);
    const delivered = store.invokeProcessWebhook(String(webhook.id), String(webhook.token), {
      correlationKey: "order-7",
      payload: { accepted: true },
    }, "delivery-1")!;
    assert.equal(delivered.delivered, true);
    assert.equal(store.getProcessInstance(String(instance.id))?.status, "completed");
    const duplicate = store.invokeProcessWebhook(String(webhook.id), String(webhook.token), {}, "delivery-1")!;
    assert.equal(duplicate.duplicate, true);
    const receipt = store.getProcessWebhookReceipt(String(webhook.id), "delivery-1");
    assert.ok(receipt?.outcome === "matched");
    assert.equal(receipt.runId, instance.runId);
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.runtime, "database");
    assert.doesNotMatch(JSON.stringify(receipt), /order-7|accepted":|delivery-1/);
    for (const changed of [
      "bad json",
      JSON.stringify({...delivered, projectId: "other"}),
      JSON.stringify({...delivered, instanceIds: ["missing"]}),
      JSON.stringify({...delivered, instanceIds: [instance.id, instance.id]}),
    ]) {
      store.db.prepare("UPDATE process_webhook_receipts SET response_json = ? WHERE webhook_id = ?")
        .run(changed, String(webhook.id));
      assert.deepEqual(store.getProcessWebhookReceipt(String(webhook.id), "delivery-1"),
        {kind: "signal", outcome: "unavailable", acceptedAt: receipt.acceptedAt});
    }
  });

  it("starts webhook instances exactly once for one Idempotency-Key", () => {
    const store = createStore();
    const graph: ProcessGraph = {
      nodes: [node("start", "start"), node("end", "end")],
      edges: [{ id: "start-end", source: "start", target: "end", branch: "default" }],
    };
    const process = store.createProcess({ name: "Webhook start", graph });
    store.publishProcess(String(process.id));
    const webhook = store.createProcessWebhook(String(process.id), { name: "Start", kind: "start" });
    assert.throws(
      () => store.invokeProcessWebhook(String(webhook.id), String(webhook.token), { input: "x" }, null),
      /Idempotency-Key/,
    );
    const first = store.invokeProcessWebhook(String(webhook.id), String(webhook.token), { input: "x", priority: 79.5 }, "request-1")!;
    const second = store.invokeProcessWebhook(String(webhook.id), String(webhook.token), { input: "changed", priority: 12 }, "request-1")!;
    assert.equal(first.priority, 79);
    assert.equal(second.priority, first.priority);
    const firstInstance = first.instance as Record<string, unknown>;
    const secondInstance = second.instance as Record<string, unknown>;
    assert.equal(second.duplicate, true);
    assert.equal(secondInstance.id, firstInstance.id);
    assert.equal(store.listProcessInstances().length, 1);
    // An old coordinator persisted no priority, but the run already has it.
    const legacy = {...first};
    delete legacy.priority;
    store.db.prepare("UPDATE process_webhook_receipts SET response_json = ? WHERE webhook_id = ? AND idempotency_key = ?")
      .run(JSON.stringify(legacy), String(webhook.id), "request-1");
    const rotated = store.rotateProcessWebhook(String(webhook.id))!;
    assert.equal(store.invokeProcessWebhook(String(webhook.id), String(webhook.token), { input: "x" }, "request-1"), null);
    const afterRotation = store.invokeProcessWebhook(String(webhook.id), String(rotated.token), { input: "x" }, "request-1")!;
    assert.equal(afterRotation.duplicate, true);
    assert.equal(afterRotation.priority, 79);
    assert.equal((afterRotation.instance as Record<string, unknown>).id, firstInstance.id);
    assert.equal(store.listProcessInstances().length, 1);
    assert.throws(
      () => store.invokeProcessWebhook(
        String(webhook.id),
        String(rotated.token),
        { input: "x".repeat(100_001) },
        "request-too-large",
      ),
      /максимум 100000/,
    );
    assert.equal(store.listProcessInstances().length, 1);
    store.db.prepare("DELETE FROM runs WHERE id = ?").run(String(firstInstance.runId));
    const afterCleanup = () => store.invokeProcessWebhook(
      String(webhook.id), String(rotated.token), {input: "changed", priority: 12}, "request-1")!;
    const saved = afterCleanup();
    assert.equal(saved.duplicate, true);
    assert.equal(saved.runUnavailable, true);
    assert.equal(saved.priority, 79);
    store.db.prepare("UPDATE process_webhook_receipts SET response_json = ? WHERE webhook_id = ? AND idempotency_key = ?")
      .run(JSON.stringify(legacy), String(webhook.id), "request-1");
    const unknown = afterCleanup();
    assert.equal(unknown.runUnavailable, true);
    assert.equal(Object.hasOwn(unknown, "priority"), false);
    assert.equal(store.listProcessInstances().length, 0);
  });

  it("observes a signal completing a partial start and replay without verifying a full scenario", () => {
    const store = new AgatStore(":memory:", {seedDemo: false, temporalProcesses: true});
    stores.push(store);
    const graph: ProcessGraph = {
      nodes: [node("start", "start"), node("hold", "signal", {signalName: "ready", signalTimeoutSeconds: 3600}),
        node("end", "end")],
      edges: [{id: "in", source: "start", target: "hold", branch: "default"},
        {id: "out", source: "hold", target: "end", branch: "default"}],
    };
    const id = String(store.createProcess({name: "Partial", graph}).id);
    store.publishProcess(id);
    const hook = store.createProcessWebhook(id, {name: "Ready", kind: "signal", signalName: "ready"});
    const partial = store.startProcess(id, {input: "Test", version: 1, startNodeId: "hold"})!;
    const check = (instance: Record<string, unknown>, key: string) => {
      const instanceId = String(instance.id);
      assert.equal(instance.status, "waiting_external");
      store.invokeProcessWebhook(String(hook.id), String(hook.token), {instanceId, payload: "OK"}, key);
      const receipt = () => store.getProcessWebhookReceipt(String(hook.id), key);
      const before = receipt();
      assert.ok(before?.outcome === "matched");
      assert.equal(before.status, "completed");
      assert.equal(before.temporalObserved, false);
      assert.equal(store.temporalProcessTick(instanceId, "default")?.status, "completed");
      assert.deepEqual(receipt(), {...before, temporalObserved: true});
      assert.equal(store.preflightProcess(id, {version: 1}, "default", {runtime: {mode: "temporal", connected: true}})!.scenarioVerified, false);
      assert.equal(store.listEvents(0, 1000).filter(e => e.type === "process.scenario.started").length, 0);
    };
    check(partial, "one");
    check(store.replayProcessInstance(String(partial.id), {mode: "live"})!, "two");
  });

  it("pins subprocess versions and clones reusable templates", () => {
    const store = createStore();
    const childGraph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("transform", "transform", { template: "child:{{ input }}" }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-transform", source: "start", target: "transform", branch: "default" },
        { id: "transform-end", source: "transform", target: "end", branch: "default" },
      ],
    };
    const child = store.createProcess({ name: "Child", graph: childGraph, isTemplate: true });
    store.publishProcess(String(child.id));
    const clone = store.createProcess({ name: "From template", templateId: String(child.id) });
    assert.deepEqual(clone.draftGraph, childGraph);

    const parentGraph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("subprocess", "subprocess", {
          subprocessProcessId: String(child.id),
          subprocessInputTemplate: "{{ input }}",
        }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-sub", source: "start", target: "subprocess", branch: "default" },
        { id: "sub-end", source: "subprocess", target: "end", branch: "default" },
      ],
    };
    const parent = store.createProcess({ name: "Parent", graph: parentGraph });
    store.publishProcess(String(parent.id));
    const published = store.getProcessVersion(String(parent.id), 1)!;
    const pinnedNode = (published.graph as ProcessGraph).nodes.find((candidate) => candidate.id === "subprocess")!;
    assert.equal(pinnedNode.config.subprocessVersion, 1);
    const instance = store.startProcess(String(parent.id), { input: "payload" })!;
    assert.equal(instance.status, "completed");
    assert.equal(store.db.prepare("SELECT last_output FROM process_instances WHERE id = ?").get(String(instance.id))?.last_output, "child:payload");
  });

  it("resolves embedded subprocess events to the root runtime owner", () => {
    const store = createStore();
    const childGraph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("signal", "signal", { signalName: "child.ready", signalCorrelationKey: "{{ input }}", signalTimeoutSeconds: 60 }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-signal", source: "start", target: "signal", branch: "default" },
        { id: "signal-end", source: "signal", target: "end", branch: "default" },
      ],
    };
    const child = store.createProcess({ name: "Waiting child", graph: childGraph });
    store.publishProcess(String(child.id));
    const parentGraph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("child", "subprocess", { subprocessProcessId: String(child.id), subprocessInputTemplate: "{{ input }}" }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-child", source: "start", target: "child", branch: "default" },
        { id: "child-end", source: "child", target: "end", branch: "default" },
      ],
    };
    const parent = store.createProcess({ name: "Waiting parent", graph: parentGraph });
    store.publishProcess(String(parent.id));
    const parentInstance = store.startProcess(String(parent.id), { input: "correlation-1" })!;
    const childInstance = (parentInstance.embeddedSubprocesses as Array<Record<string, unknown>>)[0]!;
    assert.equal(store.processRuntimeOwnerInstance(String(childInstance.id)), parentInstance.id);
    const hook = store.createProcessWebhook(String(child.id), {kind: "signal", name: "Child ready", signalName: "child.ready"});
    const delivered = store.invokeProcessWebhook(String(hook.id), String(hook.token), {
      instanceId: String(childInstance.id), payload: "ready",
    }, "child-1")!;
    const result = store.getProcessWebhookReceipt(String(hook.id), "child-1");
    assert.ok(result?.outcome === "matched");
    assert.equal(result.runtime, "embedded");
    assert.equal(result.temporalObserved, false);
    assert.equal(result.status, "completed");
    assert.equal(result.runId, store.getProcessInstance(String(childInstance.id))?.runId);
    assert.notEqual(result.runId, parentInstance.runId);
    assert.equal(delivered.delivered, true);
    assert.equal(store.getProcessInstance(String(parentInstance.id))?.status, "completed");
    assert.equal(store.processRuntimeOwnerInstance(String(childInstance.id)), parentInstance.id);
  });

  it("cancels pending signals and embedded subprocesses without allowing late resurrection", () => {
    const store = createStore();
    const childGraph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("signal", "signal", { signalName: "child.late", signalTimeoutSeconds: 3_600 }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-signal", source: "start", target: "signal", branch: "default" },
        { id: "signal-end", source: "signal", target: "end", branch: "default" },
      ],
    };
    const child = store.createProcess({ name: "Cancelled child", graph: childGraph });
    store.publishProcess(String(child.id));
    const parentGraph: ProcessGraph = {
      nodes: [
        node("start", "start"),
        node("child", "subprocess", { subprocessProcessId: String(child.id), subprocessInputTemplate: "{{ input }}" }),
        node("end", "end"),
      ],
      edges: [
        { id: "start-child", source: "start", target: "child", branch: "default" },
        { id: "child-end", source: "child", target: "end", branch: "default" },
      ],
    };
    const parent = store.createProcess({ name: "Cancelled parent", graph: parentGraph });
    store.publishProcess(String(parent.id));
    const parentInstance = store.startProcess(String(parent.id), { input: "payload" })!;
    const childInstance = (parentInstance.embeddedSubprocesses as Array<Record<string, unknown>>)[0]!;

    assert.equal(store.cancelProcessInstance(String(parentInstance.id)), true);
    assert.equal(store.getProcessInstance(String(parentInstance.id))?.status, "cancelled");
    assert.equal(store.getProcessInstance(String(childInstance.id))?.status, "cancelled");
    const delivered = store.deliverProcessSignal(String(child.id), "child.late", {
      instanceId: String(childInstance.id),
      payload: "too late",
    })!;
    assert.equal(delivered.delivered, false);
    assert.equal(store.getProcessInstance(String(parentInstance.id))?.status, "cancelled");
    assert.equal(store.getProcessInstance(String(childInstance.id))?.status, "cancelled");
    assert.equal(
      (store.db.prepare("SELECT status FROM process_subprocess_links WHERE child_instance_id = ?")
        .get(String(childInstance.id)) as { status: string }).status,
      "cancelled",
    );
    assert.equal(
      (store.db.prepare("SELECT status FROM process_signal_waits WHERE instance_id = ?")
        .get(String(childInstance.id)) as { status: string }).status,
      "cancelled",
    );

    const replay = store.replayProcessInstance(String(parentInstance.id), {mode: "safe"})!;
    assert.equal(replay.status, "failed");
    assert.match(String(replay.error), /результат дочернего процесса/);
    assert.deepEqual(replay.embeddedSubprocesses, []);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM process_subprocess_links").get()!.count, 1);
    const stopped = store.listEvents().find(event => event.runId === replay.runId && event.type === "stage.failed");
    assert.equal(stopped?.data?.replayMissingResult, "subprocess");
  });

  it("diffs immutable versions and round-trips BPMN 2.0 extensions", () => {
    const store = createStore();
    const original = parallelGraph();
    original.nodes.find((candidate) => candidate.id === "left")!.id = "9 left/branch";
    original.edges.find((edge) => edge.id === "fork-left")!.target = "9 left/branch";
    original.edges.find((edge) => edge.id === "left-join")!.source = "9 left/branch";
    const process = store.createProcess({ name: "Versioned", description: "v1", graph: original });
    store.publishProcess(String(process.id));
    const changed = structuredClone(original);
    changed.nodes.find((candidate) => candidate.id === "9 left/branch")!.config.template = "changed:{{ input }}";
    store.updateProcess(String(process.id), { name: "Versioned", description: "v2", graph: changed });
    store.publishProcess(String(process.id));
    const diff = store.diffProcessVersions(String(process.id), 1, 2)!;
    assert.equal(diff.summary.changedNodes, 1);
    assert.equal(diff.summary.metadataChanged, true);

    const bpmn = store.exportProcessBpmn(String(process.id), 2)!;
    assert.match(bpmn, /xmlns:bpmn="http:\/\/www\.omg\.org\/spec\/BPMN\/20100524\/MODEL"/);
    assert.match(bpmn, /gatewayDirection="Diverging"/);
    assert.match(bpmn, /agat:id="9 left\/branch"/);
    assert.doesNotMatch(bpmn, /\sid="9 left\/branch"/);
    const imported = store.importProcessBpmn(bpmn, { name: "Imported version" });
    store.publishProcess(String(imported.id));
    const importedGraph = store.getProcessVersion(String(imported.id), 1)!.graph as ProcessGraph;
    assert.equal(importedGraph.nodes.find((candidate) => candidate.id === "join")?.config.forkId, "fork");
    assert.ok(importedGraph.nodes.some((candidate) => candidate.id === "9 left/branch"));
  });

  it("imports a standard BPMN parallel gateway without AGAT extensions", () => {
    const store = createStore();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL">
        <process id="external" name="External BPMN" isExecutable="true">
          <startEvent id="start" name="Start" />
          <parallelGateway id="fork" name="Fork" gatewayDirection="Diverging" />
          <task id="left" name="Left" />
          <task id="right" name="Right" />
          <parallelGateway id="join" name="Join" gatewayDirection="Converging" />
          <endEvent id="end" name="End" />
          <sequenceFlow id="a" sourceRef="start" targetRef="fork" />
          <sequenceFlow id="b" sourceRef="fork" targetRef="left" />
          <sequenceFlow id="c" sourceRef="fork" targetRef="right" />
          <sequenceFlow id="d" sourceRef="left" targetRef="join" />
          <sequenceFlow id="e" sourceRef="right" targetRef="join" />
          <sequenceFlow id="f" sourceRef="join" targetRef="end" />
        </process>
      </definitions>`;
    const imported = store.importProcessBpmn(xml);
    const graph = imported.draftGraph as ProcessGraph;
    assert.equal(graph.nodes.find((candidate) => candidate.id === "fork")?.type, "parallel_fork");
    assert.equal(graph.nodes.find((candidate) => candidate.id === "join")?.config.forkId, "fork");
    assert.doesNotThrow(() => store.publishProcess(String(imported.id)));
  });

  it("rejects ambiguous multi-process BPMN instead of merging definitions", () => {
    const store = createStore();
    const xml = `<?xml version="1.0"?><definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL">
      <process id="one"><startEvent id="start-one"/><endEvent id="end-one"/><sequenceFlow id="one-flow" sourceRef="start-one" targetRef="end-one"/></process>
      <process id="two"><startEvent id="start-two"/><endEvent id="end-two"/><sequenceFlow id="two-flow" sourceRef="start-two" targetRef="end-two"/></process>
    </definitions>`;
    assert.throws(() => store.importProcessBpmn(xml), /ровно один process/);
  });

  it("reuses recorded side effects in safe instance replay and sends deterministic idempotency keys", () => {
    const store = createStore();
    const workerId = registerWorker(store);
    const process = store.createProcess({ name: "Replay", graph: httpGraph(false) });
    store.publishProcess(String(process.id));
    const source = store.startProcess(String(process.id), { input: "payload" })!;
    const lease = store.leaseNext(workerId)!;
    assert.equal(lease.activity?.kind, "http");
    const key = lease.activity?.request.headers["Idempotency-Key"];
    assert.match(key ?? "", /^agat-[0-9a-f]{64}$/);
    store.completeLease(workerId, lease.leaseId, '{"created":true}');
    assert.equal(store.getProcessInstance(String(source.id))?.status, "completed");

    const replay = store.replayProcessInstance(String(source.id), { mode: "safe" })!;
    assert.equal(replay.status, "completed");
    assert.equal(replay.replayOfInstanceId, source.id);
    assert.equal(store.leaseNext(workerId), null);
  });

  it("stops a queued or retried pre-upgrade HTTP test with no stored key, while allowing GET", () => {
    const store = createStore();
    const worker = registerWorker(store);
    for (const [method, attempt] of [["POST", 0], ["POST", 1], ["GET", 1]] as const) {
      const {runId} = store.testProcessNode({input: "7", node: node("one", "http", {
        method, url: "https://example.test/items", headers: {}, body: "{{ input }}",
      })});
      const legacy = {credentialId: "", request: {method, url: "https://example.test/items", headers: {},
        body: method === "GET" ? null : "7", timeoutSeconds: 10}};
      store.db.prepare("UPDATE stages SET activity_json = ?, idempotency_key = NULL, attempt = ? WHERE run_id = ?")
        .run(JSON.stringify(legacy), attempt, runId!);
      const lease = store.leaseNext(worker);
      if (method === "GET") {
        assert.equal(lease!.activity?.request.method, "GET");
        store.completeLease(worker, lease!.leaseId, "ok");
      } else {
        assert.equal(lease, null);
        assert.equal(store.getRun(runId!)!.status, "failed");
        const failure = store.listEvents().filter(event => event.runId === runId && event.type === "stage.failed");
        assert.equal(failure.length, 1);
        assert.match(failure[0]!.message, /ключа.*целевой системе/);
        assert.equal(store.leaseNext(worker), null);
      }
    }
  });

  it("pins the same retry key for a standalone HTTP node test and keeps GET free of added keys", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const test = (method: "GET" | "DELETE" | "POST") => {
      const result = store.testProcessNode({input: "7", node: node("one", "http", {
        method, url: "https://example.test/orders/{{ input }}", headers: {}, idempotencyHeader: "X-Operation",
        body: "{{ input }}",
      })});
      const lease = store.leaseNext(worker)!;
      assert.equal(lease.run.id, result.runId);
      assert.equal(lease.activity!.request.method, method);
      assert.equal(lease.activity!.request.body, method === "POST" ? "7" : null);
      return lease;
    };
    const keys = new Set<string>();
    for (const method of ["POST", "POST", "DELETE", "GET"] as const) {
      const lease = test(method);
      const key = lease.activity!.request.headers["X-Operation"];
      if (method === "GET") assert.equal(key, undefined);
      else {
        assert.match(key ?? "", /^agat-[0-9a-f]{64}$/);
        keys.add(key!);
      }
      assert.equal(store.failLease(worker, lease.leaseId, "Timeout").retrying, true);
      const retry = store.leaseNext(worker)!;
      assert.deepEqual(retry.activity!.request, lease.activity!.request);
      store.completeLease(worker, retry.leaseId, "done");
    }
    assert.equal(keys.size, 3);
  });

  it("keeps SQLite compensation binding and deletion exclusive on two connections", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-undo-key-"));
    const open = () => new AgatStore(path.join(directory, "store.db"), {
      seedDemo: false, artifactsDir: directory, credentialsKey: "fixture-only",
    });
    const first = open(), second = open();
    const prepare = first.db.prepare.bind(first.db);
    try {
      second.db.exec("PRAGMA busy_timeout = 20");
      const key = (name: string) => String(first.createCredential({ name, type: "api_key", data: { apiKey: "fixture" } }).id);
      const id = key("Undo");
      const name = "Orders";
      const graph = httpGraph(true);
      graph.nodes[1]!.config.compensation!.credentialId = id;
      let attempts = 0;
      first.db.prepare = sql => {
        if (sql.includes("INSERT INTO processes(")) {
          attempts++;
          assert.throws(() => second.deleteCredential(id), /database is locked/);
        }
        return prepare(sql);
      };
      const processId = String(first.createProcess({ name, graph }).id);
      first.db.prepare = prepare;
      assert.equal(attempts, 1);
      assert.throws(() => second.deleteCredential(id), /используются в процессе/);
      const other = key("Other");
      graph.nodes[1]!.config.compensation!.credentialId = other;
      const change = () => second.updateProcess(processId, { name, graph });
      first.db.prepare = sql => {
        if (sql.includes("DELETE FROM credentials WHERE id")) {
          attempts++;
          assert.throws(change, /database is locked/);
        }
        return prepare(sql);
      };
      assert.equal(first.deleteCredential(other), true);
      assert.equal(attempts, 2);
      assert.throws(change, /compensation credentials/);
      assert.ok(second.publishProcess(processId));
    } finally {
      first.db.prepare = prepare;
      second.close();
      first.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not silently drop credential references in an unreadable project graph", () => {
    const store = createStore();
    const id = String(store.createCredential({ name: "Undo", type: "api_key", data: { apiKey: "fixture" } }).id);
    const graph = httpGraph(true);
    const processId = String(store.createProcess({ name: "Orders", graph }).id);
    store.publishProcess(processId);
    store.db.prepare("UPDATE processes SET draft_graph_json = ? WHERE id = ?").run("{", processId);
    assert.throws(() => store.deleteCredential(id), /графы процессов/);
    store.db.prepare("UPDATE processes SET draft_graph_json = ? WHERE id = ?").run(JSON.stringify(graph), processId);
    store.db.prepare("UPDATE process_versions SET graph_json = ? WHERE process_id = ?")
      .run('{"nodes":[],"nodes":[]}', processId);
    assert.throws(() => store.deleteCredential(id), /графы процессов/);
    store.db.prepare("UPDATE process_versions SET graph_json = ? WHERE process_id = ?").run(JSON.stringify(graph), processId);
    assert.equal(store.deleteCredential(id), true);
  });

  it("protects credentials used only for compensation in drafts and earlier published versions", () => {
    const store = createStore();
    const make = (name: string) => String(store.createCredential({ name, type: "api_key", data: { apiKey: "fixture" } }).id);
    const graph = (id: string) => {
      const revision = httpGraph(true);
      revision.nodes[1]!.config.compensation!.credentialId = id;
      return revision;
    };
    const id = make("Undo");
    const temporary = make("Temporary");
    const name = "Orders";
    const processId = String(store.createProcess({ name, graph: graph(temporary) }).id);
    assert.throws(() => store.deleteCredential(temporary), /используются в процессе/);
    store.updateProcess(processId, { name, graph: graph(id) });
    assert.equal(store.deleteCredential(temporary), true);
    assert.throws(() => store.deleteCredential(id), /используются в процессе/);
    store.publishProcess(processId);
    store.updateProcess(processId, { name, graph: httpGraph(false) });
    store.publishProcess(processId);
    assert.throws(() => store.deleteCredential(id), /опубликованной версии процесса/);
    assert.deepEqual(store.listCredentials().map(item => item.id), [id]);
    assert.throws(() => store.updateProcess(processId, { name, graph: graph(temporary) }), /credentials/);
    assert.throws(() => store.createProcess({ name: "Missing", graph: graph(temporary) }), /credentials/);
  });

  it("keeps one HTTP write and one undo across timeouts, rotation, expired leases and mixed-case headers", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const config = (headerName: string, headerValue: string) => ({
      type: "http_header" as const, name: "Synthetic request marker", data: {headerName, headerValue},
    });
    const id = String(store.createCredential(config("X-Marker", "first")).id);
    const graph = httpGraph(true);
    const create = graph.nodes[1]!.config;
    create.credentialId = id;
    create.idempotencyHeader = "X-Operation";
    create.compensation!.headers = {"X-Operation": "placeholder", "x-OPERATION": "second placeholder"};
    const process = store.createProcess({name: "Delivery", graph});
    store.publishProcess(String(process.id));
    const instance = store.startProcess(String(process.id), {input: "same payload"})!;
    const first = store.leaseNext(worker)!;
    const key = first.activity!.request.headers["X-Operation"]!;
    assert.match(key, /^agat-[a-f0-9]{64}$/);
    assert.equal(first.activity!.request.headers["X-Marker"], "first");
    assert.equal(store.failLease(worker, first.leaseId, "Timeout after delivery").retrying, true);
    store.updateCredential(id, config("x-OPERATION", "rotated"));
    const retry = store.leaseNext(worker)!;
    store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run("2000-01-01T00:00:00.000Z", retry.leaseId);
    store.updateCredential(id, config("X-operation", "rotated again"));
    const last = store.leaseNext(worker)!;
    assert.notEqual(last.leaseId, retry.leaseId);
    assert.throws(() => store.completeLease(worker, retry.leaseId, "obsolete"), /аренда/);
    store.completeLease(worker, last.leaseId, '{"order":8}');
    const next = store.leaseNext(worker)!;
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(next.leaseId);
    assert.equal(store.failLease(worker, next.leaseId, "Other step failed").retrying, false);
    const undo = store.leaseNext(worker)!;
    assert.equal(store.failLease(worker, undo.leaseId, "Timeout after undo").retrying, true);
    const repeatUndo = store.leaseNext(worker)!;
    store.completeLease(worker, repeatUndo.leaseId, "undone");

    // Let the actual worker form each urllib Request. A simulated recipient
    // records its first write per key and loses the response, without network I/O.
    const requests = [first, retry, last, undo, repeatUndo].map(lease => lease.activity!.request);
    const received = JSON.parse(execFileSync("python3", ["-c", `
import json, socket, sys
from unittest.mock import patch
import web_tools
records = {}
attempts = []
def receive(req, timeout):
    key = req.get_header("X-operation")
    body = (req.get_method(), req.full_url, req.data.decode())
    assert records.setdefault(key, body) == body
    attempts.append(key)
    raise TimeoutError()
with patch("web_tools.socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), \\
     patch("web_tools.urllib.request.build_opener") as opener:
    opener.return_value.open.side_effect = receive
    for item in json.load(sys.stdin):
        try:
            web_tools.execute_http_activity(item)
        except TimeoutError:
            pass
print(json.dumps({"attempts": attempts, "writes": len(records)}))
`], {cwd: fileURLToPath(new URL("../../../workers/", import.meta.url)), input: JSON.stringify(requests), encoding: "utf8"}));
    assert.deepEqual(received, {attempts: [key, key, key, key + "-compensate", key + "-compensate"], writes: 2});
    for (const request of requests) {
      assert.deepEqual(Object.keys(request.headers).filter(name => name.toLowerCase() === "x-operation"), ["X-Operation"]);
    }
    assert.equal(store.getProcessInstance(String(instance.id))!.status, "failed");
  });

  it("never substitutes a completed compensation for a missing HTTP result on a later safe replay visit", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const graph = httpGraph(true);
    graph.nodes[2] = node("loop", "loop", {
      condition: {source: "last_output", operator: "contains", value: "repeat", caseSensitive: false}, maxIterations: 2,
    });
    graph.edges = [
      {id: "first", source: "start", target: "create", branch: "default"},
      {id: "check", source: "create", target: "loop", branch: "default"},
      {id: "again", source: "loop", target: "create", branch: "repeat"},
      {id: "stop", source: "loop", target: "end", branch: "exit"},
    ];
    const process = store.createProcess({name: "Revisit", graph});
    store.publishProcess(String(process.id));
    const source = store.startProcess(String(process.id), {input: "request"})!;
    const one = store.leaseNext(worker)!;
    store.completeLease(worker, one.leaseId, "repeat");
    const two = store.leaseNext(worker)!;
    assert.notEqual(two.activity!.request.headers["Idempotency-Key"], one.activity!.request.headers["Idempotency-Key"]);
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(two.leaseId);
    assert.equal(store.failLease(worker, two.leaseId, "Timeout").retrying, false);
    const undo = store.leaseNext(worker)!;
    assert.equal(undo.activity!.request.url, "https://example.test/orders/undo");
    store.completeLease(worker, undo.leaseId, "undo result");
    assert.equal(store.getProcessInstance(String(source.id))!.status, "failed");

    const safe = store.replayProcessInstance(String(source.id), {mode: "safe"})!;
    assert.equal(safe.status, "failed");
    assert.match(String(safe.error), /Безопасный повтор остановлен/);
    const stages = store.db.prepare("SELECT stage_kind, status, output FROM stages WHERE run_id = ? ORDER BY position").all(safe.runId);
    assert.deepEqual(stages.map(s => [s.stage_kind, s.status, s.output]), [
      ["http", "completed", "repeat"], ["http", "failed", ""],
    ]);
    const events = store.listEvents().filter(e => e.runId === safe.runId);
    assert.equal(events.filter(e => e.type === "process.replay.side_effect_reused").length, 1);
    const stopped = events.find(e => e.type === "stage.failed")!;
    assert.equal(stopped.data?.replayMissingResult, "http");
    assert.equal(stopped.data?.visit, 2);
    assert.equal(stopped.data?.sourceStageId, two.stage.id);
    const audit = events.find(e => e.type === "process.instance.replayed")!;
    assert.equal(audit.data?.sourceRunId, source.runId);
    assert.equal(audit.data?.sourceInstanceId, source.id);
    assert.equal(audit.data?.mode, "safe");
    assert.equal(store.leaseNext(worker), null);
  });

  it("keeps the prior agent completion when safe replay reaches an unanswered HTTP step", () => {
    const store = createStore();
    const worker = store.registerNode({name: "worker", platform: "test", models: ["writer"]});
    const agent = store.createAgent({name: "Writer", role: "Role", model: "writer", systemPrompt: "Explain."});
    const graph = httpGraph(false);
    graph.nodes.push(node("agent", "agent", {agentId: String(agent.id)}));
    graph.edges[0]!.target = "agent";
    graph.edges.push({id: "next", source: "agent", target: "create", branch: "default"});
    const process = store.createProcess({name: "Prepare and deliver", graph});
    store.publishProcess(String(process.id));
    const source = store.startProcess(String(process.id), {input: "request"})!;
    store.completeLease(worker.id, store.leaseNext(worker.id)!.leaseId, "prepared");
    const missing = store.leaseNext(worker.id)!;
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(missing.leaseId);
    store.failLease(worker.id, missing.leaseId, "Timeout");

    const replay = store.replayProcessInstance(String(source.id), {mode: "safe"})!;
    const next = store.leaseNext(worker.id)!;
    assert.equal(next.run.id, replay.runId);
    assert.equal(next.stage.processNodeId, "agent");
    store.completeLease(worker.id, next.leaseId, "prepared again");
    assert.equal(store.getProcessInstance(String(replay.id))!.status, "failed");
    const summary = store.db.prepare("SELECT status, attempt, output FROM stages WHERE run_id = ? ORDER BY position").all(replay.runId);
    assert.deepEqual(summary.map(s => [s.status, s.attempt, s.output]), [["completed", 1, "prepared again"], ["failed", 0, ""]]);
    assert.equal(store.leaseNext(worker.id), null);
    assert.equal(store.listEvents().filter(e => e.runId === replay.runId && e.type === "process.http.queued").length, 0);
  });

  for (const answered of [true, false]) it("matches a shared HTTP step by parallel branch when signals are reversed (answered=" + answered + ")", () => {
    const store = createStore();
    verifyReversedSignals(store, store, "default", registerWorker(store), answered);
  });

  it("does not requeue a parallel write when a child's last undo ends in the same expiry batch", () => {
    const store = createStore();
    store.updateScheduler("parallel", 2);
    const worker = registerWorker(store);
    const child = store.createProcess({name: "Child", graph: httpGraph(true)});
    store.publishProcess(String(child.id));
    const graph = parallelGraph();
    graph.nodes[2] = node("left", "subprocess", {subprocessProcessId: String(child.id), subprocessInputTemplate: "{{ input }}"});
    graph.nodes[3] = node("right", "signal", {signalName: "ready", signalTimeoutSeconds: 300});
    graph.nodes.push(node("post", "http", {method: "POST", url: "https://example.test/post", headers: {}, body: "{}"}));
    graph.edges.find(edge => edge.source === "right")!.target = "post";
    graph.edges.push({id: "post-join", source: "post", target: "join", branch: "default"});
    const parent = store.createProcess({name: "Parent", graph});
    store.publishProcess(String(parent.id));
    const run = store.startProcess(String(parent.id), {input: "Test"})!;
    store.completeLease(worker, store.leaseNext(worker)!.leaseId, '{"order":"7"}');
    const confirm = store.leaseNext(worker)!;
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(confirm.leaseId);
    store.failLease(worker, confirm.leaseId, "Timeout");
    const undo = store.leaseNext(worker)!;
    assert.equal(undo.activity!.request.url, "https://example.test/orders/undo");
    store.deliverProcessSignal(String(parent.id), "ready", {instanceId: String(run.id), payload: "ready"});
    const post = store.leaseNext(worker)!;
    assert.equal(post.stage.processNodeId, "post");
    store.db.prepare("UPDATE stages SET max_attempts = CASE WHEN lease_id = ? THEN 1 ELSE 3 END, lease_expires_at = ? WHERE status = 'running'")
      .run(undo.leaseId, "2000-01-01T00:00:00.000Z");
    assert.equal(store.leaseNext(worker)?.stage.processNodeId, undefined);
    assert.equal(store.getProcessInstance(String(run.id))?.status, "failed");
    assert.equal(store.db.prepare("SELECT status FROM stages WHERE id = ?").get(post.stage.id)?.status, "cancelled");
    assert.throws(() => store.completeLease(worker, post.leaseId, "stale"), /аренд/);
  });

  for (const max of [1, 3]) it("does not revive an interrupted HTTP lease from the same expiry batch (max=" + max + ")", () => {
    const store = createStore();
    const worker = registerWorker(store);
    store.updateScheduler("parallel", 2);
    verifyInterruptedLeases(store, store, "default", worker, max);
  });

  for (const expired of [true, false]) it("cancels a pending sibling on HTTP failure and replay (expired=" + expired + ")", () => {
    const store = createStore();
    const worker = store.registerNode({name: "worker", platform: "test", models: ["another"]}).id;
    const agent = store.createAgent({name: "Writer", role: "Check", model: "other", systemPrompt: "Check"});
    const graph = parallelGraph();
    graph.nodes[2] = node("left", "agent", {agentId: String(agent.id)});
    graph.nodes[3] = node("right", "http", {method: "POST", url: "https://example.test/items", headers: {}, body: "{}"});
    const process = store.createProcess({name: "Siblings", graph});
    store.publishProcess(String(process.id));
    const source = store.startProcess(String(process.id), {input: "Test"})!;
    const lease = store.leaseNext(worker)!;
    assert.equal(lease.stage.processNodeId, "right");
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(lease.leaseId);
    if (expired) {
      store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?").run("2000-01-01T00:00:00.000Z", lease.leaseId);
      assert.equal(store.leaseNext(worker), null);
    } else {
      store.failLease(worker, lease.leaseId, "Timeout");
    }
    const before = store.db.prepare("SELECT process_node_id, status, attempt FROM stages WHERE run_id = ? ORDER BY position").all(source.runId);
    assert.deepEqual(before.map(s => [s.process_node_id, s.status, s.attempt]), [["left", "cancelled", 0], ["right", "failed", 1]]);
    const replay = store.replayProcessInstance(String(source.id), {mode: "safe"})!;
    const stages = store.db.prepare("SELECT process_node_id, status, attempt FROM stages WHERE run_id = ? ORDER BY position").all(replay.runId);
    assert.deepEqual(stages.map(s => [s.process_node_id, s.status, s.attempt]), [["left", "cancelled", 0], ["right", "failed", 0]]);
    assert.equal(store.leaseNext(worker), null);
  });

  it("stops safe replay when a repeated fork has two candidates for the same branch", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const graph = parallelGraph();
    graph.nodes[2] = node("left", "http", {method: "POST", url: "https://example.test/items", headers: {}, body: "{}"});
    graph.nodes.push(node("loop", "loop", {
      condition: {source: "last_output", operator: "always", value: "", caseSensitive: false}, maxIterations: 1,
    }));
    graph.edges.find(edge => edge.source === "join")!.target = "loop";
    graph.edges.push(
      {id: "repeat", source: "loop", target: "fork", branch: "repeat"},
      {id: "exit", source: "loop", target: "end", branch: "exit"},
    );
    const process = store.createProcess({name: "Two forks", graph});
    store.publishProcess(String(process.id));
    const source = store.startProcess(String(process.id), {input: "request"})!;
    for (const output of ["alpha", "beta"]) store.completeLease(worker, store.leaseNext(worker)!.leaseId, output);
    assert.equal(store.getProcessInstance(String(source.id))!.status, "completed");
    const replay = store.replayProcessInstance(String(source.id), {mode: "safe"})!;
    assert.equal(replay.status, "failed");
    assert.match(String(replay.error), /однозначно сопоставить/);
    assert.equal(store.listEvents().filter(e => e.runId === replay.runId && e.type === "process.replay.side_effect_reused").length, 0);
    assert.equal(store.leaseNext(worker), null);
  });

  it("keeps worker HTTP diagnostics out of the run, events and compensation even for old workers", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const process = store.createProcess({name: "Unavailable endpoint", graph: httpGraph(true)});
    store.publishProcess(String(process.id));
    const instance = store.startProcess(String(process.id), {input: "shipment"})!;
    store.completeLease(worker, store.leaseNext(worker)!.leaseId, '{"order":"7"}');
    const fail = (message: string) => {
      const lease = store.leaseNext(worker)!;
      return store.failLease(worker, lease.leaseId, message).retrying;
    };
    assert.equal(fail("WebToolError: HTTP-шаг получил 503: private-reason"), true);
    assert.equal(fail("URLError: <urlopen error private-host>"), true);
    assert.equal(fail("TimeoutError: timed out; private-url"), false);
    const undo = store.leaseNext(worker)!;
    assert.equal(undo.activity!.request.url, "https://example.test/orders/undo");
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(undo.leaseId);
    assert.equal(store.failLease(worker, undo.leaseId, "WebToolError: HTTP-шаг получил 502: private-undo").retrying, false);

    const final = store.getProcessInstance(String(instance.id))!;
    const events = store.listEvents().filter(e => e.runId === instance.runId);
    const trace = store.getRunTrace(String(instance.runId))!;
    assert.doesNotMatch(JSON.stringify([final, events, trace]), /private-/);
    assert.equal(final.status, "failed");
    assert.match(String(final.error), /не дождался ответа/);
    assert.match(String(final.compensationError), /502/);
    assert.deepEqual(events.filter(e => e.type === "stage.retrying").map(e => e.message), [
      "HTTP-шаг получил 503", "Ошибка соединения HTTP-шага",
    ]);
  });

  it("records a single HTTP observation per issued stage without changing the original or its undo", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const process = store.createProcess({name: "Record", graph: httpGraph(true)});
    store.publishProcess(String(process.id));
    const run = store.startProcess(String(process.id), {input: "private-order"})!;
    const runId = String(run.runId);
    const actor = {subject: "person-a", display: "Контролёр"};
    const observed = {runId, outcome: "applied", evidence: "system_owner"};
    const submit = (stage: string, input: unknown = observed, user = actor, project = "default") =>
      store.reconcileHttpAction(stage, project, user, input);
    const post = store.leaseNext(worker)!;
    assert.throws(() => submit(post.stage.id), /окончания запуска/);
    store.completeLease(worker, post.leaseId, '{"order":7}');
    assert.throws(() => submit(post.stage.id), /окончания запуска/);
    const skipped = store.db.prepare("SELECT id FROM stages WHERE run_id = ? AND status = 'queued'").get(runId)!;
    store.cancelProcessInstance(String(run.id));
    const undo = store.leaseNext(worker)!;
    assert.throws(() => submit(post.stage.id), /окончания запуска/);
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(undo.leaseId);
    store.failLease(worker, undo.leaseId, "Timeout");
    const before = store.getRun(runId);
    assert.equal(submit(post.stage.id, observed, actor, "other"), null);
    assert.equal(submit(post.stage.id, {...observed, runId: run.id}), null);
    assert.equal(submit(String(skipped.id)), null);
    assert.equal(store.reconcileMcpCall(post.stage.id, "default", actor, observed), null);
    for (const input of [{...observed, evidence: "none"}, {...observed, outcome: "waiting"}, {...observed, secret: "private"}, {}]) {
      assert.throws(() => submit(post.stage.id, input), /запуск/);
    }
    assert.throws(() => submit(post.stage.id, observed, {...actor, subject: " "}), /учётную запись/);
    const recorded = submit(post.stage.id)!;
    assert.equal(recorded.actor, actor.display);
    assert.deepEqual(submit(post.stage.id, observed, {...actor, display: "Новое имя"}), recorded);
    assert.throws(() => submit(post.stage.id, observed, {...actor, subject: "person-b"}), /уже сохранён/);
    assert.throws(() => submit(post.stage.id, {...observed, evidence: "target_log"}), /уже сохранён/);
    assert.throws(() => submit(post.stage.id, {...observed, outcome: "not_applied"}), /уже сохранён/);
    const rejected = submit(undo.stage.id, {...observed, outcome: "not_applied", evidence: "target_log"});
    const history = store.listRunHttpActions(runId, "default")!;
    assert.deepEqual(history.actions.map(item => [item.outcome, item.receipt]), [["unknown", rejected], ["response_received", recorded]]);
    assert.deepEqual(store.getRun(runId), before);
    assert.equal(store.leaseNext(worker), null);
    const events = store.listEvents().filter(event => event.type === "http.action.reconciled");
    assert.deepEqual(events.map(event => [event.runId, event.stageId, event.data?.actorSubject]),
      [post, undo].map(lease => [runId, lease.stage.id, actor.subject]));
    assert.doesNotMatch(JSON.stringify(events), /private|example\.test|agat-|Idempotency-Key/);
    const replay = store.replayProcessInstance(String(run.id), {mode: "safe"})!;
    const internal = store.db.prepare("SELECT id FROM stages WHERE run_id = ? AND stage_kind = 'http'").get(replay.runId)!;
    assert.equal(submit(String(internal.id), {...observed, runId: replay.runId}), null);
    const read = store.testProcessNode({input: "get", node: node("get", "http", {method: "GET", url: "https://example.test/item", headers: {}})});
    const get = store.leaseNext(worker)!;
    store.completeLease(worker, get.leaseId, "ok");
    assert.equal(submit(get.stage.id, {...observed, runId: read.runId}), null);
  });

  it("lists only attempted HTTP actions with the stored key and no request or response data", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const process = store.createProcess({name: "Undo", graph: httpGraph(true)});
    store.publishProcess(String(process.id));
    const run = store.startProcess(String(process.id), {input: "private-order"})!;
    const list = (before?: string) => store.listRunHttpActions(String(run.runId), "default", before)!;
    assert.equal(store.listRunHttpActions(String(run.runId), "other"), null);
    assert.deepEqual(list(), {actions: [], nextBefore: null});
    const posted = store.leaseNext(worker)!;
    const key = posted.activity!.request.headers["Idempotency-Key"];
    assert.equal(list().actions[0]!.outcome, "executing");
    const deadline = store.db.prepare("UPDATE stages SET lease_expires_at = ? WHERE lease_id = ?");
    deadline.run("2000-01-01T00:00:00Z", posted.leaseId);
    assert.equal(list().actions[0]!.outcome, "unknown");
    deadline.run("2099-01-01T00:00:00Z", posted.leaseId);
    store.failLease(worker, posted.leaseId, "Timeout");
    assert.equal(list().actions[0]!.outcome, "retry_pending");
    const retry = store.leaseNext(worker)!;
    assert.equal(list().actions[0]!.outcome, "executing");
    store.completeLease(worker, retry.leaseId, '{"order":"private-duplicate"}');
    store.cancelProcessInstance(String(run.id));
    const undo = store.leaseNext(worker)!;
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(undo.leaseId);
    store.failLease(worker, undo.leaseId, "Timeout");
    const page = list();
    assert.equal(page.nextBefore, null);
    assert.deepEqual(page.actions.map(a => [a.stageId, a.kind, a.method, a.key, a.attempts, a.outcome]), [
      [undo.stage.id, "compensation", "POST", key + "-compensate", 1, "unknown"],
      [posted.stage.id, "http", "POST", key, 2, "response_received"],
    ]);
    assert.doesNotMatch(JSON.stringify(page), /private-|example|orders|Idempotency|Content-Type/);
    assert.deepEqual(list(undo.stage.id).actions, [page.actions[1]]);
    assert.equal(list(String(run.id)), null);
    store.db.prepare("UPDATE stages SET idempotency_key = 'private-order' WHERE id = ?").run(posted.stage.id);
    assert.equal(list().actions[1]!.key, null);
    store.db.prepare("UPDATE stages SET activity_json = '{}' WHERE id = ?").run(undo.stage.id);
    assert.equal(list().actions[0]!.key, null);
    const replay = store.replayProcessInstance(String(run.id), {mode: "safe"})!;
    assert.deepEqual(store.listRunHttpActions(String(replay.runId), "default")!.actions, []);
  });

  it("pages HTTP actions by visit, skipping GET and unissued standalone tests", () => {
    const store = createStore();
    const worker = registerWorker(store);
    const nodes = [node("start", "start"), ...Array.from({length: 23}, (_, i) => node("step" + i, "http", {
      method: i === 11 ? "GET" : "PATCH", url: "https://example.test/one", body: "{}", headers: {}, idempotencyHeader: "X-Visit",
    })), node("end", "end")];
    const edges = nodes.slice(1).map((n, i) => ({id: "e" + i, source: nodes[i]!.id, target: n.id, branch: "default" as const}));
    const process = store.createProcess({name: "Many requests", graph: {nodes, edges}});
    store.publishProcess(String(process.id));
    const runId = String(store.startProcess(String(process.id), {input: "batch"})!.runId);
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) {
      const call = store.leaseNext(worker)!;
      ids.push(call.stage.id);
      store.completeLease(worker, call.leaseId, "ok");
    }
    const get = ids.splice(11, 1)[0]!;
    const first = store.listRunHttpActions(runId, "default")!;
    assert.equal(first.actions.length, 20);
    assert.equal(first.nextBefore, ids[2]);
    const last = store.listRunHttpActions(runId, "default", first.nextBefore!)!;
    assert.equal(last.nextBefore, null);
    assert.deepEqual([...first.actions, ...last.actions].map(item => item.stageId), ids.reverse());
    assert.equal(store.listRunHttpActions(runId, "default", get), null);
    const testId = store.testProcessNode({input: "one", node: nodes[1]!}).runId!;
    assert.equal(store.listRunHttpActions(testId, "default", first.nextBefore!), null);
    assert.deepEqual(store.listRunHttpActions(testId, "default")!.actions, []);
    const test = store.leaseNext(worker)!;
    store.cancelRun(testId);
    const old = store.listRunHttpActions(testId, "default")!.actions[0]!;
    assert.equal(old.key, test.activity!.request.headers["X-Visit"]);
    assert.equal(old.outcome, "unknown");
  });

  for (const outcome of ["completed", "failed"] as const) {
    it("reports cancellation once after the last " + outcome + " compensation commits", t => {
      const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
      const store = createStore(telemetry);
      const worker = registerWorker(store);
      const process = store.createProcess({ name: "Cancel saga", graph: httpGraph(true) });
      store.publishProcess(String(process.id));
      const instance = store.startProcess(String(process.id), { input: "payload" })!;
      store.completeLease(worker, store.leaseNext(worker)!.leaseId, '{"order":"7"}');
      const interrupted = store.leaseNext(worker)!;
      const stages = t.mock.method(telemetry, "endStage");
      const runs = t.mock.method(telemetry, "endRun");
      store.cancelProcessInstance(String(instance.id));
      assert.equal(store.getProcessInstance(String(instance.id))?.status, "compensating");
      assert.equal(stages.mock.callCount(), 1);
      assert.deepEqual(stages.mock.calls[0]!.arguments, [interrupted.leaseId, { status: "cancelled" }]);
      assert.equal(runs.mock.callCount(), 0);
      const undo = store.leaseNext(worker)!;
      store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(undo.leaseId);
      const finish = () => outcome === "completed" ? store.completeLease(worker, undo.leaseId, "undone")
        : store.failLease(worker, undo.leaseId, "failure");
      assert.throws(() => store.atomic(() => { finish(); throw new Error("abort saga"); }), /abort saga/);
      assert.equal(store.getProcessInstance(String(instance.id))?.status, "compensating");
      assert.equal(stages.mock.callCount(), 1);
      assert.equal(runs.mock.callCount(), 0);
      finish();
      assert.equal(store.getProcessInstance(String(instance.id))?.status, "cancelled");
      assert.equal(stages.mock.callCount(), 2);
      assert.equal(stages.mock.calls[1]!.arguments[0], undo.leaseId);
      assert.equal(stages.mock.calls[1]!.arguments[1].status, outcome);
      assert.equal(runs.mock.callCount(), 1);
      assert.deepEqual(runs.mock.calls[0]!.arguments, [instance.runId, { status: "cancelled" }]);
    });
  }

  it("closes an active process stage on identity revocation only after commit", t => {
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const store = createStore(telemetry);
    const worker = registerWorker(store);
    const process = store.createProcess({ name: "Revoke saga", graph: httpGraph(true) });
    store.publishProcess(String(process.id));
    const instance = store.startProcess(String(process.id), { input: "payload" })!;
    const lease = store.leaseNext(worker)!;
    const stages = t.mock.method(telemetry, "endStage");
    const runs = t.mock.method(telemetry, "endRun");
    store.setRunIdentityGuard({
      bindRun() {},
      assertRunAllowed() { throw new AuthenticationError(403, "revoked"); },
      runAudit() { return undefined; },
    });
    assert.throws(() => store.atomic(() => { store.enforceRunIdentities(); throw new Error("abort revocation"); }), /abort revocation/);
    assert.equal(stages.mock.callCount(), 0);
    assert.equal(runs.mock.callCount(), 0);
    store.enforceRunIdentities();
    assert.equal(stages.mock.callCount(), 1);
    assert.deepEqual(stages.mock.calls[0]!.arguments, [lease.leaseId, { status: "cancelled" }]);
    assert.equal(runs.mock.callCount(), 1);
    assert.deepEqual(runs.mock.calls[0]!.arguments, [instance.runId, { status: "cancelled" }]);
  });

  it("a broken observer cannot mask a rollback or leave a newly claimed lease open", t => {
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const store = createStore(telemetry);
    const worker = registerWorker(store);
    const process = store.createProcess({ name: "Abort", graph: httpGraph(false) });
    store.publishProcess(String(process.id));
    const seen: string[] = [];
    const stages = t.mock.method(telemetry, "endStage", () => { seen.push("stage"); throw new Error("bad stage"); });
    const runs = t.mock.method(telemetry, "endRun", () => {
      store.atomic(() => seen.push("run"));
      throw new Error("bad run");
    });
    const original = new RangeError("abort new run");
    let runId: unknown, leaseId: unknown;
    assert.throws(() => store.atomic(() => {
      runId = store.startProcess(String(process.id), { input: "payload" })!.runId;
      leaseId = store.leaseNext(worker)!.leaseId;
      store.cancelRun(String(runId));
      assert.deepEqual(seen, []);
      throw original;
    }), error => error === original);
    assert.equal(store.getRun(String(runId)), null);
    assert.deepEqual(seen, ["stage", "run"]);
    assert.equal(stages.mock.callCount(), 1);
    assert.deepEqual(stages.mock.calls[0]!.arguments, [leaseId, { status: "failed", errorType: "RangeError" }]);
    assert.equal(runs.mock.callCount(), 1);
    assert.deepEqual(runs.mock.calls[0]!.arguments, [runId, { status: "failed", errorType: "RangeError" }]);
    store.atomic(() => {});
    assert.deepEqual(seen, ["stage", "run"]);
  });

  it("does not report failure for a new process when the outer commit is unconfirmed", t => {
    const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
    const store = createStore(telemetry);
    const worker = registerWorker(store);
    const process = store.createProcess({ name: "Lost acknowledgement", graph: httpGraph(false) });
    store.publishProcess(String(process.id));
    const stages = t.mock.method(telemetry, "endStage");
    const runs = t.mock.method(telemetry, "endRun");
    const db = store.db, exec = db.exec.bind(db);
    const lost = Object.assign(new Error("lost"), { code: "AGAT_COMMIT_UNKNOWN" });
    db.exec = (sql: string) => {
      const result = exec(sql);
      if (sql === "COMMIT") throw lost;
      return result;
    };
    let runId = "";
    try {
      assert.throws(() => store.atomic(() => {
        runId = String(store.startProcess(String(process.id), { input: "payload" })!.runId);
        assert.ok(store.leaseNext(worker));
        store.cancelRun(runId);
      }), error => error === lost);
    } finally { db.exec = exec; }
    assert.equal(store.getRun(runId)?.status, "cancelled");
    store.atomic(() => {});
    assert.equal(stages.mock.callCount(), 0);
    assert.equal(runs.mock.callCount(), 0);
  });

  for (const outcome of ["completed", "failed"] as const) {
    it("publishes one stage and run on ordinary process " + outcome, t => {
      const telemetry = new CoordinatorTelemetry({ enabled: false, serviceName: "test", exporterEndpoint: "" });
      const store = createStore(telemetry);
      const worker = registerWorker(store);
      const process = store.createProcess({ name: "Finish", graph: httpGraph(false) });
      store.publishProcess(String(process.id));
      const instance = store.startProcess(String(process.id), { input: "payload" })!;
      const lease = store.leaseNext(worker)!;
      const seen: string[] = [];
      const stages = t.mock.method(telemetry, "endStage", () => { seen.push("stage"); });
      const runs = t.mock.method(telemetry, "endRun", () => { seen.push("run"); });
      store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(lease.leaseId);
      if (outcome === "completed") store.completeLease(worker, lease.leaseId, "done");
      else store.failLease(worker, lease.leaseId, "failure");
      assert.equal(store.getRun(String(instance.runId))?.status, outcome);
      assert.deepEqual(seen, ["stage", "run"]);
      assert.equal(stages.mock.calls[0]!.arguments[1].status, outcome);
      assert.equal(runs.mock.calls[0]!.arguments[1].status, outcome);
    });
  }

  it("runs compensations in reverse order and keeps their calls idempotent", () => {
    const store = createStore();
    const workerId = registerWorker(store);
    const process = store.createProcess({ name: "Saga", graph: httpGraph(true) });
    store.publishProcess(String(process.id));
    const instance = store.startProcess(String(process.id), { input: "payload" })!;

    const createLease = store.leaseNext(workerId)!;
    const createKey = createLease.activity?.request.headers["Idempotency-Key"];
    store.completeLease(workerId, createLease.leaseId, '{"order":"7"}');
    const failingLease = store.leaseNext(workerId)!;
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(failingLease.leaseId);
    const failure = store.failLease(workerId, failingLease.leaseId, "downstream failed");
    assert.equal(failure.retrying, false);
    assert.equal(store.getProcessInstance(String(instance.id))?.status, "compensating");

    const compensationLease = store.leaseNext(workerId)!;
    assert.equal(compensationLease.activity?.kind, "http");
    assert.equal(compensationLease.activity?.request.headers["Idempotency-Key"], `${createKey}-compensate`);
    assert.equal(compensationLease.activity?.request.body, '{"source":{"order":"7"}}');
    store.completeLease(workerId, compensationLease.leaseId, "undone");
    const terminal = store.getProcessInstance(String(instance.id))!;
    assert.equal(terminal.status, "failed");
    assert.deepEqual(terminal.compensations, [{ processNodeId: "create", sequence: 0, status: "completed", error: null }]);
  });

  it("preserves the undo of a dispatched HTTP step if an old report request fails strict validation", () => {
    const store = createStore();
    const workerId = registerWorker(store);
    const graph = httpGraph(true);
    graph.nodes[0]!.config.inputContract = "report-request.v1";
    graph.nodes[1]!.config.body = "{{ input }}";
    const process = store.createProcess({name: "Legacy HTTP", graph});
    store.publishProcess(String(process.id));
    const input = JSON.stringify({schemaVersion: "report-request.v1", question: "Totals", period: "July", requirements: ["Cite"]});
    const instance = store.startProcess(String(process.id), {input, resultDestination: "artifacts"})!;
    const runId = String(instance.runId);
    const sent = store.leaseNext(workerId)!;
    const key = sent.activity!.request.headers["Idempotency-Key"];
    assert.ok(key);
    store.db.prepare("UPDATE runs SET input = ? WHERE id = ?").run(duplicateReportMember(input, '"question":"Old"'), runId);
    const files = [{name: "unused.txt", content: "not for export"}];
    store.completeLease(workerId, sent.leaseId, '{"order":"7"}', files);
    assert.equal(store.getProcessInstance(String(instance.id))?.status, "compensating");
    const undo = store.leaseNext(workerId)!;
    assert.equal(undo.activity?.request.headers["Idempotency-Key"], key + "-compensate");
    assert.equal(undo.activity?.request.body, '{"source":{"order":"7"}}');
    store.completeLease(workerId, undo.leaseId, "undone", files);
    const terminal = store.getProcessInstance(String(instance.id))!;
    assert.equal(terminal.status, "failed");
    assert.match(String(terminal.error), /invalid_json/);
    assert.deepEqual(terminal.compensations, [{processNodeId: "create", sequence: 0, status: "completed", error: null}]);
    assert.deepEqual(store.listRunArtifacts(runId), []);
    assert.equal(store.leaseNext(workerId), null);
  });

  it("keeps existing artifacts but adds none when compensating a rejected contract step", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agat-undo-artifacts-"));
    const store = new AgatStore(":memory:", {seedDemo: false, artifactsDir: directory});
    try {
      const workerId = registerWorker(store);
      const graph = httpGraph(true);
      graph.nodes[2] = node("follow-up", "agent", {agentId: "collector", outputContract: "business-report.v1"});
      const process = store.createProcess({name: "Rejected contract", graph});
      store.publishProcess(String(process.id));
      const instance = store.startProcess(String(process.id), {input: "Report", resultDestination: "artifacts"})!;
      const runId = String(instance.runId);
      store.completeLease(workerId, store.leaseNext(workerId)!.leaseId, '{"order":"7"}');
      const before = store.listRunArtifacts(runId);
      assert.equal(before.length, 1);
      store.completeLease(workerId, store.leaseNext(workerId)!.leaseId, '{"status":"insufficient","status":"ready"}');
      assert.equal(store.getProcessInstance(String(instance.id))?.status, "compensating");
      const undo = store.leaseNext(workerId)!;
      assert.equal(undo.activity?.request.body, '{"source":{"order":"7"}}');
      store.completeLease(workerId, undo.leaseId, "undone", [{name: "undo.txt", content: "internal"}]);
      assert.equal(store.getProcessInstance(String(instance.id))?.status, "failed");
      assert.deepEqual(store.listRunArtifacts(runId), before);
    } finally { store.close(); fs.rmSync(directory, {recursive: true, force: true}); }
  });

  it("does not compensate an HTTP side effect that never completed", () => {
    const store = createStore();
    const workerId = registerWorker(store);
    const process = store.createProcess({ name: "No phantom compensation", graph: httpGraph(true) });
    store.publishProcess(String(process.id));
    const instance = store.startProcess(String(process.id), { input: "payload" })!;
    const lease = store.leaseNext(workerId)!;
    store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(lease.leaseId);
    store.failLease(workerId, lease.leaseId, "create failed");
    const terminal = store.getProcessInstance(String(instance.id))!;
    assert.equal(terminal.status, "failed");
    assert.deepEqual(terminal.compensations, []);
    assert.equal(store.leaseNext(workerId), null);
  });

  it("normalizes interval, cron and calendar schedule specs without accepting invalid timezone input", () => {
    const common = { input: "report", priority: 50, paused: false, knowledgeCollectionIds: [] };
    assert.equal(normalizeProcessScheduleInput({ ...common, everySeconds: 60 }, "p", "default").kind, "interval");
    const cron = normalizeProcessScheduleInput({
      ...common,
      kind: "cron",
      cronExpression: "0 8 * * MON-FRI",
      timezone: "Europe/Moscow",
    }, "p", "default");
    assert.equal(cron.cronExpression, "0 8 * * MON-FRI");
    assert.equal(cron.timezone, "Europe/Moscow");
    const calendar = normalizeProcessScheduleInput({
      ...common,
      kind: "calendar",
      calendar: { minute: 30, hour: [9, 18], dayOfWeek: ["MONDAY", "FRIDAY"] },
    }, "p", "default");
    assert.deepEqual(calendar.calendar, { minute: 30, hour: [9, 18], dayOfWeek: ["MONDAY", "FRIDAY"] });
    const definition = processScheduleDefinition(calendar, "agat-processes");
    assert.deepEqual(definition.spec, {
      calendars: [{ minute: 30, hour: [9, 18], dayOfWeek: ["MONDAY", "FRIDAY"] }],
      timezone: "UTC",
    });
    assert.equal(definition.action.args[0]?.kind, "calendar");
    assert.deepEqual(definition.action.args[0]?.calendar, calendar.calendar);
    assert.throws(() => normalizeProcessScheduleInput({
      ...common,
      kind: "cron",
      cronExpression: "0 8 * * *",
      timezone: "Mars/Olympus",
    }, "p", "default"), /timezone/);
  });
});
