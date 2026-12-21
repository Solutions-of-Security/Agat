import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { installLite } from "../lite-install-fixture.js";
import { type LiteOperator, model, offlinePort, verifyLocalRun, verifyRuntime } from "./lite-ollama-fixture.js";

const systemPrompt = "Answer the current request with only the requested code. Read earlier messages when needed. No labels or explanation. /no_think";
const followUp = "Return only the Rack code from my first message. /no_think";
const cases = [
  { project: "alpha", desk: "GT74", rack: "RX10", prompt: "Rack=RX10 Desk=GT74. Return only the Desk code. /no_think" },
  { project: "beta", desk: "MK29", rack: "PA45", prompt: "Desk=MK29 Rack=PA45. Return only the Desk code. /no_think" },
] as const;

test("two lite operators recall codes from separate conversations after restart with offline Ollama",
  { timeout: 990000 }, async t => {
    const port = offlinePort();
    await verifyRuntime(port, false);
    const lite = await installLite(480000);
    t.after(() => lite.dispose());
    const owner = lite.bootstrap();
    const start = () => lite.start({ chat: true });
    await start();
    const admin = await lite.login(owner);
    const ready = async () => {
      const deployment = await admin("/deployment");
      assert.equal(deployment.profile, "lite");
      assert.equal(deployment.ready, true);
    };
    await ready();
    const operators: Array<LiteOperator & (typeof cases)[number]> = [];
    for (const item of cases) {
      operators.push({ ...item, ...await lite.operator(admin, item.project, model, systemPrompt) });
    }
    assert.notEqual(operators[0]!.subject, operators[1]!.subject);
    type Turn = { id: string; runId: string; prompt: string; answer: string; status: string };
    const sessions = new Map<string, { project: string; version: string; turns: Turn[] }>();
    const runs = new Map<string, string>();
    const manifests = new Set<string>();
    let successes = 0;
    for (let repeat = 1; repeat <= 3; ++repeat) {
      for (const operator of operators) {
        const { user, project, agentId, prompt, desk, rack } = operator;
        const other = operators.find(item => item.project !== project)!;
        const isolated = (value: unknown) => {
          const wire = JSON.stringify(value);
          assert.ok(!wire.includes(other.desk) && !wire.includes(other.rack), "Unexpected cross-project code");
        };
        const session = await user("/chat/conversations", { agentId }, 200);
        assert.ok(typeof session.id === "string" && session.id && !sessions.has(session.id));
        const path = "/chat/conversations/" + session.id;
        const history = async () => {
          const result = await user(path);
          assert.equal(result.id, session.id);
          assert.match(result.historyVersion, /^[a-f0-9]{64}$/);
          isolated(result);
          return result;
        };
        const turns: Turn[] = [];
        const turn = async (text: string, expected: string, previousVersion?: string) => {
          await verifyRuntime(port, false);
          const prior = await history();
          if (previousVersion !== undefined) assert.equal(prior.historyVersion, previousVersion);
          assert.ok(isDeepStrictEqual(prior.turns, turns), "Unexpected prior history");
          const input = turns.length ? "История диалога (JSON)\n" + JSON.stringify(turns.map(
            ({ prompt, answer }) => ({ prompt, answer }))) + "\nТекущий запрос\n" + text : text;
          const number = turns.length + 1;
          const eventId = "event-" + number;
          const body = { eventId, text, historyVersion: prior.historyVersion };
          const started = performance.now();
          const receipt = await user(path + "/turns", body, 200);
          const { runId, turnId } = receipt;
          assert.ok(typeof runId === "string" && runId && !runs.has(runId));
          assert.ok(typeof turnId === "string" && turnId);
          assert.equal(receipt.eventId, eventId);
          assert.equal(receipt.conversationId, session.id);
          assert.equal(receipt.duplicate, false);
          runs.set(runId, project);
          await lite.worker(model, port);
          const current = await history();
          const elapsedMs = Math.round(performance.now() - started);
          await verifyRuntime(port, true);
          const trace = await user("/runs/" + runId + "/trace");
          isolated(trace);
          const { output, modelDurationMs, inputTokens, outputTokens, manifest } =
            verifyLocalRun(trace, operator, runId, input, systemPrompt);
          assert.ok(!manifests.has(manifest));
          manifests.add(manifest);
          turns.push({ id: turnId, runId, prompt: text, answer: output, status: "completed" });
          assert.notEqual(prior.historyVersion, current.historyVersion);
          assert.ok(isDeepStrictEqual(current.turns, turns), "History differs from completed runs");
          const match = output.trim() === expected;
          t.diagnostic(JSON.stringify({ project, repeat, turn: number, match, elapsedMs, modelDurationMs,
            inputTokens, outputTokens, manifest }));
          return { match, body, receipt, version: current.historyVersion };
        };
        const first = await turn(prompt, desk);
        await lite.stop();
        await start();
        await ready();
        assert.equal((await history()).historyVersion, first.version);
        assert.deepEqual(await user(path + "/turns", first.body, 200), { ...first.receipt, duplicate: true });
        const second = await turn(followUp, rack, first.version);
        sessions.set(session.id, { project, version: second.version, turns });
        if (first.match && second.match) successes++;
        for (const denied of [await other.user(path, undefined, 404), await other.user(path, undefined, 403, project)]) {
          assert.ok(!JSON.stringify(denied).includes(desk) && !JSON.stringify(denied).includes(rack));
        }
      }
    }
    assert.equal(sessions.size, 6);
    assert.equal(runs.size, 12);
    assert.equal(manifests.size, runs.size);
    await lite.stop();
    await start();
    await ready();
    for (const { user, project } of operators) {
      const owned = [...sessions].filter(([, session]) => session.project === project);
      const list = await user("/chat/conversations");
      assert.deepEqual(list.conversations.map((item: { id: string }) => item.id).sort(), owned.map(([id]) => id).sort());
      for (const [id, expected] of owned) {
        const saved = await user("/chat/conversations/" + id);
        assert.equal(saved.id, id);
        assert.equal(saved.historyVersion, expected.version);
        assert.ok(isDeepStrictEqual(saved.turns, expected.turns), "Conversation changed after restart");
      }
      const own = [...runs].filter(([, who]) => who === project).map(([id]) => id);
      const overview = await user("/overview");
      assert.deepEqual(overview.runs.map((run: { id: string }) => run.id).sort(), own.sort());
    }
    assert.equal(successes, sessions.size, "Both replies must match for every conversation");
  });
