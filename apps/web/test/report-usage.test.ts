import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetReportRequest, reportObservation, usageFilters } from "../src/reportUsage.js";

function storage() {
  const rows = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
    removeItem: (key: string) => rows.delete(key),
  } });
  return rows;
}

test("distinct actions reuse a single request until confirmed across installation, reload and retry", async () => {
  const saved = storage();
  try {
    const calls: string[][] = [];
    const project = () => "project";
    const send = async (id: string, manifest: string, entry: string) => {
      calls.push([id, manifest, entry]);
      if (calls.length === 1) throw new Error("lost response");
      return { recorded: true };
    };
    const a = reportObservation("project", "first", undefined, "pack", send, project);
    assert.equal(saved.size, 0);
    assert.equal(a.started(), false);
    const [one, two] = await Promise.all([a.ensure(), a.ensure()]);
    assert.ok(one);
    assert.equal(one, two);
    assert.equal(calls.length, 1);
    assert.equal(await a.ensure(), one);
    assert.deepEqual(calls[0], calls[1]);
    const b = reportObservation("project", "first", undefined, "process", send, project);
    assert.equal(await b.ensure(), one);
    assert.deepEqual(calls[0], calls[2]);
    assert.deepEqual([...saved.values()], ["pack:" + one]);
    b.finish(one);
    assert.equal(saved.size, 0);
    const next = await b.ensure();
    assert.notEqual(next, one);
    a.finish(one);
    assert.deepEqual([...saved.values()], ["process:" + next]);
    assert.notEqual(await reportObservation("project", "first", "decision", "process", send, project).ensure(), next);
    assert.notEqual(await reportObservation("project", "other", undefined, "pack", send, project).ensure(), next);
  } finally { Reflect.deleteProperty(globalThis, "sessionStorage"); }
});

test("a project change during start does not give the new form a request ID", async () => {
  let project = "a", requests = 0;
  const observation = reportObservation("a", "source", undefined, "process", async () => {
    requests++; project = "b"; return { recorded: true };
  }, () => project);
  assert.equal(await observation.ensure(), undefined);
  assert.equal(await observation.ensure(), undefined);
  assert.equal(requests, 1);
});

test("replace a stale draft only on explicit conflict or when starting a new task", async () => {
  storage();
  try {
    const create = (write: (id: string) => Promise<{ recorded: boolean }>) =>
      reportObservation("project", "first", undefined, "pack", write, () => "project");
    const saved = await create(async () => ({ recorded: true })).ensure();
    const calls: string[] = [];
    const observation = create(async id => {
      calls.push(id);
      if (saved === id) throw { status: 409, code: "usage_conflict" };
      return { recorded: true };
    });
    assert.ok(observation.hasDraft());
    const [first, second] = await Promise.all([observation.ensure(), observation.ensure()]);
    assert.notEqual(saved, first);
    assert.equal(first, second);
    assert.deepEqual(calls, [saved, first]);
    const fresh = create(async () => ({ recorded: true }));
    assert.ok(fresh.hasDraft());
    fresh.discard();
    assert.notEqual(await fresh.ensure(), first);
  } finally { Reflect.deleteProperty(globalThis, "sessionStorage"); }
});

test("a recovered receipt clears its start even if observation has been switched off", async () => {
  const saved = storage();
  try {
    const start = () => reportObservation("project", "first", undefined, "pack", async () => ({ recorded: true }), () => "project");
    const id = (await start().ensure())!;
    forgetReportRequest("project", "first", undefined, id);
    assert.equal(saved.size, 0);
    assert.notEqual(await start().ensure(), id);
  } finally { Reflect.deleteProperty(globalThis, "sessionStorage"); }
});

test("the next day starts at midnight even after a daylight-saving jump at midnight", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "America/Santiago";
    const filters = usageFilters("test", "", "2026-09-06", "2026-09-06", new Date("2026-09-10"));
    assert.equal(filters.get("from"), "2026-09-06T04:00:00.000Z");
    assert.equal(filters.get("to"), "2026-09-07T03:00:00.000Z");
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});

test("usage filters send exact calendar boundaries, no stale cohort and no future browser clock", () => {
  const now = new Date(2026, 10, 23, 12);
  const filters = usageFilters("demo", "private", "2026-11-01", "2026-11-01", now);
  assert.equal(filters.get("from"), new Date(2026, 10, 1).toISOString());
  assert.equal(filters.get("to"), new Date(2026, 10, 2).toISOString());
  assert.equal(filters.get("cohortId"), "");
  assert.equal(filters.get("asOf"), "now");
  const cohort = crypto.randomUUID();
  const latest = usageFilters("real", cohort, "2026-11-01", "2026-11-23", now);
  assert.equal(latest.get("to"), "now");
  assert.equal(latest.get("cohortId"), cohort);
  for (const [from, to] of [["2026-02-30", "2026-11-02"], ["", ""], ["2026-11-20", "2026-11-02"], ["2026-11-22", "2026-11-24"]]) {
    assert.throws(() => usageFilters("test", "", from, to, now), /даты/);
  }
  assert.throws(() => usageFilters("real", "", "2026-11-01", "2026-11-23", now), /UUID/);
});
