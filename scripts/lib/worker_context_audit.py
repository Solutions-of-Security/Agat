"""Independently classify answers after a full two-turn context replay.

This audit requires every trial to have a confirmed read and two stopped
generations. The primary reader checks the requests, costs and implementation.
Never substitute this narrower check for a full replay.
"""

from __future__ import annotations

from collections import Counter
import hashlib
import json
import operator
import re
import sys

_ARMS = ("full", "compact", "selected", "both")
_LIMIT = 32 * 1024 * 1024
# Starting amount, ledger value, source labels. Compute rather than import
# the expected results from the TypeScript scoring table.
_FACTS = (
    (82, 13, "13"), (14, 12, "24"), (125, 47, "14"), (54, 14, "23"),
    (91, 19, "23"), (16, 15, "14"), (119, 46, "24"), (34, 39, "13"),
)
_OPERATIONS = (
    ("reserved", operator.sub), ("rate", operator.mul), ("advance", operator.sub), ("extra", operator.add),
)


def _check(ok):
    if not ok:
        raise ValueError("Inconsistent context comparison")


def _encode(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def _same(a, b):
    # Python otherwise treats True, 1 and 1.0 as interchangeable.
    _check(json.dumps(a, sort_keys=True, allow_nan=False) == json.dumps(b, sort_keys=True, allow_nan=False))


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _unique(pairs):
    result = dict(pairs)
    _check(len(result) == len(pairs))
    return result


def _integer(token):
    value = int(token)
    _check(0 <= value <= 2**53 - 1 and str(value) == token)
    return value


def _invalid(_):
    raise ValueError("Invalid numeric token")


def _load(data):
    return json.loads(data.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_invalid)


def _classify(content, expected):
    _check(isinstance(content, str))
    if len(content.encode("utf-8")) > 4096:
        return "oversized"
    try:
        actual = json.loads(content, object_pairs_hook=_unique, parse_int=_integer,
                            parse_float=_invalid, parse_constant=_invalid)
        _encode(actual)  # Includes validation of escaped UTF-16 surrogate pairs.
    except RecursionError:
        raise ValueError("Answer exceeds independent audit depth") from None
    except ValueError:
        return "invalid_json"
    if not isinstance(actual, dict):
        return "not_object"
    errors = [field for field, value in expected.items()
              if field not in actual or _encode(actual[field]) != _encode(value)]
    if actual.keys() - expected.keys():
        errors.append("extra")
    return "+".join(errors) or "exact"


def _reply(dispatch, reply, identity, turn):
    request = dispatch["requestSha256"]
    _check(re.fullmatch("[0-9a-f]{64}", request))
    shared = {**identity, "turn": turn, "requestSha256": request}
    _same(dispatch, {"event": "dispatch", **shared})
    _same({k: reply[k] for k in shared}, shared)
    _check(reply["event"] == "reply" and reply["finish"] == "stop")
    return reply["message"]


def _trial(events, identity, position, index):
    first, choice, read, second, reply, receipt = events
    ref = identity["ref"]
    initial, value, sources = _FACTS[index]
    column, operation = _OPERATIONS[index % 4]
    tool = "ledger__" + column
    message = _reply(first, choice, identity, "select")
    identifier = message["tool_calls"][0]["id"]
    _check(re.fullmatch("[a-zA-Z0-9_-]{1,128}", identifier))
    _same(message, {"role": "assistant", "content": "", "tool_calls": [
        {"id": identifier, "function": {"index": 0, "name": tool, "arguments": {"ref": ref}}}]})
    _same(read, {"event": "read", **identity, "tool": tool,
                 "observationSha256": _sha(_encode({"ref": ref, "value": value}))})
    answer = _reply(second, reply, identity, "answer")
    _check(answer.keys() <= {"role", "content", "tool_calls"} and answer["role"] == "assistant")
    _check(isinstance(answer["content"], str))
    further = answer.get("tool_calls", [])
    _check(isinstance(further, list))
    digest = receipt["resultSha256"]
    _check(re.fullmatch("[0-9a-f]{64}", digest))
    _same(receipt, {"event": "position", **identity, "position": position, "reads": 1, "calls": 2,
                    "resultSha256": digest})
    if further:
        return "second_call"
    return _classify(answer["content"], {"ref": ref, "value": value, "result": operation(initial, value),
                                         "sources": ["K" + n for n in sources]})


def _match_group(group, answers, indexes):
    _same(group["questions"], len(indexes))
    _same([row["arm"] for row in group["arms"]], list(_ARMS))
    for row in group["arms"]:
        questions = []
        outcomes = Counter()
        for index in indexes:
            ref = f"R{index + 1:02d}"
            labels = answers[row["arm"]][ref]
            outcomes.update(label if label in ("exact", "oversized", "invalid_json", "second_call") else "inexact"
                            for label in labels)
            correct = labels.count("exact")
            questions.append({"ref": ref, "exact": correct, "allThree": correct == 3})
        n = len(indexes) * 3
        exact = sum(q["exact"] for q in questions)
        expected = {"questions": questions, "attempts": n, "calls": 2 * n, "reads": n, "exact": exact,
                    "allThree": sum(q["allThree"] for q in questions), "any": sum(q["exact"] > 0 for q in questions)}
        expected["outcomes"] = [{"outcome": k, "count": v} for k, v in sorted(outcomes.items())]
        _same({k: row[k] for k in expected}, expected)


def audit_answers(raw: bytes, recording_sha: str, report: bytes, report_sha: str):
    """Recompute choice, observation and answer labels, not request or model provenance."""
    _check(0 < len(raw) <= _LIMIT and raw.endswith(b"\n") and raw.count(b"\n") == 578)
    _check(len(report) <= 2**20 and _sha(report) == report_sha and _sha(raw) == recording_sha)
    summary = _load(report)
    _check(summary["format"] == "agat.worker-context-summary.v1" and summary["humanDecision"] is None)
    _check(summary["recordingSha256"] == recording_sha and summary["scope"] == "open-synthetic-local")
    _check(summary["primary"] == "all-three-exact-per-question")
    _same([summary[k] for k in ("positions", "calls", "reads")], [96, 192, 96])
    lines = raw[:-1].split(b"\n")
    header = _load(lines[0])
    _same(header, summary["metadata"])
    _check(header["format"] == "agat.worker-context.v1" and header["scope"] == summary["scope"])
    _check(header["calibration"] == "R01" and header["humanDecision"] is None)
    _same(header["positions"], 96)
    _check(header["scheduleSha256"] == "79d434f45650a2b3b07d32104480bedbdeeef81c34a2a6ef7c93a85dbb9c984b")
    _same(_load(lines[-1]), {"event": "complete", "positions": 96, "calls": 192, "reads": 96,
                             "contentSha256": _sha(raw[:-len(lines[-1]) - 1])})
    answers = {arm: {} for arm in _ARMS}
    cursor = 1
    for trial in (1, 2, 3):
        for i in range(8):
            ref = f"R{i + 1:02d}"
            first = (i + trial - 1 + (2 if i >= 4 else 0)) % 4
            for position, offset in enumerate((0, 1, 3, 2), start=1):
                arm = _ARMS[(first + offset) % 4]
                identity = {"ref": ref, "trial": trial, "arm": arm}
                events = [_load(line) for line in lines[cursor:cursor + 6]]
                outcome = _trial(events, identity, position, i)
                answers[arm].setdefault(ref, []).append(outcome)
                cursor += 6
    _check(cursor == len(lines) - 1)
    for group, indexes in (("all", range(8)), ("withoutCalibration", range(1, 8)),
                           ("duplicates", range(4)), ("distinct", range(4, 8))):
        _match_group(summary["groups"][group], answers, indexes)
    counts = {arm: Counter(label for attempts in questions.values() for label in attempts)
              for arm, questions in answers.items()}
    return {"format": "agat.worker-context-answers.v1", "recordingSha256": recording_sha,
            "summarySha256": report_sha, "total": sum(counts.values(), Counter()),
            "byArm": counts, "answers": answers, "humanDecision": None}


def main():
    try:
        recording_sha, report_name, report_sha = sys.argv[1:]
        with open(report_name, "rb") as stream:
            report = stream.read(2**20 + 1)
        output = audit_answers(sys.stdin.buffer.read(_LIMIT + 1), recording_sha, report, report_sha)
        sys.stdout.buffer.write(_encode(output) + b"\n")
    except (ValueError, OSError, KeyError, IndexError, TypeError, AttributeError, RecursionError):
        sys.exit("Expected a verified two-turn comparison and its matching summary.")


if __name__ == "__main__":
    main()
