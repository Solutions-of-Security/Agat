import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const interruption = "built lite recovers an interrupted Python model call after offline lease expiration";
export const liteTests = Object.freeze([
  interruption,
  "built lite chat resumes an accepted turn once and keeps reset history out of Python model calls",
  "built lite preserves retries, cancellation and credential revocation across coordinator restarts",
  "built lite installation returns the first Python worker results to two local operators",
  "built coordinator reports missing dependencies and restores access only for supported profiles",
]);

// Independent SHA-256 of each deliberately broken patch and its correction.
// A new task or change to the patch text requires a new review of the pair.
export const patchCases = Object.freeze({
  "addition": Object.freeze([
    "8f196c78bf6bd014275628c707b95e69484ca4ec0bbdc5e71d33b6801e56ec55",
    "ee4ab6576b6f038a3db888242b00d0e50c261cbf2d58195030afeb798558503c",
  ]),
  "Unicode label across two files": Object.freeze([
    "e021789fa7dd69bbde7f6f00370c56a2f6375176a0a2405bb07a4882d2b1c2b1",
    "cfb98d8ea53c26ed052c8595fb9de7aefabf3d6b795902fae1b73be7225d48c4",
  ]),
  "inventory adjustments in two hunks": Object.freeze([
    "bef054119c1aa5bb5276ec9eedcd3feb41169bce9784c8c665c1b36f514a5be8",
    "ec6a0ad771d1251342b951abf13884e82ed118a94903d455492c4c4018cfb23e",
  ]),
});
const tasks = Object.entries(patchCases);

const maxBytes = 2 * 1024 * 1024;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function readLog(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= maxBytes);
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) break;
      offset += n;
    }
    assert.equal(offset, stat.size);
    return data.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function lines(data) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  assert.ok(text.endsWith("\n"));
  return text.replaceAll("\r\n", "\n").slice(0, -1).split("\n");
}

function duration(text) {
  assert.match(text, /^\d+(?:\.\d+)?$/);
  const ms = Number(text);
  assert.ok(ms > 0 && ms <= Number.MAX_SAFE_INTEGER);
  return ms;
}

function checkTotals(rows, mark, count) {
  assert.deepEqual(rows.slice(0, -1), ["tests " + count, "suites 0", "pass " + count, "fail 0",
    "cancelled 0", "skipped 0", "todo 0"].map(text => mark + " " + text));
  const prefix = mark + " duration_ms ";
  assert.ok(rows.at(-1)?.startsWith(prefix));
  return duration(rows.at(-1).slice(prefix.length));
}

export function checkLite(raw) {
  assert.ok(raw instanceof Uint8Array && raw.length <= maxBytes);
  const rows = lines(raw);
  // test-lite-install emits npm build output followed by one TAP stream.
  const i = rows.indexOf("TAP version 13");
  const testOutput = /^(?:not ok\b|ok \d|1\.\.|# (?:Subtest:|tests|fail|skipped) |Bail out!|[✖✔﹣] |ℹ (?:\{|tests |pass |fail |skipped |cancelled |duration_ms ))/;
  assert.ok(i >= 0 && !rows.slice(0, i).some(row => testOutput.test(row.trimStart())));
  const body = rows.slice(i + 1);
  const seen = new Set();
  let longest = 0;
  for (let n = 1; n <= liteTests.length; ++n) {
    const title = body.shift();
    const name = title?.slice("# Subtest: ".length);
    assert.ok(liteTests.includes(name) && !seen.has(name));
    seen.add(name);
    assert.equal(title, "# Subtest: " + name);
    assert.equal(body.shift(), "ok " + n + " - " + name);
    assert.equal(body.shift(), "  ---");
    const timing = body.shift();
    assert.ok(timing?.startsWith("  duration_ms: "));
    const elapsed = duration(timing.slice("  duration_ms: ".length));
    // This scenario waits out a real five-second lease, starting before the claim.
    if (name === interruption) assert.ok(elapsed >= 5000);
    longest = Math.max(longest, elapsed);
    if (body[0] === "  type: 'test'") body.shift(); // Absent in Node 22.13.
    assert.equal(body.shift(), "  ...");
  }
  assert.equal(body.shift(), "1.." + liteTests.length);
  // The lite tests may overlap.
  assert.ok(longest <= checkTotals(body, "#", liteTests.length));
  return { passed: seen.size };
}

function diagnostic(line, fields) {
  assert.ok(line?.startsWith("ℹ {"));
  const payload = line.slice(2);
  const row = JSON.parse(payload);
  // The tests use JSON.stringify. Round-trip to reject duplicate keys.
  assert.equal(JSON.stringify(row), payload);
  assert.deepEqual(Object.keys(row).sort(), fields.split(" ").sort());
  return row;
}

function series(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const half = ordered.length / 2;
  return { min: ordered[0], median: (ordered[half - 1] + ordered[half]) / 2, max: ordered.at(-1) };
}

function checkGit(log) {
  // A single spec reporter stream. Only BuildKit progress may be intermixed.
  assert.ok(!log.some(line => /^#\d+ (?:ERROR|CANCELED)\b/.test(line)));
  const rows = log.filter(line => line && !/^(?:#\d+(?: |$)|View build details: docker-desktop:\/\/)/.test(line));
  const ids = new Set();
  function unique(id, format = uuid) {
    assert.equal(typeof id, "string");
    assert.match(id, format);
    assert.doesNotMatch(id, /^(?:sha256:)?0+$/);
    assert.ok(!ids.has(id));
    ids.add(id);
  }
  const receipts = [];
  const interruptions = [];
  let totalMs = 0;
  for (const [task, patches] of tasks) {
    const title = "✔ checks and replays Git workspace receipts for " + task;
    const header = rows.shift();
    assert.ok(header?.startsWith(title));
    const suffix = header.slice(title.length);
    assert.ok(suffix.startsWith(" (") && suffix.endsWith("ms)"));
    const taskMs = duration(suffix.slice(2, -3));
    totalMs += taskMs;
    let measuredMs = 0;
    let identity;
    for (const attempt of [1, 2, 3]) {
      for (const passed of [false, true]) {
        const row = diagnostic(rows.shift(), "task attempt passed runId stageId traceId callId image " +
          "verifyMs runMs absenceCheckMs replayMs baseCommit snapshotSha256 patchSha256 command exitCode");
        assert.equal(row.task, task);
        assert.equal(row.attempt, attempt);
        assert.equal(row.passed, passed);
        assert.equal(row.exitCode, passed ? 0 : 1);
        assert.equal(row.patchSha256, patches[Number(passed)]);
        assert.deepEqual(row.command, ["/usr/local/bin/python", "-B", "-s", "-S", "test.py"]);
        unique(row.callId);
        const fields = [row.runId, row.stageId, row.traceId, row.image, row.baseCommit, row.snapshotSha256];
        if (identity) assert.deepEqual(fields, identity);
        else {
          unique(row.runId);
          unique(row.stageId);
          unique(row.traceId, /^[a-f0-9]{32}$/);
          unique(row.image, /^sha256:[a-f0-9]{64}$/);
          unique(row.baseCommit, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
          unique(row.snapshotSha256, /^[a-f0-9]{64}$/);
          identity = fields;
        }
        const { verifyMs, runMs, absenceCheckMs, replayMs } = row;
        assert.ok([verifyMs, runMs, absenceCheckMs, replayMs].every(n => Number.isSafeInteger(n) && n >= 0));
        assert.ok(runMs > 0 && verifyMs >= runMs && absenceCheckMs <= 5000 && runMs + absenceCheckMs <= verifyMs + 1);
        measuredMs += verifyMs + replayMs;
        receipts.push(row);
      }
    }
    // Six sequential approval/replay pairs, with 12 independent integer roundings.
    assert.ok(measuredMs <= taskMs + 6);
    for (const stop of ["claimed", "produced", "saved", "settled"]) {
      const row = diagnostic(rows.shift(), "stop task callId runId outcome cleanup removed replayedJobs");
      assert.equal(row.task, task);
      assert.equal(row.stop, stop);
      unique(row.callId);
      unique(row.runId);
      assert.equal(row.outcome, stop === "saved" || stop === "settled" ? "response_received" : "unknown");
      assert.equal(row.cleanup, Number(stop === "settled"));
      assert.equal(row.removed, Number(stop !== "claimed"));
      assert.equal(row.replayedJobs, 0);
      interruptions.push(row);
    }
  }
  assert.ok(totalMs <= checkTotals(rows, "ℹ", tasks.length));
  return {
    tasks: tasks.length,
    accepted: receipts.filter(row => row.passed).length,
    rejected: receipts.filter(row => !row.passed).length,
    interruptions: interruptions.length,
    unknown: interruptions.filter(row => row.outcome === "unknown").length,
    confirmedAbsentInInterruptedCalls: interruptions.filter(row => row.removed).length,
    replayedJobs: interruptions.reduce((sum, row) => sum + row.replayedJobs, 0),
    timing: Object.fromEntries(["verifyMs", "runMs", "absenceCheckMs", "replayMs"].map(key =>
      [key, series(receipts.map(row => row[key]))])),
  };
}

// This checks internal consistency of the two local logs only. They do not
// establish provenance, operator acceptance, cluster cleanup or readiness.
export function summarizeLocalChecks(liteLog, gitLog) {
  const report = { format: "agat.local-checks.v2" };
  for (const [key, raw, check] of [["lite", liteLog, checkLite], ["git", gitLog, bytes => checkGit(lines(bytes))]]) {
    try {
      assert.ok(raw instanceof Uint8Array && raw.length <= maxBytes);
      report[key] = { sha256: sha(raw), ...check(raw) };
    } catch {
      throw new Error("Incomplete or inconsistent " + key + " test log");
    }
  }
  return report;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.equal(process.argv.length, 4);
    const report = summarizeLocalChecks(readLog(process.argv[2]), readLog(process.argv[3]));
    process.stdout.write(JSON.stringify(report) + "\n");
  } catch {
    process.stderr.write("Expected one complete lite TAP log and one developer Git spec log, in that order.\n");
    process.exitCode = 1;
  }
}
