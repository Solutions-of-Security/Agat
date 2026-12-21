import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { contextCode, contextSources, recordContext } from "../../../scripts/run-worker-context.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { journalLimit, privatePath, readRecording } from "../../../scripts/lib/report-repair-journal.js";
import { contextSchedule, verifyContextSchedule } from "../../../scripts/lib/worker-context-cases.js";
import { fixture } from "./worker-context-server.js";

function destination(t: TestContext) {
  const name = "test-" + randomUUID() + ".jsonl";
  const file = privatePath(name);
  assert.ok(!existsSync(file));
  t.after(() => { if (existsSync(file)) unlinkSync(file); });
  return { name, file };
}

test("the fixed schedule is verified before warmup and the output path is exclusive", async t => {
  const { port, requests } = await fixture(t);
  const { name, file } = destination(t);
  const plan = contextSchedule();
  assert.throws(() => verifyContextSchedule(plan.concat(plan.slice(0, 32))), /Changed schedule/);
  assert.throws(() => verifyContextSchedule(plan.reverse()), /Changed schedule/);
  await assert.rejects(recordContext([name, name], port), /one new/);
  await assert.rejects(recordContext([name], 80), /Invalid local port/);
  await assert.rejects(recordContext(["../" + name], port), /JSONL filename/);
  assert.equal(requests.length, 0);
  assert.ok(!existsSync(file));
});

test("an interrupted confirmation retains both measured turns without a completed position", async t => {
  const { port, requests } = await fixture(t, "revision");
  const { name, file } = destination(t);
  await assert.rejects(recordContext([name], port), /Unexpected model revision/);
  const raw = readFileSync(file, "utf8");
  assert.deepEqual(raw.trimEnd().split("\n").map(line => JSON.parse(line).event),
    [undefined, "dispatch", "reply", "read", "dispatch", "reply"]);
  const count = requests.length;
  await assert.rejects(recordContext([name], port), /EEXIST/);
  assert.equal(requests.length, count);
  assert.equal(readFileSync(file, "utf8"), raw);
});

test("a sealed series covers both rejected choices and completed synthetic reads", async t => {
  const { port, requests } = await fixture(t);
  const { name, file } = destination(t);
  const progress: number[][] = [];
  const result = await recordContext([name], port, (...values) => { progress.push(values); });
  const { sha256, ...totals } = result;
  // The fixture always chooses the first record. Only R01 can reach the second turn.
  assert.deepEqual(totals, { positions: 96, calls: 108, reads: 12 });
  assert.equal(progress.length, 96);
  assert.deepEqual(progress.at(-1), [96, 108, 12]);
  assert.equal(requests.filter(p => p === "/api/chat").length, 108);
  assert.equal(requests.filter(p => p === "/api/ps").length, 216);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const raw = readRecording(name, sha256, journalLimit);
  const rows = raw.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 2 + 96 + 12 + 2 * 108);
  const header = rows[0];
  assert.equal(header.implementation, contextCode());
  const paths = contextSources();
  assert.equal(paths.length, new Set(paths).size);
  for (const required of ["apps/coordinator/src/mcp.ts", "apps/coordinator/src/database.ts", "workers/agat_worker.py",
    "scripts/lib/worker_context.py", "scripts/lib/worker_context_skills.py", "package-lock.json"]) {
    assert.ok(paths.includes(required));
  }
  assert.equal(header.scheduleSha256, sha(JSON.stringify(contextSchedule())));
  assert.equal(header.scheduleSha256, "79d434f45650a2b3b07d32104480bedbdeeef81c34a2a6ef7c93a85dbb9c984b");
  assert.equal(header.humanDecision, null);
  assert.equal(header.calibration, "R01");
  assert.equal(rows.filter(row => row.event === "read").length, 12);
  const positions = rows.filter(row => row.event === "position");
  assert.equal(positions.length, 96);
  for (const row of positions) {
    assert.equal(row.reads, Number(row.ref === "R01"));
    assert.equal(row.calls, row.reads + 1);
    assert.match(row.resultSha256, /^[0-9a-f]{64}$/);
  }
  const prefix = raw.slice(0, raw.lastIndexOf("\n", raw.length - 2) + 1);
  assert.deepEqual(rows.at(-1), { event: "complete", ...totals, contentSha256: sha(prefix) });
  assert.throws(() => readRecording(name, sha(prefix), journalLimit), /Unexpected recording/);
});

test("confirmed reads are visible even if model checks fail before the second dispatch", async t => {
  for (const failure of ["beforeRead", "afterRead"] as const) {
    const { port, requests } = await fixture(t, failure);
    const { name, file } = destination(t);
    await assert.rejects(recordContext([name], port), /Unexpected model revision/);
    const events = readFileSync(file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
    assert.equal(requests.filter(p => p === "/api/chat").length, 1);
    assert.deepEqual(events.map(e => e.event), failure === "beforeRead" ? ["dispatch", "reply"]
      : ["dispatch", "reply", "read"]);
    if (failure === "afterRead") assert.deepEqual(events.at(-1), {
      event: "read", ref: "R01", trial: 1, arm: "full", tool: "ledger__reserved",
      observationSha256: sha(JSON.stringify({ ref: "R01", value: 13 })),
    });
  }
});
