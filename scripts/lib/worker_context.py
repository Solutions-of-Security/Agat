"""Lossless, opt-in context representation for the local worker comparison."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import re
from typing import Any

from workers.model_budget import MAX_CONTEXT_WINDOW

VERSION = "agat.context.v1"
MAX_ITEMS = 256
_ID = re.compile(r"[a-zA-Z][a-zA-Z0-9._-]{0,63}")


@dataclass(frozen=True)
class Representation:
    text: str
    logical_sha256: str
    full_bytes: int
    sent_bytes: int
    references: int


def _wire(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _size(value: str) -> int:
    if type(value) is not str or len(value) > MAX_CONTEXT_WINDOW:
        raise ValueError("Invalid context string")
    return len(value.encode("utf-8"))


def _list(value: Any) -> list:
    if type(value) is not list or len(value) > MAX_ITEMS:
        raise ValueError("Invalid context list")
    return value


def _expand(data: Any, *, allow_references: bool) -> dict[str, Any]:
    if (type(data) is not dict or set(data) != {"version", "goal", "constraints", "evidence", "openWork"}
            or data["version"] != VERSION):
        raise ValueError("Unknown context format")
    # Bound the expanded form BEFORE serialization, including each repetition
    # of content that occupies only a short reference in the compact input.
    remaining = MAX_CONTEXT_WINDOW

    def literal(value: Any) -> str:
        nonlocal remaining
        remaining -= _size(value)
        if remaining < 0 or not value.strip() or "\x00" in value:
            raise ValueError("Invalid or excessive context")
        return value

    goal = literal(data["goal"])
    constraints = [literal(item) for item in _list(data["constraints"])]
    work = [literal(item) for item in _list(data["openWork"])]
    if not work:
        raise ValueError("No open work")
    seen: set[str] = set()
    originals: dict[str, str] = {}
    evidence = []
    for item in _list(data["evidence"]):
        if type(item) is not dict or type(item.get("id")) is not str or not _ID.fullmatch(item["id"]) or item["id"] in seen:
            raise ValueError("Invalid evidence identifier")
        key = item["id"]
        seen.add(key)
        if set(item) == {"id", "source", "text"}:
            text = literal(item["text"])
            originals[key] = text
        elif allow_references and set(item) == {"id", "source", "sameTextAs"}:
            ref = item["sameTextAs"]
            if type(ref) is not str or ref not in originals:
                raise ValueError("A reference must name a preceding literal")
            text = literal(originals[ref])
        else:
            raise ValueError("Invalid evidence")
        evidence.append({"id": key, "source": literal(item["source"]), "text": text})
    return {"version": VERSION, "goal": goal, "constraints": constraints, "evidence": evidence, "openWork": work}


def represent(frame: dict[str, Any], *, compact: bool = False) -> Representation:
    """Use only exact repeats of an earlier literal. Preserve every source and its order."""
    if type(compact) is not bool:
        raise ValueError("Invalid comparison mode")
    logical = _expand(frame, allow_references=False)
    full = _wire(logical)
    raw = full.encode("utf-8")
    if len(raw) > MAX_CONTEXT_WINDOW:
        raise ValueError("Full context exceeds the experiment limit")
    replacements = 0
    if compact:
        first: dict[str, str] = {}
        for row in logical["evidence"]:
            value = row["text"]
            if value not in first:
                first[value] = row["id"]
                continue
            ref = first[value]
            # Even short repeated values must not make the prompt longer.
            if _size(_wire({"sameTextAs": ref})) < _size(_wire({"text": value})):
                del row["text"]
                row["sameTextAs"] = ref
                replacements += 1
    text = _wire(logical) if replacements else full
    return Representation(text, hashlib.sha256(raw).hexdigest(), len(raw), _size(text), replacements)


def restore(text: str, logical_sha256: str) -> dict[str, Any]:
    """Require the original logical digest from the caller, never from the message."""
    if _size(text) > MAX_CONTEXT_WINDOW:
        raise ValueError("Oversized context")
    try:
        frame = _expand(json.loads(text), allow_references=True)
    except (ValueError, RecursionError):
        raise ValueError("Invalid context encoding") from None
    full = represent(frame)
    if (type(logical_sha256) is not str or full.logical_sha256 != logical_sha256
            or text not in (full.text, represent(frame, compact=True).text)):
        raise ValueError("Context is changed or noncanonical")
    return frame
