"""Independent arithmetic, format checks and group reconciliation for the local audit."""

from copy import deepcopy
import hashlib
import json
import unittest
from unittest.mock import patch

from scripts.lib.worker_context_audit import _classify, audit_answers


def encoded(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fixture():
    arms = ("full", "compact", "selected", "both")
    answers = ((13, 69, "13"), (12, 168, "24"), (47, 78, "14"), (14, 68, "23"),
               (19, 72, "23"), (15, 240, "14"), (46, 73, "24"), (39, 73, "13"))
    order = [(0, 1, 3, 2), (1, 2, 0, 3), (2, 3, 1, 0), (3, 0, 2, 1)]
    header = {"format": "agat.worker-context.v1", "scope": "open-synthetic-local", "positions": 96,
              "calibration": "R01", "humanDecision": None,
              "scheduleSha256": "79d434f45650a2b3b07d32104480bedbdeeef81c34a2a6ef7c93a85dbb9c984b"}
    rows = [header]
    for trial in (1, 2, 3):
        for i, (value, result, sources) in enumerate(answers):
            ref = f"R{i+1:02d}"
            tool = ("ledger__reserved", "ledger__rate", "ledger__advance", "ledger__extra")[i % 4]
            start = (0, 1, 2, 3, 2, 3, 0, 1)[i]
            for pos, key in enumerate(order[(start + trial - 1) % 4], 1):
                identity = {"ref": ref, "trial": trial, "arm": arms[key]}
                select = {**identity, "turn": "select", "requestSha256": "0" * 64}
                answer = {**identity, "turn": "answer", "requestSha256": "1" * 64}
                call = {"id": "fixture", "function": {"name": tool, "index": 0, "arguments": {"ref": ref}}}
                record = {"ref": ref, "value": value}
                output = {**record, "result": result, "sources": ["K" + s for s in sources]}
                rows.extend([
                    {**select, "event": "dispatch"},
                    {**select, "event": "reply", "finish": "stop",
                     "message": {"role": "assistant", "content": "", "tool_calls": [call]}},
                    {**identity, "event": "read", "tool": tool, "observationSha256": sha(encoded(record))},
                    {**answer, "event": "dispatch"},
                    {**answer, "event": "reply", "finish": "stop",
                     "message": {"role": "assistant", "content": encoded(output).decode()}},
                    {**identity, "event": "position", "position": pos, "reads": 1, "calls": 2, "resultSha256": "2"*64},
                ])
    groups = {}
    for label, refs in (("all", range(1, 9)), ("withoutCalibration", range(2, 9)),
                        ("duplicates", range(1, 5)), ("distinct", range(5, 9))):
        count = len(refs)
        groups[label] = {"questions": count, "arms": [
            {"arm": arm, "questions": [{"ref": f"R{i:02d}", "exact": 3, "allThree": True} for i in refs],
             "attempts": 3 * count, "calls": 6 * count, "reads": 3 * count, "exact": 3 * count,
             "any": count, "allThree": count, "outcomes": [{"outcome": "exact", "count": 3 * count}]}
            for arm in arms]}
    return rows, {"format": "agat.worker-context-summary.v1", "scope": header["scope"], "metadata": deepcopy(header),
                  "primary": "all-three-exact-per-question", "positions": 96, "calls": 192,
                  "reads": 96, "groups": groups, "humanDecision": None}


def seal(rows, summary):
    prefix = b"".join(encoded(row) + b"\n" for row in rows)
    raw = prefix + encoded({"event": "complete", "positions": 96, "calls": 192, "reads": 96,
                            "contentSha256": sha(prefix)}) + b"\n"
    report = encoded({**summary, "recordingSha256": sha(raw)})
    return raw, sha(raw), report, sha(report)

class ContextAuditTests(unittest.TestCase):
    def test_all_positions_and_both_independent_digests(self):
        raw, digest, report, other = seal(*fixture())
        result = audit_answers(raw, digest, report, other)
        self.assertEqual(result["total"], {"exact": 96})
        self.assertEqual(result["byArm"]["compact"], {"exact": 24})
        self.assertNotIn("tool_calls", str(result))
        for args in [(raw, "0"*64, report, other), (raw, digest, report, "0"*64)]:
            with self.assertRaises(ValueError):
                audit_answers(*args)

    def test_invalid_json_is_not_a_number_error_and_extra_fields_are_not_ignored(self):
        expected = {"ref": "R01", "value": 13, "result": 69, "sources": ["K1", "K3"]}
        correct = encoded(expected).decode()
        self.assertEqual(_classify(correct, expected), "exact")
        for bad in ("69.0", "-0", "NaN", "1e2", "9007199254740992", '69,"result":69'):
            self.assertEqual(_classify(correct.replace("69", bad), expected), "invalid_json")
        for changes, label in [({"value": True}, "value"), ({"result": 70}, "result"),
                               ({"sources": ["K3", "K1"]}, "sources"), ({"unused": "private"}, "extra"),
                               ({"result": False, "ref": "R02", "other": []}, "ref+result+extra")]:
            self.assertEqual(_classify(encoded({**expected, **changes}).decode(), expected), label)
        self.assertEqual(_classify("ю" * 2049, expected), "oversized")

    def test_exhausted_parser_depth_cannot_be_scored_as_invalid_json(self):
        with patch("scripts.lib.worker_context_audit.json.loads", side_effect=RecursionError):
            with self.assertRaisesRegex(ValueError, "audit depth"):
                _classify("[" * 1050 + "0" + "]" * 1050, {})

    def test_a_single_changed_attempt_must_reach_every_applicable_group(self):
        rows, report = fixture()
        rows[5]["message"]["content"] = rows[5]["message"]["content"].replace("69", "70")
        with self.assertRaises(ValueError):
            audit_answers(*seal(rows, report))
        for label, good in (("all", 23), ("duplicates", 11)):
            group = report["groups"][label]["arms"][0]
            group["questions"][0].update(exact=2, allThree=False)
            group.update(exact=good, allThree=good//3,
                         outcomes=[{"outcome": "exact", "count": good}, {"outcome": "inexact", "count": 1}])
        result = audit_answers(*seal(rows, report))
        self.assertEqual(result["total"], {"exact": 95, "result": 1})
        self.assertEqual(result["answers"]["full"]["R01"], ["result", "exact", "exact"])
        report["groups"]["withoutCalibration"]["arms"][0]["allThree"] -= 1
        with self.assertRaises(ValueError):
            audit_answers(*seal(rows, report))

    def test_a_second_tool_request_is_scored_without_another_read(self):
        rows, report = fixture()
        answer = rows[5]["message"]
        answer["tool_calls"] = []
        self.assertEqual(audit_answers(*seal(rows, report))["total"], {"exact": 96})
        answer["tool_calls"] = None
        with self.assertRaises(ValueError):
            audit_answers(*seal(rows, report))
        answer["tool_calls"] = rows[2]["message"]["tool_calls"]
        with self.assertRaises(ValueError):
            audit_answers(*seal(rows, report))
        for label, good in (("all", 23), ("duplicates", 11)):
            group = report["groups"][label]["arms"][0]
            group["questions"][0].update(exact=2, allThree=False)
            group.update(exact=good, allThree=good//3,
                         outcomes=[{"outcome": "exact", "count": good}, {"outcome": "second_call", "count": 1}])
        self.assertEqual(audit_answers(*seal(rows, report))["total"], {"exact": 95, "second_call": 1})
        answer["tool_calls"] = {"unexpected": True}
        with self.assertRaises(ValueError):
            audit_answers(*seal(rows, report))

    def test_missing_actions_or_nonterminal_turns_are_never_dropped(self):
        for index, change in [(1, {"trial": True}), (2, {"finish": "length"}), (3, {"observationSha256": "1"*64}),
                              (4, {"arm": "selected"}), (5, {"finish": "length"}), (6, {"reads": True})]:
            rows, report = fixture()
            rows[index].update(change)
            with self.assertRaises(ValueError):
                audit_answers(*seal(rows, report))
        rows, report = fixture()
        rows.pop(3)
        with self.assertRaises(ValueError):
            audit_answers(*seal(rows, report))
