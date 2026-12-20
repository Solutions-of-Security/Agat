import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { KubernetesApiError, type KubernetesTransport } from "../src/local-workers.js";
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
  return { kind: "PodList", metadata: { resourceVersion: "17" }, items: names.map(name => ({ metadata: { name } })) };
}

function jobStatus(path: string, uid = "uid-jobs") {
  return { metadata: { namespace: options.namespace, name: path.split("/").at(-1), uid }, status: { succeeded: 1 } };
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
    let checks = 0;
    const input = execution("wasi");
    input.assertAllowed = () => {
      checks += 1;
      if (checks >= 3) throw new Error("emergency deny");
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
        await assert.rejects(executor.execute(execution()), /lost response|conflict|идентификатор/);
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
      await assert.rejects(executor.execute(input), /revoked/);
      const confirmed = scenario === "drained" || scenario === "gone-before-delete";
      assert.deepEqual(deleted, ["jobs", "secrets", ...(confirmed ? ["networkpolicies"] : [])], scenario);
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
              return { ...jobStatus(path), status: { [outcome]: 1 } } as T;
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

  it("fails closed for native containers without confirmed NetworkPolicy enforcement", async () => {
    const transport: KubernetesTransport = { async request<T>(): Promise<T> { throw new Error("must not run"); } };
    const executor = new KubernetesSandboxExecutor({ ...options, networkPolicyEnforced: false }, transport);
    await assert.rejects(executor.execute(execution("container")), /NetworkPolicy не подтверждён/);
  });
});
