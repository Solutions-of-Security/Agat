import assert from "node:assert/strict";
import test from "node:test";
import { installLite } from "../lite-install-fixture.js";
import { type LiteOperator, model, offlinePort, verifyLocalRun, verifyRuntime } from "./lite-ollama-fixture.js";

const systemPrompt = "Return the value after Desk= on its own. Do not include the label, punctuation or explanations. /no_think";
const cases = [
  { project: "alpha", input: "Rack=RX10 Desk=GT74 Group=OP99 /no_think", expected: "GT74" },
  { project: "beta", input: "Group=BY91 Desk=MK29 Rack=PA45 /no_think", expected: "MK29" },
] as const;

test("two lite operators extract separate codes with the pinned offline model", { timeout: 510000 }, async t => {
  const port = offlinePort();
  await verifyRuntime(port, false);
  const lite = await installLite(480000);
  t.after(() => lite.dispose());
  const owner = lite.bootstrap();
  await lite.start();
  const admin = await lite.login(owner);
  const deployment = await admin("/deployment");
  assert.equal(deployment.profile, "lite");
  assert.equal(deployment.ready, true);
  const operators: Array<LiteOperator & (typeof cases)[number]> = [];
  for (const item of cases) {
    operators.push({ ...item, ...await lite.operator(admin, item.project, model, systemPrompt) });
  }
  assert.notEqual(operators[0]!.subject, operators[1]!.subject);
  const seen = new Map<string, string>();
  let correct = 0;
  for (let repeat = 1; repeat <= 3; ++repeat) {
    for (const operator of operators) {
      const { user, project, agentId, input, expected } = operator;
      await verifyRuntime(port, false);
      const start = performance.now();
      const run = await user("/runs", { name: `Extraction ${repeat}`, input, agentIds: [agentId],
        approvalRequired: false });
      assert.ok(typeof run.id === "string" && run.id && !seen.has(run.id));
      seen.set(run.id, project);
      await lite.worker(model, port);
      const trace = await user(`/runs/${run.id}/trace`);
      const elapsedMs = Math.round(performance.now() - start);
      await verifyRuntime(port, true);
      const { output, modelDurationMs, inputTokens, outputTokens, manifest } =
        verifyLocalRun(trace, operator, run.id, input, systemPrompt);
      assert.ok(cases.every(item => item.project === project || !JSON.stringify(trace).includes(item.expected)));
      const match = output.trim() === expected;
      t.diagnostic(JSON.stringify({ project, repeat, match, elapsedMs, modelDurationMs, inputTokens, outputTokens, manifest }));
      if (match) correct++;
    }
  }
  assert.equal(seen.size, 6);
  for (const { project, user } of operators) {
    const other = cases.find(item => item.project !== project)!;
    const history = await user("/overview");
    const ownIds = [...seen].filter(([, owner]) => owner === project).map(([id]) => id);
    assert.deepEqual(history.runs.map((run: { id: string }) => run.id).sort(), ownIds.sort());
    assert.ok(!JSON.stringify(history).includes(other.expected));
    for (const [id, owner] of seen) {
      if (owner === project) continue;
      const hidden = await user(`/runs/${id}/trace`, undefined, 404);
      const forbidden = await user(`/runs/${id}`, undefined, 403, owner);
      assert.ok(!JSON.stringify([hidden, forbidden]).includes(other.expected));
    }
  }
  assert.equal(correct, seen.size);
});
