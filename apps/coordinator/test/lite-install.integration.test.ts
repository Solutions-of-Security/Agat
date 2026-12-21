import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { close, installLite, listen } from "./lite-install-fixture.js";

const enabled = process.env.AGAT_TEST_LITE_INSTALL === "1";
const model = "lite-fixture";
const projects = ["alpha", "beta"] as const;

test("built lite installation returns the first Python worker results to two local operators", { skip: !enabled, timeout: 210000 }, async t => {
  const calls: string[] = [];
  const upstream = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") throw Error();
      let raw = "";
      for await (const chunk of request) {
        if (raw.length + chunk.length > 65536) throw Error();
        raw += chunk;
      }
      const body = JSON.parse(raw);
      const inputs = projects.filter(project => JSON.stringify(body.messages).includes(`input-${project}`));
      if (body.model !== model || inputs.length !== 1 || !Array.isArray(body.messages)
        || !body.messages.some((item: { role: string; content: string }) =>
          item.role === "user" && typeof item.content === "string" && item.content.includes("input-" + inputs[0]))) throw Error();
      calls.push(inputs[0]!);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ model, choices: [{ finish_reason: "stop",
        message: { role: "assistant", content: `answer-${inputs[0]}` } }],
        usage: { prompt_tokens: 16, completion_tokens: 4, total_tokens: 20 } }));
    } catch {
      calls.push("unexpected");
      response.writeHead(400).end();
    }
  });
  const port = await listen(upstream);
  t.after(() => {
    const closing = close(upstream);
    upstream.closeAllConnections();
    return closing;
  });
  const lite = await installLite();
  t.after(() => lite.dispose());
  const owner = lite.bootstrap();
  await lite.start();
  const page = await lite.request("/");
  assert.equal(page.status, 200);
  assert.match(page.text(), /<title>АГАТ/);
  assert.equal((await lite.request("/api/v1/overview")).status, 401);
  const admin = await lite.login(owner);
  const deployment = await admin("/deployment");
  assert.equal(deployment.profile, "lite");
  assert.equal(deployment.ready, true);
  assert.equal(deployment.stateStore, "sqlite");
  assert.equal(deployment.runtime, "database");

  const runs: { id: string; project: string; subject: string; user: typeof admin }[] = [];
  for (const project of projects) {
    await admin("/projects", { id: project, name: project });
    const scope = { projectIds: [project], roles: ["operator"] };
    const principal = await admin("/auth/principals", { username: "user-" + project, kind: "user", ...scope });
    const key = await admin(`/auth/principals/${principal.subject}/credentials`, {
      label: "Install", purpose: "personal", application: "browser", scopes: ["read", "run"], ...scope,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const agent = await admin("/agents", { name: "Reader", role: "Reader", systemPrompt: "Read synthetic input",
      model }, 201, project);
    const user = await lite.login(key.token, project);
    const me = await user("/auth/me");
    assert.equal(me.subject, principal.subject);
    assert.equal(me.globalProjectAccess, false);
    assert.deepEqual(me.roles, ["operator"]);
    assert.equal(me.activeProjectId, project);
    assert.equal(me.identitySource, "local-session");
    assert.equal(me.authenticationMode, "local");
    assert.deepEqual((await user("/projects")).projects.map((p: { id: string }) => p.id), [project]);
    const run = await user("/runs", { name: `First ${project}`, input: `input-${project}`, agentIds: [agent.id],
      approvalRequired: false });
    assert.ok(typeof run.id === "string" && run.id.length > 0);
    runs.push({ project, user, id: run.id, subject: principal.subject });
    await lite.worker(model, port);
    const result = lite.getRun(run.id, project, key.token);
    assert.equal(result.id, run.id);
    assert.equal(result.status, "completed");
    assert.equal(result.stages[0].output, `answer-${project}`);
  }
  assert.deepEqual(calls, projects);
  assert.notEqual(runs[0]!.id, runs[1]!.id);
  assert.notEqual(runs[0]!.subject, runs[1]!.subject);
  for (const { project, user, id, subject } of runs) {
    const other = runs.find(run => run.project !== project)!;
    const trace = await user(`/runs/${id}/trace`);
    const created = trace.events.find((event: { type: string }) => event.type === "run.created");
    assert.equal(created?.data?.identityActor?.subject, subject);
    assert.equal(trace.run.id, id);
    assert.equal(trace.run.status, "completed");
    assert.equal(trace.run.stages.length, 1);
    assert.equal(trace.run.stages[0].output, `answer-${project}`);
    const history = await user("/overview");
    assert.deepEqual(history.runs.map((item: { id: string }) => item.id), [id]);
    const hidden = await user(`/runs/${other.id}/trace`, undefined, 404);
    const forbidden = await user(`/runs/${other.id}`, undefined, 403, other.project);
    for (const payload of [trace, history, hidden, forbidden]) {
      const text = JSON.stringify(payload);
      assert.ok(!text.includes("input-" + other.project) && !text.includes("answer-" + other.project));
    }
  }
});
