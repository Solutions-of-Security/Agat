import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import type {IncomingMessage, ServerResponse} from "node:http";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {Client, Connection, ScheduleClient} from "@temporalio/client";
import {loadConfig} from "../src/config.js";
import {AgatStore} from "../src/database.js";
import {createProcessRuntime, type ProcessScheduleSnapshot} from "../src/process-runtime.js";
import {createCoordinatorServer} from "../src/server.js";
import type {ScenarioPreflight} from "../src/scenario-preflight.js";
import {cleanEnv, close, eventually, listen, processChild, within} from "./helpers/temporal.js";

const address = process.env.AGAT_TEST_TEMPORAL_ADDRESS;

test("Temporal calendar skips a paused time and delivers a resumed run through the actual schedule",
  {skip: !address, timeout: 135_000}, async t => {
    const taskQueue = "calendar-" + randomUUID();
    const config = {
      ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, authMode: "legacy" as const,
      deploymentProfile: "single-user" as const, adminToken: "calendar-admin", oidcEnabled: false,
      sandboxEnabled: false, mcpEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false,
      temporalEnabled: true, temporalAddress: address!, temporalTaskQueue: taskQueue, temporalNamespace: "default",
      temporalInternalToken: "calendar-internal", temporalTarget: "local" as const, temporalTls: false, temporalApiKey: "",
    };
    const store = new AgatStore(":memory:", {seedDemo: false, temporalProcesses: true});
    const runtime = await createProcessRuntime(config);
    const server = createCoordinatorServer(config, store, undefined, runtime);
    const definition = store.createProcess({name: "Calendar", graph: {
      nodes: [{id: "start", name: "Start", type: "start", position: {x: 0, y: 0}, config: {}},
        {id: "end", name: "End", type: "end", position: {x: 200, y: 0}, config: {}}],
      edges: [{id: "edge", source: "start", target: "end", branch: "default"}],
    }});
    const id = String(definition.id);
    store.publishProcess(id);
    let worker: ReturnType<typeof processChild> | undefined;
    let connection: Connection | undefined;
    try {
      const base = await listen(server);
      const request = async <T>(method: string, route: string, body?: unknown, status = 200): Promise<T> => {
        const response = await fetch(`${base}/api/v1/processes/${id}/${route}`, {
          method, headers: {"content-type": "application/json", "x-agat-admin-token": config.adminToken},
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
        });
        const text = await response.text();
        assert.equal(response.status, status, method + " " + route + " " + text.slice(0, 250));
        return text ? JSON.parse(text) : undefined;
      };
      const preflight = (kind = "schedule") => request<ScenarioPreflight>("POST", "preflight", {version: 1, trigger: {kind}});
      worker = processChild(process.execPath, ["apps/temporal-worker/dist/worker.js"], {
        ...cleanEnv(), AGAT_TEMPORAL_ADDRESS: address!, AGAT_TEMPORAL_NAMESPACE: config.temporalNamespace,
        AGAT_TEMPORAL_TASK_QUEUE: taskQueue, AGAT_TEMPORAL_INTERNAL_TOKEN: config.temporalInternalToken,
        AGAT_COORDINATOR_INTERNAL_URL: base, AGAT_TEMPORAL_METRICS_ADDRESS: "127.0.0.1:0",
        AGAT_TEMPORAL_WORKER_ID: "calendar-fixture",
      });
      await worker.ready(/Temporal worker слушает/);
      connection = await Connection.connect({address, connectTimeout: 5_000});
      const client = new Client({connection, namespace: config.temporalNamespace});
      // Keep enough time between the two instants to observe the pause, then
      // change only its state. No direct workflow start or manual trigger.
      const first = Math.ceil(Date.now() / 1000) * 1000 + 10_000;
      const second = first + 20_000;
      const timezone = "Europe/Minsk";
      const hour = new Intl.DateTimeFormat("en-GB", {timeZone: timezone, hour: "2-digit", hourCycle: "h23"});
      const calendar = {second: [first, second].map(t => new Date(t).getUTCSeconds()), minute: "*",
        hour: [...new Set([first, second].map(t => Number(hour.format(t))))]};
      const save = (paused: boolean, changes: Record<string, unknown> = {}) => request<ProcessScheduleSnapshot>("PUT", "schedule",
        {kind: "calendar", calendar, timezone, paused, input: "Scheduled fixture", ...changes});
      const created = await save(true);
      assert.equal(created.paused, true);
      assert.equal(created.lastVerified, null);
      assert.deepEqual(created.delivery, { started: 0, skippedOverlap: 0, missedWindow: 0, latest: null });
      assert.equal(created.timezone, timezone);
      const handle = client.schedule.getHandle(created.scheduleId);
      const saved = await within(handle.describe(), "paused schedule unavailable", 5000);
      assert.equal(saved.state.paused, true);
      assert.equal(saved.spec.timezone, timezone);
      const spec = saved.spec.calendars?.[0];
      assert.ok(spec);
      const includes = (ranges: typeof spec.second, n: number) =>
        ranges.some(({start, end, step}) => start <= n && end >= n && (n - start) % step === 0);
      for (const instant of [first, second]) {
        assert.ok(includes(spec.hour, Number(hour.format(instant))));
        assert.ok(includes(spec.minute, new Date(instant).getUTCMinutes()));
        assert.ok(includes(spec.second, new Date(instant).getUTCSeconds()));
      }
      assert.equal((await preflight()).queueable, false);
      assert.ok(Date.now() < first, "the first instant must be observed while paused");
      await delay(first - Date.now() + 1200);
      assert.equal(store.listProcessInstances().length, 0);
      assert.equal((await request<ProcessScheduleSnapshot>("GET", "schedule")).recentWorkflowIds.length, 0);
      const active = await save(false, {expectedEditVersion: created.editVersion});
      assert.notEqual(active.editVersion, created.editVersion);
      assert.equal(active.paused, false);
      assert.equal(Date.parse(active.nextActionTimes[0]!), second);
      const initial = await preflight();
      assert.equal(initial.queueable, true);
      assert.equal(initial.scenarioVerified, false);
      await delay(Math.max(0, second - Date.now()));
      await eventually(() => store.listProcessInstances().length > 0, "missed the scheduled instant", 20_000);
      const [instance] = store.listProcessInstances();
      assert.equal(instance!.runtime, "temporal");
      assert.equal(instance!.status, "completed");
      // Prevent the next minute from racing result and lineage checks.
      const paused = await save(true, {expectedEditVersion: active.editVersion});
      assert.equal(paused.paused, true);
      assert.notEqual(paused.editVersion, active.editVersion);
      const occurrence = await request<ProcessScheduleSnapshot>("GET", "schedule");
      assert.equal(occurrence.recentWorkflowIds.length, 1);
      const schedule = await within(handle.describe(), "schedule history unavailable", 5000);
      assert.equal(schedule.info.numActionsTaken, 1);
      const action = schedule.info.recentActions[0]!;
      assert.equal(action.scheduledAt.getTime(), second);
      const {workflowId, firstExecutionRunId} = action.action.workflow;
      assert.ok(firstExecutionRunId);
      assert.equal(workflowId, occurrence.recentWorkflowIds[0]);
      const parent = client.workflow.getHandle(workflowId, firstExecutionRunId);
      assert.equal((await within(parent.result(), "schedule parent did not finish") as {status: string}).status, "completed");
      const child = await within(client.workflow.getHandle("agat-process-" + instance!.id).describe(), "child unavailable", 5000);
      assert.equal(child.parentExecution?.workflowId, workflowId);
      assert.equal(child.parentExecution?.runId, firstExecutionRunId);
      assert.equal(child.status.name, "COMPLETED");
      // The Schedule's view of parent completion is eventually consistent.
      await eventually(async () => (await preflight()).scenarioVerified, "parent not confirmed by the Schedule");
      const proof = await preflight();
      assert.equal(proof.scenarioVerified, true);
      assert.equal(proof.verification?.instanceId, instance!.id);
      assert.equal(proof.verification?.runId, instance!.runId);
      const completed = await request<ProcessScheduleSnapshot>("GET", "schedule");
      assert.equal(completed.delivery.started, 1);
      assert.equal(completed.delivery.latest?.status, "completed");
      assert.equal(completed.delivery.latest?.scheduledAt, new Date(second).toISOString());
      assert.deepEqual(completed.lastVerified, {runId: instance!.runId, completedAt: proof.verification!.completedAt, version: 1});
      const read = store.getProcess.bind(store);
      const evaluate = store.preflightProcess.bind(store);
      let superseded: ScenarioPreflight | null = null;
      const published = t.mock.method(store, "preflightProcess", (...args: Parameters<typeof evaluate>) => {
        const changed = t.mock.method(store, "getProcess", (...params: Parameters<typeof read>) => {
          const row = read(...params);
          return row && params[0] === id ? {...row, publishedVersion: 2} : row;
        });
        try { return superseded = evaluate(...args); } finally { changed.mock.restore(); }
      });
      try {
        const changed = await request<ProcessScheduleSnapshot>("GET", "schedule");
        const stale = superseded as ScenarioPreflight | null;
        assert.equal(stale?.verification?.runId, instance!.runId);
        assert.ok(stale?.blockers.some(b => b.code === "trigger_version"));
        assert.equal(changed.lastVerified, null, "do not present a superseded version as current");
      } finally { published.mock.restore(); }
      const unavailable = t.mock.method(store, "preflightProcess", () => { throw new Error("PRIVATE preflight"); });
      try {
        const partial = await request<ProcessScheduleSnapshot>("GET", "schedule");
        assert.equal(partial.lastVerified, undefined);
        assert.deepEqual(partial.delivery, completed.delivery);
        assert.doesNotMatch(JSON.stringify(partial), /PRIVATE/);
      } finally { unavailable.mock.restore(); }
      assert.equal((await preflight("manual")).scenarioVerified, false);
      assert.equal(store.listProcessInstances().length, 1);
      assert.equal(proof.queueable, false);
      assert.equal(JSON.stringify(occurrence).includes("scheduleRevision"), false);
      assert.equal(JSON.stringify(occurrence).includes(firstExecutionRunId), false);
      assert.equal(proof.fingerprint, initial.fingerprint, "pause must preserve evidence");
      // A direct start with the very same revision is not a Schedule action.
      const copy = await client.workflow.start("agatScheduledProcessWorkflow", {
        workflowId: "direct-" + randomUUID(), taskQueue, args: [saved.action.args![0]],
      });
      assert.equal((await within(copy.result(), "manual copy did not finish") as {status: string}).status, "completed");
      assert.equal(store.listProcessInstances().length, 2);
      assert.equal((await preflight()).verification?.instanceId, instance!.id);
      // Force the competing PUT to land after describe() but before update().
      async function raceSave(stale: Record<string, unknown>, concurrent: () => Promise<unknown>, underClaim = false) {
        const original = ScheduleClient.prototype.getHandle;
        let reads = 0;
        let raced = false;
        const intercept = t.mock.method(ScheduleClient.prototype, "getHandle", function(this: ScheduleClient, target: string) {
          const h = original.call(this, target);
          const read = h.describe.bind(h);
          h.describe = async () => {
            const current = await read();
            if (target === created.scheduleId && !raced && ++reads === (underClaim ? 2 : 1)) {
              raced = true;
              await concurrent();
            }
            return current;
          };
          return h;
        });
        try {
          await request("PUT", "schedule", stale, underClaim ? 200 : 409);
        } finally { intercept.mock.restore(); }
        assert.ok(raced);
      }
      await raceSave({kind: "calendar", calendar, timezone, paused: false, input: "Scheduled fixture",
        expectedEditVersion: occurrence.editVersion}, () => save(true, {input: "Different input"}));
      const edited = await request<ProcessScheduleSnapshot>("GET", "schedule");
      assert.equal(edited.input, "Different input");
      assert.equal(edited.delivery.latest?.status, "completed", "history is schedule-wide");
      assert.equal(edited.lastVerified, null, "old delivery is not a result for the new revision");
      assert.match(edited.editVersion, /^[a-f0-9]{64}$/);
      assert.notEqual(edited.editVersion, occurrence.editVersion);
      const stale = {kind: "calendar", calendar, timezone, paused: false, input: "Stale form"};
      for (const expectedEditVersion of [occurrence.editVersion, null]) {
        await request("PUT", "schedule", {...stale, expectedEditVersion}, 409);
      }
      await request("PUT", "schedule", {...stale, expectedEditVersion: "invalid"}, 400);
      assert.equal((await request<ProcessScheduleSnapshot>("GET", "schedule")).editVersion, edited.editVersion);
      assert.equal(edited.paused, true);
      assert.equal(edited.recentWorkflowIds[0], workflowId, "old action should still exist");
      const changed = await preflight();
      assert.notEqual(changed.fingerprint, proof.fingerprint);
      assert.equal(changed.scenarioVerified, false);
      const restoredSchedule = await save(true, {expectedEditVersion: edited.editVersion});
      assert.notEqual(restoredSchedule.editVersion, edited.editVersion);
      const restored = await preflight();
      assert.equal(restored.scenarioVerified, false, "restoring old settings creates a new revision");
      let previous = restored;
      for (const edit of [{timezone: "UTC"}, {timezone: "UTC", priority: 65},
        {timezone: "UTC", priority: 65, calendar: {hour: 9, minute: 22}}]) {
        await save(true, edit);
        const next = await preflight();
        assert.notEqual(next.fingerprint, previous.fingerprint);
        assert.equal(next.scenarioVerified, false);
        previous = next;
      }
      const last = await request<ProcessScheduleSnapshot>("GET", "schedule");
      // A stale full replacement should not win a concurrent edit either.
      await raceSave({...stale, expectedEditVersion: last.editVersion},
        () => save(true, {input: "Newer full edit", expectedEditVersion: last.editVersion}));
      const winner = await request<ProcessScheduleSnapshot>("GET", "schedule");
      assert.equal(winner.input, "Newer full edit");
      await raceSave({...stale, expectedEditVersion: winner.editVersion},
        () => request("DELETE", "schedule", undefined, 204));
      await request("PUT", "schedule", {...stale, expectedEditVersion: winner.editVersion}, 409);
      await request("GET", "schedule", undefined, 404);
      const removed = await preflight();
      assert.equal(removed.queueable, false);
      assert.equal(removed.scenarioVerified, false);
      const recreated = await save(true, {expectedEditVersion: null});
      assert.notEqual(recreated.editVersion, restoredSchedule.editVersion);
      await raceSave({...stale, expectedEditVersion: recreated.editVersion}, async () => {
        await request("DELETE", "schedule", undefined, 204);
        await save(true, {input: "New schedule with reused ID", expectedEditVersion: null});
      });
      const latest = await request<ProcessScheduleSnapshot>("GET", "schedule");
      assert.equal(latest.input, "New schedule with reused ID");
      // Once the second read has the database claim, a parallel replacement
      // or delete is rejected until this PUT has finished.
      await raceSave({...stale, input: "Guarded replacement", paused: true, expectedEditVersion: latest.editVersion}, async () => {
        await request("DELETE", "schedule", undefined, 409);
        await request("PUT", "schedule", {...stale, expectedEditVersion: latest.editVersion}, 409);
      }, true);
      assert.equal((await request<ProcessScheduleSnapshot>("GET", "schedule")).input, "Guarded replacement");
      assert.equal((await preflight()).scenarioVerified, false, "recreation is not delivery");
      assert.equal(store.listProcessInstances().length, 2);

      // Lose the terminal tick response after the coordinator committed
      // completion. Neither an open nor a terminated parent proves delivery.
      let drop: (() => void) | undefined;
      let observed = false;
      const capture = (req: IncomingMessage, res: ServerResponse) => {
        if (req.url?.endsWith("/tick")) drop = () => res.destroy();
      };
      server.prependListener("request", capture);
      const tick = store.temporalProcessTick.bind(store);
      const loss = t.mock.method(store, "temporalProcessTick", (...args: Parameters<typeof tick>) => {
        const state = tick(...args);
        if (state?.status === "completed" && drop) { drop(); observed = true; }
        return state;
      });
      try {
        await request("POST", "schedule/trigger", {}, 202);
        await eventually(() => observed, "no completed tick to interrupt");
        const pending = await within(handle.describe(), "missing interrupted action", 5000);
        const parentRun = pending.info.recentActions[0]!.action.workflow;
        const interrupted = client.workflow.getHandle(parentRun.workflowId, parentRun.firstExecutionRunId);
        assert.equal((await within(interrupted.describe(), "missing parent")).status.name, "RUNNING");
        assert.equal(store.listProcessInstances().filter(item => item.status === "completed").length, 3);
        assert.equal((await preflight()).scenarioVerified, false);
        await request("POST", "schedule/trigger", {}, 202);
        await eventually(async () => (await request<ProcessScheduleSnapshot>("GET", "schedule")).delivery.skippedOverlap === 1,
          "overlapping delivery was not recorded as skipped");
        const skipped = await request<ProcessScheduleSnapshot>("GET", "schedule");
        assert.deepEqual(store.listEvents(0, 1000).filter(e => e.type === "process.schedule.triggered")
          .map(e => e.message), Array(2).fill("Принят запрос на ручной запуск расписания"));
        assert.equal(skipped.delivery.started, 1);
        assert.equal(skipped.delivery.latest?.status, "running");
        assert.equal(skipped.lastVerified, null);
        assert.equal(store.listProcessInstances().length, 3);
        await within(interrupted.terminate("fixture lost terminal response"), "termination stalled");
        const stopped = await within(interrupted.describe(), "termination unavailable");
        assert.equal(stopped.status.name, "TERMINATED");
        await eventually(async () => (await handle.describe()).raw.info?.recentActions?.some(
          action => action.startWorkflowResult?.runId === parentRun.firstExecutionRunId
            && action.startWorkflowStatus === stopped.status.code) === true, "termination not reflected in Schedule");
        assert.equal((await preflight()).scenarioVerified, false);
        const terminated = await request<ProcessScheduleSnapshot>("GET", "schedule");
        assert.equal(terminated.delivery.latest?.status, "terminated");
        assert.equal(terminated.lastVerified, null);
      } finally {
        loss.mock.restore();
        server.off("request", capture);
      }
    } finally {
      try { await within(runtime.deleteProcessSchedule(id, "default"), "calendar cleanup did not finish", 5000); }
      finally {
        try {
          await Promise.all([worker?.stop(), connection?.close(), close(server), runtime.close()]);
        } finally { store.close(); }
      }
    }
  });
