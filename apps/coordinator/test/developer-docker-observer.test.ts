import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { observeDocker } from "./developer-docker-observer.js";

const cid = "a".repeat(64);

function ticket(t: TestContext, value: string | null = cid) {
  const root = mkdtempSync(join(tmpdir(), "agat-cid-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "id");
  if (value !== null) writeFileSync(file, value);
  return file;
}

test("Docker observation waits for disappearance with a single decreasing budget", async t => {
  let elapsed = 0;
  const budgets: number[] = [];
  const observed = await observeDocker(ticket(t), async () => {
    elapsed += 86;
    return "ok";
  }, (id, timeout) => {
    assert.equal(id, cid);
    budgets.push(timeout);
    elapsed += 400;
    return budgets.length === 1 ? cid : "";
  }, () => elapsed);
  assert.deepEqual(budgets, [5000, 4600]);
  assert.deepEqual(observed, { output: "ok", timing: { runMs: 86, absenceCheckMs: 800 } });
});

test("Docker observation refuses late empty listings and unexpected IDs", async t => {
  let elapsed = 0;
  await assert.rejects(observeDocker(ticket(t), async () => "ok", () => {
    elapsed += 5001;
    return "";
  }, () => elapsed), /Timed out/);
  await assert.rejects(observeDocker(ticket(t), async () => "ok", () => "b".repeat(64)), /Unexpected container/);
  let queried = false;
  await assert.rejects(observeDocker(ticket(t, "short"), async () => "ok", () => { queried = true; return ""; }),
    assert.AssertionError);
  assert.equal(queried, false);
});

test("Docker observation checks a CID after command failure without hiding either error", async t => {
  const failure = new Error("CLI failed");
  const unavailable = new Error("Engine offline");
  const run = async () => { throw failure; };
  const queries: string[] = [];
  const list = (id: string) => { queries.push(id); return ""; };
  await assert.rejects(observeDocker(ticket(t, null), run, list), error => error === failure);
  assert.deepEqual(queries, []);
  await assert.rejects(observeDocker(ticket(t), run, list), error => error === failure);
  assert.deepEqual(queries, [cid]);
  await assert.rejects(observeDocker(ticket(t), run, () => { throw unavailable; }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, failure);
    assert.deepEqual(error.errors, [failure, unavailable]);
    return true;
  });
});
