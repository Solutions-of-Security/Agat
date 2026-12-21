import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { citationCode, recordCitations } from "../../../scripts/run-report-citations.js";
import { planCitations } from "../../../scripts/lib/report-citation-trial.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { repairCases } from "../../../scripts/lib/report-repair-case.js";
import { privatePath } from "../../../scripts/lib/report-repair-journal.js";
import { fresh, reportModel } from "./report-ollama-fixture.js";
import { studySeries } from "./report-study-log-fixture.js";

const fixture = studySeries();
const raw = fixture.log();
const code = fixture.header.codeSha256;
const { planSha256 } = planCitations(repairCases(raw, code, sha(raw)));

function recording(t: TestContext) {
  const source = fresh(t), destination = fresh(t);
  writeFileSync(privatePath(source), raw, { flag: "wx", mode: 0o600 });
  const args = [source, sha(raw), code, planSha256, destination];
  const file = privatePath(destination);
  const read = () => readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  return { source, destination, file, args, read };
}

test("no warmup or file is allowed before verifying inputs and the expected plan", async t => {
  const { args, file, source } = recording(t);
  const { port, counts } = await reportModel(t);
  for (const i of [1, 2, 3]) {
    const wrong = [...args];
    wrong[i] = "f".repeat(64);
    await assert.rejects(recordCitations(wrong, port));
  }
  await assert.rejects(recordCitations([...args.slice(0, 4), source], port));
  await assert.rejects(recordCitations(args, 15), /local test port/);
  assert.equal(counts.requests, 0);
  assert.ok(!existsSync(file));
  assert.equal(readFileSync(privatePath(source), "utf8"), raw);
});

test("a lost second response preserves one reply and two dispatches without a completed pair", async t => {
  const { args, file, read } = recording(t);
  const { port, counts } = await reportModel(t, { dropAtCall: 2 });
  await assert.rejects(recordCitations(args, port));
  assert.equal(counts.calls, 2);
  const rows = read();
  assert.deepEqual(rows.map(row => row.event), [undefined, "dispatch", "reply", "dispatch"]);
  assert.equal(rows[2].outputTokens, 22);
  assert.notEqual(rows[1].arm, rows[3].arm);
  const before = readFileSync(file);
  const requests = counts.requests;
  await assert.rejects(recordCitations(args, port), /EEXIST/);
  assert.equal(counts.requests, requests);
  assert.deepEqual(readFileSync(file), before);
});

test("a failed final check keeps all measured calls without sealing the last pair", async t => {
  const { args, read } = recording(t);
  const { port, counts } = await reportModel(t, { loseAtCheck: 480 });
  await assert.rejects(recordCitations(args, port), /Unexpected model revision/);
  const rows = read();
  assert.equal(rows.filter(row => row.event === "position").length, 119);
  assert.equal(rows.filter(row => row.event === "reply").length, 240);
  assert.equal(rows.at(-1).event, "reply");
  assert.equal(counts.checks, 480);
  assert.equal(counts.calls, 240);
});

test("a complete recording covers both arms, including identical controls and truncated answers", async t => {
  const { args, file, read } = recording(t);
  const { port, counts } = await reportModel(t, { limitAtCall: 2 });
  const progress: number[] = [];
  const receipt = await recordCitations(args, port, (positions, calls) => {
    assert.equal(calls, positions * 2);
    progress.push(positions);
  });
  assert.equal(progress.length, 120);
  assert.equal(counts.checks, 480);
  assert.equal(counts.calls, 240);
  const bytes = readFileSync(file);
  assert.deepEqual(receipt, { positions: 120, calls: 240, sha256: sha(bytes) });
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const rows = read();
  assert.equal(rows.length, 602);
  assert.equal(rows[0].implementation, citationCode());
  assert.equal(rows[0].planSha256, planSha256);
  assert.equal(rows[0].humanDecision, null);
  assert.equal(rows[4].finish, "length");
  const prefix = bytes.subarray(0, bytes.lastIndexOf(10, bytes.length - 2) + 1);
  assert.deepEqual(rows.at(-1), { event: "complete", positions: 120, calls: 240, contentSha256: sha(prefix) });
  for (let i = 1; i < 601; i += 5) {
    const [a, first, b, second, pair] = rows.slice(i, i + 5);
    assert.deepEqual([a.event, first.event, b.event, second.event, pair.event],
      ["dispatch", "reply", "dispatch", "reply", "position"]);
    assert.deepEqual([a.arm, b.arm].sort(), ["control", "guided"]);
    assert.equal(a.requestSha256 === b.requestSha256, !pair.hasHint);
    assert.equal(a.requestSha256, first.requestSha256);
    assert.equal(b.requestSha256, second.requestSha256);
    assert.match(pair.resultSha256, /^[0-9a-f]{64}$/);
  }
});

test("a different source at completion cannot seal even a fully measured comparison", async t => {
  const { args, source, read } = recording(t);
  const { port, counts } = await reportModel(t);
  await assert.rejects(recordCitations(args, port, positions => {
    if (positions === 120) writeFileSync(privatePath(source), raw + "\n");
  }), /Unexpected recording/);
  const rows = read();
  assert.equal(counts.calls, 240);
  assert.equal(rows.filter(row => row.event === "reply").length, 240);
  assert.equal(rows.filter(row => row.event === "position").length, 120);
  assert.equal(rows.at(-1).event, "position");
  assert.ok(!rows.some(row => row.event === "complete"));
});

test("a rejected local response keeps only reported counts, with no subsequent dispatch", async t => {
  for (const rejectFirst of ["tools", "oversize", "counters"] as const) {
    const { args, read } = recording(t);
    const { port, counts } = await reportModel(t, { rejectFirst });
    await assert.rejects(recordCitations(args, port), /Rejected local reply or measurement/);
    assert.equal(counts.calls, 1);
    const rows = read();
    assert.deepEqual(rows.map(row => row.event), [undefined, "dispatch", "rejected"]);
    assert.deepEqual(rows[2], { ...rows[1], event: "rejected", finish: "stop", inputTokens: 80,
      cachedTokens: rejectFirst === "counters" ? 81 : 15, outputTokens: 22, elapsedMs: rows[2].elapsedMs });
    assert.ok(Number.isSafeInteger(rows[2].elapsedMs) && rows[2].elapsedMs > 0);
  }
});
