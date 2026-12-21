import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { liteTests, patchCases, summarizeLocalChecks } from "../check-local-acceptance.mjs";

const bytes = text => Buffer.from(text + "\n");

function totals(marker, count) {
  return ["tests " + count, "suites 0", "pass " + count, "fail 0", "cancelled 0",
    "skipped 0", "todo 0", "duration_ms 14000.3"].map(line => marker + " " + line);
}

function lite(type = true, cases = liteTests) {
  return ["build output", "TAP version 13", ...cases.flatMap((name, i) => [
    "# Subtest: " + name, "ok " + (i + 1) + " - " + name, "  ---",
    "  duration_ms: " + (name.includes("offline lease expiration") ? "7512.6" : "82.3"),
    ...(type ? ["  type: 'test'"] : []), "  ...",
  ]), "1.." + cases.length, ...totals("#", cases.length)].join("\n");
}

function developer(mutator = () => {}) {
  const lines = ["#0 building with Docker"];
  for (const [task, patches] of Object.entries(patchCases)) {
    lines.push("✔ checks and replays Git workspace receipts for " + task + " (4000ms)");
    const records = [];
    const hex = () => randomUUID().replaceAll("-", "");
    const identity = { runId: randomUUID(), stageId: randomUUID(), traceId: hex(), image: "sha256:" + hex() + hex(),
      baseCommit: hex() + "a".repeat(8), snapshotSha256: hex() + hex() };
    for (const attempt of [1, 2, 3]) {
      for (const passed of [false, true]) {
        records.push({ task, attempt, passed, ...identity, callId: randomUUID(), verifyMs: 500 + attempt,
          runMs: 300, absenceCheckMs: 12, replayMs: 1, patchSha256: patches[Number(passed)],
          command: ["/usr/local/bin/python", "-B", "-s", "-S", "test.py"], exitCode: passed ? 0 : 1 });
      }
    }
    for (const [index, stop] of ["claimed", "produced", "saved", "settled"].entries()) {
      records.push({ task, stop, callId: randomUUID(), runId: randomUUID(),
        outcome: index < 2 ? "unknown" : "response_received", cleanup: index === 3 ? 1 : 0,
        removed: index === 0 ? 0 : 1, replayedJobs: 0 });
    }
    if (task === "addition") mutator(records);
    lines.push(...records.map(row => "ℹ " + JSON.stringify(row)));
  }
  return [...lines, ...totals("ℹ", 3)].join("\n");
}

test("local checks summarize only aggregate measurements on Node 22 and 24", () => {
  const git = bytes(developer());
  for (const input of [lite(), lite(false).replaceAll("\n", "\r\n")]) {
    const result = summarizeLocalChecks(bytes(input), git);
    assert.equal(result.format, "agat.local-checks.v2");
    assert.equal(result.lite.passed, 5);
    assert.match(result.lite.sha256, /^[a-f0-9]{64}$/);
    assert.match(result.git.sha256, /^[a-f0-9]{64}$/);
    const { sha256, timing, ...counts } = result.git;
    assert.deepEqual(counts, { tasks: 3, accepted: 9, rejected: 9, interruptions: 12, unknown: 6,
      confirmedAbsentInInterruptedCalls: 9, replayedJobs: 0 });
    assert.deepEqual(timing.verifyMs, { min: 501, median: 502, max: 503 });
    assert.deepEqual(timing.absenceCheckMs, { min: 12, median: 12, max: 12 });
    assert.doesNotMatch(JSON.stringify(result), /callId|baseCommit|traceId|runId|build output|ready/);
  }
});

test("a different test, skip, cancellation or duplicate run cannot supply the five lite results", () => {
  const git = bytes(developer());
  for (const text of [lite(true, liteTests.slice(1)), "✖ earlier run\n" + lite(), "ℹ fail 1\n" + lite(),
    lite().replaceAll(liteTests[0], liteTests[1]), lite().replace("ok 2", "not ok 2"),
    lite().replace("ok 3", "# SKIP ok 3"), lite().replace("# skipped 0", "# skipped 1"),
    lite().replace("7512.6", "4999.99"), lite().replace("14000.3", "80"), lite().replace("82.3", "0"),
    lite().replace("# cancelled 0", "# cancelled 1"), lite() + "\n" + lite(), lite().slice(0, -14)]) {
    assert.throws(() => summarizeLocalChecks(bytes(text), git), /inconsistent lite/);
  }
});

test("a malformed, unrelated or repeated Git receipt invalidates the complete report", () => {
  const cases = [
    rows => rows.splice(0, 1), rows => rows.push(rows[0]), rows => { rows[4].attempt = 2; },
    rows => { rows[3].callId = rows[0].callId; }, rows => { rows[6].runId = rows[1].runId; },
    rows => { rows[3].image = "sha256:" + "a".repeat(64); }, rows => { rows[1].snapshotSha256 = "0".repeat(64); },
    rows => { for (const row of rows.slice(0, 6)) row.traceId = "0".repeat(32); },
    rows => { for (const row of rows.slice(0, 6)) row.baseCommit = "0".repeat(40); },
    rows => { rows[2].patchSha256 = rows[1].patchSha256; }, rows => { rows[1].exitCode = 1; },
    rows => { rows[0].command[0] = "other"; }, rows => { rows[4].stageId = randomUUID(); },
    rows => { rows[6].removed = 1; }, rows => { rows[7].removed = 0; }, rows => { rows[9].cleanup = 0; },
    rows => { rows[8].stop = "settled"; }, rows => { rows[7].outcome = "response_received"; },
    rows => { rows[6].replayedJobs = 1; }, rows => { rows[3].verifyMs = 1; }, rows => { rows[0].runMs = -1; },
    rows => { rows[1].verifyMs = 1000000; }, rows => { rows[2].replayMs = 1000000; },
    rows => { rows[1].replayMs = null; }, rows => { rows[2].unrelated = "private"; },
  ];
  for (const mutate of cases) {
    assert.throws(() => summarizeLocalChecks(bytes(lite()), bytes(developer(mutate))), /inconsistent git/);
  }
  const input = developer();
  for (const text of ["#4 ERROR: build failed\n" + input, input.replace('{"task"', '{"task":"other","task"'), input.replace("ℹ fail 0", "ℹ fail 1"),
    input.replace("ℹ pass 3", "ℹ pass 2"), input.replace("ℹ skipped 0", "ℹ skipped 3"),
    input.replace("14000.3", "11999.9"), input.replace("4000ms", "3011ms"), input.replace("4000ms", "0ms"),
    input.replace("✔ checks", "✖ checks"), input + "\n" + input]) {
    assert.throws(() => summarizeLocalChecks(bytes(lite()), bytes(text)), /inconsistent git/);
  }
});

test("CLI rejects unreadable or oversized data without printing log contents or a partial result", t => {
  const dir = mkdtempSync(join(tmpdir(), "agat-acceptance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = fileURLToPath(new URL("../check-local-acceptance.mjs", import.meta.url));
  const first = join(dir, "lite");
  const second = join(dir, "git");
  const run = () => spawnSync(process.execPath, [command, first, second], { encoding: "utf8", timeout: 10000 });
  writeFileSync(first, bytes(lite()));
  for (const data of [null, bytes("private-marker"), Buffer.alloc(2 * 1024 * 1024 + 1), Buffer.from([255, 10])]) {
    if (data) writeFileSync(second, data);
    const result = run();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Expected one complete/);
    assert.doesNotMatch(result.stderr, /private-marker|AssertionError|agat-acceptance-/);
  }
  writeFileSync(second, bytes(developer()));
  const valid = run();
  assert.equal(valid.status, 0);
  assert.equal(JSON.parse(valid.stdout).git.tasks, 3);
});
