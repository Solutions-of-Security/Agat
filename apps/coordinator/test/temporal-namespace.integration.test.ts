import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { once } from "node:events";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { AgatStore } from "../src/database.js";
import { LocalIdentityProvider } from "../src/local-identities.js";
import { createProcessRuntime } from "../src/process-runtime.js";
import { createCoordinatorServer } from "../src/server.js";
import { close, listen } from "./helpers/temporal.js";

const address = process.env.AGAT_TEST_TEMPORAL_ADDRESS;

test("Temporal readiness checks the namespace, bounds a stalled connection, and recovers without restart",
  {skip: !address, timeout: 35_000}, async () => {
    const target = new URL("http://" + address);
    const sockets = new Set<net.Socket>();
    let paused = false;
    const proxy = net.createServer(downstream => {
      const upstream = net.connect(Number(target.port), target.hostname);
      for (const socket of [downstream, upstream]) {
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.on("close", () => {
          sockets.delete(socket);
          downstream.destroy();
          upstream.destroy();
        });
      }
      downstream.pipe(upstream).pipe(downstream);
      if (paused) { downstream.pause(); upstream.pause(); }
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const bound = proxy.address();
    assert.ok(bound && typeof bound === "object");
    const origin = "https://agat.example";
    const config = {
      ...loadConfig(), host: "127.0.0.1", port: 0, serveWeb: false, authMode: "local" as const,
      deploymentProfile: "durable" as const, localAuthOrigin: origin, allowedOrigins: [origin],
      oidcEnabled: false, mcpEnabled: false, sandboxEnabled: false, a2aEnabled: false, localWorkerLauncherEnabled: false,
      temporalEnabled: true, temporalTarget: "local" as const, temporalTls: false, temporalApiKey: "",
      temporalInternalToken: "test-internal", temporalNamespace: "default", temporalAddress: "127.0.0.1:" + bound.port,
    };
    const store = new AgatStore(":memory:", {seedDemo: false, temporalProcesses: true, credentialsKey: "local-test-only"});
    try {
      const identities = new LocalIdentityProvider(store.db, origin, (type, data) => store.recordPlatformEvent(type, "Test", data));
      const owner = identities.bootstrap("owner");
      const process = store.createProcess({name: "Test", graph: {
        nodes: [{id: "start", type: "start", name: "Start", position: {x: 0, y: 0}, config: {}},
          {id: "end", type: "end", name: "End", position: {x: 200, y: 0}, config: {}}],
        edges: [{id: "edge", source: "start", target: "end", branch: "default"}],
      }});
      const id = String(process.id);
      store.publishProcess(id);
      const missing = await createProcessRuntime({...config, temporalNamespace: "missing-" + randomUUID()});
      try {
        assert.equal((await missing.probe()).connected, false, "a live server does not prove namespace access");
      } finally { await missing.close(); }
      const runtime = await createProcessRuntime(config);
      const server = createCoordinatorServer(config, store, undefined, runtime);
      try {
        const base = (await listen(server)) + "/api/v1";
        const health = async () => {
          const response = await fetch(base + "/health");
          const value = await response.json() as {processRuntime: {connected: boolean}, deployment: {controlPlaneAvailable: boolean}};
          assert.equal(value.deployment.controlPlaneAvailable, true);
          return [response.status, value.processRuntime.connected];
        };
        const post = (action: string) => fetch(base + "/processes/" + id + "/" + action, {
          method: "POST", headers: {authorization: "Bearer " + owner.token, "content-type": "application/json"},
          body: JSON.stringify({version: 1, input: "test"}),
        });
        assert.deepEqual(await health(), [200, true]);
        const pending = runtime.probe();
        assert.equal(pending, runtime.probe(), "concurrent probes share one RPC");
        assert.equal((await pending).connected, true);
        paused = true;
        for (const socket of sockets) socket.pause();
        const before = Date.now();
        const [observed, blocked] = await Promise.all([health(), post("start")]);
        assert.deepEqual(observed, [503, false]);
        const control = await fetch(base + "/health/control-plane");
        assert.equal(control.status, 200);
        assert.deepEqual(await control.json(), {status: "ok"});
        assert.ok(Date.now() - before < 5000, "blocked reads must respect their deadline");
        assert.equal(blocked.status, 409);
        const problem = await blocked.json() as {preflight: {blockers: {code: string}[]}};
        assert.ok(problem.preflight.blockers.some(b => b.code === "runtime_disconnected"));
        assert.equal(store.listProcessInstances().length, 0);
        paused = false;
        for (const socket of sockets) socket.resume();
        assert.deepEqual(await health(), [200, true]);
        const preflight = await post("preflight");
        assert.equal(preflight.status, 200);
        assert.equal((await preflight.json() as {queueable: boolean}).queueable, true);
      } finally {
        await close(server);
        await runtime.close();
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
      store.close();
    }
  });
