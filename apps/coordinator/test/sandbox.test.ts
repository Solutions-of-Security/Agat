import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";

import { KubernetesApiError, parseSandboxLog, readKubernetesResponse, type KubernetesTransport } from "../src/local-workers.js";
import {
  KubernetesSandboxExecutor,
  buildSandboxJob,
  buildSandboxNetworkPolicy,
  buildSandboxSecret,
  isPublicSandboxIp,
  normalizeSandboxProfile,
  type SandboxExecution,
  type SandboxOptions,
} from "../src/sandbox.js";

type JsonObject = Record<string, unknown>;

const moduleBase64 = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).toString("base64");

function record(value: unknown): JsonObject {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as JsonObject;
}

const options: SandboxOptions = {
  enabled: true,
  namespace: "agat",
  wasiImage: "agat-local/sandbox-wasi:1.5.0",
  runtimeClass: "gvisor",
  networkPolicyEnforced: true,
};

function execution(transport: "wasi" | "container" = "wasi"): SandboxExecution {
  const profile = normalizeSandboxProfile(transport, transport === "wasi" ? {
    tool: {
      name: "summarize",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      annotations: { readOnlyHint: true },
    },
    moduleBase64,
  } : {
    tool: {
      name: "render",
      inputSchema: { type: "object", properties: {} },
      annotations: { destructiveHint: true },
    },
    image: `registry.example.test/tool@sha256:${"a".repeat(64)}`,
    command: ["/opt/tool", "run"],
    egress: [{ ip: "93.184.216.34", port: 443 }],
  });
  return {
    callId: "12345678-1234-1234-1234-123456789abc",
    transport,
    profile,
    arguments: { text: "private input" },
    credential: { type: "api_key", data: { apiKey: "scoped-secret" } },
    maxResponseBytes: 1_000_000,
    assertAllowed: () => undefined,
  };
}

function created(path: string, body?: JsonObject) {
  return { metadata: { ...record(body?.metadata), uid: "uid-" + path.split("/").at(-1) } };
}

function missing(path: string, code = 404) {
  return new KubernetesApiError(code, { kind: "Status", code: 404, reason: "NotFound",
    details: { group: "batch", kind: "jobs", name: path.split("/").at(-1) } });
}

function podList(names: string[] = []) {
  const items = names.map(name => ({
    metadata: { name, namespace: options.namespace, uid: "pod-uid",
      ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", controller: true, uid: "uid-jobs",
        name: record(buildSandboxJob(execution(), options).metadata).name as string }] },
    status: { phase: "Succeeded", containerStatuses: [
      { name: "tool", restartCount: 0, state: { terminated: { exitCode: 0 } } },
    ] },
  }));
  return { kind: "PodList", metadata: { resourceVersion: "17" }, items };
}

function jobStatus(path: string, uid = "uid-jobs") {
  return { metadata: { namespace: options.namespace, name: path.split("/").at(-1), uid },
    status: { succeeded: 1, conditions: [{ type: "Complete", status: "True" }] } };
}

describe("isolated MCP tool sandbox", () => {
  it("validates immutable artifacts and exact public-IP egress", () => {
    assert.equal(isPublicSandboxIp("93.184.216.34"), true);
    assert.equal(isPublicSandboxIp("127.0.0.1"), false);
    assert.equal(isPublicSandboxIp("10.1.2.3"), false);
    assert.equal(isPublicSandboxIp("::ffff:127.0.0.1"), false);
    assert.equal(isPublicSandboxIp("0:0:0:0:0:0:0:1"), false);
    assert.equal(isPublicSandboxIp("::ffff:7f00:1"), false);
    assert.equal(isPublicSandboxIp("2002:a00::1"), false);
    assert.equal(isPublicSandboxIp("4000::1"), false);
    assert.equal(isPublicSandboxIp("2606:4700:4700::1111"), true);
    assert.throws(() => normalizeSandboxProfile("container", {
      tool: { name: "unsafe", inputSchema: { type: "object" } },
      image: "registry.example.test/tool:latest",
      command: ["/tool"],
    }), /@sha256 digest/);
    assert.throws(() => normalizeSandboxProfile("container", {
      tool: { name: "unsafe", inputSchema: { type: "object" } },
      image: `registry.example.test/tool@sha256:${"b".repeat(64)}`,
      command: ["/tool"],
      egress: [{ ip: "169.254.169.254", port: 80 }],
    }), /публичным exact IP/);
    assert.throws(() => normalizeSandboxProfile("container", {
      tool: { name: "unsafe", inputSchema: { type: "object" } },
      image: `registry.example.test/tool@sha256:${"b".repeat(64)}`,
      command: ["/tool"],
      egress: [{ ip: "93.184.216.34", port: -1 }],
    }), /целым числом/);
    assert.throws(() => normalizeSandboxProfile("wasi", {
      tool: { name: "unsafe", inputSchema: { type: "object" } },
      moduleBase64,
      egress: [{ ip: "93.184.216.34", port: 443 }],
    }), /не поддерживает сетевой egress/);
  });

  it("builds a one-shot non-root Job, immutable invocation Secret and default-deny policy", () => {
    const input = execution("container");
    const secret = buildSandboxSecret(input, "agat");
    const job = buildSandboxJob(input, options);
    const policy = buildSandboxNetworkPolicy(input, "agat");
    const secretJson = JSON.stringify(secret);
    assert.equal(secretJson.includes("scoped-secret"), false);
    assert.equal(secretJson.includes("private input"), false);
    assert.equal(secret.immutable, true);

    const podSpec = record(record(record(record(job.spec).template).spec));
    const container = (podSpec.containers as JsonObject[])[0]!;
    assert.equal(podSpec.automountServiceAccountToken, false);
    assert.equal(podSpec.runtimeClassName, "gvisor");
    assert.equal(record(podSpec.securityContext).runAsNonRoot, true);
    assert.equal(record(container.securityContext).readOnlyRootFilesystem, true);
    assert.deepEqual(record(record(container.securityContext).capabilities).drop, ["ALL"]);
    assert.equal(record(job.spec).backoffLimit, 0);
    assert.equal(record(record((podSpec.volumes as JsonObject[])[0]).secret).defaultMode, 0o440);

    const policySpec = record(policy.spec);
    assert.deepEqual(policySpec.ingress, []);
    assert.deepEqual(policySpec.policyTypes, ["Ingress", "Egress"]);
    assert.deepEqual(policySpec.egress, [{
      to: [{ ipBlock: { cidr: "93.184.216.34/32" } }],
      ports: [{ protocol: "TCP", port: 443 }],
    }]);
  });

  it("executes through Kubernetes API, rechecks the kill switch and cleans every ephemeral object", async () => {
    const requests: Array<{ method: string; path: string; body?: JsonObject }> = [];
    let checks = 0;
    const input = execution("wasi");
    input.assertAllowed = () => { checks += 1; };
    const transport: KubernetesTransport = {
      async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
        requests.push({ method, path, body });
        if (method === "POST") return created(path, body) as T;
        const deleting = requests.some(r => r.method === "DELETE");
        if (method === "GET" && path.includes("/jobs/")) {
          if (deleting) throw missing(path);
          return jobStatus(path) as T;
        }
        if (method === "GET" && path.includes("/pods?")) return podList(deleting ? [] : ["agat-tool-pod"]) as T;
        if (method === "GET" && path.includes("/log?")) return { ok: true } as T;
        return {} as T;
      },
    };
    const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined);
    assert.deepEqual(await executor.execute(input), { ok: true });
    assert.ok(checks >= 3);
    assert.equal(requests.filter((entry) => entry.method === "POST").length, 3);
    assert.equal(requests.filter((entry) => entry.method === "DELETE").length, 3);
    const jobDelete = requests.find((entry) => entry.method === "DELETE" && entry.path.includes("/jobs/"));
    assert.equal(record(jobDelete?.body).propagationPolicy, "Foreground");
    for (const deletion of requests.filter(entry => entry.method === "DELETE")) {
      assert.deepEqual(deletion.body?.preconditions, { uid: "uid-" + deletion.path.split("/").at(-2) });
    }
  });

  it("retains the network boundary until an emergency-aborted Pod is confirmed gone", async () => {
    const requests: Array<{ method: string; path: string; body?: JsonObject }> = [];
    const input = execution("wasi");
    input.assertAllowed = phase => {
      if (phase === "submitted") throw new Error("emergency deny");
    };
    const transport: KubernetesTransport = {
      async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
        requests.push({ method, path, body });
        if (method === "POST") return created(path, body) as T;
        if (method === "GET" && path.includes("/jobs/")) throw missing(path);
        if (method === "GET" && path.includes("/pods?")) return podList(["still-terminating"]) as T;
        return {} as T;
      },
    };
    const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined);
    await assert.rejects(executor.execute(input), /emergency deny/);
    assert.ok(requests.some((entry) => entry.method === "DELETE" && entry.path.includes("/jobs/")));
    assert.ok(requests.some((entry) => entry.method === "DELETE" && entry.path.includes("/secrets/")));
    assert.equal(requests.some((entry) => entry.method === "DELETE" && entry.path.includes("/networkpolicies/")), false);
  });

  it("reports a local input refusal before any API request", async () => {
    const reports: unknown[] = [];
    let requests = 0;
    const executor = new KubernetesSandboxExecutor(options, {
      async request<T>(): Promise<T> { requests++; throw new Error("unexpected request"); },
    });
    await assert.rejects(executor.execute({ ...execution(), arguments: { text: "я".repeat(65_536) },
      onCleanup: report => reports.push(report) }), /128 КиБ/);
    assert.equal(requests, 0);
    assert.deepEqual(reports, [{ job: "not_submitted", secret: "not_submitted", networkPolicy: "not_submitted" }]);
  });

  it("never deletes an unconfirmed object by name after a conflict or lost creation response", async () => {
    for (const step of ["secrets", "networkpolicies", "jobs"]) {
      for (const reason of ["lost", "conflict", "no-uid", "other-name"]) {
        const deleted: string[] = [];
        const posted: string[] = [];
        const transport: KubernetesTransport = {
          async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
            if (method === "POST") {
              posted.push(path.split("/").at(-1)!);
              if (!path.endsWith("/" + step)) return created(path, body) as T;
              if (reason === "lost") throw new Error("lost response");
              if (reason === "conflict") throw new KubernetesApiError(409, { message: "conflict" });
              if (reason === "other-name") return { metadata: { ...created(path, body).metadata, name: "other" } } as T;
              return { metadata: body?.metadata } as T;
            }
            if (method === "DELETE") deleted.push(path.split("/").at(-2)!);
            return {} as T;
          },
        };
        const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined);
        const reports: unknown[] = [];
        await assert.rejects(executor.execute({ ...execution(), onCleanup: report => reports.push(report) }),
          /lost response|conflict|идентификатор/);
        assert.deepEqual(reports, [{
          secret: step === "secrets" ? "unconfirmed" : "delete_requested",
          networkPolicy: step === "secrets" ? "not_submitted" : step === "jobs" ? "retained" : "unconfirmed",
          job: step === "jobs" ? "unconfirmed" : "not_submitted",
        }]);
        assert.equal(posted.at(-1), step);
        assert.deepEqual(deleted, step === "secrets" ? [] : ["secrets"]);
      }
    }
  });

  it("keeps policy until the specific Job is gone AND an authoritative Pod list is empty", async () => {
    for (const scenario of ["delete-failed", "job-present", "replaced", "wrong-404", "gateway-error", "missing-items",
      "partial-page", "not-a-list", "list-error", "drained", "gone-before-delete"]) {
      const input = execution("container");
      input.assertAllowed = phase => { if (phase === "submitted") throw new Error("revoked"); };
      const deleted: string[] = [];
      let jobReads = 0;
      let podReads = 0;
      const transport: KubernetesTransport = {
        async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
          if (method === "POST") return created(path, body) as T;
          if (method === "DELETE") {
            deleted.push(path.split("/").at(-2)!);
            if (path.includes("/jobs/") && scenario === "delete-failed") throw new Error("no confirmation");
            if (path.includes("/jobs/") && scenario === "gone-before-delete") throw missing(path);
          }
          if (method === "GET" && path.includes("/jobs/")) {
            jobReads++;
            if (scenario === "job-present" || (scenario === "drained" && jobReads === 1)) return jobStatus(path) as T;
            if (scenario === "replaced") return jobStatus(path, "replacement") as T;
            if (scenario === "wrong-404") throw missing(path + "-other");
            if (scenario === "gateway-error") throw missing(path, 502);
            throw missing(path);
          }
          if (method === "GET" && path.includes("/pods?")) {
            podReads++;
            if (scenario === "list-error") throw new Error("timeout");
            if (scenario === "missing-items") return { ...podList(), items: undefined } as T;
            if (scenario === "not-a-list") return { items: [] } as T;
            if (scenario === "partial-page") return { ...podList(), metadata: { resourceVersion: "1", continue: "more" } } as T;
            return podList(scenario === "drained" && podReads === 1 ? ["terminating"] : []) as T;
          }
          return {} as T;
        },
      };
      const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined);
      const reports: unknown[] = [];
      input.onCleanup = report => reports.push(report);
      await assert.rejects(executor.execute(input), /revoked/);
      const confirmed = scenario === "drained" || scenario === "gone-before-delete";
      assert.deepEqual(deleted, ["jobs", "secrets", ...(confirmed ? ["networkpolicies"] : [])], scenario);
      assert.deepEqual(reports, [{ job: confirmed ? "stopped" : "unconfirmed",
        secret: "delete_requested", networkPolicy: confirmed ? "delete_requested" : "retained" }], scenario);
      assert.ok(jobReads <= 25 && podReads <= 25);
      if (scenario === "drained") assert.deepEqual([jobReads, podReads], [3, 2]);
    }
  });

  it("does not infer cleanup from the original Job's succeeded or failed counters", async () => {
    for (const outcome of ["succeeded", "failed"]) {
      for (const obstacle of ["delete-refused", "pod-remains"]) {
        const deleted: string[] = [];
        let podPolls = 0;
        const transport: KubernetesTransport = {
          async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
            if (method === "POST") return created(path, body) as T;
            if (method === "DELETE") {
              deleted.push(path.split("/").at(-2)!);
              if (path.includes("/jobs/") && obstacle === "delete-refused") throw new Error("not deleted");
            }
            if (method === "GET" && path.includes("/jobs/")) {
              if (deleted.length) throw missing(path);
              return (outcome === "succeeded" ? jobStatus(path) : { ...jobStatus(path), status: { failed: 1 } }) as T;
            }
            if (method === "GET" && path.includes("/pods?")) {
              if (deleted.length) podPolls++;
              return podList(["original-pod"]) as T;
            }
            if (path.includes("/log?")) return { ok: true } as T;
            return {} as T;
          },
        };
        const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined);
        const result = executor.execute(execution());
        if (outcome === "failed") await assert.rejects(result, /завершился с ошибкой/);
        else assert.deepEqual(await result, { ok: true });
        assert.deepEqual(deleted, ["jobs", "secrets"]);
        assert.equal(podPolls > 0, obstacle === "pod-remains");
      }
    }
  });

  it("does not read the log of a replacement Job or release the associated policy", async () => {
    let logs = 0;
    let releases = 0;
    const transport: KubernetesTransport = {
      async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
        if (method === "POST") return created(path, body) as T;
        if (method === "GET" && path.includes("/jobs/")) return jobStatus(path, "other-job") as T;
        if (method === "GET" && path.includes("/pods?")) return podList(["replacement"]) as T;
        if (path.includes("/log?")) logs++;
        if (method === "DELETE" && path.includes("/networkpolicies/")) releases++;
        return {} as T;
      },
    };
    await assert.rejects(new KubernetesSandboxExecutor(options, transport, async () => undefined).execute(execution()), /заменён/);
    assert.deepEqual([logs, releases], [0, 0]);
  });

  it("only consumes the unique successful tool log of the original Job and Pod", async () => {
    for (const scenario of ["normal", "count-first", "failed", "other-job", "mixed-counts", "active", "two", "partial",
      "other-owner", "other-namespace", "not-controller", "other-tool", "restarted", "failed-tool", "pending",
      "revoked", "after-pod", "after-job", "after-two", "after-missing", "after-revoked", "after-restarted", "after-failed-tool"]) {
      let jobReads = 0;
      let logs = 0;
      let revoked = false;
      let deleting = false;
      const input = execution();
      input.assertAllowed = () => { if (revoked) throw new Error("revoked"); };
      const transport: KubernetesTransport = {
        async request<T>(method: string, path: string, body?: JsonObject, _type?: string, _signal?: AbortSignal, maxLogBytes?: number): Promise<T> {
          if (method === "POST") return created(path, body) as T;
          if (method === "DELETE") deleting = true;
          if (method === "GET" && path.includes("/jobs/")) {
            if (deleting) throw missing(path);
            jobReads++;
            const job = jobStatus(path);
            if (scenario === "other-job" || (logs && scenario === "after-job")) job.metadata.uid = "replacement-uid";
            if (scenario === "count-first" && jobReads === 1) job.status.conditions = [];
            if (scenario === "mixed-counts") Object.assign(job.status, { failed: 1 });
            if (scenario === "failed") job.status.conditions = [{ type: "Failed", status: "True" }];
            if (scenario === "active") Object.assign(job.status, { active: 1 });
            return job as T;
          }
          if (method === "GET" && path.includes("/pods?")) {
            if (deleting || (logs && scenario === "after-missing")) return podList() as T;
            const pods = podList(["task"]);
            const pod = pods.items[0]!;
            const owner = pod.metadata.ownerReferences[0]!;
            const tool = pod.status.containerStatuses[0]!;
            if (scenario === "partial") Object.assign(pods.metadata, { continue: "next" });
            if (scenario === "two" || (logs && scenario === "after-two")) pods.items.push(pod);
            if (scenario === "other-owner") owner.uid = "new-job";
            if (scenario === "other-namespace") pod.metadata.namespace = "another";
            if (scenario === "not-controller") owner.controller = false;
            if (scenario === "other-tool") tool.name = "sidecar";
            if (scenario === "restarted" || (logs && scenario === "after-restarted")) tool.restartCount++;
            if (scenario === "failed-tool" || (logs && scenario === "after-failed-tool")) tool.state.terminated.exitCode = 1;
            if (scenario === "pending") pod.status.phase = "Pending";
            if (scenario === "revoked") revoked = true;
            if (logs && scenario === "after-pod") pod.metadata.uid = "other-pod";
            return pods as T;
          }
          if (path.includes("/log?")) {
            logs++;
            assert.equal(path, "/api/v1/namespaces/agat/pods/task/log?container=tool");
            assert.equal(maxLogBytes, input.maxResponseBytes);
            if (scenario === "after-revoked") revoked = true;
            return { ok: true } as T;
          }
          return {} as T;
        },
      };
      const result = new KubernetesSandboxExecutor(options, transport, async () => undefined).execute(input);
      const accepted = scenario === "normal" || scenario === "count-first";
      if (accepted) assert.deepEqual(await result, { ok: true });
      else await assert.rejects(result, /Sandbox Job|Pod|результата sandbox|revoked/, scenario);
      assert.equal(logs, accepted || scenario.startsWith("after-") ? 1 : 0, scenario);
      if (accepted) assert.equal(jobReads, scenario === "count-first" ? 3 : 2);
    }
  });

  it("charges setup to the same deadline and never starts a late Job", async () => {
    let elapsed = 0;
    const input = execution();
    input.profile.timeoutSeconds = 1;
    const calls: string[] = [];
    const transport: KubernetesTransport = {
      async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
        calls.push(method + " " + path.split("/").at(method === "POST" ? -1 : -2));
        if (method === "POST") {
          elapsed += 3_000;
          return created(path, body) as T;
        }
        return {} as T;
      },
    };
    const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined, () => elapsed);
    await assert.rejects(executor.execute(input), /срок/);
    assert.deepEqual(calls, ["POST secrets", "POST networkpolicies", "DELETE secrets", "DELETE networkpolicies"]);
  });

  it("bounds stalled API requests, stops a revoked read early, and reserves time for cleanup", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
    for (const stalled of ["secret", "submit", "status", "log", "revoke", "delete-job", "delete-secret", "delete-policy", "delete-both"]) {
      const input = execution("container");
      input.profile.timeoutSeconds = stalled === "secret" ? 30 : 1;
      let revoked = false;
      input.assertAllowed = () => { if (revoked) throw new Error("revoked"); };
      let pending!: (signal: AbortSignal) => void;
      const waiting = new Promise<AbortSignal>(resolve => { pending = resolve; });
      const deleted: string[] = [];
      let submissions = 0;
      const transport: KubernetesTransport = {
        async request<T>(method: string, path: string, body?: JsonObject, _type?: string, signal?: AbortSignal): Promise<T> {
          const isJob = path.includes("/jobs/");
          if (method === "POST" && path.endsWith("/jobs")) submissions++;
          if (method === "DELETE") deleted.push(path.split("/").at(-2)!);
          const block = method === "POST" && ((stalled === "secret" && path.endsWith("/secrets")) || (stalled === "submit" && path.endsWith("/jobs")))
            || method === "GET" && !deleted.length && ((stalled === "status" && isJob) || (["log", "revoke"].includes(stalled) && path.includes("/log?")))
            || method === "DELETE" && ((stalled === "delete-job" && isJob) || (stalled === "delete-secret" && path.includes("/secrets/")) ||
              (stalled === "delete-policy" && path.includes("/networkpolicies/")) || (stalled === "delete-both" && !isJob));
          if (block) {
            assert.ok(signal);
            pending(signal);
            // A custom transport can ignore abort. Waiting must still end.
            return new Promise<T>(() => undefined);
          }
          if (method === "POST") return created(path, body) as T;
          if (method === "GET" && isJob) {
            if (deleted.length) throw missing(path);
            return jobStatus(path) as T;
          }
          if (method === "GET" && path.includes("/pods?")) return podList(deleted.length ? [] : ["task"]) as T;
          if (method === "GET" && path.includes("/log?")) return { ok: true } as T;
          return {} as T;
        },
      };
      const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined, Date.now);
      const reports: unknown[] = [];
      input.onCleanup = report => reports.push(report);
      const result = executor.execute(input);
      const signal = await waiting;
      // The two DELETEs run concurrently. Process an immediate sibling
      // response before advancing the shared clock by five seconds.
      await new Promise<void>(resolve => setImmediate(resolve));
      const budget = stalled === "secret" ? 8_000 : stalled === "revoke" ? 200 : stalled.startsWith("delete") ? 5_000 : 6_000;
      revoked = stalled === "revoke";
      t.mock.timers.tick(budget - 1);
      assert.equal(signal.aborted, false, stalled);
      t.mock.timers.tick(1);
      assert.equal(signal.aborted, true, stalled);
      if (stalled.startsWith("delete")) assert.deepEqual(await result, { ok: true });
      else await assert.rejects(result, revoked ? /revoked/ : /срок/, stalled);
      const incomplete = stalled === "submit" || stalled === "delete-job";
      assert.deepEqual(reports, [{
        secret: ["secret", "delete-secret", "delete-both"].includes(stalled) ? "unconfirmed" : "delete_requested",
        networkPolicy: stalled === "secret" ? "not_submitted" : incomplete ? "retained" :
          ["delete-policy", "delete-both"].includes(stalled) ? "unconfirmed" : "delete_requested",
        job: stalled === "secret" ? "not_submitted" : incomplete ? "unconfirmed" : "stopped",
      }], stalled);
      assert.equal(submissions, stalled === "secret" ? 0 : 1);
      assert.deepEqual(deleted, stalled === "secret" ? [] : stalled === "submit" ? ["secrets"] :
        ["jobs", "secrets", ...(stalled === "delete-job" ? [] : ["networkpolicies"])], stalled);
    }
  });

  it("checks monotonic time on delivery even when the timeout callback has not run", async () => {
    for (const late of ["secrets", "networkpolicies", "jobs", "log"]) {
      let elapsed = 0;
      let readsBeforeCleanup = 0;
      const posted: string[] = [];
      const deleted: string[] = [];
      const transport: KubernetesTransport = {
        async request<T>(method: string, path: string, body?: JsonObject): Promise<T> {
          if (method === "GET" && !deleted.length) readsBeforeCleanup++;
          if (method === "POST") {
            posted.push(path.split("/").at(-1)!);
            if (posted.at(-1) === late) elapsed += 8_001;
            return created(path, body) as T;
          }
          if (method === "DELETE") {
            const resource = path.split("/").at(-2)!;
            assert.deepEqual(body?.preconditions, { uid: "uid-" + resource });
            deleted.push(resource);
          }
          if (method === "GET" && path.includes("/jobs/")) {
            if (deleted.length) throw missing(path);
            return jobStatus(path) as T;
          }
          if (method === "GET" && path.includes("/pods?")) return podList(deleted.length ? [] : ["task"]) as T;
          if (late === "log" && path.includes("/log?")) elapsed += 8_000;
          return { ok: true } as T;
        },
      };
      const executor = new KubernetesSandboxExecutor(options, transport, async () => undefined, () => elapsed);
      await assert.rejects(executor.execute(execution()), /срок/, late);
      assert.equal(posted.at(-1), late === "log" ? "jobs" : late);
      assert.equal(readsBeforeCleanup, late === "log" ? 3 : 0);
      assert.deepEqual(deleted.sort(), posted.sort());
    }
  });

  it("shares five seconds across Job deletion and polling, then separately bounds Secret removal", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
    const input = execution();
    input.assertAllowed = phase => { if (phase === "submitted") throw new Error("revoked"); };
    const deleted: string[] = [];
    let pods!: (signal: AbortSignal) => void;
    let secret!: (signal: AbortSignal) => void;
    const listing = new Promise<AbortSignal>(resolve => { pods = resolve; });
    const removing = new Promise<AbortSignal>(resolve => { secret = resolve; });
    const transport: KubernetesTransport = {
      async request<T>(method: string, path: string, body?: JsonObject, _type?: string, signal?: AbortSignal): Promise<T> {
        if (method === "POST") return created(path, body) as T;
        if (method === "DELETE") deleted.push(path.split("/").at(-2)!);
        if (path.includes("/jobs/")) {
          if (method === "GET") throw missing(path);
          t.mock.timers.tick(4_000);
          return {} as T;
        }
        assert.ok(signal);
        if (path.includes("/pods?")) pods(signal);
        else if (path.includes("/secrets/")) secret(signal);
        return new Promise<T>(() => undefined);
      },
    };
    const result = new KubernetesSandboxExecutor(options, transport, async () => undefined, Date.now).execute(input);
    const first = await listing;
    t.mock.timers.tick(999);
    assert.equal(first.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(first.aborted, true);
    const second = await removing;
    t.mock.timers.tick(4_999);
    assert.equal(second.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(second.aborted, true);
    await assert.rejects(result, /revoked/);
    assert.deepEqual(deleted, ["jobs", "secrets"]);
    assert.equal(Date.now(), 110_000);
  });

  it("checks original log bytes before JSON normalization and allows a single runner terminator", () => {
    const content = '{"value":"ёж"}';
    const size = Buffer.byteLength(content);
    for (const end of ["", "\n", "\r\n"]) {
      assert.deepEqual(parseSandboxLog(Buffer.from(content + end), size), { value: "ёж" });
      assert.throws(() => parseSandboxLog(Buffer.from(content + end), size - 1), /лимит/);
    }
    assert.throws(() => parseSandboxLog(Buffer.from(content + "\n\n"), size), /лимит/);
    assert.throws(() => parseSandboxLog(Buffer.from(content + " \n"), size), /лимит/);
    assert.throws(() => parseSandboxLog(Buffer.from(" ".repeat(100) + "{}"), 4), /лимит/);
    assert.equal(parseSandboxLog(Buffer.from("0\n"), 1), 0);
    assert.equal(parseSandboxLog(Buffer.from("1.25e-3\n"), 16), 0.00125);
    const secret = "private-output-marker";
    for (const raw of [
      "", "{} []", '{"key":1,"\\u006bey":2}', '{"nested":[{"a":true,"a":false}]}', '"\\udc00"',
      "1e999", "1e-999", "9007199254740993", "\uFEFF{}", secret, JSON.stringify(secret) + "\n{}",
      Buffer.from([34, 0xff, 34]), Buffer.from([34, 0xe2, 0x82, 34, 10]),
    ]) {
      const bytes = typeof raw === "string" ? Buffer.from(raw) : raw;
      assert.throws(() => parseSandboxLog(bytes, 1000), error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /JSON/);
        assert.ok(!error.message.includes(secret));
        return true;
      });
    }
  });

  it("checks HTTP framing and streaming limits before accepting a Kubernetes tool result", async () => {
    function message(status = 200, complete = true) {
      const response = new IncomingMessage(new Socket());
      response.statusCode = status;
      response.complete = complete;
      return response;
    }
    const json = '{"ok":true}';
    const valid = message();
    const result = readKubernetesResponse(valid, json.length);
    valid.push(Buffer.from(json.slice(0, 4)));
    await new Promise<void>(resolve => setImmediate(resolve));
    valid.push(Buffer.from(json.slice(4) + "\r\n"));
    valid.push(null);
    assert.deepEqual(await result, { ok: true });

    for (const response of [message(206), message(200, false), message(500), message()]) {
      if (response.statusCode === 200 && response.complete) response.headers["content-range"] = "bytes 0-10/14";
      response.push(Buffer.from(json));
      response.push(null);
      await assert.rejects(readKubernetesResponse(response, 32), /полный результат/);
    }
    const partial = message(200, false);
    const disconnected = readKubernetesResponse(partial, 32);
    partial.push(Buffer.from(json));
    partial.destroy(new Error("disconnected"));
    await assert.rejects(disconnected, /disconnected/);

    const large = message();
    const failed = readKubernetesResponse(large, json.length);
    large.push(Buffer.from(json));
    await new Promise<void>(resolve => setImmediate(resolve));
    large.push(Buffer.from("   "));
    // No end-of-stream is necessary for the byte limit to stop the reader.
    await assert.rejects(failed, /лимит/);
    assert.ok(large.destroyed);
    for (const invalid of [NaN, 0, -1, 1.5, Infinity]) {
      const response = message();
      await assert.rejects(readKubernetesResponse(response, invalid), /лимит/);
      assert.equal(response.readableDidRead, false);
      response.destroy();
    }

    // A non-log API call retains the structured error used during cleanup.
    const absent = message(404);
    absent.push(Buffer.from(JSON.stringify({ kind: "Status", code: 404, reason: "NotFound",
      details: { group: "batch", kind: "jobs", name: "original" } })));
    absent.push(null);
    await assert.rejects(readKubernetesResponse(absent), error =>
      error instanceof KubernetesApiError && error.isNotFound("batch", "jobs", "original"));
  });

  it("fails closed for native containers without confirmed NetworkPolicy enforcement", async () => {
    const transport: KubernetesTransport = { async request<T>(): Promise<T> { throw new Error("must not run"); } };
    const executor = new KubernetesSandboxExecutor({ ...options, networkPolicyEnforced: false }, transport);
    await assert.rejects(executor.execute(execution("container")), /NetworkPolicy не подтверждён/);
  });
});
