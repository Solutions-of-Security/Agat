import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { repairCode, runRepair } from "../../../scripts/run-report-repair.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { replayRepair } from "../../../scripts/lib/report-repair-replay.js";
import { fresh, refusal, reportModel } from "./report-ollama-fixture.js";
import { journalLimit, newJournal, privatePath, readRecording } from "../../../scripts/lib/report-repair-journal.js";
import { studySeries } from "./report-study-log-fixture.js";

const fixture = studySeries();
const raw = fixture.log();

async function experiment(t: TestContext, failAtEnd: boolean) {
  const source = fresh(t), destination = fresh(t);
  writeFileSync(privatePath(source), raw, { flag: "wx", mode: 0o600 });
  // Include one invalid draft and both follow-ups in the successful series.
  const expectedCalls = failAtEnd ? 120 : 122;
  const { port, counts } = await reportModel(t, { firstMalformed: !failAtEnd, loseAtCheck: failAtEnd ? 240 : undefined });
  const args = [source, sha(raw), fixture.header.codeSha256, destination];
  const run = () => runRepair(args, port);
  if (failAtEnd) {
    const progress: number[] = [];
    await assert.rejects(runRepair(args, port, n => progress.push(n)), /Unexpected model revision/);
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
  assert.equal(counts.calls, expectedCalls);
  assert.equal(counts.checks, expectedCalls * 2);
  const bytes = readFileSync(privatePath(destination));
  if (failAtEnd) await assert.rejects(replayRepair([...args, sha(bytes)]));
  if (process.platform !== "win32") assert.equal(statSync(privatePath(destination)).mode & 0o077, 0);
  await assert.rejects(run());
  assert.equal(counts.calls, expectedCalls);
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
