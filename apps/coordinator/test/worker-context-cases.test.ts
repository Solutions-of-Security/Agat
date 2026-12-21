import assert from "node:assert/strict";
import test from "node:test";
import { checkContextAnswer, contextArms, contextSchedule } from "../../../scripts/lib/worker-context-cases.js";
import { openLedger } from "../../../scripts/lib/worker-context-ledger.js";

test("all four conditions share one task, one seed and balanced order in both groups", () => {
  const plan = contextSchedule();
  assert.equal(plan.length, 96);
  assert.deepEqual(plan, contextSchedule());
  assert.equal(new Set(plan.map(row => row.seed)).size, 24);
  const expected = [1, 2, 3].flatMap(trial =>
    ["R01", "R02", "R03", "R04", "R05", "R06", "R07", "R08"].map(ref => [ref, trial]));
  assert.deepEqual(plan.filter((_, i) => i % 4 === 0).map(row => [row.ref, row.trial]), expected);
  for (const skill of ["available", "total", "balance", "received"]) {
    for (const arm of contextArms) {
      const rows = plan.filter(row => row.skill === skill && row.arm === arm);
      assert.equal(rows.length, 6);
      assert.deepEqual(new Set(rows.map(row => row.position)), new Set([1, 2, 3, 4]));
    }
  }
  for (let block = 0; block < plan.length; block += 16) {
    const rows = plan.slice(block, block + 16);
    assert.equal(new Set(rows.map(row => row.skill)).size, 4);
    const adjacent = new Set<string>();
    for (let j = 1; j <= 4; j++) {
      assert.deepEqual(new Set(rows.filter(r => r.position === j).map(r => r.arm)), new Set(contextArms));
      const group = rows.slice((j - 1) * 4, j * 4);
      assert.deepEqual(group.map(row => row.position), [1, 2, 3, 4]);
      for (const prop of ["trial", "skill", "ref", "logicalSha256", "seed"] as const) {
        assert.equal(new Set(group.map(row => row[prop])).size, 1);
      }
      assert.deepEqual(new Set(group.map(row => row.arm)), new Set(contextArms));
      for (let k = 1; k < group.length; k++) adjacent.add(group[k - 1]!.arm + "/" + group[k]!.arm);
      const byArm = Object.fromEntries(group.map(row => [row.arm, row]));
      assert.equal(byArm.full!.text, byArm.selected!.text);
      assert.equal(byArm.compact!.text, byArm.both!.text);
      assert.equal(byArm.compact!.references, block % 32 === 0 ? 2 : 0);
      assert.equal(byArm.full!.text === byArm.compact!.text, block % 32 !== 0);
      for (const row of group) {
        assert.equal(row.onDemand, ["selected", "both"].includes(row.arm));
        assert.doesNotMatch(row.text, /ledger__|logicalSha256|"result"|"value"/);
      }
    }
    assert.equal(adjacent.size, 12);
  }
});

test("independent source extraction and real gateway results agree with every answer key", async () => {
  for (const row of contextSchedule().filter(row => row.arm === "selected" && row.trial === 1)) {
    const ledger = await openLedger(row.skill, true);
    try {
      const name = ledger.definitions[0]!.function.name;
      const { ref } = row;
      const read = await ledger.read(name, ref, "check");
      assert.equal(read.status, "completed");
      const observed = JSON.parse((read.result as { content: [{ text: string }] }).content[0].text);
      const { value } = observed;
      const evidence: { id: string; text: string }[] = JSON.parse(row.text).evidence;
      const hits = evidence.flatMap(({ id, text }) => {
        const match = /(\d+) (?:единиц|рубл)/u.exec(text);
        return match ? [{ id, amount: Number(match[1]) }] : [];
      });
      assert.equal(hits.length, 2);
      const n = hits[0]!.amount;
      assert.equal(n, hits[1]!.amount);
      const result = row.skill === "total" ? n * value : row.skill === "received" ? n + value : n - value;
      const answer = { ref, value, result, sources: hits.map(hit => hit.id) };
      const json = JSON.stringify(answer);
      assert.equal(checkContextAnswer(ref, name, observed, json), "exact");
      assert.equal(checkContextAnswer(ref, name, { ...observed, ref: "other" }, json), "wrong_read");
      assert.equal(checkContextAnswer(ref, "other", observed, json), "wrong_read");
      for (const patch of [{ sources: [hits[0]!.id] }, { value: value + 1 }, { result: result + 1 }, { extra: true }]) {
        assert.equal(checkContextAnswer(ref, name, observed, JSON.stringify({ ...answer, ...patch })), "inexact");
      }
      const duplicateRef = '{"ref":"R01",' + json.slice(1);
      for (const other of [json.slice(1), duplicateRef, json.replace(',"sources"', '.0,"sources"')]) {
        assert.equal(checkContextAnswer(ref, name, observed, other), "invalid_json");
      }
      assert.equal(checkContextAnswer(ref, name, observed, " ".repeat(4096) + json), "oversized");
      assert.equal(ledger.reads(), 1);
    } finally {
      ledger.close();
    }
  }
});
