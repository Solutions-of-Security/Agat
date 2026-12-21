import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { repairCode, runRepair } from "../../../scripts/run-report-repair.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { models, study } from "../../../scripts/lib/report-profile-study.js";
import { replayRepair } from "../../../scripts/lib/report-repair-replay.js";
import { localVersion } from "../../../scripts/lib/report-repair-local.js";
import { journalLimit, newJournal, privatePath, readRecording } from "../../../scripts/lib/report-repair-journal.js";
import { studySeries } from "./report-study-log-fixture.js";

const fixture = studySeries();
const raw = fixture.log();
const model = models[0];
const refusal = JSON.stringify({ schemaVersion: "business-report.v1", status: "insufficient", summary: "Нет данных",
  claims: [], calculations: [], artifactRefs: [], limitations: ["Пропуск"] });

function fresh(t: TestContext) {
  const name = "test-" + randomUUID() + ".jsonl";
  const path = privatePath(name);
  assert.ok(!existsSync(path));
  t.after(() => {
    // The target may already be gone when cleaning up the symlink test.
    if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  });
  return name;
}

async function experiment(t: TestContext, failAtEnd: boolean) {
  const source = fresh(t), destination = fresh(t);
  writeFileSync(privatePath(source), raw, { flag: "wx", mode: 0o600 });
  let checks = 0, calls = 0;
  // Include one invalid draft and both follow-ups in the successful series.
  const expectedCalls = failAtEnd ? 120 : 122;
  const server = createServer((req, res) => {
    req.resume();
    let result: object;
    switch (req.url) {
      case "/api/status": result = { cloud: { disabled: true } }; break;
      case "/api/version": result = { version: localVersion }; break;
      case "/api/tags": result = { models: [model] }; break;
      case "/api/generate": result = { model: model.name, response: "", done: true, done_reason: "load" }; break;
      case "/api/ps": {
        checks++;
        result = { models: failAtEnd && checks === 240 ? [] : [{ ...model, context_length: study.contextWindow }] };
        break;
      }
      case "/api/chat": {
        calls++;
        result = { model: model.name, message: { role: "assistant", content: !failAtEnd && calls === 1 ? "{" : refusal }, done: true, done_reason: "stop",
          prompt_eval_count: 80, prompt_eval_cached_count: 15, eval_count: 22 };
        break;
      }
      default: res.writeHead(400).end(); return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  const addr = server.listen(0, "127.0.0.1");
  await once(addr, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const args = [source, sha(raw), fixture.header.codeSha256, destination];
  const run = () => runRepair(args, address.port);
  if (failAtEnd) {
    const progress: number[] = [];
    await assert.rejects(runRepair(args, address.port, n => progress.push(n)), /Unexpected model revision/);
    assert.equal(progress.at(-1), 119);
  } else {
    const report = await run();
    assert.equal(report.calls, expectedCalls);
    assert.equal(report.positions, 120);
    assert.equal(report.sha256, sha(readFileSync(privatePath(destination))));
    const replayed = await replayRepair([...args, report.sha256]);
    assert.equal(replayed.calls, report.calls);
    assert.equal(replayed.comparisons.length, report.positions);
    assert.equal(replayed.comparisons[0]!.branch, "paired");
  }
  assert.equal(calls, expectedCalls);
  assert.equal(checks, expectedCalls * 2);
  const bytes = readFileSync(privatePath(destination));
  if (failAtEnd) await assert.rejects(replayRepair([...args, sha(bytes)]));
  if (process.platform !== "win32") assert.equal(statSync(privatePath(destination)).mode & 0o077, 0);
  await assert.rejects(run());
  assert.equal(calls, expectedCalls);
  assert.ok(readFileSync(privatePath(destination)).equals(bytes));
  return readRecording(destination, sha(bytes), journalLimit).trimEnd().split("\n");
}

test("completion covers every flushed measurement and the last runtime check", async t => {
  const lines = await experiment(t, false);
  const last = JSON.parse(lines.pop()!);
  assert.deepEqual(last, { event: "complete", positions: 120, calls: 122, contentSha256: sha(lines.join("\n") + "\n") });
  const header = JSON.parse(lines.shift()!);
  assert.equal(header.implementation, repairCode());
  assert.equal(header.sourceHash, sha(raw));
  assert.equal(header.codeHash, fixture.header.codeSha256);
  assert.equal(header.humanDecision, null);
  assert.equal(lines.length, 364);
  const paired = lines.splice(0, 7).map(row => JSON.parse(row));
  assert.deepEqual(paired.map(row => row.event), ["dispatch", "reply", "dispatch", "reply", "dispatch", "reply", "position"]);
  assert.deepEqual(paired.filter(row => row.event === "reply").map(row => row.arm).sort(), ["original", "repair", "repeat"]);
  assert.equal(paired[6].branch, "paired");
  assert.equal(paired[6].calls, 3);
  for (let i = 0; i < lines.length; i += 3) {
    const [dispatch, reply, position] = lines.slice(i, i + 3).map(row => JSON.parse(row));
    assert.deepEqual([dispatch.event, reply.event, position.event], ["dispatch", "reply", "position"]);
    assert.equal(dispatch.requestSha256, reply.requestSha256);
    assert.equal(reply.text, refusal);
    assert.equal(position.branch, "unchanged");
  }
});

test("even 120 recorded replies do not finish a series if the final check failed", async t => {
  const rows = (await experiment(t, true)).map(line => JSON.parse(line));
  assert.equal(rows.at(-1).event, "reply");
  assert.equal(rows.filter(row => row.event === "position").length, 119);
  assert.ok(!rows.some(row => row.event === "complete"));
});

test("private archives require bounded local files, an independent digest and a fresh name", async t => {
  const name = fresh(t);
  const journal = newJournal(name);
  try {
    journal.append({ n: 1 });
    assert.throws(() => newJournal(name));
    const text = '{"n":1}\n';
    assert.equal(readRecording(name, sha(text), 8), text);
    assert.equal(journal.verify(), sha(text));
    assert.throws(() => readRecording(name, sha(text), 7));
    assert.throws(() => readRecording(name, sha("other"), 8));
    for (const other of ["../out.jsonl", "/out.jsonl", "a/b.jsonl", "out.md", "x.jsonl\n"]) {
      assert.throws(() => privatePath(other));
    }
    if (process.platform !== "win32") {
      const link = fresh(t);
      symlinkSync(privatePath(name), privatePath(link));
      assert.throws(() => readRecording(link, sha(text), 8));
      assert.throws(() => newJournal(link));
    }
    const output = fresh(t);
    await assert.rejects(runRepair([name, sha(text), fixture.header.codeSha256, output], 12345));
    assert.ok(!existsSync(privatePath(output)));
  } finally {
    journal.close();
  }
  assert.throws(() => journal.append({ n: 2 }));
});

test("a digest cannot confirm a truncated, missing or replaced recording", t => {
  const name = fresh(t), path = privatePath(name);
  const journal = newJournal(name);
  try {
    journal.append({ n: 1 });
    writeFileSync(path, "x");
    assert.throws(() => journal.verify(), /Unexpected recording/);
  } finally {
    journal.close();
  }
  unlinkSync(path);
  assert.throws(() => journal.verify());
  writeFileSync(path, '{"n":7}\n', { flag: "wx", mode: 0o600 });
  assert.throws(() => journal.verify(), /Unexpected recording/);
});

test("capacity is reserved before dispatch even for heavily escaped replies", t => {
  const name = fresh(t);
  const journal = newJournal(name);
  try {
    const block = { text: "x".repeat(1024 * 1024 - 12) };
    for (let i = 1; i < journalLimit / (1024 * 1024); i++) journal.append(block);
    journal.append({ text: "x".repeat(800 * 1024) });
    const size = statSync(privatePath(name)).size;
    assert.throws(() => journal.append({ event: "dispatch" }), /size limit/);
    assert.equal(statSync(privatePath(name)).size, size);
  } finally {
    journal.close();
  }
});
