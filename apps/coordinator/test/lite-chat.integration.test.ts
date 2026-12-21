import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { close, installLite, listen, readModelMessages } from "./lite-install-fixture.js";

const enabled = process.env.AGAT_TEST_LITE_INSTALL === "1";
const model = "chat-fixture";
const first = { prompt: "Заказ GT-41", answer: "Принят WX-54" };
const next = { prompt: "Уточнение YT-15", answer: "Уточнено ZD-82" };
const fresh = { prompt: "Новая тема NV-92", answer: "Ответ LS-33" };

test("built lite chat resumes an accepted turn once and keeps reset history out of Python model calls",
  { skip: !enabled, timeout: 270000 }, async t => {
    const lite = await installLite(250000);
    t.after(() => lite.dispose());
    const calls: string[] = [];
    const progress: unknown[] = [];
    const upstream = createServer(async (request, response) => {
      try {
        const messages = await readModelMessages(request, model);
        const users = messages.filter(item => item.role === "user");
        assert.equal(users.length, 1);
        const input = users[0]!.content;
        const wire = JSON.stringify(messages);
        const task = [first, next, fresh][calls.length];
        assert.ok(task && typeof input === "string" && input.includes(task.prompt));
        if (task === next) {
          assert.ok(input.includes(JSON.stringify([first])));
          assert.ok(input.indexOf(first.answer) < input.indexOf(next.prompt));
        }
        for (const entry of [first, next, fresh]) {
          if (task === next && entry === first) continue;
          if (entry !== task) assert.ok(!wire.includes(entry.prompt));
          assert.ok(!wire.includes(entry.answer));
        }
        const current = (await history()).turns.at(-1);
        progress.push({ id: current.id, runId: current.runId, status: current.status, answer: current.answer });
        calls.push(task.prompt);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: task.answer } }],
          usage: { prompt_tokens: 24, completion_tokens: 6, total_tokens: 30 },
        }));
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

    const owner = lite.bootstrap();
    const start = () => lite.start({ chat: true });
    await start();
    const admin = await lite.login(owner);
    const { user, agentId, readRun } = await lite.operator(admin, "alpha", model, "Handle the conversation");
    const { user: other } = await lite.operator(admin, "beta", model, "Handle other tasks");
    const base = "/chat/conversations";
    const session = await user(base, { agentId }, 200);
    const path = base + "/" + session.id;
    const history = async () => {
      const result = await user(path);
      assert.equal(result.id, session.id);
      assert.match(result.historyVersion, /^[a-f0-9]{64}$/);
      return result;
    };
    const send = (eventId: string, text: string, historyVersion: string, status = 200) =>
      user(path + "/turns", { eventId, text, historyVersion }, status);
    const remove = (turnId: string, status = 200) => user(path + "?turnId=" + encodeURIComponent(turnId),
      undefined, status, "alpha", "DELETE");
    const runTurn = async (turn: { turnId: string; runId: string }) => {
      const previous = progress.length;
      await lite.worker(model, port);
      assert.deepEqual(progress.slice(previous), [
        { id: turn.turnId, runId: turn.runId, status: "running", answer: null },
      ]);
      const finished = (await history()).turns.at(-1);
      assert.equal(finished.id, turn.turnId);
      assert.equal(finished.runId, turn.runId);
      assert.equal(finished.status, "completed");
    };
    const empty = await history();
    assert.deepEqual(empty.turns, []);

    const submit = () => send("once", first.prompt, empty.historyVersion);
    const initial = await Promise.all([submit(), submit()]);
    const receipt = initial.find(item => item.duplicate === false);
    assert.ok(receipt?.turnId && receipt.runId);
    assert.equal(receipt.eventId, "once");
    assert.equal(receipt.conversationId, session.id);
    const duplicate = { ...receipt, duplicate: true };
    assert.deepEqual(initial.find(item => item.duplicate === true), duplicate);
    const active = await history();
    assert.equal(active.turns.length, 1);
    assert.equal(active.turns[0].runId, receipt.runId);
    assert.equal(active.turns[0].status, "queued");
    await send("once", next.prompt, empty.historyVersion, 409);
    await send("follow-up", next.prompt, active.historyVersion, 409);
    await lite.stop();
    await start();
    assert.deepEqual(await submit(), duplicate);
    await runTurn(receipt);
    assert.equal(readRun(receipt.runId).status, "completed");
    const complete = await history();
    assert.equal(complete.turns.length, 1);
    assert.equal(complete.turns[0].answer, first.answer);
    assert.notEqual(complete.historyVersion, active.historyVersion);
    assert.deepEqual(await submit(), duplicate);
    await send("follow-up", next.prompt, active.historyVersion, 409);
    const follow = await send("follow-up", next.prompt, complete.historyVersion);
    assert.equal(follow.duplicate, false);
    assert.notEqual(follow.runId, receipt.runId);
    await runTurn(follow);
    await lite.stop();
    await start();
    const both = await history();
    assert.deepEqual(both.turns, [
      { ...first, id: receipt.turnId, runId: receipt.runId, status: "completed" },
      { ...next, id: follow.turnId, runId: follow.runId, status: "completed" },
    ]);
    assert.deepEqual((await user(base)).conversations.map((item: { id: string }) => item.id), [session.id]);
    assert.deepEqual((await admin(base, undefined, 200, "alpha")).conversations, []);
    assert.deepEqual((await other(base)).conversations, []);
    assert.deepEqual(calls, [first.prompt, next.prompt]);
    for (const denied of [await admin(path, undefined, 404, "alpha"), await other(path, undefined, 404),
      await other(path, undefined, 403, "alpha")]) {
      for (const hidden of [first.prompt, first.answer, next.prompt, next.answer, receipt.runId, follow.runId]) {
        assert.ok(!JSON.stringify(denied).includes(hidden));
      }
    }
    await remove(receipt.turnId, 409);
    await user(path + "/reset", { turnId: receipt.turnId }, 409);
    assert.equal((await history()).historyVersion, both.historyVersion);
    assert.equal((await user(path + "/reset", { turnId: follow.turnId }, 200)).reset, true);
    await lite.stop();
    await start();
    const reset = await history();
    assert.deepEqual(reset.turns, []);
    assert.notEqual(reset.historyVersion, empty.historyVersion);
    await send("once", first.prompt, empty.historyVersion, 409);
    await send("once", first.prompt, reset.historyVersion, 409);
    await send("new-topic", fresh.prompt, both.historyVersion, 409);
    const last = await send("new-topic", fresh.prompt, reset.historyVersion);
    await runTurn(last);
    const latest = await history();
    assert.equal(latest.turns.length, 1);
    assert.equal(latest.turns[0].answer, fresh.answer);
    assert.equal(latest.turns[0].runId, last.runId);
    assert.equal(readRun(last.runId).input, fresh.prompt);
    assert.deepEqual(calls, [first.prompt, next.prompt, fresh.prompt]);
    assert.equal((await remove(last.turnId)).deleted, true);
    await user(path, undefined, 404);
    await lite.stop();
    await start();
    await user(path, undefined, 404);
    const overview = await user("/overview");
    assert.deepEqual(overview.runs.map((run: { id: string }) => run.id).sort(),
      [receipt.runId, follow.runId, last.runId].sort());
    assert.deepEqual((await user(base)).conversations, []);
  });
