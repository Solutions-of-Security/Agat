"""Independently reconcile cost tables after semantic replay of an offline comparison."""

from __future__ import annotations

from collections import Counter
import hashlib
import json
import re
import sys
from typing import Any

_MAX_BYTES = 32 * 1024 * 1024
_MODES = ("original", "repair", "repeat")


def _require(ok):
    if not ok:
        raise ValueError("Inconsistent local comparison costs")


def _unique(pairs):
    obj = dict(pairs)
    _require(len(obj) == len(pairs))
    return obj


def _read(data):
    row = json.loads(data.decode("utf-8"), object_pairs_hook=_unique)
    _require(isinstance(row, dict))
    return row


def _same(left, right):
    # Do not let True stand for one or 1.0 for a counted integer.
    _require(json.dumps(left, allow_nan=False, sort_keys=True) == json.dumps(right, allow_nan=False, sort_keys=True))


def _totals(groups):
    values = [item for group in groups for item in group]
    elapsed = sorted(sum(item["elapsedMs"] for item in group) for group in groups)

    def nearest(percent):
        return elapsed[(len(elapsed) * percent - 1) // 100] if elapsed else None

    return {"positions": len(groups), "calls": len(values), "inputTokens": sum(item["inputTokens"] for item in values),
            "cachedInputTokens": sum(item["cachedTokens"] for item in values),
            "outputTokens": sum(item["outputTokens"] for item in values),
            "generationMs": {"sum": sum(elapsed), "p50": nearest(50), "p95": nearest(95), "max": nearest(100)}}


def audit_costs(raw: bytes, expected_sha256: str, summary: dict[str, Any]) -> dict[str, Any]:
    """Check the physical ledger, three policy costs and the two marginal costs.

    This is deliberately separate from the TypeScript scorer. It cannot certify
    the answer quality, request contents, environment or origin of the measurements.
    """
    _require(0 < len(raw) <= _MAX_BYTES and raw.endswith(b"\n") and raw.count(b"\n") in range(362, 843))
    _require(hashlib.sha256(raw).hexdigest() == expected_sha256 == summary["recordingHash"])
    _require(summary["format"] == "agat.report-repair-summary.v1")
    lines = raw[:-1].split(b"\n")
    header = _read(lines[0])
    _require(header["format"] == "agat.report-repair.v1" and header["positions"] == 120)
    _same(header, summary["metadata"])
    physical, branches = [], Counter()
    policies = {key: [] for key in _MODES}
    extras = {key: [] for key in ("repair", "repeat")}
    cursor = 1

    def take():
        nonlocal cursor
        _require(cursor < len(lines) - 1)
        row = _read(lines[cursor])
        cursor += 1
        return row

    for trial in range(1, 4):
        for index in range(40):
            task = f"district-{301 + index}"
            follow = ("repair", "repeat") if (index // 4 + trial) % 2 else ("repeat", "repair")
            replies = {}
            while True:
                event = take()
                if event["event"] == "position":
                    break
                _require(len(replies) < 3)
                arm = ("original", *follow)[len(replies)]
                digest = event["requestSha256"]
                _require(isinstance(digest, str) and re.fullmatch("[a-f0-9]{64}", digest))
                identity = {"id": task, "trial": trial, "arm": arm, "requestSha256": digest}
                _same(event, {"event": "dispatch", **identity})
                reply = take()
                _require(reply["event"] == "reply" and reply["finish"] in ("stop", "length"))
                _same({field: reply[field] for field in identity}, identity)
                for key, low, high in [("inputTokens", 1, 32768 - 1536), ("cachedTokens", 0, reply["inputTokens"]),
                                       ("outputTokens", 1, 1536), ("elapsedMs", 1, 90000)]:
                    _require(type(reply[key]) is int and low <= reply[key] <= high)
                replies[arm] = reply
            kind = event["branch"]
            _require(kind in ("paired", "unchanged", "draft_limit", "input_limit", "incomplete"))
            _same([event["id"], event["trial"], event["calls"]], [task, trial, len(replies)])
            _require(len(replies) == (3 if kind == "paired" else 1))
            _require((replies["original"]["finish"] == "length") == (kind == "incomplete"))
            physical.append(list(replies.values()))
            branches[kind] += 1
            for mode in _MODES:
                original = replies["original"]
                if mode != "original" and mode in replies:
                    policies[mode].append([original, replies[mode]])
                    extras[mode].append([replies[mode]])
                else:
                    policies[mode].append([original])

    _require(cursor == len(lines) - 1)
    measured = _totals(physical)
    _same(_read(lines[-1]), {"event": "complete", "positions": 120, "calls": measured["calls"],
                             "contentSha256": hashlib.sha256(raw[:-(len(lines[-1]) + 1)]).hexdigest()})
    _same(measured, summary["measured"])
    _same(dict(branches), summary["branches"])
    _same(branches["paired"], summary["eligiblePairs"]["positions"])
    for key in _MODES:
        _same(_totals(policies[key]), summary["policies"][key]["costIncludingOriginal"])
    for key in extras:
        _same(_totals(extras[key]), summary["eligiblePairs"][key]["additionalCost"])
    return {"recordingHash": expected_sha256, "measured": measured, "branches": dict(branches),
            "verifiedCostTables": 6}


def main():
    # Journal on stdin, independently supplied digest and saved summary as arguments.
    try:
        if len(sys.argv) != 3:
            raise ValueError()
        with open(sys.argv[2], "rb") as stream:
            blob = stream.read(1_048_577)
        _require(len(blob) <= 1_048_576)
        report = audit_costs(sys.stdin.buffer.read(_MAX_BYTES + 1), sys.argv[1], _read(blob))
    except (KeyError, ValueError, TypeError, RecursionError, OSError):
        raise SystemExit("Cannot reconcile local comparison costs") from None
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
