import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AgatStore, POSTGRES_SCHEMA_VERSION } from "../src/database.js";

function decision(i: number, projectId = "default") {
  const mcp = i % 3 === 0;
  return {
    projectId, kind: mcp ? "mcp_tool" : "stage", runId: `run-${i}`, stageId: `s-${i}`,
    callId: mcp ? `c-${i}` : null, approvalId: mcp ? `mcp:c-${i}` : `stage:s-${i}`,
    decision: i % 3 === 1 ? "reject" : "approve",
    actor: "Оператор", actorSubject: "hidden-subject", comment: "Проверено", reason: "Нужен источник",
    formData: { address: "hidden-address" },
    snapshot: { runName: `Сводка №${i}`, agentName: "Помощник", toolName: mcp ? "fin__update" : null,
      arguments: { id: "hidden-argument" }, requiredApprovals: 2, approvalCount: 1 },
  };
}

test("history uses event IDs across equal timestamps and concurrent inserts, without leaking audit internals", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    store.createProject({ id: "beta", name: "Beta" });
    const ids: string[] = [];
    for (let i = 0; i < 135; i++) {
      ids.push(String(store.recordPlatformEvent("approval.decision.recorded", "Vote", decision(i)).id));
      store.recordPlatformEvent("approval.decision.recorded", "Other", decision(i, "beta"));
    }
    store.db.prepare("UPDATE events SET created_at = ? WHERE type = 'approval.decision.recorded'")
      .run("2026-12-12T11:00:00.000Z");
    const get = (params: string, project = "default") => store.listApprovalHistory(project, new URLSearchParams(params));
    let page = get("limit=7");
    const first = page.nextCursor;
    assert.ok(first);
    store.recordPlatformEvent("approval.decision.recorded", "New vote", decision(1000));
    const received = [...page.items];
    while (page.nextCursor) {
      page = get(`limit=32&cursor=${page.nextCursor}`);
      received.push(...page.items);
    }
    assert.deepEqual(received.map(item => item.id), ids.reverse());
    assert.ok(!JSON.stringify(received).includes("hidden-"));
    assert.equal(received.filter(item => item.status === "partial").length, 45);
    assert.equal(received.filter(item => item.status === "rejected").length, 45);
    assert.equal(received.filter(item => item.status === "approved").length, 45);
    assert.equal(get("q=сВодКа №113").items[0]?.runId, "run-113");
    assert.deepEqual(get("q=mcp:c-132&kind=mcp_tool&status=partial").items.map(item => item.callId), ["c-132"]);
    assert.equal(get("q=run-113&from=2026-12-12T11:00:00Z&to=2026-12-12T11:00:00.001Z").items.length, 1);
    assert.equal(get("q=run-113&to=2026-12-12T11:00:00Z").items.length, 0);
    assert.equal(get("q=hidden").items.length, 0);
    assert.throws(() => get("cursor=" + first, "beta"), /заново/);
    for (const invalid of ["limit=0", "limit=1.5", "limit=101", "status=oops", "kind=tool", "q=" + "a".repeat(201),
      "from=2026-02-30T00:00:00Z", "from=2027-01-01T00:00:00Z&to=2026-01-01T00:00:00Z",
      "unknown=1", "status=partial&status=rejected", "cursor=", "cursor=" + first + "x", "q=x&cursor=" + first,
      "status=approved&cursor=" + first, "cursor=" + first.replace(/^1\.\d+\./, "1.2.")]) {
      assert.throws(() => get(invalid), undefined, invalid);
    }
  } finally { store.close(); }
});

test("two votes for one MCP call have independent statuses even on different pages", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    const first = decision(3);
    store.recordPlatformEvent("approval.decision.recorded", "Vote", first);
    store.recordPlatformEvent("approval.decision.recorded", "Vote", {
      ...first, actor: "Second", snapshot: { ...first.snapshot, approvalCount: 2 },
    });
    const params = new URLSearchParams({ limit: "1", q: "mcp:c-3" });
    const current = store.listApprovalHistory("default", params);
    assert.equal(current.items[0]?.status, "approved");
    assert.ok(current.nextCursor);
    params.set("cursor", current.nextCursor);
    const earlier = store.listApprovalHistory("default", params);
    assert.equal(earlier.items[0]?.status, "partial");
    assert.notEqual(earlier.items[0]?.id, current.items[0]?.id);
    assert.equal(earlier.nextCursor, null);
  } finally { store.close(); }
});

test("a missing OIDC display name never substitutes even a truncated subject into history", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    for (const subject of ["secret-identifier", "secret-identifier".repeat(17), "local-admin"]) {
      store.recordPlatformEvent("approval.decision.recorded", "Decision", {
        ...decision(42), actor: subject.slice(0, 200), actorSubject: subject,
      });
    }
    const { items } = store.listApprovalHistory("default", new URLSearchParams());
    assert.deepEqual(items.map(item => item.actor), ["Локальный администратор", null, null]);
    assert.doesNotMatch(JSON.stringify(items), /secret-identifier/);
  } finally { store.close(); }
});

test("sparse pages continue after a bounded scan, including an older decision outside overview", () => {
  const store = new AgatStore(":memory:", { seedDemo: false });
  try {
    store.atomic(() => {
      for (let i = 0; i < 550; i++) store.recordPlatformEvent("approval.decision.recorded", "Vote", decision(i));
    });
    const search = new URLSearchParams({ q: "mcp:c-0" });
    const first = store.listApprovalHistory("default", search);
    assert.deepEqual(first.items, []);
    assert.ok(first.nextCursor);
    search.set("cursor", first.nextCursor);
    const last = store.listApprovalHistory("default", search);
    assert.equal(last.items[0]?.callId, "c-0");
    assert.equal(last.nextCursor, null);
  } finally { store.close(); }
});

test("upgrading a schema 38 file adds a project index and preserves old approval records", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "agat-approval-upgrade-"));
  const filename = path.join(folder, "state.sqlite");
  try {
    const old = new AgatStore(filename, { seedDemo: false });
    const id = old.recordPlatformEvent("approval.decision.recorded", "Existing", decision(7)).id;
    old.db.exec("DROP INDEX idx_approval_decisions_project; PRAGMA user_version = 38");
    old.close();
    const upgraded = new AgatStore(filename, { seedDemo: false });
    try {
      assert.equal(upgraded.db.prepare("PRAGMA user_version").get()?.user_version, POSTGRES_SCHEMA_VERSION);
      const plan = upgraded.db.prepare(`
        EXPLAIN QUERY PLAN SELECT id, data_json FROM events WHERE project_id = ?
        AND type = 'approval.decision.recorded' AND id < ? ORDER BY id DESC LIMIT ?
      `).all("default", 100, 25);
      assert.match(JSON.stringify(plan), /idx_approval_decisions_project/);
      assert.equal(upgraded.listApprovalHistory("default", new URLSearchParams()).items[0]?.id, String(id));
    } finally { upgraded.close(); }
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
