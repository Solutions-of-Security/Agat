import assert from "node:assert/strict";
import test from "node:test";
import type { DeploymentOperation, DeploymentProfile, DeploymentSnapshot } from "../src/deployment-contract.js";
import { installLite } from "./lite-install-fixture.js";

const enabled = process.env.AGAT_TEST_LITE_INSTALL === "1";

test("built coordinator reports missing dependencies and restores access only for supported profiles",
  { skip: !enabled, timeout: 180000 }, async t => {
    const lite = await installLite();
    t.after(() => lite.dispose());

    async function probe(profile: DeploymentProfile, control: boolean, reasons: string[]) {
      const health = await lite.request("/api/v1/health");
      const auth = await lite.request("/api/v1/auth/config");
      const plane = await lite.request("/api/v1/health/control-plane");
      const ready = !reasons.length;
      assert.equal(health.status, ready ? 200 : 503);
      assert.equal(plane.status, ready ? 200 : 503);
      assert.equal(auth.status, 200);
      assert.equal(health.json().status, ready ? "ok" : "degraded");
      assert.equal(plane.json().status, ready ? "ok" : "degraded");
      const state: DeploymentSnapshot = health.json().deployment;
      assert.deepEqual(auth.json().deployment, state);
      assert.equal(state.profile, profile);
      assert.equal(state.controlPlaneAvailable, control);
      assert.equal(state.ready, ready);
      assert.equal(state.productionQualified, false);
      assert.equal(state.runtime, "database");
      assert.equal(state.stateStore, "sqlite");
      assert.deepEqual(state.blockers.map(item => item.code).sort(), [...reasons].sort());
      if (!control) {
        assert.ok(state.capabilities.length > 0 && state.capabilities.every(item => !item.available));
        for (const endpoint of ["auth/me", "overview", "deployment", "process-instances"]) {
          const result = await lite.request("/api/v1/" + endpoint);
          assert.equal(result.status, 503, endpoint);
          const refusal = result.json();
          assert.equal(refusal.code, reasons.find(code => code !== "temporal_required"));
          assert.deepEqual(refusal.deployment, state);
        }
      }
      return state;
    }

    await lite.start();
    await probe("lite", false, ["local_identity_unavailable"]);
    await lite.stop();
    const owner = lite.bootstrap();
    await lite.start({ noOrigin: true });
    await probe("lite", false, ["local_identity_unavailable"]);
    await lite.stop();

    await lite.start({ profile: "single-user", legacy: true });
    await probe("single-user", false, ["identity_migration_required"]);
    await lite.stop();

    await lite.start({ profile: "production-ha" });
    await probe("production-ha", false, ["temporal_required", "postgresql_required"]);
    await lite.stop();

    await lite.start({ profile: "durable" });
    const durable = await probe("durable", true, ["temporal_required"]);
    const admin = await lite.login(owner);
    async function preflight(as: typeof admin, state: DeploymentSnapshot, operations: DeploymentOperation[], allowed: boolean) {
      const check = await as("/deployment/preflight", { operations }, 200);
      assert.equal(check.allowed, allowed);
      assert.deepEqual(check.capabilities, operations.map(operation =>
        state.capabilities.find(capability => capability.operation === operation)));
      assert.ok(check.capabilities.every((item: { available: boolean }) => item.available === allowed));
      // This fixture has no project-specific tools or callbacks.
      assert.deepEqual(await as("/deployment"), state);
      assert.deepEqual(check.deployment, state);
    }
    await preflight(admin, durable, ["processes", "schedules", "productionHa"], false);
    await preflight(admin, durable, ["multiuser", "runs"], true);
    const process = await admin("/processes", { name: "Readiness", graph: {
      nodes: [{ id: "start", name: "Start", type: "start", position: { x: 0, y: 0 }, config: {} },
        { id: "end", name: "End", type: "end", position: { x: 100, y: 0 }, config: {} }],
      edges: [{ id: "exit", source: "start", target: "end", branch: "default" }],
    } });
    const path = "/processes/" + process.id;
    await admin(path + "/publish", {}, 200);
    const payload = { version: 1, input: "Dependency check" };
    const scenario = await admin(path + "/preflight", { version: 1 }, 200);
    const refused = await admin(path + "/start", payload, 409);
    for (const item of [scenario, refused.preflight]) {
      assert.deepEqual(item.deployment, durable);
      assert.equal(item.processId, process.id);
      assert.equal(item.version, payload.version);
      assert.equal(item.queueable, false);
      assert.ok(item.blockers.some((entry: { code: string }) => entry.code === "deployment:temporal_required"));
    }
    assert.equal((await admin("/process-instances")).instances.length, 0);
    await lite.stop();

    await lite.start();
    const healthy = await probe("lite", true, []);
    const restored = await lite.login(owner);
    await preflight(restored, healthy, ["multiuser", "runs", "processes"], true);
    await preflight(restored, healthy, ["chat", "callbacks", "mcpHttp", "wasi", "container", "workspace", "stdio",
      "schedules", "cloudModels", "productionHa"], false);
    await restored("/chat/conversations", undefined, 404);
    assert.equal((await restored("/process-instances")).instances.length, 0);
    const supported = await restored(path + "/preflight", { version: 1 }, 200);
    assert.deepEqual(supported.deployment, healthy);
    assert.equal(supported.processId, process.id);
    assert.equal(supported.version, payload.version);
    assert.equal(supported.queueable, true);
    const completed = await restored(path + "/start", payload);
    assert.ok(typeof completed.id === "string" && completed.id);
    assert.ok(typeof completed.runId === "string" && completed.runId);
    async function persisted(as: typeof admin) {
      const { instances } = await as("/process-instances");
      assert.equal(instances.length, 1);
      for (const instance of [completed, instances[0]]) {
        assert.equal(instance.id, completed.id);
        assert.equal(instance.processId, process.id);
        assert.equal(instance.processVersion, payload.version);
        assert.equal(instance.status, "completed");
        assert.equal(instance.runtime, "database");
        assert.equal(instance.runId, completed.runId);
      }
      const result = await as("/runs/" + completed.runId);
      assert.equal(result.id, completed.runId);
      assert.equal(result.status, "completed");
      assert.equal(result.input, payload.input);
    }
    await persisted(restored);
    await lite.stop();

    await lite.start({ chat: true });
    const talking = await probe("lite", true, []);
    const chat = await lite.login(owner);
    await persisted(chat);
    await preflight(chat, talking, ["chat"], true);
    await preflight(chat, talking, ["callbacks", "workspace", "stdio"], false);
    assert.deepEqual((await chat("/chat/conversations")).conversations, []);
  });
