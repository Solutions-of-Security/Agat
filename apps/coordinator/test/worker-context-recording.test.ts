import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { contextCode, contextSources, recordContext } from "../../../scripts/run-worker-context.js";
import { sha } from "../../../scripts/lib/report-comparison-cases.js";
import { journalLimit, privatePath, readRecording } from "../../../scripts/lib/report-repair-journal.js";
import { models } from "../../../scripts/lib/report-profile-study.js";
import { contextSchedule, verifyContextSchedule } from "../../../scripts/lib/worker-context-cases.js";
import { replayContext } from "../../../scripts/lib/worker-context-replay.js";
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
  const traffic = requests.length;
  await verifyReplay(t, name, sha256, raw);
  assert.equal(requests.length, traffic);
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

async function verifyReplay(t: TestContext, name: string, sha256: string, raw: string) {
  await assert.rejects(replayContext([name]), /independent digest/);
  await assert.rejects(replayContext([name, "0".repeat(64)]), /Unexpected recording/);
  const verified = await replayContext([name, sha256]);
  assert.equal(verified.recordingSha256, sha256);
  assert.equal(verified.calls, 108);
  assert.equal(verified.reads, 12);
  assert.equal(verified.results.length, 96);
  for (const result of verified.results) {
    assert.equal(result.outcome, result.ref === "R01" ? "exact" : "wrong_selection");
    assert.equal(result.costs.length, 1 + result.reads);
  }
  assert.ok(!JSON.stringify(verified).includes("tool_calls"));

  async function reject(text: string, pattern: RegExp) {
    const target = destination(t);
    writeFileSync(target.file, text, { flag: "wx", mode: 0o600 });
    await assert.rejects(replayContext([target.name, sha(text)]), pattern);
  }
  await reject(raw.slice(0, -1), /Unterminated recording/);
  await reject(raw.slice(0, raw.lastIndexOf("\n", raw.length - 2) + 1), /Incomplete comparison/);
  await reject(raw.replace('"reads":12,"contentSha256":"', '"reads":12,"contentSha256":"f'), /Incomplete comparison/);
  const lines = raw.trimEnd().split("\n");
  async function changed(edit: (rows: string[]) => void, error: RegExp = /Unexpected event or content/) {
    const events = lines.slice(0, -1);
    edit(events);
    const prefix = events.join("\n") + "\n";
    const footer = { ...JSON.parse(lines.at(-1)!), contentSha256: sha(prefix) };
    await reject(prefix + JSON.stringify(footer) + "\n", error);
  }
  function patch(index: number, fields: object) {
    return (rows: string[]) => { rows[index] = JSON.stringify({ ...JSON.parse(rows[index]!), ...fields }); };
  }
  // Recompute both digests to test semantic checks independently of byte integrity.
  const other = "f".repeat(64);
  await changed(patch(0, { implementation: other }));
  for (const python of ["3.0.0", "3.9.9", "3.010.0001", "3.12.01"]) {
    await changed(patch(0, { python }), /Invalid Python version/);
  }
  await changed(patch(0, { node: "v22.013.0" }), /Invalid Node version/);
  await changed(patch(0, { scheduleSha256: other }));
  await changed(patch(0, { humanDecision: "approved" }));
  await changed(patch(1, { trial: 2 }));
  await changed(patch(1, { requestSha256: other }));
  await changed(patch(2, { cachedTokens: 1000 }), /Invalid comparison measurement/);
  await changed(patch(2, { extra: "unmeasured" }));
  await changed(patch(2, { message: { role: "assistant", content: "a".repeat(262_100) } }),
    /Impossible local response size/);
  await changed(patch(2, { message: { role: "assistant", content: "", syntheticExtraField: 1 } }),
    /^AssertionError.*: Invalid message fields$/);
  const choice = { role: "assistant", content: "", tool_calls: [{ function: { arguments: { ref: 1e20 } } }] };
  const envelope = { model: models[0].name, message: choice, done: true, done_reason: "stop",
    prompt_eval_count: 50, prompt_eval_cached_count: 10, eval_count: 15 };
  choice.content = "a".repeat(262_144 - Buffer.byteLength(JSON.stringify(envelope).replace(String(1e20), "1e20")));
  // This selection fits on the wire. It reaches the check for a receipt
  // without a read. One additional byte must fail earlier.
  await changed(patch(2, { message: choice }));
  choice.content += "a";
  await changed(patch(2, { message: choice }), /Impossible local response size/);
  await changed(rows => { rows[2] = rows[2]!.replace('"index":0', '"index":-1'); }, /Invalid runtime number/);
  await changed(rows => { rows[2] = rows[2]!.replace('"id":"demo"', '"id":"other"'); });
  await changed(rows => { rows.splice(3, 1); });
  await changed(patch(3, { observationSha256: other }));
  await changed(patch(4, { requestSha256: other }));
  await changed(patch(5, { finish: "length" }));
  await changed(patch(6, { resultSha256: other }));
  await changed(rows => { rows[2] = rows[2]!.replace('{"event":', '{"event":"reply","event":'); }, /Invalid recording JSON/);
  await changed(rows => { rows[1] = " " + rows[1]; }, /Noncanonical recording/);
}
