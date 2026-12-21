"""Counter-only fixtures. Actual answer validation belongs to the TypeScript replay."""

import hashlib
import json
import unittest

from scripts.lib.report_repair_audit import audit_costs


def wire(obj):
    return (json.dumps(obj, separators=(",", ":")) + "\n").encode()


def fixture(pairs=7):
    header = {"format": "agat.report-repair.v1", "positions": 120}
    parts = [wire(header)]
    delays = {"original": 90, "repair": 20, "repeat": 30}
    for pos in range(120):
        trial, offset = divmod(pos, 40)
        item = {"id": "district-" + str(301 + offset), "trial": trial + 1}
        arms = ["original"]
        if pos < pairs:
            # Trial one starts with repair. Flip after every four tasks and on the next trial.
            arms += ["repair", "repeat"] if (offset % 8 < 4) != (trial == 1) else ["repeat", "repair"]
        for arm in arms:
            key = {**item, "arm": arm, "requestSha256": "a" * 64}
            parts.append(wire({"event": "dispatch", **key}))
            parts.append(wire({"event": "reply", **key, "text": "Ответ", "finish": "stop", "inputTokens": 100,
                               "cachedTokens": 32, "outputTokens": 10, "elapsedMs": delays[arm]}))
        parts.append(wire({"event": "position", **item, "branch": "paired" if pos < pairs else "unchanged",
                           "calls": len(arms), "resultSha256": "b" * 64}))
    content = b"".join(parts)
    raw = content + wire({"event": "complete", "positions": 120, "calls": 120 + pairs * 2,
                          "contentSha256": hashlib.sha256(content).hexdigest()})

    def expected(n, calls, ms, median, p95, maximum):
        return {"positions": n, "calls": calls, "inputTokens": 100 * calls, "cachedInputTokens": 32 * calls,
                "outputTokens": 10 * calls, "generationMs": {"sum": ms, "p50": median, "p95": p95, "max": maximum}}

    def total(extra, multiplier=1):
        return expected(120, 120 + multiplier * pairs, 10800 + pairs * extra, 90 + extra if pairs > 60 else 90,
                        90 + extra if pairs >= 7 else 90, 90 + extra if pairs else 90)

    def added(delay):
        time = delay if pairs else None
        return {"additionalCost": expected(pairs, pairs, pairs * delay, time, time, time)}

    summary = {"format": "agat.report-repair-summary.v1", "recordingHash": hashlib.sha256(raw).hexdigest(),
               "metadata": header, "measured": total(50, 2), "branches": {"unchanged": 120 - pairs},
               "policies": {key: {"costIncludingOriginal": total(t, int(t != 0))}
                            for key, t in [("original", 0), ("repair", 20), ("repeat", 30)]},
               "eligiblePairs": {"positions": pairs, "repair": added(20), "repeat": added(30)}}
    if pairs:
        summary["branches"]["paired"] = pairs
    if pairs == 120:
        del summary["branches"]["unchanged"]
    return raw, summary


class ReportCosts(unittest.TestCase):
    def test_zero_pairs_and_both_sides_of_nearest_rank_boundary(self):
        for pair_count in (0, 6, 7, 60, 61, 120):
            raw, summary = fixture(pair_count)
            verified = audit_costs(raw, summary["recordingHash"], summary)
            self.assertEqual(verified["verifiedCostTables"], 6)
            self.assertEqual(verified["measured"], summary["measured"])

    def test_bad_internal_hash_with_a_matching_external_hash(self):
        raw, summary = fixture(120)
        body, last = raw[:-1].rsplit(b"\n", 1)
        changed = body + b"\n" + wire({**json.loads(last), "contentSha256": "0" * 64})
        summary["recordingHash"] = hashlib.sha256(changed).hexdigest()
        with self.assertRaises(ValueError):
            audit_costs(changed, summary["recordingHash"], summary)

    def test_no_double_charge_or_omission_in_any_table(self):
        for index in range(6):
            raw, summary = fixture()
            tables = [summary["measured"], *(p["costIncludingOriginal"] for p in summary["policies"].values()),
                      *(summary["eligiblePairs"][arm]["additionalCost"] for arm in ("repair", "repeat"))]
            tables[index]["inputTokens"] += tables[index]["cachedInputTokens"]
            with self.subTest(index=index), self.assertRaises(ValueError):
                audit_costs(raw, summary["recordingHash"], summary)

    def test_independent_hash_and_sequence_even_with_new_content_hash(self):
        raw, summary = fixture()
        with self.assertRaises(ValueError):
            audit_costs(raw, "f" * 64, summary)
        for old, new in [(b'"trial":1', b'"trial":true'), (b'"original"', b'"repeat"'),
                         (b'"inputTokens":100', b'"inputTokens":100,"inputTokens":100'),
                         (b'"cachedTokens":32', b'"cachedTokens":101'), (b'"elapsedMs":90', b'"elapsedMs":false'),
                         (b'"branch":"paired"', b'"branch":"unchanged"')]:
            body, tail = raw[:-1].rsplit(b"\n", 1)
            body = body.replace(old, new, 1) + b"\n"
            amended = body + wire({**json.loads(tail), "contentSha256": hashlib.sha256(body).hexdigest()})
            summary["recordingHash"] = hashlib.sha256(amended).hexdigest()
            with self.subTest(old=old), self.assertRaises(ValueError):
                audit_costs(amended, summary["recordingHash"], summary)
